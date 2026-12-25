import { useCallback, useLayoutEffect, useRef } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';

/**
 * A toolbar slider publishes on the next animation frame. What waits for the frame belongs to the photo and layer the
 * slider was moved on: it is dropped when either is left, even if that has not rendered yet. `apply` is always the newest
 * one, so an unrelated change to the layer while the value waits does not get the preview refused.
 */
export function useSliderFrame<T>(apply: (value: T) => void) {
  const [{ documentId, documentRevision, activeLayerId, getCurrentState }] = useStore();
  const applyRef = useRef(apply);
  useLayoutEffect(() => {
    applyRef.current = apply;
  });
  const rafIdRef = useRef<number | null>(null);
  const waitingRef = useRef<{ value: T; target: string } | null>(null);

  // The live state, not this render's.
  const liveTarget = () => {
    const live = getCurrentState();
    return JSON.stringify([live.documentId, live.documentRevision, live.activeLayerId]);
  };

  const cancel = useCallback(() => {
    if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
    rafIdRef.current = null;
    waitingRef.current = null;
  }, []);

  // Dropped at the switch too, so leaving and coming back before the frame drops it. So does unmounting.
  useLayoutEffect(() => cancel, [documentId, documentRevision, activeLayerId, cancel]);

  /** The value waiting for this target: the base for a second change inside the same frame. */
  const waiting = (): T | null => {
    const queued = waitingRef.current;
    return queued !== null && queued.target === liveTarget() ? queued.value : null;
  };

  /** Takes the waiting value and drops its frame. */
  const take = (): T | null => {
    const value = waiting();
    cancel();
    return value;
  };

  const queue = (value: T) => {
    waitingRef.current = { value, target: liveTarget() };
    rafIdRef.current ??= requestAnimationFrame(() => {
      const due = take();
      if (due !== null) applyRef.current(due);
    });
  };

  return { queue, waiting, take, cancel };
}
