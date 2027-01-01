/**
 * Unsharp Mask and High Pass on the deterministic integer Gaussian (PEWORK-246, FLT-07).
 *
 * Both work on each colour channel of straight-alpha RGBA8 and keep the source's alpha byte. The
 * blur `b` is `gaussianBlurRgba8` of the source (sigma = radius, premultiplied average, clamp to
 * the edge), so the result is as deterministic as the blur is: the GPU form of the registry
 * entries takes `b` from the WebGL2 passes, which are byte-identical to it, and runs the very
 * same integer combine below, so CPU and GPU cannot differ.
 *
 * - **Unsharp Mask** with `d = s - b`: when `|d| >= threshold` the channel becomes
 *   `s + sign(d) * floor((|d| * amount + 50) / 100)`, otherwise it stays `s`. That moves the
 *   channel away from the blur by `amount` percent of the difference, rounded half up. The
 *   threshold is judged per channel, on each of R, G and B on its own: that is this repository's
 *   own definition. How Photoshop applies its Threshold (per channel, or on a combined measure of
 *   the pixel) is not confirmed, so a stored `algo` 1 means exactly this.
 * - **High Pass**: `s - b + 128`, so a flat area is 128 grey and an edge is the difference from
 *   its surroundings.
 *
 * The result is clamped to 0..255 by the store into a `Uint8ClampedArray`, which saturates integers
 * (no rounding rule is involved: every value here is an integer). Every pixel, fully transparent
 * ones included, goes through the same formula; the colour of a pixel with no alpha is not visible,
 * and the blur already gives it the colour of its neighbours. Selection coverage is the caller's:
 * `filter-contract.ts` replaces the unselected pixels once, after the whole stack, so there is no
 * mask argument here (the registry's rule for every filter).
 *
 * Integer arithmetic only: `+ - *`, one division by 100 of an integer below 2^17 and `Math.floor`,
 * all exact in doubles, so every engine produces the same bytes. Unsharp Mask evaluates its formula
 * once for each of the 511 possible differences and looks each channel's difference up in that
 * table (about 3 times faster over a 16 megapixel layer than evaluating it per channel, and the
 * same bytes). This is not Photoshop's arithmetic, and it is not `src/tools/sharpen.ts`, the
 * box-blur brush tool, which it does not use.
 */

import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8 } from './gaussian.ts';

export type SharpenImage = Readonly<{ width: number; height: number; data: Uint8ClampedArray }>;

/** Radius is the Gaussian's sigma in pixels; the top of the range is the Gaussian's own limit. */
export const SHARPEN_MIN_RADIUS = 0.1;
export const SHARPEN_MAX_RADIUS = GAUSSIAN_MAX_RADIUS;
/** Amount is an integer percent. */
export const UNSHARP_MIN_AMOUNT = 1;
export const UNSHARP_MAX_AMOUNT = 500;
export const UNSHARP_MAX_THRESHOLD = 255;

function checkRadius(radius: number): void {
  if (!Number.isFinite(radius) || radius < SHARPEN_MIN_RADIUS || radius > SHARPEN_MAX_RADIUS) {
    throw new RangeError(`radius must be a number in ${SHARPEN_MIN_RADIUS}..${SHARPEN_MAX_RADIUS}, got ${radius}`);
  }
}

function checkUnsharpParams(amount: number, threshold: number): void {
  if (!Number.isInteger(amount) || amount < UNSHARP_MIN_AMOUNT || amount > UNSHARP_MAX_AMOUNT) {
    throw new RangeError(`amount must be an integer in ${UNSHARP_MIN_AMOUNT}..${UNSHARP_MAX_AMOUNT}, got ${amount}`);
  }
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > UNSHARP_MAX_THRESHOLD) {
    throw new RangeError(`threshold must be an integer in 0..${UNSHARP_MAX_THRESHOLD}, got ${threshold}`);
  }
}

function checkPair(source: Uint8ClampedArray, blurred: Uint8ClampedArray): void {
  if (source.length !== blurred.length || source.length % 4 !== 0) {
    throw new RangeError(
      `the source and its blur must be RGBA8 of one size, got ${source.length} and ${blurred.length} bytes`
    );
  }
}

/** The most a channel can differ from its blur, either way. */
const MAX_DIFFERENCE = 255;

/**
 * What Unsharp Mask adds to a channel for each difference `d = s - b`, indexed by `d + 255`:
 * `0` when `|d| < threshold`, else `sign(d) * floor((|d| * amount + 50) / 100)`. There are only 511
 * differences, so the formula is evaluated once per call instead of once per channel of the layer.
 * The most it holds is 255 * 500 / 100, rounded up, which an `Int16Array` takes.
 */
function unsharpDeltas(amount: number, threshold: number): Int16Array {
  const deltas = new Int16Array(2 * MAX_DIFFERENCE + 1);
  for (let d = -MAX_DIFFERENCE; d <= MAX_DIFFERENCE; d++) {
    const magnitude = d < 0 ? -d : d;
    const boost = magnitude < threshold ? 0 : Math.floor((magnitude * amount + 50) / 100);
    deltas[d + MAX_DIFFERENCE] = d < 0 ? -boost : boost;
  }
  return deltas;
}

/**
 * The Unsharp Mask combine, written into `out`. `out` may be `blurred` itself: a byte of the blur is read before that
 * index of `out` is written, and never after.
 */
function combineUnsharp(
  source: Uint8ClampedArray,
  blurred: Uint8ClampedArray,
  amount: number,
  threshold: number,
  out: Uint8ClampedArray
): Uint8ClampedArray {
  const deltas = unsharpDeltas(amount, threshold);
  for (let i = 0; i < source.length; i += 4) {
    const r = source[i]!;
    const g = source[i + 1]!;
    const b = source[i + 2]!;
    out[i] = r + deltas[r - blurred[i]! + MAX_DIFFERENCE]!;
    out[i + 1] = g + deltas[g - blurred[i + 1]! + MAX_DIFFERENCE]!;
    out[i + 2] = b + deltas[b - blurred[i + 2]! + MAX_DIFFERENCE]!;
    out[i + 3] = source[i + 3]!;
  }
  return out;
}

/**
 * Unsharp Mask of `source` given its Gaussian blur `blurred`, both straight-alpha RGBA8 of one
 * size. Returns new pixels; neither input is changed.
 */
export function unsharpMaskFromBlur(
  source: Uint8ClampedArray,
  blurred: Uint8ClampedArray,
  amount: number,
  threshold: number
): Uint8ClampedArray {
  checkUnsharpParams(amount, threshold);
  checkPair(source, blurred);
  return combineUnsharp(source, blurred, amount, threshold, new Uint8ClampedArray(source.length));
}

/**
 * High Pass combine, written into `out`. `out` may be the private Gaussian result: each colour channel is read before
 * that index is replaced, and no later iteration reads it. Alpha always comes from the original source.
 */
function combineHighPass(
  source: Uint8ClampedArray,
  blurred: Uint8ClampedArray,
  out: Uint8ClampedArray
): Uint8ClampedArray {
  for (let i = 0; i < source.length; i += 4) {
    out[i] = source[i]! - blurred[i]! + 128;
    out[i + 1] = source[i + 1]! - blurred[i + 1]! + 128;
    out[i + 2] = source[i + 2]! - blurred[i + 2]! + 128;
    out[i + 3] = source[i + 3]!;
  }
  return out;
}

/**
 * High Pass of `source` given its Gaussian blur `blurred`, both straight-alpha RGBA8 of one size.
 * Returns new pixels; neither input is changed.
 */
export function highPassFromBlur(source: Uint8ClampedArray, blurred: Uint8ClampedArray): Uint8ClampedArray {
  checkPair(source, blurred);
  return combineHighPass(source, blurred, new Uint8ClampedArray(source.length));
}

/**
 * Unsharp Mask of `image`.
 * @param amount integer percent, 1..500
 * @param radius the blur's sigma in pixels, 0.1..64
 * @param threshold integer 0..255: a channel whose difference from the blur is smaller is kept
 */
export function unsharpMask(image: SharpenImage, amount: number, radius: number, threshold: number): SharpenImage {
  checkUnsharpParams(amount, threshold);
  checkRadius(radius);
  const { width, height, data } = image;
  const blurred = gaussianBlurRgba8(data, width, height, radius);
  // The blur is a buffer this call made and nobody else holds, so the result takes its place.
  return { width, height, data: combineUnsharp(data, blurred, amount, threshold, blurred) };
}

/**
 * High Pass of `image`.
 * @param radius the blur's sigma in pixels, 0.1..64
 */
export function highPass(image: SharpenImage, radius: number): SharpenImage {
  checkRadius(radius);
  const { width, height, data } = image;
  const blurred = gaussianBlurRgba8(data, width, height, radius);
  checkPair(data, blurred);
  // The blur is a private buffer this call made, so the result takes its place.
  return { width, height, data: combineHighPass(data, blurred, blurred) };
}
