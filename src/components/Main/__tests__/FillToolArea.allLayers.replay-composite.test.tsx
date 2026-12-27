import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { findToolProcessor } from '../../../tools/toolProcessors.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas } from '../../../__tests__/fixtures/trackedCanvas.ts';

/**
 * Undo and redo rebuild the layers by replaying every recorded operation. For a recorded All Layers fill (and a Smudge
 * that samples all layers, which shares the path) the replay composites the whole document, and gives that composite
 * back once the processor has read it. The control beside it replays a fill that does not sample all layers.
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

const SIZE = { width: 8, height: 6 };
const WHITE = [255, 255, 255, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];
const full: Pos = { x: 0, y: 0, ...SIZE };

const raster = (pos: Pos, colour: (x: number) => number[]) => {
  const data = new Uint8ClampedArray(pos.width * pos.height * 4);
  for (let y = 0; y < pos.height; y++) for (let x = 0; x < pos.width; x++) data.set(colour(x), (y * pos.width + x) * 4);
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

async function openDocument(paintPos: Pos = full) {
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
  for (const [name, colour, isBedrock] of [
    ['Background', () => WHITE, true],
    ['lines', (x: number) => (x === 3 ? BLACK : CLEAR), false],
    ['paint', () => CLEAR, false],
  ] as const) {
    const pos = name === 'paint' ? paintPos : full;
    await run(() =>
      now().layers.createLayerFromBitmap(
        { bitmap: raster(pos, colour), name, pos, isBedrock, ...(isBedrock ? { size: SIZE } : {}) } as never,
        isBedrock
      )
    );
  }
  await run(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  const arm = (sampleAllLayers: boolean) => {
    toolState.toolArgs = {
      toolName: 'paint-bucket',
      tolerance: 0,
      contiguous: true,
      alpha: 1,
      color: '#000000',
      pos: { x: 0, y: 0 },
      sampleAllLayers,
    } satisfies FillToolArgs;
    view.rerender(tree());
  };
  arm(true);
  return { arm, click: () => run(() => fireEvent.pointerDown(area, { button: 0, clientX: 0, clientY: 0 })) };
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

/** Document-sized canvases made while `action` ran that no layer holds and nothing gave back. */
const leftAlive = async (action: () => unknown) => {
  const canvases = installTrackedCanvas();
  await run(action);
  const held = new Set<unknown>(Object.values(now().store.layers).flatMap((layer) => [layer.bitmap, layer.tmpCanvas]));
  return canvases.filter((canvas) => canvas.constructedAs.join('x') === '8x6' && !held.has(canvas) && !canvas.released);
};

describe('a replay of a recorded All Layers fill gives back the document composite it made', () => {
  it('does for a replay with no All Layers fill in it (control)', async () => {
    const env = await openDocument();
    env.arm(false);
    await env.click();
    expect(await leftAlive(() => now().history.undo())).toEqual([]);
    expect(await leftAlive(() => now().history.redo())).toEqual([]);
  });

  it('does after redo of an All Layers fill', async () => {
    const env = await openDocument();
    await env.click();
    await run(() => now().history.undo());

    const alive = await leftAlive(() => now().history.redo());

    expect(alive.map((canvas) => canvas.constructedAs.join('x'))).toEqual([]);
  });

  it('does when the replayed fill throws', async () => {
    const env = await openDocument();
    await env.click();
    await run(() => now().history.undo());
    const threw = vi.spyOn(findToolProcessor('paint-bucket')!, 'imageProcessor').mockImplementation(() => {
      throw new Error('replay fault');
    });

    const alive = await leftAlive(() => now().history.redo());

    expect(threw).toHaveBeenCalled();
    expect(alive.map((canvas) => canvas.constructedAs.join('x'))).toEqual([]);
  });
});
