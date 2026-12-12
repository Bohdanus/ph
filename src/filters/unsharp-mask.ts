/**
 * Unsharp Mask CPU reference (PEWORK-246, FLT-07 utility slice).
 *
 * Thresholding is per colour channel as specified by the current work item. Alpha is copied from
 * the source unchanged. The caller supplies the source image and its dimensions; the blur uses the
 * shared deterministic Gaussian CPU reference.
 */

import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8 } from './gaussian.ts';

const MIN_RADIUS = 0.1;
const MAX_AMOUNT = 500;
const MAX_CHANNEL = 255;

function validateRadius(radius: number): void {
  if (!Number.isFinite(radius) || radius < MIN_RADIUS || radius > GAUSSIAN_MAX_RADIUS) {
    throw new RangeError(`radius must be a finite number in ${MIN_RADIUS}..${GAUSSIAN_MAX_RADIUS}`);
  }
}

function clampChannel(value: number): number {
  return Math.min(MAX_CHANNEL, Math.max(0, value));
}

/**
 * Applies Unsharp Mask to an RGBA8 image.
 *
 * `amount` is in the range 1..500 percent; `threshold` is in the range 0..255. For each RGB
 * channel, d = source - blurred. When |d| >= threshold, the source is moved away from the blur by
 * floor((|d| * amount + 50) / 100). The input is never mutated.
 */
export function unsharpMaskRgba8(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  amount: number,
  threshold: number
): Uint8ClampedArray {
  validateRadius(radius);
  if (!Number.isFinite(amount) || amount < 1 || amount > MAX_AMOUNT) {
    throw new RangeError(`amount must be a finite number in 1..${MAX_AMOUNT}`);
  }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > MAX_CHANNEL) {
    throw new RangeError(`threshold must be a finite number in 0..${MAX_CHANNEL}`);
  }

  const blurred = gaussianBlurRgba8(src, width, height, radius);
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    for (let channel = 0; channel < 3; channel++) {
      const source = src[i + channel];
      const difference = source - blurred[i + channel];
      const magnitude = Math.abs(difference);
      if (magnitude < threshold) {
        out[i + channel] = source;
        continue;
      }

      const adjustment = Math.floor((magnitude * amount + 50) / 100);
      const direction = difference === 0 ? 0 : difference > 0 ? 1 : -1;
      out[i + channel] = clampChannel(source + direction * adjustment);
    }
    out[i + 3] = src[i + 3];
  }
  return out;
}
