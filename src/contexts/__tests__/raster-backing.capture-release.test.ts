/**
 * What capturing a dense backing makes for itself, it gives back: the temporary surface used to read a bitmap, and the
 * private copy of the original grid when the capture then fails. An original the caller handed over stays its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { captureRasterBacking } from '../raster-backing.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installTrackedCanvas();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const surface = (width: number, height: number) => new OffscreenCanvas(width, height) as unknown as TrackedCanvas;
const as = (canvas: TrackedCanvas) => canvas as unknown as OffscreenCanvas;
const refuseRead = (canvas: TrackedCanvas) => {
  canvas.ctx.getImageData = () => {
    throw new Error('read refused');
  };
};

describe('captureRasterBacking, the surfaces it makes', () => {
  it('gives back the surface it made to read a bitmap, and keeps the private copy', () => {
    const original = surface(8, 8);
    const logical = { width: 4, height: 4 } as unknown as ImageBitmap;
    vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementation(function (this: TrackedCanvas) {
      const data = new Uint8ClampedArray(this.width * this.height * 4);
      return { drawImage: vi.fn(), getImageData: () => ({ data, width: this.width, height: this.height }) } as never;
    });
    const mark = made.length;

    const backing = captureRasterBacking(as(original), logical, { width: 4, height: 4 })!;

    const [copy, reader] = made.slice(mark);
    expect(backing.canvas).toBe(as(copy!));
    expect([zeroings(copy!), zeroings(reader!), zeroings(original)]).toEqual(['0w/0h', '1w/1h', '0w/0h']);
    expect([backing.scaleX, backing.scaleY]).toEqual([2, 2]);
  });

  it('gives the private copy back when the logical raster cannot be read', () => {
    const original = surface(8, 8);
    const logical = surface(4, 4);
    refuseRead(logical);
    const mark = made.length;

    expect(() => captureRasterBacking(as(original), as(logical), { width: 4, height: 4 })).toThrow('read refused');

    expect(made.slice(mark).map(zeroings)).toEqual(['1w/1h']);
    expect(zeroings(original)).toBe('0w/0h');
  });

  it('leaves an owned original with its owner when the read is refused', () => {
    const original = surface(8, 8);
    const logical = surface(4, 4);
    refuseRead(logical);
    const mark = made.length;

    expect(() => captureRasterBacking(as(original), as(logical), { width: 4, height: 4 }, undefined, true)).toThrow(
      'read refused'
    );

    expect(made.slice(mark)).toHaveLength(0);
    expect(zeroings(original)).toBe('0w/0h');
  });
});
