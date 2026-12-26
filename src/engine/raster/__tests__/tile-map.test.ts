import { describe, expect, it } from 'vitest';

import { LINEAR_SRGB_WORKING } from '../../contracts/color';
import { RasterStoreError, type ContentId, type RasterStoreErrorCode } from '../content';
import { ContentStore } from '../content-store';
import { tileKey, tilesOfRaster } from '../tile-address';
import { createTileMap } from '../tile-map';
import { MemoryBacking, descriptor, importUntiled, randomPixels } from './helpers';

const codeOf = (fn: () => unknown): RasterStoreErrorCode | 'no-error' => {
  try {
    fn();
  } catch (error) {
    if (error instanceof RasterStoreError) return error.code;
    throw error;
  }
  return 'no-error';
};

/** Two 4x4 rgba8 tiles side by side would need a 256+ wide raster; use 3x3 partial tiles instead. */
const SMALL = { x: 0, y: 0, width: 4, height: 4 }; // one 4x4 tile = 64 bytes
const px = (seed: number, pixels = 16) => randomPixels('rgba8-unorm', pixels, seed);

// A raster of two tiles: tile (0,0) is 256x1 and tile (1,0) is 4x1 (one row, 260 wide).
const TWO = { x: 0, y: 0, width: 260, height: 1 };
const TWO_A = 256 * 4;
const TWO_B = 4 * 4;

const newStore = (tiles = 100) => new ContentStore({ budgetBytes: tiles * 1024 });

describe('an empty revision', () => {
  it('reads every tile as logical zero and holds nothing', () => {
    const store = newStore();
    const map = createTileMap(store, descriptor(TWO));
    expect(map.size).toBe(0);
    expect(map.tileCoords().map(tileKey)).toEqual(['0,0', '1,0']);
    expect(map.tileCoords().map((c) => map.idAt(c))).toEqual([null, null]);
    expect(store.stats().contents).toBe(0);
  });

  it('refuses a malformed raster rectangle, profile or type', () => {
    const store = newStore();
    expect(() => createTileMap(store, descriptor({ x: 0, y: 0, width: 0, height: 1 }))).toThrow();
    expect(() => createTileMap(store, descriptor(SMALL, { color: { version: 1 } as never }))).toThrow();
    expect(codeOf(() => createTileMap(store, descriptor(SMALL, { semantic: 'depth' as never })))).toBe('invalid-meta');
    expect(codeOf(() => createTileMap(store, descriptor(SMALL, { format: 'rgb8' as never })))).toBe('invalid-meta');
  });

  it('describes each tile with the map type and the tile size, null outside the raster', () => {
    const map = createTileMap(newStore(), descriptor(TWO, { semantic: 'mask', color: LINEAR_SRGB_WORKING }));
    expect(map.metaAt({ tx: 0, ty: 0 })).toMatchObject({ width: 256, height: 1, semantic: 'mask' });
    expect(map.metaAt({ tx: 1, ty: 0 })).toMatchObject({ width: 4, height: 1, color: LINEAR_SRGB_WORKING });
    expect(map.metaAt({ tx: 2, ty: 0 })).toBeNull();
    expect(map.metaAt({ tx: 0, ty: -1 })).toBeNull();
  });
});

describe('copy-on-write revisions', () => {
  it('publishes a new revision and leaves its parent exactly as it was', () => {
    const store = newStore();
    const base = createTileMap(store, descriptor(TWO));
    const edit = base.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(1, 256));
    const next = edit.commit();
    expect(edit.state).toBe('committed');
    expect(base.idAt({ tx: 0, ty: 0 })).toBeNull();
    expect(base.size).toBe(0);
    expect(next.idAt({ tx: 0, ty: 0 })).not.toBeNull();
    expect(next.parentRevision).toBe(base.revision);
    expect(next.revision).not.toBe(base.revision);
  });

  it('shares unchanged tiles between revisions and keeps the old bytes of a replaced one', () => {
    const store = newStore();
    const r1 = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const a1 = r1.idAt({ tx: 0, ty: 0 })!;
    const b1 = r1.idAt({ tx: 1, ty: 0 })!;
    const edit = r1.beginEdit();
    edit.writeTile({ tx: 1, ty: 0 }, px(2, 4));
    const r2 = edit.commit();

    expect(r2.idAt({ tx: 0, ty: 0 })).toBe(a1); // shared
    expect(r2.idAt({ tx: 1, ty: 0 })).not.toBe(b1); // replaced
    expect(store.refsOf(a1)).toBe(2);
    expect(store.refsOf(b1)).toBe(1);
    expect(store.refsOf(r2.idAt({ tx: 1, ty: 0 })!)).toBe(1);
    // The parent still reads its own bytes.
    const parentLease = store.tryAcquire(b1, 't')!;
    expect(parentLease.copy()).toEqual(px(1, 260).subarray(TWO_A));
    parentLease.release();
    expect(store.stats().contents).toBe(3);
    expect(store.verify()).toEqual([]);
  });

  it('stores identical bytes written again once, so an unchanged write costs no memory', () => {
    const store = newStore();
    const r1 = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const before = store.stats().residentBytes;
    const edit = r1.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(1, 260).subarray(0, TWO_A));
    const r2 = edit.commit();
    expect(r2.idAt({ tx: 0, ty: 0 })).toBe(r1.idAt({ tx: 0, ty: 0 }));
    expect(store.stats().residentBytes).toBe(before);
  });

  it('retiring the parent frees only what no revision still uses', () => {
    const store = newStore();
    const r1 = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const b1 = r1.idAt({ tx: 1, ty: 0 })!;
    const edit = r1.beginEdit();
    edit.writeTile({ tx: 1, ty: 0 }, px(2, 4));
    const r2 = edit.commit();
    r1.retire();
    expect(store.has(b1)).toBe(false);
    expect(store.refsOf(r2.idAt({ tx: 0, ty: 0 })!)).toBe(1);
    expect(store.stats().contents).toBe(2);
    r2.retire();
    expect(store.stats().contents).toBe(0);
    expect(store.stats().residentBytes).toBe(0);
  });

  it('clearTile turns a tile back into logical zero without touching the parent', () => {
    const store = newStore();
    const r1 = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const edit = r1.beginEdit();
    edit.clearTile({ tx: 0, ty: 0 });
    const r2 = edit.commit();
    expect(r2.idAt({ tx: 0, ty: 0 })).toBeNull();
    expect(r2.size).toBe(1);
    expect(r1.idAt({ tx: 0, ty: 0 })).not.toBeNull();
    r1.retire();
    expect(store.stats().contents).toBe(1);
  });

  it('lets two edits fork from one base and publishes both independently', () => {
    const store = newStore();
    const base = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const e1 = base.beginEdit();
    const e2 = base.beginEdit();
    e1.writeTile({ tx: 0, ty: 0 }, px(5, 256));
    e2.writeTile({ tx: 0, ty: 0 }, px(6, 256));
    const r1 = e1.commit();
    const r2 = e2.commit();
    expect(r1.idAt({ tx: 0, ty: 0 })).not.toBe(r2.idAt({ tx: 0, ty: 0 }));
    expect(r1.idAt({ tx: 1, ty: 0 })).toBe(base.idAt({ tx: 1, ty: 0 }));
    expect(store.refsOf(base.idAt({ tx: 1, ty: 0 })!)).toBe(3);
  });

  it('a later write to a tile in the same edit replaces the earlier one and frees it', () => {
    const store = newStore();
    const base = createTileMap(store, descriptor(TWO));
    const edit = base.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(1, 256));
    edit.writeTile({ tx: 0, ty: 0 }, px(2, 256));
    expect(store.stats().contents).toBe(1);
    const next = edit.commit();
    const lease = store.tryAcquire(next.idAt({ tx: 0, ty: 0 })!, 't')!;
    expect(lease.copy()).toEqual(px(2, 256));
    lease.release();
    next.retire();
    expect(store.stats().contents).toBe(0);
  });

  it('keeps equal bytes of a different profile apart in one store', () => {
    const store = newStore();
    const srgb = importUntiled(createTileMap(store, descriptor(SMALL)), px(1));
    const linear = importUntiled(createTileMap(store, descriptor(SMALL, { color: LINEAR_SRGB_WORKING })), px(1));
    expect(linear.idAt({ tx: 0, ty: 0 })).not.toBe(srgb.idAt({ tx: 0, ty: 0 }));
    expect(store.stats().contents).toBe(2);
  });
});

describe('atomic edits', () => {
  const nothingLeft = (store: ContentStore, contents: number, refs: number) => {
    expect(store.stats().contents).toBe(contents);
    expect(store.stats().openEdits).toBe(0);
    expect(store.stats().pins).toBe(0);
    expect(store.stats().reservedBytes).toBe(0);
    expect(refs).toBeGreaterThanOrEqual(0);
  };

  it('a wrong-sized write aborts the whole edit and releases everything it staged', () => {
    const store = newStore();
    const base = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const resident = store.stats().residentBytes;
    const edit = base.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(9, 256));
    expect(codeOf(() => edit.writeTile({ tx: 1, ty: 0 }, px(9, 5)))).toBe('length');
    expect(edit.state).toBe('aborted');
    expect(store.stats().residentBytes).toBe(resident);
    nothingLeft(store, 2, 0);
    expect(codeOf(() => edit.writeTile({ tx: 1, ty: 0 }, px(9, 4)))).toBe('closed');
    expect(codeOf(() => edit.commit())).toBe('closed');
    expect(base.size).toBe(2); // the base is intact and can be edited again
    base.beginEdit().abort();
  });

  it('a tile outside the raster aborts the edit', () => {
    const store = newStore();
    const base = createTileMap(store, descriptor(TWO));
    const edit = base.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(1, 256));
    expect(codeOf(() => edit.writeTile({ tx: 2, ty: 0 }, px(1, 4)))).toBe('outside-raster');
    expect(codeOf(() => edit.clearTile({ tx: 0, ty: 3 }))).toBe('closed');
    nothingLeft(store, 0, 0);
  });

  it('a payload that is not valid for the format aborts the edit', () => {
    const store = newStore();
    const base = createTileMap(store, descriptor(SMALL, { format: 'rgba32f' }));
    const edit = base.beginEdit();
    const bad = new Uint8Array(16 * 16).fill(255); // NaN samples
    expect(codeOf(() => edit.writeTile({ tx: 0, ty: 0 }, bad))).toBe('non-finite');
    expect(edit.state).toBe('aborted');
    nothingLeft(store, 0, 0);
  });

  it('a refusal for budget mid-edit leaves the store as it was before the edit', () => {
    const store = new ContentStore({ budgetBytes: TWO_A + TWO_B + TWO_B }); // room for the base plus one small tile
    const base = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const before = store.stats();
    const edit = base.beginEdit();
    edit.writeTile({ tx: 1, ty: 0 }, px(2, 4)); // fits
    expect(codeOf(() => edit.writeTile({ tx: 0, ty: 0 }, px(3, 256)))).toBe('budget');
    expect(edit.state).toBe('aborted');
    expect(store.stats()).toEqual({ ...before, openEdits: 0 });
    // The base still commits a fresh, smaller edit afterwards.
    const retry = base.beginEdit();
    retry.writeTile({ tx: 1, ty: 0 }, px(4, 4));
    retry.commit();
  });

  it('abort is idempotent, releases staged content, and does nothing after a commit', () => {
    const store = newStore();
    const base = createTileMap(store, descriptor(TWO));
    const edit = base.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(1, 256));
    edit.abort();
    edit.abort();
    nothingLeft(store, 0, 0);
    const second = base.beginEdit();
    second.writeTile({ tx: 0, ty: 0 }, px(1, 256));
    const committed = second.commit();
    second.abort();
    expect(committed.size).toBe(1);
    expect(store.stats().contents).toBe(1);
    expect(codeOf(() => second.commit())).toBe('closed');
  });

  it('an edit whose base was retired cannot commit and releases what it staged', () => {
    const store = newStore();
    const base = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const edit = base.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, px(7, 256));
    base.retire();
    expect(codeOf(() => edit.commit())).toBe('stale-base');
    expect(edit.state).toBe('aborted');
    nothingLeft(store, 0, 0);
  });

  it('counts open edits so a leaked one is visible', () => {
    const store = newStore();
    const base = createTileMap(store, descriptor(TWO));
    const a = base.beginEdit();
    const b = base.beginEdit();
    expect(store.stats().openEdits).toBe(2);
    a.abort();
    b.commit();
    expect(store.stats().openEdits).toBe(0);
  });
});

describe('retiring a revision', () => {
  it('is idempotent, and a retired revision refuses to be read or edited', () => {
    const store = newStore();
    const map = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    map.retire();
    map.retire();
    expect(map.retired).toBe(true);
    expect(codeOf(() => map.idAt({ tx: 0, ty: 0 }))).toBe('retired');
    expect(codeOf(() => map.entries())).toBe('retired');
    expect(codeOf(() => map.beginEdit())).toBe('retired');
    expect(store.stats().contents).toBe(0);
  });

  it('holds memory steady across many copy-on-write and retire cycles', () => {
    const store = newStore();
    let live = importUntiled(createTileMap(store, descriptor(TWO)), px(1, 260));
    const steady = store.stats().residentBytes;
    for (let i = 0; i < 200; i++) {
      const edit = live.beginEdit();
      edit.writeTile({ tx: 1, ty: 0 }, px(100 + (i % 7), 4));
      const next = edit.commit();
      live.retire();
      live = next;
      expect(store.stats().residentBytes).toBeLessThanOrEqual(steady);
      expect(store.stats().contents).toBe(2);
    }
    expect(store.stats().openEdits).toBe(0);
    live.retire();
    expect(store.stats()).toMatchObject({ contents: 0, residentBytes: 0 });
  });
});

describe('addressing and partial tiles', () => {
  const VALID = { x: -300, y: -10, width: 820, height: 20 }; // spans tiles -2..2 by -1..0
  const tileBytes = (width: number, height: number) => width * height * 4;

  it('takes exactly the size of each tile, including edge tiles at a negative origin', () => {
    const store = newStore();
    const map = createTileMap(store, descriptor(VALID));
    const edit = map.beginEdit();
    const sizes: Record<string, [number, number]> = {
      '-2,-1': [44, 10],
      '-1,-1': [256, 10],
      '0,-1': [256, 10],
      '2,-1': [8, 10],
      '-2,0': [44, 10],
      '2,0': [8, 10],
    };
    for (const [key, [w, h]] of Object.entries(sizes)) {
      const [tx, ty] = key.split(',').map(Number);
      edit.writeTile({ tx, ty }, px(tx * 31 + ty, w * h));
    }
    const next = edit.commit();
    expect(next.size).toBe(6);
    expect(tilesOfRaster(VALID)).toHaveLength(10);
    for (const key of Object.keys(sizes)) {
      const [tx, ty] = key.split(',').map(Number);
      const meta = next.metaAt({ tx, ty })!;
      expect(tileBytes(meta.width, meta.height)).toBe(sizes[key][0] * sizes[key][1] * 4);
    }
  });

  it('refuses a full-size write into a partial tile', () => {
    const store = newStore();
    const edit = createTileMap(store, descriptor(VALID)).beginEdit();
    expect(codeOf(() => edit.writeTile({ tx: -2, ty: -1 }, px(1, 256 * 10)))).toBe('length');
  });

  it('gives the same pixels at two tile positions one content', () => {
    const store = newStore();
    const edit = createTileMap(store, descriptor(VALID)).beginEdit();
    edit.writeTile({ tx: -1, ty: -1 }, px(3, 256 * 10));
    edit.writeTile({ tx: 0, ty: -1 }, px(3, 256 * 10));
    const map = edit.commit();
    expect(map.idAt({ tx: -1, ty: -1 })).toBe(map.idAt({ tx: 0, ty: -1 }));
    expect(store.stats().contents).toBe(1);
    expect(store.refsOf(map.idAt({ tx: 0, ty: -1 })!)).toBe(2);
  });
});

describe('a backing that fails to delete does not strand references', () => {
  const THREE = { x: 0, y: 0, width: 768, height: 1 }; // three 1 KiB tiles
  const build = () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const empty = createTileMap(store, descriptor(THREE));
    const failNextDelete = (before: () => void = () => {}) => {
      const remove = backing.delete.bind(backing);
      backing.delete = () => {
        backing.delete = remove;
        before();
        throw new Error('delete failed');
      };
    };
    return { store, empty, failNextDelete };
  };
  const tile = (seed: number) => randomPixels('rgba8-unorm', 256, seed);

  it('retire gives back every entry', () => {
    const { store, empty, failNextDelete } = build();
    const map = importUntiled(empty, randomPixels('rgba8-unorm', 768, 8));
    failNextDelete();
    expect(() => map.retire()).toThrow('delete failed');
    expect(store.stats().contents).toBe(0);
  });

  it('abort gives back every staged tile and closes the edit', () => {
    const { store, empty, failNextDelete } = build();
    const edit = empty.beginEdit();
    edit.writeTile({ tx: 0, ty: 0 }, tile(1));
    edit.writeTile({ tx: 1, ty: 0 }, tile(2));
    failNextDelete();
    expect(() => edit.abort()).toThrow('delete failed');
    expect(store.stats()).toMatchObject({ contents: 0, openEdits: 0 });
    edit.abort();
    expect(store.stats().openEdits).toBe(0);
  });

  it("re-staging a tile never releases another holder's reference", () => {
    const { store, empty, failNextDelete } = build();
    const edit = empty.beginEdit();
    const coord = { tx: 0, ty: 0 };
    edit.writeTile(coord, tile(1));
    let theirs = '' as ContentId;
    failNextDelete(() => (theirs = store.put(empty.metaAt(coord)!, tile(1))));
    expect(() => edit.writeTile(coord, tile(2))).toThrow('delete failed');
    expect(store.refsOf(theirs)).toBe(1);
    expect(store.stats()).toMatchObject({ contents: 1, openEdits: 0 });
  });
});
