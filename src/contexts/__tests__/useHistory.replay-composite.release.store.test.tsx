import { act, fireEvent, render } from '@testing-library/react';
import { pageView } from '../open-physical-scope.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FillToolArea } from '../../components/Main/FillToolArea.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { findToolProcessor } from '../../tools/toolProcessors.ts';
import { defaultSettings } from '../../tools/settings.ts';
import type { FillToolArgs } from '../../tools/fill.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { Pos } from '../general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  setCanvasFaults,
  usesAfterRelease,
  zeroings,
  type TrackedCanvas,
} from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * The document composite that a legacy undo or redo makes for each recorded stroke that samples all layers (the Paint
 * Bucket's All Layers and the Smudge's Sample All Layers), and what becomes of it. On every way the replay can end, each
 * composite is given back exactly once and only after the stroke read it, nothing a layer holds is given back, a surface
 * that will not reset changes nothing about the pixels the replay publishes, and repeated undo and redo leave nothing
 * behind. The last block of the fill replays runs 100 undo and redo cycles.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});
vi.mock('../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const SIZE = { width: 8, height: 6 };
const WHITE = [255, 255, 255, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];
const full: Pos = { x: 0, y: 0, ...SIZE };
const CYCLES = 100;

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

const armed = (sampleAllLayers: boolean): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#000000',
  pos: { x: 0, y: 0 },
  sampleAllLayers,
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
  for (const [name, colour, isBedrock] of [
    ['Background', () => WHITE, true],
    ['lines', (x: number) => (x === 3 ? BLACK : CLEAR), false],
    ['paint', () => CLEAR, false],
  ] as const) {
    await run(() =>
      now().layers.createLayerFromBitmap(
        { bitmap: raster(full, colour), name, pos: full, isBedrock, ...(isBedrock ? { size: SIZE } : {}) } as never,
        isBedrock
      )
    );
  }
  await run(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  const arm = (sampleAllLayers: boolean) => {
    toolState.toolArgs = armed(sampleAllLayers);
    view.rerender(tree());
  };
  arm(true);
  return {
    arm,
    click: (x = 0) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: 0 })),
    paint: now().store.activeLayerId!,
  };
}

/** A Smudge stroke across the paint layer that reads its colour from the composite, as the tool records it. */
const smudgeArgs = (layerBounds: Pos) =>
  ({
    ...defaultSettings.smudge,
    toolName: 'smudge',
    algorithm: 2,
    size: 3,
    hardness: 100,
    strength: 90,
    fingerPainting: false,
    sampleAllLayers: true,
    clipToDocument: true,
    layerBounds: { ...layerBounds },
    documentBounds: { ...full },
    points: [
      { x: 3, y: 3 },
      { x: 6, y: 3 },
    ],
  }) as unknown as ToolArgs;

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
const held = () =>
  new Set<unknown>(Object.values(now().store.layers).flatMap((layer) => [layer.bitmap, layer.tmpCanvas]));

type Fault = { tool: 'paint-bucket' | 'smudge'; how: 'throws' | 'answers-nothing' };

/**
 * What the replay's strokes were handed as their document sample while `action` ran. The processors are wrapped to write
 * down `documentSample.bitmap` and then run as they always do, or, for the one named in `fault`, to fail.
 */
const observe = async (action: () => unknown, fault?: Fault) => {
  const canvases = installTrackedCanvas();
  const composites: TrackedCanvas[] = [];
  const wrapped = (['paint-bucket', 'smudge'] as const).map((name) => {
    const processor = findToolProcessor(name)!;
    const real = processor.imageProcessor.bind(processor);
    const spy = vi.spyOn(processor, 'imageProcessor').mockImplementation((params) => {
      const sample = (params as { documentSample?: { bitmap: unknown } }).documentSample;
      if (sample) composites.push(sample.bitmap as TrackedCanvas);
      if (fault?.tool !== name) return real(params);
      if (fault.how === 'throws') throw new Error('replay fault');
      return (() => null) as never;
    });
    return spy;
  });
  try {
    await run(action);
  } finally {
    for (const spy of wrapped) spy.mockRestore();
  }
  return { canvases, composites, kept: held() };
};

type Observed = Awaited<ReturnType<typeof observe>>;
const expectEachGivenBackOnce = ({ composites, canvases, kept }: Observed, count = 1) => {
  expect(composites).toHaveLength(count);
  expect(composites.map((canvas) => `${canvas.index} ${zeroings(canvas)}`)).toEqual(
    composites.map((canvas) => `${canvas.index} 1w/1h`)
  );
  expect(composites.filter((canvas) => !releasedAfterLastUse(canvas)).map((canvas) => canvas.index)).toEqual([]);
  expect(usesAfterRelease(canvases)).toEqual([]);
  expect(composites.filter((canvas) => kept.has(canvas))).toEqual([]);
  // What a layer holds was not given back.
  expect([...kept].filter((surface) => (surface as TrackedCanvas | null)?.released === true)).toEqual([]);
};

describe('a legacy replay of a recorded All Layers fill', () => {
  /** A fill, then a second recorded edit, so that undoing the second replays the first. */
  async function fillThenSecondEdit() {
    const env = await openDocument();
    await env.click(0);
    const filled = pixelsOf(env.paint);
    env.arm(false);
    await env.click(5);
    const both = pixelsOf(env.paint);
    expect(both).not.toEqual(filled);
    return { env, filled, both };
  }

  it('gives its composite back once on undo (the fill is replayed to reach the state before the second edit)', async () => {
    const { env, filled } = await fillThenSecondEdit();

    const seen = await observe(() => now().history.undo());

    expectEachGivenBackOnce(seen);
    expect(pixelsOf(env.paint)).toEqual(filled);
  });

  it('gives its composite back once on redo, and the fill replays to the pixels it was made with', async () => {
    const { env, filled, both } = await fillThenSecondEdit();
    await run(() => now().history.undo());
    expect(pixelsOf(env.paint)).toEqual(filled);

    const seen = await observe(() => now().history.redo());

    expectEachGivenBackOnce(seen);
    expect(pixelsOf(env.paint)).toEqual(both);
  });

  it('makes one composite per replayed All Layers fill, and none for a fill that does not sample all layers', async () => {
    const env = await openDocument();
    const entries = now().store.history.length;
    await env.click(0);
    await run(() => now().dispatch({ type: 'SET_COLOR', payload: '#0000ff' }));
    await env.click(5);
    env.arm(false);
    await env.click(0);
    expect(now().store.history).toHaveLength(entries + 3);

    // Undoing the last edit replays both All Layers fills before it, the next replays the first, the last none.
    expectEachGivenBackOnce(await observe(() => now().history.undo()), 2);
    expectEachGivenBackOnce(await observe(() => now().history.undo()), 1);
    expect((await observe(() => now().history.undo())).composites).toHaveLength(0);
  });

  it('gives its composite back when the processor throws, and the replay is refused', async () => {
    const { env, both } = await fillThenSecondEdit();
    await run(() => now().history.undo());

    const seen = await observe(() => now().history.redo(), { tool: 'paint-bucket', how: 'throws' });

    expectEachGivenBackOnce(seen);
    expect(pixelsOf(env.paint)).not.toEqual(both);
  });

  it('gives its composite back when the processor answers nothing', async () => {
    const { env, both } = await fillThenSecondEdit();
    await run(() => now().history.undo());

    const seen = await observe(() => now().history.redo(), { tool: 'paint-bucket', how: 'answers-nothing' });

    expectEachGivenBackOnce(seen);
    expect(pixelsOf(env.paint)).not.toEqual(both);
  });

  it('refuses the replay while the composite will not reset, and lands it once it does (PEWORK-2388)', async () => {
    const { env, filled, both } = await fillThenSecondEdit();
    await run(() => now().history.undo());
    expectEachGivenBackOnce(await observe(() => now().history.redo()));
    expect(pixelsOf(env.paint)).toEqual(both);

    await run(() => now().history.undo());
    const faulty = await observe(() => {
      setCanvasFaults({ throwOnResize: true });
      return now().history.redo();
    });
    setCanvasFaults({});

    expect(pixelsOf(env.paint)).toEqual(filled);
    expect(now().store.historyIndex).toBe(now().store.history.length - 2);
    expect(faulty.composites).toHaveLength(1);
    expect(faulty.composites.map(zeroings)).toEqual(['1w/1h']);

    expect(pageView().retryUnsettledMemory()).toBe(false);
    await observe(() => now().history.redo());
    expect(pixelsOf(env.paint)).toEqual(both);
    expect(now().store.historyIndex).toBe(now().store.history.length - 1);
  });

  it('leaves nothing behind after repeated undo and redo, and makes the same number of surfaces each time', async () => {
    const { env, filled, both } = await fillThenSecondEdit();
    const made: number[] = [];

    for (let cycle = 0; cycle < CYCLES; cycle += 1) {
      const down = await observe(() => now().history.undo());
      const up = await observe(() => now().history.redo());
      expectEachGivenBackOnce(down);
      expectEachGivenBackOnce(up);
      made.push(down.canvases.length + up.canvases.length);
      expect(pixelsOf(env.paint)).toEqual(both);
    }

    // The surfaces a cycle makes do not grow with the number of cycles before it.
    expect(new Set(made).size).toBe(1);
    await run(() => now().history.undo());
    expect(pixelsOf(env.paint)).toEqual(filled);
  });
});

describe('a legacy replay of a recorded Smudge that samples all layers', () => {
  async function smudgedThenSecondEdit() {
    const env = await openDocument();
    await env.click(0);
    const before = pixelsOf(env.paint);
    await run(() => now().layers.updateLayerByTool({ id: env.paint, toolArgs: smudgeArgs(full) } as never));
    const smudged = pixelsOf(env.paint);
    expect(smudged).not.toEqual(before);
    env.arm(false);
    await env.click(7);
    const both = pixelsOf(env.paint);
    expect(both).not.toEqual(smudged);
    return { env, before, smudged, both };
  }

  it('gives its composite back once on undo and on redo, and replays to the pixels it was made with', async () => {
    const { env, smudged, both } = await smudgedThenSecondEdit();

    const undone = await observe(() => now().history.undo());
    // The All Layers fill and the Smudge before the last edit are both replayed.
    expectEachGivenBackOnce(undone, 2);
    expect(pixelsOf(env.paint)).toEqual(smudged);

    const redone = await observe(() => now().history.redo());
    expectEachGivenBackOnce(redone, 2);
    expect(pixelsOf(env.paint)).toEqual(both);
  });

  it('gives its composite back when the stroke throws', async () => {
    const { env, both } = await smudgedThenSecondEdit();
    await run(() => now().history.undo());

    const seen = await observe(() => now().history.redo(), { tool: 'smudge', how: 'throws' });

    expectEachGivenBackOnce(seen, 2);
    expect(pixelsOf(env.paint)).not.toEqual(both);
  });
});
