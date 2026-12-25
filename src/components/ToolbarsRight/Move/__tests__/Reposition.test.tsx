import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import Reposition from '../Reposition.tsx';

const storeState = vi.hoisted(() => ({
  layers: {} as Record<string, { name: string }>,
  activeLayerId: null as string | null,
}));

const storeDispatch = vi.hoisted(() => vi.fn());

const mockMergeAllLayers = vi.hoisted(() => vi.fn());

vi.mock('../../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, storeDispatch],
}));

vi.mock('../../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    mergeAllLayers: mockMergeAllLayers,
  }),
}));

const tool = vi.hoisted(() => ({
  toolArgs: { toolName: 'reposition' } as { toolName: string; autoSelect?: boolean },
  patchToolArgs: vi.fn(),
}));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => tool }));

describe('Reposition toolbar', () => {
  it.each([
    [undefined, true],
    [true, true],
    [false, false],
  ])('shows a stored Auto-Select of %s as %s and writes the opposite', (stored, shown) => {
    tool.toolArgs = { toolName: 'reposition', autoSelect: stored };
    render(<Reposition />);
    const checkbox = screen.getByRole('checkbox', { name: 'Auto-Select' });
    expect(checkbox).toHaveProperty('checked', shown);

    fireEvent.click(checkbox);
    expect(tool.patchToolArgs).toHaveBeenLastCalledWith('reposition', { autoSelect: !shown });
  });

  beforeEach(() => {
    storeState.layers = {
      'layer-1': { name: 'Background' },
      'layer-2': { name: 'Subject' },
    };
    storeState.activeLayerId = 'layer-2';
    mockMergeAllLayers.mockClear();
  });

  it('shows the name of the active layer', () => {
    render(<Reposition />);

    expect(screen.getByText('Active layer')).toBeInTheDocument();
    expect(screen.getByText('Subject')).toBeInTheDocument();
    expect(screen.queryByText('Background')).not.toBeInTheDocument();
  });

  it('re-renders the active layer name when the selection changes', () => {
    const { rerender } = render(<Reposition />);
    expect(screen.getByText('Subject')).toBeInTheDocument();

    storeState.activeLayerId = 'layer-1';
    rerender(<Reposition />);

    expect(screen.getByText('Background')).toBeInTheDocument();
    expect(screen.queryByText('Subject')).not.toBeInTheDocument();
  });

  it('falls back to None when no layer is active', () => {
    storeState.activeLayerId = null;
    render(<Reposition />);

    expect(screen.getByText('None')).toBeInTheDocument();
  });

  it('falls back to None when the active layer id no longer resolves', () => {
    storeState.activeLayerId = 'deleted-layer';
    render(<Reposition />);

    expect(screen.getByText('None')).toBeInTheDocument();
  });

  it('falls back to None when the layer record is empty', () => {
    storeState.layers = {};
    storeState.activeLayerId = 'layer-1';
    render(<Reposition />);

    expect(screen.getByText('None')).toBeInTheDocument();
  });

  it('renders a layer name that is an empty string without crashing', () => {
    storeState.layers = { 'layer-1': { name: '' } };
    storeState.activeLayerId = 'layer-1';
    render(<Reposition />);

    expect(screen.queryByText('None')).not.toBeInTheDocument();
  });

  it('merges every layer from the merge button', () => {
    render(<Reposition />);

    fireEvent.click(screen.getByRole('button', { name: 'Merge all' }));

    expect(mockMergeAllLayers).toHaveBeenCalledTimes(1);
  });

  it('activates merge with the keyboard', async () => {
    render(<Reposition />);
    const user = userEvent.setup();

    const mergeButton = screen.getByRole('button', { name: 'Merge all' });
    mergeButton.focus();
    expect(mergeButton).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(mockMergeAllLayers).toHaveBeenCalledTimes(1);

    await user.keyboard(' ');
    expect(mockMergeAllLayers).toHaveBeenCalledTimes(2);
  });

  it('tells the user that moving happens on the canvas', () => {
    render(<Reposition />);

    expect(screen.getByText('Drag or resize on canvas')).toBeInTheDocument();
  });

  it('publishes the hint test id the e2e spec resolves by', () => {
    render(<Reposition />);

    expect(screen.getByTestId('reposition-hint-text')).toHaveTextContent('Drag or resize on canvas');
  });

  /**
   * `mergeAllLayers` is async and every call runs `commitDirtyTool()` and dispatches its own
   * `COMMIT_DOCUMENT_EDIT`, so two calls are two history entries and two dirty-tool commits —
   * the button cannot be made idempotent by the callee. The guard is the whole of the fix, and
   * these two cases are what make it falsifiable: the mock above returns `undefined`, which
   * settles in a microtask, so an unguarded `onClick` passes every other case in this file.
   */
  it('does not start a second merge while the first is in flight', async () => {
    let release: (() => void) | undefined;
    mockMergeAllLayers.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        })
    );
    render(<Reposition />);
    const mergeButton = screen.getByRole('button', { name: 'Merge all' });

    fireEvent.click(mergeButton);
    fireEvent.click(mergeButton);
    expect(mockMergeAllLayers, 'the second press is refused while the first is pending').toHaveBeenCalledTimes(1);

    // And the guard is released, not latched: settling the first merge re-arms the button.
    release?.();
    await act(async () => {
      /* flush the .finally that clears the guard */
    });
    fireEvent.click(mergeButton);
    await waitFor(() => expect(mockMergeAllLayers).toHaveBeenCalledTimes(2));
  });

  it('logs a rejected merge instead of leaving the rejection unhandled', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockMergeAllLayers.mockRejectedValue(new Error('no canvas'));
    render(<Reposition />);

    fireEvent.click(screen.getByRole('button', { name: 'Merge all' }));

    await waitFor(() => expect(error).toHaveBeenCalledWith('Failed to merge all layers', expect.any(Error)));
    error.mockRestore();
  });
});
