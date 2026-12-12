/**
 * High Pass CPU reference (PEWORK-246, FLT-07 utility slice).
 *
 * RGB output is clamp(source - Gaussian(source) + 128); alpha is copied from the source unchanged.
 * The Gaussian comes from the shared deterministic CPU reference.
 */

import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8 } from './gaussian.ts';

const MIN_RADIUS = 0.1;
const OFFSET = 128;
const MAX_CHANNEL = 255;

function validateRadius(radius: number): void {
  if (!Number.isFinite(radius) || radius < MIN_RADIUS || radius > GAUSSIAN_MAX_RADIUS) {
    throw new RangeError(`radius must be a finite number in ${MIN_RADIUS}..${GAUSSIAN_MAX_RADIUS}`);
  }
}

function clampChannel(value: number): number {
  return Math.min(MAX_CHANNEL, Math.max(0, value));
}

/** Applies High Pass to an RGBA8 image without mutating its input. */
export function highPassRgba8(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): Uint8ClampedArray {
  validateRadius(radius);
  const blurred = gaussianBlurRgba8(src, width, height, radius);
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    for (let channel = 0; channel < 3; channel++) {
      out[i + channel] = clampChannel(src[i + channel] - blurred[i + channel] + OFFSET);
    }
    out[i + 3] = src[i + 3];
  }
  return out;
}
