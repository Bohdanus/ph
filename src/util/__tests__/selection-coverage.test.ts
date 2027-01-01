// PEWORK-2079: a packed selection is computed only where it can reach, with the same alpha as the whole-raster mask.
import { describe, expect, it, vi } from 'vitest';

import { createSelectionAlphaMask } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';
import { regionalSelectionMask } from '../selection-coverage.ts';

const SIZE = { width: 96, height: 64 };
const LARGE = { width: 600, height: 400 };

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

type Corner = { x: number; y: number };

/** The corners of a rectangle, clockwise on screen from its top left. */
const around = (x: number, y: number, width: number, height: number): Corner[] => [
  { x, y },
  { x: x + width, y },
  { x: x + width, y: y + height },
  { x, y: y + height },
];

/** Every way to walk the same four corners: from any of them, in either direction. */
const walks = (corners: Corner[]) =>
  [corners, [...corners].reverse()].flatMap((order) =>
    order.map((_, start) => order.map((__, index) => order[(index + start) % 4]!))
  );

/** PEWORK-2110: a rectangle on whole pixels is computed over its reach; the whole-raster mask is the older code. */
describe('one rectangle on whole pixels', () => {
  const FEATHERS = [
    [0, true],
    [0, false],
    [0.5, true],
    [2, false],
    [3.8, true],
    [250, true],
  ] as const;

  const expectWholeAlpha = (points: Corner[] | Corner[][], featherRadius: number, antiAlias: boolean) => {
    const selection = { points, featherRadius, antiAlias };
    const mask = regionalSelectionMask(selection, SIZE);
    expect(seen(mask)).toEqual(Array.from(createSelectionAlphaMask(selection, SIZE, selection)));
    return mask;
  };

  it.each([
    ['inside', 20, 15, 13, 9],
    ['of one pixel', 40, 30, 1, 1],
    ['over the top left edge', -6, -4, 13, 9],
    ['over the bottom right edge', 90, 60, 13, 9],
    ['over the whole raster and beyond', -10, -10, 200, 200],
  ])('%s: has the alpha of the whole-raster mask however it is walked', (_place, x, y, width, height) => {
    for (const points of walks(around(x, y, width, height))) {
      for (const [featherRadius, antiAlias] of FEATHERS) {
        const halo = Math.ceil(featherRadius);
        const left = Math.max(0, x - halo);
        const top = Math.max(0, y - halo);

        const mask = expectWholeAlpha(points, featherRadius, antiAlias);

        expect(mask!.bounds).toEqual({
          x: left,
          y: top,
          width: Math.min(SIZE.width, x + width + halo) - left,
          height: Math.min(SIZE.height, y + height + halo) - top,
        });
        expectWholeAlpha([points], featherRadius, antiAlias);
      }
    }
  });

  it.each([
    ['far outside', 400, 300],
    ['against the right edge from outside', SIZE.width, 10],
    ['just above', 10, -9],
  ])('%s: is no mask at all, feathered or not, as the whole mask takes nothing', (_place, x, y) => {
    for (const [featherRadius, antiAlias] of FEATHERS) {
      expect(expectWholeAlpha(around(x, y, 13, 9), featherRadius, antiAlias)).toBeNull();
    }
  });

  const [a, b, c, d] = around(10, 8, 20, 12) as [Corner, Corner, Corner, Corner];

  it.each<[string, Corner[] | Corner[][]]>([
    ['a corner off the pixel grid', around(10.5, 8, 20, 12)],
    ['a side off the pixel grid', around(10, 8, 20.25, 12)],
    ['a fifth vertex on a side', [a, { x: 15, y: 8 }, b, c, d]],
    ['a closing duplicate vertex', [a, b, c, d, a]],
    ['a triangle', [a, b, c]],
    ['a trapezium', [a, b, { x: 25, y: 20 }, d]],
    ['a skewed last corner', [a, b, c, { x: 10, y: 23 }]],
    ['a bow tie', [a, c, b, d]],
    ['no width', [a, a, d, d]],
    ['no height', [a, b, b, a]],
    ['two rectangles', [around(10, 8, 20, 12), around(40, 30, 5, 5)]],
    ['a rectangle with a hole', [around(10, 8, 20, 12), around(14, 11, 5, 5)]],
    ['a rectangle beside an empty contour', [around(10, 8, 20, 12), []]],
    ['a coordinate past the exact ones', around(10, 8, 2 ** 23, 12)],
    ['a coordinate that is not a number', [a, b, c, { x: Number.NaN, y: 20 }]],
    ['no outline', []],
  ])('%s keeps the whole-raster mask', (_case, points) => {
    for (const [featherRadius, antiAlias] of FEATHERS) {
      const mask = expectWholeAlpha(points, featherRadius, antiAlias);

      expect(mask!.bounds).toEqual({ x: 0, y: 0, ...SIZE });
    }
  });

  it.each([Number.NaN, -3, 1_000_000, Number.POSITIVE_INFINITY])(
    'feathered by %s keeps the whole-raster mask',
    (featherRadius) => {
      const mask = expectWholeAlpha(around(10, 8, 20, 12), featherRadius, true);

      expect(mask!.bounds).toEqual({ x: 0, y: 0, ...SIZE });
    }
  );

  it('beside a packed mask placed nowhere keeps the whole-raster mask', () => {
    const selection = {
      points: around(10, 8, 20, 12),
      rasterMask: packed(13, 9, Number.NaN, 4, 3),
      featherRadius: 2,
      antiAlias: true,
    };

    const mask = regionalSelectionMask(selection, SIZE)!;

    expect(mask.bounds).toEqual({ x: 0, y: 0, ...SIZE });
    expect(seen(mask)).toEqual(Array.from(createSelectionAlphaMask(selection, SIZE, selection)));
  });

  it('allocates nothing the size of the raster', () => {
    const lengths: number[] = [];
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(Uint8Array, {
        construct(target, list, newTarget) {
          const made = Reflect.construct(target, list, newTarget) as Uint8Array;
          lengths.push(made.length);
          return made;
        },
      })
    );
    try {
      regionalSelectionMask({ points: around(200, 150, 16, 12), featherRadius: 5, antiAlias: true }, LARGE);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(Math.max(...lengths)).toBe(26 * 22);
  });
});
