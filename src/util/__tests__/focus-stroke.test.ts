import { describe, expect, it } from 'vitest';

import { FOCUS_SPACING, blendThroughCoverage, focusStrokeCoverage } from '../focus-stroke.ts';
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
