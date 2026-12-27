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

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, vi.fn()],
}));

vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool }),
}));

// Only the staged frame is stubbed: the pixel-limit precheck reads the real presentation bounds.
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>()),
  describeProcessorStaging,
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

const run = async () => {
  const { result } = renderHook(() => useInvertLayer());
  return result.current.invertActiveLayer();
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

describe('useInvertLayer', () => {
  it('inverts the whole active layer as one tool action when nothing is selected', async () => {
    expect(await run()).toEqual({ ok: true });

    expect(describeProcessorStaging).not.toHaveBeenCalled();
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({ id: 'layer-1', toolArgs: { toolName: 'invert' } });
  });

  it('snapshots the active selection into the staged layer space with its feather and anti-alias', async () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    const bounds = { x: 5, y: 7, width: 10, height: 10 };
    const points = [[{ x: 0, y: 0 }]];
    describeProcessorStaging.mockReturnValue({ bounds });
    getSelectionProcessorSnapshot.mockReturnValue({ points, featherRadius: 3, antiAlias: false });

    await run();

    expect(getSelectionProcessorSnapshot).toHaveBeenCalledWith(selection, bounds);
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: { toolName: 'invert', selection: { points, featherRadius: 3, antiAlias: false } },
    });
  });

  it('inverts the bedrock (Background) layer in place, as one tool action', async () => {
    storeState.layers = { 'layer-1': { id: 'layer-1', bitmap, ...geometry, isBedrock: true, visible: true } };

    expect(await run()).toEqual({ ok: true });
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({ id: 'layer-1', toolArgs: { toolName: 'invert' } });
  });

  it('refuses a locked layer', async () => {
    storeState.layers = { 'layer-1': { id: 'layer-1', bitmap, ...geometry, locked: true } };

    expect(codeOf(await run())).toBe('locked');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it("leaves another tool's uncommitted preview on the layer alone", async () => {
    storeState.previewLayers.current = { 'layer-1': { layer: {}, toolArgs: { toolName: 'levels' } } };

    expect(codeOf(await run())).toBe('pending-preview');
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it.each([
    ['no active layer', 'no-layer', () => (storeState.activeLayerId = null)],
    ['a layer with no pixels', 'no-pixels', () => (storeState.layers = { 'layer-1': { id: 'layer-1', ...geometry } })],
  ])('refuses %s with a reason', async (_label, code, arrange) => {
    arrange();

    expect(codeOf(await run())).toBe(code);
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('records nothing when the layer cannot be staged for the selection mask', async () => {
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
    describeProcessorStaging.mockImplementation(() => {
      throw new Error('too large');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(codeOf(await run())).toBe('stage-failed');
    expect(updateLayerByTool).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });
});
