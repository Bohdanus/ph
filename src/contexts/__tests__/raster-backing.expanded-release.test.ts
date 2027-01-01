/**
 * A restore that has made the grown canvas and then refuses (the processor output cannot be read, or an Eraser
 * coverage does not fit) gives that canvas back: the caller never receives it, and the backing stays its own.
 * The real Eraser never grows a layer; a growing Smudge reaches this without a coverage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { captureRasterBacking, restoreRasterBacking } from '../raster-backing.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installTrackedCanvas();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const surface = (width: number, height: number, alpha = 255) => {
  const canvas = new OffscreenCanvas(width, height) as unknown as TrackedCanvas;
  for (let index = 0; index < width * height; index++) canvas.ctx.pixels.set([40, 90, 140, alpha], index * 4);
  return canvas;
};

/** A 4 x 4 layer on a 2x backing, and a processor result 2 columns wider whose position moved 2 to the left. */
function grown() {
  const original = surface(8, 8);
  const logical = surface(4, 4);
  const backing = captureRasterBacking(original as unknown as OffscreenCanvas, logical as unknown as OffscreenCanvas, {
    width: 4,
    height: 4,
  })!;
  return { backing, processed: surface(6, 4, 200), bounds: { x: 10, y: 10 }, patch: { x: 8 } };
}

describe('restoreRasterBacking, when it has made the grown canvas and then refuses', () => {
  it('gives the grown canvas back when the processed raster cannot be read', () => {
    const { backing, processed, bounds, patch } = grown();
    processed.ctx.getImageData = () => {
      throw new Error('read refused');
    };
    const mark = made.length;

    expect(() =>
      restoreRasterBacking(backing, processed as unknown as OffscreenCanvas, { ...bounds, width: 4, height: 4 }, patch)
    ).toThrowError('read refused');

    const fresh = made.slice(mark);
    expect(fresh).toHaveLength(1);
    expect(zeroings(fresh[0]!)).toBe('1w/1h');
  });

  it('gives the grown canvas back when returned coverage pixels disagree with the declared size', () => {
    const { backing, processed, bounds } = grown();
    const coverage = surface(6, 4);
    const read = coverage.ctx.getImageData.bind(coverage.ctx);
    coverage.ctx.getImageData = () => read(0, 0, 5, 4);
    const mark = made.length;

    expect(() =>
      restoreRasterBacking(
        backing,
        processed as unknown as OffscreenCanvas,
        { ...bounds, width: 4, height: 4 },
        undefined,
        coverage as unknown as OffscreenCanvas
      )
    ).toThrowError('Invalid eraser coverage placement');

    const fresh = made.slice(mark);
    expect(fresh).toHaveLength(1);
    expect(zeroings(fresh[0]!)).toBe('1w/1h');
    expect(zeroings(backing.canvas as unknown as TrackedCanvas)).toBe('0w/0h');
  });
});

describe('restoreRasterBacking coverage preflight', () => {
  it.each([
    { width: 5, height: 4, offset: false, error: 'Invalid eraser coverage placement' },
    { width: 6, height: 3, offset: false, error: 'Invalid eraser coverage placement' },
    { width: 6, height: 4, offset: true, error: 'Invalid eraser coverage placement' },
    { width: 0, height: 4, offset: false, error: 'Raster backing exceeds the pixel budget' },
  ])('refuses $width by $height coverage with offset=$offset before touching any canvas', (input) => {
    const { backing, processed, bounds, patch } = grown();
    const coverage = surface(Math.max(1, input.width), input.height);
    if (!input.width) coverage.width = 0;
    const mark = made.length;
    const counts = made.map(({ events }) => events.length);

    expect(() =>
      restoreRasterBacking(
        backing,
        processed as unknown as OffscreenCanvas,
        { ...bounds, width: 4, height: 4 },
        input.offset ? patch : undefined,
        coverage as unknown as OffscreenCanvas
      )
    ).toThrowError(input.error);

    expect(made).toHaveLength(mark);
    expect(made.map(({ events }) => events.length)).toEqual(counts);
  });

  it('keeps a valid expanded backing and applies partial coverage to the exact physical cells', () => {
    const { backing, processed, bounds } = grown();
    const coverage = surface(6, 4);
    coverage.ctx.pixels[2 * 4 + 3] = 128;
    const mark = made.length;

    const result = restoreRasterBacking(
      backing,
      processed as unknown as OffscreenCanvas,
      { ...bounds, width: 4, height: 4 },
      undefined,
      coverage as unknown as OffscreenCanvas
    ) as unknown as TrackedCanvas;

    expect(made.slice(mark)).toEqual([result]);
    expect([result.width, result.height]).toEqual([12, 8]);
    const pixel = (x: number, y: number) => {
      const start = (y * result.width + x) * 4;
      return Array.from(result.ctx.pixels.slice(start, start + 4));
    };
    expect(pixel(4, 0)).toEqual([40, 90, 140, 128]);
    expect(pixel(5, 0)).toEqual([40, 90, 140, 128]);
    expect(pixel(4, 1)).toEqual([40, 90, 140, 128]);
    expect(pixel(5, 1)).toEqual([40, 90, 140, 128]);
    expect(pixel(3, 0)).toEqual([40, 90, 140, 255]);
    expect(pixel(6, 0)).toEqual([40, 90, 140, 255]);
    expect(Array.from((backing.canvas as unknown as TrackedCanvas).ctx.pixels.slice(0, 4))).toEqual([40, 90, 140, 255]);
    expect(zeroings(result)).toBe('0w/0h');
    expect(zeroings(backing.canvas as unknown as TrackedCanvas)).toBe('0w/0h');
  });
});
