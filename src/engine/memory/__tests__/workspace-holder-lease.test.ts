import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger, type LedgerSnapshot } from '../architecture-workspace-memory-ledger.ts';
import {
  acquireFromReservation,
  acquireHolder,
  type HolderLease,
  type HolderLedger,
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

  it('NEGATIVE CONTROL: releasing through the raw ledger twice undercounts, which is the gap the lease closes', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.adopt('shared', 100);
    ledger.adopt('shared', 100);
    ledger.release('shared');
    ledger.release('shared'); // the same holder, twice: B's reference is gone
    expect(counts(ledger).live).toBe(0); // bytes freed while holder B still believes it holds them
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

describe('through a reservation', () => {
  it('materializes once, moves the counters exactly, and the lease owns that one reference', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const reservation = ledger.reserve(100, 20);
    expect(counts(ledger)).toEqual({ ...ZERO, unmaterialized: 100, headroom: 20, available: 880, open: 1 });
    const a = lease(acquireFromReservation(ledger, reservation, 'decoded'));
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    expect(a.bytes).toBe(100);
    a.release();
    a.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('shares with an existing holder: the second lease is a second reference, released independently', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'decoded', 100));
    const b = lease(acquireFromReservation(ledger, ledger.reserve(100), 'decoded'));
    expect(counts(ledger)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 });
    b.release();
    b.release();
    expect(counts(ledger).live).toBe(100);
    a.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('a cancelled pending reservation: late completion is refused with no lease, the bytes stay until drain', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const reservation = ledger.reserve(100, 20);
    reservation.cancel();
    const late = acquireFromReservation(ledger, reservation, 'decoded');
    expect(late).toMatchObject({ ok: false, code: 'cancelled' });
    expect(counts(ledger)).toEqual({
      ...ZERO,
      unmaterialized: 100,
      headroom: 20,
      cancelled: 120,
      available: 880,
      open: 1,
    });
    reservation.drain();
    expect(counts(ledger)).toEqual(ZERO);
    ledger.assertConsistent();
  });

  it('a size mismatch leaves the reservation pending so the caller can still fail it', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'decoded', 50));
    const reservation = ledger.reserve(100);
    const result = acquireFromReservation(ledger, reservation, 'decoded');
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(reservation.state).toBe('pending');
    reservation.fail();
    expect(counts(ledger)).toEqual({ ...ZERO, live: 50, available: 950, allocations: 1 });
    a.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('materializing the same reservation twice is refused: only the first yields a lease', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const reservation = ledger.reserve(100);
    const first = lease(acquireFromReservation(ledger, reservation, 'decoded'));
    const second = acquireFromReservation(ledger, reservation, 'decoded');
    expect(second).toMatchObject({ ok: false, code: 'settled' });
    first.release();
    expect(counts(ledger)).toEqual(ZERO);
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

  it('if the ledger no longer knows the identity, the error surfaces once and a retry is a no-op', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'x', 10));
    ledger.release('x'); // someone bypassed the lease
    expect(() => a.release()).toThrowError(/no live allocation/);
    expect(a.released).toBe(true);
    expect(() => a.release()).not.toThrow();
  });

  it('is opaque and frozen: the capability cannot be rebound to another identity or mutated', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'a', 10));
    const b = lease(acquireHolder(ledger, 'b', 20));
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => {
      (a as { identity: unknown }).identity = 'b';
    }).toThrow(TypeError);
    a.release();
    expect(counts(ledger)).toEqual({ ...ZERO, live: 20, available: 980, allocations: 1 });
    b.release();
  });

  it('a long random schedule of acquires and double releases never disturbs a holder that has not released', () => {
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    const ledger = new WorkspaceMemoryLedger(10_000);
    const live: Array<{ lease: HolderLease; id: string; releasedOnce: boolean }> = [];
    for (let step = 0; step < 600; step += 1) {
      const roll = next() % 3;
      if (roll === 0 || live.length === 0) {
        const id = `id${next() % 4}`;
        const result = acquireHolder(ledger, id, 100);
        if (result.ok) live.push({ lease: result.lease, id, releasedOnce: false });
      } else {
        const entry = live[next() % live.length];
        entry.lease.release();
        entry.lease.release();
        entry.releasedOnce = true;
      }
      ledger.assertConsistent();
      const expected = new Set(live.filter((e) => !e.releasedOnce).map((e) => e.id)).size * 100;
      expect(ledger.snapshot().liveBytes).toBe(expected);
    }
  });
});
