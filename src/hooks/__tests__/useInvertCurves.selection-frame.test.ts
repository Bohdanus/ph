/**
 * PEWORK-1528: with a selection, Invert and Curves need only the frame the layer would be staged into, so they make no
 * raster to learn it. The evaluator and the selection snapshot are real.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stageProcessorInput } from '../../contexts/presentation-evaluator.ts';
import type { Layer } from '../../contexts/layer-types.ts';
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
