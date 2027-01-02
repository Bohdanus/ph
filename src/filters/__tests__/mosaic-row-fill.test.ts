import { describe, expect, it } from 'vitest';

import { mosaic } from '../mosaic.ts';

// PEWORK-2324: an unmasked mosaic fills packed rows. The oracle is the per-pixel definition, and a mask of 255
// everywhere takes the scalar loop, so both must give the same bytes.
const oracle = (data: Uint8ClampedArray, width: number, height: number, size: number) => {
  const out = new Uint8ClampedArray(data.length);
  for (let cy = 0; cy < height; cy += size) {
    for (let cx = 0; cx < width; cx += size) {
      const pixels: number[] = [];
      for (let y = cy; y < Math.min(height, cy + size); y++) {
        for (let x = cx; x < Math.min(width, cx + size); x++) pixels.push((y * width + x) * 4);
      }
      const sa = pixels.reduce((sum, i) => sum + data[i + 3], 0);
      const alpha = Math.floor((sa + Math.floor(pixels.length / 2)) / pixels.length);
      for (const i of pixels) {
        for (let c = 0; c < 3; c++) {
          const sc = pixels.reduce((sum, j) => sum + data[j + c] * data[j + 3], 0);
          out[i + c] = sa === 0 ? data[i + c] : Math.floor((sc + Math.floor(sa / 2)) / sa);
        }
        out[i + 3] = alpha;
      }
    }
  }
  return out;
};

/** Seeded bytes, with the left third fully transparent but colored, and a strip of nearly transparent pixels. */
const source = (width: number, height: number, seed: number) => {
  let state = seed;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    data[i] = state >>> 24;
  }
  for (let p = 0; p < width * height; p++) {
    if (p % width < width / 3) data[p * 4 + 3] = 0;
    else if (p % width === width - 1) data[p * 4 + 3] = p % 5 === 0 ? 1 : 0;
  }
  return data;
};

describe('mosaic row fill', () => {
  it.each([
    [1, 1],
    [1, 9],
    [9, 1],
    [13, 11],
    [16, 16],
  ])('matches the definition at %ix%i for several cell sizes', (width, height) => {
    const data = source(width, height, width * 31 + height);
    const before = data.slice();
    const full = new Uint8Array(width * height).fill(255);
    for (const size of [2, 3, 4, 7, 16, 200]) {
      const expected = oracle(data, width, height, size);
      expect(mosaic({ width, height, data }, size).data, `cell ${size}`).toEqual(expected);
      expect(mosaic({ width, height, data }, size, full).data).toEqual(expected);
    }
    expect(data).toEqual(before);
  });

  it('reads a view that starts inside its buffer', () => {
    const data = source(9, 8, 5).subarray(12, 12 + 7 * 6 * 4);
    expect(mosaic({ width: 7, height: 6, data }, 3).data).toEqual(oracle(data, 7, 6, 3));
  });
});
