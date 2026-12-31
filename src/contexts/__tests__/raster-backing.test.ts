import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BitmapSource } from '../general-types.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';
import type { ToolProcessorDefinition } from '../../tools/toolProcessors.ts';
import type { ToolArgs } from '../tool-types.ts';
import { captureRasterBacking, restoreRasterBacking } from '../raster-backing.ts';

class PixelCanvas {
  static made = 0;
  reads = 0;
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    PixelCanvas.made += 1;
  }
  getContext() {
    const canvas = this;
    return {
      fillRect() {
        canvas.data.fill(255);
      },
      drawImage(source: PixelCanvas, x: number, y: number) {
        for (let row = 0; row < source.height; row++) {
          const start = row * source.width * 4;
          canvas.data.set(source.data.subarray(start, start + source.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
      getImageData(x: number, y: number, width: number, height: number) {
        canvas.reads += 1;
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
  pixel(x: number, y: number, red: number) {
    this.data.set([red, 0, 0, 255], (y * this.width + x) * 4);
    return this;
  }
}
const bitmap = (canvas: PixelCanvas) => canvas as unknown as BitmapSource;
const red = (canvas: PixelCanvas) => Array.from(canvas.data).filter((_, i) => i % 4 === 0);
beforeEach(() => vi.stubGlobal('OffscreenCanvas', PixelCanvas));
afterEach(() => vi.unstubAllGlobals());

describe('raster backing preservation', () => {
  it('keeps unchanged backing pixels and does not mutate the source', () => {
    const original = new PixelCanvas(4, 2);
    for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) original.pixel(x, y, 10 + y * 4 + x);
    const logical = new PixelCanvas(2, 1).pixel(0, 0, 12).pixel(1, 0, 14);
    const output = new PixelCanvas(2, 1).pixel(0, 0, 99).pixel(1, 0, 14);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const result = restoreRasterBacking(backing, bitmap(output), {
      x: 0,
      y: 0,
      width: 2,
      height: 1,
    }) as unknown as PixelCanvas;
    expect(red(result)).toEqual([99, 99, 12, 13, 99, 99, 16, 17]);
    expect(red(original)).toEqual([10, 11, 12, 13, 14, 15, 16, 17]);
  });

  it('preserves the original grid when a processor grows on the left', () => {
    const original = new PixelCanvas(4, 1);
    for (let x = 0; x < 4; x++) original.pixel(x, 0, 10 + x);
    const logical = new PixelCanvas(2, 1).pixel(0, 0, 10).pixel(1, 0, 12);
    const output = new PixelCanvas(3, 1).pixel(0, 0, 80).pixel(1, 0, 10).pixel(2, 0, 12);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const result = restoreRasterBacking(
      backing,
      bitmap(output),
      { x: 5, y: 0, width: 2, height: 1 },
      { x: 4, width: 3 }
    ) as unknown as PixelCanvas;
    expect(red(result)).toEqual([80, 80, 10, 11, 12, 13]);
  });

  it('anchors fractional backing cells when growing on the left', () => {
    const original = new PixelCanvas(5, 1);
    for (let x = 0; x < 5; x++) original.pixel(x, 0, 10 + x);
    const logical = new PixelCanvas(3, 1).pixel(0, 0, 10).pixel(1, 0, 12).pixel(2, 0, 14);
    const output = new PixelCanvas(4, 1).pixel(0, 0, 80).pixel(1, 0, 10).pixel(2, 0, 99).pixel(3, 0, 14);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 3, height: 1 });
    const result = restoreRasterBacking(
      backing,
      bitmap(output),
      { x: 5, y: 0, width: 3, height: 1 },
      { x: 4, width: 4 }
    ) as unknown as PixelCanvas;
    expect(red(result)).toEqual([80, 80, 10, 11, 99, 13, 14]);
  });

  it('keeps every physical pixel when the logical result is unchanged', () => {
    const original = new PixelCanvas(3, 2).pixel(2, 1, 77);
    const logical = new PixelCanvas(2, 1).pixel(0, 0, 5);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const result = restoreRasterBacking(backing, bitmap(logical), {
      x: 0,
      y: 0,
      width: 2,
      height: 1,
    }) as unknown as PixelCanvas;
    expect(red(result)).toEqual(red(original));
  });

  it('applies eraser coverage even when the sampled logical pixel was already transparent', () => {
    const original = new PixelCanvas(4, 1).pixel(1, 0, 40).pixel(2, 0, 60).pixel(3, 0, 80);
    const logical = new PixelCanvas(2, 1).pixel(1, 0, 60);
    const output = new PixelCanvas(2, 1).pixel(1, 0, 60);
    const coverage = new PixelCanvas(2, 1).pixel(0, 0, 255).pixel(1, 0, 255);
    coverage.data[3] = 0;
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const result = restoreRasterBacking(
      backing,
      bitmap(output),
      { x: 0, y: 0, width: 2, height: 1 },
      undefined,
      bitmap(coverage)
    ) as unknown as PixelCanvas;
    expect(Array.from(result.data)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 60, 0, 0, 255, 80, 0, 0, 255]);
    expect(original.data[7]).toBe(255);
  });

  it('dispatches the same eraser settings to an opaque coverage surface', () => {
    const original = new PixelCanvas(4, 1).pixel(1, 0, 40).pixel(2, 0, 60).pixel(3, 0, 80);
    const logical = new PixelCanvas(2, 1).pixel(1, 0, 60);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const coverage = new PixelCanvas(2, 1).pixel(0, 0, 255).pixel(1, 0, 255);
    coverage.data[3] = 128;
    const args = { toolName: 'eraser', flow: 50, selection: { points: [] } } as unknown as ToolArgs;
    const apply = vi.fn(() => [bitmap(coverage)]);
    const create = vi.fn((params: { bitmap: PixelCanvas }) => {
      expect(Array.from(params.bitmap.data)).toEqual(Array(8).fill(255));
      return apply;
    });
    const processor = { imageProcessor: create } as unknown as ToolProcessorDefinition;
    const result = restoreToolRasterBacking(
      backing,
      bitmap(logical),
      { x: 0, y: 0, width: 2, height: 1 },
      undefined,
      processor,
      args,
      { width: 2, height: 1 }
    ) as unknown as PixelCanvas;
    expect(apply).toHaveBeenCalledWith(args);
    expect(result.data[7]).toBe(128);
    expect(result.data[11]).toBe(255);
    expect(result.data[15]).toBe(255);
  });

  it('rejects an unstaged backing with a smaller axis', () => {
    expect(() =>
      captureRasterBacking(bitmap(new PixelCanvas(6, 1)), bitmap(new PixelCanvas(3, 2)), { width: 3, height: 2 })
    ).toThrow('cover the logical pixel grid');
  });

  it('rejects excessive backing allocations and invalid placement', () => {
    const original = new PixelCanvas(4, 2);
    const logical = new PixelCanvas(2, 1);
    expect(() => captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 }, 7)).toThrow('budget');
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    expect(() => restoreRasterBacking(backing, bitmap(logical), { x: 0, y: 0, width: 2, height: 1 }, { x: 1 })).toThrow(
      'placement'
    );
  });
});

describe('a Background stroke on a finer backing', () => {
  const eraserPaintCase = (weightByte: number) => {
    // Two backing cells per logical pixel, each its own shade, so lost detail would show.
    const original = new PixelCanvas(4, 1);
    for (let x = 0; x < 4; x++) original.pixel(x, 0, 40 * (x + 1));
    const logical = new PixelCanvas(2, 1).pixel(0, 0, 60).pixel(1, 0, 140);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const processed = new PixelCanvas(2, 1);
    const apply = vi.fn((params: { bitmap: PixelCanvas }) => () => {
      const coverage = new PixelCanvas(2, 1).pixel(0, 0, 255).pixel(1, 0, 255);
      coverage.data[3] = 255 - weightByte;
      expect(params.bitmap.data.every((value) => value === 255)).toBe(true);
      return [bitmap(coverage)];
    });
    const args = { toolName: 'eraser', backgroundPaint: '#000000' } as unknown as ToolArgs;
    const result = restoreToolRasterBacking(
      backing,
      bitmap(processed),
      { x: 0, y: 0, width: 2, height: 1 },
      undefined,
      { imageProcessor: apply } as unknown as ToolProcessorDefinition,
      args,
      { width: 2, height: 1 }
    ) as unknown as PixelCanvas;

    return { result, apply };
  };

  it('paints the colour over each backing cell of a covered pixel and asks for coverage without it', () => {
    const { result, apply } = eraserPaintCase(255);

    expect(red(result)).toEqual([0, 0, 120, 160]);
    expect(Array.from(result.data).filter((_, index) => index % 4 === 3)).toEqual([255, 255, 255, 255]);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('leaves a transparent cell it gives no weight exactly as it was', () => {
    // Logical pixel 0 is painted, pixel 1 is not; pixel 1's cells are see-through with a colour of their own.
    const original = new PixelCanvas(4, 1).pixel(0, 0, 40).pixel(1, 0, 80).pixel(2, 0, 120).pixel(3, 0, 160);
    original.data[11] = 0;
    original.data[15] = 0;
    const logical = new PixelCanvas(2, 1).pixel(0, 0, 60).pixel(1, 0, 140);
    logical.data[7] = 0;
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), { width: 2, height: 1 });
    const apply = () => () => {
      const coverage = new PixelCanvas(2, 1).pixel(0, 0, 255).pixel(1, 0, 255);
      coverage.data[3] = 0;
      return [bitmap(coverage)];
    };
    const processed = new PixelCanvas(2, 1).pixel(1, 0, 7);
    const result = restoreToolRasterBacking(
      backing,
      bitmap(processed),
      { x: 0, y: 0, width: 2, height: 1 },
      undefined,
      { imageProcessor: apply } as unknown as ToolProcessorDefinition,
      { toolName: 'eraser', backgroundPaint: '#000000' } as unknown as ToolArgs,
      { width: 2, height: 1 }
    ) as unknown as PixelCanvas;

    expect(red(result).slice(2)).toEqual([120, 160]);
  });

  it('mixes by the coverage and keeps the difference between neighbouring cells', () => {
    const { result } = eraserPaintCase(128);

    expect(red(result)).toEqual([20, 40, 120, 160]);
  });
});

/** PEWORK-2066: an eraser restore never used a byte of the processed raster it read in full. */
describe('what a restore reads', () => {
  const size = { width: 2, height: 1 };
  const setup = () => {
    const original = new PixelCanvas(4, 2);
    for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) original.pixel(x, y, 10 + y * 4 + x);
    const logical = new PixelCanvas(2, 1).pixel(0, 0, 12).pixel(1, 0, 14);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size);
    const coverage = new PixelCanvas(2, 1).pixel(0, 0, 255).pixel(1, 0, 255);
    coverage.data[3] = 100;
    return { original, backing, coverage };
  };
  const bounds = { x: 0, y: 0, ...size };
  const paint = [1, 2, 3] as const;

  it.each([
    ['erasing', undefined],
    ['painting a Background', paint],
  ])('reads the coverage once and the processed canvas not at all when %s', (_name, eraserPaint) => {
    const { backing, coverage } = setup();
    const processed = new PixelCanvas(2, 1).pixel(0, 0, 99).pixel(1, 0, 14);
    PixelCanvas.made = 0;

    restoreRasterBacking(backing, bitmap(processed), bounds, undefined, bitmap(coverage), eraserPaint);

    expect([processed.reads, coverage.reads]).toEqual([0, 1]);
    expect(PixelCanvas.made).toBe(0);
  });

  it('makes no surface to read a processed bitmap an eraser restore does not look at', () => {
    const { backing, coverage } = setup();
    PixelCanvas.made = 0;

    restoreRasterBacking(backing, { ...size } as unknown as BitmapSource, bounds, undefined, bitmap(coverage));

    expect(coverage.reads).toBe(1);
    expect(PixelCanvas.made).toBe(0);
  });

  it('still reads the processed pixels where there is no coverage', () => {
    const { backing } = setup();
    const processed = new PixelCanvas(2, 1).pixel(0, 0, 99).pixel(1, 0, 14);

    const result = restoreRasterBacking(backing, bitmap(processed), bounds) as unknown as PixelCanvas;

    expect(processed.reads).toBe(1);
    expect(red(result)).toEqual([99, 99, 12, 13, 99, 99, 16, 17]);
  });
});
