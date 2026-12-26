import { describe, expect, it } from 'vitest';

import { ContentStore } from '../content-store';
import { prepareReadSet, withReadSet } from '../read-set';
import { createTileMap } from '../tile-map';
import { MemoryBacking, descriptor, importUntiled, randomPixels } from './helpers';

const THREE = { x: 0, y: 0, width: 768, height: 1 };
const build = () => {
  const backing = new MemoryBacking();
  const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
  const map = importUntiled(createTileMap(store, descriptor(THREE)), randomPixels('rgba8-unorm', 768, 8));
  return { store, map, backing };
};

describe('withReadSet when the callback fails and the release fails too', () => {
  it('control: a failing release alone is reported, and every pin is released', async () => {
    const { store, map, backing } = build();
    backing.delete = () => {
      throw new Error('delete failed');
    };
    await expect(
      withReadSet(map, { rects: [THREE] }, 'op', () => {
        map.retire(); // the pins are the last holders now
      })
    ).rejects.toThrow('delete failed');
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
  });

  it.each(['sync', 'async'])('keeps the exact %s callback failure and attempts every release', async (mode) => {
    const { store, map, backing } = build();
    const primary = new Error('the callback failed');
    const ids = [0, 1, 2].map((tx) => map.idAt({ tx, ty: 0 }));
    const deleted: unknown[] = [];
    backing.delete = (id) => {
      deleted.push(id);
      throw new Error('delete failed');
    };
    const fail = () => {
      map.retire();
      if (mode === 'async') return Promise.reject(primary);
      throw primary;
    };
    const received = await withReadSet(map, { rects: [THREE] }, 'op', fail).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
    expect(deleted).toHaveLength(3);
    expect(new Set(deleted)).toEqual(new Set(ids));
    expect(received).toBe(primary);
  });

  it('returns the exact result and preserves a separately pinned tile', async () => {
    const { store, map } = build();
    const id = map.idAt({ tx: 0, ty: 0 })!;
    const independent = await store.acquire(id, 'independent');
    const original = independent.copy();
    const value = { result: true };
    try {
      await expect(
        withReadSet(map, { rects: [THREE] }, 'op', async () => {
          map.retire();
          return value;
        })
      ).resolves.toBe(value);
      expect(store.stats()).toMatchObject({ contents: 1, pins: 1 });
      expect(independent.copy()).toEqual(original);
    } finally {
      independent.release();
    }
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
  });

  it('control: releasing a read set by hand reports the delete failure and releases every pin', async () => {
    const { store, map, backing } = build();
    backing.delete = () => {
      throw new Error('delete failed');
    };
    const set = await prepareReadSet(map, { rects: [THREE] }, 'op');
    map.retire();
    expect(() => set.release()).toThrow('delete failed');
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
  });
});
