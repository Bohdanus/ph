import { describe, expect, it } from 'vitest';

import { RasterStoreError, type RasterStoreErrorCode } from '../content';
import { ContentStore } from '../content-store';
import { MemoryBacking, deferred, meta, randomPixels } from './helpers';

const TILE = 64; // a 4 x 4 rgba8 tile
const tile = (seed: number) => randomPixels('rgba8-unorm', 16, seed);
const M = meta();

const codeOf = async (fn: () => unknown): Promise<RasterStoreErrorCode | 'no-error'> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof RasterStoreError) return error.code;
    throw error;
  }
  return 'no-error';
};

describe('put, dedup and release', () => {
  it('stores equal content once and counts a reference per put', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const a = store.put(M, tile(1));
    const b = store.put(M, tile(1));
    expect(b).toBe(a);
    expect(store.refsOf(a)).toBe(2);
    expect(store.stats().residentBytes).toBe(TILE);
    expect(store.stats().contents).toBe(1);
  });

  it('keeps equal bytes of a different type or profile as separate contents', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const color = store.put(M, tile(1));
    const mask = store.put({ ...M, semantic: 'mask' }, tile(1));
    expect(mask).not.toBe(color);
    expect(store.stats().contents).toBe(2);
    expect(store.stats().residentBytes).toBe(2 * TILE);
  });

  it('frees content when its last reference goes, and not before', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const id = store.put(M, tile(1));
    store.put(M, tile(1));
    store.release(id);
    expect(store.has(id)).toBe(true);
    store.release(id);
    expect(store.has(id)).toBe(false);
    expect(store.stats().residentBytes).toBe(0);
  });

  it('refuses to release a reference nobody holds, or content it never saw', async () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const id = store.put(M, tile(1));
    store.release(id);
    expect(await codeOf(() => store.release(id))).toBe('unavailable');
    expect(await codeOf(() => store.retain(id))).toBe('unavailable');
  });

  it('refuses an invalid payload and leaves the store untouched', async () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    store.put(M, tile(1));
    const before = store.stats();
    expect(await codeOf(() => store.put(M, new Uint8Array(63)))).toBe('length');
    expect(await codeOf(() => store.put({ ...M, width: 0 }, tile(1)))).toBe('invalid-meta');
    const nan = meta({ format: 'rgba32f', width: 1, height: 1 });
    expect(await codeOf(() => store.put(nan, new Uint8Array(16).fill(255)))).toBe('non-finite');
    expect(store.stats()).toEqual(before);
  });
});

describe('aliasing', () => {
  it('copies on put: changing the caller buffer afterwards does not change the content', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const source = tile(3);
    const original = source.slice();
    const id = store.put(M, source);
    source.fill(0);
    expect(store.verify()).toEqual([]);
    expect(store.tryAcquire(id, 'test')!.copy()).toEqual(original);
  });

  it('hands out copies: writing to a lease copy does not change the content', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const original = tile(4);
    const id = store.put(M, original);
    const lease = store.tryAcquire(id, 'test')!;
    lease.copy().fill(9);
    const target = new Uint8Array(TILE);
    lease.readInto(target);
    target.fill(7);
    expect(store.verify()).toEqual([]);
    expect(lease.copy()).toEqual(original);
    lease.release();
  });

  it('readInto checks the target is large enough', async () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const lease = store.tryAcquire(store.put(M, tile(1)), 'test')!;
    expect(await codeOf(() => lease.readInto(new Uint8Array(TILE - 1)))).toBe('length');
    expect(await codeOf(() => lease.readInto(new Uint8Array(TILE), 1))).toBe('length');
    const out = new Uint8Array(TILE + 3);
    lease.readInto(out, 3);
    expect(out.subarray(3)).toEqual(tile(1));
    lease.release();
  });
});

describe('the memory budget', () => {
  it('takes content up to the budget and refuses one byte more, changing nothing', async () => {
    const store = new ContentStore({ budgetBytes: 2 * TILE });
    store.put(M, tile(1));
    store.put(M, tile(2));
    const before = store.stats();
    expect(await codeOf(() => store.put(M, tile(3)))).toBe('budget');
    expect(store.stats()).toEqual(before);
    expect(store.stats().residentBytes + store.stats().reservedBytes).toBeLessThanOrEqual(store.budgetBytes);
  });

  it('still takes a duplicate when the budget is full, since it adds no bytes', () => {
    const store = new ContentStore({ budgetBytes: TILE });
    const id = store.put(M, tile(1));
    expect(store.put(M, tile(1))).toBe(id);
    expect(store.refsOf(id)).toBe(2);
  });

  it('refuses everything at budget zero and rejects a malformed budget', async () => {
    expect(await codeOf(() => new ContentStore({ budgetBytes: 0 }).put(M, tile(1)))).toBe('budget');
    for (const bad of [-1, 1.5, Number.NaN, Infinity]) {
      expect(await codeOf(() => new ContentStore({ budgetBytes: bad }))).toBe('invalid-meta');
    }
  });

  it('never evicts without a backing: a full store is simply full', async () => {
    const store = new ContentStore({ budgetBytes: TILE });
    store.put(M, tile(1));
    expect(await codeOf(() => store.put(M, tile(2)))).toBe('budget');
    expect(store.stats().evictions).toBe(0);
  });
});

describe('pins', () => {
  it('keeps content alive after its last reference until the last pin is released', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const original = tile(1);
    const id = store.put(M, original);
    const lease = store.tryAcquire(id, 'op')!;
    store.release(id);
    expect(store.has(id)).toBe(true);
    expect(lease.copy()).toEqual(original);
    // Nobody holds a reference any more, so nothing new may start reading it.
    expect(store.tryAcquire(id, 'late')).toBeNull();
    lease.release();
    expect(store.has(id)).toBe(false);
    expect(store.stats().residentBytes).toBe(0);
  });

  it('counts pins per owner, moves them on transfer, and release is idempotent', () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const id = store.put(M, tile(1));
    const a = store.tryAcquire(id, 'worker')!;
    const b = store.tryAcquire(id, 'worker')!;
    expect(store.pinsByOwner().get('worker')).toBe(2);
    a.transferTo('compositor');
    expect(a.owner).toBe('compositor');
    expect(store.pinsByOwner().get('worker')).toBe(1);
    expect(store.pinsByOwner().get('compositor')).toBe(1);
    a.release();
    a.release();
    b.release();
    expect(store.stats().pins).toBe(0);
    expect(store.pinsByOwner().size).toBe(0);
    store.release(id);
  });

  it('refuses to use a released lease', async () => {
    const store = new ContentStore({ budgetBytes: 10 * TILE });
    const lease = store.tryAcquire(store.put(M, tile(1)), 'op')!;
    lease.release();
    expect(lease.released).toBe(true);
    expect(await codeOf(() => lease.copy())).toBe('released');
    expect(await codeOf(() => lease.readInto(new Uint8Array(TILE)))).toBe('released');
    expect(await codeOf(() => lease.transferTo('x'))).toBe('released');
  });
});

describe('residency, eviction and restore', () => {
  const setup = (tiles = 4) => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: tiles * TILE, backing });
    return { backing, store };
  };

  it('cannot evict without a backing', async () => {
    const store = new ContentStore({ budgetBytes: TILE });
    const id = store.put(M, tile(1));
    expect(await codeOf(() => store.evict(id))).toBe('no-backing');
  });

  it('evicts to the backing and restores the same bytes on acquire', async () => {
    const { backing, store } = setup();
    const original = tile(1);
    const id = store.put(M, original);
    expect(store.evict(id)).toBe(true);
    expect(store.isResident(id)).toBe(false);
    expect(store.has(id)).toBe(true);
    expect(store.stats().residentBytes).toBe(0);
    expect(store.tryAcquire(id, 'op')).toBeNull();

    const lease = await store.acquire(id, 'op');
    expect(lease.copy()).toEqual(original);
    expect(store.isResident(id)).toBe(true);
    expect(store.stats().residentBytes).toBe(TILE);
    expect(store.stats().reservedBytes).toBe(0);
    expect(backing.loads).toBe(1);
    lease.release();
  });

  it('will not evict pinned content, and reports already-evicted content as false', () => {
    const { store } = setup();
    const id = store.put(M, tile(1));
    const lease = store.tryAcquire(id, 'op')!;
    expect(store.evict(id)).toBe(false);
    lease.release();
    expect(store.evict(id)).toBe(true);
    expect(store.evict(id)).toBe(false);
  });

  it('makes concurrent acquires of one nonresident content share a single load', async () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    const gate = deferred();
    backing.gate = gate.promise;
    const reads = [store.acquire(id, 'a'), store.acquire(id, 'b'), store.acquire(id, 'c')];
    gate.resolve();
    const leases = await Promise.all(reads);
    expect(backing.loads).toBe(1);
    expect(store.stats().pins).toBe(3);
    expect(store.stats().residentBytes).toBe(TILE);
    leases.forEach((lease) => lease.release());
  });

  it('reserves the space before it asks the backing for bytes', async () => {
    const { backing, store } = setup(1);
    const id = store.put(M, tile(1));
    store.evict(id);
    const gate = deferred();
    backing.gate = gate.promise;
    const pending = store.acquire(id, 'op');
    await Promise.resolve();
    expect(store.stats().reservedBytes).toBe(TILE);
    // The one tile of budget is spoken for, so a new tile is refused while the load is in flight.
    expect(await codeOf(() => store.put(M, tile(2)))).toBe('budget');
    gate.resolve();
    (await pending).release();
    expect(store.stats().reservedBytes).toBe(0);
    expect(store.stats().residentBytes).toBe(TILE);
  });

  it('fails predictably when the backing load fails, and a later acquire can succeed', async () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    backing.failLoads = new Error('disk gone');
    expect(await codeOf(() => store.acquire(id, 'op'))).toBe('unavailable');
    expect(store.isResident(id)).toBe(false);
    expect(store.stats().reservedBytes).toBe(0);
    expect(store.stats().pins).toBe(0);
    backing.failLoads = null;
    (await store.acquire(id, 'op')).release();
    expect(store.isResident(id)).toBe(true);
  });

  it('refuses bytes that come back from the backing changed, and does not keep them', async () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    backing.corruptLoads = true;
    expect(await codeOf(() => store.acquire(id, 'op'))).toBe('corrupt');
    expect(store.isResident(id)).toBe(false);
    expect(store.stats().reservedBytes).toBe(0);
    expect(store.stats().residentBytes).toBe(0);
    backing.corruptLoads = false;
    (await store.acquire(id, 'op')).release();
    expect(store.verify()).toEqual([]);
  });

  it('refuses when the backing has lost its copy', async () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    backing.saved.clear();
    expect(await codeOf(() => store.acquire(id, 'op'))).toBe('unavailable');
    expect(store.stats().reservedBytes).toBe(0);
  });

  it('drops a load whose content was released while it was in flight', async () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    const gate = deferred();
    backing.gate = gate.promise;
    // A backing that cannot forget content still hands the bytes back; the store must not keep them.
    backing.delete = () => {};
    const pending = store.acquire(id, 'op');
    await Promise.resolve();
    store.release(id);
    gate.resolve();
    expect(await codeOf(() => pending)).toBe('unavailable');
    expect(backing.loads).toBe(1);
    expect(store.stats().residentBytes).toBe(0);
    expect(store.stats().reservedBytes).toBe(0);
    expect(store.stats().pins).toBe(0);
    expect(store.has(id)).toBe(false);
  });

  it('refuses an acquire for content no reference holds', async () => {
    const { store } = setup();
    const id = store.put(M, tile(1));
    store.release(id);
    expect(await codeOf(() => store.acquire(id, 'op'))).toBe('unavailable');
  });

  it('honours a signal that is already aborted, and one that aborts during the load', async () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    const early = new AbortController();
    early.abort();
    expect(await codeOf(() => store.acquire(id, 'op', early.signal))).toBe('aborted');
    expect(backing.loads).toBe(0);

    const gate = deferred();
    backing.gate = gate.promise;
    const late = new AbortController();
    const pending = store.acquire(id, 'op', late.signal);
    await Promise.resolve();
    late.abort();
    gate.resolve();
    expect(await codeOf(() => pending)).toBe('aborted');
    expect(store.stats().pins).toBe(0);
    expect(store.pinsByOwner().size).toBe(0);
  });

  it('evicts the least recently used unpinned content to make room, and a touch renews it', () => {
    const { backing, store } = setup(2);
    const a = store.put(M, tile(1));
    const b = store.put(M, tile(2));
    store.tryAcquire(a, 'touch')!.release(); // a is now more recent than b
    const c = store.put(M, tile(3));
    expect(store.isResident(a)).toBe(true);
    expect(store.isResident(b)).toBe(false);
    expect(store.isResident(c)).toBe(true);
    expect(backing.has(b)).toBe(true);
    expect(store.stats().evictions).toBe(1);
    expect(store.stats().residentBytes).toBe(2 * TILE);
  });

  it('evicts nothing when pinned content leaves too little to free', async () => {
    const { store } = setup(2);
    const a = store.put(M, tile(1));
    const b = store.put(M, tile(2));
    const pins = [store.tryAcquire(a, 'op')!, store.tryAcquire(b, 'op')!];
    expect(await codeOf(() => store.put(M, tile(3)))).toBe('budget');
    expect(store.stats().evictions).toBe(0);
    expect(store.isResident(a) && store.isResident(b)).toBe(true);
    pins.forEach((lease) => lease.release());
  });

  it('evicts only as much as it must when part of the content is pinned', async () => {
    const { store } = setup(3);
    const a = store.put(M, tile(1));
    const b = store.put(M, tile(2));
    const c = store.put(M, tile(3));
    const pin = store.tryAcquire(a, 'op')!;
    const big = meta({ width: 4, height: 8 }); // two tiles' worth
    const d = store.put(big, randomPixels('rgba8-unorm', 32, 9));
    expect(store.isResident(a)).toBe(true); // pinned, kept
    expect(store.isResident(b)).toBe(false);
    expect(store.isResident(c)).toBe(false);
    expect(store.isResident(d)).toBe(true);
    expect(store.stats().residentBytes).toBe(3 * TILE);
    pin.release();
  });

  it('makes room for a restore by evicting something else', async () => {
    const { store } = setup(1);
    const a = store.put(M, tile(1));
    store.evict(a);
    const b = store.put(M, tile(2));
    expect(store.isResident(b)).toBe(true);
    const lease = await store.acquire(a, 'op');
    expect(store.isResident(b)).toBe(false);
    expect(store.stats().residentBytes).toBe(TILE);
    lease.release();
  });

  it('refuses a restore that cannot fit because everything else is pinned', async () => {
    const { store } = setup(1);
    const a = store.put(M, tile(1));
    store.evict(a);
    const b = store.put(M, tile(2));
    const pin = store.tryAcquire(b, 'op')!;
    expect(await codeOf(() => store.acquire(a, 'op'))).toBe('budget');
    expect(store.stats().reservedBytes).toBe(0);
    expect(store.stats().residentBytes).toBe(TILE);
    pin.release();
  });

  it('a backing that cannot save refuses the eviction with a typed error and keeps the content resident', async () => {
    const { backing, store } = setup(1);
    const id = store.put(M, tile(1));
    backing.failSaveIds.add(id);
    expect(await codeOf(() => store.evict(id))).toBe('unavailable');
    expect(await codeOf(() => store.put(M, tile(2)))).toBe('unavailable');
    expect(store.isResident(id)).toBe(true);
    expect(store.stats()).toMatchObject({ residentBytes: TILE, contents: 1, evictions: 0 });
    expect(store.verify()).toEqual([]);
  });

  it('when a save fails part-way, what was already evicted stays restorable and nothing is lost', async () => {
    const { backing, store } = setup(3);
    const a = store.put(M, tile(1));
    const b = store.put(M, tile(2));
    const c = store.put(M, tile(3));
    backing.failSaveIds.add(b);
    const big = meta({ width: 4, height: 8 }); // needs two tiles: evicts a, then fails on b
    expect(await codeOf(() => store.put(big, randomPixels('rgba8-unorm', 32, 9)))).toBe('unavailable');
    expect(store.isResident(a)).toBe(false);
    expect(store.isResident(b) && store.isResident(c)).toBe(true);
    expect(store.stats().residentBytes).toBe(2 * TILE);
    const lease = await store.acquire(a, 'op');
    expect(lease.copy()).toEqual(tile(1));
    lease.release();
    expect(store.verify()).toEqual([]);
  });

  it('tells the backing to forget content once it is freed', () => {
    const { backing, store } = setup();
    const id = store.put(M, tile(1));
    store.evict(id);
    store.release(id);
    expect(backing.deletes).toBe(1);
    expect(backing.has(id)).toBe(false);
  });

  it('does not save content to the backing twice across evict, restore, evict', async () => {
    const { backing, store } = setup(1);
    const id = store.put(M, tile(1));
    let saves = 0;
    const save = backing.save.bind(backing);
    backing.save = (savedId, payload) => {
      saves++;
      save(savedId, payload);
    };
    store.evict(id);
    (await store.acquire(id, 'op')).release();
    store.evict(id);
    expect(saves).toBe(1);
  });
});
