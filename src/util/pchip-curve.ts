/**
 * Monotone tone curves for photo adjustments (Develop-graph spec §4 curves slice).
 *
 * Natural cubic splines overshoot between close, steep control points and invert tonal
 * gradients (solarisation). A Fritsch–Carlson monotone cubic Hermite spline (PCHIP) never
 * leaves the value range of the two knots that bracket a segment, so a curve whose knots
 * rise can never fall.
 *
 * This module is pure CPU math with no canvas or GPU dependency. It is a reference that
 * the canvas/ImageData host can use today and a WGSL/GLSL port can be tested against later.
 */

/** A control point in curve space: x is the input and y the output, both in [0, 1]. */
export type CurveKnot = readonly [x: number, y: number];

export type PchipCurve = Readonly<{
  xs: Float64Array;
  ys: Float64Array;
  /** Hermite tangent dy/dx at each knot after the Fritsch–Carlson monotonicity limiter. */
  slopes: Float64Array;
}>;

/** Exposure range encoded by a log shaper, in stops relative to scene 1.0. */
export type Log2Shaper = Readonly<{ minEv: number; maxEv: number }>;

export const DEFAULT_LOG2_SHAPER: Log2Shaper = Object.freeze({ minEv: -10, maxEv: 6 });
export const DEFAULT_CURVE_LUT_SIZE = 4096;

/** AP1 (ACEScg) luminance weights. They sum to 1, so neutral grey maps to itself. */
export const ACESCG_LUMINANCE_WEIGHTS: readonly [number, number, number] = Object.freeze([
  0.2722287168, 0.6740817658, 0.0536895174,
]) as readonly [number, number, number];

const KNOT_X_EPSILON = 1e-9;
/** Fritsch–Carlson limiter radius: alpha^2 + beta^2 must not exceed this squared. */
const FRITSCH_CARLSON_RADIUS = 3;
const LUMINANCE_EPSILON = 1e-12;
const LUT_TOO_SHORT_MESSAGE = 'A baked curve needs at least two entries';

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Sort by x, drop non-finite knots, clamp into [0, 1], let the later knot win on a
 * duplicate x, and add the (0, 0) and (1, 1) endpoints when missing (as Photoshop Curves
 * always has both). No knots at all yields the identity curve.
 */
export function normalizeCurveKnots(knots: ReadonlyArray<CurveKnot>): CurveKnot[] {
  const finite = knots
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y))
    .map(([x, y]): CurveKnot => [clamp01(x), clamp01(y)])
    // Array.prototype.sort is stable, so equal x keeps input order and "later wins" below.
    .sort((a, b) => a[0] - b[0]);

  const unique: CurveKnot[] = [];
  for (const knot of finite) {
    const previous = unique[unique.length - 1];
    if (previous !== undefined && knot[0] - previous[0] < KNOT_X_EPSILON) {
      unique[unique.length - 1] = [previous[0], knot[1]];
    } else {
      unique.push(knot);
    }
  }

  if (unique.length === 0 || unique[0]![0] > KNOT_X_EPSILON) unique.unshift([0, 0]);
  if (unique[unique.length - 1]![0] < 1 - KNOT_X_EPSILON) unique.push([1, 1]);
  return unique;
}

/**
 * Build the monotone Hermite tangents (Fritsch & Carlson 1980). Steps: secant slopes;
 * a zero tangent at any local extremum or flat segment; the mean of neighbouring secants
 * elsewhere; end tangents equal to the adjoining secant; then shrink (alpha, beta) onto the
 * radius-3 circle wherever it leaves it, which is a sufficient (not necessary) region for
 * a monotone segment once both tangents share the secant's sign.
 */
export function buildPchipCurve(knots: ReadonlyArray<CurveKnot>): PchipCurve {
  const normalized = normalizeCurveKnots(knots);
  const count = normalized.length;
  const xs = Float64Array.from(normalized, (knot) => knot[0]);
  const ys = Float64Array.from(normalized, (knot) => knot[1]);

  const secants = new Float64Array(count - 1);
  for (let i = 0; i < count - 1; i++) {
    secants[i] = (ys[i + 1]! - ys[i]!) / (xs[i + 1]! - xs[i]!);
  }

  const slopes = new Float64Array(count);
  slopes[0] = secants[0]!;
  slopes[count - 1] = secants[count - 2]!;
  for (let i = 1; i < count - 1; i++) {
    const left = secants[i - 1]!;
    const right = secants[i]!;
    slopes[i] = left * right <= 0 ? 0 : (left + right) / 2;
  }

  for (let i = 0; i < count - 1; i++) {
    const secant = secants[i]!;
    if (secant === 0) {
      slopes[i] = 0;
      slopes[i + 1] = 0;
      continue;
    }
    const alpha = slopes[i]! / secant;
    const beta = slopes[i + 1]! / secant;
    const radiusSquared = alpha * alpha + beta * beta;
    if (radiusSquared > FRITSCH_CARLSON_RADIUS * FRITSCH_CARLSON_RADIUS) {
      const tau = FRITSCH_CARLSON_RADIUS / Math.sqrt(radiusSquared);
      slopes[i] = tau * alpha * secant;
      slopes[i + 1] = tau * beta * secant;
    }
  }
  return { xs, ys, slopes };
}

/** Evaluate the curve at x. Outside [0, 1] the end knots hold (flat extension). */
export function evaluatePchip(curve: PchipCurve, x: number): number {
  const { xs, ys, slopes } = curve;
  const last = xs.length - 1;
  if (!(x > xs[0]!)) return ys[0]!;
  if (x >= xs[last]!) return ys[last]!;

  let low = 0;
  let high = last;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (xs[mid]! <= x) low = mid;
    else high = mid;
  }

  const width = xs[high]! - xs[low]!;
  const t = (x - xs[low]!) / width;
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * ys[low]! +
    (t3 - 2 * t2 + t) * width * slopes[low]! +
    (-2 * t3 + 3 * t2) * ys[high]! +
    (t3 - t2) * width * slopes[high]!
  );
}

/** Sample the curve at `size` evenly spaced inputs in [0, 1]; entry i is the curve at i/(size-1). */
export function bakeCurveLut(knots: ReadonlyArray<CurveKnot>, size: number = DEFAULT_CURVE_LUT_SIZE): Float32Array {
  if (!Number.isInteger(size) || size < 2) {
    throw new RangeError(`Curve LUT size must be an integer of at least 2, got ${size}`);
  }
  const curve = buildPchipCurve(knots);
  const lut = new Float32Array(size);
  const last = size - 1;
  for (let i = 0; i < size; i++) lut[i] = evaluatePchip(curve, i / last);
  return lut;
}

/**
 * Linear interpolation into a 1D LUT. t is clamped to [0, 1]; a non-finite t samples the first entry:
 * NaN and -Infinity, and also +Infinity, which does not clamp to the last entry.
 * A table with fewer than two entries has no segment to interpolate and is refused with a RangeError
 * (as bakeCurveLut and applyShaperCurve do) rather than reading past its ends and returning NaN.
 */
export function sampleLut1D(lut: Float32Array, t: number): number {
  if (lut.length < 2) {
    throw new RangeError(LUT_TOO_SHORT_MESSAGE);
  }
  const last = lut.length - 1;
  const position = clamp01(Number.isFinite(t) ? t : 0) * last;
  const index = Math.min(Math.floor(position), last - 1);
  const fraction = position - index;
  return lut[index]! * (1 - fraction) + lut[index + 1]! * fraction;
}

function shaperFloor(shaper: Log2Shaper): number {
  return 2 ** shaper.minEv;
}

/**
 * Map unbounded linear light to [0, 1] with a log2 shaper. The spec's plain log2 cannot
 * represent 0, so this is log2(linear + 2^minEv): it keeps 0 at 0, is exactly invertible,
 * and matches plain log2 to within a fraction of a percent above a few stops over the floor.
 */
export function encodeLog2Shaper(linear: number, shaper: Log2Shaper = DEFAULT_LOG2_SHAPER): number {
  const floor = shaperFloor(shaper);
  const range = shaper.maxEv - shaper.minEv;
  // +Infinity is an overflowed highlight and encodes to the top, as applyShaperCurve treats it.
  const value = Math.max(0, Number.isFinite(linear) ? linear : linear === Infinity ? Number.MAX_VALUE : 0);
  return clamp01((Math.log2(value + floor) - shaper.minEv) / range);
}

export function decodeLog2Shaper(t: number, shaper: Log2Shaper = DEFAULT_LOG2_SHAPER): number {
  const range = shaper.maxEv - shaper.minEv;
  return Math.max(0, 2 ** (shaper.minEv + clamp01(t) * range) - shaperFloor(shaper));
}

/**
 * Apply a curve baked in shaper space to one linear-light value. Negative input maps to 0.
 * Above the shaper ceiling (2^maxEv) the curve continues in log2 space along the slope of
 * its last baked segment, so super-whites are not clipped: an identity curve passes them
 * through and a highlight roll-off keeps compressing. A steep top segment therefore grows
 * fast above the ceiling (slope 5 sends 1000 to about 6e7); that is the curve's own slope.
 */
export function applyShaperCurve(lut: Float32Array, linear: number, shaper: Log2Shaper = DEFAULT_LOG2_SHAPER): number {
  if (lut.length < 2) {
    throw new RangeError(LUT_TOO_SHORT_MESSAGE);
  }
  const range = shaper.maxEv - shaper.minEv;
  const value = Math.max(0, Number.isFinite(linear) ? linear : linear === Infinity ? Number.MAX_VALUE : 0);
  const t = (Math.log2(value + shaperFloor(shaper)) - shaper.minEv) / range;
  const last = lut.length - 1;
  // Decoded without clamping the curve output, so a hand-built table whose top entry exceeds 1 still
  // meets its extension at the ceiling without a jump.
  const curved = t > 1 ? lut[last]! + (t - 1) * Math.max(0, (lut[last]! - lut[last - 1]!) * last) : sampleLut1D(lut, t);
  return Math.max(0, 2 ** (shaper.minEv + curved * range) - shaperFloor(shaper));
}

/** Film-like mode: curve the luminance and scale RGB by the ratio, which keeps hue. */
export function applyLuminanceRatioCurve(
  rgb: readonly [number, number, number],
  lut: Float32Array,
  shaper: Log2Shaper = DEFAULT_LOG2_SHAPER,
  weights: readonly [number, number, number] = ACESCG_LUMINANCE_WEIGHTS
): [number, number, number] {
  const luminance = weights[0] * rgb[0] + weights[1] * rgb[1] + weights[2] * rgb[2];
  if (!(luminance > LUMINANCE_EPSILON)) return [rgb[0], rgb[1], rgb[2]];
  const scale = applyShaperCurve(lut, luminance, shaper) / luminance;
  return [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale];
}

/** Per-channel mode: each channel gets its own curve, which can shift hue. */
export function applyRgbIndependentCurves(
  rgb: readonly [number, number, number],
  luts: readonly [Float32Array, Float32Array, Float32Array],
  shaper: Log2Shaper = DEFAULT_LOG2_SHAPER
): [number, number, number] {
  return [
    applyShaperCurve(luts[0], rgb[0], shaper),
    applyShaperCurve(luts[1], rgb[1], shaper),
    applyShaperCurve(luts[2], rgb[2], shaper),
  ];
}
