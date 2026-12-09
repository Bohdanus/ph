// Imported from the reviewed-not-approved Drive candidate PEWORK-52 v5 (Drive id 1nkTFSZxtURNcW3rukKPKPRc_vLVV5SkF);
// not yet independently reviewed; coordinate convention differs from liquify-field.ts (lattice vs pixel-centre).
import { describe, expect, it } from 'vitest';

import {
  FreezeMask,
  LIQUIFY_SNAP_EPSILON,
  LIQUIFY_TILE_SIZE,
  SparseDisplacementField,
} from '../liquify-tiled-field.ts';

/** Round-to-nearest into IEEE half precision's 10-bit mantissa (normal range only). */
function roundToFloat16(value: number): number {
  if (value === 0) return 0;
  const exponent = Math.floor(Math.log2(Math.abs(value)));
  const ulp = 2 ** (Math.max(exponent, -14) - 10);
  return Math.round(value / ulp) * ulp;
}

function read(field: SparseDisplacementField, ix: number, iy: number): [number, number] {
  const out: [number, number] = [0, 0];
  field.getInto(ix, iy, out);
  return out;
}

describe('SparseDisplacementField storage', () => {
  it('reads zero from absent tiles and does not allocate for zero writes', () => {
    const field = new SparseDisplacementField();
    expect(read(field, 5, 7)).toEqual([0, 0]);
    field.set(5, 7, 0, 0);
    expect(field.tileCount).toBe(0);
  });

  it('allocates one 512 KB tile per touched 256x256 block, including negative indices', () => {
    const field = new SparseDisplacementField();
    field.set(10, 10, 1.5, -2.5);
    field.set(LIQUIFY_TILE_SIZE - 1, LIQUIFY_TILE_SIZE - 1, 3, 4);
    expect(field.tileCount).toBe(1);
    field.set(LIQUIFY_TILE_SIZE, 0, 5, 6);
    field.set(-1, -1, 7, 8);
    expect(field.tileCount).toBe(3);
    expect(read(field, 10, 10)).toEqual([1.5, -2.5]);
    expect(read(field, LIQUIFY_TILE_SIZE, 0)).toEqual([5, 6]);
    expect(read(field, -1, -1)).toEqual([7, 8]);
    const [exported] = field.exportTiles().values();
    expect(exported.byteLength).toBe(LIQUIFY_TILE_SIZE * LIQUIFY_TILE_SIZE * 2 * 4);
  });

  it('round-trips a window that straddles tile boundaries and frees tiles written back to zero', () => {
    const field = new SparseDisplacementField();
    const x0 = LIQUIFY_TILE_SIZE - 3;
    const y0 = -2;
    const window = new Float32Array(8 * 6 * 2);
    for (let i = 0; i < window.length; i++) window[i] = i + 1;
    field.writeWindow(window, x0, y0, 8, x0, y0, 8, 6);
    expect(field.tileCount).toBe(4);
    expect(field.readWindow(x0, y0, 8, 6)).toEqual(window);

    field.writeWindow(new Float32Array(8 * 6 * 2), x0, y0, 8, x0, y0, 8, 6);
    expect(field.tileCount).toBe(0);
  });

  it('never allocates tiles for an all-zero window and compact frees zeroed tiles', () => {
    const field = new SparseDisplacementField();
    field.writeWindow(new Float32Array(4 * 4 * 2), 0, 0, 4, 0, 0, 4, 4);
    expect(field.tileCount).toBe(0);

    field.set(1, 1, 1, 0);
    field.set(1, 1, 0, 0);
    expect(field.tileCount).toBe(1);
    expect(field.compact()).toBe(1);
    expect(field.tileCount).toBe(0);
  });

  it('exports copies, imports copies, drops zero tiles and rejects malformed tiles', () => {
    const field = new SparseDisplacementField();
    field.set(3, 4, 9, 10);
    const exported = field.exportTiles();
    exported.get('0,0')![0] = 123;
    expect(read(field, 0, 0)).toEqual([0, 0]);

    const copy = new SparseDisplacementField();
    copy.importTiles(field.exportTiles());
    expect(read(copy, 3, 4)).toEqual([9, 10]);

    const tileLength = LIQUIFY_TILE_SIZE * LIQUIFY_TILE_SIZE * 2;
    copy.importTiles(new Map([['2,2', new Float32Array(tileLength)]]));
    expect(copy.tileCount).toBe(0);
    expect(() => copy.importTiles(new Map([['0,0', new Float32Array(10)]]))).toThrow(RangeError);
    expect(() => copy.importTiles(new Map([['a,b', new Float32Array(tileLength)]]))).toThrow(RangeError);
  });

  it('rejects non-finite tile values and leaves the field untouched when an import fails', () => {
    const field = new SparseDisplacementField();
    field.set(3, 4, 9, 10);
    const tileLength = LIQUIFY_TILE_SIZE * LIQUIFY_TILE_SIZE * 2;
    const poisoned = new Float32Array(tileLength);
    poisoned[7] = NaN;
    const good = new Float32Array(tileLength);
    good[0] = 1;
    expect(() =>
      field.importTiles(
        new Map([
          ['1,1', good],
          ['2,2', poisoned],
        ])
      )
    ).toThrow(RangeError);
    expect(read(field, 3, 4)).toEqual([9, 10]);
    expect(field.tileCount).toBe(1);
  });

  it('reports the largest displacement and the occupied tile coordinates', () => {
    const field = new SparseDisplacementField();
    field.set(0, 0, 3, 4);
    field.set(LIQUIFY_TILE_SIZE * 2, -LIQUIFY_TILE_SIZE, 0, 1);
    expect(field.maxMagnitude()).toBe(5);
    expect(field.tileCoordinates()).toEqual(
      expect.arrayContaining([
        { tileX: 0, tileY: 0 },
        { tileX: 2, tileY: -1 },
      ])
    );
  });

  it('exposes a snap epsilon below the visible threshold', () => {
    expect(LIQUIFY_SNAP_EPSILON).toBeLessThan(0.01);
  });
});

describe('SparseDisplacementField sampling', () => {
  it('is exact at lattice sites for both interpolators', () => {
    const field = new SparseDisplacementField();
    field.set(10, 10, 2, -3);
    field.set(11, 10, 4, 1);
    const out: [number, number] = [0, 0];
    field.sampleBilinear(10, 10, out);
    expect(out).toEqual([2, -3]);
    field.sampleBicubic(10, 10, out);
    expect(out).toEqual([2, -3]);
  });

  it('interpolates midpoints bilinearly and reproduces a linear field bicubically', () => {
    const field = new SparseDisplacementField();
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) field.set(x, y, 2 * x + 1, -3 * y + 0.5);
    const out: [number, number] = [0, 0];
    field.sampleBilinear(3.25, 4.5, out);
    expect(out[0]).toBeCloseTo(2 * 3.25 + 1, 6);
    expect(out[1]).toBeCloseTo(-3 * 4.5 + 0.5, 6);
    field.sampleBicubic(3.25, 4.5, out);
    expect(out[0]).toBeCloseTo(2 * 3.25 + 1, 5);
    expect(out[1]).toBeCloseTo(-3 * 4.5 + 0.5, 5);
  });
});

describe('Coordinate precision gate', () => {
  it('keeps a smooth 400 px displacement gradient free of derivative staircases in Float32', () => {
    const width = 2000;
    const field = new SparseDisplacementField();
    const smoothstep = (t: number): number => t * t * (3 - 2 * t);
    const slope = (t: number): number => (400 * 6 * t * (1 - t)) / (width - 1);
    for (let x = 0; x < width; x++) field.set(x, 0, 400 * smoothstep(x / (width - 1)), 0);

    let float32Error = 0;
    let float16Error = 0;
    for (let x = 1; x < width - 1; x++) {
      const t = x / (width - 1);
      const f32 = (read(field, x + 1, 0)[0] - read(field, x - 1, 0)[0]) / 2;
      const f16 =
        (roundToFloat16(400 * smoothstep((x + 1) / (width - 1))) -
          roundToFloat16(400 * smoothstep((x - 1) / (width - 1)))) /
        2;
      float32Error = Math.max(float32Error, Math.abs(f32 - slope(t)));
      float16Error = Math.max(float16Error, Math.abs(f16 - slope(t)));
    }
    expect(float32Error).toBeLessThan(1e-4);
    // The same field stored as half floats steps by 0.25 px above 256 px: the staircase the
    // spec forbids. This documents why the field is Float32.
    expect(float16Error).toBeGreaterThan(0.05);
  });
});

describe('FreezeMask', () => {
  it('locks exactly at 1, releases exactly at 0 and frees emptied tiles', () => {
    const mask = new FreezeMask();
    expect(mask.get(4, 4)).toBe(0);
    mask.adjust(4, 4, 1);
    expect(mask.get(4, 4)).toBe(1);
    expect(mask.tileCount).toBe(1);
    mask.adjust(4, 4, -1);
    expect(mask.get(4, 4)).toBe(0);
    expect(mask.tileCount).toBe(0);
  });

  it('moves partially toward frozen and thawed and ignores thaw on absent tiles', () => {
    const mask = new FreezeMask();
    mask.adjust(-5, 300, -0.5);
    expect(mask.tileCount).toBe(0);
    mask.adjust(-5, 300, 0.5);
    expect(mask.get(-5, 300)).toBeCloseTo(0.5, 2);
    mask.adjust(-5, 300, -0.5);
    expect(mask.get(-5, 300)).toBeCloseTo(0.25, 2);
  });
});
