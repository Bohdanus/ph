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
  if (source.length !== filtered.length || source.length !== coverage.length * 4) {
    throw new RangeError('blendThroughCoverage requires source, filtered and coverage of matching extent');
  }

  const strength = Number.isFinite(strength0to100) ? Math.min(100, Math.max(0, strength0to100)) : 0;
  const amount = strength / 100;
  const out = new Uint8ClampedArray(source);
  if (amount === 0) return out;

  for (let pixel = 0; pixel < coverage.length; pixel++) {
    const weight = coverage[pixel] * amount;
    if (!(weight > 0)) continue;
    const base = pixel * 4;
    for (let channel = 0; channel < 4; channel++) {
      const from = source[base + channel];
      out[base + channel] = Math.round(from + (filtered[base + channel] - from) * weight);
    }
  }
  return out;
};
