/**
 * PEWORK-1410 follow-up: the preflight that refuses a Paint Bucket or Magic Eraser click beside the
 * staged raster, pinned on every axis, edge and geometry the card names.
 *
 * Goes next to `FillToolArea.test.tsx` (src/components/Main/__tests__/). It repeats that file's
 * mocks on purpose: the mocks are module-level `vi.mock` calls and cannot be shared. New file under
 * src/, so no registration is needed.
 *
 * What it adds over the existing PEWORK-1410 tests:
 *  - the Magic Eraser follows the same rule (the existing tests only click with the Paint Bucket);
 *  - the lower bound is pinned on the vertical axis too (only the horizontal one was);
 *  - a negative origin, a layer larger than the document, a one-pixel layer, a fractional layer size;
 *  - a staged raster smaller than the stored layer box decides, not the stored box;
 *  - a NaN origin is refused before the readback;
 *  - an empty raster is still left to the loud readback refusal;
 *  - a document frame offset, and a seeded sweep against an independent oracle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { FILL_TOOL_READBACK_UNAVAILABLE, FillToolArea } from '../FillToolArea.tsx';
import { findToolProcessor } from '../../../tools/toolProcessors.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import type { BitmapSource, Selection } from '../../../contexts/general-types.ts';

const storeState = vi.hoisted(
  (): {
    color: string;
    documentFrame: { x: number; y: number; width: number; height: number } | null;
    layers: LayersRecord;
    activeLayerId: string | null;
    selections: Selection[];
    activeSelectionId: string | null;
  } => ({
    color: '#ff0000',
    documentFrame: null,
    layers: {},
    activeLayerId: null,
    selections: [],
    activeSelectionId: null,
  })
);
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));

/** The `updateLayerByTool` calls the area made, each with the canvas the real processor returned. */
const committed = vi.hoisted((): Array<{ toolArgs: Record<string, unknown>; canvas: BitmapSource | null }> => []);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 6, height: 6 },
      get layers() {
        return storeState.layers;
      },
      get color() {
        return storeState.color;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      get documentFrame() {
        return storeState.documentFrame;
      },
      get selections() {
        return storeState.selections;
      },
      get activeSelectionId() {
        return storeState.activeSelectionId;
      },
    },
    vi.fn(),
  ],
}));

/**
 * `updateLayerByTool` runs the REAL registered processor rather than recording the call and
 * returning. That is what lets the Opacity assertions below be about pixels: a test that only
 * checked "alpha reached the args" would pass even if the tool painted all-or-nothing.
 */
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    updateLayerByTool: ({ toolArgs }: { toolArgs: Record<string, unknown> }) => {
      const layer = storeState.layers[storeState.activeLayerId ?? ''];
      const processor = findToolProcessor(toolArgs.toolName as never);
      if (!processor || !layer?.bitmap) return;
      const [canvas] = processor.imageProcessor({ bitmap: layer.bitmap, size: layer.pos })(toolArgs as never);
      committed.push({ toolArgs, canvas });
    },
    createLayerFromTool: vi.fn(),
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

type Raster = { width: number; height: number; data: Uint8ClampedArray };

let rasters = new WeakMap<object, Raster>();
let layerPixels: Uint8ClampedArray;
let getContextSpy: ReturnType<typeof vi.spyOn> | null = null;

const makePixelContext = (raster: Raster) =>
  ({
    canvas: raster,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    globalCompositeOperation: 'source-over',
    globalAlpha: 1,
    fillStyle: '',
    // Every scratch canvas on this path is seeded from the layer's pixels, which is what
    // `drawImage(params.bitmap, 0, 0, w, h)` means for a real bitmap source.
    drawImage: vi.fn(() => {
      raster.data.set(layerPixels.subarray(0, raster.data.length));
    }),
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
      data: raster.data.slice(0, Math.max(0, width) * Math.max(0, height) * 4),
      width,
      height,
      colorSpace: 'srgb',
    })),
    putImageData: vi.fn((imageData: ImageData) => {
      raster.data.set(imageData.data.subarray(0, raster.data.length));
    }),
  }) as unknown as CanvasRenderingContext2D;

/**
 * Opt-in pixel read-back, exactly as the canvas stand-in in `src/test/setup.ts` documents it: the globally
 * installed context deliberately has no `getImageData`, so a test that needs pixels installs them.
 */
const installPixelCanvases = () => {
  getContextSpy = vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (
    this: OffscreenCanvas
  ) {
    let raster = rasters.get(this);
    if (!raster) {
      raster = {
        width: this.width,
        height: this.height,
        data: new Uint8ClampedArray(Math.max(0, this.width) * Math.max(0, this.height) * 4),
      };
      rasters.set(this, raster);
    }
    return makePixelContext(raster) as unknown as OffscreenCanvasRenderingContext2D;
  });
};

const solidPixels = (size: number, rgba: [number, number, number, number]) => {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let index = 0; index < size * size; index++) {
    data[index * 4] = rgba[0];
    data[index * 4 + 1] = rgba[1];
    data[index * 4 + 2] = rgba[2];
    data[index * 4 + 3] = rgba[3];
  }
  return data;
};

const makeLayer = (id: string, pos: Layer['pos'], hasBitmap = true): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: hasBitmap
    ? ({ id: `${id}-bitmap`, width: Math.ceil(pos.width), height: Math.ceil(pos.height) } as unknown as BitmapSource)
    : null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  operations: [],
});

const renderArea = () => {
  const { container } = render(<FillToolArea className="test-fill-area" />);
  return container.firstElementChild as HTMLDivElement;
};

const click = (toolArea: HTMLDivElement, x: number, y: number, button = 0) => {
  fireEvent.pointerDown(toolArea, { button, clientX: x, clientY: y });
};

/** `getContext` calls made by the scratch canvases the readback creates; zero means no readback. */
const readbacks = () => getContextSpy?.mock.calls.length ?? 0;

/** Independent oracle for "this document click lands on a pixel of the staged raster". */
const landsOnRaster = (
  bounds: { x: number; y: number; width: number; height: number },
  frame: { x: number; y: number },
  x: number,
  y: number
) =>
  Math.floor(x + frame.x - bounds.x) >= 0 &&
  Math.floor(y + frame.y - bounds.y) >= 0 &&
  Math.floor(x + frame.x - bounds.x) < Math.ceil(bounds.width) &&
  Math.floor(y + frame.y - bounds.y) < Math.ceil(bounds.height);

/** A small deterministic generator so the sweep below is the same on every run. */
const seededRandom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('FillToolArea preflight beside the staged raster (PEWORK-1410)', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    committed.length = 0;
    rasters = new WeakMap();
    storeState.color = '#ff0000';
    storeState.documentFrame = null;
    storeState.activeLayerId = 'base';
    storeState.selections = [];
    storeState.activeSelectionId = null;
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 4, height: 4 }) };
    toolState.toolArgs = { toolName: 'paint-bucket', tolerance: 0, contiguous: true, alpha: 1, color: '#ff0000' };
    layerPixels = solidPixels(12, [255, 255, 255, 255]);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    getContextSpy?.mockRestore();
    getContextSpy = null;
    consoleErrorSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  describe.each(['paint-bucket', 'magic-eraser'] as const)('with the %s', (toolName) => {
    beforeEach(() => {
      toolState.toolArgs = { ...toolState.toolArgs, toolName };
    });

    // A 4x4 layer at (1,1) in the 6x6 document covers [1,5) on both axes.
    it.each([
      ['left', 0, 2],
      ['above', 2, 0],
      ['a fraction left of the first column', 0.999, 2],
      ['a fraction above the first row', 2, 0.999],
      ['on the exclusive right edge', 5, 2],
      ['on the exclusive bottom edge', 2, 5],
      ['in the corner below and right', 5.5, 5.5],
    ])('refuses a click %s of the layer before any readback', (_where, x, y) => {
      installPixelCanvases();
      storeState.layers = { base: makeLayer('base', { x: 1, y: 1, width: 4, height: 4 }) };

      click(renderArea(), x, y);

      expect(readbacks()).toBe(0);
      expect(committed).toEqual([]);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['the first pixel', 1, 1, { x: 0, y: 0 }],
      ['the last pixel', 4.999, 4.999, { x: 3.999, y: 3.999 }],
      ['the first column on the last row', 1, 4.5, { x: 0, y: 3.5 }],
      ['the last column on the first row', 4.5, 1, { x: 3.5, y: 0 }],
    ])('still commits one fill from %s of the layer', (_which, x, y, seed) => {
      installPixelCanvases();
      storeState.layers = { base: makeLayer('base', { x: 1, y: 1, width: 4, height: 4 }) };

      click(renderArea(), x, y);

      expect(committed).toHaveLength(1);
      expect(committed[0].toolArgs.toolName).toBe(toolName);
      const pos = committed[0].toolArgs.pos as { x: number; y: number };
      expect(pos.x).toBeCloseTo(seed.x);
      expect(pos.y).toBeCloseTo(seed.y);
    });
  });

  it('measures a layer with a negative origin from its own origin', () => {
    installPixelCanvases();
    // Covers the document columns and rows [-2, 2).
    storeState.layers = { base: makeLayer('base', { x: -2, y: -2, width: 4, height: 4 }) };
    const toolArea = renderArea();

    click(toolArea, 2, 1);
    click(toolArea, 1, 2);
    expect(readbacks()).toBe(0);
    expect(committed).toEqual([]);

    click(toolArea, 1, 1);
    expect(committed).toHaveLength(1);
    expect(committed[0].toolArgs.pos).toEqual({ x: 3, y: 3 });
  });

  it('never refuses a click in the document when the layer is larger than the document', () => {
    installPixelCanvases();
    layerPixels = solidPixels(12, [255, 255, 255, 255]);
    storeState.layers = { base: makeLayer('base', { x: -3, y: -2, width: 12, height: 11 }) };
    const toolArea = renderArea();

    for (const [x, y] of [
      [0, 0],
      [5.999, 5.999],
      [0, 5.5],
      [5.5, 0],
      [3, 3],
    ]) {
      committed.length = 0;
      click(toolArea, x, y);
      expect(committed).toHaveLength(1);
    }
  });

  it('accepts only the one pixel of a one-pixel layer', () => {
    installPixelCanvases();
    storeState.layers = { base: makeLayer('base', { x: 3, y: 2, width: 1, height: 1 }) };
    const toolArea = renderArea();

    for (const [x, y] of [
      [2.999, 2],
      [4, 2],
      [3, 1.999],
      [3, 3],
    ]) {
      click(toolArea, x, y);
    }
    expect(readbacks()).toBe(0);
    expect(committed).toEqual([]);

    click(toolArea, 3.5, 2.5);
    expect(committed).toHaveLength(1);
    expect(committed[0].toolArgs.pos).toEqual({ x: 0.5, y: 0.5 });
  });

  it('counts the pixel a fractional layer size rounds up to', () => {
    installPixelCanvases();
    // 3.25 x 2.5 stages as a 4 x 3 raster, so the fourth column and the third row are pixels.
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 3.25, height: 2.5 }) };
    const toolArea = renderArea();

    click(toolArea, 3.9, 2.9);
    expect(committed).toHaveLength(1);

    committed.length = 0;
    click(toolArea, 4, 1);
    click(toolArea, 1, 3);
    expect(committed).toEqual([]);
  });

  it('is decided by the staged raster, not by the stored size of the layer', () => {
    installPixelCanvases();
    // Stored 4 x 4 but presented as a 3 x 3 raster at the same origin; the bitmap is 3 x 3.
    storeState.layers = {
      base: {
        ...makeLayer('base', { x: 0, y: 0, width: 4, height: 4 }),
        bitmap: { id: 'base-bitmap', width: 3, height: 3 } as unknown as BitmapSource,
        presentationBounds: { x: 0, y: 0, width: 3, height: 3 },
      },
    };
    const toolArea = renderArea();

    click(toolArea, 3.5, 1);
    click(toolArea, 1, 3.5);
    expect(readbacks()).toBe(0);
    expect(committed).toEqual([]);

    click(toolArea, 2.5, 2.5);
    expect(committed).toHaveLength(1);
  });

  it('refuses a layer whose origin is not a number before any readback', () => {
    installPixelCanvases();
    storeState.layers = { base: makeLayer('base', { x: Number.NaN, y: 0, width: 4, height: 4 }) };

    click(renderArea(), 2, 2);

    expect(readbacks()).toBe(0);
    expect(committed).toEqual([]);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['no width', 0, 4],
    ['no height', 4, 0],
  ])('leaves a raster with %s to the loud readback refusal', (_what, width, height) => {
    installPixelCanvases();
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width, height }) };

    click(renderArea(), 1, 1);

    expect(committed).toEqual([]);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      FILL_TOOL_READBACK_UNAVAILABLE,
      "paint-bucket cannot read the active layer's pixels"
    );
  });

  it('does not report an unavailable readback for a click that could not fill anything', () => {
    // No pixel canvases installed: the readback would be refused, but a click beside the layer never gets that far.
    storeState.layers = { base: makeLayer('base', { x: 1, y: 1, width: 4, height: 4 }) };
    const toolArea = renderArea();

    click(toolArea, 0, 0);
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    // A click on the layer still reaches the loud refusal.
    click(toolArea, 2, 2);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      FILL_TOOL_READBACK_UNAVAILABLE,
      "paint-bucket cannot read the active layer's pixels"
    );
    expect(committed).toEqual([]);
  });

  it('measures the click from the document frame, not from the canvas corner', () => {
    installPixelCanvases();
    // Canvas (1,1) is document (3,2); the layer covers the document columns 3-4 and rows 2-3.
    storeState.documentFrame = { x: 2, y: 1, width: 6, height: 6 };
    storeState.layers = { base: makeLayer('base', { x: 3, y: 2, width: 2, height: 2 }) };
    const toolArea = renderArea();

    click(toolArea, 0, 1);
    click(toolArea, 3, 1);
    click(toolArea, 1, 0);
    expect(readbacks()).toBe(0);
    expect(committed).toEqual([]);

    click(toolArea, 1, 1);
    expect(committed).toHaveLength(1);
    expect(committed[0].toolArgs.pos).toEqual({ x: 0, y: 0 });
  });

  it('reads pixels exactly when the click lands on the raster, over a seeded sweep of geometries', () => {
    const random = seededRandom(20261225);
    const quarter = (low: number, high: number) => Math.round((low + random() * (high - low)) * 4) / 4;
    for (let index = 0; index < 14; index++) {
      const width = Math.max(1, quarter(1, 9));
      const height = Math.max(1, quarter(1, 9));
      const pos = { x: quarter(-4, 6), y: quarter(-4, 6), width, height };
      const frame = index % 4 === 3 ? { x: Math.round(quarter(-2, 2)), y: Math.round(quarter(-2, 2)) } : { x: 0, y: 0 };
      // A staged raster at another origin, with the same size so that no presentation surface is needed.
      const presentation = index % 3 === 2 ? { ...pos, x: quarter(-4, 6), y: quarter(-4, 6) } : null;
      const bounds = presentation ?? pos;

      committed.length = 0;
      getContextSpy?.mockRestore();
      installPixelCanvases();
      storeState.documentFrame = { ...frame, width: 6, height: 6 };
      storeState.layers = { base: { ...makeLayer('base', pos), presentationBounds: presentation } };
      toolState.toolArgs = { ...toolState.toolArgs, toolName: index % 2 === 0 ? 'paint-bucket' : 'magic-eraser' };
      const toolArea = renderArea();

      for (let y = 0; y < 6; y += 0.5) {
        for (let x = 0; x < 6; x += 0.5) {
          const before = readbacks();
          const commits = committed.length;
          click(toolArea, x, y);
          const inside = landsOnRaster(bounds, frame, x, y);
          expect(readbacks() > before, JSON.stringify({ index, pos, presentation, frame, x, y })).toBe(inside);
          // Solid white raster: every pixel of it matches the seed, so a click on the raster commits.
          expect(committed.length - commits, JSON.stringify({ index, x, y })).toBe(inside ? 1 : 0);
        }
      }
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      cleanup();
    }
  });
});
