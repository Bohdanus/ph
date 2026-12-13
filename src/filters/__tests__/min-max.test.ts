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
});
