/**
 * Cube root, square root, arctangent, cosine, logarithm and exponential built from `+ - * /`,
 * comparisons and exact power-of-two scaling only (PEWORK-272).
 *
 * Why this exists: ECMAScript lets an engine approximate `Math.cbrt`, `atan2`, `cos`, `exp`, `hypot`
 * and `**`, and engines differ in the last bit. A filter that decides stored pixels must give the same
 * bytes when the document is reopened, so it cannot call them (see the header of
 * `filter-registry.ts`). ECMAScript does require each `+ - * /` on numbers to be one correctly rounded
 * IEEE double operation, with no fused multiply-add and no re-association, so a fixed sequence of them
 * is reproducible. Every function here is such a fixed sequence. `Math.floor`, `Math.round`, `Math.abs`,
 * `Math.min` and `Math.max` are exact and are not used where a rounded result matters.
 *
 * Each function documents its domain and its measured error. Changing any arithmetic here changes
 * stored pixels and therefore needs a new `algo` for every filter that uses it; the digest in
 * `deterministic-math.test.ts` fails when that happens.
 */

/** pi, pi / 2 and pi / 4 as the nearest doubles. Written out so no `Math.PI` is involved. */
export const DET_PI = 3.141592653589793;
export const DET_HALF_PI = 1.5707963267948966;
const QUARTER_PI = 0.7853981633974483;

/** ln 2 split so that `k * LN2_HI` is exact for the small integers used here (fdlibm values). */
const LN2_HI = 6.9314718036912381649e-1;
const LN2_LO = 1.90821492927058770002e-10;
const INV_LN2 = 1.4426950408889634;

/**
 * Cube root for any double. Relative error at most 4e-16 over the whole double range (measured 3.2e-16). Not correctly rounded: it differs from `Math.cbrt` in the last bit for about a quarter of inputs.
 * Sign is preserved, including -0. NaN, +-0 and +-Infinity come back unchanged.
 */
export function detCbrt(x: number): number {
  if (x !== x || x === 0 || x === Infinity || x === -Infinity) return x;
  const negative = x < 0;
  let v = negative ? -x : x;
  // Scale into [1, 8) by exact factors of 8; the cube root of 8 is 2, so the scale is a power of two.
  let scale = 1;
  while (v >= 8) {
    v *= 0.125;
    scale *= 2;
  }
  while (v < 1) {
    v *= 8;
    scale *= 0.5;
  }
  // Quadratic through (1, 1), (3.375, 1.5), (8, 2): within 2.4 % on [1, 8), then four Newton steps.
  const a = 0.5 / 2.375;
  const b = 0.5 / 4.625;
  const c = (b - a) / 7;
  let y = 1 + a * (v - 1) + c * (v - 1) * (v - 3.375);
  y = (2 * y + v / (y * y)) / 3;
  y = (2 * y + v / (y * y)) / 3;
  y = (2 * y + v / (y * y)) / 3;
  y = (2 * y + v / (y * y)) / 3;
  const r = y * scale;
  return negative ? -r : r;
}

/**
 * Square root of a non-negative double. Relative error at most 3e-16 (measured 2.2e-16); not correctly rounded, so it differs from `Math.sqrt` in the last bit for about a quarter of inputs. NaN and negatives give NaN;
 * +0, -0 and +Infinity come back unchanged. `Math.sqrt` is correctly rounded by IEEE, but the
 * registry's source scan bans it by name, so the filter modules use this.
 */
export function detSqrt(x: number): number {
  if (x !== x || x < 0) return NaN;
  if (x === 0 || x === Infinity) return x;
  let v = x;
  let scale = 1;
  // Scale into [1, 4) by exact factors of 4; the square root of 4 is 2.
  while (v >= 4) {
    v *= 0.25;
    scale *= 2;
  }
  while (v < 1) {
    v *= 4;
    scale *= 0.5;
  }
  let y = 1 + (v - 1) / 3; // chord of sqrt on [1, 4], within 12 %
  y = 0.5 * (y + v / y);
  y = 0.5 * (y + v / y);
  y = 0.5 * (y + v / y);
  y = 0.5 * (y + v / y);
  y = 0.5 * (y + v / y);
  return y * scale;
}

/**
 * `sqrt(a * a + b * b)`. Overflows to Infinity above about 1e154 and loses accuracy below about 1e-154
 * (zero below 1.5e-162); the 8-bit and float32 callers stay between 1e-6 and 1e3.
 */
export function detHypot(a: number, b: number): number {
  if (a === Infinity || a === -Infinity || b === Infinity || b === -Infinity) return Infinity;
  return detSqrt(a * a + b * b);
}

/** arctan(u) for |u| <= tan(pi / 8): u * sum of (-1)^k u^(2k) / (2k + 1), k = 0..20, by Horner's rule. */
function atanSmall(u: number): number {
  const u2 = u * u;
  let p = 0;
  for (let k = 20; k >= 0; k--) p = ((k & 1) === 1 ? -1 : 1) / (2 * k + 1) + u2 * p;
  return u * p;
}

/**
 * Two-argument arctangent, specified as `Math.atan2` is at zeros, axes and infinities. Absolute error at
 * most 1e-15 radians for finite arguments (measured 9e-16, on the x < 0 branch). Result in [-pi, pi].
 */
export function detAtan2(y: number, x: number): number {
  if (x !== x || y !== y) return NaN;
  const yNegative = y < 0 || (y === 0 && 1 / y < 0);
  const xNegative = x < 0 || (x === 0 && 1 / x < 0);
  const ay = yNegative ? -y : y;
  const ax = xNegative ? -x : x;
  let theta: number;
  if (ay === Infinity && ax === Infinity) theta = QUARTER_PI;
  else if (ax === Infinity) theta = 0;
  else if (ay === Infinity) theta = DET_HALF_PI;
  else if (ay === 0) theta = 0;
  else if (ax === 0) theta = DET_HALF_PI;
  else {
    const swap = ay > ax;
    const t = swap ? ax / ay : ay / ax; // in (0, 1]
    let a: number;
    if (t > 0.41421356237309503) a = QUARTER_PI + atanSmall((t - 1) / (t + 1));
    else a = atanSmall(t);
    theta = swap ? DET_HALF_PI - a : a;
  }
  if (xNegative) theta = DET_PI - theta;
  return yNegative ? -theta : theta;
}

/**
 * Cosine on [-pi, pi]; NaN outside it. Absolute error at most 4e-16 (measured). The hue window of the
 * fringe filter only needs [0, pi).
 */
export function detCos(t: number): number {
  if (t !== t) return NaN;
  let a = t < 0 ? -t : t;
  if (a > DET_PI) return NaN;
  let sign = 1;
  if (a > DET_HALF_PI) {
    a = DET_PI - a;
    sign = -1;
  }
  const a2 = a * a;
  let p = 1;
  for (let k = 10; k >= 1; k--) p = 1 - (a2 * p) / ((2 * k - 1) * (2 * k));
  return sign * p;
}

/**
 * Natural logarithm of a positive double. NaN for negatives and NaN, -Infinity for 0, +Infinity for
 * +Infinity. Error at most 2e-15 relative to max(1, |ln x|) (measured).
 */
export function detLn(x: number): number {
  if (x !== x || x < 0) return NaN;
  if (x === 0) return -Infinity;
  if (x === Infinity) return Infinity;
  let m = x;
  let e = 0;
  while (m >= 1.4142135623730951) {
    m *= 0.5;
    e++;
  }
  while (m < 0.7071067811865476) {
    m *= 2;
    e--;
  }
  const s = (m - 1) / (m + 1); // |s| <= 0.1716
  const s2 = s * s;
  let p = 1 / 27;
  p = 1 / 25 + s2 * p;
  p = 1 / 23 + s2 * p;
  p = 1 / 21 + s2 * p;
  p = 1 / 19 + s2 * p;
  p = 1 / 17 + s2 * p;
  p = 1 / 15 + s2 * p;
  p = 1 / 13 + s2 * p;
  p = 1 / 11 + s2 * p;
  p = 1 / 9 + s2 * p;
  p = 1 / 7 + s2 * p;
  p = 1 / 5 + s2 * p;
  p = 1 / 3 + s2 * p;
  p = 1 + s2 * p;
  return e * LN2_HI + (2 * s * p + e * LN2_LO);
}

/** 2^-k for k = 0..1100, built by exact halving (subnormals included, rounded deterministically). */
const POW2_NEG: Float64Array = (() => {
  const table = new Float64Array(1101);
  let v = 1;
  for (let k = 0; k < table.length; k++) {
    table[k] = v;
    v *= 0.5;
  }
  return table;
})();

/**
 * e^x for x <= 0. NaN for x > 0 and for NaN; 0 once the result rounds to zero (below about -745.133).
 * Relative error at most 2e-15 (measured).
 */
export function detExpNeg(x: number): number {
  if (x !== x || x > 0) return NaN;
  if (x < -745.2) return 0;
  const k = Math.round(x * INV_LN2); // exact rounding, |k| <= 1075
  const r = x - k * LN2_HI - k * LN2_LO; // |r| <= 0.347
  let p = 1;
  for (let n = 14; n >= 1; n--) p = 1 + (r * p) / n;
  // 2^k with k <= 0, as a table of exact halvings; for k = 0 the table gives 1. 2^-1075 is not a double,
  // so the last step is taken as p / 2 (exact) times 2^-1074: one rounding, into the subnormal grid.
  if (k < -1074) return p * 0.5 * POW2_NEG[1074];
  return p * POW2_NEG[-k];
}

/** The sRGB transfer curve's decode, c in [0, 1] to linear light, with no `pow`. NaN and c <= 0 give 0; c >= 1 gives 1. */
export function srgbToLinearDet(c: number): number {
  if (!(c > 0)) return 0;
  if (c >= 1) return 1;
  if (c <= 0.04045) return c / 12.92;
  return detExpNeg(2.4 * detLn((c + 0.055) / 1.055));
}

const DECODE_8: Float64Array = (() => {
  const table = new Float64Array(256);
  for (let i = 0; i < 256; i++) table[i] = srgbToLinearDet(i / 255);
  return table;
})();

/** Linear light for an sRGB byte, from a table built once at load. */
export function srgbDecode8(byte: number): number {
  return DECODE_8[byte] ?? NaN; // NaN, not undefined, for anything that is not a byte
}

/**
 * `SRGB_ENCODE_THRESHOLDS[j]` is the linear value at which the sRGB byte becomes j + 1: the decode of
 * (j + 0.5) / 255. A linear value `c` encodes to the number of thresholds with `c >= threshold`.
 */
export const SRGB_ENCODE_THRESHOLDS: readonly number[] = (() => {
  const out: number[] = [];
  for (let j = 0; j < 255; j++) out.push(srgbToLinearDet((j + 0.5) / 255));
  return Object.freeze(out);
})();

/**
 * Linear light to the nearest sRGB byte by binary search over the thresholds. NaN and values at or below
 * zero give 0, values at or above 1 give 255. Equal to a threshold rounds up.
 */
export function linearToSrgb8(c: number): number {
  if (!(c > 0)) return 0;
  let lo = 0;
  let hi = 255;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (c >= SRGB_ENCODE_THRESHOLDS[mid]) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
