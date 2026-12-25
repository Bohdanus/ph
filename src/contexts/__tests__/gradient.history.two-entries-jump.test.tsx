import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { materializeDocument } from '../materialization.ts';
import type { ToolArgs } from '../tool-types.ts';

// Two gradients in one history, one plain and one reversed: a jump straight to either entry, undo, redo and the
// recovery of the retained operations must all paint the bytes the live commit painted, and a gradient recorded without
// Reverse must keep no `reverse` key anywhere in the history.

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

type PixelSource = { width: number; height: number; pixels: Uint8ClampedArray };

/** A canvas that keeps its pixels, so the real Gradient processor reads and writes real bytes. */
class PixelCanvas implements PixelSource {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  private context: unknown;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
  }

  getContext() {
    if (this.context) return this.context;
    const state: Record<string, unknown> = { fillStyle: '#000000', globalAlpha: 1 };
    const methods: Record<string, (...args: never[]) => unknown> = {
      fillRect: (x: number, y: number, width: number, height: number) => {
        const hex = String(state.fillStyle);
        const rgba = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16)).concat(255);
        for (let row = y; row < y + height; row += 1) {
          for (let column = x; column < x + width; column += 1) this.pixels.set(rgba, (row * this.width + column) * 4);
        }
      },
      drawImage: (source: PixelSource, dx: number, dy: number) => {
        for (let row = 0; row < source.height; row += 1) {
          for (let column = 0; column < source.width; column += 1) {
            if (dx + column < 0 || dy + row < 0 || dx + column >= this.width || dy + row >= this.height) continue;
            const from = (row * source.width + column) * 4;
            this.pixels.set(source.pixels.subarray(from, from + 4), ((dy + row) * this.width + dx + column) * 4);
          }
        }
      },
      // The only reader here is the processor, which reads the whole raster from its origin.
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(this.pixels),
      }),
      putImageData: (image: { data: Uint8ClampedArray }) => this.pixels.set(image.data),
    };
    this.context = new Proxy(state, {
      get: (target, property) =>
        property in methods
          ? methods[property as string]
          : property in target
            ? target[property as string]
            : () => undefined,
      set: (target, property, value) => {
        target[property as string] = value;
        return true;
      },
    });
    return this.context;
  }
}

/** The layer sits away from the document origin, so replay shows if it offsets the recorded points again. */
const LAYER_POS = { x: 7, y: 5, width: 40, height: 20 };

const bytesOf = (raster: unknown) => {
  expect(raster, 'the layer has no raster to read').toBeTruthy();
  return Array.from((raster as PixelSource).pixels);
};

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function seedDocument() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 80, height: 60 } },
      true
    );
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#c85028', opacity: 1, pos: { ...LAYER_POS } });
  });
  const layerId = Object.values(result.current.store.layers).find((layer) => !layer.isBedrock)!.id;
  const raster = () => {
    const layer = result.current.store.layers[layerId]!;
    return bytesOf(layer.tmpCanvas ?? layer.bitmap);
  };
  return { result, layerId, raster };
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: PixelSource) => ({
      width: source.width,
      height: source.height,
      pixels: new Uint8ClampedArray(source.pixels),
      close: vi.fn(),
    }))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What the tool area does: a live preview for the drag, then the one commit. */
async function commit(
  result: ReturnType<typeof seedDocument>['result'],
  layerId: string,
  toolArgs: ToolArgs
): Promise<void> {
  act(() => {
    result.current.layers.tempUpdateLayer({ id: layerId, toolArgs });
  });
  await act(async () => {
    expect(await result.current.layers.updateLayerByTool({ id: layerId, toolArgs })).toBe(true);
  });
}

describe('two gradients and Reverse across history', () => {
  const first = {
    toolName: 'gradient',
    type: 'angle',
    from: { x: 18, y: 9 },
    to: { x: 30, y: 9 },
    colorA: '#102030',
    colorB: '#f0c080',
    alpha: 0.8,
  } satisfies ToolArgs;
  const second = {
    toolName: 'gradient',
    type: 'diamond',
    from: { x: 10, y: 12 },
    to: { x: 22, y: 5 },
    colorA: '#005090',
    colorB: '#ffe0a0',
    alpha: 0.6,
    reverse: true,
  } satisfies ToolArgs;

  it('records Reverse only on the entry that has it, and every route paints the bytes the commit painted', async () => {
    const { result, layerId, raster } = seedDocument();
    const original = raster();
    const base = result.current.store.history.length;

    await commit(result, layerId, first);
    const afterFirst = raster();
    await commit(result, layerId, second);
    const afterSecond = raster();

    expect(afterFirst).not.toEqual(original);
    expect(afterSecond).not.toEqual(afterFirst);
    expect(result.current.store.history).toHaveLength(base + 2);
    const [entryOne, entryTwo] = result.current.store.history.slice(base);
    expect(Object.keys(entryOne!.args as object)).not.toContain('reverse');
    expect((entryTwo!.args as { reverse?: unknown }).reverse).toBe(true);

    // A jump straight to the first entry, then back to the last, skipping nothing it should not.
    await act(async () => {
      await result.current.history.resetHistoryTo(base);
    });
    expect(raster()).toEqual(afterFirst);
    await act(async () => {
      await result.current.history.resetHistoryTo(base + 1);
    });
    expect(raster()).toEqual(afterSecond);

    await act(async () => {
      await result.current.history.undo();
      await result.current.history.undo();
    });
    expect(raster()).toEqual(original);
    await act(async () => {
      await result.current.history.redo();
    });
    expect(raster()).toEqual(afterFirst);
    await act(async () => {
      await result.current.history.redo();
    });
    expect(raster()).toEqual(afterSecond);

    const replay = replayDurableDocument(result.current.store.durableDocument!);
    const registry = new AssetRegistry();
    try {
      const recovered = await materializeDocument(replay, {
        documentId: replay.documentId,
        baselineAssetGeneration: registry.getDocumentGeneration(replay.documentId),
        operationSetRevision: 0,
        assetRegistry: registry,
      });
      try {
        expect(bytesOf(recovered.layers[layerId]!.bitmap)).toEqual(afterSecond);
      } finally {
        recovered.release();
      }
    } finally {
      registry.shutdown();
    }
  });
});
