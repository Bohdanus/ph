/**
 * PEWORK-2098: `unsharpMask` combines into the blur it has just made, instead of into a third buffer of the same size.
 * `unsharpMaskFromBlur` still changes neither input, because its caller owns both.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { gaussianBlurRgba8 } from '../gaussian.ts';
import { highPass, highPassFromBlur, unsharpMask, unsharpMaskFromBlur } from '../unsharp-mask.ts';

const made = vi.hoisted((): Uint8ClampedArray[] => []);
vi.mock('../gaussian.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gaussian.ts')>();
  return {
    ...actual,
    gaussianBlurRgba8: (...args: Parameters<typeof actual.gaussianBlurRgba8>) => {
      const blurred = actual.gaussianBlurRgba8(...args);
      made.push(blurred);
      return blurred;
    },
  };
});

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Random channels, with a good share of fully transparent and partial alpha over visible colour. */
const noise = (pixels: number, random: () => number): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(pixels * 4);
  for (let at = 0; at < data.length; at += 4) {
    data[at] = random() * 256;
    data[at + 1] = random() * 256;
    data[at + 2] = random() * 256;
    const kind = random();
    data[at + 3] = kind < 0.2 ? 0 : kind < 0.4 ? random() * 256 : 255;
  }
  return data;
};

const firstDifferingByte = (actual: Uint8ClampedArray, expected: Uint8ClampedArray) =>
  actual.length === expected.length ? actual.findIndex((byte, index) => byte !== expected[index]) : 0;

afterEach(() => {
  made.length = 0;
  vi.unstubAllGlobals();
});

describe('Unsharp Mask combining into its own blur', () => {
  it('matches the detached combine over sizes, radii, amounts and thresholds', () => {
    const random = seeded(2098);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;

    for (let run = 0; run < 150; run += 1) {
      const width = pick([1, 2, 9, 17, 32]);
      const height = pick([1, 5, 16, 23]);
      const radius = pick([0.1, 0.5, 1, 2.75, 12, 64]);
      const amount = pick([1, 100, 301, 500]);
      const threshold = pick([0, 1, 10, 255]);
      const data = noise(width * height, random);
      const original = data.slice();
      const expected = unsharpMaskFromBlur(data, gaussianBlurRgba8(data, width, height, radius), amount, threshold);

      const result = unsharpMask({ width, height, data }, amount, radius, threshold);

      expect([result.width, result.height]).toEqual([width, height]);
      expect(result.data.buffer === data.buffer, `run ${run}: a result of its own`).toBe(false);
      expect(firstDifferingByte(result.data, expected), `run ${run}`).toBe(-1);
      expect(firstDifferingByte(data, original), `run ${run}: the source`).toBe(-1);
    }
  });

  it('returns the buffer the Gaussian made, and makes no other of that size', () => {
    const width = 256;
    const height = 192;
    const data = noise(width * height, seeded(1));
    const lengths: number[] = [];
    vi.stubGlobal(
      'Uint8ClampedArray',
      new Proxy(Uint8ClampedArray, {
        construct(target, list, newTarget) {
          const array = Reflect.construct(target, list, newTarget) as Uint8ClampedArray;
          lengths.push(array.length);
          return array;
        },
      })
    );

    const result = unsharpMask({ width, height, data }, 150, 2, 0);

    expect(made).toHaveLength(1);
    // A boolean: a failing `toBe` would spend minutes printing the difference of two large arrays.
    expect(result.data === made[0]).toBe(true);
    expect(lengths.filter((length) => length === data.length)).toHaveLength(1);
  });

  it('leaves both inputs of the public combine alone, overlapping ones included', () => {
    const backing = noise(12, seeded(4));
    const original = backing.slice();
    const source = backing.subarray(0, 32);
    const blurred = backing.subarray(16, 48);

    const result = unsharpMaskFromBlur(source, blurred, 200, 0);

    expect(result.buffer).not.toBe(backing.buffer);
    expect(result).toHaveLength(32);
    expect(firstDifferingByte(backing, original)).toBe(-1);
  });
});

describe('High Pass combining into its own blur', () => {
  it('matches a detached combine over sizes, radii, transparent pixels and alpha values', () => {
    const random = seeded(2163);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;

    for (let run = 0; run < 150; run += 1) {
      const width = pick([1, 2, 9, 17, 32]);
      const height = pick([1, 5, 16, 23]);
      const radius = pick([0.1, 0.5, 1, 2.75, 12, 64]);
      const data = noise(width * height, random);
      const original = data.slice();
      const expected = highPassFromBlur(data, gaussianBlurRgba8(data, width, height, radius));

      made.length = 0;
      const result = highPass({ width, height, data }, radius);

      expect([result.width, result.height]).toEqual([width, height]);
      expect(result.data.buffer === data.buffer, `run ${run}: a result of its own`).toBe(false);
      expect(made).toHaveLength(1);
      expect(result.data === made[0], `run ${run}: returns its private Gaussian result`).toBe(true);
      expect(firstDifferingByte(result.data, expected), `run ${run}`).toBe(-1);
      expect(firstDifferingByte(data, original), `run ${run}: the source`).toBe(-1);
    }
  });

  it('returns the buffer the Gaussian made, and makes no other full-size RGBA array', () => {
    const width = 256;
    const height = 192;
    const data = noise(width * height, seeded(2163));
    const original = data.slice();
    const lengths: number[] = [];
    made.length = 0;
    vi.stubGlobal(
      'Uint8ClampedArray',
      new Proxy(Uint8ClampedArray, {
        construct(target, list, newTarget) {
          const array = Reflect.construct(target, list, newTarget) as Uint8ClampedArray;
          lengths.push(array.length);
          return array;
        },
      })
    );

    const result = highPass({ width, height, data }, 2.5);

    expect(made).toHaveLength(1);
    expect(result.data === made[0]).toBe(true);
    expect(lengths.filter((length) => length === data.length)).toHaveLength(1);
    expect(firstDifferingByte(data, original)).toBe(-1);
  });

  it('leaves both inputs of the public combine alone, overlapping ones included', () => {
    const backing = noise(12, seeded(2164));
    const original = backing.slice();
    const source = backing.subarray(0, 32);
    const blurred = backing.subarray(16, 48);

    const result = highPassFromBlur(source, blurred);

    expect(result.buffer).not.toBe(backing.buffer);
    expect(result).toHaveLength(32);
    expect(firstDifferingByte(backing, original)).toBe(-1);
  });
});
