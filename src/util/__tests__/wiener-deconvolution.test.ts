import { describe, expect, it } from 'vitest';

import { convolve2d } from '../convolve2d.ts';
import { circularConvolve2d } from '../fft2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { discPsf, flipPsf, gaussianPsf, identityPsf, motionPsf, normalizePsf, type Psf } from '../psf.ts';
import {
  DEFAULT_NOISE_TO_SIGNAL,
  DeconvolutionError,
  defaultWienerPadding,
  noiseToSignalRatio,
  wienerDeconvolve,
  wienerPaddedSize,
  type DeconvolutionErrorCode,
  type WienerOptions,
} from '../wiener-deconvolution.ts';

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

const gaussianSource = (seed: number): (() => number) => {
  const u = rng(seed);
  return () => Math.sqrt(-2 * Math.log(Math.max(u(), 1e-300))) * Math.cos(2 * Math.PI * u());
};

const gray = (width: number, height: number, fn: (x: number, y: number) => number): FloatImage => {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = fn(x, y);
  return { width, height, channels: 1, data };
};

/** Seeded "textured pattern": smooth sinusoids plus random blobs (edges and mid-frequency detail), range about [-0.06, 1.2]. */
const textured = (size: number, seed: number): FloatImage => {
  const r = rng(seed);
  const img = gray(
    size,
    size,
    (x, y) => 0.5 + 0.2 * Math.sin(x * 0.7) * Math.cos(y * 0.5) + 0.15 * Math.sin((x + y) * 1.1)
  );
  for (let i = 0; i < 40; i++) {
    const cx = r() * size;
    const cy = r() * size;
    const rad = 1 + r() * 4;
    const v = (r() - 0.5) * 0.5;
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) if ((x - cx) ** 2 + (y - cy) ** 2 < rad * rad) img.data[y * size + x] += v;
  }
  return img;
};

const stepImage = (width: number, height: number, x0: number, lo = 0.2, hi = 0.8): FloatImage =>
  gray(width, height, (x) => (x < x0 ? lo : hi));

const rmse = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  expect(a.length).toBe(b.length);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s / a.length);
};

const psnr = (a: ArrayLike<number>, b: ArrayLike<number>, peak = 1): number => 20 * Math.log10(peak / rmse(a, b));

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

/** Max |a - b| over columns [x0, x1) of every row, one channel. */
const maxErrInColumns = (a: FloatImage, b: FloatImage, x0: number, x1: number): number => {
  let m = 0;
  for (let y = 0; y < a.height; y++)
    for (let x = x0; x < x1; x++) m = Math.max(m, Math.abs(a.data[y * a.width + x] - b.data[y * a.width + x]));
  return m;
};

const failCode = (fn: () => unknown): DeconvolutionErrorCode | string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof DeconvolutionError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

const blur = (img: FloatImage, psf: Psf): FloatImage => convolve2d(img, psf, { boundary: 'reflect' });

const SIGMA = 1.5;

describe('strength 0 identity bypass', () => {
  it('returns an exact copy, status bypass, no transform, without touching NaNs or the work budget', () => {
    const img = textured(32, 1);
    const r = wienerDeconvolve(img, gaussianPsf(SIGMA), { strength: 0, maxPaddedPixels: 1 });
    expect(r.status).toBe('bypass');
    expect(Array.from(r.image.data)).toEqual(Array.from(img.data));
    expect(r.image.data).not.toBe(img.data);
    expect(r.metrics.channelsProcessed).toBe(0);
    expect(r.metrics.maxFilterGain).toBe(1);
    const bad = gray(4, 4, () => NaN);
    expect(wienerDeconvolve(bad, gaussianPsf(1), { strength: 0 }).image.data.every(Number.isNaN)).toBe(true);
  });

  it('still validates its options and PSF', () => {
    const img = textured(16, 1);
    expect(failCode(() => wienerDeconvolve(img, gaussianPsf(1), { strength: 0, noiseToSignal: -1 }))).toBe(
      'invalid-option'
    );
    expect(
      failCode(() => wienerDeconvolve(img, { width: 1, height: 1, data: new Float32Array([3]) }, { strength: 0 }))
    ).toBe('invalid-psf');
  });

  it('strength is a linear blend of source and the full restoration', () => {
    const psf = gaussianPsf(SIGMA);
    const img = blur(textured(32, 2), psf);
    const full = wienerDeconvolve(img, psf, { noiseToSignal: 1e-3 }).image.data;
    const half = wienerDeconvolve(img, psf, { noiseToSignal: 1e-3, strength: 0.5 }).image.data;
    for (let i = 0; i < full.length; i++) expect(half[i]).toBeCloseTo(0.5 * img.data[i] + 0.5 * full[i], 5);
  });
});

describe('basic identities', () => {
  it('the identity PSF with K = 0 returns the input', () => {
    const img = textured(24, 3);
    const out0 = wienerDeconvolve(img, identityPsf(), { noiseToSignal: 0 }).image;
    expect(maxAbsDiff(out0.data, img.data)).toBeLessThan(1e-5);
  });

  it('padding 0 on a power-of-two image with the identity PSF and periodic extension is exactly 1/(1+K) damping', () => {
    const img = textured(32, 3);
    const mean = img.data.reduce((s, v) => s + v, 0) / img.data.length;
    const K = 0.25;
    const out = wienerDeconvolve(img, identityPsf(), { noiseToSignal: K, padding: 0, boundary: 'periodic' }).image;
    for (let i = 0; i < img.data.length; i++) expect(out.data[i]).toBeCloseTo(mean + (img.data[i] - mean) / (1 + K), 5);
  });

  it('a constant field is reproduced exactly (DC gain 1) for every K and every non-zero boundary', () => {
    const img = gray(21, 13, () => 0.4375);
    for (const K of [0, 1e-6, 0.01, 1]) {
      for (const boundary of ['reflect', 'replicate', 'periodic'] as const) {
        const out = wienerDeconvolve(img, gaussianPsf(1.2), { noiseToSignal: K, boundary }).image;
        expect(maxAbsDiff(out.data, img.data)).toBeLessThan(1e-6);
      }
    }
  });

  it('is deterministic (bit-identical) and does not mutate its input', () => {
    const img = textured(32, 4);
    const before = new Float32Array(img.data);
    const psf = gaussianPsf(1);
    const a = wienerDeconvolve(img, psf);
    const b = wienerDeconvolve(img, psf);
    expect(Array.from(a.image.data)).toEqual(Array.from(b.image.data));
    expect(Array.from(img.data)).toEqual(Array.from(before));
  });

  it('K helper and defaults', () => {
    expect(noiseToSignalRatio(0.0004, 0.04)).toBeCloseTo(0.01, 12);
    expect(failCode(() => noiseToSignalRatio(-1, 1))).toBe('invalid-option');
    expect(failCode(() => noiseToSignalRatio(1, 0))).toBe('invalid-option');
    expect(failCode(() => noiseToSignalRatio(NaN, 1))).toBe('invalid-option');
    const r = wienerDeconvolve(textured(16, 1), gaussianPsf(1));
    expect(r.metrics.noiseToSignal).toBe(DEFAULT_NOISE_TO_SIGNAL);
    expect(r.metrics.boundary).toBe('reflect');
    expect(r.metrics.strength).toBe(1);
  });
});

describe('impulse and orientation', () => {
  it('sharpens a blurred impulse back to a peak at the original position', () => {
    const psf = gaussianPsf(SIGMA);
    const imp = gray(33, 33, (x, y) => (x === 16 && y === 16 ? 1 : 0));
    const b = blur(imp, psf);
    const r = wienerDeconvolve(b, psf, { noiseToSignal: 1e-4 }).image;
    let arg = 0;
    for (let i = 0; i < r.data.length; i++) if (r.data[i] > r.data[arg]) arg = i;
    expect(arg).toBe(16 * 33 + 16);
    // Measured at K = 1e-4: restored peak 0.33 versus blurred peak 0.07; RMSE 0.0242 versus 0.0287.
    expect(r.data[arg]).toBeGreaterThan(3 * b.data[arg]);
    expect(rmse(r.data, imp.data)).toBeLessThan(0.9 * rmse(b.data, imp.data));
  });

  it('an ASYMMETRIC off-centre PSF is undone in the right direction (no residual shift)', () => {
    const data = new Float32Array(25);
    data[2 * 5 + 3] = 0.4; // offset (+1, 0)
    data[1 * 5 + 2] = 0.2; // offset (0, -1)
    data[3 * 5 + 1] = 0.1; // offset (-1, +1)
    data[2 * 5 + 2] = 0.3;
    const psf = normalizePsf(5, 5, data);
    const imp = gray(31, 31, (x, y) => (x === 14 && y === 16 ? 1 : 0));
    const b = blur(imp, psf);
    const r = wienerDeconvolve(b, psf, { noiseToSignal: 1e-6 }).image;
    let arg = 0;
    for (let i = 0; i < r.data.length; i++) if (r.data[i] > r.data[arg]) arg = i;
    expect(arg).toBe(16 * 31 + 14);
    expect(r.data[arg]).toBeGreaterThan(0.8);
    // The blurred peak is displaced from the true position; the restoration is not.
    let bArg = 0;
    for (let i = 0; i < b.data.length; i++) if (b.data[i] > b.data[bArg]) bArg = i;
    expect(bArg).not.toBe(arg);
    // Using the flipped kernel (the wrong orientation convention) does not recover the peak at the true position.
    const wrong = wienerDeconvolve(b, flipPsf(psf), { noiseToSignal: 1e-6 }).image;
    expect(wrong.data[arg]).toBeLessThan(0.5 * r.data[arg]);
  });

  it('finite image, motion and defocus blur: reduced at K = 1e-2 (measured 0.107 vs 0.146 and 0.103 vs 0.125 RMSE)', () => {
    const img = textured(48, 5);
    const motion = motionPsf(7, 30);
    const bm = blur(img, motion);
    expect(rmse(wienerDeconvolve(bm, motion, { noiseToSignal: 1e-2 }).image.data, img.data)).toBeLessThan(
      0.85 * rmse(bm.data, img.data)
    );
    const disc = discPsf(2.5);
    const bd = blur(img, disc);
    expect(rmse(wienerDeconvolve(bd, disc, { noiseToSignal: 1e-2 }).image.data, img.data)).toBeLessThan(
      0.9 * rmse(bd.data, img.data)
    );
  });

  it('with an exactly circular model the filter inverts motion and disc blur almost perfectly at tiny K', () => {
    // No boundary mismatch here: blur by FFT-circular convolution, restore with padding 0 on a power-of-two grid.
    // Measured RMSE at K = 1e-6: 0.0038 (motion), 0.0028 (disc), versus about 0.13 blurred.
    const img = textured(64, 5);
    for (const psf of [motionPsf(7, 30), discPsf(2.5)]) {
      const b = circularConvolve2d(img, psf);
      const r = wienerDeconvolve(b, psf, { noiseToSignal: 1e-6, padding: 0, boundary: 'periodic' });
      expect(r.metrics.paddedWidth).toBe(64);
      expect(rmse(r.image.data, img.data)).toBeLessThan(0.01);
    }
  });

  it('on a finite image tiny K is WORSE than moderate K for PSFs with spectral nulls (boundary mismatch is amplified)', () => {
    // Documented limitation: the cropped reflect-extension is not the exact circular model, and the filter gain
    // 1 / (2 sqrt(K)) multiplies that mismatch where |H| is small.
    const img = textured(48, 5);
    const psf = motionPsf(7, 30);
    const b = blur(img, psf);
    const e = (K: number): number => rmse(wienerDeconvolve(b, psf, { noiseToSignal: K }).image.data, img.data);
    expect(e(1e-2)).toBeLessThan(e(1e-4));
    expect(e(1e-4)).toBeLessThan(e(1e-5));
  });
});

describe('deconvolution quality (noise-free, seeded texture, Gaussian PSF)', () => {
  const psf = gaussianPsf(SIGMA);
  const truth = textured(64, 7);
  const blurred = blur(truth, psf);

  it('improves PSNR by at least 10 dB and cuts RMSE below a quarter of the blurred image (K = 1e-4)', () => {
    const r = wienerDeconvolve(blurred, psf, { noiseToSignal: 1e-4 });
    const before = psnr(blurred.data, truth.data);
    const after = psnr(r.image.data, truth.data);
    expect(r.status).toBe('ok');
    expect(after - before).toBeGreaterThan(10);
    expect(rmse(r.image.data, truth.data)).toBeLessThan(0.25 * rmse(blurred.data, truth.data));
  });

  it('smaller K restores more on noise-free data', () => {
    const e = [1e-2, 1e-3, 1e-4, 1e-5].map((K) =>
      rmse(wienerDeconvolve(blurred, psf, { noiseToSignal: K }).image.data, truth.data)
    );
    for (let i = 1; i < e.length; i++) expect(e[i]).toBeLessThan(e[i - 1]);
  });

  it('restores every colour channel and leaves alpha bit-identical', () => {
    const rgba = new Float32Array(64 * 64 * 4);
    const alphaRng = rng(99);
    for (let i = 0; i < 64 * 64; i++) {
      for (let c = 0; c < 3; c++) rgba[i * 4 + c] = blurred.data[i] * (1 - 0.2 * c);
      rgba[i * 4 + 3] = alphaRng();
    }
    const src: FloatImage = { width: 64, height: 64, channels: 4, data: rgba };
    const r = wienerDeconvolve(src, psf, { noiseToSignal: 1e-4, alphaChannel: 3 });
    expect(r.metrics.channelsProcessed).toBe(3);
    for (let i = 0; i < 64 * 64; i++) {
      expect(r.image.data[i * 4 + 3]).toBe(rgba[i * 4 + 3]);
      expect(r.image.data[i * 4 + 0]).not.toBe(rgba[i * 4 + 0]);
    }
    // Channel 0 equals the single-channel restoration of the same data.
    const solo = wienerDeconvolve(blurred, psf, { noiseToSignal: 1e-4 }).image;
    for (let i = 0; i < 64 * 64; i += 37) expect(r.image.data[i * 4]).toBeCloseTo(solo.data[i], 5);
    // Without alphaChannel the 4th channel is filtered like the others.
    const all = wienerDeconvolve(src, psf, { noiseToSignal: 1e-4 });
    expect(all.metrics.channelsProcessed).toBe(4);
    expect(all.image.data[3]).not.toBe(rgba[3]);
  });
});

describe('boundary handling: no wraparound seams', () => {
  const psf = gaussianPsf(SIGMA);
  const truth = stepImage(64, 16, 8);
  const blurred = blur(truth, psf);

  it('a blurred step near the LEFT edge does not ghost onto the RIGHT border; naive circular filtering does', () => {
    const padded = wienerDeconvolve(blurred, psf, { noiseToSignal: 1e-3 }).image;
    const naive = wienerDeconvolve(blurred, psf, { noiseToSignal: 1e-3, padding: 0, boundary: 'periodic' });
    expect(naive.metrics.paddedWidth).toBe(64);
    const rightPadded = maxErrInColumns(padded, truth, 56, 64);
    const rightNaive = maxErrInColumns(naive.image, truth, 56, 64);
    // The opposite border is flat in the truth: padded error is tiny, the circular result is wildly wrong.
    expect(rightPadded).toBeLessThan(1e-3);
    expect(rightNaive).toBeGreaterThan(0.5);
    expect(rightNaive).toBeGreaterThan(100 * rightPadded);
    // The border adjacent to the step is also controlled.
    expect(maxErrInColumns(padded, truth, 0, 4)).toBeLessThan(0.02);
    expect(maxErrInColumns(naive.image, truth, 0, 4)).toBeGreaterThan(0.5);
  });

  it('extension must match the blur: a zero extension of a non-zero scene is clearly worse at the border', () => {
    const reflect = wienerDeconvolve(blurred, psf, { noiseToSignal: 1e-3, boundary: 'reflect' }).image;
    const zero = wienerDeconvolve(blurred, psf, { noiseToSignal: 1e-3, boundary: 'zero' }).image;
    expect(maxErrInColumns(zero, truth, 56, 64)).toBeGreaterThan(5 * maxErrInColumns(reflect, truth, 56, 64));
  });

  it('replicate extension also removes the seam for a replicate-blurred image', () => {
    const b = convolve2d(truth, psf, { boundary: 'replicate' });
    const r = wienerDeconvolve(b, psf, { noiseToSignal: 1e-3, boundary: 'replicate' }).image;
    expect(maxErrInColumns(r, truth, 56, 64)).toBeLessThan(1e-3);
  });

  it('works on non-power-of-two, non-square images and crops back to the input size', () => {
    const img = textured(37, 8);
    const odd: FloatImage = { width: 37, height: 23, channels: 1, data: img.data.slice(0, 37 * 23) };
    const r = wienerDeconvolve(blur(odd, psf), psf, { noiseToSignal: 1e-3 });
    expect(r.image.width).toBe(37);
    expect(r.image.height).toBe(23);
    expect(r.image.data.length).toBe(37 * 23);
    // padding 12 per side: 37 + 24 = 61 -> 64, 23 + 24 = 47 -> 64
    expect(r.metrics.paddedWidth).toBe(64);
    expect(r.metrics.paddedHeight).toBe(64);
    expect(wienerPaddedSize(37, 23, r.metrics.padding)).toEqual({ width: 64, height: 64 });
  });

  it('a 1xN and an Nx1 image do not crash', () => {
    const psf3 = gaussianPsf(0.8);
    expect(
      wienerDeconvolve(
        gray(1, 40, (_, y) => Math.sin(y)),
        identityPsf()
      ).image.height
    ).toBe(40);
    expect(
      wienerDeconvolve(
        gray(40, 1, (x) => Math.sin(x)),
        identityPsf()
      ).image.width
    ).toBe(40);
    expect(
      failCode(() =>
        wienerDeconvolve(
          gray(40, 1, (x) => Math.sin(x)),
          psf3
        )
      )
    ).toBe('kernel-too-large');
  });
});

describe('ringing, noise gain and misuse', () => {
  const psf = gaussianPsf(SIGMA);

  it('ringing at a blurred step edge stays under 10% of the step height for K = 1e-3 (measured 8.1%) and shrinks as K grows', () => {
    const truth = stepImage(64, 16, 32);
    const b = blur(truth, psf);
    const overshoot = (K: number): number => {
      const r = wienerDeconvolve(b, psf, { noiseToSignal: K }).image;
      let mx = -Infinity;
      let mn = Infinity;
      for (const v of r.data) {
        mx = Math.max(mx, v);
        mn = Math.min(mn, v);
      }
      return Math.max(mx - 0.8, 0.2 - mn);
    };
    // The blur itself has no overshoot, so any excursion outside [0.2, 0.8] is restoration ringing.
    expect(Math.max(...b.data)).toBeLessThanOrEqual(0.8 + 1e-6);
    const step = 0.6;
    expect(overshoot(1e-3)).toBeLessThan(0.1 * step);
    expect(overshoot(1e-2)).toBeLessThan(overshoot(1e-4));
    expect(overshoot(1e-1)).toBeLessThan(0.01);
    // And the edge really is sharper than before at K = 1e-3.
    const r = wienerDeconvolve(b, psf, { noiseToSignal: 1e-3 }).image;
    expect(rmse(r.data, truth.data)).toBeLessThan(0.7 * rmse(b.data, truth.data));
  });

  it('noise amplification falls monotonically as K grows (Wiener is linear, so measure on pure noise)', () => {
    const g = gaussianSource(5);
    const sigmaN = 0.01;
    const noise = gray(64, 64, () => sigmaN * g());
    const zero = new Float32Array(noise.data.length);
    const Ks = [1e-5, 1e-4, 1e-3, 1e-2, 1e-1, 1];
    const gains = Ks.map((K) => rmse(wienerDeconvolve(noise, psf, { noiseToSignal: K }).image.data, zero) / sigmaN);
    for (let i = 1; i < gains.length; i++) expect(gains[i]).toBeLessThan(gains[i - 1]);
    expect(gains[0]).toBeGreaterThan(30);
    expect(gains[3]).toBeGreaterThan(1);
    expect(gains[4]).toBeLessThan(1);
  });

  it('with noise present a moderate K beats both extremes', () => {
    const truth = textured(64, 9);
    const g = gaussianSource(10);
    const b = blur(truth, psf);
    const noisy: FloatImage = { ...b, data: b.data.map((v) => v + 0.01 * g()) };
    const err = (K: number): number => rmse(wienerDeconvolve(noisy, psf, { noiseToSignal: K }).image.data, truth.data);
    const eMid = Math.min(err(1e-3), err(3e-3), err(1e-2));
    expect(eMid).toBeLessThan(err(1e-6));
    expect(eMid).toBeLessThan(err(1));
    expect(eMid).toBeLessThan(rmse(noisy.data, truth.data));
  });

  it('reports max filter gain no larger than 1 / (2 sqrt K)', () => {
    for (const K of [1e-5, 1e-3, 0.1]) {
      const m = wienerDeconvolve(textured(16, 1), psf, { noiseToSignal: K }).metrics;
      expect(m.maxFilterGain).toBeLessThanOrEqual(1 / (2 * Math.sqrt(K)) + 1e-9);
      expect(m.maxFilterGain).toBeGreaterThan(0.5 / (2 * Math.sqrt(K)));
    }
  });

  it('wrong PSF: error grows with the mismatch, but the output stays finite and bounded', () => {
    const truth = textured(64, 3);
    const b = blur(truth, psf);
    const sigmas = [1.5, 1, 0.7];
    const over = [1.5, 2, 3];
    const err = (s: number): number =>
      rmse(wienerDeconvolve(b, gaussianPsf(s), { noiseToSignal: 1e-3 }).image.data, truth.data);
    const eUnder = sigmas.map(err);
    const eOver = over.map(err);
    expect(eUnder[1]).toBeGreaterThan(2 * eUnder[0]);
    expect(eUnder[2]).toBeGreaterThan(eUnder[1]);
    expect(eOver[1]).toBeGreaterThan(2 * eOver[0]);
    expect(eOver[2]).toBeGreaterThan(eOver[1]);
    for (const s of [0.7, 1, 2, 3, 6]) {
      const out = wienerDeconvolve(b, gaussianPsf(s), { noiseToSignal: 1e-3 }).image.data;
      for (const v of out) {
        expect(Number.isFinite(v)).toBe(true);
        // |W| <= 15.9 at K = 1e-3 bounds noise, not signal; measured worst case here is about 2.6.
        expect(Math.abs(v)).toBeLessThan(5);
      }
    }
    // A badly over-estimated PSF can be worse than leaving the image alone: that is a real limitation.
    expect(err(3)).toBeGreaterThan(rmse(b.data, truth.data));
  });

  it('wrong PSF family (motion applied to a defocus blur) stays finite', () => {
    const truth = textured(48, 11);
    const b = blur(truth, discPsf(2));
    const out = wienerDeconvolve(b, motionPsf(9, 20), { noiseToSignal: 1e-3 }).image.data;
    for (const v of out) expect(Math.abs(v)).toBeLessThan(5);
  });

  it('saturated highlight: finite and bounded, overshoot is reported not hidden, clampRange contains it', () => {
    const radiance = gray(64, 64, (x, y) => ((x - 32) ** 2 + (y - 32) ** 2 < 64 ? 3 : 0.3));
    const sensor: FloatImage = { ...blur(radiance, psf), data: blur(radiance, psf).data.map((v) => Math.min(1, v)) };
    const truthClipped = radiance.data.map((v) => Math.min(1, v));
    const free = wienerDeconvolve(sensor, psf, { noiseToSignal: 1e-3 });
    let mx = -Infinity;
    let mn = Infinity;
    for (const v of free.image.data) {
      expect(Number.isFinite(v)).toBe(true);
      mx = Math.max(mx, v);
      mn = Math.min(mn, v);
    }
    // Clipped data violates the linear model: ringing exceeds the sensor range (measured about +0.96 / -0.36).
    expect(mx).toBeGreaterThan(1.2);
    expect(mx).toBeLessThan(3);
    expect(mn).toBeGreaterThan(-1);
    const clamped = wienerDeconvolve(sensor, psf, { noiseToSignal: 1e-3, clampRange: [0, 1] }).image.data;
    for (const v of clamped) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    // Honest limitation: restoring clipped data is not better than the clipped blur (measured 0.22 vs 0.09 RMSE).
    expect(rmse(free.image.data, truthClipped)).toBeLessThan(0.6);
    expect(rmse(clamped, truthClipped)).toBeLessThan(rmse(free.image.data, truthClipped));
  });
});

describe('guards', () => {
  const psf = gaussianPsf(1);

  it('rejects finite intermediates that overflow the Float32 output', () => {
    const kernel: Psf = { width: 3, height: 1, data: new Float32Array([0.25, 0.5, 0.25]) };
    const options: WienerOptions = { noiseToSignal: 0, padding: 0, boundary: 'periodic' };
    const magnitude = Math.fround(3e38);
    const img = gray(4, 1, (x) => [0, magnitude, 0, -magnitude][x]);
    const original = img.data.slice();
    expect(failCode(() => wienerDeconvolve(img, kernel, options))).toBe('non-finite-output');
    expect(img.data).toEqual(original);

    const small = gray(4, 1, (x) => [0, 0.25, 0, -0.25][x]);
    const restored = wienerDeconvolve(small, kernel, options).image.data;
    expect(Array.from(restored)).toEqual([0, 0.5, 0, -0.5]);

    const clamped = wienerDeconvolve(img, kernel, { ...options, clampRange: [-1, 1] }).image.data;
    expect(Array.from(clamped)).toEqual([0, 1, 0, -1]);
    expect(img.data).toEqual(original);
  });

  it('rejects non-finite input by default and counts it under sanitize', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const img = textured(16, 1);
      img.data[37] = bad;
      expect(failCode(() => wienerDeconvolve(img, psf))).toBe('non-finite-input');
    }
    const img = textured(16, 1);
    img.data[37] = NaN;
    img.data[100] = Infinity;
    const r = wienerDeconvolve(img, psf, { nonFinite: 'sanitize' });
    expect(r.metrics.nonFiniteSamples).toBe(2);
    for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
    // The rest of the image is essentially unaffected by two sanitised pixels far from it.
    const clean = textured(16, 1);
    const ref = wienerDeconvolve(clean, psf, { nonFinite: 'sanitize' });
    expect(rmse(r.image.data, ref.image.data)).toBeLessThan(0.1);
  });

  it('a lone non-finite sample cannot poison the whole frame', () => {
    const img = textured(32, 2);
    img.data[5] = NaN;
    const r = wienerDeconvolve(img, psf, { nonFinite: 'sanitize' });
    expect(r.image.data.every(Number.isFinite)).toBe(true);
  });

  it('an all-non-finite channel is sanitised to a finite constant', () => {
    const r = wienerDeconvolve(
      gray(8, 8, () => NaN),
      identityPsf(),
      { nonFinite: 'sanitize' }
    );
    expect(r.image.data.every((v) => v === 0)).toBe(true);
  });

  it('rejects a kernel larger than the image', () => {
    expect(failCode(() => wienerDeconvolve(textured(8, 1), gaussianPsf(3)))).toBe('kernel-too-large');
    expect(
      failCode(() =>
        wienerDeconvolve(
          gray(30, 5, () => 0.5),
          { width: 1, height: 7, data: new Float32Array(7).fill(1 / 7) }
        )
      )
    ).toBe('kernel-too-large');
    // Equal to the image is allowed.
    expect(failCode(() => wienerDeconvolve(textured(13, 1), gaussianPsf(1.5)))).toBeUndefined();
  });

  it('rejects over-budget work BEFORE allocating any padded buffer', () => {
    const Original = globalThis.Float64Array;
    let largeAllocations = 0;
    class Spy extends Original {
      constructor(...args: unknown[]) {
        super(...(args as [number]));
        if (this.length > 4096) largeAllocations++;
      }
    }
    const img = gray(2048, 16, (x) => Math.sin(x));
    globalThis.Float64Array = Spy as unknown as Float64ArrayConstructor;
    try {
      expect(failCode(() => wienerDeconvolve(img, psf, { maxPaddedPixels: 1000 }))).toBe('work-budget-exceeded');
      expect(largeAllocations).toBe(0);
      // Sanity: with an ample budget the spy does see the large buffers, so the zero above is meaningful.
      wienerDeconvolve(img, psf, { maxPaddedPixels: 1 << 20 });
      expect(largeAllocations).toBeGreaterThan(0);
    } finally {
      globalThis.Float64Array = Original;
    }
  });

  it('applies the default budget to huge paddings without allocating', () => {
    const tiny = gray(1, 1, () => 0.5);
    expect(failCode(() => wienerDeconvolve(tiny, identityPsf(), { padding: 1 << 20 }))).toBe('work-budget-exceeded');
    expect(failCode(() => wienerDeconvolve(tiny, identityPsf(), { padding: 1 << 20, maxPaddedPixels: 2 ** 48 }))).toBe(
      'work-budget-exceeded'
    );
    // Exactly at budget passes; one under fails.
    const img = textured(16, 1);
    const grid = wienerPaddedSize(16, 16, defaultWienerPadding(psf));
    expect(failCode(() => wienerDeconvolve(img, psf, { maxPaddedPixels: grid.width * grid.height }))).toBeUndefined();
    expect(failCode(() => wienerDeconvolve(img, psf, { maxPaddedPixels: grid.width * grid.height - 1 }))).toBe(
      'work-budget-exceeded'
    );
  });

  it('aborts via AbortSignal (before start, and part-way through), with a typed error and no result', () => {
    const base = textured(32, 1).data;
    const img: FloatImage = {
      width: 32,
      height: 32,
      channels: 3,
      data: Float32Array.from({ length: 32 * 32 * 3 }, (_, i) => base[i % base.length]),
    };
    const ac = new AbortController();
    ac.abort();
    expect(failCode(() => wienerDeconvolve(img, psf, { signal: ac.signal }))).toBe('aborted');
    for (const threshold of [3, 40, 200, 400]) {
      let polls = 0;
      const flaky = {
        get aborted() {
          return ++polls > threshold;
        },
      } as AbortSignal;
      expect(failCode(() => wienerDeconvolve(img, psf, { signal: flaky }))).toBe('aborted');
    }
    // Without a signal the same call completes.
    expect(wienerDeconvolve(img, psf).status).toBe('ok');
    // An un-aborted signal does not interfere.
    expect(wienerDeconvolve(img, psf, { signal: new AbortController().signal }).status).toBe('ok');
  });

  it('validates options, image and PSF with typed errors', () => {
    const img = textured(16, 1);
    const bad = (o: WienerOptions): string | undefined => failCode(() => wienerDeconvolve(img, psf, o));
    expect(bad({ noiseToSignal: -1 })).toBe('invalid-option');
    expect(bad({ noiseToSignal: NaN })).toBe('invalid-option');
    expect(bad({ noiseToSignal: Infinity })).toBe('invalid-option');
    expect(bad({ strength: 1.5 })).toBe('invalid-option');
    expect(bad({ strength: -0.1 })).toBe('invalid-option');
    expect(bad({ strength: NaN })).toBe('invalid-option');
    expect(bad({ padding: -1 })).toBe('invalid-option');
    expect(bad({ padding: 2.5 })).toBe('invalid-option');
    expect(bad({ alphaChannel: 1 })).toBe('invalid-option');
    expect(bad({ alphaChannel: -1 })).toBe('invalid-option');
    expect(bad({ nonFinite: 'ignore' as 'reject' })).toBe('invalid-option');
    expect(bad({ boundary: 'wrap' as 'periodic' })).toBe('invalid-option');
    expect(bad({ maxPaddedPixels: 0 })).toBe('invalid-option');
    expect(bad({ clampRange: [1, 0] })).toBe('invalid-option');
    expect(failCode(() => wienerDeconvolve({ width: 0, height: 4, channels: 1, data: new Float32Array(0) }, psf))).toBe(
      'invalid-image'
    );
    expect(failCode(() => wienerDeconvolve({ width: 4, height: 4, channels: 1, data: new Float32Array(3) }, psf))).toBe(
      'invalid-image'
    );
    expect(failCode(() => wienerDeconvolve(img, { width: 3, height: 3, data: new Float32Array(9).fill(1) }))).toBe(
      'invalid-psf'
    );
  });

  it('K = 0 on a lossy PSF stays finite (denominators floored, not divided)', () => {
    const r = wienerDeconvolve(textured(32, 1), discPsf(3), { noiseToSignal: 0 });
    for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
  });
});

describe('metrics', () => {
  it('reports padded size, padding and K used', () => {
    const psf = gaussianPsf(SIGMA); // 13x13, half-extent 6
    expect(defaultWienerPadding(psf)).toBe(12);
    expect(defaultWienerPadding(identityPsf())).toBe(8);
    const r = wienerDeconvolve(textured(64, 1), psf, { noiseToSignal: 0.002 });
    expect(r.metrics).toMatchObject({
      paddedWidth: 128,
      paddedHeight: 128,
      padding: 12,
      noiseToSignal: 0.002,
      strength: 1,
      boundary: 'reflect',
      channelsProcessed: 1,
      nonFiniteSamples: 0,
    });
    expect(r.metrics.maxFilterGain).toBeGreaterThan(1);
    const small = wienerDeconvolve(textured(16, 1), identityPsf(), { padding: 3 });
    expect(small.metrics.paddedWidth).toBe(32);
  });

  it('uses the larger kernel half-extent for even kernels', () => {
    const even: Psf = { width: 6, height: 2, data: new Float32Array(12).fill(1 / 12) };
    // origin at 3: extents 3 left, 2 right -> 3; vertical origin 1: 1 and 0 -> 1.
    expect(defaultWienerPadding(even)).toBe(8);
  });
});
