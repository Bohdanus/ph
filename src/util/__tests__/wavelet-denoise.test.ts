import { describe, expect, it } from 'vitest';

import type { FloatImage } from '../frequency-separation.ts';
import {
  B3_SPLINE_KERNEL,
  bayesShrinkThreshold,
  madSigma,
  softThreshold,
  swtDecompose,
  swtDenoise,
  swtDenoiseRgba8,
  swtHalo,
  swtNoiseGain,
  swtReconstruct,
} from '../wavelet-denoise.ts';

/** mulberry32 seeded PRNG. */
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

const randomImage = (width: number, height: number, channels: number, seed: number, scale = 1): FloatImage => {
  const r = rng(seed);
  const data = new Float32Array(width * height * channels);
  for (let i = 0; i < data.length; i++) data[i] = r() * scale;
  return { width, height, channels, data };
};

const noiseImage = (width: number, height: number, sigma: number, seed: number, base = 0): FloatImage => {
  const g = gaussianSource(seed);
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = base + sigma * g();
  return { width, height, channels: 1, data };
};

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

const meanSquare = (v: ArrayLike<number>, around = 0): number => {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += (v[i] - around) ** 2;
  return s / v.length;
};

/** Independent 1-D kernel of the level-J smoother, built by explicit convolution. */
const residualKernelEnergy = (levels: number): number => {
  let k: number[] = [1];
  for (let j = 0; j < levels; j++) {
    const step = 2 ** j;
    const d: number[] = new Array<number>(4 * step + 1).fill(0);
    [1, 4, 6, 4, 1].forEach((v, i) => (d[i * step] = v / 16));
    const out: number[] = new Array<number>(k.length + d.length - 1).fill(0);
    for (let i = 0; i < k.length; i++) for (let j2 = 0; j2 < d.length; j2++) out[i + j2] += k[i] * d[j2];
    k = out;
  }
  return k.reduce((s, v) => s + v * v, 0);
};

const binomialSmoothX = (src: Float32Array, w: number, passes: number): Float64Array => {
  const k = [1, 4, 6, 4, 1].map((v) => v / 16);
  let cur = Float64Array.from(src);
  for (let pass = 0; pass < passes; pass++) {
    const next = new Float64Array(cur.length);
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let t = -2; t <= 2; t++) acc += k[t + 2] * cur[y * w + Math.min(w - 1, Math.max(0, x + t))];
        next[y * w + x] = acc;
      }
    }
    cur = next;
  }
  return cur;
};

describe('B3 spline kernel and noise gains', () => {
  it('is the normalised binomial [1 4 6 4 1] / 16', () => {
    expect(B3_SPLINE_KERNEL.reduce((s, v) => s + v, 0)).toBe(1);
    expect(B3_SPLINE_KERNEL[2]).toBe(0.375);
  });

  it('level-0 gains match the closed form', () => {
    const h0 = 6 / 16;
    const a1 = 70 / 256;
    const g = swtNoiseGain(1);
    expect(g.detail[0]).toBeCloseTo(Math.sqrt(1 + a1 * a1 - 2 * h0 * h0), 12);
    expect(g.residual).toBeCloseTo(a1, 12);
  });

  it('predict the measured band std of white noise (512x512, levels 0..2 and the residual)', () => {
    const sigma = 0.2;
    const img = noiseImage(512, 512, sigma, 17);
    const dec = swtDecompose(img, { levels: 3 });
    const gain = swtNoiseGain(3);
    for (let j = 0; j < 3; j++) {
      const measured = Math.sqrt(meanSquare(dec.details[j]));
      expect(Math.abs(measured / (sigma * gain.detail[j]) - 1)).toBeLessThan(0.04);
    }
    expect(Math.abs(Math.sqrt(meanSquare(dec.residual)) / (sigma * gain.residual) - 1)).toBeLessThan(0.1);
  });

  it('halo grows as 2 * (2^levels - 1)', () => {
    expect([1, 2, 3, 4].map(swtHalo)).toEqual([2, 6, 14, 30]);
    expect(() => swtHalo(0)).toThrow(RangeError);
  });
});

describe('swtDecompose / swtReconstruct', () => {
  it('reconstructs perfectly (<= 1e-6 on unit data) for 1..6 levels, both borders, linear and edge-stopping', () => {
    let worst = 0;
    for (const edge of ['clamp', 'mirror'] as const) {
      for (const edgeSigma of [undefined, 0.15]) {
        for (let levels = 1; levels <= 6; levels++) {
          const img = randomImage(37, 29, 3, 40 + levels);
          const dec = swtDecompose(img, { levels, edge, edgeSigma });
          expect(dec.details).toHaveLength(levels);
          worst = Math.max(worst, maxAbsDiff(swtReconstruct(dec).data, img.data));
        }
      }
    }
    expect(worst).toBeLessThan(1e-6);
  });

  it('reconstructs 0..255 data to 1e-4 absolute', () => {
    const img = randomImage(41, 33, 1, 5, 255);
    expect(maxAbsDiff(swtReconstruct(swtDecompose(img, { levels: 4 })).data, img.data)).toBeLessThan(1e-4);
  });

  it('reconstructs images smaller than the a-trous support', () => {
    const img = randomImage(3, 2, 1, 1);
    expect(maxAbsDiff(swtReconstruct(swtDecompose(img, { levels: 4 })).data, img.data)).toBeLessThan(1e-6);
  });

  it('maps a constant image to zero details and the same residual', () => {
    for (const edgeSigma of [undefined, 0.1]) {
      const data = new Float32Array(20 * 14 * 2).fill(0.37);
      const dec = swtDecompose({ width: 20, height: 14, channels: 2, data }, { levels: 3, edgeSigma });
      for (const band of dec.details) for (const v of band) expect(Math.abs(v)).toBeLessThan(1e-7);
      expect(maxAbsDiff(dec.residual, data)).toBeLessThan(1e-7);
    }
  });

  it('has a dependency halo no larger than swtHalo(levels) for the linear transform', () => {
    const size = 80;
    const levels = 2;
    const base = randomImage(size, size, 1, 3);
    const a = swtDecompose(base, { levels });
    const poked = { ...base, data: Float32Array.from(base.data) };
    poked.data[40 * size + 40 + swtHalo(levels) + 1] += 5;
    const b = swtDecompose(poked, { levels });
    for (let j = 0; j < levels; j++) expect(b.details[j][40 * size + 40]).toBe(a.details[j][40 * size + 40]);
    expect(b.residual[40 * size + 40]).toBe(a.residual[40 * size + 40]);
  });

  it('keeps a step sharp in the coarse residual only when edge-stopping is on', () => {
    const w = 48;
    const data = new Float32Array(w * w);
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) data[y * w + x] = x < 24 ? 0 : 100;
    const img: FloatImage = { width: w, height: w, channels: 1, data };
    const linear = swtDecompose(img, { levels: 3 });
    const stopped = swtDecompose(img, { levels: 3, edgeSigma: 10 });
    const row = 20 * w;
    // Linear smoothing bleeds across the edge; the bilateral step leaves the plateaus untouched.
    expect(linear.residual[row + 23]).toBeGreaterThan(5);
    expect(linear.residual[row + 24]).toBeLessThan(95);
    expect(stopped.residual[row + 23]).toBeLessThan(0.01);
    expect(stopped.residual[row + 24]).toBeGreaterThan(99.99);
    expect(maxAbsDiff(swtReconstruct(stopped).data, data)).toBeLessThan(1e-4);
  });

  it('is deterministic', () => {
    const img = randomImage(25, 25, 3, 6);
    const a = swtDecompose(img, { levels: 3, edgeSigma: 0.2 });
    const b = swtDecompose(img, { levels: 3, edgeSigma: 0.2 });
    expect(maxAbsDiff(a.residual, b.residual)).toBe(0);
    for (let j = 0; j < 3; j++) expect(maxAbsDiff(a.details[j], b.details[j])).toBe(0);
  });

  it('rejects bad options', () => {
    const img = randomImage(8, 8, 1, 1);
    expect(() => swtDecompose(img, { levels: 0 })).toThrow(RangeError);
    expect(() => swtDecompose(img, { levels: 2.5 })).toThrow(RangeError);
    expect(() => swtDecompose(img, { levels: 2, edgeSigma: -1 })).toThrow(RangeError);
    expect(() => swtDecompose({ ...img, data: new Float32Array(3) }, { levels: 1 })).toThrow(RangeError);
  });
});

describe('thresholds and noise estimation', () => {
  it('soft-thresholds symmetrically', () => {
    expect([-5, -1, -0.5, 0, 0.5, 1, 5].map((x) => softThreshold(x, 1))).toEqual([-4, 0, 0, 0, 0, 0, 4]);
    expect(softThreshold(3, 0)).toBe(3);
  });

  it('MAD estimates Gaussian sigma and ignores outliers', () => {
    const g = gaussianSource(4);
    const v = Float64Array.from({ length: 20000 }, () => 3 * g());
    expect(Math.abs(madSigma(v) / 3 - 1)).toBeLessThan(0.03);
    for (let i = 0; i < 600; i++) v[i] = 500; // 3% gross outliers
    expect(Math.abs(madSigma(v) / 3 - 1)).toBeLessThan(0.05);
    const plain = Math.sqrt(meanSquare(v, v.reduce((s, x) => s + x, 0) / v.length));
    expect(plain).toBeGreaterThan(50);
  });

  it('BayesShrink zeroes a pure-noise band and keeps a lower threshold for a signal band', () => {
    const g = gaussianSource(9);
    const noise = Float32Array.from({ length: 5000 }, () => g());
    // Variance below the noise level: judged pure noise, everything is removed.
    expect(
      bayesShrinkThreshold(
        noise.map((v) => 0.5 * v),
        1
      )
    ).toBe(Math.max(...Array.from(noise, (v) => Math.abs(0.5 * v))));
    // Band with strong signal energy: threshold is a small fraction of the noise-dominated regime.
    const signalBand = noise.map((v, i) => v + (i % 2 ? 6 : -6));
    const t = bayesShrinkThreshold(signalBand, 1);
    expect(t).toBeGreaterThan(0.1);
    expect(t).toBeLessThan(0.5);
  });
});

describe('swtDenoise', () => {
  it('removes pure noise down to the residual: variance falls by the kernel-predicted factor', () => {
    const sigma = 0.1;
    const levels = 3;
    const expectedRatio = residualKernelEnergy(levels) ** 2; // 2-D variance gain of the residual
    let total = 0;
    let before = 0;
    const trials = 8;
    for (let seed = 1; seed <= trials; seed++) {
      const img = noiseImage(256, 256, sigma, 300 + seed);
      const { image } = swtDenoise(img, { levels, noiseSigma: sigma });
      total += meanSquare(image.data);
      before += meanSquare(img.data);
    }
    expect(Math.abs(before / trials / sigma ** 2 - 1)).toBeLessThan(0.02);
    const ratio = total / trials / sigma ** 2;
    expect(Math.abs(ratio / expectedRatio - 1)).toBeLessThan(0.1);
    expect(ratio).toBeLessThan(0.05); // a large absolute reduction, not just the right ratio
  });

  it('estimates the noise level itself (MAD of the finest band) within 5%', () => {
    const sigma = 0.07;
    const img = noiseImage(256, 256, sigma, 11, 0.5);
    const { noiseSigma } = swtDenoise(img, { levels: 3 });
    expect(Math.abs(noiseSigma[0] / sigma - 1)).toBeLessThan(0.05);
  });

  it('strength 0 returns the source untouched and strength scales the removal monotonically', () => {
    const sigma = 0.1;
    const img = noiseImage(128, 128, sigma, 21);
    const zero = swtDenoise(img, { strength: 0 });
    expect(maxAbsDiff(zero.image.data, img.data)).toBe(0);
    expect(zero.image.data).not.toBe(img.data);
    const energy = [0.25, 0.5, 1].map((strength) =>
      meanSquare(swtDenoise(img, { noiseSigma: sigma, strength }).image.data)
    );
    expect(energy[0]).toBeGreaterThan(energy[1]);
    expect(energy[1]).toBeGreaterThan(energy[2]);
    expect(energy[0]).toBeLessThan(meanSquare(img.data));
  });

  it('preserves a step edge while flattening noise on both sides (edge-stopping)', () => {
    const w = 96;
    const sigma = 0.05;
    const g = gaussianSource(51);
    const clean = new Float32Array(w * w);
    const data = new Float32Array(w * w);
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        clean[y * w + x] = x < 48 ? 0.2 : 0.8;
        data[y * w + x] = clean[y * w + x] + sigma * g();
      }
    }
    const img: FloatImage = { width: w, height: w, channels: 1, data };
    const rms = (out: Float32Array, x0: number, x1: number): number => {
      let s = 0;
      let n = 0;
      for (let y = 8; y < w - 8; y++) {
        for (let x = x0; x < x1; x++) {
          s += (out[y * w + x] - clean[y * w + x]) ** 2;
          n++;
        }
      }
      return Math.sqrt(s / n);
    };
    const edgeStep = (out: Float32Array): number => {
      let s = 0;
      for (let y = 8; y < w - 8; y++)
        s += (out[y * w + 48] + out[y * w + 49]) / 2 - (out[y * w + 46] + out[y * w + 47]) / 2;
      return s / (w - 16);
    };
    const stopped = swtDenoise(img, { levels: 3, noiseSigma: sigma, edgeSigma: 3 * sigma, threshold: 'universal' })
      .image.data;

    // Flat regions: error well below the input noise.
    expect(rms(stopped, 8, 40)).toBeLessThan(0.5 * sigma);
    expect(rms(stopped, 56, w - 8)).toBeLessThan(0.5 * sigma);
    // The jump across the edge keeps (almost) its full 0.6 height, and the pixels right next to the
    // edge stay on their own side's plateau.
    expect(edgeStep(stopped)).toBeGreaterThan(0.58);
    expect(edgeStep(stopped)).toBeLessThan(0.62);
    expect(rms(stopped, 47, 49)).toBeLessThan(1.2 * sigma);

    // Contrast: six passes of a plain binomial smoother (no edge stopping) across the edge.
    const smoothed = binomialSmoothX(data, w, 6);
    let s = 0;
    let n = 0;
    for (let y = 8; y < w - 8; y++) {
      for (let x = 47; x < 49; x++) {
        s += (smoothed[y * w + x] - clean[y * w + x]) ** 2;
        n++;
      }
    }
    expect(Math.sqrt(s / n)).toBeGreaterThan(3 * rms(stopped, 47, 49));
  });

  it('leaves a constant image unchanged', () => {
    for (const edgeSigma of [undefined, 0.05]) {
      const data = new Float32Array(30 * 20 * 3).fill(0.42);
      const { image } = swtDenoise({ width: 30, height: 20, channels: 3, data }, { edgeSigma });
      expect(maxAbsDiff(image.data, data)).toBeLessThan(1e-6);
    }
  });

  it('is deterministic and does not mutate its input', () => {
    const img = noiseImage(64, 64, 0.1, 99, 0.5);
    const copy = Float32Array.from(img.data);
    const a = swtDenoise(img, { levels: 3, edgeSigma: 0.2 });
    const b = swtDenoise(img, { levels: 3, edgeSigma: 0.2 });
    expect(maxAbsDiff(a.image.data, b.image.data)).toBe(0);
    expect(a.thresholds).toEqual(b.thresholds);
    expect(maxAbsDiff(img.data, copy)).toBe(0);
  });

  it('reports one threshold per level and channel and validates inputs', () => {
    const img = randomImage(32, 32, 3, 8);
    const r = swtDenoise(img, { levels: 4, noiseSigma: [0.1, 0.2, 0.3] });
    expect(r.thresholds).toHaveLength(4);
    expect(r.thresholds[0]).toHaveLength(3);
    expect(r.noiseSigma).toEqual([0.1, 0.2, 0.3]);
    expect(() => swtDenoise(img, { noiseSigma: [0.1] })).toThrow(RangeError);
    expect(() => swtDenoise(img, { strength: -1 })).toThrow(RangeError);
  });
});

describe('swtDenoiseRgba8', () => {
  it('reduces noise on a noisy gray RGBA8 image, keeps alpha, and strength 0 is an exact copy', () => {
    const w = 64;
    const g = gaussianSource(5);
    const src = new Uint8ClampedArray(w * w * 4);
    const clean = new Uint8ClampedArray(w * w * 4);
    for (let p = 0; p < w * w; p++) {
      for (let c = 0; c < 3; c++) {
        clean[p * 4 + c] = 120 + c * 10;
        src[p * 4 + c] = 120 + c * 10 + Math.round(8 * g());
      }
      src[p * 4 + 3] = clean[p * 4 + 3] = (p * 7) % 256;
    }
    const err = (a: Uint8ClampedArray): number => {
      let s = 0;
      for (let p = 0; p < w * w; p++) for (let c = 0; c < 3; c++) s += (a[p * 4 + c] - clean[p * 4 + c]) ** 2;
      return Math.sqrt(s / (w * w * 3));
    };
    const out = swtDenoiseRgba8(src, w, w, { levels: 3 });
    expect(err(src)).toBeGreaterThan(7);
    expect(err(out.data)).toBeLessThan(0.4 * err(src));
    expect(Math.abs(out.noiseSigma[0] / 8 - 1)).toBeLessThan(0.15);
    for (let p = 0; p < w * w; p++) expect(out.data[p * 4 + 3]).toBe(src[p * 4 + 3]);
    expect(Array.from(swtDenoiseRgba8(src, w, w, { strength: 0 }).data)).toEqual(Array.from(src));
  });
});
