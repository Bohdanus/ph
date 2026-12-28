import { useLayoutEffect, useRef } from 'react';
import type { MouseEvent } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { getHistoryItemTitle, useHistory } from '../../contexts/useHistory.ts';
import { refuseWhileDocumentGestureOpen } from '../../hooks/document-gesture.ts';
import { ICON_TOGGLE_BUTTON_VISIBLE, ICON_TOGGLE_BUTTON_HIDDEN } from '../ToolbarsRight/buttonStyles.ts';
import { EyeIcon } from '../Icons/EyeIcon.tsx';

/**
 * Brings one row of the panel's own list into view by moving the list's scroll offset and nothing else. A
 * row that is already inside the list's box is left where it is, one above or below it is moved the shortest
 * distance, and no row (the cursor is before the first entry) takes the list to its top. It reads the
 * rectangles of the list and the row rather than assuming a row height, and never calls `scrollIntoView`,
 * which may also scroll the dock or the page that contain the list.
 */
function revealRowInList(list: HTMLUListElement, rowId: string | null): void {
  if (rowId === null) {
    list.scrollTop = 0;
    return;
  }
  const row = Array.from(list.children).find(
    (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.historyId === rowId
  );
  if (!row) return;
  const listBox = list.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  if (rowBox.top < listBox.top) list.scrollTop += rowBox.top - listBox.top;
  else if (rowBox.bottom > listBox.bottom) list.scrollTop += rowBox.bottom - listBox.bottom;
}

export default function HistoryTab() {
  const [store] = useStore();
  const { resetHistoryTo, toggleDisabled, historyPanelProjection: storedProjection } = useHistory();
  const historyPanelProjection = storedProjection ?? {
    source: 'legacy' as const,
    rows: store.history.map((item, originalIndex) => ({
      item,
      originalIndex,
      title: getHistoryItemTitle(item),
      isActive: originalIndex <= store.historyIndex,
      isCurrent: originalIndex === store.historyIndex,
    })),
  };

  // Oldest first, newest last, as in Photoshop's History panel. The projection already lists its rows
  // chronologically (the durable one and the legacy fallback above), so the panel shows them as supplied:
  // nothing here reverses, sorts or writes the history, and a row is told apart by its entry id, never by
  // its place in the list.
  const rows = historyPanelProjection.rows;

  const listRef = useRef<HTMLUListElement | null>(null);
  // The row the panel keeps in view. With no current row the cursor is either before the first entry
  // (nothing is active, so the top of the list is the state) or past the end (everything is, so the last row is).
  const revealRow =
    rows.find((row) => row.isCurrent) ?? (rows.some((row) => row.isActive) ? rows[rows.length - 1] : null);
  const revealId = revealRow?.item.id ?? null;

  // Scroll only when the document or the entry the cursor is on changes: a render that only rebuilt the
  // projection (a heartbeat, a toggled eye, a status line) must not take the list back from a user who
  // scrolled up to read older entries. Every committed edit moves the cursor onto the entry it appends, so
  // an edit after an undo, which drops the entries past the cursor, changes that entry too. The document id
  // is a dependency because two documents with equal-length histories can differ in nothing else.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    revealRowInList(list, revealId);
  }, [store.documentId, revealId]);

  // Both controls below reach `APPLY_HISTORY_REPLAY` through `useHistory`, the
  // same dispatch the keyboard refuses while a pointer gesture owns the document
  // (`useKeyboardEvents.tsx:134`) and the Undo/Redo buttons now refuse for the
  // same reason (`HistoryControls.tsx`, `MobileHeader.tsx`). This tab is the
  // third way in and had no gate at all.
  //
  // Inside a gesture's window the replay is destructive. `resetHistoryTo`
  // replays `selections` from the SAME `history` array, so `history.length` never
  // moves and the pending commit's `entries.slice(0, cursor + 1)` truncates the
  // redo tail with no other symptom. `toggleDisabled` is not equal to it in that
  // window, it is worse: it writes the disabled flag onto entries the pending
  // commit is about to append past, so what is lost is not only a redo tail but
  // the visibility flag of committed steps.
  //
  // A single pointer cannot reach it — the pointer is captured by the tool area —
  // so the window is reachable only by a second pointer, which is why this is a
  // coverage gap rather than an easy hit.
  //
  // The refusal is here, at the input layer, and deliberately NOT in the
  // `APPLY_HISTORY_REPLAY` dispatcher arm: no dispatch means nothing appends, so
  // nothing truncates. A writer-side guard is the wrong layer for the same reason
  // it was wrong in `HistoryControls.tsx` — the repository has already rejected
  // that shape once.
  //
  // There is deliberately no `isDocumentGestureOpen()` in a `disabled` expression
  // either. The claim is a module-level slot with no re-render, so a render-time
  // read is stale in both directions: it cannot see a claim made after the last
  // render, and a control disabled by a mid-gesture render would stay disabled
  // after the release. These handlers are the guarantee, and they read the slot at
  // click time.
  const handleRewind = (historyId: string) => {
    if (refuseWhileDocumentGestureOpen()) return;
    resetHistoryTo({ historyId, documentId: store.documentId, documentRevision: store.documentRevision });
  };

  // `stopPropagation` runs first and unconditionally: acting on the eye control
  // must never also rewind the timeline, and that is a fact about the DOM shape,
  // not about the gesture. The gesture is refused after it, so a refused eye
  // click still does not travel to the row.
  const handleToggleDisabled = (event: MouseEvent, itemId: string) => {
    event.stopPropagation();
    if (refuseWhileDocumentGestureOpen()) return;
    toggleDisabled(itemId);
  };

  return (
    <div className="flex flex-col gap-2 h-full">
      {rows.length === 0 ? (
        <div className="text-sm text-gray-500 dark:text-gray-400">No history yet.</div>
      ) : (
        <ul ref={listRef} className="flex flex-col list-none p-0 gap-1 overflow-y-auto min-h-0">
          {rows.map(({ item, isActive, isCurrent, title: itemTitle }) => {
            return (
              <li
                key={item.id}
                data-history-id={item.id}
                onClick={() => handleRewind(item.id)}
                className={[
                  'flex items-center gap-2 rounded px-2 py-0 select-none cursor-pointer',
                  'border border-transparent cursor-pointer',
                  'hover:bg-white/70 dark:hover:bg-gray-700/40',
                  isCurrent ? 'bg-white dark:bg-gray-700/60 border-gray-200 dark:border-gray-600' : 'bg-transparent',
                  item.disabled ? 'opacity-45' : !isActive ? 'opacity-50' : 'opacity-100',
                ].join(' ')}
                style={{
                  paddingTop: '1px',
                  paddingBottom: '1px',
                }}
                title="Click to go back to this state"
              >
                <button
                  type="button"
                  onClick={(e) => handleToggleDisabled(e, item.id)}
                  className={[
                    'h-6 w-6 grid place-items-center rounded border',
                    !item.disabled ? ICON_TOGGLE_BUTTON_VISIBLE : ICON_TOGGLE_BUTTON_HIDDEN,
                  ].join(' ')}
                  title={!item.disabled ? 'Disable history item' : 'Enable history item'}
                >
                  <EyeIcon open={!item.disabled} />
                </button>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-gray-800 dark:text-gray-100 truncate flex items-center gap-2">
                    <span className="capitalize">{itemTitle}</span>
                    {isCurrent && (
                      <span className="ml-1" title="Current state">
                        👈
                      </span>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
