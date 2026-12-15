/**
 * Anscombe and generalized Anscombe variance-stabilizing transforms plus a Poisson-Gaussian noise
 * estimator (PEWORK-110 / PEWORK-167 section 3.1, first slice). Pure CPU, dependency-free, no callers.
 *
 * OBSERVATION MODEL. z = alpha * P + N, with P ~ Poisson(y) and N ~ Normal(mu, sigma^2), so
 * E[z] = alpha * y + mu and Var[z] = alpha * (E[z] - mu) + sigma^2. `alpha` is the gain (signal units per
 * Poisson count), `sigma` the Gaussian read-noise standard deviation in signal units, `mu` the offset
 * (black level) of the Gaussian term. The plain Anscombe transform is alpha = 1, sigma = 0, mu = 0.
 *
 * FORWARD (generalized Anscombe, Makitalo and Foi):
 *     D(z) = (2 / alpha) * sqrt(alpha * z + (3/8) * alpha^2 + sigma^2 - alpha * mu)
 * Defined for z >= gatDomainMin(params); below that the radicand is negative and this module returns 0
 * (a documented clip, so the round trip is exact only inside the domain).
 *
 * ALGEBRAIC INVERSE (exact inverse of the forward formula, NOT a statistically unbiased estimator):
 *     z = alpha * D^2 / 4 - (3/8) * alpha - sigma^2 / alpha + mu
 * Note the leading coefficient is alpha * D^2 / 4, not D^2 / (4 * alpha); the two agree only at
 * alpha = 1, and the wrong form scales the result by 1 / alpha^2. A round trip proves only that this
 * algebra is consistent. After denoising, D is an estimate of E[D(z)], and E[D] is biased low relative
 * to the stabilised signal, so the algebraic inverse of a denoised value is biased low at small counts.
 *
 * CLOSED-FORM UNBIASED-APPROXIMATION INVERSE (`closedFormPoisson`, pure Poisson only): the closed-form
 * approximation of the exact unbiased inverse of the Anscombe transform (Makitalo and Foi 2011),
 *     I(D) = D^2/4 + (1/4) sqrt(3/2) / D - (11/8) / D^2 + (5/8) sqrt(3/2) / D^3 - 1/8,
 * applied as z = alpha * I(D) + mu. It is only defined here for sigma = 0 (it throws otherwise): an
 * unbiased inverse for sigma > 0 needs a tabulated/numerical inverse that this module does not have.
 * Inputs D below ANSCOMBE_CLOSED_FORM_MIN_D (where the formula crosses 0) return alpha * 0 + mu.
 * Its quality is checked by Monte Carlo in the tests for Poisson means >= 3, not proven in general.
 *
 * NOISE ESTIMATOR. `estimatePoissonGaussianNoise` fits Var = alpha * (mean - mu) + sigma^2 from
 * non-overlapping patches: per-patch plane-fit residual variance (so a smooth gradient is not counted
 * as noise), patches binned by mean, a first robust pass (median per bin with a chi-square median
 * correction, tolerant of textured patches while they are under half of a bin), then 3 refinement
 * passes that drop patches whose variance exceeds the ~99th percentile of what the current fit predicts
 * and re-average the rest. The truncation biases the variance low, and the smaller the patch the more: measured
 * on pure Gaussian noise, about 0.5% at the default patchSize 8, 1.1% at 5, 1.5% at 4 and 2.6% at 3 (so "well under
 * 1%" holds only for patches of about 8 and up). A least-squares line over the bin points gives alpha and sigma^2,
 * constrained to alpha >= 0, sigma^2 >= 0. It assumes
 * locally Gaussian noise (fine at means of a few counts and above), spatially uncorrelated noise
 * (demosaiced or resampled data breaks this), and that mu is known (default 0). alpha can come back as
 * exactly 0 (data with no signal-dependent term, or a degenerate intensity range); that is not a valid
 * GatParams gain, so a caller must handle it before building a transform. When the patch means span a
 * narrow range the slope is poorly determined: trust `predictedNoiseStd` near that range, not far from it.
 */

export interface GatParams {
  /** Gain, > 0. */
  alpha: number;
  /** Gaussian noise standard deviation in signal units, >= 0. */
  sigma: number;
  /** Gaussian noise mean / black offset in signal units. */
  mu: number;
}

/** Classic Anscombe: unit gain, no Gaussian term. */
export const ANSCOMBE_PARAMS: Readonly<GatParams> = Object.freeze({ alpha: 1, sigma: 0, mu: 0 });

/** D at which the closed-form inverse returns exactly 0, i.e. the transform of a zero count. */
export const ANSCOMBE_CLOSED_FORM_MIN_D = 2 * Math.sqrt(3 / 8);

export type GatInverseKind = 'algebraic' | 'closedFormPoisson';

const assertParams = (p: GatParams): void => {
  if (!Number.isFinite(p.alpha) || p.alpha <= 0) throw new RangeError(`alpha must be > 0, got ${p.alpha}`);
  if (!Number.isFinite(p.sigma) || p.sigma < 0) throw new RangeError(`sigma must be >= 0, got ${p.sigma}`);
  if (!Number.isFinite(p.mu)) throw new RangeError(`mu must be finite, got ${p.mu}`);
};

/** Smallest z for which the forward transform's radicand is non-negative. */
export const gatDomainMin = (p: GatParams): number => {
  assertParams(p);
  return p.mu - (3 / 8) * p.alpha - (p.sigma * p.sigma) / p.alpha;
};

export const gatForward = (z: number, p: GatParams = ANSCOMBE_PARAMS): number => {
  assertParams(p);
  return gatForwardUnchecked(z, p);
};

const gatForwardUnchecked = (z: number, p: GatParams): number => {
  const radicand = p.alpha * z + (3 / 8) * p.alpha * p.alpha + p.sigma * p.sigma - p.alpha * p.mu;
  return radicand <= 0 ? 0 : (2 / p.alpha) * Math.sqrt(radicand);
};

/** Exact algebraic inverse of `gatForward` inside its domain. */
export const gatInverseAlgebraic = (d: number, p: GatParams = ANSCOMBE_PARAMS): number => {
  assertParams(p);
  return gatInverseAlgebraicUnchecked(d, p);
};

const gatInverseAlgebraicUnchecked = (d: number, p: GatParams): number =>
  (p.alpha * d * d) / 4 - (3 / 8) * p.alpha - (p.sigma * p.sigma) / p.alpha + p.mu;

/** Closed-form approximation of the unbiased inverse of the plain Anscombe transform (count units). */
export const anscombeInverseClosedForm = (d: number): number => {
  if (Number.isNaN(d)) return Number.NaN;
  if (!(d > ANSCOMBE_CLOSED_FORM_MIN_D)) return 0;
  const r = Math.sqrt(3 / 2);
  const d2 = d * d;
  return d2 / 4 + (0.25 * r) / d - 11 / (8 * d2) + (5 * r) / (8 * d2 * d) - 1 / 8;
};

export const gatInverse = (d: number, p: GatParams = ANSCOMBE_PARAMS, kind: GatInverseKind = 'algebraic'): number => {
  assertParams(p);
  if (kind === 'algebraic') return gatInverseAlgebraicUnchecked(d, p);
  if (p.sigma !== 0) throw new RangeError('closedFormPoisson inverse is only defined for sigma = 0');
  return p.alpha * anscombeInverseClosedForm(d) + p.mu;
};

/**
 * The entries to read while writing `out`. A typed-array view that shares bytes with `out` without being the very
 * same view (same buffer, byte ranges that overlap, but not identical) would be overwritten while it is still being
 * read, so it is copied first. The identical view is safe as it is (entry i is read before entry i is written), and
 * every other source is returned untouched, so the ordinary path makes no copy. The byte ranges are compared, not
 * the buffers alone: disjoint views of one buffer stay on the no-copy path, and views of different element widths
 * are caught by the same test.
 */
const readableSource = (src: ArrayLike<number>, out: Float32Array): ArrayLike<number> => {
  if (!ArrayBuffer.isView(src) || src.buffer !== out.buffer) return src;
  const srcEnd = src.byteOffset + src.byteLength;
  const outEnd = out.byteOffset + out.byteLength;
  if (src.byteOffset >= outEnd || out.byteOffset >= srcEnd) return src;
  if (src.byteOffset === out.byteOffset && src.byteLength === out.byteLength) return src;
  return Float64Array.from(src as unknown as ArrayLike<number>);
};

/** Elementwise forward transform of any numeric array (Uint8 input is fine). */
export const gatForwardArray = (
  src: ArrayLike<number>,
  p: GatParams = ANSCOMBE_PARAMS,
  out: Float32Array = new Float32Array(src.length)
): Float32Array => {
  assertParams(p);
  if (out.length !== src.length) throw new RangeError('output length mismatch');
  const read = readableSource(src, out);
  for (let i = 0; i < read.length; i++) out[i] = gatForwardUnchecked(read[i], p);
  return out;
};

export const gatInverseArray = (
  src: ArrayLike<number>,
  p: GatParams = ANSCOMBE_PARAMS,
  kind: GatInverseKind = 'algebraic',
  out: Float32Array = new Float32Array(src.length)
): Float32Array => {
  assertParams(p);
  if (out.length !== src.length) throw new RangeError('output length mismatch');
  const read = readableSource(src, out);
  for (let i = 0; i < read.length; i++) out[i] = gatInverse(read[i], p, kind);
  return out;
};

// ---------------------------------------------------------------------------------------------
// Poisson-Gaussian noise estimation on flat patches
// ---------------------------------------------------------------------------------------------

export interface NoiseEstimateOptions {
  /** Square patch side in pixels. Default 8. */
  patchSize?: number;
  /** Mean-intensity bins (equal patch count each). Default 8; reduced if there are too few patches. */
  bins?: number;
  /** Known Gaussian offset mu (black level). Default 0. */
  mu?: number;
  /** Interleaved channel count of `data`. Default 1. */
  channels?: number;
  /** Which channel to analyse. Default 0. */
  channel?: number;
  /** Patches containing a sample outside [min, max] (clipped/saturated) are skipped. */
  validRange?: readonly [number, number];
}

export interface NoiseBin {
  mean: number;
  /** Median plane-residual variance of the bin, chi-square-median corrected. */
  variance: number;
  count: number;
}

export interface PoissonGaussianEstimate extends GatParams {
  patches: number;
  bins: NoiseBin[];
}

/** Median of a chi-square variable with k dof divided by k (Wilson-Hilferty). */
const chiSquareMedianRatio = (k: number): number => (1 - 2 / (9 * k)) ** 3;

const median = (sortedAscending: number[]): number => {
  const n = sortedAscending.length;
  const m = n >> 1;
  return n % 2 ? sortedAscending[m] : 0.5 * (sortedAscending[m - 1] + sortedAscending[m]);
};

const REFINEMENT_PASSES = 3;

/** Upper-quantile ratio (z = 2.326, about the 99th percentile) of chi-square(k) / k, Wilson-Hilferty. */
const chiSquareUpperRatio = (k: number): number => (1 - 2 / (9 * k) + 2.326 * Math.sqrt(2 / (9 * k))) ** 3;

/** Least squares variance = alpha * (mean - mu) + sigma^2 over the bins, with physical constraints. */
const fitVarianceLine = (points: readonly NoiseBin[], mu: number): { alpha: number; sigma2: number } => {
  const meanV = points.reduce((s, b) => s + b.variance, 0) / points.length;
  if (points.length < 2) return { alpha: 0, sigma2: meanV };
  const meanX = points.reduce((s, b) => s + (b.mean - mu), 0) / points.length;
  let sxy = 0;
  let sxx = 0;
  for (const b of points) {
    sxy += (b.mean - mu - meanX) * (b.variance - meanV);
    sxx += (b.mean - mu - meanX) ** 2;
  }
  const alpha = sxx > 0 ? sxy / sxx : 0;
  if (alpha < 0) return { alpha: 0, sigma2: meanV };
  const sigma2 = meanV - alpha * meanX;
  if (sigma2 >= 0) return { alpha, sigma2 };
  // Physically impossible intercept: refit through the origin (no read noise).
  let num = 0;
  let den = 0;
  for (const b of points) {
    num += (b.mean - mu) * b.variance;
    den += (b.mean - mu) ** 2;
  }
  return { alpha: den > 0 ? Math.max(0, num / den) : 0, sigma2: 0 };
};

export const estimatePoissonGaussianNoise = (
  data: ArrayLike<number>,
  width: number,
  height: number,
  options: NoiseEstimateOptions = {}
): PoissonGaussianEstimate => {
  const patchSize = options.patchSize ?? 8;
  const channels = options.channels ?? 1;
  const channel = options.channel ?? 0;
  const mu = options.mu ?? 0;
  if (!Number.isInteger(patchSize) || patchSize < 3) throw new RangeError('patchSize must be an integer >= 3');
  if (!Number.isInteger(channels) || channels < 1 || !Number.isInteger(channel) || channel < 0 || channel >= channels) {
    throw new RangeError('invalid channels/channel');
  }
  if (data.length !== width * height * channels) throw new RangeError('data length does not match dimensions');

  const n = patchSize * patchSize;
  const dof = n - 3;
  // Centred coordinates over a full square grid are orthogonal to each other and to the constant.
  const half = (patchSize - 1) / 2;
  let sxx = 0;
  for (let i = 0; i < patchSize; i++) sxx += (i - half) ** 2;
  sxx *= patchSize; // sum over the grid of xc^2 (== sum of yc^2)

  const patches: { mean: number; variance: number }[] = [];
  const range = options.validRange;
  for (let py = 0; py + patchSize <= height; py += patchSize) {
    for (let px = 0; px + patchSize <= width; px += patchSize) {
      let sum = 0;
      let sumSq = 0;
      let sx = 0;
      let sy = 0;
      let skip = false;
      for (let j = 0; j < patchSize && !skip; j++) {
        for (let i = 0; i < patchSize; i++) {
          const v = data[((py + j) * width + px + i) * channels + channel];
          if (range && (v < range[0] || v > range[1])) {
            skip = true;
            break;
          }
          sum += v;
          sumSq += v * v;
          sx += (i - half) * v;
          sy += (j - half) * v;
        }
      }
      if (skip) continue;
      const mean = sum / n;
      const centred = sumSq - n * mean * mean;
      const rss = centred - (sx * sx) / sxx - (sy * sy) / sxx;
      patches.push({ mean, variance: Math.max(0, rss) / dof });
    }
  }

  const requestedBins = Math.max(1, Math.floor(options.bins ?? 8));
  const bins = Math.min(requestedBins, Math.floor(patches.length / 3));
  if (bins < 1) throw new RangeError(`not enough usable patches (${patches.length}) to estimate noise`);

  patches.sort((a, b) => a.mean - b.mean);
  const correction = chiSquareMedianRatio(dof);
  const rejectRatio = chiSquareUpperRatio(dof);
  const bounds: [number, number][] = [];
  for (let b = 0; b < bins; b++) {
    bounds.push([Math.floor((b * patches.length) / bins), Math.floor(((b + 1) * patches.length) / bins)]);
  }

  // Pass 0: per-bin median (robust start). Later passes: reject patches whose residual variance is
  // implausibly high for the current fit (chi-square upper quantile) and re-average what is left.
  let out: NoiseBin[] = [];
  let fit = { alpha: 0, sigma2: 0 };
  for (let pass = 0; pass <= REFINEMENT_PASSES; pass++) {
    const next: NoiseBin[] = [];
    for (const [start, end] of bounds) {
      let slice = patches.slice(start, end);
      let variance: number;
      if (pass === 0) {
        variance = median(slice.map((s) => s.variance).sort((a, b2) => a - b2)) / correction;
      } else {
        slice = slice.filter((s) => s.variance <= rejectRatio * Math.max(fit.alpha * (s.mean - mu) + fit.sigma2, 0));
        if (slice.length < 3) continue;
        variance = slice.reduce((acc, s) => acc + s.variance, 0) / slice.length;
      }
      next.push({ mean: slice.reduce((acc, s) => acc + s.mean, 0) / slice.length, variance, count: slice.length });
    }
    if (next.length === 0) break;
    out = next;
    fit = fitVarianceLine(out, mu);
  }
  const { alpha, sigma2 } = fit;
  return { alpha, sigma: Math.sqrt(sigma2), mu, patches: patches.length, bins: out };
};

/** Noise standard deviation predicted by an estimate at a given mean signal level. */
export const predictedNoiseStd = (p: GatParams, meanSignal: number): number =>
  Math.sqrt(Math.max(0, p.alpha * (meanSignal - p.mu) + p.sigma * p.sigma));
