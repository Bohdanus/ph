import { describe, expect, it } from 'vitest';
import { mixLutStrength } from '../lut3d';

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
});
