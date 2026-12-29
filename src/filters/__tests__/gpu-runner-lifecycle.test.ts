import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GPU_LIFECYCLE_POLICY,
  GPU_FAILURE_REASONS,
  INITIAL_GPU_LIFECYCLE,
  createGpuLifecycle,
  gpuLifecycleOffersFilters,
  mayCreateGpuContext,
  nextGpuLifecycle,
  readGpuLifecyclePolicy,
  type GpuFailureReason,
  type GpuLifecycleEvent,
  type GpuLifecyclePolicy,
  type GpuLifecycleSnapshot,
  gpuRetryDelayMs,
} from '../gpu-runner-lifecycle.ts';

/**
 * PEWORK-1027 (audit A3): the GPU runner lifecycle as a pure transition table with an injected clock.
 * Expected states are written out by hand from the rules in the module header, not derived from it.
 */

/** A policy with no backoff, from `changes` over these values. */
const policyOf = (changes: Partial<GpuLifecyclePolicy> = {}): GpuLifecyclePolicy => ({
  maxCreations: 3,
  windowMs: 60_000,
  retryAfterMs: 0,
  maxRetryAfterMs: 0,
  maxFailedCreations: 8,
  ...changes,
});
/** The budget alone; the backoff has its own tests below. */
const POLICY = policyOf();
const run = (events: readonly (readonly [GpuLifecycleEvent, number])[], from = INITIAL_GPU_LIFECYCLE) =>
  events.reduce((snapshot, [event, now]) => nextGpuLifecycle(snapshot, event, now, POLICY), from);
const created = { type: 'created' } as const;
const lost = { type: 'contextlost' } as const;
const restored = { type: 'contextrestored' } as const;
const createFailed = (reason: GpuFailureReason) => ({ type: 'create-failed', reason }) as const;
const runFailed = (reason: GpuFailureReason) => ({ type: 'run-failed', reason }) as const;

describe('transition table', () => {
  it.each([
    ['unknown', [], 'unknown', null],
    ['unknown + created', [[created, 0]], 'available', null],
    ['unknown + create-failed(no-webgl2)', [[createFailed('no-webgl2'), 0]], 'blocked', 'no-webgl2'],
    ['unknown + create-failed(gl-error)', [[createFailed('gl-error'), 0]], 'lost', 'gl-error'],
    ['unknown + create-failed(context-lost)', [[createFailed('context-lost'), 0]], 'lost', 'context-lost'],
    [
      'available + contextlost',
      [
        [created, 0],
        [lost, 1],
      ],
      'lost',
      'context-lost',
    ],
    [
      'lost + contextrestored',
      [
        [created, 0],
        [lost, 1],
        [restored, 2],
      ],
      'restoring',
      'context-lost',
    ],
    [
      'restoring + created',
      [
        [created, 0],
        [lost, 1],
        [restored, 2],
        [created, 3],
      ],
      'available',
      null,
    ],
    [
      'restoring + contextlost',
      [
        [created, 0],
        [lost, 1],
        [restored, 2],
        [lost, 3],
      ],
      'lost',
      'context-lost',
    ],
    [
      'lost + created (a fresh context)',
      [
        [created, 0],
        [lost, 1],
        [created, 2],
      ],
      'available',
      null,
    ],
    [
      'available + run-failed(context-lost)',
      [
        [created, 0],
        [runFailed('context-lost'), 1],
      ],
      'lost',
      'context-lost',
    ],
    [
      'available + run-failed(out-of-memory)',
      [
        [created, 0],
        [runFailed('out-of-memory'), 1],
      ],
      'available',
      null,
    ],
    [
      'available + run-failed(texture-limit)',
      [
        [created, 0],
        [runFailed('texture-limit'), 1],
      ],
      'available',
      null,
    ],
    [
      'available + run-failed(compile)',
      [
        [created, 0],
        [runFailed('compile'), 1],
      ],
      'available',
      null,
    ],
    [
      'available + run-failed(gl-error)',
      [
        [created, 0],
        [runFailed('gl-error'), 1],
      ],
      'available',
      null,
    ],
  ] as const)('%s', (_label, events, state, reason) => {
    const snapshot = run(events as never);
    expect(snapshot.state).toBe(state);
    expect(snapshot.reason).toBe(reason);
  });

  it('events that do not apply change nothing: the same snapshot comes back', () => {
    const available = run([[created, 0]]);
    expect(nextGpuLifecycle(available, restored, 1, POLICY)).toBe(available);
    const lostOnce = run([
      [created, 0],
      [lost, 1],
    ]);
    expect(nextGpuLifecycle(lostOnce, lost, 2, POLICY)).toBe(lostOnce);
    expect(nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, restored, 0, POLICY)).toBe(INITIAL_GPU_LIFECYCLE);
  });

  it('blocked absorbs every event but the run-failure count', () => {
    const blocked = run([[createFailed('no-webgl2'), 0]]);
    for (const event of [created, lost, restored, createFailed('gl-error')]) {
      expect(nextGpuLifecycle(blocked, event, 1, POLICY)).toBe(blocked);
    }
    const counted = nextGpuLifecycle(blocked, runFailed('no-webgl2'), 1, POLICY);
    expect(counted).toMatchObject({
      state: 'blocked',
      reason: 'no-webgl2',
      runFailures: 1,
      lastRunFailure: 'no-webgl2',
    });
  });

  it('counts every failed run and keeps the latest reason', () => {
    const snapshot = run([
      [created, 0],
      [runFailed('out-of-memory'), 1],
      [runFailed('texture-limit'), 2],
    ]);
    expect(snapshot).toMatchObject({ state: 'available', runFailures: 2, lastRunFailure: 'texture-limit' });
  });

  it('a hostile reason is read as gl-error, never stored as given', () => {
    const snapshot = run([
      [created, 0],
      [runFailed('nonsense' as GpuFailureReason), 1],
    ]);
    expect(snapshot.lastRunFailure).toBe('gl-error');
    expect(run([[createFailed('nonsense' as GpuFailureReason), 0]]).reason).toBe('gl-error');
  });

  it('snapshots are frozen, their creations too', () => {
    const snapshot = run([[created, 0]]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.creations)).toBe(true);
    expect(Object.isFrozen(INITIAL_GPU_LIFECYCLE)).toBe(true);
    expect(gpuLifecycleOffersFilters(snapshot)).toBe(true);
    expect(gpuLifecycleOffersFilters(run([[createFailed('no-webgl2'), 0]]))).toBe(false);
  });
});

describe('creation budget: at most 3 contexts per 60 s', () => {
  it('the third creation in the window is the last: the next loss blocks', () => {
    const third = run([
      [created, 0],
      [lost, 1],
      [created, 2],
      [lost, 3],
      [created, 4],
    ]);
    expect(third.state).toBe('available');
    expect(third.creations).toEqual([0, 2, 4]);
    expect(mayCreateGpuContext(third, 5, POLICY)).toBe(false);
    const blocked = nextGpuLifecycle(third, lost, 5, POLICY);
    expect(blocked).toMatchObject({ state: 'blocked', reason: 'context-lost' });
    expect(mayCreateGpuContext(blocked, 10_000_000, POLICY)).toBe(false);
  });

  it('failed creations do not spend the budget: the seventh failure in a row is still lost, the eighth blocks', () => {
    let snapshot = run([[created, 0]]);
    snapshot = nextGpuLifecycle(snapshot, lost, 1, POLICY);
    for (let t = 2; t < 9; t++) snapshot = nextGpuLifecycle(snapshot, createFailed('context-lost'), t, POLICY);
    expect(snapshot).toMatchObject({ state: 'lost', failedCreations: 7, creations: [0], lastAttemptAt: 8 });
    expect(mayCreateGpuContext(snapshot, 9, POLICY)).toBe(true);
    expect(nextGpuLifecycle(snapshot, createFailed('context-lost'), 9, POLICY)).toMatchObject({
      state: 'blocked',
      reason: 'context-lost',
      failedCreations: 8,
    });
  });

  it('a success resets the failure count; failures between successes never add up to a block', () => {
    let snapshot = INITIAL_GPU_LIFECYCLE;
    let t = 0;
    // Seven failures, a success, a loss, seven failures, a success: two successes, never blocked.
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 7; i++) snapshot = nextGpuLifecycle(snapshot, createFailed('gl-error'), t++, POLICY);
      expect(snapshot.state).toBe('lost');
      snapshot = nextGpuLifecycle(snapshot, created, t++, POLICY);
      expect(snapshot).toMatchObject({ state: 'available', failedCreations: 0 });
      snapshot = nextGpuLifecycle(snapshot, lost, t++, POLICY);
    }
    expect(snapshot.state).toBe('lost');
    expect(snapshot.creations).toHaveLength(2);
  });

  it('maxFailedCreations 1 blocks on the first failure', () => {
    expect(
      nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, createFailed('gl-error'), 0, policyOf({ maxFailedCreations: 1 }))
    ).toMatchObject({ state: 'blocked', reason: 'gl-error', failedCreations: 1 });
  });

  it('a run that loses the context with the budget spent blocks', () => {
    const third = run([
      [created, 0],
      [lost, 1],
      [created, 2],
      [lost, 3],
      [created, 4],
    ]);
    expect(nextGpuLifecycle(third, runFailed('context-lost'), 5, POLICY)).toMatchObject({
      state: 'blocked',
      reason: 'context-lost',
      runFailures: 1,
    });
  });

  it('a creation leaves the window exactly windowMs later', () => {
    // Creations at 0, 1000 and 2000: at 60 000 the first has left (60 000 - 0 is not < 60 000).
    const third = run([
      [created, 0],
      [lost, 500],
      [created, 1000],
      [lost, 1500],
      [created, 2000],
    ]);
    expect(mayCreateGpuContext(third, 59_999, POLICY)).toBe(false);
    expect(mayCreateGpuContext(third, 60_000, POLICY)).toBe(true);
    expect(nextGpuLifecycle(third, lost, 59_999, POLICY).state).toBe('blocked');
    expect(nextGpuLifecycle(third, lost, 60_000, POLICY).state).toBe('lost');
    const fourth = run(
      [
        [lost, 60_000],
        [created, 60_001],
      ],
      third
    );
    expect(fourth.creations).toEqual([1000, 2000, 60_001]);
  });

  it('a clock that goes backwards counts the later creation as inside the window', () => {
    const snapshot = run([
      [created, 100],
      [lost, 101],
      [created, 102],
      [lost, 103],
      [created, 104],
    ]);
    expect(mayCreateGpuContext(snapshot, 50, POLICY)).toBe(false);
  });

  it('a clock that is not a finite number never allows a creation, and a creation made then counts forever', () => {
    expect(mayCreateGpuContext(INITIAL_GPU_LIFECYCLE, Number.NaN, POLICY)).toBe(false);
    expect(mayCreateGpuContext(INITIAL_GPU_LIFECYCLE, Number.POSITIVE_INFINITY, POLICY)).toBe(false);
    const snapshot = nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, created, Number.NaN, POLICY);
    expect(snapshot.creations).toEqual([Number.POSITIVE_INFINITY]);
    // With one creation allowed, that one is never released, however late the clock reads.
    const one = policyOf({ maxCreations: 1 });
    expect(mayCreateGpuContext(nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, created, Number.NaN, one), 1e15, one)).toBe(
      false
    );
    expect(mayCreateGpuContext(snapshot, 1e15, POLICY)).toBe(true);
  });

  it('keeps at most maxCreations times, whatever the caller does', () => {
    let snapshot = INITIAL_GPU_LIFECYCLE;
    for (let t = 0; t < 20; t++) snapshot = nextGpuLifecycle(snapshot, created, t, POLICY);
    expect(snapshot.creations).toEqual([17, 18, 19]);
  });

  it('while lost, a new context waits retryAfterMs after the loss or the last attempt; a restore does not wait', () => {
    const backoff = policyOf({ retryAfterMs: 2_000, maxRetryAfterMs: 30_000 });
    const lostAt = nextGpuLifecycle(
      nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, created, 1_000, backoff),
      lost,
      1_500,
      backoff
    );
    expect(lostAt.state).toBe('lost');
    // From the loss at 1 500, not from the creation at 1 000 before it.
    expect(lostAt.lastAttemptAt).toBe(1_500);
    expect(mayCreateGpuContext(lostAt, 3_499, backoff)).toBe(false);
    expect(mayCreateGpuContext(lostAt, 3_500, backoff)).toBe(true);
    // A clock that went backwards waits.
    expect(mayCreateGpuContext(lostAt, 500, backoff)).toBe(false);
    // The browser's restore is not a retry of ours: the rebuild may run at once.
    const restoring = nextGpuLifecycle(lostAt, restored, 1_600, backoff);
    expect(mayCreateGpuContext(restoring, 1_601, backoff)).toBe(true);
    // The first creation, and one after an attempt that failed, follow the same rule.
    expect(mayCreateGpuContext(INITIAL_GPU_LIFECYCLE, 0, backoff)).toBe(true);
    const failed = nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, createFailed('gl-error'), 10, backoff);
    expect(mayCreateGpuContext(failed, 2_009, backoff)).toBe(false);
    expect(mayCreateGpuContext(failed, 2_010, backoff)).toBe(true);
  });

  it('the default policy is three a minute, backing off 2 s to 30 s, blocking at the eighth failure', () => {
    expect(DEFAULT_GPU_LIFECYCLE_POLICY).toEqual({
      maxCreations: 3,
      windowMs: 60_000,
      retryAfterMs: 2_000,
      maxRetryAfterMs: 30_000,
      maxFailedCreations: 8,
    });
    expect(Object.isFrozen(DEFAULT_GPU_LIFECYCLE_POLICY)).toBe(true);
    // Hand-written: 2, 2, 4, 8, 16, 30 (not 32), 30 s.
    expect([0, 1, 2, 3, 4, 5, 6].map((failed) => gpuRetryDelayMs(failed))).toEqual([
      2_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
  });

  it('a ten-second GPU outage recovers: the attempts back off 2, 4, 8 s and the fourth succeeds', () => {
    const policy = DEFAULT_GPU_LIFECYCLE_POLICY;
    // A context created long before (at -600 000) is lost at 0: the backoff runs from the loss.
    let snapshot = nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, created, -600_000, policy);
    snapshot = nextGpuLifecycle(snapshot, lost, 0, policy);
    // The GPU is gone from 0 to 10 000 ms. Attempts: 2 s after the loss, then 2 s, 4 s, 8 s apart.
    const attempts: number[] = [];
    for (let t = 0; t <= 30_000 && snapshot.state !== 'available'; t += 100) {
      if (!mayCreateGpuContext(snapshot, t, policy)) continue;
      attempts.push(t);
      snapshot = nextGpuLifecycle(snapshot, t < 10_000 ? createFailed('context-lost') : created, t, policy);
    }
    expect(attempts).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(snapshot).toMatchObject({ state: 'available', failedCreations: 0, creations: [16_000] });
  });

  it('a GPU that never comes back blocks at the eighth failed attempt, after the backoff', () => {
    const policy = DEFAULT_GPU_LIFECYCLE_POLICY;
    // Created long before (at -600 000), lost at 0: the schedule below is from the loss.
    let snapshot = nextGpuLifecycle(INITIAL_GPU_LIFECYCLE, created, -600_000, policy);
    snapshot = nextGpuLifecycle(snapshot, lost, 0, policy);
    const attempts: number[] = [];
    for (let t = 0; t <= 600_000 && snapshot.state !== 'blocked'; t += 500) {
      if (!mayCreateGpuContext(snapshot, t, policy)) continue;
      attempts.push(t);
      snapshot = nextGpuLifecycle(snapshot, createFailed('context-lost'), t, policy);
    }
    // 2, 4 (+2), 8 (+4), 16 (+8), 32 (+16), 62 (+30), 92 (+30), 122 (+30) s.
    expect(attempts).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 62_000, 92_000, 122_000]);
    expect(snapshot).toMatchObject({ state: 'blocked', reason: 'context-lost', failedCreations: 8 });
  });

  const base = { maxCreations: 1, windowMs: 1, retryAfterMs: 0, maxRetryAfterMs: 0, maxFailedCreations: 1 };
  it.each([
    [{ ...base, maxCreations: 0 }],
    [{ ...base, maxCreations: -1 }],
    [{ ...base, maxCreations: 1.5 }],
    [{ ...base, maxCreations: Number.NaN }],
    [{ ...base, windowMs: 0 }],
    [{ ...base, windowMs: -5 }],
    [{ ...base, windowMs: Number.POSITIVE_INFINITY }],
    [{ ...base, windowMs: Number.NaN }],
    [{ ...base, retryAfterMs: -1 }],
    [{ ...base, retryAfterMs: Number.NaN }],
    [{ ...base, retryAfterMs: Number.POSITIVE_INFINITY, maxRetryAfterMs: Number.POSITIVE_INFINITY }],
    [{ ...base, retryAfterMs: 10, maxRetryAfterMs: 9 }],
    [{ ...base, maxRetryAfterMs: Number.NaN }],
    [{ ...base, maxRetryAfterMs: Number.POSITIVE_INFINITY }],
    [{ ...base, maxFailedCreations: 0 }],
    [{ ...base, maxFailedCreations: 2.5 }],
    [{ ...base, maxFailedCreations: Number.NaN }],
  ])('refuses the policy %o', (policy) => {
    expect(() => readGpuLifecyclePolicy(policy)).toThrow(RangeError);
    expect(() => createGpuLifecycle({ now: () => 0, policy })).toThrow(RangeError);
  });

  it('every reason is listed once', () => {
    expect([...GPU_FAILURE_REASONS].sort()).toEqual(
      ['compile', 'context-lost', 'gl-error', 'no-webgl2', 'out-of-memory', 'texture-limit'].sort()
    );
  });
});

describe('createGpuLifecycle: the store', () => {
  it('reads the injected clock on each event and tells listeners only of changes', () => {
    let now = 0;
    const lifecycle = createGpuLifecycle({
      now: () => now,
      policy: policyOf({ maxCreations: 1, windowMs: 10 }),
    });
    const seen: GpuLifecycleSnapshot[] = [];
    const unsubscribe = lifecycle.subscribe((snapshot) => seen.push(snapshot));
    expect(lifecycle.mayCreate()).toBe(true);
    lifecycle.dispatch(created);
    expect(lifecycle.mayCreate()).toBe(false);
    lifecycle.dispatch(restored); // no change: no notification
    now = 5;
    lifecycle.dispatch(lost); // one creation in the window of 10: blocked
    expect(seen.map((snapshot) => snapshot.state)).toEqual(['available', 'blocked']);
    expect(seen[0]!.creations).toEqual([0]);
    unsubscribe();
    lifecycle.dispatch(runFailed('gl-error'));
    expect(seen).toHaveLength(2);
    expect(lifecycle.snapshot().runFailures).toBe(1);
  });

  it('notifies subscribers in transition order when a listener dispatches reentrantly', () => {
    let now = 0;
    const lifecycle = createGpuLifecycle({ now: () => now++ });
    const seenA: GpuLifecycleSnapshot[] = [];
    const seenB: GpuLifecycleSnapshot[] = [];
    let reentered = false;
    let noOpResult: GpuLifecycleSnapshot | undefined;
    let nestedResult: GpuLifecycleSnapshot | undefined;

    lifecycle.subscribe((snapshot) => {
      seenA.push(snapshot);
      if (snapshot.state !== 'available' || reentered) return;
      reentered = true;
      noOpResult = lifecycle.dispatch(restored);
      nestedResult = lifecycle.dispatch(lost);
    });
    lifecycle.subscribe((snapshot) => seenB.push(snapshot));

    const result = lifecycle.dispatch(created);

    expect(noOpResult?.state).toBe('available');
    expect(nestedResult?.state).toBe('lost');
    expect(seenA.map(({ state }) => state)).toEqual(['available', 'lost']);
    expect(seenB.map(({ state }) => state)).toEqual(['available', 'lost']);
    expect(result.state).toBe('available');
    expect(lifecycle.snapshot()).toBe(nestedResult);
  });

  it('stops notifying a listener that answers every transition with another one', () => {
    const lifecycle = createGpuLifecycle({ now: () => 0 });
    lifecycle.dispatch(created);
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const off = lifecycle.subscribe(() => {
      // The guard keeps a regression from hanging the run.
      if (++calls <= 5000) lifecycle.dispatch(runFailed('out-of-memory'));
    });

    lifecycle.dispatch(runFailed('out-of-memory'));

    expect(calls).toBe(1000);
    expect(report).toHaveBeenCalledOnce();
    off();
    const later = vi.fn();
    lifecycle.subscribe(later);
    lifecycle.dispatch(runFailed('out-of-memory'));
    expect(later).toHaveBeenCalledOnce();
    report.mockRestore();
  });

  it('a throwing listener is reported and does not stop the others', () => {
    const lifecycle = createGpuLifecycle({ now: () => 0 });
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const after = vi.fn();
    lifecycle.subscribe(() => {
      throw new Error('listener');
    });
    lifecycle.subscribe(after);
    expect(() => lifecycle.dispatch(created)).not.toThrow();
    expect(after).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
    report.mockRestore();
  });

  it('the same listener subscribed twice is called twice and unsubscribed separately', () => {
    const lifecycle = createGpuLifecycle({ now: () => 0 });
    const listener = vi.fn();
    const first = lifecycle.subscribe(listener);
    lifecycle.subscribe(listener);
    lifecycle.dispatch(created);
    expect(listener).toHaveBeenCalledTimes(2);
    first();
    lifecycle.dispatch(lost);
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
