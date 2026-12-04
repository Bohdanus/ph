import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSelectionHistory } from '../useSelectionHistory.ts';
import type { ClearedSelectionState, Selection } from '../general-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { HistoryItem } from '../history-types.ts';
import type { DurableHistoryEntry, DurableOperation, SelectionSnapshot } from '../history-model.ts';
import type { AppendBoundaryInput, AppendBoundaryResult } from '../history-append.ts';
import { updateHistoryTimeline } from '../history-timeline.ts';
import { SELECTION_ACTION } from '../../util/constants.ts';

/**
 * The narrow shape of the one action this writer emits.
 *
 * `StoreContext.tsx` does not export its `Action` union, so the assertions are
 * made against the documented `COMMIT_DOCUMENT_EDIT` payload instead of an
 * untyped dispatch spy. `updates` stays `Record<string, unknown>` and is read
 * field by field, which is what the reducer spreads into the store.
 */
type CommittedSelectionEdit = Readonly<{
  type: string;
  payload: {
    updates: Record<string, unknown>;
    historyItem: HistoryItem;
    durableEntry?: DurableHistoryEntry | null;
  };
}>;

const size = { width: 128, height: 64 };
const frame: DocumentFrame = { x: 0, y: 0, ...size };

const storeStateMock = vi.hoisted(() => ({
  selections: [] as Selection[],
  activeSelectionId: null as string | null,
  selectionCleared: null as ClearedSelectionState | null,
  totalSize: { width: 128, height: 64 },
  documentFrame: null as DocumentFrame | null,
  history: [] as HistoryItem[],
  historyIndex: 0,
  branchRevision: 0,
}));

const dispatchMock = vi.hoisted(() => vi.fn<(action: CommittedSelectionEdit) => void>());

// Mocked directly rather than through `renderHook` + `StoreProvider`: the
// provider pulls in the durable replay/materialization path, which does not
// survive the test environment, and the writer's contract is the action it
// emits.
vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [{ ...storeStateMock, getCurrentState: () => storeStateMock }, dispatchMock],
}));

/**
 * The append planner is the shadow projection, and its failure is what the
 * fallback branch exists for. Every call is recorded so the tests can compare
 * the id the writer minted against the id that reached the store.
 */
const appendControl = vi.hoisted(() => ({
  failure: null as unknown,
  calls: [] as Array<{ id: string | null; input: AppendBoundaryInput; result: AppendBoundaryResult | null }>,
}));

vi.mock('../history-append.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-append.ts')>();
  return {
    ...actual,
    planHistoryAppend: (input: AppendBoundaryInput) => {
      if (appendControl.failure !== null) {
        appendControl.calls.push({ id: input.id ?? null, input, result: null });
        throw appendControl.failure;
      }
      const result = actual.planHistoryAppend(input);
      appendControl.calls.push({ id: input.id ?? null, input, result });
      return result;
    },
  };
});

function makeSelection(id: string, overrides: Partial<Selection> = {}): Selection {
  return {
    id,
    points: [
      [
        { x: 0, y: 0 },
        { x: 8, y: 0 },
        { x: 8, y: 6 },
      ],
    ],
    isActive: true,
    pos: { x: 0, y: 0, width: 8, height: 6 },
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool: 'rectangular-selection',
    metadata: { featherRadius: 2 },
    ...overrides,
  };
}

/** A raw gesture payload: no `lifecycle`, no `geometry`, not yet active. */
function makeGesturePayload(id: string, overrides: Partial<Selection> = {}): Selection {
  const committed = makeSelection(id);
  return {
    id: committed.id,
    points: committed.points,
    pos: committed.pos,
    sourceTool: committed.sourceTool,
    metadata: committed.metadata,
    isActive: false,
    ...overrides,
  };
}

function seed(selections: Selection[], activeSelectionId: string | null) {
  storeStateMock.selections = selections;
  storeStateMock.activeSelectionId = activeSelectionId;
  storeStateMock.selectionCleared = null;
  storeStateMock.history = [];
  storeStateMock.historyIndex = 0;
  storeStateMock.branchRevision = 0;
  storeStateMock.documentFrame = frame;
  storeStateMock.totalSize = size;
}

/**
 * The writer is a `useCallback` pair, so it is rendered rather than called as
 * a plain function. The store is mocked, so no provider is involved.
 */
function mountWriter() {
  return renderHook(() => useSelectionHistory()).result.current;
}

function onlyDispatch(): CommittedSelectionEdit {
  expect(dispatchMock).toHaveBeenCalledTimes(1);
  return dispatchMock.mock.calls[0][0];
}

function selectionArgs(historyItem: HistoryItem): { previous: unknown; next: unknown } {
  const args = historyItem.args as { previousSelectionState?: unknown; nextSelectionState?: unknown };
  return { previous: args.previousSelectionState, next: args.nextSelectionState };
}

/**
 * A one-entry timeline, because `validateTimeline` refuses an append point at or
 * past the end of the timeline. `seed` leaves `history: []` with
 * `historyIndex: 0`, so an append planned against it yields `durableEntry: null`
 * and the durable boundary is never reached at all.
 */
function seedWithAppendableTimeline(selections: Selection[], activeSelectionId: string | null) {
  seed(selections, activeSelectionId);
  storeStateMock.history = [{ id: 'prior-selection', actionName: SELECTION_ACTION, layerId: 'selection' }];
  storeStateMock.historyIndex = 0;
}

function applyCommittedEditToMockStore(action: CommittedSelectionEdit) {
  const { historyItem, updates } = action.payload;
  const timeline = updateHistoryTimeline(
    {
      entries: storeStateMock.history,
      cursor: storeStateMock.historyIndex,
      branchRevision: storeStateMock.branchRevision,
    },
    { type: 'append', entry: historyItem }
  );
  storeStateMock.history = [...timeline.entries];
  storeStateMock.historyIndex = timeline.cursor;
  storeStateMock.branchRevision = timeline.branchRevision;
  Object.assign(storeStateMock, updates);
}

beforeEach(() => {
  dispatchMock.mockReset();
  appendControl.calls = [];
  appendControl.failure = null;
  seed([], null);
});

// The planning-failure assertions spy on `console.error`, so the spy is undone
// after every test rather than left installed over the ones that follow.
afterEach(() => {
  vi.restoreAllMocks();
});

describe('useSelectionHistory no-op guard', () => {
  it('dispatches nothing for a clear that would not change the selection state', () => {
    seed([], null);

    mountWriter().clearSelections();

    // `COMMIT_DOCUMENT_EDIT` always flags unsaved changes, so a history entry
    // for an unchanged state would also mark a clean document dirty.
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(appendControl.calls).toHaveLength(0);
  });

  it('dispatches nothing for a clear that would only bump the repaint marker', () => {
    seed([], null);
    storeStateMock.selectionCleared = { status: 'cleared', version: 4 };

    mountWriter().clearSelections();

    // The guard is on the selection state, not on the marker: bumping it alone
    // is still an edit, so this branch skips the dispatch entirely.
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('dispatches exactly one edit for a clear that does change the selection state', () => {
    const existing = makeSelection('existing');
    seed([existing], existing.id);

    mountWriter().clearSelections();

    const action = onlyDispatch();
    expect(action.type).toBe('COMMIT_DOCUMENT_EDIT');
    expect(action.payload.updates).toMatchObject({
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      selectionCleared: { status: 'cleared', version: 1 },
    });
    expect(action.payload.historyItem).toMatchObject({ actionName: SELECTION_ACTION, layerId: 'selection' });
    expect(selectionArgs(action.payload.historyItem)).toEqual({
      previous: { selections: [existing], activeSelectionId: existing.id },
      next: { selections: [], activeSelectionId: null },
    });
  });

  it('dispatches nothing for a move that lands on the state the store already holds', () => {
    const existing = makeSelection('existing');
    seed([existing], existing.id);

    // Value-equal but a different object: a drag that ends where it started.
    // The guard is a deep comparison because a move rebuilds points/pos/metadata.
    mountWriter().commitSelection(makeSelection('existing'), 'move');

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(appendControl.calls).toHaveLength(0);
  });

  it('dispatches one edit when the same move changes only the geometry', () => {
    const existing = makeSelection('existing');
    seed([existing], existing.id);

    mountWriter().commitSelection(makeSelection('existing', { pos: { x: 4, y: 4, width: 8, height: 6 } }), 'move');

    const action = onlyDispatch();
    expect(action.payload.updates.selections).toEqual([
      makeSelection('existing', { pos: { x: 4, y: 4, width: 8, height: 6 } }),
    ]);
  });
});

describe('useSelectionHistory durable-plan fallback', () => {
  it('re-dispatches the commit without a durable entry, keeping the same history item id', () => {
    const existing = makeSelection('existing');
    seed([existing], existing.id);
    const drawn = makeGesturePayload('drawn');
    const failure = new Error('shadow projection failed');
    appendControl.failure = failure;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    mountWriter().commitSelection(drawn, 'create');

    // One id for both paths: the fallback entry is the same history entry, not
    // a second candidate that differs only by identity.
    expect(appendControl.calls).toHaveLength(1);
    const action = onlyDispatch();
    expect(action.payload.historyItem.id).toBe(appendControl.calls[0].id);
    expect(action.payload).not.toHaveProperty('durableEntry');
    // The gesture's selection still lands; only the shadow plan is missing.
    expect(action.payload.updates.selections).toEqual([
      { ...existing, isActive: false },
      { ...drawn, isActive: true, lifecycle: 'committed', geometry: 'polygon' },
    ]);
    expect(selectionArgs(action.payload.historyItem).next).toEqual({
      selections: [
        { ...existing, isActive: false },
        { ...drawn, isActive: true, lifecycle: 'committed', geometry: 'polygon' },
      ],
      activeSelectionId: drawn.id,
    });
    // The thrown error itself reaches the console. A bare `catch {}` cannot
    // report this: the fallback edit is byte-identical to the one a writer that
    // never planned would emit, so without the bound error a planning failure is
    // indistinguishable from no planning at all.
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('Unable to plan durable history for a selection commit', failure);
  });

  it('re-dispatches the clear without a durable entry, keeping the same history item id', () => {
    const existing = makeSelection('existing');
    seed([existing], existing.id);
    const failure = new Error('shadow projection failed');
    appendControl.failure = failure;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    mountWriter().clearSelections();

    expect(appendControl.calls).toHaveLength(1);
    const action = onlyDispatch();
    expect(action.payload.historyItem.id).toBe(appendControl.calls[0].id);
    expect(action.payload).not.toHaveProperty('durableEntry');
    // The deselect lands: an empty selection set and no active selection.
    expect(action.payload.updates).toMatchObject({ selections: [], activeSelectionId: null });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('Unable to plan durable history for a selection clear', failure);
  });

  it('reports a planning failure on a move exactly as it does on a create, and commits the moved geometry', () => {
    const dragged = makeSelection('dragged');
    const active = makeSelection('active');
    seed([dragged, active], active.id);
    const moved = makeGesturePayload('dragged', {
      pos: { x: 9, y: 9, width: 8, height: 6 },
      points: [[{ x: 9, y: 9 }]],
      metadata: { featherRadius: 1, movedAtVersion: 3 },
    });
    const failure = new Error('shadow projection failed');
    appendControl.failure = failure;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    mountWriter().commitSelection(moved, 'move');

    // Both modes of `commitSelection` share one fallback branch, so the
    // diagnostic and the surviving edit are asserted for each of them rather
    // than inferred from the create path.
    const action = onlyDispatch();
    expect(action.payload).not.toHaveProperty('durableEntry');
    expect(action.payload.historyItem.id).toBe(appendControl.calls[0].id);
    expect(action.payload.updates.selections).toEqual([
      { ...moved, isActive: false, lifecycle: 'committed', geometry: 'polygon' },
      active,
    ]);
    expect(action.payload.updates.activeSelectionId).toBe(active.id);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('Unable to plan durable history for a selection commit', failure);
  });

  it('publishes the planned durable entry under the same history item id when the plan succeeds', () => {
    seed([], null);
    const drawn = makeGesturePayload('drawn');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    mountWriter().commitSelection(drawn, 'create');

    const action = onlyDispatch();
    const planned = appendControl.calls[0].result;
    expect(planned).not.toBeNull();
    // The contrast that gives the fallback assertions their meaning: the same
    // writer, same id, with a durable plan attached when one is available — and
    // nothing on the console, because nothing failed.
    expect(action.payload.durableEntry).toEqual(planned?.durableEntry);
    expect(action.payload.historyItem.id).toBe(appendControl.calls[0].id);
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('useSelectionHistory committed selection state', () => {
  it('appends and activates on create, retiring activity on the existing selections', () => {
    const first = makeSelection('first');
    const second = makeSelection('second');
    seed([first, second], second.id);
    const drawn = makeGesturePayload('drawn', {
      points: [[{ x: 1, y: 2 }]],
      pos: { x: 1, y: 2, width: 10, height: 12 },
      metadata: { featherRadius: 7, movedAtVersion: 1 },
    });

    mountWriter().commitSelection(drawn, 'create');

    const { updates } = onlyDispatch().payload;
    // Field by field against the reducer's own `commitSelection` post-state.
    expect(updates.selections).toEqual([
      { ...first, isActive: false },
      { ...second, isActive: false },
      {
        ...drawn,
        isActive: true,
        lifecycle: 'committed',
        geometry: 'polygon',
        pos: { x: 1, y: 2, width: 10, height: 12 },
        points: [[{ x: 1, y: 2 }]],
        metadata: { featherRadius: 7, movedAtVersion: 1 },
      },
    ]);
    expect(updates.activeSelectionId).toBe(drawn.id);
    expect(updates.selectionDraft).toEqual({ status: 'idle' });
    // A create retires a pending "cleared" repaint marker, as the reducer does.
    expect(updates.selectionCleared).toBeNull();
  });

  it('keeps an explicit geometry on create instead of defaulting it away', () => {
    seed([], null);
    const drawn = makeGesturePayload('drawn', { geometry: 'rectangle' });

    mountWriter().commitSelection(drawn, 'create');

    const [committed] = onlyDispatch().payload.updates.selections as Selection[];
    expect(committed.geometry).toBe('rectangle');
  });

  it('replaces the existing selection on move without forcing activity', () => {
    // The moved selection is deliberately NOT the active one, so both halves of
    // the rule are observable: a move that does not claim activity must leave
    // the pointer on the other selection rather than on the one it dragged.
    const dragged = makeSelection('dragged');
    const active = makeSelection('active');
    seed([dragged, active], active.id);
    const moved = makeGesturePayload('dragged', {
      pos: { x: 20, y: 24, width: 8, height: 6 },
      points: [[{ x: 20, y: 24 }]],
      metadata: { featherRadius: 5, movedAtVersion: 2 },
    });

    mountWriter().commitSelection(moved, 'move');

    const { updates } = onlyDispatch().payload;
    const selections = updates.selections as Selection[];
    // Replaced, not appended: same count, same ids, same order.
    expect(selections).toHaveLength(2);
    expect(selections[0]).toEqual({
      ...moved,
      isActive: false,
      lifecycle: 'committed',
      geometry: 'polygon',
      pos: { x: 20, y: 24, width: 8, height: 6 },
      points: [[{ x: 20, y: 24 }]],
      metadata: { featherRadius: 5, movedAtVersion: 2 },
    });
    expect(selections[1]).toEqual(active);
    // `isActive` is NOT forced to true the way `'create'` forces it, and the
    // active pointer stays on the selection that had it.
    expect(selections[0].isActive).toBe(false);
    expect(updates.activeSelectionId).toBe(active.id);
    expect(updates.selectionDraft).toEqual({ status: 'idle' });
    // A move omits the marker entirely so the store keeps the current one,
    // exactly as the reducer's `updateCommittedSelection` does.
    expect(updates).not.toHaveProperty('selectionCleared');
  });

  it('claims the active pointer on a move that arrives active', () => {
    const dragged = makeSelection('dragged');
    const active = makeSelection('active');
    seed([dragged, active], active.id);
    const moved = makeSelection('dragged', { isActive: true, pos: { x: 3, y: 3, width: 8, height: 6 } });

    mountWriter().commitSelection(moved, 'move');

    const { updates } = onlyDispatch().payload;
    expect(updates.activeSelectionId).toBe(dragged.id);
    expect(updates.selections).toEqual([moved, active]);
  });

  it('records the post-state it publishes, so history and live state cannot disagree', () => {
    seed([], null);
    const drawn = makeGesturePayload('drawn');

    mountWriter().commitSelection(drawn, 'create');

    const { updates, historyItem } = onlyDispatch().payload;
    const { next } = selectionArgs(historyItem);
    expect(next).toEqual({ selections: updates.selections, activeSelectionId: updates.activeSelectionId });
  });

  it('rebases consecutive same-render commits on the latest selection and history state', () => {
    seedWithAppendableTimeline([], null);
    dispatchMock.mockImplementation(applyCommittedEditToMockStore);

    const writer = mountWriter();
    const first = makeGesturePayload('first');
    const second = makeGesturePayload('second');
    act(() => {
      writer.commitSelection(first, 'create');
      writer.commitSelection(second, 'create');
    });

    const firstArgs = selectionArgs(dispatchMock.mock.calls[0][0].payload.historyItem);
    const secondArgs = selectionArgs(dispatchMock.mock.calls[1][0].payload.historyItem);
    expect(secondArgs.previous).toEqual(firstArgs.next);
    expect(secondArgs.next).toMatchObject({
      activeSelectionId: second.id,
      selections: [{ id: first.id }, { id: second.id }],
    });
    expect(storeStateMock.selections.map(({ id }) => id)).toEqual([first.id, second.id]);
    expect(storeStateMock.history).toHaveLength(3);
    expect(storeStateMock.historyIndex).toBe(2);
    expect(storeStateMock.branchRevision).toBe(2);
    expect(appendControl.calls[1].input.timeline).toEqual({
      entries: storeStateMock.history.slice(0, 2),
      cursor: 1,
      branchRevision: 1,
    });
  });

  it('keeps the rebased second edit when its durable planner throws', () => {
    seedWithAppendableTimeline([], null);
    const failure = new Error('second shadow plan failed');
    let dispatchCount = 0;
    dispatchMock.mockImplementation((action) => {
      applyCommittedEditToMockStore(action);
      dispatchCount += 1;
      if (dispatchCount === 1) appendControl.failure = failure;
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const writer = mountWriter();
    const first = makeGesturePayload('first');
    const second = makeGesturePayload('second');

    act(() => {
      writer.commitSelection(first, 'create');
      writer.commitSelection(second, 'create');
    });

    const firstArgs = selectionArgs(dispatchMock.mock.calls[0][0].payload.historyItem);
    const secondAction = dispatchMock.mock.calls[1][0];
    const secondArgs = selectionArgs(secondAction.payload.historyItem);
    expect(secondArgs.previous).toEqual(firstArgs.next);
    expect(secondArgs.next).toMatchObject({
      activeSelectionId: second.id,
      selections: [{ id: first.id }, { id: second.id }],
    });
    expect(secondAction.payload).not.toHaveProperty('durableEntry');
    expect(storeStateMock.selections.map(({ id }) => id)).toEqual([first.id, second.id]);
    expect(storeStateMock.history).toHaveLength(3);
    expect(storeStateMock.historyIndex).toBe(2);
    expect(storeStateMock.branchRevision).toBe(2);
    expect(appendControl.calls).toHaveLength(2);
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      'Unable to plan durable history for a selection commit',
      failure
    );
  });

  it('does not append a duplicate same-render clear after the first clear lands', () => {
    const existing = makeSelection('existing');
    seedWithAppendableTimeline([existing], existing.id);
    dispatchMock.mockImplementation(applyCommittedEditToMockStore);
    const writer = mountWriter();

    act(() => {
      writer.clearSelections();
      writer.clearSelections();
    });

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(storeStateMock.selections).toEqual([]);
    expect(storeStateMock.activeSelectionId).toBeNull();
    expect(storeStateMock.selectionCleared).toEqual({ status: 'cleared', version: 1 });
    expect(storeStateMock.history).toHaveLength(2);
    expect(storeStateMock.historyIndex).toBe(1);
    expect(storeStateMock.branchRevision).toBe(1);
  });

  it('builds Select All from the latest same-render selection and preserves its active id', () => {
    seedWithAppendableTimeline([], null);
    dispatchMock.mockImplementation(applyCommittedEditToMockStore);
    const writer = mountWriter();
    const first = makeGesturePayload('first');

    act(() => {
      writer.commitSelection(first, 'create');
      writer.selectAll();
    });

    const secondArgs = selectionArgs(dispatchMock.mock.calls[1][0].payload.historyItem);
    const selected = (secondArgs.next as SelectionSnapshot).selections;
    expect(secondArgs.previous).toMatchObject({ activeSelectionId: first.id, selections: [{ id: first.id }] });
    expect(selected).toHaveLength(1);
    expect(selected[0]?.id).toBe(first.id);
    expect(selected[0]?.pos).toEqual({ x: 0, y: 0, width: size.width, height: size.height });
    expect(storeStateMock.selections.map(({ id }) => id)).toEqual([first.id]);
    expect(storeStateMock.activeSelectionId).toBe(first.id);
    expect(storeStateMock.history).toHaveLength(3);
  });
});

/**
 * The recorded `before` state must be a VALUE, not a reference into the store's
 * live `selections` array.
 *
 * Nothing in production mutates that array in place today — every selection
 * transition in the reducer replaces it wholesale — so this is the invariant
 * rather than a reproduction of a live defect: the writers hand the array
 * straight to `selectionSnapshot`, which deep-copies `points`, `pos` and
 * `metadata`, and history reads the baseline back much later (undo replays the
 * whole timeline; the durable conversion reads the same args). An alias would
 * make the recorded "before" state a function of whatever the store does next.
 *
 * The mutation below is therefore simulated rather than observed: it stands for
 * any future in-place write, and it is what an alias would fail.
 *
 * TWO copies stand between the store and the record, and these cases cannot tell
 * them apart: `selectionSnapshot` above, and `cloneArgs` in `createHistoryItem`.
 * Removing either one alone leaves every case here green — measured, not
 * assumed. So this block pins that the recorded baseline is a VALUE; it does not
 * pin WHICH of the two makes it one. `selection-baseline.test.ts` is what pins
 * `selectionSnapshot`, with `not.toBe` on `points`, `pos` and `metadata` and
 * `Object.isFrozen` on the snapshot and its array.
 */
describe('useSelectionHistory recorded baseline is a value, not a live reference', () => {
  it('survives an in-place write to the store array after a clear', () => {
    const existing = makeSelection('existing');
    const live = [existing];
    seed(live, existing.id);

    mountWriter().clearSelections();

    const { previous } = selectionArgs(onlyDispatch().payload.historyItem);
    const recorded = previous as SelectionSnapshot;
    // Not the store's array, and not the store's `Selection` records either.
    expect(recorded.selections).not.toBe(live);
    expect(recorded.selections[0]).not.toBe(existing);

    // The retroactive rewrite an alias would suffer. `live[0]` IS `existing`,
    // so the expectation below is a freshly built record rather than that
    // mutated one.
    live.push(makeSelection('later'));
    live[0]!.pos.x = 999;
    live[0]!.points[0]![0]!.x = 999;
    (live[0]!.metadata as { featherRadius: number }).featherRadius = 999;

    expect(recorded.selections).toHaveLength(1);
    expect(recorded.selections[0]).toEqual(makeSelection('existing'));
  });

  it('survives an in-place write to the store array after a create', () => {
    const existing = makeSelection('existing');
    const live = [existing];
    seed(live, existing.id);

    mountWriter().commitSelection(makeGesturePayload('drawn'), 'create');

    const { previous } = selectionArgs(onlyDispatch().payload.historyItem);
    const recorded = previous as SelectionSnapshot;
    expect(recorded.selections).not.toBe(live);
    expect(recorded.selections[0]).not.toBe(existing);

    live.push(makeSelection('later'));
    live[0]!.pos.x = 999;

    expect(recorded.selections).toHaveLength(1);
    expect(recorded.selections[0]).toEqual(makeSelection('existing'));
  });

  it('hands the durable plan a baseline that is not the store array either', () => {
    // The same object is passed as `currentSelections`, so an alias here would
    // reach the durable `before` as well as the legacy arg.
    const existing = makeSelection('existing');
    const live = [existing];
    seedWithAppendableTimeline(live, existing.id);

    mountWriter().clearSelections();

    expect(appendControl.calls[0].result?.durableEntry?.operation).toMatchObject({
      kind: 'set-selection',
      before: { selections: [existing], activeSelectionId: existing.id },
    });
    // `toMatchObject` does not narrow, so the `set-selection` member the assertion
    // above just proved is the one being read is named here rather than assumed.
    const before = (
      appendControl.calls[0].result?.durableEntry?.operation as Extract<DurableOperation, { kind: 'set-selection' }>
    ).before as SelectionSnapshot;
    expect(before.selections).not.toBe(live);
    live.push(makeSelection('later'));
    expect(before.selections).toHaveLength(1);
  });
});

describe('useSelectionHistory selectAll', () => {
  it('replaces every existing selection with one active canvas-sized rectangle in one edit', () => {
    const first = makeSelection('first', { isActive: false });
    const second = makeSelection('second');
    seed([first, second], second.id);

    mountWriter().selectAll();

    const action = onlyDispatch();
    const selections = action.payload.updates.selections as Selection[];
    expect(selections).toHaveLength(1);
    expect(selections[0]).toMatchObject({
      isActive: true,
      lifecycle: 'committed',
      geometry: 'rectangle',
      pos: { x: 0, y: 0, width: size.width, height: size.height },
    });
    expect(action.payload.updates.activeSelectionId).toBe(selections[0].id);
    expect(action.payload.updates.selectionCleared).toBeNull();

    const { previous, next } = selectionArgs(action.payload.historyItem);
    expect(previous).toEqual({ selections: [first, second], activeSelectionId: second.id });
    expect(next).toEqual({ selections, activeSelectionId: selections[0].id });
  });

  it('offsets the rectangle by the document frame, as a marquee drag does', () => {
    seed([], null);
    storeStateMock.documentFrame = { x: 10, y: -4, ...size };

    mountWriter().selectAll();

    const [selection] = onlyDispatch().payload.updates.selections as Selection[];
    expect(selection.pos).toEqual({ x: 10, y: -4, width: size.width, height: size.height });
  });

  it('appends nothing when the whole canvas is already the only selection', () => {
    seed([], null);
    mountWriter().selectAll();
    const [selection] = onlyDispatch().payload.updates.selections as Selection[];

    dispatchMock.mockClear();
    seed([selection], selection.id);
    mountWriter().selectAll();

    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('appends nothing for an empty canvas, which has no rectangle to select', () => {
    seed([], null);
    storeStateMock.totalSize = { width: 0, height: 0 };

    mountWriter().selectAll();

    expect(dispatchMock).not.toHaveBeenCalled();
  });
});
