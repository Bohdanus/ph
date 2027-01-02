import { useEffect, useMemo, useRef, type PointerEvent } from 'react';

import {
  claimDocumentGesture,
  holdsDocumentGesture,
  releaseDocumentGesture,
  type DocumentGestureReceiptSlot,
} from './document-gesture.ts';

type RectDragKind = 'text-box' | 'crop-box';
type PointerHandler = (event: PointerEvent<HTMLDivElement>) => unknown;

/**
 * The document claim of a Text or Crop box press (PEWORK-1672, PEMSG-11355).
 *
 * Both tools place, move, resize and rotate their box through `useRect`, which starts tracking, captures the pointer and previews the
 * geometry as soon as it accepts a press, and then writes the draft's rectangle and angle from its own refs. The other tools that share
 * `useRect` claim the document gesture before delegating; these two did not, so a press that arrived while a semantic command (a
 * History command) held the page was accepted, measured and written into a draft the command had frozen, and a drag that was already
 * live when a command was asked for could still publish its release over the command.
 *
 * The existing claim answers both, with no lock or flag of its own: it refuses, and says so, while the page is held or another gesture
 * is open, and while it is open the History entries refuse first-wins until the release. It is taken before the press reaches the
 * hook, and given back once the hook has nothing pressed: a press the hook refused, the accepted release, a cancel or a lost
 * capture. An event of another pointer, or a refused release of the same one, leaves it where it is.
 *
 * A consumer whose `onChangeEnd` writes through a writer that itself refuses while a gesture is open (the Text tool's implicit commit)
 * calls `release` first, as the marquee does.
 */
export function useRectDragClaim(kind: RectDragKind) {
  const claimedRef = useRef<(DocumentGestureReceiptSlot & { pointerId: number | null }) | null>(null);

  const claim = useMemo(() => {
    const release = () => {
      const held = claimedRef.current;
      if (!held) return;
      claimedRef.current = null;
      releaseDocumentGesture(kind, held.pointerId, held.current);
    };

    /** Runs the handler, then gives the claim back if this component holds it and nothing is pressed any more. */
    const settle = (event: PointerEvent<HTMLDivElement>, handler: PointerHandler, isPressed: () => boolean) => {
      try {
        return handler(event);
      } finally {
        if (claimedRef.current && !isPressed()) release();
      }
    };

    /** A press is claimed before the hook sees it, read under the hook's own rule (a primary press, and no other pointer down). */
    const press = (event: PointerEvent<HTMLDivElement>, handler: PointerHandler, isPressed: () => boolean) => {
      if (event.button === 0 && !isPressed()) {
        const pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
        const held = { pointerId, current: null };
        if (!claimDocumentGesture(kind, pointerId, held)) return undefined;
        claimedRef.current = held;
      }
      return settle(event, handler, isPressed);
    };

    /** A move or release of a press whose claim was taken from it is its cancellation: nothing more is drawn or published. */
    const unlessRevoked = (event: PointerEvent<HTMLDivElement>, handler: PointerHandler, cancel: PointerHandler) => {
      const held = claimedRef.current;
      const pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
      if (!held || held.pointerId !== pointerId || holdsDocumentGesture(held.current)) return handler(event);
      release();
      return cancel(event);
    };

    return { release, press, settle, unlessRevoked };
  }, [kind]);

  // An unmount between the press and the release is an abort like any other, and bounds a leaked claim to the mount that leaked it.
  useEffect(() => claim.release, [claim]);

  return claim;
}
