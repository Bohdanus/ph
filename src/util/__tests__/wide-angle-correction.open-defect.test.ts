/**
 * PEWORK-1393 tripwire. The `it.fails` states what the renderer's own definition says and passes today because the behaviour is
 * missing. When it starts to fail as a test (it.fails turns red once the behaviour exists), delete it and add the case to
 * wide-angle-correction.oracle.test.ts, whose strengths then may include the most negative finite number.
 */
import { describe, expect, it } from 'vitest';

import { renderWideAngleCorrected } from '../wide-angle-correction.ts';

describe('open defects in the wide angle renderer (PEWORK-1393)', () => {
  // The fold distance is computed from -3 * k1, which is Infinity for a k1 below about -5.99e307 (a third of the largest finite number
  // under zero). The inverse radius is then 0, the fold distance is 0, and every pixel is counted as past the fold, including the
  // pixel at the principal point, which the model maps to itself and which is painted. Any k1 above that threshold counts it valid.
  it.fails('counts the pixel at the principal point as valid for the most negative finite k1', () => {
    const source = {
      data: new Uint8ClampedArray([10, 20, 30, 255]),
      width: 1,
      height: 1,
      colorSpace: 'srgb',
    } as ImageData;
    const out = renderWideAngleCorrected(source, { k1: -Number.MAX_VALUE, blend: 0 });
    expect(Array.from(out.data)).toEqual([10, 20, 30, 255]);
    expect(out.invalidPixels).toBe(0);
  });
});
