import { describe, expect, it } from 'vitest';

import { offset, type OffsetImage, type OffsetMode } from '../offset.ts';

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

const randomImage = (width: number, height: number, seed: number): OffsetImage => {
  const next = rng(seed);
  return { width, height, data: new Uint8ClampedArray(width * height * 4).map(() => Math.floor(next() * 256)) };
};

/** From the card's definition, with each mode spelled out independently of the implementation. */
const oracle = (image: OffsetImage, dx: number, dy: number, mode: OffsetMode, mask?: Uint8Array): number[] => {
  const { width, height, data } = image;
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sx = x - dx;
      let sy = y - dy;
      let shifted = [0, 0, 0, 0];
      if (mode === 'wrap') {
        while (sx < 0) sx += width;
        while (sy < 0) sy += height;
        sx %= width;
        sy %= height;
      } else if (mode === 'repeat') {
        sx = Math.min(width - 1, Math.max(0, sx));
        sy = Math.min(height - 1, Math.max(0, sy));
      }
      if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
        const i = (sy * width + sx) * 4;
        shifted = Array.from(data.slice(i, i + 4));
      }
      const o = (y * width + x) * 4;
      const m = mask ? mask[y * width + x] : 255;
      for (let c = 0; c < 4; c++) out.push(Math.floor((data[o + c] * (255 - m) + shifted[c] * m + 127) / 255));
    }
  }
  return out;
};

const MODES: OffsetMode[] = ['wrap', 'repeat', 'transparent'];

describe('offset', () => {
  it.each(MODES)('matches the oracle in %s mode for offsets inside, at and beyond the layer size', (mode) => {
    const image = randomImage(7, 5, 21);
    for (const [dx, dy] of [
      [1, 0],
      [0, -2],
      [3, 4],
      [-6, 2],
      [7, 5],
      [-7, -5],
      [15, -11],
      [-100, 33],
    ]) {
      expect(Array.from(offset(image, dx, dy, mode).data), `${dx},${dy}`).toEqual(oracle(image, dx, dy, mode));
    }
  });

  it.each(MODES)('offset 0,0 is a bit-exact copy in %s mode', (mode) => {
    const image = randomImage(6, 4, 5);
    expect(Array.from(offset(image, 0, 0, mode).data)).toEqual(Array.from(image.data));
  });

  it('wraps by whole layer sizes to an exact copy', () => {
    const image = randomImage(6, 4, 6);
    expect(Array.from(offset(image, 12, -8, 'wrap').data)).toEqual(Array.from(image.data));
  });

  it('shifts a known row in each mode', () => {
    // A 4x1 row of pixels whose red channel is 1, 2, 3, 4 (alpha 255); offset dx = 1.
    const data = new Uint8ClampedArray([1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255, 4, 0, 0, 255]);
    const red = (mode: OffsetMode) =>
      Array.from(offset({ width: 4, height: 1, data }, 1, 0, mode).data).filter((_, i) => i % 4 === 0);
    expect(red('wrap')).toEqual([4, 1, 2, 3]);
    expect(red('repeat')).toEqual([1, 1, 2, 3]);
    expect(red('transparent')).toEqual([0, 1, 2, 3]);
    expect(Array.from(offset({ width: 4, height: 1, data }, 1, 0, 'transparent').data.slice(0, 4))).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('matches the oracle with a fully random coverage mask, and mask 0 is a bit-exact copy', () => {
    const image = randomImage(30, 20, 31);
    const next = rng(17);
    const mask = new Uint8Array(600).map(() => Math.floor(next() * 256));
    for (const mode of MODES) {
      expect(Array.from(offset(image, 4, -3, mode, mask).data)).toEqual(oracle(image, 4, -3, mode, mask));
      expect(Array.from(offset(image, 4, -3, mode, new Uint8Array(600)).data)).toEqual(Array.from(image.data));
    }
  });

  it('does not mutate its input and handles an empty layer', () => {
    const image = randomImage(3, 3, 2);
    const copy = Array.from(image.data);
    offset(image, 1, 1, 'wrap', new Uint8Array(9).fill(90));
    expect(Array.from(image.data)).toEqual(copy);
    expect(offset({ width: 0, height: 0, data: new Uint8ClampedArray(0) }, 3, 3, 'wrap').data.length).toBe(0);
  });

  it('throws RangeError for bad arguments', () => {
    const image = randomImage(2, 2, 1);
    expect(() => offset(image, 0.5, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, Number.NaN, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'mirror' as OffsetMode)).toThrow(RangeError);
    expect(() => offset({ width: 2, height: 2, data: new Uint8ClampedArray(3) }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(3))).toThrow(RangeError);
  });
});
