/**
 * PEWORK-1672 (P6.5 S4e, dormant): what a rendered History panel asks, with the photo it was rendered for.
 *
 * A row of the panel is a closure over the render that drew it. The click that reaches the handler may come after another photo was
 * switched in, or after the same photo was switched away and back (A to B to A: the same ids, revision and rows, another activation),
 * and a handler that read "the live photo" at click time would then act on a photo the user never looked at. So the ask is made of
 * what was RENDERED: the document, its revision, the branch of the timeline and the registry's activation epoch of that render, and
 * the row's own switched-off state for the eye. The command seals it at the event (`history-intent.ts`) against the photo that is
 * live then, and refuses a stale one before the page is taken or a Text draft is looked at.
 *
 * Only the panel (desktop and mobile) uses these. A keyboard or menu event is not rendered anywhere: `historyStepAsk` computes the row
 * it means (the one before or after the cursor) from the live photo at the event and passes none of the seen fields, so the command
 * seals it against the photo that is live then. The builders hold nothing but the rendered values: no ref, no getter, no reference to the
 * Store, so a retained handler keeps exactly the identity it was rendered with.
 */
import { useMemo, useSyncExternalStore } from 'react';

import type { HistoryAsk } from './history-intent.ts';
import { useStore } from './StoreContext.tsx';
import { useEditorWorkspace } from './WorkspaceContext.tsx';

/** A row of the panel, as far as an ask needs it: the entry's own id, and whether it is switched off as rendered. */
export type HistoryPanelAskRow = Readonly<{ item: Readonly<{ id: string; disabled?: boolean }> }>;

/** What the panel was rendered for. */
export type RenderedHistoryPanel = Readonly<{
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  activationEpoch: number;
}>;

/** The asks of one render of the panel. */
export type HistoryPanelAsks = Readonly<{
  /** The row to go to, as picked on this render (a click, Enter or Space on the row). */
  jump: (row: HistoryPanelAskRow) => HistoryAsk;
  /** The row's eye, as rendered: the switch is pinned to what the user saw, so a row flipped since is refused, not flipped back. */
  toggle: (row: HistoryPanelAskRow) => HistoryAsk;
}>;

/** What the step of a keyboard or menu event reads of the live photo. */
export type HistoryStepView = Readonly<{ history: readonly Readonly<{ id: string }>[]; historyIndex: number }>;

/**
 * The ask of an Undo (`'undo'`) or Redo (`'redo'`) from a keyboard or menu event: the row before or after the cursor of the live
 * photo, read here, in the tick of the event, and nothing rendered (such an event has no panel). Null when there is no such row,
 * where the legacy step did nothing either. No seen field: the command seals it against the photo that is live now.
 */
export function historyStepAsk(view: HistoryStepView, direction: 'undo' | 'redo'): HistoryAsk | null {
  const { history, historyIndex } = view;
  // A cursor that is not on the timeline (before the opening row, past the last, not a count) has no row to step to: none is found.
  const target = history[direction === 'undo' ? historyIndex - 1 : historyIndex + 1];
  return target ? { kind: 'jump', historyId: target.id } : null;
}

/** The asks of a panel that was rendered for `panel`: pure, holding only the values. */
export function historyPanelAsks(panel: RenderedHistoryPanel): HistoryPanelAsks {
  const { documentId, documentRevision, branchRevision, activationEpoch } = panel;
  const seen = {
    seenDocumentId: documentId,
    seenDocumentRevision: documentRevision,
    seenBranchRevision: branchRevision,
    seenActivationEpoch: activationEpoch,
  } as const;
  return Object.freeze({
    jump: (row) => ({ kind: 'jump', historyId: row.item.id, ...seen }),
    toggle: (row) => ({ kind: 'toggle', historyId: row.item.id, seenDisabled: row.item.disabled === true, ...seen }),
  });
}

/**
 * The asks of this render of the panel: the rendered store's document, revision and branch, and the activation epoch of the
 * workspace at this render (a subscription, so a render is made again when it moves). Within a workspace only: outside one there
 * is no activation to name, and the hook throws as the workspace's own does.
 */
export function useHistoryPanelAsks(): HistoryPanelAsks {
  const [store] = useStore();
  const workspace = useEditorWorkspace();
  // The epoch alone is selected: a change of a label or of the list of photos does not make the panel render again.
  const activationEpoch = useSyncExternalStore(
    workspace.workspace.subscribe,
    () => workspace.workspace.getSnapshot().activationEpoch
  );
  const { documentId, documentRevision, branchRevision } = store;
  return useMemo(
    () => historyPanelAsks({ documentId, documentRevision, branchRevision, activationEpoch }),
    [documentId, documentRevision, branchRevision, activationEpoch]
  );
}
