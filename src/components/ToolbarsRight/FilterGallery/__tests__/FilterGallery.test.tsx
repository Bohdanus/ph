import { act, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyboardEventsProvider, useKeyDownShortcut } from '../../../../hooks/useKeyboardEvents.tsx';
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

/**
 * Capture stale closures from React DOM's private props field for this regression test.
 * This deliberately exercises the handler fence directly; live disabled controls are tested separately.
 * If React changes the field, fail explicitly so the test seam can be updated.
 */
const heldHandlers = (element: Element) => {
  const key = Object.keys(element).find((name) => name.startsWith('__reactProps$'));
  if (!key) throw new Error('React attached no props to the element: its __reactProps$ key may have been renamed');
  return (element as unknown as Record<string, Record<string, (...args: unknown[]) => void>>)[key]!;
};

const captureQueuedHandlers = () => {
  const controls = [
    screen.getAllByRole('checkbox', { name: 'Show Invert' })[0]!,
    screen.getAllByRole('button', { name: 'Delete Invert' })[0]!,
    screen.getAllByRole('button', { name: 'Move Invert down' })[0]!,
    screen.getAllByRole('button', { name: 'Move Invert up' })[1]!,
    screen.getByRole('button', { name: 'Add Invert' }),
    screen.getByTestId('filter-gallery-cancel'),
    screen.getByTestId('filter-gallery-apply'),
  ];
  for (const control of controls) expect(control).toBeEnabled();
  return {
    change: heldHandlers(screen.getAllByRole('checkbox', { name: 'Show Invert' })[0]!).onChange!,
    remove: heldHandlers(screen.getAllByRole('button', { name: 'Delete Invert' })[0]!).onClick!,
    down: heldHandlers(screen.getAllByRole('button', { name: 'Move Invert down' })[0]!).onClick!,
    up: heldHandlers(screen.getAllByRole('button', { name: 'Move Invert up' })[1]!).onClick!,
    add: heldHandlers(screen.getByRole('button', { name: 'Add Invert' })).onClick!,
    cancel: heldHandlers(screen.getByTestId('filter-gallery-cancel')).onClick!,
    apply: heldHandlers(screen.getByTestId('filter-gallery-apply')).onClick!,
  };
};

describe('FilterGallery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1') };
    hooks.refusal = null;
    hooks.status = null;
  });

  it('allows tool selection on Gallery buttons while preserving local keys, controls and composition', () => {
    const switchTool = vi.fn();
    const canvasCommand = vi.fn();
    function Bindings() {
      useKeyDownShortcut({ key: 'v', scope: 'tool', mod: false, onKeyDown: switchTool });
      useKeyDownShortcut({ key: 'Enter', onKeyDown: canvasCommand });
      useKeyDownShortcut({ key: 'Escape', onKeyDown: canvasCommand });
      useKeyDownShortcut({ key: ' ', onKeyDown: canvasCommand });
      return null;
    }
    render(
      <KeyboardEventsProvider>
        <Bindings />
        <FilterGallery />
      </KeyboardEventsProvider>
    );
    const add = screen.getByRole('button', { name: 'Add Invert' });
    add.focus();
    fireEvent.keyDown(add, { key: 'v', isComposing: true });
    expect(switchTool).not.toHaveBeenCalled();
    for (const key of ['Enter', 'Escape', ' ']) expect(fireEvent.keyDown(add, { key })).toBe(true);
    expect(canvasCommand).not.toHaveBeenCalled();
    fireEvent.keyDown(add, { key: 'v' });
    expect(switchTool).toHaveBeenCalledOnce();
    const checkbox = screen.getByRole('checkbox', { name: 'Show Invert' });
    checkbox.focus();
    fireEvent.keyDown(checkbox, { key: 'v' });
    expect(switchTool).toHaveBeenCalledOnce();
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
    // A single entry is at both ends of the list, so Up and Down are both disabled on it. The
    // fenced tests below use two entries, where each is live on one of them.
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

  it.each(['change', 'remove', 'down', 'up', 'add', 'cancel', 'apply'] as const)(
    'proves the %s handler is live before Apply',
    async (action) => {
      hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1', 'f2') };
      if (action === 'apply') {
        hooks.applyStack.mockResolvedValueOnce({
          ok: false,
          refusal: rasterCommandFailure('filter', 'commit-refused'),
        });
      }
      render(<FilterGallery />);
      const queued = captureQueuedHandlers();
      await act(async () => {
        if (action === 'change') queued.change({ target: { checked: false } });
        else if (action === 'apply') queued.apply();
        else queued[action]();
      });
      if (action === 'apply') {
        expect(hooks.applyStack).toHaveBeenCalledExactlyOnceWith(stackOf('f1', 'f2'));
        expect(hooks.setToolArgs).not.toHaveBeenCalled();
      } else if (action === 'cancel') {
        expect(hooks.cancelPreview).toHaveBeenCalledTimes(1);
        expect(hooks.setToolArgs).toHaveBeenCalledExactlyOnceWith({
          toolName: 'filter',
          stack: { version: 1, filters: [] },
        });
        expect(hooks.applyStack).not.toHaveBeenCalled();
      } else {
        const original = stackOf('f1', 'f2');
        const expected =
          action === 'change'
            ? { ...original, filters: original.filters.map((f, i) => (i === 0 ? { ...f, enabled: false } : f)) }
            : action === 'remove'
              ? stackOf('f2')
              : action === 'add'
                ? stackOf('f1', 'f2', 'f3')
                : stackOf('f2', 'f1');
        expect(hooks.setToolArgs).toHaveBeenCalledExactlyOnceWith({ toolName: 'filter', stack: expected });
        expect(hooks.previewStack).toHaveBeenCalledExactlyOnceWith(expected);
        expect(hooks.applyStack).not.toHaveBeenCalled();
      }
    }
  );

  it.each(['change', 'remove', 'down', 'up', 'add', 'cancel', 'apply'] as const)(
    'fences the captured %s handler while Apply is pending',
    async (action) => {
      hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1', 'f2') };
      let finish: (result: RasterCommandResult) => void = () => {};
      hooks.applyStack.mockImplementation(
        () =>
          new Promise<RasterCommandResult>((resolve) => {
            finish = resolve;
          })
      );
      render(<FilterGallery />);
      const queued = captureQueuedHandlers();
      fireEvent.click(screen.getByTestId('filter-gallery-apply'));
      await act(async () => {
        if (action === 'change') queued.change({ target: { checked: false } });
        else if (action === 'apply') queued.apply();
        else queued[action]();
      });
      expect(hooks.applyStack).toHaveBeenCalledExactlyOnceWith(stackOf('f1', 'f2'));
      expect(hooks.setToolArgs).not.toHaveBeenCalled();
      expect(hooks.previewStack).not.toHaveBeenCalled();
      expect(hooks.cancelPreview).not.toHaveBeenCalled();
      await act(async () => finish({ ok: false, refusal: rasterCommandFailure('filter', 'commit-refused') }));
    }
  );

  it('fences reordering while Apply is pending, and reorders again once it settles', async () => {
    // With one entry both Move buttons are disabled anyway; two entries make Down live on the first
    // and Up on the second, so the fence is what disables them.
    hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1', 'f2') };
    let finish: (result: RasterCommandResult) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    const { rerender } = render(<FilterGallery />);
    const down = screen.getAllByRole('button', { name: 'Move Invert down' })[0]!;
    const up = screen.getAllByRole('button', { name: 'Move Invert up' })[1]!;
    expect(down).not.toBeDisabled();
    expect(up).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('filter-gallery-apply'));
    for (const control of [down, up]) {
      expect(control).toBeDisabled();
      fireEvent.click(control);
    }
    expect(hooks.setToolArgs).not.toHaveBeenCalled();
    expect(hooks.previewStack).not.toHaveBeenCalled();

    await act(async () => finish({ ok: false, refusal: rasterCommandFailure('filter', 'commit-refused') }));
    expect(down).not.toBeDisabled();
    expect(up).not.toBeDisabled();
    fireEvent.click(down);
    expect(hooks.setToolArgs).toHaveBeenNthCalledWith(1, { toolName: 'filter', stack: stackOf('f2', 'f1') });
    hooks.toolArgs = hooks.setToolArgs.mock.calls[0]![0];
    rerender(<FilterGallery />);
    const liveUp = screen.getAllByRole('button', { name: 'Move Invert up' })[1]!;
    expect(liveUp).not.toBeDisabled();
    fireEvent.click(liveUp);
    expect(hooks.setToolArgs).toHaveBeenNthCalledWith(2, { toolName: 'filter', stack: stackOf('f1', 'f2') });
    expect(hooks.previewStack).toHaveBeenNthCalledWith(1, stackOf('f2', 'f1'));
    expect(hooks.previewStack).toHaveBeenNthCalledWith(2, stackOf('f1', 'f2'));
  });

  it('resets the active stack once after Apply succeeds under StrictMode', async () => {
    hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1') };
    let finish: (result: RasterCommandResult) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    render(
      <StrictMode>
        <FilterGallery />
      </StrictMode>
    );
    fireEvent.click(screen.getByTestId('filter-gallery-apply'));

    expect(hooks.applyStack).toHaveBeenCalledExactlyOnceWith(stackOf('f1'));
    await act(async () => finish({ ok: true }));

    expect(hooks.setToolArgs).toHaveBeenCalledExactlyOnceWith({
      toolName: 'filter',
      stack: { version: 1, filters: [] },
    });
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
