import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { ImageLayerSource, Layer } from '../layer-types.ts';
import { MERGE_ACTION, OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// Repeated merge lifecycle (PEWORK-1248). The counts are of JavaScript objects
// this jsdom harness can see: every `createImageBitmap` result and every canvas
// constructed after setup. They are not browser memory or RSS measurements.

const size = { width: 4, height: 1 };
const frame = documentFrameFromSize(size);
const red = [200, 0, 0, 255];
const green = [0, 150, 0, 255];
const blue = [0, 0, 100, 255];
const hidden = [9, 9, 9, 255];
// red covers x 0-1, green x 1-2 above it, blue x 2-3 above both.
const composite = [...red, ...green, ...blue, ...blue];
const order = ['red', 'green', 'blue', 'hidden'];

type Carrier = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };

function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return { width, height, pixels: bytes, close: vi.fn(() => bytes.fill(0)) } as unknown as Carrier;
}

function raster(id: string, x: number, rgba: number[], visible = true) {
  const pos = { x, y: 0, width: 2, height: 1 };
  const bitmap = makeBitmap(2, 1, [...rgba, ...rgba]);
  return {
    id,
    name: id,
    order: order.indexOf(id),
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: id + '.png', isBedrock: false, pos },
  } satisfies Layer;
}

function pixels(source: unknown) {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected pixel-bearing source');
  return Array.from(image.data);
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function setup(documentId: string) {
  const layers = {
    red: raster('red', 0, red),
    green: raster('green', 1, green),
    blue: raster('blue', 2, blue),
    hidden: raster('hidden', 0, hidden, false),
  };
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const allocations: Carrier[] = [];
  const copy = vi.fn(async (source: unknown) => {
    const image = readPixelSource(source);
    if (!image) throw new Error('Cannot copy non-pixel source');
    const bitmap = makeBitmap(image.width, image.height, image.data);
    allocations.push(bitmap);
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', copy);
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = canvas;
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'red',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'red', hasImage: true },
      },
    });
  });

  const current = () => hook.result.current;
  const redraw = () => {
    expect(drawLayersToCanvas(canvas, Object.values(current().store.layers), frame)).toBe(true);
    expect(pixels(canvas)).toEqual(composite);
  };
  const merge = async () => {
    redraw();
    let merged: Layer | null = null;
    await act(async () => {
      merged = await current().layers.mergeAllLayers();
    });
    const layer = merged as Layer | null;
    if (!layer) throw new Error('Merge refused');
    return layer;
  };
  const undo = () => act(async () => void (await current().history.undo()));
  const redo = () => act(async () => void (await current().history.redo()));
  const expectOriginalStack = () => {
    const stack = Object.values(current().store.layers).sort((a, b) => a.order - b.order);
    expect(stack.map((layer) => [layer.id, layer.visible])).toEqual([
      ['red', true],
      ['green', true],
      ['blue', true],
      ['hidden', false],
    ]);
    for (const layer of stack) {
      expect(layer.bitmap).toBe(layers[layer.id as keyof typeof layers].bitmap);
      expect(layers[layer.id as keyof typeof layers].bitmap.close).not.toHaveBeenCalled();
    }
    redraw();
  };
  redraw();
  return { ...hook, allocations, copy, merge, undo, redo, redraw, expectOriginalStack };
}

/** Counts canvases constructed from here on, DOM and offscreen. */
function countCanvases() {
  const counter = { dom: 0, offscreen: 0 };
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string, options?: ElementCreationOptions) => {
    if (tag === 'canvas') counter.dom += 1;
    return createElement(tag, options);
  });
  vi.stubGlobal(
    'OffscreenCanvas',
    new Proxy(globalThis.OffscreenCanvas, {
      construct(target, args: [number, number]) {
        counter.offscreen += 1;
        return Reflect.construct(target, args);
      },
    })
  );
  return counter;
}

const closes = (bitmaps: readonly Carrier[]) => bitmaps.map((bitmap) => bitmap.close.mock.calls.length);

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('repeated merge lifecycle', () => {
  it('keeps one merged raster over five merge and undo cycles, closing each discarded redo exactly once', async () => {
    const id = 'pe1248-cycles';
    const t = setup(id);
    try {
      const canvases = countCanvases();
      const spent = async (step: () => Promise<unknown>) => {
        const before = { ...canvases };
        await step();
        return { dom: canvases.dom - before.dom, offscreen: canvases.offscreen - before.offscreen };
      };
      for (let cycle = 0; cycle < 5; cycle += 1) {
        t.redraw();
        const merging = await spent(() =>
          act(async () => {
            expect(await t.result.current.layers.mergeAllLayers()).not.toBeNull();
          })
        );
        // Merge captures the live canvas and constructs none of its own.
        expect(merging).toEqual({ dom: 0, offscreen: 0 });
        expect(t.result.current.store.history).toHaveLength(2);
        expect(t.result.current.store.historyIndex).toBe(1);
        // The previous cycle's raster left with the truncated redo entry.
        expect(closes(t.allocations)).toEqual([...Array<number>(cycle).fill(1), 0]);
        // Undo's replay composite constructs a fixed pair, the same every cycle.
        expect(await spent(t.undo)).toEqual({ dom: 1, offscreen: 1 });
        expect(t.result.current.store.historyIndex).toBe(0);
        expect(Object.values(t.result.current.store.layers).map((layer) => layer.tmpCanvas)).toEqual([
          null,
          null,
          null,
          null,
        ]);
        t.expectOriginalStack();
      }
      // One bitmap per merge; undo allocates none.
      expect(t.copy).toHaveBeenCalledTimes(5);

      const last = t.allocations[4]!;
      await t.redo();
      const [merged] = Object.values(t.result.current.store.layers);
      expect(merged?.bitmap).toBe(last);
      expect((merged?.source as ImageLayerSource).bitmap).toBe(last);
      expect(pixels(last)).toEqual(composite);
      expect(t.copy).toHaveBeenCalledTimes(5);

      // A branch edit that is not a merge discards the redo raster too.
      await t.undo();
      act(() => {
        t.result.current.layers.updateLayer('red', { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION);
      });
      expect(t.result.current.store.history.some((entry) => entry.actionName === MERGE_ACTION)).toBe(false);
      expect(closes(t.allocations)).toEqual([1, 1, 1, 1, 1]);
      t.unmount();
      expect(closes(t.allocations)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      t.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('retains every accepted merge for undo, without a history cap, and releases each once on teardown', async () => {
    const id = 'pe1248-stacked';
    const t = setup(id);
    try {
      for (let index = 0; index < 5; index += 1) await t.merge();
      expect(t.result.current.store.history).toHaveLength(6);
      expect(new Set(t.allocations).size).toBe(5);
      expect(closes(t.allocations)).toEqual([0, 0, 0, 0, 0]);
      for (let index = 4; index >= 1; index -= 1) {
        await t.undo();
        const [layer] = Object.values(t.result.current.store.layers);
        expect(layer?.bitmap).toBe(t.allocations[index - 1]);
        expect(pixels(layer?.bitmap)).toEqual(composite);
      }
      await t.undo();
      t.expectOriginalStack();
      expect(closes(t.allocations)).toEqual([0, 0, 0, 0, 0]);
      t.unmount();
      getAssetRegistry().disposeDocument(id);
      expect(closes(t.allocations)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      t.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('keeps the accepted state after a rejected allocation and merges on the next request', async () => {
    const id = 'pe1248-reject-then-merge';
    const t = setup(id);
    try {
      const error = new Error('injected bitmap allocation failure');
      t.copy.mockRejectedValueOnce(error);
      const history = t.result.current.store.history;
      await act(async () => {
        await expect(t.result.current.layers.mergeAllLayers()).rejects.toBe(error);
      });
      expect(t.result.current.store.history).toBe(history);
      t.expectOriginalStack();
      const layer = await t.merge();
      expect(pixels(layer.bitmap)).toEqual(composite);
      expect(t.result.current.store.history).toHaveLength(2);
      expect(closes(t.allocations)).toEqual([0]);
    } finally {
      t.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});
