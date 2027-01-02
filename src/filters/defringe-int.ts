/**
 * Reduce Color Fringing, algo 1: the integer / fixed-point reference (PEWORK-1038, slice DF-2).
 *
 * ADR 0011 D9 makes the GPU the product path for this filter and defines algo 1 as an integer design, so
 * a WebGL2 shader (GLSL ES 3.00, `highp int` = 32-bit two's complement) can produce the same bytes. This
 * module is that design written in JavaScript: the BYTE ORACLE the shader is tested against and the
 * replay reference in tests. It is not a product CPU path (ADR 0011 3.1). The float `util/defringe.ts`
 * stays the QUALITY oracle: `defringe-int.test.ts` holds this module within the tolerance that
 * `util/__tests__/defringe-quality.test.ts` pins. The plan and the remaining slices are in
 * `docs/implementation/ph-defringe-filter.md`.
 *
 * Same contract as `reduce-color-fringing.ts`: the same `ReduceColorFringingParams` and range checks, the
 * same halo (`fringeHalo`), straight-alpha RGBA8 in, a NEW `Uint8ClampedArray` out, the input never
 * modified, every alpha byte kept, a pixel whose gate is 0 (or whose neighbours all carry integer weight 0)
 * copied byte for byte, `clamp` the only edge mode. The method is the float one (gates, then chroma
 * replacement at fixed lightness from clean neighbours; see the header of `util/defringe.ts`), with every
 * stage replaced by integer arithmetic:
 *
 * | stage                | representation                                                   | largest intermediate (bound)               |
 * | -------------------- | ---------------------------------------------------------------- | ------------------------------------------ |
 * | sRGB decode          | `DECODE_Q20[byte]`; gate planes Q16 = (Q20 + 8) >> 4             | table <= 2^20                              |
 * | luminance            | Q14 weights, one rounding                                        | 16384 * 65536 = 2^30                       |
 * | 7x7 max / min        | exact integer max / min, clamped edges                           | 65536                                      |
 * | Sobel per channel    | sum of +-1, +-2 taps; `(abs + 8) >> 4` to Q12                    | 4 * 65536 = 2^18, squares 2 * 2^28 = 2^29  |
 * | gradient magnitude   | `isqrt(gx^2 + gy^2)`: 8 * Sobel / 8, so Q15 of the float value   | operand < 2^29, result <= 23171            |
 * | smoothstep           | t = round((x - e0) * 4096 / (e1 - e0)), s = t^2 (3 - 2t) in Q12  | t: < 2^28; s: split t^2, < 2^26            |
 * | linear -> LMS        | `dot3Q16` of Q20 linear, Q16 weights (rows sum 65536): LMS Q20   | hi 65536 * 4097 < 2^28, lo < 2^24          |
 * | cube root            | 898-entry LUT over [1/8, 1], Q20 in, Q16 out, power-of-8 scale   | v << 3 <= 2^20, diff * 1023 < 2^18         |
 * | LMS' -> Oklab        | `dot3Q16`, Q16 weights (a, b rows sum to 0)                      | hi 318320 * 256 < 2^27                     |
 * | chroma               | `isqrt(a^2 + b^2)`, Q16                                          | operand < 2 * 2^30 (needs abs(a, b) < 2^15) |
 * | hue window           | d = round(dot((a,b), unit centre Q12) / C) Q12, `HUE_*[d]` LUTs  | dot < 2 * 2^15 * 2^12 = 2^28               |
 * | gate product         | Q12 * Q12 >> 12, four factors                                    | 2^24                                       |
 * | neighbour weight     | clean^2 * alpha * spatial * range, Q14                           | 2^28 (spatial * range)                     |
 * | weighted sums        | `(w * a + 256) >> 9` per term, w <= 16320                        | term 2^29, sums < 2^26, sumW < 2^20        |
 * | average              | long division in two steps, round half away from zero            | r * 512 + W < 2^30                         |
 * | mix                  | a + (((avg - a) * G + 2048) >> 12)                               | 2^17 * 2^12 = 2^29                         |
 * | Oklab -> LMS         | `dot3Q16`; result in [-18426, 93274]                             | hi < 156039 * 257 < 2^26                   |
 * | cube                 | `mulQ16(mulQ16(x, x), x)`, exact split multiply                  | x^2 <= 132753; hi 132753 * 365 < 2^26      |
 * | LMS -> linear        | `dot3Q16`, Q16 weights, rows summing to 65536; [-248516, 452484] | hi 179216067 < 2^28                        |
 * | sRGB encode          | count of integer thresholds `ENCODE_Q16` <= c, binary search     | 65536                                      |
 *
 * Each bound is derived in the comment at its stage and asserted in `__tests__/defringe-int.test.ts`
 * (exhaustively over the 8-bit domain for the table stages, with extreme inputs and a BigInt reference
 * for the arithmetic stages). No `Math` transcendental and no float reaches a pixel: the tables are
 * built once at load from `deterministic-math.ts` (`+ - * /` only) and rounded with `Math.round` /
 * `Math.ceil`, which are exact, and their sha256 is pinned by the test, so a change to any table is a
 * failing test and, once registered, a new `algo`.
 *
 * ONE DELIBERATE DEVIATION from the float version (see `propagateChromaQ16()`): an isolated gated pixel
 * whose every neighbour carries integer weight 0 (all at least 0.912 L away, or themselves almost fully
 * gated) is left alone, where the float version, whose weights there are small but above its 1e-9 floor,
 * moves it. The difference has no small bound: 255 levels on an adversarial 4 px cell mosaic. It is outside
 * the quality contract and pinned in `__tests__/defringe-int-deviation-worst-case.test.ts`. Near-black pixels (every channel below about 10), whose Oklab hue is
 * barely defined, can also differ by a few levels.
 *
 * ROUNDING. `>>` on a negative value is an arithmetic (flooring) shift in JavaScript and in GLSL ES 3.00
 * (the sign is extended), so `(x + half) >> s` rounds half up for either sign. Integer division is used
 * only on non-negative operands, where JavaScript's `Math.floor(n / d)` (exact for n, d < 2^31: the
 * quotient's distance to the next integer is at least 1/d, far above half an ulp) and GLSL's `/`
 * agree; a signed quotient is taken on the magnitude and given its sign back, so it rounds half away
 * from zero.
 */

import {
  DET_PI,
  detAtan2,
  detCbrt,
  detCos,
  detExpNeg,
  detSqrt,
  SRGB_ENCODE_THRESHOLDS,
  srgbDecode8,
} from './deterministic-math.ts';
import {
  FRINGE_MAX_AMOUNT,
  FRINGE_MAX_REACH,
  FRINGE_MAX_WIDTH,
  FRINGE_MIN_REACH,
  type FringeImage,
  type ReduceColorFringingParams,
} from './reduce-color-fringing.ts';

/** 1.0 in the gate planes' linear light, the cube root, Oklab and the output linear light. */
export const Q16_ONE = 65536;
/** 1.0 in the gate planes (every smoothstep, the hue windows and the final gate G). */
export const Q12_ONE = 4096;

/** Constant tables and pairs are frozen: algo 1 reads them, so no importer may change them. */
type Row3 = readonly [number, number, number];
const freezeMatrix = (rows: [number, number, number][]): readonly Row3[] =>
  Object.freeze(rows.map((row) => Object.freeze(row) as Row3));
const freezePair = (pair: [number, number]): readonly [number, number] => Object.freeze(pair);

// ---------------------------------------------------------------------------------------------------------
// Exact fixed-point products.
// ---------------------------------------------------------------------------------------------------------

/**
 * round(sum(c[k] * v[k]) / 2^16), rounding half up, computed EXACTLY in 32-bit integers by splitting each
 * `v` into a high part `v >> 8` and a low byte `v & 255`: sum(c v) = 256 * hi + lo, so
 * floor((256 hi + lo + 2^15) / 2^16) = (hi + ((lo + 2^15) >> 8)) >> 8, both shifts flooring.
 * Bounds: |hi| <= sum|c| * (|v| / 256 + 1) and |lo + 2^15| <= 255 sum|c| + 2^15 must stay below 2^31;
 * every call site states its own.
 */
export const dot3Q16 = (c0: number, c1: number, c2: number, v0: number, v1: number, v2: number): number => {
  const hi = c0 * (v0 >> 8) + c1 * (v1 >> 8) + c2 * (v2 >> 8);
  const lo = c0 * (v0 & 255) + c1 * (v1 & 255) + c2 * (v2 & 255);
  return (hi + ((lo + 32768) >> 8)) >> 8;
};

/**
 * round(a * b / 2^16), exact, by the same split. Valid for |a| < 2^21 and |b| < 2^18: then
 * |a * (b >> 8)| < 2^21 * 2^10 = 2^31 and |a * (b & 255) + 2^15| < 2^29 + 2^15.
 */
export const mulQ16 = (a: number, b: number): number => {
  const hi = a * (b >> 8);
  const lo = a * (b & 255);
  return (hi + ((lo + 32768) >> 8)) >> 8;
};

/** Q12 product, rounding half up. Both operands in [0, 4096] here, so the product is at most 2^24. */
const mulQ12 = (a: number, b: number): number => (a * b + 2048) >> 12;

/** floor(n / d) for 0 <= n < 2^31, 0 < d < 2^31: exact (see ROUNDING in the header); GLSL `/` on ints. */
const udiv = (n: number, d: number): number => Math.floor(n / d);

/**
 * floor(sqrt(n)) for 0 <= n < 2^31, by the bit-by-bit method: 16 fixed rounds, adds, compares and shifts
 * only. `bit` starts at 2^30 and falls by 4 each round while `res` at most halves and gains `bit`, so
 * `res + bit` peaks at 2^30 + 2^28 in the second round: below 2^31 for every n < 2^31.
 */
export const isqrt = (n: number): number => {
  let rem = n;
  let res = 0;
  let bit = 1 << 30;
  for (let round = 0; round < 16; round++) {
    if (rem >= res + bit) {
      rem -= res + bit;
      res = (res >> 1) + bit;
    } else {
      res >>= 1;
    }
    bit >>= 2;
  }
  return res;
};

/**
 * smoothstep(e0, e1, x) in Q12 for integers e0 < e1 in the same unit as x. t = round((x - e0) * 4096 /
 * (e1 - e0)) (non-negative operands; the largest span used is 62259 - 29491 = 32768, so the numerator is
 * below 32768 * 4097 < 2^28). Then s = round(t^2 (12288 - 2t) / 2^24), the polynomial at t rounded
 * ONCE, so s is monotone in x: t^2 = 4096 h + l (h <= 4096, l < 4096) and k = 12288 - 2t <= 12288 give
 * h k < 2^26 and l k + 2^23 < 2^26, and s = (h k + ((l k + 2^23) >> 12)) >> 12 exactly.
 */
export const smoothstepQ12 = (e0: number, e1: number, x: number): number => {
  if (x <= e0) return 0;
  if (x >= e1) return Q12_ONE;
  const span = e1 - e0;
  const t = udiv((x - e0) * Q12_ONE + (span >> 1), span);
  const square = t * t;
  const k = 3 * Q12_ONE - 2 * t;
  return ((square >> 12) * k + (((square & 4095) * k + 8388608) >> 12)) >> 12;
};

// ---------------------------------------------------------------------------------------------------------
// Tables (built once at load from deterministic-math; sha256 pinned by the test).
// ---------------------------------------------------------------------------------------------------------

/** 1.0 in the decoded linear light that feeds the Oklab transform (4 more bits than the gate planes). */
export const Q20_ONE = 1048576;

/**
 * Linear light of an sRGB byte in Q20: round(decode(byte) * 2^20). Monotone, 0 at 0 and 2^20 at 255. The
 * Oklab transform reads it directly (Q20 keeps the cube root of dark and saturated colours accurate); the
 * gate planes take `linearQ16(byte)` = (DECODE_Q20[byte] + 8) >> 4.
 */
const DECODE_Q20: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let v = 0; v < 256; v++) table[v] = Math.round(srgbDecode8(v) * Q20_ONE);
  return table;
})();

/** The gate planes' Q16 linear light of a byte: the Q20 decode rounded to Q16 (half up). */
export const linearQ16 = (byte: number): number => (DECODE_Q20[byte] + 8) >> 4;

/**
 * `ENCODE_Q16[j]` is the smallest Q16 integer at or above the float threshold where byte j + 1 begins:
 * ceil(decode((j + 0.5) / 255) * 65536). An integer c encodes to the number of thresholds with c >= them,
 * which is the float rule `c >= threshold` restated on integers.
 */
const ENCODE_Q16: Int32Array = (() => {
  const table = new Int32Array(255);
  for (let j = 0; j < 255; j++) table[j] = Math.ceil(SRGB_ENCODE_THRESHOLDS[j] * Q16_ONE);
  return table;
})();

/** Q16 linear (any integer) to an sRGB byte: <= 0 gives 0, >= ENCODE_Q16[254] gives 255; 8 halvings. */
export const encodeQ16 = (c: number): number => {
  let lo = 0;
  let hi = 255;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (c >= ENCODE_Q16[mid]) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/**
 * Cube-root table over [1/8, 1] in 896 steps: entry k is round(cbrt((2^17 + 1024 k) / 2^20) * 65536),
 * k = 0..897 (the last is past 1.0 so interpolation at exactly 2^20 reads a defined neighbour). Values
 * 32768..65552 (fits a 32-bit integer texture, not a 16-bit one).
 */
const CBRT_BASE = 131072;
const CBRT_STEP_SHIFT = 10;
const CBRT_Q16: Int32Array = (() => {
  const table = new Int32Array(898);
  for (let k = 0; k < table.length; k++)
    table[k] = Math.round(detCbrt((CBRT_BASE + (k << CBRT_STEP_SHIFT)) / Q20_ONE) * Q16_ONE);
  return table;
})();

/**
 * Cube root in Q16 of x in Q20, x in [0, 2^20]. x is scaled into [2^17, 2^20] by exact factors of 8 (shift
 * left 3, at most 6 times: x >= 1, and x < 2^17 before each shift so x << 3 < 2^20); the cube root of 8 is
 * 2, so the result is the table value shifted right by the same count, rounded half up. Interpolation
 * between neighbours 1024 apart: (diff * frac + 512) >> 10 with diff <= 171 and frac <= 1023 (< 2^18).
 * Error against `Math.cbrt`, measured over every x in 0..2^20: below 1 unit of Q16 (0.994; asserted).
 */
export const cbrtQ16 = (x: number): number => {
  if (x <= 0) return 0;
  let v = x;
  let shift = 0;
  while (v < CBRT_BASE) {
    v <<= 3;
    shift++;
  }
  const offset = v - CBRT_BASE;
  const k = offset >> CBRT_STEP_SHIFT;
  const frac = offset & ((1 << CBRT_STEP_SHIFT) - 1);
  const y = CBRT_Q16[k] + (((CBRT_Q16[k + 1] - CBRT_Q16[k]) * frac + 512) >> CBRT_STEP_SHIFT);
  return shift === 0 ? y : (y + (1 << (shift - 1))) >> shift;
};

// Purple and green lobes: the float filter's centres and half-widths, in degrees of Oklab hue.
export const HUE_PURPLE_CENTRE = 328;
export const HUE_PURPLE_HALF_WIDTH = 38;
export const HUE_GREEN_CENTRE = 148;
export const HUE_GREEN_HALF_WIDTH = 35;

/**
 * Unit vectors of the lobe centres in Q12, (cos h, sin h) * 4096 rounded: 328 deg -> (3473.6, -2170.5),
 * 148 deg -> (-3473.6, 2170.5). Literals; the test checks them against `Math.cos` / `Math.sin`.
 */
export const HUE_PURPLE_UNIT = freezePair([3474, -2171]);
export const HUE_GREEN_UNIT = freezePair([-3474, 2171]);

/**
 * The raised-cosine hue window of the float filter, as a function of d = cos(hue - centre) in Q12 instead
 * of the angle: entry d (0..4096) is round(4096 * 0.5 * (1 + cos(pi * delta / half))) with
 * delta = acos(d / 4096) in degrees, and 0 at delta >= half. acos is atan2(sqrt(1 - d^2), d). Negative d
 * (more than 90 degrees away) is outside both windows and never indexes the table.
 */
const hueWindowTable = (halfWidth: number): Int32Array => {
  const table = new Int32Array(Q12_ONE + 1);
  for (let d = 0; d <= Q12_ONE; d++) {
    const c = d / Q12_ONE;
    const delta = (detAtan2(detSqrt(1 - c * c), c) * 180) / DET_PI;
    table[d] = delta >= halfWidth ? 0 : Math.round(2048 * (1 + detCos((DET_PI * delta) / halfWidth)));
  }
  return table;
};
const HUE_PURPLE_Q12: Int32Array = hueWindowTable(HUE_PURPLE_HALF_WIDTH);
const HUE_GREEN_Q12: Int32Array = hueWindowTable(HUE_GREEN_HALF_WIDTH);

/** Spatial Gaussian of the propagation window, sigma 2.5, by squared distance 0..128 (reach <= 8), Q14. */
const SPATIAL_Q14: Int32Array = (() => {
  const table = new Int32Array(2 * FRINGE_MAX_REACH * FRINGE_MAX_REACH + 1);
  for (let d2 = 0; d2 < table.length; d2++) table[d2] = Math.round(16384 * detExpNeg(-d2 / (2 * 2.5 * 2.5)));
  return table;
})();

/**
 * Lightness-range Gaussian, sigma 0.2, by |dL| in Q10 (index = (|dL in Q16| + 32) >> 6, clamped to 1024),
 * Q14. exp(-dL^2 / 0.08) is below half a Q14 unit from |dL| = 0.912 on, so the tail is 0.
 */
const RANGE_Q14: Int32Array = (() => {
  const table = new Int32Array(1025);
  for (let k = 0; k < table.length; k++) {
    const dL = k / 1024;
    table[k] = Math.round(16384 * detExpNeg(-(dL * dL) / (2 * 0.2 * 0.2)));
  }
  return table;
})();

/**
 * The live tables stay private: the algorithm reads them, so a caller that wrote into an exported one would
 * change algo 1 for the rest of the session. These return fresh copies (for the tests, and for the shader
 * slice to upload), as `gaussianWeights()` does.
 */
export const decodeQ20Table = (): Int32Array => DECODE_Q20.slice();
export const encodeQ16Table = (): Int32Array => ENCODE_Q16.slice();
export const cbrtQ16Table = (): Int32Array => CBRT_Q16.slice();
export const huePurpleQ12Table = (): Int32Array => HUE_PURPLE_Q12.slice();
export const hueGreenQ12Table = (): Int32Array => HUE_GREEN_Q12.slice();
export const spatialQ14Table = (): Int32Array => SPATIAL_Q14.slice();
export const rangeQ14Table = (): Int32Array => RANGE_Q14.slice();

// ---------------------------------------------------------------------------------------------------------
// Colour transforms (Oklab, Ottosson's published matrices in Q16; rows that sum to 1 or 0 keep that sum).
// Each entry is round(coefficient * 65536); where a row's rounded sum missed its exact sum, the entry whose
// rounding residual was furthest in the needed direction was moved by 1.
// ---------------------------------------------------------------------------------------------------------

/** Linear sRGB -> LMS. Rows sum to 65536, all entries positive, so LMS <= 2^20 for Q20 linear <= 2^20. */
export const M_LMS = freezeMatrix([
  [27015, 35149, 3372],
  [13887, 44610, 7039],
  [5787, 18463, 41286],
]);
/** Cube-rooted LMS -> Oklab L, a, b. Row L sums to 65536, rows a and b to 0 (a grey has a = b = 0). */
export const M_LAB = freezeMatrix([
  [13792, 52011, -267],
  [129630, -159160, 29530],
  [1698, 51300, -52998],
]);
/** Oklab -> cube-rooted LMS. The L column is exactly 65536. */
export const M_LAB_INV = freezeMatrix([
  [65536, 25974, 14143],
  [65536, -6918, -4185],
  [65536, -5864, -84639],
]);
/** LMS -> linear sRGB. Rows sum to 65536. */
export const M_LMS_INV = freezeMatrix([
  [267173, -216774, 15137],
  [-83128, 171033, -22369],
  [-275, -46099, 111910],
]);

/**
 * The range of Oklab a and b (Q16) over all 16,777,216 8-bit sRGB colours, measured exhaustively with
 * `linearToOklabQ16` and re-checked by the test on the cube's surface and an interior grid. Both are
 * inside +-2^15, which `isqrt(a^2 + b^2)` (operand < 2^31) and the inverse transform's bounds rely on.
 */
export const OKLAB_A_RANGE_Q16 = freezePair([-15327, 18103]);
export const OKLAB_B_RANGE_Q16 = freezePair([-20415, 13013]);

/** Luminance weights 0.2126, 0.7152, 0.0722 in Q14 (sum 16384): Y = (sum + 8192) >> 14 <= 65536. */
export const LUMA_Q14: Row3 = Object.freeze([3483, 11718, 1183] as const);

/**
 * Q20 linear (each 0..2^20, from `DECODE_Q20`) to Q16 Oklab, written into `out` at `o`. LMS in Q20: dot3
 * with sum|c| = 65536 and v <= 2^20, so hi <= 65536 * 4097 < 2^28 and lo < 2^24. Lab: sum|c| <= 318320
 * (row a), v <= 65536: hi < 318320 * 257 < 2^27, lo < 318320 * 255 + 2^15 < 2^27. |a|, |b| < 2^15 over
 * every 8-bit colour (`OKLAB_A_RANGE_Q16`, `OKLAB_B_RANGE_Q16`).
 */
export const linearToOklabQ16 = (r: number, g: number, b: number, out: Int32Array, o: number): void => {
  const l = cbrtQ16(dot3Q16(M_LMS[0][0], M_LMS[0][1], M_LMS[0][2], r, g, b));
  const m = cbrtQ16(dot3Q16(M_LMS[1][0], M_LMS[1][1], M_LMS[1][2], r, g, b));
  const s = cbrtQ16(dot3Q16(M_LMS[2][0], M_LMS[2][1], M_LMS[2][2], r, g, b));
  out[o] = dot3Q16(M_LAB[0][0], M_LAB[0][1], M_LAB[0][2], l, m, s);
  out[o + 1] = dot3Q16(M_LAB[1][0], M_LAB[1][1], M_LAB[1][2], l, m, s);
  out[o + 2] = dot3Q16(M_LAB[2][0], M_LAB[2][1], M_LAB[2][2], l, m, s);
};

/**
 * Q16 Oklab to Q16 linear (unclamped), written into `out` at `o`. Domain: L in [0, 65536] and (a, b) inside
 * `OKLAB_A_RANGE_Q16` x `OKLAB_B_RANGE_Q16` (a mixed a, b is a convex combination of 8-bit colours' a, b;
 * rounding of the average can step one unit past, which the margins below absorb many times over).
 * Corner bounds of the box: l0 in [-10481, 75520], m0 in [-2742, 68458], s0 in [-18426, 93274], so
 * |x| < 2^17; mulQ16(x, x) (needs |a| < 2^21, |b| < 2^18) gives x^2 <= 132753; mulQ16(x^2, x) gives cubes
 * in [-1457, 188940]; the last dot3 has hi <= 179216067 (row r) and lo <= 127299188, both < 2^28.
 */
export const oklabToLinearQ16 = (L: number, a: number, b: number, out: Int32Array, o: number): void => {
  const l0 = dot3Q16(M_LAB_INV[0][0], M_LAB_INV[0][1], M_LAB_INV[0][2], L, a, b);
  const m0 = dot3Q16(M_LAB_INV[1][0], M_LAB_INV[1][1], M_LAB_INV[1][2], L, a, b);
  const s0 = dot3Q16(M_LAB_INV[2][0], M_LAB_INV[2][1], M_LAB_INV[2][2], L, a, b);
  const l = mulQ16(mulQ16(l0, l0), l0);
  const m = mulQ16(mulQ16(m0, m0), m0);
  const s = mulQ16(mulQ16(s0, s0), s0);
  out[o] = dot3Q16(M_LMS_INV[0][0], M_LMS_INV[0][1], M_LMS_INV[0][2], l, m, s);
  out[o + 1] = dot3Q16(M_LMS_INV[1][0], M_LMS_INV[1][1], M_LMS_INV[1][2], l, m, s);
  out[o + 2] = dot3Q16(M_LMS_INV[2][0], M_LMS_INV[2][1], M_LMS_INV[2][2], l, m, s);
};

// ---------------------------------------------------------------------------------------------------------
// Gate thresholds: the float filter's smoothstep edges, rounded to the plane's integer unit.
// ---------------------------------------------------------------------------------------------------------

/** Luminance span 0.18..0.55 and window maximum 0.45..0.95, Q16. */
export const EDGE_SPAN_Q16 = freezePair([11796, 36045]);
export const EDGE_MAX_Q16 = freezePair([29491, 62259]);
/** | |gradR| + |gradB| - 2 |gradG| | 0.04..0.20, Q15 (the unit `isqrt` of the Q12 Sobel sums gives). */
export const AXIAL_Q15 = freezePair([1311, 6554]);
/** Alpha 0.02..0.25, Q16 of alpha / 255. */
export const ALPHA_Q16 = freezePair([1311, 16384]);
/** Oklab chroma floor 0.015..0.05, Q16. */
export const CHROMA_Q16 = freezePair([983, 3277]);

const LUMA_RADIUS = 3; // the 7x7 luminance window

const clampIndex = (value: number, max: number): number => (value < 0 ? 0 : value > max ? max : value);

/** Separable running max or min over a (2r + 1) square with clamped edges, exact on integers. */
const windowExtreme = (src: Int32Array, width: number, height: number, radius: number, max: boolean): Int32Array => {
  const tmp = new Int32Array(src.length);
  const out = new Int32Array(src.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let v = src[row + x];
      for (let k = -radius; k <= radius; k++) {
        const u = src[row + clampIndex(x + k, width - 1)];
        if (max ? u > v : u < v) v = u;
      }
      tmp[row + x] = v;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = tmp[y * width + x];
      for (let k = -radius; k <= radius; k++) {
        const u = tmp[clampIndex(y + k, height - 1) * width + x];
        if (max ? u > v : u < v) v = u;
      }
      out[y * width + x] = v;
    }
  }
  return out;
};

/** Sobel on one channel, using clamped row and column offsets in the source's layout. */
const sobelAt = (
  src: Int32Array,
  top: number,
  middle: number,
  bottom: number,
  left: number,
  center: number,
  right: number,
  missing: number
): number => {
  const tl = src[top + left] ?? missing;
  const tc = src[top + center] ?? missing;
  const tr = src[top + right] ?? missing;
  const ml = src[middle + left] ?? missing;
  const mr = src[middle + right] ?? missing;
  const bl = src[bottom + left] ?? missing;
  const bc = src[bottom + center] ?? missing;
  const br = src[bottom + right] ?? missing;
  const gx = tr + 2 * mr + br - tl - 2 * ml - bl;
  const gy = bl + 2 * bc + br - tl - 2 * tc - tr;
  const sx = ((gx < 0 ? -gx : gx) + 8) >> 4;
  const sy = ((gy < 0 ? -gy : gy) + 8) >> 4;
  return isqrt(sx * sx + sy * sy);
};

/**
 * Sobel magnitude of a Q16 plane in Q15 of the float filter's value (hypot / 8). gx, gy are sums of taps
 * +-1, +-2 of values <= 65536, so |gx|, |gy| <= 4 * 65536 = 2^18; each is reduced to Q12 on its magnitude,
 * (|g| + 8) >> 4 <= 16384, so gx^2 + gy^2 <= 2^29 and isqrt gives 8 times the Q12 magnitude: Q15 of / 8.
 */
export const sobelMagnitudeQ15 = (plane: Int32Array, width: number, height: number): Int32Array => {
  const out = new Int32Array(plane.length);
  for (let y = 0; y < height; y++) {
    const top = clampIndex(y - 1, height - 1) * width;
    const middle = clampIndex(y, height - 1) * width;
    const bottom = clampIndex(y + 1, height - 1) * width;
    for (let x = 0; x < width; x++) {
      const left = clampIndex(x - 1, width - 1);
      const center = clampIndex(x, width - 1);
      const right = clampIndex(x + 1, width - 1);
      // A missing public plane sample previously made the corresponding gradient component NaN
      // before its bit shift. Preserve that behavior rather than inserting a zero sample.
      out[y * width + x] = sobelAt(plane, top, middle, bottom, left, center, right, Number.NaN);
    }
  }
  return out;
};

/**
 * Hue window of one lobe for a pixel with Oklab (a, b) and chroma C >= 983 (Q16): d = round(dot / C) in
 * Q12 with dot = a ux + b uy (|dot| <= 2 * 2^15 * 3474 < 2^28); dot <= 0 is outside the window. d is
 * clamped to 4096 because C is a floored square root and the unit vector is rounded.
 */
const hueWindow = (
  a: number,
  b: number,
  chroma: number,
  unit: readonly [number, number],
  table: Int32Array
): number => {
  const dot = a * unit[0] + b * unit[1];
  if (dot <= 0) return 0;
  const d = udiv(dot + (chroma >> 1), chroma);
  return table[d > Q12_ONE ? Q12_ONE : d];
};

const checkInteger = (name: string, value: number, min: number, max: number): void => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in ${min}..${max}, got ${value}`);
  }
};

/** Luminance of Q16 linear light, Q16, rounding half up: at most 16384 * 65536 + 8192 < 2^31 before the shift. */
export const lumaQ16 = (r: number, g: number, b: number): number =>
  (LUMA_Q14[0] * r + LUMA_Q14[1] * g + LUMA_Q14[2] * b + 8192) >> 14;

/**
 * The fringe likelihood G per pixel, Q12 (0..4096), for Q16 linear planes and the alpha bytes. Exported for
 * the tests and for the shader slice, whose gate pass must equal it.
 */
export const fringeGateQ12 = (
  width: number,
  height: number,
  linear: Int32Array,
  alpha: Uint8ClampedArray | Uint8Array,
  lab: Int32Array,
  params: ReduceColorFringingParams
): Int32Array => {
  const count = width * height;
  const gate = new Int32Array(count);
  const luma = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    // Match the old Int32 plane extraction: an absent channel became zero on assignment.
    luma[i] = lumaQ16(linear[i * 3] ?? 0, linear[i * 3 + 1] ?? 0, linear[i * 3 + 2] ?? 0);
  }
  const lumaMax = windowExtreme(luma, width, height, LUMA_RADIUS, true);
  const lumaMin = windowExtreme(luma, width, height, LUMA_RADIUS, false);
  const axialRaw = new Int32Array(count);
  const stride = width * 3;
  for (let y = 0; y < height; y++) {
    const top = clampIndex(y - 1, height - 1) * stride;
    const middle = y * stride;
    const bottom = clampIndex(y + 1, height - 1) * stride;
    for (let x = 0; x < width; x++) {
      const left = clampIndex(x - 1, width - 1) * 3;
      const center = x * 3;
      const right = clampIndex(x + 1, width - 1) * 3;
      const gradR = sobelAt(linear, top, middle, bottom, left, center, right, 0);
      const gradG = sobelAt(linear, top, middle, bottom, left + 1, center + 1, right + 1, 0);
      const gradB = sobelAt(linear, top, middle, bottom, left + 2, center + 2, right + 2, 0);
      const v = gradR + gradB - 2 * gradG;
      axialRaw[y * width + x] = smoothstepQ12(AXIAL_Q15[0], AXIAL_Q15[1], v < 0 ? -v : v);
    }
  }
  const axial = params.fringeWidth > 0 ? windowExtreme(axialRaw, width, height, params.fringeWidth, true) : axialRaw;

  for (let i = 0; i < count; i++) {
    const phiEdge = mulQ12(
      smoothstepQ12(EDGE_SPAN_Q16[0], EDGE_SPAN_Q16[1], lumaMax[i] - lumaMin[i]),
      smoothstepQ12(EDGE_MAX_Q16[0], EDGE_MAX_Q16[1], lumaMax[i])
    );
    if (phiEdge === 0 || axial[i] === 0) continue;
    // alpha * 65536 <= 2^24; the Q16 alpha is round(alpha * 65536 / 255).
    const phiAlpha = smoothstepQ12(ALPHA_Q16[0], ALPHA_Q16[1], udiv(alpha[i] * Q16_ONE + 127, 255));
    if (phiAlpha === 0) continue;
    const a = lab[i * 3 + 1];
    const b = lab[i * 3 + 2];
    const chroma = isqrt(a * a + b * b);
    const trust = smoothstepQ12(CHROMA_Q16[0], CHROMA_Q16[1], chroma);
    if (trust === 0) continue;
    // Amount percent: round(window * amount / 100), window <= 4096 so the product is <= 409600.
    const purpleLobe = udiv(hueWindow(a, b, chroma, HUE_PURPLE_UNIT, HUE_PURPLE_Q12) * params.purpleAmount + 50, 100);
    const greenLobe = udiv(hueWindow(a, b, chroma, HUE_GREEN_UNIT, HUE_GREEN_Q12) * params.greenAmount + 50, 100);
    const phiHue = mulQ12(trust, purpleLobe > greenLobe ? purpleLobe : greenLobe);
    gate[i] = mulQ12(mulQ12(mulQ12(phiEdge, axial[i]), phiAlpha), phiHue);
  }
  return gate;
};

/**
 * Signed round(n * 512 / d) for |n| < 2^26 and 0 < d < 2^20, rounding half away from zero, in 32-bit
 * steps: q1 = floor(|n| / d), r = |n| - q1 d < d, then q1 * 512 + floor((r * 512 + floor(d / 2)) / d),
 * which equals floor((|n| * 512 + floor(d / 2)) / d) exactly; r * 512 + d / 2 < 2^29 + 2^19.
 */
export const roundDiv512 = (n: number, d: number): number => {
  const mag = n < 0 ? -n : n;
  const q1 = udiv(mag, d);
  const r = mag - q1 * d;
  const q = q1 * 512 + udiv(r * 512 + (d >> 1), d);
  return n < 0 ? -q : q;
};

/**
 * `value` moved toward `target` by the gate G (Q12): value + round((target - value) * G / 4096), rounding half
 * up. |target - value| < 2^16 (both inside the Oklab a or b range) and G <= 4096, so the product is < 2^28.
 */
export const mixQ16 = (value: number, target: number, gate: number): number =>
  value + (((target - value) * gate + 2048) >> 12);

/**
 * The chroma replacement of one pixel (x, y): the bilateral average of the Oklab a, b of its clean
 * neighbours within `radius`, mixed into its own a, b by its gate. Writes the mixed (a, b) to `out` and
 * returns true; returns false (and writes nothing) when the pixel's gate is 0 or the integer weight sum is
 * 0, in which case the pixel is copied unchanged. Exported so the tests can drive single neighbours and
 * ties, and as the specification of the shader's propagation pass.
 *
 * The window SKIPS neighbours outside the image (algo 1, not a clamp). A shader must skip them explicitly:
 * in JavaScript an out-of-range typed-array read is `undefined`, which `>>` happens to turn into weight 0.
 *
 * WEIGHT SUM 0, A DELIBERATE DEVIATION from the float version: a neighbour's weight is 0 here when it is
 * at least 0.912 L away (the range table's zero tail), when its gate is at least 4051 (clean^2 rounds to 0
 * in Q12), or when the product rounds below 1/2 in Q14. A gated pixel whose every neighbour is like that
 * (an isolated fringe-coloured pixel on a field of very different lightness) is LEFT ALONE. The float
 * version's weights there are about 1e-5, above its 1e-9 floor, so it does move such a pixel, by up to 24
 * levels in the worst case found: outside the quality contract, and pinned by the tests as this deviation.
 * Leaving a pixel with no comparable neighbour alone is arguably the better behaviour.
 */
export const propagateChromaQ16 = (
  x: number,
  y: number,
  width: number,
  height: number,
  gate: Int32Array,
  lab: Int32Array,
  alpha: Uint8Array | Uint8ClampedArray,
  radius: number,
  out: Int32Array
): boolean => {
  const i = y * width + x;
  const mix = gate[i];
  if (mix === 0) return false;
  const Li = lab[i * 3];
  let sumA = 0;
  let sumB = 0;
  let sumW = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= height) continue; // the window SKIPS outside the image (algo 1, not a clamp)
    for (let dx = -radius; dx <= radius; dx++) {
      const nx = x + dx;
      if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
      const j = ny * width + nx;
      const clean = Q12_ONE - gate[j];
      if (clean <= 0) continue;
      // clean^2 Q12 <= 4096; times alpha (<= 255) >> 8: <= 4080 (the 1/255 of the float alpha is a
      // constant factor of every weight, so it cancels in the average and is not applied).
      const cleanAlpha = (((clean * clean + 2048) >> 12) * alpha[j] + 128) >> 8;
      const dL = lab[j * 3] - Li;
      const rangeIndex = ((dL < 0 ? -dL : dL) + 32) >> 6;
      // spatial * range <= 16384^2 = 2^28; then Q14 <= 16384; w = cleanAlpha * that >> 12 <= 16320.
      const spatialRange =
        (SPATIAL_Q14[dx * dx + dy * dy] * RANGE_Q14[rangeIndex > 1024 ? 1024 : rangeIndex] + 8192) >> 14;
      const w = (cleanAlpha * spatialRange + 2048) >> 12;
      if (w === 0) continue;
      // |w * a| < 16320 * 2^15 < 2^29. Sums: sumW < 288 * 16320 < 2^23, and the test asserts the
      // tighter sum over the spatial table (< 2^20); |sum| <= 64 sumW + 288 < 2^26.
      sumA += (w * lab[j * 3 + 1] + 256) >> 9;
      sumB += (w * lab[j * 3 + 2] + 256) >> 9;
      sumW += w;
    }
  }
  if (sumW === 0) return false; // no neighbour carries weight: leave the pixel alone (see above)
  out[0] = mixQ16(lab[i * 3 + 1], roundDiv512(sumA, sumW), mix);
  out[1] = mixQ16(lab[i * 3 + 2], roundDiv512(sumB, sumW), mix);
  return true;
};

/**
 * Reduce Color Fringing, algo 1, integer reference. Throws `RangeError` on a parameter outside its stored
 * range, on an edge mode other than `clamp` and on a data length that is not width * height * 4, exactly
 * as `reduceColorFringing` does.
 */
export function reduceColorFringingInt(
  raster: FringeImage,
  params: ReduceColorFringingParams,
  edge: string = 'clamp'
): Uint8ClampedArray {
  if (edge !== 'clamp') throw new RangeError(`edge mode "${edge}" is not supported; only "clamp" exists`);
  checkInteger('purpleAmount', params.purpleAmount, 0, FRINGE_MAX_AMOUNT);
  checkInteger('greenAmount', params.greenAmount, 0, FRINGE_MAX_AMOUNT);
  checkInteger('fringeWidth', params.fringeWidth, 0, FRINGE_MAX_WIDTH);
  checkInteger('reach', params.reach, FRINGE_MIN_REACH, FRINGE_MAX_REACH);
  const { width, height, data } = raster;
  const count = width * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0 || data.length !== count * 4) {
    throw new RangeError('reduceColorFringingInt: data length must be width * height * 4');
  }
  const out = new Uint8ClampedArray(data);
  if (count === 0 || (params.purpleAmount === 0 && params.greenAmount === 0)) return out;

  const linear = new Int32Array(count * 3);
  const alpha = new Uint8Array(count);
  const lab = new Int32Array(count * 3);
  for (let i = 0; i < count; i++) {
    linear[i * 3] = linearQ16(data[i * 4]);
    linear[i * 3 + 1] = linearQ16(data[i * 4 + 1]);
    linear[i * 3 + 2] = linearQ16(data[i * 4 + 2]);
    alpha[i] = data[i * 4 + 3];
    linearToOklabQ16(DECODE_Q20[data[i * 4]], DECODE_Q20[data[i * 4 + 1]], DECODE_Q20[data[i * 4 + 2]], lab, i * 3);
  }
  const gate = fringeGateQ12(width, height, linear, alpha, lab, params);

  const mixed = new Int32Array(2);
  const rgb = new Int32Array(3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!propagateChromaQ16(x, y, width, height, gate, lab, alpha, params.reach, mixed)) continue;
      const i = y * width + x;
      oklabToLinearQ16(lab[i * 3], mixed[0], mixed[1], rgb, 0);
      const o = i * 4;
      out[o] = encodeQ16(rgb[0]);
      out[o + 1] = encodeQ16(rgb[1]);
      out[o + 2] = encodeQ16(rgb[2]);
    }
  }
  return out;
}
