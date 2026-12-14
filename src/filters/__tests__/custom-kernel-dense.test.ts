import { describe, expect, it } from 'vitest';

import { customKernel, type CustomKernel, type CustomKernelImage } from '../custom-kernel.ts';

// PEWORK-375. `weights.every` skips the holes of a sparse array, so `new Array(25)` passed the range check, the missing
// coefficients read as undefined, undefined * sample is NaN, and a Uint8ClampedArray writes NaN as 0: the selected RGB
// went black. Every one of the 25 own entries is now checked, once, before any pixel is read or any output is made.

const identity = (): number[] => Array.from({ length: 25 }, (_, i) => (i === 12 ? 1 : 0));
const kernelOf = (weights: readonly number[], scale = 1, offset = 0): CustomKernel => ({ weights, scale, offset });

/** An opaque, clearly non-black image whose colour would be visibly destroyed if it came back as 0. */
const opaque = (): CustomKernelImage => ({
  width: 3,
  height: 3,
  data: Uint8ClampedArray.from({ length: 36 }, (_, i) => (i % 4 === 3 ? 255 : 40 + i * 5)),
});
/** Fully transparent pixels that still carry hidden, non-black RGB (colour takes part in the sum). */
const transparent = (): CustomKernelImage => ({
  width: 3,
  height: 3,
  data: Uint8ClampedArray.from({ length: 36 }, (_, i) => (i % 4 === 3 ? 0 : 90 + i)),
});
const masks = (width: number, height: number): (Uint8Array | undefined)[] => [
  undefined,
  new Uint8Array(width * height).fill(255),
  new Uint8Array(width * height).fill(128),
  new Uint8Array(width * height),
];

/** An image whose pixel buffer must not be read: reading it proves the kernel was not refused first. */
const untouchedImage = (): CustomKernelImage =>
  Object.defineProperty({ width: 3, height: 3 } as unknown as CustomKernelImage, 'data', {
    get: () => {
      throw new Error('the pixel data was read before the weights were refused');
    },
  });

const holes = (): number[] => new Array<number>(25);
const missingCentre = (): number[] => {
  const weights = identity();
  delete (weights as (number | undefined)[])[12];
  return weights;
};
const withEntry = (index: number, value: unknown): number[] => {
  const weights = identity();
  (weights as unknown[])[index] = value;
  return weights;
};

describe('Custom kernel: a sparse or non-numeric weights array is refused, never turned into black', () => {
  const refused: [string, () => number[]][] = [
    ['all 25 entries missing (new Array(25))', holes],
    ['the centre entry deleted from an identity kernel', missingCentre],
    ['one explicit undefined', () => withEntry(7, undefined)],
    ['one NaN', () => withEntry(7, Number.NaN)],
    ['one weight above the limit', () => withEntry(7, 1000)],
    ['one weight below the limit', () => withEntry(7, -1000)],
    ['one fractional weight', () => withEntry(7, 0.5)],
    ['a numeric string, which is not coerced', () => withEntry(12, '1')],
  ];

  describe.each(refused)('%s', (_name, make) => {
    it.each([
      ['an opaque image', opaque],
      ['a transparent image with hidden RGB', transparent],
    ])('throws RangeError for %s under every mask, and nothing is written', (_label, makeImage) => {
      for (const mask of masks(3, 3)) {
        const image = makeImage();
        const before = Uint8ClampedArray.from(image.data);
        expect(() => customKernel(image, kernelOf(make()), mask)).toThrow(RangeError);
        expect(Array.from(image.data)).toEqual(Array.from(before));
      }
    });

    it('refuses before the pixel data is read', () => {
      expect(() => customKernel(untouchedImage(), kernelOf(make()))).toThrow(/weights must be 25 integers/);
    });
  });

  it.each(Array.from({ length: 25 }, (_, i) => i))(
    'refuses a hole, a bad value and an inherited entry at index %i',
    (i) => {
      const hole = identity();
      delete (hole as (number | undefined)[])[i];
      expect(() => customKernel(opaque(), kernelOf(hole))).toThrow(RangeError);
      for (const bad of [undefined, Number.NaN, 1000, 0.5, '0']) {
        expect(() => customKernel(opaque(), kernelOf(withEntry(i, bad)))).toThrow(RangeError);
      }
      // An index the prototype supplies is not an entry of the kernel.
      Object.defineProperty(Array.prototype, i, { value: 1, configurable: true, writable: true });
      try {
        expect(i in hole && !Object.hasOwn(hole, i)).toBe(true);
        expect(() => customKernel(opaque(), kernelOf(hole))).toThrow(RangeError);
      } finally {
        delete (Array.prototype as unknown as Record<number, number>)[i];
      }
    }
  );

  it('keeps the old error order: weights first, then scale, then offset, then the image size', () => {
    const badImage = { width: 3, height: 3, data: new Uint8ClampedArray(1) };
    expect(() => customKernel(badImage, kernelOf(holes(), 0, 99999))).toThrow(/weights must be 25 integers/);
    expect(() => customKernel(badImage, kernelOf(identity(), 0, 99999))).toThrow(/scale must be/);
    expect(() => customKernel(badImage, kernelOf(identity(), 1, 99999))).toThrow(/offset must be/);
    expect(() => customKernel(badImage, kernelOf(identity(), 1, 0))).toThrow(/data length must equal/);
  });

  it('does not accept array-likes that are not arrays or typed arrays, as before (TypeError)', () => {
    const arrayLike = {
      length: 25,
      ...Object.fromEntries(identity().map((w, i) => [i, w])),
    } as unknown as readonly number[];
    expect(() => customKernel(opaque(), kernelOf(arrayLike))).toThrow(TypeError);
    expect(() => customKernel(opaque(), kernelOf('0'.repeat(25) as unknown as readonly number[]))).toThrow(TypeError);
  });

  it('still accepts a typed array of 25 integers and a frozen array', () => {
    const image = opaque();
    const expected = customKernel(image, kernelOf(identity()));
    expect(
      Array.from(customKernel(image, kernelOf(Int16Array.from(identity()) as unknown as readonly number[])).data)
    ).toEqual(Array.from(expected.data));
    expect(Array.from(customKernel(image, kernelOf(Object.freeze(identity()))).data)).toEqual(
      Array.from(expected.data)
    );
  });

  it('refuses a hole that is filled by an inherited index', () => {
    Object.defineProperty(Array.prototype, 12, { value: 1, configurable: true, writable: true });
    try {
      const weights = new Array<number>(25);
      expect(12 in weights).toBe(true);
      expect(Object.hasOwn(weights, 12)).toBe(false);
      for (let i = 0; i < 25; i++) if (i !== 12) weights[i] = 0;
      expect(() => customKernel(opaque(), kernelOf(weights))).toThrow(RangeError);
    } finally {
      delete (Array.prototype as unknown as Record<number, number>)[12];
    }
  });

  it('refuses a weights array that is not 25 long, as before', () => {
    expect(() => customKernel(opaque(), kernelOf(identity().slice(0, 24)))).toThrow(RangeError);
    expect(() => customKernel(opaque(), kernelOf([...identity(), 0]))).toThrow(RangeError);
  });
});

describe('Custom kernel: dense weights still work', () => {
  it('a dense identity kernel returns the pixels unchanged, alpha included', () => {
    for (const makeImage of [opaque, transparent]) {
      const image = makeImage();
      const out = customKernel(image, kernelOf(identity()));
      expect(Array.from(out.data)).toEqual(Array.from(image.data));
    }
  });

  it('legitimate zero weights are accepted and give the offset', () => {
    const out = customKernel(opaque(), kernelOf(new Array<number>(25).fill(0), 1, 17));
    for (let p = 0; p < 9; p++) {
      expect(Array.from(out.data.slice(p * 4, p * 4 + 3))).toEqual([17, 17, 17]);
      expect(out.data[p * 4 + 3]).toBe(255);
    }
  });

  it('signed weights and negative rounding follow the formula', () => {
    const weights = identity();
    weights[12] = -1;
    const image = opaque();
    const out = customKernel(image, kernelOf(weights, 1, 255));
    for (let p = 0; p < 9; p++)
      for (let c = 0; c < 3; c++) expect(out.data[p * 4 + c]).toBe(255 - image.data[p * 4 + c]);

    const half = identity();
    half[12] = -3;
    const rounded = customKernel(
      { width: 1, height: 1, data: Uint8ClampedArray.of(100, 101, 102, 7) },
      kernelOf(half, 2, 255)
    );
    // -3 * 100 / 2 = -150 -> 255 - 150 = 105; -3 * 101 / 2 = -151.5 -> floor(-151.5 + 0.5) = -151 -> 104; -153 / 1 -> 102
    expect(Array.from(rounded.data)).toEqual([105, 104, 102, 7]);
  });

  it('zero coverage is a bit-exact copy and the input is not mutated', () => {
    const image = transparent();
    const before = Uint8ClampedArray.from(image.data);
    const weights = identity();
    weights[3] = 2;
    const frozen = Object.freeze([...weights]);
    const out = customKernel(image, kernelOf(frozen, 3, 5), new Uint8Array(9));
    expect(Array.from(out.data)).toEqual(Array.from(before));
    expect(Array.from(image.data)).toEqual(Array.from(before));
  });

  it('reads each of the 25 weights once and uses the value it validated', () => {
    const reads = new Array<number>(25).fill(0);
    const weights = identity();
    const trap = identity();
    for (let i = 0; i < 25; i++) {
      const valid = weights[i];
      Object.defineProperty(trap, i, {
        get: () => (++reads[i] === 1 ? valid : 999),
        enumerable: true,
        configurable: true,
      });
    }
    const image = opaque();
    const expected = customKernel(image, kernelOf(identity()));
    const actual = customKernel(image, kernelOf(trap));
    expect(Array.from(actual.data)).toEqual(Array.from(expected.data));
    expect(reads.every((count) => count === 1)).toBe(true);
  });
});
