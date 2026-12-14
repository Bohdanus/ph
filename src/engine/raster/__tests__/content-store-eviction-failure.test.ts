/**
 * PEWORK-316: what the content store does when the backing FAILS part-way through making room.
 *
 * `#makeRoom` checks that enough can be freed before it evicts anything, so a BUDGET refusal changes nothing. It then evicts
 * its candidates one at a time, saving each to the backing first. If the backing fails on the second candidate, the first is
 * already evicted. The existing test 'when a save fails part-way, what was already evicted stays restorable and nothing is
 * lost' (content-store.test.ts) records that as intended, while the module header says "a refusal changes nothing". This file
 * pins the exact current behaviour so the contract is truthful whichever way the owner decides:
 *
 *   - CURRENT (passing tests): a refusal caused by a backing failure may leave earlier candidates evicted. They were saved
 *     first, so no byte is lost, but residency, the eviction counter and the backing contents DO change, and content that was
 *     resident now depends on `backing.load` to come back.
 *   - ALTERNATIVE (the `it.fails` tripwires): prepare every needed backing copy before mutating residency, so a failed
 *     refusal changes only the backing (extra saved copies, never deleted). They pass while the current behaviour exists and
 *     fail the day it is fixed; the owner then flips them to `it` (and rewrites the part-way test above).
 *
 * Not covered here, and why: real storage failure modes beyond a throwing `save` (the backing is the caller's), external
 * rollback of copies already saved (never promised), swap policy, GPU residency.
 */
import { describe, expect, it } from 'vitest';

import { RasterStoreError, type ContentId, type RasterStoreErrorCode } from '../content';
import { ContentStore } from '../content-store';
import { MemoryBacking, meta, randomPixels } from './helpers';

const TILE = 64; // a 4 x 4 rgba8 tile
const tile = (seed: number) => randomPixels('rgba8-unorm', 16, seed);
const M = meta();
const BIG = meta({ width: 4, height: 8 }); // two tiles: 128 bytes
const big = () => randomPixels('rgba8-unorm', 32, 9);

const codeOf = async (fn: () => unknown): Promise<RasterStoreErrorCode | 'no-error'> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof RasterStoreError) return error.code;
    throw error;
  }
  return 'no-error';
};

/** Three one-tile contents in a three-tile store: `p` pinned and oldest, `a` and `b` unpinned (a is older). Needing 2 tiles evicts a then b. */
function setup() {
  const backing = new MemoryBacking();
  const saves: ContentId[] = [];
  const save = backing.save.bind(backing);
  backing.save = (id, payload) => {
    saves.push(id);
    save(id, payload);
  };
  const store = new ContentStore({ budgetBytes: 3 * TILE, backing });
  // The pinned control is the OLDEST content, so only the pin filter keeps it out of the eviction order.
  const p = store.put(M, tile(3));
  const pin = store.tryAcquire(p, 'control')!;
  const a = store.put(M, tile(1));
  const b = store.put(M, tile(2));
  return { backing, store, saves, a, b, p, pin };
}
type Setup = ReturnType<typeof setup>;

/** Everything observable about residency, accounting, references, pins and the backing. */
function snapshot({ store, backing, a, b, p }: Setup) {
  return {
    stats: store.stats(),
    resident: [a, b, p].map((id) => store.isResident(id)),
    refs: [a, b, p].map((id) => store.refsOf(id)),
    backed: [a, b, p].map((id) => backing.has(id)),
    backingDeletes: backing.deletes,
  };
}

describe('baseline: nothing is wrong when the backing works', () => {
  it('two evictions make room for a two-tile put, never touching the pinned control', async () => {
    const s = setup();
    const id = s.store.put(BIG, big());
    expect(s.store.isResident(id)).toBe(true);
    expect(s.store.isResident(s.a) || s.store.isResident(s.b)).toBe(false);
    expect(s.store.isResident(s.p)).toBe(true);
    expect(s.store.stats()).toMatchObject({ evictions: 2, residentBytes: 3 * TILE, reservedBytes: 0 });
    expect(s.store.verify()).toEqual([]);
    s.pin.release();
  });
});

describe('a budget refusal changes nothing; a backing failure on the FIRST candidate changes nothing', () => {
  it('pinned content leaves too little to free: refused with budget, every observable value identical', async () => {
    const s = setup();
    const pin2 = s.store.tryAcquire(s.b, 'also-pinned')!; // now only `a` is evictable: 64 < the 128 needed
    const before = snapshot(s);
    expect(await codeOf(() => s.store.put(BIG, big()))).toBe('budget');
    expect(snapshot(s)).toEqual(before);
    expect(s.saves).toEqual([]);
    pin2.release();
    s.pin.release();
  });

  it('the first save fails: unavailable, and every observable value is identical, including the backing', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.a);
    const before = snapshot(s);
    expect(await codeOf(() => s.store.put(BIG, big()))).toBe('unavailable');
    expect(snapshot(s)).toEqual(before);
    expect(s.store.stats().evictions).toBe(0);
    s.pin.release();
  });
});

describe('CURRENT behaviour: a backing failure on the SECOND candidate leaves the first evicted', () => {
  it('refuses with unavailable, and exactly the first candidate changed: evicted, backed, counted; everything else untouched', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.b);
    const before = snapshot(s);
    expect(await codeOf(() => s.store.put(BIG, big()))).toBe('unavailable');
    const after = snapshot(s);

    expect(after.resident).toEqual([false, true, true]); // a is out; b (the one that failed) and the pinned p are in
    expect(after.backed).toEqual([true, false, false]); // a's copy was saved BEFORE the failure and stays
    expect(after.stats).toMatchObject({
      evictions: 1,
      residentBytes: 2 * TILE,
      reservedBytes: 0,
      pins: 1,
      contents: 3,
    });
    expect(after.refs).toEqual(before.refs); // nobody lost a reference
    expect(after.backingDeletes).toBe(0); // the saved copy is never rolled back
    expect(s.saves).toEqual([s.a, s.b]); // b was attempted and threw
    expect(s.store.pinsByOwner().get('control')).toBe(1); // the pin did not move
    expect(s.store.verify()).toEqual([]);
    s.pin.release();
  });

  it('what was evicted is restorable, byte for byte, once the backing works', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.b);
    await codeOf(() => s.store.put(BIG, big()));
    const lease = await s.store.acquire(s.a, 'reader');
    expect(lease.copy()).toEqual(tile(1));
    lease.release();
    expect(s.store.isResident(s.a)).toBe(true);
    s.pin.release();
  });

  it('the consequence: content that was resident before the REFUSED put now depends on backing.load (and can be unavailable)', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.b);
    await codeOf(() => s.store.put(BIG, big()));
    s.backing.failIds.add(s.a); // hypothetical: this backing can no longer read `a` back
    expect(s.store.tryAcquire(s.a, 'reader')).toBeNull(); // no resident copy any more
    expect(await codeOf(() => s.store.acquire(s.a, 'reader'))).toBe('unavailable');
    s.pin.release();
  });

  it('retry after the fault is removed succeeds, does not save `a` again, and still never touches the pinned control', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.b);
    await codeOf(() => s.store.put(BIG, big()));
    s.backing.failSaveIds.delete(s.b);
    const id = s.store.put(BIG, big());
    expect(s.store.isResident(id)).toBe(true);
    expect(s.store.isResident(s.p)).toBe(true);
    expect(s.store.isResident(s.b)).toBe(false);
    expect(s.saves).toEqual([s.a, s.b, s.b]); // a once (already backed on the retry), b attempted, then saved
    expect(s.store.stats()).toMatchObject({ evictions: 2, residentBytes: 3 * TILE, reservedBytes: 0 });
    expect(s.store.verify()).toEqual([]);
    s.pin.release();
  });

  it('content that already has a backing copy is evicted without saving again, even when the backing can no longer save', async () => {
    const backing = new MemoryBacking();
    const saves: ContentId[] = [];
    const save = backing.save.bind(backing);
    backing.save = (id, payload) => {
      saves.push(id);
      save(id, payload);
    };
    const store = new ContentStore({ budgetBytes: 2 * TILE, backing });
    const a = store.put(M, tile(1));
    const p = store.put(M, tile(2));
    const pin = store.tryAcquire(p, 'control')!;
    store.evict(a); // a is now backed
    (await store.acquire(a, 'reader')).release(); // restored: resident again, its backing copy still exists
    expect(saves).toEqual([a]);
    backing.failSaveIds.add(a); // from here on a save of `a` would throw
    const filler = store.put(M, tile(9)); // needs a tile: evicts `a`, which needs no save
    expect(store.isResident(filler)).toBe(true);
    expect(store.isResident(a)).toBe(false);
    expect(saves).toEqual([a]); // no second save of a
    pin.release();
  });

  it('pinned content is never an eviction candidate, with or without a fault', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.b);
    await codeOf(() => s.store.put(BIG, big()));
    expect(s.saves).not.toContain(s.p);
    s.backing.failSaveIds.delete(s.b);
    s.store.put(BIG, big());
    expect(s.saves).not.toContain(s.p);
    expect(s.store.isResident(s.p)).toBe(true);
    s.pin.release();
  });
});

describe('only as many candidates as needed are touched', () => {
  const four = () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 4 * TILE, backing });
    const ids = [1, 2, 3].map((seed) => store.put(M, tile(seed))); // a, b, c unpinned, oldest first
    const p = store.put(M, tile(4));
    const pin = store.tryAcquire(p, 'control')!;
    return { backing, store, ids, pin };
  };

  it('a one-tile need evicts exactly the oldest candidate and leaves the others resident', () => {
    const { store, ids, pin } = four();
    store.put(M, tile(9));
    expect(ids.map((id) => store.isResident(id))).toEqual([false, true, true]);
    expect(store.stats().evictions).toBe(1);
    pin.release();
  });

  it('when that one needed save fails, the other candidates are not touched either', async () => {
    const { backing, store, ids, pin } = four();
    backing.failSaveIds.add(ids[0]);
    expect(await codeOf(() => store.put(M, tile(9)))).toBe('unavailable');
    expect(ids.map((id) => store.isResident(id))).toEqual([true, true, true]);
    expect(store.stats()).toMatchObject({ evictions: 0, residentBytes: 4 * TILE });
    expect(backing.saved.size).toBe(0);
    pin.release();
  });
});

describe('the restore path makes room the same way', () => {
  /** r (two tiles) is evicted; then p (pinned, oldest), a and b fill the store: a restore of r needs two tiles. */
  function restoreSetup() {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 3 * TILE, backing });
    const r = store.put(BIG, big());
    store.evict(r);
    const p = store.put(M, tile(3));
    const pin = store.tryAcquire(p, 'control')!;
    const a = store.put(M, tile(1));
    const b = store.put(M, tile(2));
    return { backing, store, r, p, pin, a, b };
  }

  it('a restore whose only candidate cannot save leaves no reservation and stays restorable', async () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 2 * TILE, backing });
    const r = store.put(M, tile(10));
    store.evict(r);
    const p = store.put(M, tile(3));
    const pin = store.tryAcquire(p, 'control')!;
    const filler = store.put(M, tile(13)); // the only evictable content
    backing.failSaveIds.add(filler);
    expect(await codeOf(() => store.acquire(r, 'reader'))).toBe('unavailable');
    expect(store.stats()).toMatchObject({ reservedBytes: 0, evictions: 1, residentBytes: 2 * TILE }); // 1: the earlier evict(r)
    expect(store.isResident(filler)).toBe(true);
    backing.failSaveIds.delete(filler);
    const lease = await store.acquire(r, 'reader');
    expect(lease.copy()).toEqual(tile(10));
    lease.release();
    pin.release();
    expect(store.verify()).toEqual([]);
  });

  it('CURRENT: a restore needing two evictions whose second save fails leaves the first evicted, with no reservation', async () => {
    const s = restoreSetup();
    s.backing.failSaveIds.add(s.b);
    const evictionsBefore = s.store.stats().evictions;
    expect(await codeOf(() => s.store.acquire(s.r, 'reader'))).toBe('unavailable');
    expect([s.a, s.b, s.p].map((id) => s.store.isResident(id))).toEqual([false, true, true]);
    expect(s.store.stats()).toMatchObject({
      reservedBytes: 0,
      evictions: evictionsBefore + 1,
      residentBytes: 2 * TILE,
    });
    s.backing.failSaveIds.delete(s.b);
    const lease = await s.store.acquire(s.r, 'reader'); // retry works once the fault is gone
    expect(lease.copy()).toEqual(big());
    lease.release();
    expect(s.store.verify()).toEqual([]);
    s.pin.release();
  });

  it('CURRENT: room made for a restore stays made when the LOAD then fails (a refusal no save-ordering patch changes)', async () => {
    const s = restoreSetup();
    s.backing.failIds.add(s.r);
    expect(await codeOf(() => s.store.acquire(s.r, 'reader'))).toBe('unavailable');
    expect([s.a, s.b].map((id) => s.store.isResident(id))).toEqual([false, false]); // both were evicted to make room
    expect(s.store.stats()).toMatchObject({ reservedBytes: 0, residentBytes: TILE });
    s.pin.release();
  });
});

describe('a backing that re-enters the store from save()', () => {
  // `ContentBacking` does not forbid it, and a repair that separates saving from dropping must not turn it into corruption.
  // CAUTION (PEMSG-1232/1279): this test passes only because MemoryBacking.save throws on `payload.slice()` of the released
  // candidate's null bytes, which turns the put into a spurious refusal. It does NOT show the accounting is sound: see the
  // non-throwing backing in the next describe block, where the same re-entrancy succeeds and the accounting is wrong.
  it('releasing a later candidate while an earlier one is being saved keeps the accounting consistent', async () => {
    const s = setup();
    const save = s.backing.save.bind(s.backing);
    s.backing.save = (id, payload) => {
      save(id, payload);
      if (id === s.a) s.store.release(s.b); // b is the next candidate
    };
    let bigId: ContentId | null = null;
    try {
      bigId = s.store.put(BIG, big());
    } catch {
      /* a spurious refusal is acceptable; corruption is not */
    }
    const residentOne = [s.a, s.b, s.p].filter((id) => s.store.has(id) && s.store.isResident(id)).length;
    const bigBytes = bigId !== null && s.store.isResident(bigId) ? 2 * TILE : 0;
    expect(s.store.stats().residentBytes).toBe(residentOne * TILE + bigBytes);
    expect(s.store.stats().reservedBytes).toBe(0);
    expect(s.store.verify()).toEqual([]);
    s.pin.release();
  });

  it.fails(
    'pinning a later candidate while an earlier one is being saved keeps the pinned bytes resident',
    async () => {
      const s = setup();
      const save = s.backing.save.bind(s.backing);
      let lease: ReturnType<ContentStore['tryAcquire']> = null;
      s.backing.save = (id, payload) => {
        save(id, payload);
        if (id === s.a) lease = s.store.tryAcquire(s.b, 'reentrant-reader'); // b is the next candidate
      };
      await codeOf(() => s.store.put(BIG, big()));
      expect(lease).not.toBeNull();
      // The candidate list was fixed before the save, so b is dropped although it is now pinned.
      expect(() => lease!.copy()).not.toThrow();
      s.pin.release();
    }
  );
});

/**
 * A backing that keeps the payload it is handed without copying it. That is a legitimate `ContentBacking` (the contract only
 * says save/has/load/delete) and, unlike MemoryBacking, it does not throw when the payload it is given is null.
 */
class ByReferenceBacking extends MemoryBacking {
  override save(id: ContentId, payload: Uint8Array): void {
    this.saved.set(id, payload);
  }
}

/** Three one-tile contents (p pinned and oldest, a older than b), a store that makes room by evicting a then b. */
function reentrantSetup() {
  const backing = new ByReferenceBacking();
  const store = new ContentStore({ budgetBytes: 3 * TILE, backing });
  const p = store.put(M, tile(3));
  const pin = store.tryAcquire(p, 'control')!;
  const a = store.put(M, tile(1));
  const b = store.put(M, tile(2));
  // The backing releases b (the next candidate) while it is saving a.
  const save = backing.save.bind(backing);
  backing.save = (id, payload) => {
    save(id, payload);
    if (id === a) store.release(b);
  };
  return { backing, store, p, pin, a, b };
}

describe('re-entrant release with a backing that does not throw (PEMSG-1279, finding on PEWORK-316)', () => {
  // The candidate list is fixed before the first save, and #evictRecord never re-checks whether a candidate was freed (or has
  // lost its bytes) in the meantime. A backing that releases the next candidate from inside save() therefore gets that
  // candidate evicted a second time: its bytes leave the resident count twice, and a null payload is saved under its id.
  it('CURRENT: the put succeeds, b is counted out twice (residentBytes 128 while 192 bytes are resident) and null is saved under b', () => {
    const s = reentrantSetup();
    const bigId = s.store.put(BIG, big()); // does not throw: the refusal MemoryBacking produces is absent here
    expect(s.store.isResident(bigId)).toBe(true);
    expect(s.store.isResident(s.p)).toBe(true);
    expect(s.store.has(s.b)).toBe(false); // released by the backing
    const trulyResident = TILE /* p */ + 2 * TILE; /* the new two-tile content */
    expect(trulyResident).toBe(192);
    expect(s.store.stats()).toMatchObject({ evictions: 2, residentBytes: 128, reservedBytes: 0 });
    expect(s.backing.saved.get(s.b)).toBeNull(); // a null payload was handed to save() for the released candidate
    s.pin.release();
  });

  it.fails(
    'residentBytes equals the bytes that are actually resident after a candidate was released during an earlier save',
    () => {
      const s = reentrantSetup();
      let outcome = 'put';
      let bigId: ContentId | null = null;
      try {
        bigId = s.store.put(BIG, big());
      } catch {
        outcome = 'refused'; // a safe refusal is also a correct repair
      }
      const actual =
        [s.a, s.b, s.p].filter((id) => s.store.has(id) && s.store.isResident(id)).length * TILE +
        (bigId !== null && s.store.isResident(bigId) ? 2 * TILE : 0);
      expect(['put', 'refused']).toContain(outcome);
      expect(s.store.stats().residentBytes).toBe(actual);
      expect(s.store.stats().residentBytes).toBeLessThanOrEqual(s.store.budgetBytes);
      s.pin.release();
    }
  );

  it.fails('no payload is saved under an id whose bytes are gone', () => {
    const s = reentrantSetup();
    try {
      s.store.put(BIG, big());
    } catch {
      /* refusal is acceptable */
    }
    expect([...s.backing.saved.values()].every((bytes) => bytes !== null)).toBe(true);
    s.pin.release();
  });
});

describe('ALTERNATIVE contract (owner decision): a refused put changes residency not at all', () => {
  // Both pass today because the defect exists. When make-room prepares every backing copy before evicting, they fail and
  // are flipped to `it`; the existing part-way test in content-store.test.ts is then rewritten with them.
  it.fails(
    'residency and the eviction counter are unchanged after a backing failure on the second candidate',
    async () => {
      const s = setup();
      s.backing.failSaveIds.add(s.b);
      const before = snapshot(s);
      expect(await codeOf(() => s.store.put(BIG, big()))).toBe('unavailable');
      const after = snapshot(s);
      expect(after.resident).toEqual(before.resident);
      expect(after.stats.evictions).toBe(before.stats.evictions);
      expect(after.stats.residentBytes).toBe(before.stats.residentBytes);
    }
  );

  it.fails('content that was resident stays resident, so it does not come to depend on backing.load', async () => {
    const s = setup();
    s.backing.failSaveIds.add(s.b);
    expect(await codeOf(() => s.store.put(BIG, big()))).toBe('unavailable');
    s.backing.failIds.add(s.a);
    expect(s.store.tryAcquire(s.a, 'reader')).not.toBeNull();
  });
});
