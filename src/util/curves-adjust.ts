import { bakeCurveLut, normalizeCurveKnots, type CurveKnot } from './pchip-curve.ts';

/**
 * `Image ▸ Adjustments ▸ Curves` for 8-bit RGBA pixels.
 *
 * Four monotone-cubic curves (see `pchip-curve.ts`): a composite RGB curve and one per colour
 * channel. Knots are in [0, 1] curve space, so the same data describes the adjustment at any bit
 * depth. The curves are baked into three 256-entry lookup tables and applied per pixel, alpha
 * untouched.
 *
 * Stored history args are replayed, so every entry point normalises untrusted knot data rather
 * than trusting it.
 */

export type CurvesAdjustment = Readonly<{
  rgb: ReadonlyArray<CurveKnot>;
  red: ReadonlyArray<CurveKnot>;
  green: ReadonlyArray<CurveKnot>;
  blue: ReadonlyArray<CurveKnot>;
}>;

export type CurvesChannel = keyof CurvesAdjustment;

export const CURVES_CHANNELS: readonly CurvesChannel[] = Object.freeze(['rgb', 'red', 'green', 'blue']);

/**
 * Most knots one curve may hold, end knots included: 14 points added between the two ends. Adobe
 * documents "up to 14" control points (`docs/TOOLS-TOO-HARD.md`, Curves). Whether Adobe's 14 counts
 * the two end points is not established here, so this reads it as 14 added points plus both ends.
 * Replayed history is held to the same bound so corrupt data cannot make the bake arbitrarily large.
 */
export const MAX_CURVE_KNOTS = 16;

const IDENTITY_KNOTS: ReadonlyArray<CurveKnot> = Object.freeze([
  Object.freeze([0, 0]) as CurveKnot,
  Object.freeze([1, 1]) as CurveKnot,
]);

export const IDENTITY_CURVES: CurvesAdjustment = Object.freeze({
  rgb: IDENTITY_KNOTS,
  red: IDENTITY_KNOTS,
  green: IDENTITY_KNOTS,
  blue: IDENTITY_KNOTS,
});

export type CurvesLuts = Readonly<{ red: Uint8ClampedArray; green: Uint8ClampedArray; blue: Uint8ClampedArray }>;

function isKnotArray(value: unknown): value is ReadonlyArray<CurveKnot> {
  return (
    Array.isArray(value) &&
    value.every(
      (knot) => Array.isArray(knot) && knot.length === 2 && typeof knot[0] === 'number' && typeof knot[1] === 'number'
    )
  );
}

/**
 * Thin a knot list to at most `max` entries by taking evenly spaced ones, always keeping the first
 * and the last. Dropping from one end instead would discard the (1, 1) end knot and flatten the
 * whole upper range of the curve.
 *
 * `max` must be an integer of at least 2 (both ends are kept). Anything else throws a `RangeError`
 * instead of misbehaving: a cap of 1 divides by zero (index `NaN`), a cap of 2.5 indexes past the end,
 * and a cap of 0, a negative or `NaN` quietly returned an empty list.
 */
export function limitKnots(knots: ReadonlyArray<CurveKnot>, max: number = MAX_CURVE_KNOTS): CurveKnot[] {
  if (!Number.isInteger(max) || max < 2)
    throw new RangeError(`limitKnots needs an integer cap of at least 2, got ${max}`);
  if (knots.length <= max) return knots.map((knot): CurveKnot => [knot[0], knot[1]]);
  const last = knots.length - 1;
  const kept: CurveKnot[] = [];
  for (let slot = 0; slot < max; slot++) {
    const knot = knots[Math.round((slot * last) / (max - 1))]!;
    kept.push([knot[0], knot[1]]);
  }
  return kept;
}

/**
 * Normalise one channel's knots. Not an array, or nothing usable, gives the identity curve. More
 * than `MAX_CURVE_KNOTS` points are thinned by `limitKnots`, keeping both ends.
 */
export function normalizeChannelKnots(knots: unknown): CurveKnot[] {
  if (!isKnotArray(knots)) return [...IDENTITY_KNOTS];
  return limitKnots(normalizeCurveKnots(knots));
}

export function normalizeCurvesAdjustment(value: unknown): CurvesAdjustment {
  const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return {
    rgb: normalizeChannelKnots(source.rgb),
    red: normalizeChannelKnots(source.red),
    green: normalizeChannelKnots(source.green),
    blue: normalizeChannelKnots(source.blue),
  };
}

function bakeChannel8(knots: ReadonlyArray<CurveKnot>): Float32Array {
  return bakeCurveLut(knots, 256);
}

/**
 * Bake the four curves into per-channel 8-bit tables. The composite RGB curve runs first and each
 * channel's own curve second. Adobe publishes no statement of the order. The one Photoshop-specific
 * source found says composite first (a community Q&A answer, not Adobe documentation), other
 * sources do not say, and one other editor runs channels first. So this order is an unverified
 * assumption, kept in this one function so a reference that shows otherwise changes one place.
 */
export function buildCurvesLuts(adjustment: CurvesAdjustment): CurvesLuts {
  const normalized = normalizeCurvesAdjustment(adjustment);
  const composite = bakeChannel8(normalized.rgb);
  const channels = [normalized.red, normalized.green, normalized.blue].map((knots) => bakeChannel8(knots));

  const luts = channels.map((own) => {
    const table = new Uint8ClampedArray(256);
    for (let value = 0; value < 256; value++) {
      const afterComposite = Math.min(255, Math.max(0, Math.round(composite[value]! * 255)));
      table[value] = Math.round(own[afterComposite]! * 255);
    }
    return table;
  });
  return { red: luts[0]!, green: luts[1]!, blue: luts[2]! };
}

export function isIdentityCurves(adjustment: CurvesAdjustment): boolean {
  const { red, green, blue } = buildCurvesLuts(adjustment);
  for (let value = 0; value < 256; value++) {
    if (red[value] !== value || green[value] !== value || blue[value] !== value) return false;
  }
  return true;
}

/**
 * Apply the tables in place, leaving alpha alone. With a selection mask each pixel moves toward its
 * adjusted value by its coverage, so a feathered or anti-aliased edge blends instead of stepping.
 */
export function applyCurvesLuts(data: Uint8ClampedArray, luts: CurvesLuts, selectionMask: Uint8Array | null): void {
  for (let pixel = 0, offset = 0; offset + 3 < data.length; pixel++, offset += 4) {
    const coverage = selectionMask ? selectionMask[pixel]! / 255 : 1;
    if (coverage === 0) continue;

    const red = data[offset]!;
    const green = data[offset + 1]!;
    const blue = data[offset + 2]!;
    const mappedRed = luts.red[red]!;
    const mappedGreen = luts.green[green]!;
    const mappedBlue = luts.blue[blue]!;
    if (coverage === 1) {
      data[offset] = mappedRed;
      data[offset + 1] = mappedGreen;
      data[offset + 2] = mappedBlue;
    } else {
      data[offset] = red + (mappedRed - red) * coverage;
      data[offset + 1] = green + (mappedGreen - green) * coverage;
      data[offset + 2] = blue + (mappedBlue - blue) * coverage;
    }
  }
}
