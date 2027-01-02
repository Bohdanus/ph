import { useEffect, useLayoutEffect, useRef, type PointerEvent } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { getWorkspaceLedger } from '../contexts/open-admission-gate.ts';
import { pageView } from '../contexts/open-physical-scope.ts';
import { retireCanvas } from '../contexts/retire-canvas.ts';
import type { Point, Selection } from '../contexts/general-types.ts';
import { isRetainedPaintToolSource, type Layer } from '../contexts/layer-types.ts';
import { sameLayerExceptPresentation } from '../contexts/layer-presentation.ts';
import { processorPresentationBounds, stageProcessorInputForTool } from '../contexts/presentation-evaluator.ts';
import { hasSelectedPixels, type SelectionMove } from '../tools/moveSelection.ts';
import type { RepositionToolArgs } from '../tools/reposition.ts';
import { toolProcessors } from '../tools/toolProcessors.ts';
import { getActiveSelection, getSelectionProcessorSnapshot, isPointInSelection } from '../util/selection.ts';
import { beginCommandStatus, commandStatusScope, reportCommandRefusal } from './command-status-store.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
  type DocumentGestureReceiptSlot,
} from './document-gesture.ts';
import { useGesturePreview } from './useGesturePreview.ts';
import {
  RASTER_COMMAND_OK,
  type RasterCommandRefusal,
  type RasterCommandRefusalCode,
} from './raster-command-refusal.ts';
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

const busy = () => refusal('commit-refused', 'Wait for the current operation to finish, then try again.');

/** The page held for synchronous pixel work, or `null` when other heavy work, a file or unfreed memory has it. */
const holdPage = () => (pageView().releaseExecuting() ? null : pageView().holdHeavy('Move selected pixels'));

/**
 * Whether the preview or the commit may start. Both run without yielding and take what they need themselves, so the
 * page is given straight back: nothing can come in between.
 */
const pageIsBusy = (): boolean => {
  const release = holdPage();
  release?.();
  return !release;
};

/** Gives back a private surface. A refused reset stays owed, and the page refuses heavy work until it is confirmed. */
const retireOwned = (surface: { width: number; height: number }) => {
  pageView().retire(surface, () => {
    retireCanvas(surface);
    return surface.width === 0 && surface.height === 0;
  });
};

/** Bytes per pixel a look may hold at once: the staged raster, the read surface, its pixels and the selection mask. */
const LOOK_BYTES_PER_PIXEL = 13;

/** Why the selected area has nothing to move, or `null`. It reads pixels, so ask only once a move is certain. */
function pixelRefusal(layer: Layer, base: MoveBase): RasterCommandRefusal | null {
  const release = holdPage();
  if (!release) return busy();
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  const { width, height } = base.layerBounds;
  let grant: ReturnType<NonNullable<ReturnType<typeof getWorkspaceLedger>>['tryReserve']> | undefined;
  let staged: ReturnType<typeof stageProcessorInputForTool> | undefined;
  try {
    grant = getWorkspaceLedger()?.tryReserve(
      Math.ceil(Math.max(width * height, raster.width * raster.height)) * LOOK_BYTES_PER_PIXEL
    );
    if (grant && !grant.ok)
      return refusal('over-pixel-limit', 'There is not enough free memory to move the selected pixels.');
    staged = stageProcessorInputForTool(layer, raster, toolProcessors.reposition, true);
    const found = hasSelectedPixels(
      { raster: staged.backing?.canvas ?? staged.bitmap, size: staged.rasterSize },
      base.selection,
      retireOwned
    );
    return found ? null : refusal('empty-selection', 'The selected area is empty on this layer. Nothing was moved.');
  } catch (error) {
    if (error instanceof RangeError)
      return refusal('over-pixel-limit', 'This layer or selection is too large to move selected pixels.');
    console.error('Unable to read the selected pixels', error);
    return refusal('stage-failed', 'The selected pixels could not be read. Nothing was moved.');
  } finally {
    // This was only a look: nothing staged for it is kept. The layer's own raster, handed over unstaged, is borrowed.
    for (const surface of new Set([staged?.bitmap, staged?.backing?.canvas])) {
      if (surface && surface !== raster) retireOwned(surface as OffscreenCanvas);
    }
    if (grant?.ok) {
      grant.reservation.cancel();
      grant.reservation.drain();
    }
    release();
  }
}

type Drag = {
  pointerId: number;
  receipt: DocumentGestureReceipt | null;
  target: HTMLElement;
  layer: Layer;
  selection: Selection;
  start: Point;
  /** Frozen at press. */
  base: MoveBase;
  delta: Point;
  /** Whether `delta` is what the screen shows. While it is not, the same position is tried again. */
  shown: boolean;
  /** Set once the first real movement has proved there are pixels to move. */
  checked: boolean;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
};

/** Gives back the document-gesture claim this drag took, and no other: it is the one release that a settled drag and a refused press share. */
const releaseClaim = (drag: Drag) => releaseDocumentGesture('layer-transform', drag.pointerId, drag.receipt);

/** What a drag and a key nudge share: the target, the reasons to refuse it, and the one commit. */
function useSelectionMove() {
  const [store] = useStore();
  const { activeLayerId, layers, documentId, documentRevision, branchRevision, historyIndex } = store;
  const layerWriter = useLayers();
  const selection = getActiveSelection(store.selections ?? [], store.activeSelectionId ?? null);
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;

  const statusScope = commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId });
  const report = (reason: RasterCommandRefusal) => reportCommandRefusal(reason, statusScope);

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
  const commit = async (layerId: string, toolArgs: RepositionToolArgs, settle?: (committed: boolean) => void) => {
    const completeStatus = beginCommandStatus(statusScope);
    let committed = false;
    try {
      committed = await layerWriter.updateLayerByTool({ id: layerId, toolArgs });
    } finally {
      settle?.(committed);
    }
    completeStatus(
      committed
        ? RASTER_COMMAND_OK
        : {
            ok: false,
            refusal: refusal('commit-refused', 'The selected pixels could not be moved there. Nothing was changed.'),
          }
    );
  };

  return { store, layerWriter, selection, activeLayer, report, startRefusal, commit };
}

/** Arrow keys with the Move tool and an active selection: the drag's edit at a fixed distance, one entry per press. */
export function useMoveSelectionNudge(): (delta: Point) => void {
  const { store, selection, activeLayer, report, startRefusal, commit } = useSelectionMove();

  return (delta) => {
    if (!selection) return;
    const reason = startRefusal();
    if (reason || !activeLayer) {
      if (reason) report(reason);
      return;
    }
    // A repeat that beats React's render would move the pixels from where they no longer are.
    const current = store.getCurrentState();
    if (current.historyIndex !== store.historyIndex || !current.selections.includes(selection)) return;
    const base = moveBase(activeLayer, selection);
    const refused = pixelRefusal(activeLayer, base) ?? (pageIsBusy() ? busy() : null);
    if (refused) report(refused);
    else void commit(activeLayer.id, moveArgs(base, selection, delta));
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
  const { store, layerWriter, selection, activeLayer, report, startRefusal, commit } = useSelectionMove();
  const { documentId, documentRevision, branchRevision, historyIndex } = store;
  const { cancelLayerPreview, tempUpdateLayer } = layerWriter;
  const dragRef = useRef<Drag | null>(null);
  const gesturePreview = useGesturePreview();

  /** Drop the drag and everything it holds. The preview goes too unless its commit consumed it. */
  const settle = (drag: Drag, keepPreview = false) => {
    if (dragRef.current === drag) dragRef.current = null;
    try {
      if (!keepPreview && gesturePreview.mayDrop(drag.receipt)) cancelLayerPreview(drag.layer.id);
    } finally {
      clearSelectionDragPreview(drag);
      releaseClaim(drag);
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

  /** Bring the drag to `point`. `false` when it was ended instead. */
  const dragTo = (drag: Drag, point: Point): boolean => {
    // A claim taken from this drag ends it here: nothing more is previewed, and nothing will commit.
    if (!holdsDocumentGesture(drag.receipt) || !isCurrent(drag)) {
      settle(drag);
      return false;
    }
    const delta = { x: Math.round(point.x - drag.start.x), y: Math.round(point.y - drag.start.y) };
    if (!Number.isSafeInteger(delta.x) || !Number.isSafeInteger(delta.y)) return true;
    if (delta.x === drag.delta.x && delta.y === drag.delta.y && drag.shown) return true;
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
    const previewed =
      (delta.x !== 0 || delta.y !== 0) &&
      !pageIsBusy() &&
      gesturePreview.write(() =>
        tempUpdateLayer({ id: drag.layer.id, toolArgs: moveArgs(drag.base, drag.selection, delta) })
      ) !== false;
    // What cannot be shown moves neither the pixels nor the ants: both show the untouched layer, never an older position.
    if (!previewed) cancelLayerPreview(drag.layer.id);
    drag.shown = previewed || (delta.x === 0 && delta.y === 0);
    const shown = previewed ? delta : { x: 0, y: 0 };
    publishSelectionDragPreview(
      {
        kind: 'follow',
        selection: {
          ...drag.selection,
          pos: { ...drag.selection.pos, x: drag.selection.pos.x + shown.x, y: drag.selection.pos.y + shown.y },
        },
      },
      drag
    );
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
      const claim: DocumentGestureReceiptSlot = { current: null };
      if (isDocumentGestureOpen() || !claimDocumentGesture('layer-transform', event.pointerId, claim)) return true;

      const drag: Drag = {
        pointerId: event.pointerId,
        receipt: claim.current,
        target: event.currentTarget,
        layer: activeLayer,
        selection,
        start: point,
        base: moveBase(activeLayer, selection),
        delta: { x: 0, y: 0 },
        shown: true,
        checked: false,
        documentId,
        documentRevision,
        branchRevision: branchRevision ?? 0,
        historyIndex,
      };
      dragRef.current = drag;
      gesturePreview.forget();
      if (!isCurrent(drag)) {
        settle(drag);
        return true;
      }
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // A press whose capture is refused never hears its release once the pointer leaves the surface, and would keep the document's
        // gesture until something else ended it, its stale record taking the next press meanwhile: it does not start. It has shown
        // nothing yet, so it gives back only what it took (its record and its claim), and leaves any preview or ants that were already
        // there as they are; the press is still this gesture's, and is consumed.
        if (dragRef.current === drag) dragRef.current = null;
        releaseClaim(drag);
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
      if (pageIsBusy()) {
        settle(drag);
        report(busy());
        return;
      }
      dragRef.current = null;
      await commit(drag.layer.id, moveArgs(drag.base, drag.selection, drag.delta), (committed) =>
        settle(drag, committed)
      );
    },

    cancel: (event: PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (drag?.pointerId === event.pointerId) settle(drag);
    },
  };
}
