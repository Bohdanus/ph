import { describe, expect, it } from 'vitest';

import {
  MIN_MAX_MAX_RADIUS,
  maximumFilter,
  minMaxFilter,
  minimumFilter,
  type MinMaxImage,
  type MinMaxKind,
} from '../min-max.ts';

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};

const randomImage = (width: number, height: number, seed: number, clearShare = 0.3): MinMaxImage => {
  const next = rng(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.floor(next() * 256);
    data[i * 4 + 3] = next() < clearShare ? 0 : Math.floor(next() * 256);
  }
  return { width, height, data };
};

/** Brute force from the card: gather the clamped window and pick directly. */
const oracle = (image: MinMaxImage, r: number, kind: MinMaxKind, mask?: Uint8Array): number[] => {
  const { width, height, data } = image;
  const pick = kind === 'minimum' ? Math.min : Math.max;
  const clamp = (v: number, n: number) => Math.min(n - 1, Math.max(0, v));
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const colour: number[][] = [[], [], []];
      const alpha: number[] = [];
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const i = (clamp(y + dy, height) * width + clamp(x + dx, width)) * 4;
          alpha.push(data[i + 3]);
          if (data[i + 3] > 0) for (let c = 0; c < 3; c++) colour[c].push(data[i + c]);
        }
      }
      const o = (y * width + x) * 4;
      const filtered = [...colour.map((v, c) => (v.length ? pick(...v) : data[o + c])), pick(...alpha)];
      const m = mask ? mask[y * width + x] : 255;
      for (let c = 0; c < 4; c++) out.push(Math.floor((data[o + c] * (255 - m) + filtered[c] * m + 127) / 255));
    }
  }
  return out;
};

const KINDS: MinMaxKind[] = ['minimum', 'maximum'];

describe('minMaxFilter', () => {
  it.each(KINDS)(
    '%s matches the brute-force oracle on random images, including radius larger than the image',
    (kind) => {
      for (const [w, h, r] of [
        [9, 7, 1],
        [12, 10, 2],
        [11, 13, 3],
        [5, 4, 7],
        [1, 1, 2],
        [1, 9, 2],
        [10, 1, 4],
        [16, 16, 5],
      ]) {
        for (const seed of [2, 19]) {
          const image = randomImage(w, h, seed * 7 + r);
          expect(Array.from(minMaxFilter(image, r, kind).data), `${w}x${h} r${r}`).toEqual(oracle(image, r, kind));
        }
      }
    }
  );

  it.each(KINDS)('%s matches the oracle with mostly transparent pixels', (kind) => {
    const image = randomImage(14, 11, 404, 0.9);
    expect(Array.from(minMaxFilter(image, 2, kind).data)).toEqual(oracle(image, 2, kind));
  });

  it.each(KINDS)('%s matches the oracle with a fully random mask; mask 0 is a bit-exact copy', (kind) => {
    const image = randomImage(30, 20, 55);
    const next = rng(23);
    const mask = new Uint8Array(600).map(() => Math.floor(next() * 256));
    expect(Array.from(minMaxFilter(image, 2, kind, mask).data)).toEqual(oracle(image, 2, kind, mask));
    expect(Array.from(minMaxFilter(image, 2, kind, new Uint8Array(600)).data)).toEqual(Array.from(image.data));
  });

  it('leaves a constant image unchanged', () => {
    const data = new Uint8ClampedArray(8 * 6 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([70, 140, 210, 255], i);
    for (const kind of KINDS) {
      for (const r of [1, MIN_MAX_MAX_RADIUS]) {
        expect(Array.from(minMaxFilter({ width: 8, height: 6, data }, r, kind).data)).toEqual(Array.from(data));
      }
    }
  });

  it('keeps transparent colour from spreading, and keeps a pixel colour when no window pixel is opaque', () => {
    // 3x1: a transparent black pixel between two opaque greys. Minimum must not pick black.
    const data = new Uint8ClampedArray([100, 100, 100, 255, 0, 0, 0, 0, 150, 150, 150, 255]);
    expect(Array.from(minimumFilter({ width: 3, height: 1, data }, 1).data)).toEqual([
      100, 100, 100, 0, 100, 100, 100, 0, 150, 150, 150, 0,
    ]);
    expect(Array.from(maximumFilter({ width: 3, height: 1, data }, 1).data)).toEqual([
      100, 100, 100, 255, 150, 150, 150, 255, 150, 150, 150, 255,
    ]);
    const clear = new Uint8ClampedArray([1, 2, 3, 0, 4, 5, 6, 0]);
    expect(Array.from(maximumFilter({ width: 2, height: 1, data: clear }, 1).data)).toEqual(Array.from(clear));
  });

  it('does not mutate its input and handles an empty layer', () => {
    const image = randomImage(5, 5, 8);
    const copy = Array.from(image.data);
    minimumFilter(image, 2, new Uint8Array(25).fill(77));
    expect(Array.from(image.data)).toEqual(copy);
    expect(maximumFilter({ width: 0, height: 3, data: new Uint8ClampedArray(0) }, 1).data.length).toBe(0);
  });

  it.each([0, -1, 1.5, MIN_MAX_MAX_RADIUS + 1, Number.NaN])('throws RangeError for radius %s', (r) => {
    expect(() => minimumFilter(randomImage(2, 2, 1), r)).toThrow(RangeError);
  });

  it('throws RangeError for a bad kind, buffer or mask', () => {
    expect(() => minMaxFilter(randomImage(2, 2, 1), 1, 'median' as MinMaxKind)).toThrow(RangeError);
    expect(() => maximumFilter({ width: 2, height: 2, data: new Uint8ClampedArray(5) }, 1)).toThrow(RangeError);
    expect(() => maximumFilter(randomImage(2, 2, 1), 1, new Uint8Array(1))).toThrow(RangeError);
  });

  // --- NEW TESTS FOR MISSING COVERAGE ---

  describe('sentinel boundary values', () => {
    it('minimum filter uses sentinel 256 at image edges', () => {
      const img: MinMaxImage = {
        width: 5,
        height: 5,
        data: new Uint8ClampedArray(5 * 5 * 4),
      };
      for (let i = 0; i < 25; i++) {
        img.data[i * 4] = 150;
        img.data[i * 4 + 1] = 150;
        img.data[i * 4 + 2] = 150;
        img.data[i * 4 + 3] = 255;
      }
      const result = minimumFilter(img, 2);
      for (let i = 0; i < 25; i++) {
        expect(result.data[i * 4]).toBe(150);
        expect(result.data[i * 4 + 1]).toBe(150);
        expect(result.data[i * 4 + 2]).toBe(150);
      }
    });

    it('maximum filter uses sentinel -1 at image edges', () => {
      const img: MinMaxImage = {
        width: 5,
        height: 5,
        data: new Uint8ClampedArray(5 * 5 * 4),
      };
      for (let i = 0; i < 25; i++) {
        img.data[i * 4] = 100;
        img.data[i * 4 + 1] = 100;
        img.data[i * 4 + 2] = 100;
        img.data[i * 4 + 3] = 255;
      }
      const result = maximumFilter(img, 2);
      for (let i = 0; i < 25; i++) {
        expect(result.data[i * 4]).toBe(100);
        expect(result.data[i * 4 + 1]).toBe(100);
        expect(result.data[i * 4 + 2]).toBe(100);
      }
    });

    it('minimum filter sentinel 256 is used when all neighbors transparent', () => {
      const img: MinMaxImage = {
        width: 3,
        height: 3,
        data: new Uint8ClampedArray(3 * 3 * 4),
      };
      for (let i = 0; i < 9; i++) {
        img.data[i * 4 + 3] = 0;
      }
      const result = minimumFilter(img, 1);
      for (let i = 0; i < 9; i++) {
        expect(result.data[i * 4 + 3]).toBe(0);
      }
    });
  });

  describe('blend formula with intermediate mask values', () => {
    it('minimum filter blends correctly with m=128 (mid-gray)', () => {
      const img: MinMaxImage = {
        width: 3,
        height: 3,
        data: new Uint8ClampedArray(3 * 3 * 4),
      };
      for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 3; x++) {
          const idx = (y * 3 + x) * 4;
          const val = x === 1 && y === 1 ? 200 : 128;
          img.data[idx] = val;
          img.data[idx + 1] = val;
          img.data[idx + 2] = val;
          img.data[idx + 3] = 255;
        }
      }
      // With mask 128 (m=128), blend with min neighbor 128
      // For minimum: best=128, m=128
      // blended = floor((200*(255-128) + 128*128 + 127)/255) = floor((200*127 + 16384 + 127)/255) = floor(41811/255) = 164
      const mask = new Uint8Array(9).fill(128);
      const result = minimumFilter(img, 1, mask);
      const centerIdx = (1 * 3 + 1) * 4;
      expect(result.data[centerIdx]).toBe(164);
      expect(result.data[centerIdx + 1]).toBe(164);
      expect(result.data[centerIdx + 2]).toBe(164);
    });

    it('maximum filter blends correctly with m=128 (mid-gray)', () => {
      const img: MinMaxImage = {
        width: 3,
        height: 3,
        data: new Uint8ClampedArray(3 * 3 * 4),
      };
      for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 3; x++) {
          const idx = (y * 3 + x) * 4;
          const val = x === 1 && y === 1 ? 50 : 128;
          img.data[idx] = val;
          img.data[idx + 1] = val;
          img.data[idx + 2] = val;
          img.data[idx + 3] = 255;
        }
      }
      // With mask 128 (m=128), blend with max neighbor 128
      // For maximum: best=128, m=128
      // blended = floor((50*(255-128) + 128*128 + 127)/255) = floor((50*127 + 16384 + 127)/255) = floor(22861/255) = 89
      const mask = new Uint8Array(9).fill(128);
      const result = maximumFilter(img, 1, mask);
      const centerIdx = (1 * 3 + 1) * 4;
      expect(result.data[centerIdx]).toBe(89);
      expect(result.data[centerIdx + 1]).toBe(89);
      expect(result.data[centerIdx + 2]).toBe(89);
    });

    it('minimum filter with mask 0 (m=0) preserves center pixel', () => {
      const img: MinMaxImage = {
        width: 3,
        height: 3,
        data: new Uint8ClampedArray(3 * 3 * 4),
      };
      for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 3; x++) {
          const idx = (y * 3 + x) * 4;
          const val = x === 1 && y === 1 ? 200 : 0;
          img.data[idx] = val;
          img.data[idx + 1] = val;
          img.data[idx + 2] = val;
          img.data[idx + 3] = 255;
        }
      }
      // With mask 0 (m=0), no blending occurs
      const mask = new Uint8Array(9).fill(0);
      const result = minimumFilter(img, 1, mask);
      const centerIdx = (1 * 3 + 1) * 4;
      expect(result.data[centerIdx]).toBe(200);
    });

    it('maximum filter with mask 255 (m=255) replaces with filtered value', () => {
      const img: MinMaxImage = {
        width: 3,
        height: 3,
        data: new Uint8ClampedArray(3 * 3 * 4),
      };
      for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 3; x++) {
          const idx = (y * 3 + x) * 4;
          const val = x === 1 && y === 1 ? 50 : 255;
          img.data[idx] = val;
          img.data[idx + 1] = val;
          img.data[idx + 2] = val;
          img.data[idx + 3] = 255;
        }
      }
      // With mask 255 (m=255), full replacement with filtered value
      const mask = new Uint8Array(9).fill(255);
      const result = maximumFilter(img, 1, mask);
      const centerIdx = (1 * 3 + 1) * 4;
      expect(result.data[centerIdx]).toBe(255);
    });
  });

  describe('radius at MIN_MAX_MAX_RADIUS (100)', () => {
    it('handles radius=100 on small square image', () => {
      const img = randomImage(10, 10, 555);
      const result = minimumFilter(img, MIN_MAX_MAX_RADIUS);
      const expected = oracle(img, MIN_MAX_MAX_RADIUS, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('handles radius=100 on 1xN image', () => {
      const img = randomImage(1, 50, 666);
      const result = minimumFilter(img, MIN_MAX_MAX_RADIUS);
      const expected = oracle(img, MIN_MAX_MAX_RADIUS, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('handles radius=100 on Nx1 image', () => {
      const img = randomImage(50, 1, 777);
      const result = minimumFilter(img, MIN_MAX_MAX_RADIUS);
      const expected = oracle(img, MIN_MAX_MAX_RADIUS, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('handles radius=100 on rectangular image', () => {
      const img = randomImage(20, 5, 888);
      const result = minimumFilter(img, MIN_MAX_MAX_RADIUS);
      const expected = oracle(img, MIN_MAX_MAX_RADIUS, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });
  });

  describe('non-square images with radius exceeding one dimension', () => {
    it('radius > width but <= height', () => {
      const img = randomImage(5, 50, 111);
      const result = minimumFilter(img, 10);
      const expected = oracle(img, 10, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius > height but <= width', () => {
      const img = randomImage(50, 5, 222);
      const result = minimumFilter(img, 10);
      const expected = oracle(img, 10, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius exceeds both dimensions', () => {
      const img = randomImage(8, 8, 333);
      const result = minimumFilter(img, 20);
      const expected = oracle(img, 20, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });
  });

  describe('van Herk/Gil-Werman algorithm block boundaries (k=2r+1)', () => {
    it('radius=1 (k=3) block boundary alignment', () => {
      const img = randomImage(9, 9, 444);
      const result = minimumFilter(img, 1);
      const expected = oracle(img, 1, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius=2 (k=5) block boundary alignment', () => {
      const img = randomImage(10, 10, 555);
      const result = minimumFilter(img, 2);
      const expected = oracle(img, 2, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius=3 (k=7) block boundary alignment', () => {
      const img = randomImage(14, 14, 666);
      const result = minimumFilter(img, 3);
      const expected = oracle(img, 3, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius=4 (k=9) non-aligned width', () => {
      const img = randomImage(13, 13, 777);
      const result = minimumFilter(img, 4);
      const expected = oracle(img, 4, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius=5 (k=11) large block size', () => {
      const img = randomImage(22, 22, 888);
      const result = minimumFilter(img, 5);
      const expected = oracle(img, 5, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });

    it('radius=10 (k=21) stress test', () => {
      const img = randomImage(30, 30, 999);
      const result = minimumFilter(img, 10);
      const expected = oracle(img, 10, 'minimum');
      expect(Array.from(result.data)).toEqual(expected);
    });
  });
});
