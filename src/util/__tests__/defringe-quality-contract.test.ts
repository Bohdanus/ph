/**
 * PROPOSED TEST (reviewer rev-1035-1037-1038, PEWORK-1038 DF-1). Goes to:
 *   src/util/__tests__/defringe-quality-contract.test.ts
 *
 * Why: `QUALITY_CONTRACT`, `compareRgba8` and `contractBreach` (in `defringe-quality-fixtures.ts`) ARE the quality
 * oracle's tolerance, but no test exercises their boundaries: with today's fixtures the measured result is
 * "0 pixels over 1 level, max 1", so a comparator that allowed one pixel too many, a hard cap one too high,
 * ignored alpha, or a contract loosened from 1 level / 0.1 % / cap 2 to 2 / 50 % / 20 passes every existing test.
 * Mutants this file kills (all survive the existing 57 tests): contractBreach `over <= allowed` -> `<`,
 * `maxDiff <= HARD_MAX` -> `<`, the `alphaDiffs === 0` term dropped, `Math.floor` -> `Math.ceil`, the
 * `alphaDiffs++` removed from compareRgba8, `touched` counting only one side, and QUALITY_CONTRACT changed to
 * LEVEL 2 / MAX_FRACTION_OVER 0.5 / HARD_MAX 20.
 * Passes at HEAD 007517dae.
 */
import { describe, expect, it } from 'vitest';
import {
  QUALITY_CONTRACT,
  compareRgba8,
  contractBreach,
  type Rgba8,
  type ToleranceReport,
} from './defringe-quality-fixtures.ts';

const report = (patch: Partial<ToleranceReport>): ToleranceReport => ({
  pixels: 10000,
  over: 0,
  maxDiff: 0,
  touched: 100,
  first: null,
  alphaDiffs: 0,
  ...patch,
});

/** A 3 x 2 image of one colour, so (x, y) of a pixel index is checkable. */
const flat = (rgba: [number, number, number, number]): Rgba8 => {
  const data = new Uint8ClampedArray(3 * 2 * 4);
  for (let i = 0; i < 6; i++) data.set(rgba, i * 4);
  return { width: 3, height: 2, data };
};

describe('the quality contract numbers and its comparator (DF-1)', () => {
  it('states the contract of the card: 1 level on 99.9 % of the pixels, nothing beyond 2', () => {
    expect(QUALITY_CONTRACT).toEqual({ LEVEL: 1, MAX_FRACTION_OVER: 0.001, HARD_MAX: 2 });
  });

  it('contractBreach: floor(0.1 % of the pixels) may be over, one more is a breach', () => {
    expect(contractBreach('x', report({ over: 10, maxDiff: 2 }))).toBeNull();
    expect(contractBreach('x', report({ over: 11, maxDiff: 2 }))).toMatch(
      /^x: 11 of 10000 pixels differ by more than 1 level \(allowed 10\)/
    );
    // The allowance is floored, not rounded up: 9999 pixels allow 9, not 10.
    expect(contractBreach('x', report({ pixels: 9999, over: 9, maxDiff: 2 }))).toBeNull();
    expect(contractBreach('x', report({ pixels: 9999, over: 10, maxDiff: 2 }))).toMatch(/\(allowed 9\)/);
    // Fewer than 1000 pixels allow none at all.
    expect(contractBreach('x', report({ pixels: 999, over: 0 }))).toBeNull();
    expect(contractBreach('x', report({ pixels: 999, over: 1, maxDiff: 2 }))).toMatch(/\(allowed 0\)/);
  });

  it('contractBreach: no pixel beyond the hard cap of 2, whatever the fraction', () => {
    expect(contractBreach('x', report({ maxDiff: 2 }))).toBeNull();
    expect(contractBreach('x', report({ maxDiff: 3 }))).toMatch(/largest difference 3 \(cap 2\)/);
  });

  it('contractBreach: any alpha difference is a breach, and the message names the first pixel', () => {
    expect(contractBreach('x', report({ alphaDiffs: 1 }))).toMatch(/1 alpha differences/);
    const first = { x: 5, y: 7, expected: [1, 2, 3, 255], actual: [4, 2, 3, 255] };
    expect(contractBreach('named', report({ over: 11, maxDiff: 3, first }))).toMatch(
      /first at \(5, 7\): expected 1,2,3,255, got 4,2,3,255$/
    );
  });

  it('compareRgba8: a difference of exactly `level` is not over, one more is; every colour channel counts', () => {
    const input = flat([100, 100, 100, 255]);
    const expected = new Uint8ClampedArray(input.data);
    const actual = new Uint8ClampedArray(input.data);
    actual[1 * 4 + 0] += 1; // pixel 1: red off by 1 (not over level 1)
    actual[2 * 4 + 2] += 2; // pixel 2: BLUE off by 2 (over)
    actual[4 * 4 + 1] += 3; // pixel 4 = (x 1, y 1): green off by 3 (over, the first one is pixel 2)
    const report1 = compareRgba8(input, expected, actual, 1);
    expect(report1).toMatchObject({ pixels: 6, over: 2, maxDiff: 3, alphaDiffs: 0 });
    expect(report1.first).toEqual({ x: 2, y: 0, expected: [100, 100, 100, 255], actual: [100, 100, 102, 255] });
    // The same data at level 2: only the difference of 3 is over.
    expect(compareRgba8(input, expected, actual, 2)).toMatchObject({ over: 1, maxDiff: 3 });
  });

  it('compareRgba8: counts alpha differences (never part of `over`) and `touched` from either side', () => {
    const input = flat([100, 100, 100, 255]);
    const expected = new Uint8ClampedArray(input.data);
    const actual = new Uint8ClampedArray(input.data);
    actual[0 * 4 + 3] = 254; // alpha only
    expected[1 * 4 + 0] = 120; // only the expected side moved pixel 1
    actual[2 * 4 + 0] = 120; // only the actual side moved pixel 2
    const r = compareRgba8(input, expected, actual, 1);
    expect(r.alphaDiffs).toBe(1);
    expect(r.touched).toBe(2);
    expect(r.over).toBe(2); // pixels 1 and 2 differ by 20; the alpha-only pixel is not "over"
  });
});
