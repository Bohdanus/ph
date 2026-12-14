import { describe, expect, it } from 'vitest';

import {
  MAX_COORDINATE,
  TILE_SIZE,
  TileAddressError,
  fitsTileBudget,
  tileCoverageSize,
  tileIndexOf,
  tilesCovering,
  type PixelRect,
} from '../tile-address.ts';

/**
 * PEWORK-369: the size of a tile coverage, and a caller-owned budget for it, WITHOUT enumerating. `tilesCovering`
 * builds the whole list, and the validated geometry allows a rectangle of 2^30 pixels a side, which is
 * 4194304 x 4194304 tiles: far more than an array can hold. The helpers here are checked against `tilesCovering`
 * on every rectangle small enough to enumerate, and against BigInt arithmetic on the giant ones, which are never
 * enumerated.
 */

const rect = (x: number, y: number, width: number, height: number): PixelRect => ({ x, y, width, height });

/** The exact tile count, by BigInt, from the definition (floor of the first pixel, floor of the last pixel). */
const exactCount = (r: PixelRect): bigint => {
  const floorDiv = (value: bigint, by: bigint) => (value >= 0n ? value / by : -((-value + by - 1n) / by));
  const t = BigInt(TILE_SIZE);
  const columns = floorDiv(BigInt(r.x) + BigInt(r.width) - 1n, t) - floorDiv(BigInt(r.x), t) + 1n;
  const rows = floorDiv(BigInt(r.y) + BigInt(r.height) - 1n, t) - floorDiv(BigInt(r.y), t) + 1n;
  return columns * rows;
};

describe('tileCoverageSize', () => {
  it('control: counts the tiles of a small rectangle exactly as the enumeration does, on every placement around the tile edges', () => {
    // x and y around tile boundaries (negative and positive), widths and heights of one pixel up to two tiles and a bit.
    const origins = [-513, -512, -257, -256, -255, -1, 0, 1, 255, 256, 257, 511, 512];
    const sizes = [1, 2, 255, 256, 257, 512, 513];
    let compared = 0;
    for (const x of origins) {
      for (const y of origins) {
        for (const width of sizes) {
          for (const height of sizes) {
            const r = rect(x, y, width, height);
            const tiles = tilesCovering(r);
            const size = tileCoverageSize(r);
            expect(size.count, JSON.stringify(r)).toBe(tiles.length);
            expect(size.columns * size.rows, JSON.stringify(r)).toBe(size.count);
            // The range it reports is the range the enumeration covers, first and last tile.
            expect(size.first, JSON.stringify(r)).toEqual(tiles[0]);
            expect(size.last, JSON.stringify(r)).toEqual(tiles[tiles.length - 1]);
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(13 * 13 * 7 * 7);
  });

  it('control: a seeded random sweep of small rectangles with negative origins matches the enumeration', () => {
    let seed = 369;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let i = 0; i < 3000; i++) {
      const r = rect(
        Math.floor(next() * 6000) - 3000,
        Math.floor(next() * 6000) - 3000,
        1 + Math.floor(next() * 1500),
        1 + Math.floor(next() * 1500)
      );
      expect(tileCoverageSize(r).count, JSON.stringify(r)).toBe(tilesCovering(r).length);
    }
  });

  it('inclusive last tile with half-open edges: the pixel after the rectangle does not count', () => {
    expect(tileCoverageSize(rect(0, 0, 256, 256)).count).toBe(1); // pixels 0..255
    expect(tileCoverageSize(rect(0, 0, 257, 256)).count).toBe(2); // pixel 256 is in tile 1
    expect(tileCoverageSize(rect(0, 0, 256, 257)).count).toBe(2);
    expect(tileCoverageSize(rect(255, 0, 1, 1)).count).toBe(1);
    expect(tileCoverageSize(rect(255, 0, 2, 1)).count).toBe(2); // pixels 255 and 256
    expect(tileCoverageSize(rect(256, 0, 256, 1)).count).toBe(1); // pixels 256..511, all tile 1
    expect(tileCoverageSize(rect(1, 0, 256, 1)).count).toBe(2); // pixels 1..256
  });

  it('negative origins use the floor index: a rectangle ending at -1 stays in tile -1, one reaching 0 adds tile 0', () => {
    expect(tileCoverageSize(rect(-256, -256, 256, 256))).toMatchObject({
      columns: 1,
      rows: 1,
      count: 1,
      first: { tx: -1, ty: -1 },
      last: { tx: -1, ty: -1 },
    });
    expect(tileCoverageSize(rect(-257, 0, 1, 1)).first).toEqual({ tx: -2, ty: 0 });
    expect(tileCoverageSize(rect(-1, -1, 2, 2))).toMatchObject({
      columns: 2,
      rows: 2,
      count: 4,
      first: { tx: -1, ty: -1 },
      last: { tx: 0, ty: 0 },
    });
    expect(tileIndexOf(-1)).toBe(-1); // the same floor rule the helper must agree with
  });

  it('giant fixtures are exact and are never enumerated: 2^30 pixels a side is 4194304 x 4194304 tiles', () => {
    const side = 2 ** 30;
    const aligned = tileCoverageSize(rect(0, 0, side, side));
    expect(aligned).toMatchObject({ columns: 4194304, rows: 4194304, count: 4194304 * 4194304 });
    expect(aligned.count).toBe(2 ** 44);
    expect(BigInt(aligned.count)).toBe(exactCount(rect(0, 0, side, side)));
    // One pixel off the tile grid adds a column and a row: (2^22 + 1)^2, still an exact integer in a double.
    const offset = tileCoverageSize(rect(1, 1, side, side));
    expect(offset).toMatchObject({ columns: 4194305, rows: 4194305 });
    expect(offset.count).toBe(17592194433025);
    expect(BigInt(offset.count)).toBe(exactCount(rect(1, 1, side, side)));
    expect(Number.isSafeInteger(offset.count)).toBe(true);
    // The extremes of the coordinate range: first tile at -2^22, last at 2^22 (the pixel at 2^30 - 1 + ... stays in range).
    const extreme = rect(-MAX_COORDINATE, -MAX_COORDINATE, MAX_COORDINATE, MAX_COORDINATE);
    expect(BigInt(tileCoverageSize(extreme).count)).toBe(exactCount(extreme));
    const high = rect(MAX_COORDINATE, MAX_COORDINATE, MAX_COORDINATE, MAX_COORDINATE);
    expect(BigInt(tileCoverageSize(high).count)).toBe(exactCount(high));
    expect(tileCoverageSize(high).last).toEqual({ tx: 2 ** 23 - 1, ty: 2 ** 23 - 1 });
  });

  it('the count of any valid rectangle is an exact integer: a sweep of giant and ragged rectangles against BigInt', () => {
    let seed = 99;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let i = 0; i < 2000; i++) {
      const r = rect(
        Math.round((next() * 2 - 1) * MAX_COORDINATE),
        Math.round((next() * 2 - 1) * MAX_COORDINATE),
        1 + Math.floor(next() ** 3 * (MAX_COORDINATE - 1)),
        1 + Math.floor(next() ** 3 * (MAX_COORDINATE - 1))
      );
      const size = tileCoverageSize(r);
      expect(BigInt(size.count), JSON.stringify(r)).toBe(exactCount(r));
      expect(Number.isSafeInteger(size.count)).toBe(true);
    }
  });

  it('refuses what tilesCovering refuses, with the same error, before computing anything', () => {
    const bad: PixelRect[] = [
      rect(0, 0, 0, 5),
      rect(0, 0, 5, 0),
      rect(0, 0, -1, 5),
      rect(0.5, 0, 5, 5),
      rect(0, 0.5, 5, 5),
      rect(0, 0, 5.5, 5),
      rect(Number.NaN, 0, 5, 5),
      rect(0, Infinity, 5, 5),
      rect(0, 0, Number.NaN, 5),
      rect(0, 0, 5, Infinity),
      rect(MAX_COORDINATE + 1, 0, 5, 5),
      rect(0, -MAX_COORDINATE - 1, 5, 5),
      rect(0, 0, MAX_COORDINATE + 1, 5),
      rect(0, 0, 5, MAX_COORDINATE + 1),
    ];
    for (const r of bad) {
      expect(() => tileCoverageSize(r), JSON.stringify(r)).toThrow(TileAddressError);
      expect(() => fitsTileBudget(r, 100), JSON.stringify(r)).toThrow(TileAddressError);
      expect(() => tilesCovering(r), JSON.stringify(r)).toThrow(TileAddressError);
    }
  });

  it('control: tilesCovering itself is unchanged: row-major order, one tile for a 1 x 1 raster, partial edges', () => {
    expect(tilesCovering(rect(0, 0, 1, 1))).toEqual([{ tx: 0, ty: 0 }]);
    expect(tilesCovering(rect(-1, -1, 2, 2))).toEqual([
      { tx: -1, ty: -1 },
      { tx: 0, ty: -1 },
      { tx: -1, ty: 0 },
      { tx: 0, ty: 0 },
    ]);
    expect(tilesCovering(rect(0, 0, 513, 1)).map((t) => t.tx)).toEqual([0, 1, 2]);
  });
});

describe('fitsTileBudget', () => {
  it('small and large around an explicit budget: exactly the budget fits, one more does not', () => {
    const r = rect(10, 10, 600, 300); // columns 0..2, rows 0..1: 3 x 2 = 6 tiles
    expect(tileCoverageSize(r).count).toBe(6);
    expect(fitsTileBudget(r, 6)).toBe(true);
    expect(fitsTileBudget(r, 5)).toBe(false);
    expect(fitsTileBudget(r, 7)).toBe(true);
    expect(fitsTileBudget(r, 1)).toBe(false);
    expect(fitsTileBudget(rect(0, 0, 1, 1), 1)).toBe(true);
  });

  it('a budget of zero admits nothing: every valid rectangle covers at least one tile', () => {
    expect(fitsTileBudget(rect(0, 0, 1, 1), 0)).toBe(false);
    expect(fitsTileBudget(rect(-5, -5, 1, 1), 0)).toBe(false);
  });

  it('judges giant rectangles by the count, not by building them', () => {
    const side = 2 ** 30;
    const giant = rect(1, 1, side, side);
    expect(fitsTileBudget(giant, 17592194433025)).toBe(true);
    expect(fitsTileBudget(giant, 17592194433024)).toBe(false);
    expect(fitsTileBudget(giant, 1_000_000)).toBe(false);
    expect(fitsTileBudget(giant, Number.MAX_SAFE_INTEGER)).toBe(true);
    // One tile wide and a million tall: a long thin selection is judged by the product, not by one side.
    const thin = rect(0, 0, 256, 256 * 1_000_000);
    expect(tileCoverageSize(thin).count).toBe(1_000_000);
    expect(fitsTileBudget(thin, 1_000_000)).toBe(true);
    expect(fitsTileBudget(thin, 999_999)).toBe(false);
  });

  it("the budget is the caller's: nothing is imposed globally, and a budget that is not a non-negative safe integer is refused", () => {
    const r = rect(0, 0, 10, 10);
    for (const budget of [Number.NaN, -1, -0.5, 0.5, 1.5, Infinity, -Infinity, 2 ** 53, Number.MAX_VALUE]) {
      expect(() => fitsTileBudget(r, budget), String(budget)).toThrow(TileAddressError);
    }
    for (const budget of [null, undefined, '5', true, [], {}, 5n]) {
      expect(() => fitsTileBudget(r, budget as never), String(typeof budget)).toThrow(TileAddressError);
    }
    expect(fitsTileBudget(r, 0)).toBe(false);
    expect(fitsTileBudget(r, 1)).toBe(true);
    expect(fitsTileBudget(r, Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('agrees with the enumeration on small rectangles at every budget around the true count', () => {
    for (const r of [rect(0, 0, 1, 1), rect(-1, -1, 2, 2), rect(100, 100, 700, 700), rect(-300, 5, 513, 513)]) {
      const count = tilesCovering(r).length;
      for (const budget of [0, count - 1, count, count + 1, count * 10]) {
        if (budget < 0) continue;
        expect(fitsTileBudget(r, budget), `${JSON.stringify(r)} budget ${budget}`).toBe(count <= budget);
      }
    }
  });
});
