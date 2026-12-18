import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Selection } from '../../../../contexts/general-types.ts';
import { SELECTION_ACTION } from '../../../../util/constants.ts';
import FreehandLasso from '../FreehandLasso.tsx';
import PolygonalLasso from '../PolygonalLasso.tsx';

const getToolArgsResult = vi.hoisted(() => ({
  value: { fill: false, toolName: 'freehand-lasso' } as { fill: boolean; toolName: string } | null,
}));

const mockPatchToolArgs = vi.hoisted(() => vi.fn());
const perToolArgs = vi.hoisted(() => ({
  value: null as Record<string, { fill: boolean; toolName: string; lineWidth: number }> | null,
}));
const mockDispatch = vi.hoisted(() => vi.fn());

const storeState = vi.hoisted(() => ({
  activeSelectionId: null as string | null,
  selections: [] as Selection[],
  // One committed edit with the cursor at its tip keeps the mocked timeline valid.
  // An empty timeline at cursor -1 is intentionally not used: the append boundary
  // withholds a durable plan when the cursor has no append point, which would make
  // the writer pin the fallback instead of the planned dispatch.
  history: [{ id: 'prior-edit', layerId: 'layer-1', actionName: 'new layer', args: {} }] as unknown[],
  historyIndex: 0,
  branchRevision: 0,
}));

const clipboardState = vi.hoisted(() => ({
  activeSelection: null as { id: string; geometry: string } | null,
  hasSelectionClipboard: false,
}));

const clipboardMocks = vi.hoisted(() => ({
  copyActiveSelection: vi.fn(),
  pasteSelectionClipboard: vi.fn(),
}));

vi.mock('../../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...storeState,
      getCurrentState: () => ({ ...storeState, totalSize: { width: 800, height: 600 } }),
    },
    mockDispatch,
  ],
}));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    getToolArgs: (name: string) => (perToolArgs.value ? perToolArgs.value[name] : getToolArgsResult.value),
    patchToolArgs: mockPatchToolArgs,
  }),
}));

vi.mock('../../../../contexts/useSelectionClipboard.ts', () => ({
  useSelectionClipboard: () => ({
    activeSelection: clipboardState.activeSelection,
    copyActiveSelection: clipboardMocks.copyActiveSelection,
    hasSelectionClipboard: clipboardState.hasSelectionClipboard,
    pasteSelectionClipboard: clipboardMocks.pasteSelectionClipboard,
  }),
}));

const setToolArgsResult = (fill: boolean) => {
  getToolArgsResult.value = { fill, toolName: 'freehand-lasso' };
};

const setSelectionState = (
  state: { activeSelection?: { id: string; geometry: string } | null; hasClipboard?: boolean } = {}
) => {
  clipboardState.activeSelection = state.activeSelection ?? null;
  clipboardState.hasSelectionClipboard = state.hasClipboard ?? false;
};

const LASSO_SELECTION: Selection = {
  id: 'sel-1',
  geometry: 'polygon',
  sourceTool: 'freehand-lasso',
  lifecycle: 'committed',
  isActive: true,
  pos: { x: 4, y: 8, width: 16, height: 24 },
  points: [
    [
      { x: 4, y: 8 },
      { x: 20, y: 8 },
      { x: 20, y: 32 },
    ],
  ],
};

/**
 * Deselect is no longer a raw `CLEAR_SELECTIONS` reducer action: it is a document
 * edit that appends to history, so a deselect can be undone. The store mock has
 * to carry a live selection for the writer to read — an already-empty document
 * makes Deselect a deliberate no-op, which is a different test.
 *
 * The component's contract is to PLAN the append and DISPATCH the plan. Whether
 * the planned `durableEntry` is published is the STORE's decision, made in
 * `StoreContext` against a durable document this mocked store does not have, so
 * it is not asserted here. `id` is a fresh uuid per call, hence
 * `expect.any(String)`.
 *
 * The store mock carries a valid `history`/`historyIndex` pair so the writer's
 * durable plan is present. The test is not about publication, which belongs to
 * the StoreContext boundary; it is about the component handing the planner's
 * result to the dispatcher rather than silently falling back.
 */
const CLEAR_SELECTION_EDIT = expect.objectContaining({
  type: 'COMMIT_DOCUMENT_EDIT',
  payload: expect.objectContaining({
    historyItem: expect.objectContaining({
      id: expect.any(String),
      actionName: SELECTION_ACTION,
      args: expect.objectContaining({
        previousSelectionState: expect.objectContaining({
          selections: [expect.objectContaining({ id: 'sel-1' })],
          activeSelectionId: 'sel-1',
        }),
        nextSelectionState: { selections: [], activeSelectionId: null },
      }),
    }),
    updates: expect.objectContaining({ selections: [], activeSelectionId: null }),
  }),
});

const setStoreSelections = (selections: Selection[], activeSelectionId: string | null = null) => {
  storeState.selections = selections;
  storeState.activeSelectionId = activeSelectionId;
};

const getModeButton = () => screen.getByRole('button', { name: 'Fill / Outline' });
const getCopyButton = () => screen.getByRole('button', { name: 'Copy' });
const getPasteButton = () => screen.getByRole('button', { name: 'Paste' });
const getClearButton = () => screen.getByRole('button', { name: 'Deselect' });

describe('FreehandLasso toolbar', () => {
  beforeEach(() => {
    setToolArgsResult(false);
    setSelectionState();
    setStoreSelections([]);
    mockPatchToolArgs.mockClear();
    mockDispatch.mockClear();
    clipboardMocks.copyActiveSelection.mockClear();
    // The real hook returns `true` on success (`useSelectionClipboard.ts:61`), and the component
    // now READS that boolean. Left at the `undefined` a bare `vi.fn()` returns, a click here
    // would look exactly like a refused copy, so the default has to be the success value —
    // otherwise every test that copies without asking for a return value reports a failure
    // that never happened.
    clipboardMocks.copyActiveSelection.mockReturnValue(true);
    clipboardMocks.pasteSelectionClipboard.mockClear();
  });

  it('renders nothing when the active tool args are not the freehand lasso', () => {
    getToolArgsResult.value = null;
    const { container } = render(<FreehandLasso />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows Outline as the default mode label and no active styling', () => {
    render(<FreehandLasso />);

    expect(getModeButton()).toHaveTextContent('Outline');
    expect(getModeButton().className).not.toContain('bg-blue-500');
  });

  it('shows Fill and the active styling when the tool args request fill', () => {
    setToolArgsResult(true);
    render(<FreehandLasso />);

    expect(getModeButton()).toHaveTextContent('Fill');
    expect(getModeButton().className).toContain('bg-blue-500');
  });

  it('patches only the fill flag when switching to fill', () => {
    render(<FreehandLasso />);

    fireEvent.click(getModeButton());

    expect(mockPatchToolArgs).toHaveBeenCalledTimes(1);
    expect(mockPatchToolArgs).toHaveBeenCalledWith('freehand-lasso', { fill: true });
  });

  it('patches only the fill flag when switching back to outline', () => {
    setToolArgsResult(true);
    render(<FreehandLasso />);

    fireEvent.click(getModeButton());

    expect(mockPatchToolArgs).toHaveBeenCalledWith('freehand-lasso', { fill: false });
  });

  it('disables copy and clear for a rectangle selection and enables paste only with a clipboard', () => {
    setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'rectangle' }, hasClipboard: true });
    render(<FreehandLasso />);

    expect(getCopyButton()).toBeDisabled();
    expect(getClearButton()).toBeDisabled();
    expect(getPasteButton()).toBeEnabled();
  });

  it('disables copy, paste, and clear when there is no active selection and no clipboard', () => {
    render(<FreehandLasso />);

    expect(getCopyButton()).toBeDisabled();
    expect(getPasteButton()).toBeDisabled();
    expect(getClearButton()).toBeDisabled();
  });

  it('enables copy and clear for a polygon selection', () => {
    setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'polygon' } });
    render(<FreehandLasso />);

    expect(getCopyButton()).toBeEnabled();
    expect(getClearButton()).toBeEnabled();
    expect(getPasteButton()).toBeDisabled();
  });

  it('enables copy and clear for a freehand selection', () => {
    setSelectionState({ activeSelection: { id: 'sel-2', geometry: 'freehand' } });
    render(<FreehandLasso />);

    expect(getCopyButton()).toBeEnabled();
    expect(getClearButton()).toBeEnabled();
  });

  it('copies the active polygon selection and reports success without logging an error', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // `restoreMocks` is off, and the only global `afterEach` is `cleanup()` plus
    // `useRealTimers()`, so a red assertion here used to leave `console.error` mocked for every
    // test after it in the file.
    try {
      const activeSelection = { id: 'sel-1', geometry: 'polygon' };
      setSelectionState({ activeSelection });
      render(<FreehandLasso />);

      fireEvent.click(getCopyButton());

      expect(clipboardMocks.copyActiveSelection).toHaveBeenCalledWith(activeSelection);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs a copy failure and keeps the toolbar usable', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Same reason as the test above: the restore has to run whatever the assertions do. The
    // `mockReset` is the part the spy alone does not cover — `beforeEach` and the global
    // `clearMocks` both use `mockClear`, which clears call history but leaves the `once` queue
    // intact, so a `render` or `fireEvent` that threw before the click below would leave a
    // throwing implementation armed for the next test that copies.
    try {
      setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'polygon' } });
      clipboardMocks.copyActiveSelection.mockImplementationOnce(() => {
        throw new Error('clipboard unavailable');
      });
      render(<FreehandLasso />);

      fireEvent.click(getCopyButton());

      expect(errorSpy).toHaveBeenCalledWith('Error copying freehand lasso selection:', expect.any(Error));
      // The transient copying state must be released even when the copy throws.
      expect(getCopyButton()).toBeEnabled();
      expect(getCopyButton()).toHaveTextContent('Copy');
    } finally {
      clipboardMocks.copyActiveSelection.mockReset();
      errorSpy.mockRestore();
    }
  });

  it('reports a copy that returns false, which is not the throwing path', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Same reason as the two tests above: the restore has to run whatever the assertions do,
    // because a red assertion would otherwise leave `console.error` mocked for the rest of the file.
    try {
      setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'polygon' } });
      // A REFUSAL, not a throw: `copySelection` returns `false` when there is no snapshot to
      // take and never reaches the `catch` above it, so the only way out of the silent path
      // is the component reading the boolean itself.
      clipboardMocks.copyActiveSelection.mockReturnValueOnce(false);
      render(<FreehandLasso />);

      fireEvent.click(getCopyButton());

      expect(errorSpy).toHaveBeenCalledWith('Failed to copy freehand lasso selection');
      // Distinct from the throwing path, which prefixes the error it caught — if either
      // branch's message ever changes, these two must not collapse into one diagnostic.
      expect(errorSpy).not.toHaveBeenCalledWith('Error copying freehand lasso selection:', expect.anything());
      // A refusal is still a completed attempt, so `finally` releases the transient state.
      expect(getCopyButton()).toBeEnabled();
      expect(getCopyButton()).toHaveTextContent('Copy');
    } finally {
      clipboardMocks.copyActiveSelection.mockReset();
      errorSpy.mockRestore();
    }
  });

  it('pastes the selection clipboard', () => {
    setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'polygon' }, hasClipboard: true });
    render(<FreehandLasso />);

    fireEvent.click(getPasteButton());

    expect(clipboardMocks.pasteSelectionClipboard).toHaveBeenCalledTimes(1);
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('appends a selection history entry from the clear button', () => {
    setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'polygon' } });
    setStoreSelections([LASSO_SELECTION], LASSO_SELECTION.id);
    render(<FreehandLasso />);

    fireEvent.click(getClearButton());

    expect(mockDispatch).toHaveBeenCalledExactlyOnceWith(CLEAR_SELECTION_EDIT);
  });

  it("dispatches the planned durable entry, not the writer's failure fallback", () => {
    // The one assertion that makes this file's silence elsewhere mean something.
    // `CLEAR_SELECTION_EDIT` above deliberately never matches `durableEntry`,
    // because whether the plan is PUBLISHED is the store's decision — but the
    // plan being DISPATCHED is the writer's, and only the success branch carries
    // one. The two dispatches are byte-identical apart from this field, so
    // without this assertion a regression that made `planHistoryAppend` throw
    // would leave every Deselect pin in this file green while the durable shadow
    // silently stopped being patched.
    setSelectionState({ activeSelection: { id: 'sel-1', geometry: 'polygon' } });
    setStoreSelections([LASSO_SELECTION], LASSO_SELECTION.id);
    render(<FreehandLasso />);

    fireEvent.click(getClearButton());

    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: expect.objectContaining({
          durableEntry: expect.objectContaining({
            id: expect.any(String),
            operation: expect.objectContaining({ kind: 'set-selection' }),
          }),
        }),
      })
    );
  });

  it('documents the draw interaction for the user', () => {
    render(<FreehandLasso />);

    expect(screen.getByText('Click and drag to draw • Release to finish')).toBeInTheDocument();
    expect(screen.getByText('Drag around the object; the path closes automatically.')).toBeInTheDocument();
  });
});

describe('FreehandLasso Mode toggle accessibility', () => {
  // Reset here, not at the end of a test body: a failed assertion would otherwise leave `perToolArgs` set and
  // turn the unrelated 'negative paths' test below red as well.
  afterEach(() => {
    perToolArgs.value = null;
    mockPatchToolArgs.mockReset();
  });

  beforeEach(() => {
    setToolArgsResult(false);
    perToolArgs.value = null;
    mockPatchToolArgs.mockReset();
    setSelectionState();
    setStoreSelections([]);
    mockDispatch.mockClear();
    clipboardMocks.copyActiveSelection.mockClear();
    clipboardMocks.pasteSelectionClipboard.mockClear();
  });

  it('exposes a named group and a stable pressed state from the tool arguments', () => {
    const { rerender, unmount } = render(<FreehandLasso />);
    const group = screen.getByRole('group', { name: 'Mode' });
    expect(group).toContainElement(getModeButton());
    expect(getModeButton().tagName).toBe('BUTTON');
    expect(getModeButton()).toHaveAttribute('type', 'button');
    expect(getModeButton()).toHaveAttribute('aria-pressed', 'false');
    expect(getModeButton()).toHaveTextContent('Outline');
    expect(getModeButton()).not.toHaveClass('bg-blue-500');

    setToolArgsResult(true);
    rerender(<FreehandLasso />);
    expect(getModeButton()).toHaveAttribute('aria-pressed', 'true');
    expect(getModeButton()).toHaveTextContent('Fill');
    expect(getModeButton()).toHaveClass('bg-blue-500');

    unmount();
    render(<FreehandLasso />);
    expect(getModeButton()).toHaveAttribute('aria-pressed', 'true');
  });

  it('toggles only the fill argument once per keyboard activation', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<FreehandLasso />);
    getModeButton().focus();
    await user.keyboard(' ');
    expect(mockPatchToolArgs).toHaveBeenCalledExactlyOnceWith('freehand-lasso', { fill: true });

    setToolArgsResult(true);
    rerender(<FreehandLasso />);
    await user.keyboard('{Enter}');
    expect(mockPatchToolArgs).toHaveBeenCalledTimes(2);
    expect(mockPatchToolArgs).toHaveBeenLastCalledWith('freehand-lasso', { fill: false });
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(clipboardMocks.copyActiveSelection).not.toHaveBeenCalled();
    expect(clipboardMocks.pasteSelectionClipboard).not.toHaveBeenCalled();
  });

  it('reads each tool’s stored mode after switching and preserves its other settings', () => {
    perToolArgs.value = {
      'freehand-lasso': { toolName: 'freehand-lasso', fill: false, lineWidth: 7 },
      'polygonal-lasso': { toolName: 'polygonal-lasso', fill: false, lineWidth: 11 },
    };
    mockPatchToolArgs.mockImplementation((name: string, patch: { fill: boolean }) => {
      Object.assign(perToolArgs.value![name], patch);
    });
    const { rerender } = render(<FreehandLasso />);
    expect(getModeButton()).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(getModeButton());
    expect(mockPatchToolArgs).toHaveBeenCalledExactlyOnceWith('freehand-lasso', { fill: true });

    rerender(<PolygonalLasso />);
    expect(getModeButton()).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(getModeButton());
    expect(mockPatchToolArgs).toHaveBeenCalledTimes(2);
    expect(mockPatchToolArgs).toHaveBeenLastCalledWith('polygonal-lasso', { fill: true });

    rerender(<FreehandLasso />);
    expect(getModeButton()).toHaveAttribute('aria-pressed', 'true');
    expect(perToolArgs.value['freehand-lasso'].lineWidth).toBe(7);
    expect(perToolArgs.value['polygonal-lasso']).toEqual({
      toolName: 'polygonal-lasso',
      fill: true,
      lineWidth: 11,
    });
  });
});

describe('FreehandLasso Mode toggle presentation', () => {
  beforeEach(() => {
    setToolArgsResult(false);
    setSelectionState();
    setStoreSelections([]);
  });

  it('shows exactly the current mode as the visible text, never both names', () => {
    const { rerender } = render(<FreehandLasso />);
    expect(getModeButton().textContent).toBe('Outline');

    setToolArgsResult(true);
    rerender(<FreehandLasso />);
    expect(getModeButton().textContent).toBe('Fill');
  });

  it('keeps the visible Mode caption inside the named group', () => {
    render(<FreehandLasso />);
    expect(within(screen.getByRole('group', { name: 'Mode' })).getByText('Mode')).toBeInTheDocument();
  });
});

describe('negative paths', () => {
  it('renders nothing when getToolArgs returns null', () => {
    getToolArgsResult.value = null;
    const { container } = render(<FreehandLasso />);
    expect(container).toBeEmptyDOMElement();
  });
});
