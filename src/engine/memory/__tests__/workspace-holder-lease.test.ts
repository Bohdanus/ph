import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger, type LedgerSnapshot } from '../architecture-workspace-memory-ledger.ts';
import {
  acquireHolder,
  reserveForHolder,
  type HolderLease,
  type HolderLedger,
  type PendingHolder,
  type ReservingLedger,
} from '../workspace-holder-lease.ts';

/** The ledger snapshot as a literal, so every expected count in this file is independent of the code under test. */
const counts = (ledger: WorkspaceMemoryLedger) => {
  const s: LedgerSnapshot = ledger.snapshot();
  return {
    live: s.liveBytes,
    unmaterialized: s.unmaterializedBytes,
    headroom: s.headroomBytes,
    cancelled: s.cancelledBytes,
    available: s.availableBytes,
    allocations: s.liveAllocations,
    open: s.openReservations,
  };
};
const ZERO = { live: 0, unmaterialized: 0, headroom: 0, cancelled: 0, available: 1000, allocations: 0, open: 0 };
const lease = (result: ReturnType<typeof acquireHolder>): HolderLease => {
  if (!result.ok) throw new Error(`expected a lease, got ${result.code}: ${result.message}`);
  return result.lease;
};
const sharedBitmap = { id: 'bitmap' };

describe('two holders share one identity', () => {
  it('A releasing twice while B holds does not free the bytes; B releasing last does', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, sharedBitmap, 100));
    const b = lease(acquireHolder(ledger, sharedBitmap, 100));
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });

    a.release();
    a.release();
    a.release();
    expect(a.released).toBe(true);
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    ledger.assertConsistent();

    expect(b.released).toBe(false);
    b.release();
    b.release();
    expect(counts(ledger)).toEqual(ZERO);
    ledger.assertConsistent();
  });

  it('a third holder keeps the bytes through two releases by others', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const [a, b, c] = [1, 2, 3].map(() => lease(acquireHolder(ledger, 'shared', 40)));
    a.release();
    a.release();
    b.release();
    b.release();
    expect(counts(ledger)).toEqual({ ...ZERO, live: 40, available: 960, allocations: 1 });
    c.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('an unrelated identity is untouched by anyone else releasing, however often', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'a', 100));
    const other = lease(acquireHolder(ledger, 'other', 250));
    a.release();
    a.release();
    expect(counts(ledger)).toEqual({ ...ZERO, live: 250, available: 750, allocations: 1 });
    other.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('NEGATIVE CONTROL: a lease without the released guard undercounts in the same scenario, so the guard is what the tests depend on', () => {
    const naiveLease = (ledger: WorkspaceMemoryLedger, identity: string) => {
      ledger.adopt(identity, 100);
      return { release: () => ledger.release(identity) };
    };
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = naiveLease(ledger, 'shared');
    naiveLease(ledger, 'shared');
    a.release();
    a.release();
    expect(counts(ledger).live).toBe(0); // holder B still believes it holds 100 bytes
  });
});

describe('failed acquisition returns no lease and changes nothing the ledger did not change', () => {
  it('a size mismatch against a live identity', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'x', 100));
    const result = acquireHolder(ledger, 'x', 200);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect('lease' in result).toBe(false);
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    a.release();
    expect(counts(ledger)).toEqual(ZERO); // the failed acquire added no hidden holder
  });

  it('over budget carries the ledger numbers; invalid and unsafe sizes are refusals too', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    expect(acquireHolder(ledger, 'big', 1001)).toEqual({
      ok: false,
      code: 'over-budget',
      message: 'needs 1001 bytes, 1000 available',
      needed: 1001,
      available: 1000,
    });
    for (const bad of [-1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(acquireHolder(ledger, 'bad', bad)).toMatchObject({ ok: false, code: 'invalid-size' });
    }
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('a defect that is not a LedgerError is rethrown, not swallowed', () => {
    const broken: HolderLedger = {
      adopt: () => {
        throw new TypeError('defect');
      },
      release: () => undefined,
    };
    expect(() => acquireHolder(broken, 'x', 1)).toThrow(TypeError);
  });
});

describe('through a reservation (paired with its ledger)', () => {
  const pendingOf = (ledger: ReservingLedger, final: number, peak = 0): PendingHolder => {
    const r = reserveForHolder(ledger, final, peak);
    if (!r.ok) throw new Error(`expected a reservation, got ${r.code}`);
    return r.pending;
  };

  it('materializes once, moves the counters exactly, and the lease owns that one reference', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const pending = pendingOf(ledger, 100, 20);
    expect(counts(ledger)).toEqual({ ...ZERO, unmaterialized: 100, headroom: 20, available: 880, open: 1 });
    const a = lease(pending.acquire('decoded'));
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    expect(a.bytes).toBe(100);
    a.release();
    a.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('shares with an existing holder: the second lease is a second reference, released independently', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'decoded', 100));
    const b = lease(pendingOf(ledger, 100).acquire('decoded'));
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    b.release();
    b.release();
    expect(counts(ledger).live).toBe(100);
    a.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('the lease is bound to the ledger that holds the reference, never to another ledger with the same identity', () => {
    const ledgerA = new WorkspaceMemoryLedger(1000);
    const ledgerB = new WorkspaceMemoryLedger(1000);
    const bHolder = lease(acquireHolder(ledgerB, 'x', 100));
    const aLease = lease(pendingOf(ledgerA, 100).acquire('x'));
    aLease.release();
    expect(counts(ledgerA)).toEqual(ZERO);
    expect(counts(ledgerB)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    expect(bHolder.released).toBe(false);
  });

  it('a cancelled pending reservation: late completion is refused with no lease, the bytes stay until drain', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const pending = pendingOf(ledger, 100, 20);
    pending.cancel();
    const late = pending.acquire('decoded');
    expect(late).toMatchObject({ ok: false, code: 'cancelled' });
    expect(pending.state).toBe('cancelled');
    expect(counts(ledger)).toEqual({
      ...ZERO,
      unmaterialized: 100,
      headroom: 20,
      cancelled: 120,
      available: 880,
      open: 1,
    });
    pending.drain();
    expect(pending.state).toBe('drained');
    expect(counts(ledger)).toEqual(ZERO);
    ledger.assertConsistent();
  });

  it('a size mismatch leaves the reservation pending so the caller can still fail it', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'decoded', 50));
    const pending = pendingOf(ledger, 100);
    expect(pending.acquire('decoded')).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(pending.state).toBe('pending');
    pending.fail();
    expect(counts(ledger)).toEqual({ ...ZERO, live: 50, available: 950, allocations: 1 });
    a.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('acquiring the same reservation twice is refused as settled; only the first yields a lease', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const pending = pendingOf(ledger, 100);
    const first = lease(pending.acquire('decoded'));
    expect(pending.acquire('decoded')).toMatchObject({ ok: false, code: 'settled' });
    expect(pending.state).toBe('materialized');
    first.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('a reserve refusal is the ledger own, as a value, with its numbers', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    expect(reserveForHolder(ledger, 900, 200)).toEqual({
      ok: false,
      code: 'over-budget',
      message: 'needs 1100 bytes, 1000 available',
      needed: 1100,
      available: 1000,
    });
    expect(reserveForHolder(ledger, -1)).toMatchObject({ ok: false, code: 'invalid-size' });
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('a defect while materializing is rethrown, not turned into a refusal', () => {
    const faulty = {
      adopt: () => undefined,
      release: () => undefined,
      tryReserve: () => ({
        ok: true as const,
        reservation: {
          state: 'pending',
          finalBytes: 1,
          peakExtraBytes: 0,
          materialize: () => {
            throw new TypeError('defect');
          },
          fail: () => undefined,
          cancel: () => undefined,
          drain: () => undefined,
        } as never,
      }),
    } satisfies ReservingLedger;
    const r = reserveForHolder(faulty, 1);
    if (!r.ok) throw new Error('expected a reservation');
    expect(() => r.pending.acquire('x')).toThrow(TypeError);
  });
});

describe('release semantics', () => {
  it('calls the underlying release exactly once however often the lease is released', () => {
    const calls: unknown[] = [];
    const spy: HolderLedger = { adopt: () => undefined, release: (identity) => void calls.push(identity) };
    const a = lease(acquireHolder(spy, 'id', 1));
    for (let i = 0; i < 5; i += 1) a.release();
    expect(calls).toEqual(['id']);
  });

  it('a re-entrant release from inside the underlying release does not release again', () => {
    const calls: string[] = [];
    const ref: { held?: HolderLease } = {};
    const reentrant: HolderLedger = {
      adopt: () => undefined,
      release: () => {
        calls.push('release');
        ref.held?.release();
      },
    };
    ref.held = lease(acquireHolder(reentrant, 'id', 1));
    ref.held.release();
    expect(calls).toEqual(['release']);
  });

  it('a ledger defect during release leaves the lease releasable; a ledger error does not', () => {
    let fail = true;
    const calls: string[] = [];
    const flaky: HolderLedger = {
      adopt: () => undefined,
      release: () => {
        calls.push('release');
        if (fail) throw new TypeError('defect');
      },
    };
    const a = lease(acquireHolder(flaky, 'id', 1));
    expect(() => a.release()).toThrow(TypeError);
    expect(a.released).toBe(false);
    fail = false;
    a.release();
    a.release();
    expect(calls).toEqual(['release', 'release']);
    expect(a.released).toBe(true);
  });

  it('if the ledger no longer knows the identity, the error surfaces once and a retry is a no-op', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'x', 10));
    ledger.release('x'); // someone bypassed the lease
    expect(() => a.release()).toThrowError(/no live allocation/);
    expect(a.released).toBe(true);
    expect(() => a.release()).not.toThrow();
  });

  it('KNOWN LIMIT: after a raw release and a re-acquire by someone else, a stale lease frees the new holder reference', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const stale = lease(acquireHolder(ledger, 'x', 100));
    ledger.release('x'); // bypasses the leases
    const fresh = lease(acquireHolder(ledger, 'x', 100));
    stale.release();
    expect(counts(ledger).live).toBe(0); // documented: closing this needs a generation token in the ledger
    expect(fresh.released).toBe(false);
  });

  it('is frozen: the lease cannot be mutated or rebound to another identity', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'a', 10));
    const b = lease(acquireHolder(ledger, 'b', 20));
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => {
      (a as { identity: unknown }).identity = 'b';
    }).toThrow(TypeError);
    expect(() => {
      (a as { release: unknown }).release = () => undefined;
    }).toThrow(TypeError);
    a.release();
    expect(counts(ledger)).toEqual({ ...ZERO, live: 20, available: 980, allocations: 1 });
    b.release();
  });

  it('a long random schedule over several identities: double releases never disturb a holder that has not released', () => {
    let seed = 0x9e3779b9;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const ledger = new WorkspaceMemoryLedger(10_000);
    const holders: Array<{ lease: HolderLease; id: string; done: boolean }> = [];
    const seenIds = new Set<string>();
    let doubleReleasesWhileShared = 0;
    for (let step = 0; step < 800; step += 1) {
      const active = holders.filter((h) => !h.done);
      if (next() % 3 === 0 || active.length === 0) {
        const id = `id${next() % 4}`;
        seenIds.add(id);
        const result = acquireHolder(ledger, id, 100);
        if (result.ok) holders.push({ lease: result.lease, id, done: false });
      } else {
        const entry = active[next() % active.length];
        if (active.filter((h) => h.id === entry.id).length > 1) doubleReleasesWhileShared += 1;
        entry.lease.release();
        entry.lease.release();
        entry.done = true;
      }
      ledger.assertConsistent();
      const expected = new Set(holders.filter((h) => !h.done).map((h) => h.id)).size * 100;
      expect(ledger.snapshot().liveBytes).toBe(expected);
    }
    expect(seenIds.size).toBe(4);
    expect(doubleReleasesWhileShared).toBeGreaterThan(20);
  });
});
