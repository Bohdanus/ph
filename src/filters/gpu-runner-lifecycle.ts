/**
 * The WebGL2 filter runner's lifecycle (PEWORK-1027, audit A3): one pure state machine that says
 * whether the GPU can run a filter now, and why not. Filters with a GPU form run on the GPU only
 * (ADR 0011's owner direction: no CPU fallback, the CPU functions are test oracles), so this state is
 * the single source of truth for "is there a GPU": the processor refuses with it, the dialog refuses
 * with it before anything runs, and the menu disables its items with it.
 *
 * States:
 * - `unknown`: no context was ever asked for.
 * - `available`: a context exists and its runner is built.
 * - `lost`: the context was lost (an event, or a run that found it lost), or its runner could not be
 *   built. The next request may create a fresh context, within the creation budget.
 * - `restoring`: the browser restored a lost context; its programs and vertex array are gone, so the
 *   runner rebuilds them (lazily: programs compile on their next use) before the next run.
 * - `blocked`: no WebGL2 here (the browser has none, or refuses one), the creation budget is spent, or
 *   creation failed `maxFailedCreations` times in a row. Absorbing until reload: retrying would churn
 *   contexts (Chrome evicts the oldest after about 16) and every retry costs a context creation on the
 *   main thread.
 *
 * Two separate bounds (review of PEWORK-1027):
 * - The creation budget counts SUCCESSFUL creations (and rebuilds after a restore) only: at most
 *   `maxCreations` in any `windowMs` window. A loss that would need one more inside the window blocks
 *   instead, so a context that is lost again and again stops being recreated.
 * - Failed creation attempts do not spend that budget (a GPU process that takes ten seconds to restart
 *   must not block filters for the session). They are bounded on their own: while `lost`, the next
 *   attempt waits `retryAfterMs` after a loss and after the first failure, then doubles per further
 *   consecutive failure (2 s, 4 s, 8 s, ...) up to `maxRetryAfterMs`; the `maxFailedCreations`-th
 *   consecutive failure blocks. A success resets the count.
 *
 * Every function here is pure: the clock is a number passed in, and snapshots are frozen.
 */

export type GpuRunnerState = 'unknown' | 'available' | 'lost' | 'restoring' | 'blocked';

/**
 * Why the GPU cannot run a filter. `no-webgl2`: no context can be had; `context-lost`: the context was
 * lost, before or during a run, or too often; `out-of-memory`: the driver reported OUT_OF_MEMORY;
 * `texture-limit`: a raster side is over MAX_TEXTURE_SIZE; `compile`: a shader did not compile or a
 * program did not link; `gl-error`: any other GL error or missing GL object.
 */
export type GpuFailureReason =
  'no-webgl2' | 'context-lost' | 'out-of-memory' | 'texture-limit' | 'compile' | 'gl-error';

export const GPU_FAILURE_REASONS: readonly GpuFailureReason[] = Object.freeze([
  'no-webgl2',
  'context-lost',
  'out-of-memory',
  'texture-limit',
  'compile',
  'gl-error',
]);

export type GpuLifecycleEvent =
  | Readonly<{ type: 'created' }>
  | Readonly<{ type: 'create-failed'; reason: GpuFailureReason }>
  | Readonly<{ type: 'contextlost' }>
  | Readonly<{ type: 'contextrestored' }>
  | Readonly<{ type: 'run-failed'; reason: GpuFailureReason }>;

export type GpuLifecyclePolicy = Readonly<{
  /** Successful creations (and restore rebuilds) allowed in any `windowMs` window. */
  maxCreations: number;
  windowMs: number;
  /** The wait before an attempt after a loss, and after the first failed attempt. */
  retryAfterMs: number;
  /** The longest wait between failed attempts; the wait doubles per consecutive failure up to it. */
  maxRetryAfterMs: number;
  /** Consecutive failed creation attempts that block. */
  maxFailedCreations: number;
}>;

/**
 * Three successful creations a minute: a context lost and recovered twice still runs, a third loss
 * inside the minute blocks. Failed attempts back off 2, 4, 8, 16 s, then every 30 s, and the eighth
 * failure in a row blocks: about two minutes of a GPU that does not come back.
 */
export const DEFAULT_GPU_LIFECYCLE_POLICY: GpuLifecyclePolicy = Object.freeze({
  maxCreations: 3,
  windowMs: 60_000,
  retryAfterMs: 2_000,
  maxRetryAfterMs: 30_000,
  maxFailedCreations: 8,
});

export type GpuLifecycleSnapshot = Readonly<{
  state: GpuRunnerState;
  /** Why the state is not `available`; null while it is, and in `unknown`. */
  reason: GpuFailureReason | null;
  /** Times of the successful creations inside the window, oldest first; never more than `maxCreations`. */
  creations: readonly number[];
  /** Failed creation attempts since the last success. */
  failedCreations: number;
  /** When the latest creation attempt was made (successful or not) or the context was lost; the backoff runs from it. Null before either. */
  lastAttemptAt: number | null;
  /** How many runs have failed since the start, for diagnostics; a run learns its own failure from `withGpuRunScope`. */
  runFailures: number;
  /** The reason of the latest failed run, or null if none failed. */
  lastRunFailure: GpuFailureReason | null;
}>;

export const INITIAL_GPU_LIFECYCLE: GpuLifecycleSnapshot = Object.freeze({
  state: 'unknown',
  reason: null,
  creations: Object.freeze([]) as readonly number[],
  failedCreations: 0,
  lastAttemptAt: null,
  runFailures: 0,
  lastRunFailure: null,
});

/**
 * The policy, read once and checked: at least one creation, a positive window, a backoff of 0 or more
 * with a cap no smaller, and at least one failed attempt before blocking.
 */
export function readGpuLifecyclePolicy(policy: GpuLifecyclePolicy): GpuLifecyclePolicy {
  const { maxCreations, windowMs, retryAfterMs, maxRetryAfterMs, maxFailedCreations } = policy;
  if (!Number.isSafeInteger(maxCreations) || maxCreations < 1) {
    throw new RangeError(`maxCreations must be a whole number of at least 1, not ${String(maxCreations)}`);
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`windowMs must be a positive number of milliseconds, not ${String(windowMs)}`);
  }
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    throw new RangeError(`retryAfterMs must be 0 or more milliseconds, not ${String(retryAfterMs)}`);
  }
  if (!Number.isFinite(maxRetryAfterMs) || maxRetryAfterMs < retryAfterMs) {
    throw new RangeError(`maxRetryAfterMs must be at least retryAfterMs, not ${String(maxRetryAfterMs)}`);
  }
  if (!Number.isSafeInteger(maxFailedCreations) || maxFailedCreations < 1) {
    throw new RangeError(`maxFailedCreations must be a whole number of at least 1, not ${String(maxFailedCreations)}`);
  }
  return Object.freeze({ maxCreations, windowMs, retryAfterMs, maxRetryAfterMs, maxFailedCreations });
}

/**
 * The wait before the next attempt after `failed` consecutive failed attempts: `retryAfterMs` after a
 * loss (0 failures) and after the first failure, then doubled per failure, never over `maxRetryAfterMs`.
 */
export const gpuRetryDelayMs = (failed: number, policy: GpuLifecyclePolicy = DEFAULT_GPU_LIFECYCLE_POLICY): number => {
  // Doubled by a loop that stops at the cap, not by a power: no float exponent, and a huge count
  // cannot overflow to Infinity before the cap applies.
  let delay = policy.retryAfterMs;
  for (let doubling = 1; doubling < failed && delay < policy.maxRetryAfterMs; doubling++) delay *= 2;
  return Math.min(delay, policy.maxRetryAfterMs);
};

/**
 * The creations still inside the window ending at `now`. A time later than `now` (a clock that went
 * backwards) counts as inside, and a clock that is not a finite number keeps every recorded
 * creation: both err towards fewer contexts, never more.
 */
const creationsInWindow = (creations: readonly number[], now: number, policy: GpuLifecyclePolicy): number[] =>
  Number.isFinite(now) ? creations.filter((at) => now - at < policy.windowMs) : [...creations];

/** Whether the budget leaves a creation at `now`, backoff aside. */
const budgetAllows = (creations: readonly number[], now: number, policy: GpuLifecyclePolicy): boolean =>
  Number.isFinite(now) && creationsInWindow(creations, now, policy).length < policy.maxCreations;

/**
 * Whether one more context may be created at `now`: not blocked, within the budget, and, while
 * `lost`, at least `gpuRetryDelayMs(failedCreations)` after the last attempt (a clock that went
 * backwards waits). A non-finite clock never allows one.
 */
export function mayCreateGpuContext(
  snapshot: GpuLifecycleSnapshot,
  now: number,
  policy: GpuLifecyclePolicy = DEFAULT_GPU_LIFECYCLE_POLICY
): boolean {
  if (snapshot.state === 'blocked' || !budgetAllows(snapshot.creations, now, policy)) return false;
  const last = snapshot.lastAttemptAt;
  return !(
    snapshot.state === 'lost' &&
    last !== null &&
    !(now - last >= gpuRetryDelayMs(snapshot.failedCreations, policy))
  );
}

/**
 * How long until `mayCreateGpuContext` allows the next attempt while `lost` (PEWORK-1036): 0 when it
 * allows one now, the rest of `gpuRetryDelayMs(failedCreations)` after the last attempt otherwise (a
 * clock that went backwards waits longer, as `mayCreateGpuContext` does). Null when no attempt will
 * become due by waiting: any state but `lost`, a clock that is not a finite number, or a budget that
 * leaves no creation (a loss only stays `lost` while it does, so this is a guard). Exactly when it
 * returns 0, `mayCreateGpuContext` returns true.
 */
export function gpuRetryInMs(
  snapshot: GpuLifecycleSnapshot,
  now: number,
  policy: GpuLifecyclePolicy = DEFAULT_GPU_LIFECYCLE_POLICY
): number | null {
  if (snapshot.state !== 'lost' || !budgetAllows(snapshot.creations, now, policy)) return null;
  const last = snapshot.lastAttemptAt;
  if (last === null) return 0;
  if (!Number.isFinite(last)) return null;
  const elapsed = now - last;
  const delay = gpuRetryDelayMs(snapshot.failedCreations, policy);
  return elapsed >= delay ? 0 : delay - elapsed;
}

const snapshotOf = (
  previous: GpuLifecycleSnapshot,
  changes: Partial<Omit<GpuLifecycleSnapshot, 'creations'>> & { creations?: readonly number[] }
): GpuLifecycleSnapshot =>
  Object.freeze({
    ...previous,
    ...changes,
    creations: Object.freeze([...(changes.creations ?? previous.creations)]),
  });

/** `lost` for `reason`, unless the budget leaves no creation to recover with: then `blocked`. */
const lostOrBlocked = (
  previous: GpuLifecycleSnapshot,
  creations: readonly number[],
  reason: GpuFailureReason,
  now: number,
  policy: GpuLifecyclePolicy
): GpuLifecycleSnapshot => {
  const recoverable = budgetAllows(creations, now, policy);
  // The backoff runs from the loss, not from a creation long before it (review of PEWORK-1027).
  const at = Number.isFinite(now) ? now : Number.POSITIVE_INFINITY;
  return snapshotOf(previous, { state: recoverable ? 'lost' : 'blocked', reason, creations, lastAttemptAt: at });
};

/**
 * The next snapshot after `event` at `now`. Never throws: an event that does not apply in the current
 * state (a restore while available, anything once blocked) leaves the snapshot as it is, except that a
 * failed run is always counted.
 */
export function nextGpuLifecycle(
  snapshot: GpuLifecycleSnapshot,
  event: GpuLifecycleEvent,
  now: number,
  policy: GpuLifecyclePolicy = DEFAULT_GPU_LIFECYCLE_POLICY
): GpuLifecycleSnapshot {
  const creations = creationsInWindow(snapshot.creations, now, policy);
  const at = Number.isFinite(now) ? now : Number.POSITIVE_INFINITY;
  if (event.type === 'run-failed') {
    const reason = GPU_FAILURE_REASONS.includes(event.reason) ? event.reason : 'gl-error';
    const counted = { runFailures: snapshot.runFailures + 1, lastRunFailure: reason };
    // A lost context is the only run failure that says the GPU is gone. Out of memory, a texture
    // limit, a compile failure or another GL error refuse that run; the next run may still succeed.
    if (reason === 'context-lost' && (snapshot.state === 'available' || snapshot.state === 'restoring')) {
      return lostOrBlocked(snapshotOf(snapshot, counted), creations, reason, now, policy);
    }
    return snapshotOf(snapshot, counted);
  }
  if (snapshot.state === 'blocked') return snapshot;
  switch (event.type) {
    case 'created':
      // Recorded whatever the state: the caller asked `mayCreateGpuContext` first, and a creation it
      // made anyway still counts against the budget.
      return snapshotOf(snapshot, {
        state: 'available',
        reason: null,
        creations: [...creations, at].slice(-policy.maxCreations),
        failedCreations: 0,
        lastAttemptAt: at,
      });
    case 'create-failed': {
      const reason = GPU_FAILURE_REASONS.includes(event.reason) ? event.reason : 'gl-error';
      // A failed attempt does not spend the creation budget; it is bounded by its own count.
      const failedCreations = snapshot.failedCreations + 1;
      // No WebGL2 at all is not something a retry fixes.
      const blocked = reason === 'no-webgl2' || failedCreations >= policy.maxFailedCreations;
      return snapshotOf(snapshot, {
        state: blocked ? 'blocked' : 'lost',
        reason,
        creations,
        failedCreations,
        lastAttemptAt: at,
      });
    }
    case 'contextlost':
      if (snapshot.state === 'lost') return snapshot;
      return lostOrBlocked(snapshot, creations, 'context-lost', now, policy);
    case 'contextrestored':
      // Only a context that was lost can be restored; an unexpected restore changes nothing.
      return snapshot.state === 'lost'
        ? snapshotOf(snapshot, { state: 'restoring', reason: 'context-lost' })
        : snapshot;
  }
}

/** Whether a filter with a GPU form can be offered: the GPU is not known to be unusable for good. */
export const gpuLifecycleOffersFilters = (snapshot: GpuLifecycleSnapshot): boolean => snapshot.state !== 'blocked';

export type GpuLifecycle = Readonly<{
  snapshot: () => GpuLifecycleSnapshot;
  dispatch: (event: GpuLifecycleEvent) => GpuLifecycleSnapshot;
  mayCreate: () => boolean;
  /** `gpuRetryInMs` now, with this store's clock and policy. */
  retryInMs: () => number | null;
  /** Calls `listener` after every change of snapshot; returns the unsubscribe. A throwing listener is reported, never propagated. */
  subscribe: (listener: (snapshot: GpuLifecycleSnapshot) => void) => () => void;
}>;

const NOTIFICATION_LIMIT = 1000;

/** A lifecycle store around `nextGpuLifecycle`, with an injected clock. */
export function createGpuLifecycle({
  now,
  policy = DEFAULT_GPU_LIFECYCLE_POLICY,
}: Readonly<{ now: () => number; policy?: GpuLifecyclePolicy }>): GpuLifecycle {
  const checked = readGpuLifecyclePolicy(policy);
  let current = INITIAL_GPU_LIFECYCLE;
  const listeners = new Set<(snapshot: GpuLifecycleSnapshot) => void>();
  const notifications: {
    snapshot: GpuLifecycleSnapshot;
    listeners: readonly ((snapshot: GpuLifecycleSnapshot) => void)[];
  }[] = [];
  let notifying = false;
  const notify = (snapshot: GpuLifecycleSnapshot) => {
    // Keep each transition's listener set, but queue reentrant transitions until the current snapshot has reached
    // every listener. State mutation remains synchronous; only observer delivery is serialized.
    notifications.push({ snapshot, listeners: [...listeners] });
    if (notifying) return;
    notifying = true;
    try {
      for (let cursor = 0; cursor < notifications.length; cursor++) {
        // A listener that answers every transition with another one would otherwise never let the queue drain.
        if (cursor === NOTIFICATION_LIMIT) {
          console.error('GPU state listeners keep causing transitions; later notifications were dropped');
          break;
        }
        const notification = notifications[cursor]!;
        for (const listener of notification.listeners) {
          try {
            listener(notification.snapshot);
          } catch (error) {
            console.error('A GPU state listener failed', error);
          }
        }
      }
    } finally {
      notifications.length = 0;
      notifying = false;
    }
  };
  return Object.freeze({
    snapshot: () => current,
    mayCreate: () => mayCreateGpuContext(current, now(), checked),
    retryInMs: () => gpuRetryInMs(current, now(), checked),
    dispatch: (event: GpuLifecycleEvent) => {
      const next = nextGpuLifecycle(current, event, now(), checked);
      if (next === current) return current;
      current = next;
      notify(next);
      // This transition's snapshot, even if a listener has moved the state on; `snapshot()` reads the latest.
      return next;
    },
    subscribe: (listener: (snapshot: GpuLifecycleSnapshot) => void) => {
      const own = (snapshot: GpuLifecycleSnapshot) => listener(snapshot);
      listeners.add(own);
      return () => {
        listeners.delete(own);
      };
    },
  });
}
