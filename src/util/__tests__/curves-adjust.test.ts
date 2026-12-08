import { describe, expect, it } from 'vitest';

import {
  IDENTITY_CURVES,
  MAX_CURVE_KNOTS,
  applyCurvesLuts,
  buildCurvesLuts,
  isIdentityCurves,
  normalizeChannelKnots,
  normalizeCurvesAdjustment,
  type CurvesAdjustment,
} from '../curves-adjust.ts';
import type { CurveKnot } from '../pchip-curve.ts';

const withRgb = (rgb: CurveKnot[]): CurvesAdjustment => ({ ...IDENTITY_CURVES, rgb });
const pixels = (...rgba: number[]) => new Uint8ClampedArray(rgba);

describe('buildCurvesLuts', () => {
  it('is the exact identity for untouched curves', () => {
    const { red, green, blue } = buildCurvesLuts(IDENTITY_CURVES);
    for (let value = 0; value < 256; value++) {
      expect(red[value]).toBe(value);
      expect(green[value]).toBe(value);
      expect(blue[value]).toBe(value);
    }
    expect(isIdentityCurves(IDENTITY_CURVES)).toBe(true);
  });

  it('keeps black and white fixed under an S curve and raises contrast', () => {
    const lut = buildCurvesLuts(
      withRgb([
        [0, 0],
        [0.25, 0.18],
        [0.75, 0.82],
        [1, 1],
      ])
    ).red;
    expect(lut[0]).toBe(0);
    expect(lut[255]).toBe(255);
    expect(lut[64]).toBeLessThan(64);
    expect(lut[191]).toBeGreaterThan(191);
  });

  it('is non-decreasing for the steep stress knots at 8 bits', () => {
    const lut = buildCurvesLuts(
      withRgb([
        [0, 0],
        [0.48, 0.1],
        [0.52, 0.9],
        [1, 1],
      ])
    ).green;
    for (let value = 0; value < 255; value++) expect(lut[value + 1]!).toBeGreaterThanOrEqual(lut[value]!);
  });

  it('a channel curve changes only that channel', () => {
    const luts = buildCurvesLuts({
      ...IDENTITY_CURVES,
      red: [
        [0, 0],
        [0.5, 0.7],
        [1, 1],
      ],
    });
    expect(luts.red[128]).toBeGreaterThan(160);
    for (let value = 0; value < 256; value++) {
      expect(luts.green[value]).toBe(value);
      expect(luts.blue[value]).toBe(value);
    }
    expect(
      isIdentityCurves({
        ...IDENTITY_CURVES,
        red: [
          [0, 0],
          [0.5, 0.7],
          [1, 1],
        ],
      })
    ).toBe(false);
  });

  it('runs the composite curve before the channel curve (stated, unverified assumption)', () => {
    // Composite maps 100/255 to about 50/255; red then maps about 50/255 to about 73/255.
    const composite: CurveKnot[] = [
      [0, 0],
      [100 / 255, 50 / 255],
      [1, 1],
    ];
    const red: CurveKnot[] = [
      [0, 0],
      [50 / 255, 73 / 255],
      [1, 1],
    ];
    const lut = buildCurvesLuts({ ...IDENTITY_CURVES, rgb: composite, red }).red;
    expect(Math.abs(lut[100]! - 73)).toBeLessThanOrEqual(1);
  });
});

describe('normalizeCurvesAdjustment', () => {
  it('turns missing, malformed or non-array channels into the identity', () => {
    expect(isIdentityCurves(normalizeCurvesAdjustment(undefined))).toBe(true);
    expect(isIdentityCurves(normalizeCurvesAdjustment(null))).toBe(true);
    expect(isIdentityCurves(normalizeCurvesAdjustment({ rgb: 'x', red: [[0, 'a']], green: {}, blue: [[1]] }))).toBe(
      true
    );
  });

  it('bounds the number of knots so corrupt replay data cannot grow the bake', () => {
    const many: CurveKnot[] = Array.from({ length: 500 }, (_, i) => [i / 499, i / 499]);
    expect(normalizeChannelKnots(many).length).toBeLessThanOrEqual(MAX_CURVE_KNOTS);
  });

  it('survives non-finite and out-of-range knots', () => {
    const lut = buildCurvesLuts({
      ...IDENTITY_CURVES,
      rgb: [
        [Number.NaN, 0.5],
        [-4, 2],
        [3, -1],
        [0.5, Number.POSITIVE_INFINITY],
      ],
    }).red;
    for (const value of lut) expect(value).toBeGreaterThanOrEqual(0);
    expect(lut.length).toBe(256);
  });
});

describe('applyCurvesLuts', () => {
  const brighten = buildCurvesLuts(
    withRgb([
      [0, 0],
      [0.5, 0.75],
      [1, 1],
    ])
  );

  it('maps colour channels and leaves alpha alone', () => {
    const data = pixels(0, 128, 255, 77, 64, 64, 64, 0);
    applyCurvesLuts(data, brighten, null);
    expect(data[0]).toBe(0);
    expect(data[2]).toBe(255);
    expect(data[3]).toBe(77);
    expect(data[7]).toBe(0);
    expect(data[1]).toBeGreaterThan(128);
  });

  it('applies only to covered pixels and blends partial coverage', () => {
    const data = pixels(128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255);
    applyCurvesLuts(data, brighten, new Uint8Array([255, 0, 128]));
    const full = data[0]!;
    expect(full).toBeGreaterThan(128);
    expect([...data.subarray(4, 8)]).toEqual([128, 128, 128, 255]);
    expect(data[8]).toBeGreaterThan(128);
    expect(data[8]).toBeLessThan(full);
  });

  it('does nothing to an empty buffer and ignores a trailing partial pixel', () => {
    expect(() => applyCurvesLuts(pixels(), brighten, null)).not.toThrow();
    const data = pixels(128, 128, 128, 255, 9, 9, 9);
    applyCurvesLuts(data, brighten, null);
    expect([...data.subarray(4)]).toEqual([9, 9, 9]);
  });
});
