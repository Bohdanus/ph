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

  it.each(MODES)('returns fresh empty rasters without changing the extents in %s mode', (mode) => {
    for (const [width, height] of [
      [0, 0],
      [0, 3],
      [3, 0],
    ]) {
      const image = { width, height, data: new Uint8ClampedArray(0) };
      const result = offset(image, 2, -3, mode, new Uint8Array(0));
      expect(result).toEqual(image);
      expect(result).not.toBe(image);
      expect(result.data).not.toBe(image.data);
    }
  });

  it('validates input before returning an empty raster', () => {
    const image = { width: 0, height: 3, data: new Uint8ClampedArray(0) };
    expect(() => offset({ ...image, data: new Uint8ClampedArray(4) }, 0, 0, 'wrap')).toThrow('data length');
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(1))).toThrow('mask length');
    expect(() => offset(image, 0.5, 0, 'wrap')).toThrow('dx and dy');
    expect(() => offset(image, 0, 0, 'mirror' as OffsetMode)).toThrow('unknown offset mode');
  });

  it('throws RangeError for bad arguments', () => {
    const image = randomImage(2, 2, 1);
    expect(() => offset(image, 0.5, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, Number.NaN, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'mirror' as OffsetMode)).toThrow(RangeError);
    expect(() => offset({ width: 2, height: 2, data: new Uint8ClampedArray(3) }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(3))).toThrow(RangeError);
  });

  // --- Added tests for missing coverage ---

  it('accepts Uint8ClampedArray as mask and matches Uint8Array behaviour', () => {
    const image = randomImage(10, 8, 42);
    const next = rng(99);
    const maskU8 = new Uint8Array(80).map(() => Math.floor(next() * 256));
    const maskClamped = new Uint8ClampedArray(maskU8);
    for (const mode of MODES) {
      const outU8 = offset(image, 3, -2, mode, maskU8);
      const outClamped = offset(image, 3, -2, mode, maskClamped);
      expect(Array.from(outU8.data)).toEqual(Array.from(outClamped.data));
    }
  });

  it('handles mask boundary values 0 and 255 and intermediate values deterministically', () => {
    const data = new Uint8ClampedArray([
      100,
      150,
      200,
      255, // pixel 0
      50,
      60,
      70,
      255, // pixel 1
    ]);
    const image: OffsetImage = { width: 2, height: 1, data };
    // mask = 0 -> bit-exact copy of source
    expect(Array.from(offset(image, 1, 0, 'wrap', new Uint8Array([0, 0])).data)).toEqual(Array.from(data));
    // mask = 255 -> bit-exact copy of shifted
    const shifted255 = offset(image, 1, 0, 'wrap', new Uint8Array([255, 255])); // wrap: pixel 0 gets pixel 1, pixel 1 gets pixel 0
    expect(Array.from(shifted255.data)).toEqual([50, 60, 70, 255, 100, 150, 200, 255]);
    // mask = 128 -> 50/50 blend (floor((src * 127 + shifted * 128 + 127) / 255))
    const blended = offset(image, 1, 0, 'wrap', new Uint8Array([128, 128]));
    const expected0 = [
      Math.floor((100 * 127 + 50 * 128 + 127) / 255),
      Math.floor((150 * 127 + 60 * 128 + 127) / 255),
      Math.floor((200 * 127 + 70 * 128 + 127) / 255),
      255,
    ];
    const expected1 = [
      Math.floor((50 * 127 + 100 * 128 + 127) / 255),
      Math.floor((60 * 127 + 150 * 128 + 127) / 255),
      Math.floor((70 * 127 + 200 * 128 + 127) / 255),
      255,
    ];
    expect(Array.from(blended.data)).toEqual([...expected0, ...expected1]);
  });

  it('uses mask values directly without clamping; values >255 wrap per Uint8Array semantics', () => {
    // Uint8Array truncates to 8 bits; 256 -> 0, 257 -> 1, 511 -> 255, etc.
    // Production uses mask[p] directly without clamping, so it follows Uint8Array semantics.
    const data = new Uint8ClampedArray([100, 0, 0, 255, 0, 0, 0, 255]);
    const image: OffsetImage = { width: 2, height: 1, data };
    // mask[0] = 256 (== 0) -> copy source; mask[1] = 257 (== 1) -> almost source
    const mask = new Uint8Array([256, 257]);
    const out = offset(image, 1, 0, 'wrap', mask);
    expect(out.data[0]).toBe(100); // mask 0 -> source pixel 0 red
    expect(out.data[4]).toBe(0); // mask 1 -> ~source pixel 1 red (which is 0)
  });

  it('throws RangeError for dx/dy exceeding Number.isSafeInteger boundary', () => {
    const image = randomImage(4, 4, 1);
    const maxSafe = Number.MAX_SAFE_INTEGER;
    expect(() => offset(image, maxSafe + 1, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, 0, maxSafe + 1, 'wrap')).toThrow(RangeError);
    expect(() => offset(image, -(maxSafe + 1), 0, 'wrap')).toThrow(RangeError);
    // max safe integer itself should work (no throw)
    expect(() => offset(image, maxSafe, 0, 'wrap')).not.toThrow();
    expect(() => offset(image, 0, maxSafe, 'wrap')).not.toThrow();
  });

  it('validates width and height as non-negative integers', () => {
    const data = new Uint8ClampedArray(16);
    expect(() => offset({ width: -1, height: 2, data }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 2, height: -1, data }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 1.5, height: 2, data }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 2, height: 1.5, data }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: Number.NaN, height: 2, data }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 2, height: Number.NaN, data }, 0, 0, 'wrap')).toThrow(RangeError);
    // zero dimensions are valid
    expect(offset({ width: 0, height: 0, data: new Uint8ClampedArray(0) }, 0, 0, 'wrap').data.length).toBe(0);
    expect(offset({ width: 0, height: 5, data: new Uint8ClampedArray(0) }, 0, 0, 'wrap').data.length).toBe(0);
    expect(offset({ width: 5, height: 0, data: new Uint8ClampedArray(0) }, 0, 0, 'wrap').data.length).toBe(0);
  });

  it('validates data length matches width * height * 4 exactly', () => {
    expect(() => offset({ width: 2, height: 2, data: new Uint8ClampedArray(15) }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 2, height: 2, data: new Uint8ClampedArray(17) }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 2, height: 2, data: new Uint8ClampedArray(0) }, 0, 0, 'wrap')).toThrow(RangeError);
    expect(() => offset({ width: 2, height: 2, data: new Uint8ClampedArray(16) }, 0, 0, 'wrap')).not.toThrow();
  });

  it('validates mask length matches width * height exactly', () => {
    const image = randomImage(3, 4, 1);
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(11))).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(13))).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(0))).toThrow(RangeError);
    expect(() => offset(image, 0, 0, 'wrap', new Uint8Array(12))).not.toThrow();
  });

  it('handles large dimensions without throwing (memory permitting)', () => {
    // 1000x1000 = 4M pixels = 16MB data array - should work within test memory limits
    const large = randomImage(1000, 1000, 123);
    const out = offset(large, 123, -456, 'wrap');
    expect(out.width).toBe(1000);
    expect(out.height).toBe(1000);
    expect(out.data.length).toBe(1000 * 1000 * 4);
    // Verify a few pixels against oracle
    expect(Array.from(out.data.slice(0, 4))).toEqual(oracle(large, 123, -456, 'wrap').slice(0, 4));
  });
});
