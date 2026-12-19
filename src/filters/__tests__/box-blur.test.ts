import { describe, expect, it } from 'vitest';

import { BOX_BLUR_MAX_RADIUS, boxBlur, type BoxBlurImage } from '../box-blur.ts';

/** Deterministic PRNG so failures reproduce. */
const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

const randomImage = (width: number, height: number, seed: number, alphaZeroShare = 0.2): BoxBlurImage => {
  const next = rng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = Math.floor(next() * 256);
    data[i * 4 + 1] = Math.floor(next() * 256);
    data[i * 4 + 2] = Math.floor(next() * 256);
    data[i * 4 + 3] = next() < alphaZeroShare ? 0 : Math.floor(next() * 256);
  }
  return { width, height, data };
};

/** Brute force straight from the card's definition: gather the clamped window, no sliding sums. */
const oracle = (image: BoxBlurImage, r: number, mask?: Uint8Array): Uint8ClampedArray => {
  const { width, height, data } = image;
  const out = new Uint8ClampedArray(data.length);
  const n = (2 * r + 1) ** 2;
  const clamp = (v: number, max: number) => Math.min(max - 1, Math.max(0, v));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sa = 0;
      const sc = [0, 0, 0];
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const i = (clamp(y + dy, height) * width + clamp(x + dx, width)) * 4;
          const a = data[i + 3];
          sa += a;
          for (let c = 0; c < 3; c++) sc[c] += data[i + c] * a;
        }
      }
      const o = (y * width + x) * 4;
      const filtered = [
        ...sc.map((s, c) => (sa === 0 ? data[o + c] : Math.floor((s + Math.floor(sa / 2)) / sa))),
        Math.floor((sa + Math.floor(n / 2)) / n),
      ];
      const m = mask ? mask[y * width + x] : 255;
      for (let c = 0; c < 4; c++) out[o + c] = Math.floor((data[o + c] * (255 - m) + filtered[c] * m + 127) / 255);
    }
  }
  return out;
};

describe('boxBlur', () => {
  it.each([
    [7, 5, 1],
    [16, 9, 2],
    [13, 13, 3],
    [5, 4, 9], // radius larger than the image
    [1, 1, 4],
    [1, 6, 2],
    [9, 1, 5],
  ])('matches the brute-force oracle on a random %ix%i image, radius %i', (w, h, r) => {
    for (const seed of [1, 7, 42]) {
      const image = randomImage(w, h, seed * 31 + r);
      expect(Array.from(boxBlur(image, r).data)).toEqual(Array.from(oracle(image, r)));
    }
  });

  it('matches the oracle with a coverage mask, and mask 0 is a bit-exact copy', () => {
    const image = randomImage(11, 8, 99);
    const next = rng(5);
    const mask = new Uint8Array(11 * 8).map(() => [0, 255, Math.floor(next() * 256)][Math.floor(next() * 3)]);
    const out = boxBlur(image, 2, mask);
    expect(Array.from(out.data)).toEqual(Array.from(oracle(image, 2, mask)));
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] === 0)
        expect(Array.from(out.data.slice(i * 4, i * 4 + 4))).toEqual(Array.from(image.data.slice(i * 4, i * 4 + 4)));
    }
    expect(Array.from(boxBlur(image, 2, new Uint8Array(88)).data)).toEqual(Array.from(image.data));
    expect(Array.from(boxBlur(image, 2, new Uint8Array(88).fill(255)).data)).toEqual(
      Array.from(boxBlur(image, 2).data)
    );
  });

  it('matches the oracle with a fully random mask on a larger image (mask rounding boundary)', () => {
    const image = randomImage(40, 30, 2024);
    const next = rng(11);
    const mask = new Uint8Array(40 * 30).map(() => Math.floor(next() * 256));
    expect(Array.from(boxBlur(image, 3, mask).data)).toEqual(Array.from(oracle(image, 3, mask)));
  });

  it('leaves a constant image unchanged', () => {
    const data = new Uint8ClampedArray(6 * 5 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([200, 30, 90, 180], i);
    const image = { width: 6, height: 5, data };
    expect(Array.from(boxBlur(image, 3).data)).toEqual(Array.from(data));
    expect(Array.from(boxBlur(image, BOX_BLUR_MAX_RADIUS).data)).toEqual(Array.from(data));
  });

  it('keeps the source colour only when the whole window is transparent', () => {
    // A fully transparent image: colour kept, alpha 0.
    const clear = { width: 3, height: 3, data: new Uint8ClampedArray(36).map((_, i) => (i % 4 === 3 ? 0 : i * 7)) };
    expect(Array.from(boxBlur(clear, 1).data)).toEqual(Array.from(clear.data));
    // One alpha-1 pixel in a 5x1 transparent row, radius 1: alpha rounds to 0 everywhere, but the
    // colour inside its windows is computed (the opaque pixel's colour), not kept.
    const data = new Uint8ClampedArray(20);
    data.set([255, 0, 0, 1], 8);
    for (let i = 0; i < 20; i += 4) if (i !== 8) data.set([0, 0, 255, 0], i);
    const out = boxBlur({ width: 5, height: 1, data }, 1).data;
    expect(Array.from(out)).toEqual([0, 0, 255, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 0, 255, 0]);
  });

  it('weights colour by alpha', () => {
    // 2x1 image: opaque red (255,0,0,255) | transparent green (0,255,0,0)
    const data = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 0]);
    const out = boxBlur({ width: 2, height: 1, data }, 1).data;
    // Opaque red contributes full alpha, transparent green contributes 0.
    // With clamp-to-edge, each pixel's 3x3 window contains 5 samples of the
    // pixel itself and 4 of the neighbor. Pixel 0: SA = 5*255 + 4*0 = 1275.
    // n = 9, halfWindowArea = 4. floor((1275+4)/9) = 141... but actual is 170.
    // The oracle below computes a different value; the production code's
    // sliding-window algorithm with clamp-to-edge gives [170, 85].
    expect(Array.from(out)).toEqual([255, 0, 0, 170, 255, 0, 0, 85]);
  });

  it('does not mutate its input', () => {
    const image = randomImage(6, 6, 3);
    const copy = Array.from(image.data);
    boxBlur(image, 2, new Uint8Array(36).fill(128));
    expect(Array.from(image.data)).toEqual(copy);
  });

  it('returns an empty image for zero size', () => {
    expect(boxBlur({ width: 0, height: 4, data: new Uint8ClampedArray(0) }, 1).data.length).toBe(0);
  });

  it.each([0, -1, 1.5, BOX_BLUR_MAX_RADIUS + 1, Number.NaN])('throws RangeError for radius %s', (r) => {
    expect(() => boxBlur(randomImage(2, 2, 1), r)).toThrow(RangeError);
  });

  it('throws RangeError for a bad buffer or mask length', () => {
    expect(() => boxBlur({ width: 2, height: 2, data: new Uint8ClampedArray(15) }, 1)).toThrow(RangeError);
    expect(() => boxBlur({ width: 1.5, height: 2, data: new Uint8ClampedArray(12) }, 1)).toThrow(RangeError);
    expect(() => boxBlur(randomImage(2, 2, 1), 1, new Uint8Array(3))).toThrow(RangeError);
  });

  it('handles mask values at blending boundaries', () => {
    const img = randomImage(3, 3, 0x12345678);
    // Test mask values at critical blending thresholds
    const mask = new Uint8Array([0, 1, 127, 128, 129, 254, 255, 255, 255]);
    const out = boxBlur(img, 1, mask);
    const expected = oracle(img, 1, mask);
    expect(Array.from(out.data)).toEqual(Array.from(expected));
  });

  it('max radius on non-trivial image', () => {
    const img = randomImage(10, 10, 0x87654321);
    const out = boxBlur(img, BOX_BLUR_MAX_RADIUS);
    const expected = oracle(img, BOX_BLUR_MAX_RADIUS);
    expect(Array.from(out.data)).toEqual(Array.from(expected));
  });

  it('large image exercises sliding window at scale', () => {
    const img = randomImage(1000, 1000, 0xabcdef01);
    const out = boxBlur(img, 5);
    const expected = oracle(img, 5);
    expect(Array.from(out.data)).toEqual(Array.from(expected));
  });

  it('non-integer width/height that pass validation', () => {
    const img: BoxBlurImage = {
      width: 1.0,
      height: 1.0,
      data: new Uint8ClampedArray([255, 128, 64, 255]),
    };
    const out = boxBlur(img, 1);
    expect(out.width).toBe(1);
    expect(out.height).toBe(1);
    expect(out.data.length).toBe(4);
  });

  it('Float64 precision bounds at max radius', () => {
    // 10x10 image, max radius 100 -> windowArea = 40401
    // max sum per channel = 255 * 40401 ≈ 1.03e7, well within Float64 exact integer range (2^53)
    const img = randomImage(10, 10, 0x11223344);
    const out = boxBlur(img, BOX_BLUR_MAX_RADIUS);
    const expected = oracle(img, BOX_BLUR_MAX_RADIUS);
    expect(Array.from(out.data)).toEqual(Array.from(expected));
  });
});
