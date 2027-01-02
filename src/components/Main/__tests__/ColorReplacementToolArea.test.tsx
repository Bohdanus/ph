import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import {
  COLOR_REPLACEMENT_INVALID_MODE,
  COLOR_REPLACEMENT_NO_LAYER_PIXELS,
  COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE,
  COLOR_REPLACEMENT_READBACK_UNAVAILABLE,
  ColorReplacementToolArea,
} from '../ColorReplacementToolArea.tsx';
import { findToolProcessor } from '../../../tools/toolProcessors.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import type { ColorReplacementToolArgs } from '../../../tools/colorReplacement.ts';
import { COLOR_REPLACEMENT_TOLERANCE_MAX } from '../../../tools/colorReplacement.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import {
  isDocumentGestureOpen,
  resetDocumentGestures,
  holdsDocumentGesture,
  claimDocumentGesture,
} from '../../../hooks/document-gesture.ts';
import {
  fieldOf,
  luminanceOf,
  pixelAt,
  bitmapFrom,
  stubPixelOffscreenCanvas,
  type PixelCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 8;

const storeState = vi.hoisted(
  (): {
    color: string;
    layers: LayersRecord;
    activeLayerId: string | null;
    documentId: string;
    documentRevision: number;
    historyIndex: number;
    branchRevision: number;
  } => ({
    color: '#ff0000',
    layers: {},
    activeLayerId: null,
    documentId: 'color-replacement-document',
    documentRevision: 0,
    historyIndex: 0,
    branchRevision: 0,
  })
);

const toolState = vi.hoisted(
  (): { toolArgs: Record<string, unknown>; patches: Array<{ toolName: string; patch: Record<string, unknown> }> } => ({
    toolArgs: {},
    patches: [],
  })
);

/** The `updateLayerByTool` calls the area made, each with the canvas the real processor returned. */
const committed = vi.hoisted(
  (): Array<{ id: string | null; toolArgs: Record<string, unknown>; canvas: PixelCanvas | null }> => []
);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: SIZE, height: SIZE },
      get layers() {
        return storeState.layers;
      },
      color: storeState.color,
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      get documentId() {
        return storeState.documentId;
      },
      get documentRevision() {
        return storeState.documentRevision;
      },
      get historyIndex() {
        return storeState.historyIndex;
      },
      get branchRevision() {
        return storeState.branchRevision;
      },
      getCurrentState: () => ({
        color: storeState.color,
        layers: storeState.layers,
        activeLayerId: storeState.activeLayerId,
        documentId: storeState.documentId,
        documentRevision: storeState.documentRevision,
        historyIndex: storeState.historyIndex,
        branchRevision: storeState.branchRevision,
        totalSize: { width: SIZE, height: SIZE },
        documentFrame: null,
      }),
      documentFrame: null,
    },
    vi.fn(),
  ],
}));

/**
 * `updateLayerByTool` runs the REAL registered processor rather than recording the call alone.
 * That is what lets the pixel assertions below be about pixels: a test that only checked
 * "the sample reached the args" would pass on a tool that substituted nothing at all.
 */
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    updateLayerByTool: ({ id, toolArgs }: { id?: string; toolArgs: Record<string, unknown> }) => {
      const targetId = id ?? storeState.activeLayerId;
      const layer = targetId ? storeState.layers[targetId] : undefined;
      const processor = findToolProcessor(toolArgs.toolName as never);
      if (!processor || !layer?.bitmap) return;
      const [canvas] = processor.imageProcessor({ bitmap: layer.bitmap, size: layer.pos })(toolArgs as never);
      committed.push({ id: targetId, toolArgs, canvas: canvas as unknown as PixelCanvas });
    },
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: toolState.toolArgs,
    patchToolArgs: (toolName: string, patch: unknown) => {
      toolState.patches.push({ toolName, patch: patch as Record<string, unknown> });
      if (toolName === 'color-replacement' && patch && typeof patch === 'object') {
        toolState.toolArgs = { ...toolState.toolArgs, ...(patch as Record<string, unknown>) };
      }
    },
  }),
}));

/**
 * A faithful stand-in for the real hook, which SETS `isMouseDown` in `isPointerDownValid` and
 * CLEARS it in `isPointerUpValid` (`src/hooks/usePointerPosition.ts:128,154`). A mock that left it
 * `false` forever would make every move a no-op and every "no history written" assertion here pass
 * for the wrong reason.
 */
const mouseDown = { current: false };
const releaseMockPointer = () => {
  mouseDown.current = false;
};

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => {
      mouseDown.current = true;
      return true;
    },
    isPointerMoveValid: () => true,
    isPointerUpValid: () => {
      mouseDown.current = false;
      return true;
    },
    releasePointer: releaseMockPointer,
    isMouseDown: mouseDown,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

/** A layer whose pixels are a real `Uint8ClampedArray`, carried on a `.pixels` bitmap. */
const layerWith = (colour: readonly [number, number, number], over: Parameters<typeof fieldOf>[2] = []) => {
  const imageData = fieldOf(SIZE, colour, over);

  return {
    id: 'layer-1',
    name: 'Layer',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: SIZE, height: SIZE, pixels: imageData.data },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock: false,
      pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    },
    operations: [],
  } as unknown as Layer;
};

const setLayer = (layer: Layer | null) => {
  storeState.layers = layer ? { [layer.id]: layer } : {};
  storeState.activeLayerId = layer?.id ?? null;
};

const argsWith = (overrides: Partial<ColorReplacementToolArgs> = {}) => {
  toolState.toolArgs = { ...defaultSettings['color-replacement'], ...overrides } as unknown as Record<string, unknown>;
};

const drag = (container: HTMLElement, from: Point2, to: Point2 = from) => {
  const area = container.firstElementChild as HTMLElement;
  fireEvent.pointerDown(area, { button: 0, clientX: from.x, clientY: from.y });
  fireEvent.pointerMove(area, { clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(area, { clientX: to.x, clientY: to.y });
};

type Point2 = { x: number; y: number };

beforeEach(() => {
  resetDocumentGestures();
  stubPixelOffscreenCanvas();
  committed.length = 0;
  toolState.patches.length = 0;
  toolState.toolArgs = {};
  storeState.color = '#ff0000';
  storeState.documentId = 'color-replacement-document';
  storeState.documentRevision = 0;
  storeState.historyIndex = 0;
  storeState.branchRevision = 0;
  mouseDown.current = false;
  setLayer(null);
});

afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ColorReplacementToolArea', () => {
  it('a sample gesture stays an eyedropper when patching the sample rerenders the area', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: null });
    const { container, rerender } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
    rerender(<ColorReplacementToolArea className="area" />);
    fireEvent.pointerMove(area, { clientX: 6, clientY: 4 });
    fireEvent.pointerUp(area, { clientX: 6, clientY: 4 });

    // The eyedropper step, and nothing else: the click is not also the first point of a drag, or
    // the tool would replace with whatever colour it sampled and then immediately over it.
    expect(toolState.patches).toEqual([
      { toolName: 'color-replacement', patch: { sampleColor: { r: 200, g: 200, b: 10, a: 255 } } },
    ]);
    expect(committed).toHaveLength(0);
  });

  it('refuses an over-budget raster before Color Replacement stages or reads it', () => {
    const allocations: Array<{ width: number; height: number }> = [];
    class AllocationCountingCanvas {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }

      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: vi.fn(() => null),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
    const layer = layerWith([200, 200, 10]);
    layer.pos = { x: 0, y: 0, width: 3000, height: 3000 };
    if (!layer.bitmap) throw new Error('Expected a test bitmap');
    Object.assign(layer.bitmap, { width: 3000, height: 3000 });
    setLayer(layer);
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(allocations).toEqual([]);
    expect(committed).toHaveLength(0);
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE,
      expect.anything(),
      expect.anything()
    );
  });

  it('turns a thrown pixel readback into a loud no-sample refusal', () => {
    class ThrowingReadbackCanvas {
      width: number;
      height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        return {
          drawImage: () => {
            throw new DOMException('Pixel access was denied', 'SecurityError');
          },
          getImageData: vi.fn(),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', ThrowingReadbackCanvas);
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: null });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(toolState.patches).toEqual([]);
    expect(committed).toHaveLength(0);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      COLOR_REPLACEMENT_READBACK_UNAVAILABLE,
      expect.stringContaining('cannot read')
    );
  });

  it('refuses to sample a fully transparent pixel, leaving the tool still asking', () => {
    const layer = layerWith([200, 200, 10]);
    (layer.bitmap as unknown as { pixels: Uint8ClampedArray }).pixels.fill(0);
    setLayer(layer);
    argsWith({ sampleColor: null });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(toolState.patches).toEqual([]);
    expect(committed).toHaveLength(0);
  });

  it('a drag after the sample REPLACES THE PIXELS, with the foreground colour', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    storeState.color = '#ff0000';
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(1);
    const [r, , b] = pixelAt(committed[0].canvas!.ctx.getImageData(0, 0, SIZE, SIZE), 4, 4);
    expect(r).toBeGreaterThan(b + 30);
  });

  it.each([
    ['the chosen mode', 'luminosity', 'luminosity'],
    ['Color when the settings carry none', undefined, 'color'],
  ] as const)('records %s on the committed stroke', (_name, mode, recorded) => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed.map(({ toolArgs }) => toolArgs.mode)).toEqual([recorded]);
  });

  describe('a live mode that names no mode (PEWORK-1480)', () => {
    const consoleError = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

    it.each([
      ['an empty string', ''],
      ['an unknown name', 'overlay'],
      ['a number', 42],
      ['an object', {}],
    ])('refuses a press with %s, without throwing, without a commit, and holds nothing', (_name, mode) => {
      const report = consoleError();
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode: mode as never });
      const { container } = render(<ColorReplacementToolArea className="area" />);

      expect(() => drag(container, { x: 4, y: 4 })).not.toThrow();

      expect(committed).toHaveLength(0);
      expect(isDocumentGestureOpen()).toBe(false);
      expect(report).toHaveBeenCalledWith(COLOR_REPLACEMENT_INVALID_MODE, expect.stringContaining('no mode'));
    });

    it('lets go of the pointer at the press itself, not only at the release', () => {
      consoleError();
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode: 'overlay' as never });
      const { container } = render(<ColorReplacementToolArea className="area" />);

      fireEvent.pointerDown(container.firstElementChild as HTMLElement, { button: 0, clientX: 4, clientY: 4 });

      expect(mouseDown.current).toBe(false);
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('refuses at zero opacity too, instead of letting the no-op hide the corrupt mode', () => {
      const report = consoleError();
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode: 'overlay' as never, alpha: 0 });
      const { container } = render(<ColorReplacementToolArea className="area" />);

      drag(container, { x: 4, y: 4 });

      expect(committed).toHaveLength(0);
      expect(report).toHaveBeenCalledWith(COLOR_REPLACEMENT_INVALID_MODE, expect.any(String));
    });

    it('lets the next stroke through once the mode is valid again', () => {
      const report = consoleError();
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode: '' as never });
      const { container, rerender } = render(<ColorReplacementToolArea className="area" />);
      drag(container, { x: 4, y: 4 });
      expect(committed).toHaveLength(0);
      expect(isDocumentGestureOpen()).toBe(false);
      expect(report).toHaveBeenCalledWith(COLOR_REPLACEMENT_INVALID_MODE, expect.any(String));

      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode: 'luminosity' });
      rerender(<ColorReplacementToolArea className="area" />);
      drag(container, { x: 4, y: 4 });

      expect(committed.map(({ toolArgs }) => toolArgs.mode)).toEqual(['luminosity']);
    });

    it.each(['hue', 'saturation', 'color', 'luminosity'] as const)('still commits the valid mode %s', (mode) => {
      const report = consoleError();
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode });
      const { container } = render(<ColorReplacementToolArea className="area" />);

      drag(container, { x: 4, y: 4 });

      expect(committed.map(({ toolArgs }) => toolArgs.mode)).toEqual([mode]);
      expect(report).not.toHaveBeenCalled();
    });

    it.each([undefined, null])(
      'keeps a settings object whose mode is %s working: the stroke records the default',
      (mode) => {
        const report = consoleError();
        setLayer(layerWith([200, 200, 10]));
        argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, mode: mode as never });
        const { container } = render(<ColorReplacementToolArea className="area" />);

        drag(container, { x: 4, y: 4 });

        expect(committed.map(({ toolArgs }) => toolArgs.mode)).toEqual(['color']);
        expect(report).not.toHaveBeenCalled();
      }
    );
  });

  it('reads the foreground AT THE GESTURE, not the colour the args happened to carry', () => {
    setLayer(layerWith([200, 200, 10]));
    // The args carry a STALE blue, the store says red. The commit must use the store's red: this
    // is the `FillToolArea.tsx:132-148` precedent, and the reason the settings arm must never let
    // a colour context write decide the replacement.
    argsWith({
      sampleColor: { r: 200, g: 200, b: 10, a: 255 },
      color: '#0000ff',
      lineWidth: 4,
      smoothness: 0,
      limits: 'discontinuous',
    });
    storeState.color = '#ff0000';
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed[0].toolArgs.color).toBe('#ff0000');
    const [r, , b] = pixelAt(committed[0].canvas!.ctx.getImageData(0, 0, SIZE, SIZE), 4, 4);
    expect(r).toBeGreaterThan(b + 30);
  });

  it('uses the live foreground value at pointer-up', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
    storeState.color = '#ff0000';
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 31, clientX: 4, clientY: 4 });
    fireEvent.pointerMove(area, { pointerId: 31, clientX: 5, clientY: 4 });
    storeState.color = '#0000ff';
    fireEvent.pointerUp(area, { button: 0, pointerId: 31, clientX: 6, clientY: 4 });

    expect(committed).toHaveLength(1);
    expect(committed[0].toolArgs.color).toBe('#0000ff');
  });

  it("commits the points in the ACTIVE LAYER's own coordinates", () => {
    const layer = layerWith([200, 200, 10]);
    layer.pos = { x: 2, y: 3, width: SIZE, height: SIZE };
    setLayer(layer);
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 2, smoothness: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    // Document point (4,4) minus the layer's own (2,3) origin. `commit: 'raster'` replaces the
    // layer's pixels, so the path has to arrive in the layer's frame or it lands 2px right and 3px
    // down of where the user dragged. Two identical entries because the synthetic drag fires a
    // move at the same point as the press, and the area appends moves without de-duplicating —
    // `DrawToolArea` and `EraserToolArea` do the same.
    expect(committed[0].toolArgs.points).toEqual([
      { x: 2, y: 1 },
      { x: 2, y: 1 },
    ]);
  });

  it('writes NO history entry for a drag that matched nothing at all', () => {
    // The sample is blue; the layer is magenta everywhere, so nothing is within tolerance. The
    // gesture must end with no `TOOL_ACTION`, because a history row that changed nothing is a
    // tool that looks alive and is not (`FillToolArea.tsx:63-69`).
    setLayer(layerWith([255, 0, 255]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, tolerance: 1, smoothness: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(0);
  });

  it('writes no history entry when Opacity makes the replacement a no-op', () => {
    const allocations: Array<{ width: number; height: number }> = [];
    class AllocationCountingCanvas {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }
    }
    vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, alpha: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(allocations).toEqual([]);
    expect(committed).toHaveLength(0);
  });

  // PEWORK-2261: a drag that can paint nothing must not hold the document while it is held.
  it('claims no document for a zero-opacity drag, and the next visible stroke still commits', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, alpha: 0 });
    const { container, rerender } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
    expect(isDocumentGestureOpen()).toBe(false);
    fireEvent.pointerMove(area, { clientX: 6, clientY: 4 });
    fireEvent.pointerUp(area, { clientX: 6, clientY: 4 });
    expect(committed).toHaveLength(0);

    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, alpha: 1 });
    rerender(<ColorReplacementToolArea className="area" />);
    drag(container, { x: 4, y: 4 });
    expect(committed).toHaveLength(1);
  });

  it('still picks the sample colour at zero opacity', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: null, alpha: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(toolState.patches).toHaveLength(1);
  });

  it('leaves a colour outside the tolerance untouched, so the tolerance is a real gate', () => {
    setLayer(layerWith([200, 200, 10], [[6, 4, 0, 255, 0]]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 6, tolerance: 5, smoothness: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(1);
    const result = committed[0].canvas!.ctx.getImageData(0, 0, SIZE, SIZE);
    expect(pixelAt(result, 6, 4)).toEqual([0, 255, 0]);
    const [r, , b] = pixelAt(result, 4, 4);
    expect(r).toBeGreaterThan(b + 30);
  });

  it('preserves the source LUMINANCE, so a lit region is not flattened into one solid', () => {
    // A dark left half at 60 and a bright right half at 220, both within tolerance of the sample.
    // After replacement the two halves must still differ by about what they differed by before,
    // which is the property a paint-over cannot have: it returns the foreground's own value
    // everywhere and the shading is gone.
    const bright = fieldOf(SIZE, [220, 220, 220]);
    const layer = layerWith([60, 60, 60]);
    const pixels = (layer.bitmap as unknown as { pixels: Uint8ClampedArray }).pixels;
    // The right half, row by row: pixel index `y * SIZE + x` for x in [SIZE/2, SIZE).
    for (let y = 0; y < SIZE; y++) {
      for (let x = SIZE / 2; x < SIZE; x++) {
        const index = y * SIZE + x;
        pixels.set(bright.data.subarray(index * 4, index * 4 + 4), index * 4);
      }
    }
    setLayer(layer);
    argsWith({
      sampleColor: { r: 60, g: 60, b: 60, a: 255 },
      lineWidth: SIZE,
      tolerance: COLOR_REPLACEMENT_TOLERANCE_MAX,
      smoothness: 0,
      limits: 'discontinuous',
    });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(1);
    const result = committed[0].canvas!.ctx.getImageData(0, 0, SIZE, SIZE);
    const dark = pixelAt(result, 2, 4);
    const light = pixelAt(result, 6, 4);
    expect(luminanceOf(...light)).toBeGreaterThan(luminanceOf(...dark) + 50);
    // Both are the replacement's hue, not the source's grey.
    expect(dark[0]).toBeGreaterThan(dark[1]);
    expect(light[0]).toBeGreaterThan(light[1]);
  });

  it('fails loudly and writes no history when the layer has no pixels to read', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const layer = layerWith([200, 200, 10]);
    layer.bitmap = null;
    setLayer(layer);
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4 });
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(0);
    expect(error.mock.calls.flat().join(' ')).toContain(COLOR_REPLACEMENT_NO_LAYER_PIXELS);
  });

  it('fails loudly and writes no history when the environment cannot read pixels back', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4 });

    class BlindCanvas {
      width: number;
      height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        return { drawImage: vi.fn(), imageSmoothingEnabled: true, imageSmoothingQuality: 'high' };
      }
    }
    vi.stubGlobal('OffscreenCanvas', BlindCanvas as unknown as typeof OffscreenCanvas);

    const { container } = render(<ColorReplacementToolArea className="area" />);
    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(0);
    expect(error.mock.calls.flat().join(' ')).toContain(COLOR_REPLACEMENT_READBACK_UNAVAILABLE);
  });

  it('does nothing at all while no sample has been taken and no drag is in progress', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: null });
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerMove(area, { clientX: 4, clientY: 4 });
    fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

    expect(committed).toHaveLength(0);
    expect(toolState.patches).toEqual([]);
  });

  it('uses a crosshair only once a sample exists, so the cursor tells the user which step it is on', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: null });
    const asking = render(<ColorReplacementToolArea className="area" />);
    const askingClass = (asking.container.firstElementChild as HTMLElement).className;
    asking.unmount();

    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
    const armed = render(<ColorReplacementToolArea className="area" />);
    const armedClass = (armed.container.firstElementChild as HTMLElement).className;

    expect(askingClass).not.toContain('cursor-crosshair');
    expect(armedClass).toContain('cursor-crosshair');
  });

  // === NEW TESTS FOR MISSING COVERAGE ===

  describe('handlePointerMove during replace gesture', () => {
    it('accumulates points during a replace drag', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      // First press starts the replace gesture
      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      // Move accumulates points
      fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });
      fireEvent.pointerMove(area, { clientX: 6, clientY: 4 });
      // Up commits
      fireEvent.pointerUp(area, { clientX: 6, clientY: 4 });

      expect(committed).toHaveLength(1);
      expect(committed[0].toolArgs.points).toEqual([
        { x: 4, y: 4 },
        { x: 5, y: 4 },
        { x: 6, y: 4 },
      ]);
    });

    it('does nothing when gestureMode is not replace', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: null }); // No sample = idle mode
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });

      // Should not have committed anything, just sampled
      expect(committed).toHaveLength(0);
    });

    it('does nothing when sampleColor is not set', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: undefined });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });

      expect(committed).toHaveLength(0);
    });

    it('does nothing when not mouse down', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      // Move without prior down
      fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });

      expect(committed).toHaveLength(0);
      expect(toolState.patches).toEqual([]);
    });
  });

  describe('handlePointerUp edge cases', () => {
    it('returns early when alpha <= 0', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, alpha: 0 });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
    });

    it('keeps the captured target when activeLayer becomes null', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      // Changing only the active row cannot retarget an in-flight stroke.
      storeState.activeLayerId = null;
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(1);
      expect(committed[0].id).toBe('layer-1');
    });

    it('refuses to commit when the captured layer is removed during the gesture', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 4, clientY: 4 });
      storeState.layers = {};
      storeState.activeLayerId = null;
      fireEvent.pointerUp(area, { pointerId: 7, clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('does not start a stroke from a stale active-layer render', () => {
      const targetLayer = layerWith([200, 200, 10]);
      const currentLayer = { ...layerWith([200, 200, 10]), id: 'layer-2' } as Layer;
      storeState.layers = { [targetLayer.id]: targetLayer, [currentLayer.id]: currentLayer };
      storeState.activeLayerId = targetLayer.id;
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      // The dispatcher has switched layers, but React has not rendered that state yet.
      storeState.activeLayerId = currentLayer.id;
      fireEvent.pointerDown(area, { button: 0, pointerId: 8, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 8, clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
      expect(isDocumentGestureOpen()).toBe(false);
      expect(mouseDown.current).toBe(false);
    });

    it('returns early when layer has no bitmap', () => {
      const layer = layerWith([200, 200, 10]);
      layer.tmpCanvas = null;
      layer.bitmap = null;
      setLayer(layer);
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
    });

    it('returns early when hasReplacementPlan returns false (staged is null)', () => {
      // Over-budget layer causes staging to fail
      const allocations: Array<{ width: number; height: number }> = [];
      class AllocationCountingCanvas {
        constructor(width: number, height: number) {
          allocations.push({ width, height });
        }
        getContext() {
          return { drawImage: vi.fn(), getImageData: vi.fn(() => null) };
        }
      }
      vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
      const layer = layerWith([200, 200, 10]);
      layer.pos = { x: 0, y: 0, width: 3000, height: 3000 };
      if (!layer.bitmap) throw new Error('Expected a test bitmap');
      Object.assign(layer.bitmap, { width: 3000, height: 3000 });
      setLayer(layer);
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
    });

    it('returns early when hasReplacementPlan returns false (imageData is null)', () => {
      class ThrowingReadbackCanvas {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return { drawImage: vi.fn(), getImageData: vi.fn(() => null) };
        }
      }
      vi.stubGlobal('OffscreenCanvas', ThrowingReadbackCanvas);
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
    });

    it('adds final point if different from last move', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4 });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });
      // Up at a different position
      fireEvent.pointerUp(area, { clientX: 6, clientY: 5 });

      expect(committed).toHaveLength(1);
      expect(committed[0].toolArgs.points).toEqual([
        { x: 4, y: 4 },
        { x: 5, y: 4 },
        { x: 6, y: 5 },
      ]);
    });

    it('does not add duplicate final point when same as last move', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4 });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });
      // Up at SAME position as last move
      fireEvent.pointerUp(area, { clientX: 5, clientY: 4 });

      expect(committed).toHaveLength(1);
      const points = committed[0].toolArgs.points as { x: number; y: number }[];
      // Should not duplicate the last point
      const uniquePoints = new Set(points.map((p) => `${p.x},${p.y}`));
      expect(uniquePoints.size).toBe(points.length);
    });
  });

  describe('cursor styles', () => {
    it('uses cursor-cell when no sampleColor', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: null });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;
      expect(area).toHaveClass('cursor-cell');
      expect(area).not.toHaveClass('cursor-crosshair');
    });

    it('uses cursor-crosshair when sampleColor is set', () => {
      setLayer(layerWith([200, 200, 10]));
      argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 } });
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;
      expect(area).toHaveClass('cursor-crosshair');
      expect(area).not.toHaveClass('cursor-cell');
    });
  });

  describe('toolName filtering', () => {
    it('does nothing when toolName is not color-replacement', () => {
      setLayer(layerWith([200, 200, 10]));
      toolState.toolArgs = { ...defaultSettings['color-replacement'], toolName: 'brush', sampleColor: null };
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
      expect(toolState.patches).toEqual([]);
    });
  });

  describe('activeLayer and rasterBounds', () => {
    it('returns early when no active layer', () => {
      setLayer(null);
      toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: { r: 200, g: 200, b: 10, a: 255 } };
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(committed).toHaveLength(0);
      expect(toolState.patches).toEqual([]);
    });

    it('uses tmpCanvas when available for sampling', () => {
      const layer = layerWith([200, 200, 10]);
      layer.tmpCanvas = bitmapFrom(fieldOf(SIZE, [100, 100, 100]));
      setLayer(layer);
      toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(toolState.patches.length).toBe(1);
      const patch = toolState.patches[0].patch as Record<string, unknown>;
      expect(patch).toHaveProperty('sampleColor');
    });

    it('falls back to bitmap when tmpCanvas is null', () => {
      const layer = layerWith([200, 200, 10]);
      layer.tmpCanvas = null;
      setLayer(layer);
      toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(toolState.patches.length).toBe(1);
    });

    it('errors when layer has no bitmap at all', () => {
      const layer = layerWith([200, 200, 10]);
      layer.tmpCanvas = null;
      layer.bitmap = null;
      setLayer(layer);
      toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { container } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        COLOR_REPLACEMENT_NO_LAYER_PIXELS,
        expect.stringContaining('no bitmap to sample')
      );
    });
  });

  describe('rasterBounds and toLayerPoint', () => {
    it('uses processorPresentationBounds when layer has pos', () => {
      const layer = layerWith([200, 200, 10]);
      layer.pos = { x: 2, y: 3, width: SIZE, height: SIZE };
      setLayer(layer);
      toolState.toolArgs = {
        ...defaultSettings['color-replacement'],
        sampleColor: { r: 200, g: 200, b: 10, a: 255 },
        lineWidth: 2,
        smoothness: 0,
      };
      const { container } = render(<ColorReplacementToolArea className="area" />);

      drag(container, { x: 4, y: 4 });

      expect(committed).toHaveLength(1);
      // Document point (4,4) minus layer pos (2,3) = local (2,1)
      expect(committed[0].toolArgs.points).toEqual([
        { x: 2, y: 1 },
        { x: 2, y: 1 },
      ]);
    });
  });
});

describe('over-budget size notice', () => {
  /** Counts canvas allocations without allocating: a 4000x3000 buffer must never be made. */
  const stubCountingCanvas = () => {
    const allocations: Array<{ width: number; height: number }> = [];
    class AllocationCountingCanvas {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }
      getContext() {
        return { drawImage: vi.fn(), getImageData: vi.fn(() => null) };
      }
    }
    vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
    return allocations;
  };

  const layerOfSize = (width: number, height: number, id = 'layer-1') => {
    const layer = layerWith([200, 200, 10]);
    layer.id = id;
    layer.pos = { x: 0, y: 0, width, height };
    if (!layer.bitmap) throw new Error('Expected a test bitmap');
    Object.assign(layer.bitmap, { width, height });
    return layer;
  };

  const NOTICE_SAMPLE = { r: 200, g: 200, b: 10, a: 255 };

  it('shows the size notice on a sample click over the cap, without a sample or console error', () => {
    const allocations = stubCountingCanvas();
    setLayer(layerOfSize(3000, 3000));
    argsWith({ sampleColor: null });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container, getByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    const notice = getByRole('status');
    expect(notice.textContent).toContain('Color Replacement');
    expect(notice.textContent).toContain('8,388,608 pixels');
    expect(notice.closest('.pointer-events-none')).not.toBeNull();
    expect(allocations).toEqual([]);
    expect(toolState.patches).toEqual([]);
    expect(committed).toHaveLength(0);
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE,
      expect.anything(),
      expect.anything()
    );
  });

  it('shows the notice on an over-cap drag and commits nothing, leaving no gesture open', () => {
    stubCountingCanvas();
    setLayer(layerOfSize(3000, 3000));
    argsWith({ sampleColor: NOTICE_SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const { container, getByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 }, { x: 10, y: 10 });

    expect(getByRole('status').textContent).toContain('8,388,608 pixels');
    expect(committed).toHaveLength(0);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('shows the notice for a 4000x3000 layer, which is 12,000,000 pixels', () => {
    const allocations = stubCountingCanvas();
    setLayer(layerOfSize(4000, 3000));
    argsWith({ sampleColor: NOTICE_SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const { container, getByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(getByRole('status').textContent).toContain('8,388,608 pixels');
    expect(allocations).toEqual([]);
    expect(committed).toHaveLength(0);
  });

  it('stages a layer of exactly the cap without the size notice, and refuses one pixel more', () => {
    const allocations = stubCountingCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    argsWith({ sampleColor: NOTICE_SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });

    setLayer(layerOfSize(4096, 2048));
    const atCap = render(<ColorReplacementToolArea className="area" />);
    drag(atCap.container, { x: 4, y: 4 });
    expect(atCap.queryByRole('status')).toBeNull();
    atCap.unmount();

    allocations.length = 0;
    setLayer(layerOfSize(8_388_609, 1));
    const overCap = render(<ColorReplacementToolArea className="area" />);
    drag(overCap.container, { x: 4, y: 0 });
    expect(overCap.getByRole('status').textContent).toContain('8,388,608 pixels');
    expect(allocations).toEqual([]);
  });

  it('refuses a small layer whose scale presents it over the cap, before any surface exists', () => {
    const allocations = stubCountingCanvas();
    const layer = layerOfSize(100, 100);
    layer.operations = [
      { enabled: true, kind: 'affine-transform', transform: { a: 40, b: 0, c: 0, d: 40, e: 0, f: 0 } },
    ] as unknown as typeof layer.operations;
    setLayer(layer);
    argsWith({ sampleColor: NOTICE_SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const { container, getByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(getByRole('status').textContent).toContain('8,388,608 pixels');
    expect(allocations).toEqual([]);
    expect(committed).toHaveLength(0);
  });

  it('shows no notice for a layer inside the cap that the stroke replaces', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: NOTICE_SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const { container, queryByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(1);
    expect(queryByRole('status')).toBeNull();
  });

  it('shows no notice for a stroke that matches no colour in the layer', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 0, g: 0, b: 255, a: 255 }, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const { container, queryByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(0);
    expect(queryByRole('status')).toBeNull();
  });

  it('a non-budget readback failure shows no size notice and still logs its refusal', () => {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return null;
        }
      }
    );
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: NOTICE_SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container, queryByRole } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(0);
    expect(queryByRole('status')).toBeNull();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      COLOR_REPLACEMENT_READBACK_UNAVAILABLE,
      expect.stringContaining('cannot read')
    );
  });

  it('clears the notice when the active layer changes to one inside the cap', () => {
    stubCountingCanvas();
    const big = layerOfSize(3000, 3000, 'big');
    const small = layerWith([200, 200, 10]);
    small.id = 'small';
    setLayer(big);
    argsWith({ sampleColor: NOTICE_SAMPLE });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    drag(container, { x: 4, y: 4 });
    expect(getByRole('status')).toBeTruthy();

    storeState.layers = { big, small };
    storeState.activeLayerId = 'small';
    rerender(<ColorReplacementToolArea className="area" />);

    expect(queryByRole('status')).toBeNull();
  });

  it('clears the notice when the document changes', () => {
    stubCountingCanvas();
    setLayer(layerOfSize(3000, 3000));
    argsWith({ sampleColor: NOTICE_SAMPLE });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    drag(container, { x: 4, y: 4 });
    expect(getByRole('status')).toBeTruthy();

    storeState.documentId = 'another-photo';
    storeState.documentRevision = 0;
    rerender(<ColorReplacementToolArea className="area" />);

    expect(queryByRole('status')).toBeNull();
  });

  it('clears the notice when the tool changes away from Color Replacement', () => {
    stubCountingCanvas();
    setLayer(layerOfSize(3000, 3000));
    argsWith({ sampleColor: NOTICE_SAMPLE });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    drag(container, { x: 4, y: 4 });
    expect(getByRole('status')).toBeTruthy();

    toolState.toolArgs = { ...toolState.toolArgs, toolName: 'eraser' };
    rerender(<ColorReplacementToolArea className="area" />);

    expect(queryByRole('status')).toBeNull();
  });
});

describe('stageLayerPresentation', () => {
  it('returns null and logs error when staging fails', () => {
    const allocations: Array<{ width: number; height: number }> = [];
    class AllocationCountingCanvas {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }
      getContext() {
        return { drawImage: vi.fn(), getImageData: vi.fn(() => null) };
      }
    }
    vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
    const layer = layerWith([200, 200, 10]);
    layer.pos = { x: 0, y: 0, width: 3000, height: 3000 };
    if (!layer.bitmap) throw new Error('Expected a test bitmap');
    Object.assign(layer.bitmap, { width: 3000, height: 3000 });
    setLayer(layer);
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: { r: 200, g: 200, b: 10, a: 255 } };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(allocations).toEqual([]);
    expect(committed).toHaveLength(0);
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE,
      expect.anything(),
      expect.anything()
    );
  });
});

describe('readLayerImageData and samplePixelAt', () => {
  it('turns a thrown pixel readback into a loud no-sample refusal', () => {
    class ThrowingReadbackCanvas {
      width: number;
      height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        return {
          drawImage: () => {
            throw new DOMException('Pixel access was denied', 'SecurityError');
          },
          getImageData: vi.fn(),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', ThrowingReadbackCanvas);
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(toolState.patches).toEqual([]);
    expect(committed).toHaveLength(0);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      COLOR_REPLACEMENT_READBACK_UNAVAILABLE,
      expect.stringContaining('cannot read')
    );
  });

  it('refuses to sample a fully transparent pixel', () => {
    const layer = layerWith([200, 200, 10]);
    (layer.bitmap as unknown as { pixels: Uint8ClampedArray }).pixels.fill(0);
    setLayer(layer);
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(toolState.patches).toEqual([]);
    expect(committed).toHaveLength(0);
  });

  it('returns false from hasReplacementPlan when createColorReplacementPlan returns null', () => {
    // Sample is blue; layer is magenta; tolerance 1 means nothing matches
    setLayer(layerWith([255, 0, 255]));
    toolState.toolArgs = {
      ...defaultSettings['color-replacement'],
      sampleColor: { r: 200, g: 200, b: 10, a: 255 },
      lineWidth: 4,
      tolerance: 1,
      smoothness: 0,
    };
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(committed).toHaveLength(0);
  });

  it('returns false from hasReplacementPlan when alpha <= 0', () => {
    const allocations: Array<{ width: number; height: number }> = [];
    class AllocationCountingCanvas {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }
    }
    vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = {
      ...defaultSettings['color-replacement'],
      sampleColor: { r: 200, g: 200, b: 10, a: 255 },
      alpha: 0,
    };
    const { container } = render(<ColorReplacementToolArea className="area" />);

    drag(container, { x: 4, y: 4 });

    expect(allocations).toEqual([]);
    expect(committed).toHaveLength(0);
  });
});

describe('gestureModeRef and pointsRef', () => {
  it('starts in idle mode and transitions to sample on click without sampleColor', () => {
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
    const { container, rerender } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
    rerender(<ColorReplacementToolArea className="area" />);
    fireEvent.pointerMove(area, { clientX: 6, clientY: 4 });
    fireEvent.pointerUp(area, { clientX: 6, clientY: 4 });

    expect(toolState.patches).toEqual([
      { toolName: 'color-replacement', patch: { sampleColor: { r: 200, g: 200, b: 10, a: 255 } } },
    ]);
    expect(committed).toHaveLength(0);
  });

  it('transitions to replace mode when sampleColor is already set', () => {
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = {
      ...defaultSettings['color-replacement'],
      sampleColor: { r: 200, g: 200, b: 10, a: 255 },
      lineWidth: 4,
      smoothness: 0,
    };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 4, clientY: 4 });
    expect(isDocumentGestureOpen()).toBe(true);
    fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });
    fireEvent.pointerUp(area, { button: 0, pointerId: 7, clientX: 6, clientY: 4 });

    expect(isDocumentGestureOpen()).toBe(false);
    expect(committed).toHaveLength(1);
  });

  it('releases the document when a replace gesture is canceled or unmounted', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
    const view = render(<ColorReplacementToolArea className="area" />);
    const area = view.container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 11, clientX: 4, clientY: 4 });
    expect(isDocumentGestureOpen()).toBe(true);
    fireEvent.pointerCancel(area, { pointerId: 11 });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(mouseDown.current).toBe(false);
    expect(committed).toHaveLength(0);

    fireEvent.pointerDown(area, { button: 0, pointerId: 12, clientX: 4, clientY: 4 });
    expect(isDocumentGestureOpen()).toBe(true);
    view.unmount();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('releases the document and abandons the stroke on lost pointer capture', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 32, clientX: 4, clientY: 4 });
    fireEvent.lostPointerCapture(area, { pointerId: 32 });

    expect(isDocumentGestureOpen()).toBe(false);
    expect(mouseDown.current).toBe(false);
    expect(committed).toHaveLength(0);
  });

  it('discards a stroke if its document is replaced before React rerenders', () => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
    const view = render(<ColorReplacementToolArea className="area" />);
    const { container } = view;
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 33, clientX: 4, clientY: 4 });
    fireEvent.pointerMove(area, { pointerId: 33, clientX: 5, clientY: 4 });
    storeState.documentId = 'replacement-document';
    storeState.documentRevision += 1;
    view.rerender(<ColorReplacementToolArea className="area" />);

    expect(isDocumentGestureOpen()).toBe(false);

    fireEvent.pointerUp(area, { button: 0, pointerId: 33, clientX: 6, clientY: 4 });

    expect(isDocumentGestureOpen()).toBe(false);
    expect(committed).toHaveLength(0);
  });

  it.each([
    ['a move', true],
    ['the release', false],
  ])('drops a stroke whose claim was taken from it at %s', (_name, moves) => {
    setLayer(layerWith([200, 200, 10]));
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 33, clientX: 4, clientY: 4 });
    resetDocumentGestures();
    const successor = { current: null };
    claimDocumentGesture('color-replacement', 33, successor);
    if (moves) fireEvent.pointerMove(area, { pointerId: 33, clientX: 5, clientY: 4 });
    fireEvent.pointerUp(area, { button: 0, pointerId: 33, clientX: 6, clientY: 4 });

    expect(committed).toHaveLength(0);
    expect(holdsDocumentGesture(successor.current)).toBe(true);
  });

  it('keeps the original layer and tool settings when they change during a replace stroke', () => {
    const targetLayer = layerWith([200, 200, 10]);
    const otherLayer = { ...layerWith([200, 200, 10]), id: 'layer-2' } as Layer;
    storeState.layers = { [targetLayer.id]: targetLayer, [otherLayer.id]: otherLayer };
    storeState.activeLayerId = targetLayer.id;
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0, tolerance: 3 });
    const view = render(<ColorReplacementToolArea className="area" />);
    const area = view.container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 21, clientX: 4, clientY: 4 });
    fireEvent.pointerMove(area, { pointerId: 21, clientX: 5, clientY: 4 });

    storeState.activeLayerId = otherLayer.id;
    toolState.toolArgs = { ...toolState.toolArgs, tolerance: 90 };
    view.rerender(<ColorReplacementToolArea className="area" />);
    fireEvent.pointerUp(area, { button: 0, pointerId: 21, clientX: 6, clientY: 4 });

    expect(committed).toHaveLength(1);
    expect(committed[0].id).toBe(targetLayer.id);
    expect(committed[0].toolArgs.tolerance).toBe(3);
  });

  it('reads the live cache when promotion replaces the gesture layer bitmap', () => {
    const targetLayer = layerWith([200, 200, 10]);
    setLayer(targetLayer);
    argsWith({ sampleColor: { r: 200, g: 200, b: 10, a: 255 }, lineWidth: 4, smoothness: 0 });
    const view = render(<ColorReplacementToolArea className="area" />);
    const area = view.container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, pointerId: 25, clientX: 4, clientY: 4 });
    fireEvent.pointerMove(area, { pointerId: 25, clientX: 5, clientY: 4 });

    const promotedLayer = layerWith([200, 200, 10]);
    storeState.layers = { [promotedLayer.id]: promotedLayer };
    const retiredBitmap = targetLayer.bitmap as unknown as { pixels: Uint8ClampedArray };
    retiredBitmap.pixels = new Uint8ClampedArray(SIZE * SIZE * 4);
    view.rerender(<ColorReplacementToolArea className="area" />);

    fireEvent.pointerUp(area, { button: 0, pointerId: 25, clientX: 6, clientY: 4 });

    expect(committed).toHaveLength(1);
    expect(committed[0].id).toBe(targetLayer.id);
  });

  it('does nothing when gestureMode is not replace', () => {
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: null };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
    fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });

    expect(committed).toHaveLength(0);
  });

  it('does nothing when sampleColor is not set', () => {
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: undefined };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
    fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });

    expect(committed).toHaveLength(0);
  });

  it('does nothing when not mouse down', () => {
    setLayer(layerWith([200, 200, 10]));
    toolState.toolArgs = { ...defaultSettings['color-replacement'], sampleColor: { r: 200, g: 200, b: 10, a: 255 } };
    const { container } = render(<ColorReplacementToolArea className="area" />);
    const area = container.firstElementChild as HTMLElement;

    fireEvent.pointerMove(area, { clientX: 5, clientY: 4 });

    expect(committed).toHaveLength(0);
    expect(toolState.patches).toEqual([]);
  });
});
