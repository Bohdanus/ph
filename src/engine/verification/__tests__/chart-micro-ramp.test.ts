import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  distinctCount,
  MICRO_RAMP_END,
  MICRO_RAMP_HEIGHT,
  MICRO_RAMP_START,
  MICRO_RAMP_WIDTH,
  microRampHalfBits,
  microRampHalfRgba,
  microRampRgba,
  microRampUnorm16,
  microRampUnorm8,
  microRampValues,
} from '../chart-micro-ramp.ts';
import { maxAbsDelta } from '../metrics.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

/**
 * Every expected number in this file was computed outside the code under test, by an independent
 * Python implementation: float32 and binary16 conversion with `struct`, SHA-256 with `hashlib`.
 */
describe('micro-ramp chart: geometry and exact bytes', () => {
  it('states its geometry: 1311 x 16, from 0.1000 to 0.1200', () => {
    expect([MICRO_RAMP_WIDTH, MICRO_RAMP_HEIGHT, MICRO_RAMP_START, MICRO_RAMP_END]).toEqual([1311, 16, 0.1, 0.12]);
  });

  it('has the exact bytes: the ramp row and the RGBA chart match digests computed independently', () => {
    expect(sha256(microRampValues())).toBe('99335fc4eb6119f3e00836d6a0296b79ab9f5f0f03cb66ec469034bac2f64e93');
    expect(sha256(microRampRgba())).toBe('b43e00f207a1e6ac9ce8063b0c6f2c52064062b2d4f333477e466f0934428987');
  });

  it('is deterministic: two generations are identical byte for byte', () => {
    expect(sha256(microRampRgba())).toBe(sha256(microRampRgba()));
    expect(Array.from(microRampValues())).toEqual(Array.from(microRampValues()));
  });

  it('starts at 0.1 and ends at 0.12 exactly (as float32), with no column outside them', () => {
    const row = microRampValues();
    expect(row).toHaveLength(1311);
    expect(row[0]).toBe(Math.fround(0.1));
    expect(row[0]).toBe(0.10000000149011612);
    expect(row[1310]).toBe(Math.fround(0.12));
    expect(row[1310]).toBe(0.11999999731779099);
    expect(Math.min(...row)).toBe(row[0]);
    expect(Math.max(...row)).toBe(row[1310]);
  });

  it('is strictly increasing: no two neighbouring columns hold the same float32', () => {
    const row = microRampValues();
    for (let x = 1; x < row.length; x++) expect(row[x]! > row[x - 1]!).toBe(true);
  });

  it('steps by about 1.5267e-5 per column, a little over one unorm16 step (1.5259e-5)', () => {
    const row = microRampValues();
    const step = (row[1310]! - row[0]!) / 1310;
    expect(step).toBeGreaterThan(1.5259e-5);
    expect(step).toBeLessThan(1.5275e-5);
  });

  it('lays the RGBA chart out as grey, alpha 1, the same on every row', () => {
    const rgba = microRampRgba();
    const row = microRampValues();
    expect(rgba).toHaveLength(1311 * 16 * 4);
    for (const [x, y] of [
      [0, 0],
      [1310, 15],
      [655, 7],
      [1, 14],
    ] as const) {
      const i = (y * 1311 + x) * 4;
      expect([rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]).toEqual([row[x], row[x], row[x], 1]);
    }
  });
});

describe('micro-ramp chart: what each precision must keep distinct', () => {
  it('unorm16: all 1311 columns keep a distinct code, from 6554 to 7864', () => {
    const codes = microRampUnorm16();
    expect(distinctCount(codes)).toBe(1311);
    expect(codes[0]).toBe(6554);
    expect(codes[1310]).toBe(7864);
    for (let x = 1; x < codes.length; x++) expect(codes[x]! - codes[x - 1]!).toBe(1);
  });

  it('binary16: 329 distinct half values, bit patterns 11878 to 12206, about four columns each', () => {
    const half = microRampHalfBits();
    expect(distinctCount(half)).toBe(329);
    expect(half[0]).toBe(11878);
    expect(half[1310]).toBe(12206);
    expect(Math.min(...half)).toBe(11878);
    expect(Math.max(...half)).toBe(12206);
    // Half is monotone in its bit pattern for positive values, so the ramp's halves never go back.
    for (let x = 1; x < half.length; x++) expect(half[x]! >= half[x - 1]!).toBe(true);
  });

  it('unorm8: only 6 distinct codes, 26 to 31: this is the banding the chart exposes', () => {
    const codes = microRampUnorm8();
    expect(distinctCount(codes)).toBe(6);
    expect(Array.from(new Set(codes)).sort((a, b) => a - b)).toEqual([26, 27, 28, 29, 30, 31]);
  });

  it('distinctCount tells a 16-bit path from an 8-bit one: negative control for the metric', () => {
    // Quantising the ramp to 8 bits and back is what a lossy path does; the count collapses.
    const lossy = Array.from(microRampUnorm8(), (c) => c / 255);
    expect(distinctCount(lossy)).toBe(6);
    expect(distinctCount(lossy) < 1311).toBe(true);
    expect(distinctCount([])).toBe(0);
    // It tells apart values that are close but not equal: the float32 ramp has 1311 of them, and two
    // neighbouring float32 numbers are two values.
    expect(distinctCount(microRampValues())).toBe(1311);
    expect(distinctCount([0.1, Math.fround(0.1) + 2 ** -27])).toBe(2);
    expect(distinctCount([0.1, 0.1, 0.1])).toBe(1);
  });

  it('the half image is the half row repeated on every row with alpha 1.0 (0x3c00)', () => {
    const image = microRampHalfRgba();
    const half = microRampHalfBits();
    expect(image).toHaveLength(1311 * 16 * 4);
    for (const [x, y] of [
      [0, 0],
      [1310, 15],
      [333, 9],
    ] as const) {
      const i = (y * 1311 + x) * 4;
      expect([image[i], image[i + 1], image[i + 2], image[i + 3]]).toEqual([half[x], half[x], half[x], 0x3c00]);
    }
  });

  it('half precision rounds a ramp value by less than half a half-step (2^-15)', () => {
    // 2^-14 is the spacing of halves in [0.0625, 0.125); a nearest-even store is within half of it.
    const row = microRampValues();
    const back = Array.from(microRampHalfBits(), (bits) => {
      const sign = bits & 0x8000 ? -1 : 1;
      const exponent = (bits >> 10) & 0x1f;
      const mantissa = bits & 0x3ff;
      return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
    });
    expect(maxAbsDelta(row, back)).toBeLessThanOrEqual(2 ** -15);
    // And it is not exact: halves cannot hold these values (a metric that is always 0 would be broken).
    expect(maxAbsDelta(row, back)).toBeGreaterThan(1e-6);
  });
});
