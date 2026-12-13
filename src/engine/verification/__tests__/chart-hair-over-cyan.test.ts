import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { quantizeToHalf } from '../../backends/webgpu/half.ts';
import {
  differenceMatte,
  differenceMatteReport,
  edgeContamination,
  HAIR_BACKGROUND,
  HAIR_FOREGROUND,
  HAIR_HEIGHT,
  HAIR_MIN_ALPHA,
  HAIR_REFERENCE_ROW,
  HAIR_STRANDS,
  HAIR_SUPERSAMPLE,
  HAIR_WIDTH,
  hairAlpha,
  hairComposite,
  hardKey,
  hardKeyReport,
  matteError,
} from '../chart-hair-over-cyan.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

const W = HAIR_WIDTH;

/**
 * Expected values come from outside the code under test: an independent Python implementation of the
 * strand test and the metrics (exact integer arithmetic, `struct` for float32 and binary16, its own
 * Oklab), run once; and from the geometry of the construction, which fixes the row sums and the
 * centroids of the strands.
 */
describe('hair over cyan: the matte', () => {
  const alpha = hairAlpha();

  it('states its construction: 128 x 96, six strands, 16 x 16 coverage, hair and cyan in linear light', () => {
    expect([HAIR_WIDTH, HAIR_HEIGHT, HAIR_SUPERSAMPLE, HAIR_REFERENCE_ROW, HAIR_MIN_ALPHA]).toEqual([
      128, 96, 16, 48, 0.125,
    ]);
    expect(HAIR_STRANDS.map((s) => [s.x0, s.run, s.width])).toEqual([
      [14, 11, 1],
      [36.5, -9, 1.5],
      [58, 14, 0.75],
      [80.25, -12, 1.25],
      [101, 10, 2],
      [118.5, -16, 0.5],
    ]);
    expect([...HAIR_FOREGROUND]).toEqual([0.0625, 0.03125, 0.015625]);
    expect([...HAIR_BACKGROUND]).toEqual([0, 0.75, 0.875]);
  });

  it('has the exact bytes: the digest matches the independent implementation, run to run', () => {
    expect(alpha).toBeInstanceOf(Float32Array);
    expect(alpha).toHaveLength(W * HAIR_HEIGHT);
    expect(sha256(alpha)).toBe('dfd7959d48814ba305a4b34ef083025cf2728b3ee29992ad7e357c86a196ea89');
    expect(sha256(hairAlpha())).toBe(sha256(alpha));
  });

  it('counts: 1,258 pixels touched, 1,102 of them partly covered, 156 fully, 1,116 at alpha 1/8 or more', () => {
    let touched = 0;
    let fractional = 0;
    let opaque = 0;
    let eighth = 0;
    let sum = 0;
    for (const a of alpha) {
      if (a > 0) touched += 1;
      if (a > 0 && a < 1) fractional += 1;
      if (a === 1) opaque += 1;
      if (a >= 0.125) eighth += 1;
      sum += a;
    }
    expect([touched, fractional, opaque, eighth]).toEqual([1258, 1102, 156, 1116]);
    expect(sum).toBe(670.7890625);
  });

  it('takes only coverage levels k / 256', () => {
    for (const a of alpha) expect(Number.isInteger(a * 256)).toBe(true);
  });

  it('gives each strand its stated width: the row sum of alpha across one strand is its horizontal width', () => {
    // Row 48 is the reference row. Clusters of touched pixels, by independent run: each sums to the width
    // of its strand to within the 1/16 px of a 16-sample grid. Strand 6, the thin one, is one pixel at 0.5.
    const clusters: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    for (let x = 0; x < W; x++) {
      const a = alpha[HAIR_REFERENCE_ROW * W + x]!;
      if (a > 0) current.push([x, a]);
      else if (current.length > 0) {
        clusters.push(current);
        current = [];
      }
    }
    if (current.length > 0) clusters.push(current);
    expect(clusters).toHaveLength(6);
    clusters.forEach((cluster, k) => {
      const strand = HAIR_STRANDS[k]!;
      const total = cluster.reduce((s, [, a]) => s + a, 0);
      expect(Math.abs(total - strand.width)).toBeLessThan(1 / 16);
      // The centre of mass sits on the strand's centre line at the middle of the pixel row: x0 + 0.5 / run.
      const centroid = cluster.reduce((s, [x, a]) => s + a * (x + 0.5), 0) / total;
      expect(Math.abs(centroid - (strand.x0 + 0.5 / strand.run))).toBeLessThan(0.06);
    });
    expect(clusters[5]).toEqual([[118, 0.5]]);
  });

  it('leans each strand the stated way: right going down for a positive run, left for a negative one', () => {
    const firstTouched = (y: number) => {
      for (let x = 0; x < W; x++) if (alpha[y * W + x]! > 0) return x;
      return -1;
    };
    // Strand 1 (+11) from x = 9.6 at the top to 18.3 at the bottom; strand 2 (-9) the other way.
    expect(firstTouched(0)).toBe(9);
    expect(firstTouched(95)).toBe(17);
    const touchedAt = (y: number, lo: number, hi: number) => {
      for (let x = lo; x < hi; x++) if (alpha[y * W + x]! > 0) return x;
      return -1;
    };
    expect(touchedAt(0, 30, 50)).toBe(41);
    expect(touchedAt(95, 20, 50)).toBe(30);
  });

  it('never covers more than the width: the 0.5 px strand reaches 0.5, the 0.75 px strand 0.75', () => {
    let thin = 0;
    for (let y = 0; y < HAIR_HEIGHT; y++) for (let x = 110; x < W; x++) thin = Math.max(thin, alpha[y * W + x]!);
    let medium = 0;
    for (let y = 0; y < HAIR_HEIGHT; y++) for (let x = 50; x < 66; x++) medium = Math.max(medium, alpha[y * W + x]!);
    expect(thin).toBe(0.5);
    expect(medium).toBe(0.75);
  });

  it('is empty away from the strands', () => {
    expect(alpha[48 * W + 0]).toBe(0);
    expect(alpha[48 * W + 25]).toBe(0);
    expect(alpha[0 * W + 127]).toBe(0);
  });
});

describe('hair over cyan: the composite', () => {
  const alpha = hairAlpha();
  const composite = hairComposite(alpha);

  it('has the exact bytes: the digest matches the independent implementation', () => {
    expect(composite).toBeInstanceOf(Float32Array);
    expect(composite).toHaveLength(W * HAIR_HEIGHT * 4);
    expect(sha256(composite)).toBe('043c815d0baf1b04ea39051205206182f03ac6961d1e4b0d7a384148e63c0e63');
    expect(sha256(hairComposite())).toBe(sha256(composite));
  });

  it('is the analytic over operation: cyan where alpha is 0, hair where it is 1, the mix between', () => {
    const at = (x: number, y: number) => Array.from(composite.subarray((y * W + x) * 4, (y * W + x) * 4 + 4));
    expect(alpha[48 * W + 0]).toBe(0);
    expect(at(0, 48)).toEqual([0, 0.75, 0.875, 1]);
    expect(alpha[48 * W + 36]).toBe(1);
    expect(at(36, 48)).toEqual([0.0625, 0.03125, 0.015625, 1]);
    expect(alpha[48 * W + 118]).toBe(0.5);
    expect(at(118, 48)).toEqual([0.03125, 0.390625, 0.4453125, 1]);
  });

  it('is exact: no composite sample needed rounding', () => {
    for (let i = 0; i < alpha.length; i++) {
      for (let c = 0; c < 3; c++) {
        const exact = alpha[i]! * HAIR_FOREGROUND[c]! + (1 - alpha[i]!) * HAIR_BACKGROUND[c]!;
        expect(composite[i * 4 + c]).toBe(exact);
      }
    }
  });
});

describe('hair over cyan: the cutout metrics', () => {
  const alpha = hairAlpha();
  const composite = hairComposite(alpha);

  it('recovers the matte and the hair colour exactly from the exact composite (difference matte)', () => {
    const report = differenceMatteReport(composite);
    expect(report.matteError).toBe(0);
    expect(report.edgeContamination).toBe(0);
    expect(Array.from(differenceMatte(composite))).toEqual(Array.from(alpha));
  });

  it('is beaten by the hard key, the negative control: matte error 0.5, fringe contaminated by delta E_OK 0.363', () => {
    const report = hardKeyReport(composite);
    expect(report.matteError).toBe(0.5);
    expect(report.edgeContamination).toBeCloseTo(0.36345221963545893, 12);
    const key = hardKey(differenceMatte(composite));
    let kept = 0;
    for (const v of key) kept += v;
    expect(kept).toBe(680);
    expect(new Set(key)).toEqual(new Set([0, 1]));
  });

  it('survives half precision at matte error 2.2e-4 and contamination 3.3e-3 (independent), inside the 1.004e-3 bound', () => {
    const viaHalf = Float32Array.from(composite, quantizeToHalf);
    const report = differenceMatteReport(viaHalf);
    expect(report.matteError).toBeCloseTo(0.0002226948807446255, 12);
    expect(report.edgeContamination).toBeCloseTo(0.003290410876953815, 10);
    // The worst case if a conversion is one half-precision step off: sum |d_c| * max(hair_c, cyan_c) * 2^-10 / |d|^2.
    const d = HAIR_FOREGROUND.map((v, c) => Math.abs(v - HAIR_BACKGROUND[c]!));
    const bound =
      d.reduce((s, v, c) => s + v * Math.max(HAIR_FOREGROUND[c]!, HAIR_BACKGROUND[c]!) * 2 ** -10, 0) /
      d.reduce((s, v) => s + v * v, 0);
    expect(bound).toBeCloseTo(0.0010043993600930773, 12);
    expect(report.matteError).toBeLessThan(bound);
    // The control is far outside what half precision costs.
    expect(hardKeyReport(composite).edgeContamination).toBeGreaterThan(30 * report.edgeContamination);
  });

  it('measures contamination only on kept edge pixels: those with estimate at least 1/8 and true alpha under 1', () => {
    // An estimate of 1 everywhere keeps every pixel; the pixels whose true alpha is 1 are not edge pixels.
    const everywhere = new Float64Array(alpha.length).fill(1);
    const all = edgeContamination(composite, everywhere);
    expect(all).toBeGreaterThan(0.3);
    // An estimate of 0 everywhere keeps nothing: no contamination.
    expect(edgeContamination(composite, new Float64Array(alpha.length))).toBe(0);
    // An estimate just under the floor keeps nothing either; just over it keeps the pixel.
    const one = new Float64Array(alpha.length);
    const index = alpha.findIndex((a) => a > 0.3 && a < 0.6);
    one[index] = HAIR_MIN_ALPHA - 1e-9;
    expect(edgeContamination(composite, one)).toBe(0);
    one[index] = HAIR_MIN_ALPHA;
    expect(edgeContamination(composite, one)).toBeGreaterThan(0.01);
  });

  it('leaves a pixel whose true alpha is 1 out of the contamination, whatever the estimate says there', () => {
    const opaque = alpha.findIndex((a) => a === 1);
    const estimate = Float64Array.from(alpha);
    estimate[opaque] = 0.5; // a wrong estimate, but not on an edge pixel
    expect(edgeContamination(composite, estimate)).toBe(0);
  });

  it('reads cyan left in the fringe as distance from the hair colour', () => {
    const index = alpha.findIndex((a) => a === 0.5);
    const estimate = Float64Array.from(alpha);
    estimate[index] = 0.5;
    expect(edgeContamination(composite, estimate)).toBe(0);
    estimate[index] = 0.6; // too opaque an estimate subtracts too little cyan, which stays in the recovered hair
    expect(edgeContamination(composite, estimate)).toBeGreaterThan(0.05);
  });

  it('measures a matte error as the largest absolute difference', () => {
    expect(matteError(Float64Array.from(alpha).map((a, i) => (i === 7 ? a + 0.25 : a)))).toBe(0.25);
    expect(matteError(alpha)).toBe(0);
  });

  it('is NaN for what it cannot compare: lengths, empty input, non-finite samples', () => {
    expect(matteError(new Float32Array(3))).toBeNaN();
    expect(matteError(new Float32Array(0), new Float32Array(0))).toBeNaN();
    const poisoned = Float64Array.from(alpha);
    poisoned[10] = Number.NaN;
    expect(matteError(poisoned)).toBeNaN();
    expect(edgeContamination(composite, poisoned)).toBeNaN();
    expect(edgeContamination(composite.subarray(4), differenceMatte(composite))).toBeNaN();
    expect(edgeContamination(composite, new Float64Array(5))).toBeNaN();
    expect(edgeContamination(new Float32Array(0), new Float64Array(0), new Float32Array(0))).toBeNaN();
    const badComposite = Float32Array.from(composite);
    badComposite[alpha.findIndex((a) => a === 0.5) * 4] = Number.NaN;
    expect(differenceMatteReport(badComposite).matteError).toBeNaN();
  });

  it('clamps the difference matte to 0..1 and keeps a NaN sample NaN', () => {
    const over = Float32Array.of(0, 0, 0, 1, 1, 1, 1, 1, Number.NaN, 0.75, 0.875, 1);
    const matte = differenceMatte(over);
    expect(matte[0]).toBe(1); // below the hair colour on the cyan to hair axis: clamped to 1
    expect(matte[1]).toBe(0); // brighter than cyan: clamped to 0
    expect(matte[2]).toBeNaN();
  });
});
