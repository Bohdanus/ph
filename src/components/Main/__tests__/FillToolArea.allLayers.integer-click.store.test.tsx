import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * A click on a whole document coordinate, over a layer that starts on a fraction, fills the pixel that was clicked: on
 * the click, and again when undo and redo replay the recorded fill from its stored click and bounds. Every pixel of the
 * document below the layer has a colour of its own, so the region is that one pixel, and the layer's own pixel that lies
 * over it is the one that is painted. The offsets are ones for which `origin + (click - origin)` comes back a unit in
 * the last place under the click, on one axis, on the other, on both and on neither (the control).
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const SIZE = { width: 10, height: 8 };
const CLEAR = [0, 0, 0, 0];
const RED = [255, 0, 0, 255];
const full: Pos = { x: 0, y: 0, ...SIZE };
/** The layer's origin: 4 + (-2.1568... + ...) and 3 + (-1.1 + ...) are the sums that come back low. */
const ORIGIN = { x: -2.15685424949238, y: -1.1 };
const LAYER: Pos = { ...ORIGIN, ...SIZE };

const raster = (pos: Pos, colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(pos.width * pos.height * 4);
  for (let y = 0; y < pos.height; y++)
    for (let x = 0; x < pos.width; x++) data.set(colour(x, y), (y * pos.width + x) * 4);
  return bitmapFrom({ data, width: pos.width, height: pos.height, colorSpace: 'srgb' } as unknown as ImageData);
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, history };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

async function openDocument() {
  const tree = () => (
    <StoreProvider>
      <ProbeHost />
      <FillToolArea className="fill-area" />
    </StoreProvider>
  );
  const view = render(tree());
  act(() => {
    now().store.canvasRef.current = document.createElement('canvas');
    now().store.toolOverlayRef.current = document.createElement('canvas');
    now().store.previewLayers.current = {};
  });
  await run(() =>
    now().layers.createLayerFromBitmap(
      {
        // No two pixels share a colour, so a fill at tolerance 0 is the one pixel that was asked about.
        bitmap: raster(full, (x, y) => [20 + x * 20, 20 + y * 25, 90, 255]),
        name: 'Background',
        pos: full,
        isBedrock: true,
        size: SIZE,
      } as never,
      true
    )
  );
  await run(() =>
    now().layers.createLayerFromBitmap(
      { bitmap: raster(LAYER, () => CLEAR), name: 'paint', pos: LAYER } as never,
      false
    )
  );
  await run(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  toolState.toolArgs = {
    toolName: 'paint-bucket',
    tolerance: 0,
    contiguous: true,
    alpha: 1,
    color: '#000000',
    pos: { x: 0, y: 0 },
    sampleAllLayers: true,
  } satisfies FillToolArgs;
  view.rerender(tree());
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  return {
    paint: now().store.activeLayerId!,
    click: (x: number, y: number) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y })),
  };
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The layer's pixels that are not transparent, as `x,y`. */
const painted = (id: string) => {
  const layer = now().store.layers[id]!;
  const { data, width, height } = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  const found: string[] = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] !== 0) found.push(`${x},${y}`);
  return found;
};

describe('an All Layers fill on a click at a whole document coordinate, over a layer that starts on a fraction', () => {
  // The layer's pixel (i, j) lies over document pixel (i - 2, j - 1), as the origin is -2.157 and -1.1 and a pixel is taken
  // at its centre.
  it.each([
    ['both axes', 4, 3],
    ['the x axis only', 4, 5],
    ['the y axis only', 6, 3],
    ['neither axis (control)', 7, 5],
    ['both axes, another pair', 2, 4],
  ])('%s: clicking document pixel (%d, %d) fills the layer pixel over it, live and when replayed', async (_, x, y) => {
    const env = await openDocument();

    await env.click(x, y);

    expect(painted(env.paint)).toEqual([`${x + 2},${y + 1}`]);
    const filled = now().store.layers[env.paint]!;
    const at = ((y + 1) * SIZE.width + x + 2) * 4;
    expect(Array.from(readPixelSource(filled.tmpCanvas ?? filled.bitmap)!.data.slice(at, at + 4))).toEqual(RED);

    await run(() => now().history.undo());
    expect(painted(env.paint)).toEqual([]);
    await run(() => now().history.redo());
    expect(painted(env.paint)).toEqual([`${x + 2},${y + 1}`]);
  });

  it('a click a quarter pixel in fills the same pixel as the whole coordinate', async () => {
    const env = await openDocument();

    await env.click(4.25, 3.75);

    expect(painted(env.paint)).toEqual(['6,4']);
  });

  it('a click just short of the next pixel stays on this one', async () => {
    const env = await openDocument();

    // 0.0001 of a pixel below the edge: not a rounding error, and not the next pixel.
    await env.click(5 - 0.0001, 4 - 0.0001);

    expect(painted(env.paint)).toEqual(['6,4']);
  });
});
