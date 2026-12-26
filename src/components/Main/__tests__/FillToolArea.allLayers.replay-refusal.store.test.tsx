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
import { installTrackedCanvas, setCanvasFaults } from '../../../__tests__/fixtures/trackedCanvas.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';

/**
 * A recorded All Layers fill is replayed with the document composite it was made against. When that composite cannot be
 * built, undo and redo refuse the replay rather than match the layer alone: a fill found on a different region from the
 * one that was clicked is the one outcome worse than no fill. Over the real store and history, with the replay's own
 * navigation: the refused step changes no layer, moves no cursor, and the same step goes through once the surface is back.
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
  return {
    paint: now().store.activeLayerId!,
    arm,
    click: () => run(() => fireEvent.pointerDown(area, { button: 0, clientX: 0, clientY: 0 })),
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

const pixelsOf = (id: string) => {
  const layer = now().store.layers[id]!;
  return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
};

describe('a replay of a recorded All Layers fill that cannot build its composite', () => {
  it('refuses the redo: no layer changes, the cursor stays, and the same redo goes through afterwards', async () => {
    const env = await openDocument();
    const paint = env.paint;
    const empty = pixelsOf(paint);
    await env.click();
    const filled = pixelsOf(paint);
    expect(filled).not.toEqual(empty);
    await run(() => now().history.undo());
    expect(pixelsOf(paint)).toEqual(empty);
    const timeline = now().store.historyIndex;

    // The first surface the replay asks for is the composite; it has no 2d context.
    installTrackedCanvas();
    setCanvasFaults({ nullContextAt: 0 });
    await run(() => now().history.redo());

    expect(pixelsOf(paint)).toEqual(empty);
    expect(now().store.historyIndex).toBe(timeline);
    expect(console.error).toHaveBeenCalledWith(
      'History replay is unavailable',
      expect.objectContaining({
        message: 'paint-bucket: a stroke that samples other layers was replayed without a document composite',
      })
    );

    setCanvasFaults({});
    await run(() => now().history.redo());
    expect(pixelsOf(paint)).toEqual(filled);
    expect(now().store.historyIndex).toBe(timeline + 1);
    expect(now().store.durableStatus).toBe('current');
  });

  it('records the fill with the option and the bounds the replay needs, and nothing else about the document', async () => {
    const env = await openDocument();
    const paint = env.paint;
    await env.click();
    const last = now().store.history.at(-1)!.args as unknown as Record<string, unknown>;
    expect(last.sampleAllLayers).toBe(true);
    expect(last.layerBounds).toEqual(full);
    expect(Object.keys(last).sort()).toEqual(
      ['alpha', 'color', 'contiguous', 'layerBounds', 'pos', 'sampleAllLayers', 'tolerance', 'toolName'].sort()
    );
    // The record is plain data: it survives a JSON round trip unchanged, as a saved project would carry it.
    expect(JSON.parse(JSON.stringify(last))).toEqual(last);
    expect(
      Object.keys(replayDurableDocument(now().store.durableDocument!).layers[paint]!.documentSamples ?? {})
    ).toHaveLength(1);
  });
});
