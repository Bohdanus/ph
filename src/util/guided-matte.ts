import { srgbByteToLinear } from './edge-decontaminate.ts';

/**
 * Edge-aware refinement of a selection's coverage mask with a vector (RGB) guided filter, the
 * "Tier 1" matte of the Select & Mask spec.
 *
 * A coarse selection is fitted, window by window, as a linear function of the image colour
 * `q = a . I + b`. Where the image has an edge (a hair strand, a sleeve, a skyline) the fit follows
 * it, so the soft part of the coverage lands on the real boundary instead of where the selection
 * tool happened to put it. Only the unknown band around the selection contour is rewritten; pixels
 * that are uniformly selected or uniformly unselected within `bandRadius` keep their value exactly.
 *
 * COLOUR LOCK. A linear fit over a flat region averages coverage, so without help the pixels right
 * next to the edge that are plainly foreground (or background) lose coverage: measured on a synthetic
 * hair edge, the error just inside the true edge rose 25 times. Band pixels whose colour matches the
 * nearby definite region of their own coarse class (and is at least twice as close to it as to the
 * other class) therefore keep their coarse 0 or 255. Pixels that are ambiguous or contradict the coarse
 * mask are refined as before. `lockTolerance: 0` turns the lock off.
 *
 * LIMITS. The filter only reaches about the window radius: an edge 3 px off at radius 4 is only partly
 * corrected (radius 8 handles it), and a thin strand farther than the window from every selected
 * pixel cannot be recovered (the spec's Tier 2 problem). Single scale only.
 *
 * Numerics follow the spec's hardening notes: the guide is shifted by its global mean, window sums are
 * accumulated in float64, covariance gets an `epsilon * I3` floor, and the 3 x 3 system is solved with
 * explicit cofactors that fall back to a flat fit (`a = 0`) instead of producing NaN.
 *
 * Contract: `image.data` is straight (unpremultiplied) 8-bit sRGB RGBA, as canvas read-back returns it.
 * Alpha is ignored for the guide; apply it to the result separately.
 */

/** About 80 bytes per pixel of working planes. Larger inputs are declined, not truncated. */
export const MAX_GUIDED_REFINE_PIXELS = 2_097_152;
export const DEFAULT_GUIDED_RADIUS = 4;
export const DEFAULT_GUIDED_EPSILON = 1e-4;
/** Linear-RGB distance within which a band pixel counts as "the colour of the definite region". */
export const DEFAULT_GUIDED_LOCK_TOLERANCE = 0.05;
const MAX_GUIDED_RADIUS = 64;
/** Covariance below this determinant is treated as singular. */
const MIN_DETERMINANT = 1e-24;

export type GuidedRefineOptions = {
  /** Half-width of the guided-filter window, in pixels. Default 4. */
  radius?: number;
  /** Regularisation added to the guide covariance diagonal (linear RGB). Default 1e-4. */
  epsilon?: number;
  /** How far from the selection contour coverage may change, in pixels. Defaults to `radius`. */
  bandRadius?: number;
  /**
   * Colour lock (default 0.05, 0 disables). A band pixel keeps its coarse 0 or 255 when its colour is
   * within this linear-RGB distance of the mean colour of the nearby DEFINITE region of the same class
   * and at least twice as close to it as to the other class. This stops the guided fit, which averages
   * over flat regions, from eroding coverage of pixels that are plainly foreground (or background) next
   * to the edge. Pixels whose colour is ambiguous, or contradicts the coarse mask, are not locked and
   * are refined as before.
   */
  lockTolerance?: number;
  /** Window radius for the definite-class mean colours. Defaults to `3 * bandRadius`. */
  lockRadius?: number;
};

export type GuidedImage = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

/** Mean over the clipped (2r+1)^2 window around every pixel. Separable; sums kept in float64. */
function boxMean(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const horizontal = new Float32Array(source.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let x = 0; x <= Math.min(radius, width - 1); x += 1) sum += source[row + x];
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(x - radius, 0);
      const right = Math.min(x + radius, width - 1);
      horizontal[row + x] = sum / (right - left + 1);
      if (x + radius + 1 < width) sum += source[row + x + radius + 1];
      if (x - radius >= 0) sum -= source[row + x - radius];
    }
  }

  const output = new Float32Array(source.length);
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = 0; y <= Math.min(radius, height - 1); y += 1) sum += horizontal[y * width + x];
    for (let y = 0; y < height; y += 1) {
      const top = Math.max(y - radius, 0);
      const bottom = Math.min(y + radius, height - 1);
      output[y * width + x] = sum / (bottom - top + 1);
      if (y + radius + 1 < height) sum += horizontal[(y + radius + 1) * width + x];
      if (y - radius >= 0) sum -= horizontal[(y - radius) * width + x];
    }
  }
  return output;
}

function product(a: Float32Array, b: Float32Array): Float32Array {
  const output = new Float32Array(a.length);
  for (let index = 0; index < a.length; index += 1) output[index] = a[index] * b[index];
  return output;
}

function validateGuidedInput(
  planes: readonly Float32Array[],
  width: number,
  height: number,
  radius: number,
  epsilon: number
): void {
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1 || width * height > MAX_GUIDED_REFINE_PIXELS
  ) {
    throw new RangeError('Guided filter dimensions exceed the supported pixel budget.');
  }
  if (!Number.isInteger(radius) || radius < 1 || radius > MAX_GUIDED_RADIUS ||
      !Number.isFinite(epsilon) || epsilon <= 0) {
    throw new RangeError('Guided filter radius or epsilon is invalid.');
  }
  if (planes.some((plane) => plane.length !== width * height || plane.some((value) => !Number.isFinite(value)))) {
    throw new RangeError('Guided filter planes must match the geometry and contain finite values.');
  }
}

/**
 * Colour-guided filter of `p` (values in [0, 1]) with a 3-plane guide. Returns the unclamped result,
 * one float per pixel. Exported for tests; `refineCoverageGuided` is the byte-level entry point.
 */
export function guidedFilterRgb(
  guide: readonly [Float32Array, Float32Array, Float32Array],
  p: Float32Array,
  width: number,
  height: number,
  radius: number,
  epsilon: number
): Float32Array {
  const [red, green, blue] = guide;
  validateGuidedInput([red, green, blue, p], width, height, radius, epsilon);
  const count = width * height;

  const meanR = boxMean(red, width, height, radius);
  const meanG = boxMean(green, width, height, radius);
  const meanB = boxMean(blue, width, height, radius);
  const meanP = boxMean(p, width, height, radius);
  const corrRR = boxMean(product(red, red), width, height, radius);
  const corrRG = boxMean(product(red, green), width, height, radius);
  const corrRB = boxMean(product(red, blue), width, height, radius);
  const corrGG = boxMean(product(green, green), width, height, radius);
  const corrGB = boxMean(product(green, blue), width, height, radius);
  const corrBB = boxMean(product(blue, blue), width, height, radius);
  const corrRP = boxMean(product(red, p), width, height, radius);
  const corrGP = boxMean(product(green, p), width, height, radius);
  const corrBP = boxMean(product(blue, p), width, height, radius);

  const coefR = new Float32Array(count);
  const coefG = new Float32Array(count);
  const coefB = new Float32Array(count);
  const offset = new Float32Array(count);

  for (let index = 0; index < count; index += 1) {
    const mr = meanR[index];
    const mg = meanG[index];
    const mb = meanB[index];
    const mp = meanP[index];

    const covRP = corrRP[index] - mr * mp;
    const covGP = corrGP[index] - mg * mp;
    const covBP = corrBP[index] - mb * mp;

    const srr = corrRR[index] - mr * mr + epsilon;
    const srg = corrRG[index] - mr * mg;
    const srb = corrRB[index] - mr * mb;
    const sgg = corrGG[index] - mg * mg + epsilon;
    const sgb = corrGB[index] - mg * mb;
    const sbb = corrBB[index] - mb * mb + epsilon;

    // Cofactors of the symmetric matrix [[srr srg srb] [srg sgg sgb] [srb sgb sbb]].
    const c00 = sgg * sbb - sgb * sgb;
    const c01 = srb * sgb - srg * sbb;
    const c02 = srg * sgb - srb * sgg;
    const c11 = srr * sbb - srb * srb;
    const c12 = srb * srg - srr * sgb;
    const c22 = srr * sgg - srg * srg;
    const determinant = srr * c00 + srg * c01 + srb * c02;

    let ar = 0;
    let ag = 0;
    let ab = 0;
    if (determinant > MIN_DETERMINANT) {
      ar = (c00 * covRP + c01 * covGP + c02 * covBP) / determinant;
      ag = (c01 * covRP + c11 * covGP + c12 * covBP) / determinant;
      ab = (c02 * covRP + c12 * covGP + c22 * covBP) / determinant;
      if (!Number.isFinite(ar + ag + ab)) {
        ar = 0;
        ag = 0;
        ab = 0;
      }
    }
    coefR[index] = ar;
    coefG[index] = ag;
    coefB[index] = ab;
    offset[index] = mp - ar * mr - ag * mg - ab * mb;
  }

  const smoothR = boxMean(coefR, width, height, radius);
  const smoothG = boxMean(coefG, width, height, radius);
  const smoothB = boxMean(coefB, width, height, radius);
  const smoothOffset = boxMean(offset, width, height, radius);

  const output = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    output[index] =
      smoothR[index] * red[index] + smoothG[index] * green[index] + smoothB[index] * blue[index] + smoothOffset[index];
  }
  return output;
}

/** True where the coverage is not uniform within `radius` (square window): the unknown band. */
function unknownBand(coverage: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const rowMax = new Uint8Array(coverage.length);
  const rowMin = new Uint8Array(coverage.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let high = 0;
      let low = 255;
      for (let sx = Math.max(0, x - radius); sx <= Math.min(width - 1, x + radius); sx += 1) {
        const value = coverage[y * width + sx];
        if (value > high) high = value;
        if (value < low) low = value;
      }
      rowMax[y * width + x] = high;
      rowMin[y * width + x] = low;
    }
  }
  const band = new Uint8Array(coverage.length);
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      let high = 0;
      let low = 255;
      for (let sy = Math.max(0, y - radius); sy <= Math.min(height - 1, y + radius); sy += 1) {
        if (rowMax[sy * width + x] > high) high = rowMax[sy * width + x];
        if (rowMin[sy * width + x] < low) low = rowMin[sy * width + x];
      }
      band[y * width + x] = high > low ? 1 : 0;
    }
  }
  return band;
}

/**
 * Pixels (as a 0/1 mask over `count`) of the unknown band whose colour clearly belongs to the definite
 * foreground (255) or background (0) region next to them and agrees with the coarse coverage.
 * `channels` are the UNSHIFTED linear channels. Exported for tests; `refineCoverageGuided` is the entry
 * point. Pixels inside the band never contribute to the class mean colours: their coverage is exactly
 * what is in doubt.
 */
export function colourLocks(
  channels: readonly [Float32Array, Float32Array, Float32Array],
  coverage: Uint8Array,
  band: Uint8Array,
  width: number,
  height: number,
  radius: number,
  tolerance: number
): Uint8Array {
  const count = width * height;
  const classMeans = (target: 0 | 255) => {
    const weight = new Float32Array(count);
    const planes = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
    for (let index = 0; index < count; index += 1) {
      if (band[index] || coverage[index] !== target) continue;
      weight[index] = 1;
      for (let c = 0; c < 3; c += 1) planes[c][index] = channels[c][index];
    }
    const area = boxMean(weight, width, height, radius);
    return { area, means: planes.map((plane) => boxMean(plane, width, height, radius)) };
  };
  const foreground = classMeans(255);
  const background = classMeans(0);
  const locked = new Uint8Array(count);
  const MIN_AREA = 1e-4;
  const distance = (cls: ReturnType<typeof classMeans>, index: number): number => {
    const area = cls.area[index];
    if (!(area > MIN_AREA)) return Infinity;
    let sum = 0;
    for (let c = 0; c < 3; c += 1) sum += (channels[c][index] - cls.means[c][index] / area) ** 2;
    return Math.sqrt(sum);
  };
  for (let index = 0; index < count; index += 1) {
    if (!band[index]) continue;
    const value = coverage[index];
    if (value !== 0 && value !== 255) continue;
    const own = distance(value === 255 ? foreground : background, index);
    if (!(own <= tolerance)) continue;
    const other = distance(value === 255 ? background : foreground, index);
    // Identical class colours provide no evidence for a lock, even at zero distance.
    if (other > 0 && own <= 0.5 * other) locked[index] = 1;
  }
  return locked;
}

/**
 * Returns a refined copy of `coverage` (0..255), or `null` when the inputs do not fit (mismatched
 * buffers, non-finite options, or more than `MAX_GUIDED_REFINE_PIXELS` pixels). Pixels outside the
 * unknown band are returned unchanged.
 */
export function refineCoverageGuided(
  image: GuidedImage,
  coverage: Uint8Array,
  options: GuidedRefineOptions = {}
): Uint8Array | null {
  const { data, width, height } = image;
  const count = width * height;
  const radius = Math.round(options.radius ?? DEFAULT_GUIDED_RADIUS);
  const epsilon = options.epsilon ?? DEFAULT_GUIDED_EPSILON;
  const bandRadius = Math.round(options.bandRadius ?? radius);
  const lockTolerance = options.lockTolerance ?? DEFAULT_GUIDED_LOCK_TOLERANCE;
  const lockRadius = Math.round(options.lockRadius ?? Math.min(3 * bandRadius, MAX_GUIDED_RADIUS));

  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return null;
  if (data.length !== count * 4 || coverage.length !== count) return null;
  if (count > MAX_GUIDED_REFINE_PIXELS) return null;
  if (!Number.isFinite(radius) || radius < 1 || radius > MAX_GUIDED_RADIUS) return null;
  if (!Number.isFinite(bandRadius) || bandRadius < 1 || bandRadius > MAX_GUIDED_RADIUS) return null;
  if (!Number.isFinite(epsilon) || epsilon <= 0) return null;
  if (!Number.isFinite(lockTolerance) || lockTolerance < 0) return null;
  if (!Number.isFinite(lockRadius) || lockRadius < 1 || lockRadius > MAX_GUIDED_RADIUS) return null;

  const output = new Uint8Array(coverage);
  const band = unknownBand(coverage, width, height, bandRadius);
  let hasBand = false;
  for (let index = 0; index < count; index += 1) {
    if (band[index]) {
      hasBand = true;
      break;
    }
  }
  if (!hasBand) return output;

  const red = new Float32Array(count);
  const green = new Float32Array(count);
  const blue = new Float32Array(count);
  const p = new Float32Array(count);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let index = 0; index < count; index += 1) {
    red[index] = srgbByteToLinear(data[index * 4]);
    green[index] = srgbByteToLinear(data[index * 4 + 1]);
    blue[index] = srgbByteToLinear(data[index * 4 + 2]);
    p[index] = coverage[index] / 255;
    sumR += red[index];
    sumG += green[index];
    sumB += blue[index];
  }
  const locked =
    lockTolerance > 0
      ? colourLocks([red, green, blue], coverage, band, width, height, lockRadius, lockTolerance)
      : null;
  // Shifting the guide by its global mean keeps bright flat regions (white sky) well conditioned.
  const shiftR = sumR / count;
  const shiftG = sumG / count;
  const shiftB = sumB / count;
  for (let index = 0; index < count; index += 1) {
    red[index] -= shiftR;
    green[index] -= shiftG;
    blue[index] -= shiftB;
  }

  const refined = guidedFilterRgb([red, green, blue], p, width, height, radius, epsilon);
  for (let index = 0; index < count; index += 1) {
    if (!band[index] || locked?.[index]) continue;
    const value = refined[index];
    if (!Number.isFinite(value)) continue;
    output[index] = Math.round((value <= 0 ? 0 : value >= 1 ? 1 : value) * 255);
  }
  return output;
}
