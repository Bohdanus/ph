import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { quantizeToHalf } from '../../backends/webgpu/half.ts';
import {
  greyToRgba,
  NIGHT_CLIP,
  NIGHT_DENOMINATOR,
  NIGHT_GAIN,
  NIGHT_HEIGHT,
  NIGHT_WIDTH,
  nightClipped,
  nightPreservation,
  nightScene,
  rgbaChannel,
} from '../chart-night-clipped.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

const W = NIGHT_WIDTH;

/**
 * Expected values come from outside the code under test: an independent Python implementation of the
 * construction (float32 rounding and binary16 conversion through `struct`), run once, and from the
 * construction itself, written down by hand: the clip line is 5 * (4x + y) / 4096 = 1, that is
 * 4x + y = 819.2, so 4x + y >= 820 is clipped.
 */
describe('night chart: the construction', () => {
  it('states it: 256 x 128, gain 5, clip at 1, scene (4x + y) / 4096', () => {
    expect([NIGHT_WIDTH, NIGHT_HEIGHT, NIGHT_GAIN, NIGHT_CLIP, NIGHT_DENOMINATOR]).toEqual([256, 128, 5, 1, 4096]);
  });

  it('has the exact bytes of the scene and of the chart: digests of the independent implementation', () => {
    expect(sha256(nightScene())).toBe('6483902e0727ce563cbbdff7bd081ecfea0a8f7bb6321fbc82e2befd24f24a96');
    expect(sha256(nightClipped())).toBe('f8628c5b44da0c612c90a30c89074411a4a043d6b33ab53bc6dc9ddaf6d78a78');
    expect(sha256(nightClipped())).toBe(sha256(nightClipped(nightScene())));
  });

  it('is a dark gradient: 0 at the top left, 0.28 at the bottom right, steps of 1/4096 down and 4/4096 across', () => {
    const scene = nightScene();
    expect(scene).toBeInstanceOf(Float32Array);
    expect(scene).toHaveLength(W * NIGHT_HEIGHT);
    expect(scene[0]).toBe(0);
    expect(scene[1]).toBe(4 / 4096);
    expect(scene[W]).toBe(1 / 4096);
    expect(scene[127 * W + 255]).toBe(1147 / 4096);
    expect(scene[127 * W + 255]).toBe(0.280029296875);
    expect(Math.max(...scene)).toBe(0.280029296875);
  });

  it('puts the clip line at 4x + y = 820: pixel (204, 3) is the last one under it, (205, 0) the first clipped', () => {
    const chart = nightClipped();
    // 4 * 204 + 3 = 819: 5 * 819 / 4096 = 4095 / 4096.
    expect(chart[3 * W + 204]).toBe(0.999755859375);
    // 4 * 205 + 0 = 820: 5 * 820 / 4096 > 1, clipped.
    expect(chart[0 * W + 205]).toBe(1);
    expect(chart[0 * W + 204]).toBe((5 * 816) / 4096);
  });

  it('has 8,512 pixels on the plateau, 24,256 under it and 821 distinct values: 820 below and the plateau', () => {
    const chart = nightClipped();
    let plateau = 0;
    for (const v of chart) if (v === 1) plateau += 1;
    expect(plateau).toBe(8512);
    expect(chart.length - plateau).toBe(24256);
    expect(new Set(chart).size).toBe(821);
    expect(Math.max(...chart)).toBe(1);
    // No value is above the clip, and the scene's own range 0 .. 0.28 times 5 would reach 1.4 without it.
    expect(5 * Math.max(...nightScene())).toBeCloseTo(1.400146484375, 12);
  });

  it('scales the dark region by exactly 5: the chart divided by the gain is the scene there', () => {
    const scene = nightScene();
    const chart = nightClipped(scene);
    for (let i = 0; i < chart.length; i++) if (chart[i]! < 1) expect(chart[i]! / 5).toBe(scene[i]);
  });

  it('turns a grey image into RGBA with alpha 1 and back into one channel', () => {
    const rgba = greyToRgba(Float32Array.of(0.25, 0.5));
    expect(Array.from(rgba)).toEqual([0.25, 0.25, 0.25, 1, 0.5, 0.5, 0.5, 1]);
    expect(Array.from(rgbaChannel(rgba, 0))).toEqual([0.25, 0.5]);
    expect(Array.from(rgbaChannel(rgba, 3))).toEqual([1, 1]);
    expect(rgbaChannel(new Float32Array(7), 0)).toHaveLength(1);
  });
});

describe('night chart: what is preserved', () => {
  const chart = nightClipped();
  const viaHalf = Float32Array.from(chart, quantizeToHalf);

  it('is everything, with no error, for the chart itself', () => {
    expect(nightPreservation(chart)).toEqual({
      darkPixels: 24256,
      plateauPixels: 8512,
      plateauMisses: 0,
      darkMaxRelativeError: 0,
      recoveryMaxError: 0,
    });
  });

  it('costs half precision at most 2^-11 relative in the dark region (independent: 4.866e-4), nothing on the plateau', () => {
    const report = nightPreservation(viaHalf);
    expect(report.darkMaxRelativeError).toBeCloseTo(0.00048661800486618007, 14);
    expect(report.darkMaxRelativeError).toBeLessThanOrEqual(2 ** -11);
    expect(report.plateauMisses).toBe(0);
    expect(report.plateauPixels).toBe(8512);
    expect(report.darkPixels).toBe(24256);
    // Dividing the gain back out leaves the scene to one half-precision step of the brightest dark pixel.
    expect(report.recoveryMaxError).toBeCloseTo(4.88281250000111e-5, 15);
    expect(new Set(viaHalf).size).toBe(820);
  });

  it('catches an 8-bit store (negative control): the darkest pixels vanish, a relative error of 1', () => {
    const report = nightPreservation(Float32Array.from(chart, (v) => Math.round(v * 255) / 255));
    expect(report.darkMaxRelativeError).toBe(1);
    expect(report.recoveryMaxError).toBeGreaterThan(3e-4);
    expect(report.plateauMisses).toBe(0);
  });

  it('catches a moved plateau: a soft clip below 1 misses every plateau pixel', () => {
    const soft = Float32Array.from(chart, (v) => Math.min(v, 0.95));
    const report = nightPreservation(soft);
    expect(report.plateauMisses).toBe(8512);
    expect(report.plateauPixels).toBe(0);
    expect(report.darkMaxRelativeError).toBeGreaterThan(0.04);
  });

  it('counts a plateau pixel that is not exactly 1.0 as a miss, above it as well as below it', () => {
    const above = Float32Array.from(chart);
    const plateau = chart.findIndex((v) => v === 1);
    above[plateau] = Math.fround(1 + 2 ** -23); // one float32 step over the clip
    const report = nightPreservation(above);
    expect(report.plateauMisses).toBe(1);
    expect(report.plateauPixels).toBe(8511);
    const below = Float32Array.from(chart);
    below[plateau] = Math.fround(1 - 2 ** -24);
    expect(nightPreservation(below).plateauMisses).toBe(1);
  });

  it('catches a clip line that moved inward: dark pixels pushed to the plateau', () => {
    const early = Float32Array.from(chart, (v) => (v > 0.9 ? 1 : v));
    const report = nightPreservation(early);
    expect(report.plateauMisses).toBe(0);
    expect(report.plateauPixels).toBe(8512);
    expect(report.darkMaxRelativeError).toBeGreaterThan(0.1);
  });

  it('is NaN for an image of the wrong size or one holding a non-finite value', () => {
    for (const bad of [
      new Float32Array(10),
      (() => Float32Array.from(chart, (v, i) => (i === 100 ? Number.NaN : v)))(),
      (() => Float32Array.from(chart, (v, i) => (i === 31000 ? Number.POSITIVE_INFINITY : v)))(),
    ]) {
      const report = nightPreservation(bad);
      expect(Object.values(report).every(Number.isNaN)).toBe(true);
    }
  });
});
