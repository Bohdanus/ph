import { describe, expect, it } from 'vitest';

import { highPassRgba8 } from '../high-pass.ts';

const opaqueGray = (values: readonly number[]): Uint8ClampedArray =>
  Uint8ClampedArray.from(values.flatMap((value) => [value, value, value, 255]));

const channel = (data: Uint8ClampedArray, index: number): number[] =>
  Array.from({ length: data.length / 4 }, (_, pixel) => data[pixel * 4 + index]);

describe('highPassRgba8 golden vectors', () => {
  it('matches the card vector', () => {
    const src = opaqueGray([128, 128, 128, 160, 128, 128, 128]);
    const result = highPassRgba8(src, 7, 1, 1);
    for (let c = 0; c < 3; c++) expect(channel(result, c)).toEqual([128, 126, 120, 147, 120, 126, 128]);
  });

  it('maps a constant image to 128 grey', () => {
    const src = Uint8ClampedArray.from([10, 90, 240, 0, 10, 90, 240, 1, 10, 90, 240, 127, 10, 90, 240, 255]);
    const result = highPassRgba8(src, 2, 2, 3);
    expect(channel(result, 0)).toEqual([128, 128, 128, 128]);
    expect(channel(result, 1)).toEqual([128, 128, 128, 128]);
    expect(channel(result, 2)).toEqual([128, 128, 128, 128]);
    expect(channel(result, 3)).toEqual([0, 1, 127, 255]);
  });

  it('clamps both ends of the output range', () => {
    const mostlyWhite = Array.from({ length: 33 }, () => 255);
    const mostlyBlack = Array.from({ length: 33 }, () => 0);
    mostlyWhite[16] = 0;
    mostlyBlack[16] = 255;
    expect(channel(highPassRgba8(opaqueGray(mostlyWhite), 33, 1, 64), 0)[16]).toBe(0);
    expect(channel(highPassRgba8(opaqueGray(mostlyBlack), 33, 1, 64), 0)[16]).toBe(255);
  });
});

describe('highPassRgba8 contract', () => {
  it('preserves every alpha byte and never mutates the source', () => {
    const src = Uint8ClampedArray.from([10, 240, 40, 0, 80, 120, 160, 1, 220, 30, 200, 127, 255, 0, 90, 255]);
    const before = Array.from(src);
    const out = highPassRgba8(src, 2, 2, 1.7);
    expect(out).not.toBe(src);
    expect(channel(out, 3)).toEqual(channel(src, 3));
    expect(Array.from(src)).toEqual(before);
  });

  it.each([0, 0.09, 64.01, Number.NaN, Number.POSITIVE_INFINITY])('rejects radius %s', (radius) => {
    expect(() => highPassRgba8(new Uint8ClampedArray(4), 1, 1, radius)).toThrow(RangeError);
  });

  it('accepts both supported radius endpoints', () => {
    const src = opaqueGray([20]);
    expect(Array.from(highPassRgba8(src, 1, 1, 0.1))).toEqual([128, 128, 128, 255]);
    expect(Array.from(highPassRgba8(src, 1, 1, 64))).toEqual([128, 128, 128, 255]);
  });

  it('rejects an invalid image buffer', () => {
    expect(() => highPassRgba8(new Uint8ClampedArray(5), 1, 1, 1)).toThrow(RangeError);
  });
});
