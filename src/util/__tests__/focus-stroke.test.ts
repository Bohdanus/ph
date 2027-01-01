import { describe, expect, it } from 'vitest';

import {
  FOCUS_SPACING,
  blendThroughCoverage,
  blendThroughCoverageInPlace,
  blendThroughCoveragePremultiplied,
  blendThroughCoveragePremultipliedInPlace,
  focusStrokeCoverage,
  paddedCoverageBounds,
} from '../focus-stroke.ts';
import { BRUSH_SPACING_DEFAULT, tipAlphaAt } from '../brush-engine.ts';
import type { SelectionProcessorSnapshot } from '../selection.ts';

const rgba = (...bytes: number[]) => new Uint8ClampedArray(bytes);
const full = (n: number, v: number) => new Float32Array(n).fill(v);

describe('FOCUS_SPACING', () => {
  it('is the engine default spacing, in percent of the diameter', () => {
    expect(FOCUS_SPACING).toBe(25);
    expect(FOCUS_SPACING).toBe(BRUSH_SPACING_DEFAULT);
  });
});

describe('blendThroughCoverage', () => {
  const source = rgba(10, 20, 30, 255, 200, 100, 0, 128);
  const filtered = rgba(21, 40, 31, 255, 100, 200, 255, 0);

  it('strength 0 is the identity', () => {
    expect(blendThroughCoverage(source, filtered, full(2, 1), 0)).toEqual(source);
  });

  it('coverage 0 is the identity', () => {
    expect(blendThroughCoverage(source, filtered, full(2, 0), 100)).toEqual(source);
  });

  it('strength 100 with coverage 1 equals filtered', () => {
    expect(blendThroughCoverage(source, filtered, full(2, 1), 100)).toEqual(filtered);
  });

  it('rounds half-coverage with Math.round on every channel, alpha included', () => {
    // 10 + 11 * .5 = 15.5 -> 16 ; 20 + 20 * .5 = 30 ; 30 + .5 = 30.5 -> 31 ; alpha 255 stays.
    // Second pixel: 200 - 50 = 150 ; 100 + 50 = 150 ; 0 + 127.5 -> 128 ; 128 - 64 = 64.
    expect(Array.from(blendThroughCoverage(source, filtered, full(2, 0.5), 100))).toEqual([
      16, 30, 31, 255, 150, 150, 128, 64,
    ]);
  });

  it('weights by coverage times strength / 100', () => {
    // weight .5 * .5 = .25: 10 + 11 * .25 = 12.75 -> 13 ; 200 - 25 = 175.
    const out = blendThroughCoverage(source, filtered, full(2, 0.5), 50);
    expect(out[0]).toBe(13);
    expect(out[4]).toBe(175);
  });

  it('clamps strength to 0..100', () => {
    expect(blendThroughCoverage(source, filtered, full(2, 1), 250)).toEqual(filtered);
    expect(blendThroughCoverage(source, filtered, full(2, 1), -40)).toEqual(source);
    expect(blendThroughCoverage(source, filtered, full(2, 1), Number.NaN)).toEqual(source);
  });

  it('is idempotent from the same source', () => {
    const coverage = new Float32Array([0.3, 0.7]);
    expect(blendThroughCoverage(source, filtered, coverage, 60)).toEqual(
      blendThroughCoverage(source, filtered, coverage, 60)
    );
  });

  it('returns a new array and mutates no input', () => {
    const s = new Uint8ClampedArray(source);
    const f = new Uint8ClampedArray(filtered);
    const c = full(2, 0.5);
    const out = blendThroughCoverage(s, f, c, 100);
    expect(out).not.toBe(s);
    expect(s).toEqual(source);
    expect(f).toEqual(filtered);
    expect(Array.from(c)).toEqual([0.5, 0.5]);
    const identity = blendThroughCoverage(s, f, full(2, 1), 0);
    expect(identity).not.toBe(s);
    identity[0] = 99;
    expect(s).toEqual(source);
  });

  it('throws RangeError on a length mismatch', () => {
    expect(() => blendThroughCoverage(source, rgba(1, 2, 3, 4), full(2, 1), 100)).toThrow(RangeError);
    expect(() => blendThroughCoverage(source, filtered, full(3, 1), 100)).toThrow(RangeError);
  });
});

describe('focusStrokeCoverage', () => {
  const size = { width: 64, height: 32 };

  it('returns null for no points', () => {
    expect(focusStrokeCoverage(size, [], { size: 8, hardness: 100 })).toBeNull();
  });

  it('leaves no gap on a fast drag between two far-apart points', () => {
    const coverage = focusStrokeCoverage(
      size,
      [
        { x: 6, y: 16 },
        { x: 58, y: 16 },
      ],
      { size: 8, hardness: 100 }
    )!;
    expect(coverage).not.toBeNull();
    for (let x = 6; x <= 58; x++) expect(coverage[16 * size.width + x]).toBeGreaterThan(0);
  });

  it('takes the footprint radius from brush.size alone', () => {
    const at = (brushSize: number) => {
      const c = focusStrokeCoverage(size, [{ x: 32, y: 16 }], { size: brushSize, hardness: 100 })!;
      let max = 0;
      for (let x = 0; x < size.width; x++) if (c[16 * size.width + x] > 0) max = Math.max(max, Math.abs(x - 32));
      return max;
    };
    // half-open disc: the farthest covered pixel is strictly inside radius = size / 2.
    expect(at(10)).toBe(4);
    expect(at(20)).toBe(9);
    expect(at(20)).toBeGreaterThan(at(10));
  });

  it('is a hard edge at hardness 100 and a monotonic falloff below it', () => {
    const row = (hardness: number) => {
      const c = focusStrokeCoverage(size, [{ x: 32, y: 16 }], { size: 24, hardness })!;
      return Array.from({ length: 12 }, (_, d) => c[16 * size.width + 32 + d]);
    };
    expect(row(100).every((v) => v === 1 || v === 0)).toBe(true);
    const soft = row(0);
    for (let d = 1; d < soft.length; d++) expect(soft[d]).toBeLessThanOrEqual(soft[d - 1]);
    expect(soft[6]).toBeGreaterThan(0);
    expect(soft[6]).toBeLessThan(1);
    expect(soft[6]).toBe(Math.fround(tipAlphaAt(6, 12, 0)));
  });

  it('clips to the selection and returns null when it excludes the whole stroke', () => {
    const rect = (x: number, y: number, w: number, h: number) =>
      ({
        points: [
          [
            { x, y },
            { x: x + w, y },
            { x: x + w, y: y + h },
            { x, y: y + h },
          ],
        ],
        featherRadius: 0,
        antiAlias: false,
      }) as unknown as SelectionProcessorSnapshot;
    const brush = { size: 10, hardness: 100 };
    const points = [{ x: 8, y: 16 }];
    expect(focusStrokeCoverage(size, points, brush, rect(40, 0, 20, 32))).toBeNull();
    const inside = focusStrokeCoverage(size, points, brush, rect(0, 0, 8, 32))!;
    expect(inside[16 * size.width + 6]).toBe(1);
    expect(inside[16 * size.width + 10]).toBe(0);
  });
});

describe('blendThroughCoveragePremultiplied', () => {
  const blend = (source: number[], filtered: number[], coverage: number, strength = 100) =>
    Array.from(blendThroughCoveragePremultiplied(rgba(...source), rgba(...filtered), full(1, coverage), strength));
  const straight = (source: number[], filtered: number[], coverage: number, strength = 100) =>
    Array.from(blendThroughCoverage(rgba(...source), rgba(...filtered), full(1, coverage), strength));

  it('blends colour in premultiplied space and alpha straight: opaque red toward translucent blue at half weight', () => {
    // alpha 255 + (64 - 255) * .5 = 159.5 -> 160. Premultiplied (x255): red 65025 * .5 = 32512.5,
    // blue 255 * 64 * .5 = 8160. Un-premultiplied by the EXACT 159.5: red 203.84 -> 204,
    // blue 51.16 -> 51. The straight lerp reads (128, 0, 128), a purple that neither pixel contains.
    expect(blend([255, 0, 0, 255], [0, 0, 255, 64], 1, 50)).toEqual([204, 0, 51, 160]);
    expect(straight([255, 0, 0, 255], [0, 0, 255, 64], 1, 50)).toEqual([128, 0, 128, 160]);
  });

  it('does not darken an opaque edge that fades out: the halo case', () => {
    // Opaque red toward transparent BLACK: the colour stays red and only alpha falls. A straight lerp
    // drags the colour toward the transparent pixel's black and leaves a dark fringe.
    expect(blend([255, 0, 0, 255], [0, 0, 0, 0], 1, 50)).toEqual([255, 0, 0, 128]);
    expect(straight([255, 0, 0, 255], [0, 0, 0, 0], 1, 50)).toEqual([128, 0, 0, 128]);
  });

  it('spills the neighbour colour, not a dimmed copy, into a transparent pixel', () => {
    expect(blend([0, 0, 0, 0], [255, 0, 0, 64], 1, 50)).toEqual([255, 0, 0, 32]);
    expect(straight([0, 0, 0, 0], [255, 0, 0, 64], 1, 50)).toEqual([128, 0, 0, 32]);
  });

  it('lets a transparent source contribute no colour, however much hidden colour it stores', () => {
    expect(blend([10, 20, 30, 0], [200, 100, 50, 100], 1, 50)).toEqual([200, 100, 50, 50]);
    expect(blend([250, 0, 250, 0], [200, 100, 50, 100], 1, 50)).toEqual([200, 100, 50, 50]);
  });

  it('writes rgb 0 wherever the result alpha rounds to 0, dropping hidden colour', () => {
    expect(blend([10, 20, 30, 0], [40, 50, 60, 0], 1, 100)).toEqual([0, 0, 0, 0]);
    // alpha .25 rounds to 0, so the pixel is transparent and carries no colour.
    expect(blend([200, 0, 0, 0], [200, 0, 0, 1], 1, 25)).toEqual([0, 0, 0, 0]);
    // alpha .5 rounds half up to 1, so it keeps its (exactly un-premultiplied) colour.
    expect(blend([200, 0, 0, 0], [200, 0, 0, 1], 1, 50)).toEqual([200, 0, 0, 1]);
  });

  it('strength 100 with coverage 1 equals the filtered pixel, apart from hidden colour at alpha 0', () => {
    expect(blend([10, 20, 30, 255], [21, 40, 31, 255], 1)).toEqual([21, 40, 31, 255]);
    expect(blend([200, 100, 0, 128], [100, 200, 255, 64], 1)).toEqual([100, 200, 255, 64]);
    expect(blend([200, 100, 0, 128], [100, 200, 255, 0], 1)).toEqual([0, 0, 0, 0]);
  });

  it('reduces to the straight lerp, byte for byte, between two opaque pixels', () => {
    // Weights that are multiples of a quarter keep every term exactly representable, so this pins
    // that the premultiplied form is not a different rounding of the same opaque blend.
    const values = [0, 1, 2, 5, 10, 11, 127, 128, 200, 254, 255];
    for (const strength of [25, 50, 75, 100]) {
      for (const from of values) {
        for (const to of values) {
          expect(
            blend([from, to, from, 255], [to, from, to, 255], 1, strength),
            `${from}->${to} at ${strength}`
          ).toEqual(straight([from, to, from, 255], [to, from, to, 255], 1, strength));
        }
      }
    }
  });

  it('strength 0 and coverage 0 are the identity, hidden colour included', () => {
    const source = rgba(10, 20, 30, 0, 200, 100, 0, 128);
    const filtered = rgba(21, 40, 31, 255, 100, 200, 255, 0);
    expect(blendThroughCoveragePremultiplied(source, filtered, full(2, 1), 0)).toEqual(source);
    expect(blendThroughCoveragePremultiplied(source, filtered, full(2, 0), 100)).toEqual(source);
    expect(blendThroughCoveragePremultiplied(source, filtered, new Float32Array([0, 1]), 100)[0]).toBe(10);
  });

  it('weights by coverage times strength / 100 and rounds half up', () => {
    // Opaque 10 -> 11: weight .5 * .5 = .25 gives 10.25 -> 10; weight .5 at strength 100 gives 10.5 -> 11.
    expect(blend([10, 0, 0, 255], [11, 0, 0, 255], 0.5, 50)[0]).toBe(10);
    expect(blend([10, 0, 0, 255], [11, 0, 0, 255], 0.5, 100)[0]).toBe(11);
  });

  it('clamps strength to 0..100', () => {
    const source = rgba(10, 20, 30, 255);
    const filtered = rgba(21, 40, 31, 200);
    expect(blendThroughCoveragePremultiplied(source, filtered, full(1, 1), 250)).toEqual(
      blendThroughCoveragePremultiplied(source, filtered, full(1, 1), 100)
    );
    expect(blendThroughCoveragePremultiplied(source, filtered, full(1, 1), -40)).toEqual(source);
    expect(blendThroughCoveragePremultiplied(source, filtered, full(1, 1), Number.NaN)).toEqual(source);
  });

  it('is idempotent from the same source, and returns a new array without mutating an input', () => {
    const source = rgba(255, 0, 0, 255, 0, 0, 0, 0);
    const filtered = rgba(0, 0, 255, 64, 255, 0, 0, 64);
    const coverage = new Float32Array([0.3, 0.7]);
    const s = new Uint8ClampedArray(source);
    const f = new Uint8ClampedArray(filtered);
    const c = new Float32Array(coverage);

    const first = blendThroughCoveragePremultiplied(s, f, c, 60);
    expect(blendThroughCoveragePremultiplied(s, f, c, 60)).toEqual(first);
    expect(first).not.toBe(s);
    expect(s).toEqual(source);
    expect(f).toEqual(filtered);
    expect(c).toEqual(coverage);
    const identity = blendThroughCoveragePremultiplied(s, f, c, 0);
    expect(identity).not.toBe(s);
    identity[0] = 99;
    expect(s).toEqual(source);
  });

  it('throws RangeError on a length mismatch', () => {
    const source = rgba(10, 20, 30, 255, 200, 100, 0, 128);
    expect(() => blendThroughCoveragePremultiplied(source, rgba(1, 2, 3, 4), full(2, 1), 100)).toThrow(RangeError);
    expect(() => blendThroughCoveragePremultiplied(source, source, full(3, 1), 100)).toThrow(RangeError);
  });
});

describe('paddedCoverageBounds', () => {
  const size = { width: 20, height: 10 };
  const coverageWith = (...pixels: Array<[number, number, number]>) => {
    const coverage = new Float32Array(size.width * size.height);
    for (const [x, y, value] of pixels) coverage[y * size.width + x] = value;
    return coverage;
  };

  it('is the box of the covered pixels grown by the reach on every side', () => {
    expect(paddedCoverageBounds(coverageWith([8, 4, 1], [10, 5, 0.25]), size, 2)).toEqual({
      left: 6,
      top: 2,
      width: 7,
      height: 6,
    });
  });

  it('with no reach is exactly the covered box', () => {
    expect(paddedCoverageBounds(coverageWith([8, 4, 1], [10, 5, 0.25]), size, 0)).toEqual({
      left: 8,
      top: 4,
      width: 3,
      height: 2,
    });
  });

  it('clamps to the frame on every side', () => {
    expect(paddedCoverageBounds(coverageWith([0, 0, 1], [19, 9, 1]), size, 5)).toEqual({
      left: 0,
      top: 0,
      width: 20,
      height: 10,
    });
    expect(paddedCoverageBounds(coverageWith([1, 8, 1]), size, 3)).toEqual({ left: 0, top: 5, width: 5, height: 5 });
  });

  it('ignores zero, negative and non-number coverage, and answers null when nothing is covered', () => {
    expect(paddedCoverageBounds(coverageWith(), size, 4)).toBeNull();
    expect(paddedCoverageBounds(coverageWith([3, 3, 0], [5, 5, -1], [6, 6, Number.NaN]), size, 4)).toBeNull();
    expect(paddedCoverageBounds(coverageWith([3, 3, 0], [9, 7, 0.5]), size, 1)).toEqual({
      left: 8,
      top: 6,
      width: 3,
      height: 3,
    });
  });
});

/*
 * PEWORK-2092. The two loops as they stood when they always wrote into a clone of `source` (revision
 * 6fe0eada4), frozen here. The public functions now delegate to the in-place forms, so comparing those two
 * with each other would prove nothing.
 */
const clampedAmount = (strength0to100: number) =>
  (Number.isFinite(strength0to100) ? Math.min(100, Math.max(0, strength0to100)) : 0) / 100;

const cloningStraight = (
  source: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  coverage: Float32Array,
  strength0to100: number
) => {
  const amount = clampedAmount(strength0to100);
  const out = new Uint8ClampedArray(source);
  if (amount === 0) return out;
  for (let pixel = 0; pixel < coverage.length; pixel++) {
    const weight = coverage[pixel] * amount;
    if (!(weight > 0)) continue;
    const base = pixel * 4;
    for (let channel = 0; channel < 4; channel++) {
      const from = source[base + channel];
      out[base + channel] = Math.round(from + (filtered[base + channel] - from) * weight);
    }
  }
  return out;
};

const cloningPremultiplied = (
  source: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  coverage: Float32Array,
  strength0to100: number
) => {
  const amount = clampedAmount(strength0to100);
  const out = new Uint8ClampedArray(source);
  if (amount === 0) return out;
  for (let pixel = 0; pixel < coverage.length; pixel++) {
    const weight = coverage[pixel] * amount;
    if (!(weight > 0)) continue;
    const base = pixel * 4;
    const sourceAlpha = source[base + 3];
    const filteredAlpha = filtered[base + 3];
    const alpha = sourceAlpha + (filteredAlpha - sourceAlpha) * weight;
    const alphaByte = Math.round(alpha);
    out[base + 3] = alphaByte;
    if (alphaByte === 0) {
      out[base] = 0;
      out[base + 1] = 0;
      out[base + 2] = 0;
      continue;
    }
    for (let channel = 0; channel < 3; channel++) {
      const from = source[base + channel] * sourceAlpha;
      const to = filtered[base + channel] * filteredAlpha;
      out[base + channel] = Math.round((from + (to - from) * weight) / alpha);
    }
  }
  return out;
};

describe.each([
  ['straight', blendThroughCoverage, blendThroughCoverageInPlace, cloningStraight],
  ['premultiplied', blendThroughCoveragePremultiplied, blendThroughCoveragePremultipliedInPlace, cloningPremultiplied],
] as const)('%s blend written over an owned source', (_name, cloning, inPlace, frozen) => {
  /** Mulberry32, so a failing case reproduces. */
  const random = (() => {
    let seed = 2092;
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
  const byte = () => Math.floor(random() * 256);
  const alpha = () => pick([0, 1, 254, 255, byte()]);
  const bytes = (pixels: number) =>
    Uint8ClampedArray.from({ length: pixels * 4 }, (_, i) => (i % 4 === 3 ? alpha() : byte()));
  const strengths = [0, 100, 50, 33.3, 0.001, 99.999, -5, 250, Number.NaN, Number.POSITIVE_INFINITY];

  it('gives the bytes of the cloning loop, leaving the filtered pixels and the coverage alone', () => {
    let changed = 0;
    for (let trial = 0; trial < 2000; trial++) {
      const pixels = 1 + Math.floor(random() * 24);
      const source = bytes(pixels);
      const filtered = bytes(pixels);
      const coverage = Float32Array.from({ length: pixels }, () => pick([0, -1, Number.NaN, 1, 0.5, 1e-9, random()]));
      const strength = pick([...strengths, random() * 100]);
      const expected = Array.from(frozen(source, filtered, coverage, strength));

      const target = new Uint8ClampedArray(source);
      const filteredBefore = Array.from(filtered);
      const coverageBefore = Array.from(coverage);
      expect(inPlace(target, filtered, coverage, strength)).toBeUndefined();
      expect(Array.from(target), `trial ${trial} strength ${strength}`).toEqual(expected);
      expect(Array.from(filtered)).toEqual(filteredBefore);
      expect(Array.from(coverage)).toEqual(coverageBefore);

      // The public form keeps its contract: same bytes, in a new array, source untouched.
      const sourceBefore = Array.from(source);
      const out = cloning(source, filtered, coverage, strength);
      expect(out).not.toBe(source);
      expect(Array.from(out)).toEqual(expected);
      expect(Array.from(source)).toEqual(sourceBefore);
      if (expected.some((value, i) => value !== sourceBefore[i])) changed++;
    }
    expect(changed).toBeGreaterThan(500);
  });

  it.each([
    ['filtered', 4, 8, 1],
    ['coverage', 8, 8, 1],
  ])('refuses a %s of another extent without writing', (_what, targetLength, filteredLength, pixels) => {
    const target = new Uint8ClampedArray(targetLength).fill(9);
    expect(() => inPlace(target, new Uint8ClampedArray(filteredLength), full(pixels, 1), 100)).toThrow(RangeError);
    expect(Array.from(target)).toEqual(Array.from({ length: targetLength }, () => 9));
  });
});
