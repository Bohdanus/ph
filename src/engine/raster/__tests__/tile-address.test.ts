import { describe, expect, it } from 'vitest';

import {
  TILE_SIZE,
  TileAddressError,
  fullTileRect,
  growRect,
  intersectRects,
  rectContains,
  sameRect,
  tileIndexOf,
  tileKey,
  tileValidRect,
  tilesCovering,
} from '../tile-address.ts';

describe('tile addressing', () => {
  it('indexes by floor, so a negative origin addresses the tiles a positive one would', () => {
    expect([0, 1, 255, 256, 257, 511, 512].map(tileIndexOf)).toEqual([0, 0, 0, 1, 1, 1, 2]);
    expect([-1, -2, -255, -256, -257, -512, -513].map(tileIndexOf)).toEqual([-1, -1, -1, -1, -2, -2, -3]);
    // The boundary pixels of tile -1 and tile 0 are adjacent, not overlapping.
    expect(fullTileRect({ tx: -1, ty: 0 })).toEqual({ x: -256, y: 0, width: 256, height: 256 });
    expect(fullTileRect({ tx: 0, ty: 0 })).toEqual({ x: 0, y: 0, width: 256, height: 256 });
  });

  it('keys tiles uniquely, including negatives', () => {
    const keys = new Set([tileKey({ tx: 1, ty: 12 }), tileKey({ tx: 11, ty: 2 }), tileKey({ tx: -1, ty: 1 })]);
    expect(keys.size).toBe(3);
  });

  it('a 1 x 1 raster is one partial tile of one pixel', () => {
    const valid = { x: 0, y: 0, width: 1, height: 1 };
    expect(tilesCovering(valid)).toEqual([{ tx: 0, ty: 0 }]);
    expect(tileValidRect({ tx: 0, ty: 0 }, valid)).toEqual(valid);
  });

  it('a full 256 x 256 raster is exactly one full tile', () => {
    const valid = { x: 0, y: 0, width: TILE_SIZE, height: TILE_SIZE };
    expect(tilesCovering(valid)).toEqual([{ tx: 0, ty: 0 }]);
    expect(tileValidRect({ tx: 0, ty: 0 }, valid)).toEqual(valid);
  });

  it('one pixel past a tile boundary adds a partial tile of one column', () => {
    const valid = { x: 0, y: 0, width: TILE_SIZE + 1, height: 1 };
    expect(tilesCovering(valid)).toEqual([
      { tx: 0, ty: 0 },
      { tx: 1, ty: 0 },
    ]);
    expect(tileValidRect({ tx: 1, ty: 0 }, valid)).toEqual({ x: 256, y: 0, width: 1, height: 1 });
  });

  it('covers a raster spanning the origin in row-major order with partial edges on every side', () => {
    const valid = { x: -300, y: -10, width: 820, height: 20 };
    const tiles = tilesCovering(valid);
    expect(tiles.map(tileKey)).toEqual(['-2,-1', '-1,-1', '0,-1', '1,-1', '2,-1', '-2,0', '-1,0', '0,0', '1,0', '2,0']);
    expect(tileValidRect({ tx: -2, ty: -1 }, valid)).toEqual({ x: -300, y: -10, width: 44, height: 10 });
    expect(tileValidRect({ tx: 0, ty: 0 }, valid)).toEqual({ x: 0, y: 0, width: 256, height: 10 });
    expect(tileValidRect({ tx: 2, ty: 0 }, valid)).toEqual({ x: 512, y: 0, width: 8, height: 10 });
    // A tile the raster does not touch has no valid pixels.
    expect(tileValidRect({ tx: 3, ty: 0 }, valid)).toBeNull();
    expect(tileValidRect({ tx: 0, ty: 1 }, valid)).toBeNull();
  });

  it('the valid rects of the covering tiles partition the raster exactly', () => {
    const valid = { x: -37, y: 250, width: 700, height: 300 };
    let area = 0;
    for (const coord of tilesCovering(valid)) {
      const piece = tileValidRect(coord, valid)!;
      expect(rectContains(valid, piece)).toBe(true);
      expect(rectContains(fullTileRect(coord), piece)).toBe(true);
      area += piece.width * piece.height;
    }
    expect(area).toBe(valid.width * valid.height);
  });

  it('intersects, contains and compares rectangles', () => {
    const a = { x: 0, y: 0, width: 10, height: 10 };
    expect(intersectRects(a, { x: 10, y: 0, width: 5, height: 5 })).toBeNull();
    expect(intersectRects(a, { x: 9, y: 9, width: 5, height: 5 })).toEqual({ x: 9, y: 9, width: 1, height: 1 });
    expect(rectContains(a, { x: 2, y: 2, width: 8, height: 8 })).toBe(true);
    expect(rectContains(a, { x: 2, y: 2, width: 9, height: 8 })).toBe(false);
    expect(sameRect(a, { ...a })).toBe(true);
  });

  it('grows a rectangle by a halo, which can reach tiles it did not cover', () => {
    const rect = { x: 256, y: 256, width: 4, height: 4 };
    expect(tilesCovering(rect)).toHaveLength(1);
    expect(tilesCovering(growRect(rect, 1)).map(tileKey)).toEqual(['0,0', '1,0', '0,1', '1,1']);
    expect(() => growRect(rect, -1)).toThrow(TileAddressError);
    expect(() => growRect(rect, 1.5)).toThrow(TileAddressError);
  });

  it.each([
    [{ x: 0.5, y: 0, width: 1, height: 1 }],
    [{ x: 0, y: 0, width: 0, height: 1 }],
    [{ x: 0, y: 0, width: 1, height: -1 }],
    [{ x: Number.NaN, y: 0, width: 1, height: 1 }],
    [{ x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 1 }],
    [{ x: 2 ** 31, y: 0, width: 1, height: 1 }],
  ])('rejects a malformed rectangle %j', (rect) => {
    expect(() => tilesCovering(rect)).toThrow(TileAddressError);
  });
});
