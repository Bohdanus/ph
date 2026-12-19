import { describe, expect, it } from 'vitest';

import { gaussianBlurRgba8 } from '../gaussian.ts';
import {
  highPass,
  highPassFromBlur,
  SHARPEN_MAX_RADIUS,
  SHARPEN_MIN_RADIUS,
  UNSHARP_MAX_AMOUNT,
  UNSHARP_MAX_THRESHOLD,
  UNSHARP_MIN_AMOUNT,
  unsharpMask,
  unsharpMaskFromBlur,
  type SharpenImage,
} from '../unsharp-mask.ts';

/**
 * PEWORK-246 (FLT-07): the pure Unsharp Mask and High Pass utilities. The card's golden vectors,
 * the boundaries of its formula, and an oracle written from the card's words rather than from the
 * code under test.
 */

const rng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

/** Random RGBA8 with a quarter of the pixels fully transparent and the rest of every alpha. */
const randomImage = (width: number, height: number, seed: number): SharpenImage => {
  const next = rng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = Math.floor(next() * 256);
    data[i * 4 + 1] = Math.floor(next() * 256);
    data[i * 4 + 2] = Math.floor(next() * 256);
    data[i * 4 + 3] = next() < 0.25 ? 0 : Math.floor(next() * 256);
  }
  return { width, height, data };
};

/** A grey, opaque, one-row image from channel values. */
const greyRow = (values: readonly number[]): SharpenImage => {
  const data = new Uint8ClampedArray(values.length * 4);
  values.forEach((value, i) => data.set([value, value, value, 255], i * 4));
  return { width: values.length, height: 1, data };
};

/** The red channel of every pixel. */
const reds = (image: SharpenImage) => Array.from({ length: image.width * image.height }, (_, i) => image.data[i * 4]);

/** One pixel's bytes. */
const pixel = (data: Uint8ClampedArray, index: number) => Array.from(data.subarray(index * 4, index * 4 + 4));

// The card's formulas, written pixel by pixel from the blur, with Math.sign and Math.abs.
const oracleClamp = (value: number) => Math.min(255, Math.max(0, value));

function oracleUnsharp(image: SharpenImage, amount: number, radius: number, threshold: number): Uint8ClampedArray {
  const blurred = gaussianBlurRgba8(image.data, image.width, image.height, radius);
  const out = new Uint8ClampedArray(image.data.length);
  for (let i = 0; i < image.width * image.height; i++) {
    for (let c = 0; c < 3; c++) {
      const s = image.data[i * 4 + c]!;
      const d = s - blurred[i * 4 + c]!;
      out[i * 4 + c] =
        Math.abs(d) >= threshold ? oracleClamp(s + Math.sign(d) * Math.floor((Math.abs(d) * amount + 50) / 100)) : s;
    }
    out[i * 4 + 3] = image.data[i * 4 + 3]!;
  }
  return out;
}

function oracleHighPass(image: SharpenImage, radius: number): Uint8ClampedArray {
  const blurred = gaussianBlurRgba8(image.data, image.width, image.height, radius);
  const out = new Uint8ClampedArray(image.data.length);
  for (let i = 0; i < image.width * image.height; i++) {
    for (let c = 0; c < 3; c++) out[i * 4 + c] = oracleClamp(image.data[i * 4 + c]! - blurred[i * 4 + c]! + 128);
    out[i * 4 + 3] = image.data[i * 4 + 3]!;
  }
  return out;
}

// Validation error message tests
describe('validation error messages', () => {
  it('unsharpMask rejects radius below SHARPEN_MIN_RADIUS with descriptive message', () => {
    const img = randomImage(8, 8, 1);
    const radius = SHARPEN_MIN_RADIUS - 0.1;
    expect(() => unsharpMask(img, 100, radius, 0)).toThrowError(
      `radius must be a number in ${SHARPEN_MIN_RADIUS}..${SHARPEN_MAX_RADIUS}, got ${radius}`
    );
  });

  it('unsharpMask rejects radius above SHARPEN_MAX_RADIUS with descriptive message', () => {
    const img = randomImage(8, 8, 2);
    const radius = SHARPEN_MAX_RADIUS + 0.1;
    expect(() => unsharpMask(img, 100, radius, 0)).toThrowError(
      `radius must be a number in ${SHARPEN_MIN_RADIUS}..${SHARPEN_MAX_RADIUS}, got ${radius}`
    );
  });

  it('unsharpMask rejects amount below UNSHARP_MIN_AMOUNT with descriptive message', () => {
    const img = randomImage(8, 8, 3);
    const amount = UNSHARP_MIN_AMOUNT - 1;
    expect(() => unsharpMask(img, amount, 1, 0)).toThrowError(
      `amount must be an integer in ${UNSHARP_MIN_AMOUNT}..${UNSHARP_MAX_AMOUNT}, got ${amount}`
    );
  });

  it('unsharpMask rejects amount above UNSHARP_MAX_AMOUNT with descriptive message', () => {
    const img = randomImage(8, 8, 4);
    const amount = UNSHARP_MAX_AMOUNT + 1;
    expect(() => unsharpMask(img, amount, 1, 0)).toThrowError(
      `amount must be an integer in ${UNSHARP_MIN_AMOUNT}..${UNSHARP_MAX_AMOUNT}, got ${amount}`
    );
  });

  it('unsharpMask rejects threshold above UNSHARP_MAX_THRESHOLD with descriptive message', () => {
    const img = randomImage(8, 8, 5);
    const threshold = UNSHARP_MAX_THRESHOLD + 1;
    expect(() => unsharpMask(img, 100, 1, threshold)).toThrowError(
      `threshold must be an integer in 0..${UNSHARP_MAX_THRESHOLD}, got ${threshold}`
    );
  });
});

// High Pass identity region tests (radius < 0.3)
describe('highPass identity region (radius < 0.3)', () => {
  it('highPass returns flat 128 grey for radius 0.1', () => {
    const img = randomImage(11, 7, 3);
    const result = highPass(img, 0.1);
    for (let i = 0; i < 11 * 7; i++) {
      expect(result.data[i * 4]).toBe(128);
      expect(result.data[i * 4 + 1]).toBe(128);
      expect(result.data[i * 4 + 2]).toBe(128);
      expect(result.data[i * 4 + 3]).toBe(img.data[i * 4 + 3]);
    }
  });

  it('highPass returns flat 128 grey for radius 0.2', () => {
    const img = randomImage(11, 7, 3);
    const result = highPass(img, 0.2);
    for (let i = 0; i < 11 * 7; i++) {
      expect(result.data[i * 4]).toBe(128);
      expect(result.data[i * 4 + 1]).toBe(128);
      expect(result.data[i * 4 + 2]).toBe(128);
      expect(result.data[i * 4 + 3]).toBe(img.data[i * 4 + 3]);
    }
  });

  it('highPass matches oracle at radius 0.3 (boundary)', () => {
    const img = randomImage(11, 7, 3);
    const result = highPass(img, 0.3);
    const expected = oracleHighPass(img, 0.3);
    expect(result.data).toEqual(expected);
  });
});

const SPIKE = [128, 128, 128, 160, 128, 128, 128];

describe('the card’s golden vectors (grey 7x1, radius 1)', () => {
  it('the blur they start from is the Gaussian reference', () => {
    const blurred = gaussianBlurRgba8(greyRow(SPIKE).data, 7, 1, 1);
    expect(reds({ width: 7, height: 1, data: blurred })).toEqual([128, 130, 136, 141, 136, 130, 128]);
  });

  it('Unsharp Mask, amount 100, threshold 0', () => {
    expect(reds(unsharpMask(greyRow(SPIKE), 100, 1, 0))).toEqual([128, 126, 120, 179, 120, 126, 128]);
  });

  it('Unsharp Mask, amount 100, threshold 5, keeps the differences below 5', () => {
    expect(reds(unsharpMask(greyRow(SPIKE), 100, 1, 5))).toEqual([128, 128, 120, 179, 120, 128, 128]);
  });

  it('Unsharp Mask, amount 250, threshold 0', () => {
    expect(reds(unsharpMask(greyRow(SPIKE), 250, 1, 0))).toEqual([128, 123, 108, 208, 108, 123, 128]);
  });

  it('High Pass', () => {
    expect(reds(highPass(greyRow(SPIKE), 1))).toEqual([128, 126, 120, 147, 120, 126, 128]);
  });

  it('all three colour channels and alpha follow the same vector', () => {
    const out = unsharpMask(greyRow(SPIKE), 100, 1, 0).data;
    const expected = [128, 126, 120, 179, 120, 126, 128];
    expected.forEach((value, i) => expect(pixel(out, i)).toEqual([value, value, value, 255]));
    const high = highPass(greyRow(SPIKE), 1).data;
    [128, 126, 120, 147, 120, 126, 128].forEach((value, i) =>
      expect(pixel(high, i)).toEqual([value, value, value, 255])
    );
  });
});

describe('the combine, from a source and its blur', () => {
  /** A single pixel whose red is `s`, against a blur whose red is `b`; G and B differ so they stay apart. */
  const one = (s: number, b: number, amount: number, threshold: number) =>
    unsharpMaskFromBlur(
      new Uint8ClampedArray([s, 9, 9, 255]),
      new Uint8ClampedArray([b, 9, 9, 255]),
      amount,
      threshold
    )[0];

  it('moves a channel away from the blur by amount percent of the difference, whichever way it lies', () => {
    expect(one(110, 100, 100, 0), 'above the blur').toBe(120);
    expect(one(90, 100, 100, 0), 'below the blur').toBe(80);
    expect(one(110, 100, 50, 0)).toBe(115);
    expect(one(90, 100, 50, 0)).toBe(85);
    expect(one(100, 100, 500, 0), 'equal to the blur').toBe(100);
  });

  it('applies when |d| equals the threshold and keeps the channel below it, in both directions', () => {
    expect(one(110, 100, 100, 10), 'd = +10, threshold 10').toBe(120);
    expect(one(110, 100, 100, 11), 'd = +10, threshold 11').toBe(110);
    expect(one(90, 100, 100, 10), 'd = -10, threshold 10').toBe(80);
    expect(one(90, 100, 100, 11), 'd = -10, threshold 11').toBe(90);
    expect(one(100, 100, 100, 0), 'd = 0 passes a threshold of 0 and changes nothing').toBe(100);
    expect(one(255, 0, 100, 255), 'the largest difference passes the largest threshold').toBe(255);
    expect(one(254, 0, 100, 255), 'one below the largest threshold is kept').toBe(254);
  });

  it('judges the threshold on each channel by itself', () => {
    const source = new Uint8ClampedArray([110, 110, 90, 200]);
    const blurred = new Uint8ClampedArray([100, 108, 100, 7]);
    // Red differs by 10, green by 2, blue by -10: a threshold of 5 applies to red and blue only.
    expect([...unsharpMaskFromBlur(source, blurred, 100, 5)]).toEqual([120, 110, 80, 200]);
  });

  it('rounds the boost half up: floor((|d| * amount + 50) / 100)', () => {
    // |d| * amount = 49 rounds to 0, 50 rounds to 1.
    expect(one(101, 100, 49, 0)).toBe(101);
    expect(one(101, 100, 50, 0)).toBe(102);
    expect(one(107, 100, 7, 0), '7 * 7 = 49').toBe(107);
    expect(one(105, 100, 10, 0), '5 * 10 = 50').toBe(106);
    // 149 rounds down to 1, 150 up to 2.
    expect(one(101, 100, 149, 0)).toBe(102);
    expect(one(101, 100, 150, 0)).toBe(103);
    // And the same below the blur.
    expect(one(99, 100, 49, 0)).toBe(99);
    expect(one(99, 100, 50, 0)).toBe(98);
    expect(one(99, 100, 149, 0)).toBe(98);
    expect(one(99, 100, 150, 0)).toBe(97);
  });

  it('saturates at both ends', () => {
    expect(one(250, 100, 500, 0), 'above 255').toBe(255);
    expect(one(5, 200, 500, 0), 'below 0').toBe(0);
    expect(one(255, 0, 500, 0), 'already at the top').toBe(255);
    expect(one(0, 255, 500, 0), 'already at the bottom').toBe(0);
    expect(one(254, 253, 100, 0), 'lands on 255 exactly').toBe(255);
    expect(one(1, 2, 100, 0), 'lands on 0 exactly').toBe(0);
    expect(one(255, 254, 100, 0), 'one over').toBe(255);
    expect(one(0, 1, 100, 0), 'one under').toBe(0);
  });

  it('is exactly the card’s formula on every source and blur byte', () => {
    // Round half up written another way: a quotient and a remainder of the product by 100.
    const boost = (difference: number, amount: number) => {
      const product = Math.abs(difference) * amount;
      const whole = Math.trunc(product / 100);
      return product - whole * 100 >= 50 ? whole + 1 : whole;
    };
    const source = new Uint8ClampedArray(256 * 256 * 4);
    const blurred = new Uint8ClampedArray(256 * 256 * 4);
    for (let s = 0; s < 256; s++) {
      for (let b = 0; b < 256; b++) {
        source.set([s, s, s, 255], (s * 256 + b) * 4);
        blurred.set([b, b, b, 255], (s * 256 + b) * 4);
      }
    }
    for (const amount of [1, 49, 50, 100, 149, 150, 250, 333, 500]) {
      for (const threshold of [0, 1, 2, 17, 128, 254, 255]) {
        const out = unsharpMaskFromBlur(source, blurred, amount, threshold);
        for (let s = 0; s < 256; s++) {
          for (let b = 0; b < 256; b++) {
            const d = s - b;
            const expected =
              Math.abs(d) < threshold
                ? s
                : Math.max(0, Math.min(255, d < 0 ? s - boost(d, amount) : s + boost(d, amount)));
            const index = (s * 256 + b) * 4;
            if (out[index] !== expected || out[index + 1] !== expected || out[index + 2] !== expected) {
              expect.fail(`s ${s} b ${b} amount ${amount} threshold ${threshold}: got ${out[index]}, want ${expected}`);
            }
          }
        }
      }
    }
  });

  it('High Pass is s - b + 128, saturated, on every source and blur byte', () => {
    const source = new Uint8ClampedArray(256 * 256 * 4);
    const blurred = new Uint8ClampedArray(256 * 256 * 4);
    for (let s = 0; s < 256; s++) {
      for (let b = 0; b < 256; b++) {
        source.set([s, s, s, 255], (s * 256 + b) * 4);
        blurred.set([b, b, b, 255], (s * 256 + b) * 4);
      }
    }
    const out = highPassFromBlur(source, blurred);
    for (let s = 0; s < 256; s++) {
      for (let b = 0; b < 256; b++) {
        const expected = Math.max(0, Math.min(255, s - b + 128));
        const index = (s * 256 + b) * 4;
        if (out[index] !== expected || out[index + 1] !== expected || out[index + 2] !== expected) {
          expect.fail(`s ${s} b ${b}: got ${out[index]}, want ${expected}`);
        }
      }
    }
    expect(highPassFromBlur(new Uint8ClampedArray([255, 0, 128, 9]), new Uint8ClampedArray([0, 255, 128, 1]))).toEqual(
      new Uint8ClampedArray([255, 0, 128, 9])
    );
  });

  it('keeps the source’s alpha byte, whatever the blur’s alpha is', () => {
    const source = new Uint8ClampedArray([10, 20, 30, 77, 40, 50, 60, 0]);
    const blurred = new Uint8ClampedArray([12, 18, 33, 255, 40, 50, 60, 255]);
    expect(unsharpMaskFromBlur(source, blurred, 300, 0)[3]).toBe(77);
    expect(unsharpMaskFromBlur(source, blurred, 300, 0)[7]).toBe(0);
    expect(highPassFromBlur(source, blurred)[3]).toBe(77);
    expect(highPassFromBlur(source, blurred)[7]).toBe(0);
  });

  it('returns new pixels and leaves both inputs alone', () => {
    const source = new Uint8ClampedArray([10, 20, 30, 40, 50, 60, 70, 80]);
    const blurred = new Uint8ClampedArray([15, 25, 35, 45, 55, 65, 75, 85]);
    const sourceCopy = source.slice();
    const blurredCopy = blurred.slice();
    for (const out of [unsharpMaskFromBlur(source, blurred, 200, 0), highPassFromBlur(source, blurred)]) {
      expect(out).not.toBe(source);
      expect(out).not.toBe(blurred);
      expect(out).toHaveLength(8);
    }
    expect(source).toEqual(sourceCopy);
    expect(blurred).toEqual(blurredCopy);
  });
});

describe('Unsharp Mask and High Pass of an image', () => {
  it('leave a constant image unchanged (Unsharp Mask) and 128 grey (High Pass), at every alpha and radius', () => {
    for (const alpha of [255, 91, 1, 0]) {
      const data = new Uint8ClampedArray(6 * 5 * 4);
      for (let i = 0; i < 30; i++) data.set([37, 200, 5, alpha], i * 4);
      const image = { width: 6, height: 5, data };
      for (const radius of [0.1, 0.3, 1, 7.3, 64]) {
        expect(unsharpMask(image, 500, radius, 0).data, `alpha ${alpha}, radius ${radius}`).toEqual(data);
        const high = highPass(image, radius).data;
        for (let i = 0; i < 30; i++)
          expect(pixel(high, i), `alpha ${alpha}, radius ${radius}`).toEqual([128, 128, 128, alpha]);
      }
    }
  });

  it('never changes alpha, on fully transparent, semi-transparent and opaque pixels alike', () => {
    const image = randomImage(13, 9, 5);
    const unsharp = unsharpMask(image, 300, 2.5, 3).data;
    const high = highPass(image, 2.5).data;
    const alphas = new Set<number>();
    for (let i = 3; i < image.data.length; i += 4) {
      alphas.add(image.data[i]!);
      expect(unsharp[i]).toBe(image.data[i]);
      expect(high[i]).toBe(image.data[i]);
    }
    expect(alphas.has(0), 'the image has fully transparent pixels').toBe(true);
    expect(
      [...alphas].some((alpha) => alpha > 0 && alpha < 255),
      'and semi-transparent ones'
    ).toBe(true);
  });

  it('returns a new image of the same size and does not change the one it was given', () => {
    const image = randomImage(7, 4, 11);
    const copy = image.data.slice();
    for (const out of [unsharpMask(image, 120, 1.5, 0), highPass(image, 1.5)]) {
      expect(out.data).not.toBe(image.data);
      expect(out).toMatchObject({ width: 7, height: 4 });
      expect(out.data).toHaveLength(7 * 4 * 4);
    }
    expect(image.data).toEqual(copy);
  });

  it('saturates where a spike meets black: the bright end at 255, the dark neighbours at 0', () => {
    const out = reds(unsharpMask(greyRow([0, 0, 0, 255, 0, 0, 0]), 500, 1, 0));
    expect(out[3]).toBe(255);
    expect(out[2], 'the neighbour of the spike is below the blur, and cannot go under 0').toBe(0);
    expect(reds(highPass(greyRow([0, 0, 0, 255, 0, 0, 0]), 1))[3], 'High Pass of the spike').toBe(255);
    expect(reds(highPass(greyRow([255, 255, 255, 0, 255, 255, 255]), 1))[3], 'and of a dark spike in white').toBe(0);
  });

  it('works on 1x1, 1xN, Nx1 and non-square images, and with a radius wider than the image', () => {
    for (const [width, height] of [
      [1, 1],
      [1, 9],
      [9, 1],
      [2, 3],
      [17, 5],
    ] as const) {
      const image = randomImage(width, height, width * 31 + height);
      for (const radius of [0.3, 4, 64]) {
        expect(unsharpMask(image, 150, radius, 0).data).toEqual(oracleUnsharp(image, 150, radius, 0));
        expect(highPass(image, radius).data).toEqual(oracleHighPass(image, radius));
      }
    }
  });

  it('at radius 0.1 and 0.2, where the Gaussian is the identity, Unsharp Mask changes nothing and High Pass is flat', () => {
    const image = randomImage(11, 7, 3);
    for (const radius of [0.1, 0.2]) {
      expect(unsharpMask(image, 500, radius, 0).data, `radius ${radius}`).toEqual(image.data);
      const high = highPass(image, radius).data;
      for (let i = 0; i < 77; i++)
        expect(pixel(high, i), `radius ${radius}`).toEqual([128, 128, 128, image.data[i * 4 + 3]]);
    }
    expect(unsharpMask(image, 500, 0.3, 0).data, 'radius 0.3 does blur, so it does sharpen').not.toEqual(image.data);
  });

  it('takes the radius to a tenth of a pixel: each tenth is its own blur', () => {
    const image = randomImage(24, 24, 8);
    const seen = new Set<string>();
    for (const radius of [1.1, 1.2, 1.3, 2.3, 2.4]) {
      const out = unsharpMask(image, 200, radius, 0);
      expect(out.data, `radius ${radius}`).toEqual(oracleUnsharp(image, 200, radius, 0));
      seen.add([...out.data].join());
    }
    expect(seen.size).toBe(5);
  });
});

describe('against the card’s formulas, pixel by pixel', () => {
  it('Unsharp Mask matches on random images with transparent pixels, over amounts, radii and thresholds', () => {
    for (const [width, height, seed, radius] of [
      [17, 11, 1, 1],
      [8, 8, 2, 0.1],
      [23, 5, 3, 5.5],
      [5, 19, 4, 64],
      [31, 31, 5, 2.7],
    ] as const) {
      const image = randomImage(width, height, seed);
      for (const [amount, threshold] of [
        [1, 0],
        [100, 0],
        [100, 7],
        [250, 30],
        [500, 255],
        [333, 1],
      ] as const) {
        expect(
          unsharpMask(image, amount, radius, threshold).data,
          `${width}x${height} r${radius} a${amount} t${threshold}`
        ).toEqual(oracleUnsharp(image, amount, radius, threshold));
      }
    }
  });

  it('High Pass matches on random images with transparent pixels', () => {
    for (const [width, height, seed, radius] of [
      [17, 11, 1, 1],
      [8, 8, 2, 0.1],
      [23, 5, 3, 5.5],
      [5, 19, 4, 64],
    ] as const) {
      const image = randomImage(width, height, seed);
      expect(highPass(image, radius).data, `${width}x${height} r${radius}`).toEqual(oracleHighPass(image, radius));
    }
  });
});

describe('validation', () => {
  const image = greyRow(SPIKE);

  it('names the range of the limits it exports', () => {
    expect([UNSHARP_MIN_AMOUNT, UNSHARP_MAX_AMOUNT, UNSHARP_MAX_THRESHOLD]).toEqual([1, 500, 255]);
    expect([SHARPEN_MIN_RADIUS, SHARPEN_MAX_RADIUS]).toEqual([0.1, 64]);
  });

  it('accepts both ends of every range', () => {
    expect(() => unsharpMask(image, 1, 0.1, 0)).not.toThrow();
    expect(() => unsharpMask(image, 500, 64, 255)).not.toThrow();
    expect(() => highPass(image, 0.1)).not.toThrow();
    expect(() => highPass(image, 64)).not.toThrow();
  });

  it.each([
    ['amount 0', () => unsharpMask(image, 0, 1, 0)],
    ['amount 501', () => unsharpMask(image, 501, 1, 0)],
    ['a fractional amount', () => unsharpMask(image, 100.5, 1, 0)],
    ['a NaN amount', () => unsharpMask(image, Number.NaN, 1, 0)],
    ['threshold -1', () => unsharpMask(image, 100, 1, -1)],
    ['threshold 256', () => unsharpMask(image, 100, 1, 256)],
    ['a fractional threshold', () => unsharpMask(image, 100, 1, 0.5)],
    ['radius 0.05', () => unsharpMask(image, 100, 0.05, 0)],
    ['radius 0', () => unsharpMask(image, 100, 0, 0)],
    ['radius 64.1', () => unsharpMask(image, 100, 64.1, 0)],
    ['an infinite radius', () => unsharpMask(image, 100, Number.POSITIVE_INFINITY, 0)],
    ['High Pass radius 0', () => highPass(image, 0)],
    ['High Pass radius 0.05', () => highPass(image, 0.05)],
    ['High Pass radius 65', () => highPass(image, 65)],
    ['a NaN High Pass radius', () => highPass(image, Number.NaN)],
    [
      'an image whose data is not width x height x 4',
      () => highPass({ width: 2, height: 2, data: new Uint8ClampedArray(4) }, 1),
    ],
    ['a blur of another size', () => unsharpMaskFromBlur(new Uint8ClampedArray(8), new Uint8ClampedArray(4), 100, 0)],
    ['a buffer that is not whole pixels', () => highPassFromBlur(new Uint8ClampedArray(6), new Uint8ClampedArray(6))],
    ['combine amount 0', () => unsharpMaskFromBlur(new Uint8ClampedArray(4), new Uint8ClampedArray(4), 0, 0)],
    ['combine threshold 256', () => unsharpMaskFromBlur(new Uint8ClampedArray(4), new Uint8ClampedArray(4), 100, 256)],
  ])('throws a RangeError for %s', (_label, run) => {
    expect(run).toThrow(RangeError);
  });
});
