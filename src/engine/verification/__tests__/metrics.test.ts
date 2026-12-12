import { describe, expect, it } from 'vitest';

import {
  deltaEOk,
  deltaEOkLinearRgb,
  linearSrgbToOklab,
  maxAbsDelta,
  maxAbsDeltaAt,
  maxBoundaryDiscontinuity,
  maxDeltaEOk,
  psnrDb,
  type BoundaryLines,
  type PixelRect,
} from '../metrics.ts';

/**
 * Expected values below were computed OUTSIDE the code under test: by hand for the integer cases,
 * and with an independent Python implementation of Ottosson's published Oklab matrices for the
 * colour cases (Oklab of linear sRGB red, green, blue and the greys, and the distances between them).
 */

describe('maxAbsDelta', () => {
  it('is the largest absolute difference, with its index', () => {
    expect(maxAbsDeltaAt([1, 2, 3], [1, 2.5, 2])).toEqual({ value: 1, index: 2 });
    expect(maxAbsDelta([1, 2, 3], [1, 2.5, 2])).toBe(1);
  });

  it('is 0 for identical arrays and symmetric in its arguments', () => {
    expect(maxAbsDelta([0.25, 0.5], [0.25, 0.5])).toBe(0);
    expect(maxAbsDelta([0, 5], [3, 1])).toBe(maxAbsDelta([3, 1], [0, 5]));
  });

  it('takes the sign out: a negative difference counts the same as a positive one', () => {
    expect(maxAbsDelta([0, 0], [-0.75, 0.25])).toBe(0.75);
  });

  it('works on typed arrays and reports the FIRST index of a tie', () => {
    const a = new Float32Array([0, 0, 0]);
    const b = new Float32Array([0.5, 0.5, 0.25]);
    expect(maxAbsDeltaAt(a, b)).toEqual({ value: 0.5, index: 0 });
  });

  it('cannot compare arrays of different length, or nothing: NaN, never 0', () => {
    expect(maxAbsDelta([1, 2], [1])).toBeNaN();
    // The other order too: a shorter first argument must not be compared over its own length.
    expect(maxAbsDelta([1], [1, 2])).toBeNaN();
    expect(maxAbsDeltaAt([1], [1, 2])).toEqual({ value: Number.NaN, index: -1 });
    expect(maxAbsDelta([], [])).toBeNaN();
    expect(maxAbsDeltaAt([], [])).toEqual({ value: Number.NaN, index: -1 });
  });

  it('is NaN when either side holds a NaN or an infinity, and says where', () => {
    expect(maxAbsDelta([1, Number.NaN], [1, 1])).toBeNaN();
    expect(maxAbsDelta([1, 1], [1, Number.POSITIVE_INFINITY])).toBeNaN();
    expect(maxAbsDeltaAt([0, 0, Number.NaN], [0, 0, 0]).index).toBe(2);
  });

  it('never throws on odd input', () => {
    expect(() => maxAbsDelta([] as number[], [] as number[])).not.toThrow();
    expect(() => maxAbsDelta([Number.NaN], [Number.NaN])).not.toThrow();
  });
});

describe('psnrDb', () => {
  it('is 20 dB for a uniform error of 0.1 against a peak of 1', () => {
    // MSE 0.01, 10 * log10(1 / 0.01) = 20.
    expect(psnrDb([0, 0, 0, 0], [0.1, 0.1, 0.1, 0.1])).toBeCloseTo(20, 10);
  });

  it('uses the mean of the squares, not the maximum: one error among two samples halves the MSE', () => {
    // MSE (0 + 0.01) / 2 = 0.005, 10 * log10(200) = 23.0103.
    expect(psnrDb([0, 1], [0, 0.9])).toBeCloseTo(23.0103, 4);
  });

  it('scales with the peak: 8-bit peak 255 and a one-level error is 10 * log10(255^2) = 48.1308 dB', () => {
    expect(psnrDb([0, 0], [1, 1], 255)).toBeCloseTo(48.1308, 4);
  });

  it('a larger error gives a lower PSNR, and a bigger peak a higher one', () => {
    const small = psnrDb([0, 0], [0.01, 0.01]);
    const large = psnrDb([0, 0], [0.1, 0.1]);
    expect(small).toBeGreaterThan(large);
    expect(psnrDb([0, 0], [0.1, 0.1], 2)).toBeGreaterThan(large);
  });

  it('is symmetric in the two signals', () => {
    expect(psnrDb([0.2, 0.4], [0.3, 0.1])).toBe(psnrDb([0.3, 0.1], [0.2, 0.4]));
  });

  it('is Infinity for identical signals', () => {
    expect(psnrDb([0.3, 0.6], [0.3, 0.6])).toBe(Number.POSITIVE_INFINITY);
  });

  it('is NaN when the comparison cannot be made or the peak is not a positive finite number', () => {
    expect(psnrDb([1], [1, 2])).toBeNaN();
    expect(psnrDb([], [])).toBeNaN();
    expect(psnrDb([Number.NaN], [0])).toBeNaN();
    expect(psnrDb([0], [Number.POSITIVE_INFINITY])).toBeNaN();
    expect(psnrDb([0], [1], 0)).toBeNaN();
    expect(psnrDb([0], [1], -1)).toBeNaN();
    expect(psnrDb([0], [1], Number.NaN)).toBeNaN();
    expect(psnrDb([0], [1], Number.POSITIVE_INFINITY)).toBeNaN();
  });
});

describe('Oklab and delta E', () => {
  it('converts the sRGB primaries and white to the published Oklab values', () => {
    const cases: [[number, number, number], [number, number, number]][] = [
      [
        [1, 0, 0],
        [0.627955, 0.224863, 0.125846],
      ],
      [
        [0, 1, 0],
        [0.86644, -0.233888, 0.179498],
      ],
      [
        [0, 0, 1],
        [0.452014, -0.032457, -0.311528],
      ],
      [
        [1, 1, 1],
        [1, 0, 0],
      ],
      [
        [0.5, 0.5, 0.5],
        [0.793701, 0, 0],
      ],
      [
        [0.2, 0.4, 0.6],
        [0.716241, -0.034164, -0.061006],
      ],
    ];
    for (const [rgb, expected] of cases) {
      const lab = linearSrgbToOklab(...rgb);
      expect(lab[0]).toBeCloseTo(expected[0], 5);
      expect(lab[1]).toBeCloseTo(expected[1], 5);
      expect(lab[2]).toBeCloseTo(expected[2], 5);
    }
  });

  it('measures red against green as 0.51981, unscaled', () => {
    expect(deltaEOkLinearRgb([1, 0, 0], [0, 1, 0])).toBeCloseTo(0.519813, 5);
  });

  it('measures black against white as about 1 (the lightness axis), not 100', () => {
    expect(deltaEOkLinearRgb([0, 0, 0], [1, 1, 1])).toBeCloseTo(1, 6);
  });

  it('measures a 0.01 step in linear red on mid grey as 0.0023094', () => {
    expect(deltaEOkLinearRgb([0.5, 0.5, 0.5], [0.51, 0.5, 0.5])).toBeCloseTo(0.0023094, 6);
  });

  it('is 0 for the same colour and symmetric', () => {
    expect(deltaEOkLinearRgb([0.2, 0.4, 0.6], [0.2, 0.4, 0.6])).toBe(0);
    expect(deltaEOkLinearRgb([1, 0, 0], [0, 0, 1])).toBe(deltaEOkLinearRgb([0, 0, 1], [1, 0, 0]));
  });

  it('is the Euclidean distance of the Oklab triples: each of L, a, b counts', () => {
    expect(deltaEOk([0.5, 0, 0], [0.5, 0, 0])).toBe(0);
    expect(deltaEOk([0, 0, 0], [3, 4, 0])).toBe(5);
    expect(deltaEOk([0, 0, 0], [0, 3, 4])).toBe(5);
    expect(deltaEOk([1, 2, 2], [0, 0, 0])).toBe(3);
  });

  it('is NaN for a non-finite colour', () => {
    expect(deltaEOk([Number.NaN, 0, 0], [0, 0, 0])).toBeNaN();
    expect(deltaEOk([0, Number.POSITIVE_INFINITY, 0], [0, 0, 0])).toBeNaN();
    expect(linearSrgbToOklab(Number.NaN, 0, 0).every(Number.isNaN)).toBe(true);
    expect(deltaEOkLinearRgb([Number.NaN, 0, 0], [0, 0, 0])).toBeNaN();
  });

  it('takes the maximum over an image and ignores alpha', () => {
    const reference = [1, 0, 0, 1, 0.5, 0.5, 0.5, 1];
    const test = [1, 0, 0, 0.25, 0, 1, 0, 1];
    // Pixel 0: same colour, different alpha, 0. Pixel 1: grey against green.
    const expected = deltaEOkLinearRgb([0.5, 0.5, 0.5], [0, 1, 0]);
    expect(maxDeltaEOk(reference, test, 4)).toBeCloseTo(expected, 12);
    expect(maxDeltaEOk(reference.slice(0, 4), test.slice(0, 4), 4)).toBe(0);
  });

  it('works on 3-channel images', () => {
    expect(maxDeltaEOk([1, 0, 0, 0, 1, 0], [1, 0, 0, 0, 1, 0], 3)).toBe(0);
    expect(maxDeltaEOk([1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], 3)).toBeCloseTo(0.519813, 5);
  });

  it('is NaN for an image it cannot compare', () => {
    expect(maxDeltaEOk([0, 0, 0, 1], [0, 0, 0, 1, 0, 0, 0, 1], 4)).toBeNaN();
    expect(maxDeltaEOk([], [], 4)).toBeNaN();
    expect(maxDeltaEOk([0, 0, 0, 1, 0], [0, 0, 0, 1, 0], 4)).toBeNaN();
    expect(maxDeltaEOk([0, 0, 0], [0, 0, 0], 2 as unknown as 3)).toBeNaN();
    expect(maxDeltaEOk([0, Number.NaN, 0, 1], [0, 0, 0, 1], 4)).toBeNaN();
  });
});

describe('maxBoundaryDiscontinuity', () => {
  const width = 8;
  const height = 4;
  const whole: PixelRect = { x: 0, y: 0, width, height };
  const lines: BoundaryLines = { x: [4], y: [] };

  /** A reference with its own gradient and an intentional step of 0.5 at column 4. */
  const reference = new Float64Array(width * height).map((_, i) => {
    const x = i % width;
    const y = Math.floor(i / width);
    return x * 0.01 + y * 0.02 + (x >= 4 ? 0.5 : 0);
  });

  it('is 0 when the tiled image equals the reference, however steep the reference itself is', () => {
    expect(maxBoundaryDiscontinuity(reference, reference, width, height, lines, whole)).toBe(0);
  });

  it('measures the step the tiling added, and only that', () => {
    const tiled = reference.map((v, i) => (i % width >= 4 ? v + 0.3 : v));
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, lines, whole)).toBeCloseTo(0.3, 12);
  });

  it('takes the worst row, in either direction', () => {
    const tiled = reference.slice();
    tiled[2 * width + 4] += 0.1;
    tiled[3 * width + 4] -= 0.25;
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, lines, whole)).toBeCloseTo(0.25, 12);
  });

  it('is blind to a seam on a boundary that is not listed (the line list is what is inspected)', () => {
    const tiled = reference.map((v, i) => (i % width >= 4 ? v + 0.3 : v));
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, { x: [5], y: [] }, whole)).toBe(0);
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, { x: [3], y: [] }, whole)).toBe(0);
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, { x: [4], y: [] }, whole)).toBeGreaterThan(0.29);
  });

  it('detects a horizontal seam on a row boundary', () => {
    const tiled = reference.map((v, i) => (Math.floor(i / width) >= 2 ? v + 0.4 : v));
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, { x: [], y: [2] }, whole)).toBeCloseTo(0.4, 12);
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, { x: [4], y: [] }, whole)).toBeCloseTo(0, 12);
  });

  it('only scores rows and columns inside the region', () => {
    const tiled = reference.slice();
    tiled[0 * width + 4] += 0.9; // a seam in row 0 only
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, lines, whole)).toBeCloseTo(0.9, 12);
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, lines, { x: 0, y: 1, width, height: 3 })).toBe(0);
    // A region that stops short of the boundary column scores nothing there: NaN, not 0.
    expect(
      maxBoundaryDiscontinuity(tiled, reference, width, height, lines, { x: 0, y: 0, width: 4, height })
    ).toBeNaN();
    // The pair (3, 4) must both be inside: a region starting AT column 4 does not contain column 3.
    expect(
      maxBoundaryDiscontinuity(tiled, reference, width, height, lines, { x: 4, y: 0, width: 4, height })
    ).toBeNaN();
  });

  it('is NaN, never 0, for inputs it cannot score', () => {
    const t = reference;
    expect(maxBoundaryDiscontinuity(t.slice(1), reference, width, height, lines, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference.slice(1), width, height, lines, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, { x: [], y: [] }, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, { x: [0], y: [] }, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, { x: [width], y: [] }, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, { x: [], y: [0] }, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, { x: [], y: [height] }, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, { x: [4.5], y: [] }, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, 0, 0, lines, whole)).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, lines, { ...whole, width: 0 })).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, lines, { ...whole, x: -1 })).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, lines, { ...whole, x: 1 })).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, lines, { ...whole, y: 1 })).toBeNaN();
    expect(maxBoundaryDiscontinuity(t, reference, width, height, lines, { ...whole, width: 7.5 })).toBeNaN();
  });

  it('is NaN when a sample on a boundary is not finite, including an infinity', () => {
    const withNaN = reference.slice();
    withNaN[1 * width + 4] = Number.NaN;
    expect(maxBoundaryDiscontinuity(withNaN, reference, width, height, lines, whole)).toBeNaN();
    const withInf = reference.slice();
    withInf[1 * width + 4] = Number.POSITIVE_INFINITY;
    expect(maxBoundaryDiscontinuity(withInf, reference, width, height, lines, whole)).toBeNaN();
  });

  it('works with a seam of exactly the card gate: 5e-4 is measured, not rounded away', () => {
    const tiled = reference.map((v, i) => (i % width >= 4 ? v + 5e-4 : v));
    expect(maxBoundaryDiscontinuity(tiled, reference, width, height, lines, whole)).toBeCloseTo(5e-4, 12);
  });
});
