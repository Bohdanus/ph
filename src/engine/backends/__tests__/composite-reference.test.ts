import { describe, expect, it } from 'vitest';

import {
  assembleTiles,
  CompositeError,
  compositeNormal,
  compositeNormalTiled,
  type PremulImage,
  premultiply,
  splitIntoTiles,
  tileKey,
  type TileStore,
  translateClone,
  translateCloneTiled,
} from '../cpu/composite-reference';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Premultiplied HDR-ish test image: RGB in [-0.5, 3] straight, some exact-zero and full alpha. */
function image(width: number, height: number, seed: number): PremulImage {
  const random = rng(seed);
  const straight = new Float32Array(width * height * 4);
  for (let i = 0; i < straight.length; i += 4) {
    for (let c = 0; c < 3; c++) straight[i + c] = random() * 3.5 - 0.5;
    const roll = random();
    straight[i + 3] = roll < 0.15 ? 0 : roll > 0.85 ? 1 : random();
  }
  return { width, height, pixels: premultiply(straight) };
}

/** Equal sample by sample, treating +0 and -0 as the same value. */
function expectSamePixels(actual: Float32Array, expected: Float32Array) {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(`sample ${i}: expected ${expected[i]}, got ${actual[i]}`);
    }
  }
}

function storeOf(tiles: Map<string, Float32Array>, overrides: Record<string, 'empty' | 'nonresident'> = {}): TileStore {
  return (tx, ty) => overrides[tileKey(tx, ty)] ?? (tiles.get(tileKey(tx, ty)) as Float32Array);
}

describe('monolithic references', () => {
  it('normal composition follows the premultiplied over formula with opacity', () => {
    const bottom = { width: 1, height: 1, pixels: new Float32Array([0.2, 0.4, 0.6, 1]) };
    const top = { width: 1, height: 1, pixels: new Float32Array([0.5, 0, 1.5, 0.5]) }; // HDR blue
    const out = compositeNormal(1, 1, [
      { image: bottom, opacity: 1 },
      { image: top, opacity: 0.5 },
    ]);
    const k = 1 - 0.5 * 0.5;
    expect(Array.from(out.pixels)).toEqual(
      [0.5 * 0.5 + 0.2 * k, 0 + 0.4 * k, 1.5 * 0.5 + 0.6 * k, 0.5 * 0.5 + 1 * k].map(Math.fround)
    );
  });

  it('a fully transparent layer changes nothing, and opacity 0 hides a layer', () => {
    const base = image(3, 2, 1);
    const clear = { width: 3, height: 2, pixels: new Float32Array(24) };
    const one = compositeNormal(3, 2, [{ image: base, opacity: 1 }]);
    expectSamePixels(
      compositeNormal(3, 2, [
        { image: base, opacity: 1 },
        { image: clear, opacity: 1 },
      ]).pixels,
      one.pixels
    );
    expectSamePixels(
      compositeNormal(3, 2, [
        { image: base, opacity: 1 },
        { image: image(3, 2, 2), opacity: 0 },
      ]).pixels,
      one.pixels
    );
  });

  it('refuses bad alpha, non-finite RGB, bad opacity and mismatched sizes', () => {
    const bad = (pixels: number[]) => ({
      image: { width: 1, height: 1, pixels: new Float32Array(pixels) },
      opacity: 1,
    });
    expect(() => compositeNormal(1, 1, [bad([0, 0, 0, 1.5])])).toThrow(CompositeError);
    expect(() => compositeNormal(1, 1, [bad([Number.NaN, 0, 0, 1])])).toThrow(/non-finite/);
    expect(() => compositeNormal(1, 1, [{ ...bad([0, 0, 0, 1]), opacity: 2 }])).toThrow(/opacity/);
    expect(() => compositeNormal(2, 1, [bad([0, 0, 0, 1])])).toThrow(/size/);
  });

  it('translation moves pixels and leaves uncovered area transparent', () => {
    const src = image(4, 3, 3);
    const out = translateClone(src, 1, -1);
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 4; x++) {
        const sx = x - 1;
        const sy = y + 1;
        const expected =
          sx >= 0 && sx < 4 && sy < 3
            ? Array.from(src.pixels.subarray((sy * 4 + sx) * 4, (sy * 4 + sx) * 4 + 4))
            : [0, 0, 0, 0];
        expect(Array.from(out.pixels.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4))).toEqual(expected);
      }
    }
    expect(() => translateClone(src, 0.5, 0)).toThrow(/integers/);
  });

  it('premultiply gives RGB 0 for exact zero alpha', () => {
    expect(Array.from(premultiply(new Float32Array([5, -2, 3, 0])))).toEqual([0, -0, 0, 0]);
  });
});

describe('tiles', () => {
  it('split then assemble is the identity, including partial edge tiles', () => {
    const src = image(10, 7, 4);
    for (const ts of [1, 3, 4, 10, 16]) {
      expectSamePixels(
        assembleTiles({ width: 10, height: 7, tileSize: ts }, splitIntoTiles(src, ts)).pixels,
        src.pixels
      );
    }
  });

  it('assemble refuses a missing tile instead of leaving it transparent', () => {
    const tiles = splitIntoTiles(image(4, 4, 5), 2);
    tiles.delete(tileKey(1, 1));
    expect(() => assembleTiles({ width: 4, height: 4, tileSize: 2 }, tiles)).toThrow(/missing/);
  });
});

describe('tiled composition equals the monolithic reference', () => {
  it.each([
    [10, 7, 4],
    [9, 9, 3],
    [5, 3, 8],
    [16, 16, 4],
  ])('%ix%i document, %i-texel tiles, three layers', (w, h, ts) => {
    const images = [image(w, h, 10), image(w, h, 11), image(w, h, 12)];
    const opacities = [1, 0.7, 0.35];
    const expected = compositeNormal(
      w,
      h,
      images.map((img, i) => ({ image: img, opacity: opacities[i] }))
    );
    const grid = { width: w, height: h, tileSize: ts };
    const result = compositeNormalTiled(
      grid,
      images.map((img, i) => ({ store: storeOf(splitIntoTiles(img, ts)), opacity: opacities[i] }))
    );
    expect(result.status).toBe('done');
    if (result.status === 'done') expectSamePixels(assembleTiles(grid, result.tiles).pixels, expected.pixels);
  });

  it('an empty tile composes like a transparent one', () => {
    const grid = { width: 4, height: 4, tileSize: 2 };
    const base = image(4, 4, 20);
    const top = image(4, 4, 21);
    const topTiles = splitIntoTiles(top, 2);
    const clearTop = new Float32Array(top.pixels);
    clearTop.fill(0, 0, 8); // row 0, x 0..1
    clearTop.fill(0, 16, 24); // row 1, x 0..1
    const expected = compositeNormal(4, 4, [
      { image: base, opacity: 1 },
      { image: { width: 4, height: 4, pixels: clearTop }, opacity: 0.8 },
    ]);
    const result = compositeNormalTiled(grid, [
      { store: storeOf(splitIntoTiles(base, 2)), opacity: 1 },
      { store: storeOf(topTiles, { '0,0': 'empty' }), opacity: 0.8 },
    ]);
    if (result.status !== 'done') throw new Error('refused');
    expectSamePixels(assembleTiles(grid, result.tiles).pixels, expected.pixels);
  });

  it('a nonresident tile on a layer at opacity 0 is not needed and does not refuse', () => {
    const grid = { width: 4, height: 4, tileSize: 2 };
    const base = image(4, 4, 31);
    const result = compositeNormalTiled(grid, [
      { store: storeOf(splitIntoTiles(base, 2)), opacity: 1 },
      { store: () => 'nonresident', opacity: 0 },
    ]);
    if (result.status !== 'done') throw new Error('refused');
    expectSamePixels(
      assembleTiles(grid, result.tiles).pixels,
      compositeNormal(4, 4, [{ image: base, opacity: 1 }]).pixels
    );
  });

  it('a nonresident tile refuses the operation and names it', () => {
    const tiles = splitIntoTiles(image(6, 6, 30), 3);
    const result = compositeNormalTiled({ width: 6, height: 6, tileSize: 3 }, [
      { store: storeOf(tiles, { '1,0': 'nonresident' }), opacity: 1 },
    ]);
    expect(result).toEqual({ status: 'refused', reason: 'nonresident', tile: { tx: 1, ty: 0 } });
  });
});

describe('tiled translation equals the monolithic reference across seams', () => {
  const offsets = [
    [0, 0],
    [1, 0],
    [0, -1],
    [3, 2],
    [-4, 5],
    [7, -3],
    [-11, -8],
    [12, 0],
  ];
  it.each([
    [10, 7, 4],
    [9, 9, 3],
    [5, 3, 8],
  ])('%ix%i document, %i-texel tiles', (w, h, ts) => {
    const src = image(w, h, 40);
    const grid = { width: w, height: h, tileSize: ts };
    const store = storeOf(splitIntoTiles(src, ts));
    for (const [dx, dy] of offsets) {
      const result = translateCloneTiled(grid, store, dx, dy);
      if (result.status !== 'done') throw new Error(`refused at ${dx},${dy}`);
      expectSamePixels(assembleTiles(grid, result.tiles).pixels, translateClone(src, dx, dy).pixels);
    }
  });

  it('refuses when a needed source tile is nonresident, but not when it is not needed', () => {
    const grid = { width: 8, height: 8, tileSize: 4 };
    const store = storeOf(splitIntoTiles(image(8, 8, 50), 4), { '1,1': 'nonresident' });
    // Shifting right by 4 reads only source column 0 tiles: tile (1,1) is not needed.
    expect(translateCloneTiled(grid, store, 4, 0).status).toBe('done');
    // A 1-texel shift reads every source tile, including (1,1).
    expect(translateCloneTiled(grid, store, 1, 1)).toEqual({
      status: 'refused',
      reason: 'nonresident',
      tile: { tx: 1, ty: 1 },
    });
  });

  it('empty source tiles clone as transparent', () => {
    const grid = { width: 4, height: 4, tileSize: 2 };
    const src = image(4, 4, 60);
    const cleared = new Float32Array(src.pixels);
    for (const y of [2, 3]) cleared.fill(0, (y * 4 + 2) * 4, (y * 4 + 4) * 4); // tile (1,1)
    const result = translateCloneTiled(grid, storeOf(splitIntoTiles(src, 2), { '1,1': 'empty' }), -1, -1);
    if (result.status !== 'done') throw new Error('refused');
    expectSamePixels(
      assembleTiles(grid, result.tiles).pixels,
      translateClone({ width: 4, height: 4, pixels: cleared }, -1, -1).pixels
    );
  });
});
