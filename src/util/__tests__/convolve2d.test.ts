import { describe, expect, it } from 'vitest';

import { convolve2d, passthroughFlags, resolveBoundaryIndex, type BoundaryMode } from '../convolve2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { flipPsf, gaussianPsf, identityPsf, normalizePsf, psfOrigin, type Psf } from '../psf.ts';

const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const randomImage = (width: number, height: number, channels: number, seed: number): FloatImage => {
  const r = rng(seed);
  const data = new Float32Array(width * height * channels);
  for (let i = 0; i < data.length; i++) data[i] = r();
  return { width, height, channels, data };
};

const randomPsf = (width: number, height: number, seed: number): Psf => {
  const r = rng(seed);
  const taps = Array.from({ length: width * height }, () => r() + 0.01);
  return normalizePsf(width, height, taps);
};

const constantImage = (width: number, height: number, channels: number, value: number): FloatImage => ({
  width,
  height,
  channels,
  data: new Float32Array(width * height * channels).fill(value),
});

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

const BOUNDARIES: BoundaryMode[] = ['periodic', 'replicate', 'reflect', 'zero'];
const NON_ZERO_BOUNDARIES: BoundaryMode[] = ['periodic', 'replicate', 'reflect'];

const impulseImage = (width: number, height: number, x: number, y: number): FloatImage => {
  const data = new Float32Array(width * height);
  data[y * width + x] = 1;
  return { width, height, channels: 1, data };
};

describe('resolveBoundaryIndex', () => {
  it('maps in-range indices to themselves under every model', () => {
    for (const b of BOUNDARIES) for (let i = 0; i < 5; i++) expect(resolveBoundaryIndex(i, 5, b)).toBe(i);
  });

  it('periodic wraps, including far and negative offsets', () => {
    expect([-1, -5, -6, 5, 7, 12, -11].map((i) => resolveBoundaryIndex(i, 5, 'periodic'))).toEqual([
      4, 0, 4, 0, 2, 2, 4,
    ]);
  });

  it('replicate clamps', () => {
    expect([-100, -1, 5, 99].map((i) => resolveBoundaryIndex(i, 5, 'replicate'))).toEqual([0, 0, 4, 4]);
  });

  it('reflect is half-sample symmetric with period 2n', () => {
    expect([-1, -2, -5, -6, -7, 5, 6, 9, 10, 11].map((i) => resolveBoundaryIndex(i, 5, 'reflect'))).toEqual([
      0, 1, 4, 4, 3, 4, 3, 0, 0, 1,
    ]);
    expect(resolveBoundaryIndex(-3, 1, 'reflect')).toBe(0);
  });

  it('zero returns -1 outside only', () => {
    expect([-1, 5, 100].map((i) => resolveBoundaryIndex(i, 5, 'zero'))).toEqual([-1, -1, -1]);
    expect(resolveBoundaryIndex(2, 5, 'zero')).toBe(2);
  });
});

describe('convolve2d identity and constants', () => {
  it('the identity PSF is the identity under every boundary and mode', () => {
    const img = randomImage(7, 5, 3, 1);
    for (const boundary of BOUNDARIES) {
      for (const mode of ['convolution', 'correlation'] as const) {
        const out = convolve2d(img, identityPsf(), { boundary, mode });
        expect(maxAbsDiff(out.data, img.data)).toBe(0);
      }
    }
  });

  it('a centred impulse kernel of any odd size is the identity', () => {
    const img = randomImage(6, 6, 1, 2);
    const k: Psf = { width: 5, height: 3, data: new Float32Array(15) };
    k.data[1 * 5 + 2] = 1;
    for (const boundary of BOUNDARIES) expect(maxAbsDiff(convolve2d(img, k, { boundary }).data, img.data)).toBe(0);
  });

  it('a constant field is preserved by a normalised PSF under every non-zero boundary', () => {
    const psfs = [gaussianPsf(1.4), randomPsf(3, 3, 3), randomPsf(4, 2, 4), randomPsf(5, 1, 5), randomPsf(2, 5, 6)];
    for (const psf of psfs) {
      for (const boundary of NON_ZERO_BOUNDARIES) {
        for (const mode of ['convolution', 'correlation'] as const) {
          const img = constantImage(9, 6, 2, 0.625);
          const out = convolve2d(img, psf, { boundary, mode });
          expect(maxAbsDiff(out.data, img.data)).toBeLessThan(1e-6);
        }
      }
    }
  });

  it('zero boundary is the one model that darkens a constant, only near the border', () => {
    const img = constantImage(11, 11, 1, 1);
    const out = convolve2d(img, gaussianPsf(1.5), { boundary: 'zero' });
    expect(out.data[5 * 11 + 5]).toBeCloseTo(1, 3);
    expect(out.data[0]).toBeLessThan(0.5);
    expect(out.data[0]).toBeGreaterThan(0);
  });

  it('preserves the total mass of a periodic image and is linear', () => {
    const a = randomImage(8, 5, 1, 7);
    const b = randomImage(8, 5, 1, 8);
    const psf = randomPsf(3, 5, 9);
    const sum = (v: Float32Array): number => v.reduce((s, x) => s + x, 0);
    expect(sum(convolve2d(a, psf).data)).toBeCloseTo(sum(a.data), 3);
    const ab: FloatImage = { ...a, data: a.data.map((v, i) => 2 * v - 3 * b.data[i]) };
    const lhs = convolve2d(ab, psf).data;
    const ca = convolve2d(a, psf).data;
    const cb = convolve2d(b, psf).data;
    const rhs = ca.map((v, i) => 2 * v - 3 * cb[i]);
    expect(maxAbsDiff(lhs, rhs)).toBeLessThan(1e-5);
  });
});

describe('convolve2d orientation', () => {
  // Asymmetric 3x3 kernel: weight at offset (+1, 0) [right], 0.25 at (0, -1) [up], 0.25 centre.
  const asym = (): Psf => {
    const data = new Float32Array(9);
    data[1 * 3 + 2] = 0.5;
    data[0 * 3 + 1] = 0.25;
    data[1 * 3 + 1] = 0.25;
    return { width: 3, height: 3, data };
  };

  it('convolving an impulse reproduces the kernel at the impulse (kernel as written, x right y down)', () => {
    const out = convolve2d(impulseImage(7, 7, 3, 3), asym(), { boundary: 'zero' });
    expect(out.data[3 * 7 + 3]).toBeCloseTo(0.25, 7); // centre
    expect(out.data[3 * 7 + 4]).toBeCloseTo(0.5, 7); // right of the impulse
    expect(out.data[2 * 7 + 3]).toBeCloseTo(0.25, 7); // above the impulse
    expect(out.data.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 6);
  });

  it('correlating an impulse reproduces the FLIPPED kernel', () => {
    const out = convolve2d(impulseImage(7, 7, 3, 3), asym(), { boundary: 'zero', mode: 'correlation' });
    expect(out.data[3 * 7 + 2]).toBeCloseTo(0.5, 7); // left
    expect(out.data[4 * 7 + 3]).toBeCloseTo(0.25, 7); // below
    expect(out.data[3 * 7 + 4]).toBe(0);
  });

  it('a tap at offset d0 translates the image by +d0 under convolution and -d0 under correlation', () => {
    const k: Psf = { width: 3, height: 3, data: new Float32Array(9) };
    k.data[2 * 3 + 0] = 1; // offset (-1, +1)
    const img = impulseImage(5, 5, 2, 2);
    const conv = convolve2d(img, k, { boundary: 'periodic' });
    expect(conv.data[3 * 5 + 1]).toBe(1);
    const corr = convolve2d(img, k, { boundary: 'periodic', mode: 'correlation' });
    expect(corr.data[1 * 5 + 3]).toBe(1);
  });

  it('correlation with k equals convolution with flipPsf(k), for odd and even kernels, every boundary', () => {
    const img = randomImage(6, 5, 2, 11);
    for (const k of [randomPsf(3, 3, 12), randomPsf(5, 3, 13), randomPsf(4, 2, 14), randomPsf(2, 3, 15)]) {
      for (const boundary of BOUNDARIES) {
        const a = convolve2d(img, k, { boundary, mode: 'correlation' });
        const b = convolve2d(img, flipPsf(k), { boundary, mode: 'convolution' });
        expect(maxAbsDiff(a.data, b.data)).toBeLessThan(1e-6);
      }
    }
  });

  it('an even kernel puts its origin at floor(size / 2): a lone tap there is the identity', () => {
    const k: Psf = { width: 4, height: 2, data: new Float32Array(8) };
    k.data[psfOrigin(2) * 4 + psfOrigin(4)] = 1;
    const img = randomImage(5, 5, 1, 16);
    expect(maxAbsDiff(convolve2d(img, k).data, img.data)).toBe(0);
  });
});

describe('convolve2d boundaries', () => {
  // 3x1 kernel with the tap at offset -1: convolution reads x(p + 1).
  const left: Psf = { width: 3, height: 1, data: new Float32Array([1, 0, 0]) };
  const row = (vals: number[]): FloatImage => ({
    width: vals.length,
    height: 1,
    channels: 1,
    data: new Float32Array(vals),
  });

  it('reads outside the image according to each model', () => {
    const img = row([1, 2, 3, 4, 5]);
    expect(Array.from(convolve2d(img, left, { boundary: 'periodic' }).data)).toEqual([2, 3, 4, 5, 1]);
    expect(Array.from(convolve2d(img, left, { boundary: 'replicate' }).data)).toEqual([2, 3, 4, 5, 5]);
    expect(Array.from(convolve2d(img, left, { boundary: 'reflect' }).data)).toEqual([2, 3, 4, 5, 5]);
    expect(Array.from(convolve2d(img, left, { boundary: 'zero' }).data)).toEqual([2, 3, 4, 5, 0]);
  });

  it('reflect and replicate differ one sample further out', () => {
    const wide: Psf = { width: 5, height: 1, data: new Float32Array([1, 0, 0, 0, 0]) }; // reads x(p + 2)
    const img = row([1, 2, 3, 4, 5]);
    expect(Array.from(convolve2d(img, wide, { boundary: 'replicate' }).data)).toEqual([3, 4, 5, 5, 5]);
    expect(Array.from(convolve2d(img, wide, { boundary: 'reflect' }).data)).toEqual([3, 4, 5, 5, 4]);
    expect(Array.from(convolve2d(img, wide, { boundary: 'periodic' }).data)).toEqual([3, 4, 5, 1, 2]);
  });

  it('supports kernels larger than the image under every model (periodic folds)', () => {
    const img = row([1, 2, 3]);
    const k = randomPsf(9, 1, 21);
    for (const boundary of BOUNDARIES) {
      const out = convolve2d(img, k, { boundary });
      for (const v of out.data) expect(Number.isFinite(v)).toBe(true);
    }
    // Periodic: result equals folding the kernel onto the 3-periodic grid.
    const out = convolve2d(img, k, { boundary: 'periodic' });
    const o = psfOrigin(9);
    for (let p = 0; p < 3; p++) {
      let expected = 0;
      for (let i = 0; i < 9; i++) expected += k.data[i] * img.data[(((p - (i - o)) % 3) + 3) % 3];
      expect(out.data[p]).toBeCloseTo(expected, 6);
    }
    const c = convolve2d({ width: 3, height: 1, channels: 1, data: new Float32Array(3).fill(2) }, k, {
      boundary: 'reflect',
    });
    for (const v of c.data) expect(v).toBeCloseTo(2, 6);
  });

  it('handles 1x1 images', () => {
    const img = constantImage(1, 1, 1, 0.5);
    for (const b of NON_ZERO_BOUNDARIES)
      expect(convolve2d(img, gaussianPsf(1), { boundary: b }).data[0]).toBeCloseTo(0.5, 6);
  });
});

describe('convolve2d channels and validation', () => {
  it('convolves channels independently and never touches passthrough channels (alpha)', () => {
    const img = randomImage(6, 4, 4, 31);
    const psf = gaussianPsf(1);
    const out = convolve2d(img, psf, { boundary: 'reflect', passthroughChannels: [3] });
    for (let p = 3; p < out.data.length; p += 4) expect(out.data[p]).toBe(img.data[p]);
    // Channel 1 alone, as a one-channel image, gives the same answer.
    const one: FloatImage = { width: 6, height: 4, channels: 1, data: img.data.filter((_, i) => i % 4 === 1) };
    const ref = convolve2d(one, psf, { boundary: 'reflect' });
    for (let i = 0; i < ref.data.length; i++) expect(out.data[i * 4 + 1]).toBe(ref.data[i]);
    // Without passthrough alpha IS convolved: this module has no alpha policy.
    const all = convolve2d(img, psf, { boundary: 'reflect' });
    expect(
      maxAbsDiff(
        all.data.filter((_, i) => i % 4 === 3),
        img.data.filter((_, i) => i % 4 === 3)
      )
    ).toBeGreaterThan(1e-3);
  });

  it('does not mutate its inputs and is deterministic', () => {
    const img = randomImage(5, 5, 1, 41);
    const copy = new Float32Array(img.data);
    const psf = randomPsf(3, 3, 42);
    const a = convolve2d(img, psf);
    const b = convolve2d(img, psf);
    expect(Array.from(img.data)).toEqual(Array.from(copy));
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
    expect(a.data).not.toBe(img.data);
  });

  it('rejects malformed images, kernels and passthrough lists', () => {
    const psf = identityPsf();
    expect(() => convolve2d({ width: 0, height: 1, channels: 1, data: new Float32Array(0) }, psf)).toThrow(RangeError);
    expect(() => convolve2d({ width: 2, height: 2, channels: 0, data: new Float32Array(0) }, psf)).toThrow(RangeError);
    expect(() => convolve2d({ width: 2, height: 2, channels: 1, data: new Float32Array(3) }, psf)).toThrow(RangeError);
    expect(() => convolve2d(randomImage(2, 2, 1, 1), { width: 1, height: 1, data: new Float32Array([2]) })).toThrow(
      /sums to/
    );
    expect(() => convolve2d(randomImage(2, 2, 1, 1), psf, { passthroughChannels: [1] })).toThrow(RangeError);
    expect(() => passthroughFlags(3, [0.5])).toThrow(RangeError);
    expect(Array.from(passthroughFlags(3, [2]))).toEqual([0, 0, 1]);
  });
});
