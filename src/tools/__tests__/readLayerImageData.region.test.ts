// Goes in: src/tools/__tests__/readLayerImageData.region.test.ts (new file under src/, no registration needed).
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readLayerImageData } from '../colorReplacement.ts';

/**
 * `readLayerImageData` reads a whole layer, or one rectangle of it for the Red Eye preflight. A rectangle must come
 * from a draw at the WHOLE layer's size (so a pixel keeps the bytes a whole read gives it), onto a canvas, and
 * through a read, of just the rectangle's size. The whole-layer read, which Color Replacement uses, must not change.
 */

type Call = unknown[];
let canvases: Array<[number, number]> = [];
let draws: Call[] = [];
let reads: Call[] = [];
let smoothing: Array<[unknown, unknown]> = [];

class RecordingCanvas {
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    canvases.push([width, height]);
  }

  getContext() {
    const context = {
      imageSmoothingEnabled: false as unknown,
      imageSmoothingQuality: 'low' as unknown,
      drawImage: (...args: Call) => {
        smoothing.push([context.imageSmoothingEnabled, context.imageSmoothingQuality]);
        draws.push(args);
      },
      getImageData: (...args: Call) => {
        reads.push(args);
        return { width: args[2], height: args[3], data: new Uint8ClampedArray(0) } as unknown as ImageData;
      },
    };
    return context;
  }
}

const bitmap = { width: 2000, height: 1000 } as unknown as ImageBitmap;

afterEach(() => {
  vi.unstubAllGlobals();
  canvases = [];
  draws = [];
  reads = [];
  smoothing = [];
});

describe('readLayerImageData', () => {
  it('reads the whole layer by default: a canvas of its size, drawn at the origin, read in full', () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);

    const image = readLayerImageData(bitmap, { width: 2000, height: 1000 });

    expect(image).toMatchObject({ width: 2000, height: 1000 });
    expect(canvases).toEqual([[2000, 1000]]);
    expect(draws).toEqual([[bitmap, 0, 0, 2000, 1000]]);
    expect(reads).toEqual([[0, 0, 2000, 1000]]);
    // Offsets are exactly +0: a negated zero would differ for anything that compares draw arguments.
    expect(Object.is(draws[0]![1], 0) && Object.is(draws[0]![2], 0)).toBe(true);
    expect(smoothing).toEqual([[true, 'high']]);
  });

  it('keeps a fractional layer size as given, as the whole-layer read always has', () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);

    readLayerImageData(bitmap, { width: 10.5, height: 7.25 });

    expect(canvases).toEqual([[10.5, 7.25]]);
    expect(draws).toEqual([[bitmap, 0, 0, 10.5, 7.25]]);
    expect(reads).toEqual([[0, 0, 10.5, 7.25]]);
  });

  it('reads one rectangle: a canvas and a read of its size, from a draw at the whole layer scale shifted to it', () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);

    const image = readLayerImageData(bitmap, { width: 2000, height: 1000 }, { x: 582, y: 382, width: 37, height: 41 });

    expect(image).toMatchObject({ width: 37, height: 41 });
    expect(canvases).toEqual([[37, 41]]);
    expect(draws).toEqual([[bitmap, -582, -382, 2000, 1000]]);
    expect(reads).toEqual([[0, 0, 37, 41]]);
    expect(smoothing).toEqual([[true, 'high']]);
  });

  it('shifts by exactly zero for a rectangle that starts at the layer origin', () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);

    readLayerImageData(bitmap, { width: 2000, height: 1000 }, { x: 0, y: 0, width: 5, height: 5 });
    readLayerImageData(bitmap, { width: 2000, height: 1000 }, { x: 0, y: 9, width: 5, height: 5 });
    readLayerImageData(bitmap, { width: 2000, height: 1000 }, { x: 9, y: 0, width: 5, height: 5 });

    expect(draws.map((call) => [Object.is(call[1], 0), Object.is(call[2], 0)])).toEqual([
      [true, true],
      [true, false],
      [false, true],
    ]);
    expect(draws.map((call) => [call[1], call[2]])).toEqual([
      [0, 0],
      [0, -9],
      [-9, 0],
    ]);
  });

  it('answers null for a layer with no pixels, however small the rectangle, and for a canvas that cannot read', () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    expect(readLayerImageData(bitmap, { width: 0, height: 10 }, { x: 0, y: 0, width: 1, height: 1 })).toBeNull();
    expect(readLayerImageData(bitmap, { width: 10, height: -1 })).toBeNull();
    expect(canvases).toEqual([]);

    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return null;
        }
      }
    );
    expect(readLayerImageData(bitmap, { width: 10, height: 10 }, { x: 1, y: 1, width: 3, height: 3 })).toBeNull();

    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return {
            drawImage: () => {
              throw new DOMException('denied', 'SecurityError');
            },
            getImageData: () => ({}),
          };
        }
      }
    );
    expect(readLayerImageData(bitmap, { width: 10, height: 10 }, { x: 1, y: 1, width: 3, height: 3 })).toBeNull();
  });
});
