import { useEffect, useLayoutEffect, useRef, type PointerEvent } from 'react';
import { type StoreData, useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import type { Point, Selection } from '../contexts/general-types.ts';
import { isRetainedPaintToolSource, type Layer } from '../contexts/layer-types.ts';
import { sameLayerExceptPresentation } from '../contexts/layer-presentation.ts';
import { processorPresentationBounds, stageProcessorInputForTool } from '../contexts/presentation-evaluator.ts';
import { liftSelectionPixels, type SelectionMove } from '../tools/moveSelection.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { RepositionToolArgs } from '../tools/reposition.ts';
import { toolProcessors } from '../tools/toolProcessors.ts';
import { getActiveSelection, getSelectionProcessorSnapshot, isPointInSelection } from '../util/selection.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from './command-status-store.ts';
import { claimDocumentGesture, isDocumentGestureOpen, releaseDocumentGesture } from './document-gesture.ts';
import type { RasterCommandRefusal, RasterCommandRefusalCode } from './raster-command-refusal.ts';
import { clearSelectionDragPreview, publishSelectionDragPreview } from './selection-drag-preview.ts';

const refusal = (code: RasterCommandRefusalCode, message: string): RasterCommandRefusal => ({ code, message });

/** Why the active layer's selected pixels cannot move, or `null`. Text and shapes are never rasterized to allow it. */
function layerRefusal(layer: Layer | undefined): RasterCommandRefusal | null {
  if (!layer) return refusal('no-layer', 'Select a layer to move its selected pixels.');
  if (layer.isBedrock)
    return refusal(
      'background-layer',
      'The selected pixels of the Background cannot be moved. Select another layer, or deselect.'
    );
  if (layer.locked) return refusal('locked', 'This layer is locked. Unlock it to move its selected pixels.');
  if (!layer.visible) return refusal('hidden-layer', 'This layer is hidden. Show it to move its selected pixels.');
  if (layer.source?.kind === 'tool' && !isRetainedPaintToolSource(layer.source))
    return refusal(
      'not-raster',
      'Text and shape layers have no pixels to move. Select a pixel layer, or deselect to move the whole layer.'
    );
  if (!(layer.tmpCanvas ?? layer.bitmap)) return refusal('no-pixels', 'This layer has no pixels to move.');
  return null;
}

/** Everything about the edit but its distance. */
type MoveBase = Omit<SelectionMove, 'delta' | 'outlineOrigin'>;

function moveBase(layer: Layer, selection: Selection): MoveBase {
  const layerBounds = processorPresentationBounds(layer);
  return {
    selectionId: selection.id,
    selection: getSelectionProcessorSnapshot(selection, layerBounds),
    layerBounds,
  };
}

const moveArgs = (base: MoveBase, selection: Selection, delta: Point): RepositionToolArgs => ({
  toolName: 'reposition',
  selectionMove: {
    ...base,
    delta: { ...delta },
    outlineOrigin: { x: selection.pos.x + delta.x, y: selection.pos.y + delta.y },
  },
});

/** Why the selected area has nothing to move, or `null`. It reads pixels, so ask only once a move is certain. */
function pixelRefusal(layer: Layer, base: MoveBase): RasterCommandRefusal | null {
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  let staged: ReturnType<typeof stageProcessorInputForTool> | undefined;
  try {
    staged = stageProcessorInputForTool(layer, raster, toolProcessors.reposition, true);
    const lift = liftSelectionPixels(
      { raster: staged.backing?.canvas ?? staged.bitmap, size: staged.rasterSize },
      base.selection
    );
    if (!lift) return refusal('empty-selection', 'The selected area is empty on this layer. Nothing was moved.');
    releaseCanvas(lift.moved);
    return null;
  } catch (error) {
    if (error instanceof RangeError)
      return refusal('over-pixel-limit', 'This layer or selection is too large to move selected pixels.');
    console.error('Unable to read the selected pixels', error);
    return refusal('stage-failed', 'The selected pixels could not be read. Nothing was moved.');
  } finally {
    // This was only a look: nothing staged for it is kept. The layer's own raster, handed over unstaged, is borrowed.
    for (const surface of new Set([staged?.bitmap, staged?.backing?.canvas])) {
      if (surface && surface !== raster) releaseCanvas(surface as OffscreenCanvas);
    }
  }
}

type MoveTarget = Pick<StoreData, 'documentId' | 'documentRevision' | 'historyIndex' | 'toolName'> & {
  branchRevision: number;
  layer: Layer;
  selection: Selection;
};

type Drag = MoveTarget & {
  pointerId: number;
  target: HTMLElement;
  start: Point;
  /** Frozen at press. */
  base: MoveBase;
  delta: Point;
  /** Set once the first real movement has proved there are pixels to move. */
  checked: boolean;
};

/** What a drag and a key nudge share: the target, the reasons to refuse it, and the one commit. */
function useSelectionMove() {
  const [store] = useStore();
  const { activeLayerId, layers, documentId, documentRevision, branchRevision, historyIndex } = store;
  const layerWriter = useLayers();
  const selection = getActiveSelection(store.selections ?? [], store.activeSelectionId ?? null);
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;

  const captureTarget = (layer: Layer, selected: Selection): MoveTarget => ({
    layer,
    selection: selected,
    documentId,
    documentRevision,
    branchRevision: branchRevision ?? 0,
    historyIndex,
    toolName: store.toolName,
  });

  // A repeat may beat React's next render. A drag can outlive it. Merely
  // finding the old selection in the list does not mean it is still active.
  const isCurrent = (target: MoveTarget) => {
    const current = store.getCurrentState();
    return (
      current.documentId === target.documentId &&
      current.documentRevision === target.documentRevision &&
      (current.branchRevision ?? 0) === target.branchRevision &&
      current.historyIndex === target.historyIndex &&
      current.toolName === target.toolName &&
      current.activeLayerId === target.layer.id &&
      getActiveSelection(current.selections, current.activeSelectionId) === target.selection &&
      sameLayerExceptPresentation(target.layer, current.layers[target.layer.id])
    );
  };

  const report = (reason: RasterCommandRefusal) =>
    reportCommandRefusal(
      reason,
      commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
    );

  /** Why a move cannot start on the active layer, or `null`. */
  const startRefusal = (): RasterCommandRefusal | null => {
    const foreignPreview = activeLayer && store.previewLayers.current[activeLayer.id]?.toolArgs;
    return (
      layerRefusal(activeLayer) ??
      (foreignPreview && foreignPreview.toolName !== 'reposition'
        ? refusal('pending-preview', 'Apply or cancel the pending edit on this layer first.')
        : null)
    );
  };

  /** Record the move as one history entry, or say why not. `settle` runs in between, whatever happens. */
  const commit = async (target: MoveTarget, toolArgs: RepositionToolArgs, settle?: (committed: boolean) => void) => {
    let committed = false;
    try {
      if (!isCurrent(target)) return;
      committed = await layerWriter.updateLayerByTool({ id: target.layer.id, toolArgs });
    } finally {
      settle?.(committed);
    }
    if (committed) clearCommandStatus();
    else report(refusal('commit-refused', 'The selected pixels could not be moved there. Nothing was changed.'));
  };

  return { store, layerWriter, selection, activeLayer, report, startRefusal, captureTarget, isCurrent, commit };
}

/** Arrow keys with the Move tool and an active selection: the drag's edit at a fixed distance, one entry per press. */
export function useMoveSelectionNudge(): (delta: Point) => void {
  const { selection, activeLayer, report, startRefusal, captureTarget, isCurrent, commit } = useSelectionMove();

  return (delta) => {
    if (!selection) return;
    const reason = startRefusal();
    if (reason || !activeLayer) {
      if (reason) report(reason);
      return;
    }
    const target = captureTarget(activeLayer, selection);
    if (!isCurrent(target)) return;
    const base = moveBase(activeLayer, selection);
    const empty = pixelRefusal(activeLayer, base);
    if (empty) report(empty);
    else void commit(target, moveArgs(base, selection, delta));
  };
}

/**
 * The Move tool pressed inside the active selection: the selected pixels of the ACTIVE layer follow
 * the pointer and the marching ants follow them. A press anywhere else is not this gesture's.
 *
 * Every preview is rendered from the committed layer, never from the previous preview, and nothing
 * reaches the store until release, which records one history entry.
 */
export function useMoveSelectionGesture() {
  const { store, layerWriter, selection, activeLayer, report, startRefusal, captureTarget, isCurrent, commit } =
    useSelectionMove();
  const { documentId, documentRevision } = store;
  const { cancelLayerPreview, tempUpdateLayer } = layerWriter;
  const dragRef = useRef<Drag | null>(null);

  /** Drop the drag and everything it holds. The preview goes too unless its commit consumed it. */
  const settle = (drag: Drag, keepPreview = false) => {
    if (dragRef.current === drag) dragRef.current = null;
    try {
      if (!keepPreview) cancelLayerPreview(drag.layer.id);
    } finally {
      clearSelectionDragPreview();
      releaseDocumentGesture('layer-transform', drag.pointerId);
      try {
        drag.target.releasePointerCapture?.(drag.pointerId);
      } catch {
        // The browser may already have released the pointer.
      }
    }
  };
  const settleRef = useRef(settle);
  useLayoutEffect(() => {
    settleRef.current = settle;
  });

  // A tool switch or a replaced document ends the drag without a pointer event.
  useEffect(
    () => () => {
      if (dragRef.current) settleRef.current(dragRef.current);
    },
    [documentId, documentRevision]
  );

  /** Bring the drag to `point`. `false` when it was ended instead. */
  const dragTo = (drag: Drag, point: Point): boolean => {
    if (!isCurrent(drag)) {
      settle(drag);
      return false;
    }
    const delta = { x: Math.round(point.x - drag.start.x), y: Math.round(point.y - drag.start.y) };
    if (!Number.isSafeInteger(delta.x) || !Number.isSafeInteger(delta.y)) return true;
    if (delta.x === drag.delta.x && delta.y === drag.delta.y) return true;
    if (!drag.checked) {
      const reason = pixelRefusal(drag.layer, drag.base);
      if (reason) {
        settle(drag);
        report(reason);
        return false;
      }
      drag.checked = true;
    }
    drag.delta = delta;
    // Back where it started is the untouched layer, not a zero-distance cut and paste.
    if (delta.x === 0 && delta.y === 0) cancelLayerPreview(drag.layer.id);
    // A distance the layer cannot grow to shows the untouched layer, never an older position.
    else if (
      tempUpdateLayer({ id: drag.layer.id, toolArgs: moveArgs(drag.base, drag.selection, drag.delta) }) === false
    )
      cancelLayerPreview(drag.layer.id);
    publishSelectionDragPreview({
      kind: 'follow',
      selection: {
        ...drag.selection,
        pos: { ...drag.selection.pos, x: drag.selection.pos.x + delta.x, y: drag.selection.pos.y + delta.y },
      },
    });
    return true;
  };

  return {
    /** Whether a press on the selected pixels would be refused for the active layer. */
    isRefused: layerRefusal(activeLayer) !== null,
    isDragging: () => dragRef.current !== null,
    contains: (point: Point) => selection !== null && isPointInSelection(point, selection),

    /** Take a primary press at `point`. `true` when it was inside the selection, refused or not. */
    start: (event: PointerEvent<HTMLElement>, point: Point): boolean => {
      if (!selection || !isPointInSelection(point, selection)) return false;
      const reason = startRefusal();
      if (reason || !activeLayer) {
        if (reason) report(reason);
        return true;
      }
      if (isDocumentGestureOpen() || !claimDocumentGesture('layer-transform', event.pointerId)) return true;

      const drag: Drag = {
        pointerId: event.pointerId,
        target: event.currentTarget,
        ...captureTarget(activeLayer, selection),
        start: point,
        base: moveBase(activeLayer, selection),
        delta: { x: 0, y: 0 },
        checked: false,
      };
      dragRef.current = drag;
      if (!isCurrent(drag)) {
        settle(drag);
        return true;
      }
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Without capture the drag still works while the pointer stays over the surface.
      }
      return true;
    },

    move: (event: PointerEvent<HTMLElement>, point: Point) => {
      const drag = dragRef.current;
      if (drag?.pointerId === event.pointerId) dragTo(drag, point);
    },

    finish: async (event: PointerEvent<HTMLElement>, point: Point) => {
      const drag = dragRef.current;
      // A second button of the same mouse shares the pointer id and does not end the drag.
      if (!drag || drag.pointerId !== event.pointerId || event.button !== 0) return;
      if (!dragTo(drag, point)) return;
      if (drag.delta.x === 0 && drag.delta.y === 0) {
        settle(drag);
        return;
      }
      dragRef.current = null;
      await commit(drag, moveArgs(drag.base, drag.selection, drag.delta), (committed) => settle(drag, committed));
    },

    cancel: (event: PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (drag?.pointerId === event.pointerId) settle(drag);
    },
  };
}
