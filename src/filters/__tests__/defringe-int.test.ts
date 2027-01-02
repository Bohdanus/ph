import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defringeLikelihood } from '../../util/defringe.ts';
import {
  QUALITY_CONTRACT,
  QUALITY_FIXTURES,
  QUALITY_PARAMS,
  blobRimScene,
  checkerScene,
  compareRgba8,
  contractBreach,
  strokeScene,
} from '../../util/__tests__/defringe-quality-fixtures.ts';
import { linearToSrgb8, srgbDecode8 } from '../deterministic-math.ts';
import {
  ALPHA_Q16,
  AXIAL_Q15,
  CHROMA_Q16,
  EDGE_MAX_Q16,
  EDGE_SPAN_Q16,
  HUE_GREEN_CENTRE,
  HUE_GREEN_HALF_WIDTH,
  HUE_GREEN_UNIT,
  HUE_PURPLE_CENTRE,
  HUE_PURPLE_HALF_WIDTH,
  HUE_PURPLE_UNIT,
  LUMA_Q14,
  M_LAB,
  M_LAB_INV,
  M_LMS,
  M_LMS_INV,
  OKLAB_A_RANGE_Q16,
  OKLAB_B_RANGE_Q16,
  cbrtQ16,
  cbrtQ16Table,
  decodeQ20Table,
  dot3Q16,
  encodeQ16,
  encodeQ16Table,
  fringeGateQ12,
  hueGreenQ12Table,
  huePurpleQ12Table,
  isqrt,
  linearQ16,
  linearToOklabQ16,
  lumaQ16,
  mixQ16,
  mulQ16,
  oklabToLinearQ16,
  propagateChromaQ16,
  rangeQ14Table,
  reduceColorFringingInt,
  roundDiv512,
  smoothstepQ12,
  sobelMagnitudeQ15,
  spatialQ14Table,
} from '../defringe-int.ts';
import { fringeHalo, reduceColorFringing, type ReduceColorFringingParams } from '../reduce-color-fringing.ts';

/**
 * PEWORK-1038, DF-2: the integer algo 1 of Reduce Color Fringing. Oracles are independent of the module:
 * library maths (`Math.pow`, `Math.cbrt`, `Math.acos`, `Math.cos`, `Math.exp`, `Math.sqrt`) for the tables,
 * BigInt for the exact fixed-point arithmetic, and the float `reduceColorFringing` (through the DF-1 quality
 * contract) for the whole filter. "Below 2^31" is asserted for every stage: exhaustively for the table
 * stages, from the exported constants and the measured 8-bit domain for the arithmetic ones, and by BigInt
 * equality at the extreme inputs (a 32-bit wrap inside a `>>` would make the JavaScript result differ).
 */

const INT32_MAX = 2 ** 31 - 1;
// Copies of the module's private tables (the module never hands out the live ones).
const DECODE_Q20 = decodeQ20Table();
const ENCODE_Q16 = encodeQ16Table();
const CBRT_Q16 = cbrtQ16Table();
const HUE_PURPLE_Q12 = huePurpleQ12Table();
const HUE_GREEN_Q12 = hueGreenQ12Table();
const SPATIAL_Q14 = spatialQ14Table();
const RANGE_Q14 = rangeQ14Table();
const DEFAULTS: ReduceColorFringingParams = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };

const sha = (bytes: ArrayBufferView): string =>
  createHash('sha256')
    .update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    .digest('hex');

const libraryDecode = (byte: number): number => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

/** floor((sum + 2^15) / 2^16) in exact BigInt arithmetic: the specification of `dot3Q16` and `mulQ16`. */
const exactQ16 = (products: readonly [number, number][]): number => {
  let sum = 0n;
  for (const [c, v] of products) sum += BigInt(c) * BigInt(v);
  const shifted = sum + 32768n;
  const q = shifted / 65536n;
  return Number(shifted < 0n && q * 65536n !== shifted ? q - 1n : q);
};

/** The largest |intermediate| `dot3Q16` forms for row `c` over |v_k| <= vmax_k: max(|hi|, |lo + 2^15|). */
const dot3Bound = (c: readonly number[], vmax: readonly number[]): number => {
  let hi = 0;
  let lo = 32768;
  for (let k = 0; k < 3; k++) {
    hi += Math.abs(c[k]) * (Math.floor(vmax[k] / 256) + 1);
    lo += Math.abs(c[k]) * 255;
  }
  return Math.max(hi, lo);
};

describe('defringe-int tables: pinned, and within half a unit of library maths', () => {
  it('pins every table by sha256 (a changed entry is a new algo)', () => {
    expect({
      decode: sha(DECODE_Q20),
      encode: sha(ENCODE_Q16),
      cbrt: sha(CBRT_Q16),
      huePurple: sha(HUE_PURPLE_Q12),
      hueGreen: sha(HUE_GREEN_Q12),
      spatial: sha(SPATIAL_Q14),
      range: sha(RANGE_Q14),
    }).toEqual({
      decode: 'f7b0392138e9bbcbff0ce844407554c98cd9ba3a566cef6da633b4347027646b',
      encode: '94c78ec0bcabf4b5a82d5aad5de5716213dbb0f501468540f005ec41853c711f',
      cbrt: '3aae94358b5c0d4590d391c120ec945ccfcbd174a66bdcd27e71d2475c580aee',
      huePurple: 'f8e4d230ce7ac63097ee9a9519c46f8b8413f77d91e7b400708f1359f05879d1',
      hueGreen: 'ef40fbc9fde3e4e696c455f36943701327ef2617e05957b8e30290537aa15c5f',
      spatial: '11536e4bd4fabdcfacf658fb140ad66caccfd7b9461539358aa6facdb152b1f9',
      range: '75ed333f39b0deb47806388467dc5cd5c91fbeda8399b7e164f3b3478b296d17',
    });
  });

  it('hands out copies of its tables and frozen constants, so no importer can change algo 1', () => {
    const image = blobRimScene(48, 40, 7);
    const before = sha(reduceColorFringingInt(image, DEFAULTS));
    for (const table of [
      decodeQ20Table(),
      encodeQ16Table(),
      cbrtQ16Table(),
      huePurpleQ12Table(),
      hueGreenQ12Table(),
      spatialQ14Table(),
      rangeQ14Table(),
    ]) {
      table.fill(7);
    }
    expect(sha(decodeQ20Table())).toBe(sha(DECODE_Q20));
    expect(sha(rangeQ14Table())).toBe(sha(RANGE_Q14));
    expect(sha(reduceColorFringingInt(image, DEFAULTS))).toBe(before);
    for (const constant of [
      M_LMS,
      M_LAB,
      M_LAB_INV,
      M_LMS_INV,
      LUMA_Q14,
      OKLAB_A_RANGE_Q16,
      OKLAB_B_RANGE_Q16,
      EDGE_SPAN_Q16,
      EDGE_MAX_Q16,
      AXIAL_Q15,
      ALPHA_Q16,
      CHROMA_Q16,
      HUE_PURPLE_UNIT,
      HUE_GREEN_UNIT,
    ]) {
      expect(Object.isFrozen(constant)).toBe(true);
    }
    for (const matrix of [M_LMS, M_LAB, M_LAB_INV, M_LMS_INV])
      for (const row of matrix) expect(Object.isFrozen(row)).toBe(true);
    expect(() => {
      (M_LMS[0] as unknown as number[])[0] = 1;
    }).toThrow(TypeError);
  });

  it('decode: all 256 entries are round(2^20 * decode) within 0.5, monotone, 0 and 2^20 at the ends; Q16 within 0.53', () => {
    expect(DECODE_Q20).toHaveLength(256);
    for (let v = 0; v < 256; v++) {
      expect(Math.abs(DECODE_Q20[v] - 2 ** 20 * libraryDecode(v)), `byte ${v}`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(linearQ16(v) - 65536 * libraryDecode(v)), `byte ${v}`).toBeLessThanOrEqual(0.5 + 1 / 32);
      if (v > 0) expect(DECODE_Q20[v]).toBeGreaterThan(DECODE_Q20[v - 1]);
      if (v > 0) expect(linearQ16(v)).toBeGreaterThan(linearQ16(v - 1));
    }
    expect([DECODE_Q20[0], DECODE_Q20[255], linearQ16(0), linearQ16(255)]).toEqual([0, 2 ** 20, 0, 65536]);
  });

  it('encode: for every Q16 value 0..65536 it equals the float encode of value / 65536, and decode round-trips', () => {
    expect(ENCODE_Q16).toHaveLength(255);
    for (let c = -2; c <= 65538; c++) {
      if (encodeQ16(c) !== linearToSrgb8(c / 65536)) expect(encodeQ16(c), `c ${c}`).toBe(linearToSrgb8(c / 65536));
    }
    for (let v = 0; v < 256; v++) expect(encodeQ16(linearQ16(v)), `byte ${v}`).toBe(v);
    // Every threshold is the ceiling of the library threshold decode((j + 0.5) / 255) * 65536, to 1e-6.
    for (let j = 0; j < 255; j++) {
      const c = (j + 0.5) / 255;
      const exact = 65536 * (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
      expect(ENCODE_Q16[j] - exact, `threshold ${j}`).toBeGreaterThan(-1e-6);
      expect(ENCODE_Q16[j] - exact, `threshold ${j}`).toBeLessThan(1);
    }
  });

  it('cube root: every x in 0..2^20 (Q20) within 1 unit (Q16) of Math.cbrt, monotone; the table within 0.5', () => {
    expect(CBRT_Q16).toHaveLength(898);
    for (let k = 0; k < CBRT_Q16.length; k++) {
      expect(
        Math.abs(CBRT_Q16[k] - 65536 * Math.cbrt((131072 + 1024 * k) / 2 ** 20)),
        `entry ${k}`
      ).toBeLessThanOrEqual(0.5);
    }
    let previous = -1;
    let worst = 0;
    for (let x = 0; x <= 2 ** 20; x++) {
      const y = cbrtQ16(x);
      const error = Math.abs(y - 65536 * Math.cbrt(x / 2 ** 20));
      if (error > worst) worst = error;
      if (y < previous) expect(y, `not monotone at ${x}`).toBeGreaterThanOrEqual(previous);
      previous = y;
    }
    expect(worst).toBeLessThan(1); // measured 0.994: table and interpolation 0.5, the power-of-8 shift's rounding 0.5
    expect([cbrtQ16(0), cbrtQ16(2 ** 20), cbrtQ16(131072), cbrtQ16(1)]).toEqual([0, 65536, 32768, 645]);
  });

  it('hue windows: every entry is the raised cosine of acos(d) within 0.5, zero outside the half-width', () => {
    for (const [table, half] of [
      [HUE_PURPLE_Q12, HUE_PURPLE_HALF_WIDTH],
      [HUE_GREEN_Q12, HUE_GREEN_HALF_WIDTH],
    ] as const) {
      expect(table).toHaveLength(4097);
      for (let d = 0; d <= 4096; d++) {
        const delta = (Math.acos(d / 4096) * 180) / Math.PI;
        const expected = delta >= half ? 0 : 2048 * (1 + Math.cos((Math.PI * delta) / half));
        expect(Math.abs(table[d] - expected), `d ${d}`).toBeLessThanOrEqual(0.5);
      }
      expect(table[4096]).toBe(4096);
      expect(table[Math.floor(4096 * Math.cos((half * Math.PI) / 180))]).toBe(0);
    }
    // The lobe centres are the float filter's, as unit vectors in Q12.
    for (const [unit, centre] of [
      [HUE_PURPLE_UNIT, HUE_PURPLE_CENTRE],
      [HUE_GREEN_UNIT, HUE_GREEN_CENTRE],
    ] as const) {
      expect(Math.abs(unit[0] - 4096 * Math.cos((centre * Math.PI) / 180))).toBeLessThanOrEqual(0.5);
      expect(Math.abs(unit[1] - 4096 * Math.sin((centre * Math.PI) / 180))).toBeLessThanOrEqual(0.5);
    }
    expect([HUE_PURPLE_CENTRE, HUE_PURPLE_HALF_WIDTH, HUE_GREEN_CENTRE, HUE_GREEN_HALF_WIDTH]).toEqual([
      328, 38, 148, 35,
    ]);
  });

  it('spatial and range weights: Q14 Gaussians (sigma 2.5 px, sigma 0.2 L) within 0.5', () => {
    expect(SPATIAL_Q14).toHaveLength(129);
    SPATIAL_Q14.forEach((v, d2) =>
      expect(Math.abs(v - 16384 * Math.exp(-d2 / 12.5)), `d2 ${d2}`).toBeLessThanOrEqual(0.5)
    );
    expect(RANGE_Q14).toHaveLength(1025);
    RANGE_Q14.forEach((v, k) =>
      expect(Math.abs(v - 16384 * Math.exp(-((k / 1024) ** 2) / 0.08)), `k ${k}`).toBeLessThanOrEqual(0.5)
    );
    expect([SPATIAL_Q14[0], RANGE_Q14[0], RANGE_Q14[1024]]).toEqual([16384, 16384, 0]);
  });

  it('the matrices are the published Oklab ones in Q16 within 1 unit, with exact row sums', () => {
    const published = {
      lms: [
        [0.4122214708, 0.5363325363, 0.0514459929],
        [0.2119034982, 0.6806995451, 0.1073969566],
        [0.0883024619, 0.2817188376, 0.6299787005],
      ],
      lab: [
        [0.2104542553, 0.793617785, -0.0040720468],
        [1.9779984951, -2.428592205, 0.4505937099],
        [0.0259040371, 0.7827717662, -0.808675766],
      ],
      labInv: [
        [1, 0.3963377774, 0.2158037573],
        [1, -0.1055613458, -0.0638541728],
        [1, -0.0894841775, -1.291485548],
      ],
      lmsInv: [
        [4.0767416621, -3.3077115913, 0.2309699292],
        [-1.2684380046, 2.6097574011, -0.3413193965],
        [-0.0041960863, -0.7034186147, 1.707614701],
      ],
    };
    // The documented rule: round each entry; where a row must sum exactly (65536, or 0 for Lab a and b) and
    // does not, move the entry whose rounding residual lies furthest in the needed direction, one unit at a time.
    const derive = (floats: number[][], sums: (number | null)[]) =>
      floats.map((row, r) => {
        const q = row.map((v) => Math.round(v * 65536));
        const target = sums[r];
        if (target === null) return q;
        for (let missing = target - (q[0] + q[1] + q[2]); missing !== 0;) {
          const step = Math.sign(missing);
          let pick = 0;
          for (let k = 1; k < 3; k++)
            if (step * (q[k] - row[k] * 65536) < step * (q[pick] - row[pick] * 65536)) pick = k;
          q[pick] += step;
          missing -= step;
        }
        return q;
      });
    expect(M_LMS).toEqual(derive(published.lms, [65536, 65536, 65536]));
    expect(M_LAB).toEqual(derive(published.lab, [65536, 0, 0]));
    expect(M_LAB_INV).toEqual(derive(published.labInv, [null, null, null]));
    expect(M_LMS_INV).toEqual(derive(published.lmsInv, [65536, 65536, 65536]));
    for (const [ints, floats] of [
      [M_LMS, published.lms],
      [M_LAB, published.lab],
      [M_LAB_INV, published.labInv],
      [M_LMS_INV, published.lmsInv],
    ] as const) {
      for (let r = 0; r < 3; r++)
        for (let c = 0; c < 3; c++) expect(Math.abs(ints[r][c] - 65536 * floats[r][c])).toBeLessThan(1);
    }
    const sum = (row: readonly number[]) => row[0] + row[1] + row[2];
    expect(M_LMS.map(sum)).toEqual([65536, 65536, 65536]);
    expect(M_LAB.map(sum)).toEqual([65536, 0, 0]);
    expect(M_LMS_INV.map(sum)).toEqual([65536, 65536, 65536]);
    expect(M_LAB_INV.map((row) => row[0])).toEqual([65536, 65536, 65536]);
    expect(sum(LUMA_Q14)).toBe(16384);
    LUMA_Q14.forEach((w, k) => expect(Math.abs(w - 16384 * [0.2126, 0.7152, 0.0722][k])).toBeLessThanOrEqual(0.5));
  });

  it('the gate thresholds are the float edges in their plane unit, rounded', () => {
    const near = (pair: readonly [number, number], scale: number, edges: [number, number]) =>
      pair.forEach((v, k) => expect(Math.abs(v - scale * edges[k])).toBeLessThanOrEqual(0.5));
    near(EDGE_SPAN_Q16, 65536, [0.18, 0.55]);
    near(EDGE_MAX_Q16, 65536, [0.45, 0.95]);
    near(AXIAL_Q15, 32768, [0.04, 0.2]);
    near(ALPHA_Q16, 65536, [0.02, 0.25]);
    near(CHROMA_Q16, 65536, [0.015, 0.05]);
  });
});

describe('defringe-int arithmetic: exact, and every intermediate below 2^31', () => {
  it('dot3Q16 and mulQ16 equal exact BigInt rounding at the extremes of every call site and at random', () => {
    const rows: [readonly (readonly number[])[], readonly number[]][] = [
      [M_LMS, [2 ** 20, 2 ** 20, 2 ** 20]],
      [M_LAB, [65536, 65536, 65536]],
      [M_LAB_INV, [65536, OKLAB_A_RANGE_Q16[1] + 64, -OKLAB_B_RANGE_Q16[0] + 64]],
      [M_LMS_INV, [100283, 74699, 188940]],
    ];
    const next = (() => {
      let s = 12345;
      return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0);
    })();
    for (const [matrix, vmax] of rows) {
      for (const row of matrix) {
        expect(dot3Bound(row, vmax)).toBeLessThan(INT32_MAX);
        for (let corner = 0; corner < 27; corner++) {
          const v = [0, 1, 2].map((k) => [-vmax[k], 0, vmax[k]][Math.floor(corner / 3 ** k) % 3]);
          const expected = exactQ16([
            [row[0], v[0]],
            [row[1], v[1]],
            [row[2], v[2]],
          ]);
          expect(dot3Q16(row[0], row[1], row[2], v[0], v[1], v[2]), `${row} . ${v}`).toBe(expected);
        }
        for (let n = 0; n < 2000; n++) {
          const v = vmax.map((m) => (next() % (2 * m + 1)) - m);
          expect(dot3Q16(row[0], row[1], row[2], v[0], v[1], v[2])).toBe(
            exactQ16([
              [row[0], v[0]],
              [row[1], v[1]],
              [row[2], v[2]],
            ])
          );
        }
      }
    }
    // Exact ties round half up, for either sign (random operands almost never hit a tie).
    expect(dot3Q16(32768, 0, 0, 1, 0, 0)).toBe(1);
    expect(dot3Q16(-32768, 0, 0, 1, 0, 0)).toBe(0);
    expect(dot3Q16(16384, 16384, 0, 1, 1, 0)).toBe(1);
    expect(dot3Q16(98304, 0, 0, 1, 0, 0)).toBe(2);
    expect(dot3Q16(32767, 0, 0, 1, 0, 0)).toBe(0);
    expect(mulQ16(32768, 1)).toBe(1);
    expect(mulQ16(-32768, 1)).toBe(0);
    expect(mulQ16(1, 32768)).toBe(1);
    expect(mulQ16(-98304, 1)).toBe(-1);
    // mulQ16 over its stated domain |a| < 2^21, |b| < 2^18, corners and random.
    for (const a of [-(2 ** 21) + 1, -132753, -1, 0, 1, 93274, 132753, 2 ** 21 - 1]) {
      for (const b of [-(2 ** 18) + 1, -93274, -255, -1, 0, 1, 255, 256, 93274, 2 ** 18 - 1]) {
        expect(mulQ16(a, b), `${a} * ${b}`).toBe(exactQ16([[a, b]]));
      }
    }
    for (let n = 0; n < 5000; n++) {
      const a = (next() % 2 ** 22) - 2 ** 21 + 1;
      const b = (next() % 2 ** 19) - 2 ** 18 + 1;
      expect(mulQ16(a, b)).toBe(exactQ16([[a, b]]));
    }
  });

  it('the cube in oklabToLinearQ16 stays in mulQ16 domain over the whole input box', () => {
    // Corner bounds of l0, m0, s0 (see the module): |x| < 2^17, x^2 < 2^21, cube < 2^18.
    for (const row of M_LAB_INV) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const L of [0, 65536])
        for (const a of OKLAB_A_RANGE_Q16)
          for (const b of OKLAB_B_RANGE_Q16) {
            const v = exactQ16([
              [row[0], L],
              [row[1], a],
              [row[2], b],
            ]);
            lo = Math.min(lo, v);
            hi = Math.max(hi, v);
          }
      const x = Math.max(-lo, hi) + 2; // the average's rounding may step a unit past the box
      expect(x).toBeLessThan(2 ** 17);
      const square = exactQ16([[x, x]]);
      expect(square).toBeLessThan(2 ** 21);
      expect(mulQ16(mulQ16(x, x), x)).toBe(exactQ16([[square, x]]));
      expect(mulQ16(mulQ16(-x, -x), -x)).toBe(exactQ16([[square, -x]]));
      expect(exactQ16([[square, x]])).toBeLessThan(2 ** 18);
    }
  });

  it('isqrt is floor(sqrt) at the edges of its domain (0 .. 2^31 - 1) and at random', () => {
    const exact = (n: number) => {
      let r = BigInt(Math.floor(Math.sqrt(n)));
      while (r * r > BigInt(n)) r--;
      while ((r + 1n) * (r + 1n) <= BigInt(n)) r++;
      return Number(r);
    };
    for (const n of [
      0,
      1,
      2,
      3,
      4,
      8,
      15,
      16,
      17,
      2 ** 29,
      2 ** 30 - 1,
      2 ** 30,
      INT32_MAX,
      46340 ** 2 - 1,
      46340 ** 2,
      46340 ** 2 + 1,
    ]) {
      expect(isqrt(n), `n ${n}`).toBe(exact(n));
    }
    for (let r = 0; r <= 46340; r += 7) {
      expect(isqrt(r * r)).toBe(r);
      if (r > 0) expect(isqrt(r * r - 1)).toBe(r - 1);
    }
    let s = 99;
    for (let k = 0; k < 20000; k++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const n = s >>> 1;
      expect(isqrt(n)).toBe(exact(n));
    }
  });

  it('sobelMagnitudeQ15: hand-computed values, including the rounding of each component, and the float within 1.5', () => {
    // 3x3 planes, centre pixel. A unit step (0 | 65536) reads 0.5 = 16384 in Q15, as the float's hypot / 8.
    const at = (values: number[]) => sobelMagnitudeQ15(Int32Array.from(values), 3, 3)[4];
    expect(at([0, 0, 65536, 0, 0, 65536, 0, 0, 65536])).toBe(16384);
    // Right column 6: gx = 6 + 12 + 6 = 24, gy = 6 - 6 = 0; (24 + 8) >> 4 = 2 (it would be 1 without the + 8).
    expect(at([0, 0, 6, 0, 0, 6, 0, 0, 6])).toBe(2);
    // Right column 5: gx = 20, (20 + 8) >> 4 = 1; with gy = 20 too (bottom row 5): isqrt(1 + 1) = 1.
    expect(at([0, 0, 5, 0, 0, 5, 0, 0, 5])).toBe(1);
    expect(at([0, 0, 0, 0, 0, 0, 5, 5, 5])).toBe(1);
    // Bottom row 6: gy = 24, gx = 6 - 6 = 0; (24 + 8) >> 4 = 2 (1 without the + 8, 1 with + 7).
    expect(at([0, 0, 0, 0, 0, 0, 6, 6, 6])).toBe(2);
    // A corner: gx = gy = 4 * 65536 - 65536 = 196608, (196608 + 8) >> 4 = 12288 each; isqrt(2 * 12288^2) = 17377.
    expect(at([0, 0, 65536, 0, 0, 65536, 65536, 65536, 65536])).toBe(isqrt(2 * 12288 * 12288));
    expect(isqrt(2 * 12288 * 12288)).toBe(17377);
    // Random planes: within 1.5 units of 32768 * hypot(gx, gy) / 8 / 65536 at every pixel.
    let s = 7;
    const plane = new Int32Array(16 * 12);
    for (let i = 0; i < plane.length; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      plane[i] = (s >>> 8) % 65537;
    }
    const q = sobelMagnitudeQ15(plane, 16, 12);
    const p = (x: number, y: number) => plane[Math.min(11, Math.max(0, y)) * 16 + Math.min(15, Math.max(0, x))];
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 16; x++) {
        const gx =
          p(x + 1, y - 1) + 2 * p(x + 1, y) + p(x + 1, y + 1) - p(x - 1, y - 1) - 2 * p(x - 1, y) - p(x - 1, y + 1);
        const gy =
          p(x - 1, y + 1) + 2 * p(x, y + 1) + p(x + 1, y + 1) - p(x - 1, y - 1) - 2 * p(x, y - 1) - p(x + 1, y - 1);
        expect(Math.abs(q[y * 16 + x] - (Math.hypot(gx, gy) / 8) * 0.5), `${x},${y}`).toBeLessThanOrEqual(1.5);
      }
    }
  });

  it('smoothstepQ12: monotone, 0 and 4096 at the edges, within 2.5 units of 4096 * smoothstep for every x', () => {
    for (const [e0, e1] of [EDGE_SPAN_Q16, EDGE_MAX_Q16, AXIAL_Q15, ALPHA_Q16, CHROMA_Q16]) {
      // The numerator bound of the header: (x - e0) * 4096 + (e1 - e0) / 2 < (e1 - e0) * 4097 <= 2^28.
      expect((e1 - e0) * 4097).toBeLessThan(2 ** 28);
      let previous = 0;
      for (let x = 0; x <= 98304; x++) {
        const s = smoothstepQ12(e0, e1, x);
        const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
        if (Math.abs(s - 4096 * t * t * (3 - 2 * t)) > 2.5)
          expect(s, `${e0}..${e1} at ${x}`).toBe(4096 * t * t * (3 - 2 * t));
        if (s < previous) expect(s).toBeGreaterThanOrEqual(previous);
        previous = s;
      }
      expect([smoothstepQ12(e0, e1, e0), smoothstepQ12(e0, e1, e1)]).toEqual([0, 4096]);
    }
  });

  it('roundDiv512 is exact round-half-away-from-zero of n * 512 / d over its domain', () => {
    const exact = (n: number, d: number) => {
      const mag = BigInt(Math.abs(n)) * 512n + BigInt(d >> 1);
      const q = Number(mag / BigInt(d));
      return n < 0 ? -q : q;
    };
    // Exact ties (n * 512 / d = k + 1/2) round away from zero.
    expect(roundDiv512(1, 1024)).toBe(1);
    expect(roundDiv512(-1, 1024)).toBe(-1);
    expect(roundDiv512(3, 1024)).toBe(2);
    expect(roundDiv512(1, 1025)).toBe(0);
    for (const n of [-(2 ** 26) + 1, -12345678, -1, 0, 1, 255, 256, 12345678, 2 ** 26 - 1]) {
      for (const d of [1, 2, 3, 511, 512, 513, 1024, 65535, 623776, 2 ** 20 - 1]) {
        expect(roundDiv512(n, d), `${n} / ${d}`).toBe(exact(n, d));
        // the remainder step stays below 2^31
        expect((d - 1) * 512 + (d >> 1)).toBeLessThan(INT32_MAX);
      }
    }
  });

  it('lumaQ16 and mixQ16 round exact ties half up', () => {
    // 1183 * 1 + 3483 * 2 + 11718 * 0 = 8149; find blue values whose weighted sum leaves exactly 8192 mod 16384.
    let ties = 0;
    for (let v = 0; v <= 65536 && ties < 3; v++) {
      if ((LUMA_Q14[2] * v) % 16384 === 8192) {
        expect(lumaQ16(0, 0, v), `blue ${v}`).toBe((LUMA_Q14[2] * v + 8192) / 16384);
        ties++;
      }
    }
    expect(ties).toBe(3);
    expect(lumaQ16(65536, 65536, 65536)).toBe(65536);
    expect(lumaQ16(0, 0, 0)).toBe(0);
    // (target - value) * G = +-2048 exactly: half up for either sign.
    expect(mixQ16(0, 1, 2048)).toBe(1);
    expect(mixQ16(0, -1, 2048)).toBe(0);
    expect(mixQ16(100, 103, 2048)).toBe(102);
    expect(mixQ16(100, 103, 4096)).toBe(103);
    expect(mixQ16(100, 103, 0)).toBe(100);
  });

  it('propagateChromaQ16: one neighbour of weight exactly 1 is enough; weight 0 everywhere leaves the pixel alone', () => {
    // 7 x 5 planes, pixel (0, 0) gated (G = 4096), one neighbour at (3, 2): squared distance 13, spatial
    // round(16384 e^(-13 / 12.5)) = 5791, gate 4032 so clean = 64, clean^2 >> 12 = 1, alpha 255 -> 1;
    // w = (1 * ((5791 * 16384 + 8192) >> 14) + 2048) >> 12 = 1. Every other pixel is fully gated (weight 0).
    const width = 7;
    const height = 5;
    const gate = new Int32Array(width * height).fill(4096);
    const lab = new Int32Array(width * height * 3);
    const alpha = new Uint8Array(width * height).fill(255);
    const n = 2 * width + 3;
    gate[n] = 4032;
    lab.set([30000, 1000, -2000], 0);
    lab.set([30000, -5000, 7000], n * 3);
    expect(SPATIAL_Q14[13]).toBe(5791);
    const out = new Int32Array(2);
    expect(propagateChromaQ16(0, 0, width, height, gate, lab, alpha, 4, out)).toBe(true);
    // The average is the neighbour's own a, b (roundDiv512 of (w a + 256) >> 9 over w = 1 loses at most 255);
    // mixed fully (G = 4096) it is that average.
    expect(Array.from(out)).toEqual([roundDiv512((-5000 + 256) >> 9, 1), roundDiv512((7000 + 256) >> 9, 1)]);
    expect(Array.from(out)).toEqual([-5120, 7168]);
    // Out of reach (radius 2), or 0.95 L away, the weight is 0 and nothing is written.
    out.fill(99);
    expect(propagateChromaQ16(0, 0, width, height, gate, lab, alpha, 2, out)).toBe(false);
    lab[n * 3] = 30000 + 62300;
    expect(propagateChromaQ16(0, 0, width, height, gate, lab, alpha, 4, out)).toBe(false);
    expect(Array.from(out)).toEqual([99, 99]);
    // A pixel whose own gate is 0 is never touched.
    gate[0] = 0;
    lab[n * 3] = 30000;
    expect(propagateChromaQ16(0, 0, width, height, gate, lab, alpha, 4, out)).toBe(false);
  });

  it('the propagation sums are bounded: sumW < 2^20 over the largest window, |sumA| < 2^26, each term < 2^29', () => {
    let sumW = 0;
    for (let dy = -8; dy <= 8; dy++) {
      for (let dx = -8; dx <= 8; dx++) {
        if (dx === 0 && dy === 0) continue;
        const spatialRange = (SPATIAL_Q14[dx * dx + dy * dy] * RANGE_Q14[0] + 8192) >> 14;
        expect(SPATIAL_Q14[dx * dx + dy * dy] * RANGE_Q14[0] + 8192).toBeLessThan(INT32_MAX);
        const cleanAlpha = (((4096 * 4096 + 2048) >> 12) * 255 + 128) >> 8;
        expect(cleanAlpha).toBe(4080);
        sumW += (cleanAlpha * spatialRange + 2048) >> 12;
      }
    }
    expect(sumW).toBe(623776); // measured; the bound roundDiv512 and the sums rely on
    expect(sumW).toBeLessThan(2 ** 20);
    const maxAb = Math.max(-OKLAB_A_RANGE_Q16[0], OKLAB_A_RANGE_Q16[1], -OKLAB_B_RANGE_Q16[0], OKLAB_B_RANGE_Q16[1]);
    expect(16320 * maxAb + 256).toBeLessThan(2 ** 29);
    expect(Math.ceil((sumW * maxAb) / 512) + 288).toBeLessThan(2 ** 26);
    // mix: |avg - a| <= the a or b span, times G <= 4096
    expect((OKLAB_B_RANGE_Q16[1] - OKLAB_B_RANGE_Q16[0] + 2) * 4096 + 2048).toBeLessThan(2 ** 28);
  });

  it('the gate stages are bounded: luminance 2^30, Sobel squares 2^29, chroma operand and hue dot below 2^31', () => {
    expect(16384 * 65536 + 8192).toBeLessThan(INT32_MAX);
    const sobel = ((4 * 65536 + 8) >> 4) ** 2 * 2;
    expect(sobel).toBeLessThanOrEqual(2 ** 29 + 2 ** 16);
    expect(isqrt(sobel)).toBeLessThanOrEqual(23171);
    const maxAb = Math.max(-OKLAB_A_RANGE_Q16[0], OKLAB_A_RANGE_Q16[1], -OKLAB_B_RANGE_Q16[0], OKLAB_B_RANGE_Q16[1]);
    expect(maxAb).toBeLessThan(2 ** 15);
    expect(2 * maxAb * maxAb).toBeLessThan(INT32_MAX);
    expect(maxAb * (Math.abs(HUE_PURPLE_UNIT[0]) + Math.abs(HUE_PURPLE_UNIT[1])) + 2 ** 15).toBeLessThan(2 ** 28);
    expect(255 * 65536 + 127).toBeLessThan(2 ** 24);
    expect(4096 * 100 + 50).toBeLessThan(2 ** 19);
  });
});

describe('defringe-int Oklab over the 8-bit domain', () => {
  /** Every colour on the RGB cube's surface (a channel at 0 or 255) plus an interior grid of step 15. */
  const domain = function* () {
    for (let r = 0; r < 256; r++)
      for (let g = 0; g < 256; g++)
        for (const b of [0, 255]) {
          yield [r, g, b];
          yield [r, b, g];
          yield [b, r, g];
        }
    for (let r = 15; r < 255; r += 15)
      for (let g = 15; g < 255; g += 15) for (let b = 15; b < 255; b += 15) yield [r, g, b];
  };

  it('a and b stay inside the documented range on the cube surface and a grid, and reach its ends (the range was measured exhaustively over all 2^24 colours offline)', () => {
    const lab = new Int32Array(3);
    let aMin = 0;
    let aMax = 0;
    let bMin = 0;
    let bMax = 0;
    for (const [r, g, b] of domain()) {
      linearToOklabQ16(DECODE_Q20[r], DECODE_Q20[g], DECODE_Q20[b], lab, 0);
      aMin = Math.min(aMin, lab[1]);
      aMax = Math.max(aMax, lab[1]);
      bMin = Math.min(bMin, lab[2]);
      bMax = Math.max(bMax, lab[2]);
      expect(lab[0] >= 0 && lab[0] <= 65536, `L of ${r},${g},${b}`).toBe(true);
    }
    expect([aMin, aMax]).toEqual([...OKLAB_A_RANGE_Q16]);
    expect([bMin, bMax]).toEqual([...OKLAB_B_RANGE_Q16]);
  });

  it('agrees with library-maths Oklab within 2^-11 (2^-13 once lit), greys have a = b = 0, and every grey round-trips exactly', () => {
    const lab = new Int32Array(3);
    let worst = 0;
    let worstLit = 0;
    for (const [r, g, b] of domain()) {
      linearToOklabQ16(DECODE_Q20[r], DECODE_Q20[g], DECODE_Q20[b], lab, 0);
      const lin = [r, g, b].map(libraryDecode);
      const lms = [
        [0.4122214708, 0.5363325363, 0.0514459929],
        [0.2119034982, 0.6806995451, 0.1073969566],
        [0.0883024619, 0.2817188376, 0.6299787005],
      ].map((row) => Math.cbrt(row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]));
      const expected = [
        0.2104542553 * lms[0] + 0.793617785 * lms[1] - 0.0040720468 * lms[2],
        1.9779984951 * lms[0] - 2.428592205 * lms[1] + 0.4505937099 * lms[2],
        0.0259040371 * lms[0] + 0.7827717662 * lms[1] - 0.808675766 * lms[2],
      ];
      for (let k = 0; k < 3; k++) {
        const error = Math.abs(lab[k] / 65536 - expected[k]);
        worst = Math.max(worst, error);
        if (Math.max(r, g, b) >= 12) worstLit = Math.max(worstLit, error);
      }
    }
    expect(worst).toBeLessThan(2 ** -11); // measured 3.2e-4, near black (a Q20 decode of byte 1 is 2^20 * 0.0003)
    expect(worstLit).toBeLessThan(2 ** -13); // measured 7.6e-5 once some channel is at least 12
    const out = new Int32Array(3);
    for (let v = 0; v < 256; v++) {
      const q = DECODE_Q20[v];
      linearToOklabQ16(q, q, q, lab, 0);
      expect([lab[1], lab[2]], `grey ${v}`).toEqual([0, 0]);
      oklabToLinearQ16(lab[0], lab[1], lab[2], out, 0);
      expect([encodeQ16(out[0]), encodeQ16(out[1]), encodeQ16(out[2])], `grey ${v}`).toEqual([v, v, v]);
    }
  });

  it('an unmixed colour round-trips to within 1 level (0.1 % of all colours move by 1, measured exhaustively)', () => {
    const lab = new Int32Array(3);
    const out = new Int32Array(3);
    let moved = 0;
    let total = 0;
    for (const [r, g, b] of domain()) {
      linearToOklabQ16(DECODE_Q20[r], DECODE_Q20[g], DECODE_Q20[b], lab, 0);
      oklabToLinearQ16(lab[0], lab[1], lab[2], out, 0);
      const diff = Math.max(
        Math.abs(encodeQ16(out[0]) - r),
        Math.abs(encodeQ16(out[1]) - g),
        Math.abs(encodeQ16(out[2]) - b)
      );
      if (diff > 1) expect(diff, `${r},${g},${b}`).toBeLessThanOrEqual(1);
      if (diff > 0) moved++;
      total++;
    }
    expect(moved / total).toBeLessThan(0.005);
  });
});

/** The integer gate plane of an image, built as `reduceColorFringingInt` builds it. */
const gateOf = (
  image: { width: number; height: number; data: Uint8ClampedArray },
  params: ReduceColorFringingParams
) => {
  const count = image.width * image.height;
  const linear = new Int32Array(count * 3);
  const alpha = new Uint8Array(count);
  const lab = new Int32Array(count * 3);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < 3; c++) linear[i * 3 + c] = linearQ16(image.data[i * 4 + c]);
    alpha[i] = image.data[i * 4 + 3];
    linearToOklabQ16(
      DECODE_Q20[image.data[i * 4]],
      DECODE_Q20[image.data[i * 4 + 1]],
      DECODE_Q20[image.data[i * 4 + 2]],
      lab,
      i * 3
    );
  }
  return fringeGateQ12(image.width, image.height, linear, alpha, lab, params);
};

describe('interleaved axial gate (PEWORK-2134)', () => {
  // Distinct red/blue vs green changes, an opaque grayscale edge, and low-alpha fringe hues.
  // These literal gate and full-output pins were measured against the original split-plane implementation.
  const data = Uint8ClampedArray.of(
    0,
    0,
    0,
    255,
    180,
    26,
    220,
    255,
    244,
    244,
    244,
    255,
    30,
    180,
    40,
    255,
    255,
    255,
    255,
    255,
    160,
    20,
    200,
    0,
    20,
    170,
    35,
    1,
    0,
    0,
    0,
    255
  );
  const narrowParams = { ...DEFAULTS, fringeWidth: 0, reach: 1 };

  it.each([
    [8, 1],
    [1, 8],
  ])('clamps a thin %i x %i image on both axes', (width, height) => {
    const image = { width, height, data: data.slice() };
    const before = image.data.slice();
    expect([...gateOf(image, narrowParams)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect([...gateOf(image, DEFAULTS)]).toEqual([0, 3358, 0, 2067, 0, 0, 0, 0]);
    expect(sha(reduceColorFringingInt(image, DEFAULTS))).toBe(
      '77ce419c1c9ca7dec59690f535cd21da61368874492da7b64b70489532180b4b'
    );
    expect(image.data).toEqual(before);
  });

  it('keeps the distinct channel gradients and corner clamps exact', () => {
    const image = { width: 4, height: 2, data: data.slice() };
    const partial = { ...narrowParams, purpleAmount: 40, greenAmount: 70 };
    expect([...gateOf(image, narrowParams)]).toEqual([0, 1373, 0, 341, 0, 0, 0, 0]);
    expect([...gateOf(image, partial)]).toEqual([0, 549, 0, 239, 0, 0, 0, 0]);
    expect(sha(reduceColorFringingInt(image, partial))).toBe(
      'cdaf0761a20d68ebd5582eba6ca164178e0cbec009992d4e71daf4285bfd31d5'
    );
    const gray = data.slice();
    for (let i = 0; i < gray.length; i += 4) gray[i + 1] = gray[i + 2] = gray[i];
    expect([...gateOf({ width: 4, height: 2, data: gray }, DEFAULTS)]).toEqual(Array(8).fill(0));
  });

  it('preserves the former zero-filled split plane for a missing final interleaved channel', () => {
    const rgba = Uint8ClampedArray.of(
      108,
      188,
      79,
      255,
      180,
      206,
      108,
      255,
      101,
      161,
      78,
      255,
      15,
      198,
      129,
      255,
      84,
      180,
      48,
      255,
      129,
      74,
      209,
      255
    );
    const linear = new Int32Array(18);
    const alpha = new Uint8Array(6).fill(255);
    const lab = new Int32Array(18);
    for (let i = 0; i < 6; i++) {
      for (let c = 0; c < 3; c++) linear[i * 3 + c] = linearQ16(rgba[i * 4 + c]);
      linearToOklabQ16(DECODE_Q20[rgba[i * 4]], DECODE_Q20[rgba[i * 4 + 1]], DECODE_Q20[rgba[i * 4 + 2]], lab, i * 3);
    }
    expect([...fringeGateQ12(3, 2, linear, alpha, lab, narrowParams)]).toEqual([157, 10, 37, 152, 158, 19]);
    expect([...fringeGateQ12(3, 2, linear.subarray(0, -1), alpha, lab, narrowParams)]).toEqual([
      195, 31, 281, 189, 293, 39,
    ]);
  });

  it('retains the public single-plane Sobel output length and missing-sample behavior', () => {
    const plane = Int32Array.of(0, 65536, 0, 32768, 65536);
    expect([...sobelMagnitudeQ15(plane, 3, 2)]).toEqual([15597, 0, 0, 11941, 0]);
  });
});

describe('reduceColorFringingInt against the float reference (the DF-1 contract)', () => {
  const fixtures = QUALITY_FIXTURES.map(({ name, make }) => ({ name, image: make() }));
  const runs = new Map<string, { float: Uint8ClampedArray; int: Uint8ClampedArray }>();
  const runOf = (name: string, params: ReduceColorFringingParams) => {
    const key = `${name} ${JSON.stringify(params)}`;
    let run = runs.get(key);
    if (run === undefined) {
      const image = fixtures.find((f) => f.name === name)!.image;
      run = { float: reduceColorFringing(image, params), int: reduceColorFringingInt(image, params) };
      runs.set(key, run);
    }
    return run;
  };

  it.each(fixtures.flatMap((f) => QUALITY_PARAMS.map((p) => [f.name, p] as const)))(
    '%s %j: within the quality contract of the float version',
    (name, params) => {
      const image = fixtures.find((f) => f.name === name)!.image;
      const run = runOf(name, params);
      const report = compareRgba8(image, run.float, run.int, QUALITY_CONTRACT.LEVEL);
      expect(contractBreach(`${name} ${JSON.stringify(params)}`, report)).toBeNull();
      // Measured, pinned: never more than 1 level from the float version, on every pixel.
      expect(report.over, name).toBe(0);
      expect(report.maxDiff, name).toBe(1);
      expect(report.touched, name).toBeGreaterThan(report.pixels / 200);
    }
  );

  it('pins the sha256 of the output bytes and of the gate plane for every fixture and parameter set', () => {
    const pins: Record<string, [string, string]> = {};
    for (const { name, image } of fixtures) {
      for (const params of QUALITY_PARAMS) {
        pins[`${name} ${params.purpleAmount}/${params.greenAmount}/${params.fringeWidth}/${params.reach}`] = [
          sha(runOf(name, params).int),
          sha(gateOf(image, params)),
        ];
      }
    }
    // [output bytes, gate plane]; a change to any stage or rounding of algo 1 must change at least one.
    expect(pins).toEqual({
      'blob-rim 100/100/1/4': [
        '95f862410801e8bafc4e259c12a5482f824353aa01b4e391360b4162ff15e8d4',
        '7d216c60c65b44b6ba6ffa582ab1a1f3876b2096d2eaf5cb210a545dad309030',
      ],
      'blob-rim 100/100/3/8': [
        '51a1556f6530d265b215e19daea8f96c52d9ebccfba9fb28e4893485a66f2326',
        'cabdb1575769372aa6c1354706351469efa6e1d2fdc1c0b1d15c88543a7f3e2f',
      ],
      'blob-rim 40/70/0/1': [
        'd3d0c9701b159f367fd5d3335f5007506f00d593286d4daa8c9f717f1ef0a076',
        '51b559cc5d2eec8f2817f057767cefda523d7466befaacffd00879a30b9873f4',
      ],
      'checker 100/100/1/4': [
        'f86b20e42e67bcc2cb455b31a3f2cfe1c4c44019634c5213e0eeca837d83b471',
        '40b11ca5cb28f9e31bc5f1c4c03109f4f21b861f0c49a3c4f0fe05de4b84d8d6',
      ],
      'checker 100/100/3/8': [
        '30cbeae36c33ab40bfb97b62902ea5cb3224794e96eb457bd2bdd977d4c22858',
        '09bf671dfd0648608883ccc8c2b6181a36fdafa2c9808628b47c6067fda9ed74',
      ],
      'checker 40/70/0/1': [
        'ee856611e60c106b115c4ed31af30aad8df7853d9ece1c350ddf08acdb213da6',
        '0100ed4fa81d676ed9cf8baa5ec8edeea7095de9ddaf22c5fa6245d92520079d',
      ],
      'photo-like 100/100/1/4': [
        'b70725c664780101da4b301f2584c4e079cc1d25c8acc0d561519c2c7093bd4d',
        '1c760c6a026591b0ee22659f8b59c746d84b532d572bbb7163c782567593fb4f',
      ],
      'photo-like 100/100/3/8': [
        'e4f5b5d0725a156d6e62c41e54aee1a0e27a94840709c65aa97b666e031ddb86',
        '95505092b5d53214dc2d78fbe66c3d08207dde324b3d03773aeafb3cb532961f',
      ],
      'photo-like 40/70/0/1': [
        '63de74b151303a751b216845613962609a0d3f3d58e926d5d65d96fc673ac426',
        '35afdf11cbaaf06127b59708c088a82e0523dfdda8dd8a53b98e110c14844c02',
      ],
      'strokes 100/100/1/4': [
        '4cf35a5cc32155a2209c7fb985a0cfdda6e538ce218a7c09c7b539788af592d3',
        '6738497faa9c2f347193adaed7eb7d191fad2497d84a3c6f4f748df07817f37f',
      ],
      'strokes 100/100/3/8': [
        '6abe091556f43a5342db57beec24a7316c9d0509b1914815494543825b2bb4e1',
        '6738497faa9c2f347193adaed7eb7d191fad2497d84a3c6f4f748df07817f37f',
      ],
      'strokes 40/70/0/1': [
        '2975dd7edb201b1b97fadbb7ba562a1d2c0494aff1302cd535aa57a0b1708def',
        '2707df2abbda36f1d95e7d5e4e3ea60881a19afb3a73768fdee2bba8959fe771',
      ],
    });
  });

  it('the gate is within 40/4096 of the float likelihood on every pixel of every fixture', () => {
    for (const { name, image } of fixtures) {
      const count = image.width * image.height;
      const linear = new Int32Array(count * 3);
      const alpha = new Uint8Array(count);
      const lab = new Int32Array(count * 3);
      const float = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < 3; c++) {
          linear[i * 3 + c] = linearQ16(image.data[i * 4 + c]);
          float[i * 4 + c] = srgbDecode8(image.data[i * 4 + c]);
        }
        alpha[i] = image.data[i * 4 + 3];
        float[i * 4 + 3] = image.data[i * 4 + 3] / 255;
        linearToOklabQ16(
          DECODE_Q20[image.data[i * 4]],
          DECODE_Q20[image.data[i * 4 + 1]],
          DECODE_Q20[image.data[i * 4 + 2]],
          lab,
          i * 3
        );
      }
      for (const params of QUALITY_PARAMS) {
        const gate = fringeGateQ12(image.width, image.height, linear, alpha, lab, params);
        const likelihood = defringeLikelihood(
          { width: image.width, height: image.height, data: float },
          {
            purpleAmount: params.purpleAmount / 100,
            greenAmount: params.greenAmount / 100,
            axialRadius: params.fringeWidth,
          }
        );
        let worst = 0;
        let gated = 0;
        for (let i = 0; i < count; i++) {
          worst = Math.max(worst, Math.abs(gate[i] - 4096 * likelihood[i]));
          if (gate[i] > 0) gated++;
          expect(gate[i] >= 0 && gate[i] <= 4096).toBe(true);
        }
        expect(worst, `${name} ${JSON.stringify(params)}`).toBeLessThan(40); // measured 34.1 (checker)
        expect(gated, name).toBeGreaterThan(0);
      }
    }
  });
});

describe('reduceColorFringingInt: algo 1 bytes and the filter contract', () => {
  it('pins the output bytes of seeded scenes (the algo 1 byte reference)', () => {
    expect({
      blobDefaults: sha(reduceColorFringingInt(blobRimScene(48, 40, 7), DEFAULTS)),
      strokesMax: sha(
        reduceColorFringingInt(strokeScene(64, 48, 5), {
          purpleAmount: 100,
          greenAmount: 100,
          fringeWidth: 3,
          reach: 8,
        })
      ),
      checkerMixed: sha(
        reduceColorFringingInt(checkerScene(40, 40, 9), { purpleAmount: 30, greenAmount: 85, fringeWidth: 0, reach: 2 })
      ),
    }).toEqual({
      blobDefaults: 'd0c3fd728048bb0e9231eec89e71168ebc7ef5d9a08e32d360dde8b255ffa2ca',
      strokesMax: '4a33bece8478f483cb6a836f857c516a226003250ae3078b394095148a44265c',
      checkerMixed: 'e9d5b853a4f0fee37624066f87f31f2502f9e61a0b1cfe960d3baa8b311af1f0',
    });
  });

  it('gives the same bytes twice, returns a new array, never modifies its input and keeps every alpha byte', () => {
    const image = strokeScene(64, 48, 21);
    const before = new Uint8ClampedArray(image.data);
    const a = reduceColorFringingInt(image, DEFAULTS);
    const b = reduceColorFringingInt(image, DEFAULTS);
    expect(a).toBeInstanceOf(Uint8ClampedArray);
    expect(a).not.toBe(image.data);
    expect(sha(a)).toBe(sha(b));
    expect(sha(image.data)).toBe(sha(before));
    let changed = 0;
    for (let i = 0; i < a.length; i += 4) {
      expect(a[i + 3]).toBe(image.data[i + 3]);
      if (a[i] !== image.data[i] || a[i + 1] !== image.data[i + 1] || a[i + 2] !== image.data[i + 2]) changed++;
    }
    expect(changed).toBeGreaterThan(50);
  });

  it('is the identity when both amounts are 0, and a lobe at 0 leaves that colour alone', () => {
    const image = blobRimScene(64, 48, 3);
    const none = reduceColorFringingInt(image, { ...DEFAULTS, purpleAmount: 0, greenAmount: 0 });
    expect(sha(none)).toBe(sha(image.data));
    const purpleOnly = reduceColorFringingInt(image, { ...DEFAULTS, greenAmount: 0 });
    const greenOnly = reduceColorFringingInt(image, { ...DEFAULTS, purpleAmount: 0 });
    const both = reduceColorFringingInt(image, DEFAULTS);
    let leftChanged = 0;
    let rightChanged = 0;
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const o = (y * image.width + x) * 4;
        const differs = (out: Uint8ClampedArray) =>
          out[o] !== image.data[o] || out[o + 1] !== image.data[o + 1] || out[o + 2] !== image.data[o + 2];
        // the purple rim is on the left half, the green rim on the right half
        if (x < image.width / 2 - 1) {
          expect(differs(greenOnly), `green-only touched purple rim at ${x},${y}`).toBe(false);
          if (differs(purpleOnly)) leftChanged++;
        } else if (x > image.width / 2) {
          expect(differs(purpleOnly), `purple-only touched green rim at ${x},${y}`).toBe(false);
          if (differs(greenOnly)) rightChanged++;
        }
        if (!differs(both)) {
          expect(
            differs(purpleOnly) || differs(greenOnly),
            `a single lobe changed ${x},${y} that both left alone`
          ).toBe(false);
        }
      }
    }
    expect(leftChanged).toBeGreaterThan(10);
    expect(rightChanged).toBeGreaterThan(10);
  });

  it('rejects exactly what the float adapter rejects, with RangeError', () => {
    const image = blobRimScene(8, 8, 1);
    const bad: Partial<ReduceColorFringingParams>[] = [
      { purpleAmount: -1 },
      { purpleAmount: 101 },
      { purpleAmount: 1.5 },
      { greenAmount: NaN },
      { greenAmount: Infinity },
      { fringeWidth: -1 },
      { fringeWidth: 4 },
      { fringeWidth: 0.5 },
      { reach: 0 },
      { reach: 9 },
      { reach: NaN },
    ];
    for (const change of bad) {
      expect(() => reduceColorFringing(image, { ...DEFAULTS, ...change })).toThrow(RangeError);
      expect(() => reduceColorFringingInt(image, { ...DEFAULTS, ...change }), JSON.stringify(change)).toThrow(
        RangeError
      );
    }
    for (const change of [
      { purpleAmount: 0 },
      { greenAmount: 100 },
      { fringeWidth: 0 },
      { fringeWidth: 3 },
      { reach: 1 },
      { reach: 8 },
    ]) {
      expect(reduceColorFringingInt(image, { ...DEFAULTS, ...change })).toHaveLength(image.data.length);
    }
    expect(() => reduceColorFringingInt(image, DEFAULTS, 'wrap')).toThrow(RangeError);
    expect(() => reduceColorFringingInt({ width: 2, height: 2, data: new Uint8ClampedArray(15) }, DEFAULTS)).toThrow(
      RangeError
    );
    expect(() => reduceColorFringingInt({ width: 1.5, height: 2, data: new Uint8ClampedArray(12) }, DEFAULTS)).toThrow(
      RangeError
    );
  });

  it('THE DOCUMENTED DEVIATION: an isolated gated pixel with no neighbour carrying integer weight is left alone; the float version moves it, by 24 levels in this case', () => {
    // An 11 x 11 black field, a green-ish pixel (200, 240, 184) at the centre and a blue pixel 2 px to its right;
    // fringe width 2, reach 1. The centre is gated; its 8 neighbours are black, about 0.9 L away, past the range
    // table's zero tail (0.912 L), so the integer weight sum is 0 and the pixel is copied. The float version's
    // weights there are about 1e-5, above its 1e-9 floor, and it moves the pixel by 24 levels. Outside the
    // quality contract; pinned here so a change in either direction is seen.
    const field = (size: number, background: number[]) => {
      const bytes = new Uint8ClampedArray(size * size * 4);
      for (let i = 0; i < size * size; i++) bytes.set([...background, 255], i * 4);
      return bytes;
    };
    const isolated = { width: 11, height: 11, data: field(11, [0, 0, 0]) };
    isolated.data.set([200, 240, 184, 255], 60 * 4);
    isolated.data.set([0, 0, 255, 255], 62 * 4);
    const isolatedParams = { purpleAmount: 100, greenAmount: 100, fringeWidth: 2, reach: 1 };
    expect(Array.from(reduceColorFringingInt(isolated, isolatedParams).subarray(240, 244))).toEqual([
      200, 240, 184, 255,
    ]);
    expect(Array.from(reduceColorFringing(isolated, isolatedParams).subarray(240, 244))).toEqual([215, 232, 208, 255]);
    // A dark purple (4, 0, 9) on white with a green pixel 3 px to its left; width 3, reach 8. The same rule: the
    // white field is 0.92 L away (range weight 0) and the green pixel's weight rounds below half a unit (G 3409,
    // range weight 7/16384, product (115 * 3 + 2048) >> 12 = 0). The integer version leaves the pixel, the float
    // version moves it by 4 levels.
    const dark = { width: 11, height: 11, data: field(11, [255, 255, 255]) };
    dark.data.set([4, 0, 9, 255], 60 * 4);
    dark.data.set([117, 248, 64, 255], (5 * 11 + 2) * 4);
    const darkParams = { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 };
    expect(Array.from(reduceColorFringingInt(dark, darkParams).subarray(240, 244))).toEqual([4, 0, 9, 255]);
    expect(Array.from(reduceColorFringing(dark, darkParams).subarray(240, 244))).toEqual([3, 1, 5, 255]);
    // A very light purple pixel on black: the same mechanism, here a 1-level difference.
    const data = new Uint8ClampedArray(9 * 9 * 4);
    for (let i = 0; i < 81; i++) data.set([0, 0, 0, 255], i * 4);
    data.set([255, 235, 255, 255], 40 * 4);
    const image = { width: 9, height: 9, data };
    const out = reduceColorFringingInt(image, DEFAULTS);
    expect(Array.from(out.subarray(160, 164))).toEqual([255, 235, 255, 255]);
    const float = reduceColorFringing(image, DEFAULTS);
    expect(Array.from(float.subarray(160, 164))).not.toEqual([255, 235, 255, 255]);
    expect(compareRgba8(image, float, out, 1).over).toBe(0);
    // A darker purple on a near-black field does have neighbours in range, and both versions agree exactly.
    for (let i = 0; i < 81; i++) data.set([2, 2, 2, 255], i * 4);
    data.set([255, 225, 255, 255], 40 * 4);
    expect(Array.from(reduceColorFringingInt(image, DEFAULTS).subarray(160, 164))).toEqual([247, 230, 247, 255]);
    expect(Array.from(reduceColorFringing(image, DEFAULTS).subarray(160, 164))).toEqual([247, 230, 247, 255]);
  });

  it('handles empty, one-row, one-column and fully transparent images', () => {
    expect(reduceColorFringingInt({ width: 0, height: 0, data: new Uint8ClampedArray(0) }, DEFAULTS)).toHaveLength(0);
    for (const [w, h] of [
      [1, 1],
      [1, 37],
      [37, 1],
      [2, 3],
    ]) {
      const image = strokeScene(w, h, 4);
      const out = reduceColorFringingInt(image, { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 });
      expect(out).toHaveLength(w * h * 4);
      const float = reduceColorFringing(image, { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 });
      expect(compareRgba8(image, float, out, 1).over).toBe(0);
    }
    const clear = blobRimScene(32, 32, 5);
    for (let i = 3; i < clear.data.length; i += 4) clear.data[i] = 0;
    expect(sha(reduceColorFringingInt(clear, DEFAULTS))).toBe(sha(clear.data));
  });

  it('the halo is sufficient: a pixel computed from only `fringeHalo` pixels of context equals the whole-image result', () => {
    for (const params of [
      DEFAULTS,
      { ...DEFAULTS, fringeWidth: 3, reach: 8 },
      { ...DEFAULTS, fringeWidth: 0, reach: 1 },
    ]) {
      const image = blobRimScene(56, 48, 13);
      const halo = fringeHalo(params);
      const full = reduceColorFringingInt(image, params);
      let changed = 0;
      for (let cy = 0; cy < image.height; cy += 2) {
        for (let cx = 0; cx < image.width; cx += 2) {
          const f = (cy * image.width + cx) * 4;
          if (full[f] !== image.data[f] || full[f + 1] !== image.data[f + 1] || full[f + 2] !== image.data[f + 2])
            changed++;
          const x0 = Math.max(0, cx - halo);
          const y0 = Math.max(0, cy - halo);
          const w = Math.min(image.width - 1, cx + halo) - x0 + 1;
          const h = Math.min(image.height - 1, cy + halo) - y0 + 1;
          const crop = new Uint8ClampedArray(w * h * 4);
          for (let y = 0; y < h; y++)
            crop.set(
              image.data.subarray(((y0 + y) * image.width + x0) * 4, ((y0 + y) * image.width + x0 + w) * 4),
              y * w * 4
            );
          const cropped = reduceColorFringingInt({ width: w, height: h, data: crop }, params);
          const c = ((cy - y0) * w + cx - x0) * 4;
          expect(Array.from(cropped.subarray(c, c + 4)), `${JSON.stringify(params)} at ${cx},${cy}`).toEqual(
            Array.from(full.subarray(f, f + 4))
          );
        }
      }
      expect(changed, JSON.stringify(params)).toBeGreaterThan(10);
    }
  });
});
