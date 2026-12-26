import { act, fireEvent, render } from '@testing-library/react';
import { useCommandStatus } from '../../../hooks/command-status-store.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FILL_TOOL_ALL_LAYERS_UNAVAILABLE, FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { composeDurableDocument } from '../../../contexts/durable-compositor.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Point, Pos, Selection } from '../../../contexts/general-types.ts';
import { faults, RefusingPixelCanvas, resetFaults } from '../../../__tests__/fixtures/refusingPixelCanvas.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * PEWORK-1300, the Paint Bucket's All Layers, end to end over the REAL store, reducer, `useLayers`,
 * `useHistory`, processors and durable compositor. The doubles are the pointer mapping (jsdom has no
 * layout), the toolbar args and the pixel canvas.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});

const budget = vi.hoisted(() => ({ over: false, stagingCap: null as number | null }));
vi.mock('../../../util/selection-mask.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../util/selection-mask.ts')>();
  return {
    ...actual,
    get MAX_RASTER_SELECTION_PIXELS() {
      return budget.stagingCap ?? actual.MAX_RASTER_SELECTION_PIXELS;
    },
    isRasterSelectionSizeWithinBudget: (width: number, height: number) =>
      !budget.over && actual.isRasterSelectionSizeWithinBudget(width, height),
  };
});
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const SIZE = { width: 8, height: 6 };
const WHITE = [255, 255, 255, 255];
const GREEN = [0, 255, 0, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];
const RED = [255, 0, 0, 255];

const raster = (width: number, height: number, colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(colour(x, y), (y * width + x) * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  selection: ReturnType<typeof useSelectionHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const selection = useSelectionHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, history, selection, status };
  });
  return null;
};
const now = () => probeRef.current!;

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

type Added = { name: string; pos: Pos; colour: (x: number, y: number) => number[]; isBedrock?: boolean };

const addLayer = async ({ name, pos, colour, isBedrock = false }: Added) => {
  await run(() =>
    now().layers.createLayerFromBitmap(
      {
        bitmap: raster(pos.width, pos.height, colour),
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

const full = { x: 0, y: 0, ...SIZE };

/**
 * Bottom to top: a white Background whose last row is green, a layer holding only a black column at
 * x = 3, a HIDDEN layer holding a column at x = 1, and an empty active layer. So the region under
 * document (0, 0) is x 0..2, y 0..4: bounded by two other layers, and not by the hidden one.
 */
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
  const background = await addLayer({
    name: 'Background',
    pos: full,
    colour: (_x, y) => (y === 5 ? GREEN : WHITE),
    isBedrock: true,
  });
  const lines = await addLayer({ name: 'lines', pos: full, colour: (x) => (x === 3 ? BLACK : CLEAR) });
  const hidden = await addLayer({ name: 'hidden', pos: full, colour: (x) => (x === 1 ? BLACK : CLEAR) });
  await run(() => now().layers.toggleVisibility(hidden));
  const paint = await addLayer({ name: 'paint', pos: paintPos, colour: () => CLEAR });
  act(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  const click = (x: number, y: number) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y }));
  /** The mocked toolbar is read at render, so a change of args re-renders the area. */
  const arm = (args: FillToolArgs) => {
    toolState.toolArgs = args;
    view.rerender(tree());
  };
  return { background, lines, hidden, paint, click, arm };
}

const bucket = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#000000',
  pos: { x: 0, y: 0 },
  sampleAllLayers: true,
  ...overrides,
});

const pixelsOf = (id: string) => {
  const layer = now().store.layers[id]!;
  return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
};

/** The raster a layer at `pos` holds when the document cells `filled` accepts are red. */
const expected = (pos: Pos, filled: (x: number, y: number) => boolean) => {
  const out: number[] = [];
  for (let y = 0; y < pos.height; y++) {
    for (let x = 0; x < pos.width; x++) out.push(...(filled(pos.x + x, pos.y + y) ? RED : CLEAR));
  }
  return out;
};

const leftRegion = (x: number, y: number) => x < 3 && y < 5;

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
  budget.stagingCap = null;
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Paint Bucket All Layers', () => {
  it('finds the region in the visible composite and paints only the active layer', async () => {
    const { background, lines, paint, click, arm } = await openDocument();
    const others = [pixelsOf(background), pixelsOf(lines)];
    const entries = now().store.history.length;
    arm(bucket());

    await click(0, 0);

    expect(now().store.history).toHaveLength(entries + 1);
    expect(lastArgs()).toMatchObject({ sampleAllLayers: true, layerBounds: full, pos: { x: 0, y: 0 } });
    expect(pixelsOf(paint)).toEqual(expected(full, leftRegion));
    expect([pixelsOf(background), pixelsOf(lines)]).toEqual(others);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('matches every similar composite pixel when Contiguous is off', async () => {
    const { paint, click, arm } = await openDocument();
    arm(bucket({ contiguous: false }));

    await click(0, 0);

    expect(pixelsOf(paint)).toEqual(expected(full, (x, y) => x !== 3 && y < 5));
  });

  it('leaves the args and the pixels as they were when the option is off', async () => {
    const { paint, click, arm } = await openDocument();
    // Never set, and set then cleared: neither records the field.
    for (const sampleAllLayers of [undefined, false]) {
      arm(bucket({ sampleAllLayers }));
      await click(0, 0);
      expect(Object.keys(lastArgs()).sort()).toEqual(['alpha', 'color', 'contiguous', 'pos', 'tolerance', 'toolName']);
      // The empty layer matched itself: all of it. Replay captures no composite for it.
      expect(pixelsOf(paint)).toEqual(expected(full, () => true));
      expect(replayDurableDocument(now().store.durableDocument!).layers[paint]!.documentSamples).toBeUndefined();
      await run(() => now().history.undo());
    }
  });

  it('keeps the Magic Eraser on its own layer whatever the args carry', async () => {
    const { lines, click, arm } = await openDocument();
    await run(() => now().layers.setActiveLayer(lines));
    arm(bucket({ toolName: 'magic-eraser' }));

    await click(3, 0);

    expect(Object.keys(lastArgs())).not.toContain('sampleAllLayers');
    expect(pixelsOf(lines).every((value, index) => index % 4 !== 3 || value === 0)).toBe(true);
  });

  it('places a positioned active layer in the composite, from a click inside or beside it', async () => {
    const pos = { x: 2, y: 1, width: 5, height: 4 };
    const { paint, click, arm } = await openDocument(pos);
    arm(bucket());

    // Beside the layer: the region there reaches only the layer's first column. Nothing grows.
    await click(0, 2);

    expect(pixelsOf(paint)).toEqual(expected(pos, leftRegion));
    expect(now().store.layers[paint]!.pos).toEqual(pos);
    expect(await durablePixels(paint)).toEqual(pixelsOf(paint));
    await run(() => now().history.undo());

    await click(5, 2);
    expect(pixelsOf(paint)).toEqual(expected(pos, (x, y) => x > 3 && y < 5));
    const committed = pixelsOf(paint);
    // A move afterwards must not move the region the fill found.
    await run(() => now().layers.updateLayerByTool({ toolArgs: { toolName: 'reposition', move: { x: 0, y: 0 } } }));
    await run(() => now().history.undo());
    await run(() => now().history.redo());
    expect(pixelsOf(paint)).toEqual(committed);
    expect(await durablePixels(paint)).toEqual(committed);
  });

  it('writes no history when the region does not reach the active layer', async () => {
    const pos = { x: 5, y: 0, width: 3, height: 3 };
    const { click, arm } = await openDocument(pos);
    const entries = now().store.history.length;
    arm(bucket());

    await click(0, 0);

    expect(now().store.history).toHaveLength(entries);
    expect(consoleError).not.toHaveBeenCalled();
  });

  describe('releases the canvases its own question made', () => {
    const track = () => {
      const made: { width: number; height: number }[] = [];
      const Base = globalThis.OffscreenCanvas;
      vi.stubGlobal(
        'OffscreenCanvas',
        class extends Base {
          constructor(width: number, height: number) {
            super(width, height);
            made.push(this);
          }
        }
      );
      return () => made.map(({ width, height }) => `${width}x${height}`);
    };

    it('when nothing on the active layer matched', async () => {
      const { click, arm } = await openDocument({ x: 5, y: 0, width: 3, height: 3 });
      arm(bucket());
      const sizes = track();

      await click(0, 0);

      // The composite and its readback.
      expect(sizes()).toEqual(['0x0', '0x0']);
    });

    it('when the fill goes ahead', async () => {
      const { paint, click, arm } = await openDocument();
      arm(bucket());
      const sizes = track();

      await click(0, 0);

      expect(sizes().slice(0, 2)).toEqual(['0x0', '0x0']);
      expect(pixelsOf(paint)).toEqual(expected(full, leftRegion));
    });

    it('when the readback throws', async () => {
      const { click, arm } = await openDocument();
      const entries = now().store.history.length;
      arm(bucket());
      const sizes = track();
      vi.spyOn(PixelContext.prototype, 'getImageData').mockImplementation(() => {
        throw new Error('no readback');
      });

      await click(0, 0);

      expect(sizes()).toEqual(['0x0', '0x0']);
      expect(now().store.history).toHaveLength(entries);
      expect(consoleError).toHaveBeenCalledWith(
        FILL_TOOL_ALL_LAYERS_UNAVAILABLE,
        expect.any(String),
        expect.objectContaining({ message: 'no readback' })
      );
    });
  });

  describe('when the browser refuses to release them (PEWORK-1542)', () => {
    beforeEach(() => {
      resetFaults();
      vi.stubGlobal('OffscreenCanvas', RefusingPixelCanvas as unknown as typeof OffscreenCanvas);
    });

    afterEach(() => resetFaults());

    /**
     * One click. When `refuse` is on, every canvas the Fill tool's own question makes (its composite, its readbacks) is
     * created refusing to be reset. The layer hook's own cache of the document sample is made through the same
     * constructor and is not the subject here, so it is left alone.
     */
    const click = async (press: (x: number, y: number) => Promise<void>, x: number, y: number, refuse: boolean) => {
      faults.refuseResetsCreatedUnder = refuse
        ? (stack) => /FillToolArea\.tsx|layer-renderer\.ts|tools\/fill\.ts/.test(stack) && !/useLayer\.ts/.test(stack)
        : null;
      try {
        await press(x, y);
      } finally {
        faults.refuseResetsCreatedUnder = null;
      }
    };

    /** The same click twice, once as the browser behaves and once refusing: the outcome must be the same. */
    const sameOutcome = async (layerId: () => string, press: (x: number, y: number) => Promise<void>, at: Point) => {
      await click(press, at.x, at.y, false);
      const entries = now().store.history.length;
      const pixels = pixelsOf(layerId());
      await run(() => now().history.undo());
      const created = RefusingPixelCanvas.made.length;

      await click(press, at.x, at.y, true);

      expect(now().store.history).toHaveLength(entries);
      expect(pixelsOf(layerId())).toEqual(pixels);
      expect(consoleError).not.toHaveBeenCalled();
      // The refusal was really exercised: something made during the click was asked to give its memory back.
      expect(RefusingPixelCanvas.made.slice(created).some((canvas) => canvas.wasReset)).toBe(true);
    };

    it('an All Layers fill still goes ahead, with the same pixels', async () => {
      const { paint, click: press, arm } = await openDocument();
      arm(bucket());

      await sameOutcome(() => paint, press, { x: 0, y: 0 });

      expect(pixelsOf(paint)).toEqual(expected(full, leftRegion));
    });

    it('an All Layers click that matches nothing on the layer is not turned into a refusal', async () => {
      const { click: press, arm } = await openDocument({ x: 5, y: 0, width: 3, height: 3 });
      const entries = now().store.history.length;
      arm(bucket());
      const created = RefusingPixelCanvas.made.length;

      await click(press, 0, 0, true);

      expect(now().store.history).toHaveLength(entries);
      expect(now().status).toBeNull();
      expect(consoleError).not.toHaveBeenCalled();
      // The composite and its readback were made, asked to give their memory back, and refused.
      expect(RefusingPixelCanvas.made.slice(created).filter((canvas) => canvas.wasReset)).toHaveLength(2);
    });

    it('a fill on the layer itself still goes ahead, with the same pixels', async () => {
      const { paint, click: press, arm } = await openDocument();
      arm(bucket({ sampleAllLayers: false }));

      await sameOutcome(() => paint, press, { x: 0, y: 0 });

      expect(pixelsOf(paint)).toEqual(expected(full, () => true));
    });

    it.each([false, true])(
      'the preflight readback of the layer is given back, with the reset refused: %s',
      async (refuse) => {
        const { paint, click: press, arm } = await openDocument();
        arm(bucket({ sampleAllLayers: false }));
        const entries = now().store.history.length;
        const created = RefusingPixelCanvas.made.length;

        await click(press, 0, 0, refuse);

        // The first canvas the click makes is the readback of the active layer, made before anything is committed.
        const readback = RefusingPixelCanvas.made[created];
        expect([readback.createdWidth, readback.createdHeight]).toEqual([SIZE.width, SIZE.height]);
        expect(readback.widthWrites).toEqual([0]);
        expect(readback.heightWrites).toEqual([0]);
        expect(now().store.history).toHaveLength(entries + 1);
        expect(pixelsOf(paint)).toEqual(expected(full, () => true));
        expect(consoleError).not.toHaveBeenCalled();
      }
    );

    it('the Magic Eraser still erases, with the same pixels', async () => {
      const { lines, click: press, arm } = await openDocument();
      await run(() => now().layers.setActiveLayer(lines));
      arm(bucket({ toolName: 'magic-eraser' }));
      const alphaAt = (x: number, y: number) => pixelsOf(lines)[(y * SIZE.width + x) * 4 + 3];
      expect(alphaAt(3, 2)).toBe(255);

      await sameOutcome(() => lines, press, { x: 3, y: 0 });

      // The black column is gone, in both runs alike.
      for (let y = 0; y < SIZE.height; y++) expect(alphaAt(3, y)).toBe(0);
    });
  });

  it('refuses the Background as a target, as with the option off', async () => {
    const { background, click, arm } = await openDocument();
    await run(() => now().layers.setActiveLayer(background));
    const entries = now().store.history.length;
    const before = pixelsOf(background);
    arm(bucket());

    await click(0, 0);

    expect(now().store.history).toHaveLength(entries);
    expect(pixelsOf(background)).toEqual(before);
  });

  it('clips to the selection', async () => {
    // The pixel canvas records a path without rasterising it; refusing the fill sends the selection to
    // its CPU rasteriser.
    vi.spyOn(PixelContext.prototype, 'fill').mockImplementation(() => {
      throw new Error('no path rasteriser');
    });
    const { paint, click, arm } = await openDocument();
    const rectangle = createCommittedRectangleSelection({
      id: 'selection',
      rect: { x1: 1, y1: 1, x2: 6, y2: 3 },
      imageSize: SIZE,
    })!;
    await run(() =>
      now().selection.commitSelection({ ...rectangle, metadata: { featherRadius: 0 } } as Selection, 'create')
    );
    arm(bucket());

    await click(1, 1);

    const clipped = expected(full, (x, y) => x >= 1 && x < 3 && y >= 1 && y < 3);
    expect(pixelsOf(paint)).toEqual(clipped);
    expect(await durablePixels(paint)).toEqual(clipped);
  });

  it('replays the same pixels through undo, redo and a later change to another layer', async () => {
    const { lines, hidden, paint, click, arm } = await openDocument();
    arm(bucket());
    await click(0, 0);
    const committed = expected(full, leftRegion);
    expect(pixelsOf(paint)).toEqual(committed);
    expect(await durablePixels(paint)).toEqual(committed);

    await run(() => now().history.undo());
    expect(pixelsOf(paint)).toEqual(expected(full, () => false));
    await run(() => now().history.redo());
    expect(pixelsOf(paint)).toEqual(committed);

    // The boundary layer is hidden and the hidden one shown: a fill replayed against today's
    // visibility would stop at x = 1 instead of x = 3.
    await run(() => now().layers.toggleVisibility(lines));
    await run(() => now().layers.toggleVisibility(hidden));
    expect(pixelsOf(paint)).toEqual(committed);
    expect(await durablePixels(paint)).toEqual(committed);

    for (let step = 0; step < 3; step++) await run(() => now().history.undo());
    for (let step = 0; step < 3; step++) await run(() => now().history.redo());
    expect(pixelsOf(paint)).toEqual(committed);
    expect(await durablePixels(paint)).toEqual(committed);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('refuses aloud, with no history, when the composite cannot be read', async () => {
    const { click, arm } = await openDocument();
    const entries = now().store.history.length;
    arm(bucket());
    const Pixels = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return null;
        }
      }
    );

    await click(0, 0);
    vi.stubGlobal('OffscreenCanvas', Pixels);

    expect(now().store.history).toHaveLength(entries);
    expect(consoleError).toHaveBeenCalledWith(FILL_TOOL_ALL_LAYERS_UNAVAILABLE, expect.any(String), expect.any(Error));
  });

  it.each([
    ['All Layers on', bucket(), /layer is too large to fill/],
    ['All Layers off', bucket({ sampleAllLayers: false }), /layer is too large to fill/],
    ['the Magic Eraser', bucket({ toolName: 'magic-eraser' }), /layer is too large to erase/],
  ])('says why when the active layer itself is over the staging cap: %s', async (_name, args, message) => {
    const env = await openDocument();
    env.arm(args);
    const history = now().store.history.length;
    budget.stagingCap = 40;

    await env.click(0, 0);

    expect(now().status?.refusal.code).toBe('over-pixel-limit');
    expect(now().status?.refusal.message).toMatch(message);
    expect(now().store.history).toHaveLength(history);
  });

  it('fills a document whose frame is fractional and within the budget', async () => {
    const env = await openDocument();
    env.arm(bucket());
    act(() =>
      now().dispatch({ type: 'BATCH_UPDATES', payload: { documentFrame: { x: 0, y: 0, width: 7.5, height: 6 } } })
    );
    env.arm(bucket());
    const history = now().store.history.length;

    await env.click(0, 0);

    expect(now().status?.refusal.code).not.toBe('over-pixel-limit');
    expect(now().store.history).toHaveLength(history + 1);
  });

  it('says why, with no history, when the document is too large to sample all layers', async () => {
    const { click, arm } = await openDocument();
    const entries = now().store.history.length;
    arm(bucket());
    budget.over = true;

    await click(0, 0);
    budget.over = false;

    expect(now().store.history).toHaveLength(entries);
    expect(now().status?.refusal.code).toBe('over-pixel-limit');

    await click(0, 0);
    expect(now().store.history).toHaveLength(entries + 1);
    expect(now().status).toBeNull();
  });
});
