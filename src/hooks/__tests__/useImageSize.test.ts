import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useImageSize } from '../useImageSize.ts';

const state = vi.hoisted(() => ({
  tool: { toolArgs: { toolName: 'crop' } as Record<string, unknown> },
  store: {
    documentId: 'doc',
    totalSize: { width: 4, height: 3 },
    documentFrame: { x: 0, y: 0, width: 4, height: 3 },
    layers: {} as Record<string, unknown>,
  },
}));
vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [state.store] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ applyImageSize: vi.fn() }) }));
vi.mock('../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => state.tool }));

const hook = () => renderHook(() => useImageSize()).result.current;
const raster = {
  id: 'a',
  name: 'Photo',
  operations: [],
  bitmap: { width: 4, height: 3 },
  pos: { x: 0, y: 0, width: 4, height: 3 },
};

describe('useImageSize', () => {
  beforeEach(() => {
    state.tool.toolArgs = { toolName: 'crop', rect: null };
    state.store.layers = { a: raster };
  });

  it('is available for plain rasters, and answers for a size', () => {
    expect(hook().refusal).toBeNull();
    expect(hook().refusalFor({ width: 8, height: 6 })).toBeNull();
    expect(hook().refusalFor({ width: 0, height: 6 })).toMatch(/whole number/);
  });

  it('is unavailable while a crop box is drawn', () => {
    state.tool.toolArgs = { toolName: 'crop', rect: { x1: 0, y1: 0, x2: 2, y2: 2 } };
    expect(hook().refusal).toMatch(/crop is not finished/);
  });

  it('stays available for a layer it cannot resize, and names it only for a new number of pixels', () => {
    state.store.layers = { a: { ...raster, name: 'Title', source: { kind: 'tool', args: { toolName: 'text' } } } };
    expect(hook().refusal).toBeNull();
    expect(hook().refusalFor({ width: 4, height: 3 })).toBeNull();
    expect(hook().refusalFor({ width: 8, height: 6 })).toMatch(/"Title"/);
  });
});
