import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageChannel as NodeMessageChannel } from 'node:worker_threads';

import { runSliced, SLICE_BUDGET_MS, type SlicedJob, type SlicedRunOptions } from '../sliced-runner.ts';

/**
 * PEWORK-248: the cooperative runner. Time is a fake clock the units advance and the scheduler is a
 * deterministic function that records where the runner yielded, so every claim about slices, budget,
 * progress and cancel is exact and never depends on how fast the machine is.
 */

type Trace = {
  events: string[];
  ran: number[];
  progress: number[];
  yields: number;
  disposed: number;
  resultCalls: number;
  clock: number;
};

/** A job of `count` units; each unit advances the shared fake clock by `cost` ms. */
const makeJob = (
  count: number,
  cost: number,
  trace: Trace,
  hooks: { onUnit?: (index: number) => void } = {}
): SlicedJob<string> => ({
  unitCount: count,
  runUnit: (index) => {
    trace.events.push(`unit${index}`);
    trace.ran.push(index);
    trace.clock += cost;
    hooks.onUnit?.(index);
  },
  result: () => {
    trace.resultCalls += 1;
    return 'result';
  },
  dispose: () => {
    trace.disposed += 1;
  },
});

const makeTrace = (): Trace => ({
  events: [],
  ran: [],
  progress: [],
  yields: 0,
  disposed: 0,
  resultCalls: 0,
  clock: 0,
});

const optionsFor = (trace: Trace, extra: Partial<SlicedRunOptions> = {}): SlicedRunOptions => ({
  now: () => trace.clock,
  yieldToEventLoop: () => {
    trace.yields += 1;
    trace.events.push('yield');
    return Promise.resolve();
  },
  onProgress: (fraction) => {
    trace.progress.push(fraction);
    trace.events.push(`progress${fraction.toFixed(2)}`);
  },
  ...extra,
});

describe('runSliced', () => {
  it('runs every unit once, in order, and returns the job’s result', async () => {
    const trace = makeTrace();
    const outcome = await runSliced(makeJob(9, 1, trace), optionsFor(trace));
    expect(outcome).toEqual({ status: 'done', value: 'result', slices: 1 });
    expect(trace.ran).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(trace.resultCalls).toBe(1);
  });

  it('runs units until the slice budget is spent, then yields: a slice overshoots by at most one unit', async () => {
    const trace = makeTrace();
    // Units of 3 ms against 10 ms: 3, 6, 9 are under budget, the fourth ends the slice at 12 ms.
    const outcome = await runSliced(makeJob(10, 3, trace), optionsFor(trace, { sliceBudgetMs: 10 }));
    expect(outcome).toMatchObject({ status: 'done', slices: 3 });
    expect(trace.events).toEqual([
      'progress0.00',
      'unit0',
      'unit1',
      'unit2',
      'unit3',
      'progress0.40',
      'yield',
      'unit4',
      'unit5',
      'unit6',
      'unit7',
      'progress0.80',
      'yield',
      'unit8',
      'unit9',
      'progress1.00',
    ]);
  });

  it('never runs a slice longer than the budget plus one unit, whatever the unit costs', async () => {
    for (const cost of [0.5, 1, 2.5, 3, 7, 11, 40]) {
      const trace = makeTrace();
      let sliceStart = 0;
      let longest = 0;
      const options = optionsFor(trace, {
        sliceBudgetMs: 10,
        yieldToEventLoop: () => {
          longest = Math.max(longest, trace.clock - sliceStart);
          sliceStart = trace.clock;
          trace.yields += 1;
          return Promise.resolve();
        },
      });
      await runSliced(makeJob(50, cost, trace), options);
      longest = Math.max(longest, trace.clock - sliceStart);
      expect(longest, `unit cost ${cost}`).toBeLessThan(10 + cost);
    }
  });

  it('always runs at least one unit per slice, so a budget below one unit still finishes', async () => {
    const trace = makeTrace();
    const outcome = await runSliced(makeJob(5, 4, trace), optionsFor(trace, { sliceBudgetMs: 0.001 }));
    expect(outcome).toMatchObject({ status: 'done', slices: 5 });
    expect(trace.ran).toEqual([0, 1, 2, 3, 4]);
    expect(trace.yields).toBe(4);
  });

  it('does not stall on a clock that stands still or runs backwards', async () => {
    const frozen = makeTrace();
    expect(await runSliced(makeJob(6, 0, frozen), optionsFor(frozen, { now: () => 5 }))).toMatchObject({
      status: 'done',
      slices: 1,
    });
    const backwards = makeTrace();
    let tick = 100;
    expect(await runSliced(makeJob(6, 0, backwards), optionsFor(backwards, { now: () => (tick -= 1) }))).toMatchObject({
      status: 'done',
      slices: 1,
    });
    expect(backwards.ran).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('yields between slices and never after the last one', async () => {
    const trace = makeTrace();
    const outcome = await runSliced(makeJob(12, 5, trace), optionsFor(trace, { sliceBudgetMs: 10 }));
    if (outcome.status !== 'done') throw new Error('expected a finished run');
    expect(trace.yields).toBe(outcome.slices - 1);
    expect(trace.events.at(-1), 'the last event is the last progress report, not a yield').toMatch(/^progress/);
    // Every unit sits between yields: no yield interrupts a slice.
    const slices = trace.events.join(',').split('yield');
    for (const slice of slices) expect(slice.match(/unit/g)?.length ?? 0).toBeGreaterThan(0);
  });

  it('reports progress as units done over units, from 0 to 1, never going back', async () => {
    const trace = makeTrace();
    await runSliced(makeJob(10, 3, trace), optionsFor(trace, { sliceBudgetMs: 10 }));
    expect(trace.progress).toEqual([0, 0.4, 0.8, 1]);
    for (let i = 1; i < trace.progress.length; i++) {
      expect(trace.progress[i]).toBeGreaterThanOrEqual(trace.progress[i - 1]!);
    }
  });

  it('reports 0 and then 1 for a job with no units, and yields nowhere', async () => {
    const trace = makeTrace();
    const outcome = await runSliced(makeJob(0, 1, trace), optionsFor(trace));
    expect(outcome).toEqual({ status: 'done', value: 'result', slices: 0 });
    expect(trace.progress).toEqual([0, 1]);
    expect(trace.yields).toBe(0);
    expect(trace.disposed).toBe(1);
  });

  it('disposes the job once, after the result has been taken, when the run finishes', async () => {
    const trace = makeTrace();
    await runSliced(makeJob(4, 3, trace), optionsFor(trace, { sliceBudgetMs: 5 }));
    expect(trace.disposed).toBe(1);
    expect(trace.resultCalls).toBe(1);
  });

  describe('Cancel', () => {
    it('before the first unit: nothing runs, the job is released, the result is never asked for', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      controller.abort();
      const outcome = await runSliced(makeJob(5, 1, trace), optionsFor(trace, { signal: controller.signal }));
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 0, slices: 0 });
      expect(trace.ran).toEqual([]);
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('at every slice boundary: the run stops there, resolves cancelled, and releases the job', async () => {
      // The slice count of an uncancelled run, so every boundary is covered.
      const reference = makeTrace();
      const finished = await runSliced(makeJob(10, 3, reference), optionsFor(reference, { sliceBudgetMs: 10 }));
      if (finished.status !== 'done') throw new Error('expected a finished run');
      expect(finished.slices).toBe(3);

      for (let boundary = 1; boundary < finished.slices; boundary++) {
        const trace = makeTrace();
        const controller = new AbortController();
        const options = optionsFor(trace, {
          sliceBudgetMs: 10,
          signal: controller.signal,
          yieldToEventLoop: () => {
            trace.yields += 1;
            // The user presses Cancel while the page is yielded, which is when events can arrive.
            if (trace.yields === boundary) controller.abort();
            return Promise.resolve();
          },
        });
        const outcome = await runSliced(makeJob(10, 3, trace), options);
        expect(outcome, `cancelled at boundary ${boundary}`).toEqual({
          status: 'cancelled',
          unitsDone: boundary * 4,
          slices: boundary,
        });
        expect(trace.ran, `no unit after the cancel at boundary ${boundary}`).toEqual(
          Array.from({ length: boundary * 4 }, (_, i) => i)
        );
        expect(trace.resultCalls, `result never asked for at boundary ${boundary}`).toBe(0);
        expect(trace.disposed, `released at boundary ${boundary}`).toBe(1);
      }
    });

    it('in the middle of a slice: the slice stops after the unit that was running', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      const outcome = await runSliced(
        makeJob(10, 1, trace, { onUnit: (index) => index === 2 && controller.abort() }),
        optionsFor(trace, { signal: controller.signal, sliceBudgetMs: 100 })
      );
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 3, slices: 1 });
      expect(trace.ran).toEqual([0, 1, 2]);
      expect(trace.yields).toBe(0);
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('during the last unit: the finished result is thrown away, not handed over', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      const outcome = await runSliced(
        makeJob(4, 1, trace, { onUnit: (index) => index === 3 && controller.abort() }),
        optionsFor(trace, { signal: controller.signal, sliceBudgetMs: 100 })
      );
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 4, slices: 1 });
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('from the progress report of the last slice: the finished result is thrown away, not handed over', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      const outcome = await runSliced(
        makeJob(4, 1, trace),
        optionsFor(trace, {
          signal: controller.signal,
          sliceBudgetMs: 100,
          onProgress: (fraction) => {
            trace.progress.push(fraction);
            if (fraction === 1) controller.abort();
          },
        })
      );
      expect(trace.progress).toEqual([0, 1]);
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 4, slices: 1 });
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('a job with no units is cancelled too when the signal is already aborted: no result is asked for', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      controller.abort();
      const outcome = await runSliced(makeJob(0, 1, trace), optionsFor(trace, { signal: controller.signal }));
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 0, slices: 0 });
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('leaves the data the job read untouched, because it only ever wrote its own output', async () => {
      const source = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]);
      const copy = source.slice();
      const written: number[] = [];
      let released = false;
      const controller = new AbortController();
      const job: SlicedJob<number[]> = {
        unitCount: 8,
        runUnit: (index) => {
          written.push(source[index]! * 2);
          if (index === 3) controller.abort();
        },
        result: () => written,
        dispose: () => {
          released = true;
          written.length = 0;
        },
      };
      const outcome = await runSliced(job, { signal: controller.signal, yieldToEventLoop: () => Promise.resolve() });
      expect(outcome.status).toBe('cancelled');
      expect([...source]).toEqual([...copy]);
      expect(released).toBe(true);
      expect(written, 'the partial output was dropped with the job').toEqual([]);
    });

    it('aborted inside onProgress at a non-final slice: stops after that progress, does not yield', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      const outcome = await runSliced(
        makeJob(10, 3, trace),
        optionsFor(trace, {
          sliceBudgetMs: 10,
          signal: controller.signal,
          onProgress: (fraction) => {
            trace.progress.push(fraction);
            trace.events.push(`progress${fraction.toFixed(2)}`);
            // Abort at the first slice boundary (after 4 units, fraction 0.4)
            if (fraction >= 0.4) controller.abort();
          },
        })
      );
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 4, slices: 1 });
      expect(trace.ran).toEqual([0, 1, 2, 3]);
      expect(trace.yields).toBe(0);
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it.each(['resolve', 'reject'] as const)(
      'settles while a scheduler is still pending, even if it later %ss',
      async (late) => {
        const trace = makeTrace();
        const controller = new AbortController();
        let release!: () => void;
        let fail!: (error: Error) => void;
        const deferred = new Promise<void>((resolve, reject) => {
          release = resolve;
          fail = reject;
        });
        const add = vi.spyOn(controller.signal, 'addEventListener');
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const run = runSliced(
          makeJob(10, 3, trace),
          optionsFor(trace, {
            signal: controller.signal,
            yieldToEventLoop: () => {
              trace.yields += 1;
              return deferred;
            },
          })
        );
        // Observe a macrotask after cancellation while the scheduler remains deliberately unresolved.
        // Always release the injected gate even on a red-before failure, so this test cannot hang.
        const pending = Symbol('still awaiting scheduler');
        try {
          expect(trace.ran).toEqual([0, 1, 2, 3]);
          expect(trace.disposed).toBe(0);
          controller.abort();
          const outcome = await Promise.race([
            run,
            new Promise((resolve) => {
              setTimeout(() => resolve(pending), 0);
            }),
          ]);
          expect(outcome).toEqual({ status: 'cancelled', unitsDone: 4, slices: 1 });
          expect(trace.disposed).toBe(1);
          expect(trace.resultCalls).toBe(0);
          expect(trace.yields).toBe(1);
          expect(add).toHaveBeenCalledTimes(1);
          expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);

          if (late === 'resolve') release();
          else fail(new Error('late scheduler failure after cancellation'));
          await Promise.resolve();
          // Another job can complete, and a late scheduler settlement cannot resume the cancelled run.
          const next = makeTrace();
          expect(await runSliced(makeJob(3, 5, next), optionsFor(next))).toMatchObject({ status: 'done' });
          expect(trace.ran).toEqual([0, 1, 2, 3]);
          expect(trace.disposed).toBe(1);
          expect(trace.resultCalls).toBe(0);
        } finally {
          release();
          await run.catch(() => undefined);
          add.mockRestore();
          remove.mockRestore();
        }
      }
    );

    it('does not resume on a synthetic abort event; a real cancel still settles', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      let release!: () => void;
      const deferred = new Promise<void>((resolve) => {
        release = resolve;
      });
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const run = runSliced(
        makeJob(10, 3, trace),
        optionsFor(trace, { signal: controller.signal, yieldToEventLoop: () => deferred })
      );
      try {
        // Invoke the registered callback rather than dispatching a DOM Event into a potentially
        // different native Node AbortSignal realm (the repository uses jsdom vmThreads).
        const listener = add.mock.calls[0]?.[1];
        if (typeof listener !== 'function') throw new Error('Expected the runner abort listener');
        listener.call(controller.signal, new Event('abort'));
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        expect(controller.signal.aborted).toBe(false);
        expect(trace.ran).toEqual([0, 1, 2, 3]);
        expect(trace.disposed).toBe(0);
        controller.abort();
        const pending = Symbol('still awaiting scheduler');
        expect(
          await Promise.race([
            run,
            new Promise((resolve) => {
              setTimeout(() => resolve(pending), 0);
            }),
          ])
        ).toEqual({
          status: 'cancelled',
          unitsDone: 4,
          slices: 1,
        });
        expect(trace.disposed).toBe(1);
      } finally {
        release();
        await run;
        add.mockRestore();
      }
    });

    it.each(['throw', 'reject'] as const)(
      'observes a scheduler that cancels reentrantly and then %ss',
      async (mode) => {
        const trace = makeTrace();
        const controller = new AbortController();
        const failure = new Error('after cancel');
        const run = runSliced(
          makeJob(10, 3, trace),
          optionsFor(trace, {
            signal: controller.signal,
            yieldToEventLoop: () => {
              controller.abort();
              if (mode === 'throw') throw failure;
              return Promise.reject(failure);
            },
          })
        );
        expect(await run).toEqual({ status: 'cancelled', unitsDone: 4, slices: 1 });
        expect(trace.ran).toEqual([0, 1, 2, 3]);
        expect(trace.disposed).toBe(1);
        expect(trace.resultCalls).toBe(0);
      }
    );

    it('removes its abort listener at each normal scheduler wake', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      try {
        expect(await runSliced(makeJob(10, 3, trace), optionsFor(trace, { signal: controller.signal }))).toEqual({
          status: 'done',
          value: 'result',
          slices: 3,
        });
        expect(trace.yields).toBe(2);
        expect(add).toHaveBeenCalledTimes(2);
        expect(remove).toHaveBeenCalledTimes(2);
        for (const [, listener] of add.mock.calls) expect(remove).toHaveBeenCalledWith('abort', listener);
        expect(trace.disposed).toBe(1);
      } finally {
        add.mockRestore();
        remove.mockRestore();
      }
    });
  });

  describe('failures', () => {
    it('a unit that throws rejects the run with that error, releases the job, and does not yield or finish', async () => {
      const trace = makeTrace();
      const failure = new Error('unit 4 failed');
      const run = runSliced(
        makeJob(10, 3, trace, {
          onUnit: (index) => {
            if (index === 4) throw failure;
          },
        }),
        optionsFor(trace, { sliceBudgetMs: 10 })
      );
      await expect(run).rejects.toBe(failure);
      expect(trace.ran).toEqual([0, 1, 2, 3, 4]);
      expect(trace.yields, 'one yield, after the first slice').toBe(1);
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('a progress callback or a scheduler that throws rejects the run and still releases the job', async () => {
      const progressTrace = makeTrace();
      const boom = new Error('progress failed');
      await expect(
        runSliced(
          makeJob(4, 1, progressTrace),
          optionsFor(progressTrace, {
            onProgress: () => {
              throw boom;
            },
          })
        )
      ).rejects.toBe(boom);
      expect(progressTrace.disposed).toBe(1);

      const yieldTrace = makeTrace();
      const stuck = new Error('no scheduler');
      await expect(
        runSliced(
          makeJob(10, 5, yieldTrace),
          optionsFor(yieldTrace, { sliceBudgetMs: 5, yieldToEventLoop: () => Promise.reject(stuck) })
        )
      ).rejects.toBe(stuck);
      expect(yieldTrace.disposed).toBe(1);
      expect(yieldTrace.resultCalls).toBe(0);
    });

    it.each(['throw', 'reject'] as const)(
      'preserves scheduler %s before cancellation and removes the listener',
      async (mode) => {
        const trace = makeTrace();
        const controller = new AbortController();
        const error = new Error('original scheduler error');
        const add = vi.spyOn(controller.signal, 'addEventListener');
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        try {
          await expect(
            runSliced(
              makeJob(10, 3, trace),
              optionsFor(trace, {
                signal: controller.signal,
                yieldToEventLoop: () => {
                  if (mode === 'throw') throw error;
                  return Promise.reject(error);
                },
              })
            )
          ).rejects.toBe(error);
          expect(trace.disposed).toBe(1);
          expect(trace.resultCalls).toBe(0);
          expect(trace.ran).toEqual([0, 1, 2, 3]);
          expect(add).toHaveBeenCalledTimes(1);
          expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
          controller.abort();
          expect(trace.disposed).toBe(1);
        } finally {
          add.mockRestore();
          remove.mockRestore();
        }
      }
    );

    it('refuses a budget that is not a positive number, and an impossible unit count, releasing the job', async () => {
      for (const budget of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        const trace = makeTrace();
        await expect(runSliced(makeJob(3, 1, trace), optionsFor(trace, { sliceBudgetMs: budget }))).rejects.toThrow(
          RangeError
        );
        expect(trace.ran).toEqual([]);
        expect(trace.disposed).toBe(1);
      }
      for (const count of [-1, 1.5, Number.NaN]) {
        const trace = makeTrace();
        await expect(runSliced(makeJob(count, 1, trace), optionsFor(trace))).rejects.toThrow(RangeError);
        expect(trace.disposed).toBe(1);
      }
    });

    it('error thrown in onProgress does not call yieldToEventLoop', async () => {
      const trace = makeTrace();
      const error = new Error('progress failed');
      await expect(
        runSliced(
          makeJob(10, 1, trace),
          optionsFor(trace, {
            sliceBudgetMs: 5,
            onProgress: (fraction) => {
              if (fraction > 0) throw error;
            },
          })
        )
      ).rejects.toBe(error);
      // onProgress(0) is called before any slice, then onProgress(0.5) would throw
      // No yield should happen after the error
      expect(trace.yields).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('error thrown in yieldToEventLoop does not call onProgress again', async () => {
      const trace = makeTrace();
      const error = new Error('yield failed');
      await expect(
        runSliced(
          makeJob(10, 1, trace),
          optionsFor(trace, {
            sliceBudgetMs: 5,
            yieldToEventLoop: () => {
              trace.yields += 1;
              throw error;
            },
          })
        )
      ).rejects.toBe(error);
      // First slice runs (units 0-4), progress(0.5) called, then yield throws
      // No second progress call should happen
      const progressAfterFirstSlice = trace.progress.filter((p) => p > 0.5);
      expect(progressAfterFirstSlice).toHaveLength(0);
      expect(trace.disposed).toBe(1);
    });

    it('signal aborted after run completes but before result is returned: returns cancelled (signal checked after final progress)', async () => {
      const trace = makeTrace();
      const controller = new AbortController();
      const outcome = await runSliced(
        makeJob(4, 1, trace),
        optionsFor(trace, {
          signal: controller.signal,
          onProgress: (fraction) => {
            if (fraction === 1) controller.abort();
          },
        })
      );
      expect(outcome).toEqual({ status: 'cancelled', unitsDone: 4, slices: 1 });
      expect(trace.resultCalls).toBe(0);
      expect(trace.disposed).toBe(1);
    });

    it('dispose called exactly once on all error paths', async () => {
      // unit throw
      {
        const trace = makeTrace();
        await expect(
          runSliced(
            makeJob(5, 1, trace, {
              onUnit: (i) =>
                i === 2 &&
                (() => {
                  throw new Error('unit');
                })(),
            }),
            optionsFor(trace)
          )
        ).rejects.toThrow();
        expect(trace.disposed).toBe(1);
      }
      // onProgress throw
      {
        const trace = makeTrace();
        await expect(
          runSliced(
            makeJob(5, 1, trace),
            optionsFor(trace, {
              onProgress: () => {
                throw new Error('progress');
              },
            })
          )
        ).rejects.toThrow();
        expect(trace.disposed).toBe(1);
      }
      // yield throw
      {
        const trace = makeTrace();
        await expect(
          runSliced(
            makeJob(5, 1, trace),
            optionsFor(trace, {
              sliceBudgetMs: 1,
              yieldToEventLoop: () => {
                throw new Error('yield');
              },
            })
          )
        ).rejects.toThrow();
        expect(trace.disposed).toBe(1);
      }
      // invalid unitCount
      {
        const trace = makeTrace();
        await expect(runSliced(makeJob(-1, 1, trace), optionsFor(trace))).rejects.toThrow();
        expect(trace.disposed).toBe(1);
      }
    });
  });

  it('uses the real clock and a real macrotask by default, and finishes', async () => {
    let calls = 0;
    const job: SlicedJob<number> = {
      unitCount: 3,
      runUnit: () => {
        calls += 1;
      },
      result: () => calls,
      dispose: () => undefined,
    };
    // A budget of one nanosecond forces a yield after every unit through the default scheduler.
    expect(await runSliced(job, { sliceBudgetMs: 1e-6 })).toEqual({ status: 'done', value: 3, slices: 3 });
    expect(SLICE_BUDGET_MS).toBeGreaterThanOrEqual(8);
    expect(SLICE_BUDGET_MS).toBeLessThanOrEqual(12);
  });

  it('uses SLICE_BUDGET_MS as default when sliceBudgetMs is omitted', async () => {
    const trace = makeTrace();
    // Units of 3ms each, SLICE_BUDGET_MS is ~10ms, so 3 units per slice (9ms) then yield, 4th unit starts next slice
    const outcome = await runSliced(makeJob(10, 3, trace), optionsFor(trace));
    // With default budget ~10ms and unit cost 3ms: 3 units = 9ms (under), 4th = 12ms (over) -> yield after 4 units
    // Total 10 units -> slices: 3 (4+4+2)
    expect(outcome.slices).toBeGreaterThanOrEqual(2);
    expect(outcome.slices).toBeLessThanOrEqual(4);
    // Verify the default budget constant is in expected range
    expect(SLICE_BUDGET_MS).toBeGreaterThanOrEqual(8);
    expect(SLICE_BUDGET_MS).toBeLessThanOrEqual(12);
  });
});

describe('yieldToEventLoop', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('resolves later than the current microtasks, never synchronously', async () => {
    const { yieldToEventLoop } = await import('../sliced-runner.ts');
    let resolved = false;
    const pending = yieldToEventLoop().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);
    await pending;
    expect(resolved).toBe(true);
  });

  it('is a macrotask on a MessageChannel where there is one, and wakes every waiter', async () => {
    vi.resetModules();
    vi.stubGlobal('MessageChannel', NodeMessageChannel);
    const { yieldToEventLoop } = await import('../sliced-runner.ts');
    const order: string[] = [];
    const first = yieldToEventLoop().then(() => order.push('first'));
    const second = yieldToEventLoop().then(() => order.push('second'));
    order.push('sync');
    await Promise.all([first, second]);
    expect(order).toEqual(['sync', 'first', 'second']);
  });

  it('falls back to a zero-delay timer where there is no MessageChannel', async () => {
    vi.resetModules();
    vi.stubGlobal('MessageChannel', undefined);
    vi.useFakeTimers();
    const { yieldToEventLoop } = await import('../sliced-runner.ts');
    let resolved = false;
    const pending = yieldToEventLoop().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    expect(resolved).toBe(true);
  });
});

describe('a run whose cleanup fails too (PEWORK-2081)', () => {
  const primary = new Error('primary');
  const secondary = new Error('dispose');

  const throwingDispose = (trace: Trace, job: SlicedJob<string>): SlicedJob<string> => ({
    ...job,
    dispose: () => {
      trace.disposed += 1;
      throw secondary;
    },
  });

  const rejection = async (work: Promise<unknown>) =>
    work.then(
      () => ({ rejected: false as const }),
      (error: unknown) => ({ rejected: true as const, error })
    );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const failures: [string, unknown, (trace: Trace) => Promise<unknown>][] = [
    [
      'a unit',
      primary,
      (trace) => {
        const job = makeJob(3, 1, trace, {
          onUnit: () => {
            throw primary;
          },
        });
        return runSliced(throwingDispose(trace, job), optionsFor(trace));
      },
    ],
    [
      'the progress callback',
      primary,
      (trace) =>
        runSliced(
          throwingDispose(trace, makeJob(3, 1, trace)),
          optionsFor(trace, {
            onProgress: () => {
              throw primary;
            },
          })
        ),
    ],
    [
      'the scheduler',
      primary,
      (trace) =>
        runSliced(
          throwingDispose(trace, makeJob(3, 20, trace)),
          optionsFor(trace, { yieldToEventLoop: () => Promise.reject(primary) })
        ),
    ],
    [
      'the result',
      primary,
      (trace) =>
        runSliced(
          throwingDispose(trace, {
            ...makeJob(1, 1, trace),
            result: () => {
              throw primary;
            },
          }),
          optionsFor(trace)
        ),
    ],
    [
      'a unit, with a value that is not an error',
      undefined,
      (trace) => {
        const job = makeJob(1, 1, trace, {
          onUnit: () => {
            throw undefined;
          },
        });
        return runSliced(throwingDispose(trace, job), optionsFor(trace));
      },
    ],
  ];

  it.each(failures)(
    'rejects with what %s threw, disposes once and reports the second error',
    async (_, thrown, run) => {
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});
      const trace = makeTrace();

      const outcome = await rejection(run(trace));

      expect(outcome.rejected).toBe(true);
      expect('error' in outcome && outcome.error).toBe(thrown);
      expect(trace.disposed).toBe(1);
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0]).toContain(secondary);
    }
  );

  it('still rejects with the run’s own error when the report itself fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('console');
    });
    const trace = makeTrace();

    const outcome = await rejection(failures[0]![2](trace));

    expect('error' in outcome && outcome.error).toBe(primary);
    expect(trace.disposed).toBe(1);
  });

  it.each([
    ['finished', undefined],
    ['was cancelled', AbortSignal.abort()],
  ])('rejects with the cleanup error, and reports no success, when a run that %s cannot dispose', async (_, signal) => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const trace = makeTrace();

    const outcome = await rejection(
      runSliced(throwingDispose(trace, makeJob(2, 1, trace)), optionsFor(trace, { signal }))
    );

    expect('error' in outcome && outcome.error).toBe(secondary);
    expect(trace.disposed).toBe(1);
    expect(report).not.toHaveBeenCalled();
  });
});
