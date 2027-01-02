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
const oracle = (image: CustomKernelImage, k: CustomKernel, mask?: Uint8Array | Uint8ClampedArray): number[] => {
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

  it('accepts zero-dimension images (width: 0 or height: 0) and returns empty output', () => {
    const kernel = { weights: identity(), scale: 1, offset: 0 };
    expect(Array.from(customKernel({ width: 0, height: 5, data: new Uint8ClampedArray(0) }, kernel).data)).toEqual([]);
    expect(Array.from(customKernel({ width: 5, height: 0, data: new Uint8ClampedArray(0) }, kernel).data)).toEqual([]);
    expect(Array.from(customKernel({ width: 0, height: 0, data: new Uint8ClampedArray(0) }, kernel).data)).toEqual([]);
  });

  it('applies partial and gradient masks correctly against the oracle', () => {
    const image = randomImage(10, 10, 42);
    const kernel = randomKernel(17);
    // horizontal gradient mask
    const hGrad = new Uint8Array(100);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) hGrad[y * 10 + x] = Math.floor((x / 9) * 255);
    expect(Array.from(customKernel(image, kernel, hGrad).data)).toEqual(oracle(image, kernel, hGrad));
    // vertical gradient mask
    const vGrad = new Uint8Array(100);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) vGrad[y * 10 + x] = Math.floor((y / 9) * 255);
    expect(Array.from(customKernel(image, kernel, vGrad).data)).toEqual(oracle(image, kernel, vGrad));
    // checkerboard mask
    const check = new Uint8Array(100);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) check[y * 10 + x] = (x + y) % 2 === 0 ? 255 : 0;
    expect(Array.from(customKernel(image, kernel, check).data)).toEqual(oracle(image, kernel, check));
  });

  it('handles boundary weights at ±CUSTOM_WEIGHT_LIMIT with max scale and offset', () => {
    const image = randomImage(4, 4, 99);
    const maxW = CUSTOM_WEIGHT_LIMIT;
    const minW = -CUSTOM_WEIGHT_LIMIT;
    const weightsMax = Array.from({ length: 25 }, (_, i) => (i === 12 ? maxW : 0));
    const weightsMin = Array.from({ length: 25 }, (_, i) => (i === 12 ? minW : 0));
    const maxScale = CUSTOM_SCALE_MAX;
    const maxOffset = CUSTOM_OFFSET_LIMIT;
    // positive max weight, max scale, max offset
    const out1 = customKernel(image, { weights: weightsMax, scale: maxScale, offset: maxOffset });
    expect(Array.from(out1.data).every((v) => v >= 0 && v <= 255)).toBe(true);
    // negative max weight, max scale, min offset
    const out2 = customKernel(image, { weights: weightsMin, scale: maxScale, offset: -maxOffset });
    expect(Array.from(out2.data).every((v) => v >= 0 && v <= 255)).toBe(true);
    // verify against oracle for exactness
    expect(Array.from(out1.data)).toEqual(oracle(image, { weights: weightsMax, scale: maxScale, offset: maxOffset }));
    expect(Array.from(out2.data)).toEqual(oracle(image, { weights: weightsMin, scale: maxScale, offset: -maxOffset }));
  });

  it('processes R, G, B channels identically and independently', () => {
    // Construct an image where R, G, B have distinct patterns
    const data = new Uint8ClampedArray(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        data[i] = x * 64; // R varies horizontally
        data[i + 1] = y * 64; // G varies vertically
        data[i + 2] = 128; // B constant
        data[i + 3] = 255;
      }
    }
    const kernel = { weights: identity(), scale: 1, offset: 0 };
    const out = customKernel({ width: 4, height: 4, data }, kernel);
    // With identity kernel, each channel should be preserved exactly
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        expect(out.data[i]).toBe(x * 64);
        expect(out.data[i + 1]).toBe(y * 64);
        expect(out.data[i + 2]).toBe(128);
      }
    }
    // Now test with a kernel that mixes neighbours - each channel computed from same neighbours
    const mixWeights = Array(25).fill(0);
    mixWeights[12] = 4; // centre
    mixWeights[7] = 1; // left
    mixWeights[11] = 1; // up
    mixWeights[13] = 1; // right
    mixWeights[17] = 1; // down
    const mixKernel = { weights: mixWeights, scale: 8, offset: 0 };
    const outMix = customKernel({ width: 4, height: 4, data }, mixKernel);
    // Verify R/G/B each follow the same formula independently
    // For interior pixels (x=1,2 and y=1,2), the weighted sum is:
    // centre (4*v) + left (1*(x-1)*64) + right (1*(x+1)*64) + up (1*x*64) + down (1*x*64) = (4x + x-1 + x+1 + x + x)*64 = 8x*64
    // Scale = 8, so result = (8x*64)/8 = x*64 = original R value!
    // Same for G (using y), B is constant
    for (let y = 1; y < 3; y++) {
      for (let x = 1; x < 3; x++) {
        const i = (y * 4 + x) * 4;
        // R: With the kernel, result = x*64 (same as original!)
        expect(outMix.data[i]).toBe(x * 64);
        // G: With the kernel, result = y*64 (same as original!)
        expect(outMix.data[i + 1]).toBe(y * 64);
        // B: constant 128 -> (4+1+1+1+1)*128/8 = 8*128/8 = 128
        expect(outMix.data[i + 2]).toBe(128);
      }
    }
  });

  it('accepts typed array weights (Int16Array, Int32Array, Float32Array with integer values)', () => {
    const image = randomImage(3, 3, 123);
    const baseWeights = identity();
    const expected = customKernel(image, { weights: baseWeights, scale: 1, offset: 0 });
    // Int16Array
    expect(
      Array.from(
        customKernel(image, {
          weights: Int16Array.from(baseWeights) as unknown as readonly number[],
          scale: 1,
          offset: 0,
        }).data
      )
    ).toEqual(Array.from(expected.data));
    // Int32Array
    expect(
      Array.from(
        customKernel(image, {
          weights: Int32Array.from(baseWeights) as unknown as readonly number[],
          scale: 1,
          offset: 0,
        }).data
      )
    ).toEqual(Array.from(expected.data));
    // Float32Array with integer values
    expect(
      Array.from(
        customKernel(image, {
          weights: Float32Array.from(baseWeights) as unknown as readonly number[],
          scale: 1,
          offset: 0,
        }).data
      )
    ).toEqual(Array.from(expected.data));
    // Uint8Array
    expect(
      Array.from(
        customKernel(image, {
          weights: Uint8Array.from(baseWeights) as unknown as readonly number[],
          scale: 1,
          offset: 0,
        }).data
      )
    ).toEqual(Array.from(expected.data));
  });

  it('accepts frozen array weights', () => {
    const image = randomImage(3, 3, 456);
    const frozen = Object.freeze([...identity()]);
    const expected = customKernel(image, { weights: identity(), scale: 1, offset: 0 });
    expect(Array.from(customKernel(image, { weights: frozen, scale: 1, offset: 0 }).data)).toEqual(
      Array.from(expected.data)
    );
  });

  it('rejects NaN and Infinity weights with RangeError', () => {
    const image = randomImage(2, 2, 1);
    const badNaN = [...identity()];
    badNaN[0] = Number.NaN;
    const badInf = [...identity()];
    badInf[0] = Number.POSITIVE_INFINITY;
    const badNegInf = [...identity()];
    badNegInf[0] = Number.NEGATIVE_INFINITY;
    expect(() => customKernel(image, { weights: badNaN, scale: 1, offset: 0 })).toThrow(RangeError);
    expect(() => customKernel(image, { weights: badInf, scale: 1, offset: 0 })).toThrow(RangeError);
    expect(() => customKernel(image, { weights: badNegInf, scale: 1, offset: 0 })).toThrow(RangeError);
  });

  it('matches the oracle across sizes, extreme kernels and partial masks of both types with zero cells', () => {
    const kernels: CustomKernel[] = [
      { weights: identity(), scale: 1, offset: 0 },
      { weights: Array<number>(25).fill(0), scale: 1, offset: 17 },
      { weights: Array<number>(25).fill(-CUSTOM_WEIGHT_LIMIT), scale: CUSTOM_SCALE_MAX, offset: CUSTOM_OFFSET_LIMIT },
      { weights: Array<number>(25).fill(CUSTOM_WEIGHT_LIMIT), scale: CUSTOM_SCALE_MAX, offset: -CUSTOM_OFFSET_LIMIT },
      // negative ties: S = -3 * value over scale 2 lands exactly on .5 for every odd value
      { weights: identity().map((w) => -3 * w), scale: 2, offset: 255 },
      randomKernel(5),
      randomKernel(23),
    ];
    for (const [w, h] of [
      [0, 3],
      [3, 0],
      [1, 1],
      [1, 7],
      [7, 1],
      [7, 5],
    ]) {
      const image = randomImage(w, h, w * 31 + h);
      for (let a = 3; a < image.data.length; a += 4) image.data[a] = [0, 128, 255][((a - 3) / 4) % 3];
      const partial = Array.from({ length: w * h }, (_, i) => [0, 1, 127, 0, 254, 255][i % 6]);
      const masks = [undefined, new Uint8Array(partial), new Uint8ClampedArray(partial), new Uint8Array(w * h)];
      kernels.forEach((kernel, k) => {
        masks.forEach((mask, i) => {
          const label = `${w}x${h} kernel ${k} mask ${i}`;
          expect(Array.from(customKernel(image, kernel, mask).data), label).toEqual(oracle(image, kernel, mask));
        });
      });
    }
  });

  it('reads no neighbour of a pixel with zero coverage', () => {
    const image = randomImage(5, 4, 8);
    const reads: number[] = [];
    const data = new Proxy(image.data, {
      get: (target, key) => {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads.push(Number(key));
        return Reflect.get(target, key, target) as unknown;
      },
    });
    const kernel = { weights: Array<number>(25).fill(1), scale: 25, offset: 0 };
    const out = customKernel({ width: 5, height: 4, data }, kernel, new Uint8Array(20));
    expect(Array.from(out.data)).toEqual(Array.from(image.data));
    expect(reads).toEqual(Array.from({ length: 80 }, (_, i) => i));
  });
});
