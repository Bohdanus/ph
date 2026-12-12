import { describe, expect, it } from 'vitest';

import {
  addChecked,
  multiplyChecked,
  rgba8Bytes,
  WorkspaceMemoryLedger,
  type AllocationKey,
} from '../architecture-workspace-memory-ledger.ts';

const grant = (ledger: WorkspaceMemoryLedger, bytes: number, headroomBytes = 0, owner = 'photo') => {
  const result = ledger.reserve({ owner, bytes, headroomBytes });
  if (!result.ok) throw new Error(`expected a grant, got ${JSON.stringify(result)}`);
  return result.ticket;
};

describe('checked arithmetic', () => {
  it('sizes an RGBA8 raster as width x height x 4 and refuses anything that is not a safe integer', () => {
    expect(rgba8Bytes(6000, 4000)).toBe(96_000_000);
    expect(rgba8Bytes(1, 1)).toBe(4);
    for (const [w, h] of [
      [0, 5],
      [5, 0],
      [-1, 5],
      [1.5, 5],
      [NaN, 5],
      [Infinity, 5],
      [2 ** 27, 2 ** 27], // 2^56 bytes
      [2 ** 26, 2 ** 26], // 2^54 bytes: just past MAX_SAFE_INTEGER
    ]) {
      expect(() => rgba8Bytes(w, h), `${w}x${h}`).toThrow(RangeError);
    }
  });

  it('overflow control: plain arithmetic silently loses precision where the checked helpers refuse', () => {
    expect(Number.MAX_SAFE_INTEGER + 2).toBe(Number.MAX_SAFE_INTEGER + 1); // the failure being guarded
    expect(() => addChecked(Number.MAX_SAFE_INTEGER, 1)).toThrow(RangeError);
    expect(() => multiplyChecked(2 ** 30, 2 ** 24)).toThrow(RangeError);
    expect(addChecked(2 ** 52, 2 ** 52 - 1)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('a request whose bytes plus headroom is not a safe integer is refused as invalid, never granted', () => {
    const ledger = new WorkspaceMemoryLedger(Number.MAX_SAFE_INTEGER);
    const result = ledger.reserve({ owner: 'a', bytes: Number.MAX_SAFE_INTEGER, headroomBytes: 1 });
    expect(result).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(ledger.snapshot().chargedBytes).toBe(0);
  });

  it('refuses a malformed budget or request without throwing from reserve', () => {
    for (const budget of [0, -1, 1.5, NaN, Infinity, 2 ** 60])
      expect(() => new WorkspaceMemoryLedger(budget)).toThrow(RangeError);
    const ledger = new WorkspaceMemoryLedger(100);
    for (const request of [
      { owner: 'a', bytes: 0 },
      { owner: 'a', bytes: -5 },
      { owner: 'a', bytes: 1.5 },
      { owner: 'a', bytes: NaN },
      { owner: 'a', bytes: 5, headroomBytes: -1 },
      { owner: 'a', bytes: 5, headroomBytes: NaN },
    ]) {
      expect(ledger.reserve(request), JSON.stringify(request)).toMatchObject({ ok: false, reason: 'invalid-request' });
    }
    expect(ledger.snapshot().chargedBytes).toBe(0);
  });
});

describe('reservation lifecycle', () => {
  it('two simultaneous opens with room for one: the second is refused with the numbers, and fits after the first is freed', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const first = grant(ledger, 60);
    const second = ledger.reserve({ owner: 'photo-2', bytes: 60 });
    expect(second).toEqual({ ok: false, reason: 'over-budget', requested: 60, available: 40 });
    expect(ledger.materialize(first, 'bitmap-1')).toEqual({ ok: true, shared: false });
    expect(ledger.reserve({ owner: 'photo-2', bytes: 60 })).toMatchObject({
      ok: false,
      reason: 'over-budget',
      available: 40,
    });
    expect(ledger.release('bitmap-1')).toBe(true);
    expect(ledger.reserve({ owner: 'photo-2', bytes: 60 })).toMatchObject({ ok: true });
    ledger.checkInvariants();
  });

  it('peak headroom is charged while in flight and returned when the allocation exists', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const ticket = grant(ledger, 40, 50); // 90 charged while decoding
    expect(ledger.snapshot()).toMatchObject({
      pendingBytes: 40,
      headroomBytes: 50,
      chargedBytes: 90,
      availableBytes: 10,
    });
    expect(ledger.reserve({ owner: 'x', bytes: 11 })).toMatchObject({ ok: false, requested: 11, available: 10 });
    ledger.materialize(ticket, 'bitmap');
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 40,
      pendingBytes: 0,
      headroomBytes: 0,
      chargedBytes: 40,
      availableBytes: 60,
    });
    ledger.checkInvariants();
  });

  it('a failed decode releases its whole charge at once and cannot be failed or materialized twice', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const ticket = grant(ledger, 70, 20);
    expect(ledger.fail(ticket)).toBe(true);
    expect(ledger.snapshot().chargedBytes).toBe(0);
    expect(ledger.fail(ticket)).toBe(false);
    expect(ledger.materialize(ticket, 'late')).toEqual({ ok: false, reason: 'not-pending' });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0 });
    ledger.checkInvariants();
  });

  it('cancellation keeps the reservation until the worker settles, and a late completion adds nothing', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const ticket = grant(ledger, 70, 20);
    expect(ledger.cancel(ticket)).toBe(true);
    expect(ledger.cancel(ticket)).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ chargedBytes: 90, cancellingTickets: 1, pendingTickets: 0 });
    expect(ledger.reserve({ owner: 'next', bytes: 20 })).toMatchObject({ ok: false, available: 10 }); // not yet free
    expect(ledger.materialize(ticket, 'too-late')).toEqual({ ok: false, reason: 'cancelled' }); // late completion
    expect(ledger.snapshot()).toMatchObject({ chargedBytes: 90, liveAllocations: 0 });
    expect(ledger.fail(ticket)).toBe(false); // only a worker settle frees a cancelled reservation
    expect(ledger.settle(ticket)).toBe(true);
    expect(ledger.settle(ticket)).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ chargedBytes: 0, cancellingTickets: 0 });
    expect(ledger.reserve({ owner: 'next', bytes: 100 })).toMatchObject({ ok: true });
    ledger.checkInvariants();
  });

  it('an unknown or settled ticket changes nothing', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    expect(ledger.materialize(99, 'k')).toEqual({ ok: false, reason: 'unknown-ticket' });
    expect([ledger.fail(99), ledger.cancel(99), ledger.settle(99)]).toEqual([false, false, false]);
    expect(ledger.snapshot().chargedBytes).toBe(0);
  });
});

describe('shared allocations are counted once', () => {
  it('a second owner of the same identity adds no bytes and the bytes are freed with the last owner', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const bitmap = {};
    const a = grant(ledger, 50);
    const b = grant(ledger, 50);
    expect(ledger.materialize(a, bitmap)).toEqual({ ok: true, shared: false });
    expect(ledger.materialize(b, bitmap)).toEqual({ ok: true, shared: true });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 50, pendingBytes: 0, liveAllocations: 1, availableBytes: 50 });
    expect(ledger.retain(bitmap)).toBe(true);
    expect(ledger.release(bitmap)).toBe(true);
    expect(ledger.release(bitmap)).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(50);
    expect(ledger.release(bitmap)).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0 });
    expect(ledger.release(bitmap)).toBe(false); // already gone: no negative counter
    expect(ledger.retain(bitmap)).toBe(false);
    ledger.checkInvariants();
  });

  it('materializing an existing identity with a different size is refused and leaves the reservation pending', () => {
    const ledger = new WorkspaceMemoryLedger(300);
    ledger.materialize(grant(ledger, 100), 'shared');
    const bigger = grant(ledger, 200);
    expect(ledger.materialize(bigger, 'shared')).toEqual({ ok: false, reason: 'size-mismatch' });
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 100,
      pendingBytes: 200,
      chargedBytes: 300,
      pendingTickets: 1,
    });
    expect(ledger.fail(bigger)).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 100, chargedBytes: 100 });
    ledger.checkInvariants();
  });

  it('identity is by key, not by size: two different keys of the same size are two allocations', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    ledger.materialize(grant(ledger, 30), 'one');
    ledger.materialize(grant(ledger, 30), 'two');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 60, liveAllocations: 2 });
  });
});

/** Seeded generator: integer LCG, so the interleavings are the same on every engine. */
const lcg = (seed: number) => {
  let state = seed >>> 0;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % n;
  };
};

describe('seeded interleavings against an independent model', () => {
  const BUDGET = 200;
  const KEYS: AllocationKey[] = ['k0', 'k1', 'k2', 'k3', {}];

  function runSeed(seed: number, steps: number): void {
    const next = lcg(seed);
    const ledger = new WorkspaceMemoryLedger(BUDGET);
    // The model: plain arrays and a map, written separately from the ledger.
    const tickets: Array<{ id: number; state: 'pending' | 'cancelling' | 'done'; bytes: number; headroom: number }> =
      [];
    const live = new Map<AllocationKey, { bytes: number; owners: number }>();
    const modelCharged = () =>
      [...live.values()].reduce((s, e) => s + e.bytes, 0) +
      tickets.filter((t) => t.state !== 'done').reduce((s, t) => s + t.bytes + t.headroom, 0);

    for (let step = 0; step < steps; step++) {
      const op = next(7);
      const pick = tickets.length ? tickets[next(tickets.length)] : undefined;
      const key = KEYS[next(KEYS.length)];
      if (op === 0 || !pick) {
        const bytes = 1 + next(60);
        const headroom = next(30);
        const fits = bytes + headroom <= BUDGET - modelCharged();
        const result = ledger.reserve({ owner: `o${step}`, bytes, headroomBytes: headroom });
        expect(result.ok, `seed ${seed} step ${step}: reserve ${bytes}+${headroom}`).toBe(fits);
        if (result.ok) tickets.push({ id: result.ticket, state: 'pending', bytes, headroom });
      } else if (op === 1) {
        const result = ledger.materialize(pick.id, key);
        const existing = live.get(key);
        if (pick.state === 'pending' && existing && existing.bytes !== pick.bytes) {
          expect(result).toEqual({ ok: false, reason: 'size-mismatch' });
        } else if (pick.state === 'pending') {
          expect(result.ok).toBe(true);
          pick.state = 'done';
          if (existing) existing.owners += 1;
          else live.set(key, { bytes: pick.bytes, owners: 1 });
        } else {
          expect(result.ok).toBe(false);
        }
      } else if (op === 2) {
        const ok = ledger.fail(pick.id);
        expect(ok).toBe(pick.state === 'pending');
        if (ok) pick.state = 'done';
      } else if (op === 3) {
        const ok = ledger.cancel(pick.id);
        expect(ok).toBe(pick.state === 'pending');
        if (ok) pick.state = 'cancelling';
      } else if (op === 4) {
        const ok = ledger.settle(pick.id);
        expect(ok).toBe(pick.state === 'cancelling');
        if (ok) pick.state = 'done';
      } else if (op === 5) {
        const ok = ledger.retain(key);
        expect(ok).toBe(live.has(key));
        if (ok) live.get(key)!.owners += 1;
      } else {
        const ok = ledger.release(key);
        expect(ok).toBe(live.has(key));
        if (ok) {
          const entry = live.get(key)!;
          entry.owners -= 1;
          if (entry.owners === 0) live.delete(key);
        }
      }
      ledger.checkInvariants();
      const snap = ledger.snapshot();
      expect(snap.chargedBytes, `seed ${seed} step ${step}`).toBe(modelCharged());
      expect(snap.chargedBytes).toBeLessThanOrEqual(BUDGET);
      expect(
        Math.min(snap.liveBytes, snap.pendingBytes, snap.headroomBytes, snap.availableBytes)
      ).toBeGreaterThanOrEqual(0);
    }
  }

  it('keeps live + pending + headroom within the budget and equal to the model over 300 seeds x 120 steps', () => {
    for (let seed = 1; seed <= 300; seed++) runSeed(seed, 120);
  });

  it('draining every ticket and releasing every allocation returns the ledger to empty', () => {
    const ledger = new WorkspaceMemoryLedger(BUDGET);
    const ids = [grant(ledger, 30, 10), grant(ledger, 30, 10), grant(ledger, 30, 10)];
    ledger.materialize(ids[0], 'a');
    ledger.cancel(ids[1]);
    ledger.settle(ids[1]);
    ledger.fail(ids[2]);
    ledger.release('a');
    expect(ledger.snapshot()).toMatchObject({
      chargedBytes: 0,
      liveAllocations: 0,
      pendingTickets: 0,
      cancellingTickets: 0,
    });
  });
});
