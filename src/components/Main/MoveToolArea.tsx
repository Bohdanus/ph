import { useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { useLayers } from '../../contexts/useLayer.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useOptionalWorkspace } from '../../contexts/WorkspaceContext.tsx';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useApp } from '../../hooks/useApp.ts';
import { getLayerIdByPoint, getLiveLayer } from '../../contexts/layer-utils.ts';
import { sameLayerExceptPresentation } from '../../contexts/layer-presentation.ts';
import { getLayerIdByPixel } from '../../contexts/layer-pixel-hit.ts';
import type { Point, Pos, RectXYSorted } from '../../contexts/general-types.ts';
import { useMarchingAnts } from '../../hooks/useAnts.ts';
import { useContainScale } from '../../hooks/useContainScale.ts';
import type { Layer, LayerId } from '../../contexts/layer-types.ts';
import { useRect } from '../../hooks/useRect.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
} from '../../hooks/document-gesture.ts';
import { useGesturePreview } from '../../hooks/useGesturePreview.ts';
import { posToSortedRect, sortedRectToPos } from '../../util/rect.ts';
import type { RepositionToolArgs } from '../../tools/reposition.ts';
import type { TransformToolArgs } from '../../tools/transform.ts';
import { invertsAutoSelect, isAutoSelectOn, isSecondaryClick } from '../../tools/move-auto-select.ts';
import {
  canvasToDocumentPoint,
  canvasToDocumentPos,
  documentFrameFromSize,
  documentFrameEquals,
  documentToCanvasPos,
} from '../../contexts/document-frame.ts';
import {
  getLayerAffineTransform,
  getLayerPresentationBounds,
  getLayerPresentationCorners,
} from '../../contexts/affine-transform.ts';
import { textLayerEditTarget } from '../../contexts/text-layer-edit.ts';
import { DEFAULT_VIEW_STATE, effectiveViewZoom } from '../../contexts/view-state.ts';
import { useMoveSelectionGesture } from '../../hooks/useMoveSelectionGesture.ts';

const ROTATABLE_SHAPE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'shape',
  'rectangle',
  'ellipse',
  'triangle',
  'polygon',
  'line',
]);
const ROTATION_FRAME_EPSILON = 1e-8;
// Far above the rounding of a translated edge pair, far below the smallest resize a pointer can express.
const EXTENT_ROUNDING_NOISE = 1e-6;

function isRotatableShapeLayer(layer: Layer | null | undefined): layer is Layer {
  if (layer?.source?.kind !== 'tool' || !ROTATABLE_SHAPE_TOOL_NAMES.has(layer.source.args.toolName)) return false;

  const transform = getLayerAffineTransform(layer);
  const columnScale = Math.hypot(transform.a, transform.b) * Math.hypot(transform.c, transform.d);
  const columnDot = transform.a * transform.c + transform.b * transform.d;
  return columnScale > 0 && Math.abs(columnDot) <= ROTATION_FRAME_EPSILON * columnScale;
}

/** Recover a transformed shape's unrotated document-space bounds from its presentation corners. */
function getRotatableShapeFrame(layer: Layer): { rect: Pos; rotation: number } {
  const transform = getLayerAffineTransform(layer);
  const determinant = transform.a * transform.d - transform.b * transform.c;
  const rotationA = determinant < 0 ? -transform.a : transform.a;
  const rotationB = determinant < 0 ? -transform.b : transform.b;
  const rotation = Math.atan2(rotationB - transform.c, rotationA + transform.d);
  const cosine = Math.cos(rotation);
  const sine = Math.sin(rotation);
  const corners = getLayerPresentationCorners(layer);
  const center = corners.reduce(
    (sum, point) => ({ x: sum.x + point.x / corners.length, y: sum.y + point.y / corners.length }),
    { x: 0, y: 0 }
  );
  const projectedCorners = corners.map((point) => {
    const x = point.x - center.x;
    const y = point.y - center.y;
    return { x: x * cosine + y * sine, y: -x * sine + y * cosine };
  });
  const minX = Math.min(...projectedCorners.map(({ x }) => x));
  const maxX = Math.max(...projectedCorners.map(({ x }) => x));
  const minY = Math.min(...projectedCorners.map(({ y }) => y));
  const maxY = Math.max(...projectedCorners.map(({ y }) => y));
  const frameCenter = {
    x: center.x + cosine * ((minX + maxX) / 2) - sine * ((minY + maxY) / 2),
    y: center.y + sine * ((minX + maxX) / 2) + cosine * ((minY + maxY) / 2),
  };

  return {
    rect: {
      x: frameCenter.x - (maxX - minX) / 2,
      y: frameCenter.y - (maxY - minY) / 2,
      width: maxX - minX,
      height: maxY - minY,
    },
    rotation: (rotation * 180) / Math.PI,
  };
}

function getLayerRect(layer: Layer): Pos {
  return isRotatableShapeLayer(layer) ? getRotatableShapeFrame(layer).rect : getLayerPresentationBounds(layer);
}

function getLayerRotation(layer: Layer): number {
  return getRotatableShapeFrame(layer).rotation;
}

function getRotationToolArgs(degrees: number): TransformToolArgs {
  return {
    rotate: degrees,
    mirrorH: false,
    mirrorV: false,
    skewX: 0,
    skewY: 0,
    trapezoid: 0,
    resizeX: 100,
    resizeY: 100,
    toolName: 'transform',
  };
}

/** What a press would act on. */
type MoveTarget = {
  layerId: LayerId | null;
  /** The press or hover is answered with `not-allowed` and moves nothing. */
  isRefused: boolean;
  /** Another layer is the target inside the active layer's box. */
  ignoreInside: boolean;
};

/** The parts of a hover that a Cmd/Ctrl key press replays without a pointer event. */
type HoverPoint = Pick<React.PointerEvent<HTMLDivElement>, 'clientX' | 'clientY' | 'currentTarget' | 'target'>;

type moveToolAreaProps = {
  className?: string;
};

export const MoveToolArea = ({ className }: moveToolAreaProps) => {
  const [
    {
      containerRef,
      toolOverlayRef,
      rectOverlayRef,
      activeLayerId,
      layers,
      totalSize,
      documentFrame: currentFrame,
      documentId,
      documentRevision,
      history,
      historyIndex,
      getCurrentState,
      isStoreMounted,
      viewState,
    },
  ] = useStore();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const workspace = useOptionalWorkspace();
  const activationEpoch = workspace?.workspace.getSnapshot().activationEpoch;
  const { tempUpdateLayer, cancelLayerPreview, setActiveLayer, updateLayerByTool, beginTextLayerEdit } = useLayers();
  const { setToolArgs, toolArgs: toolSettings } = useCurrentTool();
  const autoSelect = isAutoSelectOn(toolSettings);
  const { goToTool } = useApp();
  const containScale = useContainScale(containerRef, totalSize);
  const viewZoomRef = useRef(1);
  const viewZoom = effectiveViewZoom(viewState ?? DEFAULT_VIEW_STATE);
  useLayoutEffect(() => {
    viewZoomRef.current = viewZoom;
  }, [viewZoom]);
  const ants = useMarchingAnts({ overlayRef: toolOverlayRef, containerRef, scaleRef: containScale, viewZoomRef });

  const activeLayer = activeLayerId ? layers[activeLayerId] : null;
  const activeLayerSupportsRotation = isRotatableShapeLayer(activeLayer);
  // Raised to hand useRect the active layer's box again, after it took another one for a press that was then dropped.
  const [boxEpoch, restoreActiveBox] = useReducer((epoch: number) => epoch + 1, 0);
  const activeLayerRect = useMemo(
    () =>
      activeLayer && !activeLayer.isBedrock && activeLayer.locked !== true && activeLayer.visible !== false
        ? posToSortedRect(documentToCanvasPos(getLayerRect(activeLayer), documentFrame))
        : null,
    // `boxEpoch` is not read: raising it is what makes this a new object for useRect to take.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeLayer, documentFrame, boxEpoch]
  );

  const lastHoverRef = useRef<HoverPoint | null>(null);
  const selectedLayerIdRef = useRef<LayerId | null>(null);
  const interactionLayerIdRef = useRef<LayerId | null>(null);
  const interactionStartPosRef = useRef<Pos | null>(null);
  const interactionStartBoundsRef = useRef<Pos | null>(null);
  const interactionStartCanvasRectRef = useRef<RectXYSorted | null>(null);
  const noOpMovePreviewLayerRef = useRef<LayerId | null>(null);
  const interactionStartRotationRef = useRef<number | null>(null);
  const interactionCurrentRotationRef = useRef<number | null>(null);
  const isInteractionActiveRef = useRef(false);
  const interactionPointerIdRef = useRef<number | null>(null);
  const cancelLayerPreviewRef = useRef(cancelLayerPreview);
  useLayoutEffect(() => {
    cancelLayerPreviewRef.current = cancelLayerPreview;
  }, [cancelLayerPreview]);
  /**
   * The pointer id this component's own claim was taken with. The layer move and
   * the layer resize are one gesture with two shapes, and neither `onChangeEnd`
   * nor `onRepaint` receives the event, so the id is kept here for every release
   * route to name the claim it is releasing.
   */
  const claimedPointerIdRef = useRef<number | null>(null);
  const claimReceiptRef = useRef<DocumentGestureReceipt | null>(null);
  const gesturePreview = useGesturePreview();

  function releaseDocumentClaim() {
    releaseDocumentGesture('layer-transform', claimedPointerIdRef.current, claimReceiptRef.current);
    claimedPointerIdRef.current = null;
    claimReceiptRef.current = null;
  }

  /**
   * A layer move and a layer resize both write the document from
   * `onChangeEnd`, which `useRect` calls on release, so the press-to-release
   * window is exactly the window a document-mutating shortcut would corrupt. The
   * claim is taken only for a press that will drag a layer: a press that hit
   * no layer starts no gesture. A non-primary or second press never gets this
   * far — `handlePointerDown` returns before it selects or starts anything.
   * False when the claim is refused, and then nothing may be dragged.
   */
  function claimDocumentGestureForPress(pointerId: number | null, dragsLayer: boolean): boolean {
    if (!dragsLayer) return true;
    if (!claimDocumentGesture('layer-transform', pointerId, claimReceiptRef)) return false;
    claimedPointerIdRef.current = pointerId;
    gesturePreview.forget();
    return true;
  }

  function getPointerId(event: React.PointerEvent<HTMLDivElement>): number | null {
    return typeof event.pointerId === 'number' ? event.pointerId : null;
  }

  function getArgs(sortedRect: RectXYSorted, layerId: LayerId): RepositionToolArgs {
    // Convert the canvas overlay once; layer positions and presentation bounds are document-space.
    const newPos = canvasToDocumentPos(sortedRectToPos(sortedRect), documentFrame);
    const layer = layers[layerId];
    if (!layer) return { move: { x: newPos.x, y: newPos.y }, toolName: 'reposition' };
    const presentation = getLayerRect(layer);
    if (!wasLayerResized(layerId, newPos)) {
      return {
        move: { x: layer.pos.x + newPos.x - presentation.x, y: layer.pos.y + newPos.y - presentation.y },
        toolName: 'reposition',
      };
    }

    const resizeWidth = layer.pos.width * (newPos.width / presentation.width);
    const resizeHeight = layer.pos.height * (newPos.height / presentation.height);
    let resizePosition = {
      x: layer.pos.x + newPos.x - presentation.x,
      y: layer.pos.y + newPos.y - presentation.y,
    };

    if (isRotatableShapeLayer(layer)) {
      const originalCenter = {
        x: presentation.x + presentation.width / 2,
        y: presentation.y + presentation.height / 2,
      };
      const resizedCenter = { x: newPos.x + newPos.width / 2, y: newPos.y + newPos.height / 2 };
      // useRect already places a turned box in document space, so only the affine source-center shift is cancelled here.
      const frameCenterDelta = { x: resizedCenter.x - originalCenter.x, y: resizedCenter.y - originalCenter.y };
      const resizedSourceCenterDelta = {
        x: (resizeWidth - layer.pos.width) / 2,
        y: (resizeHeight - layer.pos.height) / 2,
      };
      const transform = getLayerAffineTransform(layer);
      resizePosition = {
        x:
          layer.pos.x +
          frameCenterDelta.x -
          transform.a * resizedSourceCenterDelta.x -
          transform.c * resizedSourceCenterDelta.y,
        y:
          layer.pos.y +
          frameCenterDelta.y -
          transform.b * resizedSourceCenterDelta.x -
          transform.d * resizedSourceCenterDelta.y,
      };
    }

    return {
      resize: {
        ...resizePosition,
        width: resizeWidth,
        height: resizeHeight,
      },
      toolName: 'reposition',
    };
  }

  function getRotationArgsForInteraction(): TransformToolArgs | null {
    const startRotation = interactionStartRotationRef.current;
    const currentRotation = interactionCurrentRotationRef.current;
    if (startRotation === null || currentRotation === null || Math.abs(currentRotation - startRotation) < 1e-6) {
      return null;
    }

    return getRotationToolArgs(currentRotation - startRotation);
  }

  function startLayerInteraction(layerId: LayerId | null | undefined, pointerId: number | null) {
    const layer = layerId ? layers[layerId] : null;
    const rotation = isRotatableShapeLayer(layer) ? getLayerRotation(layer) : null;
    const bounds = layer ? getLayerRect(layer) : null;

    interactionLayerIdRef.current = layerId ?? null;
    interactionStartPosRef.current = layer ? { ...layer.pos } : null;
    interactionStartBoundsRef.current = bounds ? { ...bounds } : null;
    interactionStartCanvasRectRef.current =
      bounds === null ? null : posToSortedRect(documentToCanvasPos(bounds, documentFrame));
    noOpMovePreviewLayerRef.current = null;
    interactionStartRotationRef.current = rotation;
    interactionCurrentRotationRef.current = rotation;
    isInteractionActiveRef.current = !!layer;
    interactionPointerIdRef.current = isInteractionActiveRef.current ? pointerId : null;
  }

  const {
    pointerHandlers: {
      onPointerDown: handlePointerDown_useRect,
      onPointerMove: handlePointerMove_useRect,
      onPointerUp: handlePointerUp_useRect,
      onPointerCancel: handlePointerCancel_useRect,
    },
    rectHandles: { clearSelection, redraw },
    pointerState: { getLocalCoords, isMouseDown, pointerIdRef },
  } = useRect({
    imageSize: totalSize,
    // no initial rect here, instead passing rect in mouseDown
    initialRect: activeLayerRect,
    hideBlend: true,
    isMoveTool: true,
    rotationEnabled: activeLayerSupportsRotation,
    rotation: activeLayerSupportsRotation && activeLayer ? getLayerRotation(activeLayer) : 0,
    onRotationChange: (rotation: number) => {
      interactionCurrentRotationRef.current = rotation;
    },

    containerRef,
    overlayRef: rectOverlayRef,
    onRepaint: (sortedRect: RectXYSorted) => {
      const layerId = interactionLayerIdRef.current;
      if (!isInteractionActiveRef.current || !layerId || !holdsDocumentGesture(claimReceiptRef.current)) return;

      const toolArgs = getRotationArgsForInteraction() ?? getArgs(sortedRect, layerId);
      gesturePreview.write(() => tempUpdateLayer({ id: layerId, toolArgs }));
    },
    onChangeEnd: async (sortedRect: RectXYSorted) => {
      const layerId = interactionLayerIdRef.current;
      const startPos = interactionStartPosRef.current;
      if (!layerId || !startPos) return;

      const startRect = interactionStartCanvasRectRef.current;
      const didPosChange =
        startRect === null ||
        startRect.x1 !== sortedRect.x1 ||
        startRect.y1 !== sortedRect.y1 ||
        startRect.x2 !== sortedRect.x2 ||
        startRect.y2 !== sortedRect.y2;

      const rotationArgs = getRotationArgsForInteraction();
      if (rotationArgs) {
        await updateLayerByTool({ id: layerId, toolArgs: rotationArgs });
        return;
      }

      if (!didPosChange) {
        // The hook performs its final repaint after this callback. Defer cleanup
        // until its pointer-up handler returns so that repaint cannot recreate an
        // identity preview after it has already been cancelled.
        noOpMovePreviewLayerRef.current = layerId;
        return;
      }

      const toolArgs = getArgs(sortedRect, layerId);
      await updateLayerByTool({ id: layerId, toolArgs });
    },
  });

  // Dragging inside an active selection moves the selected pixels; every other press stays here.
  const moveSelection = useMoveSelectionGesture();
  const documentPointOf = (event: React.PointerEvent<HTMLDivElement>) =>
    canvasToDocumentPoint(getLocalCoords(event), documentFrame);

  useEffect(() => {
    selectedLayerIdRef.current = activeLayer && !activeLayer.isBedrock ? activeLayer.id : null;
  }, [activeLayer]);

  // After useRect has taken the restored box, which its own effect does first: the dropped press painted the other one.
  useEffect(() => {
    if (boxEpoch > 0) redraw();
  }, [boxEpoch, redraw]);

  /**
   * The one answer press, hover and release cursor share. With Auto-Select on it is the topmost layer
   * with a pixel under the pointer, then the topmost layer whose box contains it; with it off, or
   * inverted by the modifier, always the active layer.
   */
  function getMoveTarget(point: Point, isInverted: boolean): MoveTarget {
    const isAuto = autoSelect !== isInverted;
    const pixelLayerId = isAuto ? getLayerIdByPixel(layers, point) : null;
    const layerId = isAuto ? (pixelLayerId ?? getLayerIdByPoint(layers, point)) : activeLayerId;
    const layer = layerId ? layers[layerId] : null;
    return {
      layerId,
      isRefused: layer ? layer.isBedrock || layer.locked === true || layer.visible === false : !isAuto,
      ignoreInside: pixelLayerId !== null && pixelLayerId !== activeLayerId,
    };
  }

  function currentDocument() {
    if (!isStoreMounted()) return null;
    const live = getCurrentState();
    const frame = live.documentFrame ?? documentFrameFromSize(live.totalSize);
    if (
      live.documentId !== documentId ||
      live.documentRevision !== documentRevision ||
      !documentFrameEquals(frame, documentFrame) ||
      (workspace !== null && workspace.workspace.getSnapshot().activationEpoch !== activationEpoch)
    )
      return null;
    return live;
  }

  /**
   * A press or double-click is aimed at what is on screen. An accepted edit that React has not drawn yet may have put
   * other pixels under it, so the History this component rendered must still be the live one.
   */
  function isRenderedContentStale() {
    const live = currentDocument();
    // The current entry, not the array: the live array is not the rendered one even when nothing has been accepted.
    return !live || live.historyIndex !== historyIndex || live.history[historyIndex] !== history[historyIndex];
  }

  function matchesRenderedTarget(id: LayerId | null, rendered: Layer | null, expectedActive = activeLayerId) {
    const live = currentDocument();
    if (!live || live.activeLayerId !== expectedActive) return false;
    if (id === null) return true;
    const current = getLiveLayer(live, documentId, id);
    if (
      !current ||
      !rendered ||
      Boolean(current.locked) !== Boolean(rendered.locked) ||
      (current.visible !== false) !== (rendered.visible !== false) ||
      Boolean(current.isBedrock) !== Boolean(rendered.isBedrock)
    )
      return false;
    try {
      const before = getLayerPresentationCorners(rendered);
      const after = getLayerPresentationCorners(current);
      return (
        before.length === after.length &&
        before.every((point, index) => point.x === after[index]?.x && point.y === after[index]?.y)
      );
    } catch {
      return false;
    }
  }

  function wasLayerResized(layerId: LayerId, newPos: Pos) {
    const oldPos = interactionStartBoundsRef.current ?? (layers[layerId] && getLayerRect(layers[layerId]));
    if (!oldPos) return false;

    // A drag of the body adds one delta to both edges, so the extent comes back off by rounding noise on a fractional
    // frame. That is not a resize: recorded as one, it would rescale the layer and everything derived from its size.
    // Written as "not within the noise", so a size that is no number still counts as changed, as it did.
    return !(
      Math.abs(oldPos.width - newPos.width) <= EXTENT_ROUNDING_NOISE &&
      Math.abs(oldPos.height - newPos.height) <= EXTENT_ROUNDING_NOISE
    );
  }

  // todo in future when optimizing this do cache all the layers below the active one and above, to only  reposition the current

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (!currentDocument() || moveSelection.isDragging()) return;
    // useRect refuses a second pointer while the owner is still down. Its boolean result also
    // means "accepted, but not a drag handle", so do not use that return value as acceptance.
    // The wrapper must preserve its own layer and pointer snapshots when useRect rejects the press.
    if (isInteractionActiveRef.current || isMouseDown.current) {
      handlePointerDown_useRect(event);
      return;
    }

    lastHoverRef.current = null;
    if (isSecondaryClick(event)) return;

    // Only the primary button selects or drags. `useRect` refuses any other press, so an interaction
    // started for one would never end, and the next drag on empty canvas would resize that layer.
    // `useRect` is still told: a refused press is where it sweeps what an earlier gesture left.
    if (event.button !== 0) {
      handlePointerDown_useRect(event);
      return;
    }

    if (moveSelection.start(event, documentPointOf(event))) {
      ants.clear();
      return;
    }

    // secondly, if we are still here, handle the layer selection
    const point = canvasToDocumentPoint(getLocalCoords(event), documentFrame);
    // Decided once: pressing or releasing the modifier during the drag changes nothing.
    const { layerId: targetLayerId, isRefused, ignoreInside } = getMoveTarget(point, invertsAutoSelect(event));
    const layer = layers[targetLayerId!] ?? null;
    const pointerId = getPointerId(event);

    const isLockedLayer = layer?.locked === true;
    const dragHandleClicked = handlePointerDown_useRect(
      event,
      isRefused && !layer?.isBedrock
        ? undefined
        : layer
          ? { ...layer, pos: documentToCanvasPos(getLayerRect(layer), documentFrame) }
          : layer,
      ignoreInside
    );
    // `false` also means "accepted, not a handle", so acceptance is read from the live pointer: a press refused for
    // capture or viewport gets no pointer-up, and nothing may be selected, claimed or recorded for it (PEWORK-1877).
    if (!isMouseDown.current || pointerIdRef.current !== pointerId) return;
    // A handle resizes the selected layer, whatever lies under the pointer.
    const pressedLayerId = dragHandleClicked ? selectedLayerIdRef.current : targetLayerId;
    const pressedLayer = pressedLayerId ? (layers[pressedLayerId] ?? null) : null;
    if (isRenderedContentStale() || !matchesRenderedTarget(pressedLayerId, pressedLayer)) return dropPress(event);
    if (dragHandleClicked) {
      // The resize half of the gesture, claimed on both exits of the press: it is a drag like any other.
      if (!claimDocumentGestureForPress(pointerId, pressedLayer !== null)) return dropPress(event);
      startLayerInteraction(pressedLayerId, pointerId);
      return;
    }

    // The Store may refuse a rendered target after it was removed or the document changed.
    // Give the accepted pointer capture back before starting any layer interaction.
    if (targetLayerId !== activeLayerId) {
      if (setActiveLayer(targetLayerId) === false || !matchesRenderedTarget(targetLayerId, layer, targetLayerId))
        return dropPress(event);
    }
    if (!claimDocumentGestureForPress(pointerId, !isRefused && layer !== null)) return dropPress(event);

    if (isRefused) {
      clearSelection();
      selectedLayerIdRef.current = isLockedLayer ? targetLayerId : null;
      startLayerInteraction(null, pointerId);
      containerRef.current?.classList.remove('cursor-grabbing');
      event.currentTarget.style.cursor = 'not-allowed';
    } else {
      selectedLayerIdRef.current = targetLayerId;
      startLayerInteraction(targetLayerId, pointerId);
      containerRef.current!.classList.add('cursor-grabbing');
    }

    ants.clear();
  }

  /** Gives back a press the hook accepted and Move will not act on, with the box the hook had before it. */
  function dropPress(event: React.PointerEvent<HTMLDivElement>) {
    handlePointerCancel_useRect(event);
    // An active layer with no box (hidden, locked, Background) gives the hook nothing new to take.
    clearSelection();
    restoreActiveBox();
  }

  function updateHover(hover: HoverPoint, isInverted: boolean) {
    // `useRect` reads only the pointer position and the targets of a hover.
    const event = hover as React.PointerEvent<HTMLDivElement>;
    const point = documentPointOf(event);
    if (moveSelection.contains(point)) {
      // A press here moves the selected pixels, so no layer or transform handle is the target.
      event.currentTarget.style.cursor = moveSelection.isRefused ? 'not-allowed' : '';
      ants.clear();
      return;
    }

    const { layerId, isRefused, ignoreInside } = getMoveTarget(point, isInverted);
    const isHandleHovered = handlePointerMove_useRect(event, ignoreInside);
    const layer = layerId ? layers[layerId] : null;
    if (!isHandleHovered) event.currentTarget.style.cursor = isRefused ? 'not-allowed' : '';
    // The active layer already has its box, so with Auto-Select off there is nothing to outline.
    if (isHandleHovered || !layer || layer.isBedrock || autoSelect === isInverted) ants.clear();
    else ants.draw({ ...layer, pos: documentToCanvasPos(layer.pos, documentFrame) });
  }

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (moveSelection.isDragging()) {
      moveSelection.move(event, documentPointOf(event));
      return;
    }
    if (isMouseDown.current) {
      if (isRevokedInteraction(event)) abandonInteraction(() => handlePointerCancel_useRect?.(event));
      else handlePointerMove_useRect(event);
      return;
    }

    const { clientX, clientY, currentTarget, target } = event;
    lastHoverRef.current = { clientX, clientY, currentTarget, target };
    updateHover(event, invertsAutoSelect(event));
  }

  // Cmd/Ctrl changes what a press would select without moving the pointer, so the hover follows the key.
  const refreshHoverRef = useRef<(event: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    refreshHoverRef.current = (event) => {
      const hover = lastHoverRef.current;
      if (!hover || isMouseDown.current || moveSelection.isDragging()) return;
      updateHover(hover, invertsAutoSelect(event));
    };
  });
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Meta' || event.key === 'Control') refreshHoverRef.current(event);
    };
    window.addEventListener('keydown', handleKey);
    window.addEventListener('keyup', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('keyup', handleKey);
    };
  }, []);

  function handlePointerUp(event: React.PointerEvent<HTMLDivElement>) {
    if (moveSelection.isDragging()) {
      void moveSelection.finish(event, documentPointOf(event));
      return;
    }

    // Whether this release is the one that owns the claim and the interaction
    // teardown, read BEFORE the delegation: `useRect`'s pointer-up nulls the
    // pointer it tracked, so after the call the id is gone and the comparison can
    // no longer be made. A stranger's release must not hand the document back
    // while the owning pointer is still dragging toward a commit that truncates
    // the redo tail.
    //
    // Both halves are load-bearing for the reason `isPointerUpValid` needs both:
    // a mouse is ONE pointer whose id is constant across buttons, so a
    // right-button release that arrives while a left drag is in flight shares the
    // left pointer's id, and matching on the id alone handed that release to
    // every caller's teardown for a release this press never made. The id match
    // alone is a second hole in the other direction — a release from a pointer
    // this surface never tracked cannot end a drag it does not own — so only the
    // primary release of the tracked pointer is one this gesture ends on. Its
    // refusal leaves the gesture armed, so the genuine primary release still
    // arrives, and `pointercancel`, the leave route and the unmount route carry
    // the aborts that have no primary release to wait for.
    const isOwningRelease =
      event.button === 0 && pointerIdRef.current !== null && pointerIdRef.current === getPointerId(event);

    // `handlePointerUp_useRect` commits, so a claim taken from this drag is asked about first.
    if (isOwningRelease && isRevokedInteraction(event)) {
      abandonInteraction(() => handlePointerCancel_useRect?.(event));
      return;
    }

    handlePointerUp_useRect(event);

    // `useRect` calls onChangeEnd before its final repaint. Clear a no-op preview
    // only after that repaint has completed and before releasing interaction state.
    const noOpPreviewLayerId = noOpMovePreviewLayerRef.current;
    noOpMovePreviewLayerRef.current = null;
    if (noOpPreviewLayerId) cancelLayerPreview(noOpPreviewLayerId);

    // After `handlePointerUp_useRect`, not before: that call is what runs
    // `onChangeEnd` and therefore `updateLayerByTool`, so releasing first would
    // open the keyboard for the one dispatch this gesture exists to make. The
    // release covers the commit path and every early return inside `onChangeEnd`
    // (no layer, no start position, no displacement) with one call. The teardown
    // below rides the same condition: ending the interaction and ending the claim
    // are one event, so a release that ends neither hands back nothing.
    if (!isOwningRelease) return;

    const point = canvasToDocumentPoint(getLocalCoords(event), documentFrame);
    event.currentTarget.style.cursor =
      !interactionLayerIdRef.current && getMoveTarget(point, invertsAutoSelect(event)).isRefused ? 'not-allowed' : '';

    releaseDocumentClaim();

    isInteractionActiveRef.current = false;
    interactionLayerIdRef.current = null;
    interactionStartPosRef.current = null;
    interactionStartBoundsRef.current = null;
    interactionStartCanvasRectRef.current = null;
    interactionStartRotationRef.current = null;
    interactionCurrentRotationRef.current = null;
    interactionPointerIdRef.current = null;

    containerRef.current!.classList.remove('cursor-grabbing');
  }

  /** Whether this pointer's layer drag has lost the document claim it was started under. */
  function isRevokedInteraction(event: React.PointerEvent<HTMLDivElement>) {
    return (
      isInteractionActiveRef.current &&
      interactionPointerIdRef.current === getPointerId(event) &&
      !holdsDocumentGesture(claimReceiptRef.current)
    );
  }

  function abandonInteraction(restoreOverlay?: () => void) {
    const previewLayerId = isInteractionActiveRef.current ? interactionLayerIdRef.current : null;
    // Restoring the rectangle repaints the overlay. Stop that repaint from publishing a layer preview.
    isInteractionActiveRef.current = false;
    interactionPointerIdRef.current = null;

    try {
      restoreOverlay?.();
    } finally {
      interactionLayerIdRef.current = null;
      interactionStartPosRef.current = null;
      interactionStartBoundsRef.current = null;
      interactionStartCanvasRectRef.current = null;
      noOpMovePreviewLayerRef.current = null;
      interactionStartRotationRef.current = null;
      interactionCurrentRotationRef.current = null;
      try {
        if (previewLayerId && gesturePreview.mayDrop(claimReceiptRef.current)) cancelLayerPreview(previewLayerId);
      } finally {
        releaseDocumentClaim();
        containerRef.current?.classList.remove('cursor-grabbing');
      }
    }
  }

  function handlePointerLeave(event: React.PointerEvent<HTMLDivElement>) {
    lastHoverRef.current = null;
    // With no press the outline is the hover's, and the pointer that drew it has gone.
    if (pointerIdRef.current === null) ants.clear();
    if (pointerIdRef.current !== event.pointerId) return;

    abandonInteraction();
    event.currentTarget.style.cursor = '';

    ants.clear();
  }

  function handlePointerCancel(event: React.PointerEvent<HTMLDivElement>) {
    if (moveSelection.isDragging()) {
      moveSelection.cancel(event);
      return;
    }

    const pointerId = getPointerId(event);
    if (pointerId === null || interactionPointerIdRef.current !== pointerId) {
      handlePointerCancel_useRect?.(event);
      return;
    }

    abandonInteraction(() => handlePointerCancel_useRect?.(event));
  }

  function handleDoubleClick(event: React.MouseEvent<HTMLDivElement>) {
    if (isRenderedContentStale()) return;
    const point = canvasToDocumentPoint(
      getLocalCoords(event as unknown as React.PointerEvent<HTMLDivElement>),
      documentFrame
    );
    // The box, not the pixel, so a double-click between two glyphs still edits the text. With
    // Auto-Select off only the active layer answers, as for a drag.
    const isAuto = autoSelect !== invertsAutoSelect(event);
    const layerId = getLayerIdByPoint(isAuto || !activeLayer ? layers : { [activeLayer.id]: activeLayer }, point);
    const layer = layerId && (isAuto || layerId === activeLayerId) ? layers[layerId] : undefined;
    if (!layer) return;
    const liveTarget = (expectedActive: LayerId | null) => {
      if (!matchesRenderedTarget(layer.id, layer, expectedActive)) return null;
      const live = currentDocument();
      const current = live ? getLiveLayer(live, documentId, layer.id) : undefined;
      // beginTextLayerEdit uses the rendered layer. Refuse logical changes while allowing
      // disposable presentation caches to advance independently.
      if (!current || !sameLayerExceptPresentation(layer, current) || current.locked || current.visible === false)
        return null;
      return textLayerEditTarget(current, live!.documentFrame ?? documentFrameFromSize(live!.totalSize));
    };
    const target = liveTarget(activeLayerId);
    if (!target) return;
    if (goToTool('text') === false) return;
    if (!liveTarget(activeLayerId)) return;
    if (setActiveLayer(target.layerId) === false) return;
    if (!liveTarget(target.layerId)) return;
    beginTextLayerEdit(target.layerId);
    const accepted = liveTarget(target.layerId);
    if (accepted) setToolArgs(accepted.args);
  }

  useEffect(() => {
    // An unmount between claim and commit is an abort like any other. Paired
    // with the provider-level `resetDocumentGestures`, this is what bounds a
    // leaked claim to the mount that leaked it.
    return () => {
      const layerId = interactionLayerIdRef.current;
      if (isInteractionActiveRef.current && layerId && gesturePreview.mayDrop(claimReceiptRef.current))
        cancelLayerPreviewRef.current(layerId);
      releaseDocumentClaim();
      interactionPointerIdRef.current = null;
      isInteractionActiveRef.current = false;
      interactionLayerIdRef.current = null;
      interactionStartPosRef.current = null;
      interactionStartBoundsRef.current = null;
      interactionStartCanvasRectRef.current = null;
      noOpMovePreviewLayerRef.current = null;
      interactionStartRotationRef.current = null;
      interactionCurrentRotationRef.current = null;
    };
  }, [gesturePreview]);

  return (
    <div
      className={`${className} cursor-move`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onDoubleClick={handleDoubleClick}
    />
  );
};
