import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { ToolProcessorDefinition } from '../../tools/toolProcessors.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { stageProcessorInputForTool } from '../presentation-evaluator.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { RENAME_LAYER_ACTION } from '../../util/constants.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

type Allocation = { id: number; width: number; height: number; role: string };
type Readback = { source: number; width: number; height: number };
let allocations: Allocation[];
let reads: Readback[];
let failNext: ((width: number, height: number) => boolean) | undefined;

// A small nearest-neighbor canvas for identity presentations. Keep every observed
// allocation and readback in the accounting until the end of the operation.
// Source: 1c7061f / 5a96782 / 12a8ec1. The bound assumes default RGBA8
// readbacks and excludes browser/GPU overhead and processor-internal scratch.
// Borrowed input is counted separately; owned aliases are counted once.
class MeasuredCanvas {
  readonly data: Uint8ClampedArray;
  readonly record: Allocation;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    if (failNext?.(width, height)) {
      failNext = undefined;
      throw new RangeError('injected canvas allocation refusal');
    }
    this.record = { id: allocations.length, width, height, role: 'scratch' };
    allocations.push(this.record);
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const { data: pixels, width: targetWidth, height: targetHeight, record } = this;
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      fillStyle: '',
      filter: '',
      imageSmoothingEnabled: false,
      fillRect() {
        pixels.fill(255);
      },
      drawImage(source: MeasuredCanvas, x: number, y: number, width = source.width, height = source.height) {
        for (let dy = 0; dy < height; dy++) {
          for (let dx = 0; dx < width; dx++) {
            const tx = x + dx,
              ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= targetWidth || ty >= targetHeight) continue;
            const from =
              (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) * 4;
            pixels.set(source.data.subarray(from, from + 4), (ty * targetWidth + tx) * 4);
          }
        }
      },
      getImageData(x: number, y: number, width: number, height: number) {
        reads.push({ source: record.id, width, height });
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * targetWidth + x) * 4;
          data.set(pixels.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          pixels.set(image.data.subarray(start, start + image.width * 4), ((row + y) * targetWidth + x) * 4);
        }
      },
    };
  }
}

const bitmap = (canvas: MeasuredCanvas) => canvas as unknown as BitmapSource;
function fixture(width: number, height: number, role: string) {
  const canvas = new MeasuredCanvas(width, height);
  canvas.record.role = role;
  for (let i = 0; i < width * height; i++) canvas.data.set([10 + i, 0, 0, 255], i * 4);
  return canvas;
}
const size = { width: 3, height: 2 };
const bounds = { x: 10, y: 10, ...size };
function layer(source: MeasuredCanvas): Layer {
  return {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: bitmap(source),
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: bounds,
    presentationBounds: null,
    operations: [],
  };
}
const processor = { imageProcessor: vi.fn() } as unknown as ToolProcessorDefinition;
const args = (toolName: 'brush' | 'eraser') => ({ toolName }) as ToolArgs;
function totals() {
  const pixels = (items: { width: number; height: number }[]) =>
    items.reduce((sum, item) => sum + item.width * item.height, 0);
  return {
    borrowed: pixels(allocations.filter((a) => a.role === 'borrowed')) * 4,
    scratch: pixels(allocations.filter((a) => a.role !== 'borrowed')) * 4,
    readback: pixels(reads) * 4,
  };
}

beforeEach(() => {
  allocations = [];
  reads = [];
  failNext = undefined;
  vi.stubGlobal('OffscreenCanvas', MeasuredCanvas);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('raster backing explicit allocation characterization', () => {
  it.each([
    { physical: [3, 2], expected: { borrowed: 24, scratch: 0, readback: 0 } },
    { physical: [6, 4], expected: { borrowed: 96, scratch: 120, readback: 48 } },
    { physical: [6, 3], expected: { borrowed: 72, scratch: 96, readback: 48 } },
  ])('accounts for identity results at physical size $physical', ({ physical, expected }) => {
    const original = fixture(physical[0]!, physical[1]!, 'borrowed');
    const before = original.data.slice();
    const staged = stageProcessorInputForTool(layer(original), bitmap(original), {}, true);
    const result = restoreToolRasterBacking(
      staged.backing,
      staged.bitmap,
      staged.bounds,
      undefined,
      processor,
      args('brush'),
      size
    );
    if (staged.backing) {
      expect(result).toBe(staged.backing.canvas);
      expect(staged.bitmap).not.toBe(bitmap(original));
    } else {
      expect(result).toBe(bitmap(original));
    }
    expect(original.data).toEqual(before);
    expect(totals()).toEqual(expected);
  });

  it('enforces the existing per-surface limits without mutating the borrowed raster', () => {
    const original = fixture(6, 4, 'borrowed');
    const before = original.data.slice();
    expect(() =>
      stageProcessorInputForTool(layer(original), bitmap(original), { maxStagingPixelCount: 5 }, true)
    ).toThrow('pixel staging budget');
    expect(allocations).toHaveLength(1);
    // The logical surface fits 12 pixels, but the physical backing needs 24.
    expect(() =>
      stageProcessorInputForTool(layer(original), bitmap(original), { maxStagingPixelCount: 12 }, true)
    ).toThrow('Raster backing exceeds the pixel budget');
    expect(allocations.map((a) => [a.width, a.height])).toEqual([
      [6, 4],
      [3, 2],
    ]);
    expect(original.data).toEqual(before);
    const staged = stageProcessorInputForTool(layer(original), bitmap(original), { maxStagingPixelCount: 24 }, true);
    expect(staged.backing?.canvas.width).toBe(6);
    expect(original.data).toEqual(before);
  });

  it('counts old and expanded backing together for left/top growth', () => {
    const original = fixture(6, 4, 'borrowed');
    const before = original.data.slice();
    const staged = stageProcessorInputForTool(layer(original), bitmap(original), {}, true);
    const grown = new MeasuredCanvas(4, 3);
    grown.record.role = 'processor output';
    const logical = staged.bitmap as unknown as MeasuredCanvas;
    for (let y = 0; y < 2; y++) {
      grown.data.set(logical.data.subarray(y * 12, y * 12 + 12), ((y + 1) * 4 + 1) * 4);
    }
    grown.data.set([99, 0, 0, 255], 0);
    const result = restoreToolRasterBacking(
      staged.backing,
      bitmap(grown),
      bounds,
      { x: 9, y: 9, width: 4, height: 3 },
      processor,
      args('brush'),
      size
    ) as unknown as MeasuredCanvas;
    expect([result.width, result.height]).toEqual([8, 6]);
    expect(Array.from(result.data.slice(0, 4))).toEqual([99, 0, 0, 255]);
    for (let y = 0; y < 4; y++) {
      expect(result.data.slice(((y + 2) * 8 + 2) * 4, ((y + 2) * 8 + 8) * 4)).toEqual(
        before.slice(y * 24, y * 24 + 24)
      );
    }
    expect(original.data).toEqual(before);
    expect(allocations.filter((a) => a.role === 'scratch').map((a) => [a.width, a.height])).toEqual([
      [3, 2],
      [6, 4],
      [8, 6],
    ]);
    expect(totals()).toEqual({ borrowed: 96, scratch: 360, readback: 88 });
    expect(reads.map((r) => [r.width, r.height])).toEqual([
      [3, 2],
      [4, 3],
      [2, 2],
    ]);
  });

  it('accounts for the opaque eraser input and independent coverage without double-counting aliases', () => {
    const original = fixture(6, 4, 'borrowed');
    const before = original.data.slice();
    const staged = stageProcessorInputForTool(layer(original), bitmap(original), {}, true);
    const erase = {
      imageProcessor: (input: { bitmap: MeasuredCanvas }) => () => {
        expect(input.bitmap.data.every((byte) => byte === 255)).toBe(true);
        const coverage = new MeasuredCanvas(3, 2);
        coverage.data.fill(255);
        coverage.data[3] = 0;
        return [bitmap(coverage)];
      },
    } as unknown as ToolProcessorDefinition;
    const result = restoreToolRasterBacking(
      staged.backing,
      staged.bitmap,
      bounds,
      undefined,
      erase,
      args('eraser'),
      size
    ) as unknown as MeasuredCanvas;
    expect(result.data[3]).toBe(0);
    expect(result.data[11]).toBe(255);
    expect(original.data).toEqual(before);
    // The processed raster is not read (PEWORK-2066): the baseline, the coverage and the backing cells are.
    expect(totals()).toEqual({ borrowed: 96, scratch: 168, readback: 64 });
    expect(reads.map((r) => [r.width, r.height])).toEqual([
      [3, 2],
      [3, 2],
      [2, 2],
    ]);
  });

  it('refuses expansion and eraser coverage before modifying the borrowed source; a later edit succeeds', () => {
    const original = fixture(6, 4, 'borrowed');
    const before = original.data.slice();
    const staged = stageProcessorInputForTool(layer(original), bitmap(original), {}, true);
    const grown = new MeasuredCanvas(4, 3);
    failNext = (w, h) => w === 8 && h === 6;
    expect(() =>
      restoreToolRasterBacking(
        staged.backing,
        bitmap(grown),
        bounds,
        { x: 9, y: 9, width: 4, height: 3 },
        processor,
        args('brush'),
        size
      )
    ).toThrow('allocation refusal');
    failNext = (w, h) => w === 3 && h === 2;
    expect(() =>
      restoreToolRasterBacking(staged.backing, staged.bitmap, bounds, undefined, processor, args('eraser'), size)
    ).toThrow('allocation refusal');
    expect(original.data).toEqual(before);
    expect(
      restoreToolRasterBacking(staged.backing, staged.bitmap, bounds, undefined, processor, args('brush'), size)
    ).toBe(staged.backing!.canvas);
  });

  it.each(['expansion', 'coverage'] as const)(
    'the live caller rejects failed %s without losing history and accepts the next edit',
    (failure) => {
      const original = fixture(6, 4, 'borrowed');
      const before = original.data.slice();
      const source = layer(original);
      const useHarness = () => {
        const [store, dispatch] = useStore();
        return { store, dispatch, layers: useLayers(), history: useHistory() };
      };
      const { result } = renderHook(useHarness, { wrapper: StoreProvider });
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.dispatch({
          type: 'BATCH_UPDATES',
          payload: {
            layers: { raster: source },
            activeLayerId: 'raster',
            totalSize: size,
            documentFrame: documentFrameFromSize(size),
            hasImage: true,
          },
        });
      });
      act(() => result.current.layers.updateLayer('raster', { name: 'Renamed' }, RENAME_LAYER_ACTION));
      const currentSource = result.current.store.layers.raster;
      const brush = vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation(() => () => {
        const grown = new MeasuredCanvas(4, 3);
        failNext = (w, h) => w === 8 && h === 6;
        return [bitmap(grown), { x: 9, y: 9, width: 4, height: 3 }];
      });
      vi.spyOn(toolProcessors.eraser, 'imageProcessor').mockImplementation((input) => () => {
        failNext = (w, h) => w === 3 && h === 2;
        return [(input as { bitmap: BitmapSource }).bitmap];
      });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const history = result.current.store.history;
      const historyIndex = result.current.store.historyIndex;
      const dirty = result.current.store.hasUnsavedChanges;
      act(() => {
        expect(
          result.current.layers.tempUpdateLayer({
            id: 'raster',
            toolArgs: args(failure === 'coverage' ? 'eraser' : 'brush'),
          })
        ).toBe(false);
        result.current.layers.commitDirtyTool();
      });
      expect(result.current.store.history).toBe(history);
      expect(result.current.store.historyIndex).toBe(historyIndex);
      expect(result.current.store.hasUnsavedChanges).toBe(dirty);
      expect(result.current.store.previewLayers.current.raster).toBeUndefined();
      expect(result.current.store.layers.raster).toBe(currentSource);
      expect(original.data).toEqual(before);
      expect(error).toHaveBeenCalled();
      brush.mockImplementation((input) => () => [(input as { bitmap: BitmapSource }).bitmap]);
      act(() => {
        expect(result.current.layers.tempUpdateLayer({ id: 'raster', toolArgs: args('brush') })).toBe(true);
        result.current.layers.commitDirtyTool();
      });
      expect(result.current.store.history).toHaveLength(history.length + 1);
      expect(original.data).toEqual(before);
    }
  );
});
