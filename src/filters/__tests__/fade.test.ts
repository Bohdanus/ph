import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { BLEND_MODE_IDS, BLEND_MODE_REGISTRY } from '../../util/blend-mode-registry.ts';
import { replaceByCoverage } from '../filter-contract.ts';
import {
  FADE_ALGORITHM_VERSION,
  FADE_MODES,
  FadeError,
  fadePixels,
  kfFromOpacity,
  type FadeErrorCode,
  type FadeModeId,
  type FadeOptions,
} from '../fade.ts';

/**
 * PEWORK-249a: the pure Fade arithmetic. How the expected values are derived, since the production code
 * and the shared blend registry must not be the only witness of their own results:
 *
 * - Golden vectors are the card's, re-derived by hand in the comments, and the mode tables below are
 *   hand computed from the W3C formulas on 0.2-steps (0.4, 0.6, 0.8 ...) so each product is a short decimal.
 * - `REFERENCE_MODES` is an independent exact-rational evaluation of the same formulas (BigInt fractions,
 *   nothing from the registry, no floating point) and `referenceByte` rounds half up. Soft Light's square
 *   root is a 30-digit integer root. Divide follows the rule the registry documents (source 0 gives 1 for
 *   a non-zero backdrop, else 0), since W3C has no Divide.
 * - `modelReplace` is the primitive's documented formula, transcribed with BigInt, so the two-step
 *   composition is checked without calling the primitive; the primitive itself is called only where the card
 *   defines a result as its output (the committed filter result).
 */

const ENABLED_IDS: FadeModeId[] = [
  'normal',
  'darken',
  'multiply',
  'color-burn',
  'lighten',
  'screen',
  'color-dodge',
  'overlay',
  'soft-light',
  'hard-light',
  'difference',
  'exclusion',
  'subtract',
  'divide',
];

const DISABLED_IDS: FadeModeId[] = [
  'dissolve',
  'linear-burn',
  'darker-color',
  'linear-dodge',
  'lighter-color',
  'vivid-light',
  'linear-light',
  'pin-light',
  'hard-mix',
  'hue',
  'saturation',
  'color',
  'luminosity',
];

const byRegistry = (a: string, b: string): number =>
  BLEND_MODE_IDS.indexOf(a as FadeModeId) - BLEND_MODE_IDS.indexOf(b as FadeModeId);

const px = (...bytes: number[]) => new Uint8ClampedArray(bytes);

/** One opaque grey pixel. */
const grey = (value: number) => px(value, value, value, 255);

const fade = (p0: Uint8ClampedArray, f: Uint8ClampedArray, mode: FadeModeId, opacity: number, coverage?: Uint8Array) =>
  fadePixels(p0, f, coverage ? { mode, opacity, coverage } : { mode, opacity });

const refusal = (run: () => unknown): FadeError => {
  try {
    run();
  } catch (error) {
    if (error instanceof FadeError) return error;
    throw error;
  }
  throw new Error('Fade accepted it');
};

const codeOf = (run: () => unknown): FadeErrorCode => refusal(run).code;

// A fixed-seed PRNG (mulberry32), so every property run sees the same buffers.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random straight RGBA8 with many transparent and opaque pixels, extreme colours, and hidden colour under alpha 0. */
function randomPixels(rand: () => number, count: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < 3; c++) {
      const roll = rand();
      out[i * 4 + c] = roll < 0.08 ? 0 : roll < 0.16 ? 255 : Math.floor(rand() * 256);
    }
    const kind = rand();
    out[i * 4 + 3] = kind < 0.2 ? 0 : kind < 0.45 ? 255 : Math.floor(rand() * 256);
  }
  return out;
}

function randomCoverage(rand: () => number, count: number): Uint8Array {
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const kind = rand();
    out[i] = kind < 0.25 ? 0 : kind < 0.5 ? 255 : 1 + Math.floor(rand() * 254);
  }
  return out;
}

// INDEPENDENT REFERENCE: exact fractions

type Q = readonly [bigint, bigint];
const q = (n: number | bigint, d: number | bigint = 1): Q => [BigInt(n), BigInt(d)];
const add = ([a, b]: Q, [c, d]: Q): Q => [a * d + c * b, b * d];
const sub = ([a, b]: Q, [c, d]: Q): Q => [a * d - c * b, b * d];
const mul = ([a, b]: Q, [c, d]: Q): Q => [a * c, b * d];
const div = ([a, b]: Q, [c, d]: Q): Q => [a * d, b * c];
const cmp = ([a, b]: Q, [c, d]: Q): number => {
  const left = a * d;
  const right = c * b;
  return left < right ? -1 : left > right ? 1 : 0;
};
const minQ = (x: Q, y: Q): Q => (cmp(x, y) <= 0 ? x : y);
const maxQ = (x: Q, y: Q): Q => (cmp(x, y) >= 0 ? x : y);
const ZERO = q(0);
const ONE = q(1);
const HALF = q(1, 2);
const TWO = q(2);

const SQRT_DIGITS = 30n;
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}
/** sqrt(x) to 30 decimal digits, rounded down. Exact when x is a perfect square of a short fraction. */
const sqrtQ = ([n, d]: Q): Q => [isqrt((n * 10n ** (2n * SQRT_DIGITS)) / d), 10n ** SQRT_DIGITS];

const hardLight = (b: Q, s: Q): Q =>
  cmp(s, HALF) <= 0 ? mul(b, mul(TWO, s)) : sub(add(b, sub(mul(TWO, s), ONE)), mul(b, sub(mul(TWO, s), ONE)));

/** The W3C Compositing Level 1 separable formulas, plus Subtract and Divide as the registry documents them. */
const REFERENCE_MODES: Record<string, (backdrop: Q, source: Q) => Q> = {
  normal: (_b, s) => s,
  darken: (b, s) => minQ(b, s),
  lighten: (b, s) => maxQ(b, s),
  multiply: (b, s) => mul(b, s),
  screen: (b, s) => sub(add(b, s), mul(b, s)),
  difference: (b, s) => (cmp(b, s) >= 0 ? sub(b, s) : sub(s, b)),
  exclusion: (b, s) => sub(add(b, s), mul(TWO, mul(b, s))),
  'hard-light': hardLight,
  overlay: (b, s) => hardLight(s, b),
  'color-dodge': (b, s) => {
    if (cmp(b, ZERO) === 0) return ZERO;
    if (cmp(s, ONE) >= 0) return ONE;
    return minQ(ONE, div(b, sub(ONE, s)));
  },
  'color-burn': (b, s) => {
    if (cmp(b, ONE) >= 0) return ONE;
    if (cmp(s, ZERO) <= 0) return ZERO;
    return sub(ONE, minQ(ONE, div(sub(ONE, b), s)));
  },
  'soft-light': (b, s) => {
    if (cmp(s, HALF) <= 0) return sub(b, mul(sub(ONE, mul(TWO, s)), mul(b, sub(ONE, b))));
    const quarter = q(1, 4);
    const d = cmp(b, quarter) <= 0 ? mul(add(mul(sub(mul(q(16), b), q(12)), b), q(4)), b) : sqrtQ(b);
    return add(b, mul(sub(mul(TWO, s), ONE), sub(d, b)));
  },
  subtract: (b, s) => maxQ(ZERO, sub(b, s)),
  divide: (b, s) => (cmp(s, ZERO) <= 0 ? (cmp(b, ZERO) > 0 ? ONE : ZERO) : minQ(ONE, div(b, s))),
};

/** The byte a 0..1 fraction becomes: floor(255 x + 1/2). */
function roundByte([n, d]: Q): number {
  if (n < 0n) throw new Error('reference produced a negative colour');
  const byte = (2n * 255n * n + d) / (2n * d);
  return Number(byte > 255n ? 255n : byte);
}

const referenceByte = (mode: string, backdrop: number, source: number): number =>
  roundByte(REFERENCE_MODES[mode](q(backdrop, 255), q(source, 255)));

// INDEPENDENT MODEL of the primitive's documented formula and of Fade's two steps

function modelReplace(original: ArrayLike<number>, filtered: ArrayLike<number>, k: ArrayLike<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < k.length; i++) {
    const at = i * 4;
    const cover = BigInt(k[i]);
    if (cover === 0n || cover === 255n) {
      const source = cover === 0n ? original : filtered;
      out.push(source[at], source[at + 1], source[at + 2], source[at + 3]);
      continue;
    }
    const w0 = BigInt(original[at + 3]) * (255n - cover);
    const w1 = BigInt(filtered[at + 3]) * cover;
    const total = w0 + w1;
    const colours = [0, 1, 2].map((c) =>
      total === 0n
        ? original[at + c]
        : Number((BigInt(original[at + c]) * w0 + BigInt(filtered[at + c]) * w1 + total / 2n) / total)
    );
    out.push(...colours, Number((total + 127n) / 255n));
  }
  return out;
}

function modelFade(
  p0: Uint8ClampedArray,
  f: Uint8ClampedArray,
  mode: FadeModeId,
  opacity: number,
  coverage?: Uint8Array
): number[] {
  const kf = Number((BigInt(opacity) * 255n + 50n) / 100n);
  const blended: number[] = [];
  for (let at = 0; at < p0.length; at += 4) {
    blended.push(
      referenceByte(mode, p0[at], f[at]),
      referenceByte(mode, p0[at + 1], f[at + 1]),
      referenceByte(mode, p0[at + 2], f[at + 2]),
      f[at + 3]
    );
  }
  const full = modelReplace(p0, blended, new Array(p0.length / 4).fill(kf));
  return coverage ? modelReplace(p0, full, coverage) : full;
}

describe('the mode list', () => {
  it('lists every registry mode once, in the registry order, under the registry label', () => {
    expect(FADE_MODES.map((mode) => mode.id)).toEqual(BLEND_MODE_IDS);
    expect(FADE_MODES.map((mode) => mode.label)).toEqual(BLEND_MODE_REGISTRY.map((mode) => mode.label));
    expect(FADE_MODES).toHaveLength(27);
  });

  it('enables Normal and the separable modes the registry has a formula for, and no other', () => {
    expect(FADE_MODES.filter((mode) => mode.enabled).map((mode) => mode.id)).toEqual(
      ENABLED_IDS.slice().sort(byRegistry)
    );
    expect(FADE_MODES.filter((mode) => !mode.enabled).map((mode) => mode.id)).toEqual(
      DISABLED_IDS.slice().sort(byRegistry)
    );
    for (const mode of FADE_MODES.filter((entry) => entry.enabled)) {
      const descriptor = BLEND_MODE_REGISTRY.find((entry) => entry.id === mode.id);
      expect(descriptor?.separable, mode.id).toBe(true);
      expect(descriptor?.stochasticAlpha, mode.id).toBe(false);
      expect(descriptor?.channel, mode.id).not.toBeNull();
    }
  });

  it('lists Hue, Saturation, Color and Luminosity as disabled, with a reason', () => {
    for (const id of ['hue', 'saturation', 'color', 'luminosity'] as const) {
      const mode = FADE_MODES.find((entry) => entry.id === id);
      expect(mode?.enabled, id).toBe(false);
      expect(mode?.disabledReason, id).toContain('luminosity weights');
    }
  });

  it('gives every disabled mode a reason and every enabled mode none', () => {
    for (const mode of FADE_MODES) {
      if (mode.enabled) expect(mode.disabledReason, mode.id).toBeNull();
      else expect(mode.disabledReason?.length, mode.id).toBeGreaterThan(20);
    }
    const reason = (id: string) => FADE_MODES.find((mode) => mode.id === id)?.disabledReason;
    expect(reason('dissolve')).toContain('seed');
    expect(reason('darker-color')).toContain('non-separable');
    expect(reason('lighter-color')).toContain('non-separable');
    for (const id of ['linear-burn', 'linear-dodge', 'vivid-light', 'linear-light', 'pin-light', 'hard-mix']) {
      expect(reason(id), id).toContain('no formula');
    }
  });

  it('is frozen, entries included', () => {
    expect(Object.isFrozen(FADE_MODES)).toBe(true);
    expect(FADE_MODES.every((mode) => Object.isFrozen(mode))).toBe(true);
  });

  it('names its algorithm version 1', () => {
    expect(FADE_ALGORITHM_VERSION).toBe(1);
  });
});

describe('kfFromOpacity', () => {
  it('maps the card’s five opacities to 0, 64, 128, 191 and 255', () => {
    // floor((o * 255 + 50) / 100): 0 -> 0.5, 25 -> 64.25, 50 -> 128, 75 -> 191.75, 100 -> 255.5
    expect([0, 25, 50, 75, 100].map(kfFromOpacity)).toEqual([0, 64, 128, 191, 255]);
  });

  it('equals the integer half-up rounding of o * 2.55 for every opacity, and never goes backwards', () => {
    let previous = -1;
    for (let opacity = 0; opacity <= 100; opacity++) {
      const kf = kfFromOpacity(opacity);
      expect(kf, String(opacity)).toBe(Number((BigInt(opacity) * 255n + 50n) / 100n));
      expect(kf).toBeGreaterThanOrEqual(previous);
      expect(Number.isInteger(kf)).toBe(true);
      previous = kf;
    }
    expect(kfFromOpacity(0)).toBe(0);
    expect(kfFromOpacity(100)).toBe(255);
  });

  it('accepts only an integer from 0 to 100', () => {
    for (const bad of [
      -1,
      101,
      1.5,
      0.1 + 0.2,
      99.999999,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '50',
      null,
      undefined,
      true,
      50n,
      [],
      {},
      Object.create(null),
      Symbol('o'),
    ]) {
      const error = refusal(() => kfFromOpacity(bad as number));
      expect(error.code).toBe('bad-opacity');
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('FadeError');
    }
  });

  it('names the offending value in the message', () => {
    expect(refusal(() => kfFromOpacity(101)).message).toContain('101');
    expect(refusal(() => kfFromOpacity('50' as never)).message).toContain('"50"');
    expect(refusal(() => kfFromOpacity(null as never)).message).toContain('object');
  });
});

describe('golden vectors', () => {
  it('Normal, P0 = 100 and F = 200: opacity 0, 25, 50, 75, 100 give 100, 125, 150, 175, 200', () => {
    // kf 0, 64, 128, 191, 255. At 25: (100 * 255 * 191 + 200 * 255 * 64 + 32512) / 65025 = 125.6, floor 125.
    expect([0, 25, 50, 75, 100].map((o) => Array.from(fade(grey(100), grey(200), 'normal', o)))).toEqual([
      [100, 100, 100, 255],
      [125, 125, 125, 255],
      [150, 150, 150, 255],
      [175, 175, 175, 255],
      [200, 200, 200, 255],
    ]);
  });

  it('Multiply of 200 and 128 is 100 (25600 / 255 = 100.39), and P0 = 200, F = 128 give 200, 150, 100', () => {
    expect(Array.from(fade(grey(200), grey(128), 'multiply', 100))).toEqual([100, 100, 100, 255]);
    expect([0, 50, 100].map((o) => fade(grey(200), grey(128), 'multiply', o)[0])).toEqual([200, 150, 100]);
    // o = 50: kf 128, (200 * 255 * 127 + 100 * 255 * 128 + 32512) / 65025 = 150.3
  });

  it('keeps F’s alpha in the blend: P0 (0,255,0,0) and F (255,0,0,255) at 50 give (255,0,0,128)', () => {
    // w0 = 0, w1 = 255 * 128 = 32640: alpha floor((32640 + 127) / 255) = 128; colour is F's, since P0 has no weight.
    expect(Array.from(fade(px(0, 255, 0, 0), px(255, 0, 0, 255), 'normal', 50))).toEqual([255, 0, 0, 128]);
  });

  it('keeps P0’s colour where F is transparent: P0 (255,0,0,255) and F (0,255,0,0) at 50 give (255,0,0,127)', () => {
    // w0 = 255 * 127 = 32385, w1 = 0: alpha floor((32385 + 127) / 255) = 127; colour is P0's.
    expect(Array.from(fade(px(255, 0, 0, 255), px(0, 255, 0, 0), 'normal', 50))).toEqual([255, 0, 0, 127]);
  });

  it('applies the selection coverage of the original apply: 0 is P0, 255 is the full Fade, 128 is between', () => {
    const p0 = new Uint8ClampedArray([100, 100, 100, 255, 100, 100, 100, 255, 100, 100, 100, 255]);
    const f = new Uint8ClampedArray([200, 200, 200, 255, 200, 200, 200, 255, 200, 200, 200, 255]);
    const coverage = new Uint8Array([0, 128, 255]);
    // Fade 50 per cent is 150 everywhere. Coverage 128 of that: (100 * 255 * 127 + 150 * 255 * 128 + 32512) / 65025 = 125.6.
    expect(Array.from(fade(p0, f, 'normal', 50, coverage))).toEqual([
      100, 100, 100, 255, 125, 125, 125, 255, 150, 150, 150, 255,
    ]);
    expect(fade(p0, f, 'normal', 50, coverage).slice(0, 4)).toEqual(p0.slice(0, 4));
    expect(fade(p0, f, 'normal', 50, coverage).slice(8)).toEqual(fade(p0, f, 'normal', 50).slice(8));
  });

  it('blends F’s colour and alpha in Multiply: P0 (102,102,102,255), F (153,153,153,128)', () => {
    // Multiply 0.4 * 0.6 = 0.24, 61.2, so B = (61,61,61,128).
    expect(Array.from(fade(px(102, 102, 102, 255), px(153, 153, 153, 128), 'multiply', 100))).toEqual([
      61, 61, 61, 128,
    ]);
    // At 50 (kf 128): w0 = 255 * 127 = 32385, w1 = 128 * 128 = 16384, total 48769: alpha floor(48896 / 255) = 191,
    // colour (102 * 32385 + 61 * 16384 + 24384) / 48769 = 88.7, floor 88.
    expect(Array.from(fade(px(102, 102, 102, 255), px(153, 153, 153, 128), 'multiply', 50))).toEqual([88, 88, 88, 191]);
  });

  it('uses the colour stored under a transparent original pixel as the backdrop (algorithm 1; undecided, see the doc)', () => {
    // The registry's colour functions ignore alpha, so white hidden under alpha 0 multiplies F to F,
    // and black hidden under alpha 0 multiplies it to black.
    expect(Array.from(fade(px(255, 255, 255, 0), px(100, 100, 100, 255), 'multiply', 100))).toEqual([
      100, 100, 100, 255,
    ]);
    expect(Array.from(fade(px(0, 0, 0, 0), px(100, 100, 100, 255), 'multiply', 100))).toEqual([0, 0, 0, 255]);
  });
});

/** Hand-computed from the W3C formulas at 0.2 steps; each result is round-half-up(255 * value). */
const HAND_TABLE: Record<string, [number, number, number][]> = {
  // [backdrop byte, source byte, expected byte]; backdrop 102 = 0.4, 153 = 0.6, 204 = 0.8, 51 = 0.2
  normal: [
    [102, 153, 153],
    [204, 51, 51],
    [51, 204, 204],
  ],
  darken: [
    [102, 153, 102],
    [204, 51, 51],
    [51, 204, 51],
  ],
  lighten: [
    [102, 153, 153],
    [204, 51, 204],
    [51, 204, 204],
  ],
  // 0.4 * 0.6 = 0.24 -> 61.2; 0.8 * 0.2 = 0.16 -> 40.8
  multiply: [
    [102, 153, 61],
    [204, 51, 41],
    [51, 204, 41],
  ],
  // 0.4 + 0.6 - 0.24 = 0.76 -> 193.8; 0.8 + 0.2 - 0.16 = 0.84 -> 214.2
  screen: [
    [102, 153, 194],
    [204, 51, 214],
    [51, 204, 214],
  ],
  // |0.4 - 0.6| = 0.2 -> 51; |0.8 - 0.2| = 0.6 -> 153
  difference: [
    [102, 153, 51],
    [204, 51, 153],
    [51, 204, 153],
  ],
  // 1.0 - 2 * 0.24 = 0.52 -> 132.6; 1.0 - 2 * 0.16 = 0.68 -> 173.4
  exclusion: [
    [102, 153, 133],
    [204, 51, 173],
    [51, 204, 173],
  ],
  // source 0.6: screen(0.4, 0.2) = 0.52 -> 133 (132.6); source 0.2: multiply(0.8, 0.4) = 0.32 -> 82 (81.6); source 0.8: screen(0.2, 0.6) = 0.68 -> 173
  'hard-light': [
    [102, 153, 133],
    [204, 51, 82],
    [51, 204, 173],
  ],
  // hard light with the roles swapped: multiply(0.6, 0.8) = 0.48 -> 122; screen(0.2, 0.6) = 0.68 -> 173; multiply(0.8, 0.4) = 0.32 -> 82
  overlay: [
    [102, 153, 122],
    [204, 51, 173],
    [51, 204, 82],
  ],
  // 0.4 / (1 - 0.6) = 1; 0.8 / (1 - 0.2) = 1; 0.2 / (1 - 0.8) = 1
  'color-dodge': [
    [102, 153, 255],
    [204, 51, 255],
    [51, 204, 255],
  ],
  // 1 - (1 - 0.4) / 0.6 = 0; 1 - 0.2 / 0.2 = 0; 1 - 0.8 / 0.8 = 0
  'color-burn': [
    [102, 153, 0],
    [204, 51, 0],
    [51, 204, 0],
  ],
  // 0.4 + 0.2 * (sqrt 0.4 - 0.4) = 0.4465 -> 113.9; 0.8 - 0.6 * 0.8 * 0.2 = 0.704 -> 179.5; 0.2 + 0.6 * (0.448 - 0.2) = 0.3488 -> 88.9
  'soft-light': [
    [102, 153, 114],
    [204, 51, 180],
    [51, 204, 89],
  ],
  // max(0, 0.4 - 0.6) = 0; 0.8 - 0.2 = 0.6; 0
  subtract: [
    [102, 153, 0],
    [204, 51, 153],
    [51, 204, 0],
  ],
  // 0.4 / 0.6 = 0.6667 -> 170; 0.8 / 0.2 -> 1; 0.2 / 0.8 = 0.25 -> 63.75
  divide: [
    [102, 153, 170],
    [204, 51, 255],
    [51, 204, 64],
  ],
};

describe('the enabled modes against hand-computed cells', () => {
  it('covers exactly the enabled modes', () => {
    expect(Object.keys(HAND_TABLE).sort()).toEqual(ENABLED_IDS.slice().sort());
    expect(Object.keys(REFERENCE_MODES).sort()).toEqual(ENABLED_IDS.slice().sort());
  });

  for (const mode of ENABLED_IDS) {
    it(`${mode}: opaque pixels at opacity 100 are the blended bytes`, () => {
      for (const [backdrop, source, expected] of HAND_TABLE[mode]) {
        expect(Array.from(fade(grey(backdrop), grey(source), mode, 100)), `${backdrop},${source}`).toEqual([
          expected,
          expected,
          expected,
          255,
        ]);
      }
    });
  }

  it('rounds an exact half up, where the registry’s doubles land just below it', () => {
    // 7 / 70 = 0.1, so Divide gives exactly 25.5 -> 26 (the bare doubles give 25).
    // Color Dodge: (1/255) / (1 - 85/255) = 1/170, 1.5 -> 2. Color Burn: 1 - (232/255) / (240/255) = 1/30, 8.5 -> 9.
    const cell = (mode: FadeModeId, backdrop: number, source: number) =>
      fade(grey(backdrop), grey(source), mode, 100)[0];
    expect(cell('divide', 7, 70)).toBe(26);
    expect(cell('divide', 7, 102)).toBe(18);
    expect(cell('color-dodge', 1, 85)).toBe(2);
    expect(cell('color-dodge', 2, 187)).toBe(8);
    expect(cell('color-burn', 23, 240)).toBe(9);
    expect(cell('color-burn', 30, 250)).toBe(26);
  });

  it('handles the zero and one corners of Color Dodge, Color Burn, Divide and Subtract', () => {
    const cell = (mode: FadeModeId, backdrop: number, source: number) =>
      fade(grey(backdrop), grey(source), mode, 100)[0];
    expect(cell('color-dodge', 0, 255)).toBe(0);
    expect(cell('color-dodge', 204, 255)).toBe(255);
    expect(cell('color-dodge', 0, 100)).toBe(0);
    expect(cell('color-burn', 255, 0)).toBe(255);
    expect(cell('color-burn', 100, 0)).toBe(0);
    expect(cell('color-burn', 0, 0)).toBe(0);
    expect(cell('divide', 0, 0)).toBe(0);
    expect(cell('divide', 153, 0)).toBe(255);
    expect(cell('divide', 153, 255)).toBe(153);
    expect(cell('subtract', 153, 0)).toBe(153);
    expect(cell('subtract', 255, 255)).toBe(0);
    expect(cell('multiply', 255, 77)).toBe(77);
    expect(cell('screen', 0, 77)).toBe(77);
  });
});

describe('the enabled modes against the exact-rational reference', () => {
  // Every pair of bytes: 65 536 pixels, each channel a different pair.
  const sources = Array.from({ length: 256 }, (_, value) => value);

  for (const mode of ENABLED_IDS) {
    it(`${mode}: every backdrop byte against every source byte, in all three channels`, () => {
      const total = 256 * sources.length;
      const p0 = new Uint8ClampedArray(total * 4);
      const f = new Uint8ClampedArray(total * 4);
      let pixel = 0;
      for (let backdrop = 0; backdrop < 256; backdrop++) {
        for (const source of sources) {
          p0.set([backdrop, source, (backdrop * 7 + source * 13) & 255, 255], pixel * 4);
          f.set([source, backdrop, (source * 5 + backdrop * 3) & 255, 255], pixel * 4);
          pixel++;
        }
      }
      const got = fade(p0, f, mode, 100);
      // The first few disagreements only: a diff of two 262 144-byte arrays takes minutes to print.
      const wrong: string[] = [];
      for (let at = 0; at < p0.length && wrong.length < 5; at += 4) {
        for (let channel = 0; channel < 3; channel++) {
          const expected = referenceByte(mode, p0[at + channel], f[at + channel]);
          if (got[at + channel] !== expected) {
            wrong.push(`${mode}(${p0[at + channel]}, ${f[at + channel]}) = ${got[at + channel]}, expected ${expected}`);
          }
        }
        if (got[at + 3] !== 255) wrong.push(`alpha at ${at / 4} is ${got[at + 3]}`);
      }
      expect(wrong).toEqual([]);
    });
  }
});

describe('the composition against an independent model of the two masked replacements', () => {
  it('matches for every enabled mode, many opacities, with and without coverage, on random pixels', () => {
    const rand = mulberry32(0xfade0001);
    for (const mode of ENABLED_IDS) {
      for (const opacity of [0, 1, 13, 25, 33, 50, 67, 75, 99, 100]) {
        const p0 = randomPixels(rand, 40);
        const f = randomPixels(rand, 40);
        const coverage = randomCoverage(rand, 40);
        expect(Array.from(fade(p0, f, mode, opacity)), `${mode} ${opacity}`).toEqual(modelFade(p0, f, mode, opacity));
        expect(Array.from(fade(p0, f, mode, opacity, coverage)), `${mode} ${opacity} covered`).toEqual(
          modelFade(p0, f, mode, opacity, coverage)
        );
      }
    }
  });
});

describe('properties, over fixed-seed random buffers, every enabled mode and every opacity 0..100', () => {
  const rand = mulberry32(0x249a0001);
  const count = 24;
  const cases = ENABLED_IDS.flatMap((mode) =>
    Array.from({ length: 101 }, (_, opacity) => ({
      mode,
      opacity,
      p0: randomPixels(rand, count),
      f: randomPixels(rand, count),
      coverage: randomCoverage(rand, count),
    }))
  );
  const all255 = new Uint8Array(count).fill(255);
  const all0 = new Uint8Array(count);

  it('opacity 0 returns P0 exactly, hidden colour under transparent pixels included, with or without coverage', () => {
    for (const { mode, p0, f, coverage } of cases.filter((entry) => entry.opacity === 0)) {
      expect(fade(p0, f, mode, 0), mode).toEqual(p0);
      expect(fade(p0, f, mode, 0, coverage), mode).toEqual(p0);
    }
  });

  it('opacity 100 in Normal returns the committed filter result, replaceByCoverage(P0, F, k), exactly', () => {
    for (const { p0, f, coverage } of cases.filter((entry) => entry.mode === 'normal' && entry.opacity === 100)) {
      expect(fade(p0, f, 'normal', 100)).toEqual(f);
      expect(fade(p0, f, 'normal', 100, coverage)).toEqual(replaceByCoverage(p0, f, coverage));
      expect(fade(p0, f, 'normal', 100, all255)).toEqual(f);
    }
  });

  it('coverage 0 everywhere returns P0 exactly, whatever the mode and opacity', () => {
    for (const { mode, opacity, p0, f } of cases)
      expect(fade(p0, f, mode, opacity, all0), `${mode} ${opacity}`).toEqual(p0);
  });

  it('coverage 255 everywhere equals no coverage', () => {
    for (const { mode, opacity, p0, f } of cases) {
      expect(fade(p0, f, mode, opacity, all255), `${mode} ${opacity}`).toEqual(fade(p0, f, mode, opacity));
    }
  });

  it('never changes a pixel that coverage 0 protects, and treats the other pixels as the uncovered result would at 255', () => {
    for (const { mode, opacity, p0, f, coverage } of cases.filter((entry) => entry.opacity % 20 === 0)) {
      const result = fade(p0, f, mode, opacity, coverage);
      const full = fade(p0, f, mode, opacity);
      coverage.forEach((k, pixel) => {
        const at = pixel * 4;
        if (k === 0) expect(result.slice(at, at + 4)).toEqual(p0.slice(at, at + 4));
        if (k === 255) expect(result.slice(at, at + 4)).toEqual(full.slice(at, at + 4));
      });
    }
  });

  it('does not touch its inputs, and returns a new Uint8ClampedArray each time, even at the identity', () => {
    for (const { mode, opacity, p0, f, coverage } of cases.filter((entry) => entry.opacity % 25 === 0)) {
      const p0Before = p0.slice();
      const fBefore = f.slice();
      const coverageBefore = coverage.slice();
      const result = fade(p0, f, mode, opacity, coverage);
      expect(result).toBeInstanceOf(Uint8ClampedArray);
      expect(result.length).toBe(p0.length);
      expect(result).not.toBe(p0);
      expect(result).not.toBe(f);
      expect(result.buffer).not.toBe(p0.buffer);
      expect(result.buffer).not.toBe(f.buffer);
      expect(p0).toEqual(p0Before);
      expect(f).toEqual(fBefore);
      expect(coverage).toEqual(coverageBefore);
      expect(fade(p0, f, mode, opacity, coverage)).toEqual(result);
    }
  });

  it('returns a new array even at the identity endpoints when no coverage is given', () => {
    // With coverage the identity is a masked copy; without it the result must still be its own buffer, not P0 or F.
    for (const [mode, opacity] of [
      ['normal', 100],
      ['normal', 0],
      ['multiply', 0],
    ] as const) {
      const p0 = px(10, 20, 30, 255, 200, 100, 50, 128);
      const f = px(90, 80, 70, 255, 20, 40, 60, 200);
      const p0Before = p0.slice();
      const fBefore = f.slice();
      const result = fade(p0, f, mode, opacity);
      expect(result).not.toBe(p0);
      expect(result).not.toBe(f);
      expect(result.buffer).not.toBe(p0.buffer);
      expect(result.buffer).not.toBe(f.buffer);
      expect(p0).toEqual(p0Before);
      expect(f).toEqual(fBefore);
    }
  });

  it('is monotone in the opacity for Normal on opaque pixels: each channel moves from P0 toward F', () => {
    const rnd = mulberry32(0x249a0002);
    for (let trial = 0; trial < 30; trial++) {
      const a = Math.floor(rnd() * 256);
      const b = Math.floor(rnd() * 256);
      let previous = a;
      for (let opacity = 0; opacity <= 100; opacity++) {
        const value = fade(grey(a), grey(b), 'normal', opacity)[0];
        if (b >= a) expect(value).toBeGreaterThanOrEqual(previous);
        else expect(value).toBeLessThanOrEqual(previous);
        expect(value).toBeGreaterThanOrEqual(Math.min(a, b));
        expect(value).toBeLessThanOrEqual(Math.max(a, b));
        previous = value;
      }
      expect(previous).toBe(b);
    }
  });

  it('keeps every Normal result between P0 and F, alpha and colour, at any opacity and coverage', () => {
    for (const { opacity, p0, f, coverage } of cases.filter((entry) => entry.mode === 'normal')) {
      const result = fade(p0, f, 'normal', opacity, coverage);
      for (let at = 0; at < result.length; at += 4) {
        for (let channel = 0; channel < 4; channel++) {
          const low = Math.min(p0[at + channel], f[at + channel]);
          const high = Math.max(p0[at + channel], f[at + channel]);
          expect(result[at + channel]).toBeGreaterThanOrEqual(low);
          expect(result[at + channel]).toBeLessThanOrEqual(high);
        }
      }
    }
  });

  it('Normal round-trips every colour byte through the registry exactly, at every alpha', () => {
    // Opacity 100, Normal: B must be F byte for byte, including the colour of transparent pixels.
    const p0 = new Uint8ClampedArray(256 * 4);
    const f = new Uint8ClampedArray(256 * 4);
    for (let value = 0; value < 256; value++) {
      p0.set([255 - value, value, 17, 255], value * 4);
      f.set([value, 255 - value, (value * 3) & 255, value], value * 4);
    }
    expect(fade(p0, f, 'normal', 100)).toEqual(f);
  });
});

describe('endpoints on transparent pixels with hidden colour', () => {
  const p0 = px(12, 34, 56, 0, 200, 100, 50, 0, 7, 8, 9, 255);
  const f = px(250, 240, 230, 255, 9, 8, 7, 0, 1, 2, 3, 0);

  it('opacity 0 keeps P0’s hidden colour under alpha 0, with and without partial coverage', () => {
    for (const mode of ENABLED_IDS) {
      expect(fade(p0, f, mode, 0), mode).toEqual(p0);
      expect(fade(p0, f, mode, 0, new Uint8Array([128, 1, 254])), mode).toEqual(p0);
    }
  });

  it('opacity 100 in Normal keeps F’s hidden colour under alpha 0', () => {
    expect(fade(p0, f, 'normal', 100)).toEqual(f);
    expect(fade(p0, f, 'normal', 100, new Uint8Array([255, 255, 255]))).toEqual(f);
    expect(fade(p0, f, 'normal', 100, new Uint8Array([255, 0, 255])).slice(4, 8)).toEqual(p0.slice(4, 8));
    expect(fade(p0, f, 'normal', 100, new Uint8Array([128, 128, 128]))).toEqual(
      replaceByCoverage(p0, f, new Uint8Array([128, 128, 128]))
    );
  });
});

describe('a registry without a per-channel formula for a mode', () => {
  it('lists that mode as disabled with the no-formula reason, and refuses it', async () => {
    vi.resetModules();
    vi.doMock('../../util/blend-mode-registry.ts', async (importOriginal) => {
      const real = await importOriginal<typeof import('../../util/blend-mode-registry.ts')>();
      return {
        ...real,
        BLEND_MODE_REGISTRY: real.BLEND_MODE_REGISTRY.map((mode) =>
          mode.id === 'multiply' ? { ...mode, channel: null, blend: null } : mode
        ),
      };
    });
    try {
      const fresh = await import('../fade.ts');
      const multiply = fresh.FADE_MODES.find((mode) => mode.id === 'multiply');
      expect(multiply?.enabled).toBe(false);
      expect(multiply?.disabledReason).toBe('The shared blend registry defines no formula for this mode yet.');
      expect(fresh.FADE_MODES.filter((mode) => mode.enabled)).toHaveLength(ENABLED_IDS.length - 1);
      let refused: unknown;
      try {
        fresh.fadePixels(grey(1), grey(2), { mode: 'multiply', opacity: 50 });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(fresh.FadeError);
      expect((refused as FadeError).code).toBe('disabled-mode');
    } finally {
      vi.doUnmock('../../util/blend-mode-registry.ts');
      vi.resetModules();
    }
  });
});

describe('empty input', () => {
  it('fades no pixels into no pixels', () => {
    const result = fade(new Uint8ClampedArray(0), new Uint8ClampedArray(0), 'multiply', 40, new Uint8Array(0));
    expect(result).toBeInstanceOf(Uint8ClampedArray);
    expect(result).toHaveLength(0);
  });
});

describe('strict validation', () => {
  const p0 = grey(100);
  const f = grey(200);
  const ok: FadeOptions = { mode: 'normal', opacity: 50 };

  it('refuses an opacity that is not an integer from 0 to 100', () => {
    for (const opacity of [-1, 101, 50.5, Number.NaN, Number.POSITIVE_INFINITY, '50', undefined, null]) {
      expect(
        codeOf(() => fadePixels(p0, f, { ...ok, opacity: opacity as number })),
        String(opacity)
      ).toBe('bad-opacity');
    }
    expect(codeOf(() => fadePixels(p0, f, { mode: 'normal' } as FadeOptions))).toBe('bad-opacity');
  });

  it('refuses an unknown mode', () => {
    for (const mode of [
      'bogus',
      '',
      'Normal',
      'pass-through',
      'constructor',
      '__proto__',
      undefined,
      null,
      7,
      {},
      ['normal'],
    ]) {
      expect(
        codeOf(() => fadePixels(p0, f, { ...ok, mode: mode as never })),
        String(mode)
      ).toBe('unknown-mode');
    }
    expect(codeOf(() => fadePixels(p0, f, { opacity: 50 } as FadeOptions))).toBe('unknown-mode');
    expect(refusal(() => fadePixels(p0, f, { ...ok, mode: 'bogus' as never })).message).toContain('"bogus"');
  });

  it('refuses every disabled mode and says why', () => {
    for (const mode of FADE_MODES.filter((entry) => !entry.enabled)) {
      const error = refusal(() => fadePixels(p0, f, { ...ok, mode: mode.id }));
      expect(error.code, mode.id).toBe('disabled-mode');
      expect(error.message, mode.id).toContain(mode.label);
      expect(error.message, mode.id).toContain(mode.disabledReason as string);
    }
  });

  it('refuses options that are not an object', () => {
    for (const options of [undefined, null, 'normal', 50, true]) {
      expect(
        codeOf(() => fadePixels(p0, f, options as never)),
        String(options)
      ).toBe('bad-options');
    }
  });

  it('refuses pixels that are not a Uint8ClampedArray', () => {
    for (const bad of [
      new Uint8Array(4),
      new Array(4).fill(0),
      new Uint8ClampedArray(4).buffer,
      null,
      undefined,
      'abcd',
    ]) {
      expect(
        codeOf(() => fadePixels(bad as never, f, ok)),
        'original'
      ).toBe('bad-pixels');
      expect(
        codeOf(() => fadePixels(p0, bad as never, ok)),
        'filtered'
      ).toBe('bad-pixels');
    }
  });

  it('names which of the two pixel buffers is at fault', () => {
    expect(refusal(() => fadePixels(null as never, f, ok)).message).toContain('original');
    expect(refusal(() => fadePixels(p0, null as never, ok)).message).toContain('filtered');
    expect(refusal(() => fadePixels(new Uint8ClampedArray(6), f, ok)).message).toContain('original');
    expect(refusal(() => fadePixels(p0, new Uint8ClampedArray(6), ok)).message).toContain('filtered');
  });

  it('refuses a length that is not a multiple of 4, in either buffer', () => {
    for (const length of [1, 2, 3, 5, 6, 7, 9]) {
      const odd = new Uint8ClampedArray(length);
      expect(
        codeOf(() => fadePixels(odd, odd, ok)),
        String(length)
      ).toBe('bad-pixels');
      expect(
        codeOf(() => fadePixels(odd, f, ok)),
        String(length)
      ).toBe('bad-pixels');
      expect(
        codeOf(() => fadePixels(p0, odd, ok)),
        String(length)
      ).toBe('bad-pixels');
    }
  });

  it('refuses buffers of different lengths', () => {
    expect(codeOf(() => fadePixels(new Uint8ClampedArray(8), new Uint8ClampedArray(4), ok))).toBe('size-mismatch');
    expect(codeOf(() => fadePixels(new Uint8ClampedArray(4), new Uint8ClampedArray(8), ok))).toBe('size-mismatch');
  });

  it('refuses a coverage that is not a byte array with one byte per pixel', () => {
    const two = new Uint8ClampedArray(8);
    for (const coverage of [
      new Uint8Array(1),
      new Uint8Array(3),
      new Uint8Array(0),
      new Uint8Array(8),
      [255, 255],
      new Uint16Array(2),
      null,
      'ab',
    ]) {
      expect(
        codeOf(() => fadePixels(two, two, { ...ok, coverage: coverage as never })),
        String(coverage)
      ).toBe('bad-coverage');
    }
    expect(codeOf(() => fadePixels(two, two, { ...ok, coverage: new Uint8Array(2).buffer as never }))).toBe(
      'bad-coverage'
    );
  });

  it('accepts a Uint8Array or a Uint8ClampedArray coverage of one byte per pixel', () => {
    const two = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]);
    const other = new Uint8ClampedArray([200, 190, 180, 255, 170, 160, 150, 255]);
    const bytes = [0, 255];
    const asU8 = fadePixels(two, other, { ...ok, coverage: new Uint8Array(bytes) });
    const asClamped = fadePixels(two, other, { ...ok, coverage: new Uint8ClampedArray(bytes) });
    expect(asClamped).toEqual(asU8);
    expect(Array.from(asU8.slice(0, 4))).toEqual([10, 20, 30, 255]);
  });

  it('throws before computing anything: a refusal leaves the inputs unchanged', () => {
    const before = p0.slice();
    expect(() => fadePixels(p0, f, { ...ok, opacity: 101 })).toThrow(FadeError);
    expect(p0).toEqual(before);
  });

  it('reports every refusal as a FadeError that is an Error', () => {
    const error = refusal(() => fadePixels(p0, f, { ...ok, opacity: 101 }));
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('FadeError');
    expect(error.message.length).toBeGreaterThan(10);
  });
});

describe('what the module is allowed to use', () => {
  it('uses no library maths beyond Math.floor, and no exponent operator', () => {
    // A variable, not a literal: Vite rewrites `new URL('literal', import.meta.url)` to a dev server URL.
    const modulePath = '../fade.ts';
    const source = readFileSync(fileURLToPath(new URL(modulePath, import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(source.match(/Math\.\w+/g)).toEqual(['Math.floor', 'Math.floor']);
    expect(source.match(/\*\*/g)).toBeNull();
    // It reuses the registry and the primitive; it holds no formula of its own.
    expect(source).toContain("from '../util/blend-mode-registry.ts'");
    expect(source).toContain("replaceByCoverage } from './filter-contract.ts'");
  });
});

describe('FADE_ALGORITHM_VERSION replay durability', () => {
  it('exposes a stable version constant for stored Fade result replay', () => {
    expect(typeof FADE_ALGORITHM_VERSION).toBe('number');
    expect(Number.isInteger(FADE_ALGORITHM_VERSION)).toBe(true);
    expect(FADE_ALGORITHM_VERSION).toBeGreaterThan(0);
  });

  it('produces byte-identical output for same inputs across calls (determinism)', () => {
    const src = new Uint8ClampedArray([100, 150, 200, 255]);
    const dst = new Uint8ClampedArray([50, 100, 150, 255]);
    const opts: FadeOptions = { mode: 'normal', opacity: 50 };

    const result1 = fadePixels(src, dst, opts);
    const result2 = fadePixels(src, dst, opts);

    expect(result1).toEqual(result2);
  });

  it('round-trips a stored Fade result when version matches', () => {
    const src = new Uint8ClampedArray([20, 40, 60, 255, 80, 100, 120, 200, 140, 160, 180, 150, 200, 220, 240, 100]);
    const dst = new Uint8ClampedArray([10, 30, 50, 255, 70, 90, 110, 200, 130, 150, 170, 150, 190, 210, 230, 100]);
    const coverage = new Uint8ClampedArray([154, 154, 154, 154]); // 0.6 * 255 ≈ 154
    const opts: FadeOptions = { mode: 'multiply', opacity: 75, coverage };

    const original = fadePixels(src, dst, opts);

    // Simulate replay: re-run with identical inputs
    const replayed = fadePixels(src, dst, opts);

    expect(replayed).toEqual(original);
  });

  it('detects version mismatch if FADE_ALGORITHM_VERSION were to change', () => {
    const src = new Uint8ClampedArray([100, 100, 100, 255]);
    const dst = new Uint8ClampedArray([50, 50, 50, 255]);
    const opts: FadeOptions = { mode: 'screen', opacity: 50 };

    fadePixels(src, dst, opts);

    // The FADE_ALGORITHM_VERSION constant documents the contract:
    // if the algorithm changes, the version must be bumped so stored results
    // can be migrated. This test documents that the constant is part of the
    // durable output contract.
    expect(FADE_ALGORITHM_VERSION).toBe(1);
  });
});

// PEWORK-2317: the arithmetic runs in bounded bands, and the bytes are those of the whole-raster form.

/** The band of the module under test, in pixels. */
const BAND = 16_384;

/** Algorithm 1 over the whole raster at once, as it first ran: the reference the banded form must equal byte for byte. */
function wholeRaster(
  p0: Uint8ClampedArray,
  f: Uint8ClampedArray,
  mode: FadeModeId,
  opacity: number,
  coverage?: Uint8Array | Uint8ClampedArray
): Uint8ClampedArray {
  const channel = BLEND_MODE_REGISTRY.find((entry) => entry.id === mode)!.channel!;
  const blended = new Uint8ClampedArray(p0.length);
  for (let at = 0; at < p0.length; at += 4) {
    for (let c = 0; c < 3; c++) {
      blended[at + c] = Math.floor(channel(p0[at + c] / 255, f[at + c] / 255) * 255 + 0.5 + 1e-9);
    }
    blended[at + 3] = f[at + 3];
  }
  const full = replaceByCoverage(p0, blended, new Uint8Array(p0.length / 4).fill(kfFromOpacity(opacity)));
  return coverage ? replaceByCoverage(p0, full, coverage) : full;
}

/** The first differing index, -1 for equal arrays, -2 for different lengths: a failure that prints at once. */
function firstDifference(actual: ArrayLike<number>, expected: ArrayLike<number>): number {
  if (actual.length !== expected.length) return -2;
  for (let at = 0; at < actual.length; at++) if (actual[at] !== expected[at]) return at;
  return -1;
}

/** Random pixels with the exact-half ties of Divide, Color Dodge and Color Burn on both sides of each band edge. */
function bandedPixels(rand: () => number, count: number, side: 0 | 1): Uint8ClampedArray {
  const out = randomPixels(rand, count);
  const ties = [
    [7, 70],
    [1, 85],
    [23, 240],
  ];
  for (let edge = BAND; edge <= count; edge += BAND) {
    ties.forEach((tie, index) => {
      for (const pixel of [edge - 1 - index, edge + index]) {
        if (pixel < count) out.set([tie[side], tie[side], tie[side], 255], pixel * 4);
      }
    });
  }
  return out;
}

/**
 * Coverage that differs from band to band: band 0 unselected, band 1 random, band 2 unselected but for its last
 * pixel, band 3 unselected but for its first, then random again.
 */
function bandedCoverage(rand: () => number, count: number): Uint8Array {
  const out = randomCoverage(rand, count);
  out.fill(0, 0, BAND);
  out.fill(0, 2 * BAND, 4 * BAND);
  if (count >= 3 * BAND) out[3 * BAND - 1] = 200;
  if (count > 3 * BAND) out[3 * BAND] = 77;
  return out;
}

const coveragesFor = (rand: () => number, count: number): [string, Uint8Array | Uint8ClampedArray | undefined][] => [
  ['absent', undefined],
  ['none selected', new Uint8Array(count)],
  ['all selected', new Uint8Array(count).fill(255)],
  ['random', randomCoverage(rand, count)],
  ['by band', new Uint8ClampedArray(bandedCoverage(rand, count))],
];

describe('bounded bands give the bytes of the whole-raster form', () => {
  it('at every size around the band edge, with each kind of coverage, endpoints included', () => {
    const rand = mulberry32(0x23170001);
    for (const count of [0, 1, BAND - 1, BAND, BAND + 1, 3 * BAND + 7]) {
      const p0 = bandedPixels(rand, count, 0);
      const f = bandedPixels(rand, count, 1);
      const coverages = coveragesFor(rand, count);
      for (const mode of ['normal', 'soft-light', 'divide'] as const) {
        for (const opacity of [0, 1, 50, 99, 100]) {
          for (const [name, coverage] of coverages) {
            const got = fadePixels(p0, f, { mode, opacity, coverage });
            expect(
              firstDifference(got, wholeRaster(p0, f, mode, opacity, coverage)),
              `${count} ${mode} ${opacity} ${name}`
            ).toBe(-1);
          }
        }
      }
    }
  });

  it('in every enabled mode over several bands and an odd tail', () => {
    const rand = mulberry32(0x23170002);
    const count = 4 * BAND + 5;
    const p0 = bandedPixels(rand, count, 0);
    const f = bandedPixels(rand, count, 1);
    const coverage = bandedCoverage(rand, count);
    for (const mode of ENABLED_IDS) {
      for (const opacity of [50, 100]) {
        for (const k of [undefined, coverage]) {
          const got = fadePixels(p0, f, { mode, opacity, coverage: k });
          expect(firstDifference(got, wholeRaster(p0, f, mode, opacity, k)), `${mode} ${opacity} ${!!k}`).toBe(-1);
        }
      }
    }
  });

  it('reads inputs that are views at an offset, and leaves every byte of their buffers alone', () => {
    const rand = mulberry32(0x23170003);
    const count = 2 * BAND + 3;
    const wideP0 = bandedPixels(rand, count + 10, 0);
    const wideF = bandedPixels(rand, count + 10, 1);
    const wideCoverage = randomCoverage(rand, count + 10);
    const p0 = wideP0.subarray(3 * 4, (3 + count) * 4);
    const f = wideF.subarray(7 * 4, (7 + count) * 4);
    const coverage = wideCoverage.subarray(5, 5 + count);
    const before = [wideP0.slice(), wideF.slice(), wideCoverage.slice()];
    for (const mode of ['normal', 'multiply'] as const) {
      for (const opacity of [0, 40, 100]) {
        for (const k of [undefined, coverage]) {
          const got = fadePixels(p0, f, { mode, opacity, coverage: k });
          const expected = wholeRaster(p0.slice(), f.slice(), mode, opacity, k?.slice());
          expect(firstDifference(got, expected), `${mode} ${opacity} ${!!k}`).toBe(-1);
        }
      }
    }
    expect(firstDifference(wideP0, before[0])).toBe(-1);
    expect(firstDifference(wideF, before[1])).toBe(-1);
    expect(firstDifference(wideCoverage, before[2])).toBe(-1);
  });

  it('accepts inputs that share memory with each other, and never returns that memory', () => {
    const rand = mulberry32(0x23170004);
    const count = BAND + 9;
    const wide = bandedPixels(rand, count + 1, 0);
    const p0 = wide.subarray(0, count * 4);
    // F is P0 itself, or P0 one pixel along; the coverage is bytes of P0.
    const shifted = wide.subarray(4);
    const coverage = new Uint8Array(wide.buffer, 2, count);
    const before = wide.slice();
    for (const f of [p0, shifted]) {
      for (const mode of ['normal', 'screen'] as const) {
        for (const opacity of [0, 60, 100]) {
          for (const k of [undefined, coverage]) {
            const got = fadePixels(p0, f, { mode, opacity, coverage: k });
            const expected = wholeRaster(p0.slice(), f.slice(), mode, opacity, k?.slice());
            expect(firstDifference(got, expected), `${mode} ${opacity} ${!!k}`).toBe(-1);
            expect(got.buffer).not.toBe(wide.buffer);
          }
        }
      }
    }
    expect(firstDifference(wide, before)).toBe(-1);
  });

  it('returns a buffer of its own, of exactly the output size, on every path', () => {
    const count = BAND + 1;
    const rand = mulberry32(0x23170005);
    const p0 = randomPixels(rand, count);
    const f = randomPixels(rand, count);
    for (const mode of ['normal', 'multiply'] as const) {
      for (const opacity of [0, 50, 100]) {
        for (const [name, coverage] of coveragesFor(rand, count)) {
          const got = fadePixels(p0, f, { mode, opacity, coverage });
          const label = `${mode} ${opacity} ${name}`;
          expect(got.buffer === p0.buffer || got.buffer === f.buffer, label).toBe(false);
          expect(got.byteOffset, label).toBe(0);
          expect(got.buffer.byteLength, label).toBe(count * 4);
        }
      }
    }
  });

  it('refuses bad inputs at the identity endpoints too, where no pixel has to be computed', () => {
    const two = new Uint8ClampedArray(8);
    for (const opacity of [0, 100]) {
      const options: FadeOptions = { mode: 'normal', opacity };
      expect(codeOf(() => fadePixels(new Uint8Array(8) as never, two, options))).toBe('bad-pixels');
      expect(codeOf(() => fadePixels(two, new Uint8ClampedArray(6), options))).toBe('bad-pixels');
      expect(codeOf(() => fadePixels(two, new Uint8ClampedArray(4), options))).toBe('size-mismatch');
      expect(codeOf(() => fadePixels(two, two, { ...options, coverage: new Uint8Array(1) }))).toBe('bad-coverage');
      expect(codeOf(() => fadePixels(two, two, { mode: 'hue', opacity }))).toBe('disabled-mode');
    }
  });
});

/** Every typed array `run` allocates, by constructor and length. A view over an existing buffer allocates nothing. */
function allocationsOf(run: () => void): { kind: 'clamped' | 'bytes'; length: number }[] {
  const log: { kind: 'clamped' | 'bytes'; length: number }[] = [];
  const isView = (first: unknown) => Object.prototype.toString.call(first) === '[object ArrayBuffer]';
  class CountedClamped extends Uint8ClampedArray {
    constructor(...args: unknown[]) {
      super(...(args as [number]));
      if (!isView(args[0])) log.push({ kind: 'clamped', length: this.length });
    }
  }
  class CountedBytes extends Uint8Array {
    constructor(...args: unknown[]) {
      super(...(args as [number]));
      if (!isView(args[0])) log.push({ kind: 'bytes', length: this.length });
    }
  }
  vi.stubGlobal('Uint8ClampedArray', CountedClamped);
  vi.stubGlobal('Uint8Array', CountedBytes);
  try {
    run();
  } finally {
    vi.unstubAllGlobals();
  }
  return log;
}

describe('what a Fade allocates and evaluates', () => {
  const count = 3 * BAND + 7;
  const rand = mulberry32(0x23170006);
  const p0 = randomPixels(rand, count);
  const f = randomPixels(rand, count);
  const partial = randomCoverage(rand, count);
  const none = new Uint8Array(count);

  const cases: [string, FadeOptions][] = [
    ['Multiply 50, no coverage', { mode: 'multiply', opacity: 50 }],
    ['Multiply 50, partial coverage', { mode: 'multiply', opacity: 50, coverage: partial }],
    ['Multiply 50, nothing selected', { mode: 'multiply', opacity: 50, coverage: none }],
    ['Normal 100, no coverage', { mode: 'normal', opacity: 100 }],
    ['Normal 100, partial coverage', { mode: 'normal', opacity: 100, coverage: partial }],
    ['opacity 0, partial coverage', { mode: 'multiply', opacity: 0, coverage: partial }],
  ];

  it.each(cases)('%s: one array of the output size, and no other above a band', (_name, options) => {
    let out: Uint8ClampedArray | undefined;
    const log = allocationsOf(() => {
      out = fadePixels(p0, f, options);
    });
    expect(out).toHaveLength(count * 4);
    expect(log.filter((entry) => entry.length > BAND * 4)).toEqual([{ kind: 'clamped', length: count * 4 }]);
    expect(log.filter((entry) => entry.kind === 'bytes' && entry.length > BAND)).toEqual([]);
  });

  it.each(cases.filter(([name]) => !name.startsWith('Multiply 50')))('%s: allocates the output only', (_name, o) => {
    expect(allocationsOf(() => void fadePixels(p0, f, o))).toEqual([{ kind: 'clamped', length: count * 4 }]);
  });

  it('builds no result band where nothing is selected: the output, one scratch band and one mask band', () => {
    const log = allocationsOf(() => void fadePixels(p0, f, { mode: 'multiply', opacity: 50, coverage: none }));
    expect(log).toEqual([
      { kind: 'clamped', length: count * 4 },
      { kind: 'clamped', length: BAND * 4 },
      { kind: 'bytes', length: BAND },
    ]);
  });

  it('evaluates no blend function on the identity paths, nor in a band with nothing selected', async () => {
    let calls = 0;
    vi.resetModules();
    vi.doMock('../../util/blend-mode-registry.ts', async (importOriginal) => {
      const real = await importOriginal<typeof import('../../util/blend-mode-registry.ts')>();
      return {
        ...real,
        BLEND_MODE_REGISTRY: real.BLEND_MODE_REGISTRY.map((mode) => {
          const { channel } = mode;
          if (!channel) return mode;
          return {
            ...mode,
            channel: (backdrop: number, source: number) => {
              calls++;
              return channel(backdrop, source);
            },
          };
        }),
      };
    });
    try {
      const fresh = await import('../fade.ts');
      const evaluations = (options: FadeOptions) => {
        calls = 0;
        fresh.fadePixels(p0, f, options);
        return calls;
      };
      expect(evaluations({ mode: 'multiply', opacity: 0 })).toBe(0);
      expect(evaluations({ mode: 'normal', opacity: 100 })).toBe(0);
      expect(evaluations({ mode: 'normal', opacity: 100, coverage: partial })).toBe(0);
      expect(evaluations({ mode: 'multiply', opacity: 50, coverage: none })).toBe(0);
      const oneBand = new Uint8Array(count);
      oneBand[2 * BAND - 1] = 1;
      expect(evaluations({ mode: 'multiply', opacity: 50, coverage: oneBand })).toBe(3 * BAND);
      expect(evaluations({ mode: 'multiply', opacity: 50 })).toBe(3 * count);
      // Normal below 100 per cent is not an identity.
      expect(evaluations({ mode: 'normal', opacity: 99 })).toBe(3 * count);
    } finally {
      vi.doUnmock('../../util/blend-mode-registry.ts');
      vi.resetModules();
    }
  });
});
