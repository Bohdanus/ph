/**
 * PEWORK-88 slice 6: the worker's tile store. Exact-version lookups, one version per id, a byte
 * budget that always holds, least-recently-used eviction.
 */
import { describe, expect, it } from 'vitest';

import { WorkerTileStore } from '../tile-store';

/** A tile array of `floats` samples (4 bytes each). */
const tile = (floats: number, fill = 0) => new Float32Array(floats).fill(fill);

describe('worker tile store', () => {
  it('returns the same array for the exact id and version, and nothing for another version', () => {
    const store = new WorkerTileStore(1024);
    const a = tile(4, 1);
    store.put('a', 1, a);
    expect(store.get('a', 1)).toBe(a);
    expect(store.get('a', 1)).toBe(a);
    expect(store.get('a', 2)).toBeUndefined();
    expect(store.get('a', 0)).toBeUndefined();
    expect(store.get('b', 1)).toBeUndefined();
    // String and number ids are distinct.
    store.put(7, 1, tile(4));
    expect(store.get('7', 1)).toBeUndefined();
  });

  it('keeps one version per id: a newer upload replaces the old one, and so does an older one', () => {
    const store = new WorkerTileStore(1024);
    const v1 = tile(4, 1);
    const v2 = tile(4, 2);
    store.put('a', 1, v1);
    store.put('a', 2, v2);
    expect(store.get('a', 1)).toBeUndefined();
    expect(store.get('a', 2)).toBe(v2);
    expect(store.stats).toMatchObject({ entries: 1, bytes: 16 });
    // The latest upload wins, whatever its version number.
    store.put('a', 1, v1);
    expect(store.get('a', 2)).toBeUndefined();
    expect(store.get('a', 1)).toBe(v1);
    expect(store.stats).toMatchObject({ entries: 1, bytes: 16 });
  });

  it('never holds more than its budget, evicting the least recently used first', () => {
    const store = new WorkerTileStore(48); // three 16-byte tiles
    store.put('a', 1, tile(4));
    store.put('b', 1, tile(4));
    store.put('c', 1, tile(4));
    expect(store.stats).toEqual({ entries: 3, bytes: 48, evictions: 0 });
    store.get('a', 1); // a is now the most recently used
    store.put('d', 1, tile(4));
    expect(store.get('b', 1)).toBeUndefined();
    expect(store.get('a', 1)).toBeDefined();
    expect(store.get('c', 1)).toBeDefined();
    expect(store.get('d', 1)).toBeDefined();
    expect(store.stats).toEqual({ entries: 3, bytes: 48, evictions: 1 });
    // A big tile evicts as many as it needs.
    store.put('e', 1, tile(8));
    expect(store.stats.bytes).toBeLessThanOrEqual(48);
    expect(store.get('e', 1)).toBeDefined();
    expect(store.stats).toEqual({ entries: 2, bytes: 48, evictions: 3 });
  });

  it('does not keep a tile larger than the whole budget, and drops the old version of it', () => {
    const store = new WorkerTileStore(32);
    store.put('a', 1, tile(4));
    store.put('a', 2, tile(16));
    expect(store.get('a', 1)).toBeUndefined();
    expect(store.get('a', 2)).toBeUndefined();
    expect(store.stats).toEqual({ entries: 0, bytes: 0, evictions: 0 });
  });

  it('holds within budget under a long random workload', () => {
    const budget = 1000;
    const store = new WorkerTileStore(budget);
    let s = 1;
    for (let i = 0; i < 5000; i++) {
      s = (s * 1103515245 + 12345) % 2147483648;
      const id = s % 37;
      const floats = 1 + (s % 61);
      if (s % 3 === 0) store.get(id, s % 4);
      else store.put(id, s % 4, tile(floats));
      expect(store.stats.bytes).toBeLessThanOrEqual(budget);
    }
  });

  it('clears everything', () => {
    const store = new WorkerTileStore(64);
    store.put('a', 1, tile(4));
    store.clear();
    expect(store.get('a', 1)).toBeUndefined();
    expect(store.stats).toMatchObject({ entries: 0, bytes: 0 });
  });

  it('rejects a budget that is not a non-negative safe integer', () => {
    expect(() => new WorkerTileStore(-1)).toThrow();
    expect(() => new WorkerTileStore(1.5)).toThrow();
  });
});
