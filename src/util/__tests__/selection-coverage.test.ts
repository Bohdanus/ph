// PEWORK-2079: a packed selection is computed only where it can reach, with the same alpha as the whole-raster mask.
import { describe, expect, it } from 'vitest';

import { createSelectionAlphaMask } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';
import { regionalSelectionMask } from '../selection-coverage.ts';

const SIZE = { width: 96, height: 64 };

/** A packed selection of `width` by `height` with holes in it, placed at (`x`, `y`) of the raster. */
function packed(width: number, height: number, x: number, y: number, seed: number) {
  let state = seed;
  const bits = Uint8Array.from({ length: width * height }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 29 === 0 ? 0 : 1;
  });
  const mask = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height })!;
  return { ...mask, x, y };
}

/** The alpha a tool would read at every pixel of the raster. */
function seen(mask: ReturnType<typeof regionalSelectionMask>): number[] {
  const out = new Array<number>(SIZE.width * SIZE.height).fill(0);
  if (!mask) return out;
  const { alpha, bounds } = mask;
  for (let row = 0; row < bounds.height; row += 1)
    for (let column = 0; column < bounds.width; column += 1)
      out[(bounds.y + row) * SIZE.width + bounds.x + column] = alpha[row * bounds.width + column]!;
  return out;
}

const PLACES = [
  ['inside', 20, 15],
  ['at a fractional position', 20.4, 15.6],
  ['over the top left edge', -6, -4],
  ['over the bottom right edge, fractional', 88.5, 57.25],
  ['against the origin', 0, 0],
  ['wholly outside', 400, 300],
] as const;

describe.each(PLACES)('a packed selection %s', (_place, x, y) => {
  it.each([
    ['hard', 0, true],
    ['aliased', 0, false],
    ['feathered', 2, true],
    ['feathered wider than the raster', 250, true],
    ['feathered and aliased', 7, false],
  ])('%s: has the alpha of the whole-raster mask at every pixel', (_kind, featherRadius, antiAlias) => {
    for (const seed of [1, 2, 3]) {
      const selection = { points: [], rasterMask: packed(13, 9, x, y, seed), featherRadius, antiAlias };

      expect(seen(regionalSelectionMask(selection, SIZE))).toEqual(
        Array.from(createSelectionAlphaMask(selection, SIZE, selection))
      );
    }
  });
});

describe('a raster of a fractional size', () => {
  it('is counted in whole pixels, as the whole-raster mask counts it', () => {
    const size = { width: 95.5, height: 64.5 };
    const selection = { points: [], rasterMask: packed(13, 9, 88, 60, 2), featherRadius: 0, antiAlias: false };
    const { alpha, bounds } = regionalSelectionMask(selection, size)!;

    expect(bounds).toMatchObject({ width: 7, height: 4 });
    expect(alpha).toHaveLength(bounds.width * bounds.height);
    const whole = createSelectionAlphaMask(selection, size, selection);
    for (let row = 0; row < bounds.height; row += 1)
      for (let column = 0; column < bounds.width; column += 1)
        expect(alpha[row * bounds.width + column]).toBe(whole[(bounds.y + row) * 95 + bounds.x + column]);
  });
});

describe('what a tool allocates for its selection', () => {
  const selection = { points: [], rasterMask: packed(13, 9, 20, 15, 5), featherRadius: 2, antiAlias: true };

  it('is the reach of a small packed selection, not the raster', () => {
    const mask = regionalSelectionMask(selection, SIZE)!;

    expect(mask.alpha).toHaveLength(mask.bounds.width * mask.bounds.height);
    expect(mask.bounds.width).toBeLessThan(25);
    expect(mask.bounds.height).toBeLessThan(21);
  });

  it('is nothing for a selection that reaches no pixel of the raster', () => {
    expect(regionalSelectionMask({ ...selection, rasterMask: packed(13, 9, 400, 300, 5) }, SIZE)).toBeNull();
  });

  it('is the whole raster for an outline selection', () => {
    const outline = {
      points: [
        { x: 2, y: 2 },
        { x: 10, y: 2 },
        { x: 10, y: 10 },
      ],
      featherRadius: 0,
      antiAlias: false,
    };

    expect(regionalSelectionMask(outline, SIZE)!.bounds).toEqual({ x: 0, y: 0, ...SIZE });
  });
});
