import { describe, expect, it } from 'vitest';

import {
  ACESCG_LUMINANCE_WEIGHTS,
  DEFAULT_LOG2_SHAPER,
  applyLuminanceRatioCurve,
  applyRgbIndependentCurves,
  applyShaperCurve,
  bakeCurveLut,
  buildPchipCurve,
  decodeLog2Shaper,
  encodeLog2Shaper,
  evaluatePchip,
  normalizeCurveKnots,
  sampleLut1D,
  type CurveKnot,
} from '../pchip-curve.ts';

const STRESS_KNOTS: CurveKnot[] = [
  [0, 0],
  [0.48, 0.1],
  [0.52, 0.9],
  [1, 1],
];

/** Natural cubic spline through the knots; the naive baseline PCHIP replaces. */
function naiveNaturalSpline(knots: ReadonlyArray<CurveKnot>, x: number): number {
  const n = knots.length;
  const xs = knots.map((k) => k[0]);
  const ys = knots.map((k) => k[1]);
  const h = Array.from({ length: n - 1 }, (_, i) => xs[i + 1]! - xs[i]!);
  const a = new Array<number>(n).fill(0);
  const b = new Array<number>(n).fill(1);
  const c = new Array<number>(n).fill(0);
  const d = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    a[i] = h[i - 1]!;
    b[i] = 2 * (h[i - 1]! + h[i]!);
    c[i] = h[i]!;
    d[i] = 6 * ((ys[i + 1]! - ys[i]!) / h[i]! - (ys[i]! - ys[i - 1]!) / h[i - 1]!);
  }
  for (let i = 1; i < n; i++) {
    const w = a[i]! / b[i - 1]!;
    b[i] = b[i]! - w * c[i - 1]!;
    d[i] = d[i]! - w * d[i - 1]!;
  }
  const m = new Array<number>(n).fill(0);
  m[n - 1] = d[n - 1]! / b[n - 1]!;
  for (let i = n - 2; i >= 0; i--) m[i] = (d[i]! - c[i]! * m[i + 1]!) / b[i]!;
  let seg = 0;
  while (seg < n - 2 && x > xs[seg + 1]!) seg++;
  const hs = h[seg]!;
  const t1 = (xs[seg + 1]! - x) / hs;
  const t2 = (x - xs[seg]!) / hs;
  return (
    ((m[seg]! * t1 ** 3 + m[seg + 1]! * t2 ** 3) * (hs * hs)) / 6 +
    (ys[seg]! - (m[seg]! * hs * hs) / 6) * t1 +
    (ys[seg + 1]! - (m[seg + 1]! * hs * hs) / 6) * t2
  );
}

describe('normalizeCurveKnots', () => {
  it('returns the identity for no knots', () => {
    expect(normalizeCurveKnots([])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('sorts, clamps, drops non-finite knots and adds missing endpoints', () => {
    const result = normalizeCurveKnots([
      [0.8, 1.4],
      [Number.NaN, 0.5],
      [0.3, 0.2],
      [-0.2, 0.1],
    ]);
    expect(result).toEqual([
      [0, 0.1],
      [0.3, 0.2],
      [0.8, 1],
      [1, 1],
    ]);
  });

  it('keeps the later knot when two share an x', () => {
    const result = normalizeCurveKnots([
      [0.5, 0.2],
      [0.5, 0.7],
    ]);
    expect(result).toContainEqual([0.5, 0.7]);
    expect(result).not.toContainEqual([0.5, 0.2]);
  });
});

describe('Fritsch-Carlson PCHIP', () => {
  it('reproduces identity knots exactly', () => {
    const lut = bakeCurveLut([
      [0, 0],
      [1, 1],
    ]);
    for (let i = 0; i < lut.length; i++) {
      expect(lut[i]).toBeCloseTo(i / (lut.length - 1), 6);
    }
  });

  it('passes through every knot', () => {
    const knots: CurveKnot[] = [
      [0, 0.05],
      [0.2, 0.15],
      [0.5, 0.6],
      [0.8, 0.85],
      [1, 0.97],
    ];
    const curve = buildPchipCurve(knots);
    for (const [x, y] of knots) expect(evaluatePchip(curve, x)).toBeCloseTo(y, 12);
  });

  it('is non-decreasing on a close, steep stress curve (4096 entries)', () => {
    const lut = bakeCurveLut(STRESS_KNOTS, 4096);
    expect(lut.length).toBe(4096);
    for (let i = 0; i < 4095; i++) {
      expect(lut[i + 1]!).toBeGreaterThanOrEqual(lut[i]!);
    }
    expect(Math.min(...lut)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...lut)).toBeLessThanOrEqual(1);
  });

  it('control: a natural cubic spline overshoots and inverts on the same knots', () => {
    let violations = 0;
    let lowest = Infinity;
    let highest = -Infinity;
    let previous = naiveNaturalSpline(STRESS_KNOTS, 0);
    for (let i = 1; i < 4096; i++) {
      const value = naiveNaturalSpline(STRESS_KNOTS, i / 4095);
      if (value < previous) violations++;
      lowest = Math.min(lowest, value);
      highest = Math.max(highest, value);
      previous = value;
    }
    expect(violations).toBeGreaterThan(0);
    expect(lowest < 0 || highest > 1).toBe(true);
  });

  it('stays inside each segment’s knot range for non-monotone knots', () => {
    const knots: CurveKnot[] = [
      [0, 0.2],
      [0.3, 0.8],
      [0.6, 0.3],
      [1, 0.9],
    ];
    const curve = buildPchipCurve(knots);
    for (let i = 0; i <= 2000; i++) {
      const x = i / 2000;
      const value = evaluatePchip(curve, x);
      let segment = 0;
      while (segment < knots.length - 2 && x > knots[segment + 1]![0]) segment++;
      const y0 = knots[segment]![1];
      const y1 = knots[segment + 1]![1];
      expect(value).toBeGreaterThanOrEqual(Math.min(y0, y1) - 1e-12);
      expect(value).toBeLessThanOrEqual(Math.max(y0, y1) + 1e-12);
    }
  });

  it('holds the end values outside [0, 1]', () => {
    const curve = buildPchipCurve([
      [0, 0.1],
      [1, 0.9],
    ]);
    expect(evaluatePchip(curve, -3)).toBeCloseTo(0.1, 12);
    expect(evaluatePchip(curve, 4)).toBeCloseTo(0.9, 12);
  });

  it('rejects an invalid LUT size', () => {
    expect(() => bakeCurveLut([], 1)).toThrow(RangeError);
    expect(() => bakeCurveLut([], 2.5)).toThrow(RangeError);
  });
});

describe('sampleLut1D', () => {
  it('interpolates linearly and clamps t', () => {
    const lut = Float32Array.from([0, 10, 20]);
    expect(sampleLut1D(lut, 0.25)).toBeCloseTo(5, 6);
    expect(sampleLut1D(lut, -1)).toBe(0);
    expect(sampleLut1D(lut, 2)).toBe(20);
    expect(sampleLut1D(lut, Number.NaN)).toBe(0);
  });
});

describe('log2 shaper', () => {
  it('keeps zero at zero and reaches 1 at the top of the range', () => {
    expect(encodeLog2Shaper(0)).toBe(0);
    expect(encodeLog2Shaper(-5)).toBe(0);
    expect(decodeLog2Shaper(0)).toBe(0);
    expect(encodeLog2Shaper(2 ** DEFAULT_LOG2_SHAPER.maxEv)).toBe(1);
  });

  it('round-trips linear values across the range', () => {
    for (const value of [1e-4, 0.001, 0.0183, 0.18, 1, 4, 16, 60]) {
      const roundTrip = decodeLog2Shaper(encodeLog2Shaper(value));
      expect(roundTrip / value).toBeCloseTo(1, 9);
    }
  });

  it('is strictly increasing', () => {
    let previous = -1;
    for (let i = 0; i < 200; i++) {
      const value = encodeLog2Shaper(2 ** (-12 + i * 0.1));
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });
});

describe('curve application modes', () => {
  const contrast: CurveKnot[] = [
    [0, 0],
    [0.3, 0.2],
    [0.7, 0.8],
    [1, 1],
  ];
  const lut = bakeCurveLut(contrast, 4096);

  it('identity curve leaves linear light unchanged', () => {
    const identity = bakeCurveLut([
      [0, 0],
      [1, 1],
    ]);
    for (const value of [0, 0.01, 0.18, 1, 8]) {
      expect(applyShaperCurve(identity, value)).toBeCloseTo(value, 4);
    }
  });

  it('luminance mode preserves channel ratios and rgb mode does not', () => {
    const rgb: [number, number, number] = [0.9, 0.3, 0.05];
    const film = applyLuminanceRatioCurve(rgb, lut);
    expect(film[0] / film[1]).toBeCloseTo(rgb[0] / rgb[1], 9);
    expect(film[2] / film[1]).toBeCloseTo(rgb[2] / rgb[1], 9);

    const independent = applyRgbIndependentCurves(rgb, [lut, lut, lut]);
    const ratioShift = Math.abs(independent[0] / independent[1] - rgb[0] / rgb[1]);
    expect(ratioShift).toBeGreaterThan(0.05);
  });

  it('luminance mode on neutral grey equals the per-channel curve', () => {
    expect(ACESCG_LUMINANCE_WEIGHTS.reduce((sum, w) => sum + w, 0)).toBeCloseTo(1, 9);
    const grey = 0.18;
    const film = applyLuminanceRatioCurve([grey, grey, grey], lut);
    const expected = applyShaperCurve(lut, grey);
    for (const channel of film) expect(channel).toBeCloseTo(expected, 6);
  });

  it('returns black unchanged in luminance mode', () => {
    expect(applyLuminanceRatioCurve([0, 0, 0], lut)).toEqual([0, 0, 0]);
  });

  it('applies super-white values without clipping to 1', () => {
    const identity = bakeCurveLut([
      [0, 0],
      [1, 1],
    ]);
    expect(applyShaperCurve(identity, 4)).toBeGreaterThan(3.9);
  });

  it('refuses a table too short to sample', () => {
    expect(() => applyShaperCurve(new Float32Array([0.5]), 1)).toThrow(RangeError);
  });

  it('continues past the shaper ceiling instead of clipping', () => {
    const identity = bakeCurveLut([
      [0, 0],
      [1, 1],
    ]);
    const ceiling = 2 ** DEFAULT_LOG2_SHAPER.maxEv;
    for (const value of [ceiling * 1.5, 100, 1000]) {
      expect(applyShaperCurve(identity, value) / value).toBeCloseTo(1, 3);
    }
    // A roll-off whose top segment flattens still maps brighter input to brighter output.
    const rollOff = bakeCurveLut([
      [0, 0],
      [0.5, 0.6],
      [1, 0.9],
    ]);
    const outputs = [ceiling, 100, 1000].map((value) => applyShaperCurve(rollOff, value));
    expect(outputs[1]!).toBeGreaterThan(outputs[0]!);
    expect(outputs[2]!).toBeGreaterThan(outputs[1]!);
    expect(outputs[2]!).toBeLessThan(1000);
  });
});
