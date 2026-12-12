/**
 * Chart: the 16-bit micro-ramp (PEWORK-213).
 *
 * A grey ramp from 0.1000 to 0.1200, the range where an 8-bit pipeline shows banding and where a
 * 16-bit one must not. It is a generator, not a file: the bytes come from this code and a test pins
 * their digest.
 *
 * Geometry. `MICRO_RAMP_WIDTH` = 1311 columns by `MICRO_RAMP_HEIGHT` = 16 rows, the same value down
 * a column. 1311 is not arbitrary: 0.1 * 65535 = 6553.5 and 0.12 * 65535 = 7864.2, so the range
 * holds exactly 1311 distinct unorm16 codes (6554 to 7864), one per column. Column x holds
 * `fround(0.1 + 0.02 * x / 1310)`: the ends are exactly the stated endpoints (as float32) and the
 * step is 1.5267e-5, a little over one unorm16 step (1.5259e-5), so no two columns share a code and
 * no code is skipped.
 *
 * What a pipeline must keep distinct, in distinct values along the ramp:
 *  - unorm16 (round(v * 65535)): 1311, every column.
 *  - binary16 (round to nearest even): 329. Half precision has 2^-14 = 6.1035e-5 between values in
 *    [0.0625, 0.125), about four columns each, so the range holds 329 half values (bit patterns
 *    11878 to 12206) and a half texture cannot do better.
 *  - unorm8 (round(v * 255)): 6 (codes 26 to 31). A path that quantises to 8 bits collapses the ramp
 *    to six bands; `distinctCount` is the metric that tells the two worlds apart.
 *
 * The expected counts above were computed independently of this code (Python, IEEE float32 and
 * binary16 conversion) and are pinned in the tests, not derived from these functions.
 */
import { floatToHalfBits } from '../backends/webgpu/half.ts';

export const MICRO_RAMP_START = 0.1;
export const MICRO_RAMP_END = 0.12;
export const MICRO_RAMP_WIDTH = 1311;
export const MICRO_RAMP_HEIGHT = 16;

/** One value per column, as float32. */
export function microRampValues(): Float32Array {
  const values = new Float32Array(MICRO_RAMP_WIDTH);
  const span = MICRO_RAMP_END - MICRO_RAMP_START;
  for (let x = 0; x < MICRO_RAMP_WIDTH; x++) {
    values[x] = MICRO_RAMP_START + (span * x) / (MICRO_RAMP_WIDTH - 1);
  }
  return values;
}

/** The chart as RGBA float32, row-major, alpha 1: `MICRO_RAMP_WIDTH * MICRO_RAMP_HEIGHT * 4` samples. */
export function microRampRgba(): Float32Array {
  const row = microRampValues();
  const out = new Float32Array(MICRO_RAMP_WIDTH * MICRO_RAMP_HEIGHT * 4);
  for (let y = 0; y < MICRO_RAMP_HEIGHT; y++) {
    for (let x = 0; x < MICRO_RAMP_WIDTH; x++) {
      const i = (y * MICRO_RAMP_WIDTH + x) * 4;
      out[i] = row[x]!;
      out[i + 1] = row[x]!;
      out[i + 2] = row[x]!;
      out[i + 3] = 1;
    }
  }
  return out;
}

/** The ramp row as unorm16 codes: `round(v * 65535)`. */
export function microRampUnorm16(): Uint16Array {
  const row = microRampValues();
  const codes = new Uint16Array(row.length);
  for (let i = 0; i < row.length; i++) codes[i] = Math.round(row[i]! * 65535);
  return codes;
}

/** The ramp row as unorm8 codes: `round(v * 255)`. */
export function microRampUnorm8(): Uint8Array {
  const row = microRampValues();
  const codes = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) codes[i] = Math.round(row[i]! * 255);
  return codes;
}

/** The ramp row as binary16 bit patterns, rounded to nearest even (what a GPU store does). */
export function microRampHalfBits(): Uint16Array {
  const row = microRampValues();
  const bits = new Uint16Array(row.length);
  for (let i = 0; i < row.length; i++) bits[i] = floatToHalfBits(row[i]!);
  return bits;
}

/** The number of distinct values in `values`. */
export function distinctCount(values: ArrayLike<number>): number {
  const seen = new Set<number>();
  for (let i = 0; i < values.length; i++) seen.add(values[i]!);
  return seen.size;
}

/** The ramp as an RGBA byte image, the layout `writeTexture` takes for rgba16float: four halves per texel. */
export function microRampHalfRgba(): Uint16Array {
  const bits = microRampHalfBits();
  const one = floatToHalfBits(1);
  const out = new Uint16Array(MICRO_RAMP_WIDTH * MICRO_RAMP_HEIGHT * 4);
  for (let y = 0; y < MICRO_RAMP_HEIGHT; y++) {
    for (let x = 0; x < MICRO_RAMP_WIDTH; x++) {
      const i = (y * MICRO_RAMP_WIDTH + x) * 4;
      out[i] = bits[x]!;
      out[i + 1] = bits[x]!;
      out[i + 2] = bits[x]!;
      out[i + 3] = one;
    }
  }
  return out;
}
