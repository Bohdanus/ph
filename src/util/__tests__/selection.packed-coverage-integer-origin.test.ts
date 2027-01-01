/**
 * Coverage of a packed selection mask through `createSelectionAlphaMask` (PEWORK-2168): the whole-pixel shortcut and the
 * fractional overlap loop both give the area each destination cell shares with the selected source cells.
 */
import { describe, expect, it } from 'vitest';

import { createSelectionAlphaMask } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';

const seeded = (seed: number) => {
  let state = seed >>> 0 || 1;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * n);
  };
};

const overlap = (a: number, b: number) => Math.max(0, Math.min(a + 1, b + 1) - Math.max(a, b));

/** Area arithmetic over every source cell, sharing nothing with the code under test. */
const reference = (bits: Uint8Array, mask: { x: number; y: number; width: number; height: number }, size: number[]) => {
  const [width, height] = size as [number, number];
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let area = 0;
      for (let sy = 0; sy < mask.height; sy++) {
        for (let sx = 0; sx < mask.width; sx++) {
          if (bits[sy * mask.width + sx]) area += overlap(x, mask.x + sx) * overlap(y, mask.y + sy);
        }
      }
      out[y * width + x] = Math.round(area * 255);
    }
  }
  return out;
};

const coverage = (bits: Uint8Array, mask: { x: number; y: number; width: number; height: number }, size: number[]) => {
  const packed = encodeRasterSelectionMask(bits, mask.width, mask.height, {
    x: 0,
    y: 0,
    width: mask.width,
    height: mask.height,
  });
  // Nothing selected has no packed form: there is no raster mask to cover.
  if (!packed) return null;
  return createSelectionAlphaMask(
    { points: [], rasterMask: { ...packed, x: mask.x, y: mask.y } },
    { width: size[0]!, height: size[1]! },
    { antiAlias: true }
  );
};

describe('packed selection coverage', () => {
  it.each([
    ['whole-pixel', [0, 0]],
    ['fractional', [0.125, 0]],
    ['fractional', [0, 0.5]],
    ['fractional', [0.625, 0.25]],
  ] as const)('matches the area each cell shares, %s origin %j', (_, [dx, dy]) => {
    let compared = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = seeded(seed);
      const width = 1 + r(11);
      const height = 1 + r(7);
      const density = r(5);
      const bits = Uint8Array.from({ length: width * height }, () => (r(4) < density ? 1 : 0));
      // Translations both ways, past all four sides and wholly outside.
      const mask = { x: r(25) - 12 + dx, y: r(19) - 9 + dy, width, height };
      const size = [1 + r(13), 1 + r(9)];
      const actual = coverage(bits, mask, size);
      if (!actual) continue;
      compared += 1;
      expect(actual, `seed ${seed}`).toEqual(reference(bits, mask, size));
    }
    expect(compared).toBeGreaterThan(150);
  });
});
