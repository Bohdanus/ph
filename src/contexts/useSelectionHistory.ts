import { useCallback } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { isEqual } from 'lodash-es';
import { useStore, type StoreData, type StoreDispatch } from './StoreContext.tsx';
import { SELECTION_ACTION } from '../util/constants.ts';
import { planHistoryAppend } from './history-append.ts';
import { foregroundAdmits } from './foreground-authority.ts';
import { documentFrameFromSize } from './document-frame.ts';
import type { Selection } from './general-types.ts';
import type { SelectionSnapshot } from './history-model.ts';
import { selectionSnapshot } from './selection-baseline.ts';
import type { NewHistoryItem } from './history-types.ts';
import { createHistoryItem } from './history-utils.ts';
import { createCommittedRectangleSelection } from '../util/selection.ts';
import { clearCommandStatus, commandStatusScope, reportAppendRefusal } from '../hooks/command-status-store.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';

/** What the footer says when the releases of the previous edit refuse a selection. A file being opened has its own notice. */
const SELECTION_REFUSED: RasterCommandRefusal = Object.freeze({
  code: 'commit-refused',
  message: 'The selection could not be changed while the previous edit was finishing. Try again.',
});

/**
 * Which raw selection action a gesture used to dispatch.
 *
 * `'create'` appends a new committed selection and activates it (the reducer's
 * `commitSelection`); `'move'` replaces the geometry of an already-committed
 * selection (the reducer's `updateCommittedSelection`); `'replace'` discards
 * every existing selection and leaves this one as the only, active entry
 * (Select All, which has no raw reducer action).
 */
export type SelectionCommitMode = 'create' | 'move' | 'replace';

type SelectionCommitUpdate = {
  selections: Selection[];
  activeSelectionId: string | null;
};

/**
 * The post-state of a selection commit.
 *
 * Derived exactly as `StoreContext.tsx` derives it for the matching raw action:
 * `commitSelection` for `'create'` (`:261`) and `updateCommittedSelection` for
 * `'move'` (`:279`). The `isActive: true` / `lifecycle: 'committed'` /
 * `geometry ?? 'polygon'` defaults are the reducer's, so the recorded state is
 * the state the store actually holds rather than the gesture's raw payload.
 *
 * The coupling to those two arms is deliberate and one-directional. A gesture
 * routed here no longer dispatches the raw action, so the store's post-state is
 * whatever this function returns — and that is also precisely what the history
 * entry records as `nextSelectionState`. History and live state therefore
 * cannot disagree with each other, which is the property that matters.
 */
function committedSelectionUpdate(
  mode: SelectionCommitMode,
  selections: readonly Selection[],
  activeSelectionId: string | null,
  selection: Selection
): SelectionCommitUpdate {
  if (mode === 'replace') {
    return {
      selections: [{ ...selection, isActive: true, lifecycle: 'committed', geometry: selection.geometry ?? 'polygon' }],
      activeSelectionId: selection.id,
    };
  }
  if (mode === 'create') {
    return {
      selections: [
        ...selections.map((current) => ({ ...current, isActive: false })),
        { ...selection, isActive: true, lifecycle: 'committed', geometry: selection.geometry ?? 'polygon' },
      ],
      activeSelectionId: selection.id,
    };
  }
  return {
    selections: selections.map((current) =>
      current.id === selection.id
        ? { ...selection, lifecycle: 'committed', geometry: selection.geometry ?? 'polygon' }
        : current
    ),
    // A move that does not claim activity leaves the active pointer where it
    // was rather than activating the dragged selection.
    activeSelectionId: selection.isActive ? selection.id : activeSelectionId,
  };
}

export type SelectionClearInput = Readonly<{
  getCurrentState: () => StoreData;
  dispatch: StoreDispatch;
}>;

/**
 * Clear every selection as one undoable document edit, without being a hook.
 *
 * This is the writer `clearSelections` below is bound to, exported so a caller
 * outside a component render can run the same append. `goToTool`
 * (`hooks/useApp.ts`) is that caller: it is invoked from a click handler and a
 * keyboard shortcut through a plain function, so it cannot call
 * `useSelectionHistory()` — that hook's `useCallback` throws outside a render.
 * Calling the writer directly is what keeps a tool switch from drifting back
 * into an unconverted hand-rolled `SELECTION_ACTION`, which appended no
 * `durableEntry` and therefore forced a whole-timeline reconversion on every
 * tool switch.
 *
 * It reads the synchronous store snapshot at invocation time, so retained
 * callbacks and same-turn callers do not append against an older render.
 */
export function appendSelectionClear({ getCurrentState, dispatch }: SelectionClearInput): void {
  // This helper can run more than once before React renders again (including
  // from useApp's tool-switch path). Resolve the store's synchronous state at
  // the write boundary so the selection snapshot and append point rebase on
  // every accepted same-turn commit.
  const currentState = getCurrentState();
  const { selections, activeSelectionId, selectionCleared, history, historyIndex, branchRevision = 0 } = currentState;
  const documentFrame = currentState.documentFrame ?? documentFrameFromSize(currentState.totalSize);
  // The store always carries an array, so this only normalises a state shape
  // that cannot occur in production. It keeps the guard — and therefore this
  // writer — total, so a malformed snapshot is a no-op instead of an exception
  // thrown out of a click handler ahead of the fallback below.
  const existing = Array.isArray(selections) ? selections : [];
  if (existing.length === 0 && !activeSelectionId) return;

  // Captured before any dispatch, so the durable `before` baseline is the state
  // the user actually had, never a value read back after the store moved.
  //
  // Through `selectionSnapshot()`, not an object literal: `existing` IS the
  // store's live array, and a literal would hand the recorded baseline a live
  // reference to it. `selection-baseline.ts` owns that rule — the deep copy and
  // the freeze — so a writer that builds its own literal holds the contract only
  // by accident, and the freeze would land on the store's array.
  const previousSelectionState: SelectionSnapshot = selectionSnapshot(existing, activeSelectionId);
  const nextSelectionState: SelectionSnapshot = { selections: [], activeSelectionId: null };

  const item: NewHistoryItem = {
    actionName: SELECTION_ACTION,
    layerId: 'selection',
    args: { previousSelectionState, nextSelectionState },
  };
  // One id for both paths, so the planned entry and the fallback entry are the
  // same history entry rather than two candidates that differ only by identity.
  const id = uuidv4();
  const updates = {
    selections: [] as Selection[],
    activeSelectionId: null,
    selectionDraft: { status: 'idle' as const },
    selectionCleared: { status: 'cleared' as const, version: (selectionCleared?.version ?? 0) + 1 },
  };

  try {
    const result = planHistoryAppend({
      item,
      id,
      timeline: { entries: history, cursor: historyIndex, branchRevision },
      currentFrame: documentFrame,
      // Passed explicitly: `planHistoryAppend` otherwise defaults the durable
      // `before` to an empty snapshot, which would be a wrong baseline rather
      // than a harmless one, because the item does carry a previous state.
      currentSelections: previousSelectionState,
    });
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates,
        historyItem: result.entry,
        durableEntry: result.durableEntry,
        durableDiagnostics: result.diagnostics,
      },
    });
  } catch (error) {
    // The plan never published, so nothing was appended and nothing was
    // cleared. Re-dispatch the same edit with no durable plan rather than
    // letting a shadow-projection failure reject a valid deselect; the store
    // rebuilds durable state from the legacy timeline instead.
    //
    // The error is bound and reported because the fallback makes a planning
    // failure indistinguishable from a writer that never planned: both end in
    // an edit carrying no `durableEntry`. Without this line the only trace is a
    // missing field.
    console.error('Unable to plan durable history for a selection clear', error);
    dispatch({ type: 'COMMIT_DOCUMENT_EDIT', payload: { updates, historyItem: createHistoryItem(item, id) } });
  }
}

/**
 * The single writer for selection history.
 *
 * Selection used to be written outside history entirely: the Clear and Deselect
 * controls dispatched the raw `CLEAR_SELECTIONS` reducer action, which changed
 * the visible selection without appending anything. That made a deselect
 * unrecoverable — no history entry, so neither undo nor redo could restore or
 * repeat it, and the legacy timeline could never be converted into a durable
 * document that reflects it.
 *
 * This hook routes the Clear/Deselect controls through the same single-writer
 * append boundary every other document edit already uses, so a deselect becomes
 * one `COMMIT_DOCUMENT_EDIT` carrying both the history item and the resulting
 * selection state. Two properties are load-bearing:
 *
 * 1. **One dispatch, one transition.** The history append and the visible
 *    selection change ride on the same action, so they cannot disagree. Two
 *    dispatches would leave a window in which history has already been appended
 *    but the selection has not been cleared, or the reverse.
 * 2. **The durable plan is optional, the edit is not.** The append boundary is a
 *    shadow projection, not the render authority, so a plan that throws must not
 *    cost the user their deselect. The fallback below re-dispatches the identical
 *    action with no `durableEntry`, which leaves the durable state to the store's
 *    whole-timeline reconversion — the same path a pre-existing action takes. A
 *    plan that throws is also reported on the console, because that fallback is
 *    otherwise indistinguishable from a writer that never planned one.
 *
 * Scope note: every gesture that ends in a committed selection is routed here —
 * the Clear/Deselect controls, the magic wand, the rectangle, and the polygon and
 * feathered magnetic lasso. The tool switch in `goToTool` is routed through
 * `appendSelectionClear` rather than through this hook, because `useApp` is
 * called outside a component render.
 */
export const useSelectionHistory = () => {
  const [{ getCurrentState, isReleasingBackings }, dispatch] = useStore();

  /**
   * Whether the Store will accept a selection edit now. It refuses one while the releases of an accepted transition run
   * (PEWORK-1664) and while a file is being opened. Neither can start or end inside one synchronous writer call, so the
   * answer read before the dispatch is the answer of the dispatch.
   */
  const admitsEdit = useCallback(() => {
    if (isReleasingBackings?.()) {
      // Reported for the live state: the footer has not rendered the transition whose releases are running.
      reportAppendRefusal(SELECTION_REFUSED, commandStatusScope(getCurrentState()));
      return false;
    }
    return foregroundAdmits();
  }, [getCurrentState, isReleasingBackings]);

  /**
   * Clear every selection as one undoable document edit.
   *
   * Returns without dispatching when there is nothing to clear. An already-empty
   * document has no selection state to move, so a history entry for it would
   * describe a change that did not happen — and because `COMMIT_DOCUMENT_EDIT`
   * always flags unsaved changes, it would also mark the document dirty. The
   * guard is on the selection state itself, not on the `selectionCleared` repaint
   * marker: bumping that marker on a no-op would still be an edit, so the
   * no-op branch skips the dispatch entirely rather than dispatching a
   * marker-only bump.
   *
   * `false` means the Store refused the edit and nothing was cleared.
   */
  const clearSelections = useCallback((): boolean => {
    const admitted = admitsEdit();
    // Still dispatched when refused: the Store is the boundary, and it says why.
    appendSelectionClear({ getCurrentState, dispatch });
    return admitted;
  }, [admitsEdit, dispatch, getCurrentState]);

  /**
   * Commit a drawn or moved selection as one undoable document edit.
   *
   * This is the creation counterpart of `clearSelections`, and it exists for the
   * same reason plus one. Selection creation used to write no history at all, so
   * a drawn selection survived only as the `previousSelectionState` of whatever
   * cleared it later — which is why the selection baseline lookup in
   * `history-replay.ts` has to scan the whole timeline. Recording creation
   * itself is what eventually lets that lookup be bounded.
   *
   * `mode` selects which post-state the edit describes: `'create'` appends and
   * activates, `'move'` replaces the geometry of an existing selection. Both
   * routes through the single `COMMIT_DOCUMENT_EDIT` append, so the caller must
   * invoke this **once per completed gesture**. A drag dispatches nothing per
   * pointer move — the live rectangle is canvas overlay, not store state — so
   * the commit belongs at gesture end and nowhere else.
   *
   * `false` means the Store refused the edit and nothing changed, so the caller
   * must keep its draft, or end a drag whose pointer is gone as an abort. `true`
   * means the selection is in the document, or already was.
   */
  const commitSelection = useCallback(
    (selection: Selection, mode: SelectionCommitMode): boolean => {
      // Gesture callbacks may be retained across a same-turn dispatch. Read the
      // synchronous store here rather than rebuilding the selection array and
      // history baseline from the render that created this callback.
      const currentState = getCurrentState();
      const selections = currentState.selections;
      const activeSelectionId = currentState.activeSelectionId;
      const history = currentState.history;
      const historyIndex = currentState.historyIndex;
      const branchRevision = currentState.branchRevision ?? 0;
      const documentFrame = currentState.documentFrame ?? documentFrameFromSize(currentState.totalSize);

      // Same normalisation as `clearSelections`: the store always carries an
      // array, so this only keeps the guard total against a malformed snapshot.
      const existing = Array.isArray(selections) ? selections : [];
      const next = committedSelectionUpdate(mode, existing, activeSelectionId, selection);

      // Guarded on the resulting selection state, for the same reason
      // `clearSelections` is: an entry for an unchanged state would describe a
      // change that did not happen, and `COMMIT_DOCUMENT_EDIT` always flags
      // unsaved changes, so it would also mark the document dirty. Deep
      // compared, because a selection is compared by value — a move rebuilds
      // `points`, `pos` and `metadata`, so an identity check would never fire.
      if (next.activeSelectionId === activeSelectionId && isEqual(next.selections, existing)) return true;
      const admitted = admitsEdit();
      // Before the dispatch: a release that it runs may be refused, and that reason must stay.
      if (admitted) clearCommandStatus();

      // Captured before any dispatch, so the durable `before` baseline is the
      // state the user actually had, never a value read back after the store
      // moved. `next` is the state this very dispatch publishes, so the same
      // object is both the visible change and the recorded one.
      const previousSelectionState: SelectionSnapshot = selectionSnapshot(existing, activeSelectionId);
      const nextSelectionState: SelectionSnapshot = {
        selections: next.selections,
        activeSelectionId: next.activeSelectionId,
      };

      const item: NewHistoryItem = {
        actionName: SELECTION_ACTION,
        layerId: 'selection',
        args: { previousSelectionState, nextSelectionState },
      };
      // One id for both paths, so the planned entry and the fallback entry are
      // the same history entry rather than two candidates that differ only by
      // identity.
      const id = uuidv4();
      const updates = {
        selections: next.selections,
        activeSelectionId: next.activeSelectionId,
        selectionDraft: { status: 'idle' as const },
        // A create retires a pending "cleared" repaint marker, exactly as
        // `commitSelection` does, and a replace is a create of the only entry.
        // A move omits the field entirely so the store keeps the current
        // marker, exactly as `updateCommittedSelection` does.
        ...(mode === 'move' ? {} : { selectionCleared: null }),
      };

      try {
        const result = planHistoryAppend({
          item,
          id,
          timeline: { entries: history, cursor: historyIndex, branchRevision },
          currentFrame: documentFrame,
          // Passed explicitly: `planHistoryAppend` otherwise defaults the
          // durable `before` to an empty snapshot, which for a creation is not a
          // harmless default — the entry does carry a real previous state.
          currentSelections: previousSelectionState,
        });
        dispatch({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates,
            historyItem: result.entry,
            durableEntry: result.durableEntry,
            durableDiagnostics: result.diagnostics,
          },
        });
      } catch (error) {
        // The plan never published, so nothing was appended and the gesture's
        // selection did not land. Re-dispatch the same edit with no durable plan
        // rather than letting a shadow-projection failure reject a valid
        // selection; the store rebuilds durable state from the legacy timeline.
        //
        // Reported for the same reason as the clear above: the fallback is the
        // only thing distinguishing a failed plan from a writer that never
        // planned one.
        console.error('Unable to plan durable history for a selection commit', error);
        dispatch({ type: 'COMMIT_DOCUMENT_EDIT', payload: { updates, historyItem: createHistoryItem(item, id) } });
      }
      return admitted;
    },
    [admitsEdit, dispatch, getCurrentState]
  );

  /**
   * Photoshop's Select All: one rectangle over the whole canvas, replacing every
   * existing selection as one undoable edit.
   *
   * Built exactly as a marquee drag builds its rectangle — canvas-local through
   * `createCommittedRectangleSelection`, then shifted by the document frame — so
   * the result is indistinguishable from dragging the marquee edge to edge.
   * Selecting all again when the canvas is already the only selection is
   * `commitSelection`'s unchanged-state no-op, so it appends nothing.
   */
  const selectAll = useCallback(() => {
    const currentState = getCurrentState();
    const currentSelections = Array.isArray(currentState.selections) ? currentState.selections : [];
    const activeSelection = currentSelections.find((selection) => selection.id === currentState.activeSelectionId);
    const currentFrame = currentState.documentFrame ?? documentFrameFromSize(currentState.totalSize);
    const local = createCommittedRectangleSelection({
      // Reusing the active id is what lets a repeated Select All compare equal
      // to the state it would produce; a fresh id would always look like a change.
      id: activeSelection?.id ?? uuidv4(),
      rect: { x1: 0, y1: 0, x2: currentState.totalSize.width, y2: currentState.totalSize.height },
      imageSize: currentState.totalSize,
    });
    if (!local) return;

    commitSelection(
      {
        ...local,
        pos: { ...local.pos, x: local.pos.x + currentFrame.x, y: local.pos.y + currentFrame.y },
      },
      'replace'
    );
  }, [commitSelection, getCurrentState]);

  return { clearSelections, commitSelection, selectAll };
};
