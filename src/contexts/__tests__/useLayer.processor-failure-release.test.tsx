/**
 * A tool that refuses after its layer was staged gives back the staged surfaces and only those (PEWORK-1567): the
 * layer's own bitmap, handed to the processor unstaged, is borrowed.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, setCanvasFaults, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { Size } from '../general-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const INVERT = { toolName: 'invert' } as ToolArgs;

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];
let logged: MockInstance<Console['error']>;

beforeEach(() => {
  made = installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A document with one grey layer on top, its raster `raster` pixels shown at the size of `LAYER`. */
async function openLayer(raster: Size = LAYER) {
  const { result } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const bitmap = new TrackedCanvas(raster.width, raster.height);
  const paint = bitmap.getContext()!;
  paint.fillStyle = '#5a5a5a';
  paint.fillRect(0, 0, raster.width, raster.height);
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  const turn = async () => {
    const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
    await act(async () => {
      expect(await result.current.layers.updateLayerByTool({ id, toolArgs: turned })).toBe(true);
    });
  };
  const preview = (toolArgs: ToolArgs = INVERT) => {
    let answer: boolean | undefined;
    act(() => {
      answer = result.current.layers.tempUpdateLayer({ id, toolArgs });
    });
    return answer;
  };
  const own = () => {
    const layer = result.current.store.layers[id]!;
    return (layer.tmpCanvas ?? layer.bitmap) as unknown as TrackedCanvas;
  };
  // A render cache as the renderer leaves one: on the record in place, with no dispatch.
  const cache = (tmpCanvas: TrackedCanvas) => {
    (layer() as { tmpCanvas: unknown }).tmpCanvas = tmpCanvas;
  };
  const layer = () => result.current.store.layers[id]!;
  return { result, turn, preview, own, cache, layer };
}

const failProcessor = (fault: Error) =>
  vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation(() => () => {
    throw fault;
  });

describe('a tool preview that fails after staging', () => {
  it.each([
    ['a turned layer', LAYER, true, 1],
    ['a layer whose raster is denser than its frame', { width: 24, height: 16 }, false, 2],
    ['a turned dense layer', { width: 24, height: 16 }, true, 2],
  ])('gives back what it staged for %s, every time', async (_name, raster, turned, surfaces) => {
    const { turn, preview, own } = await openLayer(raster);
    if (turned) await turn();
    const bitmap = own();
    const size = [bitmap.width, bitmap.height];
    const fault = new Error('processor failed');
    failProcessor(fault);

    for (let attempt = 0; attempt < 2; attempt++) {
      const mark = made.length;
      expect(preview()).toBe(false);
      const staged = made.slice(mark);
      expect(staged.length).toBeGreaterThanOrEqual(surfaces);
      expect(staged.filter((surface) => !surface.released)).toHaveLength(0);
    }

    expect([bitmap.width, bitmap.height]).toEqual(size);
    expect(logged.mock.calls.map(([error]) => error)).toEqual([fault, fault]);
  });

  it('leaves a bitmap that was handed over unstaged', async () => {
    const { preview, own } = await openLayer();
    const bitmap = own();
    failProcessor(new Error('processor failed'));
    const mark = made.length;

    expect(preview()).toBe(false);

    expect(made.slice(mark)).toHaveLength(0);
    expect([bitmap.width, bitmap.height]).toEqual([LAYER.width, LAYER.height]);
  });

  it('leaves a cached raster that was handed over unstaged', async () => {
    const { preview, own, cache, layer } = await openLayer();
    const cached = new TrackedCanvas(LAYER.width, LAYER.height);
    cache(cached);
    expect(own()).toBe(cached);
    expect(layer().bitmap).not.toBe(cached);
    failProcessor(new Error('processor failed'));
    const mark = made.length;

    expect(preview()).toBe(false);

    expect(made.slice(mark)).toHaveLength(0);
    expect([cached.width, cached.height]).toEqual([LAYER.width, LAYER.height]);
  });

  it('gives back what it staged when a transform that is not a raster commit fails', async () => {
    const { turn, preview } = await openLayer();
    await turn();
    vi.spyOn(toolProcessors.transform, 'imageProcessor').mockImplementation(() => () => {
      throw new Error('transform failed');
    });
    const mark = made.length;
    const skewed = { ...defaultSettings.transform, toolName: 'transform', trapezoid: 10 } as ToolArgs;

    expect(preview(skewed)).toBe(false);

    expect(made.slice(mark).length).toBeGreaterThan(0);
    expect(made.slice(mark).filter((surface) => !surface.released)).toHaveLength(0);
  });

  it('gives back the staged surfaces and the output when putting the result back on the dense raster fails', async () => {
    const { preview } = await openLayer({ width: 24, height: 16 });
    const outputs: TrackedCanvas[] = [];
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation(({ size }) => () => {
      const output = new TrackedCanvas(size.width, size.height);
      outputs.push(output);
      return [output as never, { x: LAYER.x + 0.5 }];
    });
    const mark = made.length;

    expect(preview()).toBe(false);

    expect(outputs).toHaveLength(1);
    expect(made.slice(mark).length).toBeGreaterThanOrEqual(3);
    expect(made.slice(mark).filter((surface) => !surface.released)).toHaveLength(0);
  });

  it('still reports the processor error when a surface cannot be resized', async () => {
    const { turn, preview } = await openLayer();
    await turn();
    const fault = new Error('processor failed');
    failProcessor(fault);
    setCanvasFaults({ throwOnResize: true });

    expect(preview()).toBe(false);
    expect(logged.mock.calls.map(([error]) => error)).toEqual([fault]);
  });

  it('keeps the next preview whole', async () => {
    const { turn, preview, result } = await openLayer();
    await turn();
    const failing = failProcessor(new Error('processor failed'));
    expect(preview()).toBe(false);
    failing.mockRestore();
    const mark = made.length;

    expect(preview()).toBe(true);

    const id = result.current.store.activeLayerId!;
    const shown = result.current.store.previewLayers.current[id]!.layer.tmpCanvas as unknown as TrackedCanvas;
    expect(made.slice(mark)).toContain(shown);
    expect(shown.released).toBe(false);
    expect(result.current.store.history.length).toBeGreaterThan(0);
  });
});
