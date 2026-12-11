import { describe, expect, it } from 'vitest';

import {
  CUSTOM_OFFSET_LIMIT,
  CUSTOM_SCALE_MAX,
  CUSTOM_WEIGHT_LIMIT,
  customKernel,
  type CustomKernel,
  type CustomKernelImage,
} from '../custom-kernel.ts';

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

const randomImage = (width: number, height: number, seed: number): CustomKernelImage => {
  const next = rng(seed);
  return { width, height, data: new Uint8ClampedArray(width * height * 4).map(() => Math.floor(next() * 256)) };
};

const identity = (): number[] => Array.from({ length: 25 }, (_, i) => (i === 12 ? 1 : 0));

/**
 * The card's formula evaluated literally in floating point (S / scale + 0.5). That is exact here:
 * when (2S + scale) / (2 scale) is not an integer it is at least 1 / (2 * scale) away from one, far
 * more than a double's rounding error, and an exact .5 quotient is representable.
 */
const oracle = (image: CustomKernelImage, k: CustomKernel, mask?: Uint8Array): number[] => {
  const { width, height, data } = image;
  const at = (x: number, y: number, c: number) =>
    data[(Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))) * 4 + c];
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const m = mask ? mask[y * width + x] : 255;
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let r = 0; r < 5; r++) for (let q = 0; q < 5; q++) s += k.weights[r * 5 + q] * at(x + q - 2, y + r - 2, c);
        const f = Math.min(255, Math.max(0, Math.floor(s / k.scale + 0.5) + k.offset));
        out.push(Math.floor((data[o + c] * (255 - m) + f * m + 127) / 255));
      }
      out.push(data[o + 3]);
    }
  }
  return out;
};

const randomKernel = (seed: number): CustomKernel => {
  const next = rng(seed);
  const span = (limit: number) => Math.floor(next() * (2 * limit + 1)) - limit;
  return {
    weights: Array.from({ length: 25 }, () => (next() < 0.4 ? 0 : span(next() < 0.5 ? 9 : CUSTOM_WEIGHT_LIMIT))),
    scale: 1 + Math.floor(next() * (next() < 0.5 ? 20 : CUSTOM_SCALE_MAX)),
    offset: next() < 0.5 ? 0 : span(next() < 0.5 ? 64 : CUSTOM_OFFSET_LIMIT),
  };
};

describe('customKernel', () => {
  it('matches the card formula on random images and kernels, including images smaller than the kernel', () => {
    for (const [w, h] of [
      [9, 7],
      [3, 2],
      [1, 1],
      [1, 6],
      [6, 1],
    ]) {
      for (let seed = 1; seed <= 12; seed++) {
        const image = randomImage(w, h, seed * 13 + w);
        const kernel = randomKernel(seed * 101 + h);
        expect(Array.from(customKernel(image, kernel).data), `${w}x${h} seed ${seed}`).toEqual(oracle(image, kernel));
      }
    }
  });

  it('rounds half up for negative and positive sums exactly at .5', () => {
    // Uniform grey g, single centre weight w, scale 2: S = w * g. With g = 3, w = 1, S/2 = 1.5 -> 2.
    // With offset 10 and w = -1: S/2 = -1.5 -> floor(-1.0) = -1, + 10 = 9.
    const data = new Uint8ClampedArray([3, 3, 3, 255]);
    const centre = (w: number) => Array.from({ length: 25 }, (_, i) => (i === 12 ? w : 0));
    expect(
      Array.from(customKernel({ width: 1, height: 1, data }, { weights: centre(1), scale: 2, offset: 0 }).data)
    ).toEqual([2, 2, 2, 255]);
    expect(
      Array.from(customKernel({ width: 1, height: 1, data }, { weights: centre(-1), scale: 2, offset: 10 }).data)
    ).toEqual([9, 9, 9, 255]);
  });

  it('is the identity for centre 1, scale 1, offset 0, and keeps alpha unchanged', () => {
    const image = randomImage(8, 5, 3);
    expect(Array.from(customKernel(image, { weights: identity(), scale: 1, offset: 0 }).data)).toEqual(
      Array.from(image.data)
    );
    const blurred = customKernel(image, { weights: Array(25).fill(1), scale: 25, offset: 0 }).data;
    for (let i = 3; i < blurred.length; i += 4) expect(blurred[i]).toBe(image.data[i]);
  });

  it('leaves a constant image unchanged under a normalised kernel', () => {
    const data = new Uint8ClampedArray(5 * 4 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([31, 127, 250, 9], i);
    const weights = [1, 2, 3, 2, 1, 2, 4, 6, 4, 2, 3, 6, 9, 6, 3, 2, 4, 6, 4, 2, 1, 2, 3, 2, 1];
    const scale = weights.reduce((a, b) => a + b, 0);
    expect(Array.from(customKernel({ width: 5, height: 4, data }, { weights, scale, offset: 0 }).data)).toEqual(
      Array.from(data)
    );
  });

  it('uses correlation: weight at row 2, column 3 reads the right-hand neighbour', () => {
    const data = new Uint8ClampedArray([10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255]);
    const weights = Array.from({ length: 25 }, (_, i) => (i === 13 ? 1 : 0));
    const red = Array.from(customKernel({ width: 3, height: 1, data }, { weights, scale: 1, offset: 0 }).data).filter(
      (_, i) => i % 4 === 0
    );
    expect(red).toEqual([20, 30, 30]);
  });

  it('clamps to 0..255', () => {
    const data = new Uint8ClampedArray([200, 200, 200, 255]);
    const centre = (w: number) => Array.from({ length: 25 }, (_, i) => (i === 12 ? w : 0));
    const one = (k: CustomKernel) => Array.from(customKernel({ width: 1, height: 1, data }, k).data);
    expect(one({ weights: centre(2), scale: 1, offset: 0 })).toEqual([255, 255, 255, 255]);
    expect(one({ weights: centre(-1), scale: 1, offset: 0 })).toEqual([0, 0, 0, 255]);
    expect(one({ weights: centre(1), scale: 1, offset: -CUSTOM_OFFSET_LIMIT })).toEqual([0, 0, 0, 255]);
  });

  it('matches the oracle with a fully random mask; mask 0 is a bit-exact copy', () => {
    const image = randomImage(30, 20, 66);
    const kernel = randomKernel(7);
    const next = rng(29);
    const mask = new Uint8Array(600).map(() => Math.floor(next() * 256));
    expect(Array.from(customKernel(image, kernel, mask).data)).toEqual(oracle(image, kernel, mask));
    expect(Array.from(customKernel(image, kernel, new Uint8Array(600)).data)).toEqual(Array.from(image.data));
  });

  it('does not mutate its input or kernel', () => {
    const image = randomImage(4, 4, 1);
    const copy = Array.from(image.data);
    const weights = identity();
    customKernel(image, { weights, scale: 3, offset: 5 }, new Uint8Array(16).fill(200));
    expect(Array.from(image.data)).toEqual(copy);
    expect(weights).toEqual(identity());
  });

  it('throws RangeError outside the card ranges', () => {
    const image = randomImage(2, 2, 1);
    const ok: CustomKernel = { weights: identity(), scale: 1, offset: 0 };
    const bad = (k: Partial<CustomKernel>) => () => customKernel(image, { ...ok, ...k });
    expect(bad({ weights: identity().slice(1) })).toThrow(RangeError);
    expect(bad({ weights: [...identity().slice(1), CUSTOM_WEIGHT_LIMIT + 1] })).toThrow(RangeError);
    expect(bad({ weights: [...identity().slice(1), 0.5] })).toThrow(RangeError);
    expect(bad({ scale: 0 })).toThrow(RangeError);
    expect(bad({ scale: CUSTOM_SCALE_MAX + 1 })).toThrow(RangeError);
    expect(bad({ offset: CUSTOM_OFFSET_LIMIT + 1 })).toThrow(RangeError);
    expect(bad({ offset: 1.5 })).toThrow(RangeError);
    expect(() => customKernel({ width: 2, height: 2, data: new Uint8ClampedArray(3) }, ok)).toThrow(RangeError);
    expect(() => customKernel(image, ok, new Uint8Array(2))).toThrow(RangeError);
  });
});
