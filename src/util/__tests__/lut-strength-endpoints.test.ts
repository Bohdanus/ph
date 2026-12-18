import { describe, expect, it } from 'vitest';
import { mixLutStrength } from '../lut3d';

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

describe('mixLutStrength endpoints', () => {
  it('returns the original exactly at strength 0 even when the difference overflows', () => {
    expect(mixLutStrength([1e308, 0, 2], [-1e308, 1, 3], 0)).toEqual([1e308, 0, 2]);
  });

  it('returns the graded colour exactly at strength 1 even when the difference overflows', () => {
    expect(mixLutStrength([1e308, 0, 2], [-1e308, 1, 3], 1)).toEqual([-1e308, 1, 3]);
  });

  it('treats a non-finite strength as 0 and clamps out-of-range strengths to the endpoints', () => {
    expect(mixLutStrength([0.25, 0.5, 0.75], [1, 1, 1], Number.NaN)).toEqual([0.25, 0.5, 0.75]);
    expect(mixLutStrength([0.25, 0.5, 0.75], [1, 1, 1], 7)).toEqual([1, 1, 1]);
    expect(mixLutStrength([0.25, 0.5, 0.75], [1, 1, 1], -3)).toEqual([0.25, 0.5, 0.75]);
  });

  it('still interpolates linearly between the endpoints', () => {
    expect(mixLutStrength([0, 0, 0], [1, 0.5, 0.25], 0.5)).toEqual([0.5, 0.25, 0.125]);
  });

  it('returns a fresh array at the endpoints rather than aliasing an input', () => {
    const original: [number, number, number] = [0.1, 0.2, 0.3];
    const graded: [number, number, number] = [0.9, 0.8, 0.7];
    expect(mixLutStrength(original, graded, 0)).not.toBe(original);
    expect(mixLutStrength(original, graded, 1)).not.toBe(graded);
  });

  it('ignores an infinite or NaN channel in the other colour at both endpoints', () => {
    const odd: [number, number, number] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN];
    expect(mixLutStrength([0.25, 0.5, 0.75], odd, 0)).toEqual([0.25, 0.5, 0.75]);
    expect(mixLutStrength(odd, [0.25, 0.5, 0.75], 1)).toEqual([0.25, 0.5, 0.75]);
  });

  it('returns the graded value exactly at strength 1 when the difference rounds', () => {
    // 1e-20 - 1 rounds to -1, so original + (graded - original) * 1 would be 0 here.
    expect(mixLutStrength([1, 1e-20, 0.5], [1e-20, 1, 0.25], 1)).toEqual([1e-20, 1, 0.25]);
  });

  it('keeps the sign of zero on every channel at both endpoints', () => {
    const negative: [number, number, number] = [-0, -0, -0];
    const positive: [number, number, number] = [0, 0, 0];
    const isNegative = (rgb: readonly number[]) => rgb.map((v) => Object.is(v, -0));
    expect(isNegative(mixLutStrength(negative, positive, 0))).toEqual([true, true, true]);
    expect(isNegative(mixLutStrength(positive, negative, 0))).toEqual([false, false, false]);
    expect(isNegative(mixLutStrength(positive, negative, 1))).toEqual([true, true, true]);
    expect(isNegative(mixLutStrength(negative, positive, 1))).toEqual([false, false, false]);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'treats an infinite strength (%s) as 0, not as a clamped endpoint',
    (strength) => {
      expect(mixLutStrength([0.25, 0.5, 0.75], [1, 1, 1], strength)).toEqual([0.25, 0.5, 0.75]);
    }
  );

  it.each([1e-9, 2e-9, 5e-9])('still interpolates at the endpoint-adjacent strength %s', (s) => {
    const original: [number, number, number] = [0.25, 0.5, 0.75];
    const graded: [number, number, number] = [1, 2, 3];
    const lower = original.map((v, c) => v + (graded[c]! - v) * s);
    const upper = original.map((v, c) => v + (graded[c]! - v) * (1 - s));
    expect(mixLutStrength(original, graded, s)).toEqual(lower);
    expect(mixLutStrength(original, graded, s)).not.toEqual(original);
    expect(mixLutStrength(original, graded, 1 - s)).toEqual(upper);
    expect(mixLutStrength(original, graded, 1 - s)).not.toEqual(graded);
  });

  it('keeps the interior arithmetic original + (graded - original) * s bit for bit', () => {
    const next = rng(351);
    const draw = () => (next() + 0.1) * (next() < 0.5 ? -4 : 4);
    for (let i = 0; i < 200; i++) {
      const original: [number, number, number] = [draw(), draw(), draw()];
      const graded: [number, number, number] = [draw(), draw(), draw()];
      const s = 0.001 + next() * 0.998;
      expect(mixLutStrength(original, graded, s), `case ${i}`).toEqual(
        original.map((v, c) => v + (graded[c]! - v) * s)
      );
    }
  });
});
