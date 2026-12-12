import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { floatToHalfBits, halfBitsToFloat } from '../../backends/webgpu/half.ts';
import {
  colourRoundTrip,
  COLOUR_ROUND_TRIP_TOLERANCE,
  linearRgbaToSrgb8,
  MACBETH_COLUMNS,
  MACBETH_HEIGHT,
  MACBETH_PATCH_SIZE,
  MACBETH_PATCHES,
  MACBETH_ROWS,
  MACBETH_WIDTH,
  macbethLinearRgba,
  macbethPatchLinear,
  macbethSrgb8,
  rampShape,
  SKIN_RAMP_FROM,
  SKIN_RAMP_STEPS,
  SKIN_RAMP_TO,
  skinRampLinearRgba,
  viaHalf,
} from '../chart-macbeth.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

/**
 * Expected values come from outside the code under test: an independent Python implementation (sRGB
 * decode with `pow`, float32 rounding and binary16 conversion through `struct`, its own Oklab with the
 * published matrices), run once; the numbers are written down here. The 24 patch triples are the
 * table the task supplied, commonly published values whose source could not be verified: the test
 * pins them as the FIXTURE, not as colorimetry.
 */
describe('macbeth fixture: the table', () => {
  it('holds 24 named patches in chart order, each channel a byte', () => {
    expect(MACBETH_PATCHES).toHaveLength(24);
    expect(MACBETH_PATCHES.map((p) => p.name)).toEqual([
      'dark skin',
      'light skin',
      'blue sky',
      'foliage',
      'blue flower',
      'bluish green',
      'orange',
      'purplish blue',
      'moderate red',
      'purple',
      'yellow green',
      'orange yellow',
      'blue',
      'green',
      'red',
      'yellow',
      'magenta',
      'cyan',
      'white',
      'neutral 8',
      'neutral 6.5',
      'neutral 5',
      'neutral 3.5',
      'black',
    ]);
    for (const patch of MACBETH_PATCHES) {
      expect(patch.srgb8).toHaveLength(3);
      for (const c of patch.srgb8) {
        expect(Number.isInteger(c)).toBe(true);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(255);
      }
    }
  });

  it('holds the supplied triples, verbatim', () => {
    expect(MACBETH_PATCHES.map((p) => [...p.srgb8])).toEqual([
      [115, 82, 68],
      [194, 150, 130],
      [98, 122, 157],
      [87, 108, 67],
      [133, 128, 177],
      [103, 189, 170],
      [214, 126, 44],
      [80, 91, 166],
      [193, 90, 99],
      [94, 60, 108],
      [157, 188, 64],
      [224, 163, 46],
      [56, 61, 150],
      [70, 148, 73],
      [175, 54, 60],
      [231, 199, 31],
      [187, 86, 149],
      [8, 133, 161],
      [243, 243, 242],
      [200, 200, 200],
      [160, 160, 160],
      [122, 122, 121],
      [85, 85, 85],
      [52, 52, 52],
    ]);
  });

  it('agrees with the one copy already in the repository: light skin is #c29682', () => {
    expect(MACBETH_PATCHES[1]!.srgb8).toEqual([0xc2, 0x96, 0x82]);
  });

  it('ends in a neutral ramp that falls from white to black, light to dark, in 6 steps', () => {
    const neutrals = MACBETH_PATCHES.slice(18).map((p) => p.srgb8[0]);
    expect(neutrals).toEqual([243, 200, 160, 122, 85, 52]);
    for (let i = 1; i < neutrals.length; i++) expect(neutrals[i]!).toBeLessThan(neutrals[i - 1]!);
  });
});

describe('macbeth fixture: the chart', () => {
  const chart = macbethLinearRgba();

  it('is 6 x 4 patches of 16 px: 96 x 64 RGBA float32', () => {
    expect([MACBETH_COLUMNS, MACBETH_ROWS, MACBETH_PATCH_SIZE]).toEqual([6, 4, 16]);
    expect([MACBETH_WIDTH, MACBETH_HEIGHT]).toEqual([96, 64]);
    expect(chart).toBeInstanceOf(Float32Array);
    expect(chart).toHaveLength(96 * 64 * 4);
  });

  it('has the exact bytes: the digest matches the independent implementation, run to run', () => {
    expect(sha256(chart)).toBe('6457b09afc14a852959644086bde91b2c90003e125f0852fcf5b7178c056866c');
    expect(sha256(macbethLinearRgba())).toBe(sha256(chart));
  });

  it('holds the independent linear values: dark skin (top left), white (row 3, column 0 of the last strip) and black', () => {
    const at = (x: number, y: number) =>
      Array.from(chart.subarray((y * MACBETH_WIDTH + x) * 4, (y * MACBETH_WIDTH + x) * 4 + 4));
    expect(at(0, 0)).toEqual([0.17144110798835754, 0.08437620848417282, 0.05780543014407158, 1].map(Math.fround));
    // White is patch 18: row 3, column 0.
    expect(at(0, 48)).toEqual([0.8962693810462952, 0.8962693810462952, 0.8879231214523315, 1].map(Math.fround));
    // Black is patch 23: row 3, column 5.
    expect(at(95, 63)).toEqual([0.03433980792760849, 0.03433980792760849, 0.03433980792760849, 1].map(Math.fround));
  });

  it('is flat inside every patch and different between neighbours', () => {
    for (let patch = 0; patch < 24; patch++) {
      const x0 = (patch % 6) * 16;
      const y0 = Math.floor(patch / 6) * 16;
      const first = chart.subarray((y0 * 96 + x0) * 4, (y0 * 96 + x0) * 4 + 4);
      for (const [dx, dy] of [
        [15, 0],
        [0, 15],
        [15, 15],
        [7, 9],
      ] as const) {
        const i = ((y0 + dy) * 96 + x0 + dx) * 4;
        expect(Array.from(chart.subarray(i, i + 4))).toEqual(Array.from(first));
      }
    }
    const left = chart.subarray((0 * 96 + 15) * 4, (0 * 96 + 15) * 4 + 3);
    const right = chart.subarray((0 * 96 + 16) * 4, (0 * 96 + 16) * 4 + 3);
    expect(Array.from(left)).not.toEqual(Array.from(right));
  });

  it('gives the linear colour of a patch in float64 and NaN for a patch that does not exist', () => {
    expect(macbethPatchLinear(0)[0]).toBeCloseTo(0.17144110798835754, 7);
    expect(macbethPatchLinear(23)[1]).toBeCloseTo(0.03433980792760849, 7);
    expect(macbethPatchLinear(24).every(Number.isNaN)).toBe(true);
    expect(macbethPatchLinear(-1).every(Number.isNaN)).toBe(true);
  });

  it('re-encodes to the table exactly: every 8-bit code survives the linear decode and encode', () => {
    const codes = linearRgbaToSrgb8(chart);
    expect(codes).toEqual(macbethSrgb8());
    expect(codes).toHaveLength(96 * 64 * 3);
    // Pixel (16, 0) is the first pixel of light skin.
    expect(Array.from(codes.subarray(16 * 3, 16 * 3 + 3))).toEqual([194, 150, 130]);
  });
});

describe('macbeth fixture: the round trip', () => {
  const chart = macbethLinearRgba();

  it('states the tolerance: 5e-4 in delta E_OK', () => {
    expect(COLOUR_ROUND_TRIP_TOLERANCE).toBe(5e-4);
  });

  it('through half precision costs at most 9.39e-5 and no 8-bit code (the independent run, worst patch white)', () => {
    const report = colourRoundTrip(chart, viaHalf(chart));
    expect(report.maxDeltaE).toBeCloseTo(9.392809468551933e-5, 12);
    expect(report.codeMismatches).toBe(0);
    expect(report.maxCodeDelta).toBe(0);
    expect(report.maxDeltaE).toBeLessThan(COLOUR_ROUND_TRIP_TOLERANCE);
  });

  it('stays inside the tolerance and the codes even when every conversion lands one half step high: 3.0e-4', () => {
    const nudged = Float32Array.from(chart, (v, i) => (i % 4 === 3 ? v : halfBitsToFloat(floatToHalfBits(v) + 1)));
    const report = colourRoundTrip(chart, nudged);
    expect(report.maxDeltaE).toBeCloseTo(2.9992909016e-4, 8);
    expect(report.maxDeltaE).toBeLessThan(COLOUR_ROUND_TRIP_TOLERANCE);
    expect(report.codeMismatches).toBe(0);
    expect(report.maxCodeDelta).toBe(0);
  });

  it('is exactly zero for the chart against itself', () => {
    expect(colourRoundTrip(chart, chart)).toEqual({
      maxDeltaE: 0,
      codeMismatches: 0,
      maxCodeDelta: 0,
      maxAlphaDelta: 0,
    });
  });

  it('catches an 8-bit store of the linear values (negative control): delta E_OK 4.0e-3, 11 of 24 patches change code', () => {
    const quantised = Float32Array.from(chart, (v, i) => (i % 4 === 3 ? v : Math.round(v * 255) / 255));
    const report = colourRoundTrip(chart, quantised);
    expect(report.maxDeltaE).toBeCloseTo(4.003751050602824e-3, 9);
    expect(report.maxDeltaE).toBeGreaterThan(COLOUR_ROUND_TRIP_TOLERANCE * 4);
    expect(report.codeMismatches).toBe(11 * 16 * 16);
    // The independent run: the worst channel moves by 5 codes.
    expect(report.maxCodeDelta).toBe(5);
  });

  it('counts a changed code as a mismatch even when the colour moved far less than the tolerance', () => {
    // The linear value at which the red channel rounds from code 115 to 116 is the decode of 115.5 / 255
    // (independent run: 0.17303992019602688). One pixel just under it and one just over it differ by about 1e-6.
    const threshold = 0.17303992019602688;
    const under = Float32Array.of(threshold - 1e-7, 0.5, 0.5, 1);
    const over = Float32Array.of(threshold + 1e-7, 0.5, 0.5, 1);
    const report = colourRoundTrip(under, over);
    expect(report.codeMismatches).toBe(1);
    expect(report.maxCodeDelta).toBe(1);
    expect(report.maxDeltaE).toBeLessThan(1e-5);
    expect(colourRoundTrip(under, under)).toEqual({
      maxDeltaE: 0,
      codeMismatches: 0,
      maxCodeDelta: 0,
      maxAlphaDelta: 0,
    });
  });

  it('counts a pixel once however many channels changed, and reports the largest change in any channel', () => {
    const decode = (code: number) => {
      const c = code / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const reference = Float32Array.of(decode(100), decode(100), decode(100), 1, decode(30), decode(30), decode(30), 1);
    // Pixel 0: red one code up, green two codes up, blue unchanged. Pixel 1: unchanged.
    const test = Float32Array.of(decode(101), decode(102), decode(100), 1, decode(30), decode(30), decode(30), 1);
    const report = colourRoundTrip(reference, test);
    expect(report.codeMismatches).toBe(1);
    expect(report.maxCodeDelta).toBe(2);
    // A change downward counts as much as one upward.
    const down = Float32Array.of(decode(98), decode(100), decode(100), 1, decode(30), decode(30), decode(30), 1);
    expect(colourRoundTrip(reference, down).maxCodeDelta).toBe(2);
  });

  it('sees a change of alpha that delta E and the codes cannot: a store that drops alpha reads 1', () => {
    const noAlpha = Float32Array.from(chart, (v, i) => (i % 4 === 3 ? 0 : v));
    const report = colourRoundTrip(chart, noAlpha);
    expect(report.maxAlphaDelta).toBe(1);
    expect(report.maxDeltaE).toBe(0);
    expect(report.codeMismatches).toBe(0);
    // Half precision keeps alpha 1 exactly, so a correct store reads 0.
    expect(colourRoundTrip(chart, viaHalf(chart)).maxAlphaDelta).toBe(0);
    // Alpha alone counts, in either direction.
    const reference = Float32Array.of(0.5, 0.5, 0.5, 0.25, 0.5, 0.5, 0.5, 0.75);
    const test = Float32Array.of(0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5);
    expect(colourRoundTrip(reference, test).maxAlphaDelta).toBe(0.25);
  });

  it('measures a linear colour below 0 (out of gamut) without turning it into NaN', () => {
    const report = colourRoundTrip(Float32Array.of(-0.05, 0.2, 0.2, 1), Float32Array.of(0, 0.2, 0.2, 1));
    expect(Number.isFinite(report.maxDeltaE)).toBe(true);
    expect(report.maxDeltaE).toBeGreaterThan(0);
  });

  it('is NaN for what it cannot compare: different lengths, empty, a partial pixel, a non-finite sample', () => {
    const nan = {
      maxDeltaE: Number.NaN,
      codeMismatches: Number.NaN,
      maxCodeDelta: Number.NaN,
      maxAlphaDelta: Number.NaN,
    };
    expect(colourRoundTrip(new Float32Array(8), new Float32Array(4))).toEqual(nan);
    expect(colourRoundTrip(new Float32Array(0), new Float32Array(0))).toEqual(nan);
    expect(colourRoundTrip(new Float32Array(6), new Float32Array(6))).toEqual(nan);
    const bad = Float32Array.from(chart);
    bad[5] = Number.NaN;
    expect(colourRoundTrip(chart, bad)).toEqual(nan);
    bad[5] = Number.POSITIVE_INFINITY;
    expect(colourRoundTrip(chart, bad)).toEqual(nan);
    // A NaN alpha is as unreadable as a NaN colour: delta E never sees it, so it has to be caught on its own.
    const badAlpha = Float32Array.from(chart);
    badAlpha[7] = Number.NaN;
    expect(colourRoundTrip(chart, badAlpha)).toEqual(nan);
  });

  it('keeps alpha out of delta E and the codes: it is reported on its own, 0.5 here', () => {
    const test = Float32Array.from(chart);
    for (let i = 3; i < test.length; i += 4) test[i] = 0.5;
    expect(colourRoundTrip(chart, test)).toEqual({
      maxDeltaE: 0,
      codeMismatches: 0,
      maxCodeDelta: 0,
      maxAlphaDelta: 0.5,
    });
  });
});

describe('skin-tone ramp', () => {
  const ramp = skinRampLinearRgba();

  it('states its derivation: 33 steps from patch 0 (dark skin) to patch 1 (light skin)', () => {
    expect([SKIN_RAMP_STEPS, SKIN_RAMP_FROM, SKIN_RAMP_TO]).toEqual([33, 0, 1]);
    expect(MACBETH_PATCHES[SKIN_RAMP_FROM]!.name).toBe('dark skin');
    expect(MACBETH_PATCHES[SKIN_RAMP_TO]!.name).toBe('light skin');
    expect(ramp).toBeInstanceOf(Float32Array);
    expect(ramp).toHaveLength(33 * 4);
  });

  it('has the exact bytes: the digest matches the independent implementation', () => {
    expect(sha256(ramp)).toBe('68e2a63d5d084a085300804b5f2769fb99d7b2346f9248dc7fd90fa661948a8e');
    expect(sha256(skinRampLinearRgba())).toBe(sha256(ramp));
  });

  it('starts at dark skin and ends at light skin, exactly', () => {
    const dark = macbethPatchLinear(0).map(Math.fround);
    const light = macbethPatchLinear(1).map(Math.fround);
    expect(Array.from(ramp.subarray(0, 4))).toEqual([...dark, 1]);
    expect(Array.from(ramp.subarray(32 * 4, 33 * 4))).toEqual([...light, 1]);
  });

  it('is a straight blend in linear light: the middle step is the mean of the ends, each step the same size', () => {
    const dark = macbethPatchLinear(0);
    const light = macbethPatchLinear(1);
    for (let c = 0; c < 3; c++) {
      expect(ramp[16 * 4 + c]).toBeCloseTo((dark[c]! + light[c]!) / 2, 7);
      const step = (light[c]! - dark[c]!) / 32;
      for (let k = 1; k < 33; k++) expect(ramp[k * 4 + c]! - ramp[(k - 1) * 4 + c]!).toBeCloseTo(step, 6);
    }
  });

  it('re-encodes to the 33 independent 8-bit codes, 115, 82, 68 up to 194, 150, 130', () => {
    const codes = Array.from({ length: 33 }, (_, k) => Array.from(linearRgbaToSrgb8(ramp.subarray(k * 4, k * 4 + 4))));
    expect(codes).toEqual([
      [115, 82, 68],
      [119, 85, 71],
      [122, 88, 74],
      [125, 91, 77],
      [128, 94, 79],
      [132, 97, 82],
      [135, 99, 84],
      [137, 102, 86],
      [140, 104, 89],
      [143, 107, 91],
      [146, 109, 93],
      [148, 111, 95],
      [151, 114, 97],
      [154, 116, 99],
      [156, 118, 101],
      [158, 120, 103],
      [161, 122, 105],
      [163, 124, 107],
      [165, 126, 108],
      [168, 128, 110],
      [170, 130, 112],
      [172, 132, 113],
      [174, 133, 115],
      [176, 135, 117],
      [178, 137, 118],
      [180, 139, 120],
      [182, 140, 121],
      [184, 142, 123],
      [186, 144, 124],
      [188, 145, 126],
      [190, 147, 127],
      [192, 148, 129],
      [194, 150, 130],
    ]);
  });

  it('rises in Oklab lightness from 0.4701 to 0.7092, every step by at least 0.0052, so no step reverses', () => {
    const shape = rampShape(ramp);
    expect(shape.lightnessFirst).toBeCloseTo(0.47009716271899843, 12);
    expect(shape.lightnessLast).toBeCloseTo(0.7091793074256983, 12);
    expect(shape.minLightnessStep).toBeCloseTo(0.005274584655746484, 12);
  });

  it('survives half precision at 7.7e-5 delta E_OK and no 8-bit code (the independent run)', () => {
    const report = colourRoundTrip(ramp, viaHalf(ramp));
    expect(report.maxDeltaE).toBeCloseTo(7.746203777967702e-5, 10);
    expect(report.codeMismatches).toBe(0);
    expect(report.maxCodeDelta).toBe(0);
    // The smallest step of the ramp is 70 times larger than the error half precision adds.
    expect(rampShape(viaHalf(ramp)).minLightnessStep).toBeGreaterThan(0.005);
  });

  it('is NaN in shape for a ramp of fewer than two pixels', () => {
    for (const bad of [new Float32Array(0), new Float32Array(4), new Float32Array(7)]) {
      const shape = rampShape(bad);
      expect(shape.lightnessFirst).toBeNaN();
      expect(shape.lightnessLast).toBeNaN();
      expect(shape.minLightnessStep).toBeNaN();
    }
  });

  it('reads a reversed step as a negative rise', () => {
    const swapped = Float32Array.from(ramp);
    swapped.set(ramp.subarray(5 * 4, 5 * 4 + 4), 4 * 4);
    swapped.set(ramp.subarray(4 * 4, 4 * 4 + 4), 5 * 4);
    expect(rampShape(swapped).minLightnessStep).toBeLessThan(0);
  });
});
