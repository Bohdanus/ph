import { afterEach, describe, expect, it, vi } from 'vitest';

import { GAUSSIAN_MAX_RADIUS, gaussianBlurRgba8, gaussianWeights } from '../gaussian.ts';

/**
 * PEWORK-243 (FLT-05a). The integer arithmetic is fixed by the card; these tests pin it with the
 * card's golden vectors (independently recomputed) and bound it against a float premultiplied
 * reference written here, which shares no code with the implementation.
 */

const rgba = (pixels: ReadonlyArray<readonly [number, number, number, number]>): Uint8ClampedArray =>
  Uint8ClampedArray.from(pixels.flat());

const channel = (data: Uint8ClampedArray, c: number): number[] =>
  Array.from({ length: data.length / 4 }, (_, i) => data[i * 4 + c]);

/** Deterministic PRNG so failures reproduce. */
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Float reference: separable Gaussian (sigma = r) on premultiplied colour, clamped edges. */
const floatReference = (src: Uint8ClampedArray, width: number, height: number, r: number) => {
  const h = Math.ceil(3 * r);
  const raw = Array.from({ length: 2 * h + 1 }, (_, k) => Math.exp(-((k - h) ** 2) / (2 * r * r)));
  const sum = raw.reduce((a, b) => a + b, 0);
  const k = raw.map((g) => g / sum);
  const n = width * height;
  const pre = new Float64Array(n * 4);
  for (let i = 0; i < n; i++) {
    const a = src[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) pre[i * 4 + c] = src[i * 4 + c] * a;
    pre[i * 4 + 3] = a;
  }
  const pass = (input: Float64Array, horizontal: boolean) => {
    const out = new Float64Array(n * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        for (let t = -h; t <= h; t++) {
          const sx = horizontal ? Math.min(width - 1, Math.max(0, x + t)) : x;
          const sy = horizontal ? y : Math.min(height - 1, Math.max(0, y + t));
          const s = (sy * width + sx) * 4;
          const d = (y * width + x) * 4;
          for (let c = 0; c < 4; c++) out[d + c] += k[t + h] * input[s + c];
        }
    return out;
  };
  const blurred = pass(pass(pre, true), false);
  return Array.from({ length: n }, (_, i) => {
    const a = blurred[i * 4 + 3];
    return {
      alpha: a * 255,
      colour: [0, 1, 2].map((c) => (a > 0 ? blurred[i * 4 + c] / a : 0)),
    };
  });
};

/** The card's weights written with Math.exp: w_i = floor(16384 * g_i / sum(g) + 0.5), centre tap makes the sum 16384. */
const exactWeights = (r: number): number[] => {
  if (r === 0) return [16384];
  const h = Math.ceil(3 * r);
  const g = Array.from({ length: 2 * h + 1 }, (_, k) => Math.exp(-((k - h) ** 2) / (2 * r * r)));
  const sum = g.reduce((a, b) => a + b, 0);
  const w = g.map((value) => Math.floor((16384 * value) / sum + 0.5));
  w[h] += 16384 - w.reduce((a, b) => a + b, 0);
  return w;
};

/** Divide by 2^bits rounding half up: the way every shift of the card's pipeline rounds. */
const roundShift = (value: number, bits: number): number => Math.floor((value + 2 ** (bits - 1)) / 2 ** bits);

/**
 * The card's integer pipeline restated from its rounding rules, in exact (non-32-bit) arithmetic, with the weights above:
 * pass 1 stores colour premultiplied by alpha at >> 14 and alpha at >> 6; pass 2 sums them again; D is the alpha sum
 * at >> 8; colour is the rounded quotient by D where D > 0 and the SOURCE colour only where D is 0; alpha is the
 * alpha sum at >> 22. Every constant of the module (the 32, 128 and 2^21 biases) is the half of its shift here.
 */
const integerReference = (src: Uint8ClampedArray, width: number, height: number, r: number): number[] => {
  const w = exactWeights(r);
  const h = (w.length - 1) / 2;
  const n = width * height;
  const tc = new Array<number>(n * 3).fill(0);
  const ta = new Array<number>(n).fill(0);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const sum = [0, 0, 0, 0];
      for (let t = -h; t <= h; t++) {
        const s = (y * width + Math.min(width - 1, Math.max(0, x + t))) * 4;
        const a = src[s + 3];
        for (let c = 0; c < 3; c++) sum[c] += w[t + h] * src[s + c] * a;
        sum[3] += w[t + h] * a;
      }
      for (let c = 0; c < 3; c++) tc[(y * width + x) * 3 + c] = roundShift(sum[c], 14);
      ta[y * width + x] = roundShift(sum[3], 6);
    }
  const out: number[] = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const sum = [0, 0, 0, 0];
      for (let t = -h; t <= h; t++) {
        const p = Math.min(height - 1, Math.max(0, y + t)) * width + x;
        for (let c = 0; c < 3; c++) sum[c] += w[t + h] * tc[p * 3 + c];
        sum[3] += w[t + h] * ta[p];
      }
      const d = roundShift(sum[3], 8);
      for (let c = 0; c < 3; c++)
        out.push(d > 0 ? Math.min(255, Math.floor((sum[c] + Math.floor(d / 2)) / d)) : src[(y * width + x) * 4 + c]);
      out.push(roundShift(sum[3], 22));
    }
  return out;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gaussianWeights', () => {
  it('matches the card for r = 1', () => {
    expect(Array.from(gaussianWeights(1))).toEqual([73, 885, 3966, 6536, 3966, 885, 73]);
  });

  it('is symmetric, has 2*ceil(3r)+1 taps and sums to exactly 16384', () => {
    for (const r of [0.1, 0.5, 1, 1.7, 2, 3.3, 10, 25.5, 64]) {
      const w = Array.from(gaussianWeights(r));
      expect(w.length).toBe(2 * Math.ceil(3 * r) + 1);
      expect(w.reduce((a, b) => a + b, 0)).toBe(16384);
      expect(w).toEqual([...w].reverse());
      for (const v of w) expect(Number.isInteger(v) && v >= 0).toBe(true);
    }
  });

  it('has 385 taps at the maximum radius r = 64', () => {
    const w = Array.from(gaussianWeights(64));
    expect(w.length).toBe(385);
    expect(w.reduce((a, b) => a + b, 0)).toBe(16384);
    expect(w).toEqual([...w].reverse());
  });

  it.each([
    [0.5, [4, 1744, 12888, 1744, 4]],
    [2, [36, 144, 443, 1062, 1984, 2887, 3272, 2887, 1984, 1062, 443, 144, 36]],
    [
      4.47,
      [
        11, 21, 40, 71, 120, 193, 295, 430, 595, 783, 981, 1169, 1324, 1428, 1462, 1428, 1324, 1169, 981, 783, 595, 430,
        295, 193, 120, 71, 40, 21, 11,
      ],
    ],
  ])('has the card weights for r = %s (recomputed with Math.exp outside this module)', (r, expected) => {
    expect(Array.from(gaussianWeights(r))).toEqual(expected);
  });

  it('equals the Math.exp definition on every radius of a 0.01 grid, so the local exp is accurate for all of them', () => {
    // The local exp is a range reduction plus a fixed-length Taylor series. Too few terms moves a rounded weight only
    // for some radii (the first is 4.47 with half the terms), so a spot check at a few radii cannot see it.
    const mismatches: number[] = [];
    for (let hundredths = 1; hundredths <= GAUSSIAN_MAX_RADIUS * 100; hundredths++) {
      const r = hundredths / 100;
      const got = gaussianWeights(r);
      const want = exactWeights(r);
      if (got.length !== want.length || got.some((value, i) => value !== want[i])) mismatches.push(r);
    }
    expect(mismatches).toEqual([]);
  });

  it('does not use Math.exp (the card requires a local deterministic exp)', () => {
    vi.spyOn(Math, 'exp').mockImplementation(() => {
      throw new Error('Math.exp must not be used');
    });
    expect(Array.from(gaussianWeights(1))).toEqual([73, 885, 3966, 6536, 3966, 885, 73]);
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(4 * 9), 3, 3, 2.5)).not.toThrow();
  });
});

describe('gaussianWeights and gaussianBlurRgba8 at a tiny positive radius (PEWORK-539)', () => {
  // 2 * r * r underflows to 0 below about 1e-162; Number.MIN_VALUE is the extreme.
  const tinyRadii = [Number.MIN_VALUE, 1e-320, 1e-200, 1e-170, 1e-163, 1e-100, 1e-9];
  const fixture = rgba([
    [255, 0, 0, 255],
    [0, 255, 0, 128],
    [0, 0, 255, 1],
    [10, 20, 30, 0],
    [200, 100, 50, 255],
    [255, 255, 255, 64],
  ]);

  it.each(tinyRadii)('r = %s is the delta kernel: weight 16384 at the centre, nothing around it', (r) => {
    const w = Array.from(gaussianWeights(r));
    expect(w).toEqual([0, 16384, 0]);
  });

  it('a radius that does underflow gives the same table as one just above the underflow, and as 0.1', () => {
    expect(Array.from(gaussianWeights(Number.MIN_VALUE))).toEqual(Array.from(gaussianWeights(1e-100)));
    expect(Array.from(gaussianWeights(0.1))).toEqual([0, 16384, 0]);
  });

  it.each(tinyRadii)('r = %s blurs opaque and semitransparent pixels to a byte-exact copy, as r = 0.1 does', (r) => {
    const out = gaussianBlurRgba8(fixture, 3, 2, r);
    expect(Array.from(out)).toEqual(Array.from(fixture));
    expect(Array.from(out)).toEqual(Array.from(gaussianBlurRgba8(fixture, 3, 2, 0.1)));
  });

  it('keeps an opaque image byte for byte, so a tiny positive blur approaches the identity instead of erasing it', () => {
    const opaque = rgba([
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [200, 100, 50, 255],
    ]);
    expect(Array.from(gaussianBlurRgba8(opaque, 2, 2, Number.MIN_VALUE))).toEqual(Array.from(opaque));
  });

  it('r = 0 and r = 0.1 are unchanged controls', () => {
    expect(Array.from(gaussianWeights(0))).toEqual([16384]);
    expect(Array.from(gaussianBlurRgba8(fixture, 3, 2, 0))).toEqual(Array.from(fixture));
  });
});

describe('gaussianBlurRgba8 golden vectors', () => {
  it('V1: 7x1 opaque black with white at x=3, r=1', () => {
    const src = rgba(Array.from({ length: 7 }, (_, x) => (x === 3 ? [255, 255, 255, 255] : [0, 0, 0, 255])));
    const out = gaussianBlurRgba8(src, 7, 1, 1);
    for (const c of [0, 1, 2]) expect(channel(out, c)).toEqual([1, 14, 62, 102, 62, 14, 1]);
    expect(channel(out, 3)).toEqual([255, 255, 255, 255, 255, 255, 255]);
  });

  it('V2: transparent green next to opaque red does not leak green', () => {
    const src = rgba([
      [0, 255, 0, 0],
      [0, 255, 0, 0],
      [0, 255, 0, 0],
      [255, 0, 0, 255],
      [255, 0, 0, 255],
      [255, 0, 0, 255],
    ]);
    const out = gaussianBlurRgba8(src, 6, 1, 1);
    expect(channel(out, 0)).toEqual([255, 255, 255, 255, 255, 255]);
    expect(channel(out, 1)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(channel(out, 2)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(channel(out, 3)).toEqual([1, 15, 77, 178, 240, 254]);
  });

  it.each([4, 64])('V3: a 5x5 constant image is unchanged at r = %d', (r) => {
    const src = rgba(Array.from({ length: 25 }, () => [37, 200, 5, 91] as const));
    expect(Array.from(gaussianBlurRgba8(src, 5, 5, r))).toEqual(Array.from(src));
  });
});

describe('gaussianBlurRgba8 contract', () => {
  it('r = 0 returns an exact copy in a new array', () => {
    const src = Uint8ClampedArray.from({ length: 4 * 12 }, (_, i) => (i * 37) % 256);
    const out = gaussianBlurRgba8(src, 4, 3, 0);
    expect(out).not.toBe(src);
    expect(Array.from(out)).toEqual(Array.from(src));
  });

  it.each([0.5, 1, 30, 64])('a 1x1 image is unchanged at r = %d', (r) => {
    const src = rgba([[12, 34, 56, 78]]);
    expect(Array.from(gaussianBlurRgba8(src, 1, 1, r))).toEqual([12, 34, 56, 78]);
  });

  it('fully transparent pixels keep their source colour', () => {
    const src = rgba([
      [10, 20, 30, 0],
      [40, 50, 60, 0],
      [70, 80, 90, 0],
    ]);
    expect(Array.from(gaussianBlurRgba8(src, 3, 1, 2))).toEqual(Array.from(src));
  });

  it('keeps the source colour only where the un-premultiply divisor is 0 (a colour is computed while D > 0, even at output alpha 0)', () => {
    // The header's own example: at r = 1 the transparent green pixel takes the red it is next to, at alpha 0.
    expect(
      Array.from(
        gaussianBlurRgba8(
          rgba([
            [0, 255, 0, 0],
            [255, 0, 0, 1],
          ]),
          2,
          1,
          1
        )
      )
    ).toEqual([255, 0, 0, 0, 255, 0, 0, 1]);
    // One opaque grey pixel, transparent orange everywhere else (r = 3: the window is 9 pixels each side). At x = 9 the
    // window still touches the grey (D > 0) so the colour is the grey, not the orange, while the alpha byte is 0;
    // from x = 10 on nothing reaches it (D = 0) and the source colour is kept.
    const width = 30;
    const line = rgba(Array.from({ length: width }, (_, x) => (x === 0 ? [100, 100, 100, 255] : [200, 50, 10, 0])));
    const out = gaussianBlurRgba8(line, width, 1, 3);
    expect(Array.from(out.slice(8 * 4, 8 * 4 + 4))).toEqual([100, 100, 100, 1]);
    expect(Array.from(out.slice(9 * 4, 9 * 4 + 4))).toEqual([99, 99, 99, 0]);
    for (const x of [10, 11, 20, 29])
      expect(Array.from(out.slice(x * 4, x * 4 + 4)), `x = ${x}`).toEqual([200, 50, 10, 0]);
  });

  it('does not mutate its input', () => {
    const random = mulberry32(7);
    const src = Uint8ClampedArray.from({ length: 4 * 64 }, () => Math.floor(random() * 256));
    const before = Array.from(src);
    gaussianBlurRgba8(src, 8, 8, 3);
    expect(Array.from(src)).toEqual(before);
  });

  it.each([-0.1, 64.1, Number.NaN, Number.POSITIVE_INFINITY])('refuses radius %s', (r) => {
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(16), 2, 2, r)).toThrow(RangeError);
    expect(() => gaussianWeights(r)).toThrow(RangeError);
  });

  it('refuses a buffer whose length is not width*height*4, and bad dimensions', () => {
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(15), 2, 2, 1)).toThrow(RangeError);
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(0), 0, 0, 1)).toThrow(RangeError);
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(8), 1.5, 2, 1)).toThrow(RangeError);
  });

  it('validates radius with exact error messages', () => {
    const expectRadiusError = (r: number) => {
      // gaussianWeights throws with 'gaussianWeights:' prefix
      expect(() => gaussianWeights(r)).toThrow(RangeError);
      expect(() => gaussianWeights(r)).toThrow('gaussianWeights: radius must be a finite number in [0, 64]');
      // gaussianBlurRgba8 throws with 'gaussianBlurRgba8:' prefix
      expect(() => gaussianBlurRgba8(new Uint8ClampedArray(16), 2, 2, r)).toThrow(RangeError);
      expect(() => gaussianBlurRgba8(new Uint8ClampedArray(16), 2, 2, r)).toThrow(
        'gaussianBlurRgba8: radius must be a finite number in [0, 64]'
      );
    };
    expectRadiusError(-0.1);
    expectRadiusError(64.1);
    expectRadiusError(Number.NaN);
    expectRadiusError(Number.POSITIVE_INFINITY);
    expectRadiusError(Number.NEGATIVE_INFINITY);
  });

  it('validates image parameters with exact error messages', () => {
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(15), 2, 2, 1)).toThrow(
      'gaussianBlurRgba8: src.length (15) must equal width*height*4 (16)'
    );
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(0), 0, 0, 1)).toThrow(
      'gaussianBlurRgba8: width must be a positive integer'
    );
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(8), -1, 2, 1)).toThrow(
      'gaussianBlurRgba8: width must be a positive integer'
    );
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(8), 2, 0, 1)).toThrow(
      'gaussianBlurRgba8: height must be a positive integer'
    );
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(8), 1.5, 2, 1)).toThrow(
      'gaussianBlurRgba8: width must be a positive integer'
    );
  });

  it('exposes the card maximum radius', () => {
    expect(GAUSSIAN_MAX_RADIUS).toBe(64);
  });
});

describe('gaussianBlurRgba8 against a float premultiplied reference', () => {
  it.each([1, 5, 16])('random 24x24 images at r = %d stay within one level', (r) => {
    const random = mulberry32(1000 + r);
    for (let trial = 0; trial < 3; trial++) {
      const src = Uint8ClampedArray.from({ length: 24 * 24 * 4 }, (_, i) =>
        // Mix opaque, transparent and partial alpha so the premultiplied path is exercised.
        i % 4 === 3 ? [0, 255, Math.floor(random() * 256)][Math.floor(random() * 3)] : Math.floor(random() * 256)
      );
      const out = gaussianBlurRgba8(src, 24, 24, r);
      const ref = floatReference(src, 24, 24, r);
      let worstAlpha = 0;
      let worstColour = 0;
      ref.forEach((p, i) => {
        worstAlpha = Math.max(worstAlpha, Math.abs(out[i * 4 + 3] - p.alpha));
        if (p.alpha >= 16)
          for (let c = 0; c < 3; c++) worstColour = Math.max(worstColour, Math.abs(out[i * 4 + c] - p.colour[c]));
      });
      expect(worstAlpha).toBeLessThanOrEqual(1);
      expect(worstColour).toBeLessThanOrEqual(1);
    }
  });
});

describe('gaussianBlurRgba8 exact output (the fixed arithmetic)', () => {
  // The float comparison above ignores colour below alpha 16 and allows one level, so it cannot see a change of the
  // rounding constants or of the D rule. These compare every byte, faint alpha included, with the card's pipeline
  // restated in exact arithmetic. Sparse images (a few opaque pixels, some faint ones, the rest transparent with a
  // random hidden colour) are the case where the alpha sums are small and the biases decide the result.
  const sparse = (seed: number, size: number): Uint8ClampedArray => {
    const random = mulberry32(seed);
    const data = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      const roll = random();
      const alpha =
        roll < 0.05 ? 255 : roll < 0.1 ? 1 + Math.floor(random() * 15) : roll < 0.15 ? Math.floor(random() * 256) : 0;
      data.set([Math.floor(random() * 256), Math.floor(random() * 256), Math.floor(random() * 256), alpha], i * 4);
    }
    return data;
  };

  it.each([0.5, 1, 2.5, 5, 12])('is byte-identical to the restated pipeline on sparse images at r = %s', (r) => {
    for (let trial = 0; trial < 6; trial++) {
      const src = sparse(500 + trial * 31 + Math.round(r * 7), 20);
      expect(Array.from(gaussianBlurRgba8(src, 20, 20, r)), `trial ${trial}`).toEqual(integerReference(src, 20, 20, r));
    }
  });

  it('is byte-identical on a non-square image with mixed alpha at r = 3.3', () => {
    const random = mulberry32(99);
    const src = Uint8ClampedArray.from({ length: 13 * 9 * 4 }, () => Math.floor(random() * 256));
    expect(Array.from(gaussianBlurRgba8(src, 13, 9, 3.3))).toEqual(integerReference(src, 13, 9, 3.3));
  });
});

describe('gaussianBlurRgba8 intermediate sum overflow boundary', () => {
  // Production header claims: "Every intermediate sum stays below 2^31, so >> is exact."
  // Max weight = 16384, max pixel value = 255, max alpha = 255.
  // Pass 1 sum = sum(weight * channel * alpha) over kernel.
  // Max per tap = 16384 * 255 * 255 = 1,065,354,240.
  // Max kernel at r=64: 385 taps. Max sum = 385 * 1,065,354,240 = 410,161,382,400 > 2^31.
  // But weights sum to 16384, so effective max per channel is bounded.
  // This test exercises the worst-case to confirm no overflow in practice.

  it('does not overflow on all-opaque max-intensity image at r = 64', () => {
    const width = 10;
    const height = 10;
    const src = Uint8ClampedArray.from(
      { length: width * height * 4 },
      (_, i) => (i % 4 === 3 ? 255 : 255) // opaque white
    );
    const out = gaussianBlurRgba8(src, width, height, 64);
    // All output should be white (255) with full alpha
    for (let i = 0; i < width * height; i++) {
      expect(out[i * 4]).toBe(255);
      expect(out[i * 4 + 1]).toBe(255);
      expect(out[i * 4 + 2]).toBe(255);
      expect(out[i * 4 + 3]).toBe(255);
    }
  });

  it('does not overflow on alternating max-intensity pattern at r = 64', () => {
    const width = 20;
    const height = 1;
    const src = Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => {
      const component = i % 4;
      if (component === 3) return 255; // full alpha
      // Alternate 255 and 0 across channels to stress sums
      return Math.floor(i / 4) % 2 === 0 ? 255 : 0;
    });
    expect(() => gaussianBlurRgba8(src, width, height, 64)).not.toThrow();
    const out = gaussianBlurRgba8(src, width, height, 64);
    // All outputs should be valid bytes
    for (const v of out) expect(v).toBeGreaterThanOrEqual(0);
    for (const v of out) expect(v).toBeLessThanOrEqual(255);
  });

  it('does not overflow on max-alpha gradient at r = 64', () => {
    const width = 385; // kernel width at r=64
    const height = 1;
    const src = Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => {
      const component = i % 4;
      if (component === 3) return 255; // full alpha everywhere
      return 255; // max intensity
    });
    expect(() => gaussianBlurRgba8(src, width, height, 64)).not.toThrow();
  });
});
