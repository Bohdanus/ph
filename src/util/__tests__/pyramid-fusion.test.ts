import { describe, expect, it } from 'vitest';

import {
  autoPyramidLevels,
  blendWithWeights,
  buildGaussianPyramid,
  buildLaplacianPyramid,
  collapseLaplacianPyramid,
  exposureWeights,
  expandPlane,
  focusWeights,
  fuseLayers,
  reducePlane,
  type FloatImage,
  type Plane,
} from '../pyramid-fusion.ts';

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPlane(width: number, height: number, seed: number): Plane {
  const random = mulberry32(seed);
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = random();
  return { width, height, data };
}

function gray(width: number, height: number, fill: (x: number, y: number) => number): FloatImage {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = fill(x, y);
  return { width, height, channels: 1, data };
}

function rgb(
  width: number,
  height: number,
  fill: (x: number, y: number) => readonly [number, number, number]
): FloatImage {
  const data = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(fill(x, y), (y * width + x) * 3);
  }
  return { width, height, channels: 3, data };
}

const maxAbsDifference = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  return worst;
};

describe('Laplacian pyramid', () => {
  it('reconstructs exactly (float rounding only) for odd, even and degenerate sizes', () => {
    for (const [width, height] of [
      [64, 64],
      [37, 29],
      [33, 8],
      [1, 17],
      [5, 5],
    ]) {
      const base = randomPlane(width, height, width * 31 + height);
      const levels = Math.min(6, Math.max(1, autoPyramidLevels(width, height) + 1));
      const pyramid = buildLaplacianPyramid(base, levels);
      expect(pyramid).toHaveLength(levels);
      const rebuilt = collapseLaplacianPyramid(pyramid);
      expect(rebuilt.width).toBe(width);
      expect(rebuilt.height).toBe(height);
      expect(maxAbsDifference(rebuilt.data, base.data)).toBeLessThan(1e-6);
    }
  });

  it('REDUCE halves with ceil and EXPAND preserves a constant', () => {
    const constant: Plane = { width: 9, height: 7, data: new Float32Array(63).fill(0.37) };
    const reduced = reducePlane(constant);
    expect([reduced.width, reduced.height]).toEqual([5, 4]);
    expect(maxAbsDifference(reduced.data, new Float32Array(20).fill(0.37))).toBeLessThan(1e-6);
    const expanded = expandPlane(reduced, 9, 7);
    expect(maxAbsDifference(expanded.data, constant.data)).toBeLessThan(1e-6);
  });

  it('Gaussian pyramid sizes follow ceil(n / 2)', () => {
    const pyramid = buildGaussianPyramid(randomPlane(37, 29, 3), 4);
    expect(pyramid.map((level) => [level.width, level.height])).toEqual([
      [37, 29],
      [19, 15],
      [10, 8],
      [5, 4],
    ]);
  });

  it('chooses at least one and at most eight levels', () => {
    expect(autoPyramidLevels(1, 1)).toBe(1);
    expect(autoPyramidLevels(64, 64)).toBe(5);
    expect(autoPyramidLevels(100000, 100000)).toBe(8);
  });
});

describe('fuseLayers', () => {
  const textured = (x: number, y: number): number =>
    0.5 + 0.3 * Math.sin(x * 0.7) * Math.cos(y * 0.5) + 0.1 * Math.sin(x * 0.11 + y * 0.13);

  it('fusing identical layers returns that layer for both modes', () => {
    const layer = rgb(40, 33, (x, y) => [textured(x, y), 0.6 * textured(y, x), 0.4 + 0.2 * Math.sin(x * 0.3)]);
    for (const mode of ['exposure', 'focus'] as const) {
      const fused = fuseLayers([layer, layer, layer], { mode });
      expect(fused.coverage.every((value) => value === 1)).toBe(true);
      expect(maxAbsDifference(fused.data, layer.data)).toBeLessThan(1e-5);
    }
  });

  it('a single layer is returned unchanged', () => {
    const layer = gray(30, 30, textured);
    expect(maxAbsDifference(fuseLayers([layer], { mode: 'focus' }).data, layer.data)).toBeLessThan(1e-5);
  });

  it('focus stack: the fused detail follows the sharp layer', () => {
    // Left half is sharp in layer A and blurred in layer B; right half is the other way round.
    const width = 96;
    const height = 64;
    const detail = (x: number, y: number): number => 0.5 + 0.35 * Math.sin(x * 1.3) * Math.sin(y * 1.1);
    const base = (x: number): number => 0.5 + 0.1 * Math.sin(x * 0.05);
    const sharpLeft = gray(width, height, (x, y) => (x < width / 2 ? detail(x, y) : base(x)));
    const sharpRight = gray(width, height, (x, y) => (x < width / 2 ? base(x) : detail(x, y)));
    const fused = fuseLayers([sharpLeft, sharpRight], { mode: 'focus', levels: 3 });
    const expected = gray(width, height, (x, y) => detail(x, y));
    // Away from the seam each half should match the detailed layer far better than the flat one.
    let fusedError = 0;
    let flatError = 0;
    let samples = 0;
    for (let y = 4; y < height - 4; y++) {
      for (const x of [...Array(20).keys()].map((k) => k + 12).concat([...Array(20).keys()].map((k) => k + 64))) {
        fusedError += Math.abs(fused.data[y * width + x] - expected.data[y * width + x]);
        flatError += Math.abs(base(x) - expected.data[y * width + x]);
        samples++;
      }
    }
    expect(fusedError / samples).toBeLessThan(0.1 * (flatError / samples));
    expect(fused.coverage.every((value) => value === 1)).toBe(true);
  });

  it('focus weights are larger for the sharper copy of the same scene', () => {
    const sharp = gray(48, 48, (x, y) => (x < 24 ? 0.2 : 0.8) + 0.05 * Math.sin(y));
    const soft = gray(48, 48, (x, y) => 0.5 + 0.3 * Math.tanh((x - 24) / 4) + 0.05 * Math.sin(y));
    const sharpWeights = focusWeights(sharp);
    const softWeights = focusWeights(soft);
    const at = 24 * 48 + 24;
    expect(sharpWeights[at]).toBeGreaterThan(softWeights[at]);
  });

  it('step edge: fused edge is as narrow as the sharp layer, with no ghost or halo', () => {
    const width = 128;
    const height = 32;
    const edgeAt = 64;
    const low = 0.2;
    const high = 0.8;
    const sharp = gray(width, height, (x) => (x < edgeAt ? low : high));
    const soft = gray(width, height, (x) => low + (high - low) * (0.5 + 0.5 * Math.tanh((x - edgeAt + 0.5) / 4)));
    const fused = fuseLayers([sharp, soft], { mode: 'focus', clamp: false });
    const row = 16 * width;
    const transition = (data: ArrayLike<number>): number => {
      const lowThreshold = low + 0.1 * (high - low);
      const highThreshold = low + 0.9 * (high - low);
      let first = -1;
      let last = -1;
      for (let x = 0; x < width; x++) {
        const value = data[row + x];
        if (value > lowThreshold && first < 0) first = x;
        if (value < highThreshold) last = x;
      }
      return last - first + 1;
    };
    const sharpWidth = transition(sharp.data);
    const fusedWidth = transition(fused.data);
    expect(fusedWidth - sharpWidth).toBeLessThanOrEqual(1);
    // Overshoot (halo) measured against the two plateaus.
    let overshoot = 0;
    for (let x = 0; x < width; x++)
      overshoot = Math.max(overshoot, low - fused.data[row + x], fused.data[row + x] - high);
    expect(overshoot).toBeLessThan(0.02);
    // The soft layer leaves a low-level tail inside the plateaus (measured about 3.5 percent of the
    // step, a few pixels wide); bound it so a regression is visible.
    let tail = 0;
    for (let x = 0; x < width; x++) {
      const plateau = x < edgeAt ? low : high;
      tail = Math.max(tail, Math.abs(fused.data[row + x] - plateau));
    }
    expect(tail).toBeLessThan(0.05 * (high - low));
    // Far from the edge the plateaus are untouched (no ghost).
    expect(Math.abs(fused.data[row + 4] - low)).toBeLessThan(0.01);
    expect(Math.abs(fused.data[row + width - 5] - high)).toBeLessThan(0.01);
  });

  it('exposure stack stays within the [0, 1] range and prefers well-exposed pixels', () => {
    const width = 64;
    const height = 48;
    const scene = (x: number, y: number): number => 0.5 + 0.45 * Math.sin(x * 0.12) * Math.cos(y * 0.09);
    const expose = (gain: number) =>
      rgb(width, height, (x, y) => {
        const value = Math.min(1, Math.max(0, scene(x, y) * gain));
        return [value, value * 0.9, value * 0.8];
      });
    const layers = [expose(0.35), expose(1), expose(2.6)];
    const fused = fuseLayers(layers, { mode: 'exposure' });
    for (const value of fused.data) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    // Un-clamped Laplacian blending may ring slightly but must stay close to the range.
    const raw = fuseLayers(layers, { mode: 'exposure', clamp: false });
    for (const value of raw.data) {
      expect(value).toBeGreaterThan(-0.1);
      expect(value).toBeLessThan(1.1);
    }
    // The saturated bright layer (gain 2.6) is clipped to 1 almost everywhere; the fusion must not be.
    let clipped = 0;
    for (let i = 0; i < width * height; i++) if (fused.data[i * 3] > 0.98) clipped++;
    expect(clipped / (width * height)).toBeLessThan(0.1);
  });

  it('exposure weights favour a mid-tone, textured pixel over a clipped one', () => {
    const mid = rgb(16, 16, (x) => [0.5 + 0.1 * Math.sin(x), 0.45, 0.4]);
    const clipped = rgb(16, 16, () => [1, 1, 1]);
    expect(exposureWeights(mid)[8 * 16 + 8]).toBeGreaterThan(exposureWeights(clipped)[8 * 16 + 8]);
  });

  describe('weight measures', () => {
    // Interior pixel of a 3x3 image: centre (0.6, 0.5, 0.3) among four-neighbours (0.5, 0.5, 0.5).
    // Mertens measures worked out by hand for the centre pixel:
    //   contrast        |3x3 Laplacian of Rec. 709 luma| = |4 * 0.5 - 4 * 0.50682| = 0.02728
    //   saturation      standard deviation of (0.6, 0.5, 0.3) = 0.124722
    //   wellExposedness exp(-0.1^2 / 0.08) * exp(0) * exp(-0.2^2 / 0.08) = exp(-0.625) = 0.535261
    const layer = rgb(3, 3, (x, y) => (x === 1 && y === 1 ? [0.6, 0.5, 0.3] : [0.5, 0.5, 0.5]));
    const centre = 4;
    const only = (measure: 'contrast' | 'saturation' | 'wellExposedness', extra = {}) => ({
      contrast: 0,
      saturation: 0,
      wellExposedness: 0,
      floor: 0,
      [measure]: 1,
      ...extra,
    });

    it('each exposure measure is its Mertens definition when it is the only one switched on', () => {
      expect(exposureWeights(layer, only('contrast'))[centre]).toBeCloseTo(0.02728, 5);
      expect(exposureWeights(layer, only('saturation'))[centre]).toBeCloseTo(0.124722, 5);
      expect(exposureWeights(layer, only('wellExposedness'))[centre]).toBeCloseTo(0.535261, 5);
    });

    it('the measures multiply, their exponents apply, and sigma widens the well-exposedness Gaussian', () => {
      const product = 0.02728 * 0.124722 * 0.535261;
      expect(exposureWeights(layer, { floor: 0 })[centre]).toBeCloseTo(product, 6);
      expect(exposureWeights(layer)[centre]).toBeCloseTo(product, 5); // default exponents 1, floor 1e-6
      expect(exposureWeights(layer, only('contrast', { contrast: 2 }))[centre]).toBeCloseTo(0.02728 ** 2, 6);
      // sigma 0.1: exp(-0.1^2 / 0.02) * exp(-0.2^2 / 0.02) = exp(-2.5)
      expect(exposureWeights(layer, only('wellExposedness', { sigma: 0.1 }))[centre]).toBeCloseTo(Math.exp(-2.5), 5);
    });

    it('focus weight is the local RMS Laplacian raised to an exponent that defaults to 2', () => {
      // A single bright pixel in a dark 3x3 image: Laplacian -4 at the centre, no smoothing window.
      const spike = gray(3, 3, (x, y) => (x === 1 && y === 1 ? 1 : 0));
      const base = { window: 0, floor: 0 };
      expect(focusWeights(spike, base)[centre]).toBeCloseTo(16, 4); // 4 ** 2
      expect(focusWeights(spike, { ...base, exponent: 1 })[centre]).toBeCloseTo(4, 4);
      expect(focusWeights(spike, { ...base, exponent: 3 })[centre]).toBeCloseTo(64, 3);
    });

    it('a fourth channel is treated as a colour channel, not as alpha (alpha is not ignored by fusion)', () => {
      const withAlpha = (alpha: number): FloatImage => {
        const data = new Float32Array(16 * 16 * 4);
        for (let i = 0; i < 256; i++) data.set([0.5 + 0.1 * Math.sin(i % 16), 0.45, 0.4, alpha], i * 4);
        return { width: 16, height: 16, channels: 4, data };
      };
      const at = 8 * 16 + 8;
      // Same RGB, different alpha: the saturation spread and the well-exposedness product see it.
      expect(exposureWeights(withAlpha(0.5))[at]).toBeGreaterThan(2 * exposureWeights(withAlpha(1))[at]);
      // And the alpha plane is blended like colour: the result lies strictly between the inputs.
      const fused = fuseLayers([withAlpha(1), withAlpha(0.5)], { mode: 'exposure' });
      const alpha = fused.data[at * 4 + 3];
      expect(alpha).toBeGreaterThan(0.5);
      expect(alpha).toBeLessThan(1);
    });
  });

  it('is deterministic', () => {
    const a = rgb(33, 21, (x, y) => [textured(x, y), textured(y, x), 0.5]);
    const b = rgb(33, 21, (x, y) => [textured(x * 1.1, y), textured(y, x * 0.9), 0.4]);
    const first = fuseLayers([a, b], { mode: 'exposure' });
    const second = fuseLayers([a, b], { mode: 'exposure' });
    expect(Array.from(second.data)).toEqual(Array.from(first.data));
    expect(Array.from(second.coverage)).toEqual(Array.from(first.coverage));
  });

  it('ignores invalid pixels and reports coverage', () => {
    const width = 32;
    const height = 32;
    const reference = gray(width, height, (x, y) => textured(x, y));
    const validA = new Uint8Array(width * height).fill(1);
    const validB = new Uint8Array(width * height).fill(1);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < 8; x++) validA[y * width + x] = 0; // A missing on the left strip
      for (let x = 24; x < width; x++) validB[y * width + x] = 0; // B missing on the right strip
    }
    const a: FloatImage = { ...gray(width, height, () => 9), valid: validA }; // garbage in invalid area must not leak
    const aData = new Float32Array(reference.data);
    for (let i = 0; i < aData.length; i++) if (validA[i] === 0) aData[i] = 9;
    const bData = new Float32Array(reference.data);
    for (let i = 0; i < bData.length; i++) if (validB[i] === 0) bData[i] = -9;
    const fused = fuseLayers(
      [
        { ...a, data: aData },
        { ...reference, data: bData, valid: validB },
      ],
      { mode: 'focus' }
    );
    expect(fused.coverage.every((value) => value === 1)).toBe(true);
    for (const value of fused.data) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    // Where a single layer is valid (far inside its strip) the output is that layer.
    expect(Math.abs(fused.data[10 * width + 2] - reference.data[10 * width + 2])).toBeLessThan(0.15);
    expect(Math.abs(fused.data[10 * width + 29] - reference.data[10 * width + 29])).toBeLessThan(0.15);

    const none = fuseLayers([{ ...a, valid: new Uint8Array(width * height) }], { mode: 'focus' });
    expect(none.coverage.every((value) => value === 0)).toBe(true);
    expect(none.data.every((value) => value === 0)).toBe(true);
  });

  it('blendWithWeights takes a hard mask and honours the level count', () => {
    const left = gray(32, 32, () => 0.2);
    const right = gray(32, 32, () => 0.8);
    const mask = new Float32Array(32 * 32);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) mask[y * 32 + x] = x < 16 ? 1 : 0;
    const inverse = mask.map((value) => 1 - value);
    const blended = blendWithWeights([left, right], [mask, inverse], { levels: 4 });
    expect(blended.levels).toBe(4);
    expect(Math.abs(blended.data[5 * 32 + 1] - 0.2)).toBeLessThan(0.02);
    expect(Math.abs(blended.data[5 * 32 + 30] - 0.8)).toBeLessThan(0.02);
    // The seam is a smooth monotone transition, not a jump.
    const seam = Array.from({ length: 32 }, (_, x) => blended.data[5 * 32 + x]);
    for (let x = 1; x < 32; x++) expect(seam[x]).toBeGreaterThanOrEqual(seam[x - 1] - 1e-4);
  });

  it('rejects malformed input as a caller error', () => {
    const layer = gray(8, 8, () => 0.5);
    expect(() => fuseLayers([], { mode: 'focus' })).toThrow(RangeError);
    expect(() => fuseLayers([layer, gray(9, 8, () => 0.5)], { mode: 'focus' })).toThrow(RangeError);
    expect(() => fuseLayers([{ ...layer, data: new Float32Array(3) }], { mode: 'exposure' })).toThrow(RangeError);
    expect(() => blendWithWeights([layer], [], {})).toThrow(RangeError);
    expect(() => blendWithWeights([layer], [new Float32Array(3)], {})).toThrow(RangeError);
  });
});
