import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect, type RefObject } from 'react';

import { CloneStampToolArea } from '../CloneStampToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useCommandStatus } from '../../../hooks/command-status-store.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { composeDurableDocument } from '../../../contexts/durable-compositor.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { cloneStamp, type CloneStampToolArgs } from '../../../tools/cloneStamp.ts';
import { DocumentSampleMissingError } from '../../../tools/documentSample.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Point, Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * PEWORK-1302, the Clone Stamp's Sample menu, over the REAL store, reducer, `useLayers`, `useHistory`,
 * processors and durable compositor. The doubles are the pointer mapping (jsdom has no layout), the
 * toolbar args and the pixel canvas.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: vi.fn() }) };
});

const budget = vi.hoisted(() => ({ over: false }));
vi.mock('../../../util/selection-mask.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../util/selection-mask.ts')>();
  return {
    ...actual,
    isRasterSelectionSizeWithinBudget: (width: number, height: number) =>
      !budget.over && actual.isRasterSelectionSizeWithinBudget(width, height),
  };
});

const pointer = vi.hoisted(() => ({ active: null as number | null }));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointer.active !== null) return false;
      pointer.active = event.pointerId;
      return true;
    },
    isPointerMoveValid: () => pointer.active !== null,
    isPointerUpValid: () => {
      const owned = pointer.active !== null;
      pointer.active = null;
      return owned;
    },
    releasePointer: () => {
      pointer.active = null;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: { current: false },
  }),
}));

const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE };
const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];
const YELLOW = [255, 255, 0, 120];

type Colour = (x: number, y: number) => number[];

const pixelData = (width: number, height: number, colour: Colour) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(colour(x, y), (y * width + x) * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as unknown as ImageData;
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probeRef.current = { store, layers, history, status };
  });
  return null;
};
const now = () => probeRef.current!;

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const addLayer = async (name: string, pos: Pos, colour: Colour, isBedrock = false) => {
  await run(() =>
    now().layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom(pixelData(pos.width, pos.height, colour)),
        name,
        pos,
        isBedrock,
        ...(isBedrock ? { size: SIZE } : {}),
      } as never,
      isBedrock
    )
  );
  return now().store.activeLayerId!;
};

const NO_OVERLAY = { current: null } as RefObject<CanvasRenderingContext2D | null>;

/** Bottom to top: white Background, red band, HIDDEN blue band, the active layer, green band above. */
type Scene = {
  paintPos?: Pos;
  paint?: Colour;
  below?: Colour;
};

async function openDocument({ paintPos = FULL, paint = () => CLEAR, below }: Scene = {}) {
  const tree = () => (
    <StoreProvider>
      <ProbeHost />
      <CloneStampToolArea className="clone-area" overlayCtxRef={NO_OVERLAY} />
    </StoreProvider>
  );
  toolState.toolArgs = clone();
  const view = render(tree());
  act(() => {
    now().store.canvasRef.current = document.createElement('canvas');
    now().store.toolOverlayRef.current = document.createElement('canvas');
    now().store.previewLayers.current = {};
  });
  const background = await addLayer('Background', FULL, () => WHITE, true);
  const red = await addLayer('red', FULL, below ?? ((x) => (x < 4 ? RED : CLEAR)));
  const hidden = await addLayer('hidden', FULL, (x) => (x < 4 ? BLUE : CLEAR));
  await run(() => now().layers.toggleVisibility(hidden));
  const target = await addLayer('paint', paintPos, paint);
  const green = await addLayer('above', FULL, (x, y) => (x < 4 && y < 5 ? GREEN : CLEAR));
  await run(() => now().layers.setActiveLayer(target));
  const area = () => view.container.querySelector('.clone-area') as HTMLDivElement;
  const at = (point: Point) => ({ button: 0, pointerId: 1, clientX: point.x, clientY: point.y });
  /** The mocked toolbar is read at render, so a change of args re-renders the area. */
  const arm = (args: CloneStampToolArgs) => {
    toolState.toolArgs = args;
    view.rerender(tree());
  };
  const press = (point: Point) => run(() => fireEvent.pointerDown(area(), at(point)));
  const move = (point: Point) => run(() => fireEvent.pointerMove(area(), at(point)));
  const release = (point: Point) => run(() => fireEvent.pointerUp(area(), at(point)));
  const leave = (point: Point) => run(() => fireEvent.pointerLeave(area(), at(point)));
  const stroke = async (...points: Point[]) => {
    await press(points[0]!);
    for (const point of points.slice(1)) await move(point);
    await release(points.at(-1)!);
  };
  return { background, red, hidden, target, green, arm, press, move, release, leave, stroke };
}

/** A hard 3px tip whose first dab reads `source` when the stroke starts at `start`. */
const clone = (overrides: Partial<CloneStampToolArgs> = {}): CloneStampToolArgs => ({
  ...structuredClone(defaultSettings['clone-stamp']),
  size: 3,
  source: { x: 1, y: 2 },
  ...overrides,
});

const rasterOf = (id: string) => {
  const layer = now().store.layers[id]!;
  return readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
};
const pixelsOf = (id: string) => Array.from(rasterOf(id).data);
/** The pixel of `id` under document point `(x, y)`. */
const pixelAt = (id: string, x: number, y: number) => {
  const { data, width } = rasterOf(id);
  const { pos } = now().store.layers[id]!;
  const offset = ((y - pos.y) * width + (x - pos.x)) * 4;
  return Array.from(data.slice(offset, offset + 4));
};

const lastArgs = () => now().store.history.at(-1)!.args as unknown as Record<string, unknown>;

/** The layer's pixels as the durable path rebuilds them from the recorded operations alone. */
const durablePixels = async (id: string) => {
  const { durableDocument, documentId, durableStatus } = now().store;
  expect(durableStatus).toBe('current');
  const composite = await composeDurableDocument(replayDurableDocument(durableDocument!), {
    documentId,
    baselineAssetGeneration: getAssetRegistry().getDocumentGeneration(documentId),
    operationSetRevision: durableDocument!.durableRevision,
    assetRegistry: getAssetRegistry(),
  });
  const pixels = Array.from(readPixelSource(composite.layers[id]!.bitmap)!.data);
  composite.release();
  return pixels;
};

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  pointer.active = null;
  budget.over = false;
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const START = { x: 10, y: 2 };
const END = { x: 11, y: 2 };

describe('Clone Stamp Sample', () => {
  it.each([
    ['current-layer', CLEAR],
    ['current-and-below', RED],
    ['all-layers', GREEN],
  ] as const)('%s copies what those layers show onto the active layer only', async (sample, colour) => {
    const { background, red, hidden, target, green, arm, stroke } = await openDocument();
    const others = () => [background, red, hidden, green].map(pixelsOf);
    const before = others();
    const entries = now().store.history.length;
    arm(clone({ sample }));

    await stroke(START, END);

    expect(now().store.history).toHaveLength(entries + 1);
    expect([pixelAt(target, 10, 2), pixelAt(target, 11, 2)]).toEqual([colour, colour]);
    expect(others()).toEqual(before);
    expect(await durablePixels(target)).toEqual(pixelsOf(target));
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('records nothing new for Current Layer, chosen or untouched, and captures no composite', async () => {
    const { target, arm, stroke } = await openDocument({ paint: (x) => (x < 4 ? YELLOW : CLEAR) });
    const committed: unknown[] = [];
    for (const sample of [undefined, 'current-layer'] as const) {
      arm(clone({ sample }));
      await stroke(START, END);
      expect(Object.keys(lastArgs()).sort()).toEqual([
        'aligned',
        'alpha',
        'flow',
        'hardness',
        'points',
        'samplingOffset',
        'size',
        'source',
        'toolName',
      ]);
      // The layer's own pixel at the source, not the green that lies over it on screen.
      expect(pixelAt(target, 10, 2)).toEqual(YELLOW);
      expect(replayDurableDocument(now().store.durableDocument!).layers[target]!.documentSamples).toBeUndefined();
      committed.push(pixelsOf(target));
      await run(() => now().history.undo());
    }
    expect(committed[1]).toEqual(committed[0]);
  });

  it('keeps layers above the active one out of what Current & Below captures', async () => {
    const { background, red, hidden, target, green, arm, stroke } = await openDocument();
    arm(clone({ sample: 'current-and-below' }));
    await stroke(START, END);

    const captured = replayDurableDocument(now().store.durableDocument!).layers[target]!.documentSamples!;
    expect(Object.values(captured).map((sample) => Object.keys(sample.layers))).toEqual([
      [background, red, hidden, target],
    ]);
    expect(Object.keys(replayDurableDocument(now().store.durableDocument!).layers)).toContain(green);
    expect(lastArgs()).toMatchObject({ sample: 'current-and-below', layerBounds: FULL });
  });

  it.each(['current-and-below', 'all-layers'] as const)(
    '%s reads the stroke-start composite, never the paint of its own stroke',
    async (sample) => {
      // Every column its own colour, and a source two columns left of where the stroke lands.
      const column = (x: number) => [x * 16, 0, 0, 255];
      const { target, arm, stroke } = await openDocument({ below: column });
      arm(clone({ sample, source: { x: 8, y: 7 } }));

      await stroke({ x: 10, y: 7 }, { x: 11, y: 7 }, { x: 12, y: 7 }, { x: 13, y: 7 }, { x: 14, y: 7 });

      for (let x = 10; x <= 14; x++) expect(pixelAt(target, x, 7)).toEqual(column(x - 2));
    }
  );

  it.each(['current-and-below', 'all-layers'] as const)(
    '%s blends a soft, low-Flow, overlapping stroke over the active pixels as they were',
    async (sample) => {
      const patch: Colour = (x, y) => (x >= 8 && y >= 3 ? YELLOW : CLEAR);
      const { target, arm, press, move, release } = await openDocument({ paint: patch });
      const args = clone({ sample, size: 5, hardness: 0, flow: 30, source: { x: 1, y: 4 } });
      const points = [
        { x: 10, y: 4 },
        { x: 11, y: 4 },
        { x: 12, y: 4 },
      ];
      arm(args);

      await press(points[0]!);
      await move(points[1]!);
      await move(points[2]!);
      const preview = Array.from(readPixelSource(now().store.previewLayers.current![target]!.layer.tmpCanvas)!.data);
      await release(points[2]!);

      // The oracle is Current Layer over one raster holding the active layer's pixels where the stroke
      // lands and the composite where it reads: green above row 5, red below it, white past x = 3.
      const above: Colour = (x, y) => (x < 4 ? (y < 5 && sample === 'all-layers' ? GREEN : RED) : WHITE);
      const [oracle] = cloneStamp({
        bitmap: bitmapFrom(pixelData(SIZE.width, SIZE.height, (x, y) => (x < 7 ? above(x, y) : patch(x, y)))),
        size: SIZE,
      })({ ...args, sample: undefined, samplingOffset: { x: -9, y: 0 }, points });
      const expected = readPixelSource(oracle)!.data;
      const destination = (data: ArrayLike<number>) =>
        Array.from(data).filter((_, index) => Math.floor(index / 4) % SIZE.width >= 8);

      const committed = pixelsOf(target);
      expect(destination(committed)).toEqual(destination(expected));
      expect(committed).toEqual(preview);
      expect(await durablePixels(target)).toEqual(committed);
      // Not a plain copy: the soft tip and Flow left a mix of source and the yellow that was there.
      expect([WHITE, RED, GREEN, YELLOW, CLEAR]).not.toContainEqual(pixelAt(target, 10, 4));
    }
  );

  it.each([
    ['current-and-below', RED],
    ['all-layers', GREEN],
  ] as const)('%s places a positioned active layer in the composite', async (sample, colour) => {
    const paintPos = { x: 6, y: 1, width: 9, height: 8 };
    const { target, arm, stroke } = await openDocument({ paintPos });
    arm(clone({ sample }));

    // The source is outside the layer: the composite is read there, not the layer's nearest edge.
    await stroke(START, END);

    expect(lastArgs()).toMatchObject({ sample, layerBounds: paintPos });
    expect([pixelAt(target, 10, 2), pixelAt(target, 11, 2)]).toEqual([colour, colour]);
    expect(now().store.layers[target]!.pos).toEqual(paintPos);
    const committed = pixelsOf(target);
    expect(await durablePixels(target)).toEqual(committed);

    // A later move must not move what the stroke read.
    await run(() => now().layers.updateLayerByTool({ toolArgs: { toolName: 'reposition', move: { x: 0, y: 0 } } }));
    await run(() => now().history.undo());
    await run(() => now().history.redo());
    expect(await durablePixels(target)).toEqual(committed);
  });

  it.each(['current-and-below', 'all-layers'] as const)(
    '%s reads the composite back once for a whole stroke, and afresh for the next one',
    async (sample) => {
      // A layer smaller than the document, so a document-sized readback can only be the composite's.
      const { arm, press, move, release } = await openDocument({ paintPos: { x: 6, y: 1, width: 9, height: 8 } });
      const readbacks = vi.spyOn(PixelContext.prototype, 'getImageData');
      const composites = () =>
        readbacks.mock.calls.filter(([, , width, height]) => width === SIZE.width && height === SIZE.height).length;
      arm(clone({ sample }));

      await press(START);
      for (const x of [11, 12, 13]) await move({ x, y: 2 });
      await release({ x: 13, y: 2 });

      expect(now().store.history.at(-1)!.args).toMatchObject({ sample });
      expect(composites()).toBe(1);

      await press(START);
      await move(END);
      await release(END);

      expect(composites()).toBe(2);
    }
  );

  it('takes the document’s nearest edge pixel for a read off the document', async () => {
    const { target, arm, stroke } = await openDocument();
    arm(clone({ sample: 'all-layers', source: { x: -3, y: 2 } }));

    await stroke(START, END);

    expect([pixelAt(target, 10, 2), pixelAt(target, 11, 2)]).toEqual([GREEN, GREEN]);
  });

  it.each([
    ['current-and-below', RED],
    ['all-layers', GREEN],
  ] as const)('%s replays the same pixels through undo, redo and later changes elsewhere', async (sample, colour) => {
    const { red, hidden, target, green, arm, stroke } = await openDocument();
    arm(clone({ sample }));
    const empty = pixelsOf(target);
    await stroke(START, END);
    const committed = pixelsOf(target);
    expect(pixelAt(target, 10, 2)).toEqual(colour);

    await run(() => now().history.undo());
    expect(pixelsOf(target)).toEqual(empty);
    await run(() => now().history.redo());
    expect(pixelsOf(target)).toEqual(committed);

    for (const id of [red, green, hidden]) await run(() => now().layers.toggleVisibility(id));
    expect(pixelsOf(target)).toEqual(committed);
    expect(await durablePixels(target)).toEqual(committed);

    for (let step = 0; step < 4; step++) await run(() => now().history.undo());
    expect(pixelsOf(target)).toEqual(empty);
    for (let step = 0; step < 4; step++) await run(() => now().history.redo());
    expect(pixelsOf(target)).toEqual(committed);
    expect(await durablePixels(target)).toEqual(committed);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('does not reuse a cancelled All Layers composite for a Current & Below stroke', async () => {
    const { target, arm, press, move, leave, stroke } = await openDocument();
    arm(clone({ sample: 'all-layers' }));
    await press(START);
    await move(END);
    await leave(END);

    arm(clone({ sample: 'current-and-below' }));
    await stroke(START, END);

    expect(pixelAt(target, 10, 2)).toEqual(RED);
  });

  it.each(['current-layer', 'current-and-below', 'all-layers'] as const)(
    '%s refuses the Background as a target',
    async (sample) => {
      const { background, arm, stroke } = await openDocument();
      await run(() => now().layers.setActiveLayer(background));
      const entries = now().store.history.length;
      const before = pixelsOf(background);
      arm(clone({ sample }));

      await stroke(START, END);

      expect(now().store.history).toHaveLength(entries);
      expect(pixelsOf(background)).toEqual(before);
    }
  );

  it.each(['current-and-below', 'all-layers'] as const)(
    '%s says why, with no history, on a transformed active layer, where Current Layer still paints',
    async (sample) => {
      const { arm, stroke } = await openDocument({ paint: () => YELLOW });
      await run(() => now().layers.updateLayerByTool({ toolArgs: { ...defaultSettings.transform, mirrorH: true } }));
      const entries = now().store.history.length;
      arm(clone({ sample }));

      await stroke(START, END);

      expect(now().store.history).toHaveLength(entries);
      expect(now().status?.refusal.code).toBe('transformed-layer');

      arm(clone());
      await stroke(START, END);
      expect(now().store.history).toHaveLength(entries + 1);
      expect(now().status).toBeNull();
    }
  );

  it.each(['current-and-below', 'all-layers'] as const)(
    '%s says why, before compositing, when the document is too large to sample',
    async (sample) => {
      const { arm, stroke } = await openDocument();
      const entries = now().store.history.length;
      arm(clone({ sample }));
      budget.over = true;
      const allocated = vi.spyOn(globalThis, 'OffscreenCanvas');

      await stroke(START, END);

      expect(allocated).not.toHaveBeenCalled();
      expect(now().store.history).toHaveLength(entries);
      expect(now().status?.refusal.code).toBe('over-pixel-limit');
    }
  );

  it('fails a composite replay that was given no composite rather than copy from the layer', () => {
    const paint = cloneStamp({ bitmap: bitmapFrom(pixelData(4, 4, () => RED)), size: { width: 4, height: 4 } });

    expect(() =>
      paint(clone({ sample: 'all-layers', layerBounds: { x: 0, y: 0, width: 4, height: 4 }, points: [START] }))
    ).toThrow(DocumentSampleMissingError);
  });
});
