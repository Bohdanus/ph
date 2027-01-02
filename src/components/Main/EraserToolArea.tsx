import { type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { ERASER_FLOW_DEFAULT, type EraserToolArgs } from '../../tools/eraser.ts';
import { useGesturePreview } from '../../hooks/useGesturePreview.ts';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
} from '../../hooks/document-gesture.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import type { Point } from '../../contexts/general-types.ts';
import { processorPresentationBounds } from '../../contexts/presentation-evaluator.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { readBacking } from '../../contexts/background-layer.ts';
import type { Layer, LayerPreviewRecord } from '../../contexts/layer-types.ts';
import { isEqual } from 'lodash-es';

type EraserToolAreaProps = {
  className?: string;
};

type AcceptedEraserAnchor = {
  point: Point;
  documentId: string;
  documentRevision: number;
  historyIndex: number;
  branchRevision: number;
  layerId: string;
  layer: Layer;
};

type EraserGestureReceipt = {
  generation: number;
  documentId: string;
  documentRevision: number;
  historyIndex: number;
  branchRevision: number;
  claimReceipt: DocumentGestureReceipt;
  layerId: string;
  layer: Layer | undefined;
};

/** Durable target fields survive runtime raster promotion; the history cursor fences raster replacement. */
const sameEraserLayerLineage = (accepted: Layer | undefined, current: Layer | undefined) =>
  Boolean(
    accepted &&
    current &&
    accepted.id === current.id &&
    accepted.isBedrock === current.isBedrock &&
    accepted.lastHistoryId === current.lastHistoryId &&
    isEqual(accepted.pos, current.pos) &&
    isEqual(accepted.operations, current.operations) &&
    accepted.source === current.source
  );

/**
 * The Eraser edits the ACTIVE layer; it never creates one.
 *
 * `DrawToolArea` commits through `createLayerFromTool`, which is right for a painting tool: a new
 * layer is the paint. It is wrong for the eraser, which subtracts alpha from the layer that is
 * already there. A "new layer holding a transparent hole" composites as nothing, so the tool would
 * be selectable, draggable, and visibly dead. `updateLayerByTool` is the ACTIVE-LAYER path, and it
 * is the one that produces exactly one `TOOL_ACTION` per call — which is what makes one history
 * state per stroke (per mouse-up) possible, rather than one per pointer move.
 *
 * The preview goes through `tempUpdateLayer`, the sanctioned live-pixel writer, and NOT through the
 * shared overlay canvas. The overlay starts every frame empty and transparent, and
 * `destination-out` computes `da' = da * (1 - sa)`; with `da = 0` that is `0` for every pixel, so an
 * overlay preview is arithmetically incapable of drawing anything and the stroke only appeared on
 * pointer-up. That shipped, and no assertion on `globalCompositeOperation` could see it.
 * Flow-aware previews reprocess the whole accumulated path against the pre-stroke raster; the
 * per-stroke coverage budget cannot be reconstructed from a prior preview after alpha is lost.
 * Previewing by mutating the layer still makes the preview and commit use the same processor.
 */
export const EraserToolArea = ({ className }: EraserToolAreaProps) => {
  const [store] = useStore();
  const storeRef = useRef(store);
  useLayoutEffect(() => {
    storeRef.current = store;
  }, [store]);
  const { containerRef, layers, activeLayerId, totalSize, selections, activeSelectionId } = store;
  const { documentFrame: currentFrame, documentId, documentRevision } = store;
  const gestureDocument = `${documentId}:${documentRevision}`;
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { updateLayerByTool, tempUpdateLayer, cancelLayerPreview } = useLayers();
  const { toolArgs } = useCurrentTool();

  const args = toolArgs as EraserToolArgs;
  const pointsRef = useRef<Point[]>([]);
  const frameRequested = useRef<number | null>(null);
  /**
   * Where a Shift-clicked straight line would start, set by the last press that carried no Shift.
   *
   * Adobe's gesture is two clicks, not a constrained drag: "place the pointer where you want the
   * line to start, press and hold Shift, and then click where you want the line to end". So the
   * anchor is a press the user has already committed a stroke at, and the Shift-click is a second
   * stroke of its own — which is why it also produces a second undo step, exactly as in Photoshop.
   */
  const anchorRef = useRef<AcceptedEraserAnchor | null>(null);
  const gestureGenerationRef = useRef(0);
  const gestureReceiptRef = useRef<EraserGestureReceipt | null>(null);
  const pendingPreviewReceiptsRef = useRef(
    new Map<number, { layerId: string; record: LayerPreviewRecord; mayDrop: () => boolean }>()
  );
  /**
   * Set while the Shift-click is being handled, so the drag that would otherwise start on the same
   * press, and the release that would otherwise commit its single point, both stand down. A ref
   * rather than the `pointsRef` length because the Shift-click CLEARS `pointsRef` on its way out,
   * and a release that then pushed a point back in would erase the end of the line a second time.
   */
  const lineCommittedRef = useRef(false);
  const selectionSnapshotRef = useRef<EraserToolArgs['selection']>(undefined);
  /**
   * The pointer id this component's own claim was taken with. The cancel handler and the unmount
   * cleanup never see a pointer event, so the id is kept here for every release route to name the
   * claim it is releasing.
   */
  const claimedPointerIdRef = useRef<number | null>(null);
  const claimReceiptRef = useRef<DocumentGestureReceipt | null>(null);
  const gesturePreview = useGesturePreview();
  const previewLayerIdRef = useRef<typeof activeLayerId>(null);
  const previewRecordRef = useRef<LayerPreviewRecord | null>(null);
  const gestureLayerIdRef = useRef<typeof activeLayerId>(null);
  const gestureDocumentRef = useRef('');
  /** The background colour a stroke on the Background paints, fixed at the press; absent elsewhere. */
  const backgroundColorRef = useRef<string | undefined>(undefined);
  const cancelLayerPreviewRef = useRef(cancelLayerPreview);
  useLayoutEffect(() => {
    cancelLayerPreviewRef.current = cancelLayerPreview;
  }, [cancelLayerPreview]);

  const { isPointerDownValid, isPointerMoveValid, isPointerUpValid, getLocalCoords, isMouseDown, releasePointer } =
    usePointerPosition({
      ref: containerRef,
      imageSize: totalSize,
    });

  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;

  // The Background takes the stroke too, but as paint in the background colour: it stays opaque.
  const isEnabled = Boolean(activeLayerId && activeLayer);

  // Brush and Pencil at 0% opacity change no pixel, so they start no gesture and read no raster. Block ignores opacity.
  const erasesNothing =
    args.toolName === 'eraser' && (args.mode === 'brush' || args.mode === 'pencil') && args.alpha === 0;

  /**
   * The processor addresses the PRESENTED LAYER's own raster, whose pixel (0, 0) is the origin of
   * that presentation: `pos` for a layer that presents nothing, its EVALUATED extent for one
   * carrying a transform or a filter, since the processor is handed that presentation rather than
   * the raw layer. So a document point becomes `point - rasterBounds` and a layer at the origin
   * passes through unchanged. The same translation is applied to the preview and to the commit: a
   * preview in canvas space against a commit in layer space would show the stroke at one place and
   * put it somewhere else the moment the pointer came up.
   */
  const rasterBounds = activeLayer ? processorPresentationBounds(activeLayer) : { x: 0, y: 0 };
  const gestureRasterBoundsRef = useRef<{ x: number; y: number } | null>(null);
  const currentRasterBounds = () => gestureRasterBoundsRef.current ?? rasterBounds;

  const gestureReceiptIsCurrent = (receipt: EraserGestureReceipt | null) => {
    if (!receipt || !receipt.layerId || !receipt.layer) return false;
    const current = store.getCurrentState();
    return (
      current.documentId === receipt.documentId &&
      current.documentRevision === receipt.documentRevision &&
      current.historyIndex === receipt.historyIndex &&
      (current.branchRevision ?? 0) === receipt.branchRevision &&
      current.activeLayerId === receipt.layerId &&
      sameEraserLayerLineage(receipt.layer, current.layers[receipt.layerId])
    );
  };

  const toLayerPoints = (points: Point[]): Point[] =>
    points.map((point) => {
      const document = canvasToDocumentPoint(point, documentFrame);
      const bounds = currentRasterBounds();
      return { x: document.x - bounds.x, y: document.y - bounds.y };
    });

  const snapshotSelection = (): EraserToolArgs['selection'] => {
    const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
    if (!activeSelection) return undefined;

    return {
      ...getSelectionProcessorSnapshot(activeSelection, currentRasterBounds()),
    };
  };

  const argsWithSelection = (points: Point[]) => ({
    ...args,
    // Missing means a pre-Flow settings snapshot; apply the current default to this new gesture.
    // Historical commit args are never normalized here and continue through the legacy renderer.
    flow: args.flow ?? ERASER_FLOW_DEFAULT,
    points: toLayerPoints(points),
    ...(backgroundColorRef.current === undefined ? {} : { backgroundPaint: backgroundColorRef.current }),
    ...(selectionSnapshotRef.current ? { selection: selectionSnapshotRef.current } : {}),
  });

  /**
   * One stroke, one write, coalesced into a single animation frame, so a fast drag does not run the
   * flood-and-write pipeline once per pointer event.
   *
   * The ACCUMULATED path is resent every time, not just the newest point: `commit: 'raster'`
   * REPLACES the layer's pixels with the canvas the processor returns, so sending one point would
   * erase one point.
   */
  const flushDrawingFrame = () => {
    frameRequested.current = null;
    if (!isEnabled || pointsRef.current.length === 0) return;
    if (!gestureReceiptIsCurrent(gestureReceiptRef.current)) return;

    const layerId = gestureLayerIdRef.current ?? activeLayerId!;
    const previewed = gesturePreview.write(() =>
      tempUpdateLayer({
        id: layerId,
        toolArgs: argsWithSelection(pointsRef.current),
      })
    );
    if (previewed) previewRecordRef.current = store.previewLayers.current[layerId] ?? null;
  };

  const cancelOwnedPreview = useCallback(
    (layerId: string | null, record: LayerPreviewRecord | null, mayDrop: () => boolean) => {
      if (layerId && record && mayDrop() && storeRef.current.previewLayers.current[layerId] === record) {
        cancelLayerPreviewRef.current(layerId);
      }
    },
    []
  );

  const releaseDocumentClaim = useCallback(() => {
    releaseDocumentGesture('eraser-stroke', claimedPointerIdRef.current, claimReceiptRef.current);
    claimedPointerIdRef.current = null;
    claimReceiptRef.current = null;
  }, []);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'eraser' || erasesNothing) return;
    if (!isPointerDownValid(event)) return;

    // The stroke commits from `handlePointerUp` through `updateLayerByTool`, so the
    // press-to-release window is exactly the window a document-mutating shortcut would
    // corrupt: an undo there replaces `selections` from the SAME history array, so
    // `history.length` never moves and the pending commit's
    // `entries.slice(0, cursor + 1)` truncates the redo tail with no other symptom.
    // Claimed after `isPointerDownValid`, so a refused press claims nothing, and only
    // when the claim succeeded, so a loser never records an id it does not own.
    if (!claimDocumentGesture('eraser-stroke', event.pointerId, claimReceiptRef)) {
      releasePointer();
      return;
    }
    const liveAtPress = store.getCurrentState();
    const targetLayerId = liveAtPress.activeLayerId;
    const targetLayer = targetLayerId ? liveAtPress.layers[targetLayerId] : undefined;
    if (
      liveAtPress.documentId !== documentId ||
      liveAtPress.documentRevision !== documentRevision ||
      targetLayerId !== activeLayerId ||
      (isEnabled && !targetLayer)
    ) {
      releaseDocumentGesture('eraser-stroke', event.pointerId, claimReceiptRef.current);
      claimReceiptRef.current = null;
      releasePointer();
      return;
    }
    // Read only under the claim, so a refused press scans nothing. A layer that cannot be told apart gets no stroke.
    const backing = isEnabled ? readBacking(targetLayer!, liveAtPress.history) : 'ordinary';
    if (backing === 'unknown') {
      releaseDocumentGesture('eraser-stroke', event.pointerId, claimReceiptRef.current);
      claimReceiptRef.current = null;
      releasePointer();
      return;
    }
    const backgroundPaint = backing === 'background' ? liveAtPress.backgroundColor : undefined;
    claimedPointerIdRef.current = event.pointerId;
    gesturePreview.forget();
    gestureLayerIdRef.current = activeLayerId;
    gestureDocumentRef.current = gestureDocument;
    previewLayerIdRef.current = null;
    previewRecordRef.current = null;

    // After the claim, deliberately. A press with no editable layer can still commit nothing, and
    // the release has to run its first statement on every path out of this handler — including
    // this one — or the claim taken above would be held until some unrelated gesture released it.
    if (!isEnabled) return;

    gestureRasterBoundsRef.current = targetLayer ? processorPresentationBounds(targetLayer) : null;
    selectionSnapshotRef.current = snapshotSelection();
    backgroundColorRef.current = backgroundPaint;

    const coords = getLocalCoords(event);
    const claimReceipt = claimReceiptRef.current;
    if (!claimReceipt || !targetLayerId || !targetLayer) return;
    const receipt: EraserGestureReceipt = {
      generation: ++gestureGenerationRef.current,
      documentId: liveAtPress.documentId,
      documentRevision: liveAtPress.documentRevision,
      historyIndex: liveAtPress.historyIndex,
      branchRevision: liveAtPress.branchRevision ?? 0,
      claimReceipt,
      layerId: targetLayerId,
      layer: targetLayer,
    };
    gestureReceiptRef.current = receipt;
    const currentAnchor = anchorRef.current;
    const usableAnchor =
      currentAnchor &&
      currentAnchor.documentId === liveAtPress.documentId &&
      currentAnchor.documentRevision === liveAtPress.documentRevision &&
      currentAnchor.historyIndex === liveAtPress.historyIndex &&
      currentAnchor.branchRevision === (liveAtPress.branchRevision ?? 0) &&
      currentAnchor.layerId === targetLayerId &&
      sameEraserLayerLineage(currentAnchor.layer, targetLayer)
        ? currentAnchor
        : null;
    if (currentAnchor && !usableAnchor) anchorRef.current = null;

    // Shift-clicking an anchor is the END of a straight line, not the start of a drag. The commit
    // happens on the press rather than the release so the line appears under the cursor the
    // instant the user clicks, and so a press that is then abandoned has still committed the
    // stroke Photoshop would have committed.
    if (event.shiftKey && usableAnchor) {
      const line = [usableAnchor.point, coords];
      lineCommittedRef.current = true;
      pointsRef.current = [];
      const commit = updateLayerByTool({ id: targetLayerId, toolArgs: argsWithSelection(line) });
      const committedState = store.getCurrentState();
      const committedLayer = committedState.layers[targetLayerId];
      void commit
        .then((accepted) => {
          if (!accepted || gestureGenerationRef.current !== receipt.generation) return;
          const current = store.getCurrentState();
          if (
            current.documentId !== receipt.documentId ||
            current.documentRevision !== receipt.documentRevision ||
            current.historyIndex !== committedState.historyIndex ||
            (current.branchRevision ?? 0) !== (committedState.branchRevision ?? 0) ||
            current.activeLayerId !== receipt.layerId ||
            !committedLayer ||
            !sameEraserLayerLineage(committedLayer, current.layers[receipt.layerId]) ||
            anchorRef.current !== usableAnchor
          ) {
            return;
          }
          anchorRef.current = null;
        })
        .catch(() => {
          // A refused or throwing line keeps its accepted starting anchor for the next Shift-click.
        });
      return;
    }

    previewLayerIdRef.current = activeLayerId;
    pointsRef.current = [coords];

    // Synchronous, deliberately: this is the only paint a single-point stroke gets, and waiting for
    // a frame would leave a click with no visible mark until the pointer moved again.
    flushDrawingFrame();
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (lineCommittedRef.current) return;
    if (!isMouseDown.current || !isPointerMoveValid(event)) return;
    if (!holdsDocumentGesture(claimReceiptRef.current) || !gestureReceiptIsCurrent(gestureReceiptRef.current)) {
      cancelActiveGesture();
      return;
    }

    pointsRef.current.push(getLocalCoords(event));

    if (frameRequested.current !== null) return;

    frameRequested.current = requestAnimationFrame(() => {
      if (holdsDocumentGesture(claimReceiptRef.current) && gestureReceiptIsCurrent(gestureReceiptRef.current))
        flushDrawingFrame();
      else cancelActiveGesture();
    });
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'eraser') return;
    if (!isPointerUpValid(event)) return;

    // A gesture whose claim was taken from it commits nothing: asked before the release below, which ends the claim.
    if (
      !holdsDocumentGesture(claimReceiptRef.current) ||
      (!lineCommittedRef.current && !gestureReceiptIsCurrent(gestureReceiptRef.current))
    ) {
      cancelActiveGesture();
      return;
    }

    // First, and inside the branch: a release the validator refuses — a foreign pointer — must not
    // hand the document back on the first pointer's behalf, and this runs before every early return
    // in the commit path below, the missing-active-layer one among them.
    releaseDocumentClaim();

    // Cancel AND null, as `useRect` does. Nulling alone would leave `frameRequested`
    // permanently non-null and every later stroke's preview silently dropped; cancelling alone would
    // drop the last preview, because the frame that would have painted the final point is the one
    // being cancelled.
    if (frameRequested.current !== null) {
      cancelAnimationFrame(frameRequested.current);
      flushDrawingFrame();
    }

    // The Shift-click already committed its line on the press. Its release must commit nothing:
    // the `pointsRef` push below would re-add the end point and erase it a second time, under a
    // second history entry.
    if (lineCommittedRef.current) {
      lineCommittedRef.current = false;
      previewLayerIdRef.current = null;
      previewRecordRef.current = null;
      pointsRef.current = [];
      selectionSnapshotRef.current = undefined;
      gestureLayerIdRef.current = null;
      gestureReceiptRef.current = null;
      gestureRasterBoundsRef.current = null;
      return;
    }

    const coords = getLocalCoords(event);
    const lastPoint = pointsRef.current[pointsRef.current.length - 1];
    if (!lastPoint || lastPoint.x !== coords.x || lastPoint.y !== coords.y) {
      pointsRef.current.push(coords);
    }

    // `updateLayerByTool` takes no `pos`: `commit: 'raster'` REPLACES the layer's pixels with the
    // canvas the processor returns, which is the whole layer. Cropping the stroke to its bounding
    // box the way `DrawToolArea` does would therefore shrink the layer out from under the erase,
    // so the points are the layer's own local coordinates and nothing is cropped.
    if (isEnabled && pointsRef.current.length > 0) {
      const receipt = gestureReceiptRef.current;
      const committedPoints = pointsRef.current.map((point) => ({ ...point }));
      if (receipt) {
        const previewLayerId = previewLayerIdRef.current;
        const previewRecord = previewRecordRef.current;
        const mayDrop = gesturePreview.dropper(receipt.claimReceipt);
        if (previewLayerId && previewRecord) {
          pendingPreviewReceiptsRef.current.set(receipt.generation, {
            layerId: previewLayerId,
            record: previewRecord,
            mayDrop,
          });
        }
        let commit: Promise<boolean>;
        try {
          commit = updateLayerByTool({ id: receipt.layerId, toolArgs: argsWithSelection(committedPoints) });
        } catch {
          pendingPreviewReceiptsRef.current.delete(receipt.generation);
          cancelOwnedPreview(previewLayerId, previewRecord, mayDrop);
          commit = Promise.resolve(false);
        }
        const committedState = store.getCurrentState();
        const committedLayer = committedState.layers[receipt.layerId];
        void commit
          .then((accepted) => {
            pendingPreviewReceiptsRef.current.delete(receipt.generation);
            if (!accepted) {
              // Keep cleanup separate from anchor generation: a later Shift gesture may leave the exact old preview in place.
              cancelOwnedPreview(previewLayerId, previewRecord, mayDrop);
              return;
            }
            if (gestureGenerationRef.current !== receipt.generation) return;
            const current = store.getCurrentState();
            if (
              current.documentId !== receipt.documentId ||
              current.documentRevision !== receipt.documentRevision ||
              current.historyIndex !== committedState.historyIndex ||
              (current.branchRevision ?? 0) !== (committedState.branchRevision ?? 0) ||
              current.activeLayerId !== receipt.layerId ||
              !committedLayer ||
              !sameEraserLayerLineage(committedLayer, current.layers[receipt.layerId])
            ) {
              return;
            }
            const candidate = committedPoints[0];
            if (!candidate) return;
            anchorRef.current = {
              point: { ...candidate },
              documentId: receipt.documentId,
              documentRevision: receipt.documentRevision,
              historyIndex: committedState.historyIndex,
              branchRevision: committedState.branchRevision ?? 0,
              layerId: receipt.layerId,
              layer: committedLayer,
            };
          })
          .catch(() => {
            pendingPreviewReceiptsRef.current.delete(receipt.generation);
            cancelOwnedPreview(previewLayerId, previewRecord, mayDrop);
          });
      }
    }

    pointsRef.current = [];
    selectionSnapshotRef.current = undefined;
    previewLayerIdRef.current = null;
    previewRecordRef.current = null;
    gestureLayerIdRef.current = null;
    gestureReceiptRef.current = null;
    gestureRasterBoundsRef.current = null;
  };

  const cancelActiveGesture = useCallback(() => {
    if (claimedPointerIdRef.current === null) return;
    const mayDropPreview = gesturePreview.mayDrop(claimReceiptRef.current);
    releasePointer();
    releaseDocumentClaim();
    if (frameRequested.current !== null) {
      cancelAnimationFrame(frameRequested.current);
      frameRequested.current = null;
    }

    const wasAlreadyCommitted = lineCommittedRef.current;
    lineCommittedRef.current = false;
    if (!wasAlreadyCommitted) {
      const previewLayerId = previewLayerIdRef.current;
      cancelOwnedPreview(previewLayerId, previewRecordRef.current, () => mayDropPreview);
    }

    pointsRef.current = [];
    selectionSnapshotRef.current = undefined;
    previewLayerIdRef.current = null;
    previewRecordRef.current = null;
    gestureLayerIdRef.current = null;
    gestureReceiptRef.current = null;
    gestureRasterBoundsRef.current = null;
  }, [cancelOwnedPreview, releaseDocumentClaim, releasePointer, gesturePreview]);

  useLayoutEffect(() => {
    // Every preview and the eventual raster replacement must address the same
    // active layer of the same document. If a second interaction changes that identity mid-stroke,
    // release the captured stream and roll its preview back before another move
    // or release can target the newly active layer.
    if (
      claimedPointerIdRef.current === null ||
      lineCommittedRef.current ||
      (gestureLayerIdRef.current === activeLayerId && gestureDocumentRef.current === gestureDocument)
    ) {
      return;
    }
    cancelActiveGesture();
  }, [activeLayerId, gestureDocument, cancelActiveGesture]);

  // Opacity reaching 0% during a drag abandons that stroke; raising it again does not bring the press back.
  useLayoutEffect(() => {
    if (erasesNothing && !lineCommittedRef.current) cancelActiveGesture();
  }, [erasesNothing, cancelActiveGesture]);

  // Anchors belong to one document generation, History cursor and active layer lineage. Invalidate
  // pending receipts when the document or active layer changes.
  useLayoutEffect(() => {
    anchorRef.current = null;
    gestureGenerationRef.current += 1;
  }, [activeLayerId, gestureDocument]);

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    // Cancellation belongs to one pointer stream. A foreign pointer must not release the claim,
    // erase the live layer preview, or roll back the last committed Shift-click anchor.
    if (claimedPointerIdRef.current !== event.pointerId) return;
    cancelActiveGesture();
  };

  useEffect(() => {
    const pendingPreviewReceipts = pendingPreviewReceiptsRef.current;
    // An unmount between claim and commit is an abort like any other. Paired with the provider-level
    // `resetDocumentGestures`, this is what bounds a leaked claim to the mount that leaked it.
    return () => {
      const mayDropPreview = gesturePreview.mayDrop(claimReceiptRef.current);
      releaseDocumentClaim();
      selectionSnapshotRef.current = undefined;

      // A frame left pending across an unmount would write to a layer this component no longer
      // owns, so it is cancelled before the preview is rolled back.
      if (frameRequested.current !== null) {
        cancelAnimationFrame(frameRequested.current);
        frameRequested.current = null;
      }
      for (const { layerId, record, mayDrop } of pendingPreviewReceipts.values()) {
        cancelOwnedPreview(layerId, record, mayDrop);
      }
      pendingPreviewReceipts.clear();
      const previewLayerId = previewLayerIdRef.current;
      cancelOwnedPreview(previewLayerId, previewRecordRef.current, () => mayDropPreview);
      previewLayerIdRef.current = null;
      previewRecordRef.current = null;
      pointsRef.current = [];
      lineCommittedRef.current = false;
      gestureLayerIdRef.current = null;
      gestureReceiptRef.current = null;
      gestureRasterBoundsRef.current = null;
    };
  }, [cancelOwnedPreview, gesturePreview, releaseDocumentClaim]);

  return (
    <div
      className={`${className} cursor-draw`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
    />
  );
};
