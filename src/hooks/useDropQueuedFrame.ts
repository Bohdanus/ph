import { useLayoutEffect } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';

/**
 * A toolbar slider publishes on the next animation frame. Once another photo or layer is active, what it queued belongs
 * to the one that was left, so the frame and the value are dropped there and then. Leaving and coming back drops it
 * too, and so does unmounting.
 */
export function useDropQueuedFrame(rafIdRef: { current: number | null }, pendingRef: { current: unknown }): void {
  const [{ documentId, documentRevision, activeLayerId }] = useStore();

  useLayoutEffect(
    () => () => {
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
      pendingRef.current = null;
    },
    [documentId, documentRevision, activeLayerId, rafIdRef, pendingRef]
  );
}
