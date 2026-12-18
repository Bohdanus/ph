import { describe, expect, it } from 'vitest';
import {
  INITIAL_GPU_LIFECYCLE,
  gpuLifecycleOffersFilters,
  nextGpuLifecycle,
  type GpuFailureReason,
  type GpuLifecycleEvent,
  type GpuLifecyclePolicy,
} from '../gpu-runner-lifecycle.ts';

/**
 * Review of PEWORK-1027 (non-author): transitions of the pure state machine that no existing row
 * pins. Same helpers as gpu-runner-lifecycle.test.ts (merge into that file if preferred).
 */
const POLICY: GpuLifecyclePolicy = {
  maxCreations: 3,
  windowMs: 60_000,
  retryAfterMs: 0,
  maxRetryAfterMs: 0,
  maxFailedCreations: 8,
};
const run = (events: readonly (readonly [GpuLifecycleEvent, number])[], from = INITIAL_GPU_LIFECYCLE) =>
  events.reduce((snapshot, [event, now]) => nextGpuLifecycle(snapshot, event, now, POLICY), from);
const created = { type: 'created' } as const;
const lost = { type: 'contextlost' } as const;
const restored = { type: 'contextrestored' } as const;
const createFailed = (reason: GpuFailureReason) => ({ type: 'create-failed', reason }) as const;
const runFailed = (reason: GpuFailureReason) => ({ type: 'run-failed', reason }) as const;

describe('review: a context-lost run failure moves only an available or restoring GPU', () => {
  it('restoring + run-failed(context-lost): lost again, backoff from this loss', () => {
    const restoring = run([
      [created, 0],
      [lost, 1],
      [restored, 2],
    ]);
    expect(nextGpuLifecycle(restoring, runFailed('context-lost'), 3, POLICY)).toMatchObject({
      state: 'lost',
      reason: 'context-lost',
      lastAttemptAt: 3,
      runFailures: 1,
    });
  });

  it('unknown + run-failed(context-lost): nothing was created, so nothing is lost; the failure is counted', () => {
    expect(nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, runFailed('context-lost'), 3, POLICY)).toMatchObject({
      state: 'unknown',
      reason: null,
      runFailures: 1,
      lastRunFailure: 'context-lost',
    });
  });

  it('lost + run-failed(context-lost): the backoff keeps running from the first loss, it is not pushed out', () => {
    const lostAt1 = run([
      [created, 0],
      [lost, 1],
    ]);
    expect(nextGpuLifecycle(lostAt1, runFailed('context-lost'), 500, POLICY)).toMatchObject({
      state: 'lost',
      lastAttemptAt: 1,
      runFailures: 1,
    });
  });

  it('blocked + run-failed(context-lost): blocked is absorbing, even after the window would allow a creation', () => {
    const blocked = run([
      [created, 0],
      [lost, 1],
      [created, 2],
      [lost, 3],
      [created, 4],
      [lost, 5],
    ]);
    expect(blocked.state).toBe('blocked');
    expect(nextGpuLifecycle(blocked, runFailed('context-lost'), 1_000_000, POLICY)).toMatchObject({
      state: 'blocked',
      reason: 'context-lost',
      runFailures: 1,
    });
  });
});

describe('review: what the snapshot says about attempts and creations', () => {
  it('a successful creation is the latest attempt', () => {
    expect(nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, created, 7, POLICY).lastAttemptAt).toBe(7);
  });

  it('creations outside the window are dropped from the snapshot by any later event; a clock that is not a number keeps them', () => {
    const made = run([[created, 0]]);
    expect(nextGpuLifecycle(made, lost, 120_000, POLICY).creations).toEqual([]);
    expect(nextGpuLifecycle(made, createFailed('gl-error'), 120_000, POLICY).creations).toEqual([]);
    expect(nextGpuLifecycle(made, createFailed('gl-error'), Number.NaN, POLICY).creations).toEqual([0]);
  });

  it.each([
    ['unknown', INITIAL_GPU_LIFECYCLE, true],
    ['available', run([[created, 0]]), true],
    [
      'lost',
      run([
        [created, 0],
        [lost, 1],
      ]),
      true,
    ],
    [
      'restoring',
      run([
        [created, 0],
        [lost, 1],
        [restored, 2],
      ]),
      true,
    ],
    ['blocked', run([[createFailed('no-webgl2'), 0]]), false],
  ] as const)('gpuLifecycleOffersFilters is %s -> %s', (state, snapshot, offered) => {
    expect(snapshot.state).toBe(state);
    expect(gpuLifecycleOffersFilters(snapshot)).toBe(offered);
  });
});
