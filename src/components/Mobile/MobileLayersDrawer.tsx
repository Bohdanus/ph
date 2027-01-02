import React, {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { getLiveLayer, getSortedLayersArray } from '../../contexts/layer-utils.ts';
import { getHistoryItemTitle, useHistory } from '../../contexts/useHistory.ts';
import { refuseWhileForegroundHeld } from '../../contexts/foreground-authority.ts';
import { isDocumentGestureOpen, refuseWhileOperationHeld } from '../../hooks/document-gesture.ts';
import type { Layer, LayerId } from '../../contexts/layer-types.ts';
import { EyeIcon } from '../Icons/EyeIcon.tsx';
import { TrashIcon } from '../Icons/TrashIcon.tsx';
import { RENAME_LAYER_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { useModalA11y } from './useModalA11y.ts';
import { useParkedShell } from '../../contexts/WorkspaceContext.tsx';
import { PARKED_SHELL_NEW_OPEN_REASON } from '../Common/parked-shell-reason.ts';
import { beginLayerWork } from '../../hooks/layer-work.ts';
import { LayerBlendModeSelect, LayerLockToggle } from '../SidebarRight/LayersTab.tsx';
import ConfirmDialog from '../ConfirmDialog/ConfirmDialog.tsx';
import LayerThumbnail from '../SidebarRight/LayerThumbnail.tsx';

export interface MobileLayersDrawerProps {
  isOpen: boolean;
  onClose: () => void;
}

/** One inline rename, from the tap on its control to Enter, Escape, click-away or the layer going away. */
interface RenameSession {
  token: number;
  layerId: LayerId;
  documentId: string;
}

export const MobileLayersDrawer: React.FC<MobileLayersDrawerProps> = ({ isOpen, onClose }) => {
  const [
    {
      layers,
      activeLayerId,
      history,
      historyIndex,
      totalSize,
      documentFrame,
      documentId,
      documentRevision,
      getCurrentState,
    },
  ] = useStore();
  const {
    createBlankLayer,
    toggleVisibility,
    removeLayer,
    moveLayerAfter,
    setActiveLayer,
    updateLayer,
    commitDirtyTool,
  } = useLayers();
  const { toolArgs } = useCurrentTool();
  const parkedShell = useParkedShell();
  const textEditActive = toolArgs.toolName === 'text' && Boolean(toolArgs.rect);
  const textEditingLayerId = textEditActive && toolArgs.toolName === 'text' ? (toolArgs.editingLayerId ?? null) : null;
  const { resetHistoryTo, toggleDisabled, historyPanelProjection: storedProjection } = useHistory();
  const historyPanelProjection = storedProjection ?? {
    source: 'legacy' as const,
    rows: history.map((item, originalIndex) => ({
      item,
      originalIndex,
      title: getHistoryItemTitle(item),
      isActive: originalIndex <= historyIndex,
      isCurrent: originalIndex === historyIndex,
    })),
  };

  const [activeTab, setActiveTab] = useState<'layers' | 'history'>('layers');
  const [renameSession, setRenameSession] = useState<RenameSession | null>(null);
  const [editingName, setEditingName] = useState('');
  const editingLayerId = renameSession?.layerId ?? null;
  /**
   * Sessions are numbered, and a session that has ended, or been replaced, can never act again: the blur a browser fires when the
   * focused input is removed (Chrome does), a handler of an earlier rename of the same layer, or a late event after a document
   * switch all carry an older number. Settled before anything else runs, so nothing that follows can write a cancelled draft or
   * write a finished one twice.
   */
  const renameCounterRef = useRef(0);
  const settledRenameRef = useRef(0);
  /** The newest session a committed render has shown: only those can have ended without a handler, so only those are sealed. */
  const shownRenameRef = useRef(0);
  /** Where focus goes once a cancelled rename's input is gone: the same layer's rename control, if it is still there. */
  const focusAfterCancelRef = useRef<{ layerId: LayerId; documentId: string } | null>(null);
  const renameTriggersRef = useRef<Map<LayerId, HTMLButtonElement> | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: LayerId; layer: Layer } | null>(null);
  const pendingDeleteLayer =
    pendingDelete && layers[pendingDelete.id] === pendingDelete.layer ? pendingDelete.layer : null;
  const isDrawerModalOpen = isOpen && pendingDeleteLayer === null;
  const [opacityDraftState, setOpacityDraftState] = useState<{
    isOpen: boolean;
    layers: typeof layers;
    draft: { layerId: LayerId; percent: number; layer: Layer } | null;
  }>(() => ({ isOpen, layers, draft: null }));
  if (opacityDraftState.isOpen !== isOpen || opacityDraftState.layers !== layers) {
    const draft = opacityDraftState.draft;
    const draftLayerChanged = draft && opacityDraftState.layers[draft.layerId] !== layers[draft.layerId];
    setOpacityDraftState({
      isOpen,
      layers,
      draft: !isOpen || draftLayerChanged ? null : draft,
    });
  }
  const draftOpacity = opacityDraftState.draft;
  const setDraftOpacity = (draft: typeof draftOpacity) => {
    setOpacityDraftState((current) => ({ ...current, draft }));
  };
  const opacityPointerOwnerRef = useRef<{ pointerId: number; layerId: LayerId; layer: Layer } | null>(null);
  const opacityInputPointerIdRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (isOpen) return;
    opacityPointerOwnerRef.current = null;
    opacityInputPointerIdRef.current = null;
  }, [isOpen]);

  useLayoutEffect(() => {
    const owner = opacityPointerOwnerRef.current;
    if (!owner || layers[owner.layerId] === owner.layer) return;
    opacityPointerOwnerRef.current = null;
    opacityInputPointerIdRef.current = null;
  }, [layers]);

  // The photo stays on screen while a name is being typed: leaving would drop the draft.
  // A removed layer takes its unfinished name edit with it, so an undo cannot bring back an edit with nothing focused.
  // The same goes for a document that was replaced under it (layer ids can repeat across documents).
  if (
    renameSession !== null &&
    (layers[renameSession.layerId] === undefined || renameSession.documentId !== documentId)
  ) {
    setRenameSession(null);
  }
  const isRenaming = isOpen && editingLayerId !== null && layers[editingLayerId] !== undefined;
  useLayoutEffect(() => (isRenaming ? beginLayerWork(documentId) : undefined), [documentId, isRenaming]);
  useEffect(() => {
    // With no rename open, every session a render has shown is over, whichever way it ended (a layer removed or a document replaced
    // under it has no handler to say so). Not the counter: a rename that has just begun but not yet rendered is not over, and an
    // effect still queued from an earlier render must not seal it.
    if (renameSession !== null) shownRenameRef.current = renameSession.token;
    else settledRenameRef.current = Math.max(settledRenameRef.current, shownRenameRef.current);
    const pending = focusAfterCancelRef.current;
    if (renameSession !== null || pending === null) return;
    focusAfterCancelRef.current = null;
    const trigger = renameTriggersRef.current?.get(pending.layerId);
    if (pending.documentId === documentId && layers[pending.layerId] !== undefined && trigger?.isConnected)
      trigger.focus();
  });

  useModalA11y(isDrawerModalOpen, onClose, panelRef);

  // Index 0 is the TOP layer: `getSortedLayersArray` is ascending, and the drawer
  // shows the stack the way Photoshop does.
  const sortedLayers = useMemo(() => getSortedLayersArray(layers).reverse(), [layers]);
  const bedrockIndex = sortedLayers.findIndex((layer) => layer.isBedrock);
  const bottomMovableIndex = bedrockIndex >= 0 ? bedrockIndex - 1 : sortedLayers.length - 1;
  const sortedHistory = useMemo(() => [...historyPanelProjection.rows].reverse(), [historyPanelProjection.rows]);

  if (!isOpen && pendingDeleteLayer === null) return null;

  const requestLayerRemoval = (layerId: LayerId) => {
    const layer = layers[layerId];
    if (!layer || layer.locked || textEditingLayerId === layerId) return;
    setPendingDelete({ id: layerId, layer });
  };

  const confirmLayerRemoval = () => {
    const request = pendingDelete;
    setPendingDelete(null);
    if (request && layers[request.id] === request.layer && !request.layer.locked && textEditingLayerId !== request.id) {
      removeLayer(request.id);
    }
  };

  const beginRename = (layer: Layer) => {
    const token = ++renameCounterRef.current;
    focusAfterCancelRef.current = null;
    setRenameSession({ token, layerId: layer.id, documentId });
    setEditingName(layer.name);
  };

  /**
   * Ends `session` once: committing writes the trimmed name, cancelling writes nothing. A session that has ended does nothing, and
   * neither does one that a newer rename has replaced: the counter moves the moment a rename begins, before any render shows it, so
   * a handler of the earlier input that still runs after that (its late blur, a late key) can neither write its draft nor cancel,
   * nor move focus away from, the rename now open. A click-away of the rename that IS the newest still commits.
   * A handler runs on its own render's closure, so a document replaced meanwhile is not visible here: the write itself is refused
   * by `updateLayer`, which is bound to the document and revision it was created for.
   */
  const settleRename = (session: RenameSession, outcome: 'commit' | 'cancel') => {
    if (session.token !== renameCounterRef.current || settledRenameRef.current >= session.token) return;
    settledRenameRef.current = session.token;
    if (outcome === 'commit') {
      const trimmed = editingName.trim();
      if (trimmed && trimmed !== layers[session.layerId]?.name) {
        updateLayer(session.layerId, { name: trimmed }, RENAME_LAYER_ACTION);
      }
    } else {
      focusAfterCancelRef.current = { layerId: session.layerId, documentId: session.documentId };
    }
    setRenameSession((current) => (current?.token === session.token ? null : current));
  };

  const finishOpacityGesture = (layer: Layer) => {
    const percent = draftOpacity?.layerId === layer.id && draftOpacity.layer === layer ? draftOpacity.percent : null;
    setDraftOpacity(null);
    if (layer.locked || layer.isBedrock || percent === null) return;
    const opacity = percent / 100;
    if (layer.opacity !== opacity) {
      updateLayer(layer.id, { opacity }, SET_LAYER_OPACITY_ACTION);
    }
  };

  const beginOpacityPointerGesture = (event: ReactPointerEvent<HTMLInputElement>, layer: Layer) => {
    event.stopPropagation();
    const owner = opacityPointerOwnerRef.current;
    if (owner && (owner.pointerId !== event.pointerId || owner.layerId !== layer.id || owner.layer !== layer)) {
      // A change event on a native range input carries no pointerId. Clear the
      // input source until the owner moves again so a competing pointer cannot
      // overwrite the owner's draft through that unlabelled event.
      opacityInputPointerIdRef.current = null;
      event.preventDefault();
      return;
    }
    // A repeated down from the existing owner must not recapture or discard its draft.
    if (owner) return;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // No owner was installed: the browser must not start a range edit for this press.
      // In particular, retain any keyboard draft so its own keyup/blur can finish it.
      event.preventDefault();
      return;
    }
    opacityPointerOwnerRef.current = { pointerId: event.pointerId, layerId: layer.id, layer };
    opacityInputPointerIdRef.current = event.pointerId;
  };

  const trackOpacityPointerInput = (event: ReactPointerEvent<HTMLInputElement>, layer: Layer) => {
    const owner = opacityPointerOwnerRef.current;
    if (!owner) return;
    opacityInputPointerIdRef.current =
      owner.pointerId === event.pointerId && owner.layerId === layer.id && owner.layer === layer
        ? event.pointerId
        : null;
  };

  const finishOpacityPointerGesture = (event: ReactPointerEvent<HTMLInputElement>, layer: Layer) => {
    const owner = opacityPointerOwnerRef.current;
    if (!owner || owner.pointerId !== event.pointerId || owner.layerId !== layer.id || owner.layer !== layer) return;
    opacityPointerOwnerRef.current = null;
    opacityInputPointerIdRef.current = null;
    finishOpacityGesture(layer);
  };

  const cancelOpacityPointerGesture = (event: ReactPointerEvent<HTMLInputElement>, layer: Layer) => {
    const owner = opacityPointerOwnerRef.current;
    if (!owner || owner.pointerId !== event.pointerId || owner.layerId !== layer.id || owner.layer !== layer) return;
    opacityPointerOwnerRef.current = null;
    opacityInputPointerIdRef.current = null;
    setDraftOpacity(null);
  };

  const finishKeyboardOpacityGesture = (layer: Layer) => {
    if (opacityPointerOwnerRef.current !== null) return;
    finishOpacityGesture(layer);
  };

  const finishBlurOpacityGesture = (layer: Layer) => {
    // Blur cannot identify which pointer caused it, so it cannot finish an active
    // pointer-owned edit. The owning pointer's up/cancel remains authoritative.
    if (opacityPointerOwnerRef.current !== null) return;
    finishOpacityGesture(layer);
  };

  const selectLayer = (id: LayerId) => {
    // A row can outlive its layer or its document until React renders again: nothing is committed for it (PEWORK-2154).
    if (!getLiveLayer(getCurrentState(), documentId, id)) return;
    if (textEditActive && toolArgs.toolName === 'text') {
      if (toolArgs.editingLayerId === id || activeLayerId === id) return;
      // An accepted edit still running, or a file being opened, refuses the choice before the draft is committed
      // (PEWORK-1633, PEWORK-1656).
      if (refuseWhileOperationHeld() || refuseWhileForegroundHeld()) return;
      if (commitDirtyTool() === null) return;
    }
    setActiveLayer(id);
  };

  /**
   * `moveLayerAfter(id, target)` places the moved layer immediately ABOVE
   * `target` in ascending `order` (`reorderLayers` sets `order = target.order + 1`
   * after shifting everything above it up by two), and an `undefined` target means
   * "the very bottom" (`order = minOrder - 1`) — see `layer-utils.ts:238`.
   *
   * With index 0 at the top, "up" is therefore anchored on the row *above*
   * (`index - 1`). "Down" is not the mirror: the layer we are moving must end up
   * one row *below* the next one, which means landing on top of the row *two*
   * places down (`index + 2`). The old code used `index - 2` and `index + 1`,
   * which skipped a position in both directions, resolved to `undefined` for the
   * second row's "move up" (silently burying that layer at the bottom), and made
   * the top row's "move down" a no-op.
   */
  const handleMoveUp = (index: number) => {
    if (index <= 0 || index >= sortedLayers.length) return;
    const layerToMove = sortedLayers[index];
    if (!layerToMove || layerToMove.isBedrock || layerToMove.locked) return;
    const prevTarget = sortedLayers[index - 1];
    if (!prevTarget) return;
    moveLayerAfter(layerToMove.id, prevTarget.id);
  };

  const handleMoveDown = (index: number) => {
    // A bottom bedrock blocks the bottom-most editable row. Without bedrock,
    // moving the second-to-last row to the bottom is exactly one position down,
    // so its missing two-rows-down anchor intentionally means the stack bottom.
    if (index < 0 || index >= bottomMovableIndex) return;
    const layerToMove = sortedLayers[index];
    if (!layerToMove || layerToMove.isBedrock || layerToMove.locked) return;
    const targetLayer = sortedLayers[index + 2];
    moveLayerAfter(layerToMove.id, targetLayer?.id);
  };

  // The history tab's three entry points — a tap on a step, Enter or Space on that
  // step's own control, and the step's eye toggle — all reach `APPLY_HISTORY_REPLAY`
  // through `useHistory`, which is the dispatch the keyboard refuses while a pointer
  // gesture owns the document (`useKeyboardEvents.tsx:134`) and the Undo/Redo
  // buttons now refuse for the same reason (`HistoryControls.tsx`,
  // `MobileHeader.tsx`). The drawer's own tab had no gate on any of them.
  //
  // Inside a gesture's window the replay is destructive. `resetHistoryTo`
  // replays `selections` from the SAME `history` array, so `history.length` never
  // moves and the pending commit's `entries.slice(0, cursor + 1)` truncates the
  // redo tail with no other symptom. `toggleDisabled` is worse in the same window
  // rather than equal: it writes the disabled flag onto entries the pending commit
  // is about to append past.
  //
  // On a touch screen this drawer is the most exposed place in the app: a second
  // finger tapping a history row, or the eye, mid-drag is a two-line repro, and the
  // drawer is reachable with a second finger because it is not pointer-captured.
  //
  // The refusal is at the input layer, not in the writer: no dispatch, so nothing
  // appends, so nothing truncates. `disabled` is not a substitute here either — it
  // is read at render time and the gesture slot raises no re-render, so it cannot
  // see a claim made after the last render, and a row disabled by a mid-gesture
  // render would stay disabled after the release.
  const handleRewind = (historyId: string) => {
    if (isDocumentGestureOpen()) return;
    resetHistoryTo({ historyId, documentId, documentRevision });
  };

  // `stopPropagation` runs first and unconditionally, so a refused eye click reaches
  // nothing else in the row: the title is a sibling control rather than an ancestor, and
  // the gate cases assert that a refused toggle neither enables nor rewinds.
  const handleToggleDisabled = (event: React.MouseEvent, itemId: string) => {
    event.stopPropagation();
    if (isDocumentGestureOpen()) return;
    toggleDisabled(itemId);
  };

  const drawer = isOpen ? (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end select-none"
      role="dialog"
      aria-modal={pendingDeleteLayer === null ? 'true' : undefined}
      aria-hidden={pendingDeleteLayer !== null ? true : undefined}
      aria-label="Layers & History Drawer"
      data-testid="mobile-layers-drawer"
    >
      <div className="fixed inset-0 bg-black/50 transition-opacity" onClick={onClose} aria-hidden="true" />

      <div
        ref={panelRef}
        tabIndex={-1}
        id="mobile-layers-panel"
        className="safe-area-bottom relative z-10 w-full max-h-[80vh] flex flex-col rounded-t-2xl bg-white dark:bg-gray-900 shadow-2xl border-t border-gray-200 dark:border-gray-800 outline-none"
      >
        <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-gray-200 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('layers')}
              aria-pressed={activeTab === 'layers'}
              data-testid="mobile-tab-layers"
              className={`min-h-11 min-w-11 rounded-lg px-3 text-sm font-semibold transition-colors ${
                activeTab === 'layers'
                  ? 'bg-blue-600 text-white'
                  : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800'
              }`}
            >
              Layers ({sortedLayers.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              aria-pressed={activeTab === 'history'}
              data-testid="mobile-tab-history"
              className={`min-h-11 min-w-11 rounded-lg px-3 text-sm font-semibold transition-colors ${
                activeTab === 'history'
                  ? 'bg-blue-600 text-white'
                  : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800'
              }`}
            >
              History ({history.length})
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close layers drawer"
            className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white"
          >
            ✕
          </button>
        </div>

        {activeTab === 'layers' && (
          <div className="flex flex-col flex-1 overflow-hidden">
            {parkedShell && (
              <p className="px-4 py-2 text-xs text-gray-600 dark:text-gray-400" id="mobile-layers-parked-reason">
                {PARKED_SHELL_NEW_OPEN_REASON}
              </p>
            )}
            <div className="flex items-center justify-between px-4 py-2 bg-gray-50 dark:bg-gray-800/60 border-b border-gray-200 dark:border-gray-800">
              <button
                type="button"
                disabled={parkedShell}
                aria-describedby={parkedShell ? 'mobile-layers-parked-reason' : undefined}
                onClick={() =>
                  createBlankLayer(
                    {
                      color: '#ffffff',
                      opacity: 0,
                      pos: { x: documentFrame.x, y: documentFrame.y, ...totalSize },
                    },
                    false,
                    activeLayerId ?? undefined
                  )
                }
                data-testid="mobile-add-layer-button"
                className="flex min-h-11 min-w-11 items-center gap-1.5 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm disabled:opacity-40 disabled:pointer-events-none"
              >
                <span aria-hidden="true">+</span>
                <span>New Layer</span>
              </button>

              {activeLayerId && sortedLayers.length > 1 && (
                <button
                  type="button"
                  onClick={() => requestLayerRemoval(activeLayerId)}
                  data-testid="mobile-delete-layer-button"
                  disabled={layers[activeLayerId]?.locked === true || textEditingLayerId === activeLayerId}
                  className="flex min-h-11 min-w-11 items-center justify-center text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 rounded-lg"
                  aria-label="Delete active layer"
                  title={
                    layers[activeLayerId]?.locked
                      ? 'Unlock layer before removing it'
                      : textEditingLayerId === activeLayerId
                        ? 'Finish text editing before removing this layer'
                        : 'Delete active layer'
                  }
                >
                  <TrashIcon />
                </button>
              )}
            </div>

            <ul className="flex-1 overflow-y-auto p-3 space-y-1.5 max-h-[45vh]" aria-label="Layers">
              {sortedLayers.map((layer, index) => {
                const isActive = activeLayerId === layer.id;
                const isMovable = !layer.isBedrock && !layer.locked;
                const isEditing = editingLayerId === layer.id;
                const opacityPercent =
                  draftOpacity?.layerId === layer.id && draftOpacity.layer === layer
                    ? draftOpacity.percent
                    : Math.round((layer.opacity ?? 1) * 100);

                return (
                  <li key={layer.id}>
                    {/*
                      A plain `div`, NOT `role="button"`.

                      This row contains four real buttons (visibility, rename, move up, move
                      down), and a `role="button"` container makes its descendants
                      presentational: assistive technology announces "button, pressed" and
                      then drops the four controls inside it, leaving rename, reorder and
                      visibility unreachable. Nesting interactive content in a button is
                      invalid ARIA.

                      So the row is a mouse affordance only — `onClick` with no role, no
                      `tabIndex` and no key handler — and the keyboard path is the layer
                      name's own button below, which is a sibling of the other four rather
                      than a child of a fake button. The action buttons stop propagation, so
                      acting on a layer does not also select it.
                    */}
                    <div
                      onClick={() => selectLayer(layer.id)}
                      className={`flex flex-wrap items-center justify-between gap-0.5 p-2 rounded-xl border transition-all cursor-pointer ${
                        isActive
                          ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-500 shadow-sm'
                          : 'bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700'
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1">
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleVisibility(layer.id);
                          }}
                          aria-label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
                          className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                            layer.visible
                              ? 'bg-gray-100 dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200'
                              : 'bg-transparent border-transparent text-gray-400 opacity-50'
                          }`}
                        >
                          <EyeIcon open={layer.visible} />
                        </button>
                        <LayerThumbnail layer={layer} touchReorderEnabled={false} />

                        {isEditing ? (
                          <input
                            type="text"
                            aria-label={`Layer name for ${layer.name}`}
                            value={editingName}
                            onChange={(event) => setEditingName(event.target.value)}
                            onBlur={() => {
                              if (renameSession) settleRename(renameSession, 'commit');
                            }}
                            // Local, not the drawer's: Escape in this input ends the rename and nothing else. The drawer's own
                            // listener is on the document and would close the drawer on the same event, so it is consumed here.
                            // (Not an `ownsKeyboard` drawer: that would stop this handler from ever running.) A key that belongs
                            // to an input method (composing a name) is left to it, and still must not reach the drawer.
                            onKeyDown={(event) => {
                              if (!renameSession) return;
                              const composing = event.nativeEvent.isComposing || event.keyCode === 229;
                              if (event.key === 'Escape') {
                                event.stopPropagation();
                                if (composing) return;
                                event.preventDefault();
                                settleRename(renameSession, 'cancel');
                              } else if (event.key === 'Enter' && !composing) {
                                settleRename(renameSession, 'commit');
                              }
                            }}
                            autoFocus
                            className="min-h-11 min-w-0 flex-1 px-2 text-sm rounded border border-blue-500 bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                          />
                        ) : (
                          // The row's keyboard-reachable control. `aria-pressed` carries the
                          // active state, which the removed `role="button"` used to carry.
                          <button
                            type="button"
                            aria-pressed={isActive}
                            onClick={(event) => {
                              event.stopPropagation();
                              selectLayer(layer.id);
                            }}
                            className="flex min-h-11 min-w-0 flex-1 items-center truncate rounded px-1 text-left"
                          >
                            <span
                              className={`font-medium ${
                                isActive
                                  ? 'text-blue-900 dark:text-blue-200 font-semibold'
                                  : 'text-gray-800 dark:text-gray-200'
                              }`}
                            >
                              {layer.name}
                            </span>
                            {!layer.visible && <span className="ml-2 text-[10px] text-gray-400 italic">(Hidden)</span>}
                          </button>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <LayerLockToggle
                          layer={layer}
                          updateLayer={updateLayer}
                          textEditActive={textEditActive}
                          className="min-h-11 min-w-11 rounded-lg"
                        />
                        <button
                          type="button"
                          ref={(node) => {
                            if (node) (renameTriggersRef.current ??= new Map()).set(layer.id, node);
                            else renameTriggersRef.current?.delete(layer.id);
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            beginRename(layer);
                          }}
                          aria-label={`Rename ${layer.name}`}
                          className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-xs text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-700"
                        >
                          ✎
                        </button>
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            handleMoveUp(index);
                          }}
                          disabled={index === 0 || !isMovable}
                          aria-label={`Move ${layer.name} up`}
                          className="flex min-h-11 min-w-11 items-center justify-center text-xs rounded-lg hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-20 text-gray-600 dark:text-gray-400"
                        >
                          ▲
                        </button>
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            handleMoveDown(index);
                          }}
                          disabled={index >= bottomMovableIndex || !isMovable}
                          aria-label={`Move ${layer.name} down`}
                          className="flex min-h-11 min-w-11 items-center justify-center text-xs rounded-lg hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-20 text-gray-600 dark:text-gray-400"
                        >
                          ▼
                        </button>
                      </div>

                      <label className="flex basis-full items-center gap-2 px-2 pb-1 text-xs text-gray-600 dark:text-gray-300">
                        <span>Opacity</span>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          step={1}
                          value={opacityPercent}
                          disabled={layer.locked || layer.isBedrock}
                          aria-label={`Opacity for ${layer.name}`}
                          aria-valuetext={`${opacityPercent}%`}
                          onClick={(event) => event.stopPropagation()}
                          onPointerDown={(event) => beginOpacityPointerGesture(event, layer)}
                          onPointerMove={(event) => trackOpacityPointerInput(event, layer)}
                          onChange={(event) => {
                            event.stopPropagation();
                            const pointerOwner = opacityPointerOwnerRef.current;
                            if (pointerOwner && (pointerOwner.layerId !== layer.id || pointerOwner.layer !== layer))
                              return;
                            if (pointerOwner && opacityInputPointerIdRef.current !== pointerOwner.pointerId) return;
                            if (!layer.locked && !layer.isBedrock) {
                              setDraftOpacity({
                                layerId: layer.id,
                                percent: Number(event.currentTarget.value),
                                layer,
                              });
                            }
                          }}
                          onKeyDown={() => {
                            if (opacityPointerOwnerRef.current) opacityInputPointerIdRef.current = null;
                          }}
                          onPointerUp={(event) => finishOpacityPointerGesture(event, layer)}
                          onPointerCancel={(event) => cancelOpacityPointerGesture(event, layer)}
                          onLostPointerCapture={(event) => cancelOpacityPointerGesture(event, layer)}
                          onKeyUp={() => finishKeyboardOpacityGesture(layer)}
                          onBlur={() => finishBlurOpacityGesture(layer)}
                          className="min-w-0 flex-1 accent-blue-600"
                        />
                        <output aria-live="polite" className="min-w-9 text-right font-medium">
                          {opacityPercent}%
                        </output>
                      </label>
                      {isActive && (
                        <label className="flex basis-full items-center gap-2 px-2 pb-1 text-xs text-gray-600 dark:text-gray-300">
                          <span>Blend mode</span>
                          <LayerBlendModeSelect layer={layer} updateLayer={updateLayer} className="min-h-11 flex-1" />
                        </label>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {activeTab === 'history' && (
          <ul className="flex-1 overflow-y-auto p-3 space-y-1 max-h-[50vh]" aria-label="History">
            {sortedHistory.map(({ item, isCurrent, isActive: isPast, title }) => {
              return (
                <li key={item.id}>
                  {/* A plain `div`, NOT `role="button"` — the same call as the layer row
                      above (`MobileLayersDrawer.tsx:224`).

                      This row's two controls are the rewind and the eye, and a
                      `role="button"` container makes its descendants presentational:
                      assistive technology announces "button" and then drops the eye
                      toggle inside it, leaving enable/disable unreachable. Nesting
                      interactive content in a button is invalid ARIA.

                      So the title is the rewind control: a real `<button>`, sibling of
                      the eye rather than a child of a fake button, and therefore
                      reachable by Tab and activatable by Enter and Space with no
                      hand-rolled key handling. That retires the row's `onKeyDown` along
                      with the `preventDefault` it carried — a native button suppresses
                      Space's page scroll itself, as a property of the control instead of
                      of the key — and retires the row's own `onClick` with it, so the
                      title is the only rewind target. The gesture gate stays inside the
                      dispatch, which is now the single path both the pointer and the
                      keyboard take, and the eye's `stopPropagation` stops a refused toggle
                      at the button that carries it. */}
                  <div
                    className={`flex items-center justify-between p-2.5 rounded-xl border transition-all ${
                      isCurrent
                        ? 'bg-blue-50 dark:bg-blue-900/40 border-blue-500 font-semibold text-blue-900 dark:text-blue-200'
                        : isPast
                          ? 'bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-800 dark:text-gray-200'
                          : 'bg-gray-50/50 dark:bg-gray-800/30 border-transparent opacity-40 text-gray-500'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <button
                        type="button"
                        onClick={(event) => handleToggleDisabled(event, item.id)}
                        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center text-gray-500"
                        aria-label={item.disabled ? 'Enable history step' : 'Disable history step'}
                      >
                        <EyeIcon open={!item.disabled} />
                      </button>
                      {/* `getHistoryItemTitle` returns `undefined` for a `TOOL_ACTION`
                          entry, whose args carry no `toolName`. As a bare span that was
                          an empty row; as a focusable control it would be an unnamed
                          button, so the nameless case is named. */}
                      <button
                        type="button"
                        onClick={() => handleRewind(item.id)}
                        aria-label={title ? undefined : 'Untitled history step'}
                        className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center truncate rounded px-1 text-left"
                      >
                        <span className="truncate text-sm capitalize">{title}</span>
                      </button>
                    </div>

                    {isCurrent && (
                      <span className="shrink-0 text-xs px-2 py-0.5 rounded bg-blue-600 text-white font-medium">
                        Current
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      {drawer}
      {pendingDelete && pendingDeleteLayer && (
        <ConfirmDialog
          title="Delete Layer?"
          message={`Are you sure you want to delete "${pendingDeleteLayer.name}"?`}
          confirmLabel="Delete"
          onConfirm={confirmLayerRemoval}
          onCancel={() => setPendingDelete(null)}
          returnFocusRef={panelRef}
        />
      )}
    </>
  );
};
