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
  /** Counts drops, so that a frame that runs although it was cancelled can tell. */
  const dropsRef = useRef(0);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // What this render's controls were showing. A callback kept from an earlier render speaks for that, not for what is
  // open now.
  const renderTarget = JSON.stringify([documentId, documentRevision, activeLayerId]);

  // The live state, not this render's.
  const liveTarget = () => {
    const live = getCurrentState();
    return JSON.stringify([live.documentId, live.documentRevision, live.activeLayerId]);
  };
  const isStale = () => renderTarget !== liveTarget();

  const drop = useCallback(() => {
    if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
    rafIdRef.current = null;
    waitingRef.current = null;
    dropsRef.current += 1;
  }, []);

  // Dropped at the switch too, so leaving and coming back before the frame drops it. So does unmounting.
  useLayoutEffect(() => drop, [documentId, documentRevision, activeLayerId, drop]);

  /** Drops the waiting value, unless the caller's target has been left: then what waits is not its own. */
  const cancel = () => {
    if (!isStale()) drop();
  };

  /** The value waiting for this target: the base for a second change inside the same frame. */
  const waiting = (): T | null => {
    const queued = waitingRef.current;
    return !isStale() && queued !== null && queued.target === renderTarget ? queued.value : null;
  };

  /** Takes the waiting value and drops its frame. */
  const take = (): T | null => {
    const value = waiting();
    cancel();
    return value;
  };

  const queue = (value: T) => {
    if (!mountedRef.current || isStale()) return;
    waitingRef.current = { value, target: renderTarget };
    const scheduledAt = dropsRef.current;
    rafIdRef.current ??= requestAnimationFrame(() => {
      if (scheduledAt !== dropsRef.current) return;
      // Not `take`: this frame outlives the render that scheduled it, so it judges the value's own target.
      const due = waitingRef.current;
      drop();
      if (due !== null && due.target === liveTarget()) applyRef.current(due.value);
    });
  };

  return { queue, waiting, take, cancel };
}
