import { type PointerEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { clearSelectionDragPreview, publishSelectionDragPreview } from '../../hooks/selection-drag-preview.ts';
import type { Point, Selection } from '../../contexts/general-types.ts';
import {
  createCommittedPolygonSelection,
  getActiveSelection,
  hasSameSelectionGeometry,
  isPointInSelection,
  moveSelectionByDelta,
} from '../../util/selection.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { clearCanvasBackingStore, resetOverlayAlpha } from '../../util/canvas.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
  type DocumentGestureReceiptSlot,
} from '../../hooks/document-gesture.ts';
import { isTemporaryHandActive } from '../../hooks/temporary-hand.ts';
import {
  ELLIPTICAL_SELECTION_SOURCE_TOOL,
  ellipsePointsFromDrag,
  type EllipticalMarqueeDrag,
} from '../../tools/ellipticalSelection.ts';

type EllipticalSelectionToolAreaProps = {
  className?: string;
  canvasCtxRef?: RefObject<CanvasRenderingContext2D | null>;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

/**
 * A running gesture. Both arms carry the pointer id, because this surface takes no
 * capture of its own beyond what `usePointerPosition` sets and a second pointer's move
 * or release would otherwise steer a drag it did not start.
 */
type EllipseDrag =
  | {
      mode: 'create';
      pointerId: number | null;
      receipt: DocumentGestureReceipt | null;
      start: Point;
      end: Point;
      lastPoint: Point;
      constrainToCircle: boolean;
      fromCentre: boolean;
      /** The last computed path, so the commit is the preview rather than a second guess. */
      previewPoints: Point[] | null;
    }
  | {
      mode: 'move';
      pointerId: number | null;
      receipt: DocumentGestureReceipt | null;
      origin: Point;
      baseline: Selection;
    };

/**
 * The live marquee, drawn as a closed path.
 *
 * Hand-rolled rather than a call into `util/selection.ts`'s outline painters, because they draw
 * a white anchor dot on every vertex and a tessellated ellipse has between 16 and 720 of them
 * depending on its radius. This file calls neither of them. The committed border is the ants
 * canvas's business now, and the committed one never had dots to give up: an ellipse commits
 * with the borrowed `sourceTool: 'magic-wand'` (`ellipticalSelection.ts:48`), which is the one
 * source those painters skip. What this paints is the transient picture of the drag, and it is
 * the same dashed closed path a committed marquee shows without the handles.
 */
function drawMarqueePreview(ctx: CanvasRenderingContext2D, points: Point[]): void {
  if (points.length < 2) return;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let index = 1; index < points.length; index++) {
    ctx.lineTo(points[index].x, points[index].y);
  }
  ctx.closePath();
  ctx.strokeStyle = 'rgba(0,123,255,0.95)';
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 4]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

export const EllipticalSelectionToolArea = ({ className, overlayCtxRef }: EllipticalSelectionToolAreaProps) => {
  const [
    { containerRef, selections, totalSize, documentFrame: currentFrame, activeSelectionId, getCurrentState },
    dispatch,
  ] = useStore();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { getToolArgs } = useCurrentTool();
  const { commitSelection } = useSelectionHistory();
  const args = getToolArgs('elliptical-selection');

  const dragRef = useRef<EllipseDrag | null>(null);
  const dispatchRef = useRef(dispatch);
  const getCurrentStateRef = useRef(getCurrentState);
  useLayoutEffect(() => {
    dispatchRef.current = dispatch;
    getCurrentStateRef.current = getCurrentState;
  }, [dispatch, getCurrentState]);
  /** The draft this drag opened: once another gesture holds the document, the only one it may still cancel. */
  const ownDraftRef = useRef<unknown>(undefined);
  const cancelOwnDraft = useCallback(() => {
    if (isDocumentGestureOpen() && getCurrentStateRef.current().selectionDraft !== ownDraftRef.current) return;
    dispatchRef.current({ type: 'CANCEL_SELECTION_DRAFT' });
  }, []);
  const { getLocalCoords, isPointerDownValid, isPointerMoveValid, isPointerUpValid, releasePointer } =
    usePointerPosition({ ref: containerRef, imageSize: totalSize });

  /**
   * Repaint the whole overlay: the live marquee, and nothing else.
   *
   * The committed border is not painted here any more. This tool is in `Main.tsx`'s
   * `SELECTION_INTERACTION_MODES`, so `useSelectionMarchingAnts` owns that border on a canvas of
   * its own, and the static stroke here put two outlines of one selection on screen in two
   * colours on two canvases. The drag that used to arrive as `selectionOverride` goes to the
   * ants too — it is published to them instead of drawn — so the move arm has no representation
   * on this overlay at all.
   */
  const redrawOverlay = useCallback(
    ({ previewPoints }: { previewPoints?: Point[] | null } = {}) => {
      const ctx = overlayCtxRef.current;
      if (!ctx) return;

      clearCanvasBackingStore(ctx);
      // Not optional, and not `drawMarqueePreview`'s to do: the tool overlay is one 2D context
      // for the whole session and the preview painter is `save()`/`restore()`, so it inherits
      // whatever `globalAlpha` the last painting tool left behind. Nothing else in this
      // repository skips the reset before painting an overlay (`useSelectionAnts.ts:137`-`:143`).
      resetOverlayAlpha(ctx);
      if (previewPoints && previewPoints.length > 0) drawMarqueePreview(ctx, previewPoints);
    },
    [overlayCtxRef]
  );

  /** Read and clear in one step, so two routes out of a gesture cannot both commit it. */
  function takeDrag(): EllipseDrag | null {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag) releaseDocumentGesture('elliptical-selection', drag.pointerId, drag.receipt);

    return drag;
  }

  function dragParams(drag: EllipseDrag): EllipticalMarqueeDrag | null {
    if (!args || drag.mode !== 'create') return null;

    return {
      start: drag.start,
      end: drag.end,
      style: args.style,
      fixedRatio: args.fixedRatio,
      fixedWidth: args.fixedWidth,
      fixedHeight: args.fixedHeight,
      constrainToCircle: drag.constrainToCircle,
      fromCentre: drag.fromCentre,
    };
  }

  function updateCreateDrag(drag: Extract<EllipseDrag, { mode: 'create' }>, event: PointerEvent<HTMLDivElement>) {
    const point = getLocalCoords(event);
    if (isTemporaryHandActive()) {
      const dx = point.x - drag.lastPoint.x;
      const dy = point.y - drag.lastPoint.y;
      drag.start = { x: drag.start.x + dx, y: drag.start.y + dy };
    }
    drag.lastPoint = point;
    drag.end = point;
    drag.constrainToCircle = event.shiftKey;
    drag.fromCentre = event.altKey;
    const params = dragParams(drag);
    drag.previewPoints = params ? ellipsePointsFromDrag(params, totalSize) : null;
  }

  /** The grabbed selection where this event puts it, measured from the press: nothing accumulates from move to move. */
  function movedTo(drag: Extract<EllipseDrag, { mode: 'move' }>, event: PointerEvent<HTMLDivElement>): Selection {
    const point = canvasToDocumentPoint(getLocalCoords(event), documentFrame);
    return moveSelectionByDelta(drag.baseline, { x: point.x - drag.origin.x, y: point.y - drag.origin.y });
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !args) return;
    const pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
    const claim: DocumentGestureReceiptSlot = { current: null };
    if (!claimDocumentGesture('elliptical-selection', pointerId, claim)) return;
    const receipt = claim.current;
    if (!isPointerDownValid(event)) {
      releaseDocumentGesture('elliptical-selection', pointerId, receipt);
      return;
    }

    event.preventDefault();

    const start = getLocalCoords(event);
    const documentStart = canvasToDocumentPoint(start, documentFrame);
    const activeSelection = getActiveSelection(selections, activeSelectionId);

    // A press inside the existing selection moves it, as every selection tool in this
    // editor does. It is also the one route that dispatches no draft, because there is
    // nothing being drawn — the same split `RectangularSelectionToolArea:91` makes.
    if (activeSelection && isPointInSelection(documentStart, activeSelection)) {
      dragRef.current = {
        mode: 'move',
        pointerId,
        receipt,
        origin: documentStart,
        baseline: activeSelection,
      };
      redrawOverlay();
      return;
    }

    dragRef.current = {
      mode: 'create',
      pointerId,
      receipt,
      start,
      end: start,
      lastPoint: start,
      constrainToCircle: event.shiftKey,
      fromCentre: event.altKey,
      previewPoints: null,
    };
    dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: ELLIPTICAL_SELECTION_SOURCE_TOOL } });
    ownDraftRef.current = getCurrentState().selectionDraft;
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== (typeof event.pointerId === 'number' ? event.pointerId : null)) return;

    if (!isPointerMoveValid(event)) return;
    // A claim taken from this drag ends it here: nothing more is previewed, and nothing will commit.
    if (!holdsDocumentGesture(drag.receipt)) {
      abortDrag(event);
      return;
    }

    if (drag.mode === 'create') {
      // Read modifiers at each input event so preview and commit use the same live value.
      updateCreateDrag(drag, event);
      // Nothing published, and that is the whole difference between this arm and the move arm
      // below: a NEW ellipse is being drawn rather than a committed one moved, so the committed
      // border behind it is still true and keeps marching under the marquee. That is what
      // Photoshop shows when a new selection is dragged across an existing one, and
      // `selection-drag-preview.ts:19`-`:21` states the same rule for the polygon tools.
      redrawOverlay({ previewPoints: drag.previewPoints });
      return;
    }

    const preview = movedTo(drag, event);
    // The ants canvas is what follows the selection, not this overlay. It owns the committed
    // border and reads this channel every frame, painting `preview` in place of the committed one
    // with the dash offset held, so the ants freeze rather than crawl away from the pointer
    // (`useSelectionAnts.ts:163`-`:191`). Publishing exactly what the overlay used to draw is
    // what keeps one selection to one outline.
    publishSelectionDragPreview({ kind: 'follow', selection: preview }, drag);
    redrawOverlay();
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== (typeof event.pointerId === 'number' ? event.pointerId : null)) return;
    if (!isPointerUpValid(event)) return;
    if (!holdsDocumentGesture(drag.receipt)) {
      abortDrag(event);
      return;
    }

    // Pointer-up can carry the final coordinate even when no pointer-move was delivered there.
    // Recompute before taking the drag so the committed geometry and a final Space translation
    // both include that last position.
    if (drag.mode === 'create') updateCreateDrag(drag, event);
    takeDrag();
    // Unconditional, and here before either arm can return: the create arm never publishes, so
    // the slot may already be empty, and clearing it anyway is what lets the route that did
    // publish be written without asking which arm ran.
    clearSelectionDragPreview(drag);

    if (drag.mode === 'move') {
      // Read from the release, which can be where no move was delivered.
      const moved = movedTo(drag, event);
      // Gated on GEOMETRY, not on the drag having happened: both move builders bump
      // `metadata.movedAtVersion` on every call, so a deep comparison of the dragged
      // selection against its baseline could never report "unchanged", and every
      // `COMMIT_DOCUMENT_EDIT` marks the document dirty and adds an undo step.
      if (!hasSameSelectionGeometry(drag.baseline, moved)) {
        commitSelection(moved, 'move');
      }
      return;
    }

    const points = drag.previewPoints;
    const selection = points
      ? createCommittedPolygonSelection({
          id: uuidv4(),
          points: points.map((point) => canvasToDocumentPoint(point, documentFrame)),
          sourceTool: ELLIPTICAL_SELECTION_SOURCE_TOOL,
        })
      : null;

    if (!selection) {
      dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
      redrawOverlay();
      return;
    }

    // The single commit point for the whole drag. `usePointerPosition` hands over the
    // pointer in its `isPointerUpValid`, the store has been untouched since
    // `START_SELECTION_DRAFT`, and every pointer move in between only wrote the overlay —
    // so this is one undoable edit per completed gesture and never one per move.
    // Refused, and said by the writer. The pointer is gone, so the drag cannot go on: end it as an abort.
    if (commitSelection(selection, 'create') === false) dispatch({ type: 'CANCEL_SELECTION_DRAFT' });
    redrawOverlay();
  };

  const abortDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== (typeof event.pointerId === 'number' ? event.pointerId : null)) return;

    takeDrag();
    // Capture loss may arrive without pointercancel or pointerup to clear the tracked press.
    releasePointer();
    clearSelectionDragPreview(drag);
    // What the repaint still has to do is drop the create arm's marquee. The snap-back an
    // abandoned MOVE gets is not drawn here: the store still shows the un-moved selection, and
    // the ants canvas picks that geometry up again the moment the preview above is gone.
    redrawOverlay();
    if (drag.mode === 'create') cancelOwnDraft();
  };

  useEffect(() => {
    redrawOverlay();
  }, [redrawOverlay]);

  useEffect(() => {
    const ctx = overlayCtxRef.current;

    return () => {
      // An unmount mid-drag is an abort like any other: the running drag is dropped
      // through the same primitive, so a gesture that ends here can never commit.
      const drag = takeDrag();
      if (drag?.mode === 'create') cancelOwnDraft();
      // The route easiest to miss, because nothing about an unmount looks like a gesture. The
      // preview slot is a module-level variable that outlives this mount, so an entry left
      // behind would freeze the ants on a selection that no longer exists for every later tool
      // — `selection-drag-preview.ts`.
      clearSelectionDragPreview(drag);
      if (ctx) {
        clearCanvasBackingStore(ctx);
      }
    };
  }, [cancelOwnDraft, overlayCtxRef]);

  return (
    <div
      className={`${className} cursor-crosshair`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={abortDrag}
      onLostPointerCapture={abortDrag}
      style={{ userSelect: 'none' }}
    />
  );
};
