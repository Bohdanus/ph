import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  blurredSiemensStar,
  gaussianCutoffEstimate,
  ringModulation,
  SIEMENS_CENTRE,
  SIEMENS_CUTOFF_FRACTION,
  SIEMENS_CYCLES,
  SIEMENS_HIGH,
  SIEMENS_LOW,
  SIEMENS_RING_MAX,
  SIEMENS_RING_MIN,
  SIEMENS_SIZE,
  SIEMENS_SUPERSAMPLE,
  siemensCutoffRadius,
  siemensStarImage,
} from '../chart-siemens-star.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

const N = SIEMENS_SIZE;

/**
 * Expected values come from outside the code under test: an independent Python implementation
 * written from the chart's description (exact integer Gaussian arithmetic for the spoke test, `atan2`
 * and `cmath` for the harmonic, IEEE float32 rounding through `struct`), run once; the numbers are
 * written down here.
 */
describe('siemens star: the chart', () => {
  it('states its geometry: 256 px, 48 bright spokes, centre at the pixel corner (128, 128), 4 x 4 coverage', () => {
    expect(SIEMENS_SIZE).toBe(256);
    expect(SIEMENS_CYCLES).toBe(48);
    expect(SIEMENS_CENTRE).toBe(128);
    expect(SIEMENS_SUPERSAMPLE).toBe(4);
    expect([SIEMENS_LOW, SIEMENS_HIGH]).toEqual([0.125, 0.875]);
    expect(SIEMENS_RING_MAX).toBe(112);
    expect(SIEMENS_RING_MIN).toBe(6);
    expect(SIEMENS_CUTOFF_FRACTION).toBe(0.5);
  });

  it('has the exact bytes: the digest matches the independent implementation, run to run', () => {
    expect(sha256(siemensStarImage())).toBe('06636f3d798be005890c7d6b7c0befb0c2e0d01a9b0c02de4bf9de303fb0000c');
    expect(sha256(siemensStarImage())).toBe(sha256(siemensStarImage()));
  });

  it('is 256 x 256 float32 taking the 17 coverage levels of a 4 x 4 grid between 0.125 and 0.875', () => {
    const image = siemensStarImage();
    expect(image).toHaveLength(N * N);
    expect(image).toBeInstanceOf(Float32Array);
    const levels = new Set(image);
    expect(levels.size).toBe(17);
    expect(Math.min(...levels)).toBe(0.125);
    expect(Math.max(...levels)).toBe(0.875);
    for (const v of levels) {
      const k = (v - 0.125) / (0.75 / 16);
      expect(Math.abs(k - Math.round(k))).toBeLessThan(1e-9);
    }
  });

  it('holds bright and dark in equal measure: mean exactly 0.5, 26,745 pixels fully dark and as many fully bright', () => {
    const image = siemensStarImage();
    let sum = 0;
    let dark = 0;
    let bright = 0;
    for (const v of image) {
      sum += v;
      if (v === 0.125) dark += 1;
      if (v === 0.875) bright += 1;
    }
    expect(sum / image.length).toBe(0.5);
    expect(dark).toBe(26745);
    expect(bright).toBe(26745);
  });

  it('holds the independent values at chosen pixels, among them the four around the centre', () => {
    const image = siemensStarImage();
    const at = (x: number, y: number) => image[y * N + x];
    expect(at(250, 128)).toBe(0.875);
    expect(at(250, 127)).toBe(0.125);
    expect(at(128, 250)).toBe(0.125);
    expect(at(5, 5)).toBe(0.59375);
    expect(at(200, 200)).toBe(0.40625);
    expect(at(100, 30)).toBe(0.125);
    expect(at(127, 127)).toBe(0.40625);
    expect(at(128, 128)).toBe(0.359375);
    expect(at(127, 128)).toBe(0.640625);
    expect(at(128, 127)).toBe(0.59375);
  });

  it('has 48 bright spokes: 96 bright/dark transitions around every ring examined', () => {
    const image = siemensStarImage();
    for (const radius of [100, 60, 30]) {
      const lower = (radius - 0.5) ** 2;
      const upper = (radius + 0.5) ** 2;
      const ring: Array<{ angle: number; bright: boolean }> = [];
      for (let py = 0; py < N; py++) {
        for (let px = 0; px < N; px++) {
          const x = px + 0.5 - 128;
          const y = py + 0.5 - 128;
          const d2 = x * x + y * y;
          if (d2 >= lower && d2 < upper) ring.push({ angle: Math.atan2(y, x), bright: image[py * N + px]! > 0.5 });
        }
      }
      ring.sort((a, b) => a.angle - b.angle);
      let transitions = 0;
      for (let i = 0; i < ring.length; i++)
        if (ring[i]!.bright !== ring[(i + ring.length - 1) % ring.length]!.bright) transitions += 1;
      // The independent run counted 96 on each of these rings: 48 bright spokes and 48 dark.
      expect(transitions).toBe(96);
    }
  });
});

describe('siemens star: modulation versus radius', () => {
  const sharp = siemensStarImage();
  const order4 = blurredSiemensStar(4);
  const order16 = blurredSiemensStar(16);

  it('blurred controls have the independent digests', () => {
    expect(sha256(order4)).toBe('fd3560cb92efe80e9f054432057d561b2f60bea136f6697292ffe5c30839410d');
    expect(sha256(order16)).toBe('32d66cec5d8f4301c199a4ac29a3ff6a96d3cb05d9f79494193b683bb2bc19f1');
  });

  it('measures the sharp star at the independent values, near 1 where the spokes are wide', () => {
    expect(ringModulation(sharp, 112)).toBeCloseTo(0.9901432919960498, 9);
    expect(ringModulation(sharp, 100)).toBeCloseTo(1.0174053640139336, 9);
    expect(ringModulation(sharp, 80)).toBeCloseTo(0.9900298082023791, 9);
    expect(ringModulation(sharp, 40)).toBeCloseTo(0.8924398847045832, 9);
    expect(ringModulation(sharp, 20)).toBeCloseTo(0.9502981827416693, 9);
  });

  it('measures the blurred stars lower at the same radius, in the order of the blur', () => {
    expect(ringModulation(order4, 112)).toBeCloseTo(0.8960423667701158, 9);
    expect(ringModulation(order4, 60)).toBeCloseTo(0.7474429276675013, 9);
    expect(ringModulation(order4, 40)).toBeCloseTo(0.4088553792219542, 9);
    expect(ringModulation(order16, 112)).toBeCloseTo(0.6752709185559879, 9);
    expect(ringModulation(order16, 80)).toBeCloseTo(0.4871418689143018, 9);
    expect(ringModulation(order16, 60)).toBeCloseTo(0.28039836880333285, 9);
    expect(ringModulation(order16, 40)).toBeCloseTo(0.04252488650410002, 9);
    expect(ringModulation(order16, 60)).toBeLessThan(ringModulation(order4, 60));
    expect(ringModulation(order4, 60)).toBeLessThan(ringModulation(sharp, 60));
  });

  it('reads a flat image as no modulation at all', () => {
    expect(ringModulation(new Float32Array(N * N).fill(0.5), 80)).toBe(0);
  });

  it('is NaN for anything it cannot measure: a wrong size, a bad radius, a non-finite pixel', () => {
    expect(ringModulation(new Float32Array(10), 50)).toBeNaN();
    expect(ringModulation(sharp, 50.5)).toBeNaN();
    expect(ringModulation(sharp, 0)).toBeNaN();
    expect(ringModulation(sharp, -3)).toBeNaN();
    expect(ringModulation(sharp, 127)).toBeNaN();
    // Ring 1 holds the four pixels around the centre, fewer than the 8 a harmonic needs; ring 2 holds 12.
    expect(ringModulation(sharp, 1)).toBeNaN();
    expect(Number.isFinite(ringModulation(sharp, 2))).toBe(true);
    expect(ringModulation(sharp, Number.NaN)).toBeNaN();
    const poisoned = Float32Array.from(sharp);
    poisoned[128 * N + 227] = Number.NaN; // centre (99.5, 0.5) from the star's centre: distance squared 9900.5, ring 100
    expect(ringModulation(poisoned, 100)).toBeNaN();
    expect(ringModulation(poisoned, 60)).not.toBeNaN();
  });
});

describe('siemens star: the cutoff radius', () => {
  it('reads 13.478 px for the sharp star: the chart and a pixel grid limit it, not a blur', () => {
    expect(siemensCutoffRadius(siemensStarImage())).toBeCloseTo(13.477942936644022, 9);
  });

  it('reads a larger radius for every blur, in the independent amounts: 43.94, 61.08 and 84.21 px', () => {
    const sharp = siemensCutoffRadius(siemensStarImage());
    const cutoffs = [4, 8, 16].map((order) => siemensCutoffRadius(blurredSiemensStar(order)));
    expect(cutoffs[0]).toBeCloseTo(43.94039920065424, 9);
    expect(cutoffs[1]).toBeCloseTo(61.084828694572074, 9);
    expect(cutoffs[2]).toBeCloseTo(84.21003668973722, 9);
    expect(sharp).toBeLessThan(cutoffs[0]!);
    expect(cutoffs[0]).toBeLessThan(cutoffs[1]!);
    expect(cutoffs[1]).toBeLessThan(cutoffs[2]!);
  });

  it('sits 3 to 8 percent outside the isotropic Gaussian estimate: 40.77, 57.65 and 81.53 px', () => {
    // sigma = sqrt(order) / 2. The estimate is N * sigma / sqrt(2 ln 2), from the Gaussian transfer function.
    expect(gaussianCutoffEstimate(1)).toBeCloseTo(40.76744641382491, 9);
    expect(gaussianCutoffEstimate(Math.SQRT2)).toBeCloseTo(57.6538756217496, 9);
    expect(gaussianCutoffEstimate(2)).toBeCloseTo(81.53489282764983, 9);
    for (const [order, sigma] of [
      [4, 1],
      [8, Math.SQRT2],
      [16, 2],
    ] as const) {
      const ratio = siemensCutoffRadius(blurredSiemensStar(order)) / gaussianCutoffEstimate(sigma);
      expect(ratio).toBeGreaterThan(1.03);
      expect(ratio).toBeLessThan(1.08);
    }
  });

  it('is NaN when the cutoff is not located: no signal at the outer ring, a fraction out of range, a wrong size', () => {
    expect(siemensCutoffRadius(new Float32Array(N * N).fill(0.5))).toBeNaN();
    expect(siemensCutoffRadius(siemensStarImage(), 0)).toBeNaN();
    expect(siemensCutoffRadius(siemensStarImage(), 1)).toBeNaN();
    expect(siemensCutoffRadius(siemensStarImage(), Number.NaN)).toBeNaN();
    expect(siemensCutoffRadius(new Float32Array(100))).toBeNaN();
    // A fraction no ring of the sharp star ever falls under: scanned to the innermost ring, not located.
    expect(siemensCutoffRadius(siemensStarImage(), 1e-9)).toBeNaN();
  });

  it('scans down to ring 6 and no further: a synthetic star that holds its contrast to ring 7 is located at 6.73', () => {
    // 0.5 + cos(48 theta) from ring 7 outward, flat 0.5 inside. No chart has this: the sharp star already falls
    // under 0.5 at 13.5 px. It exists to put the cutoff on the innermost ring the scan examines, where the
    // interpolation is 6 + 0.5 / M(7). (Amplitude 1, not 0.375: a ring of 44 pixels holds 48 cycles, so the
    // harmonic of a pure cosine is read low there, 0.69 of the hard-edged star's.)
    const image = new Float32Array(N * N);
    for (let py = 0; py < N; py++) {
      for (let px = 0; px < N; px++) {
        const x = px + 0.5 - SIEMENS_CENTRE;
        const y = py + 0.5 - SIEMENS_CENTRE;
        image[py * N + px] = Math.sqrt(x * x + y * y) < 6.5 ? 0.5 : 0.5 + Math.cos(SIEMENS_CYCLES * Math.atan2(y, x));
      }
    }
    expect(ringModulation(image, 6)).toBe(0);
    for (let r = 7; r <= SIEMENS_RING_MAX; r++) expect(ringModulation(image, r)).toBeGreaterThanOrEqual(0.5);
    expect(ringModulation(image, 7)).toBeCloseTo(0.6871221621134016, 12);
    const cutoff = siemensCutoffRadius(image);
    expect(cutoff).toBeCloseTo(6 + 0.5 / ringModulation(image, 7), 12);
    expect(cutoff).toBeCloseTo(6.727672643336282, 12);
    expect(SIEMENS_RING_MIN).toBe(6);
  });

  it('moves to the inside of the fraction: a lower fraction reads a smaller radius, a higher one a larger', () => {
    const image = blurredSiemensStar(16);
    const half = siemensCutoffRadius(image, 0.5);
    expect(siemensCutoffRadius(image, 0.25)).toBeLessThan(half);
    expect(siemensCutoffRadius(image, 0.6)).toBeGreaterThan(half);
  });
});
