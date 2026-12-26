/**
 * `invertActiveLayer` answers with a reason, and does not reject, when the commit throws or the selection cannot be read
 * into a snapshot: the menu item and the shortcut call it without awaiting (PEWORK-1563).
 */
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useInvertLayer } from '../useInvertLayer.ts';

const updateLayerByTool = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));
const describeProcessorStaging = vi.hoisted(() => vi.fn());
const getSelectionProcessorSnapshot = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => ({
  layers: {} as Record<string, unknown>,
  activeLayerId: null as string | null,
  selections: [] as unknown[],
  activeSelectionId: null as string | null,
  previewLayers: { current: {} as Record<string, unknown> },
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool }) }));
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>()),
  describeProcessorStaging,
}));
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  getSelectionProcessorSnapshot,
}));

const bitmap = { width: 10, height: 10 };
const selection = { id: 'sel-1', isActive: true, points: [], metadata: { featherRadius: 3 } };

const run = async () => {
  const { result } = renderHook(() => useInvertLayer());
  return result.current.invertActiveLayer();
};
const codeOf = (result: Awaited<ReturnType<typeof run>>) => (result.ok ? null : result.refusal.code);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  storeState.layers = {
    'layer-1': { id: 'layer-1', bitmap, pos: { x: 0, y: 0, width: 10, height: 10 }, operations: [] },
  };
  storeState.activeLayerId = 'layer-1';
  storeState.selections = [selection];
  storeState.activeSelectionId = 'sel-1';
  storeState.previewLayers.current = {};
  describeProcessorStaging.mockReturnValue({ bounds: { x: 0, y: 0, width: 10, height: 10 } });
  getSelectionProcessorSnapshot.mockReturnValue({ points: [[{ x: 0, y: 0 }]], featherRadius: 3, antiAlias: false });
});

describe('useInvertLayer: a throw outside the refusals it names', () => {
  it('answers commit-refused, instead of rejecting, when the commit throws', async () => {
    updateLayerByTool.mockRejectedValueOnce(new Error('the store threw'));

    expect(codeOf(await run())).toBe('commit-refused');
  });

  it('answers commit-refused, instead of rejecting, when the selection cannot be read into a snapshot', async () => {
    getSelectionProcessorSnapshot.mockImplementationOnce(() => {
      throw new Error('selection store changed under the snapshot');
    });

    expect(codeOf(await run())).toBe('commit-refused');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });
});
