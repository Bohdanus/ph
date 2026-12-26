/**
 * PEWORK-1206: a backing callback (`has`, `save`, `load`, `delete`) may synchronously call back into the store.
 *
 * Every case runs one hook at a chosen point and then `audit`s the store against facts this file keeps itself: the bytes of
 * each content it made, their lengths, and SHA-256 from node:crypto. The store's own counters are what is being checked, so
 * they are never the expected value.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  RasterStoreError,
  type ContentId,
  type RasterStoreErrorCode,
  type TileContentMeta,
  encodeContentHeader,
} from '../content';
import { ContentStore, type ReadLease } from '../content-store';
import { MemoryBacking, meta, randomPixels } from './helpers';

const TILE = 64; // a 4 x 4 rgba8 tile
const M = meta();
const BIG = meta({ width: 4, height: 8 }); // two tiles
const tile = (seed: number) => randomPixels('rgba8-unorm', 16, seed);
const big = (seed = 9) => randomPixels('rgba8-unorm', 32, seed);

const digest = (m: TileContentMeta, bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(encodeContentHeader(m, bytes.length)).update(bytes).digest('hex')}`;
const idOf = (seed: number) => digest(M, tile(seed)) as ContentId;

const codeOf = async (fn: () => unknown): Promise<RasterStoreErrorCode | 'no-error'> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof RasterStoreError) return error.code;
    throw error;
  }
  return 'no-error';
};

type Call = 'has' | 'save' | 'load' | 'delete';
type When = 'before' | 'after';

/** A MemoryBacking with one-shot hooks around each call, and a log of the calls. */
class HookBacking extends MemoryBacking {
  readonly log: string[] = [];
  readonly #hooks = new Map<string, () => void>();
  /** Runs `hook` once, around the next `call` for `id`. */
  once(when: When, call: Call, id: ContentId, hook: () => void): void {
    this.#hooks.set(`${when} ${call} ${id}`, hook);
  }
  count(call: Call, id: ContentId): number {
    return this.log.filter((entry) => entry === `${call} ${id}`).length;
  }
  get pendingHooks(): number {
    return this.#hooks.size;
  }
  #around<T>(call: Call, id: ContentId, run: () => T): T {
    this.log.push(`${call} ${id}`);
    this.#fire(`before ${call} ${id}`);
    const result = run();
    this.#fire(`after ${call} ${id}`);
    return result;
  }
  #fire(key: string): void {
    const hook = this.#hooks.get(key);
    this.#hooks.delete(key);
    hook?.();
  }
  override has(id: ContentId): boolean {
    return this.#around('has', id, () => super.has(id));
  }
  override save(id: ContentId, payload: Uint8Array): void {
    this.#around('save', id, () => super.save(id, payload));
  }
  override load(id: ContentId): Promise<Uint8Array> {
    return this.#around('load', id, () => super.load(id));
  }
  override delete(id: ContentId): void {
    this.#around('delete', id, () => super.delete(id));
  }
}

function setup(tiles: number) {
  const backing = new HookBacking();
  const store = new ContentStore({ budgetBytes: tiles * TILE, backing });
  const made = new Map<ContentId, { m: TileContentMeta; bytes: Uint8Array }>();
  const add = (bytes: Uint8Array, m = M): ContentId => {
    const id = store.put(m, bytes);
    made.set(id, { m, bytes: bytes.slice() });
    return id;
  };
  /** Checks accounting, digests and recoverability; `pins` is how many leases the test still holds. */
  const audit = (pins = 0) => {
    expect(backing.pendingHooks).toBe(0); // the re-entry under test did happen
    const held = [...made].filter(([id]) => store.has(id));
    const resident = held.filter(([id]) => store.isResident(id));
    const bytes = resident.reduce((sum, [, content]) => sum + content.bytes.length, 0);
    expect(store.stats()).toMatchObject({
      residentBytes: bytes,
      residentContents: resident.length,
      contents: held.length,
      reservedBytes: 0,
      pins,
    });
    expect(bytes).toBeLessThanOrEqual(store.budgetBytes);
    for (const [id, saved] of backing.saved) expect(digest(made.get(id)!.m, saved)).toBe(id);
    for (const [id, content] of held) {
      if (!store.isResident(id))
        expect(backing.saved.has(id)).toBe(true); // recoverable
      else if (store.refsOf(id) > 0) {
        const lease = store.tryAcquire(id, 'audit')!;
        expect(digest(content.m, lease.copy())).toBe(id);
        lease.release();
      }
    }
    expect(store.pinsByOwner().has('audit')).toBe(false);
  };
  return { backing, store, add, audit };
}

/** Content `seed`, evicted to the backing. */
function evicted(s: ReturnType<typeof setup>, seed = 1) {
  const id = s.add(tile(seed));
  expect(s.store.evict(id)).toBe(true);
  return id;
}

describe('controls: no re-entry', () => {
  it('evicts oldest first and stops at an exact fit', () => {
    const s = setup(3);
    const [a, b, c] = [s.add(tile(1)), s.add(tile(2)), s.add(tile(3))];
    s.store.tryAcquire(a, 'touch')!.release(); // order is now b, c, a
    const d = s.add(big(), BIG);
    expect([a, b, c, d].map((id) => s.store.isResident(id))).toEqual([true, false, false, true]);
    expect(s.backing.log.filter((entry) => entry.startsWith('save'))).toEqual([`save ${b}`, `save ${c}`]);
    expect(s.store.stats().residentBytes).toBe(s.store.budgetBytes);
    s.audit();
  });

  it('an exact fit into free space never calls the backing', () => {
    const s = setup(2);
    s.add(big(), BIG);
    expect(s.backing.log).toEqual([]);
    s.audit();
  });

  it('an already-backed candidate is evicted without a second save, and restores byte for byte', async () => {
    const s = setup(1);
    const a = evicted(s);
    (await s.store.acquire(a, 'reader')).release();
    s.add(tile(2));
    expect(s.store.isResident(a)).toBe(false);
    expect(s.backing.count('save', a)).toBe(1);
    const lease = await s.store.acquire(a, 'reader');
    expect(lease.copy()).toEqual(tile(1));
    lease.release();
    s.audit();
  });

  it('pinned content is refused before the backing is called', async () => {
    const s = setup(1);
    const pin = s.store.tryAcquire(s.add(tile(1)), 'reader')!;
    expect(await codeOf(() => s.store.put(M, tile(2)))).toBe('budget');
    expect(s.backing.log).toEqual([]);
    s.audit(1);
    pin.release();
  });
});

describe('the candidate itself changes while the backing is called', () => {
  const points: [When, Call][] = [
    ['before', 'has'],
    ['after', 'has'],
    ['before', 'save'],
    ['after', 'save'],
  ];

  it.each(points)('pinned %s %s: evict returns false and the lease stays readable', (when, call) => {
    const s = setup(2);
    const a = s.add(tile(1));
    let lease: ReadLease | null = null;
    s.backing.once(when, call, a, () => (lease = s.store.tryAcquire(a, 'nested')));
    expect(s.store.evict(a)).toBe(false);
    expect(lease!.copy()).toEqual(tile(1));
    expect(s.store.stats().evictions).toBe(0);
    if (call === 'has') expect(s.backing.count('save', a)).toBe(0); // no longer wanted, so not saved
    s.audit(1);
    lease!.release();
  });

  it.each(points)('pinned %s %s while making room: the next candidate goes instead', (when, call) => {
    const s = setup(2);
    const a = s.add(tile(1));
    const b = s.add(tile(2));
    let lease: ReadLease | null = null;
    s.backing.once(when, call, a, () => (lease = s.store.tryAcquire(a, 'nested')));
    const c = s.add(tile(3));
    expect([a, b, c].map((id) => s.store.isResident(id))).toEqual([true, false, true]);
    expect(lease!.copy()).toEqual(tile(1));
    s.audit(1);
    lease!.release();
  });

  it.each(points)('freed %s %s: counted out once, and no copy is left in the backing', (when, call) => {
    const s = setup(2);
    const a = s.add(tile(1));
    s.add(tile(2));
    s.backing.once(when, call, a, () => s.store.release(a));
    expect(s.store.evict(a)).toBe(false);
    expect(s.store.has(a)).toBe(false);
    expect(s.store.stats()).toMatchObject({ residentBytes: TILE, evictions: 0 });
    if (call === 'has') expect(s.backing.count('save', a)).toBe(0);
    expect(s.backing.saved.size).toBe(0);
    s.audit();
  });

  it.each(points)('freed and stored again %s %s: the replacement is neither evicted nor deleted', (when, call) => {
    const s = setup(2);
    const a = s.add(tile(1));
    s.backing.once(when, call, a, () => {
      s.store.release(a);
      s.add(tile(1));
    });
    expect(s.store.evict(a)).toBe(false);
    expect(s.store.isResident(a)).toBe(true);
    expect(s.store.refsOf(a)).toBe(1);
    expect(s.backing.count('delete', a)).toBe(0);
    s.audit();
  });

  it.each(points)('evicted again %s %s: the nested call declines and the bytes leave once', (when, call) => {
    const s = setup(2);
    const a = s.add(tile(1));
    let nested: boolean | null = null;
    s.backing.once(when, call, a, () => (nested = s.store.evict(a)));
    expect(s.store.evict(a)).toBe(true);
    expect(nested).toBe(false);
    expect(s.backing.count('save', a)).toBe(1);
    expect(s.store.stats().evictions).toBe(1);
    s.audit();
  });
});

describe('put: the room is planned again after each callback', () => {
  it('a nested put of the same content is joined, not overwritten or charged twice', () => {
    const s = setup(3);
    const a = s.add(tile(1));
    const b = s.add(tile(2));
    const c = s.add(tile(3));
    s.backing.once('after', 'save', a, () => {
      s.store.release(b);
      s.add(tile(7));
    });
    const x = s.add(tile(7));
    expect(x).toBe(idOf(7));
    expect(s.store.refsOf(x)).toBe(2);
    expect(s.store.isResident(c)).toBe(true);
    s.audit();
    s.store.release(x);
    expect(s.store.has(x)).toBe(true); // the second reference is real
    s.store.release(x);
    expect(s.store.has(x)).toBe(false);
    s.audit();
  });

  it('once the same content is stored, nothing more is evicted for it', () => {
    const s = setup(4);
    const a = s.add(tile(1));
    const others = [s.add(tile(2)), s.add(tile(3))];
    const freed = s.add(tile(4));
    s.backing.once('after', 'save', a, () => {
      s.store.release(freed);
      s.store.evict(others[0]); // two tiles free: the nested put fits
      s.add(big(), BIG);
    });
    const x = s.add(big(), BIG); // back here only a's tile is free, and it is no longer needed
    expect(s.store.refsOf(x)).toBe(2);
    expect(s.store.isResident(others[1])).toBe(true);
    s.audit();
  });

  it('room taken by a nested put is counted: another candidate is evicted for it', () => {
    const s = setup(3);
    const a = s.add(tile(1));
    const b = s.add(tile(2));
    const c = s.add(tile(3));
    let nested: ContentId | null = null;
    s.backing.once('after', 'save', a, () => (nested = s.add(tile(4)))); // evicts b
    const d = s.add(big(), BIG);
    expect([a, b, c, nested!, d].map((id) => s.store.isResident(id))).toEqual([false, false, false, true, true]);
    s.audit();
  });

  it('a backing that refills the store on every save is refused after a bounded number of evictions', async () => {
    const s = setup(3);
    for (const seed of [1, 2, 3]) s.add(tile(seed));
    let refills = 0;
    let nesting = false;
    const save = s.backing.save.bind(s.backing);
    s.backing.save = (id, payload) => {
      save(id, payload);
      if (nesting || refills >= 50) return;
      nesting = true;
      s.add(tile(100 + refills++)); // evicts another content and takes its room
      nesting = false;
    };
    expect(await codeOf(() => s.store.put(meta({ width: 4, height: 12 }), randomPixels('rgba8-unorm', 48, 5)))).toBe(
      'budget'
    );
    expect(refills).toBeGreaterThan(0);
    expect(refills).toBeLessThanOrEqual(2 * 3 + 4 + 1);
    s.audit();
  });

  it('a nested put into free space does not use up the evictions allowed', () => {
    const s = setup(2);
    const a = s.add(tile(1));
    let nested: ContentId | null = null;
    s.backing.once('after', 'save', a, () => (nested = s.add(tile(2))));
    const d = s.add(big(), BIG);
    expect([a, nested!, d].map((id) => s.store.isResident(id))).toEqual([false, false, true]);
    s.audit();
  });
});

describe("put: the caller's buffer", () => {
  it.each<[string, (payload: Uint8Array<ArrayBuffer>) => void]>([
    ['changed', (payload) => void (payload[0] ^= 1)],
    ['detached', (payload) => void structuredClone(payload.buffer, { transfer: [payload.buffer] })],
  ])('%s while room is being made: refused, nothing stored, and a valid retry works', async (_name, spoil) => {
    const s = setup(1);
    const a = s.add(tile(1));
    const payload = new Uint8Array(tile(2));
    s.backing.once('after', 'save', a, () => spoil(payload));
    expect(await codeOf(() => s.store.put(M, payload))).toBe('mismatch');
    expect(s.store.has(idOf(2))).toBe(false);
    expect(s.store.stats()).toMatchObject({ contents: 1, residentBytes: 0 });
    s.audit();
    s.add(tile(2));
    s.audit();
  });

  it('a Node Buffer is copied, although its own slice() is a view', () => {
    const s = setup(1);
    const payload = Buffer.from(tile(1));
    const id = s.add(payload);
    payload.fill(0);
    expect(s.store.tryAcquire(id, 'reader')!.copy()).toEqual(tile(1));
  });
});

describe('restore: one load, one reservation', () => {
  it.each<[When, Call]>([
    ['before', 'has'],
    ['after', 'has'],
    ['before', 'load'],
    ['after', 'load'],
  ])('a nested acquire %s %s joins the restore', async (when, call) => {
    const s = setup(1);
    const a = evicted(s);
    let nested: Promise<ReadLease> | null = null;
    let reserved = -1;
    s.backing.once(when, call, a, () => {
      nested = s.store.acquire(a, 'nested');
      reserved = s.store.stats().reservedBytes;
    });
    const outer = s.store.acquire(a, 'outer');
    expect(s.store.stats().reservedBytes).toBe(TILE);
    const leases = await Promise.all([outer, nested!]);
    expect(reserved).toBe(call === 'has' ? 0 : TILE);
    expect(s.backing.count('load', a)).toBe(1);
    for (const lease of leases) expect(lease.copy()).toEqual(tile(1));
    s.audit(2);
    for (const lease of leases) lease.release();
  });

  it('a nested acquire while room is made for the restore joins it', async () => {
    const s = setup(2);
    const a = evicted(s);
    const b = s.add(tile(2));
    s.add(tile(3));
    let nested: Promise<ReadLease> | null = null;
    s.backing.once('after', 'save', b, () => (nested = s.store.acquire(a, 'nested')));
    const outer = s.store.acquire(a, 'outer');
    expect(s.store.stats().reservedBytes).toBe(TILE);
    const leases = await Promise.all([outer, nested!]);
    expect(s.backing.count('load', a)).toBe(1);
    expect(s.store.stats().evictions).toBe(2); // a itself, then b
    s.audit(2);
    for (const lease of leases) lease.release();
  });

  it('freed by has: refused before anything is evicted or loaded', async () => {
    const s = setup(1);
    const a = evicted(s);
    const b = s.add(tile(2));
    s.backing.once('after', 'has', a, () => s.store.release(a));
    expect(await codeOf(() => s.store.acquire(a, 'reader'))).toBe('unavailable');
    expect(s.store.isResident(b)).toBe(true);
    expect(s.backing.count('load', a)).toBe(0);
    s.audit();
  });

  it('freed while room is made: refused without reserving or loading', async () => {
    const s = setup(1);
    const a = evicted(s);
    const b = s.add(tile(2));
    s.backing.once('after', 'save', b, () => s.store.release(a));
    expect(await codeOf(() => s.store.acquire(a, 'reader'))).toBe('unavailable');
    expect(s.backing.count('load', a)).toBe(0);
    s.audit();
  });

  it('freed and stored again by load: the old restore publishes nothing over the replacement', async () => {
    const s = setup(2);
    const a = evicted(s);
    s.backing.once('after', 'load', a, () => {
      s.store.release(a);
      s.add(tile(1));
    });
    expect(await codeOf(() => s.store.acquire(a, 'reader'))).toBe('unavailable');
    expect(s.store.refsOf(a)).toBe(1);
    s.audit();
  });

  it('bytes the backing keeps and changes after load do not reach the store', async () => {
    const s = setup(1);
    const a = evicted(s);
    const kept = Buffer.from(tile(1));
    s.backing.load = async () => kept;
    const lease = await s.store.acquire(a, 'reader');
    kept.fill(0);
    expect(lease.copy()).toEqual(tile(1));
    lease.release();
    s.audit();
  });

  it('an ArrayBuffer from load is refused: it would be viewed, not copied', async () => {
    const s = setup(1);
    const a = evicted(s);
    s.backing.load = async () => tile(1).slice().buffer as unknown as Uint8Array;
    expect(await codeOf(() => s.store.acquire(a, 'reader'))).toBe('corrupt');
    s.audit();
  });
});

describe('delete: a freed content that comes back during its own deletion', () => {
  it.each<When>(['before', 'after'])(
    'stored again %s the deletion: it cannot be evicted onto the dying copy',
    (when) => {
      const s = setup(2);
      const a = evicted(s);
      let nested: boolean | null = null;
      s.backing.once(when, 'delete', a, () => {
        s.add(tile(1));
        nested = s.store.evict(a);
      });
      s.store.release(a);
      expect(nested).toBe(false);
      expect(s.store.isResident(a)).toBe(true);
      s.audit();
      expect(s.store.evict(a)).toBe(true); // the refusal ends with the deletion
      expect(s.backing.count('save', a)).toBe(2);
      s.audit();
    }
  );

  it('nor is it chosen when a nested put needs room', async () => {
    const s = setup(1);
    const a = evicted(s);
    let nested: Promise<string> | null = null;
    s.backing.once('before', 'delete', a, () => {
      s.add(tile(1));
      nested = codeOf(() => s.store.put(M, tile(2)));
    });
    s.store.release(a);
    expect(await nested).toBe('budget');
    expect(s.store.isResident(a)).toBe(true);
    s.audit();
  });

  it('stored and pinned again: the lease reads the new bytes, and an acquire without a put is refused', async () => {
    const s = setup(2);
    const a = evicted(s);
    let late: Promise<string> | null = null;
    let lease: Promise<ReadLease> | null = null;
    s.backing.once('before', 'delete', a, () => {
      late = codeOf(() => s.store.acquire(a, 'late'));
      s.add(tile(1));
      lease = s.store.acquire(a, 'reader');
    });
    s.store.release(a);
    expect(await late).toBe('unavailable');
    expect((await lease!).copy()).toEqual(tile(1));
    s.audit(1);
    (await lease!).release();
  });

  it('stored and freed again: deleted once', () => {
    const s = setup(2);
    const a = evicted(s);
    s.backing.once('before', 'delete', a, () => s.store.release(s.add(tile(1))));
    s.store.release(a);
    expect(s.backing.count('delete', a)).toBe(1);
    expect(s.backing.saved.size).toBe(0);
    s.audit();
  });
});

describe('save: what counts as saved', () => {
  it('a backing that changes the bytes it is given is refused; the content is intact and is saved again', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    const save = s.backing.save.bind(s.backing);
    s.backing.save = (id, payload) => {
      payload[0] ^= 1;
      save(id, payload);
    };
    expect(await codeOf(() => s.store.evict(a))).toBe('corrupt');
    expect(s.store.isResident(a)).toBe(true);
    expect(s.store.verify()).toEqual([]);
    expect(s.backing.saved.has(a)).toBe(false); // the bad copy `has` would vouch for is deleted
    s.backing.save = save;
    expect(s.store.evict(a)).toBe(true);
    expect((await s.store.acquire(a, 'reader')).copy()).toEqual(tile(1));
    s.audit(1);
  });

  it('a backing that detaches the bytes it is given is refused', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    s.backing.save = (_id, payload) =>
      void structuredClone(payload.buffer, { transfer: [payload.buffer as ArrayBuffer] });
    expect(await codeOf(() => s.store.evict(a))).toBe('corrupt');
    s.audit();
  });

  it('a backing that keeps the array and writes to it later cannot change resident content', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    let kept: Uint8Array | null = null;
    let lease: ReadLease | null = null;
    s.backing.save = (id, payload) => {
      kept = payload;
      s.backing.saved.set(id, payload.slice());
      lease = s.store.tryAcquire(a, 'nested'); // so the content stays resident
    };
    expect(s.store.evict(a)).toBe(false);
    kept!.fill(0);
    expect(lease!.copy()).toEqual(tile(1));
    s.audit(1);
  });

  it('a failed save is forgotten once its copy has been deleted', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    s.backing.once('after', 'save', a, () => {
      throw new Error('disk full');
    });
    s.backing.once('before', 'delete', a, () => {
      throw new Error('delete failed'); // so the doubt is still there when the content is released
    });
    expect(await codeOf(() => s.store.evict(a))).toBe('unavailable');
    s.store.release(a);
    s.backing.saved.set(a, tile(1)); // the backing now vouches for a good copy
    s.add(tile(1));
    expect(s.store.evict(a)).toBe(true);
    expect(s.backing.count('save', a)).toBe(1);
    s.audit();
  });

  it('a bad copy from a failed save is not vouched for by a later save that does nothing', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    const save = s.backing.save.bind(s.backing);
    s.backing.save = (id, payload) => {
      payload[0] ^= 1;
      save(id, payload);
    };
    expect(await codeOf(() => s.store.evict(a))).toBe('corrupt');
    s.backing.save = () => {};
    expect(await codeOf(() => s.store.evict(a))).toBe('unavailable');
    expect(s.store.isResident(a)).toBe(true);
    s.audit();
  });

  it('a cleanup that fails too does not replace the save error', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    s.backing.once('after', 'save', a, () => {
      s.store.release(a);
      throw new Error('disk full');
    });
    s.backing.once('before', 'delete', a, () => {
      throw new Error('delete failed');
    });
    expect(await codeOf(() => s.store.evict(a))).toBe('unavailable');
    s.audit();
  });

  it('a save that returns without storing is refused, not acknowledged', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    s.backing.save = () => {};
    expect(await codeOf(() => s.store.evict(a))).toBe('unavailable');
    expect(s.store.isResident(a)).toBe(true);
    s.audit();
  });
});

describe('errors thrown around each callback', () => {
  const boom = () => {
    throw new TypeError('injected');
  };

  it.each<When>(['before', 'after'])(
    'save throws %s storing: typed, cause kept, resident, and saved again on retry',
    (when) => {
      const s = setup(1);
      const a = s.add(tile(1));
      s.backing.once(when, 'save', a, boom);
      let caught: unknown;
      try {
        s.store.put(M, tile(2));
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'unavailable', cause: expect.any(TypeError) });
      expect(s.store.isResident(a)).toBe(true);
      s.audit();
      s.add(tile(2));
      expect(s.backing.count('save', a)).toBe(2);
      s.audit();
    }
  );

  it.each<When>(['before', 'after'])(
    'has throws %s answering: the error surfaces and evict and restore can be retried',
    async (when) => {
      const s = setup(1);
      const a = s.add(tile(1));
      s.backing.once(when, 'has', a, boom);
      expect(() => s.store.evict(a)).toThrow(TypeError);
      expect(s.store.isResident(a)).toBe(true);
      s.audit();
      expect(s.store.evict(a)).toBe(true);

      s.backing.once(when, 'has', a, boom);
      await expect(s.store.acquire(a, 'reader')).rejects.toThrow(TypeError);
      s.audit();
      (await s.store.acquire(a, 'reader')).release();
      s.audit();
    }
  );

  it.each<When>(['before', 'after'])(
    'load throws %s reading: no reservation is left and a retry works',
    async (when) => {
      const s = setup(1);
      const a = evicted(s);
      s.backing.once(when, 'load', a, boom);
      expect(await codeOf(() => s.store.acquire(a, 'reader'))).toBe('unavailable');
      s.audit();
      (await s.store.acquire(a, 'reader')).release();
      s.audit();
    }
  );

  it.each<When>(['before', 'after'])(
    'delete throws %s deleting: the content is freed, and storing it again works',
    (when) => {
      const s = setup(1);
      const a = evicted(s);
      s.backing.once(when, 'delete', a, boom);
      expect(() => s.store.release(a)).toThrow(TypeError);
      expect(s.store.has(a)).toBe(false);
      s.audit();
      s.add(tile(1));
      expect(s.store.evict(a)).toBe(true);
      s.audit();
    }
  );

  it('a save that fails after the content was freed leaves no copy behind', async () => {
    const s = setup(1);
    const a = s.add(tile(1));
    s.backing.once('after', 'save', a, () => {
      s.store.release(a);
      boom();
    });
    expect(await codeOf(() => s.store.evict(a))).toBe('unavailable');
    expect(s.store.has(a)).toBe(false);
    expect(s.backing.saved.size).toBe(0);
    s.audit();
  });
});
