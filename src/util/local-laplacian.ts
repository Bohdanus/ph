/**
 * Fast discretised Local Laplacian filter (Paris et al. 2011, Aubry et al. 2014) for a single
 * lightness plane. Section 4.1 of the "Scene-Linear Dodge/Burn, Local Clarity/Dehaze & Defringe
 * Brushes" spec; acceptance gate 3 (zero-halo). New util, no callers.
 *
 * ALGORITHM. For `anchors` evenly spaced lightness values g_j the plane is remapped,
 * R_j(x) = g_j + f(L(x) - g_j), where f boosts differences smaller than `sigmaR` and leaves bigger
 * ones (step edges) alone. A Laplacian pyramid is built from every R_j. The output pyramid takes, at
 * each level and pixel, the coefficient interpolated between the two anchors that bracket the INPUT's
 * Gaussian value at that pixel and level, and the result is collapsed. Because every coefficient is
 * chosen by the local brightness rather than blurred across an edge, the filter does not produce
 * the halos of an unsharp mask.
 *
 * LEVELS. `levels` pyramid levels: levels 0..levels-2 are band-pass (Laplacian), the last is the
 * Gaussian residual. Spec: levels {0,1} are weighted by `textureStrength` and {2,3} by
 * `clarityStrength`; with `levels = 4` that is exactly what this does (`textureLevels` = 2).
 *
 * STRENGTH. At level l, out_l = in_l + s_l * (interpolated_l - in_l), s in [-1, 1]: 0 returns the
 * input untouched, +1 is the full local-contrast boost, -1 is the mirrored softening.
 *
 * DEVIATIONS FROM THE SPEC TEXT (all covered by tests):
 *  1. The spec's remap f(d) = d + a d exp(-d^2 / 2 s^2) does not return to the identity at |d| = s;
 *     at the step edge of acceptance gate 3 (d = 0.35, s = 0.18) it still adds 0.053 a and so FAILS
 *     the gate's own 0.035 overshoot budget at a = 1. `remap: 'gaussian'` keeps the spec formula;
 *     `remap: 'compact'` (default) multiplies the boost by a compactly supported window that is
 *     exactly 0 for |d| >= 2 s, so large edges are bit-untouched. See the gate-3 tests, which assert
 *     both outcomes.
 *  2. Anchors span the tile's own [min - 0.05, max + 0.05] by default (spec section 6.2) instead of
 *     a fixed [0, 1]: scene-referred values above 1 are not clipped and a low-contrast tile gets its
 *     anchors where its pixels are. A fixed range can be forced with `anchorRange`.
 *  3. The pyramid's Gaussian is the 5-tap binomial kernel and the expand step is bilinear. The spec
 *     does not name either. Reconstruction is exact for any expand because the Laplacian is defined
 *     with the same one (an identity remap returns the input to float precision).
 *
 * Operates on any plane (Oklab L, linear luminance). Edges are clamped. Cost is
 * O(anchors * width * height); a 320x320 tile with 8 anchors is well under 100 ms in plain JS,
 * about 50x the spec's WebGPU budget, so a UI wiring should bake in a worker, not on the dab path.
 */

export type LocalLaplacianRemap = 'compact' | 'gaussian';

export interface LocalLaplacianOptions {
  /** Detail strength of the two finest levels, -1..1. Default 0. */
  textureStrength?: number;
  /** Detail strength of the coarser levels, -1..1. Default 0. */
  clarityStrength?: number;
  /** Pyramid levels (>= 2). Default 4. */
  levels?: number;
  /** Number of leading levels weighted by `textureStrength`. Default 2. */
  textureLevels?: number;
  /** Anchor count J (>= 2). Default 8. */
  anchors?: number;
  /** Remap width sigma_r in lightness units. Default 0.18. */
  sigmaR?: number;
  /** Peak extra slope of the remap at d = 0 (a). Default 1. */
  detailGain?: number;
  remap?: LocalLaplacianRemap;
  /** Fixed anchor range [lo, hi]; default is the plane's [min - 0.05, max + 0.05]. */
  anchorRange?: readonly [number, number];
}

export const LOCAL_LAPLACIAN_DEFAULTS = {
  levels: 4,
  textureLevels: 2,
  anchors: 8,
  sigmaR: 0.18,
  detailGain: 1,
  anchorPadding: 0.05,
} as const;

/** The spec's remap function of the difference d (exported for tests and for previews). */
export const localLaplacianRemap = (
  d: number,
  sigmaR: number,
  gain: number,
  kind: LocalLaplacianRemap = 'compact'
): number => {
  const u = d / sigmaR;
  const bump = Math.exp(-0.5 * u * u);
  if (kind === 'gaussian') return d + gain * d * bump;
  // Window (1 - (u/2)^2)^2 on |u| < 2: smooth, 1 at 0, and exactly 0 (with zero slope) at |u| = 2.
  const w = Math.abs(u) >= 2 ? 0 : (1 - 0.25 * u * u) ** 2;
  return d + gain * d * bump * w;
};

interface Plane {
  width: number;
  height: number;
  data: Float32Array;
}

const KERNEL = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16] as const;

const clampTo = (value: number, max: number): number => (value < 0 ? 0 : value > max ? max : value);

/** 5-tap binomial blur then decimate by 2 (size ceil(n / 2)); sample i reads fine pixel 2i. */
const downsample = (src: Plane): Plane => {
  const width = Math.max(1, Math.ceil(src.width / 2));
  const height = Math.max(1, Math.ceil(src.height / 2));
  const tmp = new Float32Array(width * src.height);
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += KERNEL[k + 2] * src.data[y * src.width + clampTo(2 * x + k, src.width - 1)];
      tmp[y * width + x] = sum;
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += KERNEL[k + 2] * tmp[clampTo(2 * y + k, src.height - 1) * width + x];
      out[y * width + x] = sum;
    }
  }
  return { width, height, data: out };
};

/** Bilinear expand of `coarse` to `width` x `height`: fine pixel x reads coarse position x / 2. */
const expand = (coarse: Plane, width: number, height: number): Float32Array => {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = clampTo(y >> 1, coarse.height - 1);
    const y1 = clampTo(y0 + 1, coarse.height - 1);
    const fy = (y & 1) * 0.5;
    for (let x = 0; x < width; x++) {
      const x0 = clampTo(x >> 1, coarse.width - 1);
      const x1 = clampTo(x0 + 1, coarse.width - 1);
      const fx = (x & 1) * 0.5;
      const top = coarse.data[y0 * coarse.width + x0] * (1 - fx) + coarse.data[y0 * coarse.width + x1] * fx;
      const bottom = coarse.data[y1 * coarse.width + x0] * (1 - fx) + coarse.data[y1 * coarse.width + x1] * fx;
      out[y * width + x] = top * (1 - fy) + bottom * fy;
    }
  }
  return out;
};

const gaussianPyramid = (base: Plane, levels: number): Plane[] => {
  const pyramid = [base];
  for (let l = 1; l < levels; l++) pyramid.push(downsample(pyramid[l - 1]));
  return pyramid;
};

/** Laplacian levels 0..n-2 and the Gaussian residual at n-1, sharing `gaussian`'s sizes. */
const laplacianFrom = (gaussian: Plane[]): Float32Array[] => {
  const last = gaussian.length - 1;
  const out: Float32Array[] = [];
  for (let l = 0; l < last; l++) {
    const up = expand(gaussian[l + 1], gaussian[l].width, gaussian[l].height);
    const band = up; // expand owns this buffer; each element is read before it is overwritten.
    for (let i = 0; i < band.length; i++) band[i] = gaussian[l].data[i] - up[i];
    out.push(band);
  }
  out.push(gaussian[last].data);
  return out;
};

const clampStrength = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value) ? 0 : Math.min(1, Math.max(-1, value));

export const fastLocalLaplacian = (
  plane: Float32Array,
  width: number,
  height: number,
  options: LocalLaplacianOptions = {}
): Float32Array => {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('localLaplacian: width and height must be non-negative integers');
  }
  if (plane.length !== width * height) throw new RangeError('localLaplacian: plane length must be width * height');
  const count = width * height;
  if (count === 0) return new Float32Array(0);

  const levels = Math.max(2, Math.floor(options.levels ?? LOCAL_LAPLACIAN_DEFAULTS.levels));
  const textureLevels = Math.min(
    levels,
    Math.max(0, Math.floor(options.textureLevels ?? LOCAL_LAPLACIAN_DEFAULTS.textureLevels))
  );
  const anchors = Math.max(2, Math.floor(options.anchors ?? LOCAL_LAPLACIAN_DEFAULTS.anchors));
  const sigmaR = options.sigmaR !== undefined && options.sigmaR > 0 ? options.sigmaR : LOCAL_LAPLACIAN_DEFAULTS.sigmaR;
  const gain =
    options.detailGain !== undefined && Number.isFinite(options.detailGain)
      ? options.detailGain
      : LOCAL_LAPLACIAN_DEFAULTS.detailGain;
  const texture = clampStrength(options.textureStrength);
  const clarity = clampStrength(options.clarityStrength);

  const strengths: number[] = [];
  for (let l = 0; l < levels; l++) strengths.push(l < textureLevels ? texture : clarity);
  if (strengths.every((s) => s === 0)) return new Float32Array(plane);

  // Non-finite samples are replaced by the plane's finite mean for the analysis and restored after.
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  let finiteSum = 0;
  let finiteCount = 0;
  for (let i = 0; i < count; i++) {
    const v = plane[i];
    if (!Number.isFinite(v)) continue;
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
    finiteSum += v;
    finiteCount++;
  }
  if (finiteCount === 0) return new Float32Array(plane);
  const fill = finiteSum / finiteCount;
  const clean = new Float32Array(count);
  for (let i = 0; i < count; i++) clean[i] = Number.isFinite(plane[i]) ? plane[i] : fill;

  const [rangeLo, rangeHi] = options.anchorRange
    ? [
        Math.min(options.anchorRange[0], options.anchorRange[1]),
        Math.max(options.anchorRange[0], options.anchorRange[1]),
      ]
    : [lo - LOCAL_LAPLACIAN_DEFAULTS.anchorPadding, hi + LOCAL_LAPLACIAN_DEFAULTS.anchorPadding];
  const step = (rangeHi - rangeLo) / (anchors - 1) || 1;

  const inputPyramid = gaussianPyramid({ width, height, data: clean }, levels);
  const inputLaplacian = laplacianFrom(inputPyramid);

  // Only adjacent anchors contribute to a coefficient. Keep one previous pyramid while
  // constructing the next; each output coefficient is written when its pair is present.
  if (Number.isNaN(anchors)) throw new TypeError('localLaplacian: invalid anchor index');
  const outLaplacian = inputPyramid.map((level) => new Float32Array(level.width * level.height));
  const remapped = new Float32Array(count);
  let previous: Float32Array[] | undefined;
  for (let j = 0; j < anchors; j++) {
    const g = rangeLo + j * step;
    for (let i = 0; i < count; i++) remapped[i] = g + localLaplacianRemap(clean[i] - g, sigmaR, gain, options.remap);
    const currentAnchor = laplacianFrom(gaussianPyramid({ width, height, data: remapped }, levels));
    if (previous) {
      for (let l = 0; l < levels; l++) {
        const level = inputPyramid[l];
        const s = strengths[l];
        for (let i = 0; i < level.data.length; i++) {
          const position = clampTo((level.data[i] - rangeLo) / step, anchors - 1);
          if (Number.isNaN(position)) throw new TypeError('localLaplacian: invalid anchor index');
          const selected = Math.min(Math.floor(position), anchors - 2);
          if (selected !== j - 1) continue;
          const t = position - selected;
          const boosted = previous[l][i] * (1 - t) + currentAnchor[l][i] * t;
          outLaplacian[l][i] = inputLaplacian[l][i] + s * (boosted - inputLaplacian[l][i]);
        }
      }
    }
    previous = currentAnchor;
  }

  // Collapse coarse to fine.
  let current: Plane = {
    width: inputPyramid[levels - 1].width,
    height: inputPyramid[levels - 1].height,
    data: outLaplacian[levels - 1],
  };
  for (let l = levels - 2; l >= 0; l--) {
    const target = inputPyramid[l];
    const up = expand(current, target.width, target.height);
    const merged = up;
    for (let i = 0; i < merged.length; i++) merged[i] = outLaplacian[l][i] + up[i];
    current = { width: target.width, height: target.height, data: merged };
  }

  const result = current.data;
  for (let i = 0; i < count; i++) if (!Number.isFinite(plane[i])) result[i] = plane[i];
  return result;
};
