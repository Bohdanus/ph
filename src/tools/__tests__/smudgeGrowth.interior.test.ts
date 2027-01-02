import { describe, expect, it } from 'vitest';

import { smudgeGrowth } from '../smudgeV2.ts';

/**
 * PEWORK-2337: a region the layer holds whole cannot grow it, so its pixels need no scan. Every answer is checked
 * against a plain reference that visits each region pixel.
 */
type Region = { x: number; y: number; width: number; height: number };

const reference = (pixels: Uint8ClampedArray, region: Region, width: number, height: number) => {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let row = 0; row < region.height; row++)
    for (let column = 0; column < region.width; column++) {
      const x = region.x + column;
      const y = region.y + row;
      const inside = x >= 0 && x < width && y >= 0 && y < height;
      if (!inside && pixels[(row * region.width + column) * 4 + 3] !== 0) {
        xs.push(x);
        ys.push(y);
      }
    }
  return xs.length === 0
    ? null
    : { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
};

/** `region` behind getters that count: the scan reads it once per pixel, so the count is the work done. */
const counted = (region: Region) => {
  let reads = 0;
  const proxy = new Proxy(region, {
    get(target, key) {
      reads++;
      return Reflect.get(target, key);
    },
  });
  return { proxy, reads: () => reads };
};

const opaque = (region: Region) => new Uint8ClampedArray(region.width * region.height * 4).fill(255);

const W = 8;
const H = 6;

describe('smudgeGrowth', () => {
  it.each<[string, Region]>([
    ['the whole layer', { x: 0, y: 0, width: W, height: H }],
    ['an inner rectangle', { x: 2, y: 1, width: 3, height: 3 }],
    ['one pixel', { x: 0, y: 0, width: 1, height: 1 }],
    ['one pixel in the last column and row', { x: W - 1, y: H - 1, width: 1, height: 1 }],
    ['touching the right and bottom edges', { x: 3, y: 2, width: W - 3, height: H - 2 }],
  ])('finds no growth for %s', (_name, region) => {
    expect(smudgeGrowth(opaque(region), region, W, H)).toBeNull();
    expect(reference(opaque(region), region, W, H)).toBeNull();
  });

  it('does not walk the pixels of a region the layer holds whole, however large', () => {
    const region = { x: 0, y: 0, width: 400, height: 300 };
    const { proxy, reads } = counted(region);

    expect(smudgeGrowth(opaque(region), proxy, 400, 300)).toBeNull();

    // The four edges and the two extents, not 120000 pixels.
    expect(reads()).toBeLessThan(10);
  });

  it.each<[string, Region]>([
    ['one column left of the layer', { x: -1, y: 1, width: 3, height: 2 }],
    ['one row above it', { x: 1, y: -1, width: 3, height: 2 }],
    ['one column right of it', { x: W - 2, y: 1, width: 3, height: 2 }],
    ['one row below it', { x: 1, y: H - 1, width: 3, height: 2 }],
    ['over a corner', { x: -2, y: H - 2, width: 4, height: 4 }],
    ['all around it', { x: -2, y: -2, width: W + 4, height: H + 4 }],
    ['wholly outside it', { x: W + 3, y: -9, width: 2, height: 2 }],
  ])('still scans a region %s', (_name, region) => {
    const pixels = opaque(region);

    const grown = smudgeGrowth(pixels, region, W, H);

    expect(grown).toEqual(reference(pixels, region, W, H));
    expect(grown).not.toBeNull();
  });

  it('grows for an outside pixel of alpha 1 and not for colour hidden under alpha 0', () => {
    const region = { x: -1, y: 0, width: 2, height: 1 };
    const pixels = Uint8ClampedArray.from([200, 100, 50, 0, 1, 2, 3, 255]);
    expect(smudgeGrowth(pixels, region, W, H)).toBeNull();
    pixels[3] = 1;
    expect(smudgeGrowth(pixels, region, W, H)).toEqual({ left: -1, top: 0, right: -1, bottom: 0 });
  });

  it('agrees with the reference on seeded regions, and leaves its input alone', () => {
    let seed = 2337;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 48271) >>> 0) % 2147483647;
      return seed % limit;
    };
    let interior = 0;
    let grown = 0;
    for (let trial = 0; trial < 3000; trial++) {
      const width = 1 + next(9);
      const height = 1 + next(9);
      const region = { x: next(15) - 5, y: next(15) - 5, width: 1 + next(8), height: 1 + next(8) };
      const pixels = new Uint8ClampedArray(region.width * region.height * 4);
      for (let i = 0; i < pixels.length; i++) pixels[i] = next(4) === 0 ? 1 + next(255) : 0;
      const before = pixels.slice();

      const result = smudgeGrowth(pixels, region, width, height);

      expect(result, `trial ${trial}`).toEqual(reference(before, region, width, height));
      expect(pixels).toEqual(before);
      if (region.x >= 0 && region.y >= 0 && region.x + region.width <= width && region.y + region.height <= height)
        interior++;
      if (result) grown++;
    }
    // Neither kind was a rarity.
    expect(interior).toBeGreaterThan(50);
    expect(grown).toBeGreaterThan(500);
  });
});
