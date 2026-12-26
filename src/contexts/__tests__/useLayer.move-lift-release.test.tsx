/**
 * A live Move of selected pixels cuts the selection once and reuses it for every preview. The cut canvas is given back
 * when the preview is cancelled or the selection is cut again, not left to the garbage collector.
 */
import { moveSelectionPixels } from '../../tools/moveSelection.ts';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { Size } from '../general-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

// The mask is drawn with a path, which the test canvases do not rasterize: the whole selection is covered here.
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  createSelectionRegionMask: () => ({
    bounds: { x: 2, y: 2, width: 4, height: 3 },
    alpha: new Uint8Array(12).fill(255),
  }),
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
/** A Move of a 4x3 selection, by `x` pixels, cut from the selection snapshot given. */
const move = (selection: object, x: number) =>
  ({
    toolName: 'reposition',
    selectionMove: {
      selectionId: 'selection',
      selection,
      layerBounds: { ...LAYER },
      delta: { x, y: 0 },
      outlineOrigin: { x: 8 + x, y: 7 },
    },
  }) as unknown as ToolArgs;
const snapshot = () => ({ points: [], featherRadius: 0, antiAlias: false });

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
  const preview = (toolArgs: ToolArgs) => {
    let answer: boolean | undefined;
    act(() => {
      answer = result.current.layers.tempUpdateLayer({ id, toolArgs });
    });
    return answer;
  };
  return { result, preview };
}

/** The canvases of the selection's size that are still whole: the read-back surface and the cut both have it. */
const cuts = () => made.filter((surface) => surface.constructedAs.join('x') === '4x3' && !surface.released);

describe('the cut a live Move of selected pixels keeps', () => {
  it('is one canvas over any number of previews, given back when the preview is cancelled', async () => {
    const { preview, result } = await openLayer();
    const selection = snapshot();

    for (const x of [1, 2, 3]) expect(preview(move(selection, x))).toBe(true);
    expect(cuts()).toHaveLength(1);

    act(() => result.current.layers.cancelLayerPreview());
    expect(cuts()).toHaveLength(0);
  });

  it('is given back by a call that holds it for no one, as a commit and a replay are', () => {
    const source = new OffscreenCanvas(LAYER.width, LAYER.height);
    const paint = source.getContext('2d')!;
    paint.fillStyle = '#c00000';
    paint.fillRect(0, 0, LAYER.width, LAYER.height);
    const toolArgs = move(snapshot(), 2) as unknown as { selectionMove: Parameters<typeof moveSelectionPixels>[1] };
    const before = made.length;

    const [result] = moveSelectionPixels({ bitmap: source, size: LAYER }, toolArgs.selectionMove);

    expect(result).not.toBe(source);
    expect(made.slice(before).filter((surface) => !surface.released)).toEqual([result]);
  });

  it('gives the earlier cut back when the selection is cut again', async () => {
    const { preview } = await openLayer();
    expect(preview(move(snapshot(), 1))).toBe(true);
    const [first] = cuts();

    expect(preview(move(snapshot(), 2))).toBe(true);

    expect(first!.released).toBe(true);
    expect(cuts()).toHaveLength(1);
  });
});
