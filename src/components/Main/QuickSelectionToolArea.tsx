import { type PointerEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { isPaintedForOtherDocument, paintedDocument } from '../../contexts/painted-document.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { pageView, type HeavyRelease } from '../../contexts/open-physical-scope.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
} from '../../hooks/document-gesture.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from '../../hooks/command-status-store.ts';
import { admitQuickSelectionStroke } from '../../contexts/quick-selection-admission.ts';
import type { Point, Selection, Size } from '../../contexts/general-types.ts';
import {
  createCommittedRasterSelection,
  createCommittedPolygonSelectionFromContours,
  getActiveSelection,
} from '../../util/selection.ts';
import { canvasToDocumentPoint, documentFrameFromSize, type DocumentFrame } from '../../contexts/document-frame.ts';
import { clearCanvasBackingStore, resetOverlayAlpha } from '../../util/canvas.ts';
import { readCanvasImageDataAtLogicalSize } from '../../util/canvas-image-data.ts';
import { withTransientSelectionOutline, type SelectionRasterOutline } from '../../hooks/useSelectionAnts.ts';
import {
  QUICK_SELECTION_SOURCE_TOOL,
  appendQuickSelectionStrokeSeeds,
  createQuickSelectionAccumulatorFromOwnedMask,
  createQuickSelectionPolygon,
  createQuickSelectionStrokeSeedSampler,
  growAlongStroke,
  rasterizeSelectionState,
  type QuickSelectionAccumulator,
  type QuickSelectionStrokeSeedSampler,
  type QuickSelectionToolArgs,
} from '../../tools/quickSelection.ts';

type QuickSelectionToolAreaProps = {
  className?: string;
  canvasCtxRef?: RefObject<CanvasRenderingContext2D | null>;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

/**
 * The document's pixels, read once per gesture.
 *
 * A `null` here is a real state and not a failure to report: a canvas with no 2D context,
 * a zero-sized one, and a canvas tainted by a cross-origin draw all refuse to hand back
 * pixels, and the right answer for a selection tool in all three is a stroke that selects
 * nothing rather than a throw mid-gesture.
 */
/**
 * The grown region's outline, drawn as a closed path.
 *
 * The transient picture of a stroke in progress: the committed border is the ants canvas's
 * job — `quick-selection` is in `Main.tsx`'s `SELECTION_INTERACTION_MODES`, so
 * `useSelectionMarchingAnts` owns it on a canvas of its own in `useSelectionAnts.ts`
 * — and nothing painted here survives release. Hand-rolled rather than a call into
 * `util/selection.ts`'s outline painters because those put a white anchor dot on every
 * vertex, and a traced mask boundary is a staircase with a vertex per step.
 */
function drawRegionPreview(ctx: CanvasRenderingContext2D, contours: Point[][]): void {
  if (!contours.some((points) => points.length >= 2)) return;

  ctx.save();
  try {
    ctx.beginPath();
    for (const points of contours) {
      if (points.length < 2) continue;
      ctx.moveTo(points[0].x, points[0].y);
      for (let index = 1; index < points.length; index++) {
        ctx.lineTo(points[index].x, points[index].y);
      }
      // Each contour is a closed boundary; close it before starting the next subpath.
      ctx.closePath();
    }
    ctx.strokeStyle = 'rgba(0,123,255,0.95)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  } finally {
    ctx.restore();
  }
}

function drawRasterRegionPreview(
  ctx: CanvasRenderingContext2D,
  preview: { outline: SelectionRasterOutline; x: number; y: number; scale: number }
): void {
  ctx.save();
  try {
    ctx.drawImage(
      preview.outline.canvas,
      preview.x,
      preview.y,
      preview.outline.width * preview.scale,
      preview.outline.height * preview.scale
    );
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = 'rgba(0,123,255,0.95)';
    ctx.fillRect(preview.x, preview.y, preview.outline.width * preview.scale, preview.outline.height * preview.scale);
  } finally {
    ctx.restore();
  }
}

export const QuickSelectionToolArea = ({ className, overlayCtxRef }: QuickSelectionToolAreaProps) => {
  const [
    {
      canvasRef,
      containerRef,
      getCurrentState,
      selections,
      totalSize,
      documentFrame: currentFrame,
      renderSelector,
      activeSelectionId,
      documentId,
      documentRevision,
      historyIndex,
      branchRevision,
      activeLayerId,
    },
    dispatch,
  ] = useStore();
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  const getCurrentStateRef = useRef(getCurrentState);
  getCurrentStateRef.current = getCurrentState;
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { getToolArgs } = useCurrentTool();
  const { clearSelections, commitSelection } = useSelectionHistory();
  const args = getToolArgs('quick-selection');

  const { getLocalCoords, isPointerDownValid, isPointerMoveValid, isPointerUpValid, releasePointer } =
    usePointerPosition({
      ref: containerRef,
      imageSize: totalSize,
    });
  const releasePointerRef = useRef(releasePointer);
  releasePointerRef.current = releasePointer;

  const pointerIdRef = useRef<number | null>(null);
  const claimedPointerIdRef = useRef<number | null>(null);
  const claimReceiptRef = useRef<DocumentGestureReceipt | null>(null);
  const claimedGestureRef = useRef(false);
  const selectionDraftStartedRef = useRef(false);
  /** The draft this stroke opened: once another gesture holds the document, the only one it may still cancel. */
  const ownDraftRef = useRef<unknown>(undefined);
  /** Gives back the stroke's working-set charge; null when nothing is held or no ledger is installed. */
  const releaseWorkspaceRef = useRef<(() => void) | null>(null);
  /** The page, held from before the readback until the stroke's buffers are gone. */
  const releasePageRef = useRef<HeavyRelease | null>(null);
  /** A handler that may still hold the stroke's buffers is on the stack. */
  const holdingBuffersRef = useRef(false);
  const strokeDocumentContextRef = useRef<{
    documentId: string;
    documentRevision: number;
    historyIndex: number;
    branchRevision: number;
    activeSelectionId: string | null;
    selections: Selection[];
    totalSize: Size;
    imageSize: Size;
    documentFrame: DocumentFrame;
  } | null>(null);
  const seedSamplerRef = useRef<QuickSelectionStrokeSeedSampler | null>(null);
  const imageDataRef = useRef<ImageData | null>(null);
  const accumulatorRef = useRef<QuickSelectionAccumulator | null>(null);
  const baseSelectionIdRef = useRef<string | null>(null);
  const strokeBaseModeRef = useRef<QuickSelectionToolArgs['mode'] | null>(null);
  const strokeModeRef = useRef<QuickSelectionToolArgs['mode'] | null>(null);
  const strokeToleranceRef = useRef<number>(args?.tolerance ?? 0);
  const selectionChangedRef = useRef(false);
  const previewPointsRef = useRef<Point[][] | null>(null);
  const previewAnimationFrameRef = useRef<number | null>(null);

  /**
   * Repaint the whole overlay: the live preview, and nothing else.
   *
   * The committed border is not painted here. `quick-selection` is in `Main.tsx`'s
   * `SELECTION_INTERACTION_MODES`, so `useSelectionMarchingAnts` owns that border on a canvas
   * of its own, and the static stroke this used to draw put two outlines of one selection on
   * screen in two colours on two canvases. It has no move arm, so unlike the elliptical marquee
   * it publishes nothing to the ants and has no drag representation on this overlay.
   *
   * The single dependency is why the effect at the bottom of this component is now
   * mount-only: nothing read here moves when the store does, so a store change has nothing to
   * repaint. That is sound because every stroke's exit route calls this explicitly, and the
   * committed geometry follows the store on the ants loop instead.
   */
  const redrawOverlay = useCallback(
    ({
      previewPoints,
      previewRaster,
      previewSize,
    }: {
      previewPoints?: Point[][] | null;
      previewRaster?: { outline: SelectionRasterOutline; x: number; y: number; scale: number } | null;
      previewSize?: Size;
    } = {}) => {
      const ctx = overlayCtxRef.current;
      if (!ctx) return;

      clearCanvasBackingStore(ctx);
      resetOverlayAlpha(ctx);
      if (previewSize && (previewRaster || (previewPoints && previewPoints.length > 0))) {
        ctx.save();
        try {
          ctx.beginPath();
          ctx.rect(0, 0, previewSize.width, previewSize.height);
          ctx.clip();
          if (previewRaster) drawRasterRegionPreview(ctx, previewRaster);
          else if (previewPoints) drawRegionPreview(ctx, previewPoints);
        } finally {
          ctx.restore();
        }
      }
    },
    [overlayCtxRef]
  );

  function refreshPreview(accumulator: QuickSelectionAccumulator): void {
    const { mask, width, height, scale } = accumulator.preview;
    const polygon = createQuickSelectionPolygon(mask, width, height);
    const previewSize = { width: accumulator.width, height: accumulator.height };
    if (polygon?.rasterMask) {
      previewPointsRef.current = null;
      const x = (polygon.bounds.x - 1) * scale;
      const y = (polygon.bounds.y - 1) * scale;
      withTransientSelectionOutline(polygon.rasterMask, (outline) =>
        redrawOverlay({ previewRaster: outline && { outline, x, y, scale }, previewSize })
      );
      return;
    }
    previewPointsRef.current =
      polygon?.points.map((contour) =>
        contour.map((point) => ({
          x: Math.min(point.x * scale, accumulator.width),
          y: Math.min(point.y * scale, accumulator.height),
        }))
      ) ?? null;
    redrawOverlay({ previewPoints: previewPointsRef.current, previewSize });
  }

  function schedulePreview(accumulator: QuickSelectionAccumulator): void {
    if (previewAnimationFrameRef.current !== null) return;

    previewAnimationFrameRef.current = requestAnimationFrame(() => {
      previewAnimationFrameRef.current = null;
      if (pointerIdRef.current === null || accumulatorRef.current !== accumulator) return;
      if (!isStrokeDocumentContextCurrent()) {
        cancelCurrentStroke();
        return;
      }
      try {
        refreshPreview(accumulator);
      } catch (error) {
        console.error('Unable to preview Quick Selection stroke', error);
        cancelCurrentStroke();
      }
    });
  }

  /**
   * Re-seed along the stroke and repaint what grew.
   *
   * The trace is the expensive half of this, and it only runs when the accumulated mask
   * changes. Overlapping fills may still run because a different seed colour can extend a
   * selection across a gradient, but they do not retrace or repaint an unchanged outline.
   */
  function growStroke(point: Point, includeEndpoint = false): boolean {
    const accumulator = accumulatorRef.current;
    const imageData = imageDataRef.current;
    const seedSampler = seedSamplerRef.current;
    if (!accumulator || !imageData || !seedSampler) return false;

    const mode = strokeModeRef.current ?? 'add';
    const seeds = appendQuickSelectionStrokeSeeds(seedSampler, point, includeEndpoint, mode);
    const grownRegions = growAlongStroke(accumulator, imageData, seeds, {
      tolerance: strokeToleranceRef.current,
      mode,
    });
    if (grownRegions === 0) return false;
    selectionChangedRef.current = true;

    schedulePreview(accumulator);
    return true;
  }

  function updateStrokeModeFromModifiers(event: PointerEvent<HTMLDivElement>): void {
    const baseMode = strokeBaseModeRef.current;
    if (baseMode === null) return;

    strokeModeRef.current =
      event.shiftKey && !event.altKey ? 'add' : event.altKey && !event.shiftKey ? 'subtract' : baseMode;
  }

  const releaseIdleWorkspace = useCallback(() => {
    if (holdingBuffersRef.current || claimedGestureRef.current) return;
    releaseWorkspaceRef.current?.();
    releaseWorkspaceRef.current = null;
    releasePageRef.current?.();
    releasePageRef.current = null;
  }, []);

  /** Runs a handler and returns the charge only once it has returned, if it left no stroke behind. */
  function whileHoldingBuffers(handler: () => void): void {
    holdingBuffersRef.current = true;
    try {
      handler();
    } finally {
      holdingBuffersRef.current = false;
      releaseIdleWorkspace();
    }
  }

  const resetGesture = useCallback(() => {
    if (previewAnimationFrameRef.current !== null) {
      cancelAnimationFrame(previewAnimationFrameRef.current);
      previewAnimationFrameRef.current = null;
    }
    if (claimedGestureRef.current) {
      releaseDocumentGesture('quick-selection', claimedPointerIdRef.current, claimReceiptRef.current);
      claimReceiptRef.current = null;
      claimedGestureRef.current = false;
      claimedPointerIdRef.current = null;
    }
    pointerIdRef.current = null;
    strokeDocumentContextRef.current = null;
    seedSamplerRef.current = null;
    imageDataRef.current = null;
    accumulatorRef.current = null;
    baseSelectionIdRef.current = null;
    strokeBaseModeRef.current = null;
    strokeModeRef.current = null;
    selectionChangedRef.current = false;
    previewPointsRef.current = null;
    releaseIdleWorkspace();
  }, [releaseIdleWorkspace]);

  function isStrokeDocumentContextCurrent(): boolean {
    const context = strokeDocumentContextRef.current;
    const current = getCurrentState();
    const liveFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    return (
      context !== null &&
      context.documentId === current.documentId &&
      context.documentRevision === current.documentRevision &&
      context.historyIndex === current.historyIndex &&
      context.branchRevision === current.branchRevision &&
      context.activeSelectionId === current.activeSelectionId &&
      context.selections === current.selections &&
      context.totalSize.width === current.totalSize.width &&
      context.totalSize.height === current.totalSize.height &&
      context.imageSize.width === current.totalSize.width &&
      context.imageSize.height === current.totalSize.height &&
      context.documentFrame.x === liveFrame.x &&
      context.documentFrame.y === liveFrame.y &&
      context.documentFrame.width === liveFrame.width &&
      context.documentFrame.height === liveFrame.height
    );
  }

  const cancelSelectionDraft = useCallback(() => {
    if (!selectionDraftStartedRef.current) return;
    selectionDraftStartedRef.current = false;
    if (isDocumentGestureOpen() && getCurrentStateRef.current().selectionDraft !== ownDraftRef.current) return;
    dispatchRef.current({ type: 'CANCEL_SELECTION_DRAFT' });
  }, []);

  function cancelCurrentStroke() {
    resetGesture();
    releasePointer();
    redrawOverlay();
    cancelSelectionDraft();
  }

  const cancelCurrentStrokeRef = useRef(cancelCurrentStroke);
  cancelCurrentStrokeRef.current = cancelCurrentStroke;
  const documentScopeRef = useRef({ documentId, documentRevision });
  useLayoutEffect(() => {
    const previous = documentScopeRef.current;
    documentScopeRef.current = { documentId, documentRevision };
    if (previous.documentId !== documentId || previous.documentRevision !== documentRevision) {
      if (pointerIdRef.current !== null || claimedGestureRef.current || selectionDraftStartedRef.current) {
        cancelCurrentStrokeRef.current();
      }
    }
  }, [documentId, documentRevision]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !args) return;
    // The canvas is reused from photo to photo, so one still marked with another document is as stale as a pending one.
    if (renderSelector.source === 'pending' || isPaintedForOtherDocument(canvasRef.current, documentId)) return;
    if (isDocumentGestureOpen()) return;
    if (!isPointerDownValid(event)) return;

    const canvas = canvasRef.current;
    const paint = canvas ? paintedDocument(canvas) : null;
    const startIsCurrent = () => {
      const current = getCurrentState();
      const liveFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
      return !(
        current.documentId !== documentId ||
        current.documentRevision !== documentRevision ||
        current.historyIndex !== historyIndex ||
        current.branchRevision !== branchRevision ||
        current.activeSelectionId !== activeSelectionId ||
        current.selections !== selections ||
        current.totalSize.width !== totalSize.width ||
        current.totalSize.height !== totalSize.height ||
        liveFrame.x !== documentFrame.x ||
        liveFrame.y !== documentFrame.y ||
        liveFrame.width !== documentFrame.width ||
        liveFrame.height !== documentFrame.height ||
        current.renderSelector?.source === 'pending' ||
        canvasRef.current !== canvas ||
        (canvas !== null && paintedDocument(canvas) !== paint) ||
        isPaintedForOtherDocument(canvas, current.documentId)
      );
    };
    if (!startIsCurrent()) {
      releasePointer();
      return;
    }

    event.preventDefault();

    try {
      // The active selection is the stroke's starting mask, which is what makes `add` extend
      // it and `subtract` shrink it. With nothing active the base is empty, and an empty
      // base makes a `subtract` stroke select nothing — the same no-op Photoshop gives a
      // subtract brush with no selection to subtract from.
      const activeSelection = getActiveSelection(selections, activeSelectionId);
      // The page first: a file being opened, other heavy work, a release callback or unfreed memory owns it, and then
      // nothing is read. The numeric budget below says the stroke fits, not that it may run beside another producer.
      const page = pageView();
      const owner = page.releaseExecuting() ? null : page.holdHeavy('Quick Selection stroke');
      if (!owner) {
        releasePointer();
        reportCommandRefusal(
          { code: 'commit-refused', message: 'Wait for the current operation to finish, then try again.' },
          commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
        );
        return;
      }
      releasePageRef.current = owner;
      if (!startIsCurrent()) {
        releasePointer();
        return;
      }
      // Asked before the readback: a refused stroke allocates nothing and leaves nothing behind.
      const admission = admitQuickSelectionStroke(canvas, totalSize, activeSelection ?? null);
      if (admission && !admission.ok) {
        releasePointer();
        reportCommandRefusal(
          admission.refusal,
          commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
        );
        return;
      }
      if (admission) {
        releaseWorkspaceRef.current = admission.release;
        clearCommandStatus();
      }

      if (!startIsCurrent()) {
        releasePointer();
        return;
      }
      const imageData = readCanvasImageDataAtLogicalSize(canvas, totalSize);
      if (!imageData) {
        // The hook captured the pointer before the readback. No component pointer id has
        // been installed yet, so pointer-up cannot reach its normal release path.
        releasePointer();
        return;
      }

      if (!claimDocumentGesture('quick-selection', event.pointerId, claimReceiptRef)) {
        releasePointer();
        return;
      }
      claimedPointerIdRef.current = event.pointerId;
      claimedGestureRef.current = true;

      const size = { width: imageData.width, height: imageData.height };
      strokeDocumentContextRef.current = {
        documentId,
        documentRevision,
        historyIndex,
        branchRevision,
        activeSelectionId,
        selections,
        totalSize: { ...totalSize },
        imageSize: size,
        documentFrame: { ...documentFrame },
      };
      // Stored points are document-space; the rasterizer and stroke seeds use frame-local coordinates.
      const baseMask = activeSelection
        ? rasterizeSelectionState(activeSelection, size, { x: documentFrame.x, y: documentFrame.y })
        : null;
      const accumulator = createQuickSelectionAccumulatorFromOwnedMask(size, baseMask);
      const seedSampler = createQuickSelectionStrokeSeedSampler(args.size);
      const point = getLocalCoords(event);

      pointerIdRef.current = typeof event.pointerId === 'number' ? event.pointerId : null;
      imageDataRef.current = imageData;
      accumulatorRef.current = accumulator;
      baseSelectionIdRef.current = activeSelection?.id ?? null;
      strokeBaseModeRef.current = args.mode;
      updateStrokeModeFromModifiers(event);
      strokeToleranceRef.current = args.tolerance;
      seedSamplerRef.current = seedSampler;
      selectionChangedRef.current = false;
      previewPointsRef.current = null;

      dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: QUICK_SELECTION_SOURCE_TOOL } });
      selectionDraftStartedRef.current = true;
      ownDraftRef.current = getCurrentState().selectionDraft;

      // A click is a complete stroke here, so the press point's own dab is grown before
      // the pointer has moved at all.
      growStroke(point);
    } catch (error) {
      // Setup or the initial preview can fail after the hook has captured the pointer. Give
      // it back even when the component never reaches its pointer-up handler.
      resetGesture();
      releasePointer();
      cancelSelectionDraft();
      redrawOverlay();
      console.error('Unable to start Quick Selection stroke', error);
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current === null) return;
    if (pointerIdRef.current !== (typeof event.pointerId === 'number' ? event.pointerId : null)) return;
    if (!isPointerMoveValid(event)) return;
    if (!holdsDocumentGesture(claimReceiptRef.current) || !isStrokeDocumentContextCurrent()) {
      cancelCurrentStroke();
      return;
    }

    try {
      const point = getLocalCoords(event);
      updateStrokeModeFromModifiers(event);
      growStroke(point);
    } catch (error) {
      console.error('Unable to grow Quick Selection stroke', error);
      cancelCurrentStroke();
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current === null) return;
    if (pointerIdRef.current !== (typeof event.pointerId === 'number' ? event.pointerId : null)) return;
    if (!isPointerUpValid(event)) return;
    if (!holdsDocumentGesture(claimReceiptRef.current) || !isStrokeDocumentContextCurrent()) {
      cancelCurrentStroke();
      return;
    }

    let selection: Selection | null;
    let selectionChanged: boolean;
    let shouldClearEmptiedSelection: boolean;
    try {
      // The release position can carry a seed the last move did not, so the stroke is grown
      // once more before it is read for the commit. Nothing is written by that call.
      updateStrokeModeFromModifiers(event);
      growStroke(getLocalCoords(event), true);

      const accumulator = accumulatorRef.current;
      selectionChanged = selectionChangedRef.current;
      // The accumulator already counts its selected pixels, so an empty mask is neither traced nor scanned.
      const hasSelectedPixels = (accumulator?.selectedPixelCount ?? 0) > 0;
      const polygon =
        accumulator && selectionChanged && hasSelectedPixels
          ? createQuickSelectionPolygon(accumulator.mask, accumulator.width, accumulator.height)
          : null;
      shouldClearEmptiedSelection = selectionChanged && !hasSelectedPixels && baseSelectionIdRef.current !== null;

      selection = polygon
        ? polygon.rasterMask
          ? createCommittedRasterSelection({
              id: uuidv4(),
              rasterMask: polygon.rasterMask,
              pos: {
                x: polygon.bounds.x + documentFrame.x,
                y: polygon.bounds.y + documentFrame.y,
                width: polygon.bounds.width,
                height: polygon.bounds.height,
              },
              sourceTool: QUICK_SELECTION_SOURCE_TOOL,
            })
          : createCommittedPolygonSelectionFromContours({
              id: uuidv4(),
              points: polygon.points.map((contour) =>
                contour.map((point) => canvasToDocumentPoint(point, documentFrame))
              ),
              sourceTool: QUICK_SELECTION_SOURCE_TOOL,
            })
        : null;
    } catch (error) {
      console.error('Unable to finish Quick Selection stroke', error);
      cancelCurrentStroke();
      return;
    }

    resetGesture();

    if (!selection || !selectionChanged) {
      try {
        if (shouldClearEmptiedSelection) {
          if (clearSelections() === false) cancelSelectionDraft();
          selectionDraftStartedRef.current = false;
        } else {
          cancelSelectionDraft();
        }
      } catch (error) {
        cancelSelectionDraft();
        releasePointer();
        console.error('Unable to finish Quick Selection stroke', error);
      }
      redrawOverlay();
      return;
    }

    // The single commit point for the stroke. Every pointer move in between grew pixels
    // into a local mask and repainted the overlay; the store saw nothing until here, so a
    // drag of any length is one undoable edit.
    try {
      // Refused, and said by the writer. The stroke's pointer is gone, so it ends as an abort.
      if (commitSelection(selection, 'create') === false) cancelSelectionDraft();
      selectionDraftStartedRef.current = false;
    } catch (error) {
      cancelSelectionDraft();
      releasePointer();
      console.error('Unable to commit Quick Selection stroke', error);
      redrawOverlay();
      return;
    }
    redrawOverlay();
  };

  const abortStroke = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current === null) return;
    if (pointerIdRef.current !== (typeof event.pointerId === 'number' ? event.pointerId : null)) return;

    cancelCurrentStroke();
  };

  useEffect(() => {
    redrawOverlay();
  }, [redrawOverlay]);

  useEffect(() => {
    const ctx = overlayCtxRef.current;

    return () => {
      // An unmount mid-stroke is an abort like any other: the grown region never reached
      // the store, so dropping it here cannot lose a commit. The clear below tears the
      // overlay down, so there is nothing left to repaint.
      cancelSelectionDraft();
      resetGesture();
      releasePointerRef.current();
      if (ctx) {
        clearCanvasBackingStore(ctx);
      }
    };
  }, [cancelSelectionDraft, overlayCtxRef, resetGesture]);

  return (
    <div
      className={`${className} cursor-crosshair`}
      onPointerDown={(event) => whileHoldingBuffers(() => handlePointerDown(event))}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => whileHoldingBuffers(() => handlePointerUp(event))}
      onPointerCancel={abortStroke}
      onLostPointerCapture={abortStroke}
      style={{ userSelect: 'none' }}
    />
  );
};
