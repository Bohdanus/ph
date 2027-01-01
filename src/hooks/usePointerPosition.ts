import React, { type RefObject, useCallback, useEffect, useRef } from 'react';
import { useResizeObserverRAF } from './useResizeObserver.ts';
import { containFit, type ContainDimensions } from '../util/contain-fit.ts';
import { readClientViewportRect } from '../util/client-viewport.ts';
import type { Point, Pos, Size } from '../contexts/general-types.ts';
import { inverseViewPoint, viewStateRef, viewportCenter } from '../contexts/view-state.ts';

export type { ContainDimensions } from '../util/contain-fit.ts';

function usablePointerViewport(rect: Pos | null, image: Size): boolean {
  if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0)
    return false;
  const { scale } = containFit(rect, image);
  return Number.isFinite(scale) && scale > 0;
}

function sameContainDimensions(left: ContainDimensions, right: ContainDimensions): boolean {
  return (
    left.innerWidth === right.innerWidth &&
    left.innerHeight === right.innerHeight &&
    left.outerWidth === right.outerWidth &&
    left.outerHeight === right.outerHeight &&
    left.offsetX === right.offsetX &&
    left.offsetY === right.offsetY &&
    left.scale === right.scale
  );
}

type FitInputs = Readonly<{ outerWidth: number; outerHeight: number; imageWidth: number; imageHeight: number }>;

function sameFitInputs(left: FitInputs, right: FitInputs): boolean {
  return (
    left.outerWidth === right.outerWidth &&
    left.outerHeight === right.outerHeight &&
    left.imageWidth === right.imageWidth &&
    left.imageHeight === right.imageHeight
  );
}

/**
 * The `data-*` attributes this hook publishes on its container, and what each one is.
 *
 * The e2e suite's `documentToCanvasOffset` re-implements the contain fit below, and until
 * now nothing compared the two: the round-trip test that claimed to was comparing that
 * helper against its own algebraic inverse, so it could not fail and never asked the app
 * anything. These attributes are the app ANSWERING, at runtime, from the same values
 * `getLocalCoords` uses, so `e2e/export/visual-regression.spec.ts` can assert the two
 * agree — at more than one rect size, including one that differs only in width.
 *
 * A `data-*` attribute rather than a `window` global on purpose: it cannot be read by
 * anything but a test that already has the element, it survives no reload state, and there
 * is no production branch to guard.
 */
export const FIT_ATTRIBUTES = {
  scale: 'data-fit-scale',
  offsetX: 'data-fit-offset-x',
  offsetY: 'data-fit-offset-y',
  outerWidth: 'data-fit-outer-width',
  outerHeight: 'data-fit-outer-height',
  documentWidth: 'data-fit-document-width',
  documentHeight: 'data-fit-document-height',
  /** The container's own viewport rect, so a reader can prove WHICH element was measured. */
  rectX: 'data-fit-rect-x',
  rectY: 'data-fit-rect-y',
} as const;

/**
 * How a tracked pointer ended without its `pointerup` reaching the caller (`onPointerLost`).
 *
 * - `'ended'`: the press is over. The caller finishes the gesture the way its `pointerup` handler
 *   would, and commits what was drawn.
 * - `'cancelled'`: the browser cancelled the pointer's stream. The app treats that as an abort, the
 *   same as the `pointercancel` it already handles: nothing is committed.
 */
export type PointerLossOutcome = 'ended' | 'cancelled';

export function usePointerPosition<T extends HTMLElement>(
  {
    ref,
    imageSize,
    onResize,
    onPointerLost,
  }: {
    ref: RefObject<T | null>;
    imageSize: Size;
    onResize?: (rect: ContainDimensions) => void;
    /**
     * Opt-in recovery for a press whose end the caller never hears about. The hook drops the tracked
     * pointer first, then calls this once, with the outcome. Without it nothing below is wired and the
     * hook behaves exactly as it did, which is what every caller but the Draw tool still gets.
     *
     * A pointer is lost when:
     * - the browser reports `lostpointercapture` for it with no button down (a `pointerup` that never
     *   reached the caller, for instance one swallowed in capture phase: Chrome still reports the loss,
     *   with `buttons === 0`). This ends the press.
     * - the capture is lost while the button is still down (another element took the pointer, or
     *   something released the capture). This does NOT end the press: `buttons` says it is still held.
     *   The hook then watches `window` for that pointer only, because a release over another element
     *   reaches `window` and not the caller: `pointerup` (primary button) ends it, a `pointermove`
     *   with `buttons === 0` ends it (the button was released outside the browser window), a
     *   `pointercancel` cancels it.
     * - the same pointer id presses again while the hook still tracks it. Pointer Events send
     *   `pointerdown` for a pointer only after all its buttons were released, so the earlier press is
     *   over; it is finalised as `'ended'` before the new one is accepted, so a new gesture can never
     *   absorb an abandoned one.
     *
     * Not handled on purpose: window `blur` and `visibilitychange`. A blur does not end a pointer's
     * stream (the button may still be held and, with capture, `pointerup` still arrives), the app's
     * pointercancel convention is driven by the browser telling it the stream died, and the chaos
     * spec asserts that a blur mid-stroke changes nothing. If the browser really does kill the
     * pointer it sends `pointercancel` or `lostpointercapture`, which are handled here.
     *
     * Every path is gated by the tracked pointer id: another pointer's events are ignored, and a press
     * of a different pointer id is still refused while one is tracked (first pointer wins).
     */
    onPointerLost?: (outcome: PointerLossOutcome) => void;
  }
  // {
  //   zoom = 1,
  //   panX = 0,
  //   panY = 0,
  // } = {}
) {
  const containerRectRef = useRef<Pos | null>(null);
  const containerScrollRef = useRef({ left: 0, top: 0 });
  const containerScrollTargetRef = useRef<T | null>(null);
  const pointerCancelTargetRef = useRef<T | null>(null);
  const activePointerId = useRef<number | null>(null);
  const cancelTrackedPointerRef = useRef<(() => void) | null>(null);
  const validatedPointRef = useRef<{
    event: React.PointerEvent<T>;
    rect: Pos;
    dimensions: ContainDimensions;
    scroll: { left: number; top: number };
  } | null>(null);
  /** The element the capture was taken on, so a release without an event can name it. */
  const captureTargetRef = useRef<{ releasePointerCapture?: (id: number) => void } | null>(null);
  const isMouseDown = useRef(false);
  const pointerTypeRef = useRef<PointerEvent['pointerType']>('mouse');
  /** Takes down whatever listens for the end of the tracked pointer (`onPointerLost`), or null. */
  const lossWatchTeardownRef = useRef<(() => void) | null>(null);

  // coordinates of the contained image within container
  const dimensionsRef = useRef<ContainDimensions>({
    innerWidth: 0,
    innerHeight: 0,
    outerWidth: 0,
    outerHeight: 0,
    offsetX: 0,
    offsetY: 0,
    scale: 1,
  });

  const onResizeRef = useRef(onResize);
  useEffect(() => {
    onResizeRef.current = onResize;
  }, [onResize]);

  const onPointerLostRef = useRef(onPointerLost);
  useEffect(() => {
    onPointerLostRef.current = onPointerLost;
  }, [onPointerLost]);

  /**
   * The last set of values written to the `data-fit-*` attributes, as one string.
   *
   * `getLocalCoords` measures the container on every pointer event, so publishing
   * unconditionally would be nine `setAttribute` calls per `pointermove` in production. This
   * signature makes the write path cold: nine number-to-string conversions and one comparison per
   * event, zero DOM writes when neither the fit nor the container position changed.
   */
  const publishedFitRef = useRef<Readonly<{
    scale: number;
    offsetX: number;
    offsetY: number;
    outerWidth: number;
    outerHeight: number;
    imageWidth: number;
    imageHeight: number;
    rectX: number;
    rectY: number;
  }> | null>(null);
  const fitInputsRef = useRef<FitInputs | null>(null);

  const onPointerCancel = useCallback((e: PointerEvent) => {
    if (activePointerId.current === e.pointerId) {
      clearEvent();
    }
  }, []);

  /**
   * The tracked pointer is gone without a `pointerup`: drop it, then tell the caller. Dropping first
   * means the caller's own finish routine finds the hook idle, and the loss watch is already down, so
   * the same loss cannot be reported twice.
   */
  const endLostPointer = useCallback(
    (outcome: PointerLossOutcome) => {
      // Capture loss may arrive before the resize observer reports a collapsed viewport.
      // Re-measure before treating the loss as a completed stroke.
      const rect = ref.current ? readClientViewportRect(ref.current) : null;
      const finalOutcome = outcome === 'ended' && !usablePointerViewport(rect, imageSize) ? 'cancelled' : outcome;
      clearEvent();
      onPointerLostRef.current?.(finalOutcome);
    },
    [ref, imageSize]
  );

  // Give up a gesture that cannot finish: a collapsed viewport cannot map the pointer to
  // a document point, and a mouse chord sends no primary pointerup. Tools with loss
  // recovery receive the same cancellation as a browser loss. Other tools already handle
  // pointercancel on their capture target or container.
  cancelTrackedPointerRef.current = () => {
    const pointerId = activePointerId.current;
    if (pointerId === null) return;
    if (onPointerLostRef.current) {
      endLostPointer('cancelled');
      return;
    }
    const target = captureTargetRef.current as HTMLElement | null;
    clearEvent();
    if (target) {
      const cancellation = new Event('pointercancel', { bubbles: true });
      Object.defineProperty(cancellation, 'pointerId', { value: pointerId });
      target.dispatchEvent(cancellation);
    }
  };

  const hasUsableViewport = (event: React.PointerEvent<T>) => {
    const rect = ref.current ? calculateDimensions() : null;
    const { scale } = dimensionsRef.current;
    const usable = usablePointerViewport(rect, imageSize) && Number.isFinite(scale) && scale > 0;
    if (!usable) cancelTrackedPointerRef.current?.();
    validatedPointRef.current =
      usable && rect
        ? { event, rect, dimensions: dimensionsRef.current, scroll: { ...containerScrollRef.current } }
        : null;
    return usable;
  };

  // Window-level events after the capture was lost with the button still down. Gated by the tracked
  // pointer id, so no other pointer's `pointerup`, `pointermove` or `pointercancel` can end the press.
  const onWindowPointerEvent = useCallback(
    (e: PointerEvent) => {
      if (activePointerId.current !== e.pointerId) return;

      if (e.type === 'pointercancel') {
        endLostPointer('cancelled');
      } else if (e.type === 'pointerup') {
        // Symmetric with `isPointerUpValid`: a release of another button is not the end of the primary press.
        if (e.button === 0) endLostPointer('ended');
      } else if (e.buttons === 0) {
        // `pointermove` with nothing pressed: the button was released where no `pointerup` can reach the page.
        endLostPointer('ended');
      }
    },
    [endLostPointer]
  );

  const onLostPointerCapture = useCallback(
    (e: PointerEvent) => {
      if (activePointerId.current !== e.pointerId) return;

      // Measured in Chrome: the implicit release after a `pointerup` (even one swallowed before the app saw
      // it) arrives with `buttons === 0`; a capture released while the button is down arrives with
      // `buttons === 1`. A missing `buttons` proves nothing, so it keeps the press alive.
      if (e.buttons === 0) {
        endLostPointer('ended');
        return;
      }

      // Still pressed: the press goes on. The release will land on whatever is under the pointer.
      const previousTeardown = lossWatchTeardownRef.current;
      for (const type of ['pointerup', 'pointermove', 'pointercancel'] as const) {
        window.addEventListener(type, onWindowPointerEvent);
      }
      lossWatchTeardownRef.current = () => {
        previousTeardown?.();
        for (const type of ['pointerup', 'pointermove', 'pointercancel'] as const) {
          window.removeEventListener(type, onWindowPointerEvent);
        }
      };
    },
    [endLostPointer, onWindowPointerEvent]
  );

  // A press that is still tracked when the hook unmounts must not leave `window` listeners behind.
  useEffect(
    () => () => {
      const teardown = lossWatchTeardownRef.current;
      lossWatchTeardownRef.current = null;
      teardown?.();
    },
    []
  );

  const syncPointerCancelListener = useCallback(() => {
    const node = ref.current;
    // Keep the capture's cancellation listener on its current container for the full gesture.
    // It can be moved after clearEvent resets activePointerId.
    if (!node || activePointerId.current !== null) return;

    const previous = pointerCancelTargetRef.current;
    if (previous === node) return;
    if (typeof previous?.removeEventListener === 'function') {
      previous.removeEventListener('pointercancel', onPointerCancel);
    }
    pointerCancelTargetRef.current = null;

    if (typeof node.addEventListener === 'function' && typeof node.removeEventListener === 'function') {
      node.addEventListener('pointercancel', onPointerCancel);
      pointerCancelTargetRef.current = node;
    }
  }, [onPointerCancel, ref]);

  const syncPointerCancelListenerRef = useRef(syncPointerCancelListener);
  syncPointerCancelListenerRef.current = syncPointerCancelListener;

  // The active listener follows the latest ref during input, but its teardown belongs to
  // the hook lifetime. Ref-object replacement during a captured gesture must not remove it.
  useEffect(() => {
    syncPointerCancelListenerRef.current();
    return () => {
      const node = pointerCancelTargetRef.current;
      if (typeof node?.removeEventListener === 'function') {
        node.removeEventListener('pointercancel', onPointerCancel);
      }
      pointerCancelTargetRef.current = null;
    };
  }, [onPointerCancel]);

  const onContainerScroll = useCallback((event: Event) => {
    const node = event.currentTarget as T;
    containerScrollRef.current = {
      left: Number.isFinite(node.scrollLeft) ? node.scrollLeft : 0,
      top: Number.isFinite(node.scrollTop) ? node.scrollTop : 0,
    };
  }, []);

  const syncContainerScroll = useCallback(() => {
    const node = ref.current;
    if (!node) return containerScrollRef.current;

    if (containerScrollTargetRef.current !== node) {
      const previous = containerScrollTargetRef.current;
      if (typeof previous?.removeEventListener === 'function') {
        previous.removeEventListener('scroll', onContainerScroll);
      }
      if (typeof node.addEventListener === 'function' && typeof node.removeEventListener === 'function') {
        node.addEventListener('scroll', onContainerScroll, { passive: true });
        containerScrollTargetRef.current = node;
      } else {
        containerScrollTargetRef.current = null;
      }
    }

    containerScrollRef.current = {
      left: Number.isFinite(node.scrollLeft) ? node.scrollLeft : 0,
      top: Number.isFinite(node.scrollTop) ? node.scrollTop : 0,
    };
    return containerScrollRef.current;
  }, [onContainerScroll, ref]);

  useEffect(() => {
    syncContainerScroll();
    return () => {
      const node = containerScrollTargetRef.current;
      if (typeof node?.removeEventListener === 'function') {
        node.removeEventListener('scroll', onContainerScroll);
      }
      containerScrollTargetRef.current = null;
    };
  }, [onContainerScroll, syncContainerScroll]);

  const publishFit = useCallback(
    (dimensions: ContainDimensions, rect: Pos, image: Size) => {
      const previous = publishedFitRef.current;
      if (
        previous &&
        previous.scale === dimensions.scale &&
        previous.offsetX === dimensions.offsetX &&
        previous.offsetY === dimensions.offsetY &&
        previous.outerWidth === dimensions.outerWidth &&
        previous.outerHeight === dimensions.outerHeight &&
        previous.imageWidth === image.width &&
        previous.imageHeight === image.height &&
        previous.rectX === rect.x &&
        previous.rectY === rect.y
      )
        return;

      const node = ref.current;
      // Not `if (!node)`: the ref is generic over `T extends HTMLElement` and callers and
      // tests put a measured stub in it, so a truthy node is not necessarily an element, and
      // the caller has no interest in the attributes at all.
      if (typeof node?.setAttribute !== 'function') return;

      // Recorded only once the write has actually happened. Recording before the node check
      // marked the values published for a call that wrote nothing, and the signature then
      // matched for every later call with the same dimensions - so a first `calculateDimensions`
      // that ran before the element was attached suppressed the publish for good, and the
      // attributes never appeared at all.
      publishedFitRef.current = {
        scale: dimensions.scale,
        offsetX: dimensions.offsetX,
        offsetY: dimensions.offsetY,
        outerWidth: dimensions.outerWidth,
        outerHeight: dimensions.outerHeight,
        imageWidth: image.width,
        imageHeight: image.height,
        rectX: rect.x,
        rectY: rect.y,
      };

      node.setAttribute(FIT_ATTRIBUTES.scale, String(dimensions.scale));
      node.setAttribute(FIT_ATTRIBUTES.offsetX, String(dimensions.offsetX));
      node.setAttribute(FIT_ATTRIBUTES.offsetY, String(dimensions.offsetY));
      node.setAttribute(FIT_ATTRIBUTES.outerWidth, String(dimensions.outerWidth));
      node.setAttribute(FIT_ATTRIBUTES.outerHeight, String(dimensions.outerHeight));
      node.setAttribute(FIT_ATTRIBUTES.documentWidth, String(image.width));
      node.setAttribute(FIT_ATTRIBUTES.documentHeight, String(image.height));
      node.setAttribute(FIT_ATTRIBUTES.rectX, String(rect.x));
      node.setAttribute(FIT_ATTRIBUTES.rectY, String(rect.y));
    },
    [ref]
  );

  const readContainerRect = useCallback((): Pos | null => {
    syncContainerScroll();
    syncPointerCancelListener();
    const node = ref.current;
    if (!node) return containerRectRef.current;
    const rect = readClientViewportRect(node);

    const previous = containerRectRef.current;
    if (
      previous &&
      previous.x === rect.x &&
      previous.y === rect.y &&
      previous.width === rect.width &&
      previous.height === rect.height
    )
      return previous;

    containerRectRef.current = rect;
    return rect;
  }, [ref, syncContainerScroll, syncPointerCancelListener]);

  const calculateDimensions = useCallback((): Pos | null => {
    const rect = readContainerRect() ?? containerRectRef.current;
    if (!rect) return null;

    const { width: outerWidth, height: outerHeight } = rect;

    const nextInputs = {
      outerWidth,
      outerHeight,
      imageWidth: imageSize.width,
      imageHeight: imageSize.height,
    };
    const inputsChanged = !fitInputsRef.current || !sameFitInputs(fitInputsRef.current, nextInputs);
    let dimensionsChanged = false;
    if (inputsChanged) {
      const nextDimensions = containFit({ width: outerWidth, height: outerHeight }, imageSize);
      dimensionsChanged = !sameContainDimensions(dimensionsRef.current, nextDimensions);
      // Keep the fit object stable between real layout changes. Consumers use this identity to
      // avoid repainting overlays for a pointer event that only needs a fresh coordinate read.
      if (dimensionsChanged) dimensionsRef.current = nextDimensions;
      fitInputsRef.current = nextInputs;
    }

    publishFit(dimensionsRef.current, rect, imageSize);
    if (dimensionsChanged) onResizeRef.current?.(dimensionsRef.current);
    const { scale } = dimensionsRef.current;
    if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) {
      cancelTrackedPointerRef.current?.();
    }
    return rect;
  }, [imageSize, publishFit, readContainerRect]);

  useEffect(() => {
    calculateDimensions();
  }, [calculateDimensions]);

  // The observer is a resize trigger; its border-box payload is not the client viewport used by fit.
  useResizeObserverRAF(ref, () => calculateDimensions());

  /**
   * Drop the tracked pointer, releasing the capture if it is still held.
   *
   * `target` is the element the capture was taken ON, which is `e.currentTarget` and not
   * necessarily `ref.current`: `useRect` and the tool areas put their handlers on their own
   * element while `ref` is the container. Release has to name the capturing element, so
   * `captureTarget` records it at press time.
   *
   * Passing no target uses the recorded one, which is what lets an abort route call this
   * without holding an event.
   */
  function clearEvent(target?: { releasePointerCapture?: (id: number) => void } | null) {
    const captureTarget = target ?? captureTargetRef.current;

    // First, so the `lostpointercapture` that releasing the capture below leads to is never taken for
    // the pointer's own release: this is the owner ending the gesture, not the browser reporting a loss.
    const lossWatchTeardown = lossWatchTeardownRef.current;
    lossWatchTeardownRef.current = null;
    lossWatchTeardown?.();

    // Safe even if capture was already lost
    try {
      // Only the `null` sentinel means "no active pointer" -- a truthiness test also
      // reads a pointer numbered 0 as absent, because Pointer Events reserves only `-1`
      // and a UA may number from 0. Defensive rather than a fix for a reported engine.
      if (activePointerId.current !== null && typeof captureTarget?.releasePointerCapture === 'function') {
        captureTarget.releasePointerCapture(activePointerId.current);
      }
    } catch {
      // ignore
    }

    isMouseDown.current = false;
    activePointerId.current = null;
    captureTargetRef.current = null;
    syncPointerCancelListenerRef.current();
  }

  const isPointerDownValid = (e: React.PointerEvent<T>) => {
    if (e.button !== 0) return false; // Only handle left click

    // First pointer wins (this should prevent against multiclick??)
    if (activePointerId.current !== null) {
      // With `onPointerLost`, the SAME pointer pressing again is proof its previous press is over (a
      // pointer cannot press again while still pressed), so that stale gesture is finalised first and
      // the new press is accepted. A different pointer id is still refused: it may be a second finger.
      if (!onPointerLostRef.current || activePointerId.current !== e.pointerId) return false;
      endLostPointer('ended');
    }

    if (!hasUsableViewport(e)) return false;
    syncPointerCancelListener();
    isMouseDown.current = true;
    pointerTypeRef.current = e.pointerType;
    activePointerId.current = e.pointerId;
    captureTargetRef.current = e.currentTarget as unknown as { releasePointerCapture?: (id: number) => void };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture can fail when the target detaches or the UA rejects the id. The
      // pointer claim is installed above so the catch must unwind it before refusing the
      // press; otherwise every later press loses at the first-pointer-wins guard.
      clearEvent(e.currentTarget as unknown as { releasePointerCapture?: (id: number) => void });
      return false;
    }

    // `lostpointercapture` fires on the element that held the capture and bubbles; it is watched on that
    // element for exactly the length of this press.
    const watched = e.currentTarget as unknown as Partial<EventTarget> | null;
    if (
      onPointerLostRef.current &&
      typeof watched?.addEventListener === 'function' &&
      typeof watched.removeEventListener === 'function'
    ) {
      watched.addEventListener('lostpointercapture', onLostPointerCapture as EventListener);
      lossWatchTeardownRef.current = () =>
        watched.removeEventListener?.('lostpointercapture', onLostPointerCapture as EventListener);
    }

    return true;
  };

  /**
   * Give up the captured pointer when no release event will arrive.
   *
   * `clearEvent` used to be reachable only from `isPointerUpValid`, so a gesture that ended
   * any OTHER way -- the pointer leaving the element, `pointercancel`, a caller abandoning
   * the drag -- left `activePointerId` set. While the capture is held the browser delivers
   * `pointerup` to the capture target even when the pointer was released elsewhere, so the
   * hook's ref survived and every later `isPointerDownValid` returned `false` at the
   * first-pointer-wins check: the element stopped responding to presses until it unmounted.
   * Every abort route must therefore call this, which is why it is exposed rather than left
   * inside the up path.
   */
  const releasePointer = useCallback(() => {
    clearEvent();
  }, []);

  const isPointerMoveValid = (e: React.PointerEvent<T>) => {
    if (activePointerId.current !== e.pointerId) return false;
    // A mouse that releases the primary button while another is still held sends only a
    // pointermove, and the later pointerup names the other button. Zero buttons is left
    // alone: it says nothing about which button was released.
    if (e.pointerType === 'mouse' && e.buttons > 0 && (e.buttons & 1) === 0) {
      cancelTrackedPointerRef.current?.();
      return false;
    }
    if (!hasUsableViewport(e)) return false;

    return true;
  };

  // heads up, we rely on this being called
  const isPointerUpValid = (e: React.PointerEvent<T>) => {
    // Symmetric with `isPointerDownValid`, and the symmetry is load-bearing: a
    // right-button release that arrives while a left drag is in flight shares the
    // left pointer's id, so matching on the id alone handed it to every caller's
    // release path — a commit, a claim release, all of it — for a release this
    // press never made. Refusing it leaves the captured pointer tracked, so the
    // genuine primary release still arrives and is the one that ends the gesture.
    if (e.button !== 0) return false; // Only handle left click

    if (activePointerId.current !== e.pointerId) return false;
    if (!hasUsableViewport(e)) return false;

    clearEvent(e.currentTarget as unknown as { releasePointerCapture?: (id: number) => void });

    return true;
  };

  const mapClientPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      measured?: {
        rect: Pos;
        dimensions: ContainDimensions;
        scroll: { left: number; top: number };
      }
    ): Point => {
      const rect = measured?.rect ?? calculateDimensions() ?? containerRectRef.current;
      if (!rect) return { x: 0, y: 0 };

      const { offsetX, offsetY, scale } = measured?.dimensions ?? dimensionsRef.current;

      // Client coordinates and getBoundingClientRect() are both viewport-relative, so page
      // scrolling is already accounted for. This element's own scroll is different: it moves
      // the transformed canvas inside the stationary scrollport, so restore that content-space
      // offset before inverting the view transform.
      const containerScroll = measured?.scroll ?? containerScrollRef.current;
      const contentPoint = {
        x: clientX - rect.x + containerScroll.left,
        y: clientY - rect.y + containerScroll.top,
      };
      const untransformed = inverseViewPoint(
        contentPoint,
        viewStateRef.current,
        viewportCenter(rect.width, rect.height)
      );
      const xCss = (untransformed.x - offsetX) / scale;
      const yCss = (untransformed.y - offsetY) / scale;

      return {
        x: xCss,
        y: yCss,
      };
    },
    [calculateDimensions]
  );

  const getLocalCoordsFromClientPoint = useCallback(
    (clientX: number, clientY: number): Point => mapClientPoint(clientX, clientY),
    [mapClientPoint]
  );
  const getLocalCoords = (e: React.PointerEvent<T>): Point => {
    const measured = validatedPointRef.current;
    validatedPointRef.current = null;
    return mapClientPoint(e.clientX, e.clientY, measured?.event === e ? measured : undefined);
  };

  return {
    pointerIdRef: activePointerId,
    dimensionsRef,
    getLocalCoords,
    getLocalCoordsFromClientPoint,
    isMouseDown,
    releasePointer,
    isPointerDownValid,
    isPointerMoveValid,
    isPointerUpValid,
    pointerTypeRef,
  };
}
