/**
 * A cooperative, time-sliced runner for CPU filters that cannot run in one synchronous call
 * (PEWORK-248; ADR 0005, "Median, Surface Blur and Dust and Scratches").
 *
 * ADR 0005 chose synchronous WebGL2 for the Gaussian-class filters and deferred a worker, which
 * waits on asynchronous history (PEWORK-84, PEWORK-89), to the CPU filters. Median, Surface Blur and
 * Dust and Scratches are CPU-only and cost seconds to minutes per megapixel, so until that work
 * exists they run here, on the main thread, in slices: a job is cut into units, the runner runs
 * units until a time budget is spent, hands control back to the event loop so input and painting go
 * on, and carries on. No thread, no shared memory and no asynchronous history are involved.
 *
 * What the runner promises:
 * - **Order and coverage.** Every unit runs once, in index order, unless the run is cancelled.
 * - **The budget is checked after each unit**, and a slice always runs at least one unit. A slice
 *   therefore lasts at most the budget plus the cost of one unit; sizing the units is the job's
 *   business (`studio-bands.ts` sizes them from a cost model).
 * - **Yield between slices**, never inside one, and not after the last (the caller continues at once).
 * - **Progress** is `units done / unit count` after each slice: monotonic, ending at 1 on success.
 * - **Cancel** is an `AbortSignal` read before every slice, between units, after the last slice and
 *   again before the result is handed over. Between slices a Cancel can settle the scheduler wait
 *   without its wake: all units are synchronous, and the scheduler does not own job computation.
 *   A cancelled run resolves with `{ status: 'cancelled' }`; it never calls `job.result()`, so nothing
 *   partial leaves the runner. It cannot interrupt a running unit.
 * - **Release.** `job.dispose()` runs exactly once however the run ends (done, cancelled or a
 *   thrown error), so a cancelled or failed run keeps no buffer alive. A thrown error from a unit,
 *   from `onProgress` or from the scheduler rejects the promise unchanged, also when `dispose` then
 *   throws too: that second error is only reported. A `dispose` that fails on its own rejects the
 *   run, which therefore never answers done or cancelled for buffers it may not have released.
 *
 * The scheduler and the clock are injectable so tests are deterministic. Time never decides pixels:
 * a slower or busier machine changes how many units fit in a slice, not a single output byte.
 */

/** Work a runner interleaves with the event loop. */
export type SlicedJob<T> = Readonly<{
  /** How many units there are; zero is allowed (the result is then immediate). */
  unitCount: number;
  /** Runs unit `index`, 0-based. Called once per index, in order. */
  runUnit: (index: number) => void;
  /** The finished value. Called once, after every unit has run, and never after a cancel. */
  result: () => T;
  /** Drops everything the job holds: its input, its scratch and its partial output. Called once. */
  dispose: () => void;
}>;

export type SlicedRunResult<T> =
  | Readonly<{ status: 'done'; value: T; slices: number }>
  | Readonly<{ status: 'cancelled'; unitsDone: number; slices: number }>;

export type SlicedRunOptions = Readonly<{
  signal?: AbortSignal;
  /** Called with 0 before the first unit and with `done / unitCount` after each slice. */
  onProgress?: (fraction: number) => void;
  /**
   * Hands control to the event loop; `yieldToEventLoop` by default. Only scheduling, not job work
   * or a worker/transport drain: the runner may stop waiting when cancelled.
   */
  yieldToEventLoop?: () => Promise<void>;
  /** Milliseconds; `performance.now()` by default. */
  now?: () => number;
  /** The most one slice runs for, before it yields; `SLICE_BUDGET_MS` by default. */
  sliceBudgetMs?: number;
}>;

/**
 * About one frame at 120 Hz. A slice lasts this long plus at most one unit, so the page can
 * paint and take input about a hundred times a second while a filter runs.
 */
export const SLICE_BUDGET_MS = 10;

type Waiter = () => void;

let channel: MessageChannel | null = null;
let waiting: Waiter[] = [];

/**
 * One macrotask: a `MessageChannel` message where there is one (no 4 ms clamp after the fifth
 * nested call, which `setTimeout(0)` has), else `setTimeout(0)`. Input and rendering are scheduled
 * between macrotasks, which is the point.
 */
export const yieldToEventLoop = (): Promise<void> =>
  new Promise<void>((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    if (channel === null) {
      channel = new MessageChannel();
      channel.port1.onmessage = () => {
        const ready = waiting;
        waiting = [];
        for (const wake of ready) wake();
      };
      // Node keeps its process alive for an open port; a browser has no such method.
      (channel.port1 as unknown as { unref?: () => void }).unref?.();
    }
    waiting.push(resolve);
    channel.port2.postMessage(null);
  });

/**
 * Wait for a scheduler wake or cancellation. The first observed settlement wins; a late scheduler
 * rejection is still observed. Clear the per-wait completion reference and abort listener as
 * soon as either wins, even if the scheduler promise never settles. There is no running job
 * unit at this boundary, so cancellation can safely reach the runner's ordinary dispose path.
 * The filter dialog uses it for its own waits before and after a run, where nothing is computing either.
 */
export function waitForScheduler(yielder: () => Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return yielder();
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let finish: ((failure: { error: unknown } | null) => void) | undefined = (failure) => {
      finish = undefined;
      signal.removeEventListener('abort', onAbort);
      if (failure === null) resolve();
      else reject(failure.error);
    };
    const onAbort = () => {
      // An AbortSignal can receive a synthetic event without actually being aborted.
      if (signal.aborted) finish?.(null);
    };
    signal.addEventListener('abort', onAbort);
    if (signal.aborted) {
      onAbort();
      return;
    }
    try {
      void yielder().then(
        () => finish?.(null),
        (error: unknown) => finish?.({ error })
      );
    } catch (error) {
      finish?.({ error });
    }
  });
}

const clockNow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Dispose of a job. After a run that failed, a failure here must not take the place of the run's own error. */
const disposeJob = (job: Pick<SlicedJob<unknown>, 'dispose'>, runFailed: boolean): void => {
  try {
    job.dispose();
  } catch (error) {
    if (!runFailed) throw error;
    try {
      console.error('A failed filter job could not release its buffers either', error);
    } catch {
      // The run's own error is on its way out; a reporter that fails changes nothing.
    }
  }
};

/** Runs `job` in slices. See the header for the contract. */
export async function runSliced<T>(job: SlicedJob<T>, options: SlicedRunOptions = {}): Promise<SlicedRunResult<T>> {
  const budget = options.sliceBudgetMs ?? SLICE_BUDGET_MS;
  const now = options.now ?? clockNow;
  const yielder = options.yieldToEventLoop ?? yieldToEventLoop;
  const { signal, onProgress } = options;
  let failed = false;
  try {
    if (!Number.isFinite(budget) || budget <= 0) throw new RangeError('The slice budget must be a positive number.');
    if (!Number.isSafeInteger(job.unitCount) || job.unitCount < 0) {
      throw new RangeError('The unit count must be a non-negative integer.');
    }
    let done = 0;
    let slices = 0;
    onProgress?.(0);
    if (job.unitCount === 0) onProgress?.(1);
    while (done < job.unitCount) {
      if (signal?.aborted) return { status: 'cancelled', unitsDone: done, slices };
      const started = now();
      do {
        job.runUnit(done);
        done += 1;
      } while (done < job.unitCount && !signal?.aborted && now() - started < budget);
      slices += 1;
      // Stopped inside the slice: report nothing more and do not yield, just go.
      if (signal?.aborted) return { status: 'cancelled', unitsDone: done, slices };
      onProgress?.(done / job.unitCount);
      if (signal?.aborted) return { status: 'cancelled', unitsDone: done, slices };
      if (done < job.unitCount) await waitForScheduler(yielder, signal);
    }
    if (signal?.aborted) return { status: 'cancelled', unitsDone: done, slices };
    return { status: 'done', value: job.result(), slices };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    disposeJob(job, failed);
  }
}
