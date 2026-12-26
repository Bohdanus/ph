import { fireEvent, render, screen } from '@testing-library/react';
import { omit } from 'lodash-es';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ColorReplacement from '../ColorReplacement/ColorReplacement.tsx';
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

describe('Color Replacement options bar: Mode', () => {
  const mode = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Mode' });

  it('offers the four modes in Photoshop’s order, on Color', () => {
    render(<ColorReplacement />);

    expect(Array.from(mode().options, ({ text }) => text)).toEqual(['Hue', 'Saturation', 'Color', 'Luminosity']);
    expect(mode().value).toBe('color');
  });

  it('writes the chosen mode to the tool settings', () => {
    render(<ColorReplacement />);

    fireEvent.change(mode(), { target: { value: 'luminosity' } });

    expect(toolState.patch).toHaveBeenCalledWith('color-replacement', { mode: 'luminosity' });
  });

  it('shows Color for settings that carry no mode', () => {
    toolState.args = omit(defaultSettings['color-replacement'], 'mode');
    render(<ColorReplacement />);

    expect(mode().value).toBe('color');
  });
});
