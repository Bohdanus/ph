import { useEffect, useRef, useState } from 'react';
import type { GpuRunnerState } from '../filters/gpu-runner-lifecycle.ts';
import { getGpuState, getWebGL2FilterRunner, gpuRetryDueInMs } from '../filters/webgl2-filter-runner.ts';
import { useGpuState } from './useGpuState.ts';

/**
 * Added to the lifecycle's own wait before the re-probe fires, so a timer that fires on the dot (or a
 * clock that rounds) does not find the attempt a millisecond early.
 */
export const GPU_RETRY_MARGIN_MS = 50;

/**
 * PEWORK-1036: while `active` (a dialog or the Filter Gallery shows a GPU refusal) and the GPU is
 * `lost`, asks for the runner once when the lifecycle's backoff allows the next attempt, so a refusal
 * left on screen recovers by itself when the GPU is back, without the user touching anything.
 *
 * - One timer at a time: the rest of `gpuRetryDelayMs(failedCreations)` after `lastAttemptAt`, with
 *   the lifecycle's own clock and policy (`gpuRetryDueInMs`), plus `GPU_RETRY_MARGIN_MS`.
 * - The probe is `getWebGL2FilterRunner()`. A success makes the state `available`; the caller's own
 *   GPU-state subscription re-previews on that change. A failure moves `lastAttemptAt` and
 *   `failedCreations`, which re-renders this hook through `useGpuState` and schedules the next, doubled
 *   wait; the lifecycle's failure cap ends in `blocked`, where no timer runs. So the attempts are the
 *   lifecycle's own: at most `maxFailedCreations` in a row.
 * - A probe that changed nothing (the timer came early by the lifecycle's clock) schedules again for
 *   the rest of the wait, which is then positive: `gpuRetryDueInMs` is 0 exactly when an attempt is
 *   allowed, and an allowed attempt always changes the snapshot.
 * - No timer while not `active`, nor in `unknown`, `available`, `restoring` (the restore event and the
 *   caller's preview drive that) or `blocked`. The timer is cleared on every change and on unmount.
 */
export function useGpuRetryWhileRefused(active: boolean): void {
  const { state, lastAttemptAt, failedCreations } = useGpuState();
  // Bumped when a probe changed nothing, to schedule the rest of the wait.
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    if (!active || state !== 'lost') return undefined;
    const due = gpuRetryDueInMs();
    if (due === null) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      const before = getGpuState();
      getWebGL2FilterRunner();
      if (live && getGpuState() === before) setRecheck((count) => count + 1);
    }, due + GPU_RETRY_MARGIN_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, state, lastAttemptAt, failedCreations, recheck]);
}

/**
 * PEWORK-1036, for a caller with no GPU-state subscription of its own (the Filter Gallery): calls
 * `preview` once when, while `active`, the state moves from `lost` or `restoring` to `restoring` or
 * `available` (the GPU is back, or being restored). Nothing else asks: not a failure count, not a
 * change while not `active`, not `blocked`. A preview that itself brings the GPU back clears its
 * refusal first, so the change it causes asks for nothing.
 */
export function usePreviewWhenGpuBack(active: boolean, state: GpuRunnerState, preview: () => void): void {
  const previousRef = useRef(state);
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = state;
    const wasGone = previous === 'lost' || previous === 'restoring';
    const isBack = state === 'available' || state === 'restoring';
    if (active && state !== previous && wasGone && isBack) preview();
  }, [active, state, preview]);
}
