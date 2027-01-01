import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FILL_TOOL_ALL_LAYERS_UNAVAILABLE, FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { readBacking } from '../../../contexts/background-layer.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Pos, Selection } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  setCanvasFaults,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
} from '../../../__tests__/fixtures/trackedCanvas.ts';

/**
 * The canvases the Paint Bucket's All Layers makes to ask "does anything match": the composite of the visible layers
 * and the surface its readback is drawn into. On every way the question can end, each is given back once, after its
 * pixels were used, and nothing that was already there is touched. The surfaces here discard their pixels when resized,
 * so a release that came before a read would show up as a blank read or a use after release.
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
const GREEN = [0, 255, 0, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];
const RED = [255, 0, 0, 255];
const full: Pos = { x: 0, y: 0, ...SIZE };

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
  selection: ReturnType<typeof useSelectionHistory>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const selection = useSelectionHistory();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, selection };
  });
  return null;
};
const now = () => probeRef.current!;

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const addLayer = async (name: string, pos: Pos, colour: (x: number, y: number) => number[], isBedrock = false) => {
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

/**
 * A surface the renderer could not empty is owed to the page until a retry settles it (PEWORK-1952). Lift the fault the
 * test planted, settle what is owed, and start the next click from a page that owes nothing.
 */
function settleWhatIsOwed() {
  setCanvasFaults({});
  openPhysicalScope().retryUnsettledMemory();
  expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
  resetOpenPhysicalScopeForTests();
}

/** A white background whose last row is green, a layer with a black column at x = 3, and an empty active layer. */
async function openDocument(paintPos: Pos = full) {
  settleWhatIsOwed();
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
  const background = await addLayer('Background', full, (_x, y) => (y === 5 ? GREEN : WHITE), true);
  await addLayer('lines', full, (x) => (x === 3 ? BLACK : CLEAR));
  const paint = await addLayer('paint', paintPos, () => CLEAR);
  act(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  const click = (x: number, y: number) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y }));
  const arm = (args: FillToolArgs) => {
    toolState.toolArgs = args;
    view.rerender(tree());
  };
  return { background, paint, click, arm };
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

const expected = (pos: Pos, filled: (x: number, y: number) => boolean) => {
  const out: number[] = [];
  for (let y = 0; y < pos.height; y++) {
    for (let x = 0; x < pos.width; x++) out.push(...(filled(pos.x + x, pos.y + y) ? RED : CLEAR));
  }
  return out;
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
  settleWhatIsOwed();
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The question's two surfaces are the first two made after the click: the composite, then the readback. */
const expectQuestionReleased = (canvases: readonly TrackedCanvas[]) => {
  expect(canvases.slice(0, 2).map((canvas) => canvas.constructedAs.join('x'))).toEqual(['8x6', '8x6']);
  expect(canvases.slice(0, 2).map(zeroings)).toEqual(['1w/1h', '1w/1h']);
  expect(canvases.slice(0, 2).map(releasedAfterLastUse)).toEqual([true, true]);
  expect(usesAfterRelease(canvases)).toEqual([]);
};

describe('Paint Bucket All Layers gives back what its question made', () => {
  it.each([
    ['Contiguous, tolerance 0', bucket(), (x: number, y: number) => x < 3 && y < 5],
    ['Contiguous off, tolerance 0', bucket({ contiguous: false }), (x: number, y: number) => x !== 3 && y < 5],
    ['Contiguous, tolerance 255', bucket({ tolerance: 255 }), () => true],
    ['Contiguous off, tolerance 255', bucket({ contiguous: false, tolerance: 255 }), () => true],
  ])('%s: the composite and the readback, and the fill still lands', async (_name, args, filled) => {
    const { paint, click, arm } = await openDocument();
    arm(args);
    const canvases = installTrackedCanvas();

    await click(0, 0);

    expectQuestionReleased(canvases);
    expect(pixelsOf(paint)).toEqual(expected(full, filled));
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('a click beside the layer asks the same question and gives back the same two', async () => {
    const { click, arm } = await openDocument({ x: 5, y: 0, width: 3, height: 3 });
    arm(bucket({ contiguous: false, tolerance: 255 }));
    const canvases = installTrackedCanvas();

    await click(0, 0);

    expectQuestionReleased(canvases);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('nothing matching on the layer: both given back, no history', async () => {
    const { click, arm } = await openDocument({ x: 5, y: 0, width: 3, height: 3 });
    arm(bucket());
    const entries = now().store.history.length;
    const canvases = installTrackedCanvas();

    await click(0, 0);

    expect(canvases.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(now().store.history).toHaveLength(entries);
  });

  it('with a committed selection', async () => {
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
    const canvases = installTrackedCanvas();

    await click(1, 1);

    expectQuestionReleased(canvases);
    expect(pixelsOf(paint)).toEqual(expected(full, (x, y) => x >= 1 && x < 3 && y >= 1 && y < 3));
  });

  it.each([
    [-1, 0],
    [0, -1],
    [8, 0],
    [0, 6],
  ])('a click at (%i, %i), outside the document, makes no canvas at all', async (x, y) => {
    const { click, arm } = await openDocument();
    arm(bucket());
    const canvases = installTrackedCanvas();

    await click(x, y);

    expect(canvases).toHaveLength(0);
  });

  it('the composite draw throws: the renderer gives its surface back once, and nothing else was made', async () => {
    const { click, arm } = await openDocument();
    arm(bucket());
    const entries = now().store.history.length;
    const canvases = installTrackedCanvas();
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(() => {
      throw new Error('draw refused');
    });

    await click(0, 0);

    expect(canvases.map(zeroings)).toEqual(['1w/1h']);
    expect(usesAfterRelease(canvases)).toEqual([]);
    expect(now().store.history).toHaveLength(entries);
    expect(consoleError).toHaveBeenCalledWith(
      FILL_TOOL_ALL_LAYERS_UNAVAILABLE,
      expect.any(String),
      expect.objectContaining({ message: 'draw refused' })
    );
  });

  it('the readback draw throws: both given back', async () => {
    const { click, arm } = await openDocument();
    arm(bucket());
    const canvases = installTrackedCanvas();
    const draw = PixelContext.prototype.drawImage as (...args: unknown[]) => void;
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(function (this: PixelContext, ...args: unknown[]) {
      if (args[0] instanceof TrackedCanvas) throw new Error('readback draw refused');
      draw.apply(this, args);
    } as never);

    await click(0, 0);

    expect(canvases.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('the readback throws: both given back', async () => {
    const { click, arm } = await openDocument();
    arm(bucket());
    const canvases = installTrackedCanvas();
    vi.spyOn(PixelContext.prototype, 'getImageData').mockImplementation(() => {
      throw new Error('no readback');
    });

    await click(0, 0);

    expect(canvases.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('the readback surface has no 2d context: it is still given back', async () => {
    const { click, arm } = await openDocument();
    arm(bucket());
    const canvases = installTrackedCanvas();
    setCanvasFaults({ nullContextAt: 1 });

    await click(0, 0);

    expect(canvases.map(zeroings)).toEqual(['1w/1h', '1w/1h']);
  });

  it('never gives back a surface that was already there', async () => {
    const { click, arm } = await openDocument();
    arm(bucket());
    const canvases = installTrackedCanvas();
    const before = new TrackedCanvas(3, 2);
    const mark = canvases.length;

    await click(0, 0);

    expect([before.width, before.height]).toEqual([3, 2]);
    expect(before.events.filter(({ kind }) => kind.startsWith('set-'))).toEqual([]);
    expect(canvases.slice(mark).length).toBeGreaterThanOrEqual(2);
    for (const layer of Object.values(now().store.layers)) {
      for (const source of [layer.bitmap, layer.tmpCanvas]) {
        if (source instanceof TrackedCanvas) expect(source.released).toBe(false);
      }
    }
  });

  // PEWORK-1542.
  it('matching the active layer alone gives its readback surface back too', async () => {
    const { paint, click, arm } = await openDocument();
    arm(bucket({ sampleAllLayers: false }));
    const canvases = installTrackedCanvas();

    await click(0, 0);

    expect(canvases[0]!.constructedAs.join('x')).toBe('8x6');
    expect(zeroings(canvases[0]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[0]!)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
    expect(pixelsOf(paint)).toEqual(expected(full, () => true));
  });

  it('does not convert or erase the Background while a private readback is owed', async () => {
    const { background, click, arm } = await openDocument();
    await run(() => now().layers.setActiveLayer(background));
    arm(bucket({ toolName: 'magic-eraser', sampleAllLayers: false }));
    // Prime the real opacity classification before fault injection, so the fault targets Fill's readback, not that scan.
    expect(readBacking(now().store.layers[background]!, now().store.history)).toBe('background');
    const entries = now().store.history.length;
    const before = pixelsOf(background);
    const canvases = installTrackedCanvas({ throwOnResize: true });
    await click(0, 0);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    expect(now().store.history).toHaveLength(entries);
    expect(now().store.layers[background]?.isBedrock).toBe(true);
    expect(pixelsOf(background)).toEqual(before);
    const outstanding = canvases.filter((canvas) => canvas.width || canvas.height);
    expect(outstanding.length).toBeGreaterThan(0);
    setCanvasFaults({});
    openPhysicalScope().retryUnsettledMemory();
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
    expect(outstanding.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
    await click(0, 0);
    expect(now().store.history).toHaveLength(entries + 1);
    expect(now().store.layers[background]?.isBedrock).toBe(false);
    expect(pixelsOf(background)).not.toEqual(before);
  });

  it.each([
    ['all layers', bucket({ contiguous: false, tolerance: 255 })],
    ['the active layer', bucket({ sampleAllLayers: false })],
  ])('unsettled surfaces refuse a fill of %s until retry', async (_name, args) => {
    const { paint, click, arm } = await openDocument();
    arm(args);
    const entries = now().store.history.length;
    const canvases = installTrackedCanvas({ throwOnResize: true });
    const pixelsBefore = pixelsOf(paint);
    await click(0, 0);
    expect(now().store.history.length).toBe(entries);
    expect(pixelsOf(paint)).toEqual(pixelsBefore);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    expect(openPhysicalScope().holdHeavy('unrelated work')).toBeNull();
    const outstanding = canvases.filter((c) => c.width !== 0 || c.height !== 0);
    expect(outstanding.length).toBeGreaterThan(0);
    setCanvasFaults({});
    openPhysicalScope().retryUnsettledMemory();
    expect(outstanding.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
    await click(0, 0);
    expect(now().store.history.length).toBe(entries + 1);
    expect(pixelsOf(paint)).toEqual(expected(full, () => true));
    expect(consoleError).not.toHaveBeenCalled();
  });
});
