import { describe, expect, it } from 'vitest';
import { preservesSelectionOnToolSwitch } from '../selection-tool-support.ts';

describe('preservesSelectionOnToolSwitch', () => {
  it.each([
    'reposition',
    'polygonal-lasso',
    'rectangular-selection',
    'brush',
    'pencil',
    'paint-bucket',
    'magic-eraser',
    'eraser',
    'clone-stamp',
    'gradient',
    'curves',
    'dodge',
    'burn',
    'sponge',
    'patch',
    'eyedropper',
    'hand',
  ] as const)('keeps a selection for %s', (toolName) => {
    expect(preservesSelectionOnToolSwitch(toolName)).toBe(true);
  });

  it.each(['draw', 'blur', 'smudge', 'crop'] as const)(
    'does not keep a selection for unsupported pixel tool %s',
    (toolName) => {
      expect(preservesSelectionOnToolSwitch(toolName)).toBe(false);
    }
  );
});
