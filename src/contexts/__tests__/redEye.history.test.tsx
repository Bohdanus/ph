import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { materializeDocument } from '../materialization.ts';
import type { Layer } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { RED_EYE_DARKEN_ALGORITHM } from '../../tools/redEye.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { TOOL_ACTION } from '../../util/constants.ts';

// PEWORK-564: the real Red Eye tool dispatched through the real writer, then navigated. The recorded `algorithm`
// is the only thing that tells replay which arithmetic to use, so every route below must hand it to the processor
// unchanged: the live commit, an undo/redo replay, and the retained durable operation a recovered document runs.

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

type PixelSource = { width: number; height: number; pixels: Uint8ClampedArray };

/** A canvas that keeps its pixels, so the real Red Eye processor reads and writes real bytes. */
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
            const target = (dy + row) * this.width + dx + column;
            if (dx + column < 0 || dy + row < 0 || dx + column >= this.width || dy + row >= this.height) continue;
            this.pixels.set(
              source.pixels.subarray((row * source.width + column) * 4, (row * source.width + column) * 4 + 4),
              target * 4
            );
          }
        }
      },
      getImageData: (x: number, y: number, width: number, height: number) => {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row += 1) {
          for (let column = 0; column < width; column += 1) {
            const from = ((y + row) * this.width + x + column) * 4;
            data.set(this.pixels.subarray(from, from + 4), (row * width + column) * 4);
          }
        }
        return { width, height, data };
      },
      putImageData: (image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) => {
        for (let row = 0; row < image.height; row += 1) {
          for (let column = 0; column < image.width; column += 1) {
            const from = (row * image.width + column) * 4;
            this.pixels.set(image.data.subarray(from, from + 4), ((y + row) * this.width + x + column) * 4);
          }
        }
      },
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

const SIZE = { width: 800, height: 600 };
const PIXEL = [200, 80, 40, 255];
const CLICK = { x: 5, y: 5 };

const pixelAt = (layer: Layer | undefined, point = CLICK) => {
  const raster = (layer?.tmpCanvas ?? layer?.bitmap) as unknown as PixelSource | null | undefined;
  expect(raster, 'the layer has no raster to read').toBeTruthy();
  const offset = (point.y * raster!.width + point.x) * 4;
  return [...raster!.pixels.subarray(offset, offset + 4)];
};

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

/** A white bedrock and a 40x20 layer filled with the red-eye pixel, created through the real writers. */
function seedDocument() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...SIZE } }, true);
  });
  act(() => {
    result.current.layers.createBlankLayer({
      color: '#c85028',
      opacity: 1,
      pos: { x: 0, y: 0, width: 40, height: 20 },
    });
  });
  const redLayerId = Object.values(result.current.store.layers).find((layer) => !layer.isBedrock)!.id;
  return { result, redLayerId };
}

const redEyeArgs = (extra: Record<string, unknown> = {}): ToolArgs =>
  ({ toolName: 'red-eye', pupilSize: 50, darkenAmount: 100, point: CLICK, ...extra }) as ToolArgs;

const dispatch = async (result: ReturnType<typeof seedDocument>['result'], id: string, toolArgs: ToolArgs) => {
  await act(async () => {
    expect(await result.current.layers.updateLayerByTool({ id, toolArgs })).toBe(true);
  });
};

const recordedArgs = (result: ReturnType<typeof seedDocument>['result']) => {
  const entry = result.current.store.history.at(-1)!;
  expect(entry.actionName).toBe(TOOL_ACTION);
  return entry.args as Record<string, unknown>;
};

const retainedOperation = (result: ReturnType<typeof seedDocument>['result'], id: string) => {
  const durable = replayDurableDocument(result.current.store.durableDocument!);
  const operations = durable.layers[id]!.operations.filter((operation) => operation.kind === 'apply-raster-processor');
  expect(operations).toHaveLength(1);
  return operations[0] as { processorId: string; args: Record<string, unknown> };
};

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

describe('red-eye algorithm discriminator through the real writer, undo/redo and the retained operation (PEWORK-564)', () => {
  it('a new correction records algorithm 2, darkens red to black at 100%, and survives undo and redo byte for byte', async () => {
    const { result, redLayerId } = seedDocument();
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual(PIXEL);

    await dispatch(result, redLayerId, redEyeArgs({ algorithm: RED_EYE_DARKEN_ALGORITHM }));

    expect(recordedArgs(result)).toMatchObject({ toolName: 'red-eye', algorithm: 2, darkenAmount: 100 });
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual([0, 0, 0, 255]);

    await act(async () => {
      await result.current.history.undo();
    });
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual(PIXEL);

    await act(async () => {
      await result.current.history.redo();
    });
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual([0, 0, 0, 255]);
    expect(recordedArgs(result)).toMatchObject({ algorithm: 2 });
  });

  it('a recorded correction without the discriminator keeps the legacy bytes through commit, undo and redo', async () => {
    const { result, redLayerId } = seedDocument();

    await dispatch(result, redLayerId, redEyeArgs());

    expect('algorithm' in recordedArgs(result)).toBe(false);
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual([80, 0, 0, 255]);

    await act(async () => {
      await result.current.history.undo();
    });
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual(PIXEL);

    await act(async () => {
      await result.current.history.redo();
    });
    expect(pixelAt(result.current.store.layers[redLayerId])).toEqual([80, 0, 0, 255]);
    expect('algorithm' in recordedArgs(result)).toBe(false);
  });

  it('hands the recorded args, discriminator included or absent, to the processor on every replay', async () => {
    const { result, redLayerId } = seedDocument();
    const original = toolProcessors['red-eye'].imageProcessor;
    const seen: Array<Record<string, unknown>> = [];
    vi.spyOn(toolProcessors['red-eye'], 'imageProcessor').mockImplementation((params) => {
      const run = original(params);
      return ((args: ToolArgs) => {
        seen.push({ ...(args as unknown as Record<string, unknown>) });
        return run(args as never);
      }) as ReturnType<typeof original>;
    });

    await dispatch(result, redLayerId, redEyeArgs({ algorithm: RED_EYE_DARKEN_ALGORITHM }));
    await act(async () => {
      await result.current.history.undo();
    });
    await act(async () => {
      await result.current.history.redo();
    });
    const withDiscriminator = seen.splice(0);
    expect(withDiscriminator.length).toBeGreaterThanOrEqual(2);
    expect(withDiscriminator.every((args) => args.algorithm === 2)).toBe(true);

    const second = seedDocument();
    await dispatch(second.result, second.redLayerId, redEyeArgs());
    await act(async () => {
      await second.result.current.history.undo();
    });
    await act(async () => {
      await second.result.current.history.redo();
    });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((args) => !('algorithm' in args))).toBe(true);
  });

  it('retains the discriminator in the durable operation, and running those args reproduces the committed bytes', async () => {
    for (const [extra, expected] of [
      [{ algorithm: RED_EYE_DARKEN_ALGORITHM }, [0, 0, 0, 255]],
      [{}, [80, 0, 0, 255]],
    ] as const) {
      const { result, redLayerId } = seedDocument();
      await dispatch(result, redLayerId, redEyeArgs(extra));

      const operation = retainedOperation(result, redLayerId);
      expect(operation.processorId).toBe('red-eye');
      expect(operation.args).toMatchObject({ pupilSize: 50, darkenAmount: 100, point: CLICK });
      expect('algorithm' in operation.args).toBe('algorithm' in extra);
      if ('algorithm' in extra) expect(operation.args.algorithm).toBe(2);

      // What materialization does with a retained operation: the registry processor over the source raster.
      const source = new PixelCanvas(40, 20);
      source.getContext();
      for (let index = 0; index < 40 * 20; index += 1) source.pixels.set(PIXEL, index * 4);
      const [output] = toolProcessors['red-eye'].imageProcessor({
        bitmap: source as never,
        size: { width: 40, height: 20 },
      })(operation.args as unknown as ToolArgs);
      expect([
        ...(output as unknown as PixelSource).pixels.subarray(
          (CLICK.y * 40 + CLICK.x) * 4,
          (CLICK.y * 40 + CLICK.x) * 4 + 4
        ),
      ]).toEqual(expected);
    }
  });
});

it('recovers both recorded variants through real document materialization', async () => {
  for (const [extra, expected] of [
    [{ algorithm: RED_EYE_DARKEN_ALGORITHM }, [0, 0, 0, 255]],
    [{}, [80, 0, 0, 255]],
  ] as const) {
    const { result, redLayerId } = seedDocument();
    await dispatch(result, redLayerId, redEyeArgs(extra));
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
        const bitmap = recovered.layers[redLayerId]!.bitmap as unknown as PixelSource;
        const offset = (CLICK.y * bitmap.width + CLICK.x) * 4;
        expect([...bitmap.pixels.subarray(offset, offset + 4)]).toEqual(expected);
        expect([...bitmap.pixels.subarray(0, 4)]).toEqual(PIXEL);
      } finally {
        recovered.release();
      }
    } finally {
      registry.shutdown();
    }
  }
});
