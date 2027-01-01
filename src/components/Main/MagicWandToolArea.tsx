import { type PointerEvent, type RefObject, useEffect } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { admitMagicWandClick } from '../../contexts/magic-wand-admission.ts';
import { isPaintedForOtherDocument, paintedDocument } from '../../contexts/painted-document.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import type { Point, Selection } from '../../contexts/general-types.ts';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { useContainScale } from '../../hooks/useContainScale.ts';
import type { MagicWandToolArgs } from '../../tools/magicWand.ts';
import { createMagicWandSelectionFromCanvas } from '../../util/magicWand.ts';
import {
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
  drawSelectionAnchors,
} from '../../util/selection.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { clearCanvasBackingStore } from '../../util/canvas.ts';
import { clearCommandStatus, commandStatusScope, reportAppendRefusal } from '../../hooks/command-status-store.ts';

type MagicWandToolAreaProps = {
  className?: string;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

export const MagicWandToolArea = ({ className, overlayCtxRef }: MagicWandToolAreaProps) => {
  const [
    {
      canvasRef,
      containerRef,
      selections,
      totalSize,
      documentId,
      documentRevision,
      documentFrame: currentFrame,
      renderSelector,
      getCurrentState,
      isReleasingBackings,
    },
    dispatch,
  ] = useStore();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { toolArgs } = useCurrentTool();
  const args = toolArgs as MagicWandToolArgs;
  const { commitSelection } = useSelectionHistory();

  const { getLocalCoords } = usePointerPosition({
    ref: containerRef,
    imageSize: totalSize,
  });
  const containScale = useContainScale(containerRef, totalSize);

  // The tool overlay carries no border of its own: a committed polygon's marching
  // ants are painted on their own canvas, so this only has to keep the anchors of
  // any interactive selection — a lasso committed before the wand was picked — up to
  // date. A wand selection itself has no anchors, so committing one is a clear.
  function redrawOverlay() {
    const ctx = overlayCtxRef.current;
    if (!ctx) return;

    clearCanvasBackingStore(ctx);
    selections.forEach((selection) => drawSelectionAnchors(ctx, selection, documentFrame, containScale.current));
  }

  function isPointInsideImage(point: Point): boolean {
    return point.x >= 0 && point.y >= 0 && point.x < totalSize.width && point.y < totalSize.height;
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || args.toolName !== 'magic-wand') return;
    // The canvas is reused from photo to photo, so one still marked with another document is as stale as a pending one.
    const canvas = canvasRef.current;
    const paint = canvas ? paintedDocument(canvas) : null;
    const isCurrentClick = () => {
      const live = getCurrentState();
      return (
        live.documentId === documentId &&
        live.documentRevision === documentRevision &&
        live.renderSelector.source !== 'pending' &&
        canvasRef.current === canvas &&
        (!canvas || paintedDocument(canvas) === paint) &&
        !isPaintedForOtherDocument(canvas, live.documentId)
      );
    };
    if (renderSelector.source === 'pending' || !isCurrentClick()) return;

    event.preventDefault();

    const seed = getLocalCoords(event);
    if (!isPointInsideImage(seed)) return;

    // Asked before the readback: a refused click allocates nothing and changes nothing. While the Store releases what an
    // accepted transition left it refuses the commit, so nothing is read for it either.
    const admission = admitMagicWandClick(canvas, totalSize, args.contiguous, isReleasingBackings?.() ?? false);
    if (!admission.ok) {
      // Reported for the live state: the footer may not have rendered the edit whose releases are running.
      reportAppendRefusal(admission.refusal, commandStatusScope(getCurrentState()));
      return;
    }
    try {
      if (!isCurrentClick()) return;
      clearCommandStatus();
      selectAt(seed, canvas);
    } finally {
      admission.release();
    }
  };

  function selectAt(seed: Point, canvas: HTMLCanvasElement | null) {
    dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'magic-wand' } });

    let selection: Selection | null;
    try {
      const result = createMagicWandSelectionFromCanvas(canvas, seed, totalSize, {
        smoothing: args.smoothing,
        tolerance: args.tolerance,
        contiguous: args.contiguous,
      });

      if (!result) {
        dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
        redrawOverlay();
        return;
      }

      const metadata = {
        magicWand: {
          boundaryEdgeCount: result.boundaryEdgeCount,
          sampleColor: result.sampleColor,
          seed: { x: Math.floor(seed.x + documentFrame.x), y: Math.floor(seed.y + documentFrame.y) },
          selectedPixelCount: result.selectedPixelCount,
          smoothing: args.smoothing,
          tolerance: args.tolerance,
        },
      };
      selection = result.rasterMask
        ? createCommittedRasterSelection({
            id: uuidv4(),
            metadata,
            rasterMask: result.rasterMask,
            pos: {
              x: result.bounds.x + documentFrame.x,
              y: result.bounds.y + documentFrame.y,
              width: result.bounds.width,
              height: result.bounds.height,
            },
            sourceTool: 'magic-wand',
          })
        : createCommittedPolygonSelectionFromContours({
            id: uuidv4(),
            metadata,
            points: result.points.map((contour) => contour.map((point) => canvasToDocumentPoint(point, documentFrame))),
            sourceTool: 'magic-wand',
          });
    } catch (error) {
      dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
      redrawOverlay();
      console.error('Unable to create Magic Wand selection', error);
      return;
    }

    if (!selection) {
      dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
      redrawOverlay();
      return;
    }

    // The gesture is a single click, so this is both its only pointer handler
    // and its end-of-gesture commit point: there is no drag phase to keep
    // transient, and `START_SELECTION_DRAFT` above is the only earlier dispatch.
    // Routed through the single-writer hook so the drawn selection becomes one
    // undoable document edit instead of living only on a later clear entry.
    try {
      if (commitSelection(selection, 'create') === false) dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
    } catch (error) {
      dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
      redrawOverlay();
      console.error('Unable to commit Magic Wand selection', error);
      return;
    }
    redrawOverlay();
  }

  useEffect(() => {
    const ctx = overlayCtxRef.current;
    if (!ctx) return;

    clearCanvasBackingStore(ctx);
    selections.forEach((selection) => drawSelectionAnchors(ctx, selection, documentFrame, containScale.current));
  }, [documentFrame, overlayCtxRef, selections, containScale]);

  useEffect(() => {
    const ctx = overlayCtxRef.current;

    return () => {
      if (ctx) {
        clearCanvasBackingStore(ctx);
      }
    };
  }, [overlayCtxRef]);

  return (
    <div className={`${className} cursor-crosshair`} onPointerDown={handlePointerDown} style={{ userSelect: 'none' }} />
  );
};
