import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { RED_EYE_READBACK_UNAVAILABLE, RedEyeToolArea } from '../RedEyeToolArea.tsx';

const storeState = vi.hoisted((): { layers: LayersRecord; activeLayerId: string | null } => ({
  layers: {},
  activeLayerId: null,
}));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted((): unknown[] => []);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      getCurrentState() {
        return this;
      },
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 5000, height: 4000 },
      documentFrame: null,
      get layers() {
        return storeState.layers;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool: (update: unknown) => updates.push(update) }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerUpValid: () => true,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const makeLargeLayer = (): Layer => ({
  id: 'large',
  name: 'Large',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { width: 5000, height: 4000 } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 5000, height: 4000 },
  presentationBounds: null,
  operations: [],
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  storeState.layers = {};
  storeState.activeLayerId = null;
  toolState.toolArgs = {};
  updates.length = 0;
});

describe('RedEyeToolArea', () => {
  it('refuses an over-budget presentation before staging or reading the raster', () => {
    const allocations: Array<{ width: number; height: number }> = [];
    class AllocationCountingCanvas {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }

      getContext() {
        return null;
      }
    }
    vi.stubGlobal('OffscreenCanvas', AllocationCountingCanvas);
    storeState.layers = { large: makeLargeLayer() };
    storeState.activeLayerId = 'large';
    toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50 };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<RedEyeToolArea className="area" />);

    fireEvent.pointerDown(container.firstElementChild as HTMLElement, {
      button: 0,
      clientX: 1,
      clientY: 1,
    });

    expect(allocations).toEqual([]);
    expect(updates).toHaveLength(0);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      RED_EYE_READBACK_UNAVAILABLE,
      expect.any(String),
      expect.objectContaining({ message: expect.stringMatching(/pixel staging budget/) })
    );
  });

  it('turns a thrown pixel readback into a loud no-correction refusal', () => {
    class ThrowingReadbackCanvas {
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
    const largeLayer = makeLargeLayer();
    const smallLayer = {
      ...largeLayer,
      bitmap: { width: 8, height: 8 } as ImageBitmap,
      pos: { x: 0, y: 0, width: 8, height: 8 },
    };
    storeState.layers = { large: smallLayer };
    storeState.activeLayerId = 'large';
    toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50 };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<RedEyeToolArea className="area" />);

    fireEvent.pointerDown(container.firstElementChild as HTMLElement, {
      button: 0,
      clientX: 1,
      clientY: 1,
    });

    expect(updates).toHaveLength(0);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      RED_EYE_READBACK_UNAVAILABLE,
      expect.stringContaining('cannot be read')
    );
  });

  it('corrects a clicked red region on the cached transformed presentation in local coordinates', () => {
    const pixels = new Uint8ClampedArray(9 * 8 * 4);
    pixels.set([240, 24, 18, 255], (4 * 9 + 4) * 4);
    const readbacks: Uint8ClampedArray[] = [];
    let offset: [number, number] = [0, 0];
    const drawImage = vi.fn((_source: unknown, dx: number, dy: number) => void (offset = [dx, dy]));
    class PixelReadbackCanvas {
      readonly width: number;
      readonly height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        return {
          drawImage,
          getImageData: vi.fn(() => {
            const data = new Uint8ClampedArray(this.width * this.height * 4);
            for (let row = 0; row < this.height; row++) {
              const start = ((row - offset[1]) * 9 - offset[0]) * 4;
              data.set(pixels.subarray(start, start + this.width * 4), row * this.width * 4);
            }
            readbacks.push(data);
            return { width: this.width, height: this.height, data } as ImageData;
          }),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', PixelReadbackCanvas as unknown as typeof OffscreenCanvas);
    const cachedRaster = { width: 9, height: 8, pixels: new Uint8ClampedArray(pixels) } as unknown as OffscreenCanvas;
    const layer: Layer = {
      ...makeLargeLayer(),
      bitmap: { width: 4.25, height: 4 } as ImageBitmap,
      tmpCanvas: cachedRaster,
      pos: { x: 10, y: 20, width: 4.25, height: 4 },
      presentationBounds: { x: 10, y: 20, width: 8.5, height: 8 },
      operations: [
        {
          id: 'scale',
          kind: 'affine-transform',
          transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
          enabled: true,
        },
      ],
    };
    storeState.layers = { large: layer };
    storeState.activeLayerId = 'large';
    toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null };
    const { container } = render(<RedEyeToolArea className="area" />);

    fireEvent.pointerDown(container.firstElementChild as HTMLElement, {
      button: 0,
      clientX: 14,
      clientY: 24,
    });

    expect(drawImage).toHaveBeenCalledWith(cachedRaster, -2, -2, 9, 8);
    expect(readbacks).toHaveLength(1);
    expect([...readbacks[0]!.slice((2 * 5 + 2) * 4, (2 * 5 + 2) * 4 + 4)]).toEqual([12, 12, 9, 255]);
    expect(updates).toEqual([
      { toolArgs: { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: { x: 4, y: 4 }, algorithm: 2 } },
    ]);
  });

  // The raster of this layer covers document x 100..<108.5 and y 100..<108: 9 x 8 pixels from (100, 100).
  it.each([
    ['left of it', 99.5, 104, false],
    ['above it', 104, 99.5, false],
    ['on its right edge', 109, 104, false],
    ['on its bottom edge', 104, 108, false],
    ['far from it', 1, 1, false],
    ['on its first pixel', 100, 100, true],
    ['just inside its fractional right edge', 108.75, 107.75, true],
  ])('stages a transformed raster only for a press that can reach it: %s', (_name, clientX, clientY, reaches) => {
    const allocations: Array<[number, number]> = [];
    class CountingCanvas {
      constructor(width: number, height: number) {
        allocations.push([width, height]);
      }

      getContext() {
        return null;
      }
    }
    vi.stubGlobal('OffscreenCanvas', CountingCanvas);
    const layer: Layer = {
      ...makeLargeLayer(),
      bitmap: { width: 4, height: 4 } as ImageBitmap,
      pos: { x: 100, y: 100, width: 4.25, height: 4 },
      presentationBounds: null,
      operations: [
        { id: 'scale', kind: 'affine-transform', transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }, enabled: true },
      ],
    };
    storeState.layers = { large: layer };
    storeState.activeLayerId = 'large';
    toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50 };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<RedEyeToolArea className="area" />);

    fireEvent.pointerDown(container.firstElementChild as HTMLElement, { button: 0, clientX, clientY });

    expect(allocations.length > 0).toBe(reaches);
    // The stub cannot draw, so a press that does stage says so; one that cannot reach the raster is silent.
    expect(consoleErrorSpy.mock.calls.length > 0).toBe(reaches);
    expect(updates).toHaveLength(0);
  });

  it.each([
    ['drawn at its own size', { width: 2000, height: 1000 }, []],
    // Staging first redraws a resampled source at the layer's size, so the partial read is still 1:1.
    ['resampled', { width: 1460, height: 730 }, [[2000, 1000]]],
  ])('reads only the search square around the click of a layer %s', (_name, bitmapSize, staging) => {
    const allocations: Array<[number, number]> = [];
    const draws: unknown[][] = [];
    class RegionCanvas {
      readonly width: number;
      readonly height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        allocations.push([width, height]);
      }

      getContext() {
        const context: Record<string | symbol, unknown> = {
          drawImage: (...args: unknown[]) => void draws.push(args.slice(1)),
          getImageData: () => {
            const data = new Uint8ClampedArray(this.width * this.height * 4);
            // One red pixel three to the right of the click: found only when the search radius follows the layer's
            // size, not the small square's.
            const [dx, dy] = draws.at(-1) as [number, number];
            data.set([240, 24, 18, 255], ((400 + dy) * this.width + 603 + dx) * 4);
            return { width: this.width, height: this.height, data } as ImageData;
          },
        };
        // Staging also saves, transforms and restores; none of that matters here.
        return new Proxy(context, { get: (target, key) => target[key] ?? (() => undefined) });
      }
    }
    vi.stubGlobal('OffscreenCanvas', RegionCanvas as unknown as typeof OffscreenCanvas);
    storeState.layers = {
      large: {
        ...makeLargeLayer(),
        bitmap: bitmapSize as ImageBitmap,
        pos: { x: 0, y: 0, width: 2000, height: 1000 },
      },
    };
    storeState.activeLayerId = 'large';
    toolState.toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null };
    const { container } = render(<RedEyeToolArea className="area" />);

    fireEvent.pointerDown(container.firstElementChild as HTMLElement, { button: 0, clientX: 600, clientY: 400 });

    // radius = round(1000 * 0.0175) = 18, so the square is 37 pixels a side.
    expect(allocations).toEqual([...staging, [37, 37]]);
    expect(draws.at(-1)).toEqual([-582, -382, 2000, 1000]);
    expect(updates).toEqual([
      { toolArgs: { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: { x: 600, y: 400 }, algorithm: 2 } },
    ]);
  });
});
