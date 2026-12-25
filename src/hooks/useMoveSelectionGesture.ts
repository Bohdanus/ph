import { useEffect, useLayoutEffect, useRef, type PointerEvent } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import type { Point, Selection } from '../contexts/general-types.ts';
import { isRetainedPaintToolSource, type Layer } from '../contexts/layer-types.ts';
import { sameLayerExceptPresentation } from '../contexts/layer-presentation.ts';
import { processorPresentationBounds, stageProcessorInputForTool } from '../contexts/presentation-evaluator.ts';
import { liftSelectionPixels, type SelectionMove } from '../tools/moveSelection.ts';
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

type Drag = {
  pointerId: number;
  target: HTMLElement;
  layer: Layer;
  selection: Selection;
  start: Point;
  /** Everything about the edit but its distance, frozen at press. */
  base: Omit<SelectionMove, 'delta' | 'outlineOrigin'>;
  delta: Point;
  /** Set once the first real movement has proved there are pixels to move. */
  checked: boolean;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
};

/**
 * The Move tool pressed inside the active selection: the selected pixels of the ACTIVE layer follow
 * the pointer and the marching ants follow them. A press anywhere else is not this gesture's.
 *
 * Every preview is rendered from the committed layer, never from the previous preview, and nothing
 * reaches the store until release, which records one history entry.
 */
export function useMoveSelectionGesture() {
  const [store] = useStore();
  const { activeLayerId, layers, documentId, documentRevision, branchRevision, historyIndex } = store;
  const { cancelLayerPreview, tempUpdateLayer, updateLayerByTool } = useLayers();
  const dragRef = useRef<Drag | null>(null);

  const selection = getActiveSelection(store.selections ?? [], store.activeSelectionId ?? null);
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;

  const report = (reason: RasterCommandRefusal) =>
    reportCommandRefusal(
      reason,
      commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
    );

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

  const argsFor = (drag: Drag): RepositionToolArgs => ({
    toolName: 'reposition',
    selectionMove: {
      ...drag.base,
      delta: { ...drag.delta },
      outlineOrigin: { x: drag.selection.pos.x + drag.delta.x, y: drag.selection.pos.y + drag.delta.y },
    },
  });

  const isCurrent = (drag: Drag) => {
    const current = store.getCurrentState();
    return (
      current.documentId === drag.documentId &&
      current.documentRevision === drag.documentRevision &&
      (current.branchRevision ?? 0) === drag.branchRevision &&
      current.historyIndex === drag.historyIndex &&
      current.selections.includes(drag.selection) &&
      sameLayerExceptPresentation(drag.layer, current.layers[drag.layer.id])
    );
  };

  /** Whether the drag has pixels to move, asked once, when it first moves. */
  const pixelRefusal = (drag: Drag): RasterCommandRefusal | null => {
    try {
      const staged = stageProcessorInputForTool(
        drag.layer,
        (drag.layer.tmpCanvas ?? drag.layer.bitmap)!,
        toolProcessors.reposition,
        true
      );
      return liftSelectionPixels(
        { raster: staged.backing?.canvas ?? staged.bitmap, size: staged.rasterSize },
        drag.base.selection
      )
        ? null
        : refusal('empty-selection', 'The selected area is empty on this layer. Nothing was moved.');
    } catch (error) {
      if (error instanceof RangeError)
        return refusal('over-pixel-limit', 'This layer or selection is too large to move selected pixels.');
      console.error('Unable to read the selected pixels', error);
      return refusal('stage-failed', 'The selected pixels could not be read. Nothing was moved.');
    }
  };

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
      const reason = pixelRefusal(drag);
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
    else if (tempUpdateLayer({ id: drag.layer.id, toolArgs: argsFor(drag) }) === false)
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
      const foreignPreview = activeLayer && store.previewLayers.current[activeLayer.id]?.toolArgs;
      const reason =
        layerRefusal(activeLayer) ??
        (foreignPreview && foreignPreview.toolName !== 'reposition'
          ? refusal('pending-preview', 'Apply or cancel the pending edit on this layer first.')
          : null);
      if (reason || !activeLayer) {
        if (reason) report(reason);
        return true;
      }
      if (isDocumentGestureOpen() || !claimDocumentGesture('layer-transform', event.pointerId)) return true;

      const layerBounds = processorPresentationBounds(activeLayer);
      const drag: Drag = {
        pointerId: event.pointerId,
        target: event.currentTarget,
        layer: activeLayer,
        selection,
        start: point,
        base: {
          selectionId: selection.id,
          selection: getSelectionProcessorSnapshot(selection, layerBounds),
          layerBounds,
        },
        delta: { x: 0, y: 0 },
        checked: false,
        documentId,
        documentRevision,
        branchRevision: branchRevision ?? 0,
        historyIndex,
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
      let committed = false;
      try {
        committed = await updateLayerByTool({ id: drag.layer.id, toolArgs: argsFor(drag) });
      } finally {
        settle(drag, committed);
      }
      if (committed) clearCommandStatus();
      else report(refusal('commit-refused', 'The selected pixels could not be moved there. Nothing was changed.'));
    },

    cancel: (event: PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (drag?.pointerId === event.pointerId) settle(drag);
    },
  };
}
