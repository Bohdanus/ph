import { afterEach, describe, expect, it, vi } from 'vitest';

import { extendIndex, type FloatImage } from '../frequency-separation.ts';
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

// ---------------------------------------------------------------------------------------------
// Independent references for the options that reconstruction cannot see (PEWORK-104 review)
// ---------------------------------------------------------------------------------------------

/**
 * One a-trous smoothing step written straight from the header: every one of the 25 taps is weighted by
 * h[kx] * h[ky] * exp(-|c(q) - c(p)|^2 / (2 edgeSigma^2)), |.| being the Euclidean distance over ALL channels.
 * edgeSigma = Infinity gives weight 1 everywhere, i.e. the linear step.
 */
const referenceStep = (
  c: Float64Array,
  width: number,
  height: number,
  channels: number,
  level: number,
  edge: 'clamp' | 'mirror',
  edgeSigma: number
): Float64Array => {
  const h = [1, 4, 6, 4, 1].map((v) => v / 16);
  const step = 2 ** level;
  const out = new Float64Array(c.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const acc = new Array<number>(channels).fill(0);
      let wsum = 0;
      for (let ky = 0; ky < 5; ky++) {
        for (let kx = 0; kx < 5; kx++) {
          const qx = extendIndex(x + (kx - 2) * step, width, edge);
          const qy = extendIndex(y + (ky - 2) * step, height, edge);
          let d2 = 0;
          for (let ch = 0; ch < channels; ch++) {
            d2 += (c[(qy * width + qx) * channels + ch] - c[(y * width + x) * channels + ch]) ** 2;
          }
          const wgt = h[kx] * h[ky] * (Number.isFinite(edgeSigma) ? Math.exp(-d2 / (2 * edgeSigma ** 2)) : 1);
          wsum += wgt;
          for (let ch = 0; ch < channels; ch++) acc[ch] += wgt * c[(qy * width + qx) * channels + ch];
        }
      }
      for (let ch = 0; ch < channels; ch++) out[(y * width + x) * channels + ch] = acc[ch] / wsum;
    }
  }
  return out;
};

const referenceDecompose = (
  img: FloatImage,
  levels: number,
  edge: 'clamp' | 'mirror',
  edgeSigma: number
): { details: Float32Array[]; residual: Float32Array } => {
  let c: Float64Array = Float64Array.from(img.data);
  const details: Float32Array[] = [];
  for (let j = 0; j < levels; j++) {
    const next = referenceStep(c, img.width, img.height, img.channels, j, edge, edgeSigma);
    details.push(Float32Array.from(c, (v, i) => v - next[i]));
    c = next;
  }
  return { details, residual: Float32Array.from(c) };
};

const channelOf = (band: Float32Array, channels: number, channel: number): Float32Array =>
  Float32Array.from({ length: band.length / channels }, (_, i) => band[i * channels + channel]);

describe('edge, edgeSigma and the all-channel distance take effect (independent reference)', () => {
  it('swtDecompose equals the 25-tap reference for both borders, linear and edge-stopping, 1 and 3 channels', () => {
    for (const channels of [1, 3]) {
      const img = randomImage(13, 10, channels, 200 + channels);
      for (const edgeSigma of [undefined, Infinity, 0.2]) {
        const byEdge = new Map<string, Float32Array>();
        for (const edge of ['clamp', 'mirror'] as const) {
          const dec = swtDecompose(img, { levels: 3, edge, edgeSigma });
          const ref = referenceDecompose(img, 3, edge, edgeSigma ?? Infinity);
          expect(dec.edge).toBe(edge);
          expect(dec.edgeSigma).toBe(edgeSigma === 0.2 ? 0.2 : null);
          expect(maxAbsDiff(dec.residual, ref.residual)).toBeLessThan(1e-5);
          for (let j = 0; j < 3; j++) expect(maxAbsDiff(dec.details[j], ref.details[j])).toBeLessThan(1e-5);
          byEdge.set(edge, dec.residual);
        }
        // Not vacuous: the border rule really changes the result on this image.
        expect(maxAbsDiff(byEdge.get('clamp')!, byEdge.get('mirror')!)).toBeGreaterThan(1e-3);
      }
    }
  });

  it('measures the edge-stopping distance over all channels: a step in one channel stops the smoothing of every channel', () => {
    const w = 24;
    const h = 8;
    const data = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[(y * w + x) * 3 + 1] = x >= 12 ? 1 : 0; // channel 0 and 2 stay 0
    const img: FloatImage = { width: w, height: h, channels: 3, data };
    const at = (band: Float32Array, x: number, ch: number): number => band[(4 * w + x) * 3 + ch];
    const stopped = swtDecompose(img, { levels: 1, edgeSigma: 0.05 }).residual;
    expect(at(stopped, 11, 1)).toBeCloseTo(0, 6);
    expect(at(stopped, 12, 1)).toBeCloseTo(1, 6);
    // Without edge-stopping the same pixel takes (4 + 1) / 16 of the step.
    const linear = swtDecompose(img, { levels: 1 }).residual;
    expect(at(linear, 11, 1)).toBeCloseTo(5 / 16, 6);
    // The weights are shared: the flat channels next to the step are as unaffected as the stepped one.
    for (const ch of [0, 2]) expect(at(stopped, 11, ch)).toBe(0);
    // A step that lives only in channel 1 of 3 must give the same weights as the one-channel image of that step.
    const single = swtDecompose(
      { width: w, height: h, channels: 1, data: channelOf(data, 3, 1) },
      { levels: 1, edgeSigma: 0.05 }
    );
    for (let x = 0; x < w; x++) expect(at(stopped, x, 1)).toBeCloseTo(single.residual[4 * w + x], 6);
  });

  it('swtDenoise decomposes with the requested edge and edgeSigma and thresholds them with the universal formula', () => {
    const img = randomImage(16, 12, 3, 61);
    const levels = 3;
    const sigmas = [0.05, 0.08, 0.1];
    const gain = swtNoiseGain(levels);
    const universal = Math.sqrt(2 * Math.log(16 * 12));
    const results = new Map<string, Float32Array>();
    for (const edge of ['clamp', 'mirror'] as const) {
      for (const edgeSigma of [undefined, 0.3]) {
        const r = swtDenoise(img, { levels, noiseSigma: sigmas, threshold: 'universal', edge, edgeSigma });
        const ref = referenceDecompose(img, levels, edge, edgeSigma ?? Infinity);
        const expected = Float32Array.from(ref.residual);
        for (let j = 0; j < levels; j++) {
          for (let i = 0; i < expected.length; i++) {
            expected[i] += softThreshold(ref.details[j][i], sigmas[i % 3] * gain.detail[j] * universal);
          }
        }
        expect(maxAbsDiff(r.image.data, expected)).toBeLessThan(1e-5);
        results.set(`${edge}/${edgeSigma}`, r.image.data);
      }
    }
    expect(maxAbsDiff(results.get('clamp/undefined')!, results.get('mirror/undefined')!)).toBeGreaterThan(1e-4);
    expect(maxAbsDiff(results.get('clamp/0.3')!, results.get('clamp/undefined')!)).toBeGreaterThan(1e-4);
  });
});

describe('threshold formulas are pinned numerically', () => {
  it('BayesShrink is noiseStd^2 / sqrt(var(band) - noiseStd^2), at noiseStd other than 1', () => {
    const alternating = (a: number, n = 8): number[] => Array.from({ length: n }, (_, i) => (i % 2 ? a : -a)); // var = a^2
    expect(bayesShrinkThreshold(alternating(5), 2)).toBeCloseTo(4 / Math.sqrt(21), 12);
    expect(bayesShrinkThreshold(alternating(3), 0.5)).toBeCloseTo(0.25 / Math.sqrt(8.75), 12);
    expect(bayesShrinkThreshold(alternating(10), 3)).toBeCloseTo(9 / Math.sqrt(91), 12);
  });

  it('BayesShrink returns the band maximum when the band variance does not exceed the noise (boundary included)', () => {
    expect(bayesShrinkThreshold([2, -2, 2, -2], 2)).toBe(2); // var - noise^2 is exactly 0: pure noise, not Infinity
    expect(bayesShrinkThreshold([2, -3, 1, -1], 3)).toBe(3);
    expect(bayesShrinkThreshold([], 1)).toBe(0);
  });

  it('universal is s_j * sqrt(2 ln N) per channel and level, scaled by strength, with N = pixels per channel', () => {
    const img = randomImage(16, 8, 3, 33);
    const sigmas = [0.1, 0.2, 0.3];
    const levels = 3;
    const gain = swtNoiseGain(levels);
    for (const strength of [1, 0.5]) {
      const r = swtDenoise(img, { levels, noiseSigma: sigmas, threshold: 'universal', strength });
      for (let j = 0; j < levels; j++) {
        for (let c = 0; c < 3; c++) {
          expect(r.thresholds[j][c]).toBeCloseTo(
            strength * sigmas[c] * gain.detail[j] * Math.sqrt(2 * Math.log(128)),
            12
          );
        }
      }
    }
  });

  it('universal never uses fewer than 2 pixels for N, so a single pixel still gets sqrt(2 ln 2)', () => {
    const one = { width: 1, height: 1, channels: 1, data: Float32Array.of(0.5) };
    const r = swtDenoise(one, { levels: 1, noiseSigma: 1, threshold: 'universal' });
    expect(r.thresholds[0][0]).toBeCloseTo(swtNoiseGain(1).detail[0] * Math.sqrt(2 * Math.log(2)), 12);
  });

  it('reports BayesShrink thresholds of the band std sigma * gain (times strength), and the per-channel MAD estimate', () => {
    const img = randomImage(24, 20, 2, 71);
    const levels = 3;
    const gain = swtNoiseGain(levels);
    const ref = referenceDecompose(img, levels, 'mirror', Infinity);

    const given = [0.1, 0.15];
    const a = swtDenoise(img, { levels, noiseSigma: given, strength: 0.7 });
    for (let j = 0; j < levels; j++) {
      for (let c = 0; c < 2; c++) {
        const band = channelOf(ref.details[j], 2, c);
        expect(a.thresholds[j][c]).toBeCloseTo(0.7 * bayesShrinkThreshold(band, given[c] * gain.detail[j]), 5);
      }
    }
    expect(a.thresholds[0][0]).toBeGreaterThan(0); // a real threshold, not a zeroed band

    const b = swtDenoise(img, { levels });
    for (let c = 0; c < 2; c++) {
      const estimate = madSigma(channelOf(ref.details[0], 2, c)) / gain.detail[0];
      expect(b.noiseSigma[c]).toBeCloseTo(estimate, 6);
      for (let j = 0; j < levels; j++) {
        const band = channelOf(ref.details[j], 2, c);
        expect(b.thresholds[j][c]).toBeCloseTo(bayesShrinkThreshold(band, estimate * gain.detail[j]), 5);
      }
    }
    expect(b.noiseSigma[0]).not.toBeCloseTo(b.noiseSigma[1], 3);
  });
});

describe('edgeSigma validation', () => {
  it('rejects anything that is not a positive number whose 2 * edgeSigma^2 is usable', () => {
    const img = randomImage(8, 8, 1, 1);
    // NaN and -Infinity used to select the linear transform silently; 1e-170 squared underflows to 0 (all-NaN residual).
    for (const bad of [NaN, -Infinity, -1, 0, 1e-170, 1e-162, Number.MIN_VALUE]) {
      expect(() => swtDecompose(img, { levels: 2, edgeSigma: bad })).toThrow(RangeError);
    }
    expect(() => swtDenoise(img, { edgeSigma: NaN })).toThrow(RangeError);
    expect(() => swtDenoise(img, { edgeSigma: 1e-170 })).toThrow(RangeError);
  });

  it('only omission or Infinity means linear; a tiny or a huge usable edgeSigma is kept as given', () => {
    const img = randomImage(8, 8, 1, 2);
    const linear = swtDecompose(img, { levels: 2 });
    expect(linear.edgeSigma).toBeNull();
    const inf = swtDecompose(img, { levels: 2, edgeSigma: Infinity });
    expect(inf.edgeSigma).toBeNull();
    expect(maxAbsDiff(inf.residual, linear.residual)).toBe(0);

    const tiny = swtDecompose(img, { levels: 2, edgeSigma: 1e-100 });
    expect(tiny.edgeSigma).toBe(1e-100);
    expect(Array.from(tiny.residual).every(Number.isFinite)).toBe(true);
    expect(Array.from(tiny.details[0]).every((v) => v === 0)).toBe(true); // every pixel is its own edge

    const huge = swtDecompose(img, { levels: 2, edgeSigma: 1e300 });
    expect(huge.edgeSigma).toBe(1e300);
    expect(maxAbsDiff(huge.residual, linear.residual)).toBeLessThan(1e-6);
  });
});

/** PEWORK-2342: the statistics read each channel in place, with one scratch buffer for the noise estimate. */
describe('channel statistics without band copies', () => {
  const median = (values: number[]) => {
    const sorted = Float64Array.from(values).sort();
    const m = sorted.length >> 1;
    return sorted.length % 2 ? sorted[m]! : 0.5 * (sorted[m - 1]! + sorted[m]!);
  };
  /** The estimate written the slow way: every intermediate is its own copy. */
  const referenceMad = (values: number[]) => {
    const centre = median(values);
    return median(values.map((v) => Math.abs(v - centre))) * (1 / 0.6744897501960817);
  };
  const referenceBayes = (band: number[], noiseStd: number) => {
    const energy = band.reduce((sum, v) => sum + v * v, 0);
    const variance = (band.length ? energy / band.length : 0) - noiseStd * noiseStd;
    if (!(variance > 0)) return band.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
    return (noiseStd * noiseStd) / Math.sqrt(variance);
  };

  const noisy = (width: number, height: number, channels: number, odd: number[] = []): FloatImage => {
    const random = rng(2342);
    const data = Float32Array.from({ length: width * height * channels }, () => random() * 40 - 20);
    odd.forEach((value, i) => (data[i * 7] = value));
    return { width, height, channels, data };
  };

  it.each([
    ['one pixel', noisy(1, 1, 3)],
    ['an odd size', noisy(7, 5, 3)],
    ['an even count', noisy(8, 4, 2)],
    ['one channel', noisy(9, 3, 1)],
    ['NaN, an infinity and signed zeros', noisy(6, 5, 3, [Number.NaN, Number.POSITIVE_INFINITY, -0, 0])],
  ])('gives the numbers of per-channel copies for %s', (_name, img) => {
    const channel = (band: Float32Array, c: number) =>
      Array.from({ length: band.length / img.channels }, (_, i) => band[i * img.channels + c]!);
    const gain = swtNoiseGain(2).detail;
    const dec = swtDecompose(img, { levels: 2 });
    const sigmas = Array.from({ length: img.channels }, (_, c) => referenceMad(channel(dec.details[0]!, c)) / gain[0]!);

    const result = swtDenoise(img, { levels: 2 });

    expect(result.noiseSigma).toEqual(sigmas);
    expect(result.thresholds).toEqual(
      [0, 1].map((j) => sigmas.map((sigma, c) => referenceBayes(channel(dec.details[j]!, c), sigma * gain[j]!)))
    );
  });

  describe('allocations', () => {
    afterEach(() => vi.unstubAllGlobals());

    /** Runs `work` and returns how many typed arrays of `length` elements it made, by kind. */
    const made = (length: number, work: () => void) => {
      const counts = { float32: 0, float64: 0 };
      vi.stubGlobal(
        'Float32Array',
        class extends Float32Array {
          constructor(...args: unknown[]) {
            super(...(args as [number]));
            if (this.length === length) counts.float32 += 1;
          }
        }
      );
      vi.stubGlobal(
        'Float64Array',
        class extends Float64Array {
          constructor(...args: unknown[]) {
            super(...(args as [number]));
            if (this.length === length) counts.float64 += 1;
          }
        }
      );
      work();
      vi.unstubAllGlobals();
      return counts;
    };

    it.each([
      ['an estimated', {}, 1],
      ['a given', { noiseSigma: 2 }, 0],
      ['the universal threshold and a given', { noiseSigma: 2, threshold: 'universal' as const }, 0],
    ])('copies no channel band with %s noise level', (_name, options, scratch) => {
      const img = noisy(8, 6, 3);

      expect(made(48, () => swtDenoise(img, { levels: 3, ...options }))).toEqual({ float32: 0, float64: scratch });
    });
  });

  it('leaves the values given to madSigma as they were', () => {
    const plain = [5, -1, 3, 2, 0];
    const backing = Float32Array.from([9, 5, -1, 3, 2, 0, 9]);
    madSigma(plain);
    madSigma(backing.subarray(1, 6));

    expect(plain).toEqual([5, -1, 3, 2, 0]);
    expect(Array.from(backing)).toEqual([9, 5, -1, 3, 2, 0, 9]);
  });
});
