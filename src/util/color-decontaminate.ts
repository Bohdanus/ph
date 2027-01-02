/**
 * Foreground colour decontamination (F/B separation) for semi-transparent matte rims.
 *
 * Every pixel with a fractional matte value is a mixture `I = a*F + (1 - a)*B`. Keeping `I` as the
 * foreground colour leaves background light (sky, green screen) inside hair and veil edges, which shows
 * as a halo as soon as the cutout is placed on a different backdrop. This module estimates the
 * uncontaminated foreground `F` for those pixels:
 *
 *   1. seed pure exemplars: `F0 = I` where `a >= 0.99`, `B0 = I` where `a <= 0.01`;
 *   2. push-pull (confidence-weighted pyramid) propagation of both seeds into the rim, giving smooth
 *      priors `F^` and `B^`;
 *   3. a per-pixel closed-form projection of the priors onto the compositing hyperplane
 *      `a*F + (1 - a)*B = I`;
 *   4. a blend with the original colour by `amount`.
 *
 * Contract:
 * - `rgb` is STRAIGHT (unpremultiplied) LINEAR-LIGHT RGB, 3 floats per pixel. If the source layer already
 *   has partial alpha, unpremultiply it first and multiply the matte by the existing alpha afterwards;
 *   running this on premultiplied colour reads alpha falloff as dark pigment.
 * - `alpha` is the final matte in [0, 1] (after any shift-edge / feather / contrast).
 * - Every pixel with `alpha <= 0.01` (or `>= 0.99`) is taken as a real background (foreground) exemplar, so
 *   its RGB must be meaningful. Colour that merely sits under existing transparency (for example (0, 0, 0)
 *   stored beneath alpha 0) would be read as background and pull nearby rims towards it. Pass `valid` with
 *   0 for such pixels: they are then neither seeds nor modified.
 * - Pure host-independent maths over typed arrays: no canvas, no WebGPU, no workers.
 *
 * Memory is O(width * height): measured peak resident memory is about 60 to 70 bytes per pixel above the
 * input arrays (Node 22; the live working set is lower). For very large layers run it per tile. Exact
 * parity with a single call needs two things: a halo of at least `2 ** levels` pixels, and the crop
 * (tile origin minus halo, clamped at 0) starting on a multiple of `2 ** levels`, so the pyramid cells line
 * up with the full image. `decontaminationTileGrid(levels)` returns both numbers.
 *
 * Note on the projection gain: with the variance model `sF2 ~ (1 - a)` and `sB2 ~ a` the gain on the
 * foreground evaluates to exactly 1 for every `a` in (0, 1). The general form is kept (and exported as
 * `projectionGains`) so the model can be tuned later without changing callers.
 */

/** Pixels with `MIN < a < MAX` are treated as mixtures and decontaminated. */
export const DECONTAMINATION_BAND_MIN_ALPHA = 0.005;
export const DECONTAMINATION_BAND_MAX_ALPHA = 0.995;
/** Pixels at or above this matte value seed the foreground prior. */
export const FOREGROUND_SEED_MIN_ALPHA = 0.99;
/** Pixels at or below this matte value seed the background prior. */
export const BACKGROUND_SEED_MAX_ALPHA = 0.01;
export const DEFAULT_PUSH_PULL_LEVELS = 4;

export const MAX_DECONTAMINATION_PIXELS = 4_194_304;
const MAX_PUSH_PULL_LEVELS = 12;
/** Below this pyramid confidence a prior counts as "no estimate". */
const MIN_PRIOR_CONFIDENCE = 1e-4;
/** Keeps both variances positive so the gain denominator never reaches zero. */
const VARIANCE_FLOOR = 1e-6;

export type DecontaminationInput = {
  width: number;
  height: number;
  /** Straight, linear-light RGB, 3 floats per pixel. */
  rgb: Float32Array;
  /** Final matte in [0, 1], 1 float per pixel. */
  alpha: Float32Array;
  /**
   * Optional, 1 byte per pixel. 0 marks a pixel whose RGB carries no real colour (for example black under
   * existing transparency): it seeds neither prior and is returned unchanged. Any other value means valid.
   */
  valid?: Uint8Array;
};

export type DecontaminationOptions = {
  /** Blend between the original colour (0) and the decontaminated colour (1). Default 1. */
  amount?: number;
  /** Pyramid depth of the push-pull propagation. Default 4. */
  levels?: number;
};

type Plane = {
  width: number;
  height: number;
  /** Weighted-mean colour, 3 floats per pixel; meaningful only where `weight > 0`. */
  color: Float32Array;
  /** Confidence in [0, 1]. */
  weight: Float32Array;
};

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Gains with which the compositing residual `r = I - (a*F^ + (1 - a)*B^)` is distributed onto the
 * foreground and background priors, weighted by inverse covariance (`sF2 ~ 1 - a`, `sB2 ~ a`).
 * They satisfy `a*kF + (1 - a)*kB = 1`, i.e. the corrected pair lies exactly on the hyperplane.
 */
export function projectionGains(alpha: number): { foreground: number; background: number } {
  const a = clamp01(alpha);
  const foregroundVariance = 1 - a + VARIANCE_FLOOR;
  const backgroundVariance = a + VARIANCE_FLOOR;
  const denominator = a * a * foregroundVariance + (1 - a) * (1 - a) * backgroundVariance;
  return {
    foreground: (a * foregroundVariance) / denominator,
    background: ((1 - a) * backgroundVariance) / denominator,
  };
}

/**
 * Halo and alignment (both in pixels) that make a per-tile call identical to a single call: crop each tile
 * with `halo` pixels of margin on every side and start every crop on a multiple of `alignment`.
 * `levels` is clamped like the `levels` option.
 */
export function decontaminationTileGrid(levels: number = DEFAULT_PUSH_PULL_LEVELS): {
  halo: number;
  alignment: number;
} {
  const size = 2 ** clampLevels(levels);
  return { halo: size, alignment: size };
}

function clampLevels(levels: number | undefined): number {
  const requested = Number.isFinite(levels) ? Math.round(levels as number) : DEFAULT_PUSH_PULL_LEVELS;
  return Math.min(Math.max(requested, 0), MAX_PUSH_PULL_LEVELS);
}

function reduceLevel(fine: Plane): Plane {
  const width = Math.ceil(fine.width / 2);
  const height = Math.ceil(fine.height / 2);
  const color = new Float32Array(width * height * 3);
  const weight = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let weightSum = 0;
      let count = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < 2; dy++) {
        const fy = 2 * y + dy;
        if (fy >= fine.height) continue;
        for (let dx = 0; dx < 2; dx++) {
          const fx = 2 * x + dx;
          if (fx >= fine.width) continue;
          const index = fy * fine.width + fx;
          const w = fine.weight[index];
          count++;
          weightSum += w;
          r += w * fine.color[index * 3];
          g += w * fine.color[index * 3 + 1];
          b += w * fine.color[index * 3 + 2];
        }
      }
      const out = y * width + x;
      if (weightSum > 0) {
        color[out * 3] = r / weightSum;
        color[out * 3 + 1] = g / weightSum;
        color[out * 3 + 2] = b / weightSum;
        weight[out] = Math.min(1, weightSum / count);
      }
    }
  }
  return { width, height, color, weight };
}

/** Pull step: fill `fine` where its confidence is below 1 from the already filled `coarse` level. */
function expandInto(fine: Plane, coarse: Plane): void {
  const lastX = coarse.width - 1;
  const lastY = coarse.height - 1;
  for (let y = 0; y < fine.height; y++) {
    const v = (y + 0.5) / 2 - 0.5;
    const y0 = Math.floor(v);
    const fy = v - y0;
    const rowA = Math.min(Math.max(y0, 0), lastY);
    const rowB = Math.min(Math.max(y0 + 1, 0), lastY);
    for (let x = 0; x < fine.width; x++) {
      const index = y * fine.width + x;
      const ownWeight = fine.weight[index];
      if (ownWeight >= 1) continue;

      const u = (x + 0.5) / 2 - 0.5;
      const x0 = Math.floor(u);
      const fx = u - x0;
      const colA = Math.min(Math.max(x0, 0), lastX);
      const colB = Math.min(Math.max(x0 + 1, 0), lastX);

      let denominator = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let tap = 0; tap < 4; tap++) {
        const row = tap < 2 ? rowA : rowB;
        const col = tap % 2 === 0 ? colA : colB;
        const kernel = (tap < 2 ? 1 - fy : fy) * (tap % 2 === 0 ? 1 - fx : fx);
        const coarseIndex = row * coarse.width + col;
        const k = kernel * coarse.weight[coarseIndex];
        if (k <= 0) continue;
        denominator += k;
        r += k * coarse.color[coarseIndex * 3];
        g += k * coarse.color[coarseIndex * 3 + 1];
        b += k * coarse.color[coarseIndex * 3 + 2];
      }
      if (denominator <= 1e-8) continue;

      const upWeight = Math.min(1, denominator);
      const mixedWeight = ownWeight + (1 - ownWeight) * upWeight;
      const ownShare = ownWeight / mixedWeight;
      const upShare = ((1 - ownWeight) * upWeight) / mixedWeight / denominator;
      fine.color[index * 3] = ownShare * fine.color[index * 3] + upShare * r;
      fine.color[index * 3 + 1] = ownShare * fine.color[index * 3 + 1] + upShare * g;
      fine.color[index * 3 + 2] = ownShare * fine.color[index * 3 + 2] + upShare * b;
      fine.weight[index] = mixedWeight;
    }
  }
}

/** Confidence-weighted push-pull. Returns a new plane; the inputs are not modified. */
function pushPull(
  seedColor: Float32Array,
  seedWeight: Float32Array,
  width: number,
  height: number,
  levels: number
): Plane {
  const base: Plane = {
    width,
    height,
    color: new Float32Array(seedColor),
    weight: new Float32Array(seedWeight),
  };
  const pyramid: Plane[] = [base];
  for (let level = 0; level < levels; level++) {
    const finest = pyramid[pyramid.length - 1];
    if (finest.width === 1 && finest.height === 1) break;
    pyramid.push(reduceLevel(finest));
  }
  for (let level = pyramid.length - 2; level >= 0; level--) {
    expandInto(pyramid[level], pyramid[level + 1]);
  }
  return base;
}

function validateInput(input: DecontaminationInput): void {
  const { width, height, rgb, alpha, valid } = input;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new RangeError('Decontamination needs positive integer dimensions.');
  }
  const count = width * height;
  if (!Number.isSafeInteger(count) || count > MAX_DECONTAMINATION_PIXELS) {
    throw new RangeError('Decontamination exceeds the supported pixel budget.');
  }
  if (rgb.length !== count * 3) {
    throw new RangeError('Decontamination rgb must hold exactly 3 floats per pixel.');
  }
  if (alpha.length !== width * height) {
    throw new RangeError('Decontamination alpha must hold exactly 1 float per pixel.');
  }
  if (valid !== undefined && valid.length !== count) {
    throw new RangeError('Decontamination valid must hold exactly 1 byte per pixel.');
  }
  if (alpha.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new RangeError('Decontamination alpha must be finite and between 0 and 1.');
  }
}

/**
 * Returns the STRAIGHT linear foreground colour (3 floats per pixel). Pixels outside the semi-transparent
 * band, and pixels marked invalid by `valid`, are returned unchanged. Pair it with `alpha` (or call `premultiplyForeground`) to build the layer.
 */
export function decontaminateForeground(
  input: DecontaminationInput,
  options: DecontaminationOptions = {}
): Float32Array {
  validateInput(input);
  const { width, height, rgb, alpha, valid } = input;
  const amount = Number.isFinite(options.amount) ? clamp01(options.amount as number) : 1;
  const levels = clampLevels(options.levels);

  const pixelCount = width * height;
  const output = new Float32Array(rgb);
  if (amount === 0) return output;

  let hasBand = false;
  const foregroundWeight = new Float32Array(pixelCount);
  const backgroundWeight = new Float32Array(pixelCount);
  const foregroundSeed = new Float32Array(pixelCount * 3);
  const backgroundSeed = new Float32Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i++) {
    if (valid !== undefined && valid[i] === 0) continue;
    const a = alpha[i];
    if (a > DECONTAMINATION_BAND_MIN_ALPHA && a < DECONTAMINATION_BAND_MAX_ALPHA) hasBand = true;
    if (a >= FOREGROUND_SEED_MIN_ALPHA) {
      foregroundWeight[i] = 1;
      foregroundSeed.set(rgb.subarray(i * 3, i * 3 + 3), i * 3);
    } else if (a <= BACKGROUND_SEED_MAX_ALPHA) {
      backgroundWeight[i] = 1;
      backgroundSeed.set(rgb.subarray(i * 3, i * 3 + 3), i * 3);
    }
  }
  if (!hasBand) return output;

  const foregroundPrior = pushPull(foregroundSeed, foregroundWeight, width, height, levels);
  const backgroundPrior = pushPull(backgroundSeed, backgroundWeight, width, height, levels);

  for (let i = 0; i < pixelCount; i++) {
    if (valid !== undefined && valid[i] === 0) continue;
    const a = alpha[i];
    if (!(a > DECONTAMINATION_BAND_MIN_ALPHA && a < DECONTAMINATION_BAND_MAX_ALPHA)) continue;
    const hasForeground = foregroundPrior.weight[i] > MIN_PRIOR_CONFIDENCE;
    const hasBackground = backgroundPrior.weight[i] > MIN_PRIOR_CONFIDENCE;
    if (!hasForeground && !hasBackground) continue;

    const gain = projectionGains(a).foreground;
    for (let channel = 0; channel < 3; channel++) {
      const observed = rgb[i * 3 + channel];
      const f = foregroundPrior.color[i * 3 + channel];
      const b = backgroundPrior.color[i * 3 + channel];
      let estimate: number;
      if (hasForeground && hasBackground) {
        const residual = observed - (a * f + (1 - a) * b);
        estimate = f + gain * residual;
      } else if (hasBackground) {
        estimate = (observed - (1 - a) * b) / a;
      } else {
        estimate = f;
      }
      if (!Number.isFinite(estimate)) continue;
      const clamped = clamp01(estimate);
      output[i * 3 + channel] = (1 - amount) * observed + amount * clamped;
    }
  }
  return output;
}

/** Builds premultiplied RGBA `(a*Fr, a*Fg, a*Fb, a)` from a straight foreground and its matte. */
export function premultiplyForeground(foreground: Float32Array, alpha: Float32Array): Float32Array {
  if (foreground.length !== alpha.length * 3) {
    throw new RangeError('premultiplyForeground needs 3 foreground floats per alpha value.');
  }
  const output = new Float32Array(alpha.length * 4);
  for (let i = 0; i < alpha.length; i++) {
    const a = clamp01(alpha[i]);
    output[i * 4] = a * foreground[i * 3];
    output[i * 4 + 1] = a * foreground[i * 3 + 1];
    output[i * 4 + 2] = a * foreground[i * 3 + 2];
    output[i * 4 + 3] = a;
  }
  return output;
}
