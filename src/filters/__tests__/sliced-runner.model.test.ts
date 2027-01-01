import { describe, expect, it, vi } from 'vitest';

import { runSliced, type SlicedJob, type SlicedRunOptions } from '../sliced-runner.ts';

/**
 * An independent model of `runSliced` under cancellation (PEWORK-1587). The contract, written before the module was read:
 *
 *  - Units run once each, in index order, until the run is done or cancelled; a slice runs at least one unit and stops
 *    when the budget is spent or the signal is aborted. No unit runs after an abort has been seen.
 *  - A cancelled run resolves `{ status: 'cancelled', unitsDone, slices }`, never calls `result()`, never yields after a
 *    cancel that `onProgress` or a unit caused, and settles at once when the cancel arrives while a scheduler wake is
 *    still pending: the wake is not needed. A scheduler failure that happens first rejects with that failure unchanged;
 *    a cancel that is seen first wins over a later failure.
 *  - `dispose` runs exactly once however the run ends. A throwing `dispose` is the run's error when the run had none of
 *    its own; after a failure of the run it is only reported, and the run rejects with that failure (PEWORK-2081).
 *  - Every abort listener the runner adds is removed by the time the run settles, whether it ended by wake, cancel,
 *    failure or a scheduler that never answers; a scheduler that settles after the run has settled changes nothing.
 *
 * Scenarios are random but seeded; the expectation is computed with the model below, never with the module. A scheduler
 * that has not answered is driven by script: wake, fail, cancel, cancel then wake late, cancel then fail late.
 * `PH_SLICED_RUNNER_MODEL_SEEDS` raises the number of scenarios (default 1500).
 */

const SEEDS = Math.max(1, Number(process.env.PH_SLICED_RUNNER_MODEL_SEEDS ?? 1500) || 1500);

type Rnd = () => number;
function mulberry32(seed: number): Rnd {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Lets every promise reaction that is already queued, and the ones those queue, run. No timer is involved. */
async function flush(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

type Scheduler =
  | { mode: 'now' | 'throw' | 'reject-now' | 'abort-throw' | 'abort-reject' | 'abort-resolve' }
  | { mode: 'pending'; action: 'wake' | 'fail' | 'cancel' | 'cancel+late-wake' | 'cancel+late-fail' };

type Scenario = {
  unitCount: number;
  costs: number[];
  budget: number;
  hasSignal: boolean;
  hasProgress: boolean;
  realSignal: boolean;
  preAborted: boolean;
  abortInUnit: number | null;
  abortInProgress: number | null;
  unitThrows: number | null;
  progressThrows: number | null;
  disposeThrows: boolean;
  scheduler: Scheduler[];
};

function scenario(rnd: Rnd): Scenario {
  const unitCount = rnd() < 0.05 ? 0 : 1 + Math.floor(rnd() * 8);
  const span = Math.max(unitCount, 1);
  const hasSignal = rnd() < 0.85;
  const hasProgress = rnd() < 0.9;
  const faulty = rnd() < 0.3;
  const s: Scenario = {
    unitCount,
    costs: Array.from({ length: span }, () => Math.floor(rnd() * 7)),
    budget: [1, 3, 5, 10][Math.floor(rnd() * 4)] ?? 5,
    hasSignal,
    hasProgress,
    realSignal: rnd() < 0.25,
    preAborted: hasSignal && rnd() < 0.06,
    abortInUnit: hasSignal && rnd() < 0.15 ? Math.floor(rnd() * span) : null,
    abortInProgress: hasSignal && hasProgress && rnd() < 0.12 ? Math.floor(rnd() * (span + 1)) : null,
    unitThrows: rnd() < (faulty ? 0.08 : 0.02) ? Math.floor(rnd() * span) : null,
    progressThrows: hasProgress && rnd() < (faulty ? 0.06 : 0.02) ? Math.floor(rnd() * (span + 1)) : null,
    disposeThrows: rnd() < 0.04,
    scheduler: [],
  };
  if (rnd() < 0.03) s.budget = [0, -1, Number.NaN][Math.floor(rnd() * 3)] ?? 0;
  if (rnd() < 0.02) s.unitCount = [-1, 1.5, Number.NaN][Math.floor(rnd() * 3)] ?? -1;
  for (let j = 0; j < 9; j++) {
    const v = rnd();
    if (v < 0.4) s.scheduler.push({ mode: 'now' });
    else if (faulty && v < 0.5) s.scheduler.push({ mode: 'throw' });
    else if (faulty && v < 0.58) s.scheduler.push({ mode: 'reject-now' });
    else if (faulty && hasSignal && v < 0.63) s.scheduler.push({ mode: 'abort-throw' });
    else if (faulty && hasSignal && v < 0.68) s.scheduler.push({ mode: 'abort-reject' });
    else if (hasSignal && v < 0.72) s.scheduler.push({ mode: 'abort-resolve' });
    else {
      const actions = hasSignal
        ? (['wake', 'wake', 'fail', 'cancel', 'cancel', 'cancel+late-wake', 'cancel+late-fail'] as const)
        : (['wake', 'fail'] as const);
      s.scheduler.push({ mode: 'pending', action: actions[Math.floor(rnd() * actions.length)] ?? 'wake' });
    }
  }
  return s;
}

type Expected = { ran: number[]; progress: number[]; yields: number } & (
  | { kind: 'rejected'; error: string }
  | { kind: 'cancelled'; unitsDone: number; slices: number }
  | { kind: 'done'; slices: number }
);

function model(s: Scenario): Expected {
  const ran: number[] = [];
  const progress: number[] = [];
  let yields = 0;
  let aborted = s.preAborted;
  const rejected = (error: string): Expected => ({ ran, progress, yields, kind: 'rejected', error });
  if (!Number.isFinite(s.budget) || s.budget <= 0 || !Number.isSafeInteger(s.unitCount) || s.unitCount < 0)
    return rejected('RangeError');
  let clock = 0;
  let done = 0;
  let slices = 0;
  const report = (fraction: number): string | null => {
    if (!s.hasProgress) return null;
    progress.push(fraction);
    const index = progress.length - 1;
    if (s.abortInProgress === index) aborted = true;
    return s.progressThrows === index ? 'progress' : null;
  };
  let problem = report(0);
  if (problem) return rejected(problem);
  if (s.unitCount === 0) {
    problem = report(1);
    if (problem) return rejected(problem);
  }
  const cancelled = (): Expected => ({ ran, progress, yields, kind: 'cancelled', unitsDone: done, slices });
  while (done < s.unitCount) {
    if (aborted) return cancelled();
    const started = clock;
    do {
      ran.push(done);
      clock += s.costs[done] ?? 0;
      if (s.abortInUnit === done) aborted = true;
      if (s.unitThrows === done) return rejected('unit');
      done += 1;
    } while (done < s.unitCount && !aborted && clock - started < s.budget);
    slices += 1;
    if (aborted) return cancelled();
    problem = report(done / s.unitCount);
    if (problem) return rejected(problem);
    if (aborted) return cancelled();
    if (done < s.unitCount) {
      const step: Scheduler = s.scheduler[yields++] ?? { mode: 'now' };
      if (step.mode !== 'pending') {
        if (step.mode === 'throw' || step.mode === 'reject-now') return rejected('scheduler');
        if (step.mode !== 'now') return cancelled();
        continue;
      }
      if (step.action === 'wake') continue;
      if (step.action === 'fail') return rejected('scheduler');
      return cancelled();
    }
  }
  if (aborted) return cancelled();
  return { ran, progress, yields, kind: 'done', slices };
}

type Observed = {
  settled: boolean;
  value: Awaited<ReturnType<typeof runSliced<string>>> | undefined;
  error: string | undefined;
  ran: number[];
  progress: number[];
  yields: number;
  disposed: number;
  resultCalls: number;
  adds: number;
  removes: number;
  settledAfterCancel: boolean[];
  changedByLateSettlement: boolean;
};

async function execute(s: Scenario): Promise<Observed> {
  const trace = { ran: [] as number[], progress: [] as number[], yields: 0, disposed: 0, resultCalls: 0, clock: 0 };
  const listeners: Array<() => void> = [];
  let adds = 0;
  let removes = 0;
  let abort: () => void = () => undefined;
  let signal: AbortSignal | undefined;
  if (s.hasSignal) {
    if (s.realSignal) {
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      signal = controller.signal;
      abort = () => controller.abort();
      listeners.push(() => {
        adds = add.mock.calls.length;
        removes = remove.mock.calls.length;
        add.mockRestore();
        remove.mockRestore();
      });
    } else {
      const live: Array<(event: unknown) => void> = [];
      const double = {
        aborted: false,
        addEventListener(type: string, fn: (event: unknown) => void) {
          if (type !== 'abort') return;
          adds += 1;
          live.push(fn);
        },
        removeEventListener(type: string, fn: (event: unknown) => void) {
          if (type !== 'abort') return;
          removes += 1;
          const at = live.indexOf(fn);
          if (at >= 0) live.splice(at, 1);
        },
      };
      signal = double as unknown as AbortSignal;
      abort = () => {
        if (double.aborted) return;
        double.aborted = true;
        for (const fn of [...live]) if (live.includes(fn)) fn({ type: 'abort' });
      };
      listeners.push(() => {
        if (live.length !== 0) adds = Number.NaN; // a listener is still registered
      });
    }
    if (s.preAborted) abort();
  }
  let pending: { resolve: () => void; reject: (e: Error) => void; action: string } | null = null;
  const job: SlicedJob<string> = {
    unitCount: s.unitCount,
    runUnit: (index) => {
      trace.ran.push(index);
      trace.clock += s.costs[index] ?? 0;
      if (s.abortInUnit === index) abort();
      if (s.unitThrows === index) throw new Error('unit');
    },
    result: () => {
      trace.resultCalls += 1;
      return 'value';
    },
    dispose: () => {
      trace.disposed += 1;
      if (s.disposeThrows) throw new Error('dispose');
    },
  };
  const options: SlicedRunOptions = {
    now: () => trace.clock,
    sliceBudgetMs: s.budget,
    yieldToEventLoop: () => {
      const step: Scheduler = s.scheduler[trace.yields++] ?? { mode: 'now' };
      if (step.mode === 'now') return Promise.resolve();
      if (step.mode === 'pending') {
        const action = step.action;
        return new Promise<void>((resolve, reject) => {
          pending = { resolve, reject, action };
        });
      }
      if (step.mode === 'throw') throw new Error('scheduler');
      if (step.mode === 'reject-now') return Promise.reject(new Error('scheduler'));
      if (step.mode === 'abort-throw') {
        abort();
        throw new Error('scheduler');
      }
      if (step.mode === 'abort-reject') {
        abort();
        return Promise.reject(new Error('scheduler'));
      }
      abort();
      return Promise.resolve();
    },
    ...(signal ? { signal } : {}),
    ...(s.hasProgress
      ? {
          onProgress: (fraction: number) => {
            const index = trace.progress.length;
            trace.progress.push(fraction);
            if (s.abortInProgress === index) abort();
            if (s.progressThrows === index) throw new Error('progress');
          },
        }
      : {}),
  };
  let settled: { ok: Observed['value'] } | { err: Error } | null = null;
  void runSliced(job, options).then(
    (value) => (settled = { ok: value }),
    (error: unknown) => (settled = { err: error as Error })
  );
  await flush();
  const settledAfterCancel: boolean[] = [];
  const late: Array<() => void> = [];
  for (let guard = 0; settled === null && pending !== null && guard < 40; guard++) {
    const step = pending as { resolve: () => void; reject: (e: Error) => void; action: string };
    pending = null;
    if (step.action === 'wake') step.resolve();
    else if (step.action === 'fail') step.reject(new Error('scheduler'));
    else {
      abort();
      await flush();
      settledAfterCancel.push(settled !== null);
      late.push(step.action === 'cancel+late-fail' ? () => step.reject(new Error('late')) : () => step.resolve());
    }
    await flush();
  }
  const before = JSON.stringify([trace.ran, trace.disposed, trace.resultCalls, trace.yields]);
  for (const settle of late) settle();
  await flush();
  const changedByLateSettlement =
    before !== JSON.stringify([trace.ran, trace.disposed, trace.resultCalls, trace.yields]);
  for (const finish of listeners) finish();
  const result = settled as { ok: Observed['value'] } | { err: Error } | null;
  return {
    settled: result !== null,
    value: result !== null && 'ok' in result ? result.ok : undefined,
    error:
      result !== null && 'err' in result
        ? result.err instanceof RangeError
          ? 'RangeError'
          : result.err.message
        : undefined,
    ran: trace.ran,
    progress: trace.progress,
    yields: trace.yields,
    disposed: trace.disposed,
    resultCalls: trace.resultCalls,
    adds,
    removes,
    settledAfterCancel,
    changedByLateSettlement,
  };
}

describe('sliced runner: model-based cancellation scenarios', () => {
  it(`agrees with the contract model over ${SEEDS} seeded scenarios (scheduler double, signal double and real signal)`, async () => {
    const failures: string[] = [];
    const tally = { cancelled: 0, cancelledWhilePending: 0, done: 0, rejected: 0, failedTwice: 0 };
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let seed = 1; seed <= SEEDS && failures.length < 10; seed++) {
      const s = scenario(mulberry32(seed * 104729 + 7));
      const expected = model(s);
      report.mockClear();
      const actual = await execute(s);
      const fail = (what: string) => failures.push(`scenario ${seed}: ${what}`);
      if (!actual.settled) {
        fail('the run did not settle');
        continue;
      }
      const kind = actual.value ? actual.value.status : 'rejected';
      if (kind === 'cancelled') tally.cancelled += 1;
      else if (kind === 'done') tally.done += 1;
      else tally.rejected += 1;
      if (actual.settledAfterCancel.length) tally.cancelledWhilePending += 1;
      if (actual.disposed !== 1) fail(`disposed ${actual.disposed} times`);
      const second = s.disposeThrows && expected.kind === 'rejected';
      if (second) tally.failedTwice += 1;
      if (report.mock.calls.length !== (second ? 1 : 0))
        fail(`${report.mock.calls.length} reports of a second failure`);
      if (s.disposeThrows) {
        const own = expected.kind === 'rejected' ? expected.error : 'dispose';
        if (actual.error !== own) fail(`with a throwing dispose, ${own}, got ${String(kind)}/${String(actual.error)}`);
      } else {
        if (kind !== expected.kind) fail(`expected ${expected.kind}, got ${kind} ${String(actual.error ?? '')}`);
        else if (expected.kind === 'cancelled' && actual.value?.status === 'cancelled') {
          if (actual.value.unitsDone !== expected.unitsDone || actual.value.slices !== expected.slices)
            fail(`cancelled with ${JSON.stringify(actual.value)}, expected ${JSON.stringify(expected)}`);
        } else if (expected.kind === 'done' && actual.value?.status === 'done') {
          if (actual.value.slices !== expected.slices || actual.value.value !== 'value')
            fail(`done with ${JSON.stringify(actual.value)}`);
        } else if (expected.kind === 'rejected' && actual.error !== expected.error)
          fail(`rejected with ${String(actual.error)}, expected ${expected.error}`);
        if (JSON.stringify(actual.ran) !== JSON.stringify(expected.ran))
          fail(`units ran ${JSON.stringify(actual.ran)}, expected ${JSON.stringify(expected.ran)}`);
        if (JSON.stringify(actual.progress) !== JSON.stringify(expected.progress))
          fail(`progress ${JSON.stringify(actual.progress)}, expected ${JSON.stringify(expected.progress)}`);
        if (actual.yields !== expected.yields)
          fail(`scheduler called ${actual.yields} times, expected ${expected.yields}`);
        if (actual.resultCalls !== (expected.kind === 'done' ? 1 : 0))
          fail(`result() called ${actual.resultCalls} times`);
      }
      if (!(actual.adds === actual.removes)) fail(`abort listeners added ${actual.adds}, removed ${actual.removes}`);
      if (actual.settledAfterCancel.some((settled) => !settled))
        fail('a cancel while the scheduler was pending did not settle the run');
      if (actual.changedByLateSettlement) fail('a scheduler that settled after the run changed the outcome');
    }
    report.mockRestore();
    expect(failures.slice(0, 10)).toEqual([]);
    expect(tally.failedTwice).toBeGreaterThan(0);
    // The sweep must actually reach the interesting endings.
    expect(tally.cancelledWhilePending).toBeGreaterThan(0);
    expect(tally.cancelled).toBeGreaterThan(0);
    expect(tally.done).toBeGreaterThan(0);
    expect(tally.rejected).toBeGreaterThan(0);
  });
});

describe('sliced runner: bookkeeping the first suite leaves open', () => {
  const unitJob = (count: number, hooks: { onUnit?: (index: number) => void } = {}) => {
    const trace = { ran: [] as number[], disposed: 0, results: 0 };
    const job: SlicedJob<string> = {
      unitCount: count,
      runUnit: (index) => {
        trace.ran.push(index);
        hooks.onUnit?.(index);
      },
      result: () => {
        trace.results += 1;
        return 'value';
      },
      dispose: () => {
        trace.disposed += 1;
      },
    };
    return { job, trace };
  };

  it.each(['resolves', 'rejects'] as const)(
    'removes its abort listener exactly once when the scheduler %s after the cancel',
    async (late) => {
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      let wake!: () => void;
      let fail!: (error: Error) => void;
      const gate = new Promise<void>((resolve, reject) => {
        wake = resolve;
        fail = reject;
      });
      const { job, trace } = unitJob(10);
      let clock = 0;
      try {
        const run = runSliced(job, {
          signal: controller.signal,
          sliceBudgetMs: 1,
          now: () => (clock += 2),
          yieldToEventLoop: () => gate,
        });
        let outcome: Awaited<typeof run> | undefined;
        void run.then((value) => (outcome = value));
        await flush();
        controller.abort();
        await flush();
        expect(outcome).toMatchObject({ status: 'cancelled' });
        if (late === 'resolves') wake();
        else fail(new Error('late scheduler failure'));
        await flush();
        expect(add).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledTimes(1);
        expect(trace.disposed).toBe(1);
        expect(trace.results).toBe(0);
      } finally {
        wake();
        add.mockRestore();
        remove.mockRestore();
      }
    }
  );

  it('reports no progress after a unit cancels inside its slice, and does not yield', async () => {
    const controller = new AbortController();
    const progress: number[] = [];
    let yields = 0;
    const { job, trace } = unitJob(5, {
      onUnit: (index) => {
        if (index === 1) controller.abort();
      },
    });
    const outcome = await runSliced(job, {
      signal: controller.signal,
      onProgress: (fraction) => progress.push(fraction),
      yieldToEventLoop: () => {
        yields += 1;
        return Promise.resolve();
      },
    });
    expect(outcome).toEqual({ status: 'cancelled', unitsDone: 2, slices: 1 });
    expect(trace.ran).toEqual([0, 1]);
    expect(progress).toEqual([0]);
    expect(yields).toBe(0);
    expect(trace.disposed).toBe(1);
    expect(trace.results).toBe(0);
  });
});
