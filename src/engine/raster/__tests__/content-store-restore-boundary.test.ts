import { describe, expect, it } from 'vitest';

import { RasterStoreError, type ContentId, type RasterStoreErrorCode } from '../content';
import { ContentStore } from '../content-store';
import { MemoryBacking, meta, randomPixels } from './helpers';

// PEWORK-332. `acquire` restores an evicted content up to MAX_RESTORE_ATTEMPTS (4) times, checking residency at the TOP
// of each attempt. After the fourth restore was awaited the loop ended without looking at what that restore produced,
// so content that was resident and unpinned at that moment was refused as "evicted again", though a fifth look (not a
// fifth load) would have pinned it. The competing consumers below are real: a scheduler that, after each restore
// completes, evicts the content again before the waiting `acquire` continues. Only the public API plus a microtask
// poller is used; no internals are touched.

const TILE = 64;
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

const setup = () => {
  const backing = new MemoryBacking();
  const store = new ContentStore({ budgetBytes: 4 * TILE, backing });
  return { backing, store };
};

/**
 * A competing consumer: from the moment it starts, on every microtask turn it checks whether `id` has just become
 * resident, runs `onRestored(n)` (n counts completions from 1) and, when that returns true, evicts it again. It runs
 * before the waiting `acquire` continues because that continuation needs several more turns.
 */
function competitor(
  store: ContentStore,
  id: ContentId,
  onRestored: (completion: number) => boolean | void
): { stop(): void } {
  let completions = 0;
  let live = true;
  let turns = 0;
  const tick = () => {
    // Bounded on its own: a test that fails early must not leave a poller spinning on the microtask queue forever.
    if (!live || (turns += 1) > 400) return;
    if (store.isResident(id)) {
      completions += 1;
      const evict = onRestored(completions);
      if (evict) store.evict(id);
    }
    queueMicrotask(tick);
  };
  queueMicrotask(tick);
  return {
    stop() {
      live = false;
    },
  };
}

const evicted = () => {
  const { backing, store } = setup();
  const original = tile(7);
  const id = store.put(M, original);
  expect(store.evict(id)).toBe(true);
  return { backing, store, id, original };
};

describe('the final restore is looked at', () => {
  it('three restores are evicted by competing consumers and the fourth stays: the acquire pins it', async () => {
    const { backing, store, id, original } = evicted();
    const rival = competitor(store, id, (n) => n <= 3);
    const lease = await store.acquire(id, 'reader');
    rival.stop();

    expect(backing.loads).toBe(4); // four restores, no fifth load
    expect(lease.copy()).toEqual(original); // exact bytes
    expect(store.stats()).toMatchObject({ pins: 1, reservedBytes: 0, residentBytes: TILE, residentContents: 1 });
    expect(store.refsOf(id)).toBe(1);
    expect([...store.pinsByOwner()]).toEqual([['reader', 1]]);
    lease.release();
    expect(store.stats()).toMatchObject({ pins: 0, reservedBytes: 0 });
    expect(store.pinsByOwner().size).toBe(0);
    expect(store.verify()).toEqual([]);
  });

  it('every restore evicted: still the typed unavailable, after exactly four loads and no pin or reservation left', async () => {
    const { backing, store, id } = evicted();
    const rival = competitor(store, id, () => true);
    expect(await codeOf(() => store.acquire(id, 'reader'))).toBe('unavailable');
    rival.stop();
    expect(backing.loads).toBe(4);
    expect(store.stats()).toMatchObject({ pins: 0, reservedBytes: 0, residentBytes: 0 });
    expect(store.pinsByOwner().size).toBe(0);
    expect(store.has(id)).toBe(true);
    // The content is still restorable afterwards: the refusal changed nothing.
    const lease = await store.acquire(id, 'later');
    expect(backing.loads).toBe(5);
    lease.release();
  });

  it('three evictions only: the third restore is not the last, the fourth succeeds through the loop as before', async () => {
    const { backing, store, id } = evicted();
    const rival = competitor(store, id, (n) => n <= 2);
    const lease = await store.acquire(id, 'reader');
    rival.stop();
    expect(backing.loads).toBe(3);
    lease.release();
  });

  it('succeeds on the first attempt with exactly one load', async () => {
    const { backing, store, id, original } = evicted();
    const lease = await store.acquire(id, 'reader');
    expect(backing.loads).toBe(1);
    expect(lease.copy()).toEqual(original);
    lease.release();
  });
});

describe('the final look keeps the loop checks: cancellation, release and a changed record', () => {
  it('cancelled during the last restore: aborted, not a pin', async () => {
    const { backing, store, id } = evicted();
    const controller = new AbortController();
    const rival = competitor(store, id, (n) => {
      if (n === 4) controller.abort();
      return n <= 3;
    });
    expect(await codeOf(() => store.acquire(id, 'reader', controller.signal))).toBe('aborted');
    rival.stop();
    expect(backing.loads).toBe(4);
    expect(store.stats().pins).toBe(0);
    expect(store.pinsByOwner().size).toBe(0);
  });

  it('the last reference dropped right after the last restore: unavailable, nothing pinned or leaked', async () => {
    const { store, id } = evicted();
    const rival = competitor(store, id, (n) => {
      if (n === 4) store.release(id); // frees the record
      return n <= 3;
    });
    expect(await codeOf(() => store.acquire(id, 'reader'))).toBe('unavailable');
    rival.stop();
    expect(store.has(id)).toBe(false);
    expect(store.stats()).toMatchObject({ pins: 0, residentBytes: 0, reservedBytes: 0, contents: 0 });
  });

  it('dropped and recreated by another owner after the last restore: the new record is pinned, never a stale one', async () => {
    const { store, id, original } = evicted();
    const rival = competitor(store, id, (n) => {
      if (n === 4) {
        store.release(id);
        store.put(M, original); // same bytes, same id: a new record
      }
      return n <= 3;
    });
    const lease = await store.acquire(id, 'reader');
    rival.stop();
    expect(lease.copy()).toEqual(original);
    expect(store.refsOf(id)).toBe(1);
    expect(store.stats().pins).toBe(1);
    lease.release();
    expect(store.stats().pins).toBe(0);
  });

  it('content that is resident but whose last reference was dropped (still pinned by someone else) is refused, not pinned', async () => {
    const { store, id } = evicted();
    let borrowed: ReturnType<ContentStore['tryAcquire']> = null;
    const rival = competitor(store, id, (n) => {
      if (n === 4) {
        borrowed = store.tryAcquire(id, 'other'); // pins it, so dropping the last reference does not free it
        store.release(id);
      }
      return n <= 3;
    });
    expect(await codeOf(() => store.acquire(id, 'reader'))).toBe('unavailable');
    rival.stop();
    expect(store.refsOf(id)).toBe(0);
    expect(store.stats().pins).toBe(1); // only the other holder's pin: the refused acquire pinned nothing
    expect([...store.pinsByOwner()]).toEqual([['other', 1]]);
    borrowed!.release();
    expect(store.has(id)).toBe(false);
  });

  it('concurrent acquires of the same evicted content still share each restore request', async () => {
    const { backing, store, id } = evicted();
    const reads = [store.acquire(id, 'a'), store.acquire(id, 'b'), store.acquire(id, 'c')];
    const leases = await Promise.all(reads);
    expect(backing.loads).toBe(1);
    expect(store.stats().pins).toBe(3);
    for (const lease of leases) lease.release();
    expect(store.stats().pins).toBe(0);
  });

  it('an already-aborted signal refuses before any load', async () => {
    const { backing, store, id } = evicted();
    const controller = new AbortController();
    controller.abort();
    expect(await codeOf(() => store.acquire(id, 'reader', controller.signal))).toBe('aborted');
    expect(backing.loads).toBe(0);
  });
});
