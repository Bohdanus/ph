// Open defect tripwire (it.fails: passes while the defect exists; the fix owner turns it into it).
//
// `withReadSet` releases its pins in a `finally`. When the callback fails and the release then fails too
// (a backing whose delete throws, reached because the callback retired the map so the pins were the last
// holders), the release error replaces the callback's error. 0234f290a made the store, `prepareReadSet`,
// `TileEdit` and `TileMap` keep the first failure; this caller was not changed.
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

  it.fails('reports the callback failure, not the failure of cleaning up after it', async () => {
    const { store, map, backing } = build();
    backing.delete = () => {
      throw new Error('delete failed');
    };
    await expect(
      withReadSet(map, { rects: [THREE] }, 'op', () => {
        map.retire();
        throw new Error('the callback failed');
      })
    ).rejects.toThrow('the callback failed');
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
