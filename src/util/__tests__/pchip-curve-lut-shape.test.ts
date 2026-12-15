import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LOG2_SHAPER,
  applyLuminanceRatioCurve,
  applyRgbIndependentCurves,
  applyShaperCurve,
  bakeCurveLut,
  sampleLut1D,
} from '../pchip-curve.ts';

// PEWORK-352: sampleLut1D read index -1 of a one-entry table (NaN) and silently produced NaN for an empty
// one. The contract is a typed refusal, the same one bakeCurveLut and applyShaperCurve already give: a
// baked curve has at least two entries, so there is no singleton constant and no implicit empty identity.
const TOO_SHORT = /at least two entries/;

describe('sampleLut1D table shape', () => {
  it('refuses an empty table with a RangeError instead of returning NaN', () => {
    expect(() => sampleLut1D(new Float32Array(0), 0.5)).toThrow(RangeError);
    expect(() => sampleLut1D(new Float32Array(0), 0.5)).toThrow(TOO_SHORT);
  });

  it('refuses a one-entry table, even a finite constant, instead of reading index -1', () => {
    for (const t of [0, 0.5, 1, -1, 2, Number.NaN]) {
      expect(() => sampleLut1D(Float32Array.from([0.25]), t)).toThrow(RangeError);
    }
    expect(() => sampleLut1D(Float32Array.from([0.25]), 0.5)).toThrow(TOO_SHORT);
  });

  it('refuses a short table whatever t is, including non-finite t', () => {
    for (const t of [Number.NaN, Infinity, -Infinity]) {
      expect(() => sampleLut1D(new Float32Array(0), t)).toThrow(RangeError);
      expect(() => sampleLut1D(Float32Array.from([1]), t)).toThrow(RangeError);
    }
  });

  it('samples a two-entry table at both endpoints and the interior', () => {
    const lut = Float32Array.from([0.25, 0.75]);
    expect(sampleLut1D(lut, 0)).toBe(0.25);
    expect(sampleLut1D(lut, 1)).toBe(0.75);
    expect(sampleLut1D(lut, 0.5)).toBeCloseTo(0.5, 6);
    expect(sampleLut1D(lut, 0.25)).toBeCloseTo(0.375, 6);
    expect(sampleLut1D(lut, 0.75)).toBeCloseTo(0.625, 6);
  });

  it('keeps endpoint, knot and interior values of a longer table unchanged', () => {
    const lut = Float32Array.from([0, 10, 20, 40]);
    expect(sampleLut1D(lut, 0)).toBe(0);
    expect(sampleLut1D(lut, 1)).toBe(40);
    expect(sampleLut1D(lut, 1 / 3)).toBeCloseTo(10, 5);
    expect(sampleLut1D(lut, 2 / 3)).toBeCloseTo(20, 5);
    expect(sampleLut1D(lut, 0.5)).toBeCloseTo(15, 5);
    expect(sampleLut1D(lut, 5 / 6)).toBeCloseTo(30, 5);
  });

  it('keeps clamping finite t to [0, 1]', () => {
    const lut = Float32Array.from([0.25, 0.75]);
    expect(sampleLut1D(lut, -5)).toBe(0.25);
    expect(sampleLut1D(lut, 5)).toBe(0.75);
  });

  it("keeps today's non-finite t behaviour on a valid table: it samples the first entry", () => {
    const lut = Float32Array.from([0.25, 0.5, 0.75]);
    expect(sampleLut1D(lut, Number.NaN)).toBe(0.25);
    expect(sampleLut1D(lut, Infinity)).toBe(0.25);
    expect(sampleLut1D(lut, -Infinity)).toBe(0.25);
  });

  it('does not mutate the table, whether it samples or refuses', () => {
    const lut = Float32Array.from([0.1, 0.4, 0.9]);
    const before = Array.from(lut);
    sampleLut1D(lut, 0.3);
    sampleLut1D(lut, Number.NaN);
    expect(Array.from(lut)).toEqual(before);

    const single = Float32Array.from([0.5]);
    expect(() => sampleLut1D(single, 0.5)).toThrow(RangeError);
    expect(Array.from(single)).toEqual([0.5]);
    expect(single.length).toBe(1);
  });

  it('returns the baked curve value of a table from bakeCurveLut at its grid points', () => {
    const lut = bakeCurveLut([[0.5, 0.25]], 5);
    for (let i = 0; i < lut.length; i++) {
      expect(sampleLut1D(lut, i / (lut.length - 1))).toBeCloseTo(lut[i]!, 6);
    }
  });
});

describe('sampleLut1D call-site parity with the shaper entry points', () => {
  const shortTables = [new Float32Array(0), Float32Array.from([0.5])];

  it('applyShaperCurve and sampleLut1D refuse a short table with the same error', () => {
    for (const lut of shortTables) {
      let direct: unknown;
      let viaShaper: unknown;
      try {
        sampleLut1D(lut, 0.5);
      } catch (error) {
        direct = error;
      }
      try {
        applyShaperCurve(lut, 0.5);
      } catch (error) {
        viaShaper = error;
      }
      expect(direct).toBeInstanceOf(RangeError);
      expect(viaShaper).toBeInstanceOf(RangeError);
      expect((direct as RangeError).message).toBe((viaShaper as RangeError).message);
    }
  });

  it('the luminance-ratio and per-channel modes propagate the refusal', () => {
    const ok = Float32Array.from([0, 1]);
    const bad = Float32Array.from([0.5]);
    expect(() => applyLuminanceRatioCurve([0.5, 0.5, 0.5], bad)).toThrow(RangeError);
    expect(() => applyRgbIndependentCurves([0.5, 0.5, 0.5], [ok, bad, ok])).toThrow(RangeError);
  });

  it('applyShaperCurve on a two-entry identity table still returns the input in range', () => {
    const lut = Float32Array.from([0, 1]);
    for (const linear of [0, 0.001, 0.18, 1, 10]) {
      expect(applyShaperCurve(lut, linear, DEFAULT_LOG2_SHAPER)).toBeCloseTo(linear, 5);
    }
  });
});
