/**
 * Open defect, pinned so that fixing it flips this file: `restoreRasterBacking` makes the grown canvas (`expanded`)
 * before it reads the processor output and before it checks an Eraser coverage against it. When either read, or the
 * coverage check, refuses, the canvas is held by nobody: the caller never receives it and no step gives it back.
 *
 * The real Eraser never grows a layer, so only a processor that returns a bigger raster with a position patch reaches
 * this on the Eraser path; a growing Smudge reaches it without a coverage. Both are refused after the allocation.
 *
 * `it.fails` passes while the defect is there. When the canvas is given back on a refusal the assertions hold,
 * `it.fails` turns red, and the markers should be removed.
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
  it.fails('gives the grown canvas back when the processed raster cannot be read', () => {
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

  it.fails('gives the grown canvas back when an Eraser coverage does not fit the grown result', () => {
    const { backing, processed, bounds, patch } = grown();
    const coverage = surface(4, 4);
    const mark = made.length;

    expect(() =>
      restoreRasterBacking(
        backing,
        processed as unknown as OffscreenCanvas,
        { ...bounds, width: 4, height: 4 },
        patch,
        coverage as unknown as OffscreenCanvas
      )
    ).toThrowError(/Invalid eraser coverage placement/);

    const fresh = made.slice(mark);
    expect(fresh).toHaveLength(1);
    expect(zeroings(fresh[0]!)).toBe('1w/1h');
  });
});
