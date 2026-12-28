/**
 * The Chrome DevTools Protocol side of the 200-stroke leak audit (PEWORK-213, pass 3), written so that a
 * protocol call that never returns cannot hold a test, and through it a CI shard, hostage.
 *
 * WHY THIS FILE EXISTS. On the pinned Chrome for Testing 156.0.8078.80 on Linux (and the same run on Windows),
 * the audit's very first `Runtime.queryObjects` call, on `HTMLCanvasElement.prototype` of an EMPTY document
 * whose page had answered a `page.evaluate` 4 ms earlier, never answered. Playwright's `CDPSession.send` has no
 * timeout of its own, so the promise stayed pending for 553 to 556 seconds, until the test timeout closed the
 * context and the pending call rejected with "Target page, context or browser has been closed". The error
 * pointed at the `finally` that releases the prototype handle, not at the call that hung, because an error thrown
 * from a `finally` replaces the one that was already in flight.
 *
 * WHAT IS HERE.
 *  - `withTimeout`: a race against a timer that clears the timer, never leaves a rejection unhandled, and names
 *    the call that did not answer.
 *  - `AuditBudget`: one clock for the whole audit, well under the CI shard budget; every call is also capped by
 *    what is left of it.
 *  - `AuditLog`: the last calls with their durations, per-method totals and a few page and CDP events, written
 *    into the report so a passing run records the timings the per-call limit was chosen from and a failing run
 *    records what the browser was doing.
 *  - `runStallProbes`: when a call does not answer, a few cheap questions asked in parallel (does the same page
 *    still answer `Runtime.evaluate`? does a blank page answer `Runtime.queryObjects`?), each with its own short
 *    timeout, so the failure message says whether the page, the call or the whole browser build is stuck.
 *  - `liveObjects`, `readSnapshot` and `settledSnapshot`: the readings of the audit, moved out of the spec so they
 *    run through the above and are unit tested.
 *
 * Everything takes plain functions (`send`, `readDom`, `pause`) instead of Playwright objects, so the unit tests
 * drive it with fakes and fake timers and no browser.
 */
import { snapshotKey, type AuditSnapshot } from './leak-audit';

/** One protocol command: Playwright's `CDPSession.send`, narrowed so a fake can stand in for it. */
export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/** What the audit reads from the document itself, not from the protocol. */
export type DomReading = { canvases: number; rows: number; current: number };

/**
 * Runs inside the page (`page.evaluate(readDocumentCounts)`): canvas elements, history rows, and the index,
 * counted from the newest row, of the row marked "Current state" (-1 when none is). The panel lists the newest entry
 * last, so the newest row is the one at the end and the opening state is `rows - 1` from it. It must stay
 * self-contained, because Playwright serialises its source.
 */
export function readDocumentCounts(): DomReading {
  const rows = Array.from(document.querySelectorAll('li[title="Click to go back to this state"]'));
  const marked = rows.findIndex((row) => row.querySelector('[title="Current state"]') !== null);
  return {
    canvases: document.querySelectorAll('canvas').length,
    rows: rows.length,
    current: marked === -1 ? -1 : rows.length - 1 - marked,
  };
}

/** Shortens a value for a message or a report line. */
export function shorten(value: unknown, limit = 160): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The outcome of `raceTimeout`: the value, or the fact that the timer won. */
export type Raced<T> = { timedOut: false; value: T } | { timedOut: true };

/**
 * Waits for `promise`, but at most `ms`. When the timer wins, `promise` is left running with a handler attached,
 * so a rejection it produces later (the context closing, say) is not an unhandled rejection. The timer is always
 * cleared, so a settled race holds nothing open. A rejection of `promise` before the timer is passed on as is.
 */
export function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<Raced<T>> {
  return new Promise<Raced<T>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve({ timedOut: true });
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({ timedOut: false, value });
        }
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    );
  });
}

/** The call that did not return in time; `diagnosis` is what the stall probes found. */
export class LeakAuditStallError extends Error {
  readonly label: string;
  readonly timeoutMs: number;
  readonly diagnosis: Record<string, string>;
  constructor(message: string, label: string, timeoutMs: number, diagnosis: Record<string, string>) {
    super(message);
    this.name = 'LeakAuditStallError';
    this.label = label;
    this.timeoutMs = timeoutMs;
    this.diagnosis = diagnosis;
  }
}

/** The whole audit used up its time budget. */
export class LeakAuditBudgetError extends Error {
  readonly budgetMs: number;
  constructor(message: string, budgetMs: number) {
    super(message);
    this.name = 'LeakAuditBudgetError';
    this.budgetMs = budgetMs;
  }
}

/** One clock for the whole audit. */
export class AuditBudget {
  readonly totalMs: number;
  private readonly startedAt: number;
  private readonly now: () => number;

  constructor(totalMs: number, now: () => number = Date.now) {
    if (!(totalMs > 0)) throw new RangeError(`the audit budget must be positive, got ${totalMs}`);
    this.totalMs = totalMs;
    this.now = now;
    this.startedAt = now();
  }

  elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  remainingMs(): number {
    return this.totalMs - this.elapsedMs();
  }

  /** Throws a labelled error when nothing is left; `what` says which step was about to start. */
  assertRemaining(what: string): void {
    if (this.remainingMs() <= 0) {
      throw new LeakAuditBudgetError(
        `the leak audit used its whole ${Math.round(this.totalMs / 1000)} s budget (${Math.round(this.elapsedMs() / 1000)} s elapsed) before: ${what}`,
        this.totalMs
      );
    }
  }
}

export type CallOutcome = 'pending' | 'ok' | 'error' | 'timeout';
export type CallRecord = {
  n: number;
  label: string;
  /** Milliseconds since the log was created. */
  startMs: number;
  durationMs: number | null;
  outcome: CallOutcome;
  error?: string;
};
export type EventRecord = { atMs: number; source: string; detail: string };
export type MethodStats = { count: number; totalMs: number; maxMs: number; failures: number };

/** What a log writes into the report. */
export type AuditLogSummary = {
  calls: number;
  byLabel: Record<string, MethodStats>;
  recent: CallRecord[];
  events: EventRecord[];
  stall: { label: string; timeoutMs: number; phase: string; diagnosis: Record<string, string> } | null;
};

/** The last calls and events of the audit, and per-label totals of all of them. */
export class AuditLog {
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly keepCalls: number;
  private readonly keepEvents: number;
  private readonly recentCalls: CallRecord[] = [];
  private readonly recentEvents: EventRecord[] = [];
  private readonly stats = new Map<string, MethodStats>();
  private counter = 0;
  private stalled: AuditLogSummary['stall'] = null;

  constructor(now: () => number = Date.now, keepCalls = 40, keepEvents = 40) {
    this.now = now;
    this.startedAt = now();
    this.keepCalls = keepCalls;
    this.keepEvents = keepEvents;
  }

  begin(label: string): CallRecord {
    const record: CallRecord = {
      n: ++this.counter,
      label,
      startMs: this.now() - this.startedAt,
      durationMs: null,
      outcome: 'pending',
    };
    this.recentCalls.push(record);
    if (this.recentCalls.length > this.keepCalls) this.recentCalls.shift();
    return record;
  }

  end(record: CallRecord, outcome: Exclude<CallOutcome, 'pending'>, error?: string): void {
    record.durationMs = this.now() - this.startedAt - record.startMs;
    record.outcome = outcome;
    if (error !== undefined) record.error = shorten(error, 200);
    const entry = this.stats.get(record.label) ?? { count: 0, totalMs: 0, maxMs: 0, failures: 0 };
    entry.count++;
    entry.totalMs += record.durationMs;
    entry.maxMs = Math.max(entry.maxMs, record.durationMs);
    if (outcome !== 'ok') entry.failures++;
    this.stats.set(record.label, entry);
  }

  event(source: string, detail: string): void {
    this.recentEvents.push({ atMs: this.now() - this.startedAt, source, detail: shorten(detail, 200) });
    if (this.recentEvents.length > this.keepEvents) this.recentEvents.shift();
  }

  recordStall(label: string, timeoutMs: number, phase: string, diagnosis: Record<string, string>): void {
    this.stalled = { label, timeoutMs, phase, diagnosis };
  }

  /** The newest calls as one line each, for an error message. */
  describeRecent(count = 6): string {
    return this.recentCalls
      .slice(-count)
      .map((call) => {
        const took = call.durationMs === null ? 'still pending' : `${call.durationMs} ms`;
        return `#${call.n} ${call.label} at +${call.startMs} ms: ${call.outcome}, ${took}`;
      })
      .join('; ');
  }

  summary(): AuditLogSummary {
    return {
      calls: this.counter,
      byLabel: Object.fromEntries(this.stats),
      recent: this.recentCalls.map((call) => ({ ...call })),
      events: this.recentEvents.map((event) => ({ ...event })),
      stall: this.stalled,
    };
  }

  /** `JSON.stringify` of the report calls this, so a log can be placed in it directly. */
  toJSON(): AuditLogSummary {
    return this.summary();
  }
}

/** Anything with Playwright's `on`: a page, a CDP session. */
export type EventSource = { on(event: string, listener: (payload: unknown) => void): unknown };

/** The page and protocol events that say a page went away or a script failed. */
export const WATCHED_CDP_EVENTS = [
  'Inspector.detached',
  'Inspector.targetCrashed',
  'Runtime.exceptionThrown',
  'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared',
] as const;
export const WATCHED_PAGE_EVENTS = ['crash', 'close', 'pageerror'] as const;

/** Writes each named event of `source` into `log`, under `prefix`. */
export function watchEvents(source: EventSource, events: readonly string[], log: AuditLog, prefix: string): void {
  for (const name of events) {
    source.on(name, (payload) => log.event(`${prefix}${name}`, payload === undefined ? '' : shorten(payload, 200)));
  }
}

/** One question asked when a call stalls. */
export type StallProbe = { name: string; run: () => Promise<unknown> };

/**
 * Asks every probe at once, each with its own limit, and describes the answers. Nothing here throws: a probe that
 * fails or does not answer is an answer.
 */
export async function runStallProbes(
  probes: readonly StallProbe[],
  timeoutMs: number
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    probes.map(async (probe): Promise<[string, string]> => {
      const started = Date.now();
      try {
        const raced = await raceTimeout(Promise.resolve().then(probe.run), timeoutMs);
        const took = Date.now() - started;
        return [
          probe.name,
          raced.timedOut ? `no answer in ${timeoutMs} ms` : `answered in ${took} ms: ${shorten(raced.value)}`,
        ];
      } catch (error) {
        return [probe.name, `failed after ${Date.now() - started} ms: ${shorten(messageOf(error), 200)}`];
      }
    })
  );
  return Object.fromEntries(entries);
}

/** A page opened only to ask the browser a question. */
export type BlankSession = { send: CdpSend; close: () => Promise<void> };

/**
 * A control: the same `Runtime.queryObjects` on `constructorName.prototype` of a blank page of the same browser. If
 * this answers while the audit page's call does not, the problem is in that page (its heap, its canvases); if it
 * does not answer either, `Runtime.queryObjects` is not usable in this browser build at all.
 */
export function blankPageQueryObjectsProbe(open: () => Promise<BlankSession>, constructorName: string): StallProbe {
  return {
    name: `control: blank page, Runtime.queryObjects(${constructorName}.prototype)`,
    run: async () => {
      const blank = await open();
      try {
        const prototype = (await blank.send('Runtime.evaluate', { expression: `${constructorName}.prototype` })) as {
          result?: { objectId?: string };
        };
        const objectId = prototype.result?.objectId;
        if (!objectId) throw new Error(`${constructorName}.prototype has no object id on a blank page`);
        const instances = (await blank.send('Runtime.queryObjects', { prototypeObjectId: objectId })) as {
          objects?: { objectId?: string };
        };
        const arrayId = instances.objects?.objectId;
        if (!arrayId) throw new Error('queryObjects returned no array on a blank page');
        const length = (await blank.send('Runtime.callFunctionOn', {
          objectId: arrayId,
          functionDeclaration: 'function() { return this.length; }',
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        return `${length.result?.value} live objects`;
      } finally {
        await blank.close().catch(() => undefined);
      }
    },
  };
}

/** The pieces the readings need; `createAuditContext` fills in the defaults. */
export type AuditContext = {
  send: CdpSend;
  readDom: () => Promise<DomReading>;
  pause: (ms: number) => Promise<void>;
  budget: AuditBudget;
  log: AuditLog;
  /** The longest any one call may take; it is also capped by what is left of the budget. */
  callTimeoutMs: number;
  /** How long the page may take to stop changing, and the gap between the two readings that must agree. */
  settleTimeoutMs: number;
  settlePollMs: number;
  /** The limit of each stall probe, and the questions to ask. */
  probeTimeoutMs: number;
  stallProbes: () => StallProbe[];
  /** The step in progress, put into every error so a message says where in the run it happened. */
  phase: string;
};

export type AuditContextOptions = {
  send: CdpSend;
  readDom: () => Promise<DomReading>;
  pause: (ms: number) => Promise<void>;
  budgetMs: number;
  callTimeoutMs: number;
  settleTimeoutMs?: number;
  settlePollMs?: number;
  probeTimeoutMs?: number;
  stallProbes?: () => StallProbe[];
  now?: () => number;
};

export function createAuditContext(options: AuditContextOptions): AuditContext {
  if (!(options.callTimeoutMs > 0))
    throw new RangeError(`the per-call limit must be positive, got ${options.callTimeoutMs}`);
  if (options.callTimeoutMs >= options.budgetMs) {
    throw new RangeError(
      `the per-call limit (${options.callTimeoutMs} ms) must be below the whole budget (${options.budgetMs} ms)`
    );
  }
  const now = options.now ?? Date.now;
  return {
    send: options.send,
    readDom: options.readDom,
    pause: options.pause,
    budget: new AuditBudget(options.budgetMs, now),
    log: new AuditLog(now),
    callTimeoutMs: options.callTimeoutMs,
    settleTimeoutMs: options.settleTimeoutMs ?? 20_000,
    settlePollMs: options.settlePollMs ?? 250,
    probeTimeoutMs: options.probeTimeoutMs ?? 5_000,
    stallProbes: options.stallProbes ?? (() => []),
    phase: 'before the first reading',
  };
}

/** The probes are bounded, and so is the diagnosis as a whole, so a wedged browser cannot hold the failure back. */
async function diagnoseStall(context: AuditContext): Promise<Record<string, string>> {
  try {
    const probes = context.stallProbes();
    if (probes.length === 0) return {};
    return await runStallProbes(probes, context.probeTimeoutMs);
  } catch (error) {
    return { 'building the probes': `failed: ${shorten(messageOf(error), 200)}` };
  }
}

/**
 * Runs `run`, recorded in the log under `label` and limited to the per-call limit (or what is left of the budget,
 * if that is less). Three ways to fail, each naming the call and the phase:
 *  - the budget is already used up: `LeakAuditBudgetError`, and `run` is not started;
 *  - no answer in time: `LeakAuditStallError`, with the answers of the stall probes;
 *  - `run` itself rejects: an `Error` that names the call and keeps the original as its `cause`.
 */
export async function bounded<T>(context: AuditContext, label: string, run: () => Promise<T>): Promise<T> {
  context.budget.assertRemaining(`${label} (${context.phase})`);
  const timeoutMs = Math.max(1, Math.min(context.callTimeoutMs, Math.floor(context.budget.remainingMs())));
  const record = context.log.begin(label);
  let raced: Raced<T>;
  try {
    raced = await raceTimeout(Promise.resolve().then(run), timeoutMs);
  } catch (error) {
    context.log.end(record, 'error', messageOf(error));
    throw new Error(`[${context.phase}] ${label} failed after ${record.durationMs} ms: ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (!raced.timedOut) {
    context.log.end(record, 'ok');
    return raced.value;
  }
  context.log.end(record, 'timeout');
  const diagnosis = await diagnoseStall(context);
  context.log.recordStall(label, timeoutMs, context.phase, diagnosis);
  const answers = Object.entries(diagnosis)
    .map(([name, answer]) => `${name}: ${answer}`)
    .join(' | ');
  throw new LeakAuditStallError(
    `[${context.phase}] ${label} did not return in ${timeoutMs} ms (call #${record.n}, ${Math.round(context.budget.elapsedMs() / 1000)} s into the audit). ` +
      `Recent calls: ${context.log.describeRecent()}. Stall probes: ${answers || 'none configured'}`,
    label,
    timeoutMs,
    diagnosis
  );
}

/** One protocol command, bounded and logged under `label`. */
export function callCdp(
  context: AuditContext,
  label: string,
  method: string,
  params?: Record<string, unknown>
): Promise<unknown> {
  return bounded(context, label, () => context.send(method, params));
}

/** A string or number field `name` of a reply, or an error that names the call. */
function field<T extends 'string' | 'number'>(
  reply: unknown,
  path: readonly string[],
  type: T,
  label: string
): T extends 'string' ? string : number {
  let value: unknown = reply;
  for (const key of path)
    value = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  if (typeof value !== type) {
    throw new Error(`${label}: the reply has no ${type} at ${path.join('.')}: ${shorten(reply)}`);
  }
  return value as T extends 'string' ? string : number;
}

/** Releases a remote object after `body`, without letting a failed release replace the failure of `body`. */
async function withHandle<T>(
  context: AuditContext,
  label: string,
  objectId: string,
  body: () => Promise<T>
): Promise<T> {
  const release = () => callCdp(context, `Runtime.releaseObject(${label})`, 'Runtime.releaseObject', { objectId });
  let result: T;
  try {
    result = await body();
  } catch (error) {
    // After a stall or a used-up budget the page is not answering, so a release would only wait out another limit.
    if (!(error instanceof LeakAuditStallError || error instanceof LeakAuditBudgetError)) {
      await release().catch(() => undefined);
    }
    throw error;
  }
  await release();
  return result;
}

/** Live objects whose prototype chain contains `constructorName.prototype`, attached or not; `queryObjects` collects first. */
export async function liveObjects(context: AuditContext, constructorName: string): Promise<number> {
  const prototype = await callCdp(context, `Runtime.evaluate(${constructorName}.prototype)`, 'Runtime.evaluate', {
    expression: `${constructorName}.prototype`,
  });
  const prototypeId = field(prototype, ['result', 'objectId'], 'string', `${constructorName}.prototype`);
  return withHandle(context, `${constructorName}.prototype`, prototypeId, async () => {
    const instances = await callCdp(
      context,
      `Runtime.queryObjects(${constructorName}.prototype)`,
      'Runtime.queryObjects',
      { prototypeObjectId: prototypeId }
    );
    const arrayId = field(instances, ['objects', 'objectId'], 'string', `queryObjects(${constructorName})`);
    return withHandle(context, `${constructorName} instances`, arrayId, async () => {
      const length = await callCdp(
        context,
        `Runtime.callFunctionOn(${constructorName} instances length)`,
        'Runtime.callFunctionOn',
        {
          objectId: arrayId,
          functionDeclaration: 'function() { return this.length; }',
          returnByValue: true,
        }
      );
      return field(length, ['result', 'value'], 'number', `${constructorName} instances length`);
    });
  });
}

/** One reading: a forced collection first, so only what is still referenced is counted. */
export async function readSnapshot(context: AuditContext): Promise<AuditSnapshot> {
  await callCdp(context, 'HeapProfiler.collectGarbage', 'HeapProfiler.collectGarbage');
  const heap = await callCdp(context, 'Runtime.getHeapUsage', 'Runtime.getHeapUsage');
  const counters = await callCdp(context, 'Memory.getDOMCounters', 'Memory.getDOMCounters');
  const dom = await bounded(context, 'page.evaluate(document counts)', () => context.readDom());
  return {
    heapUsedBytes: field(heap, ['usedSize'], 'number', 'Runtime.getHeapUsage'),
    domNodes: field(counters, ['nodes'], 'number', 'Memory.getDOMCounters'),
    listeners: field(counters, ['jsEventListeners'], 'number', 'Memory.getDOMCounters'),
    domCanvases: dom.canvases,
    liveHtmlCanvas: await liveObjects(context, 'HTMLCanvasElement'),
    liveOffscreenCanvas: await liveObjects(context, 'OffscreenCanvas'),
    liveImageBitmap: await liveObjects(context, 'ImageBitmap'),
    historyRows: dom.rows,
    currentFromNewest: dom.current,
  };
}

/** Reads until two consecutive readings agree on everything but the heap size: the page has stopped changing. */
export async function settledSnapshot(context: AuditContext, what: string): Promise<AuditSnapshot> {
  context.phase = what;
  const deadline = Date.now() + context.settleTimeoutMs;
  let previous = await readSnapshot(context);
  for (;;) {
    await context.pause(context.settlePollMs);
    const next = await readSnapshot(context);
    if (snapshotKey(next) === snapshotKey(previous)) return next;
    if (Date.now() > deadline) {
      throw new Error(
        `${what}: the page did not stop changing in ${context.settleTimeoutMs} ms: ${snapshotKey(previous)} then ${snapshotKey(next)}`
      );
    }
    previous = next;
  }
}
