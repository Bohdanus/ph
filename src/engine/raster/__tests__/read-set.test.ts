import { describe, expect, it } from 'vitest';

import type { RasterStorageFormat } from '../../contracts/raster';
import { RasterStoreError, type RasterStoreErrorCode, bytesPerPixel } from '../content';
import { ContentStore } from '../content-store';
import { footprintTiles, prepareReadSet, withReadSet } from '../read-set';
import { type PixelRect, tileKey, tileValidRect, tilesCovering } from '../tile-address';
import { createTileMap } from '../tile-map';
import {
  MemoryBacking,
  cropUntiled,
  deferred,
  descriptor,
  firstDifference,
  importUntiled,
  randomPixels,
  rng,
} from './helpers';

const codeOf = async (fn: () => unknown): Promise<RasterStoreErrorCode | 'no-error'> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof RasterStoreError) return error.code;
    throw error;
  }
  return 'no-error';
};

const BIG = 64 * 1024 * 1024;

describe('footprintTiles', () => {
  it('lists the tiles under each rectangle once, in row-major order per rectangle', () => {
    const tiles = footprintTiles({
      rects: [
        { x: 0, y: 0, width: 300, height: 10 },
        { x: 200, y: 0, width: 100, height: 10 },
      ],
    });
    expect(tiles.map(tileKey)).toEqual(['0,0', '1,0']);
  });

  it('grows every rectangle by the halo, which can pull in neighbouring tiles', () => {
    const rect = { x: 256, y: 256, width: 4, height: 4 };
    expect(footprintTiles({ rects: [rect] })).toHaveLength(1);
    expect(footprintTiles({ rects: [rect], halo: 1 }).map(tileKey)).toEqual(['0,0', '1,0', '0,1', '1,1']);
    expect(footprintTiles({ rects: [{ x: 10, y: 10, width: 4, height: 4 }], halo: 1 })).toHaveLength(1);
  });

  it('covers the tiles of every level of a multi-resolution read', () => {
    const level0 = { x: 0, y: 0, width: 16, height: 16 };
    const level2 = { x: 512, y: 512, width: 16, height: 16 };
    expect(footprintTiles({ rects: [level0, level2] }).map(tileKey)).toEqual(['0,0', '2,2']);
  });

  it('refuses an empty footprint, a bad rectangle and a bad halo', async () => {
    expect(await codeOf(() => footprintTiles({ rects: [] }))).toBe('invalid-meta');
    expect(() => footprintTiles({ rects: [{ x: 0, y: 0, width: 0, height: 1 }] })).toThrow();
    expect(() => footprintTiles({ rects: [{ x: 0, y: 0, width: 1, height: 1 }], halo: -1 })).toThrow();
  });
});

describe('reading a region equals reading the untiled array', () => {
  const VALID = { x: -300, y: -100, width: 700, height: 300 };
  const FORMATS: RasterStorageFormat[] = ['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'];

  it.each(FORMATS)('for %s, over random rectangles in, across and outside the raster', async (format) => {
    const store = new ContentStore({ budgetBytes: BIG });
    const untiled = randomPixels(format, VALID.width * VALID.height, 17);
    const map = importUntiled(createTileMap(store, descriptor(VALID, { format })), untiled);
    const bpp = bytesPerPixel(format);
    const next = rng(99);
    const rects: PixelRect[] = [
      { x: 0, y: 0, width: 1, height: 1 }, // a single pixel
      { x: -1, y: -1, width: 2, height: 2 }, // straddles the tile corner at the origin
      { x: 255, y: 255, width: 2, height: 2 }, // straddles four tiles
      VALID, // the whole raster
      { x: VALID.x - 50, y: VALID.y - 50, width: VALID.width + 100, height: VALID.height + 100 }, // padded
      { x: 1000, y: 1000, width: 5, height: 5 }, // wholly outside
    ];
    for (let i = 0; i < 40; i++) {
      rects.push({
        x: Math.floor(next() * 1000) - 500,
        y: Math.floor(next() * 600) - 300,
        width: 1 + Math.floor(next() * 400),
        height: 1 + Math.floor(next() * 300),
      });
    }
    for (const rect of rects) {
      await withReadSet(map, { rects: [rect] }, 'test', (set) => {
        const got = set.readRegion(rect);
        expect(got.length).toBe(rect.width * rect.height * bpp);
        expect(firstDifference(got, cropUntiled(untiled, VALID, rect, bpp))).toBe(-1);
      });
    }
    expect(store.stats().pins).toBe(0);
  });

  it('a tile with no entry reads as zero while its neighbours keep their pixels', async () => {
    const valid = { x: 0, y: 0, width: 768, height: 1 };
    const store = new ContentStore({ budgetBytes: BIG });
    const edit = createTileMap(store, descriptor(valid)).beginEdit();
    const middle = randomPixels('rgba8-unorm', 256, 3).map((v) => v | 1); // never all zero
    edit.writeTile({ tx: 1, ty: 0 }, middle);
    const map = edit.commit();
    await withReadSet(map, { rects: [valid] }, 'test', (set) => {
      const all = set.readRegion(valid);
      expect(all.subarray(0, 1024)).toEqual(new Uint8Array(1024));
      expect(all.subarray(1024, 2048)).toEqual(middle);
      expect(all.subarray(2048)).toEqual(new Uint8Array(1024));
      expect(set.tileCount).toBe(3);
      expect(set.pinCount).toBe(1); // only the tile with content needs a pin
    });
  });
});

describe('a halo filter on tiles equals the same filter on the untiled array', () => {
  const VALID = { x: -130, y: -5, width: 300, height: 12 }; // three tile columns, two tile rows
  const box = (sample: (x: number, y: number) => number, x: number, y: number) => {
    let sum = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += sample(x + dx, y + dy);
    return Math.floor(sum / 9);
  };

  it('3x3 box blur of red, zero outside the raster', async () => {
    const store = new ContentStore({ budgetBytes: BIG });
    const untiled = randomPixels('rgba8-unorm', VALID.width * VALID.height, 4);
    const map = importUntiled(createTileMap(store, descriptor(VALID)), untiled);
    const reference = (x: number, y: number) => cropUntiled(untiled, VALID, { x, y, width: 1, height: 1 }, 4)[0];

    const expected = new Uint8Array(VALID.width * VALID.height);
    for (let y = 0; y < VALID.height; y++) {
      for (let x = 0; x < VALID.width; x++) expected[y * VALID.width + x] = box(reference, VALID.x + x, VALID.y + y);
    }

    const tiled = new Uint8Array(VALID.width * VALID.height);
    for (const coord of tilesCovering(VALID)) {
      const rect = tileValidRect(coord, VALID)!;
      await withReadSet(map, { rects: [rect], halo: 1 }, 'blur', (set) => {
        const region = { x: rect.x - 1, y: rect.y - 1, width: rect.width + 2, height: rect.height + 2 };
        const data = set.readRegion(region);
        const at = (x: number, y: number) => data[((y - region.y) * region.width + (x - region.x)) * 4];
        for (let y = rect.y; y < rect.y + rect.height; y++) {
          for (let x = rect.x; x < rect.x + rect.width; x++) {
            tiled[(y - VALID.y) * VALID.width + (x - VALID.x)] = box(at, x, y);
          }
        }
      });
    }
    expect(tiled).toEqual(expected);
    expect(store.stats().pins).toBe(0);
  });

  it('an under-declared halo is an error at the first tile border, not a silent zero', async () => {
    const store = new ContentStore({ budgetBytes: BIG });
    const map = importUntiled(
      createTileMap(store, descriptor(VALID)),
      randomPixels('rgba8-unorm', VALID.width * VALID.height, 4)
    );
    const rect = tileValidRect({ tx: 0, ty: 0 }, VALID)!; // an interior tile
    await withReadSet(map, { rects: [rect], halo: 0 }, 'blur', async (set) => {
      const grown = { x: rect.x - 1, y: rect.y - 1, width: rect.width + 2, height: rect.height + 2 };
      expect(await codeOf(() => set.readRegion(grown))).toBe('outside-footprint');
    });
  });
});

describe('preparing and releasing', () => {
  const VALID = { x: 0, y: 0, width: 768, height: 1 }; // three 1 KiB tiles
  const build = (budgetTiles: number, withBacking = true) => {
    const backing = withBacking ? new MemoryBacking() : undefined;
    const store = new ContentStore({ budgetBytes: budgetTiles * 1024, backing });
    const untiled = randomPixels('rgba8-unorm', 768, 8);
    const map = importUntiled(createTileMap(store, descriptor(VALID)), untiled);
    return { backing, store, map, untiled, ids: map.entries().map((e) => e.id) };
  };
  const nothingHeld = (store: ContentStore) => {
    expect(store.stats().pins).toBe(0);
    expect(store.stats().reservedBytes).toBe(0);
    expect(store.pinsByOwner().size).toBe(0);
  };

  it('release lets go of every pin even if the backing fails to delete one', async () => {
    const { store, map, backing } = build(3);
    const set = await prepareReadSet(map, { rects: [VALID] }, 'op');
    map.retire(); // the pins are now all that keep the content
    const remove = backing!.delete.bind(backing);
    backing!.delete = () => {
      backing!.delete = remove;
      throw new Error('delete failed');
    };
    expect(() => set.release()).toThrow('delete failed');
    nothingHeld(store);
    expect(store.stats().contents).toBe(0);
  });

  it('a preparation that fails reports that failure and keeps no reference', async () => {
    const { store, map, backing, ids } = build(3);
    store.evict(ids[2]);
    backing!.failIds.add(ids[2]);
    const remove = backing!.delete.bind(backing);
    backing!.delete = () => {
      backing!.delete = remove;
      throw new Error('delete failed');
    };
    const preparing = codeOf(() => prepareReadSet(map, { rects: [VALID] }, 'op'));
    map.retire(); // the preparation's own references are now the last ones
    expect(await preparing).toBe('unavailable');
    nothingHeld(store);
    expect(store.stats().contents).toBe(0);
  });

  it('pins what it reads and lets go on success', async () => {
    const { store, map } = build(3);
    const set = await prepareReadSet(map, { rects: [VALID] }, 'op');
    expect(store.stats().pins).toBe(3);
    expect(store.pinsByOwner().get('op')).toBe(3);
    set.release();
    set.release();
    expect(set.released).toBe(true);
    nothingHeld(store);
    expect(await codeOf(() => set.readRegion(VALID))).toBe('released');
  });

  it('withReadSet releases the pins when the operation throws', async () => {
    const { store, map } = build(3);
    await expect(
      withReadSet(map, { rects: [VALID] }, 'op', () => {
        throw new Error('operation failed');
      })
    ).rejects.toThrow('operation failed');
    nothingHeld(store);
  });

  it('withReadSet releases the pins when an async operation rejects', async () => {
    const { store, map } = build(3);
    await expect(
      withReadSet(map, { rects: [VALID] }, 'op', async () => Promise.reject(new Error('later')))
    ).rejects.toThrow('later');
    nothingHeld(store);
  });

  it('keeps pinned tiles from being evicted until the set is released', async () => {
    const { store, map, ids } = build(3);
    const set = await prepareReadSet(map, { rects: [VALID] }, 'op');
    expect(ids.map((id) => store.evict(id))).toEqual([false, false, false]);
    set.release();
    expect(ids.map((id) => store.evict(id))).toEqual([true, true, true]);
  });

  it('restores evicted tiles before the operation starts and reads the same bytes', async () => {
    const { backing, store, map, ids, untiled } = build(3);
    ids.forEach((id) => store.evict(id));
    expect(store.stats().residentBytes).toBe(0);
    await withReadSet(map, { rects: [VALID] }, 'op', (set) => {
      expect(set.readRegion(VALID)).toEqual(untiled.subarray(0, 768 * 4));
    });
    expect(backing!.loads).toBe(3);
    nothingHeld(store);
  });

  it('restores only the tiles the footprint touches', async () => {
    const { backing, store, map, ids } = build(3);
    ids.forEach((id) => store.evict(id));
    await withReadSet(map, { rects: [{ x: 300, y: 0, width: 10, height: 1 }] }, 'op', () => {});
    expect(backing!.loads).toBe(1);
    expect(store.isResident(ids[1])).toBe(true);
    expect(store.isResident(ids[0])).toBe(false);
  });

  it('fails as a whole when one tile cannot be restored, and releases every pin it took', async () => {
    const { backing, store, map, ids } = build(3);
    ids.forEach((id) => store.evict(id));
    backing!.failIds.add(ids[2]);
    expect(await codeOf(() => prepareReadSet(map, { rects: [VALID] }, 'op'))).toBe('unavailable');
    nothingHeld(store);
    // Nothing was mutated: the map is unchanged and a later attempt works once the backing recovers.
    expect(map.size).toBe(3);
    backing!.failIds.clear();
    await withReadSet(map, { rects: [VALID] }, 'op', () => {});
    nothingHeld(store);
  });

  it('refuses before reading anything when the footprint cannot fit in the budget', async () => {
    const { store, map, ids } = build(2);
    ids.forEach((id) => store.evict(id));
    expect(await codeOf(() => prepareReadSet(map, { rects: [VALID] }, 'op'))).toBe('budget');
    nothingHeld(store);
    expect(store.stats().residentBytes + store.stats().reservedBytes).toBeLessThanOrEqual(store.budgetBytes);
  });

  it('with no backing, missing residency cannot occur and a full footprint still prepares', async () => {
    const { store, map } = build(3, false);
    await withReadSet(map, { rects: [VALID] }, 'op', (set) => expect(set.pinCount).toBe(3));
    nothingHeld(store);
  });

  it('honours cancellation before and during a restore', async () => {
    const { backing, store, map, ids } = build(3);
    ids.forEach((id) => store.evict(id));
    const early = new AbortController();
    early.abort();
    expect(await codeOf(() => prepareReadSet(map, { rects: [VALID] }, 'op', { signal: early.signal }))).toBe('aborted');
    expect(backing!.loads).toBe(0);
    nothingHeld(store);

    const gate = deferred();
    backing!.gate = gate.promise;
    const late = new AbortController();
    const pending = prepareReadSet(map, { rects: [VALID] }, 'op', { signal: late.signal });
    await Promise.resolve();
    late.abort();
    gate.resolve();
    expect(await codeOf(() => pending)).toBe('aborted');
    nothingHeld(store);
  });

  it('does not hand back a read set when cancellation lands after every tile was already pinned', async () => {
    const { store, map } = build(3);
    const controller = new AbortController();
    const pending = prepareReadSet(map, { rects: [VALID] }, 'op', { signal: controller.signal });
    controller.abort(); // all three tiles are resident, so their pins are already taken
    expect(await codeOf(() => pending)).toBe('aborted');
    nothingHeld(store);
  });

  it('lets the operation finish on a revision that was retired after preparation', async () => {
    const { store, map, untiled } = build(3);
    const set = await prepareReadSet(map, { rects: [VALID] }, 'op');
    map.retire();
    expect(set.readRegion(VALID)).toEqual(untiled.subarray(0, 768 * 4));
    expect(store.stats().contents).toBe(3); // pinned, so not freed yet
    set.release();
    expect(store.stats().contents).toBe(0);
    nothingHeld(store);
  });

  it('keeps tiles alive when the revision is retired while they are still being restored', async () => {
    const { backing, store, map, ids, untiled } = build(3);
    ids.forEach((id) => store.evict(id));
    const gate = deferred();
    backing!.gate = gate.promise;
    const pending = prepareReadSet(map, { rects: [VALID] }, 'op');
    await Promise.resolve();
    map.retire(); // the map lets go mid-restore; the read set's own references hold the content
    gate.resolve();
    const set = await pending;
    expect(set.readRegion(VALID)).toEqual(untiled.subarray(0, 768 * 4));
    set.release();
    expect(store.stats().contents).toBe(0);
    nothingHeld(store);
  });

  it('refuses to prepare a revision that is already retired', async () => {
    const { store, map } = build(3);
    map.retire();
    expect(await codeOf(() => prepareReadSet(map, { rects: [VALID] }, 'op'))).toBe('retired');
    nothingHeld(store);
  });

  it('refuses a read outside the prepared tiles even when the region is inside the raster', async () => {
    const { store, map } = build(3);
    await withReadSet(map, { rects: [{ x: 0, y: 0, width: 256, height: 1 }] }, 'op', async (set) => {
      expect(await codeOf(() => set.readRegion({ x: 0, y: 0, width: 257, height: 1 }))).toBe('outside-footprint');
      expect(await codeOf(() => set.readRegion({ x: 300, y: 0, width: 1, height: 1 }))).toBe('outside-footprint');
      expect(set.readRegion({ x: 0, y: 0, width: 256, height: 1 }).length).toBe(1024);
    });
    nothingHeld(store);
  });

  it('refuses a malformed region', async () => {
    const { map } = build(3);
    await withReadSet(map, { rects: [VALID] }, 'op', (set) => {
      expect(() => set.readRegion({ x: 0, y: 0, width: 0, height: 1 })).toThrow();
      expect(() => set.readRegion({ x: 0.5, y: 0, width: 1, height: 1 })).toThrow();
    });
  });
});
