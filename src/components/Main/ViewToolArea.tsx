import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import {
  absoluteViewZoom,
  clampAbsoluteViewZoom,
  DEFAULT_VIEW_STATE,
  minimumSliderZoomForCurrentView,
  minimumZoomOverrideForMagnification,
  resetViewTransformPreservingPreferences,
  relativeViewZoomForMagnification,
  viewportCenter,
  zoomAroundViewportPoint,
  type ViewState,
} from '../../contexts/view-state.ts';
import { useDevicePixelRatio } from '../../hooks/useDevicePixelRatio.ts';
import { preservesNativeSpaceAction } from '../../hooks/temporary-hand.ts';
import { useWorkspaceFitScale } from '../../hooks/useWorkspaceFitScale.ts';
import { readClientViewportRect } from '../../util/client-viewport.ts';

export type ViewToolMode = 'hand' | 'zoom' | 'rotate-view';

function shortestAngleDelta(fromDegrees: number, toDegrees: number): number {
  const delta = toDegrees - fromDegrees;
  if (delta > 180) return delta - 360;
  if (delta < -180) return delta + 360;
  return delta;
}

/** A press that has moved this far, in CSS pixels, is a drag and no longer a click. */
const DRAG_THRESHOLD_PX = 4;

type ViewGesture = {
  pointerId: number;
  /** The mode this gesture began in. Its geometry means nothing under another mode. */
  mode: ViewToolMode;
  /** The element that holds this gesture's pointer capture, released from exactly there. */
  captureTarget: HTMLElement | null;
  startX: number;
  startY: number;
  startState: ViewState;
  lastAngle: number;
  rotationDelta: number;
  startMagnification: number;
  minimumZoom: number;
  alternate: boolean;
  scrubbyZoomEnabled: boolean;
  /** Set by the first scrubby-zoom move past the threshold, and never cleared. */
  scrubStarted: boolean;
  lastPointerX: number;
  lastPointerY: number;
  currentX: number;
  currentY: number;
  marqueeSpacePressed: boolean;
};

type ZoomMarquee = { left: number; top: number; width: number; height: number };

export function ViewToolArea({ className, mode }: { className?: string; mode: ViewToolMode }) {
  const [{ containerRef, viewState, viewStateRef, setViewState, documentFrame }] = useStore();
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const currentViewState = viewState ?? DEFAULT_VIEW_STATE;
  const minimumZoom = minimumSliderZoomForCurrentView(
    documentFrame,
    absoluteViewZoom(currentViewState, fitScale, devicePixelRatio),
    currentViewState.minimumZoomOverride
  );
  const gestureRef = useRef<ViewGesture | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [zoomMarquee, setZoomMarquee] = useState<ZoomMarquee | null>(null);

  useEffect(() => {
    const handleSpaceKeyDown = (event: KeyboardEvent) => {
      const gesture = gestureRef.current;
      if (
        event.code !== 'Space' ||
        !gesture ||
        mode !== 'zoom' ||
        gesture.scrubbyZoomEnabled ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        preservesNativeSpaceAction(event.target)
      ) {
        return;
      }

      // Photoshop uses Space during an active zoom marquee to move the box. Stop
      // Main's window-level temporary-Hand shortcut from taking over this drag.
      event.preventDefault();
      event.stopPropagation();
      gesture.marqueeSpacePressed = true;
    };
    const handleSpaceKeyUp = (event: KeyboardEvent) => {
      const gesture = gestureRef.current;
      if (
        event.code !== 'Space' ||
        !gesture ||
        mode !== 'zoom' ||
        gesture.scrubbyZoomEnabled ||
        !gesture.marqueeSpacePressed
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      gesture.marqueeSpacePressed = false;
    };
    const handleWindowBlur = () => {
      if (gestureRef.current) gestureRef.current.marqueeSpacePressed = false;
    };

    document.addEventListener('keydown', handleSpaceKeyDown, true);
    document.addEventListener('keyup', handleSpaceKeyUp, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('keydown', handleSpaceKeyDown, true);
      document.removeEventListener('keyup', handleSpaceKeyUp, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [mode]);

  const relativeZoomAtMagnification = (magnification: number, compensation: number) =>
    relativeViewZoomForMagnification(magnification, fitScale, compensation, devicePixelRatio);
  const angleAboutCenter = (clientX: number, clientY: number, rect: DOMRect) =>
    (Math.atan2(clientY - (rect.y + rect.height / 2), clientX - (rect.x + rect.width / 2)) * 180) / Math.PI;

  /**
   * End the held gesture without committing anything: release its own capture, forget it and drop the
   * marquee. Shared by every terminal path so the release happens exactly once, from the element that
   * took the capture.
   */
  const terminateGesture = () => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    gestureRef.current = null;
    try {
      gesture.captureTarget?.releasePointerCapture?.(gesture.pointerId);
    } catch {
      // Pointer capture may already have been released by cancellation.
    }
    setDragging(false);
    setZoomMarquee(null);
  };
  const terminateGestureRef = useRef(terminateGesture);
  useEffect(() => {
    terminateGestureRef.current = terminateGesture;
  });

  // A gesture belongs to the mode it started in. Leaving that mode (zoom -> hand, temporary Hand, a tool
  // switch) or unmounting ends it here, before any new input can read its start geometry as another
  // mode's: the cleanup of the previous mode's effect is that point. Continuous pan or rotation already
  // applied stays applied.
  useEffect(() => () => terminateGestureRef.current(), [mode]);

  const finish = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    terminateGesture();
  };

  const onLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    // Capture taken away or lost without a pointer-up: there is no release point to commit.
    terminateGesture();
  };

  const marqueeForGesture = (gesture: ViewGesture, surface: HTMLDivElement) => {
    const rect = readClientViewportRect(surface);
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const clampX = (value: number) => Math.min(rect.width, Math.max(0, value - rect.x));
    const clampY = (value: number) => Math.min(rect.height, Math.max(0, value - rect.y));
    const startX = clampX(gesture.startX);
    const startY = clampY(gesture.startY);
    const endX = clampX(gesture.currentX);
    const endY = clampY(gesture.currentY);
    return {
      left: Math.min(startX, endX),
      top: Math.min(startY, endY),
      width: Math.abs(endX - startX),
      height: Math.abs(endY - startY),
    };
  };

  const updateMarqueePointer = (
    event: ReactPointerEvent<HTMLDivElement>,
    gesture: ViewGesture,
    surface: HTMLDivElement
  ) => {
    const deltaX = event.clientX - gesture.lastPointerX;
    const deltaY = event.clientY - gesture.lastPointerY;
    if (gesture.marqueeSpacePressed) {
      const rect = readClientViewportRect(surface);
      if (rect && rect.width > 0 && rect.height > 0) {
        // Translate only the visible box, including when resizing ended outside the viewport.
        const clampX = (value: number) => Math.min(rect.x + rect.width, Math.max(rect.x, value));
        const clampY = (value: number) => Math.min(rect.y + rect.height, Math.max(rect.y, value));
        const startX = clampX(gesture.startX);
        const endX = clampX(gesture.currentX);
        const startY = clampY(gesture.startY);
        const endY = clampY(gesture.currentY);
        const left = Math.min(startX, endX);
        const right = Math.max(startX, endX);
        const top = Math.min(startY, endY);
        const bottom = Math.max(startY, endY);
        const moveX = Math.min(rect.x + rect.width - right, Math.max(rect.x - left, deltaX));
        const moveY = Math.min(rect.y + rect.height - bottom, Math.max(rect.y - top, deltaY));
        gesture.startX = startX + moveX;
        gesture.currentX = endX + moveX;
        gesture.startY = startY + moveY;
        gesture.currentY = endY + moveY;
      }
    } else {
      // Keep the handle where Space-drag left it even if the pointer continued past a viewport edge.
      gesture.currentX += deltaX;
      gesture.currentY += deltaY;
    }
    gesture.lastPointerX = event.clientX;
    gesture.lastPointerY = event.clientY;
  };

  const reset = () => setViewState(resetViewTransformPreservingPreferences(currentViewState));

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || gestureRef.current) return;
    const startState = { ...viewStateRef.current };
    const rect = event.currentTarget.getBoundingClientRect();
    const surface = event.currentTarget;
    gestureRef.current = {
      pointerId: event.pointerId,
      mode,
      captureTarget: surface,
      startX: event.clientX,
      startY: event.clientY,
      startState,
      lastAngle: angleAboutCenter(event.clientX, event.clientY, rect),
      rotationDelta: 0,
      startMagnification: clampAbsoluteViewZoom(absoluteViewZoom(startState, fitScale, devicePixelRatio), minimumZoom),
      minimumZoom,
      alternate: event.altKey,
      scrubbyZoomEnabled: currentViewState.scrubbyZoomEnabled !== false,
      scrubStarted: false,
      lastPointerX: event.clientX,
      lastPointerY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      marqueeSpacePressed: false,
    };
    try {
      surface.setPointerCapture(event.pointerId);
    } catch {
      // No capture means no reliable terminal event: do not hold a gesture that nothing can end, or
      // the next press would be refused for ever.
      gestureRef.current = null;
      return;
    }
    setDragging(true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (gesture.mode !== mode) {
      terminateGesture();
      return;
    }
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (mode === 'hand') {
      setViewState({ panX: gesture.startState.panX + dx, panY: gesture.startState.panY + dy });
      return;
    }
    if (mode === 'rotate-view') {
      const rect = event.currentTarget.getBoundingClientRect();
      const angle = angleAboutCenter(event.clientX, event.clientY, rect);
      gesture.rotationDelta += shortestAngleDelta(gesture.lastAngle, angle);
      gesture.lastAngle = angle;
      const rotation = gesture.startState.rotation + gesture.rotationDelta;
      setViewState({ rotation: event.shiftKey ? Math.round(rotation / 15) * 15 : rotation });
      return;
    }
    if (!gesture.scrubbyZoomEnabled) {
      updateMarqueePointer(event, gesture, event.currentTarget);
      setZoomMarquee(marqueeForGesture(gesture, event.currentTarget));
      return;
    }
    // A press becomes a scrub once it has moved this far, and stays one: coming back to the start is not a click.
    if (!gesture.scrubStarted && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    gesture.scrubStarted = true;
    const factor = Math.pow(2, dx / 160);
    const currentState = viewStateRef.current;
    const startZoom = relativeZoomAtMagnification(gesture.startMagnification, currentState.fitScaleCompensation);
    const magnification = clampAbsoluteViewZoom(
      gesture.startMagnification * (gesture.alternate ? 1 / factor : factor),
      gesture.minimumZoom
    );
    const zoom = relativeZoomAtMagnification(magnification, currentState.fitScaleCompensation);
    const minimumZoomOverride = minimumZoomOverrideForMagnification(
      documentFrame,
      magnification,
      gesture.minimumZoom,
      currentState.minimumZoomOverride ?? gesture.startState.minimumZoomOverride
    );
    const rebasedStartState = {
      ...gesture.startState,
      zoom: startZoom,
      fitScaleCompensation: currentState.fitScaleCompensation,
      minimumZoomOverride,
    };
    const rect = containerRef.current ? readClientViewportRect(containerRef.current) : null;
    if (!rect) return;
    setViewState(
      zoomAroundViewportPoint(
        rebasedStartState,
        zoom,
        { x: gesture.startX - rect.x, y: gesture.startY - rect.y },
        viewportCenter(rect.width, rect.height)
      )
    );
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (gesture.mode !== mode) {
      terminateGesture();
      return;
    }
    if (mode === 'zoom' && !gesture.scrubbyZoomEnabled) {
      updateMarqueePointer(event, gesture, event.currentTarget);
    }
    const distance = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY);
    if (mode !== 'zoom') {
      onPointerMove(event);
      finish(event);
      return;
    }

    if (gesture.scrubbyZoomEnabled && (gesture.scrubStarted || distance >= DRAG_THRESHOLD_PX)) {
      // Pointer-up can be the final sampled position for scrubby zoom.
      onPointerMove(event);
      finish(event);
      return;
    }

    if (!gesture.scrubbyZoomEnabled) {
      const marquee = marqueeForGesture(gesture, event.currentTarget);
      const rect = readClientViewportRect(event.currentTarget);
      if (marquee && rect && marquee.width >= 4 && marquee.height >= 4) {
        // A resize can change fitScale (and StoreContext may update fit compensation) while the
        // pointer is captured. Fit the region against the view that is actually on screen now.
        const currentState = { ...viewStateRef.current };
        const currentMagnification = absoluteViewZoom(currentState, fitScale, devicePixelRatio);
        const currentMinimumZoom = minimumSliderZoomForCurrentView(
          documentFrame,
          currentMagnification,
          currentState.minimumZoomOverride
        );
        const factor = Math.min(rect.width / marquee.width, rect.height / marquee.height);
        const magnification = clampAbsoluteViewZoom(currentMagnification * factor, currentMinimumZoom);
        const minimumZoomOverride = minimumZoomOverrideForMagnification(
          documentFrame,
          magnification,
          currentMinimumZoom,
          currentState.minimumZoomOverride
        );
        const center = viewportCenter(rect.width, rect.height);
        const marqueeCenter = { x: marquee.left + marquee.width / 2, y: marquee.top + marquee.height / 2 };
        const zoomed = zoomAroundViewportPoint(
          { ...currentState, minimumZoomOverride },
          relativeZoomAtMagnification(magnification, currentState.fitScaleCompensation),
          marqueeCenter,
          center
        );
        setViewState({
          ...zoomed,
          panX: zoomed.panX + center.x - marqueeCenter.x,
          panY: zoomed.panY + center.y - marqueeCenter.y,
        });
        finish(event);
        return;
      }
    }

    const rect = containerRef.current ? readClientViewportRect(containerRef.current) : null;
    if (rect) {
      const currentState = { ...viewStateRef.current };
      const currentMagnification = absoluteViewZoom(currentState, fitScale, devicePixelRatio);
      const currentMinimumZoom = minimumSliderZoomForCurrentView(
        documentFrame,
        currentMagnification,
        currentState.minimumZoomOverride
      );
      const factor = gesture.alternate ? 0.8 : 1.25;
      const magnification = clampAbsoluteViewZoom(currentMagnification * factor, currentMinimumZoom);
      const minimumZoomOverride = minimumZoomOverrideForMagnification(
        documentFrame,
        magnification,
        currentMinimumZoom,
        currentState.minimumZoomOverride
      );
      setViewState(
        zoomAroundViewportPoint(
          { ...currentState, minimumZoomOverride },
          relativeZoomAtMagnification(magnification, currentState.fitScaleCompensation),
          { x: gesture.startX - rect.x, y: gesture.startY - rect.y },
          viewportCenter(rect.width, rect.height)
        )
      );
    }
    finish(event);
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const currentState = viewStateRef.current;
    if (!event.ctrlKey && !event.metaKey) {
      setViewState({
        panX: currentState.panX - event.deltaX,
        panY: currentState.panY - event.deltaY,
      });
      return;
    }

    const surface = surfaceRef.current;
    if (!surface) return;
    const rect = readClientViewportRect(surface);
    const currentMagnification = absoluteViewZoom(currentState, fitScale, devicePixelRatio);
    const magnification = clampAbsoluteViewZoom(currentMagnification * Math.pow(2, -event.deltaY / 240), minimumZoom);
    setViewState(
      zoomAroundViewportPoint(
        currentState,
        relativeZoomAtMagnification(magnification, currentState.fitScaleCompensation),
        { x: event.clientX - rect.x, y: event.clientY - rect.y },
        viewportCenter(rect.width, rect.height)
      )
    );
  };

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    surface.addEventListener('wheel', onWheel, { passive: false });
    return () => surface.removeEventListener('wheel', onWheel);
  });

  return (
    <div
      ref={surfaceRef}
      aria-label={`${mode} view surface`}
      className={`${className ?? ''} ${dragging ? 'cursor-grabbing' : mode === 'zoom' ? 'cursor-zoom-in' : 'cursor-grab'}`}
      onDoubleClick={mode === 'hand' || mode === 'rotate-view' ? reset : undefined}
      onPointerCancel={finish}
      onLostPointerCapture={onLostPointerCapture}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      role="application"
      style={{ touchAction: 'none' }}
      tabIndex={0}
      data-testid={mode + '-tool-area'}
      data-workspace-fit-scale={String(fitScale)}
    >
      {mode === 'zoom' && zoomMarquee && zoomMarquee.width >= 4 && zoomMarquee.height >= 4 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute border border-blue-500 bg-blue-500/10"
          data-testid="zoom-marquee"
          style={{
            left: zoomMarquee.left,
            top: zoomMarquee.top,
            width: zoomMarquee.width,
            height: zoomMarquee.height,
          }}
        />
      )}
    </div>
  );
}
