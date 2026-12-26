import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useCanvasSize } from '../useCanvasSize.ts';

const tool = vi.hoisted(() => ({ toolArgs: { toolName: 'crop' } as Record<string, unknown> }));
vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [{ totalSize: { width: 4, height: 3 } }] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ applyCanvasSize: vi.fn() }) }));
vi.mock('../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => tool }));

const rect = { x1: 0, y1: 0, x2: 2, y2: 2 };
const refusal = () => renderHook(() => useCanvasSize()).result.current.refusal;

describe('useCanvasSize', () => {
  beforeEach(() => {
    tool.toolArgs = { toolName: 'crop', rect: null };
  });

  it('is unavailable, with the reason, only while a crop box is drawn', () => {
    expect(refusal()).toBeNull();
    tool.toolArgs = { toolName: 'crop', rect };
    expect(refusal()).toMatch(/crop is not finished/);
    tool.toolArgs = { toolName: 'shape', rect };
    expect(refusal()).toBeNull();
  });
});
