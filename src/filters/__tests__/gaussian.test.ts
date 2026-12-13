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

  it('does not use Math.exp (the card requires a local deterministic exp)', () => {
    vi.spyOn(Math, 'exp').mockImplementation(() => {
      throw new Error('Math.exp must not be used');
    });
    expect(Array.from(gaussianWeights(1))).toEqual([73, 885, 3966, 6536, 3966, 885, 73]);
    expect(() => gaussianBlurRgba8(new Uint8ClampedArray(4 * 9), 3, 3, 2.5)).not.toThrow();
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
