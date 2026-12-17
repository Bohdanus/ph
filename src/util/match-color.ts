/**
 * Match Color: transfer the colour distribution of a reference image onto a target image.
 *
 * Dependency-free CPU reference. It is not wired into any tool, store or panel.
 *
 * Method (Pitie, Kokaram and Dahyot, "Automated colour grading using colour distribution transfer",
 * 2007, the iterative distribution transfer; the sliced optimal-transport view of the same idea):
 *
 * 1. Both images are converted to Oklab (Ottosson, linear sRGB / D65). Oklab is perceptually
 *    near-uniform, so a transport that is optimal in Oklab moves colours by the least perceptual distance.
 * 2. A bounded, seeded, stratified subsample of the eligible pixels of each image is drawn.
 * 3. Each iteration rotates the 3-D Oklab space by an orthonormal basis (the first and last iteration use the
 *    identity so the L, a and b marginals are matched exactly; the rest use a basis from a seeded PRNG),
 *    solves the exact 1-D optimal transport on every axis (the monotone quantile map, `optimalTransport1D`),
 *    and moves the samples. The per-axis maps are stored as piecewise-linear quantile curves.
 * 4. The stored curves are then replayed, in order, on every eligible target pixel, so the transform is
 *    defined for the whole image and not only for the samples.
 * 5. Photoshop's controls are applied to the matched colour: Luminance scales Oklab L, Color Intensity scales
 *    the Oklab chroma (a, b), the result is brought into the sRGB gamut, and Fade blends the result back
 *    toward the original (fade 100 returns the original bytes).
 *
 * Determinism: no `Math.random`. Sampling and rotations come from a mulberry32 stream seeded by
 * `options.seed`, so identical inputs and options give identical bytes.
 *
 * Memory: working storage is O(`maxSamples` + knots) plus one output copy of the target. No per-pixel list
 * of eligible pixels is built, and the reference is subsampled, never copied.
 *
 * Alpha: the alpha channel is never read for colour and never written. Pixels with alpha 0 are neither used
 * for statistics nor changed.
 */

import { mat3Inverse, type Mat3 } from './develop-color.ts';

/** Straight-alpha RGBA8 pixels, row-major. `data.length` must be `width * height * 4`. */
export type MatchColorImage = Readonly<{
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}>;

/** Per-pixel selection coverage, `width * height` entries, 0 (not selected) to 255 (fully selected). */
export type MatchColorMask = ArrayLike<number>;

export type MatchColorOptions = Readonly<{
  /** Photoshop "Luminance", percent. Scales Oklab L of the matched colour. 100 = unchanged. Clamped to 0-200. */
  luminance?: number;
  /** Photoshop "Color Intensity", percent. Scales Oklab chroma. 100 = unchanged, 0 = greyscale. Clamped to 0-200. */
  colorIntensity?: number;
  /** Photoshop "Fade", percent. 0 = full effect, 100 = the original target bytes. Clamped to 0-100. */
  fade?: number;
  /** Sliced-OT iterations (3 and up gives a full 3-D match: iteration 0 and the last iteration are axis-aligned, so 1 or 2 match the marginals only). Default 12, max 64. */
  iterations?: number;
  /** Maximum samples drawn from each image. Default 16384, clamped to 64-262144. */
  maxSamples?: number;
  /** PRNG seed: any finite number, floored and taken modulo 2^32 (so 2^32 + n is the stream of n); a non-finite value uses the default. Default 0x5eed1e55. */
  seed?: number;
  /** Only target pixels with coverage > 0 are changed, in proportion to coverage. Pixels with coverage 0 keep their exact bytes. */
  targetMask?: MatchColorMask | null;
  /** Only reference pixels with coverage > 0 contribute colour statistics. */
  referenceMask?: MatchColorMask | null;
}>;

export const MATCH_COLOR_DEFAULTS = Object.freeze({
  luminance: 100,
  colorIntensity: 100,
  fade: 0,
  iterations: 12,
  maxSamples: 16384,
  seed: 0x5eed1e55,
});

/** Quantile knots stored per axis per iteration. Exact rank mapping when a sample set has at most this many. */
const MAX_KNOTS = 512;
const MAX_ITERATIONS = 64;
const MIN_SAMPLES = 64;
const MAX_SAMPLES = 262144;
const GAMUT_BISECTIONS = 16;
const GAMUT_EPSILON = 1e-9;

// ---------------------------------------------------------------------------------------------------
// Oklab <-> sRGB8
// ---------------------------------------------------------------------------------------------------

// Linear sRGB -> LMS (Ottosson). Inverses are computed from the forward matrices so the round trip is exact
// (the published inverses are rounded to ten digits).
const LINEAR_RGB_TO_LMS: Mat3 = [
  0.4122214708, 0.5363325363, 0.0514459929, 0.2119034982, 0.6806995451, 0.1073969566, 0.0883024619, 0.2817188376,
  0.6299787005,
];
const LMS_TO_LAB: Mat3 = [
  0.2104542553, 0.793617785, -0.0040720468, 1.9779984951, -2.428592205, 0.4505937099, 0.0259040371, 0.7827717662,
  -0.808675766,
];
const LMS_TO_LINEAR_RGB: Mat3 = mat3Inverse(LINEAR_RGB_TO_LMS);
const LAB_TO_LMS: Mat3 = mat3Inverse(LMS_TO_LAB);

const SRGB8_TO_LINEAR: Float64Array = (() => {
  const table = new Float64Array(256);
  for (let value = 0; value < 256; value++) {
    const c = value / 255;
    table[value] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return table;
})();

/** Linear 0-1 to sRGB-encoded 0-1; input outside 0-1 (or NaN) is clamped. */
const encodeSrgb = (value: number): number => {
  if (!(value > 0)) return 0;
  if (value >= 1) return 1;
  return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
};

/** sRGB bytes to Oklab, written to `out[offset..offset+2]`. */
export const srgb8ToOklab = (r: number, g: number, b: number, out: Float64Array, offset = 0): void => {
  const lr = SRGB8_TO_LINEAR[r & 255];
  const lg = SRGB8_TO_LINEAR[g & 255];
  const lb = SRGB8_TO_LINEAR[b & 255];
  const m = LINEAR_RGB_TO_LMS;
  const l = Math.cbrt(m[0] * lr + m[1] * lg + m[2] * lb);
  const mm = Math.cbrt(m[3] * lr + m[4] * lg + m[5] * lb);
  const s = Math.cbrt(m[6] * lr + m[7] * lg + m[8] * lb);
  const k = LMS_TO_LAB;
  out[offset] = k[0] * l + k[1] * mm + k[2] * s;
  out[offset + 1] = k[3] * l + k[4] * mm + k[5] * s;
  out[offset + 2] = k[6] * l + k[7] * mm + k[8] * s;
};

/** Oklab to linear sRGB (unclamped), written to `out[0..2]`. */
const oklabToLinearRgb = (L: number, a: number, b: number, out: Float64Array): void => {
  const k = LAB_TO_LMS;
  const l = k[0] * L + k[1] * a + k[2] * b;
  const m = k[3] * L + k[4] * a + k[5] * b;
  const s = k[6] * L + k[7] * a + k[8] * b;
  const l3 = l * l * l;
  const m3 = m * m * m;
  const s3 = s * s * s;
  const q = LMS_TO_LINEAR_RGB;
  out[0] = q[0] * l3 + q[1] * m3 + q[2] * s3;
  out[1] = q[3] * l3 + q[4] * m3 + q[5] * s3;
  out[2] = q[6] * l3 + q[7] * m3 + q[8] * s3;
};

const inGamut = (rgb: Float64Array): boolean =>
  rgb[0] >= -GAMUT_EPSILON &&
  rgb[0] <= 1 + GAMUT_EPSILON &&
  rgb[1] >= -GAMUT_EPSILON &&
  rgb[1] <= 1 + GAMUT_EPSILON &&
  rgb[2] >= -GAMUT_EPSILON &&
  rgb[2] <= 1 + GAMUT_EPSILON;

/**
 * Oklab to sRGB-encoded floats in 0-1 (`out[0..2]`), always finite and inside the gamut.
 *
 * Gamut rule: L is clamped to 0-1 (L <= 0 is black, L >= 1 is white). If the colour is still outside sRGB,
 * chroma is reduced at constant L and hue (bisection on a common scale of a and b) to the largest in-gamut
 * value. Colours inside the gamut are untouched. Non-finite input yields black.
 */
export const oklabToSrgbGamutMapped = (
  L: number,
  a: number,
  b: number,
  out: Float64Array,
  scratch: Float64Array
): void => {
  if (!Number.isFinite(L) || !Number.isFinite(a) || !Number.isFinite(b) || L <= 0) {
    out[0] = out[1] = out[2] = 0;
    return;
  }
  if (L >= 1) {
    out[0] = out[1] = out[2] = 1;
    return;
  }
  oklabToLinearRgb(L, a, b, scratch);
  if (!inGamut(scratch)) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < GAMUT_BISECTIONS; i++) {
      const mid = (lo + hi) / 2;
      oklabToLinearRgb(L, a * mid, b * mid, scratch);
      if (inGamut(scratch)) lo = mid;
      else hi = mid;
    }
    oklabToLinearRgb(L, a * lo, b * lo, scratch);
  }
  out[0] = encodeSrgb(scratch[0]);
  out[1] = encodeSrgb(scratch[1]);
  out[2] = encodeSrgb(scratch[2]);
};

// ---------------------------------------------------------------------------------------------------
// Seeded PRNG
// ---------------------------------------------------------------------------------------------------

/** mulberry32: small, fast, deterministic uniform [0, 1) stream. */
const createRng = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const gaussian = (rng: () => number): number => {
  const u = Math.max(rng(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
};

/** Row-major orthonormal 3x3 basis: Gram-Schmidt of three Gaussian vectors. */
const randomOrthonormalBasis = (rng: () => number): Float64Array => {
  const basis = new Float64Array(9);
  for (let row = 0; row < 3; row++) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const v = [gaussian(rng), gaussian(rng), gaussian(rng)];
      for (let prev = 0; prev < row; prev++) {
        const dot = v[0] * basis[prev * 3] + v[1] * basis[prev * 3 + 1] + v[2] * basis[prev * 3 + 2];
        v[0] -= dot * basis[prev * 3];
        v[1] -= dot * basis[prev * 3 + 1];
        v[2] -= dot * basis[prev * 3 + 2];
      }
      const norm = Math.hypot(v[0], v[1], v[2]);
      if (norm > 1e-6) {
        basis[row * 3] = v[0] / norm;
        basis[row * 3 + 1] = v[1] / norm;
        basis[row * 3 + 2] = v[2] / norm;
        break;
      }
      if (attempt === 7) basis[row * 3 + row] = 1;
    }
  }
  return basis;
};

const IDENTITY_BASIS = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

// ---------------------------------------------------------------------------------------------------
// 1-D optimal transport
// ---------------------------------------------------------------------------------------------------

/** Linearly interpolated quantile of an ascending array at level `q` in 0-1. */
const sortedQuantile = (sorted: ArrayLike<number>, q: number): number => {
  const n = sorted.length;
  if (n === 1) return sorted[0];
  const pos = Math.min(Math.max(q, 0), 1) * (n - 1);
  const i = Math.floor(pos);
  if (i >= n - 1) return sorted[n - 1];
  const f = pos - i;
  return f === 0 ? sorted[i] : sorted[i] + (sorted[i + 1] - sorted[i]) * f;
};

/**
 * Exact 1-D optimal transport (squared-distance cost) of `source` onto `reference`: the monotone map that
 * sends the source's quantile function onto the reference's. Returns, for every source element in its
 * ORIGINAL order, the value it is sent to.
 *
 * With equal sizes this is the sorted assignment (rank k of the source goes to rank k of the reference),
 * which minimises the sum of squared displacements over all assignments. With unequal sizes the reference
 * quantile function is linearly interpolated at the source element's mid-rank level. Equal source values
 * (ties) all map to the same output (the average of the reference over the tied rank range) so the map
 * is a function of the value.
 */
export const optimalTransport1D = (source: ArrayLike<number>, reference: ArrayLike<number>): Float64Array => {
  const n = source.length;
  const out = new Float64Array(n);
  if (n === 0 || reference.length === 0) {
    for (let i = 0; i < n; i++) out[i] = source[i];
    return out;
  }
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((x, y) => source[x] - source[y] || x - y);
  const ref = Float64Array.from(reference).sort();
  const m = ref.length;

  // Level of rank k is (k + 0.5) / n; the reference quantile function is interpolated between mid-ranks so
  // that n === m reproduces ref[k] exactly.
  const refAtLevel = (level: number): number => {
    const pos = level * m - 0.5;
    if (pos <= 0) return ref[0];
    if (pos >= m - 1) return ref[m - 1];
    const i = Math.floor(pos);
    const f = pos - i;
    return f === 0 ? ref[i] : ref[i] + (ref[i + 1] - ref[i]) * f;
  };

  let start = 0;
  while (start < n) {
    let end = start;
    while (end + 1 < n && source[order[end + 1]] === source[order[start]]) end++;
    let value: number;
    if (start === end) {
      value = refAtLevel((start + 0.5) / n);
    } else {
      // A tie group occupies ranks start..end; it maps to the mean of the reference over that rank range.
      const count = end - start + 1;
      let sum = 0;
      for (let k = start; k <= end; k++) sum += refAtLevel((k + 0.5) / n);
      value = sum / count;
    }
    for (let k = start; k <= end; k++) out[order[k]] = value;
    start = end + 1;
  }
  return out;
};

/** A monotone piecewise-linear map from source quantile knots `x` to reference quantile knots `y`. */
type QuantileMap = {
  x: Float64Array;
  y: Float64Array;
  /** cum[k] = integral of the piecewise-linear reference curve from knot 0 to knot k (unit knot spacing). */
  cum: Float64Array;
};

/**
 * Build the quantile map for one axis from ASCENDING-sorted samples. Knot k sits at level k / (K - 1).
 * When both sets have at most `MAX_KNOTS` samples and equal size, K equals that size and the map is the exact
 * sorted-rank assignment.
 */
const buildQuantileMap = (sortedSource: Float64Array, sortedReference: Float64Array): QuantileMap => {
  const n = sortedSource.length;
  const knots = Math.max(2, Math.min(MAX_KNOTS, Math.max(n, sortedReference.length)));
  const x = new Float64Array(knots);
  const y = new Float64Array(knots);
  for (let k = 0; k < knots; k++) {
    const q = k / (knots - 1);
    x[k] = sortedQuantile(sortedSource, q);
    y[k] = sortedQuantile(sortedReference, q);
  }
  const cum = new Float64Array(knots);
  for (let k = 1; k < knots; k++) cum[k] = cum[k - 1] + (y[k - 1] + y[k]) / 2;
  return { x, y, cum };
};

/**
 * Evaluate a quantile map. Between knots: linear interpolation. Outside the knot range: translation by
 * the end offset (so the map stays 1-Lipschitz and monotone). On a run of equal knots (a point mass in the
 * source) the value maps to the mean of the run's reference range (the integral of the reference curve over
 * the tied quantile interval, divided by its width), not its midrange.
 */
const evaluateQuantileMap = (map: QuantileMap, v: number): number => {
  const { x, y, cum } = map;
  const last = x.length - 1;
  if (v < x[0]) return y[0] + (v - x[0]);
  if (v > x[last]) return y[last] + (v - x[last]);
  // largest i with x[i] <= v
  let lo = 0;
  let hi = last;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (x[mid] <= v) lo = mid;
    else hi = mid - 1;
  }
  const upper = lo;
  if (x[upper] === v) {
    // first index with x[i] >= v
    let a = 0;
    let b = upper;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (x[mid] < v) a = mid + 1;
      else b = mid;
    }
    return a === upper ? y[upper] : (cum[upper] - cum[a]) / (upper - a);
  }
  const x0 = x[upper];
  const x1 = x[upper + 1];
  return y[upper] + ((v - x0) / (x1 - x0)) * (y[upper + 1] - y[upper]);
};

// ---------------------------------------------------------------------------------------------------
// Eligibility, sampling and statistics
// ---------------------------------------------------------------------------------------------------

const assertImage = (image: MatchColorImage, label: string): void => {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 0 || image.height < 0) {
    throw new RangeError(`${label}: width and height must be non-negative integers`);
  }
  if (image.data.length !== image.width * image.height * 4) {
    throw new RangeError(
      `${label}: data length ${image.data.length} does not match ${image.width}x${image.height} RGBA`
    );
  }
};

const assertMask = (mask: MatchColorMask | null | undefined, image: MatchColorImage, label: string): void => {
  if (mask && mask.length !== image.width * image.height) {
    throw new RangeError(`${label}: mask length ${mask.length} does not match ${image.width * image.height} pixels`);
  }
};

const isEligible = (data: ArrayLike<number>, mask: MatchColorMask | null | undefined, pixel: number): boolean =>
  data[pixel * 4 + 3] > 0 && (!mask || mask[pixel] > 0);

const countEligible = (image: MatchColorImage, mask: MatchColorMask | null | undefined): number => {
  const total = image.width * image.height;
  let count = 0;
  for (let p = 0; p < total; p++) if (isEligible(image.data, mask, p)) count++;
  return count;
};

/**
 * Stratified, seeded subsample of the eligible pixels, returned as a 3 x n Oklab array (component-major:
 * all L, then all a, then all b). One sample per stratum of `eligible / n` eligible pixels, at a seeded
 * jittered position. The same eligible count and seed always select the same eligible ranks, so two
 * identical images yield identical samples.
 */
const sampleOklab = (
  image: MatchColorImage,
  mask: MatchColorMask | null | undefined,
  eligible: number,
  sampleCount: number,
  seed: number
): Float64Array => {
  const out = new Float64Array(sampleCount * 3);
  const rng = createRng(seed);
  const total = image.width * image.height;
  const tmp = new Float64Array(3);
  let nextRank = Math.floor(((0 + rng()) * eligible) / sampleCount);
  let sample = 0;
  let rank = 0;
  for (let p = 0; p < total && sample < sampleCount; p++) {
    if (!isEligible(image.data, mask, p)) continue;
    while (sample < sampleCount && rank === nextRank) {
      srgb8ToOklab(image.data[p * 4], image.data[p * 4 + 1], image.data[p * 4 + 2], tmp);
      out[sample] = tmp[0];
      out[sampleCount + sample] = tmp[1];
      out[2 * sampleCount + sample] = tmp[2];
      sample++;
      nextRank = Math.min(eligible - 1, Math.floor(((sample + rng()) * eligible) / sampleCount));
      if (nextRank < rank) nextRank = rank;
    }
    rank++;
  }
  return out;
};

export type OklabStats = Readonly<{
  count: number;
  mean: readonly [number, number, number];
  /** Row-major 3x3 population covariance of (L, a, b). */
  covariance: readonly [number, number, number, number, number, number, number, number, number];
}>;

/** Exact (not subsampled) Oklab mean and covariance over eligible pixels (alpha > 0 and mask > 0). */
export const computeOklabStats = (image: MatchColorImage, mask?: MatchColorMask | null): OklabStats => {
  assertImage(image, 'image');
  assertMask(mask, image, 'image');
  const total = image.width * image.height;
  const tmp = new Float64Array(3);
  let count = 0;
  const mean = [0, 0, 0];
  const m2 = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  // Welford-style co-moment update keeps the covariance numerically stable on large images.
  for (let p = 0; p < total; p++) {
    if (!isEligible(image.data, mask, p)) continue;
    srgb8ToOklab(image.data[p * 4], image.data[p * 4 + 1], image.data[p * 4 + 2], tmp);
    count++;
    const d0 = tmp[0] - mean[0];
    const d1 = tmp[1] - mean[1];
    const d2 = tmp[2] - mean[2];
    mean[0] += d0 / count;
    mean[1] += d1 / count;
    mean[2] += d2 / count;
    const e0 = tmp[0] - mean[0];
    const e1 = tmp[1] - mean[1];
    const e2 = tmp[2] - mean[2];
    m2[0] += d0 * e0;
    m2[1] += d0 * e1;
    m2[2] += d0 * e2;
    m2[3] += d1 * e0;
    m2[4] += d1 * e1;
    m2[5] += d1 * e2;
    m2[6] += d2 * e0;
    m2[7] += d2 * e1;
    m2[8] += d2 * e2;
  }
  const denom = Math.max(count, 1);
  return {
    count,
    mean: [mean[0], mean[1], mean[2]],
    covariance: m2.map((v) => v / denom) as unknown as OklabStats['covariance'],
  };
};

// ---------------------------------------------------------------------------------------------------
// Transfer fit and Match Color
// ---------------------------------------------------------------------------------------------------

type TransportStep = { basis: Float64Array; maps: [QuantileMap, QuantileMap, QuantileMap] };

const clampNumber = (value: number | undefined, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
};

const sortAxis = (samples: Float64Array, count: number, basis: Float64Array, row: number, out: Float64Array): void => {
  const b0 = basis[row * 3];
  const b1 = basis[row * 3 + 1];
  const b2 = basis[row * 3 + 2];
  for (let i = 0; i < count; i++) out[i] = b0 * samples[i] + b1 * samples[count + i] + b2 * samples[2 * count + i];
  out.sort();
};

/**
 * Fit the sliced optimal-transport steps from target samples to reference samples (both component-major).
 * `targetSamples` is consumed: it ends up holding the transported samples.
 */
const fitTransport = (
  targetSamples: Float64Array,
  targetCount: number,
  referenceSamples: Float64Array,
  referenceCount: number,
  iterations: number,
  seed: number
): TransportStep[] => {
  const rng = createRng((seed ^ 0xa5a5a5a5) >>> 0);
  const steps: TransportStep[] = [];
  const projReference = new Float64Array(referenceCount);
  const sorted = new Float64Array(targetCount);

  for (let iteration = 0; iteration < iterations; iteration++) {
    // Identity first and last: the first aligns the L/a/b marginals, the last leaves the lightness CDF exact.
    const basis =
      iteration === 0 || (iterations >= 2 && iteration === iterations - 1)
        ? IDENTITY_BASIS
        : randomOrthonormalBasis(rng);
    const maps: QuantileMap[] = [];
    for (let axis = 0; axis < 3; axis++) {
      sortAxis(targetSamples, targetCount, basis, axis, sorted);
      sortAxis(referenceSamples, referenceCount, basis, axis, projReference);
      maps.push(buildQuantileMap(sorted, projReference));
    }
    const stepMaps = maps as [QuantileMap, QuantileMap, QuantileMap];
    steps.push({ basis, maps: stepMaps });
    // Move the samples with exactly the maps that will be replayed on pixels.
    for (let i = 0; i < targetCount; i++) {
      const v0 = targetSamples[i];
      const v1 = targetSamples[targetCount + i];
      const v2 = targetSamples[2 * targetCount + i];
      let d0 = 0;
      let d1 = 0;
      let d2 = 0;
      for (let axis = 0; axis < 3; axis++) {
        const p = basis[axis * 3] * v0 + basis[axis * 3 + 1] * v1 + basis[axis * 3 + 2] * v2;
        const delta = evaluateQuantileMap(stepMaps[axis], p) - p;
        d0 += basis[axis * 3] * delta;
        d1 += basis[axis * 3 + 1] * delta;
        d2 += basis[axis * 3 + 2] * delta;
      }
      targetSamples[i] = v0 + d0;
      targetSamples[targetCount + i] = v1 + d1;
      targetSamples[2 * targetCount + i] = v2 + d2;
    }
  }
  return steps;
};

/** Replay the fitted steps on one Oklab colour in place (`lab[0..2]`). */
const applyTransport = (steps: readonly TransportStep[], lab: Float64Array): void => {
  for (let s = 0; s < steps.length; s++) {
    const { basis, maps } = steps[s];
    const v0 = lab[0];
    const v1 = lab[1];
    const v2 = lab[2];
    let d0 = 0;
    let d1 = 0;
    let d2 = 0;
    for (let axis = 0; axis < 3; axis++) {
      const p = basis[axis * 3] * v0 + basis[axis * 3 + 1] * v1 + basis[axis * 3 + 2] * v2;
      const delta = evaluateQuantileMap(maps[axis], p) - p;
      d0 += basis[axis * 3] * delta;
      d1 += basis[axis * 3 + 1] * delta;
      d2 += basis[axis * 3 + 2] * delta;
    }
    lab[0] = v0 + d0;
    lab[1] = v1 + d1;
    lab[2] = v2 + d2;
  }
};

/**
 * Match the colour distribution of `target` to `reference`. Returns a NEW RGBA8 buffer the size of the
 * target; neither input is modified. Alpha is copied unchanged.
 *
 * Eligible pixels are those with alpha > 0 and (when a mask is given) mask > 0. If either image has no
 * eligible pixel, or fade is 100, the result is an exact copy of the target. Target pixels outside the target
 * mask keep their exact bytes; inside it the effect is weighted by mask / 255.
 *
 * Throws `RangeError` when a buffer length or mask length disagrees with its dimensions.
 */
export const matchColor = (
  target: MatchColorImage,
  reference: MatchColorImage,
  options: MatchColorOptions = {}
): Uint8ClampedArray => {
  assertImage(target, 'target');
  assertImage(reference, 'reference');
  assertMask(options.targetMask, target, 'target');
  assertMask(options.referenceMask, reference, 'reference');

  const out = new Uint8ClampedArray(target.data.length);
  out.set(target.data);

  const luminance = clampNumber(options.luminance, MATCH_COLOR_DEFAULTS.luminance, 0, 200) / 100;
  const intensity = clampNumber(options.colorIntensity, MATCH_COLOR_DEFAULTS.colorIntensity, 0, 200) / 100;
  const fade = clampNumber(options.fade, MATCH_COLOR_DEFAULTS.fade, 0, 100) / 100;
  if (fade >= 1) return out;

  const iterations = Math.floor(clampNumber(options.iterations, MATCH_COLOR_DEFAULTS.iterations, 1, MAX_ITERATIONS));
  const maxSamples = Math.floor(
    clampNumber(options.maxSamples, MATCH_COLOR_DEFAULTS.maxSamples, MIN_SAMPLES, MAX_SAMPLES)
  );
  // `>>> 0` wraps modulo 2^32 exactly, for any finite double. (Clamping first would send every seed past
  // 2^32 to the same stream.)
  const seed =
    (typeof options.seed === 'number' && Number.isFinite(options.seed)
      ? Math.floor(options.seed)
      : MATCH_COLOR_DEFAULTS.seed) >>> 0;
  const targetMask = options.targetMask ?? null;
  const referenceMask = options.referenceMask ?? null;

  const targetEligible = countEligible(target, targetMask);
  const referenceEligible = countEligible(reference, referenceMask);
  if (targetEligible === 0 || referenceEligible === 0) return out;

  const targetCount = Math.min(targetEligible, maxSamples);
  const referenceCount = Math.min(referenceEligible, maxSamples);
  const targetSamples = sampleOklab(target, targetMask, targetEligible, targetCount, seed);
  const referenceSamples = sampleOklab(reference, referenceMask, referenceEligible, referenceCount, seed);
  const steps = fitTransport(targetSamples, targetCount, referenceSamples, referenceCount, iterations, seed);

  const lab = new Float64Array(3);
  const rgb = new Float64Array(3);
  const scratch = new Float64Array(3);
  const total = target.width * target.height;
  const data = target.data;

  for (let p = 0; p < total; p++) {
    if (!isEligible(data, targetMask, p)) continue;
    const weight = (targetMask ? Math.min(targetMask[p], 255) / 255 : 1) * (1 - fade);
    if (!(weight > 0)) continue;
    const i = p * 4;
    srgb8ToOklab(data[i], data[i + 1], data[i + 2], lab);
    applyTransport(steps, lab);
    oklabToSrgbGamutMapped(lab[0] * luminance, lab[1] * intensity, lab[2] * intensity, rgb, scratch);
    for (let c = 0; c < 3; c++) {
      const original = data[i + c] / 255;
      const blended = original + (rgb[c] - original) * weight;
      out[i + c] = Math.round(blended * 255);
    }
  }
  return out;
};
