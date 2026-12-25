import { describe, expect, it } from 'vitest';

import { MAX_CURVE_KNOTS } from '../curves-adjust.ts';
import { MIN_KNOT_GAP, editableKnots, insertKnot, moveKnot, nearestKnot, removeKnot } from '../curve-editor-model.ts';
import type { CurveKnot } from '../pchip-curve.ts';

const line: CurveKnot[] = [
  [0, 0],
  [0.5, 0.5],
  [1, 1],
];

describe('moveKnot', () => {
  it('moves an interior knot freely inside its neighbours', () => {
    expect(moveKnot(line, 1, 0.3, 0.7)).toEqual([
      [0, 0],
      [0.3, 0.7],
      [1, 1],
    ]);
  });

  it('keeps end knots on x = 0 and x = 1 and only moves them vertically', () => {
    const moved = moveKnot(line, 0, 0.4, 0.2);
    expect(moved[0]).toEqual([0, 0.2]);
    expect(moveKnot(line, 2, 0.1, 0.9)[2]).toEqual([1, 0.9]);
  });

  it('never lets an interior knot cross or touch a neighbour', () => {
    const left = moveKnot(line, 1, -3, 0.5);
    const right = moveKnot(line, 1, 9, 0.5);
    expect(left[1]![0]).toBeCloseTo(MIN_KNOT_GAP, 12);
    expect(right[1]![0]).toBeCloseTo(1 - MIN_KNOT_GAP, 12);
  });

  it('clamps y into [0, 1], tolerates NaN, ignores a bad index and does not mutate', () => {
    const original: CurveKnot[] = line.map((k) => [k[0], k[1]]);
    expect(moveKnot(line, 1, 0.5, 5)[1]![1]).toBe(1);
    expect(moveKnot(line, 1, 0.5, Number.NaN)[1]![1]).toBe(0);
    expect(moveKnot(line, 7, 0.5, 0.5)).toEqual(line);
    expect(line).toEqual(original);
  });
});

describe('insertKnot', () => {
  it('inserts in sorted position and reports the index', () => {
    const result = insertKnot(line, 0.25, 0.4);
    expect(result.index).toBe(1);
    expect(result.knots.map((k) => k[0])).toEqual([0, 0.25, 0.5, 1]);
  });

  it('refuses a knot on top of an existing one', () => {
    expect(insertKnot(line, 0.5, 0.9).index).toBeNull();
    expect(insertKnot(line, 0.5 + MIN_KNOT_GAP / 2, 0.9).index).toBeNull();
  });

  it('refuses to exceed the knot limit', () => {
    let knots: CurveKnot[] = [
      [0, 0],
      [1, 1],
    ];
    for (let i = 1; i < MAX_CURVE_KNOTS - 1; i++) knots = insertKnot(knots, i / MAX_CURVE_KNOTS, 0.5).knots;
    expect(knots.length).toBe(MAX_CURVE_KNOTS);
    expect(insertKnot(knots, 0.999, 0.5)).toEqual({ knots, index: null });
  });
});

describe('removeKnot', () => {
  it('removes an interior knot but never an end knot', () => {
    expect(removeKnot(line, 1)).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(removeKnot(line, 0)).toEqual(line);
    expect(removeKnot(line, 2)).toEqual(line);
    expect(removeKnot(line, 9)).toEqual(line);
  });
});

describe('nearestKnot', () => {
  it('finds the closest knot inside the radius and null outside it', () => {
    expect(nearestKnot(line, 0.52, 0.48, 0.05)).toBe(1);
    expect(nearestKnot(line, 0.3, 0.9, 0.05)).toBeNull();
  });
});

describe('editableKnots', () => {
  it('turns corrupt stored data into a valid, bounded curve with both end knots', () => {
    const result = editableKnots([[0.5, Number.NaN] as unknown as CurveKnot, [0.4, 0.4]]);
    expect(result[0]![0]).toBe(0);
    expect(result[result.length - 1]![0]).toBe(1);
    expect(result.length).toBeLessThanOrEqual(MAX_CURVE_KNOTS);
  });

  it('gives the identity for anything that is not a knot list, instead of throwing', () => {
    for (const bad of [undefined, null, 'x', 7, {}, [[0, 'a']], [[1]]]) {
      expect(editableKnots(bad)).toEqual([
        [0, 0],
        [1, 1],
      ]);
    }
  });

  it('keeps both end knots when handed more knots than a curve may hold', () => {
    const many: CurveKnot[] = Array.from({ length: 200 }, (_, i) => [i / 199, i / 199]);
    const result = editableKnots(many);
    expect(result).toHaveLength(MAX_CURVE_KNOTS);
    expect(result[0]![0]).toBe(0);
    expect(result[result.length - 1]![0]).toBe(1);
  });
});
