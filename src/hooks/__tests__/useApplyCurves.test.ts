import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useApplyCurves } from '../useApplyCurves.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';

const updateLayerByTool = vi.hoisted(() => vi.fn(async () => undefined));
const stageProcessorInput = vi.hoisted(() => vi.fn());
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
vi.mock('../../contexts/presentation-evaluator.ts', () => ({ stageProcessorInput }));
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  getSelectionProcessorSnapshot,
}));

const bitmap = { width: 10, height: 10 };
const selection = {
  id: 'sel-1',
  isActive: true,
  points: [],
  metadata: { featherRadius: 3, magneticLasso: { antiAlias: false } },
};
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.7],
    [1, 1],
  ],
};

const run = async (curves: CurvesAdjustment) => {
  const { result } = renderHook(() => useApplyCurves());
  await result.current.applyCurves(curves);
};

beforeEach(() => {
  vi.clearAllMocks();
  storeState.layers = { 'layer-1': { id: 'layer-1', bitmap } };
  storeState.activeLayerId = 'layer-1';
  storeState.selections = [];
  storeState.activeSelectionId = null;
  storeState.previewLayers.current = {};
});

describe('useApplyCurves', () => {
  it('applies the curves to the active layer as one tool action when nothing is selected', async () => {
    await run(lift);

    expect(stageProcessorInput).not.toHaveBeenCalled();
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: { toolName: 'curves', curves: lift },
    });
  });

  it('records nothing for an unchanged curve set', async () => {
    await run(IDENTITY_CURVES);

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('stores normalised curves, so out-of-range knots never reach history', async () => {
    await run({
      ...IDENTITY_CURVES,
      rgb: [
        [0.5, 9],
        [-1, 0.2],
      ],
    });

    const call = updateLayerByTool.mock.calls[0] as unknown as [{ toolArgs: { curves: CurvesAdjustment } }];
    for (const [x, y] of call[0].toolArgs.curves.rgb) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
    }
  });

  it('snapshots the active selection into the staged layer space', async () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    const bounds = { x: 5, y: 7, width: 10, height: 10 };
    const points = [[{ x: 0, y: 0 }]];
    stageProcessorInput.mockReturnValue({ bounds });
    getSelectionProcessorSnapshot.mockReturnValue({ points, featherRadius: 3, antiAlias: false });

    await run(lift);

    expect(getSelectionProcessorSnapshot).toHaveBeenCalledWith(selection, bounds);
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: { toolName: 'curves', curves: lift, selection: { points, featherRadius: 3, antiAlias: false } },
    });
  });

  it('refuses the bedrock layer', async () => {
    storeState.layers = { 'layer-1': { id: 'layer-1', bitmap, isBedrock: true } };

    await run(lift);

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('refuses a layer that holds another tool’s uncommitted preview', async () => {
    storeState.previewLayers.current = { 'layer-1': {} };

    await run(lift);

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('does nothing with no active layer or no bitmap', async () => {
    storeState.activeLayerId = null;
    await run(lift);
    storeState.activeLayerId = 'layer-1';
    storeState.layers = { 'layer-1': { id: 'layer-1' } };
    await run(lift);

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('logs and does nothing when the active layer cannot be staged for a selection', async () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    stageProcessorInput.mockImplementation(() => {
      throw new Error('too large');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await run(lift);

    expect(updateLayerByTool).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
