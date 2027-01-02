// src/components/SidebarRight/LayersTab.tsx
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { getLiveLayer, getSortedLayersArray } from '../../contexts/layer-utils.ts';
import { isLayerBlendMode, LAYER_BLEND_MODES, type Layer, type LayerId } from '../../contexts/layer-types.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { textLayerEditTarget } from '../../contexts/text-layer-edit.ts';
import { sameLayerExceptPresentation } from '../../contexts/layer-presentation.ts';
import { useApp } from '../../hooks/useApp.ts';
import { canConvertBackgroundLayer } from '../../hooks/raster-command-refusal.ts';
import { beginLayerWork } from '../../hooks/layer-work.ts';
import { refuseWhileForegroundHeld } from '../../contexts/foreground-authority.ts';
import { refuseWhileOperationHeld } from '../../hooks/document-gesture.ts';
import { lockDragCursor, unlockDragCursor } from '../../hooks/dragCursorLock.ts';
import { TrashIcon } from '../Icons/TrashIcon.tsx';
import { EyeIcon } from '../Icons/EyeIcon.tsx';
import { DragHandleIcon } from '../Icons/DragHandleIcon.tsx';
import { ICON_TOGGLE_BUTTON_VISIBLE, ICON_TOGGLE_BUTTON_HIDDEN } from '../ToolbarsRight/buttonStyles.ts';
import {
  LOCK_LAYER_ACTION,
  RENAME_LAYER_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  UNLOCK_LAYER_ACTION,
} from '../../util/constants.ts';
import ConfirmDialog from '../ConfirmDialog/ConfirmDialog.tsx';
import LayerThumbnail from './LayerThumbnail.tsx';
import { useLayerPercentGesture } from './useLayerPercentGesture.ts';

type UpdateLayer = ReturnType<typeof useLayers>['updateLayer'];
/**
 * A layer as a row showed it, in one document and replacement revision. `shown` is the rendered object, compared only with
 * later rendered ones, and `accepted` is the object the Store held as the row was drawn, compared only with what it holds
 * later: the Store computes its accepted state apart from the rendered one, so the two need not be one object.
 */
type RowTarget = { documentId: string; documentRevision: number; shown: Layer; accepted: Layer };
/** A name being typed: the row it was opened on and the label that holds the text. */
type RenameDraft = RowTarget & { label: HTMLElement };

const ARRANGE_LAYER_COMMANDS = [
  ['bring-to-front', 'Bring to Front'],
  ['bring-forward', 'Bring Forward'],
  ['send-backward', 'Send Backward'],
  ['send-to-back', 'Send to Back'],
] as const;

export const LAYER_REORDER_LONG_PRESS_MS = 250;

function releaseCapturedPointer(pointerDrag: { captureTarget: HTMLDivElement; pointerId: number }) {
  try {
    pointerDrag.captureTarget.releasePointerCapture(pointerDrag.pointerId);
  } catch {
    // Capture may already be gone after cancellation, focus loss, or unmount.
  }
}

function LayerLockIcon({ locked, className = 'h-4 w-4' }: { locked: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
      <path
        d={locked ? 'M7.5 10V7.8a4.5 4.5 0 0 1 9 0V10' : 'M7.5 10V7.8a4.5 4.5 0 0 1 8-2.8'}
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <rect
        x="5"
        y="10"
        width="14"
        height="11"
        rx="1.8"
        fill={locked ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path d="M12 14v3" stroke={locked ? 'white' : 'currentColor'} strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function LayerProtectionUnavailableButton({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={`${label} (unavailable)`}
      disabled
      title={`${label} is not supported`}
      className="inline-flex h-7 w-7 items-center justify-center rounded text-gray-500 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-400"
    >
      {children}
    </button>
  );
}

function LockTransparentPixelsIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true">
      <path
        fill="currentColor"
        d="M2 2h3v3H2zM8 2h3v3H8zM5 5h3v3H5zM11 5h3v3h-3zM2 8h3v3H2zM8 8h3v3H8zM5 11h3v3H5zM11 11h3v3h-3z"
      />
    </svg>
  );
}

function LockImagePixelsIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" aria-hidden="true">
      <path
        d="m9.5 2 4.5 4.5-6.2 6.2a3.3 3.3 0 0 1-3.1.9L3 15l.3-1.7a3.3 3.3 0 0 1 .9-3.1L9.5 5.2M8.2 3.3l4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LockPositionIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" aria-hidden="true">
      <path
        d="M8 1.5v13m-6.5-6.5h13M8 1.5 5.8 3.7M8 1.5l2.2 2.2M14.5 8l-2.2-2.2M14.5 8l-2.2 2.2M8 14.5l-2.2-2.2M8 14.5l2.2-2.2M1.5 8l2.2-2.2M1.5 8l2.2 2.2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LayerBlendModeSelect({
  layer,
  updateLayer,
  className = '',
}: {
  layer: Layer;
  updateLayer: UpdateLayer;
  className?: string;
}) {
  const supported = isLayerBlendMode(layer.blendMode);

  return (
    <select
      aria-label={`Blend mode for ${layer.name}`}
      value={supported ? layer.blendMode : ''}
      disabled={layer.isBedrock || layer.locked}
      onChange={(event) => {
        if (!layer.isBedrock && !layer.locked && isLayerBlendMode(event.currentTarget.value)) {
          updateLayer(layer.id, { blendMode: event.currentTarget.value }, SET_LAYER_BLEND_MODE_ACTION);
        }
      }}
      className={`min-w-0 rounded border border-gray-300 bg-white px-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-white ${className}`}
    >
      {!supported && (
        <option value="" disabled>
          Unsupported mode
        </option>
      )}
      {LAYER_BLEND_MODES.map(({ value, label }) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
}

export function LayerLockToggle({
  layer,
  updateLayer,
  textEditActive = false,
  compact = false,
  className = '',
}: {
  layer: Layer;
  updateLayer: UpdateLayer;
  textEditActive?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const action = layer.locked ? UNLOCK_LAYER_ACTION : LOCK_LAYER_ACTION;
  const lockDisabled = layer.isBedrock || (!layer.locked && textEditActive);

  return (
    <button
      type="button"
      aria-label={`${layer.locked ? 'Unlock' : 'Lock'} ${layer.name}`}
      aria-pressed={layer.locked}
      disabled={lockDisabled}
      title={
        layer.locked
          ? 'Unlock layer'
          : textEditActive
            ? 'Finish text editing before locking layers'
            : 'Lock all layer properties'
      }
      onClick={(event) => {
        event.stopPropagation();
        if (!lockDisabled) updateLayer(layer.id, { locked: !layer.locked }, action);
      }}
      className={`inline-flex items-center justify-center gap-1 text-gray-700 hover:bg-gray-100 disabled:opacity-40 dark:text-gray-200 dark:hover:bg-gray-700 ${
        compact
          ? 'h-7 w-7 min-h-7 min-w-7 rounded'
          : 'min-h-9 min-w-9 rounded border border-gray-300 dark:border-gray-600'
      } ${className}`}
    >
      <LayerLockIcon locked={layer.locked} />
      <span className="sr-only">{layer.locked ? 'Locked' : 'Unlocked'}</span>
    </button>
  );
}

type LayerOpacityControlProps = {
  layer: Layer;
  updateLayer: ReturnType<typeof useLayers>['updateLayer'];
  textEditActive: boolean;
};

function LayerFillOpacityControl({ layer, updateLayer }: { layer: Layer; updateLayer: UpdateLayer }) {
  const { percent: fillOpacityPercent, inputProps } = useLayerPercentGesture(
    layer,
    layer.fillOpacity ?? 1,
    (fillOpacity) => updateLayer(layer.id, { fillOpacity }, SET_LAYER_FILL_OPACITY_ACTION)
  );

  return (
    <div className="flex items-center gap-1 text-xs text-gray-600 dark:text-white">
      <span>Fill:</span>
      <details className="relative">
        <summary
          data-testid="layer-fill-opacity-summary"
          title="Fill opacity affects layer pixels and preserves layer effects. Layer effects are not supported yet."
          className="list-none cursor-pointer rounded px-2 py-1 text-sm text-gray-800 hover:bg-gray-100 dark:text-white dark:hover:bg-gray-700"
        >
          {fillOpacityPercent}%
        </summary>
        <div className="absolute right-0 top-full z-20 mt-1 flex min-w-48 items-center gap-2 rounded border bg-white p-3 shadow dark:border-gray-600 dark:bg-gray-800">
          <input
            aria-label="Layer fill opacity"
            type="range"
            min="0"
            max="100"
            step="1"
            value={fillOpacityPercent}
            disabled={layer.locked || layer.isBedrock}
            {...inputProps}
            className="min-w-0 flex-1"
          />
          <output aria-live="polite" className="text-gray-800 dark:text-white">
            {fillOpacityPercent}%
          </output>
        </div>
      </details>
    </div>
  );
}

function LayerOpacityControl({ layer, updateLayer, textEditActive }: LayerOpacityControlProps) {
  const { percent: opacityPercent, inputProps } = useLayerPercentGesture(layer, layer.opacity, (opacity) =>
    updateLayer(layer.id, { opacity }, SET_LAYER_OPACITY_ACTION)
  );

  return (
    <div className="flex flex-col gap-1 px-1">
      <div className="flex items-center justify-between gap-2">
        <LayerBlendModeSelect layer={layer} updateLayer={updateLayer} className="min-h-8 flex-1" />
        <div className="flex items-center gap-1">
          <span className="text-xs text-gray-600 dark:text-white">Opacity:</span>
          <details className="relative">
            <summary
              data-testid="layer-opacity-summary"
              className="list-none cursor-pointer rounded px-2 py-1 text-sm text-gray-800 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700"
            >
              {opacityPercent}%
            </summary>
            <div className="absolute right-0 top-full z-20 mt-1 flex min-w-48 items-center gap-2 rounded border bg-white p-3 shadow dark:border-gray-600 dark:bg-gray-800">
              <input
                aria-label="Layer opacity"
                type="range"
                min="0"
                max="100"
                step="1"
                value={opacityPercent}
                disabled={layer.locked || layer.isBedrock}
                {...inputProps}
                className="min-w-0 flex-1"
              />
              <output aria-live="polite" className="text-gray-800 dark:text-white">
                {opacityPercent}%
              </output>
            </div>
          </details>
        </div>
      </div>
      <div className="flex items-center gap-1 text-xs text-gray-600 dark:text-white">
        <span>Lock:</span>
        <div
          role="group"
          aria-label="Layer protection controls"
          className="grid w-[7.5rem] grid-cols-4 items-center justify-items-center"
        >
          <LayerProtectionUnavailableButton label="Lock Transparent Pixels">
            <LockTransparentPixelsIcon />
          </LayerProtectionUnavailableButton>
          <LayerProtectionUnavailableButton label="Lock Image Pixels">
            <LockImagePixelsIcon />
          </LayerProtectionUnavailableButton>
          <LayerProtectionUnavailableButton label="Lock Position">
            <LockPositionIcon />
          </LayerProtectionUnavailableButton>
          <LayerLockToggle
            layer={layer}
            updateLayer={updateLayer}
            textEditActive={textEditActive}
            compact
            className="col-start-4"
          />
        </div>
        <div className="ml-auto">
          <LayerFillOpacityControl layer={layer} updateLayer={updateLayer} />
        </div>
      </div>
    </div>
  );
}

export default function LayersTab() {
  const [
    {
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
      layers,
      activeLayerId,
      documentFrame,
      totalSize,
      previewLayers,
      hasImage,
      getCurrentState,
    },
  ] = useStore();
  const {
    toggleVisibility,
    removeLayer,
    createBlankLayer,
    moveLayerAfter,
    arrangeLayer,
    setActiveLayer,
    updateLayer,
    convertBedrockLayer,
    beginTextLayerEdit,
    commitDirtyTool,
  } = useLayers();
  const { toolArgs, setToolArgs, requestTextEditFocus } = useCurrentTool();
  const textEditActive = toolArgs.toolName === 'text' && Boolean(toolArgs.rect);
  const textEditingLayerId = textEditActive && toolArgs.toolName === 'text' ? (toolArgs.editingLayerId ?? null) : null;
  const { goToTool } = useApp();

  const isMovableLayer = (layerId: LayerId | null): layerId is LayerId => {
    const layer = layerId ? layers[layerId] : null;
    return Boolean(layer && !layer.isBedrock && !layer.locked);
  };

  const [draggedLayerId, setDraggedLayerId] = useState<LayerId | null>(null);
  const [dropTargetId, setDropTargetId] = useState<LayerId | null>(null);
  const [isOverBottom, setIsOverBottom] = useState(false);
  const [isOverTrash, setIsOverTrash] = useState(false);

  const [editingLayerId, setEditingLayerId] = useState<LayerId | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RowTarget | null>(null);
  const layersPanelRef = useRef<HTMLDivElement>(null);
  // A request a render shows to be stale is dropped for good, so that the layer coming back cannot reopen it.
  if (
    pendingDelete &&
    (pendingDelete.documentId !== documentId ||
      pendingDelete.documentRevision !== documentRevision ||
      layers[pendingDelete.shown.id] !== pendingDelete.shown ||
      textEditingLayerId === pendingDelete.shown.id)
  ) {
    setPendingDelete(null);
  }

  const canReorderLayer = (layerId: LayerId | null): layerId is LayerId =>
    isMovableLayer(layerId) && editingLayerId !== layerId;

  // Touch and pen input do not start HTML5 drag events, so keep a separate pointer-capture
  // gesture while leaving the desktop data-transfer path unchanged.
  const pointerDragRef = useRef<{
    pointerId: number;
    layerId: LayerId;
    captureTarget: HTMLDivElement;
    startX: number;
    startY: number;
    canStart: boolean;
    longPressTimer: ReturnType<typeof setTimeout> | null;
    active: boolean;
    targetId: LayerId | null;
    overBottom: boolean;
    overTrash: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const suppressPointerClickRef = useRef(false);
  const LAYER_REORDER_DRAG_THRESHOLD = 3;

  const [animatingLayerId, setAnimatingLayerId] = useState<LayerId | null>(null);
  const [isShrinking, setIsShrinking] = useState(false);
  const [isExpanding, setIsExpanding] = useState(false);

  /** The layer a row stands for, while it is still there in the document the row was rendered from (PEWORK-2154). */
  const liveRowLayer = (id: LayerId) => getLiveLayer(getCurrentState(), documentId, id);

  const selectLayer = (id: LayerId, allowTextEdit = true) => {
    // A stale row is refused before anything is committed for it.
    if (!liveRowLayer(id)) return;
    if (textEditActive && toolArgs.toolName === 'text') {
      if (toolArgs.editingLayerId === id) return;
      // An accepted edit still running, or a file being opened, refuses the choice before the draft is committed or the editor
      // retargeted (PEWORK-1633, PEWORK-1656).
      if (refuseWhileOperationHeld() || refuseWhileForegroundHeld()) return;
      if (commitDirtyTool() === null) return;
    }
    if (setActiveLayer(id) === false) return;
    // Read after the commit and the choice, so the options are those the layer has now, not those it was rendered with.
    const selectedLayer = liveRowLayer(id);
    if (!selectedLayer) return;
    const source = selectedLayer.source;
    if (source?.kind === 'tool' && source.args.toolName === toolArgs.toolName) {
      if (source.args.toolName === 'text') {
        if (!allowTextEdit) return;
        const target = textLayerEditTarget(selectedLayer, documentFrame ?? documentFrameFromSize(totalSize));
        if (target) {
          beginTextLayerEdit(target.layerId);
          setToolArgs(target.args);
          requestTextEditFocus({ kind: 'select-all', layerId: target.layerId });
        }
      } else {
        setToolArgs(source.args);
      }
    }
  };

  const enterTextLayer = (id: LayerId) => {
    const editTarget = () => {
      const layer = liveRowLayer(id);
      return layer ? textLayerEditTarget(layer, documentFrame ?? documentFrameFromSize(totalSize)) : null;
    };
    let target = editTarget();
    if (!target) return;
    if (textEditActive && toolArgs.toolName === 'text') {
      if (toolArgs.editingLayerId === id) {
        requestTextEditFocus({ kind: 'select-all', layerId: target.layerId });
        return;
      }
      if (refuseWhileOperationHeld() || refuseWhileForegroundHeld()) return;
      if (commitDirtyTool() === null) return;
    } else if (toolArgs.toolName !== 'text' && goToTool('text') === false) {
      return;
    }
    // The commit, or the one a tool switch makes, may have rewritten the layer.
    target = editTarget();
    if (!target) return;
    if (setActiveLayer(id) === false) return;
    beginTextLayerEdit(target.layerId);
    setToolArgs(target.args);
    requestTextEditFocus({ kind: 'select-all', layerId: target.layerId });
  };

  const listItemRefs = useRef<Record<LayerId, HTMLLIElement | null>>({});
  const layerNameRefs = useRef<Record<LayerId, HTMLSpanElement | null>>({});
  const focusNameOnEditRef = useRef(false);
  const dragImageRef = useRef<HTMLDivElement>(null);
  const dragImageNameRef = useRef<HTMLSpanElement>(null);

  /**
   * The accepted state behind what the panel shows, taken as it is drawn. `null` when the Store's document or History
   * position is not the drawn one: a write is then accepted and not yet drawn, and it may have changed only pixels, which
   * no comparison of a row with its layer can see.
   */
  const drawnRef = useRef<ReturnType<typeof getCurrentState> | null>(null);
  useLayoutEffect(() => {
    const live = getCurrentState();
    const isDrawn =
      live.documentId === documentId &&
      live.documentRevision === documentRevision &&
      live.branchRevision === branchRevision &&
      live.historyIndex === historyIndex;
    drawnRef.current = isDrawn ? live : null;
  }, [documentId, documentRevision, branchRevision, historyIndex, layers, getCurrentState]);

  /** Who may still submit a typed name. A ref, so that a callback arriving before the next render sees it end. */
  const renameDraftRef = useRef<RenameDraft | null>(null);
  /** Ends the draft `label` holds. A callback from another label, or from an ended draft, ends nothing. */
  const takeRenameDraft = (label: HTMLElement) => {
    const draft = renameDraftRef.current;
    if (draft?.label !== label) return null;
    renameDraftRef.current = null;
    setEditingLayerId(null);
    return draft;
  };
  // A layer replaced or removed under a draft ends it for good, so that neither a late blur nor the layer coming back
  // can bring the typed name back. A republish of the layer's bitmap or canvas alone is not a replacement, and keeps the
  // draft. React leaves the typed text where the name did not change, so it is written back.
  useLayoutEffect(() => {
    const draft = renameDraftRef.current;
    if (!draft) return;
    const { shown, label } = draft;
    if (
      draft.documentId === documentId &&
      draft.documentRevision === documentRevision &&
      sameLayerExceptPresentation(shown, layers[shown.id])
    ) {
      return;
    }
    renameDraftRef.current = null;
    label.textContent = layers[shown.id]?.name ?? shown.name;
    setEditingLayerId(null);
  }, [documentId, documentRevision, layers]);

  // The photo stays on screen while a name is being typed: leaving would drop the draft.
  const isRenaming = editingLayerId !== null && layers[editingLayerId] !== undefined;
  useLayoutEffect(() => (isRenaming ? beginLayerWork(documentId) : undefined), [documentId, isRenaming]);

  useLayoutEffect(() => {
    if (!editingLayerId || !focusNameOnEditRef.current) return;
    focusNameOnEditRef.current = false;
    const name = layerNameRefs.current[editingLayerId];
    if (!name) return;

    name.focus();
    const selection = name.ownerDocument.getSelection();
    if (!selection) return;
    const range = name.ownerDocument.createRange();
    range.selectNodeContents(name);
    selection.removeAllRanges();
    selection.addRange(range);
  }, [editingLayerId]);

  // The shared drag lock, not a direct write to `document.body`. A layer drag that ended while a
  // dock gesture was still running used to remove the grabbing cursor and the selection lock
  // from under it, because this wrote the class itself and knew nothing about the other writer.
  // `lockedRef` makes the effect idempotent: a re-render with the same `draggedLayerId` must not
  // take a second lock it will never release.
  const lockedRef = useRef(false);
  useEffect(() => {
    if (draggedLayerId && !lockedRef.current) {
      lockedRef.current = true;
      lockDragCursor();
    } else if (!draggedLayerId && lockedRef.current) {
      lockedRef.current = false;
      unlockDragCursor();
    }
  }, [draggedLayerId]);

  useEffect(() => {
    return () => {
      const pointerDrag = pointerDragRef.current;
      pointerDragRef.current = null;
      if (pointerDrag) {
        if (pointerDrag.longPressTimer !== null) clearTimeout(pointerDrag.longPressTimer);
        releaseCapturedPointer(pointerDrag);
      }
      suppressClickRef.current = false;
      suppressPointerClickRef.current = false;
      // Unmounting mid-drag happens whenever the dock crosses the label threshold under a live
      // column resize, which unmounts this whole tab.
      if (lockedRef.current) {
        lockedRef.current = false;
        unlockDragCursor();
      }
    };
  }, []);

  useEffect(() => {
    const cancelPointerDrag = () => {
      const pointerDrag = pointerDragRef.current;
      if (!pointerDrag) {
        suppressClickRef.current = false;
        suppressPointerClickRef.current = false;
        return;
      }
      if (pointerDrag.longPressTimer !== null) clearTimeout(pointerDrag.longPressTimer);
      pointerDragRef.current = null;
      releaseCapturedPointer(pointerDrag);
      suppressClickRef.current = false;
      suppressPointerClickRef.current = false;
      setDraggedLayerId(null);
      setDropTargetId(null);
      setIsOverBottom(false);
      setIsOverTrash(false);
    };
    window.addEventListener('blur', cancelPointerDrag);
    document.addEventListener('visibilitychange', cancelPointerDrag);
    return () => {
      window.removeEventListener('blur', cancelPointerDrag);
      document.removeEventListener('visibilitychange', cancelPointerDrag);
    };
  }, []);
  /////

  const sortedLayers = useMemo(() => getSortedLayersArray(layers).reverse(), [layers]);
  const activeLayer = activeLayerId ? layers[activeLayerId] : null;
  const activeLayerIndex = sortedLayers.findIndex((layer) => layer.id === activeLayerId);
  const bedrockIndex = sortedLayers.findIndex((layer) => layer.isBedrock);
  const bottomMovableIndex = bedrockIndex >= 0 ? bedrockIndex - 1 : sortedLayers.length - 1;
  const atTop = activeLayerIndex === 0;
  const atBottom = activeLayerIndex === bottomMovableIndex;
  const layerFrame = documentFrame ?? documentFrameFromSize(totalSize);
  const canCreateLayer = hasImage && layerFrame.width > 0 && layerFrame.height > 0;
  // Keep the affordance in step with `convertBedrockLayer()` so hidden or
  // non-exclusive backing layers never show an action that would be refused. The predicate is
  // shared with the raster commands' refusal text, which points at this control only when it shows.
  const canConvertBackground = canConvertBackgroundLayer(activeLayer);

  function handleConvertBackground(layerId: LayerId) {
    // `createImageBitmap` is the only step that can reject, and it rejects out of
    // an async function, so the refusal is reported rather than left as an
    // unhandled rejection.
    convertBedrockLayer(layerId).catch((error) => {
      console.error('Unable to convert the backing layer into an editable layer', error);
    });
  }

  /** What a delayed move is aimed at: the two rows' layer objects and the order of every layer. */
  const moveAim = (movingId: LayerId, afterId?: LayerId) => [
    liveRowLayer(movingId),
    afterId && liveRowLayer(afterId),
    ...getSortedLayersArray(getCurrentState().layers).map((layer) => layer.id),
  ];

  function animateMove(layerToMoveId: LayerId, layerToPlaceAfterId?: LayerId) {
    if (!isMovableLayer(layerToMoveId)) return;

    // The move runs after the animation, so it is made only if what the drop was aimed at is unchanged by then: the same
    // two layers (a replaced, removed or locked one is another object) in the same order. Otherwise the row comes back.
    // A second drop made before the first has run is refused the same way: the first changes the order.
    const aim = moveAim(layerToMoveId, layerToPlaceAfterId);
    // The photo stays on screen until the move has run.
    const endLayerWork = beginLayerWork(documentId);
    // Start shrinking layerToMove
    setAnimatingLayerId(layerToMoveId);
    setIsShrinking(true);

    setTimeout(() => {
      // Perform actual move
      try {
        const now = moveAim(layerToMoveId, layerToPlaceAfterId);
        if (now.length === aim.length && now.every((part, index) => part === aim[index])) {
          moveLayerAfter(layerToMoveId, layerToPlaceAfterId); // put the layer at the bottom
        }
      } finally {
        endLayerWork();
      }
      setIsShrinking(false);
      setIsExpanding(true);

      setTimeout(() => {
        // Cleanup
        setAnimatingLayerId(null);
        setIsExpanding(false);
      }, 200);
    }, 200);
  }

  /** Whether the Store still holds what a row was drawn from, which it can stop doing before React renders again. */
  const isStillAccepted = ({ documentId: targetDocumentId, documentRevision: revision, accepted }: RowTarget) => {
    const live = getCurrentState();
    return live.documentRevision === revision && getLiveLayer(live, targetDocumentId, accepted.id) === accepted;
  };

  /** What the row of `shown` stands for, or `null` when the Store has moved past what the row was drawn from. */
  const rowTarget = (shown: Layer): RowTarget | null => {
    const drawn = drawnRef.current;
    const accepted = drawn ? getLiveLayer(drawn, documentId, shown.id) : undefined;
    // A write accepted after this render was computed can have been read with it: the row does not show that layer.
    if (!accepted || !sameLayerExceptPresentation(shown, accepted)) return null;
    const target = { documentId, documentRevision, shown, accepted };
    return isStillAccepted(target) ? target : null;
  };

  /**
   * Whether a draft may still be submitted. A name does not depend on the layer's pixels, which can be republished at any
   * time while it is typed, so those alone may differ.
   */
  const canStillRename = ({ documentId: targetDocumentId, documentRevision: revision, accepted }: RowTarget) => {
    const live = getCurrentState();
    return (
      live.documentRevision === revision &&
      sameLayerExceptPresentation(accepted, getLiveLayer(live, targetDocumentId, accepted.id))
    );
  };

  const canRemoveRow = (target: RowTarget) =>
    isStillAccepted(target) && !target.accepted.locked && textEditingLayerId !== target.shown.id;

  function requestLayerRemoval(layerId: LayerId, skipConfirmation = false) {
    const layer = layers[layerId];
    if (!layer) return;
    const target = rowTarget(layer);
    if (!target || !canRemoveRow(target)) return;
    if (skipConfirmation) {
      removeLayer(layerId);
      return;
    }
    setPendingDelete(target);
  }

  function confirmLayerRemoval() {
    const request = pendingDelete;
    setPendingDelete(null);
    if (request && canRemoveRow(request)) removeLayer(request.shown.id);
  }

  function startRename(layer: Layer, label: HTMLElement) {
    // A row older than the accepted layer opens no edit: its name is not the one a submit would replace.
    const target = rowTarget(layer);
    if (!target) return;
    renameDraftRef.current = { ...target, label };
    focusNameOnEditRef.current = true;
    setEditingLayerId(layer.id);
  }

  /**
   * Writes the accepted name back into a label. A rename that was not made, blank or refused by this panel, the writer or
   * the Store, leaves the stored name untouched, so React re-renders with the very same text child and writes nothing: the
   * text the browser left behind would survive and the row would show a name the document does not have. Read live,
   * because an accepted rename has not rendered yet. This must happen before edit mode ends.
   */
  function showAcceptedName(layer: Layer, label: HTMLElement) {
    const stored = liveRowLayer(layer.id)?.name ?? layer.name;
    if (label.textContent !== stored) label.textContent = stored;
  }

  function handleNameBlur(layer: Layer, label: HTMLElement) {
    // The draft ends before the write, so nothing the write sets off can submit it twice.
    const draft = takeRenameDraft(label);
    const trimmed = (label.textContent || '').trim();
    if (draft && trimmed && trimmed !== draft.accepted.name && canStillRename(draft)) {
      updateLayer(draft.accepted.id, { name: trimmed }, RENAME_LAYER_ACTION);
    }
    showAcceptedName(layer, label);
  }

  function clearPointerDrag(event?: React.PointerEvent<HTMLDivElement>) {
    const pointerDrag = pointerDragRef.current;
    if (!pointerDrag) return;
    if (event && event.pointerId !== pointerDrag.pointerId) return;
    if (pointerDrag.longPressTimer !== null) clearTimeout(pointerDrag.longPressTimer);
    pointerDragRef.current = null;
    suppressClickRef.current = false;
    suppressPointerClickRef.current = false;
    releaseCapturedPointer(pointerDrag);
    setDraggedLayerId(null);
    setDropTargetId(null);
    setIsOverBottom(false);
    setIsOverTrash(false);
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>, layerId: LayerId) {
    // A prior drag may end over a non-clickable target, so retire its one-shot click suppression
    // when a new physical gesture begins. The click generated by the completed drag has no new down.
    suppressPointerClickRef.current = false;
    if (event.pointerType === 'mouse' || pointerDragRef.current || !canReorderLayer(layerId)) {
      return;
    }

    const isTouch = event.pointerType === 'touch';
    if (isTouch && event.isPrimary === false) return;
    const startedOnThumbnail =
      event.target instanceof Element && event.target.closest('[data-testid="layer-thumbnail"]') !== null;
    if (isTouch && !startedOnThumbnail) return;
    const startedOnInteractiveControl =
      event.target instanceof Element &&
      event.target.closest('button, [data-testid="layer-name"], [data-testid="layer-thumbnail"]') !== null;
    if (event.pointerType === 'pen' && startedOnInteractiveControl) return;

    const pointerDrag = {
      pointerId: event.pointerId,
      layerId,
      captureTarget: event.currentTarget,
      startX: event.clientX,
      startY: event.clientY,
      canStart: !isTouch,
      longPressTimer: null as ReturnType<typeof setTimeout> | null,
      active: false,
      targetId: null,
      overBottom: false,
      overTrash: false,
    };
    pointerDragRef.current = pointerDrag;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      pointerDragRef.current = null;
      return;
    }

    if (isTouch) {
      try {
        pointerDrag.longPressTimer = setTimeout(() => {
          if (pointerDragRef.current !== pointerDrag) return;
          pointerDrag.canStart = true;
          pointerDrag.longPressTimer = null;
        }, LAYER_REORDER_LONG_PRESS_MS);
      } catch {
        clearPointerDrag(event);
      }
    }
  }

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const pointerDrag = pointerDragRef.current;
    if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;
    if (!canReorderLayer(pointerDrag.layerId)) {
      clearPointerDrag(event);
      return;
    }
    if (!pointerDrag.active) {
      const distance = Math.hypot(event.clientX - pointerDrag.startX, event.clientY - pointerDrag.startY);
      if (distance < LAYER_REORDER_DRAG_THRESHOLD) return;
      if (!pointerDrag.canStart) {
        clearPointerDrag(event);
        return;
      }
      pointerDrag.active = true;
      suppressClickRef.current = true;
      setDraggedLayerId(pointerDrag.layerId);
    }

    const pointed = document.elementFromPoint(event.clientX, event.clientY);
    const target = pointed?.closest<HTMLElement>('[data-testid="layer-row"]');
    const overBottom = Boolean(!target && pointed?.closest<HTMLElement>('[data-testid="layers-bottom-drop-target"]'));
    const overTrash = Boolean(
      textEditingLayerId !== pointerDrag.layerId &&
      pointed?.closest<HTMLElement>('[data-testid="layers-delete-active-button"]')
    );
    const targetId = (target?.dataset.layerId as LayerId | undefined) ?? null;
    const targetIndex = targetId ? sortedLayers.findIndex((layer) => layer.id === targetId) : -1;
    const sourceIsImmediatelyAboveTarget = targetIndex > 0 && sortedLayers[targetIndex - 1]?.id === pointerDrag.layerId;
    pointerDrag.targetId =
      targetId && targetId !== pointerDrag.layerId && !sourceIsImmediatelyAboveTarget && layers[targetId]
        ? targetId
        : null;
    pointerDrag.overBottom = overBottom;
    pointerDrag.overTrash = overTrash;
    setDropTargetId(pointerDrag.targetId);
    setIsOverBottom(overBottom);
    setIsOverTrash(overTrash);
    event.preventDefault();
  }

  function handlePointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const pointerDrag = pointerDragRef.current;
    if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;
    const { active, layerId, targetId, overBottom, overTrash } = pointerDrag;
    clearPointerDrag(event);
    if (active) suppressPointerClickRef.current = true;
    if (active && canReorderLayer(layerId) && overTrash) {
      requestLayerRemoval(layerId, true);
    } else if (active && canReorderLayer(layerId) && (targetId || overBottom)) {
      animateMove(layerId, targetId ?? undefined);
    }
  }

  function handleLostPointerCapture(event: React.PointerEvent<HTMLDivElement>) {
    const pointerDrag = pointerDragRef.current;
    if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;
    clearPointerDrag(event);
  }

  return (
    <div
      ref={layersPanelRef}
      role="group"
      aria-label="Layers panel"
      tabIndex={-1}
      className={`flex flex-col gap-2 h-full ${draggedLayerId ? 'is-dragging' : ''}`}
    >
      {activeLayer && (
        <LayerOpacityControl
          key={`${documentId}/${activeLayer.id}`}
          layer={activeLayer}
          updateLayer={updateLayer}
          textEditActive={textEditActive}
        />
      )}
      {sortedLayers.length === 0 ? (
        <div className="text-sm text-gray-500 dark:text-gray-400">No layers yet.</div>
      ) : (
        <ul
          data-testid="layers-list"
          data-touch-reorder-hold-ms={LAYER_REORDER_LONG_PRESS_MS}
          className="flex flex-col list-none p-0 pt-1 gap-1 overflow-y-auto min-h-0"
        >
          {sortedLayers.map((layer, index) => {
            const isActive = activeLayerId === layer.id;
            const isPickedLayer = draggedLayerId === layer.id;
            const prevLayerId = sortedLayers[index - 1]?.id;
            const isDropTarget =
              isMovableLayer(draggedLayerId) &&
              dropTargetId === layer.id &&
              dropTargetId !== draggedLayerId &&
              prevLayerId !== draggedLayerId;
            const isEditable = editingLayerId === layer.id;
            const canReorder = canReorderLayer(layer.id);
            const isAnimating = animatingLayerId === layer.id;
            const previewLayer = previewLayers?.current[layer.id]?.layer ?? layer;

            return (
              <li
                key={layer.id}
                data-testid="layer-row"
                data-layer-id={layer.id}
                ref={(el) => {
                  listItemRefs.current[layer.id] = el;
                }}
                className={`relative transition-all duration-200 ease-in-out  
                  ${isAnimating && isShrinking ? 'h-0 opacity-0' : 'h-10 opacity-100'} 
                  ${isAnimating && isExpanding ? 'animate-height-increase' : ''}`}
                style={{
                  cursor: layer.isBedrock ? 'default' : 'grab',
                  top: isPickedLayer ? undefined : '-3px',
                  opacity: isPickedLayer ? 0.17 : undefined,
                  transform: isPickedLayer ? 'scale(1, 0.95)' : undefined,
                  marginTop: isPickedLayer ? '-6px' : undefined,
                }}
              >
                {isDropTarget && <div className="relative mb-1 h-2 bg-blue-500 rounded" />}

                <div
                  data-testid="layer-row-content"
                  draggable={canReorder}
                  onDragStart={(e) => {
                    if (!canReorder) {
                      e.preventDefault();
                      return;
                    }

                    setIsOverBottom(false);
                    setIsOverTrash(false);
                    setDraggedLayerId(layer.id);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('application/x-layer-id', layer.id);

                    if (dragImageRef.current && dragImageNameRef.current) {
                      dragImageNameRef.current.textContent = layer.name;
                      e.dataTransfer.setDragImage(dragImageRef.current, 0, 0);
                    }
                  }}
                  onDragEnd={() => {
                    setDraggedLayerId(null);
                    setDropTargetId(null);
                    setIsOverBottom(false);
                    setIsOverTrash(false);
                    suppressClickRef.current = false;
                    suppressPointerClickRef.current = false;
                  }}
                  onDragOver={(e) => {
                    e.stopPropagation();
                    if (!isMovableLayer(draggedLayerId)) return;

                    setDropTargetId(layer.id);
                    setIsOverBottom(false);
                    setIsOverTrash(false);
                    if (!draggedLayerId || !isDropTarget) return; // not allowed

                    e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.stopPropagation();
                    setDraggedLayerId(null);
                    setDropTargetId(null);
                    setIsOverBottom(false);
                    setIsOverTrash(false);
                    suppressClickRef.current = false;
                    suppressPointerClickRef.current = false;

                    if (!isMovableLayer(draggedLayerId) || !isDropTarget) return;

                    e.preventDefault();
                    animateMove(draggedLayerId, layer.id);
                  }}
                  onPointerDown={(event) => handlePointerDown(event, layer.id)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={(event) => {
                    const pointerDrag = pointerDragRef.current;
                    if (!pointerDrag || event.pointerId !== pointerDrag.pointerId) return;
                    clearPointerDrag(event);
                  }}
                  onLostPointerCapture={handleLostPointerCapture}
                  onClick={(event) => {
                    if (suppressClickRef.current || (suppressPointerClickRef.current && event.detail > 0)) {
                      suppressClickRef.current = false;
                      suppressPointerClickRef.current = false;
                      return;
                    }
                    suppressClickRef.current = false;
                    suppressPointerClickRef.current = false;
                    selectLayer(layer.id);
                  }}
                  className={[
                    'flex items-center gap-2 rounded px-2 py-1 select-none',
                    'border border-transparent',
                    'hover:bg-white/70 dark:hover:bg-gray-700/40',
                    isActive ? 'bg-white dark:bg-gray-700/60 border-gray-200 dark:border-gray-600' : 'bg-transparent',
                  ].join(' ')}
                  title="Drag to reorder"
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleVisibility(layer.id);
                    }}
                    className={[
                      'h-6 w-6 grid place-items-center rounded border',
                      layer.visible ? ICON_TOGGLE_BUTTON_VISIBLE : ICON_TOGGLE_BUTTON_HIDDEN,
                    ].join(' ')}
                    aria-label={layer.visible ? 'Hide layer' : 'Show layer'}
                    title={layer.visible ? 'Hide layer' : 'Show layer'}
                  >
                    <EyeIcon open={layer.visible} />
                  </button>

                  <LayerThumbnail
                    layer={previewLayer}
                    touchReorderEnabled={canReorder}
                    onDoubleClick={() => enterTextLayer(layer.id)}
                  />

                  <div className="flex-1 min-w-0" onClick={(e) => isEditable && e.stopPropagation()}>
                    <span
                      ref={(el) => {
                        layerNameRefs.current[layer.id] = el;
                      }}
                      data-testid="layer-name"
                      role={isEditable ? undefined : 'button'}
                      tabIndex={isEditable ? undefined : 0}
                      aria-pressed={isEditable ? undefined : isActive}
                      contentEditable={isEditable}
                      suppressContentEditableWarning
                      onClick={(e: React.MouseEvent<HTMLSpanElement>) => {
                        e.stopPropagation();
                        if (!isEditable) selectLayer(layer.id, false);
                      }}
                      onDoubleClick={(e: React.MouseEvent<HTMLSpanElement>) => {
                        e.stopPropagation();
                        if (!isEditable) startRename(layer, e.currentTarget);
                      }}
                      onBlur={(e) => handleNameBlur(layer, e.currentTarget)}
                      onKeyDown={(e) => {
                        if (!isEditable && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          selectLayer(layer.id, false);
                          return;
                        }
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.currentTarget.blur();
                        } else if (e.key === 'Escape') {
                          if (isEditable) {
                            e.preventDefault();
                            e.stopPropagation();
                          }
                          // Ended first: the blur below must find nothing to submit.
                          takeRenameDraft(e.currentTarget);
                          showAcceptedName(layer, e.currentTarget);
                          e.currentTarget.blur();
                        }
                      }}
                      className={[
                        'text-sm text-gray-800 dark:text-gray-100 truncate outline-none',
                        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500',
                        isEditable ? 'bg-blue-50 dark:bg-blue-900/20' : '',
                      ].join(' ')}
                      style={{
                        background: isEditable ? '#fff' : undefined,
                        outline: isEditable ? '5px solid #fff' : undefined,
                        color: isEditable ? 'black' : undefined,
                        boxShadow: isEditable ? '0 0 0 7px #222' : undefined,
                        cursor: 'text',
                        userSelect: 'text',
                        maxWidth: '111px',
                        textOverflow: 'ellipsis',
                        overflow: 'hidden',
                        whiteSpace: 'nowrap',
                        display: 'inline-block',
                        verticalAlign: 'baseline',
                        lineHeight: 1,
                        marginLeft: '3px',
                      }}
                    >
                      {layer.name}
                    </span>
                  </div>
                  {layer.locked && (
                    <span title="Layer locked" className="text-gray-600 dark:text-gray-300">
                      <LayerLockIcon locked />
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {isOverBottom && draggedLayerId && <div className="relative -top-1 mx-2 h-2 bg-blue-500 rounded" />}
      {canConvertBackground && activeLayer && (
        <button
          type="button"
          data-testid="layers-convert-background-button"
          className="mx-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
          // Adobe's own command label. `Background` is not a model field here —
          // `isBedrock` is the document's backing image — so the control does not
          // claim to be a Background row.
          aria-label="Layer from Background"
          title="Layer from Background"
          onClick={() => handleConvertBackground(activeLayer.id)}
        >
          Layer from Background
        </button>
      )}
      <div
        data-testid="layers-bottom-drop-target"
        className="flex-1 min-h-[20px]"
        onDragOver={(e) => {
          e.stopPropagation();
          if (!isMovableLayer(draggedLayerId)) return;

          e.preventDefault();
          setIsOverBottom(true);
          setIsOverTrash(false);
          setDropTargetId(null);
        }}
        onDrop={(e) => {
          e.stopPropagation();
          setDraggedLayerId(null);
          setDropTargetId(null);
          setIsOverBottom(false);
          setIsOverTrash(false);

          if (!isMovableLayer(draggedLayerId)) return;

          e.preventDefault();
          animateMove(draggedLayerId);
        }}
      />

      <div
        role="toolbar"
        aria-label="Layer actions"
        data-testid="layers-action-bar"
        className="flex shrink-0 items-center justify-center gap-2 border-t border-gray-200 pt-1 dark:border-gray-700"
      >
        <details
          data-testid="layers-arrange-disclosure"
          className="relative"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              event.currentTarget.open = false;
            }
          }}
        >
          <summary
            data-testid="layers-arrange-summary"
            aria-label="Arrange layer"
            className="grid min-h-11 min-w-11 cursor-pointer list-none place-items-center rounded text-gray-600 hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 dark:text-gray-300 dark:hover:bg-gray-700 [&::-webkit-details-marker]:hidden"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" aria-hidden="true">
              <path
                d="M4 6h16M7 12h13m-10 6h10M4 4v4m3 2v4m3 2v4"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </summary>
          <div
            role="group"
            aria-label="Arrange layer commands"
            className="absolute bottom-full left-0 z-20 mb-1 flex min-w-44 flex-col rounded border border-gray-300 bg-white p-1 shadow-lg dark:border-gray-600 dark:bg-gray-800"
          >
            {ARRANGE_LAYER_COMMANDS.map(([command, label]) => {
              const disabled =
                !canReorderLayer(activeLayerId) ||
                textEditingLayerId === activeLayerId ||
                (command === 'bring-to-front' && atTop) ||
                (command === 'bring-forward' && atTop) ||
                ((command === 'send-backward' || command === 'send-to-back') && atBottom);

              return (
                <button
                  key={command}
                  data-testid={`layers-arrange-${command}`}
                  type="button"
                  disabled={disabled}
                  onClick={(event) => {
                    arrangeLayer(command);
                    const details = event.currentTarget.closest('details');
                    if (details) {
                      details.open = false;
                      details.querySelector('summary')?.focus();
                    }
                  }}
                  className="rounded px-3 py-2 text-left text-sm text-gray-800 hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-100 dark:hover:bg-gray-700"
                >
                  {label}
                </button>
              );
            })}
          </div>
        </details>
        <button
          type="button"
          data-testid="layers-new-layer-button"
          aria-label="New Layer"
          title="Create a new layer above the selected layer"
          disabled={!canCreateLayer}
          onClick={() =>
            createBlankLayer(
              {
                color: '#ffffff',
                opacity: 0,
                pos: { x: layerFrame.x, y: layerFrame.y, ...totalSize },
              },
              false,
              activeLayerId ?? undefined
            )
          }
          className="grid min-h-11 min-w-11 place-items-center rounded text-gray-600 hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-gray-700"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" aria-hidden="true">
            <path d="M5 3.75h9l5 5v11.5H5zM14 4v5h5" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
            <path d="M12 12v5m-2.5-2.5h5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          data-testid="layers-delete-active-button"
          aria-label="Delete layer"
          title={
            draggedLayerId
              ? 'Drag a layer here to delete it'
              : activeLayer?.locked
                ? 'Unlock layer before deleting it'
                : textEditingLayerId === activeLayerId && activeLayerId
                  ? 'Finish text editing before deleting this layer'
                  : activeLayer
                    ? `Delete ${activeLayer.name}`
                    : 'Drag a layer here to delete it'
          }
          disabled={
            Object.keys(layers).length === 0 ||
            (!activeLayerId && !draggedLayerId) ||
            (Boolean(activeLayerId) && activeLayer?.locked === true && !draggedLayerId) ||
            (Boolean(activeLayerId) && textEditingLayerId === activeLayerId && !draggedLayerId)
          }
          onClick={(event) => {
            event.stopPropagation();
            if (activeLayerId) requestLayerRemoval(activeLayerId, event.altKey);
          }}
          onDragOver={(event) => {
            if (!isMovableLayer(draggedLayerId) || textEditingLayerId === draggedLayerId) {
              setIsOverTrash(false);
              return;
            }
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setIsOverTrash(true);
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const layerId = draggedLayerId;
            setDraggedLayerId(null);
            setDropTargetId(null);
            setIsOverBottom(false);
            setIsOverTrash(false);
            if (layerId && canReorderLayer(layerId) && textEditingLayerId !== layerId) {
              requestLayerRemoval(layerId, true);
            }
          }}
          className={[
            'grid min-h-11 min-w-11 place-items-center rounded text-gray-600 hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-gray-700',
            isOverTrash ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300' : '',
          ].join(' ')}
        >
          <TrashIcon />
        </button>
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title="Delete Layer?"
          message={`Are you sure you want to delete "${pendingDelete.shown.name}"?`}
          confirmLabel="Delete"
          onConfirm={confirmLayerRemoval}
          onCancel={() => setPendingDelete(null)}
          returnFocusRef={layersPanelRef}
        />
      )}

      {/* Ghost element for custom drag image */}
      <div
        ref={dragImageRef}
        style={{
          position: 'fixed',
          top: '-1000px',
          left: '-1000px',
          pointerEvents: 'none',
          zIndex: -1,
        }}
      >
        <div
          style={{
            width: '120px',
            padding: '6px 10px',
            background: '#f3f4f6',
            border: '1px solid #d1d5db',
            borderRadius: '6px',
            color: '#6b7280',
            fontSize: '12px',
            fontWeight: 500,
            boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)',
            opacity: 0.8,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <DragHandleIcon />
          <span ref={dragImageNameRef} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Dragging...
          </span>
        </div>
      </div>
    </div>
  );
}
