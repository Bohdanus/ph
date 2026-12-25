/**
 * OPEN DEFECT, landed as `it.fails` tripwires (flip each to `it` when the defect is fixed). These fail the in-tree
 * assertion at the reviewed commit, which is what makes `it.fails` pass; if one starts failing as a test, the defect
 * was fixed and the marker should be removed.
 *
 * The defect: a drag that is finite and has a finite squared length, but whose endpoints lie so far from the raster
 * that a pixel's offset times the drag overflows (here 1e168 against a drag of 1e154), makes the projection
 * `px * dx + py * dy` evaluate to -Infinity + Infinity = NaN. Linear, Angle, Reflected and Diamond all pass that NaN
 * through the clamp and `sampleStop`, and `blendPixel` turns the NaN channels into 0, so every pixel is written as
 * opaque black at full opacity. Radial is not affected (its square root overflows to Infinity and clamps to 1).
 * Linear had the same arithmetic before the Angle, Reflected and Diamond types existed, so the defect is not new, but
 * the three new shapes inherit it. It is only reachable from a hand-built or corrupted args record, not from a
 * pointer gesture.
 *
 * Expected after a fix: either the layer is left alone or every pixel stays on the red-to-blue ramp. The assertion
 * accepts both policies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gradient, type GradientType } from '../gradient.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';

class BytesCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    return {
      drawImage: (source: { data?: Uint8ClampedArray }) => {
        if (source.data) this.data.set(source.data);
      },
      getImageData: () => ({ data: new Uint8ClampedArray(this.data), width: this.width, height: this.height }),
      putImageData: (image: { data: Uint8ClampedArray }) => this.data.set(image.data),
    };
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', BytesCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SOURCE = [10, 20, 30, 255] as const;

/** The pixels a 3 x 1 raster holds after the drag, as [r, g, b, a] groups. */
const paint = (type: GradientType) => {
  const source = new Uint8ClampedArray(3 * 4);
  for (let pixel = 0; pixel < 3; pixel++) source.set(SOURCE, pixel * 4);
  const bitmap = { width: 3, height: 1, data: source } as unknown as BitmapSource;
  const [canvas] = gradient({ bitmap, size: { width: 3, height: 1 } })({
    toolName: 'gradient',
    type,
    from: { x: 1e168, y: -1e168 },
    to: { x: 1e168 + 0.9e154, y: -1e168 + 0.9e154 },
    colorA: '#ff0000',
    colorB: '#0000ff',
    alpha: 1,
  }) as unknown as BytesCanvas[];
  return Array.from({ length: 3 }, (_, pixel) => Array.from(canvas!.data.subarray(pixel * 4, pixel * 4 + 4)));
};

/** Untouched, or a colour of the red-to-blue ramp: red and blue add up to 255 and there is no green. */
const isUntouchedOrOnTheRamp = (pixel: number[]) =>
  pixel.join() === SOURCE.join() || (pixel[0]! + pixel[2]! === 255 && pixel[1] === 0 && pixel[3] === 255);

describe('a finite drag so far from the raster that the projection overflows', () => {
  it('Radial clamps to the second colour, as the control that is not affected', () => {
    for (const pixel of paint('radial')) expect(pixel).toEqual([0, 0, 255, 255]);
  });

  it.fails.each(['linear', 'angle', 'reflected', 'diamond'] as const)(
    '%s leaves the layer alone or keeps every pixel on the ramp (it paints opaque black)',
    (type) => {
      for (const pixel of paint(type)) expect(isUntouchedOrOnTheRamp(pixel), JSON.stringify(pixel)).toBe(true);
    }
  );
});
