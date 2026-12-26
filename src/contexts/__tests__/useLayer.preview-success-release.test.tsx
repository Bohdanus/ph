/**
 * A successful live preview gives back its working surfaces (PEWORK-1572): the staged copy, the dense-raster copy and
 * a processor output that was drawn back onto it. The published canvas and the layer's own raster stay.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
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

beforeEach(() => {
  made = installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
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
  const layer = () => result.current.store.layers[id]!;
  const published = () => result.current.store.previewLayers.current[id]!.layer.tmpCanvas as unknown as TrackedCanvas;
  const commit = () => {
    act(() => {
      result.current.layers.commitDirtyTool();
    });
  };
  return { result, turn, preview, own, layer, published, commit };
}

const pixelsOf = (canvas: TrackedCanvas) => {
  const read = readPixelSource(canvas)!;
  return { width: read.width, height: read.height, data: Array.from(read.data) };
};

describe('a tool preview that succeeds', () => {
  it.each([
    ['a turned layer', LAYER, true],
    ['a layer whose raster is denser than its frame', { width: 24, height: 16 }, false],
    ['a turned dense layer', { width: 24, height: 16 }, true],
  ])('keeps only the published canvas of what it made for %s', async (_name, raster, turned) => {
    const { turn, preview, own, published } = await openLayer(raster);
    if (turned) await turn();
    const bitmap = own();
    const size = [bitmap.width, bitmap.height];

    for (let attempt = 0; attempt < 3; attempt++) {
      const mark = made.length;
      expect(preview()).toBe(true);
      const shown = published();
      const working = made.slice(mark).filter((surface) => surface !== shown);
      expect(working.length).toBeGreaterThan(0);
      expect(working.filter((surface) => !surface.released)).toHaveLength(0);
      expect(shown.released).toBe(false);
      expect(shown.width * shown.height).toBeGreaterThan(0);
    }

    expect([bitmap.width, bitmap.height]).toEqual(size);
  });

  it('shows and commits the same pixels as before', async () => {
    const { turn, preview, published, commit, own } = await openLayer({ width: 24, height: 16 });
    await turn();
    expect(preview()).toBe(true);
    const shown = pixelsOf(published());
    expect(shown.data.some((value) => value === 255 - 0x5a)).toBe(true);

    commit();

    expect(pixelsOf(own())).toEqual(shown);
  });

  it('keeps a staged surface that the processor hands back as its result', async () => {
    const { turn, preview, published } = await openLayer();
    await turn();
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation((params) => () => [
      (params as unknown as { bitmap: OffscreenCanvas }).bitmap,
    ]);
    const mark = made.length;

    expect(preview()).toBe(true);

    expect(made.slice(mark)).toContain(published());
    expect(published().released).toBe(false);
    expect(published().width * published().height).toBeGreaterThan(0);
  });

  it('leaves a raster that was handed over unstaged', async () => {
    const { preview, own } = await openLayer();
    const bitmap = own();
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation(({ size }) => () => [
      new OffscreenCanvas(size.width, size.height),
    ]);

    expect(preview()).toBe(true);

    expect([bitmap.width, bitmap.height]).toEqual([LAYER.width, LAYER.height]);
  });

  it('does not reset the canvas an earlier preview published, which a reader may still hold', async () => {
    const { turn, preview, published } = await openLayer();
    await turn();
    expect(preview()).toBe(true);
    const first = published();

    expect(preview()).toBe(true);

    expect(published()).not.toBe(first);
    expect(first.released).toBe(false);
  });
});
