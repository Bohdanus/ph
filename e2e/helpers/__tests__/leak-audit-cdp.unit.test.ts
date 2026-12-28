import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { LEAK_AUDIT_BUDGET_MS, LEAK_AUDIT_CDP_CALL_TIMEOUT_MS, LEAK_AUDIT_TEST_TIMEOUT_MS } from '../timeouts';
import {
  AuditBudget,
  AuditLog,
  LeakAuditBudgetError,
  LeakAuditStallError,
  WATCHED_CDP_EVENTS,
  WATCHED_PAGE_EVENTS,
  blankPageQueryObjectsProbe,
  bounded,
  callCdp,
  createAuditContext,
  liveObjects,
  raceTimeout,
  readDocumentCounts,
  readSnapshot,
  runStallProbes,
  settledSnapshot,
  shorten,
  watchEvents,
  type AuditContext,
  type CdpSend,
  type DomReading,
  type EventSource,
  type StallProbe,
} from '../leak-audit-cdp';

/** The error a promise rejects with; the test fails when it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the promise to reject');
}

/** A promise that never settles: the call that hangs. */
const never = <T>() =>
  new Promise<T>(() => {
    // no resolve, no reject
  });

/** One real macrotask turn (the clock is fake), so Node can report an unhandled rejection. */
const realTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

type Call = { method: string; params?: Record<string, unknown> };

/** A browser that answers every command the audit sends; `override` replaces the answer to one method. */
function fakeBrowser(
  override: Partial<Record<string, (params: Record<string, unknown> | undefined) => unknown>> = {},
  live: Record<string, number> = { HTMLCanvasElement: 6, OffscreenCanvas: 4, ImageBitmap: 2 }
) {
  const calls: Call[] = [];
  const send: CdpSend = async (method, params) => {
    calls.push({ method, params });
    const replace = override[method];
    if (replace) return replace(params);
    switch (method) {
      case 'HeapProfiler.collectGarbage':
        return {};
      case 'Runtime.getHeapUsage':
        return { usedSize: 11_000_000, totalSize: 20_000_000 };
      case 'Memory.getDOMCounters':
        return { nodes: 300, jsEventListeners: 40, documents: 1 };
      case 'Runtime.evaluate':
        return { result: { objectId: `proto:${String(params?.expression)}` } };
      case 'Runtime.queryObjects':
        return { objects: { objectId: `instances:${String(params?.prototypeObjectId)}` } };
      case 'Runtime.callFunctionOn': {
        const name = /instances:proto:(\w+)\.prototype/.exec(String(params?.objectId))?.[1] ?? '';
        return { result: { value: live[name] ?? -1 } };
      }
      case 'Runtime.releaseObject':
        return {};
      default:
        throw new Error(`unexpected method ${method}`);
    }
  };
  return { send, calls, methods: () => calls.map((call) => call.method) };
}

const DOM: DomReading = { canvases: 6, rows: 1, current: 0 };

function contextFor(
  send: CdpSend,
  extra: {
    budgetMs?: number;
    callTimeoutMs?: number;
    readDom?: () => Promise<DomReading>;
    probes?: StallProbe[];
    settleTimeoutMs?: number;
    probeTimeoutMs?: number;
  } = {}
): AuditContext {
  return createAuditContext({
    send,
    readDom: extra.readDom ?? (async () => DOM),
    pause: async () => undefined,
    budgetMs: extra.budgetMs ?? 100_000,
    callTimeoutMs: extra.callTimeoutMs ?? 30_000,
    settleTimeoutMs: extra.settleTimeoutMs,
    probeTimeoutMs: extra.probeTimeoutMs ?? 2_000,
    stallProbes: () => extra.probes ?? [],
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shorten', () => {
  it('leaves a short value alone and cuts a long one with an ellipsis inside the limit', () => {
    expect(shorten('abc', 10)).toBe('abc');
    expect(shorten('abcdefghij', 10)).toBe('abcdefghij');
    expect(shorten('abcdefghijk', 10)).toBe('abcdefg...');
  });

  it('writes objects as JSON and survives a value JSON cannot hold', () => {
    expect(shorten({ a: 1 })).toBe('{"a":1}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(shorten(circular)).toBe('[object Object]');
    expect(shorten(undefined)).toBe('undefined');
  });
});

describe('raceTimeout', () => {
  it('returns the value and clears its timer when the promise wins', async () => {
    const raced = await raceTimeout(Promise.resolve(7), 1000);
    expect(raced).toEqual({ timedOut: false, value: 7 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a timeout once the limit passes, and not a millisecond before', async () => {
    const pending = raceTimeout(never<number>(), 1000);
    let result: unknown = 'not yet';
    void pending.then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(result).toBe('not yet');
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ timedOut: true });
  });

  it('passes a rejection through and clears its timer', async () => {
    await expect(raceTimeout(Promise.reject(new Error('closed')), 1000)).rejects.toThrow('closed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no unhandled rejection behind when the call fails after the timer won', async () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', listener);
    try {
      let fail: (error: Error) => void = () => undefined;
      const late = new Promise<number>((_resolve, reject) => {
        fail = reject;
      });
      const pending = raceTimeout(late, 10);
      await vi.advanceTimersByTimeAsync(10);
      expect(await pending).toEqual({ timedOut: true });
      fail(new Error('Target page, context or browser has been closed'));
      // Real macrotask turns, so Node has the chance to report an unhandled rejection.
      await realTurn();
      await realTurn();
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('ignores a late success after the timer won, and a late timer after the promise won', async () => {
    let succeed: (value: number) => void = () => undefined;
    const late = new Promise<number>((resolve) => {
      succeed = resolve;
    });
    const pending = raceTimeout(late, 10);
    await vi.advanceTimersByTimeAsync(10);
    succeed(5);
    expect(await pending).toEqual({ timedOut: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('AuditBudget', () => {
  it('counts down from its total on the given clock', () => {
    let now = 1000;
    const budget = new AuditBudget(500, () => now);
    expect(budget.elapsedMs()).toBe(0);
    expect(budget.remainingMs()).toBe(500);
    now += 200;
    expect(budget.elapsedMs()).toBe(200);
    expect(budget.remainingMs()).toBe(300);
    expect(() => budget.assertRemaining('a stroke')).not.toThrow();
  });

  it('throws a labelled error at the exact moment the budget is gone', () => {
    let now = 0;
    const budget = new AuditBudget(500, () => now);
    now = 499;
    expect(() => budget.assertRemaining('block 3')).not.toThrow();
    now = 500;
    expect(() => budget.assertRemaining('block 3')).toThrow(LeakAuditBudgetError);
    expect(() => budget.assertRemaining('block 3')).toThrow(/whole 1 s budget \(1 s elapsed\) before: block 3/);
    try {
      budget.assertRemaining('block 3');
    } catch (error) {
      expect((error as LeakAuditBudgetError).budgetMs).toBe(500);
      expect((error as Error).name).toBe('LeakAuditBudgetError');
    }
  });

  it('refuses a budget that is not positive', () => {
    expect(() => new AuditBudget(0)).toThrow(RangeError);
    expect(() => new AuditBudget(-5)).toThrow(RangeError);
    expect(() => new AuditBudget(Number.NaN)).toThrow(RangeError);
  });
});

describe('AuditLog', () => {
  it('records a call with its start, duration, outcome and the error message', () => {
    let now = 10_000;
    const log = new AuditLog(() => now);
    now += 50;
    const record = log.begin('Runtime.evaluate(X)');
    expect(record).toMatchObject({
      n: 1,
      label: 'Runtime.evaluate(X)',
      startMs: 50,
      durationMs: null,
      outcome: 'pending',
    });
    now += 30;
    log.end(record, 'error', 'closed');
    expect(record).toMatchObject({ durationMs: 30, outcome: 'error', error: 'closed' });
  });

  it('keeps totals for every call and only the newest `keepCalls` of them', () => {
    let now = 0;
    const log = new AuditLog(() => now, 3, 3);
    for (let i = 0; i < 5; i++) {
      const record = log.begin(i % 2 === 0 ? 'a' : 'b');
      now += i === 4 ? 90 : 10;
      log.end(record, i === 1 ? 'timeout' : 'ok');
    }
    const summary = log.summary();
    expect(summary.calls).toBe(5);
    expect(summary.recent.map((call) => call.n)).toEqual([3, 4, 5]);
    expect(summary.byLabel.a).toEqual({ count: 3, totalMs: 110, maxMs: 90, failures: 0 });
    expect(summary.byLabel.b).toEqual({ count: 2, totalMs: 20, maxMs: 10, failures: 1 });
  });

  it('keeps the newest events and shortens a long detail', () => {
    let now = 0;
    const log = new AuditLog(() => now, 3, 2);
    log.event('cdp Inspector.detached', 'one');
    now = 5;
    log.event('page crash', 'two');
    now = 9;
    log.event('page close', 'x'.repeat(500));
    const events = log.summary().events;
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ atMs: 5, source: 'page crash', detail: 'two' });
    expect(events[1]!.detail).toHaveLength(200);
    expect(events[1]!.detail.endsWith('...')).toBe(true);
  });

  it('describes the newest calls, and says a call is still pending', () => {
    let now = 0;
    const log = new AuditLog(() => now);
    const done = log.begin('HeapProfiler.collectGarbage');
    now = 40;
    log.end(done, 'ok');
    log.begin('Runtime.queryObjects(X.prototype)');
    expect(log.describeRecent(2)).toBe(
      '#1 HeapProfiler.collectGarbage at +0 ms: ok, 40 ms; #2 Runtime.queryObjects(X.prototype) at +40 ms: pending, still pending'
    );
    expect(log.describeRecent(1)).toBe('#2 Runtime.queryObjects(X.prototype) at +40 ms: pending, still pending');
  });

  it('writes itself into a report through JSON.stringify, with the stall it recorded', () => {
    const log = new AuditLog(() => 0);
    log.recordStall('Runtime.queryObjects(X.prototype)', 30_000, 'the empty document', { page: 'answered' });
    const parsed = JSON.parse(JSON.stringify({ cdp: log })) as { cdp: { calls: number; stall: unknown } };
    expect(parsed.cdp.calls).toBe(0);
    expect(parsed.cdp.stall).toEqual({
      label: 'Runtime.queryObjects(X.prototype)',
      timeoutMs: 30_000,
      phase: 'the empty document',
      diagnosis: { page: 'answered' },
    });
  });

  it('returns summary copies, so a later call cannot rewrite what was already reported', () => {
    const log = new AuditLog(() => 0);
    const record = log.begin('a');
    const before = log.summary();
    log.end(record, 'ok');
    expect(before.recent[0]!.outcome).toBe('pending');
    expect(log.summary().recent[0]!.outcome).toBe('ok');
  });
});

describe('watchEvents', () => {
  function emitter() {
    const listeners = new Map<string, (payload: unknown) => void>();
    const source: EventSource = {
      on(event, listener) {
        listeners.set(event, listener);
        return source;
      },
    };
    return { source, emit: (event: string, payload?: unknown) => listeners.get(event)?.(payload), listeners };
  }

  it('subscribes to every named event and logs it under the prefix', () => {
    const { source, emit, listeners } = emitter();
    const log = new AuditLog(() => 0);
    watchEvents(source, WATCHED_CDP_EVENTS, log, 'cdp ');
    expect([...listeners.keys()]).toEqual([...WATCHED_CDP_EVENTS]);
    emit('Inspector.targetCrashed');
    emit('Runtime.exceptionThrown', { text: 'boom' });
    expect(log.summary().events).toEqual([
      { atMs: 0, source: 'cdp Inspector.targetCrashed', detail: '' },
      { atMs: 0, source: 'cdp Runtime.exceptionThrown', detail: '{"text":"boom"}' },
    ]);
  });

  it('watches the page events that mean the page went away', () => {
    expect([...WATCHED_PAGE_EVENTS]).toEqual(['crash', 'close', 'pageerror']);
    expect([...WATCHED_CDP_EVENTS]).toContain('Inspector.targetCrashed');
    expect([...WATCHED_CDP_EVENTS]).toContain('Runtime.executionContextDestroyed');
  });
});

describe('runStallProbes', () => {
  it('describes an answer, a silence and a failure, and asks every probe at once', async () => {
    const probes: StallProbe[] = [
      { name: 'quick', run: async () => 2 },
      { name: 'silent', run: () => never() },
      {
        name: 'slow',
        run: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('late but in time'), 1500);
          }),
      },
      { name: 'broken', run: async () => Promise.reject(new Error('session closed')) },
      {
        name: 'throws at once',
        run: () => {
          throw new Error('no page');
        },
      },
    ];
    const pending = runStallProbes(probes, 2000);
    await vi.advanceTimersByTimeAsync(2000);
    const answers = await pending;
    expect(answers.quick).toBe('answered in 0 ms: 2');
    expect(answers.silent).toBe('no answer in 2000 ms');
    expect(answers.slow).toBe('answered in 1500 ms: late but in time');
    expect(answers.broken).toBe('failed after 0 ms: session closed');
    expect(answers['throws at once']).toBe('failed after 0 ms: no page');
  });

  it('takes as long as the slowest probe, not the sum of them', async () => {
    const started = Date.now();
    const probes: StallProbe[] = [1, 2, 3].map((n) => ({ name: `p${n}`, run: () => never() }));
    const pending = runStallProbes(probes, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(Date.now() - started).toBe(1000);
  });

  it('answers with an empty record when there is nothing to ask', async () => {
    expect(await runStallProbes([], 1000)).toEqual({});
  });
});

describe('blankPageQueryObjectsProbe', () => {
  it('asks a blank page the same three questions, counts the objects and closes the page', async () => {
    const browser = fakeBrowser({}, { Map: 9 });
    const close = vi.fn(async () => undefined);
    const probe = blankPageQueryObjectsProbe(async () => ({ send: browser.send, close }), 'Map');
    expect(probe.name).toBe('control: blank page, Runtime.queryObjects(Map.prototype)');
    expect(await probe.run()).toBe('9 live objects');
    expect(browser.calls).toEqual([
      { method: 'Runtime.evaluate', params: { expression: 'Map.prototype' } },
      { method: 'Runtime.queryObjects', params: { prototypeObjectId: 'proto:Map.prototype' } },
      {
        method: 'Runtime.callFunctionOn',
        params: {
          objectId: 'instances:proto:Map.prototype',
          functionDeclaration: 'function() { return this.length; }',
          returnByValue: true,
        },
      },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the page and reports the failure when a step fails or returns nothing', async () => {
    const close = vi.fn(async () => undefined);
    const noPrototype = fakeBrowser({ 'Runtime.evaluate': () => ({ result: {} }) });
    await expect(
      blankPageQueryObjectsProbe(async () => ({ send: noPrototype.send, close }), 'Map').run()
    ).rejects.toThrow('Map.prototype has no object id on a blank page');
    const noArray = fakeBrowser({ 'Runtime.queryObjects': () => ({ objects: {} }) });
    await expect(blankPageQueryObjectsProbe(async () => ({ send: noArray.send, close }), 'Map').run()).rejects.toThrow(
      'queryObjects returned no array on a blank page'
    );
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('does not let a failing close replace the answer', async () => {
    const browser = fakeBrowser({}, { Map: 1 });
    const probe = blankPageQueryObjectsProbe(
      async () => ({ send: browser.send, close: () => Promise.reject(new Error('already closed')) }),
      'Map'
    );
    expect(await probe.run()).toBe('1 live objects');
  });
});

describe('createAuditContext', () => {
  const base = { send: fakeBrowser().send, readDom: async () => DOM, pause: async () => undefined };

  it('fills in the settle and probe defaults and starts before the first reading', () => {
    const context = createAuditContext({ ...base, budgetMs: 360_000, callTimeoutMs: 30_000 });
    expect(context.settleTimeoutMs).toBe(20_000);
    expect(context.settlePollMs).toBe(250);
    expect(context.probeTimeoutMs).toBe(5_000);
    expect(context.stallProbes()).toEqual([]);
    expect(context.phase).toBe('before the first reading');
    expect(context.budget.totalMs).toBe(360_000);
  });

  it('refuses a per-call limit that is not below the budget, or not positive', () => {
    expect(() => createAuditContext({ ...base, budgetMs: 1000, callTimeoutMs: 1000 })).toThrow(
      /must be below the whole budget/
    );
    expect(() => createAuditContext({ ...base, budgetMs: 1000, callTimeoutMs: 0 })).toThrow(/must be positive/);
    expect(() => createAuditContext({ ...base, budgetMs: 1000, callTimeoutMs: 999 })).not.toThrow();
  });
});

describe('bounded and callCdp', () => {
  it('returns the value, logs the call as ok and sends the method and params unchanged', async () => {
    const browser = fakeBrowser();
    const context = contextFor(browser.send);
    const reply = await callCdp(context, 'Runtime.getHeapUsage', 'Runtime.getHeapUsage');
    expect(reply).toEqual({ usedSize: 11_000_000, totalSize: 20_000_000 });
    await callCdp(context, 'Runtime.evaluate(X.prototype)', 'Runtime.evaluate', { expression: 'X.prototype' });
    expect(browser.calls[1]).toEqual({ method: 'Runtime.evaluate', params: { expression: 'X.prototype' } });
    expect(context.log.summary().byLabel['Runtime.getHeapUsage']).toMatchObject({ count: 1, failures: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turns a call that never returns into a stall error that names it, after exactly the limit', async () => {
    const context = contextFor(() => never(), { callTimeoutMs: 30_000 });
    context.phase = 'the empty document';
    const pending = callCdp(context, 'Runtime.queryObjects(HTMLCanvasElement.prototype)', 'Runtime.queryObjects', {});
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const error = (await outcome) as LeakAuditStallError;
    expect(error).toBeInstanceOf(LeakAuditStallError);
    expect(error.name).toBe('LeakAuditStallError');
    expect(error.label).toBe('Runtime.queryObjects(HTMLCanvasElement.prototype)');
    expect(error.timeoutMs).toBe(30_000);
    expect(error.message).toContain(
      '[the empty document] Runtime.queryObjects(HTMLCanvasElement.prototype) did not return in 30000 ms'
    );
    expect(error.message).toContain('call #1, 30 s into the audit');
    expect(error.message).toContain('#1 Runtime.queryObjects(HTMLCanvasElement.prototype) at +0 ms: timeout, 30000 ms');
    expect(error.message).toContain('Stall probes: none configured');
    expect(context.log.summary().stall).toMatchObject({
      label: 'Runtime.queryObjects(HTMLCanvasElement.prototype)',
      timeoutMs: 30_000,
      phase: 'the empty document',
    });
    expect(context.log.summary().byLabel['Runtime.queryObjects(HTMLCanvasElement.prototype)']).toMatchObject({
      count: 1,
      failures: 1,
    });
  });

  it('puts the answers of the stall probes into the error and the log', async () => {
    const probes: StallProbe[] = [
      { name: 'same page, Runtime.evaluate(1 + 1)', run: async () => 2 },
      { name: 'blank page, Runtime.queryObjects', run: () => never() },
    ];
    const context = contextFor(() => never(), { callTimeoutMs: 1000, probes, probeTimeoutMs: 500 });
    const outcome = callCdp(context, 'X', 'X').then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(1000 + 500);
    const error = (await outcome) as LeakAuditStallError;
    expect(error.diagnosis).toEqual({
      'same page, Runtime.evaluate(1 + 1)': 'answered in 0 ms: 2',
      'blank page, Runtime.queryObjects': 'no answer in 500 ms',
    });
    expect(error.message).toContain(
      'Stall probes: same page, Runtime.evaluate(1 + 1): answered in 0 ms: 2 | blank page, Runtime.queryObjects: no answer in 500 ms'
    );
    expect(context.log.summary().stall!.diagnosis).toEqual(error.diagnosis);
  });

  it('still fails with a stall error when building the probes throws', async () => {
    const context = contextFor(() => never(), { callTimeoutMs: 1000 });
    context.stallProbes = () => {
      throw new Error('no browser handle');
    };
    const outcome = callCdp(context, 'X', 'X').then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(1000);
    const error = (await outcome) as LeakAuditStallError;
    expect(error).toBeInstanceOf(LeakAuditStallError);
    expect(error.diagnosis).toEqual({ 'building the probes': 'failed: no browser handle' });
  });

  it('wraps an ordinary failure with the call, the phase and the original as the cause', async () => {
    const closed = new Error('Target page, context or browser has been closed');
    const context = contextFor(async () => Promise.reject(closed));
    context.phase = 'block 4';
    const error = await rejectionOf(callCdp(context, 'HeapProfiler.collectGarbage', 'HeapProfiler.collectGarbage'));
    expect(error).not.toBeInstanceOf(LeakAuditStallError);
    expect(error.message).toBe(
      '[block 4] HeapProfiler.collectGarbage failed after 0 ms: Target page, context or browser has been closed'
    );
    expect(error.cause).toBe(closed);
    expect(context.log.summary().recent[0]).toMatchObject({ outcome: 'error', error: closed.message });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wraps a failure that is not an Error, and one thrown before a promise exists', async () => {
    const context = contextFor(() => {
      throw 'plain string';
    });
    await expect(callCdp(context, 'X', 'X')).rejects.toThrow(
      '[before the first reading] X failed after 0 ms: plain string'
    );
  });

  it('does not start a call once the budget is spent, and says which step was refused', async () => {
    const browser = fakeBrowser();
    const context = contextFor(browser.send, { budgetMs: 10_000, callTimeoutMs: 1000 });
    context.phase = 'block 9';
    vi.setSystemTime(Date.now() + 10_000);
    await expect(callCdp(context, 'Runtime.getHeapUsage', 'Runtime.getHeapUsage')).rejects.toThrow(
      LeakAuditBudgetError
    );
    await expect(callCdp(context, 'Runtime.getHeapUsage', 'Runtime.getHeapUsage')).rejects.toThrow(
      'before: Runtime.getHeapUsage (block 9)'
    );
    expect(browser.calls).toEqual([]);
  });

  it('limits a call to what is left of the budget when that is less than the per-call limit', async () => {
    const context = contextFor(() => never(), { budgetMs: 100_000, callTimeoutMs: 30_000 });
    vi.setSystemTime(Date.now() + 96_000);
    const outcome = callCdp(context, 'X', 'X').then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(4_000);
    const error = (await outcome) as LeakAuditStallError;
    expect(error).toBeInstanceOf(LeakAuditStallError);
    expect(error.timeoutMs).toBe(4_000);
  });

  it('bounds any async step, such as the in-page counts, and names it', async () => {
    const context = contextFor(fakeBrowser().send, { callTimeoutMs: 1000 });
    const outcome = bounded(context, 'page.evaluate(document counts)', () => never()).then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(((await outcome) as LeakAuditStallError).label).toBe('page.evaluate(document counts)');
  });
});

describe('liveObjects', () => {
  it('evaluates the prototype, queries its objects, counts them, and releases the array and then the prototype', async () => {
    const browser = fakeBrowser();
    const context = contextFor(browser.send);
    expect(await liveObjects(context, 'OffscreenCanvas')).toBe(4);
    expect(browser.calls).toEqual([
      { method: 'Runtime.evaluate', params: { expression: 'OffscreenCanvas.prototype' } },
      { method: 'Runtime.queryObjects', params: { prototypeObjectId: 'proto:OffscreenCanvas.prototype' } },
      {
        method: 'Runtime.callFunctionOn',
        params: {
          objectId: 'instances:proto:OffscreenCanvas.prototype',
          functionDeclaration: 'function() { return this.length; }',
          returnByValue: true,
        },
      },
      { method: 'Runtime.releaseObject', params: { objectId: 'instances:proto:OffscreenCanvas.prototype' } },
      { method: 'Runtime.releaseObject', params: { objectId: 'proto:OffscreenCanvas.prototype' } },
    ]);
  });

  it('reports the stalled queryObjects by name and sends nothing after it, instead of a release error', async () => {
    const browser = fakeBrowser({ 'Runtime.queryObjects': () => never() });
    const context = contextFor(browser.send, { callTimeoutMs: 30_000 });
    context.phase = 'the empty document';
    const outcome = liveObjects(context, 'HTMLCanvasElement').then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = (await outcome) as LeakAuditStallError;
    expect(error).toBeInstanceOf(LeakAuditStallError);
    expect(error.label).toBe('Runtime.queryObjects(HTMLCanvasElement.prototype)');
    expect(browser.methods()).toEqual(['Runtime.evaluate', 'Runtime.queryObjects']);
  });

  it('keeps the original failure when the cleanup release fails too', async () => {
    const browser = fakeBrowser({
      'Runtime.callFunctionOn': () => {
        throw new Error('Cannot find context with specified id');
      },
      'Runtime.releaseObject': () => {
        throw new Error('Target page, context or browser has been closed');
      },
    });
    const context = contextFor(browser.send);
    const error = await rejectionOf(liveObjects(context, 'ImageBitmap'));
    expect(error.message).toContain('Runtime.callFunctionOn(ImageBitmap instances length) failed');
    expect(error.message).toContain('Cannot find context with specified id');
    expect(error.message).not.toContain('closed');
    // Both handles were still given back, best effort.
    expect(browser.methods().filter((method) => method === 'Runtime.releaseObject')).toHaveLength(2);
  });

  it('fails loudly when releasing a handle fails after the measurement itself worked', async () => {
    const browser = fakeBrowser({
      'Runtime.releaseObject': () => {
        throw new Error('Target page, context or browser has been closed');
      },
    });
    const context = contextFor(browser.send);
    await expect(liveObjects(context, 'ImageBitmap')).rejects.toThrow(
      /Runtime\.releaseObject\(ImageBitmap instances\) failed .* has been closed/
    );
  });

  it('names the call when a reply has no object id or no length', async () => {
    await expect(
      liveObjects(
        contextFor(fakeBrowser({ 'Runtime.evaluate': () => ({ result: { type: 'undefined' } }) }).send),
        'ImageBitmap'
      )
    ).rejects.toThrow('ImageBitmap.prototype: the reply has no string at result.objectId');
    await expect(
      liveObjects(contextFor(fakeBrowser({ 'Runtime.queryObjects': () => ({}) }).send), 'ImageBitmap')
    ).rejects.toThrow('queryObjects(ImageBitmap): the reply has no string at objects.objectId');
    await expect(
      liveObjects(
        contextFor(fakeBrowser({ 'Runtime.callFunctionOn': () => ({ result: { value: 'three' } }) }).send),
        'ImageBitmap'
      )
    ).rejects.toThrow('ImageBitmap instances length: the reply has no number at result.value');
  });
});

describe('readSnapshot', () => {
  it('collects garbage first, then reads the heap, the DOM counters, the page and the three live counts, in that order', async () => {
    const browser = fakeBrowser();
    const dom = vi.fn(async () => ({ canvases: 7, rows: 3, current: 2 }));
    const context = contextFor(browser.send, { readDom: dom });
    const snapshot = await readSnapshot(context);
    expect(snapshot).toEqual({
      heapUsedBytes: 11_000_000,
      domNodes: 300,
      listeners: 40,
      domCanvases: 7,
      liveHtmlCanvas: 6,
      liveOffscreenCanvas: 4,
      liveImageBitmap: 2,
      historyRows: 3,
      currentFromNewest: 2,
    });
    expect(browser.methods().slice(0, 3)).toEqual([
      'HeapProfiler.collectGarbage',
      'Runtime.getHeapUsage',
      'Memory.getDOMCounters',
    ]);
    const queried = browser.calls
      .filter((call) => call.method === 'Runtime.evaluate')
      .map((call) => call.params?.expression);
    expect(queried).toEqual(['HTMLCanvasElement.prototype', 'OffscreenCanvas.prototype', 'ImageBitmap.prototype']);
    expect(dom).toHaveBeenCalledTimes(1);
  });

  it('names the reply when the heap usage is malformed', async () => {
    const browser = fakeBrowser({ 'Runtime.getHeapUsage': () => ({ totalSize: 5 }) });
    await expect(readSnapshot(contextFor(browser.send))).rejects.toThrow(
      'Runtime.getHeapUsage: the reply has no number at usedSize'
    );
  });

  it('bounds the in-page read like every protocol call', async () => {
    const context = contextFor(fakeBrowser().send, { readDom: () => never(), callTimeoutMs: 1000 });
    const outcome = readSnapshot(context).then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(((await outcome) as LeakAuditStallError).label).toBe('page.evaluate(document counts)');
  });
});

describe('settledSnapshot', () => {
  it('returns the second reading when it agrees with the first on everything but the heap', async () => {
    let heap = 11_000_000;
    const browser = fakeBrowser({
      'Runtime.getHeapUsage': () => ({ usedSize: (heap += 4096) }),
    });
    const pauses: number[] = [];
    const context = contextFor(browser.send);
    context.pause = async (ms) => {
      pauses.push(ms);
    };
    const snapshot = await settledSnapshot(context, 'the empty document');
    expect(snapshot.heapUsedBytes).toBe(11_000_000 + 2 * 4096);
    expect(pauses).toEqual([250]);
    expect(context.phase).toBe('the empty document');
  });

  it('reads again while the page is still changing, and returns once two readings agree', async () => {
    const rows = [1, 2, 3, 3, 3];
    let index = 0;
    const context = contextFor(fakeBrowser().send, {
      readDom: async () => ({ canvases: 6, rows: rows[Math.min(index++, rows.length - 1)]!, current: 0 }),
    });
    const snapshot = await settledSnapshot(context, 'block 1');
    expect(snapshot.historyRows).toBe(3);
    expect(index).toBe(4);
  });

  it('fails with the two readings when the page never stops changing within the settle limit', async () => {
    let rows = 0;
    const context = contextFor(fakeBrowser().send, {
      readDom: async () => ({ canvases: 6, rows: ++rows, current: 0 }),
      settleTimeoutMs: 1000,
    });
    context.pause = async (ms) => {
      vi.setSystemTime(Date.now() + ms * 2);
    };
    await expect(settledSnapshot(context, 'churn batch 2')).rejects.toThrow(
      /^churn batch 2: the page did not stop changing in 1000 ms: \{.*"historyRows":\d+.*\} then \{.*"historyRows":\d+.*\}$/
    );
  });

  it('names the phase in a stall that happens inside it', async () => {
    const browser = fakeBrowser({ 'Runtime.queryObjects': () => never() });
    const context = contextFor(browser.send, { callTimeoutMs: 5_000 });
    const outcome = settledSnapshot(context, 'the empty document').then(
      () => 'resolved',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const error = (await outcome) as LeakAuditStallError;
    expect(error.message).toContain(
      '[the empty document] Runtime.queryObjects(HTMLCanvasElement.prototype) did not return in 5000 ms'
    );
  });

  it('stops at the budget between readings rather than polling past it', async () => {
    let rows = 0;
    const context = contextFor(fakeBrowser().send, {
      budgetMs: 10_000,
      callTimeoutMs: 1000,
      readDom: async () => ({ canvases: 6, rows: ++rows, current: 0 }),
      settleTimeoutMs: 1_000_000,
    });
    context.pause = async () => {
      vi.setSystemTime(Date.now() + 4_000);
    };
    await expect(settledSnapshot(context, 'rewound')).rejects.toThrow(LeakAuditBudgetError);
  });
});

describe('readDocumentCounts', () => {
  const marked = { querySelector: (selector: string) => (selector === '[title="Current state"]' ? {} : null) };
  const plain = { querySelector: () => null };
  const stubRows = (rows: unknown[]) =>
    vi.stubGlobal('document', {
      querySelectorAll: (selector: string) =>
        selector === 'canvas' ? [{}, {}, {}] : selector === 'li[title="Click to go back to this state"]' ? rows : [],
    });

  it('counts canvases and history rows and finds the row marked as the current state, counted from the newest', () => {
    // The panel lists its rows oldest first, so the second row from the end is one before the newest.
    stubRows([plain, plain, marked, plain]);
    try {
      expect(readDocumentCounts()).toEqual({ canvases: 3, rows: 4, current: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('answers 0 when the newest row, the last one, carries the marker, and rows - 1 when the opening row does', () => {
    stubRows([plain, plain, marked]);
    try {
      expect(readDocumentCounts().current).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    stubRows([marked, plain, plain]);
    try {
      expect(readDocumentCounts().current).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('answers -1 for the marker when no row carries it', () => {
    vi.stubGlobal('document', {
      querySelectorAll: (selector: string) => (selector === 'canvas' ? [] : [{ querySelector: () => null }]),
    });
    try {
      expect(readDocumentCounts()).toEqual({ canvases: 0, rows: 1, current: -1 });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the nested limits of the audit', () => {
  /** The 20 minute global timeout of a Linux or Windows CI shard (`playwright.config.ts`). */
  const SHARD_LIMIT_MS = 20 * 60_000;

  it('puts one call inside the budget, and the budget inside the test timeout with a minute to spare', () => {
    expect(LEAK_AUDIT_CDP_CALL_TIMEOUT_MS).toBeGreaterThan(0);
    expect(LEAK_AUDIT_CDP_CALL_TIMEOUT_MS).toBeLessThan(LEAK_AUDIT_BUDGET_MS);
    expect(LEAK_AUDIT_TEST_TIMEOUT_MS - LEAK_AUDIT_BUDGET_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('keeps the whole test, retry excluded, well under the shard limit and over the measured 126 s run', () => {
    expect(LEAK_AUDIT_TEST_TIMEOUT_MS).toBeLessThanOrEqual(SHARD_LIMIT_MS / 2);
    expect(LEAK_AUDIT_BUDGET_MS).toBeLessThanOrEqual(SHARD_LIMIT_MS / 3);
    expect(LEAK_AUDIT_BUDGET_MS).toBeGreaterThanOrEqual(2 * 126_000);
  });

  it('allows a call at least ten times the slowest healthy one measured (303 ms)', () => {
    expect(LEAK_AUDIT_CDP_CALL_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 303);
  });
});

describe('the leak audit spec', () => {
  const spec = readFileSync(fileURLToPath(new URL('../../gpu-harness-leak-audit.spec.ts', import.meta.url)), 'utf8');

  it('never retries, and runs under the audit budget plus its margin', () => {
    expect(spec).toContain('test.describe.configure({ retries: 0 });');
    expect(spec).toContain('test.setTimeout(LEAK_AUDIT_TEST_TIMEOUT_MS);');
  });

  it('takes every reading through the bounded helper, never straight from the session', () => {
    expect(spec).toContain('createAuditContext({');
    expect(spec).toContain('budgetMs: LEAK_AUDIT_BUDGET_MS,');
    expect(spec).toContain('callTimeoutMs: LEAK_AUDIT_CDP_CALL_TIMEOUT_MS,');
    // The measurement calls live in leak-audit-cdp.ts; the spec only wraps the session and asks the stall probes.
    for (const method of [
      'Runtime.queryObjects',
      'HeapProfiler.collectGarbage',
      'Memory.getDOMCounters',
      'Runtime.releaseObject',
    ]) {
      expect(spec, `${method} must be called only through the helper`).not.toMatch(
        new RegExp(`send\\(\\s*'${method}'`)
      );
    }
    expect(spec).not.toMatch(/settledSnapshot\(page/);
    expect(spec).not.toMatch(/readSnapshot\(page/);
  });

  it('checks the budget in every long loop that sends no protocol call of its own', () => {
    expect(spec.match(/audit\.budget\.assertRemaining\(/g)?.length).toBeGreaterThanOrEqual(5);
  });
});
