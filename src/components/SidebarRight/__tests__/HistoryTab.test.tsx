import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import HistoryTab from '../HistoryTab.tsx';
import { isActivatableTarget } from '@/util/activatable-target.ts';
import { historyOperationIconName } from '../history-operation-icon-name.ts';
import type { HistoryItem } from '@/contexts/history-types.ts';
import { getHistoryItemTitle, selectHistoryPanelProjection } from '@/contexts/useHistory.ts';
import { durableEntryProvenance, durableEntryTitle } from '@/contexts/history-provenance.ts';
import {
  DURABLE_SCHEMA_VERSION,
  type DurableDocument,
  type DurableHistoryEntry,
  type SelectionSnapshot,
} from '@/contexts/history-model.ts';
import {
  NEW_LAYER_ACTION,
  RENAME_LAYER_ACTION,
  SELECTION_ACTION,
  SET_LAYER_OPACITY_ACTION,
  TOOL_ACTION,
  HIDE_LAYER_ACTION,
} from '@/util/constants.ts';
import { createMockHistoryItem } from '@/__tests__/fixtures/history.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  isDocumentOperationHeld,
  releaseDocumentOperation,
  resetDocumentGestures,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
} from '../../../hooks/document-gesture.ts';

vi.mock('../../Icons/EyeIcon.tsx', () => ({
  EyeIcon: ({ open }: { open: boolean }) => <span data-testid="eye-icon" data-open={open} />,
}));

const mockHistory: HistoryItem[] = [
  createMockHistoryItem({ id: 'hist-1', actionName: RENAME_LAYER_ACTION, args: { name: 'Layer 1' } }),
  createMockHistoryItem({ id: 'hist-2', actionName: TOOL_ACTION, args: { toolName: 'brush' } }),
  createMockHistoryItem({ id: 'hist-3', actionName: HIDE_LAYER_ACTION }),
];

const mockStore = {
  documentId: 'doc-1',
  documentRevision: 0,
  history: mockHistory,
  historyIndex: 1,
  layers: {
    'layer-1': {
      id: 'layer-1',
      name: 'Layer 1',
      visible: true,
      opacity: 1,
      isBedrock: false,
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 100 },
    },
  },
  activeLayerId: 'layer-1',
  totalSize: { width: 100, height: 100 },
  selections: [],
  activeSelectionId: null,
  branchRevision: 0,
  hasUnsavedChanges: false,
  deletedLayers: {},
  canvasRef: { current: null },
};

const { useStore } = vi.hoisted(() => ({
  useStore: vi.fn(),
}));

const { useHistory } = vi.hoisted(() => ({
  useHistory: vi.fn(),
}));

vi.mock('@/contexts/StoreContext.tsx', () => ({
  useStore,
}));

vi.mock('@/contexts/useHistory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/contexts/useHistory.ts')>();
  return {
    ...actual,
    useHistory,
  };
});

const renameTitle = getHistoryItemTitle(mockHistory[0]);
const toolTitle = getHistoryItemTitle(mockHistory[1]);
const hideTitle = getHistoryItemTitle(mockHistory[2]);
const historyTarget = (historyId: string) => ({ historyId, documentId: 'doc-1', documentRevision: 0 });

const emptySelectionSnapshot = (): SelectionSnapshot => ({ selections: [], activeSelectionId: null });

/**
 * Builds the `useHistory` return the component consumes, deriving its
 * `historyPanelProjection` through the REAL `selectHistoryPanelProjection` so the rows
 * rendered by the component come from the same projection code path the app uses. Tests
 * that assert on the rewind/toggle spies inject them; everything else gets fresh spies.
 */
function buildReturn(
  store: { history: readonly HistoryItem[]; historyIndex: number },
  spies: { resetHistoryTo?: ReturnType<typeof vi.fn>; toggleDisabled?: ReturnType<typeof vi.fn> } = {}
) {
  const historyPanelProjection = selectHistoryPanelProjection({
    history: store.history,
    historyIndex: store.historyIndex,
    documentId: 'doc-1',
    documentRevision: 0,
    branchRevision: 0,
    durableStatus: undefined,
    durableDocument: undefined,
  });
  return {
    resetHistoryTo: spies.resetHistoryTo ?? vi.fn(),
    toggleDisabled: spies.toggleDisabled ?? vi.fn(),
    historyPanelProjection,
  };
}

/** A `DurableDocument` whose entries mirror a legacy timeline 1:1. */
function buildDurableEntry(item: HistoryItem): DurableHistoryEntry {
  return {
    id: item.id,
    schemaVersion: DURABLE_SCHEMA_VERSION,
    enabled: !item.disabled,
    provenance: durableEntryProvenance(item),
    operation: {
      kind: 'set-selection',
      before: emptySelectionSnapshot(),
      after: emptySelectionSnapshot(),
    },
  };
}

function buildCompleteDurableDocument(history: readonly HistoryItem[], historyIndex: number): DurableDocument {
  return {
    documentId: 'doc-1',
    documentRevision: 0,
    branchRevision: 0,
    durableRevision: 1,
    baseline: {
      frame: { x: 0, y: 0, width: 100, height: 100 },
      layers: [],
      selections: emptySelectionSnapshot(),
      activeLayerId: null,
    },
    history: history.map(buildDurableEntry),
    cursor: historyIndex,
  };
}

// The gesture slot is module-level and outlives every mount, so a case that
// leaked a claim would refuse every later click in this file, and one failure
// would read as a failure in all of them. Cleared on the way in AND on the way
// out; the gate suite below pins that the reset actually does it.
beforeEach(() => {
  resetDocumentGestures();
});

afterEach(() => {
  resetDocumentGestures();
});

describe('HistoryTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.mockReturnValue([mockStore, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(mockStore));
  });

  it('renders "No history yet" when history is empty', () => {
    const store = { ...mockStore, history: [], historyIndex: -1 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);
    expect(screen.getByText('No history yet.')).toBeInTheDocument();
  });

  it('renders history items oldest first and newest last, as Photoshop does', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect([renameTitle, toolTitle, hideTitle]).toEqual([RENAME_LAYER_ACTION, 'brush', HIDE_LAYER_ACTION]);
    expect(items[0]).toHaveTextContent(renameTitle);
    expect(items[1]).toHaveTextContent(toolTitle);
    expect(items[2]).toHaveTextContent(hideTitle);
    expect(items.map((item) => item.dataset.historyId)).toEqual(['hist-1', 'hist-2', 'hist-3']);
  });

  it('keeps regular history rows text-only', () => {
    render(<HistoryTab />);
    expect(screen.queryByTestId('layer-thumbnail')).toBeNull();
  });

  it('gives selection changes meaningful history titles', () => {
    expect(
      getHistoryItemTitle(
        createMockHistoryItem({
          actionName: SELECTION_ACTION,
          args: {
            previousSelectionState: { selections: [{ id: 'selection-1' }], activeSelectionId: 'selection-1' },
            nextSelectionState: { selections: [], activeSelectionId: null },
          },
        })
      )
    ).toBe('deselect');
    expect(
      getHistoryItemTitle(
        createMockHistoryItem({
          actionName: SELECTION_ACTION,
          args: {
            previousSelectionState: { selections: [], activeSelectionId: null },
            nextSelectionState: { selections: [{ id: 'selection-1' }], activeSelectionId: 'selection-1' },
          },
        })
      )
    ).toBe('change selection');
  });

  it.each([
    ['args are absent', undefined],
    ['the next snapshot is absent', {}],
    ['the next snapshot is not an object', { nextSelectionState: 42 }],
    ['the next snapshot has no selection list', { nextSelectionState: {} }],
  ] as const)('uses the generic title when %s', (_case, args) => {
    expect(getHistoryItemTitle(createMockHistoryItem({ actionName: SELECTION_ACTION, args }))).toBe('selection');
  });

  it('gives opacity changes a meaningful history title', () => {
    const item = createMockHistoryItem({
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 0.42 },
    });
    expect(getHistoryItemTitle(item)).toBe('set layer opacity');
  });

  it('highlights current history item', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items[1]).toHaveClass('bg-blue-50');
  });

  it('shows disabled items with opacity', () => {
    const disabledHistory = [
      createMockHistoryItem({ id: 'hist-1', disabled: true }),
      createMockHistoryItem({ id: 'hist-2' }),
    ];
    const store = { ...mockStore, history: disabledHistory, historyIndex: 1 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    // items[0] = hist-1 (originalIndex 0), disabled -> opacity-45
    // items[1] = hist-2 (originalIndex 1), active -> opacity-100
    expect(items[0]).toHaveClass('opacity-45');
    expect(items[1]).not.toHaveClass('opacity-45');
  });

  it('shows inactive items with opacity-50', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    // items[2] = hist-3 (originalIndex 2), not active (2 > 1) -> opacity-50
    // items[0] = hist-1 (originalIndex 0), active (0 <= 1) -> opacity-100
    expect(items[2]).toHaveClass('opacity-50');
    expect(items[0]).toHaveClass('opacity-100');
  });

  it('calls resetHistoryTo on item click', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    // items[2] is the newest entry, hist-3, now the last row.
    fireEvent.click(items[2]);
    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget('hist-3'));
  });

  it('toggles disabled state on eye button click', () => {
    const toggleDisabled = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { toggleDisabled }));
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    const eyeButton = items[2].querySelector('button');
    fireEvent.click(eyeButton!);
    expect(toggleDisabled).toHaveBeenCalledWith('hist-3');
  });

  it('shows eye icon open for enabled items', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    const eyeIcons = items.map((item) => item.querySelector('[data-testid="eye-icon"]'));
    expect(eyeIcons[0]).toBeInTheDocument();
    expect(eyeIcons[0]).toHaveAttribute('data-open', 'true');
    expect(eyeIcons[1]).toBeInTheDocument();
    expect(eyeIcons[1]).toHaveAttribute('data-open', 'true');
    expect(eyeIcons[2]).toBeInTheDocument();
    expect(eyeIcons[2]).toHaveAttribute('data-open', 'true');
  });

  it('shows eye icon closed for disabled items', () => {
    const disabledHistory = [createMockHistoryItem({ id: 'hist-1', disabled: true })];
    const store = { ...mockStore, history: disabledHistory, historyIndex: 0 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    const eyeIcon = items[0].querySelector('[data-testid="eye-icon"]');
    expect(eyeIcon).toBeInTheDocument();
    expect(eyeIcon).toHaveAttribute('data-open', 'false');
  });

  it('stops propagation on eye button click', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    const eyeButton = items[0].querySelector('button');
    fireEvent.click(eyeButton!);
    expect(resetHistoryTo).not.toHaveBeenCalled();
  });

  it('shows current state indicator', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items[1]).toHaveTextContent('👈');
  });

  it('applies correct styling classes', () => {
    render(<HistoryTab />);
    const container = screen.getByRole('list').parentElement!;
    expect(container).toHaveClass('flex');
    expect(container).toHaveClass('flex-col');
    expect(container).toHaveClass('gap-2');
    expect(container).toHaveClass('h-full');
  });

  it('applies correct list item classes for active item', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items[1]).toHaveClass('bg-blue-50');
    expect(items[1]).toHaveClass('shadow-[inset_3px_0_0_0_var(--color-blue-500)]');
  });

  it('applies correct list item classes for inactive items', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveClass('bg-transparent');
    expect(items[2]).toHaveClass('bg-transparent');
  });

  it('handles single history item', () => {
    const singleHistory = [createMockHistoryItem({ id: 'hist-1' })];
    const store = { ...mockStore, history: singleHistory, historyIndex: 0 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent(NEW_LAYER_ACTION);
  });

  it('shows tooltip on list items', () => {
    render(<HistoryTab />);
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveAttribute('title', 'Click to go back to this state');
  });
});

/**
 * `mockHistory` is rendered oldest-first, and its three titles are distinct, so the visible
 * title doubles as a stable handle for asserting which store index a row maps to.
 */
function getItemByTitle(title: string): HTMLElement {
  const item = screen.getByText(title).closest('li');
  if (!item) throw new Error(`no history item titled ${title}`);
  return item;
}

describe('HistoryTab row behaviour', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.mockReturnValue([mockStore, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(mockStore));
  });

  it.each([
    [hideTitle, 'hist-3'],
    [toolTitle, 'hist-2'],
    [renameTitle, 'hist-1'],
  ])('resets history to the stable row identity behind %s', (title, expectedHistoryId) => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);

    fireEvent.click(getItemByTitle(title));

    expect(resetHistoryTo).toHaveBeenCalledTimes(1);
    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget(expectedHistoryId));
  });

  it('still resets history when the clicked item is disabled', () => {
    const resetHistoryTo = vi.fn();
    const history = [createMockHistoryItem({ id: 'hist-1', disabled: true })];
    const store = { ...mockStore, history, historyIndex: 0 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store, { resetHistoryTo }));
    render(<HistoryTab />);

    fireEvent.click(screen.getByRole('listitem'));

    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget('hist-1'));
  });

  it.each([
    ['an enabled item', false, 'Disable history item'],
    ['a disabled item', true, 'Enable history item'],
  ])('titles the eye control of %s', (_label, disabled, expectedTitle) => {
    const history = [createMockHistoryItem({ id: 'hist-1', disabled })];
    const store = { ...mockStore, history, historyIndex: 0 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);

    const eyeButton = within(screen.getByRole('listitem')).getByRole('button');
    expect(eyeButton).toHaveAttribute('title', expectedTitle);
  });

  it('marks only the item at historyIndex as the current state', () => {
    render(<HistoryTab />);

    const currentMarkers = screen.getAllByTitle('Current state');
    expect(currentMarkers).toHaveLength(1);
    expect(getItemByTitle(toolTitle)).toContainElement(currentMarkers[0]);
    expect(getItemByTitle(hideTitle)).not.toContainElement(currentMarkers[0]);
  });

  it('marks no item as current when historyIndex points past the end of the list', () => {
    const store = { ...mockStore, historyIndex: 99 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);

    expect(screen.queryByTitle('Current state')).toBeNull();
    for (const item of screen.getAllByRole('listitem')) {
      // every stored index is still `<= historyIndex`, so all of them count as reachable
      expect(item).toHaveClass('opacity-100');
    }
  });

  it('keeps a redoable future item inert-looking while older items stay active', () => {
    const store = { ...mockStore, historyIndex: 0 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);

    expect(getItemByTitle(renameTitle)).toHaveClass('opacity-100');
    expect(getItemByTitle(toolTitle)).toHaveClass('opacity-50');
    expect(getItemByTitle(hideTitle)).toHaveClass('opacity-50');
  });

  it('renders no list at all when history is empty', () => {
    const store = { ...mockStore, history: [], historyIndex: -1 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
    render(<HistoryTab />);

    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  // PEWORK-1861. The row stays a list item: a button role would take its name from the entry and collide with the
  // commands of the same name.
  it.each(['Enter', ' '])('lets a keyboard user focus a history row and activate it with "%s"', (key) => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);

    const row = getItemByTitle(toolTitle);
    expect(row).toHaveAttribute('tabindex', '0');
    expect(row).toHaveAttribute('aria-current', 'step');
    // Canvas tools yield Enter to it, and a canvas press that keeps focus releases it.
    expect(isActivatableTarget(row)).toBe(true);

    expect(fireEvent.keyDown(row, { key }), 'the key is consumed').toBe(false);

    expect(resetHistoryTo).toHaveBeenCalledExactlyOnceWith(historyTarget('hist-2'));
  });

  it('leaves the eye button, a held key and a modified key alone', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);
    const row = getItemByTitle(toolTitle);

    fireEvent.keyDown(within(row).getByRole('button'), { key: 'Enter' });
    fireEvent.keyDown(row, { key: 'Enter', repeat: true });
    fireEvent.keyDown(row, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(row, { key: 'a' });

    expect(resetHistoryTo).not.toHaveBeenCalled();
  });
});

/**
 * The keyboard gate (`useKeyboardEvents.tsx:134`) refuses document-mutating
 * shortcuts while a pointer gesture owns the document, and the Undo/Redo buttons
 * were closed off in the same change class afterwards (`HistoryControls.tsx`,
 * `MobileHeader.tsx`). The history tab is the third way into the same
 * `APPLY_HISTORY_REPLAY`, and BOTH of its controls reached it ungated.
 *
 * Inside a gesture's window the replay is destructive. `resetHistoryTo` replays
 * `selections` from the SAME `history` array, so `history.length` never moves and
 * the pending commit's `entries.slice(0, cursor + 1)` truncates the redo tail
 * with no other symptom; `toggleDisabled` loses the same tail and takes a
 * visibility flag with it. A single pointer cannot reach it — the pointer is
 * captured by the tool area — so the window is reachable only by a second pointer.
 *
 * The refusal belongs in these handlers, at the input layer: no dispatch, so
 * nothing appends, so nothing truncates. It deliberately does NOT come from a
 * `disabled` attribute either way — every case below claims the gesture AFTER
 * render, and `disabled` is read at render time, so a render-time read could not
 * see the claim at all, and a control disabled by a mid-gesture render would stay
 * disabled after the release. The "is still enabled" assertions are there so a
 * `disabled` solution cannot pass these cases.
 */
/** The claim moved from a pointer to a pending edit, which records its own abort. */
const holdPendingEdit = () => {
  claimDocumentGesture('paint-stroke', 1);
  let ticket: symbol | null = null;
  const abort = vi.fn(() => releaseDocumentOperation(ticket!));
  ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort });
  return abort;
};

describe('HistoryTab document gesture gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.mockReturnValue([mockStore, vi.fn()]);
  });

  /** The row's own enable/disable control, which is a real `<button>`. */
  const eyeControl = (row: HTMLElement) => within(row).getByRole('button');

  it('refuses to rewind to a history entry while a document gesture is open, because the release-time commit would truncate the redo tail', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);

    // Claimed after render, which is the whole point: the slot raises no re-render,
    // so a `disabled` expression would not have seen this.
    claimDocumentGesture('rectangular-selection', 1);
    expect(isDocumentGestureOpen()).toBe(true);

    fireEvent.click(getItemByTitle(hideTitle));

    expect(resetHistoryTo).not.toHaveBeenCalled();
  });

  it('rewinding while a pending edit holds the claim is refused and said, and the edit is left running (PEWORK-1633)', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);
    const abort = holdPendingEdit();
    const said = vi.fn();
    const off = subscribeHeldOperationRefusal(said);

    fireEvent.click(getItemByTitle(hideTitle));
    off();

    expect(abort).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(true);
    expect(isDocumentOperationHeld()).toBe(true);
    expect(said).toHaveBeenCalledTimes(1);
    expect(resetHistoryTo).not.toHaveBeenCalled();
  });

  it('refuses to toggle a history entry enabled state while a document gesture is open, for the same reason', () => {
    const resetHistoryTo = vi.fn();
    const toggleDisabled = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo, toggleDisabled }));
    render(<HistoryTab />);

    claimDocumentGesture('layer-transform', 2);
    fireEvent.click(eyeControl(getItemByTitle(hideTitle)));

    expect(toggleDisabled).not.toHaveBeenCalled();
    // `stopPropagation` runs before the gate, so a refused eye click still does not
    // travel to the row and rewind behind it.
    expect(resetHistoryTo).not.toHaveBeenCalled();
  });

  it('leaves the row and its enable control enabled while a gesture is open, so the refusal is the handler and not an attribute', () => {
    useHistory.mockReturnValue(buildReturn(mockStore));
    render(<HistoryTab />);

    const row = getItemByTitle(hideTitle);
    claimDocumentGesture('brush-stroke', 3);

    expect(eyeControl(row)).toBeEnabled();
    expect(row).not.toHaveAttribute('disabled');
    expect(row).not.toHaveAttribute('aria-disabled');
  });

  it('rewinds with no gesture open, so the gate refuses only while a gesture owns the document', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);
    expect(isDocumentGestureOpen()).toBe(false);

    fireEvent.click(getItemByTitle(toolTitle));

    expect(resetHistoryTo).toHaveBeenCalledTimes(1);
    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget('hist-2'));
  });

  it('toggles with no gesture open, so the gate refuses only while a gesture owns the document', () => {
    const toggleDisabled = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { toggleDisabled }));
    render(<HistoryTab />);
    expect(isDocumentGestureOpen()).toBe(false);

    fireEvent.click(eyeControl(getItemByTitle(hideTitle)));

    expect(toggleDisabled).toHaveBeenCalledTimes(1);
    expect(toggleDisabled).toHaveBeenCalledWith('hist-3');
  });

  it('rewinds again once resetDocumentGestures drops the claim, so the gate is a window and not a latch', () => {
    const resetHistoryTo = vi.fn();
    useHistory.mockReturnValue(buildReturn(mockStore, { resetHistoryTo }));
    render(<HistoryTab />);

    claimDocumentGesture('polygon-selection', 4);
    fireEvent.click(getItemByTitle(toolTitle));
    expect(resetHistoryTo).not.toHaveBeenCalled();

    resetDocumentGestures();
    expect(isDocumentGestureOpen()).toBe(false);
    fireEvent.click(getItemByTitle(toolTitle));

    expect(resetHistoryTo).toHaveBeenCalledTimes(1);
    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget('hist-2'));
  });
});

describe('HistoryTab durable historyPanelProjection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.mockReturnValue([mockStore, vi.fn()]);
  });

  it('supplies the durable title/row state from a complete durable projection', () => {
    const durableDocument = buildCompleteDurableDocument(mockHistory, mockStore.historyIndex);
    const projection = selectHistoryPanelProjection({
      history: mockHistory,
      historyIndex: mockStore.historyIndex,
      documentId: durableDocument.documentId,
      documentRevision: durableDocument.documentRevision,
      branchRevision: durableDocument.branchRevision,
      durableStatus: 'current',
      durableDocument,
    });
    // A complete, consistent durable document is admitted.
    expect(projection.source).toBe('durable');

    const resetHistoryTo = vi.fn();
    const toggleDisabled = vi.fn();
    useHistory.mockReturnValue({ resetHistoryTo, toggleDisabled, historyPanelProjection: projection });
    render(<HistoryTab />);

    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    // Rows carry the durable-derived titles (admission requires them to equal the legacy title), oldest first.
    expect(items[0]).toHaveTextContent(durableEntryTitle(durableEntryProvenance(mockHistory[0])) ?? '');
    expect(items[1]).toHaveTextContent(durableEntryTitle(durableEntryProvenance(mockHistory[1])) ?? '');
    expect(items[2]).toHaveTextContent(durableEntryTitle(durableEntryProvenance(mockHistory[2])) ?? '');

    // historyIndex === 1 marks the middle entry as the current state.
    expect(items[1]).toHaveClass('bg-blue-50');
    expect(screen.getByText('👈')).toHaveAttribute('title', 'Current state');

    // Dispatch still flows through the row's own originalIndex and item id: the last row is the newest entry.
    fireEvent.click(items[2]);
    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget('hist-3'));

    fireEvent.click(within(items[2]).getByRole('button'));
    expect(toggleDisabled).toHaveBeenCalledWith('hist-3');
  });

  it('renders the complete legacy fallback when the durable document is incomplete and still dispatches legacy indices/IDs', () => {
    // Present and "current", but incomplete: two entries against three legacy items,
    // so the length-mismatch guard rejects admission and the panel falls back.
    const incompleteDurable = {
      ...buildCompleteDurableDocument(mockHistory, mockStore.historyIndex),
      history: mockHistory.slice(0, 2).map(buildDurableEntry),
    };
    const projection = selectHistoryPanelProjection({
      history: mockHistory,
      historyIndex: mockStore.historyIndex,
      documentId: incompleteDurable.documentId,
      documentRevision: incompleteDurable.documentRevision,
      branchRevision: incompleteDurable.branchRevision,
      durableStatus: 'current',
      durableDocument: incompleteDurable,
    });
    expect(projection.source).toBe('legacy');

    const resetHistoryTo = vi.fn();
    const toggleDisabled = vi.fn();
    useHistory.mockReturnValue({ resetHistoryTo, toggleDisabled, historyPanelProjection: projection });
    render(<HistoryTab />);

    // The complete legacy set renders (three rows), not the partial two-entry durable slice.
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent(renameTitle);
    expect(items[2]).toHaveTextContent(hideTitle);

    // Rewind/toggle target the legacy originalIndex and the legacy item id.
    fireEvent.click(items[2]);
    expect(resetHistoryTo).toHaveBeenCalledWith(historyTarget('hist-3'));

    fireEvent.click(within(items[2]).getByRole('button'));
    expect(toggleDisabled).toHaveBeenCalledWith('hist-3');
  });
});

/**
 * Where the list's rows are in the list's box. jsdom lays nothing out, so these tests give the list one:
 * rows 24px tall 4px apart, a 120px box 100px down the page, and a scroll offset that is clamped to the content
 * as a browser clamps it. A row's rectangle is derived from the list's CURRENT `scrollTop`, so what the
 * assertions read is where the row would be after the panel's own scrolling, not that a method was called.
 */
const ROW_HEIGHT = 24;
const ROW_GAP = 4;
const BOX_HEIGHT = 120;
const BOX_TOP = 100;

function rectangle(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({}) };
}

/** Whether the panel is laid out: a hidden panel (display: none) reports a zero rectangle for everything in it. */
const layout = { hidden: false };

/** Every ResizeObserver the panel has made, so a test can say "the list was resized" the way a browser does. */
const observers: { callback: ResizeObserverCallback; observed: Element[]; disconnected: boolean }[] = [];

function installResizeObserver(): () => void {
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    private readonly record: { callback: ResizeObserverCallback; observed: Element[]; disconnected: boolean };
    constructor(callback: ResizeObserverCallback) {
      this.record = { callback, observed: [], disconnected: false };
      observers.push(this.record);
    }
    observe(element: Element) {
      this.record.observed.push(element);
    }
    unobserve() {}
    disconnect() {
      this.record.disconnected = true;
    }
  } as unknown as typeof ResizeObserver;
  return () => {
    globalThis.ResizeObserver = original;
    observers.length = 0;
  };
}

/** The list changes size, as it does when a hidden panel is shown. */
function resizeList() {
  act(() => {
    for (const record of observers) if (!record.disconnected) record.callback([], {} as ResizeObserver);
  });
}

function installListLayout(): () => void {
  layout.hidden = false;
  const offsets = new WeakMap<Element, number>();
  const furthest = (list: Element) => Math.max(0, list.children.length * (ROW_HEIGHT + ROW_GAP) - ROW_GAP - BOX_HEIGHT);
  Object.defineProperty(HTMLUListElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLUListElement) {
      return Math.min(offsets.get(this) ?? 0, furthest(this));
    },
    set(this: HTMLUListElement, value: number) {
      offsets.set(this, Math.min(Math.max(value, 0), furthest(this)));
    },
  });
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  const boxes = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (layout.hidden) return rectangle(0, 0);
    if (this instanceof HTMLUListElement) return rectangle(BOX_TOP, BOX_HEIGHT);
    const list = this.parentElement;
    if (this instanceof HTMLLIElement && list instanceof HTMLUListElement) {
      const place = Array.from(list.children).indexOf(this);
      return rectangle(BOX_TOP + place * (ROW_HEIGHT + ROW_GAP) - list.scrollTop, ROW_HEIGHT);
    }
    return rectangle(0, 0);
  });
  return () => {
    boxes.mockRestore();
    delete (HTMLUListElement.prototype as unknown as Record<string, unknown>).scrollTop;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
    expect(scrollIntoView).not.toHaveBeenCalled();
  };
}

describe('HistoryTab order and what stays in view', () => {
  let removeLayout: () => void;

  const entries = (count: number, prefix = 'e') =>
    Array.from({ length: count }, (_, place) =>
      createMockHistoryItem({
        id: `${prefix}${String(place + 1).padStart(2, '0')}`,
        actionName: TOOL_ACTION,
        args: { toolName: 'brush' },
      })
    );

  const show = (history: readonly HistoryItem[], historyIndex: number, documentId = 'doc-1') => {
    const store = { ...mockStore, documentId, history, historyIndex };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store));
  };

  const list = () => screen.getByRole('list') as HTMLUListElement;
  const row = (id: string) => {
    const found = list().querySelector<HTMLElement>(`[data-history-id="${id}"]`);
    if (!found) throw new Error(`no row for ${id}`);
    return found;
  };
  const inView = (id: string) => {
    const box = list().getBoundingClientRect();
    const rect = row(id).getBoundingClientRect();
    return rect.top >= box.top && rect.bottom <= box.bottom;
  };
  const shownIds = () => screen.getAllByRole('listitem').map((item) => item.dataset.historyId);

  beforeEach(() => {
    vi.clearAllMocks();
    removeLayout = installListLayout();
  });

  afterEach(() => {
    removeLayout();
  });

  it('lists thirty entries from the oldest to the newest by entry id, without reordering what it was given', () => {
    const history = Object.freeze(entries(30));
    const store = { ...mockStore, history, historyIndex: 29 };
    useStore.mockReturnValue([store, vi.fn()]);
    const supplied = buildReturn(store);
    // A frozen row list throws on an in-place reverse or sort, so a panel that reorders what it was given fails here.
    Object.freeze(supplied.historyPanelProjection.rows);
    useHistory.mockReturnValue(supplied);

    render(<HistoryTab />);

    expect(shownIds()).toEqual(history.map((item) => item.id));
    expect(shownIds()[0]).toBe('e01');
    expect(shownIds()[29]).toBe('e30');
  });

  it('rewinds to the entry a row is made from, whatever place the row has in the list', () => {
    const resetHistoryTo = vi.fn();
    const store = { ...mockStore, history: entries(30), historyIndex: 29 };
    useStore.mockReturnValue([store, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(store, { resetHistoryTo }));
    render(<HistoryTab />);

    fireEvent.click(row('e01'));
    fireEvent.click(row('e17'));
    fireEvent.click(row('e30'));

    expect(resetHistoryTo.mock.calls.map(([target]) => target.historyId)).toEqual(['e01', 'e17', 'e30']);
  });

  it('shows the newest entry at the bottom of the box when the list first appears', () => {
    show(entries(30), 29);
    render(<HistoryTab />);

    expect(inView('e30')).toBe(true);
    expect(list().scrollTop).toBe(30 * (ROW_HEIGHT + ROW_GAP) - ROW_GAP - BOX_HEIGHT);
  });

  it('shows the current entry when the list first appears with the cursor in the middle', () => {
    show(entries(30), 14);
    render(<HistoryTab />);

    expect(inView('e15')).toBe(true);
    expect(row('e15')).toContainElement(screen.getByTitle('Current state'));
  });

  it('moves a row that undo took out of the box to its nearest edge, and leaves one that is in the box alone', () => {
    show(entries(30), 29);
    const { rerender } = render(<HistoryTab />);
    const atBottom = list().scrollTop;

    show(entries(30), 28);
    rerender(<HistoryTab />);
    expect(list().scrollTop).toBe(atBottom);
    expect(inView('e29')).toBe(true);

    show(entries(30), 20);
    rerender(<HistoryTab />);
    expect(inView('e21')).toBe(true);
    // Above the box, so its top meets the box's top: the shortest move.
    expect(row('e21').getBoundingClientRect().top).toBe(BOX_TOP);

    show(entries(30), 0);
    rerender(<HistoryTab />);
    expect(inView('e01')).toBe(true);
    expect(list().scrollTop).toBe(0);

    show(entries(30), 29);
    rerender(<HistoryTab />);
    expect(inView('e30')).toBe(true);
    expect(list().scrollTop).toBe(atBottom);
  });

  it('moves a row that is partly in the box just far enough to show all of it, and does not move for one that is fully in it', () => {
    show(entries(30), 29);
    const { rerender } = render(<HistoryTab />);
    // At 310 the rows e13..e15 are whole in the box, e12 is cut at its top and e16 at its bottom.
    list().scrollTop = 310;

    show(entries(30), 13);
    rerender(<HistoryTab />);
    expect(list().scrollTop).toBe(310);

    show(entries(30), 15);
    rerender(<HistoryTab />);
    expect(list().scrollTop).toBe(324);
    expect(row('e16').getBoundingClientRect().bottom).toBe(BOX_TOP + BOX_HEIGHT);

    show(entries(30), 11);
    rerender(<HistoryTab />);
    expect(list().scrollTop).toBe(308);
    expect(row('e12').getBoundingClientRect().top).toBe(BOX_TOP);
  });

  it('shows the top of the list when every entry has been undone, and the last row when the cursor is past the end', () => {
    show(entries(30), 29);
    const { rerender } = render(<HistoryTab />);
    expect(list().scrollTop).toBeGreaterThan(0);

    show(entries(30), -1);
    rerender(<HistoryTab />);
    expect(screen.queryByTitle('Current state')).toBeNull();
    expect(list().scrollTop).toBe(0);

    show(entries(30), 99);
    rerender(<HistoryTab />);
    expect(inView('e30')).toBe(true);
  });

  it('does not take the list back from a reader on a render that changes nothing it follows', () => {
    show(entries(30), 29);
    const { rerender } = render(<HistoryTab />);
    list().scrollTop = 100;

    // A new projection of the same entries: a heartbeat, a status line, a parent render.
    show(entries(30), 29);
    rerender(<HistoryTab />);
    expect(list().scrollTop).toBe(100);

    // An eye toggled on an older entry rebuilds its row but moves neither the cursor nor the newest entry.
    const toggled = entries(30);
    toggled[3] = createMockHistoryItem({
      id: 'e04',
      actionName: TOOL_ACTION,
      args: { toolName: 'brush' },
      disabled: true,
    });
    show(toggled, 29);
    rerender(<HistoryTab />);
    expect(list().scrollTop).toBe(100);
    expect(row('e04')).toHaveClass('opacity-45');
  });

  it('shows the new entry at the bottom after an edit that replaced the entries past the cursor', () => {
    show(entries(30), 9);
    const { rerender } = render(<HistoryTab />);
    expect(inView('e10')).toBe(true);

    // Undo to the tenth entry, then draw: e11..e30 are gone and one new entry follows e10.
    show([...entries(10), ...entries(1, 'n')], 10);
    rerender(<HistoryTab />);

    expect(shownIds()).toEqual([...entries(10).map((item) => item.id), 'n01']);
    expect(inView('n01')).toBe(true);
    expect(row('n01')).toContainElement(screen.getByTitle('Current state'));
    expect(list().scrollTop).toBe(11 * (ROW_HEIGHT + ROW_GAP) - ROW_GAP - BOX_HEIGHT);
  });

  it('shows the current entry of another document with as many entries, even when it differs in nothing but its id', () => {
    show(entries(30), 29, 'doc-1');
    const { rerender } = render(<HistoryTab />);
    list().scrollTop = 0;

    show(entries(30), 29, 'doc-2');
    rerender(<HistoryTab />);

    expect(inView('e30')).toBe(true);
    expect(list().scrollTop).toBeGreaterThan(0);
  });

  it('starts at the current entry when the list appears for a document that had no entries', () => {
    show([], -1);
    const { rerender } = render(<HistoryTab />);
    expect(screen.queryByRole('list')).toBeNull();

    show(entries(30), 29);
    rerender(<HistoryTab />);

    expect(inView('e30')).toBe(true);
  });

  describe('while the panel is hidden', () => {
    let removeObserver: () => void;

    beforeEach(() => {
      removeObserver = installResizeObserver();
    });

    afterEach(() => {
      removeObserver();
    });

    const hide = () => {
      layout.hidden = true;
    };
    const showPanel = () => {
      layout.hidden = false;
      resizeList();
    };

    it('shows the row an undo or an edit moved the cursor to while the panel was hidden, once the panel is shown', () => {
      show(entries(30), 29);
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 0;

      hide();
      show(entries(30), 28);
      rerender(<HistoryTab />);
      // Nothing can be measured while it is hidden, so nothing moves.
      expect(list().scrollTop).toBe(0);

      showPanel();
      layout.hidden = false;
      expect(inView('e29')).toBe(true);
    });

    it('shows the newest entry of an edit drawn while hidden, which was past the end of what the reader was looking at', () => {
      show(entries(10), 9);
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 0;

      hide();
      show(entries(30), 29);
      rerender(<HistoryTab />);
      showPanel();

      expect(inView('e30')).toBe(true);
    });

    it('shows only the latest row when the cursor moved more than once while hidden', () => {
      show(entries(30), 29);
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 0;

      hide();
      show(entries(30), 28);
      rerender(<HistoryTab />);
      show(entries(30), 3);
      rerender(<HistoryTab />);
      showPanel();

      expect(inView('e04')).toBe(true);
      expect(list().scrollTop).toBe(0);
    });

    it('shows the current row of another document switched to while hidden', () => {
      show(entries(30), 29, 'doc-1');
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 0;

      hide();
      show(entries(30), 29, 'doc-2');
      rerender(<HistoryTab />);
      showPanel();

      expect(inView('e30')).toBe(true);
    });

    it('shows the current row when the panel was already hidden at the first render', () => {
      hide();
      show(entries(30), 29);
      render(<HistoryTab />);
      expect(list().scrollTop).toBe(0);

      showPanel();

      expect(inView('e30')).toBe(true);
    });

    it('leaves a reader who scrolled up where they are when the panel is hidden and shown with nothing changed', () => {
      show(entries(30), 29);
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 100;

      hide();
      show(entries(30), 29);
      rerender(<HistoryTab />);
      showPanel();

      expect(list().scrollTop).toBe(100);
    });

    it('reveals only once: a later resize does not take the list back from a reader', () => {
      show(entries(30), 29);
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 0;
      hide();
      show(entries(30), 28);
      rerender(<HistoryTab />);
      showPanel();
      expect(inView('e29')).toBe(true);

      list().scrollTop = 60;
      resizeList();
      resizeList();

      expect(list().scrollTop).toBe(60);
    });

    it('keeps the row while the list is still unmeasurable at a resize, and shows it at the first resize that has a box', () => {
      show(entries(30), 29);
      const { rerender } = render(<HistoryTab />);
      list().scrollTop = 0;
      hide();
      show(entries(30), 28);
      rerender(<HistoryTab />);

      // The panel changes size but is still hidden (a window resize, a width change of the hidden dock).
      resizeList();
      expect(list().scrollTop).toBe(0);

      showPanel();
      expect(inView('e29')).toBe(true);
    });

    it('shows the current row of a list that appeared while the panel was hidden, for a document that had no entries', () => {
      show([], -1);
      const { rerender } = render(<HistoryTab />);
      expect(screen.queryByRole('list')).toBeNull();

      hide();
      show(entries(30), 29);
      rerender(<HistoryTab />);
      showPanel();

      expect(inView('e30')).toBe(true);
    });

    it('does not take a reader back to the top on a resize when the list was shown at the top for an empty state', () => {
      show(entries(30), -1);
      render(<HistoryTab />);
      expect(list().scrollTop).toBe(0);

      list().scrollTop = 100;
      resizeList();

      expect(list().scrollTop).toBe(100);
    });

    it('watches the list while it is on screen and stops watching when the panel goes away', () => {
      show(entries(30), 29);
      const { unmount } = render(<HistoryTab />);
      expect(observers).toHaveLength(1);
      expect(observers[0].observed).toEqual([list()]);
      expect(observers[0].disconnected).toBe(false);

      unmount();

      expect(observers[0].disconnected).toBe(true);
    });
  });
});

describe('HistoryTab row look', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStore.mockReturnValue([mockStore, vi.fn()]);
    useHistory.mockReturnValue(buildReturn(mockStore));
  });

  it('draws the toolbox glyph of the tool that made a state, and the generic glyph when no tool did', () => {
    render(<HistoryTab />);
    const marks = screen
      .getAllByRole('listitem')
      .map((item) => item.querySelector('[data-history-operation]')?.getAttribute('data-history-operation'));
    // hist-1 is a rename, hist-2 is the brush, hist-3 hides a layer.
    expect(marks).toEqual(['generic', 'brush', 'generic']);
  });

  it('draws every glyph as an SVG that is hidden from assistive technology, with no picture or canvas in a row', () => {
    const { container } = render(<HistoryTab />);
    for (const mark of container.querySelectorAll('[data-history-operation]')) {
      expect(mark).toHaveAttribute('aria-hidden', 'true');
      expect(mark.querySelector('svg')).not.toBeNull();
    }
    expect(container.querySelector('img, canvas, picture, video')).toBeNull();
  });

  it('keeps a glyph from putting any text before the label, so a row still reads as its label from the first character', () => {
    // The end-to-end specs find a row with `hasText: /^draw/`, which Playwright tests against the raw text.
    const { container } = render(<HistoryTab />);
    for (const mark of container.querySelectorAll('[data-history-operation]')) expect(mark.textContent).toBe('');
    for (const item of screen.getAllByRole('listitem')) {
      expect(item.textContent).toMatch(/^[A-Za-z]/);
    }
  });

  it('separates the rows with a rule and leaves no gap that the current highlight would stop short of', () => {
    render(<HistoryTab />);
    const list = screen.getByRole('list');
    expect(list).toHaveClass('divide-y');
    expect(list).not.toHaveClass('gap-1');
    for (const item of screen.getAllByRole('listitem')) {
      expect(item).not.toHaveClass('rounded');
      expect(item).toHaveClass('min-h-7');
    }
  });

  describe('which glyph a state gets', () => {
    const made = (actionName: string, extra: Record<string, unknown> = {}) =>
      createMockHistoryItem({ id: 'x', actionName: actionName as never, ...extra });

    it('names the tool of a tool state, of a layer a tool made, and of the Magic Eraser on the Background', () => {
      expect(historyOperationIconName(made(TOOL_ACTION, { args: { toolName: 'draw' } }))).toBe('draw');
      expect(historyOperationIconName(made(TOOL_ACTION, { args: { toolName: 'gradient' } }))).toBe('gradient');
      expect(
        historyOperationIconName(made(NEW_LAYER_ACTION, { layerSource: { kind: 'tool', args: { toolName: 'text' } } }))
      ).toBe('text');
      expect(historyOperationIconName(made(NEW_LAYER_ACTION, { args: { toolName: 'magic-eraser' } }))).toBe(
        'magic-eraser'
      );
    });

    it('gives a selection change the selection marquee glyph, whatever tool made the selection', () => {
      expect(historyOperationIconName(made(SELECTION_ACTION, { args: { toolName: 'magic-wand' } }))).toBe(
        'rectangular-selection'
      );
      expect(historyOperationIconName(made(SELECTION_ACTION))).toBe('rectangular-selection');
    });

    it('gives no glyph name to a state no tool made, to a tool the toolbox has no icon for, or to a name that only the object prototype has', () => {
      expect(historyOperationIconName(made(RENAME_LAYER_ACTION, { args: { name: 'a' } }))).toBeNull();
      expect(historyOperationIconName(made(NEW_LAYER_ACTION))).toBeNull();
      expect(historyOperationIconName(made(TOOL_ACTION, { args: { toolName: 'no-such-tool' } }))).toBeNull();
      expect(historyOperationIconName(made(TOOL_ACTION, { args: { toolName: 'constructor' } }))).toBeNull();
      expect(historyOperationIconName(made(TOOL_ACTION, { args: { toolName: 42 } }))).toBeNull();
      expect(historyOperationIconName(made(TOOL_ACTION))).toBeNull();
    });
  });
});
