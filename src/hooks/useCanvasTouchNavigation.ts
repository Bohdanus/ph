import { useEffect, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import {
  absoluteViewZoom,
  clampAbsoluteViewZoom,
  minimumSliderZoomForCurrentView,
  minimumZoomOverrideForMagnification,
  relativeViewZoomForMagnification,
  viewportCenter,
  zoomAroundViewportPoint,
  type ViewState,
} from '../contexts/view-state.ts';
import { useDevicePixelRatio } from './useDevicePixelRatio.ts';
import { useWorkspaceFitScale } from './useWorkspaceFitScale.ts';
import { readClientViewportRect } from '../util/client-viewport.ts';

type TouchPoint = {
  pointerId: number;
  clientX: number;
  clientY: number;
  target: EventTarget;
};

type PinchBaseline = {
  viewState: ViewState;
  center: { x: number; y: number };
  distance: number;
  magnification: number;
  minimumZoom: number;
  fitScale: number;
  devicePixelRatio: number;
  documentFrame: { x: number; y: number; width: number; height: number };
};

type PanBaseline = {
  pointerId: number;
  clientX: number;
  clientY: number;
  panX: number;
  panY: number;
};

type TouchGesture = {
  phase: 'idle' | 'pending' | 'pinch' | 'pan' | 'blocked';
  points: Map<number, TouchPoint>;
  pinchIds: [number, number] | null;
  pinch: PinchBaseline | null;
  pan: PanBaseline | null;
};

const IDLE_GESTURE: TouchGesture = {
  phase: 'idle',
  points: new Map(),
  pinchIds: null,
  pinch: null,
  pan: null,
};

function distance(a: TouchPoint, b: TouchPoint): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function center(a: TouchPoint, b: TouchPoint) {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

function createPointerCancel(point: TouchPoint): Event {
  const init: PointerEventInit = {
    bubbles: true,
    cancelable: false,
    pointerId: point.pointerId,
    pointerType: 'touch',
    button: 0,
    buttons: 0,
    clientX: point.clientX,
    clientY: point.clientY,
  };

  if (typeof PointerEvent !== 'undefined') return new PointerEvent('pointercancel', init);

  // jsdom versions without PointerEvent still dispatch the same event name through React's
  // delegated pointer-event plugin. Define only the attributes the tool cancellation paths read.
  const event = new Event('pointercancel', { bubbles: true, cancelable: false });
  for (const [key, value] of Object.entries(init)) {
    Object.defineProperty(event, key, { configurable: true, value });
  }
  return event;
}

function isTextEntryTarget(target: EventTarget): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]') !== null;
}

/**
 * Adds Photoshop-style two-finger pan and pinch zoom to the tablet canvas while leaving
 * one-finger input with the selected tool. A second touch cancels the first tool's in-flight
 * pointer through its existing `pointercancel` contract before the canvas takes capture.
 */
export function useCanvasTouchNavigation() {
  const [{ containerRef, documentFrame, documentId, documentRevision, hasImage, setViewState, viewStateRef }] =
    useStore();
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const gestureRef = useRef<TouchGesture>({ ...IDLE_GESTURE, points: new Map() });
  const terminatingPointerIdRef = useRef<number | null>(null);
  const captureRootRef = useRef<HTMLDivElement | null>(null);

  const releaseCaptures = (root: HTMLDivElement, pointerIds: Iterable<number>) => {
    for (const pointerId of pointerIds) {
      try {
        root.releasePointerCapture(pointerId);
      } catch {
        // Capture may already have been released by pointerup, cancellation, or browser cleanup.
      }
    }
  };

  const cancelToolPointer = (point: TouchPoint) => {
    terminatingPointerIdRef.current = point.pointerId;
    try {
      point.target.dispatchEvent(createPointerCancel(point));
    } finally {
      terminatingPointerIdRef.current = null;
    }
  };

  /**
   * Captures every contact on the root, or none of them. Each id is attempted even after an earlier
   * one fails so the result can name every contact the browser no longer considers active
   * (`NotFoundError`): such an id is stale bookkeeping whose terminal event never reached the root
   * and never will. Any other failure (an `InvalidStateError`, or capture silently not taking) leaves
   * the id treated as a live contact.
   */
  const capturePointers = (
    root: HTMLDivElement,
    points: Iterable<TouchPoint>
  ): { ok: true } | { ok: false; inactiveIds: number[] } => {
    const captured: number[] = [];
    const inactiveIds: number[] = [];
    let failed = false;
    for (const point of points) {
      try {
        root.setPointerCapture(point.pointerId);
      } catch (error) {
        failed = true;
        if ((error as { name?: unknown } | null)?.name === 'NotFoundError') inactiveIds.push(point.pointerId);
        continue;
      }
      captured.push(point.pointerId);
      if (root.hasPointerCapture && !root.hasPointerCapture(point.pointerId)) failed = true;
    }
    if (!failed) return { ok: true };
    releaseCaptures(root, captured);
    return { ok: false, inactiveIds };
  };

  const pointInViewport = (point: { x: number; y: number }) => {
    const viewport = containerRef.current ? readClientViewportRect(containerRef.current) : null;
    if (!viewport) return null;
    return { x: point.x - viewport.x, y: point.y - viewport.y };
  };

  const startPinch = (gesture: TouchGesture) => {
    const ids = [...gesture.points.keys()].slice(0, 2);
    if (ids.length !== 2) return;
    gesture.pinchIds = [ids[0], ids[1]];
    gesture.phase = 'pinch';
    gesture.pan = null;

    const first = gesture.points.get(ids[0])!;
    const second = gesture.points.get(ids[1])!;
    const startDistance = distance(first, second);
    if (startDistance < 1 || fitScale <= 0 || devicePixelRatio <= 0) {
      gesture.pinch = null;
      return;
    }

    const state = { ...viewStateRef.current };
    const magnification = absoluteViewZoom(state, fitScale, devicePixelRatio);
    gesture.pinch = {
      viewState: state,
      center: center(first, second),
      distance: startDistance,
      magnification,
      minimumZoom: minimumSliderZoomForCurrentView(documentFrame, magnification, state.minimumZoomOverride),
      fitScale,
      devicePixelRatio,
      documentFrame: { ...documentFrame },
    };
  };

  const initializeWaitingPinch = (gesture: TouchGesture) => {
    if (gesture.pinch || !gesture.pinchIds) return;
    const first = gesture.points.get(gesture.pinchIds[0]);
    const second = gesture.points.get(gesture.pinchIds[1]);
    if (!first || !second || distance(first, second) < 1) return;
    startPinch(gesture);
  };

  const updatePinch = (gesture: TouchGesture) => {
    if (!gesture.pinch || !gesture.pinchIds) {
      initializeWaitingPinch(gesture);
      return;
    }
    const first = gesture.points.get(gesture.pinchIds[0]);
    const second = gesture.points.get(gesture.pinchIds[1]);
    if (!first || !second) return;

    const currentCenter = center(first, second);
    const startCenter = pointInViewport(gesture.pinch.center);
    const nextCenter = pointInViewport(currentCenter);
    const viewport = containerRef.current ? readClientViewportRect(containerRef.current) : null;
    if (!startCenter || !nextCenter || !viewport) return;

    const baseline = gesture.pinch;
    const state = viewStateRef.current;
    const documentFrameChanged =
      baseline.documentFrame.x !== documentFrame.x ||
      baseline.documentFrame.y !== documentFrame.y ||
      baseline.documentFrame.width !== documentFrame.width ||
      baseline.documentFrame.height !== documentFrame.height;
    if (
      baseline.fitScale !== fitScale ||
      baseline.devicePixelRatio !== devicePixelRatio ||
      baseline.viewState.fitScaleCompensation !== state.fitScaleCompensation ||
      documentFrameChanged
    ) {
      // Rebase against the new display transform so a resize or display-density change does
      // not mix a pre-change zoom baseline with the current fit compensation.
      startPinch(gesture);
      return;
    }

    const magnification = clampAbsoluteViewZoom(
      baseline.magnification * (distance(first, second) / baseline.distance),
      baseline.minimumZoom
    );
    const zoom = relativeViewZoomForMagnification(
      magnification,
      fitScale,
      baseline.viewState.fitScaleCompensation,
      devicePixelRatio
    );
    const minimumZoomOverride = minimumZoomOverrideForMagnification(
      documentFrame,
      magnification,
      baseline.minimumZoom,
      baseline.viewState.minimumZoomOverride
    );
    const anchored = zoomAroundViewportPoint(
      { ...baseline.viewState, minimumZoomOverride },
      zoom,
      startCenter,
      viewportCenter(viewport.width, viewport.height)
    );

    setViewState({
      zoom: anchored.zoom,
      panX: anchored.panX + nextCenter.x - startCenter.x,
      panY: anchored.panY + nextCenter.y - startCenter.y,
      minimumZoomOverride: anchored.minimumZoomOverride,
    });
  };

  const onPointerDownCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!hasImage || event.pointerType !== 'touch' || event.button !== 0 || isTextEntryTarget(event.target)) return;

    const gesture = gestureRef.current;
    if (gesture.phase === 'idle') gesture.phase = 'pending';
    const tracked = gesture.points.get(event.pointerId);
    if (tracked) {
      // A press for an id that is already tracked means its previous release was never observed and
      // the browser has reused the id: the entry describes a pointer that no longer exists. Refresh it
      // from this press so a takeover cancels and anchors on the live contact, not the stale one.
      tracked.clientX = event.clientX;
      tracked.clientY = event.clientY;
      tracked.target = event.target;
      if (gesture.phase !== 'pending') {
        // Navigation already cancelled or consumed this stream. A reused id cannot
        // safely resume the old pinch/pan or start a new tool stroke until drain.
        event.preventDefault();
        event.stopPropagation();
        gesture.phase = 'blocked';
        gesture.pinchIds = null;
        gesture.pinch = null;
        gesture.pan = null;
      }
      return;
    }

    const point: TouchPoint = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      target: event.target,
    };
    gesture.points.set(point.pointerId, point);

    if (gesture.phase === 'pending' && gesture.points.size === 1) return;

    event.preventDefault();
    event.stopPropagation();

    if (gesture.phase === 'pending' && gesture.points.size === 2) {
      const first = gesture.points.values().next().value as TouchPoint | undefined;
      const root = event.currentTarget;
      if (!first) return;
      cancelToolPointer(first);
      const capture = capturePointers(root, gesture.points.values());
      if (!capture.ok) {
        // Both contacts are normally still physically down, and the first one's tool stream was just
        // cancelled while the second's press was suppressed. Forgetting them (idle) would let their later
        // move/up reach the tool and admit a third touch as a fresh single-tool contact. Keep the exact
        // live ids in the blocked phase instead: the same drain a lost root capture uses consumes their
        // moves and terminal events (also outside the canvas), and navigation resumes only once every
        // one of them has lifted. `capturePointers` has already released whatever it did capture.
        // An id the browser reports as no longer active is stale (its release never reached the root,
        // e.g. it lifted outside the canvas after its tool surface unmounted): it will never send a
        // terminal event, so draining it would swallow every later touch. Drop it first.
        const liveCount = gesture.points.size - capture.inactiveIds.length;
        for (const pointerId of capture.inactiveIds) gesture.points.delete(pointerId);
        if (liveCount === 0) {
          gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
          captureRootRef.current = null;
          return;
        }
        gesture.phase = 'blocked';
        gesture.pinchIds = null;
        gesture.pinch = null;
        gesture.pan = null;
        captureRootRef.current = root;
        return;
      }
      captureRootRef.current = root;
      startPinch(gesture);
      return;
    }

    // A third touch intentionally suspends navigation until every contact is lifted; this avoids
    // changing which pair controls the canvas halfway through one gesture.
    gesture.phase = 'blocked';
    gesture.pinchIds = null;
    gesture.pinch = null;
    gesture.pan = null;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch (error) {
      // Only NotFoundError proves that this contact is no longer active and will not lift.
      // Other capture failures may still represent a live contact and must drain normally.
      if ((error as { name?: unknown } | null)?.name === 'NotFoundError') {
        gesture.points.delete(event.pointerId);
        if (gesture.points.size === 0) {
          gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
          captureRootRef.current = null;
        }
      }
    }
  };

  const onPointerMoveCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    const point = gesture.points.get(event.pointerId);
    if (!point) return;
    point.clientX = event.clientX;
    point.clientY = event.clientY;

    if (gesture.phase === 'pending') return;
    event.preventDefault();
    event.stopPropagation();

    if (gesture.phase === 'pinch') {
      updatePinch(gesture);
    } else if (gesture.phase === 'pan' && gesture.pan?.pointerId === event.pointerId) {
      const viewportDelta = pointInViewport({ x: event.clientX, y: event.clientY });
      const startPoint = pointInViewport({ x: gesture.pan.clientX, y: gesture.pan.clientY });
      if (!viewportDelta || !startPoint) return;
      setViewState({
        panX: gesture.pan.panX + viewportDelta.x - startPoint.x,
        panY: gesture.pan.panY + viewportDelta.y - startPoint.y,
      });
    }
  };

  const onPointerUpCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture.points.has(event.pointerId)) return;
    const point = gesture.points.get(event.pointerId)!;
    point.clientX = event.clientX;
    point.clientY = event.clientY;

    if (gesture.phase === 'pending') {
      gesture.points.delete(event.pointerId);
      if (gesture.points.size === 0) gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    if (gesture.phase === 'pinch') updatePinch(gesture);
    gesture.points.delete(event.pointerId);
    releaseCaptures(event.currentTarget, [event.pointerId]);

    if (gesture.phase === 'pinch' && gesture.points.size === 1) {
      const remaining = gesture.points.values().next().value as TouchPoint;
      const state = viewStateRef.current;
      gesture.phase = 'pan';
      gesture.pinch = null;
      gesture.pan = {
        pointerId: remaining.pointerId,
        clientX: remaining.clientX,
        clientY: remaining.clientY,
        panX: state.panX,
        panY: state.panY,
      };
    } else if (gesture.points.size === 0) {
      gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
      captureRootRef.current = null;
    }
  };

  const onPointerCancelCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (terminatingPointerIdRef.current === event.pointerId) return;
    const gesture = gestureRef.current;
    if (!gesture.points.has(event.pointerId)) return;

    if (gesture.phase === 'pending') {
      gesture.points.delete(event.pointerId);
      if (gesture.points.size === 0) gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    gesture.points.delete(event.pointerId);
    releaseCaptures(event.currentTarget, [event.pointerId]);
    gesture.phase = 'blocked';
    gesture.pinch = null;
    gesture.pan = null;
    if (gesture.points.size === 0) gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
  };

  const onLostPointerCaptureCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (event.target !== event.currentTarget || !gesture.points.has(event.pointerId)) return;
    gesture.phase = 'blocked';
    gesture.pinch = null;
    gesture.pan = null;
  };

  // A pinch or pan started on a photo that has left the screen must not move the next one, so its contacts only drain.
  useLayoutEffect(() => {
    const gesture = gestureRef.current;
    if (gesture.phase !== 'pinch' && gesture.phase !== 'pan') return;
    gesture.phase = 'blocked';
    gesture.pinch = null;
    gesture.pan = null;
  }, [documentId, documentRevision]);

  useEffect(() => {
    const handleDocumentPointer = (event: globalThis.PointerEvent) => {
      const gesture = gestureRef.current;
      if (!gesture.points.has(event.pointerId)) return;
      // The takeover's own synthetic cancel of the first contact's tool stream is not that contact
      // lifting: it is still down and about to be captured by the root.
      if (terminatingPointerIdRef.current === event.pointerId) return;

      if (gesture.phase === 'pending') {
        // A single contact still belongs to the tool, so its events are only observed here, never
        // consumed. Observing its release at document level is what keeps a lift outside the canvas
        // (for instance after the tool surface unmounted mid-stroke) from leaving a stale id behind
        // that would turn the next single touch into a two-finger takeover. The root's own React
        // handlers run after this and already no-op on an id that is gone.
        if (event.type === 'pointermove') return;
        gesture.points.delete(event.pointerId);
        if (gesture.points.size === 0) gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
        return;
      }
      if (gesture.phase !== 'blocked') return;

      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'pointermove') return;

      gesture.points.delete(event.pointerId);
      const root = captureRootRef.current;
      if (root) releaseCaptures(root, [event.pointerId]);
      if (gesture.points.size === 0) {
        gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
        captureRootRef.current = null;
      }
    };
    const clearOnBlur = () => {
      const gesture = gestureRef.current;
      const root = captureRootRef.current;
      if (root) releaseCaptures(root, gesture.points.keys());
      captureRootRef.current = null;
      gestureRef.current = { ...IDLE_GESTURE, points: new Map() };
    };

    // Pointer capture can be lost when the browser takes over a touch stream. Once the gesture
    // is blocked, document capture still observes its terminal events even if hit-testing moved
    // the pointer outside the canvas surface. While pending, it observes (without consuming) the
    // release of the tool's single contact wherever that lands.
    document.addEventListener('pointermove', handleDocumentPointer, true);
    document.addEventListener('pointerup', handleDocumentPointer, true);
    document.addEventListener('pointercancel', handleDocumentPointer, true);
    window.addEventListener('blur', clearOnBlur);
    return () => {
      document.removeEventListener('pointermove', handleDocumentPointer, true);
      document.removeEventListener('pointerup', handleDocumentPointer, true);
      document.removeEventListener('pointercancel', handleDocumentPointer, true);
      window.removeEventListener('blur', clearOnBlur);
      clearOnBlur();
    };
  }, []);

  return {
    onPointerDownCapture,
    onPointerMoveCapture,
    onPointerUpCapture,
    onPointerCancelCapture,
    onLostPointerCaptureCapture,
  };
}
