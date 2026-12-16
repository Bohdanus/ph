import { describe, expect, it } from 'vitest';
import { isToolVisible, type ToolVisibilityFlags } from '../tool-visibility.ts';
import { findToolProcessor, toolProcessors } from '../toolProcessors.ts';
import type { ToolName } from '../../contexts/tool-types.ts';

const off: ToolVisibilityFlags = { experimentalTools: false, toolsMenu: false };
const on: ToolVisibilityFlags = { experimentalTools: true, toolsMenu: false };

describe('tool visibility', () => {
  it('hides every unimplemented processor by default and retains it for opt-in', () => {
    const stubs = (Object.keys(toolProcessors) as ToolName[]).filter(
      (name) => findToolProcessor(name)?.commit === 'unimplemented'
    );
    expect(stubs).toEqual([
      'pen',
      'freeform-pen',
      'curvature-pen',
      'add-anchor-point',
      'delete-anchor-point',
      'convert-point',
      'custom-shape',
    ]);
    for (const name of [...stubs, 'blur', 'sharpen'] as ToolName[]) {
      expect(isToolVisible(name, off)).toBe(false);
      expect(isToolVisible(name, on)).toBe(true);
    }
  });

  it('keeps working raster and processor-free tools visible', () => {
    for (const name of ['brush', 'shape', 'crop', 'eyedropper', 'hand'] as const) {
      expect(isToolVisible(name, off)).toBe(true);
    }
  });
});
