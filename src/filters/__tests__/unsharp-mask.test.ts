import { describe, expect, it } from 'vitest';

import { unsharpMaskRgba8 } from '../unsharp-mask.ts';

const opaqueGray = (values: readonly number[]): Uint8ClampedArray =>
  Uint8ClampedArray.from(values.flatMap((value) => [value, value, value, 255]));

const channel = (data: Uint8ClampedArray, index: number): number[] =>
  Array.from({ length: data.length / 4 }, (_, pixel) => data[pixel * 4 + index]);

const edge = () => opaqueGray([128, 128, 128, 160, 128, 128, 128]);

describe('unsharpMaskRgba8 golden vectors', () => {
  it.each([
    [100, 0, [128, 126, 120, 179, 120, 126, 128]],
    [100, 5, [128, 128, 120, 179, 120, 128, 128]],
    [250, 0, [128, 123, 108, 208, 108, 123, 128]],
  ] as const)('matches the card vector at amount %d and threshold %d', (amount, threshold, expected) => {
    const result = unsharpMaskRgba8(edge(), 7, 1, 1, amount, threshold);
    for (let c = 0; c < 3; c++) expect(channel(result, c)).toEqual(expected);
  });

  it('applies the threshold when the channel difference equals it', () => {
    const atEquality = unsharpMaskRgba8(edge(), 7, 1, 1, 100, 2);
    const aboveEquality = unsharpMaskRgba8(edge(), 7, 1, 1, 100, 3);
    expect(channel(atEquality, 0)).toEqual([128, 126, 120, 179, 120, 126, 128]);
    expect(channel(aboveEquality, 0)).toEqual([128, 128, 120, 179, 120, 128, 128]);
  });

  it('rounds adjustment halves upward before applying either sign', () => {
    const result = unsharpMaskRgba8(edge(), 7, 1, 1, 50, 0);
    expect(channel(result, 0)).toEqual([128, 127, 124, 170, 124, 127, 128]);
  });

  it('clamps both darker and brighter sharpening to the channel range', () => {
    const src = opaqueGray([0, 0, 0, 255, 0, 0, 0]);
    const result = unsharpMaskRgba8(src, 7, 1, 1, 500, 0);
    expect(channel(result, 0)).toEqual([0, 0, 0, 255, 0, 0, 0]);
  });

  it('leaves a constant image unchanged', () => {
    const src = opaqueGray([37, 37, 37, 37, 37]);
    expect(Array.from(unsharpMaskRgba8(src, 5, 1, 2.5, 500, 0))).toEqual(Array.from(src));
  });

  it('accepts the supported radius, amount, and threshold endpoints', () => {
    const src = opaqueGray([37]);
    expect(Array.from(unsharpMaskRgba8(src, 1, 1, 0.1, 1, 0))).toEqual(Array.from(src));
    expect(Array.from(unsharpMaskRgba8(src, 1, 1, 64, 500, 255))).toEqual(Array.from(src));
  });
});

describe('unsharpMaskRgba8 contract', () => {
  it('preserves every alpha byte and never mutates the source', () => {
    const src = Uint8ClampedArray.from([10, 240, 40, 0, 80, 120, 160, 1, 220, 30, 200, 127, 255, 0, 90, 255]);
    const before = Array.from(src);
    const out = unsharpMaskRgba8(src, 2, 2, 1.7, 175, 0);
    expect(out).not.toBe(src);
    expect(channel(out, 3)).toEqual(channel(src, 3));
    expect(Array.from(src)).toEqual(before);
  });

  it.each([0, 0.09, 64.01, Number.NaN, Number.POSITIVE_INFINITY])('rejects radius %s', (radius) => {
    expect(() => unsharpMaskRgba8(new Uint8ClampedArray(4), 1, 1, radius, 100, 0)).toThrow(RangeError);
  });

  it.each([0, 501, Number.NaN, Number.POSITIVE_INFINITY])('rejects amount %s', (amount) => {
    expect(() => unsharpMaskRgba8(new Uint8ClampedArray(4), 1, 1, 1, amount, 0)).toThrow(RangeError);
  });

  it.each([-1, 256, Number.NaN, Number.POSITIVE_INFINITY])('rejects threshold %s', (threshold) => {
    expect(() => unsharpMaskRgba8(new Uint8ClampedArray(4), 1, 1, 1, 100, threshold)).toThrow(RangeError);
  });

  it('rejects an invalid image buffer', () => {
    expect(() => unsharpMaskRgba8(new Uint8ClampedArray(5), 1, 1, 1, 100, 0)).toThrow(RangeError);
  });
});
