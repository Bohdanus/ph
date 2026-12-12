import { describe, expect, it } from 'vitest';

import { binomialKernel, blurSeparableClamped, convolvePass, kernelRadius } from '../kernels.ts';

describe('binomialKernel', () => {
  it('has the weights C(n, k) / 2^n: order 2 is 1/4, 1/2, 1/4', () => {
    expect(Array.from(binomialKernel(2))).toEqual([0.25, 0.5, 0.25]);
  });

  it('order 4 is 1, 4, 6, 4, 1 over 16', () => {
    expect(Array.from(binomialKernel(4))).toEqual([1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16]);
  });

  it('order 16 has 17 taps with the end weight 1/65536 and the centre 12870/65536', () => {
    const k = binomialKernel(16);
    expect(k).toHaveLength(17);
    expect(k[0]).toBe(1 / 65536);
    expect(k[1]).toBe(16 / 65536);
    expect(k[2]).toBe(120 / 65536);
    expect(k[8]).toBe(12870 / 65536);
  });

  it('sums to exactly 1, is symmetric, and has variance order / 4', () => {
    for (const order of [0, 1, 2, 3, 8, 16, 30]) {
      const k = binomialKernel(order);
      expect(k.reduce((a, b) => a + b, 0)).toBe(1);
      for (let i = 0; i < k.length; i++) expect(k[i]).toBe(k[k.length - 1 - i]);
      const mean = order / 2;
      const variance = k.reduce((acc, w, i) => acc + w * (i - mean) ** 2, 0);
      expect(variance).toBeCloseTo(order / 4, 12);
    }
  });

  it('is empty for an order that is not an integer from 0 to 52, and never throws', () => {
    for (const bad of [-1, 1.5, 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(binomialKernel(bad)).toHaveLength(0);
    }
    expect(binomialKernel(52)).toHaveLength(53);
    expect(binomialKernel(52).reduce((a, b) => a + b, 0)).toBe(1);
  });
});

describe('kernelRadius', () => {
  it('is half the taps for an odd-length kernel and 0 for an empty one', () => {
    expect(kernelRadius(binomialKernel(16))).toBe(8);
    expect(kernelRadius(binomialKernel(2))).toBe(1);
    expect(kernelRadius([])).toBe(0);
    expect(kernelRadius([1])).toBe(0);
  });
});

describe('convolvePass and blurSeparableClamped', () => {
  const k = binomialKernel(2);

  it('spreads an impulse by the kernel and clamps at the left edge', () => {
    // Row [1, 0, 0, 0]: out[0] = 0.25 * (clamped 1) + 0.5 * 1 + 0.25 * 0 = 0.75.
    expect(Array.from(convolvePass([1, 0, 0, 0], 4, 1, k, true))).toEqual([0.75, 0.25, 0, 0]);
  });

  it('clamps at the right edge too', () => {
    expect(Array.from(convolvePass([0, 0, 0, 1], 4, 1, k, true))).toEqual([0, 0, 0.25, 0.75]);
  });

  it('runs along columns when horizontal is false', () => {
    expect(Array.from(convolvePass([1, 0, 0, 0], 1, 4, k, false))).toEqual([0.75, 0.25, 0, 0]);
    // A horizontal pass over the same column leaves it alone: a one-wide row clamps to itself.
    expect(Array.from(convolvePass([1, 0, 0, 0], 1, 4, k, true))).toEqual([1, 0, 0, 0]);
  });

  it('keeps a constant image constant', () => {
    const out = blurSeparableClamped(new Float32Array(25).fill(0.375), 5, 5, binomialKernel(4));
    expect(Array.from(out)).toEqual(new Array(25).fill(0.375));
  });

  it('is separable: a centre impulse becomes the outer product of the kernel with itself', () => {
    const image = new Float32Array(25);
    image[2 * 5 + 2] = 1;
    const out = blurSeparableClamped(image, 5, 5, k);
    const expected = [
      [1, 2, 1],
      [2, 4, 2],
      [1, 2, 1],
    ];
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) expect(out[(y + 1) * 5 + (x + 1)]).toBe(expected[y]![x]! / 16);
    }
    expect(out[0]).toBe(0);
  });

  it('returns float32', () => {
    expect(blurSeparableClamped([0.1, 0.2, 0.3, 0.4], 2, 2, k)).toBeInstanceOf(Float32Array);
  });
});
