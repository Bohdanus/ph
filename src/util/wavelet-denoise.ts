/**
 * Edge-stopping stationary (a-trous) wavelet transform with per-band soft thresholding
 * (PEWORK-110 / PEWORK-167 section 3.2, first slice). Pure CPU, dependency-free, no callers.
 *
 * TRANSFORM. With c_0 = the image and the B3-spline kernel h = [1 4 6 4 1] / 16 applied separably with
 * 2^j - 1 holes at level j:
 *     c_{j+1} = smooth_j(c_j),      w_j = c_j - c_{j+1}      (j = 0 .. levels-1)
 * and the image is c_0 = c_levels + sum_j w_j. Reconstruction is a plain sum, so it is perfect (to
 * float rounding) for ANY smoothing operator, which is what makes the edge-stopping variant safe.
 *
 * EDGE-STOPPING. If `edgeSigma` is given, smooth_j becomes a normalised bilateral a-trous step (after
 * Fattal's edge-avoiding wavelets): each of the 25 taps is also weighted by
 * exp(-|c_j(q) - c_j(p)|^2 / (2 * edgeSigma^2)), where |.| is the Euclidean distance across ALL channels
 * so one weight serves every channel and colour edges are not split. A step larger than a few edgeSigma
 * then lands entirely in one side's coefficients instead of ringing across it. `edgeSigma` is in the
 * signal's own units (0..255 for the RGBA8 wrapper) and must be chosen by the caller, for example
 * 2-4 x the noise sigma; the edge-stopping step is not separable and costs 25 taps per pixel and level.
 * Without `edgeSigma` the transform is the linear separable one.
 *
 * NOISE MODEL USED FOR THRESHOLDS. For white noise of std s, the linear transform's detail band w_j has
 * std s * swtNoiseGain(levels).detail[j] (computed from the kernel, not tuned). `noiseSigma` is either
 * given or estimated per channel as MAD(w_0) / 0.6745 / detail[0] on the finest band. With edge-stopping
 * on the gains are the linear ones, i.e. an approximation, because the bilateral weights depend on data.
 * The MAD estimate assumes the finest band is dominated by noise; heavy fine texture inflates it.
 *
 * THRESHOLDS. Per channel and level, soft threshold t:
 *   'bayes'     BayesShrink: t = s_j^2 / s_x with s_x = sqrt(max(var(w_j) - s_j^2, 0)); if s_x = 0 the band
 *               is judged pure noise and t = max|w_j| (band zeroed). s_j = s * gain_j.
 *   'universal' t = s_j * sqrt(2 ln(N)) (VisuShrink), N = pixels per channel.
 * `strength` scales t; strength 0 is an exact identity (the source is returned untouched).
 *
 * NOT COVERED: Anscombe/GAT stabilisation (see anscombe.ts, wiring is the caller's job), signal-dependent
 * thresholds, Wiener/TV-RL tiers, chroma blotch pyramids, tiling/halo bookkeeping, alpha-aware weights.
 * Alpha in the RGBA8 wrapper is copied through and RGB is treated as straight colour.
 *
 * HALO. Level j spreads 2 * 2^j pixels each side, so `levels` levels have a dependency halo of
 * 2 * (2^levels - 1) pixels (`swtHalo`), before any bilateral weighting (which does not enlarge it).
 */

import {
  assertFloatImage,
  extendIndex,
  floatRgbToRgba8,
  rgba8ToFloatRgb,
  separableConvolve,
  type EdgeMode,
  type FloatImage,
} from './frequency-separation.ts';

export const B3_SPLINE_KERNEL: readonly number[] = Object.freeze([1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16]);

/** 1 / Phi^-1(0.75): converts a MAD of Gaussian data to its standard deviation. */
export const MAD_TO_SIGMA = 1 / 0.6744897501960817;

const MAX_LEVELS = 12;

const assertLevels = (levels: number): void => {
  if (!Number.isInteger(levels) || levels < 1 || levels > MAX_LEVELS) {
    throw new RangeError(`levels must be an integer in [1, ${MAX_LEVELS}], got ${levels}`);
  }
};

/** Pixels of dependency each side for `levels` linear levels. */
export const swtHalo = (levels: number): number => {
  assertLevels(levels);
  return 2 * (2 ** levels - 1);
};

export interface SwtOptions {
  levels: number;
  /** Border handling; default `mirror`. */
  edge?: EdgeMode;
  /**
   * Range sigma of the edge-stopping weights, in signal units. Omit (or Infinity) for the linear transform. Anything
   * else must be > 0 and large enough that 2 * edgeSigma^2 does not underflow: NaN, -Infinity, zero, a negative value
   * and a value around 1e-170 throw a RangeError (they were once read as "linear", or produced an all-NaN residual).
   */
  edgeSigma?: number;
}

export interface SwtDecomposition {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly levels: number;
  readonly edge: EdgeMode;
  /** Null for the linear transform. */
  readonly edgeSigma: number | null;
  /** details[j] = w_j, finest first, interleaved like the source. Signed. */
  readonly details: Float32Array[];
  /** c_levels, the low-pass residual. */
  readonly residual: Float32Array;
}

const edgeAwareStep = (
  c: Float64Array,
  width: number,
  height: number,
  channels: number,
  level: number,
  edge: EdgeMode,
  edgeSigma: number
): Float64Array => {
  const step = 2 ** level;
  const h = B3_SPLINE_KERNEL;
  const xs = new Int32Array(width * 5);
  const ys = new Int32Array(height * 5);
  for (let x = 0; x < width; x++)
    for (let k = 0; k < 5; k++) xs[x * 5 + k] = extendIndex(x + (k - 2) * step, width, edge);
  for (let y = 0; y < height; y++)
    for (let k = 0; k < 5; k++) ys[y * 5 + k] = extendIndex(y + (k - 2) * step, height, edge);
  const inv = 1 / (2 * edgeSigma * edgeSigma);
  const out = new Float64Array(c.length);
  const acc = new Float64Array(channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * channels;
      acc.fill(0);
      let wsum = 0;
      for (let ky = 0; ky < 5; ky++) {
        const row = ys[y * 5 + ky] * width;
        for (let kx = 0; kx < 5; kx++) {
          const q = (row + xs[x * 5 + kx]) * channels;
          let d2 = 0;
          for (let ch = 0; ch < channels; ch++) {
            const d = c[q + ch] - c[p + ch];
            d2 += d * d;
          }
          const w = h[kx] * h[ky] * Math.exp(-d2 * inv);
          wsum += w;
          for (let ch = 0; ch < channels; ch++) acc[ch] += w * c[q + ch];
        }
      }
      // wsum >= h[2]^2 > 0 because the centre tap always has weight h[2]^2 * exp(0).
      for (let ch = 0; ch < channels; ch++) out[p + ch] = acc[ch] / wsum;
    }
  }
  return out;
};

export const swtDecompose = (img: FloatImage, opts: SwtOptions): SwtDecomposition => {
  assertFloatImage(img);
  assertLevels(opts.levels);
  const edge = opts.edge ?? 'mirror';
  const requested = opts.edgeSigma;
  const edgeSigma = requested === undefined || requested === Number.POSITIVE_INFINITY ? null : requested;
  if (edgeSigma !== null && !(edgeSigma > 0 && Number.isFinite(1 / (2 * edgeSigma * edgeSigma)))) {
    throw new RangeError(`edgeSigma must be > 0 and not so small that 2 * edgeSigma^2 underflows, got ${edgeSigma}`);
  }
  const { width, height, channels } = img;
  let c: Float64Array = Float64Array.from(img.data);
  const details: Float32Array[] = [];
  for (let j = 0; j < opts.levels; j++) {
    const next =
      edgeSigma === null
        ? separableConvolve(c, width, height, channels, B3_SPLINE_KERNEL, 2 ** j, edge)
        : edgeAwareStep(c, width, height, channels, j, edge, edgeSigma);
    const w = new Float32Array(c.length);
    for (let i = 0; i < w.length; i++) w[i] = c[i] - next[i];
    details.push(w);
    c = next;
  }
  return {
    width,
    height,
    channels,
    levels: opts.levels,
    edge,
    edgeSigma,
    details,
    residual: Float32Array.from(c),
  };
};

/** residual + sum of details. Exact up to float rounding for any decomposition, edited or not. */
export const swtReconstruct = (dec: SwtDecomposition): FloatImage => {
  const data = new Float32Array(dec.residual.length);
  for (let i = 0; i < data.length; i++) {
    let s = dec.residual[i];
    for (let j = 0; j < dec.details.length; j++) s += dec.details[j][i];
    data[i] = s;
  }
  return { width: dec.width, height: dec.height, channels: dec.channels, data };
};

// ---------------------------------------------------------------------------------------------
// Noise gains of the linear transform
// ---------------------------------------------------------------------------------------------

export interface SwtNoiseGain {
  /** Std of w_j per unit white-noise std, finest first. */
  detail: number[];
  /** Std of the residual c_levels per unit white-noise std. */
  residual: number;
}

const convolve1d = (a: Float64Array, b: Float64Array): Float64Array => {
  const out = new Float64Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) out[i + j] += a[i] * b[j];
  return out;
};

const dilatedB3 = (level: number): Float64Array => {
  const step = 2 ** level;
  const k = new Float64Array(4 * step + 1);
  for (let i = 0; i < 5; i++) k[i * step] = B3_SPLINE_KERNEL[i];
  return k;
};

/**
 * Exact noise gains of the LINEAR transform from the kernels themselves. The 2-D smoother at level j is
 * K_j (x) K_j, so with a_j = sum K_j^2 and c_j = <K_j, K_{j+1}> (centre-aligned),
 * var(w_j) / s^2 = a_j^2 + a_{j+1}^2 - 2 c_j^2 and var(c_J) / s^2 = a_J^2.
 */
export const swtNoiseGain = (levels: number): SwtNoiseGain => {
  assertLevels(levels);
  const kernels: Float64Array[] = [Float64Array.of(1)];
  for (let j = 0; j < levels; j++) kernels.push(convolve1d(kernels[j], dilatedB3(j)));
  const energy = kernels.map((k) => k.reduce((s, v) => s + v * v, 0));
  const detail: number[] = [];
  for (let j = 0; j < levels; j++) {
    const small = kernels[j];
    const big = kernels[j + 1];
    const off = (big.length - small.length) / 2;
    let cross = 0;
    for (let i = 0; i < small.length; i++) cross += small[i] * big[i + off];
    detail.push(Math.sqrt(energy[j] ** 2 + energy[j + 1] ** 2 - 2 * cross * cross));
  }
  return { detail, residual: energy[levels] };
};

// ---------------------------------------------------------------------------------------------
// Thresholding
// ---------------------------------------------------------------------------------------------

export const softThreshold = (x: number, t: number): number => {
  const a = Math.abs(x) - t;
  return a <= 0 ? 0 : x < 0 ? -a : a;
};

const medianOf = (values: Float64Array): number => {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = values.sort();
  const m = n >> 1;
  return n % 2 ? sorted[m] : 0.5 * (sorted[m - 1] + sorted[m]);
};

/** Robust standard deviation: median(|x - median(x)|) / 0.6745. Exact for Gaussian data. */
export const madSigma = (values: ArrayLike<number>): number => {
  const v = Float64Array.from(values as ArrayLike<number>);
  return madSigmaOwned(v);
};

const madSigmaOwned = (v: Float64Array): number => {
  const med = medianOf(v);
  for (let i = 0; i < v.length; i++) v[i] = Math.abs(v[i] - med);
  return medianOf(v) * MAD_TO_SIGMA;
};

/** BayesShrink threshold for one band given the noise std in that band. */
export const bayesShrinkThreshold = (band: ArrayLike<number>, noiseStd: number): number => {
  let sq = 0;
  let max = 0;
  for (let i = 0; i < band.length; i++) {
    sq += band[i] * band[i];
    max = Math.max(max, Math.abs(band[i]));
  }
  const varY = band.length ? sq / band.length : 0;
  const varX = varY - noiseStd * noiseStd;
  if (!(varX > 0)) return max;
  return (noiseStd * noiseStd) / Math.sqrt(varX);
};

export interface SwtDenoiseOptions {
  /** Decomposition levels, default 3. */
  levels?: number;
  /** Known noise std in signal units: one number for all channels or one per channel. Default: MAD estimate. */
  noiseSigma?: number | readonly number[];
  threshold?: 'bayes' | 'universal';
  /** Multiplies every threshold; 0 returns the source unchanged. Default 1. */
  strength?: number;
  edge?: EdgeMode;
  edgeSigma?: number;
}

export interface SwtDenoiseResult {
  image: FloatImage;
  /** Noise std per channel (given or estimated). */
  noiseSigma: number[];
  /** thresholds[level][channel] actually applied (after `strength`). */
  thresholds: number[][];
}

const madSigmaChannel = (band: Float32Array, channels: number, channel: number): number => {
  const values = new Float64Array(band.length / channels);
  for (let i = 0; i < values.length; i++) values[i] = band[i * channels + channel];
  return madSigmaOwned(values);
};

const bayesShrinkChannel = (band: Float32Array, channels: number, channel: number, noiseStd: number): number => {
  let sq = 0;
  let max = 0;
  const count = band.length / channels;
  for (let i = channel; i < band.length; i += channels) {
    sq += band[i] * band[i];
    max = Math.max(max, Math.abs(band[i]));
  }
  const varY = count ? sq / count : 0;
  const varX = varY - noiseStd * noiseStd;
  if (!(varX > 0)) return max;
  return (noiseStd * noiseStd) / Math.sqrt(varX);
};

export const swtDenoise = (img: FloatImage, options: SwtDenoiseOptions = {}): SwtDenoiseResult => {
  assertFloatImage(img);
  const levels = options.levels ?? 3;
  assertLevels(levels);
  const strength = options.strength ?? 1;
  if (!Number.isFinite(strength) || strength < 0) throw new RangeError('strength must be >= 0');
  const method = options.threshold ?? 'bayes';
  const { channels } = img;

  let given: number[] | null = null;
  if (options.noiseSigma !== undefined) {
    given =
      typeof options.noiseSigma === 'number'
        ? new Array<number>(channels).fill(options.noiseSigma)
        : [...options.noiseSigma];
    if (given.length !== channels || given.some((s) => !Number.isFinite(s) || s < 0)) {
      throw new RangeError('noiseSigma must be non-negative and match the channel count');
    }
  }

  if (strength === 0) {
    return {
      image: { ...img, data: Float32Array.from(img.data) },
      noiseSigma: given ?? new Array<number>(channels).fill(0),
      thresholds: Array.from({ length: levels }, () => new Array<number>(channels).fill(0)),
    };
  }

  const dec = swtDecompose(img, { levels, edge: options.edge, edgeSigma: options.edgeSigma });
  const gain = swtNoiseGain(levels);
  const pixels = img.width * img.height;
  const sigmas: number[] = [];
  for (let c = 0; c < channels; c++) {
    sigmas.push(given ? given[c] : madSigmaChannel(dec.details[0], channels, c) / gain.detail[0]);
  }
  const thresholds: number[][] = [];
  for (let j = 0; j < levels; j++) {
    const row: number[] = [];
    for (let c = 0; c < channels; c++) {
      const bandStd = sigmas[c] * gain.detail[j];
      const base =
        method === 'bayes'
          ? bayesShrinkChannel(dec.details[j], channels, c, bandStd)
          : bandStd * Math.sqrt(2 * Math.log(Math.max(2, pixels)));
      const t = base * strength;
      row.push(t);
      const w = dec.details[j];
      for (let i = c; i < w.length; i += channels) w[i] = softThreshold(w[i], t);
    }
    thresholds.push(row);
  }
  return { image: swtReconstruct(dec), noiseSigma: sigmas, thresholds };
};

// ---------------------------------------------------------------------------------------------
// 8-bit RGBA wrapper
// ---------------------------------------------------------------------------------------------

export interface SwtDenoiseRgba8Result {
  data: Uint8ClampedArray;
  noiseSigma: number[];
  thresholds: number[][];
}

/**
 * Denoises the RGB of an RGBA8 buffer in 0..255 units (so `noiseSigma` and `edgeSigma` are in 8-bit
 * levels), alpha copied through. Output is rounded and clamped to bytes. strength 0 returns an exact
 * copy of the input.
 */
export const swtDenoiseRgba8 = (
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  options: SwtDenoiseOptions = {}
): SwtDenoiseRgba8Result => {
  const rgb = rgba8ToFloatRgb(rgba, width, height);
  const result = swtDenoise(rgb, options);
  const data = options.strength === 0 ? Uint8ClampedArray.from(rgba) : floatRgbToRgba8(result.image, rgba);
  return { data, noiseSigma: result.noiseSigma, thresholds: result.thresholds };
};
