// Goes to: src/hooks/__tests__/useImageSize.edges.test.ts (a new file under src/, no registration needed).
//
// The size answer the Image Size dialog asks the hook for: a size that changes only one side is still a new
// size, and is checked as one.
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useImageSize } from '../useImageSize.ts';

const state = vi.hoisted(() => ({
  store: {
    documentId: 'doc',
    totalSize: { width: 4, height: 3 },
    documentFrame: { x: 0, y: 0, width: 4, height: 3 },
    layers: {
      a: {
        id: 'a',
        name: 'Photo',
        operations: [],
        bitmap: { width: 4, height: 3 },
        pos: { x: 0, y: 0, width: 4, height: 3 },
      },
    } as Record<string, unknown>,
  },
}));
vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [state.store] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ applyImageSize: vi.fn() }) }));
vi.mock('../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ toolArgs: { toolName: 'move' } }) }));

const refusalFor = renderHook(() => useImageSize()).result.current.refusalFor;

describe('useImageSize refusalFor', () => {
  it('answers null only for the size the document already has', () => {
    expect(refusalFor({ width: 4, height: 3 })).toBeNull();
  });

  it('checks a size that differs in one side only, whichever side it is', () => {
    expect(refusalFor({ width: 4, height: 30001 })).toMatch(/30,000 pixels per side/);
    expect(refusalFor({ width: 30001, height: 3 })).toMatch(/30,000 pixels per side/);
    expect(refusalFor({ width: 4, height: 0 })).toMatch(/whole number/);
    expect(refusalFor({ width: 0, height: 3 })).toMatch(/whole number/);
    expect(refusalFor({ width: 4, height: 6 })).toBeNull();
  });
});
