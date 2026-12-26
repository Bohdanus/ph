import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import MagicEraser from '../MagicEraser.tsx';
import PaintBucket from '../PaintBucket.tsx';

/**
 * The Paint Bucket's All Layers checkbox: the bucket alone has it, it is off until it is turned on, it writes the one
 * field it is named for, and turning it off writes `false` rather than removing the field's meaning.
 */

const mockDispatch = vi.hoisted(() => vi.fn());
const toolArgs = vi.hoisted((): Record<string, unknown> => ({
  alpha: 1,
  color: '#000000',
  contiguous: true,
  tolerance: 32,
}));
const toolName = vi.hoisted(() => ({ current: 'paint-bucket' }));
const patchToolArgsMock = vi.hoisted(() =>
  vi.fn((_toolName: string, patch: Record<string, unknown>) => {
    Object.assign(toolArgs, patch);
  })
);

vi.mock('../../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ color: '#00aa00' }, mockDispatch],
}));
vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    getToolArgs: (name: string) => (name === toolName.current ? { ...toolArgs, toolName: toolName.current } : null),
    patchToolArgs: patchToolArgsMock,
  }),
}));

beforeEach(() => {
  for (const key of Object.keys(toolArgs)) delete toolArgs[key];
  Object.assign(toolArgs, { alpha: 1, color: '#000000', contiguous: true, tolerance: 32 });
  toolName.current = 'paint-bucket';
  patchToolArgsMock.mockClear();
});

describe('Paint Bucket All Layers checkbox', () => {
  it('is offered, unchecked while the field is unset, and labelled the way the e2e locators read it', () => {
    render(<PaintBucket />);
    const box = screen.getByLabelText('All Layers') as HTMLInputElement;
    expect(box).toHaveAttribute('type', 'checkbox');
    expect(box.checked).toBe(false);
    expect(box).toBeEnabled();
  });

  it('reads the stored value: checked only for true', () => {
    toolArgs.sampleAllLayers = true;
    const { unmount } = render(<PaintBucket />);
    expect((screen.getByLabelText('All Layers') as HTMLInputElement).checked).toBe(true);
    unmount();
    toolArgs.sampleAllLayers = false;
    render(<PaintBucket />);
    expect((screen.getByLabelText('All Layers') as HTMLInputElement).checked).toBe(false);
  });

  it('writes exactly the field it is named for, under the paint-bucket name, and nothing else', () => {
    const view = render(<PaintBucket />);

    fireEvent.click(screen.getByLabelText('All Layers'));
    expect(patchToolArgsMock.mock.calls).toEqual([['paint-bucket', { sampleAllLayers: true }]]);

    // The bar reads its args at render, so it is drawn again with what was written.
    view.rerender(<PaintBucket />);
    expect((screen.getByLabelText('All Layers') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('All Layers'));
    expect(patchToolArgsMock.mock.calls.at(-1)).toEqual(['paint-bucket', { sampleAllLayers: false }]);
    expect(toolArgs.contiguous).toBe(true);
  });

  it('does not touch Contiguous when Contiguous is clicked, and the other way round', () => {
    render(<PaintBucket />);

    fireEvent.click(screen.getByLabelText('Contiguous'));

    expect(patchToolArgsMock.mock.calls).toEqual([['paint-bucket', { contiguous: false }]]);
    expect(toolArgs.sampleAllLayers).toBeUndefined();
  });

  it('is not on the Magic Eraser bar, which erases the layer it is on', () => {
    toolName.current = 'magic-eraser';
    render(<MagicEraser />);

    expect(screen.queryByLabelText('All Layers')).toBeNull();
    expect(screen.getByLabelText('Contiguous')).toBeInTheDocument();
  });
});
