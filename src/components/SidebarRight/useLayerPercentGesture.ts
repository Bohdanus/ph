import { useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { Layer } from '@/contexts/layer-types.ts';
import { useStore } from '@/contexts/StoreContext.tsx';
import { getLiveLayer } from '@/contexts/layer-utils.ts';

type Draft = { layer: Layer; percent: number };
/**
 * The pointer holding the control, the layer it was pressed on and the scope of that press. The layer is null once it
 * is gone, or when the press cannot edit.
 */
type Owner = { pointerId: number; layer: Layer | null; scope: string };

/**
 * One gesture on a layer's percentage slider, committed once when it ends.
 *
 * A range input's change event names no pointer, so a change is accepted while a pointer holds the control only when
 * that pointer was the last one seen on it. The draft and the gesture belong to one exact layer object: whatever
 * replaces it ends the gesture uncommitted. The refs answer an event that arrives before React has rendered again.
 */
export function useLayerPercentGesture(layer: Layer, stored: number, commit: (value: number) => void) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const ownerRef = useRef<Owner | null>(null);
  const sourceRef = useRef<number | null>(null);
  const [{ documentId, getCurrentState }] = useStore();
  const editable = !layer.locked && !layer.isBedrock;
  /** The accepted layer, which can be ahead of the one this render was given. */
  const readLive = () => getLiveLayer(getCurrentState(), documentId, layer.id);
  /** Which load of the document this is and which layer is chosen in it: either changing ends a pointer's gesture. */
  const readScope = () => {
    const live = getCurrentState();
    return `${live.documentRevision}/${live.activeLayerId}`;
  };

  const keep = (next: Draft | null) => {
    draftRef.current = next;
    setDraft(next);
  };

  useLayoutEffect(
    () => () => {
      // Only what belongs to the departing layer is revoked: a press whose blur replaced the layer is already tied to
      // the new one. The pointer may still be down, so it stays on record and nothing more it sends is accepted.
      if (ownerRef.current?.layer === layer) ownerRef.current.layer = null;
      if (draftRef.current?.layer === layer) draftRef.current = null;
      setDraft((current) => (current?.layer === layer ? null : current));
    },
    [layer]
  );

  const finish = () => {
    const accepted = draftRef.current;
    keep(null);
    if (!editable || accepted?.layer !== layer || readLive() !== layer) return;
    if (accepted.percent / 100 !== stored) commit(accepted.percent / 100);
  };

  /** The owner's own release or cancellation: it gives the control up, whatever became of its layer. */
  const release = (pointerId: number): Owner | null => {
    const owner = ownerRef.current;
    if (!owner || owner.pointerId !== pointerId) return null;
    ownerRef.current = null;
    sourceRef.current = null;
    return owner;
  };

  const cancel = (event: ReactPointerEvent<HTMLInputElement>) => {
    if (release(event.pointerId)) keep(null);
  };

  const finishUnowned = () => {
    if (ownerRef.current === null) finish();
  };

  return {
    percent: draft?.layer === layer ? draft.percent : Math.round(stored * 100),
    inputProps: {
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const owner = ownerRef.current;
        if (!editable || readLive() !== layer) return;
        if (owner && (sourceRef.current !== owner.pointerId || owner.layer !== layer || owner.scope !== readScope()))
          return;
        keep({ layer, percent: Number(event.currentTarget.value) });
      },
      onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => {
        const owner = ownerRef.current;
        if (owner && owner.layer !== null && owner.pointerId !== event.pointerId) {
          sourceRef.current = null;
          event.preventDefault();
          return;
        }
        const next: Owner = { pointerId: event.pointerId, layer: null, scope: readScope() };
        // The control shows `layer`. When the Store already holds another object there, that one was not pressed.
        const showsAccepted = readLive() === layer;
        ownerRef.current = next;
        sourceRef.current = event.pointerId;
        // A field elsewhere that commits as it loses focus does so now, before this press is tied to a layer.
        const focused = event.currentTarget.ownerDocument.activeElement;
        if (focused instanceof HTMLElement && focused !== event.currentTarget) focused.blur();
        try {
          // Range controls do not have to receive implicit pointer capture in every browser. Explicit capture keeps
          // the owner's terminal event on this input even if a drag blurs it or leaves its bounds.
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
          // Without capture the release may never arrive here, so this press edits nothing.
          return;
        }
        if (showsAccepted && readScope() === next.scope) next.layer = readLive() ?? null;
      },
      onPointerMove: (event: ReactPointerEvent<HTMLInputElement>) => {
        const owner = ownerRef.current;
        if (owner) sourceRef.current = owner.pointerId === event.pointerId ? event.pointerId : null;
      },
      onPointerUp: (event: ReactPointerEvent<HTMLInputElement>) => {
        const owner = release(event.pointerId);
        if (owner?.layer !== layer) return;
        if (owner.scope === readScope()) finish();
        else keep(null);
      },
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
        // Escape can put the starting value back during a drag, and that change has to be heard.
        if (event.key === 'Escape') return;
        const owner = ownerRef.current;
        if (!owner) return;
        // A key takes the control from a pointer that no longer holds it and has nothing of this layer to end.
        if (owner.layer !== layer && !event.currentTarget.hasPointerCapture?.(owner.pointerId)) ownerRef.current = null;
        else sourceRef.current = null;
      },
      // Pointer-owned drags can blur when capture or focus moves mid-gesture. Only their own up or cancel may end the
      // draft; key up and blur end keyboard edits alone.
      onKeyUp: finishUnowned,
      onBlur: finishUnowned,
    },
  };
}
