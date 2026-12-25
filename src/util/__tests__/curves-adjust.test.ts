import { describe, expect, it } from 'vitest';

import {
  IDENTITY_CURVES,
  MAX_CURVE_KNOTS,
  applyCurvesLuts,
  buildCurvesLuts,
  isIdentityCurves,
  limitKnots,
  normalizeChannelKnots,
  normalizeCurvesAdjustment,
  type CurvesAdjustment,
} from '../curves-adjust.ts';
import { normalizeCurveKnots, type CurveKnot } from '../pchip-curve.ts';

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

  it('rounds to the nearest 8-bit level in both stages rather than truncating or lifting', () => {
    const line = (top: number): CurveKnot[] => [
      [0, 0],
      [1, top],
    ];
    const viaComposite = (top: number) => buildCurvesLuts({ ...IDENTITY_CURVES, rgb: line(top) }).red;
    const viaChannel = (top: number) => buildCurvesLuts({ ...IDENTITY_CURVES, red: line(top) }).red;

    for (const table of [viaComposite, viaChannel]) {
      // y = 0.9 x: 0.9, 1.8, 2.7 round to 1, 2, 3 (truncation would give 0, 1, 2).
      expect([table(0.9)[1], table(0.9)[2], table(0.9)[3]]).toEqual([1, 2, 3]);
      // y = 0.4 x: 0.4 rounds to 0 (a ceiling would give 1).
      expect(table(0.4)[1]).toBe(0);
    }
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

  it('bounds the number of knots but keeps both ends, so thinning cannot flatten the curve', () => {
    const many: CurveKnot[] = Array.from({ length: 500 }, (_, i) => [i / 499, i / 499]);

    const thinned = normalizeChannelKnots(many);

    expect(thinned.length).toBe(MAX_CURVE_KNOTS);
    expect(thinned[0]).toEqual([0, 0]);
    expect(thinned[thinned.length - 1]).toEqual([1, 1]);
    // Thinned from 500 collinear points it is still the identity, not a curve that stops at x = 0.03.
    const { red } = buildCurvesLuts({ ...IDENTITY_CURVES, rgb: many });
    for (let value = 0; value < 256; value++) expect(Math.abs(red[value]! - value)).toBeLessThanOrEqual(1);
  });

  it('limitKnots leaves a short list alone and copies it', () => {
    const short: CurveKnot[] = [
      [0, 0],
      [0.5, 0.6],
      [1, 1],
    ];
    const result = limitKnots(short);
    expect(result).toEqual(short);
    expect(result).not.toBe(short);
    expect(result[1]).not.toBe(short[1]);
  });

  it('limitKnots picks distinct, ordered knots including both ends for any oversize input', () => {
    for (const length of [MAX_CURVE_KNOTS + 1, 17, 31, 100, 1000]) {
      const knots: CurveKnot[] = Array.from({ length }, (_, i) => [i / (length - 1), ((i * 7) % 11) / 10]);
      const result = limitKnots(knots);
      expect(result).toHaveLength(MAX_CURVE_KNOTS);
      expect(result[0]).toEqual(knots[0]);
      expect(result[result.length - 1]).toEqual(knots[length - 1]);
      for (let i = 1; i < result.length; i++) expect(result[i]![0]).toBeGreaterThan(result[i - 1]![0]);
    }
  });

  it('limitKnots keeps both ends for a cap of 2 and refuses a cap that is not an integer of at least 2', () => {
    const knots: CurveKnot[] = Array.from({ length: 9 }, (_, i) => [i / 8, i / 8]);
    expect(limitKnots(knots, 2)).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(limitKnots(knots, 3)).toEqual([
      [0, 0],
      [0.5, 0.5],
      [1, 1],
    ]);
    // A short list is still refused a bad cap: the check does not depend on how many knots arrive.
    for (const cap of [1, 0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => limitKnots(knots, cap), `cap ${cap} on a long list`).toThrow(RangeError);
      expect(() => limitKnots([[0, 0]], cap), `cap ${cap} on a short list`).toThrow(RangeError);
    }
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

describe('property checks over seeded random curves', () => {
  const random = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  };

  it('always bakes finite 8-bit tables, whatever knots arrive', () => {
    const next = random(11);
    let badTables = 0;
    let badValues = 0;
    for (let run = 0; run < 300; run++) {
      const count = Math.floor(next() * 30);
      const knots = Array.from({ length: count }, (): CurveKnot => [next() * 3 - 1, next() * 3 - 1]);
      const { red, green, blue } = buildCurvesLuts({ rgb: knots, red: knots, green: [], blue: knots.slice(2) });
      for (const lut of [red, green, blue]) {
        if (lut.length !== 256) badTables++;
        for (const value of lut) if (!Number.isInteger(value) || value < 0 || value > 255) badValues++;
      }
    }
    // One assertion per property: hundreds of thousands of expect() calls would time out under load.
    expect({ badTables, badValues }).toEqual({ badTables: 0, badValues: 0 });
  });

  it('never makes a rising set of knots fall, and keeps the end knots at their value', () => {
    const next = random(23);
    let falls = 0;
    let movedEnds = 0;
    for (let run = 0; run < 300; run++) {
      const count = 2 + Math.floor(next() * 12);
      const xs = Array.from({ length: count }, () => next()).sort((a, b) => a - b);
      const ys = Array.from({ length: count }, () => next()).sort((a, b) => a - b);
      const knots: CurveKnot[] = xs.map((x, i) => [x, ys[i]!]);
      const { green } = buildCurvesLuts({ ...IDENTITY_CURVES, rgb: [[0, 0], ...knots, [1, 1]] });
      for (let value = 0; value < 255; value++) if (green[value + 1]! < green[value]!) falls++;
      if (green[0] !== 0 || green[255] !== 255) movedEnds++;
    }
    expect({ falls, movedEnds }).toEqual({ falls: 0, movedEnds: 0 });
  });

  it('is deterministic: the same curves give byte-identical tables', () => {
    const next = random(5);
    const knots = Array.from({ length: 9 }, (): CurveKnot => [next(), next()]);
    const a = buildCurvesLuts({ ...IDENTITY_CURVES, rgb: knots, blue: knots });
    const b = buildCurvesLuts({ ...IDENTITY_CURVES, rgb: knots, blue: knots });
    expect([...a.red]).toEqual([...b.red]);
    expect([...a.blue]).toEqual([...b.blue]);
  });
});

describe('compatibility with the knot handling that first landed on main', () => {
  /** What main did before this fix-up: normalise, then cut the list at 16 from the high end. */
  const landed = (knots: ReadonlyArray<CurveKnot>): CurveKnot[] => normalizeCurveKnots(knots).slice(0, MAX_CURVE_KNOTS);

  const random = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  };

  it('is identical for every list the app can store: up to 16 knots after normalisation', () => {
    const next = random(41);
    let compared = 0;
    let different = 0;
    for (let run = 0; run < 3000; run++) {
      const count = Math.floor(next() * 20);
      const knots = Array.from({ length: count }, (): CurveKnot => [next() * 1.4 - 0.2, next() * 1.4 - 0.2]);
      if (normalizeCurveKnots(knots).length > MAX_CURVE_KNOTS) continue;
      compared++;
      if (JSON.stringify(normalizeChannelKnots(knots)) !== JSON.stringify(landed(knots))) different++;
    }
    // One assertion: thousands of expect() calls would time out under load.
    expect(compared).toBeGreaterThan(1000);
    expect(different).toBe(0);
  });

  it('differs only past the limit, where main dropped the (1, 1) end knot and this keeps it', () => {
    const many: CurveKnot[] = Array.from({ length: 24 }, (_, i) => [i / 23, i / 23]);
    expect(landed(many).at(-1)![0]).toBeLessThan(1);
    expect(normalizeChannelKnots(many).at(-1)).toEqual([1, 1]);
  });
});
