import { useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { isDocumentGestureHeldByAnother, type DocumentGestureReceipt } from './document-gesture.ts';

/**
 * Remembers the layer preview a gesture installed. `cancelLayerPreview` names only a layer, so a gesture whose claim was taken
 * from it asks here first: once a successor holds the document, the slot is this gesture's only while it still holds the very
 * record this gesture put there.
 */
export function useGesturePreview() {
  const [{ previewLayers }] = useStore();
  const previewLayersRef = useRef(previewLayers);
  useLayoutEffect(() => {
    previewLayersRef.current = previewLayers;
  }, [previewLayers]);
  const installedRef = useRef<{ layerId: string; record: unknown } | null>(null);

  return useMemo(() => {
    const slots = (): Record<string, unknown> => previewLayersRef.current?.current ?? {};
    /** Whether the slot still holds the very record this gesture put there, whoever holds the claim. Bound now. */
    const own = () => {
      const installed = installedRef.current;
      return () => installed !== null && slots()[installed.layerId] === installed.record;
    };
    /** Binds what is installed now, for a cleanup that runs after a later gesture may have written. */
    const dropper = (receipt: DocumentGestureReceipt | null) => {
      const isOwn = own();
      return () => !isDocumentGestureHeldByAnother(receipt) || isOwn();
    };

    return {
      forget: () => {
        installedRef.current = null;
      },
      /** Runs a preview write and notes what it put in a layer's slot. */
      write: <T>(run: () => T): T => {
        const before = { ...slots() };
        const result = run();
        for (const [layerId, record] of Object.entries(slots())) {
          if (before[layerId] !== record) installedRef.current = { layerId, record };
        }
        return result;
      },
      own,
      dropper,
      mayDrop: (receipt: DocumentGestureReceipt | null) => dropper(receipt)(),
    };
  }, []);
}
