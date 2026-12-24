import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useApplyCurves } from '../useApplyCurves.ts';
import { MAX_CURVE_KNOTS, IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';

const updateLayerByTool = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));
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
// Only staging is stubbed: the pixel-limit precheck reads the real presentation bounds.
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>()),
  stageProcessorInput,
}));
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  getSelectionProcessorSnapshot,
}));

const bitmap = { width: 10, height: 10 };
const pos = { x: 0, y: 0, width: 10, height: 10 };
// The fields the pixel-limit precheck reads to size the raster the command would stage.
const geometry = { pos, operations: [] };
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
  return result.current.applyCurves(curves);
};
const codeOf = (result: Awaited<ReturnType<typeof run>>) => (result.ok ? null : result.refusal.code);

beforeEach(() => {
  vi.clearAllMocks();
  storeState.layers = { 'layer-1': { id: 'layer-1', bitmap, ...geometry } };
  storeState.activeLayerId = 'layer-1';
  storeState.selections = [];
  storeState.activeSelectionId = null;
  storeState.previewLayers.current = {};
});

describe('useApplyCurves', () => {
  it('applies the curves to the active layer as one tool action when nothing is selected', async () => {
    expect(await run(lift)).toEqual({ ok: true });

    expect(stageProcessorInput).not.toHaveBeenCalled();
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: { toolName: 'curves', curves: lift },
    });
  });

  it('records nothing for an unchanged curve set, and says so', async () => {
    expect(codeOf(await run(IDENTITY_CURVES))).toBe('nothing-to-apply');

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

  it('applies the curves to the bedrock (Background) layer in place, as one tool action', async () => {
    storeState.layers = { 'layer-1': { id: 'layer-1', bitmap, ...geometry, isBedrock: true, visible: true } };

    expect(await run(lift)).toEqual({ ok: true });

    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: { toolName: 'curves', curves: lift },
    });
  });

  it('refuses a locked layer', async () => {
    storeState.layers = { 'layer-1': { id: 'layer-1', bitmap, ...geometry, locked: true } };

    expect(codeOf(await run(lift))).toBe('locked');

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('refuses a layer that holds another tool’s uncommitted preview', async () => {
    storeState.previewLayers.current = { 'layer-1': {} };

    expect(codeOf(await run(lift))).toBe('pending-preview');

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('refuses with a reason when there is no active layer or no bitmap', async () => {
    storeState.activeLayerId = null;
    expect(codeOf(await run(lift))).toBe('no-layer');
    storeState.activeLayerId = 'layer-1';
    storeState.layers = { 'layer-1': { id: 'layer-1', ...geometry } };
    expect(codeOf(await run(lift))).toBe('no-pixels');

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('logs and refuses with a reason when the active layer cannot be staged for a selection', async () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    stageProcessorInput.mockImplementation(() => {
      throw new Error('too large');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(codeOf(await run(lift))).toBe('stage-failed');

    expect(updateLayerByTool).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('turns a throwing layer edit into a commit-refused result and logs it, instead of rejecting', async () => {
    updateLayerByTool.mockRejectedValueOnce(new Error('store unmounted'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(codeOf(await run(lift))).toBe('commit-refused');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('can never store more knots than a curve may hold, so saved history never needs thinning on replay', async () => {
    const many = Array.from({ length: 60 }, (_, i): [number, number] => [i / 59, (i / 59) ** 2]);

    await run({ ...IDENTITY_CURVES, rgb: many, red: many });

    const stored = (updateLayerByTool.mock.calls[0] as unknown as [{ toolArgs: { curves: CurvesAdjustment } }])[0]
      .toolArgs.curves;
    for (const channel of [stored.rgb, stored.red, stored.green, stored.blue]) {
      expect(channel.length).toBeLessThanOrEqual(MAX_CURVE_KNOTS);
    }
    expect(stored.rgb[0]).toEqual([0, 0]);
    expect(stored.rgb.at(-1)).toEqual([1, 1]);
  });
});
