import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  blurredSlantedEdge,
  edgeSpreadFunction,
  ESF_OVERSAMPLING,
  riseDistance,
  SLANTED_EDGE_HIGH,
  SLANTED_EDGE_LOW,
  SLANTED_EDGE_ROI,
  SLANTED_EDGE_RUN,
  SLANTED_EDGE_SIZE,
  slantedEdgeAngleDegrees,
  slantedEdgeImage,
} from '../chart-slanted-edge.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

const N = SLANTED_EDGE_SIZE;

/**
 * Expected values come from outside the code under test:
 *  - the digest, the pixel values and the blurred rise distances from an independent Python
 *    implementation written from the chart's description;
 *  - the unblurred rise from geometry: a unit pixel projected onto the edge normal is the sum of
 *    two uniform distributions of widths 11/sqrt(122) and 1/sqrt(122), a trapezoid whose CDF is the
 *    ESF; its 10 to 90 percent rise is 0.796715 px (bisection on the closed-form CDF).
 */
describe('slanted-edge chart: the image', () => {
  it('states its angle: atan(1/11) = 5.19443 degrees from vertical', () => {
    expect(SLANTED_EDGE_RUN).toBe(11);
    expect(slantedEdgeAngleDegrees()).toBeCloseTo(5.194428907734806, 12);
  });

  it('has the exact bytes: the digest matches the independent implementation', () => {
    expect(sha256(slantedEdgeImage())).toBe('b291f52d1526f1dc75ab6e7e00f894b5ebc2190e83b810bda5947e702002263b');
    expect(sha256(slantedEdgeImage())).toBe(sha256(slantedEdgeImage()));
  });

  it('is 128 x 128 float32 on a 0.125 .. 0.875 step', () => {
    const image = slantedEdgeImage();
    expect(image).toHaveLength(N * N);
    expect(image).toBeInstanceOf(Float32Array);
    expect([SLANTED_EDGE_LOW, SLANTED_EDGE_HIGH]).toEqual([0.125, 0.875]);
    expect(Math.min(...image)).toBe(0.125);
    expect(Math.max(...image)).toBe(0.875);
  });

  it('is low on the left, high on the right and exactly the plateau values far from the edge', () => {
    const image = slantedEdgeImage();
    for (const [x, y] of [
      [0, 0],
      [0, 127],
      [10, 64],
      [63, 64],
    ] as const) {
      expect(image[y * N + x]).toBe(0.125);
    }
    for (const [x, y] of [
      [127, 127],
      [127, 0],
      [70, 127],
      [65, 64],
      [64, 0],
    ] as const) {
      expect(image[y * N + x]).toBe(0.875);
    }
  });

  it('holds the area coverage of the edge pixels: 245/256 at (64, 64) and 198/256 at (58, 0)', () => {
    const image = slantedEdgeImage();
    expect(image[64 * N + 64]).toBe(0.125 + 0.75 * (245 / 256));
    expect(image[64 * N + 64]).toBe(0.8427734375);
    expect(image[0 * N + 58]).toBe(0.705078125);
  });

  it('moves the edge one pixel to the right every 11 rows (the stated slope)', () => {
    const image = slantedEdgeImage();
    /** The x of the only pixel in row y that is neither plateau value. */
    const edgeColumn = (y: number) => {
      const partial: number[] = [];
      for (let x = 0; x < N; x++) {
        const v = image[y * N + x]!;
        if (v !== 0.125 && v !== 0.875) partial.push(x);
      }
      expect(partial).toHaveLength(1);
      return partial[0]!;
    };
    expect(edgeColumn(0)).toBe(58);
    expect(edgeColumn(64)).toBe(64);
    expect(edgeColumn(127)).toBe(69);
    // Rows 0 to 127 are 127 rows apart, and 127 / 11 = 11.5 pixels across: x runs from 58.2 to 69.8.
    expect(edgeColumn(127) - edgeColumn(0)).toBe(11);
  });

  it('takes only the 257 coverage levels the 16 x 16 sampling grid allows', () => {
    const image = slantedEdgeImage();
    const step = 0.75 / 256;
    for (const v of image) {
      const k = (v - 0.125) / step;
      expect(Math.abs(k - Math.round(k))).toBeLessThan(1e-9);
    }
  });

  it('has half its area high, to within the tie rule: the mean matches the independent run', () => {
    const image = slantedEdgeImage();
    const mean = image.reduce((a, b) => a + b, 0) / image.length;
    // Expected high fraction from the independent run: 2,097,059 of 4,194,304 samples.
    expect(mean).toBeCloseTo(0.125 + 0.75 * (2097059 / 4194304), 6);
  });
});

describe('slanted-edge chart: the edge-spread function', () => {
  const esf = edgeSpreadFunction(slantedEdgeImage());

  it('has 413 bins of 0.25 px, ascending, each with at least two pixels', () => {
    expect(ESF_OVERSAMPLING).toBe(4);
    expect(esf.distance).toHaveLength(413);
    expect(esf.value).toHaveLength(413);
    expect(esf.count).toHaveLength(413);
    for (let i = 1; i < esf.distance.length; i++) expect(esf.distance[i]! - esf.distance[i - 1]!).toBeGreaterThan(0);
    expect(Math.min(...esf.count)).toBeGreaterThanOrEqual(2);
    expect(esf.count.reduce((a, b) => a + b, 0)).toBe(96 * 96);
  });

  it('runs from the low plateau to the high plateau and passes through the middle at distance 0', () => {
    expect(esf.value[0]).toBe(0.125);
    expect(esf.value[esf.value.length - 1]).toBe(0.875);
    const zero = esf.distance.indexOf(0);
    expect(zero).toBeGreaterThanOrEqual(0);
    expect(esf.value[zero]).toBeGreaterThan(0.45);
    expect(esf.value[zero]).toBeLessThan(0.55);
  });

  it('measures the unblurred rise as 0.8089 px: within 0.05 px of the geometric 0.7967 (strict, CPU)', () => {
    const rise = riseDistance(esf);
    expect(rise).toBeCloseTo(0.8088715366226438, 9); // the independent implementation, same binning
    expect(Math.abs(rise - 0.796714565174163)).toBeLessThan(0.05); // geometry
  });

  it('measures a blurred edge as wider, in the order of the blur, matching the independent values', () => {
    const rises = [4, 8, 16].map((order) => riseDistance(edgeSpreadFunction(blurredSlantedEdge(order))));
    expect(rises[0]).toBeCloseTo(2.698503942982283, 6);
    expect(rises[1]).toBeCloseTo(3.832056801010375, 6);
    expect(rises[2]).toBeCloseTo(5.247623921738214, 6);
    expect(rises[0]!).toBeGreaterThan(riseDistance(esf));
    expect(rises[1]!).toBeGreaterThan(rises[0]!);
    expect(rises[2]!).toBeGreaterThan(rises[1]!);
  });

  it('agrees with the Gaussian rule 2 * 1.2816 * sigma (sigma^2 = order / 4 + 1/12) to within 0.15 px', () => {
    for (const order of [4, 8, 16]) {
      const rise = riseDistance(edgeSpreadFunction(blurredSlantedEdge(order)));
      const theory = 2 * 1.2816 * Math.sqrt(order / 4 + 1 / 12);
      expect(Math.abs(rise - theory)).toBeLessThan(0.15);
    }
  });

  it('negative control: the mirrored chart (opposite slant) does not match this geometry and measures wider', () => {
    const image = slantedEdgeImage();
    const mirrored = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) mirrored[y * N + x] = image[y * N + (N - 1 - x)]!;
    // The mirror also swaps low and high sides; flip the values so the step still rises left to right.
    const flipped = mirrored.map((v) => SLANTED_EDGE_LOW + SLANTED_EDGE_HIGH - v);
    const wrong = riseDistance(edgeSpreadFunction(flipped));
    expect(wrong).toBeGreaterThan(riseDistance(esf) + 1);
  });

  it('measures the ESF only over the region of interest', () => {
    const image = slantedEdgeImage().slice();
    // Corrupt a pixel outside the ROI: the ESF must not change.
    image[2 * N + 2] = 0.5;
    expect(riseDistance(edgeSpreadFunction(image))).toBe(riseDistance(esf));
    // Corrupt one inside the ROI: it must.
    image[SLANTED_EDGE_ROI.y * N + SLANTED_EDGE_ROI.x + 50] = 0.5;
    expect(edgeSpreadFunction(image).value).not.toEqual(esf.value);
  });
});

describe('slanted-edge chart: refusing what it cannot measure', () => {
  it('gives an empty ESF and a NaN rise for an image of the wrong size, a bad region or a non-finite value', () => {
    const image = slantedEdgeImage();
    const empty = { distance: [], value: [], count: [] };
    expect(edgeSpreadFunction(image.slice(1))).toEqual(empty);
    expect(edgeSpreadFunction(image, 64)).toEqual(empty);
    expect(edgeSpreadFunction(image, 0)).toEqual(empty);
    expect(edgeSpreadFunction(image, N, { x: 100, y: 16, width: 96, height: 96 })).toEqual(empty);
    expect(edgeSpreadFunction(image, N, { x: -1, y: 16, width: 96, height: 96 })).toEqual(empty);
    expect(edgeSpreadFunction(image, N, { x: 16, y: 16, width: 0, height: 96 })).toEqual(empty);
    const bad = image.slice();
    bad[64 * N + 64] = Number.NaN;
    expect(edgeSpreadFunction(bad)).toEqual(empty);
    expect(riseDistance(empty)).toBeNaN();
  });

  it('computes the rise of a hand-made ESF exactly: 0 to 1 over ten pixels is 8 between 10 and 90 percent', () => {
    const esf = {
      distance: [0, 2, 4, 6, 8, 10],
      value: [0, 0.2, 0.4, 0.6, 0.8, 1],
      count: [1, 1, 1, 1, 1, 1],
    };
    expect(riseDistance(esf, { low: 0, high: 1 })).toBeCloseTo(8, 12);
    expect(riseDistance(esf, { low: 0, high: 1, from: 0.2, to: 0.8 })).toBeCloseTo(6, 12);
  });

  it('is NaN when the ESF never reaches a level or the levels are out of order', () => {
    const flat = { distance: [0, 1, 2], value: [0.5, 0.5, 0.5], count: [1, 1, 1] };
    expect(riseDistance(flat)).toBeNaN();
    const ramp = { distance: [0, 1], value: [0, 1], count: [1, 1] };
    expect(riseDistance(ramp, { low: 0, high: 1, from: 0.9, to: 0.1 })).toBeNaN();
    expect(riseDistance(ramp, { low: 0, high: 1, from: 0.5, to: 0.5 })).toBeNaN();
    expect(riseDistance({ distance: [0], value: [0], count: [1] })).toBeNaN();
  });
});
