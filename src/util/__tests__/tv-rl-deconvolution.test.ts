import { describe, expect, it } from 'vitest';

import { convolve2d } from '../convolve2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { gaussianPsf, identityPsf, type Psf } from '../psf.ts';
import {
  DEFAULT_MAX_WORK,
  MAX_ITERATIONS,
  TV_DENOMINATOR_FLOOR,
  TvRlError,
  tvRlDeconvolve,
  tvRlHalo,
  tvRlHaloLowerBound,
  tvRlPsfRadius,
  tvRlWork,
  type TvRlErrorCode,
  type TvRlOptions,
} from '../tv-rl-deconvolution.ts';
import { wienerDeconvolve } from '../wiener-deconvolution.ts';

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

/**
 * Seeded "textured pattern" of the Wiener tests (smooth sinusoids plus 40 blobs), clamped to >= 0.02 so it is a
 * valid non-negative RL signal (the Wiener fixture dips to about -0.06).
 */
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
  for (let i = 0; i < img.data.length; i++) img.data[i] = Math.max(0.02, img.data[i]);
  return img;
};

/** Piecewise-constant scene: three vertical bands and a darker rectangle (the regime TV is designed for). */
const blocks = (): FloatImage =>
  gray(64, 64, (x, y) => (x < 20 ? 0.2 : x < 44 ? 0.8 : 0.4) + (y > 30 && y < 50 && x > 24 && x < 40 ? -0.3 : 0));

const rmse = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  expect(a.length).toBe(b.length);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s / a.length);
};

const psnr = (a: ArrayLike<number>, b: ArrayLike<number>, peak = 1): number => 20 * Math.log10(peak / rmse(a, b));

/** RMS deviation from `level` over the box [x0, x1) x [y0, y1) of a one-channel image. */
const boxRms = (
  img: ArrayLike<number>,
  width: number,
  level: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number
) => {
  let s = 0;
  let n = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      s += (img[y * width + x] - level) ** 2;
      n++;
    }
  return Math.sqrt(s / n);
};

const failCode = (fn: () => unknown): TvRlErrorCode | string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof TvRlError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};

const SIGMA = 1.5;
const psf = gaussianPsf(SIGMA);
const blur = (img: FloatImage, p: Psf = psf): FloatImage => convolve2d(img, p, { boundary: 'reflect' });

/** Blurred observation plus seeded white noise, floored at 1e-3 so it stays a valid RL observation. */
const observe = (truth: FloatImage, noise: number, seed = 99): FloatImage => {
  const b = blur(truth);
  const g = gaussianSource(seed);
  return { ...b, data: b.data.map((v) => Math.max(1e-3, v + noise * g())) };
};

const blurImage = (img: FloatImage): FloatImage =>
  convolve2d(img, psf, { boundary: 'reflect', passthroughChannels: [3] });

const NOISELESS = { tolerance: 0 } as const;

describe('strength 0 identity bypass', () => {
  it('returns an exact copy, status bypass, with no budget check, no NaN scan and no history', () => {
    const img = textured(32, 1);
    const r = tvRlDeconvolve(img, psf, { strength: 0, maxWork: 1 });
    expect(r.status).toBe('bypass');
    expect(Array.from(r.image.data)).toEqual(Array.from(img.data));
    expect(r.image.data).not.toBe(img.data);
    expect(r.metrics.stopReason).toBe('bypass');
    expect(r.metrics.iterations).toBe(0);
    expect(r.metrics.work).toBe(0);
    expect(r.metrics.channels).toHaveLength(0);
    const bad = gray(4, 4, () => NaN);
    expect(tvRlDeconvolve(bad, gaussianPsf(1), { strength: 0 }).image.data.every(Number.isNaN)).toBe(true);
    // A signed sample is not rejected by a bypass either.
    expect(
      tvRlDeconvolve(
        gray(8, 8, () => -3),
        gaussianPsf(1),
        { strength: 0 }
      ).status
    ).toBe('bypass');
  });

  it('still validates options and the PSF', () => {
    const img = textured(16, 1);
    expect(failCode(() => tvRlDeconvolve(img, psf, { strength: 0, lambda: -1 }))).toBe('invalid-option');
    expect(
      failCode(() => tvRlDeconvolve(img, { width: 3, height: 3, data: new Float32Array(9).fill(1) }, { strength: 0 }))
    ).toBe('invalid-psf');
  });

  it('strength blends linearly between the source and the restoration', () => {
    const img = observe(textured(32, 2), 0.01);
    const opts = { iterations: 5, ...NOISELESS } as const;
    const full = tvRlDeconvolve(img, psf, opts).image.data;
    const half = tvRlDeconvolve(img, psf, { ...opts, strength: 0.5 }).image.data;
    for (let i = 0; i < half.length; i++) expect(half[i]).toBeCloseTo(img.data[i] + 0.5 * (full[i] - img.data[i]), 6);
  });
});

describe('basic invariants', () => {
  it('reproduces a constant field (every boundary, lambda 0 and > 0) and is the identity for a unit PSF', () => {
    for (const boundary of ['reflect', 'replicate', 'periodic'] as const) {
      for (const lambda of [0, 0.01]) {
        const flat = gray(24, 24, () => 0.37);
        const r = tvRlDeconvolve(flat, psf, { iterations: 10, lambda, boundary });
        for (const v of r.image.data) expect(Math.abs(v - 0.37)).toBeLessThan(2e-6);
      }
    }
    const img = textured(24, 3);
    const same = tvRlDeconvolve(img, identityPsf(), { iterations: 8, lambda: 0, ...NOISELESS });
    for (let i = 0; i < img.data.length; i++) expect(Math.abs(same.image.data[i] - img.data[i])).toBeLessThan(2e-6);
  });

  it('is deterministic: identical input gives bit-identical output and metrics', () => {
    const img = observe(textured(32, 4), 0.02);
    const a = tvRlDeconvolve(img, psf, { iterations: 12 });
    const b = tvRlDeconvolve(img, psf, { iterations: 12 });
    expect(Array.from(a.image.data)).toEqual(Array.from(b.image.data));
    expect(a.metrics).toEqual(b.metrics);
  });

  it('keeps positive input positive, even from very noisy observations and with exact zeros', () => {
    const noisy = observe(textured(32, 5), 0.1);
    for (const lambda of [0, 0.002]) {
      const r = tvRlDeconvolve(noisy, psf, { iterations: 25, lambda, ...NOISELESS });
      for (const v of r.image.data) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThan(0);
      }
    }
    // An exact zero leaves at the positivity floor (1e-6 of the span), never negative and never NaN.
    const withZero = gray(16, 16, (x, y) => (x === 8 && y === 8 ? 0 : 0.5));
    const z = tvRlDeconvolve(withZero, gaussianPsf(1), { iterations: 5 });
    for (const v of z.image.data) expect(v).toBeGreaterThan(0);
  });

  it('passes alpha through bit-exactly, processes colour channels independently, reports per-channel metrics', () => {
    const base = textured(24, 6);
    const rgba = new Float32Array(24 * 24 * 4);
    for (let p = 0; p < 24 * 24; p++) {
      rgba[p * 4] = base.data[p];
      rgba[p * 4 + 1] = base.data[p] * 0.5 + 0.1;
      rgba[p * 4 + 2] = 0.3;
      rgba[p * 4 + 3] = Math.fround(0.123456789 + (p % 7) / 10);
    }
    const img: FloatImage = { width: 24, height: 24, channels: 4, data: rgba };
    const r = tvRlDeconvolve(blurImage(img), psf, { iterations: 6, alphaChannel: 3 });
    const blurred = blurImage(img);
    for (let p = 0; p < 24 * 24; p++) expect(r.image.data[p * 4 + 3]).toBe(blurred.data[p * 4 + 3]);
    expect(r.metrics.channelsProcessed).toBe(3);
    expect(r.metrics.channels.map((c) => c.channel)).toEqual([0, 1, 2]);
    // Channel 0 alone gives the same result as channel 0 of the colour run.
    const alone = tvRlDeconvolve(
      { width: 24, height: 24, channels: 1, data: Float32Array.from({ length: 576 }, (_, p) => blurred.data[p * 4]) },
      psf,
      { iterations: 6 }
    );
    for (let p = 0; p < 576; p++) expect(r.image.data[p * 4]).toBe(alone.image.data[p]);
  });
});

describe('signed input and the declared signal range', () => {
  it('rejects samples below signalRange[0] instead of silently clipping them', () => {
    const img = textured(16, 1);
    img.data[37] = -0.01;
    expect(failCode(() => tvRlDeconvolve(img, psf))).toBe('signed-input');
    expect(failCode(() => tvRlDeconvolve(img, psf, { signalRange: [0, 1] }))).toBe('signed-input');
    // Above the declared upper bound is legal (HDR overshoot).
    const hdr = textured(16, 1);
    hdr.data[37] = 7;
    expect(failCode(() => tvRlDeconvolve(hdr, psf, { iterations: 2 }))).toBeUndefined();
  });

  it('offset-and-restore: a declared signed range runs and restores the original scale', () => {
    // Signed working-RGB-like data in [-0.5, 0.7].
    const truth = textured(32, 8);
    const signed: FloatImage = { ...truth, data: truth.data.map((v) => v - 0.5) };
    const obs = blur(signed);
    let min = Infinity;
    for (const v of obs.data) min = Math.min(min, v);
    expect(min).toBeLessThan(0);
    expect(failCode(() => tvRlDeconvolve(obs, psf))).toBe('signed-input');
    const r = tvRlDeconvolve(obs, psf, { signalRange: [-1, 1], iterations: 20, ...NOISELESS });
    expect(r.metrics.signalOffset).toBe(1);
    expect(r.status).toBe('ok');
    for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
    expect(rmse(r.image.data, signed.data)).toBeLessThan(rmse(obs.data, signed.data));
    // The restored data is in the original (signed) domain: it has negative values again.
    expect(r.image.data.some((v) => v < 0)).toBe(true);
    // A constant signed field is preserved exactly (to float rounding), offset removed again.
    const flat = gray(16, 16, () => -0.4);
    const f = tvRlDeconvolve(flat, psf, { signalRange: [-1, 1], iterations: 5 });
    for (const v of f.image.data) expect(Math.abs(v + 0.4)).toBeLessThan(2e-6);
  });

  it('validates the range and floors', () => {
    const img = textured(16, 1);
    const bad = (o: TvRlOptions): string | undefined => failCode(() => tvRlDeconvolve(img, psf, o));
    expect(bad({ signalRange: [1, 1] })).toBe('invalid-option');
    expect(bad({ signalRange: [1, 0] })).toBe('invalid-option');
    expect(bad({ signalRange: [0, Infinity] })).toBe('invalid-option');
    expect(bad({ signalRange: [0] as unknown as [number, number] })).toBe('invalid-option');
    expect(bad({ tvEpsilon: 0 })).toBe('invalid-option');
    expect(bad({ positivityFloor: 0 })).toBe('invalid-option');
    expect(bad({ positivityFloor: 1 })).toBe('invalid-option');
    expect(bad({ ratioFloor: 0 })).toBe('invalid-option');
  });
});

describe('data fit and convergence metrics', () => {
  it('residual and objective do not increase over the first 30 iterations on noise-free input', () => {
    const truth = textured(64, 7);
    // Measured: zero violations for every case below (the objective is the I-divergence plus smoothed TV).
    for (const boundary of ['reflect', 'periodic', 'zero'] as const) {
      const obs = convolve2d(truth, psf, { boundary });
      for (const lambda of [0, 0.002]) {
        const r = tvRlDeconvolve(obs, psf, { iterations: 30, lambda, boundary, ...NOISELESS });
        const m = r.metrics.channels[0];
        expect(m.residualHistory).toHaveLength(31);
        expect(m.objectiveHistory).toHaveLength(31);
        for (let i = 1; i < m.residualHistory.length; i++) {
          expect(m.residualHistory[i]).toBeLessThanOrEqual(m.residualHistory[i - 1]);
          expect(m.objectiveHistory[i]).toBeLessThanOrEqual(m.objectiveHistory[i - 1]);
        }
        // And the fit is real: the residual falls by well over 3x (measured 4x to 7x).
        expect(m.finalResidual).toBeLessThan(m.residualHistory[0] / 3);
        expect(r.metrics.finalResidual).toBe(m.finalResidual);
        expect(r.metrics.iterations).toBe(30);
        expect(r.metrics.stopReason).toBe('max-iterations');
      }
    }
  });

  it('stops early on the relative-update tolerance and reports it', () => {
    const obs = blur(textured(32, 9));
    const r = tvRlDeconvolve(obs, psf, { iterations: 30, tolerance: 0.1 });
    expect(r.metrics.stopReason).toBe('converged');
    expect(r.metrics.iterations).toBeLessThan(30);
    expect(r.metrics.channels[0].finalRelativeUpdate).toBeLessThan(0.1);
    expect(r.metrics.channels[0].residualHistory).toHaveLength(r.metrics.iterations + 1);
    expect(tvRlDeconvolve(obs, psf, { iterations: 4, ...NOISELESS }).metrics.iterations).toBe(4);
  });

  it('histories are bounded by MAX_ITERATIONS + 1 and the iteration cap is enforced', () => {
    const tiny = gray(8, 8, (x) => 0.3 + x * 0.05);
    const r = tvRlDeconvolve(tiny, gaussianPsf(0.7), {
      iterations: MAX_ITERATIONS,
      ...NOISELESS,
      divergenceFactor: 1e6,
    });
    expect(r.metrics.channels[0].objectiveHistory.length).toBeLessThanOrEqual(MAX_ITERATIONS + 1);
    expect(failCode(() => tvRlDeconvolve(tiny, gaussianPsf(0.7), { iterations: MAX_ITERATIONS + 1 }))).toBe(
      'invalid-option'
    );
    expect(failCode(() => tvRlDeconvolve(tiny, gaussianPsf(0.7), { iterations: 0 }))).toBe('invalid-option');
    expect(failCode(() => tvRlDeconvolve(tiny, gaussianPsf(0.7), { iterations: 1.5 }))).toBe('invalid-option');
  });
});

describe('divergence guard', () => {
  it('stops with status diverged and returns the last finite iterate, never NaN (absurd lambda)', () => {
    const obs = blur(textured(32, 10));
    for (const lambda of [0.5, 1000, 1e30]) {
      const r = tvRlDeconvolve(obs, psf, { iterations: 30, lambda, ...NOISELESS });
      expect(r.status).toBe('diverged');
      expect(r.metrics.stopReason).toBe('diverged');
      expect(r.metrics.channels[0].stopReason).toBe('diverged');
      for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
      expect(Number.isFinite(r.metrics.finalResidual)).toBe(true);
      const m = r.metrics.channels[0];
      expect(m.residualHistory).toHaveLength(m.iterations + 1);
      // Measured: at most one update survives (lambda 0.5 accepts 1, 1000 and 1e30 accept none).
      expect(m.iterations).toBeLessThanOrEqual(1);
      if (m.iterations === 0) expect(Array.from(r.image.data)).toEqual(Array.from(obs.data));
    }
  });

  it('rolls back an accepted-but-worse iterate when the residual grows past divergenceFactor', () => {
    const obs = blur(textured(64, 7));
    // A strong TV weight raises the residual on the very first step; with a hair-trigger factor that is divergence.
    const r = tvRlDeconvolve(obs, psf, { iterations: 30, lambda: 0.05, divergenceFactor: 1.0001, ...NOISELESS });
    expect(r.status).toBe('diverged');
    expect(r.metrics.iterations).toBe(0);
    for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
    // Rolled back to the input: the residual history keeps only the starting point.
    expect(r.metrics.channels[0].residualHistory).toHaveLength(1);
    expect(Array.from(r.image.data)).toEqual(Array.from(obs.data));
    const ok = tvRlDeconvolve(obs, psf, { iterations: 30, lambda: 0.002, divergenceFactor: 1.0001, ...NOISELESS });
    expect(ok.status).toBe('ok');
    expect(ok.metrics.iterations).toBe(30);
  });

  it('reports clamped TV denominators', () => {
    const obs = observe(textured(24, 11), 0.05);
    const r = tvRlDeconvolve(obs, psf, { iterations: 6, lambda: 0.4, ...NOISELESS, divergenceFactor: 1e9 });
    expect(r.metrics.clampedDenominators).toBeGreaterThan(0);
    expect(TV_DENOMINATOR_FLOOR).toBeGreaterThan(0);
    const calm = tvRlDeconvolve(obs, psf, { iterations: 6, lambda: 0.002, ...NOISELESS });
    expect(calm.metrics.clampedDenominators).toBe(0);
  });
});

describe('TV regularisation versus plain Richardson-Lucy', () => {
  it('suppresses noise amplification on a noisy blurred piecewise-constant scene', () => {
    const truth = blocks();
    const obs = observe(truth, 0.03, 5);
    const rl = tvRlDeconvolve(obs, psf, { iterations: 100, lambda: 0, ...NOISELESS });
    const tv = tvRlDeconvolve(obs, psf, { iterations: 100, lambda: 0.01, ...NOISELESS });
    const flat = (img: FloatImage): number => boxRms(img.data, 64, 0.2, 2, 16, 2, 28);
    // Measured: flat-region RMS error obs 0.0308, plain RL 0.0818 (amplified 2.7x), TV-RL 0.0209.
    expect(flat(rl.image)).toBeGreaterThan(flat(obs) * 1.5);
    expect(flat(tv.image)).toBeLessThan(flat(obs));
    expect(flat(tv.image)).toBeLessThan(flat(rl.image) / 2);
    // Measured whole-image RMSE: RL 0.0890, TV-RL 0.0267.
    expect(rmse(tv.image.data, truth.data)).toBeLessThan(rmse(rl.image.data, truth.data) / 2);
    expect(rmse(tv.image.data, truth.data)).toBeLessThan(rmse(obs.data, truth.data));
  });

  it('also helps on the noisy texture at sigma 0.03 (modestly), but flattens real texture when noise-free', () => {
    const truth = textured(64, 7);
    const noisy = observe(truth, 0.03);
    const rl = tvRlDeconvolve(noisy, psf, { iterations: 60, lambda: 0, ...NOISELESS });
    const tv = tvRlDeconvolve(noisy, psf, { iterations: 60, lambda: 0.002, ...NOISELESS });
    // Measured 0.1047 (RL) versus 0.1027 (TV-RL): a small gain, asserted only as an ordering.
    expect(rmse(tv.image.data, truth.data)).toBeLessThan(rmse(rl.image.data, truth.data));
    const clean = blur(truth);
    const rlClean = tvRlDeconvolve(clean, psf, { iterations: 60, lambda: 0, ...NOISELESS });
    const tvClean = tvRlDeconvolve(clean, psf, { iterations: 60, lambda: 0.002, ...NOISELESS });
    // Measured 0.0800 (RL) versus 0.0927 (TV-RL): TV costs accuracy on genuine fine texture.
    expect(rmse(tvClean.image.data, truth.data)).toBeGreaterThan(rmse(rlClean.image.data, truth.data));
  });
});

describe('comparison against the Wiener reference (seeded 64x64 texture, Gaussian sigma 1.5, reflect)', () => {
  const truth = textured(64, 7);
  const K_GRID = [1e-1, 3e-2, 1e-2, 3e-3, 1e-3, 3e-4, 1e-4];
  const bestWiener = (obs: FloatImage, reference: FloatImage): { k: number; rmse: number; psnr: number } => {
    let best = { k: 0, rmse: Infinity, psnr: 0 };
    for (const k of K_GRID) {
      const e = rmse(wienerDeconvolve(obs, psf, { noiseToSignal: k }).image.data, reference.data);
      if (e < best.rmse)
        best = { k, rmse: e, psnr: psnr(wienerDeconvolve(obs, psf, { noiseToSignal: k }).image.data, reference.data) };
    }
    return best;
  };

  it('noise-free: Wiener (oracle K) is far more accurate than TV-RL at any iteration count tried', () => {
    const obs = blur(truth);
    const wiener = bestWiener(obs, truth);
    const tvDefault = tvRlDeconvolve(obs, psf, { ...NOISELESS });
    const tvLong = tvRlDeconvolve(obs, psf, { iterations: 100, lambda: 0, ...NOISELESS });
    const tvLongReg = tvRlDeconvolve(obs, psf, { iterations: 100, lambda: 0.002, ...NOISELESS });
    const e = {
      blurred: rmse(obs.data, truth.data),
      tvDefault: rmse(tvDefault.image.data, truth.data),
      tvLong: rmse(tvLong.image.data, truth.data),
      tvLongReg: rmse(tvLongReg.image.data, truth.data),
    };
    // Measured RMSE: blurred 0.1192; Wiener best on this grid 0.0225 (K 1e-4, 32.95 dB; K 1e-5 would give 0.0198);
    // TV-RL 30 it / 0.002 0.0961, RL 100 it 0.0694, TV-RL 100 it / 0.002 0.0908.
    expect(wiener.rmse).toBeLessThan(0.03);
    expect(wiener.psnr).toBeGreaterThan(30);
    for (const v of [e.tvDefault, e.tvLong, e.tvLongReg]) {
      expect(v).toBeLessThan(e.blurred); // every TV-RL variant does improve on the blurred input
      expect(v).toBeGreaterThan(wiener.rmse * 2); // but Wiener is more than 2x better (measured 3.1x to 4.3x)
    }
    // More plain-RL iterations keep improving (slow convergence), TV costs accuracy on noise-free texture.
    expect(e.tvLong).toBeLessThan(e.tvDefault);
    expect(e.tvLongReg).toBeGreaterThan(e.tvLong);
  });

  it.each([
    // noise sigma, Wiener-oracle RMSE measured, blurred RMSE measured
    [0.01, 0.0632, 0.1198],
    [0.03, 0.0985, 0.1235],
  ])(
    'noise sigma %f: both improve on the blurred input; the oracle-K Wiener is not beaten on texture',
    (noise, wMeasured, bMeasured) => {
      const obs = observe(truth, noise);
      const blurred = rmse(obs.data, truth.data);
      expect(Math.abs(blurred - bMeasured)).toBeLessThan(0.002);
      const wiener = bestWiener(obs, truth);
      expect(Math.abs(wiener.rmse - wMeasured)).toBeLessThan(0.005);
      const tv = tvRlDeconvolve(obs, psf, { ...NOISELESS });
      // Measured TV-RL default (30 it, lambda 0.002): 0.0972 at 0.01, 0.1036 at 0.03.
      expect(rmse(tv.image.data, truth.data)).toBeLessThan(blurred * 0.9);
      expect(wiener.rmse).toBeLessThan(blurred * 0.9);
      // Honest result: Wiener with an oracle K is no worse than TV-RL's default here by more than rounding.
      expect(wiener.rmse).toBeLessThan(rmse(tv.image.data, truth.data) * 1.02);
    }
  );

  it('piecewise-constant scene: TV-RL beats the oracle-K Wiener by more than 1.4x at both noise levels', () => {
    const scene = blocks();
    for (const [noise, lambda] of [
      [0.01, 0.01],
      [0.03, 0.01],
    ] as const) {
      const obs = observe(scene, noise, 5);
      const wiener = bestWiener(obs, scene);
      const tv = tvRlDeconvolve(obs, psf, { iterations: 100, lambda, ...NOISELESS });
      // Measured RMSE: noise 0.01 Wiener 0.0444 (K 1e-2) vs TV-RL 0.0176; noise 0.03 Wiener 0.0548 (K 0.03) vs 0.0267.
      expect(rmse(tv.image.data, scene.data) * 1.4).toBeLessThan(wiener.rmse);
    }
  });

  it('ringing: TV-RL step over/undershoot is reported and no larger than Wiener at the same blur', () => {
    const step = gray(64, 16, (x) => (x < 32 ? 0.2 : 0.8));
    const obs = blur(step);
    const overshoot = (img: FloatImage): number => {
      let hi = 0;
      let lo = 0;
      for (const v of img.data) {
        hi = Math.max(hi, v - 0.8);
        lo = Math.max(lo, 0.2 - v);
      }
      return Math.max(hi, lo);
    };
    const tv = overshoot(tvRlDeconvolve(obs, psf, { ...NOISELESS }).image);
    const wiener = overshoot(wienerDeconvolve(obs, psf, { noiseToSignal: 1e-3 }).image);
    // Wiener K 1e-3 measured 0.049 (8.1% of the step). TV-RL at 30 iterations does not ring beyond that.
    expect(wiener).toBeGreaterThan(0.03);
    expect(tv).toBeLessThan(wiener);
  });
});

describe('saturated highlight (the Wiener failure case)', () => {
  const radiance = gray(64, 64, (x, y) => ((x - 32) ** 2 + (y - 32) ** 2 < 64 ? 3 : 0.3));
  const sensor: FloatImage = { ...blur(radiance), data: blur(radiance).data.map((v) => Math.min(1, v)) };
  const truthClipped = radiance.data.map((v) => Math.min(1, v));
  const maxOf = (d: ArrayLike<number>): number => {
    let m = -Infinity;
    for (let i = 0; i < d.length; i++) m = Math.max(m, d[i]);
    return m;
  };

  it('the saturation mask makes TV-RL far better than Wiener against the clipped truth, but not better than doing nothing by much', () => {
    const wiener = rmse(wienerDeconvolve(sensor, psf, { noiseToSignal: 1e-3 }).image.data, truthClipped);
    const masked = tvRlDeconvolve(sensor, psf, { saturationLevel: 0.999, ...NOISELESS });
    const e = rmse(masked.image.data, truthClipped);
    const clippedBlur = rmse(sensor.data, truthClipped);
    // Measured RMSE vs the clipped truth: clipped blur 0.0922, Wiener 0.2197, masked TV-RL 0.0893, 100 it 0.0852.
    expect(wiener).toBeGreaterThan(0.2);
    expect(e).toBeLessThan(wiener / 2);
    expect(e).toBeLessThan(clippedBlur * 1.05);
    expect(masked.metrics.channels[0].saturatedSamples).toBeGreaterThan(0);
    expect(masked.metrics.channels[0].maskedSamples).toBeGreaterThan(masked.metrics.channels[0].saturatedSamples);
    // No highlight overshoot beyond the clip (measured max 1.002).
    expect(maxOf(masked.image.data)).toBeLessThan(1.05);
  });

  it('without a mask plain RL treats clipped samples as data and overshoots; with an un-dilated mask the core runs away', () => {
    const unmasked = tvRlDeconvolve(sensor, psf, { ...NOISELESS });
    // Measured: RMSE 0.1264 (better than Wiener 0.22, worse than the mask 0.0893), max 1.37.
    expect(maxOf(unmasked.image.data)).toBeGreaterThan(1.2);
    expect(rmse(unmasked.image.data, truthClipped)).toBeLessThan(0.2);
    const bare = tvRlDeconvolve(sensor, psf, { saturationLevel: 0.999, saturationDilation: 'none', ...NOISELESS });
    // Measured max 4.64 after 30 iterations: nothing bounds the unobserved core from above. This is why the default dilates.
    expect(maxOf(bare.image.data)).toBeGreaterThan(2);
  });
});

describe('wrong PSF', () => {
  it('stays finite, is no worse than the blurred input for a PSF that is too small, and far safer than Wiener for one too large', () => {
    const truth = textured(64, 7);
    const obs = blur(truth);
    const blurred = rmse(obs.data, truth.data);
    const run = (sigma: number): { tv: number; wiener: number; status: string } => {
      const p = gaussianPsf(sigma);
      const r = tvRlDeconvolve(obs, p, { ...NOISELESS });
      for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
      return {
        tv: rmse(r.image.data, truth.data),
        wiener: rmse(wienerDeconvolve(obs, p, { noiseToSignal: 1e-3 }).image.data, truth.data),
        status: r.status,
      };
    };
    // Measured (TV-RL 30 it, lambda 0.002 / Wiener K 1e-3 / blurred 0.1192): sigma 0.8 0.1083/0.1063, 1.0 0.1010/0.0955,
    // 1.5 0.0961/0.0330, 2.0 0.1159/0.1190, 3.0 0.1311/0.5481.
    const results = new Map([0.8, 1.0, 1.5, 2.0, 3.0].map((s) => [s, run(s)]));
    for (const r of results.values()) expect(r.status).toBe('ok');
    expect(results.get(0.8)!.tv).toBeLessThan(blurred);
    expect(results.get(1.0)!.tv).toBeLessThan(blurred);
    expect(results.get(1.5)!.tv).toBeLessThan(results.get(1.0)!.tv);
    expect(results.get(1.5)!.tv).toBeLessThan(results.get(2.0)!.tv);
    // A far-too-large PSF: TV-RL degrades gracefully (about 10% worse than blurred), Wiener is 4.6x worse.
    expect(results.get(3.0)!.tv).toBeLessThan(blurred * 1.3);
    expect(results.get(3.0)!.wiener).toBeGreaterThan(blurred * 3);
    // Honest: with the correct PSF Wiener is the more accurate of the two.
    expect(results.get(1.5)!.wiener).toBeLessThan(results.get(1.5)!.tv);
  });
});

describe('guards', () => {
  it('rejects non-finite input by default and counts it under sanitize', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const img = textured(16, 1);
      img.data[37] = bad;
      expect(failCode(() => tvRlDeconvolve(img, gaussianPsf(1)))).toBe('non-finite-input');
    }
    const img = textured(16, 1);
    img.data[37] = NaN;
    img.data[100] = Infinity;
    const r = tvRlDeconvolve(img, gaussianPsf(1), { nonFinite: 'sanitize', iterations: 4 });
    expect(r.metrics.nonFiniteSamples).toBe(2);
    for (const v of r.image.data) expect(Number.isFinite(v)).toBe(true);
  });

  it('rejects a kernel larger than the image and bad images / PSFs / options with typed errors', () => {
    expect(failCode(() => tvRlDeconvolve(textured(8, 1), gaussianPsf(3)))).toBe('kernel-too-large');
    expect(failCode(() => tvRlDeconvolve(textured(13, 1), gaussianPsf(1.5), { iterations: 1 }))).toBeUndefined();
    expect(failCode(() => tvRlDeconvolve({ width: 0, height: 4, channels: 1, data: new Float32Array(0) }, psf))).toBe(
      'invalid-image'
    );
    expect(failCode(() => tvRlDeconvolve({ width: 4, height: 4, channels: 1, data: new Float32Array(3) }, psf))).toBe(
      'invalid-image'
    );
    expect(
      failCode(() => tvRlDeconvolve(textured(16, 1), { width: 3, height: 3, data: new Float32Array(9).fill(1) }))
    ).toBe('invalid-psf');
    const img = textured(16, 1);
    const bad = (o: TvRlOptions): string | undefined => failCode(() => tvRlDeconvolve(img, gaussianPsf(1), o));
    expect(bad({ lambda: -1 })).toBe('invalid-option');
    expect(bad({ lambda: NaN })).toBe('invalid-option');
    expect(bad({ tolerance: -1 })).toBe('invalid-option');
    expect(bad({ strength: 2 })).toBe('invalid-option');
    expect(bad({ divergenceFactor: 1 })).toBe('invalid-option');
    expect(bad({ saturationLevel: NaN })).toBe('invalid-option');
    expect(bad({ saturationDilation: 'wide' as 'psf' })).toBe('invalid-option');
    expect(bad({ boundary: 'wrap' as 'periodic' })).toBe('invalid-option');
    expect(bad({ alphaChannel: 1 })).toBe('invalid-option');
    expect(bad({ nonFinite: 'ignore' as 'reject' })).toBe('invalid-option');
    expect(bad({ maxWork: 0 })).toBe('invalid-option');
  });

  it('charges the work budget from sizes alone and rejects BEFORE allocating', () => {
    const OriginalF64 = globalThis.Float64Array;
    let large = 0;
    class Spy64 extends OriginalF64 {
      constructor(...args: unknown[]) {
        super(...(args as [number]));
        if (this.length > 4096) large++;
      }
    }
    const img = gray(128, 128, (x, y) => 0.4 + 0.2 * Math.sin(x * 0.3 + y * 0.2));
    const small = gaussianPsf(1);
    globalThis.Float64Array = Spy64 as unknown as Float64ArrayConstructor;
    try {
      expect(failCode(() => tvRlDeconvolve(img, small, { iterations: 3, maxWork: 1000 }))).toBe('work-budget-exceeded');
      expect(large).toBe(0);
      // Sanity: with an ample budget the spy does see large buffers, so the zero above is meaningful.
      tvRlDeconvolve(img, small, { iterations: 1 });
      expect(large).toBeGreaterThan(0);
    } finally {
      globalThis.Float64Array = OriginalF64;
    }
  });

  it('work formula: exactly at budget passes, one under fails; defaults are sane', () => {
    const img = textured(16, 1);
    const p = gaussianPsf(1);
    const work = tvRlWork(16, 16, 1, p, 3);
    expect(work).toBe(1 * (2 * 3 + 2) * 16 * 16 * p.width * p.height);
    expect(failCode(() => tvRlDeconvolve(img, p, { iterations: 3, maxWork: work }))).toBeUndefined();
    expect(failCode(() => tvRlDeconvolve(img, p, { iterations: 3, maxWork: work - 1 }))).toBe('work-budget-exceeded');
    // Alpha is not charged.
    const rgba: FloatImage = { width: 16, height: 16, channels: 4, data: new Float32Array(16 * 16 * 4).fill(0.5) };
    const w3 = tvRlWork(16, 16, 3, p, 3);
    expect(failCode(() => tvRlDeconvolve(rgba, p, { iterations: 3, alphaChannel: 3, maxWork: w3 }))).toBeUndefined();
    expect(failCode(() => tvRlDeconvolve(rgba, p, { iterations: 3, maxWork: w3 }))).toBe('work-budget-exceeded');
    // A 4k x 3k image with default iterations is outside the default budget (direct convolution is for experiments).
    expect(tvRlWork(4000, 3000, 3, gaussianPsf(1.5), 30)).toBeGreaterThan(DEFAULT_MAX_WORK);
  });

  it('aborts via AbortSignal (before start, between channels and part-way through iterations)', () => {
    const base = textured(24, 1).data;
    const img: FloatImage = {
      width: 24,
      height: 24,
      channels: 3,
      data: Float32Array.from({ length: 24 * 24 * 3 }, (_, i) => base[i % base.length]),
    };
    const ac = new AbortController();
    ac.abort();
    expect(failCode(() => tvRlDeconvolve(img, gaussianPsf(1), { signal: ac.signal }))).toBe('aborted');
    for (const threshold of [2, 5, 20, 60]) {
      let polls = 0;
      const flaky = {
        get aborted() {
          return ++polls > threshold;
        },
      } as AbortSignal;
      expect(failCode(() => tvRlDeconvolve(img, gaussianPsf(1), { iterations: 30, signal: flaky }))).toBe('aborted');
    }
    expect(tvRlDeconvolve(img, gaussianPsf(1), { iterations: 3, signal: new AbortController().signal }).status).toBe(
      'ok'
    );
  });
});

describe('dependency support (halo) for tiling', () => {
  it('tvRlHalo is K * max(2 r, 1) and the ticket bound K * (r + 1) is a lower bound', () => {
    expect(tvRlHalo(0, 5)).toBe(0);
    expect(tvRlHalo(1, 0)).toBe(1);
    expect(tvRlHalo(10, 0)).toBe(10);
    expect(tvRlHalo(1, 1)).toBe(2);
    expect(tvRlHalo(5, 2)).toBe(20);
    expect(tvRlHalo(30, 6)).toBe(360);
    for (let K = 0; K <= 6; K++) {
      for (let r = 0; r <= 8; r++) {
        expect(tvRlHalo(K, r)).toBeGreaterThanOrEqual(tvRlHaloLowerBound(K, r));
        expect(tvRlHalo(K, r)).toBeGreaterThanOrEqual(K * (r + 1));
        if (r <= 1) expect(tvRlHalo(K, r)).toBe(tvRlHaloLowerBound(K, r));
        else if (K > 0) expect(tvRlHalo(K, r)).toBeGreaterThan(tvRlHaloLowerBound(K, r));
      }
    }
    expect(tvRlHaloLowerBound(5, 2)).toBe(15);
    expect(failCode(() => tvRlHalo(-1, 2))).toBe('invalid-option');
    expect(failCode(() => tvRlHalo(1.5, 2))).toBe('invalid-option');
    expect(failCode(() => tvRlHalo(2, -1))).toBe('invalid-option');
    expect(failCode(() => tvRlHaloLowerBound(2, 0.5))).toBe('invalid-option');
  });

  it('tvRlPsfRadius is the largest tap offset from the PSF origin', () => {
    expect(tvRlPsfRadius(identityPsf())).toBe(0);
    expect(tvRlPsfRadius(gaussianPsf(1.5))).toBe(6);
    // Even 4x2 kernel: origin (2, 1): reach 2 left, 1 right in x; 1 up, 0 down in y.
    expect(tvRlPsfRadius({ width: 4, height: 2, data: new Float32Array(8).fill(1 / 8) })).toBe(2);
  });

  const box5: Psf = { width: 5, height: 5, data: new Float32Array(25).fill(1 / 25) };
  const fixedRun = (img: FloatImage, p: Psf, K: number): FloatImage =>
    // Fixed count, no global stop: the only configuration whose output is local.
    tvRlDeconvolve(img, p, { iterations: K, lambda: 0.01, tolerance: 0, divergenceFactor: 1e9 }).image;

  it('influence experiment: a perturbation reaches exactly K * max(2 r, 1) pixels and no further (box PSF, r = 2)', () => {
    const base = textured(41, 3);
    const target = 20;
    for (const K of [1, 2]) {
      const halo = tvRlHalo(K, tvRlPsfRadius(box5));
      const ref = fixedRun(base, box5, K).data[target * 41 + target];
      const influenced = (d: number): boolean => {
        const pert: FloatImage = { ...base, data: Float32Array.from(base.data) };
        pert.data[target * 41 + target + d] += 3;
        return fixedRun(pert, box5, K).data[target * 41 + target] !== ref;
      };
      expect(influenced(halo)).toBe(true); // the support really extends to the halo ...
      expect(influenced(halo + 1)).toBe(false); // ... and not one pixel further
      // The ticket's K * (r + 1) is too small: a pixel beyond it still changes the target.
      expect(tvRlHaloLowerBound(K, 2)).toBeLessThan(halo);
      expect(influenced(tvRlHaloLowerBound(K, 2) + 1)).toBe(true);
    }
  });

  it('a tile with a tvRlHalo margin reproduces the whole-image core bit-exactly (fixed iterations)', () => {
    const size = 64;
    const whole = textured(size, 12);
    for (const [p, K] of [
      [box5, 2],
      [gaussianPsf(1), 1],
    ] as const) {
      const halo = tvRlHalo(K, tvRlPsfRadius(p));
      const c0 = 24;
      const c1 = 40; // core [24, 40)
      const t0 = c0 - halo;
      const t1 = c1 + halo;
      expect(t0).toBeGreaterThanOrEqual(0);
      expect(t1).toBeLessThanOrEqual(size);
      const tile = gray(t1 - t0, t1 - t0, (x, y) => whole.data[(y + t0) * size + (x + t0)]);
      const fullOut = fixedRun(whole, p, K);
      const tileOut = fixedRun(tile, p, K);
      for (let y = c0; y < c1; y++)
        for (let x = c0; x < c1; x++)
          expect(tileOut.data[(y - t0) * tile.width + (x - t0)]).toBe(fullOut.data[y * size + x]);
      // One pixel too little halo is not exact (the border handling of the tile leaks into the core).
      const s0 = c0 - (halo - 1);
      const s1 = c1 + (halo - 1);
      const short = gray(s1 - s0, s1 - s0, (x, y) => whole.data[(y + s0) * size + (x + s0)]);
      const shortOut = fixedRun(short, p, K);
      let differs = false;
      for (let y = c0; y < c1; y++)
        for (let x = c0; x < c1; x++)
          if (shortOut.data[(y - s0) * short.width + (x - s0)] !== fullOut.data[y * size + x]) differs = true;
      expect(differs).toBe(true);
    }
  });
});
