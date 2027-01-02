import { useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { Layer } from '@/contexts/layer-types.ts';
import { useStore } from '@/contexts/StoreContext.tsx';
import { getLiveLayer } from '@/contexts/layer-utils.ts';

/**
 * `layer` is the rendered object the draft is shown on, `target` the accepted one it will be written to. The Store
 * computes its accepted state apart from the one React renders, so the two are equal but never the same object: each is
 * only ever compared with its own kind.
 */
type Draft = { layer: Layer; target: Layer; percent: number };
/**
 * The pointer holding the control, the accepted layer it was pressed on and the scope of that press. The target is null
 * once it is gone, or when the press cannot edit.
 */
type Owner = { pointerId: number; target: Layer | null; scope: string };

/** Whether the two read the same on the panel: how a drawn layer is matched to an accepted one without identity. */
const readsTheSame = (a: Layer, b: Layer) =>
  a.name === b.name && a.locked === b.locked && a.opacity === b.opacity && a.fillOpacity === b.fillOpacity;

/**
 * One gesture on a layer's percentage slider, committed once when it ends.
 *
 * A range input's change event names no pointer, so a change is accepted while a pointer holds the control only when
 * that pointer was the last one seen on it. The draft and the gesture belong to one exact accepted layer: whatever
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

  /** The accepted layer behind what the control shows, taken as it is drawn. */
  const shownRef = useRef<Layer | undefined>(undefined);
  useLayoutEffect(() => {
    const accepted = readLive();
    // A write accepted after this render was computed is not what the control shows.
    shownRef.current = accepted && readsTheSame(accepted, layer) ? accepted : undefined;
    // Once a replacement has been drawn, the pointer that was editing the old layer can edit nothing, even if that
    // layer comes back. It may still be down, so it stays on record.
    const owner = ownerRef.current;
    if (owner && owner.target !== accepted) owner.target = null;
  });
  useLayoutEffect(
    () => () => {
      if (draftRef.current?.layer === layer) draftRef.current = null;
      setDraft((current) => (current?.layer === layer ? null : current));
    },
    [layer]
  );

  const finish = () => {
    const accepted = draftRef.current;
    keep(null);
    if (!editable || !accepted || accepted.target !== readLive()) return;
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
        const target = readLive();
        if (!editable || !target) return;
        if (owner) {
          if (sourceRef.current !== owner.pointerId || owner.target !== target || owner.scope !== readScope()) return;
        } else if (target !== shownRef.current) return;
        keep({ layer, target, percent: Number(event.currentTarget.value) });
      },
      onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => {
        const owner = ownerRef.current;
        if (owner && owner.target !== null && owner.pointerId !== event.pointerId) {
          sourceRef.current = null;
          event.preventDefault();
          return;
        }
        const next: Owner = { pointerId: event.pointerId, target: null, scope: readScope() };
        // When the Store holds another layer than the one the control was drawn from, that one was not pressed.
        const showsAccepted = shownRef.current !== undefined && readLive() === shownRef.current;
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
        if (showsAccepted && readScope() === next.scope) next.target = readLive() ?? null;
      },
      onPointerMove: (event: ReactPointerEvent<HTMLInputElement>) => {
        const owner = ownerRef.current;
        if (owner) sourceRef.current = owner.pointerId === event.pointerId ? event.pointerId : null;
      },
      onPointerUp: (event: ReactPointerEvent<HTMLInputElement>) => {
        const owner = release(event.pointerId);
        if (!owner?.target) return;
        if (owner.target === readLive() && owner.scope === readScope()) finish();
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
        if (owner.target !== readLive() && !event.currentTarget.hasPointerCapture?.(owner.pointerId))
          ownerRef.current = null;
        else sourceRef.current = null;
      },
      // Pointer-owned drags can blur when capture or focus moves mid-gesture. Only their own up or cancel may end the
      // draft; key up and blur end keyboard edits alone.
      onKeyUp: finishUnowned,
      onBlur: finishUnowned,
    },
  };
}
