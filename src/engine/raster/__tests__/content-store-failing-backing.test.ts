// Covers what content-store-reentry.test.ts and
// tile-map.test.ts leave open when the backing fails: the second line of defence against a copy a
// failed save left behind, a release that runs past zero, which error is reported when several
// releases fail, a re-staged or cleared tile, and a cleanup error replacing the failure that caused it.
import { describe, expect, it } from 'vitest';

import { RasterStoreError, type ContentId, type RasterStoreErrorCode } from '../content';
import { ContentStore } from '../content-store';
import { prepareReadSet } from '../read-set';
import { createTileMap } from '../tile-map';
import { MemoryBacking, descriptor, importUntiled, meta, randomPixels } from './helpers';

const M = meta();
const tile = (seed: number) => randomPixels('rgba8-unorm', 16, seed);
const codeOf = async (fn: () => unknown): Promise<RasterStoreErrorCode | 'no-error' | 'not-a-store-error'> => {
  try {
    await fn();
  } catch (error) {
    return error instanceof RasterStoreError ? error.code : 'not-a-store-error';
  }
  return 'no-error';
};

/** Fails its first save after leaving a bad copy behind, and its deletes while `deletesFail`. */
class LeavesBadCopy extends MemoryBacking {
  failNextSave = true;
  deletesFail = true;
  override save(id: ContentId, payload: Uint8Array): void {
    if (this.failNextSave) {
      this.failNextSave = false;
      this.saved.set(id, payload.slice(0, 3)); // a torn write that has() will vouch for
      throw new Error('disk full');
    }
    super.save(id, payload);
  }
  override delete(id: ContentId): void {
    if (this.deletesFail) throw new Error('delete failed');
    super.delete(id);
  }
}

describe('a failed save whose copy cannot be deleted', () => {
  it('is saved over by the next eviction, so the content restores byte for byte', async () => {
    const backing = new LeavesBadCopy();
    const store = new ContentStore({ budgetBytes: 4 * 64, backing });
    const bytes = tile(1);
    const id = store.put(M, bytes);

    expect(await codeOf(() => store.evict(id))).toBe('unavailable');
    expect(store.isResident(id)).toBe(true);
    expect(backing.has(id)).toBe(true); // the bad copy is still there, and the backing says it is complete

    expect(store.evict(id)).toBe(true); // must save again instead of trusting has()
    expect(backing.saved.get(id)).toEqual(bytes);
    const lease = await store.acquire(id, 'check');
    expect(lease.copy()).toEqual(bytes);
    lease.release();
    expect(store.verify()).toEqual([]);
  });
});

describe('release', () => {
  it('past zero while a lease still pins the content is refused and changes nothing', async () => {
    const store = new ContentStore({ budgetBytes: 4 * 64 });
    const id = store.put(M, tile(1));
    const lease = store.tryAcquire(id, 'reader')!;
    store.release(id); // the last reference goes; the pin keeps the bytes
    expect(store.refsOf(id)).toBe(0);

    expect(await codeOf(() => store.release(id))).toBe('released');
    expect(store.refsOf(id)).toBe(0);
    expect(store.stats()).toMatchObject({ contents: 1, pins: 1, residentBytes: 64 });
    expect(lease.copy()).toEqual(tile(1));
    lease.release();
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0, residentBytes: 0 });
  });
});

describe('several releases fail', () => {
  const THREE = { x: 0, y: 0, width: 768, height: 1 }; // three 1 KiB tiles
  const build = () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const empty = createTileMap(store, descriptor(THREE));
    const failDeletes = (...messages: string[]) => {
      const remove = backing.delete.bind(backing);
      let n = 0;
      backing.delete = (id) => {
        remove(id);
        if (n < messages.length) throw new Error(messages[n++]);
      };
    };
    return { store, empty, backing, failDeletes };
  };
  const tile1k = (seed: number) => randomPixels('rgba8-unorm', 256, seed);

  it('retire reports the first failure and still gives everything back', () => {
    const { store, empty, failDeletes } = build();
    const map = importUntiled(empty, randomPixels('rgba8-unorm', 768, 8));
    failDeletes('first delete failed', 'second delete failed');
    expect(() => map.retire()).toThrow('first delete failed');
    expect(store.stats().contents).toBe(0);
  });

  it('abort reports the first failure, closes the edit and gives everything back', () => {
    const { store, empty, failDeletes } = build();
    const edit = empty.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, tile1k(1));
    edit.writeTile({ tx: 1, ty: 0 }, tile1k(2));
    failDeletes('first delete failed', 'second delete failed');
    expect(() => edit.abort()).toThrow('first delete failed');
    expect(store.stats()).toMatchObject({ contents: 0, openEdits: 0 });
  });

  it('a read set reports the first failure and releases every pin', async () => {
    const { store, empty, failDeletes } = build();
    const map = importUntiled(empty, randomPixels('rgba8-unorm', 768, 8));
    const set = await prepareReadSet(map, { rects: [THREE] }, 'op');
    map.retire(); // the pins are all that keep the content now
    failDeletes('first delete failed', 'second delete failed');
    expect(() => set.release()).toThrow('first delete failed');
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
  });
});

describe('a tile edit', () => {
  const build = () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const empty = createTileMap(store, descriptor({ x: 0, y: 0, width: 512, height: 1 }));
    return { store, empty, backing };
  };
  const tile1k = (seed: number) => randomPixels('rgba8-unorm', 256, seed);
  const coord = { tx: 0, ty: 0 };

  it('gives back the tile a later clear replaces', () => {
    const { store, empty } = build();
    const edit = empty.beginEdit();
    edit.writeTile(coord, tile1k(1));
    expect(store.stats().contents).toBe(1);
    edit.clearTile(coord);
    expect(store.stats().contents).toBe(0);
    const next = edit.commit();
    expect(next.entries()).toEqual([]);
    expect(store.stats()).toMatchObject({ contents: 0, openEdits: 0 });
  });

  it('aborts cleanly after a tile was cleared', () => {
    const { store, empty } = build();
    const edit = empty.beginEdit();
    edit.clearTile(coord);
    expect(() => edit.abort()).not.toThrow();
    expect(store.stats()).toMatchObject({ contents: 0, openEdits: 0 });
  });

  // The failure that ends the edit is what the caller must see, not what cleaning up after it hit.
  it.each<[string, (edit: ReturnType<ReturnType<typeof build>['empty']['beginEdit']>) => unknown, string]>([
    ['a put that is refused', (edit) => edit.writeTile({ tx: 1, ty: 0 }, new Uint8Array(3)), 'length'],
    ['a tile outside the raster', (edit) => edit.writeTile({ tx: 9, ty: 9 }, tile1k(3)), 'outside-raster'],
  ])('keeps the error of %s when the cleanup also fails', (_name, fail, code) => {
    const { store, empty, backing } = build();
    const edit = empty.beginEdit();
    edit.writeTile(coord, tile1k(1));
    backing.delete = () => {
      throw new Error('delete failed');
    };
    let caught: unknown;
    try {
      fail(edit);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RasterStoreError);
    expect((caught as RasterStoreError).code).toBe(code);
    expect(store.stats()).toMatchObject({ contents: 0, openEdits: 0 });
  });

  it('keeps stale-base when the cleanup also fails', () => {
    const { store, empty, backing } = build();
    const edit = empty.beginEdit();
    edit.writeTile(coord, tile1k(1));
    backing.delete = () => {
      throw new Error('delete failed');
    };
    empty.retire();
    let caught: unknown;
    try {
      edit.commit();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RasterStoreError);
    expect((caught as RasterStoreError).code).toBe('stale-base');
    expect(store.stats()).toMatchObject({ contents: 0, openEdits: 0 });
  });
});
