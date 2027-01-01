import type { Point, Size } from '../contexts/general-types.ts';
import { buildStrokeCoverage, clipCoverageToSelection } from './stroke-coverage.ts';
import type { SelectionProcessorSnapshot } from './selection.ts';

/**
 * Dab spacing of a focus (Blur / Sharpen) stroke, in the engine's own unit: a PERCENT of the
 * tip diameter between dab centres, which is what `buildStrokeCoverage` and `brushDabCenters`
 * take. It is the engine default (25), the same spacing Dodge and Burn run with, so a fast drag
 * leaves overlapping dabs and no gap, and the footprint does not depend on the pointer's own
 * sample rate. Pinned here so the replayed stroke of a saved document cannot drift if the
 * engine default is ever retuned.
 */
export const FOCUS_SPACING = 25;

export type FocusBrush = {
  /** Tip diameter in px. It alone sets the footprint radius (size / 2). */
  size: number;
  /** 0-100, the engine's scale: 100 is a hard edge, 0 is all falloff. */
  hardness: number;
};

/**
 * The per-pixel coverage of a focus stroke, already clipped to the selection, or `null` when
 * the stroke lands nowhere or the selection excludes all of it. Geometry only: the tip radius
 * comes from `brush.size` and nothing else, so a caller that sizes its frame from the same
 * argument agrees with the mask by construction.
 *
 * PRECONDITION (inherited from `buildStrokeCoverage`): `size` is integral.
 */
export const focusStrokeCoverage = (
  size: Size,
  points: ReadonlyArray<Point>,
  brush: FocusBrush,
  selection?: SelectionProcessorSnapshot
): Float32Array | null =>
  clipCoverageToSelection(
    buildStrokeCoverage(size, [...points], {
      size: brush.size,
      hardness: brush.hardness,
      opacity: 1,
      spacing: FOCUS_SPACING,
    }),
    size,
    selection
  );

/**
 * Lerp `source` toward `filtered` per pixel, weighted by `coverage * strength / 100`.
 *
 * RULE (pinned by test; replay depends on it): the buffers are canvas `ImageData` bytes, i.e.
 * the STORED straight-alpha RGBA the layer pipeline holds. Every one of the four channels,
 * alpha included, is blended the same way, as `Math.round(s + (f - s) * w)`. The filter that
 * produced `filtered` already owns its alpha behaviour, so blending alpha like a colour channel
 * is what makes a blur's spill into transparent pixels fade in with the stroke instead of
 * popping. The result lies between two bytes, so it needs no further clamp; `Math.round`
 * (half up) is explicit because assigning a float to a `Uint8ClampedArray` would round half to
 * even and make 15.5 and 16.5 behave differently.
 *
 * `strength` is clamped to [0, 100] (non-finite counts as 0). Inputs are never mutated; a new
 * array is returned. Length mismatch throws `RangeError`.
 */
export const blendThroughCoverage = (
  source: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  coverage: Float32Array,
  strength0to100: number
): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(source);
  blendThroughCoverageInPlace(out, filtered, coverage, strength0to100);
  return out;
};

/**
 * `blendThroughCoverage` written over its own source: `target` holds the source bytes on entry and the
 * blend on return, and no array is allocated. Only for a caller that OWNS `target` (a private read-back
 * or copy that nothing else reads as the source afterwards); `filtered` must not share its memory.
 */
export const blendThroughCoverageInPlace = (
  target: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  coverage: Float32Array,
  strength0to100: number
): void => {
  if (target.length !== filtered.length || target.length !== coverage.length * 4) {
    throw new RangeError('blendThroughCoverage requires source, filtered and coverage of matching extent');
  }

  const strength = Number.isFinite(strength0to100) ? Math.min(100, Math.max(0, strength0to100)) : 0;
  const amount = strength / 100;
  if (amount === 0) return;

  for (let pixel = 0; pixel < coverage.length; pixel++) {
    const weight = coverage[pixel] * amount;
    if (!(weight > 0)) continue;
    const base = pixel * 4;
    for (let channel = 0; channel < 4; channel++) {
      const from = target[base + channel];
      target[base + channel] = Math.round(from + (filtered[base + channel] - from) * weight);
    }
  }
};

/**
 * `blendThroughCoverage` for a filter that CHANGES ALPHA (Blur): the same weight, `coverage *
 * strength / 100`, the same strength clamp, the same half-up rounding and the same errors, but
 * colour is blended in PREMULTIPLIED space and alpha straight.
 *
 * WHY A SECOND FUNCTION. Lerping straight colour is right only when `source` and `filtered` carry
 * the same alpha (Sharpen's unsharp mask keeps alpha, so there it is exact and its bytes are pinned).
 * Where alpha differs the straight lerp mixes in the colour of pixels that contribute little or
 * nothing: opaque red fading toward transparent black comes out dark red, and transparent black
 * spilling red comes out dim. Weighting each colour by its own alpha is what makes the result the
 * average of the two pixels' light.
 *
 * RULE (pinned by test; replay depends on it), per pixel with weight `w > 0`, in this order and with
 * these IEEE-exact operations only (add, subtract, multiply, one divide, `Math.round`):
 *
 *   alpha   = sa + (fa - sa) * w                  exact, NOT rounded yet
 *   a'      = Math.round(alpha)                   half up, as `blendThroughCoverage` rounds
 *   a' = 0  -> r' = g' = b' = 0                   a transparent pixel carries no colour
 *   else    -> c' = Math.round((sc*sa + (fc*fa - sc*sa) * w) / alpha)      for each of r, g, b
 *
 * The numerator is the premultiplied lerp scaled by 255, so no `/ 255` and `* 255` pair is needed,
 * and the divisor is the EXACT blended alpha rather than the rounded byte, which keeps the colour
 * independent of how the alpha happens to round. `c'` is a weighted mean of `sc` and `fc` (weights
 * `(1 - w) * sa` and `w * fa`), so it lies between them and needs no clamp. Between two opaque pixels
 * the rule is the straight lerp (the quarter-weight grid in the tests pins that), and at weight 1 it
 * returns the filtered pixel, except that a filtered pixel with alpha 0 loses its stored colour.
 *
 * Pixels with no weight are returned byte for byte, hidden colour of a transparent pixel included.
 * Inputs are never mutated; a new array is returned. Length mismatch throws `RangeError`.
 */
export const blendThroughCoveragePremultiplied = (
  source: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  coverage: Float32Array,
  strength0to100: number
): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(source);
  blendThroughCoveragePremultipliedInPlace(out, filtered, coverage, strength0to100);
  return out;
};

/**
 * `blendThroughCoveragePremultiplied` written over its own source, under the ownership rule of
 * `blendThroughCoverageInPlace`. Order matters: a pixel's source alpha is read before its alpha byte is
 * written, and each colour byte is read only by the step that overwrites it.
 */
export const blendThroughCoveragePremultipliedInPlace = (
  target: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  coverage: Float32Array,
  strength0to100: number
): void => {
  if (target.length !== filtered.length || target.length !== coverage.length * 4) {
    throw new RangeError('blendThroughCoveragePremultiplied requires source, filtered and coverage of matching extent');
  }

  const strength = Number.isFinite(strength0to100) ? Math.min(100, Math.max(0, strength0to100)) : 0;
  const amount = strength / 100;
  if (amount === 0) return;

  for (let pixel = 0; pixel < coverage.length; pixel++) {
    const weight = coverage[pixel] * amount;
    if (!(weight > 0)) continue;
    const base = pixel * 4;
    const sourceAlpha = target[base + 3];
    const filteredAlpha = filtered[base + 3];
    const alpha = sourceAlpha + (filteredAlpha - sourceAlpha) * weight;
    const alphaByte = Math.round(alpha);
    target[base + 3] = alphaByte;
    if (alphaByte === 0) {
      target[base] = 0;
      target[base + 1] = 0;
      target[base + 2] = 0;
      continue;
    }
    for (let channel = 0; channel < 3; channel++) {
      const from = target[base + channel] * sourceAlpha;
      const to = filtered[base + channel] * filteredAlpha;
      target[base + channel] = Math.round((from + (to - from) * weight) / alpha);
    }
  }
};

/** A rectangle of whole frame pixels. */
export type FocusRegion = { left: number; top: number; width: number; height: number };

/**
 * The smallest rectangle holding every pixel `coverage` touches (weight above 0), grown by `reach`
 * on each side and clamped to the frame, or `null` when it touches none. A kernel that reads `reach`
 * pixels either side of a pixel gives the same bytes at every touched pixel when run on this
 * rectangle as on the whole frame, so it is the region a focus filter has to read, filter and write.
 *
 * The scan walks the WHOLE coverage field: that is one pass over the frame's pixels per call, however
 * small the stroke.
 */
export const paddedCoverageBounds = (coverage: Float32Array, size: Size, reach: number): FocusRegion | null => {
  let left = size.width;
  let right = -1;
  let top = size.height;
  let bottom = -1;

  for (let y = 0; y < size.height; y++) {
    const rowStart = y * size.width;
    for (let x = 0; x < size.width; x++) {
      if (!(coverage[rowStart + x] > 0)) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;

  const paddedLeft = Math.max(0, left - reach);
  const paddedTop = Math.max(0, top - reach);
  return {
    left: paddedLeft,
    top: paddedTop,
    width: Math.min(size.width, right + reach + 1) - paddedLeft,
    height: Math.min(size.height, bottom + reach + 1) - paddedTop,
  };
};
