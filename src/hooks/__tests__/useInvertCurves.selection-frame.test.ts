/**
 * PEWORK-1528: with a selection, Invert and Curves need only the frame the layer would be staged into, so they make no
 * raster to learn it. The evaluator and the selection snapshot are real.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stageProcessorInput } from '../../contexts/presentation-evaluator.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useInvertLayer } from '../useInvertLayer.ts';

const updateLayerByTool = vi.hoisted(() => vi.fn(async (_edit: unknown): Promise<boolean> => true));
const storeState = vi.hoisted(() => ({
  documentId: 'doc-1',
  documentRevision: 0,
  branchRevision: 0,
  historyIndex: 0,
  layers: {} as Record<string, unknown>,
  activeLayerId: 'layer-1',
  selections: [] as unknown[],
  activeSelectionId: 'sel-1',
  previewLayers: { current: {} as Record<string, unknown> },
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool }) }));

let surfaces = 0;
class CountingCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    surfaces += 1;
  }
  getContext() {
    return new Proxy({}, { get: (_target, key) => (key === 'canvas' ? this : () => {}), set: () => true });
  }
}

/** A bitmap at twice the layer's size, so staging it takes a surface of its own. */
const bitmap = { width: 20, height: 20 } as unknown as ImageBitmap;
const layer = {
  id: 'layer-1',
  pos: { x: 3, y: 4, width: 10, height: 10 },
  bitmap,
  tmpCanvas: null,
  presentationBounds: null,
  operations: [],
} as unknown as Layer;
const selection = {
  id: 'sel-1',
  isActive: true,
  geometry: 'rectangle',
  sourceTool: 'rectangle-marquee',
  pos: { x: 5, y: 6, width: 4, height: 4 },
  points: [],
  metadata: { featherRadius: 2 },
} as never;

beforeEach(() => {
  surfaces = 0;
  updateLayerByTool.mockClear();
  storeState.layers = { 'layer-1': layer };
  storeState.selections = [selection];
  vi.stubGlobal('OffscreenCanvas', CountingCanvas);
});
afterEach(() => vi.unstubAllGlobals());

const COMMANDS = [
  ['Invert', async () => renderHook(() => useInvertLayer()).result.current.invertActiveLayer()],
  [
    'Curves',
    async () => {
      const { result } = renderHook(() => useApplyCurves());
      const lift = {
        rgb: [
          [0, 40],
          [255, 255],
        ],
      } as never;
      return act(async () => result.current.applyCurves(lift));
    },
  ],
] as const;

describe.each(COMMANDS)('%s with a selection', (_name, run) => {
  it('makes no canvas, and stores the selection in the frame staging would give', async () => {
    expect(await run()).toEqual({ ok: true });

    expect(surfaces).toBe(0);
    const staged = stageProcessorInput(layer, bitmap);
    expect(surfaces).toBe(1);
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: expect.objectContaining({ selection: getSelectionProcessorSnapshot(selection, staged.bounds) }),
    });
  });
});

/**
 * PEWORK-1563: the selection cap and unusable bounds, at the hooks. "Control" marks a case that also passes on the hooks
 * before 9373015ad. The accepted layers do not: the staging those hooks did made a canvas for each.
 */
describe.each(COMMANDS)('%s at the edges of staging', (_name, run) => {
  const boxed = (width: number, height: number) => {
    storeState.layers = { 'layer-1': { ...layer, pos: { x: 0, y: 0, width, height } } };
  };
  const refusedAs = async (code: string) => {
    const result = await run();
    expect(result.ok ? null : result.refusal.code).toBe(code);
    expect(surfaces).toBe(0);
    expect(updateLayerByTool).not.toHaveBeenCalled();
  };

  it('accepts a layer that fills the selection cap exactly, making no canvas', async () => {
    expect(4096 * 4096).toBe(MAX_RASTER_SELECTION_PIXELS);
    boxed(4096, 4096);

    expect(await run()).toEqual({ ok: true });

    expect(surfaces).toBe(0);
    expect(updateLayerByTool).toHaveBeenCalledOnce();
  });

  it('refuses one pixel over the selection cap (control)', async () => {
    expect(97 * 172_961).toBe(MAX_RASTER_SELECTION_PIXELS + 1);
    boxed(97, 172_961);

    await refusedAs('selection-over-pixel-limit');
  });

  it.each([
    ['no width', 0, 10],
    ['no height', 10, 0],
    ['a width that is not a number', Number.NaN, 10],
    ['an infinite width', Number.POSITIVE_INFINITY, 10],
  ])('refuses a layer with %s as stage-failed (control)', async (_label, width, height) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    boxed(width, height);

    await refusedAs('stage-failed');

    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  // Not refused, before or after: the bounds arithmetic reads a negative side as its extent.
  it('frames a layer with a negative side as staging does, making no canvas', async () => {
    boxed(10, -4);

    expect(await run()).toEqual({ ok: true });

    expect(surfaces).toBe(0);
    const staged = stageProcessorInput(storeState.layers['layer-1'] as Layer, bitmap);
    expect(updateLayerByTool).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      toolArgs: expect.objectContaining({ selection: getSelectionProcessorSnapshot(selection, staged.bounds) }),
    });
  });
});
