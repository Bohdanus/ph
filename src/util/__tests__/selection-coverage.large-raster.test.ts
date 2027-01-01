// PEWORK-2105: on a raster over the selection pixel limit the coverage is still sized by what the selection reaches, not by
// the raster, and has the bytes the whole-raster mask has.
import { describe, expect, it } from 'vitest';

import { createSelectionAlphaMask } from '../selection.ts';
import { encodeRasterSelectionMask, MAX_RASTER_SELECTION_PIXELS } from '../selection-mask.ts';
import { regionalSelectionMask } from '../selection-coverage.ts';
import type { Size } from '../../contexts/general-types.ts';

/** Just over the limit. */
const LARGE = { width: 4100, height: 4100 };
const LARGEST_SUPPORTED = { width: 5000, height: 5000 };

/** A packed selection of `width` by `height`, with holes in it, placed at (`x`, `y`) of the raster. */
function packed(width: number, height: number, x: number, y: number, holes = true) {
  let state = 7;
  const bits = Uint8Array.from({ length: width * height }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return holes && state >>> 29 === 0 ? 0 : 1;
  });
  const mask = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height })!;
  return { ...mask, x, y };
}

type Mask = ReturnType<typeof regionalSelectionMask>;

/** How many pixels a tool would read differently from the two masks of a `size` raster. */
function differences(mask: Mask, whole: Uint8Array, size: Size): number {
  let count = 0;
  for (let row = 0; row < size.height; row += 1) {
    for (let column = 0; column < size.width; column += 1) {
      let seen = 0;
      if (mask) {
        const x = column - mask.bounds.x;
        const y = row - mask.bounds.y;
        if (x >= 0 && y >= 0 && x < mask.bounds.width && y < mask.bounds.height)
          seen = mask.alpha[y * mask.bounds.width + x]!;
      }
      if (seen !== whole[row * size.width + column]) count += 1;
    }
  }
  return count;
}

const pixels = (mask: Mask) => (mask ? mask.bounds.width * mask.bounds.height : 0);

describe('a small packed selection on a raster over the pixel limit', () => {
  it('is over the limit to begin with', () => {
    expect(LARGE.width * LARGE.height).toBeGreaterThan(MAX_RASTER_SELECTION_PIXELS);
  });

  it.each([
    ['inside, hard', 1200, 900, 0, true],
    ['inside, aliased', 1200, 900, 0, false],
    ['inside, feathered', 1200, 900, 250, true],
    ['at a negative fractional origin', -6.4, -4.6, 250, true],
    ['over the far edge, fractional', 4040.5, 4061.25, 7, false],
  ])(
    '%s: is computed over its reach only, with the alpha of the whole mask',
    (_case, x, y, featherRadius, antiAlias) => {
      const selection = { points: [], rasterMask: packed(128, 128, x, y), featherRadius, antiAlias };

      const mask = regionalSelectionMask(selection, LARGE);

      expect(pixels(mask)).toBeGreaterThan(0);
      expect(pixels(mask)).toBeLessThanOrEqual((128 + 2 * featherRadius + 2) ** 2);
      expect(mask!.alpha).toHaveLength(pixels(mask));
      expect(differences(mask, createSelectionAlphaMask(selection, LARGE, selection), LARGE)).toBe(0);
    }
  );

  it('on the largest supported photo, feathered by 250, covers its reach and not the photo', () => {
    const selection = { points: [], rasterMask: packed(128, 128, 2400, 2400), featherRadius: 250, antiAlias: true };

    const mask = regionalSelectionMask(selection, LARGEST_SUPPORTED);

    expect(mask!.bounds).toEqual({ x: 2150, y: 2150, width: 628, height: 628 });
    const whole = createSelectionAlphaMask(selection, LARGEST_SUPPORTED, selection);
    expect(differences(mask, whole, LARGEST_SUPPORTED)).toBe(0);
  });

  it('reaching no pixel is no mask at all, as the whole mask takes nothing', () => {
    const selection = { points: [], rasterMask: packed(128, 128, 4600, 4200), featherRadius: 250, antiAlias: true };

    expect(regionalSelectionMask(selection, LARGE)).toBeNull();
    expect(createSelectionAlphaMask(selection, LARGE, selection).every((alpha) => alpha === 0)).toBe(true);
  });
});

describe('the pixel limit counts what the selection reaches', () => {
  // A 4096 x 4096 mask is the largest that packs. Placed on a fraction it reaches one column more than the limit holds.
  const full = (x: number) => ({
    points: [],
    rasterMask: packed(4096, 4096, x, 1, false),
    featherRadius: 0,
    antiAlias: false,
  });

  it('a reach of exactly the limit is computed over itself', () => {
    const mask = regionalSelectionMask(full(1), LARGE);

    expect(mask!.bounds).toEqual({ x: 1, y: 1, width: 4096, height: 4096 });
    expect(pixels(mask)).toBe(MAX_RASTER_SELECTION_PIXELS);
  });

  it('one column more takes the whole raster, and no region over the limit is asked for', () => {
    // The region helper throws when asked for more than the limit.
    const selection = full(1.5);

    const mask = regionalSelectionMask(selection, LARGE);

    expect(mask!.bounds).toEqual({ x: 0, y: 0, ...LARGE });
    expect(differences(mask, createSelectionAlphaMask(selection, LARGE, selection), LARGE)).toBe(0);
  });
});

describe('a rectangle on whole pixels at the pixel limit (PEWORK-2110)', () => {
  const rectangle = (width: number, height: number) => ({
    points: [
      { x: 1, y: 1 },
      { x: 1 + width, y: 1 },
      { x: 1 + width, y: 1 + height },
      { x: 1, y: 1 + height },
    ],
    featherRadius: 0,
    antiAlias: false,
  });
  const SIZE = { width: 4200, height: 4200 };

  it.each([
    ['of exactly the limit is computed over itself', 4096, { x: 1, y: 1, width: 4096, height: 4096 }],
    ['one column over it takes the whole raster', 4097, { x: 0, y: 0, ...SIZE }],
  ])('%s', (_case, width, bounds) => {
    const selection = rectangle(width, 4096);

    const mask = regionalSelectionMask(selection, SIZE);

    expect(mask!.bounds).toEqual(bounds);
    expect(differences(mask, createSelectionAlphaMask(selection, SIZE, selection), SIZE)).toBe(0);
  });
});

describe('a feather the region cannot stand in for keeps the whole-raster mask', () => {
  const SMALL = { width: 96, height: 64 };

  it.each([
    ['the distance transform sentinel', 1_000_000],
    ['past it, which covers pixels far from a mask outside the raster', 2_000_000],
    ['not a number', Number.NaN],
    ['negative', -3],
  ])('%s', (_case, featherRadius) => {
    for (const [x, y] of [
      [20, 15],
      [400, 300],
    ] as const) {
      const selection = { points: [], rasterMask: packed(13, 9, x, y), featherRadius, antiAlias: true };

      const mask = regionalSelectionMask(selection, SMALL);

      expect(mask!.bounds).toEqual({ x: 0, y: 0, ...SMALL });
      expect(differences(mask, createSelectionAlphaMask(selection, SMALL, selection), SMALL)).toBe(0);
    }
  });
});
