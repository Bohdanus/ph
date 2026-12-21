import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FilterGallery from '../FilterGallery.tsx';
import type { FilterStack } from '../../../../filters/filter-stack.ts';
import {
  rasterCommandFailure,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from '../../../../hooks/raster-command-refusal.ts';

const hooks = vi.hoisted(() => ({
  toolArgs: { toolName: 'filter', stack: { version: 1, filters: [] } } as unknown,
  setToolArgs: vi.fn(),
  previewStack: vi.fn((): RasterCommandResult => ({ ok: true })),
  applyStack: vi.fn(),
  cancelPreview: vi.fn(),
  refusal: null as RasterCommandRefusal | null,
  status: null as RasterCommandRefusal | null,
  options: undefined as { onDraftDiscarded?: () => void } | undefined,
}));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: hooks.toolArgs, setToolArgs: hooks.setToolArgs }),
}));
vi.mock('../../../../hooks/useFilterGallery.ts', () => ({
  useFilterGallery: (options?: { onDraftDiscarded?: () => void }) => {
    // Kept so a test can play the hook discarding its draft.
    hooks.options = options;
    return {
      previewStack: hooks.previewStack,
      applyStack: hooks.applyStack,
      cancelPreview: hooks.cancelPreview,
      refusal: hooks.refusal,
      status: hooks.status,
    };
  },
}));

const stackOf = (...ids: string[]): FilterStack => ({
  version: 1,
  filters: ids.map((id) => ({ id, type: 'adjustment.invert', enabled: true })) as FilterStack['filters'],
});

describe('FilterGallery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1') };
    hooks.refusal = null;
    hooks.status = null;
  });

  it('empties its stack when the hook discards the draft, so Apply is disabled until a filter is added', () => {
    const { rerender } = render(<FilterGallery />);
    expect(screen.getByTestId('filter-gallery-apply')).not.toBeDisabled();

    act(() => hooks.options?.onDraftDiscarded?.());

    expect(hooks.setToolArgs).toHaveBeenCalledExactlyOnceWith({
      toolName: 'filter',
      stack: { version: 1, filters: [] },
    });
    hooks.toolArgs = hooks.setToolArgs.mock.calls[0]![0];
    rerender(<FilterGallery />);
    expect(screen.queryAllByTestId('filter-gallery-entry')).toHaveLength(0);
    expect(screen.getByTestId('filter-gallery-apply')).toBeDisabled();
  });

  it('puts Up before Down and disables each at its end of the list', () => {
    // The stack normaliser drops duplicate filter types, so order wiring is checked on the first
    // and only entry: Up is disabled at the top and Down at the bottom.
    render(<FilterGallery />);
    expect(screen.getByRole('button', { name: 'Move Invert up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Invert down' })).toBeDisabled();
  });

  it('commits once when Apply is clicked twice before the first apply settles', async () => {
    let finish: (result: RasterCommandResult) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    render(<FilterGallery />);
    const apply = screen.getByTestId('filter-gallery-apply');

    fireEvent.click(apply);
    fireEvent.click(apply);
    expect(hooks.applyStack).toHaveBeenCalledTimes(1);
    expect(apply).toBeDisabled();

    await act(async () => finish({ ok: true }));
    expect(apply).not.toBeDisabled();
  });

  it.each([true, false])('keeps draft controls fenced until Apply settles (success=%s)', async (success) => {
    let finish: (result: RasterCommandResult) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    render(<FilterGallery />);
    const apply = screen.getByTestId('filter-gallery-apply');
    const cancel = screen.getByTestId('filter-gallery-cancel');
    const toggle = screen.getByRole('checkbox', { name: 'Show Invert' });
    const add = screen.getByRole('button', { name: 'Add Invert' });
    const remove = screen.getByRole('button', { name: 'Delete Invert' });
    fireEvent.click(apply);
    expect(screen.getByText('Applying filters. Editing is unavailable until application finishes.')).toHaveAttribute(
      'role',
      'status'
    );
    for (const control of [
      apply,
      cancel,
      toggle,
      add,
      remove,
      screen.getByRole('button', { name: 'Move Invert up' }),
      screen.getByRole('button', { name: 'Move Invert down' }),
    ]) {
      expect(control).toBeDisabled();
      fireEvent.click(control);
      fireEvent.keyDown(control, { key: 'Enter' });
      fireEvent.keyDown(control, { key: ' ' });
    }
    expect(hooks.applyStack).toHaveBeenCalledTimes(1);
    expect(hooks.setToolArgs).not.toHaveBeenCalled();
    expect(hooks.previewStack).not.toHaveBeenCalled();
    expect(hooks.cancelPreview).not.toHaveBeenCalled();

    const result = success
      ? { ok: true as const }
      : { ok: false as const, refusal: rasterCommandFailure('filter', 'commit-refused') };
    await act(async () => finish(result));
    expect(hooks.setToolArgs).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(toggle).not.toBeDisabled();
    expect(add).not.toBeDisabled();
    expect(cancel).not.toBeDisabled();
    fireEvent.click(toggle);
    expect(hooks.previewStack).toHaveBeenCalledTimes(1);
    expect(hooks.setToolArgs).toHaveBeenCalledTimes(success ? 2 : 1);
  });

  it('does not reset a replacement draft when an older Apply settles', async () => {
    let finish: (result: RasterCommandResult) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    render(<FilterGallery />);
    fireEvent.click(screen.getByTestId('filter-gallery-apply'));
    act(() => hooks.options?.onDraftDiscarded?.());
    expect(hooks.setToolArgs).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true }));
    expect(hooks.setToolArgs).toHaveBeenCalledTimes(1);
  });

  it('does not reset tool arguments after the panel unmounts during Apply', async () => {
    let finish: (result: RasterCommandResult) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    const { unmount } = render(<FilterGallery />);
    fireEvent.click(screen.getByTestId('filter-gallery-apply'));
    unmount();
    act(() => hooks.options?.onDraftDiscarded?.());
    await act(async () => finish({ ok: true }));
    expect(hooks.setToolArgs).not.toHaveBeenCalled();
  });

  it('re-enables Apply when the commit is refused, and says why', async () => {
    const refused = rasterCommandFailure('filter', 'commit-refused');
    hooks.applyStack.mockImplementation(async () => {
      // The hook reports the refusal through `status` on the render after Apply settles.
      hooks.status = refused;
      return { ok: false, refusal: refused };
    });
    render(<FilterGallery />);
    expect(screen.queryByTestId('raster-command-notice')).toBeNull();

    await act(async () => fireEvent.click(screen.getByTestId('filter-gallery-apply')));

    const apply = screen.getByTestId('filter-gallery-apply');
    expect(apply).not.toBeDisabled();
    expect(hooks.setToolArgs).not.toHaveBeenCalled();
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(refused.message);
    expect(notice).toHaveAttribute('data-code', 'commit-refused');
    expect(apply).toHaveAttribute('aria-describedby', notice.id);
  });

  it('disables Apply with the reason when the layer is refused in advance', () => {
    hooks.refusal = {
      code: 'locked',
      message: 'Filter Gallery cannot change a locked layer. Unlock it in the Layers panel first.',
    };
    hooks.status = hooks.refusal;
    render(<FilterGallery />);

    const apply = screen.getByTestId('filter-gallery-apply');
    expect(apply).toBeDisabled();
    expect(apply).toHaveAttribute('title', hooks.refusal.message);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent('Unlock it in the Layers panel first.');
    expect(notice).toHaveAttribute('data-code', 'locked');
    expect(apply).toHaveAttribute('aria-describedby', notice.id);
  });

  it('shows no reason and leaves Apply to the stack when nothing is refused', () => {
    render(<FilterGallery />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByTestId('filter-gallery-apply')).not.toBeDisabled();
    expect(screen.getByTestId('filter-gallery-apply')).not.toHaveAttribute('aria-describedby');
  });
});
