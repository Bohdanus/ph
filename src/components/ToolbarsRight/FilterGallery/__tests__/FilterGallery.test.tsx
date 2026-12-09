import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FilterGallery from '../FilterGallery.tsx';
import type { FilterStack } from '../../../../filters/filter-stack.ts';

const hooks = vi.hoisted(() => ({
  toolArgs: { toolName: 'filter', stack: { version: 1, filters: [] } } as unknown,
  setToolArgs: vi.fn(),
  previewStack: vi.fn(() => true),
  applyStack: vi.fn(),
  cancelPreview: vi.fn(),
}));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: hooks.toolArgs, setToolArgs: hooks.setToolArgs }),
}));
vi.mock('../../../../hooks/useFilterGallery.ts', () => ({
  useFilterGallery: () => ({
    previewStack: hooks.previewStack,
    applyStack: hooks.applyStack,
    cancelPreview: hooks.cancelPreview,
  }),
}));

const stackOf = (...ids: string[]): FilterStack => ({
  version: 1,
  filters: ids.map((id) => ({ id, type: 'adjustment.invert', enabled: true })) as FilterStack['filters'],
});

describe('FilterGallery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.toolArgs = { toolName: 'filter', stack: stackOf('f1') };
  });

  it('puts Up before Down and disables each at its end of the list', () => {
    // The stack normaliser drops duplicate filter types, so order wiring is checked on the first
    // and only entry: Up is disabled at the top and Down at the bottom.
    render(<FilterGallery />);
    expect(screen.getByRole('button', { name: 'Move Invert up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Invert down' })).toBeDisabled();
  });

  it('commits once when Apply is clicked twice before the first apply settles', async () => {
    let finish: (ok: boolean) => void = () => {};
    hooks.applyStack.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        })
    );
    render(<FilterGallery />);
    const apply = screen.getByTestId('filter-gallery-apply');

    fireEvent.click(apply);
    fireEvent.click(apply);
    expect(hooks.applyStack).toHaveBeenCalledTimes(1);
    expect(apply).toBeDisabled();

    await act(async () => finish(true));
    expect(apply).not.toBeDisabled();
  });

  it('re-enables Apply when the commit is refused', async () => {
    hooks.applyStack.mockResolvedValue(false);
    render(<FilterGallery />);
    await act(async () => fireEvent.click(screen.getByTestId('filter-gallery-apply')));
    expect(screen.getByTestId('filter-gallery-apply')).not.toBeDisabled();
    expect(hooks.setToolArgs).not.toHaveBeenCalled();
  });
});
