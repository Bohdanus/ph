import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ColorReplacement from '../ColorReplacement/ColorReplacement.tsx';
import { COLOR_REPLACEMENT_MODES } from '../../../tools/colorReplacement.ts';
import { defaultSettings } from '../../../tools/settings.ts';

const toolState = vi.hoisted(() => ({ args: {} as Record<string, unknown>, patch: vi.fn() }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({ useStore: () => [{ color: '#ff0000' }] }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: () => toolState.args, patchToolArgs: toolState.patch }),
}));

beforeEach(() => {
  toolState.args = { ...defaultSettings['color-replacement'] };
  toolState.patch.mockReset();
});

describe('Color Replacement options bar: where Mode sits and how it is wired', () => {
  const mode = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Mode' });

  it('puts Size first and Mode second, so the bar still drops its sliders from the end', () => {
    const { container } = render(<ColorReplacement />);
    const row = container.firstElementChild as HTMLElement;

    const labels = Array.from(row.children, (child) =>
      child.hasAttribute('data-bar-pin') ? 'pinned readout' : child.getAttribute('for')
    );
    expect(labels).toEqual([
      'color-replacement-size',
      'color-replacement-mode',
      'color-replacement-sampling',
      'color-replacement-limits',
      'color-replacement-tolerance',
      'color-replacement-smoothness',
      'color-replacement-opacity',
      'pinned readout',
    ]);
  });

  it('names its options by the stored ids, in Photoshop’s order, on one select a label points at', () => {
    render(<ColorReplacement />);

    expect(Array.from(mode().options, ({ value }) => value)).toEqual([...COLOR_REPLACEMENT_MODES]);
    expect(mode().id).toBe('color-replacement-mode');
    expect(document.querySelector('label[for="color-replacement-mode"]')).toContainElement(mode());
  });

  it.each(COLOR_REPLACEMENT_MODES)('writes %s, and only the mode, when it is chosen', (chosen) => {
    toolState.args = { ...defaultSettings['color-replacement'], mode: chosen === 'hue' ? 'luminosity' : 'hue' };
    render(<ColorReplacement />);

    fireEvent.change(mode(), { target: { value: chosen } });

    expect(toolState.patch).toHaveBeenCalledTimes(1);
    expect(toolState.patch).toHaveBeenCalledWith('color-replacement', { mode: chosen });
  });

  it.each(COLOR_REPLACEMENT_MODES)('shows the stored %s', (stored) => {
    toolState.args = { ...defaultSettings['color-replacement'], mode: stored };
    render(<ColorReplacement />);

    expect(mode().value).toBe(stored);
  });
});
