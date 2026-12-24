/**
 * Export lease settlement and refusal after cancel (PEWORK-1153, PEWORK-1155), beside export-memory-gate.test.ts.
 *
 * An independent review mutated the landed gate and its tests. The landed tests killed the core of both changes but left
 * these behaviours unpinned, and this file pins them:
 *   - when several settlements fail in one pass, release() and cancel() report the FIRST error and still attempt the rest;
 *   - cancel() keeps going past a failing reservation;
 *   - a thrown falsy value (undefined, 0, empty string, null, false) is still reported;
 *   - cancel() after a partially failed release() is a no-op, and a retry still settles the leftover;
 *   - ensure() after cancel() says "cancelled" for every size (equal, larger, invalid) and never asks the ledger;
 *   - an equal-size ensure() opens no zero-byte reservation;
 *   - a retry touches only the unsettled reservation, exactly once (settlement call counts).
 * It also covers settlement failing on the n-th of four reservations (n = 1..4) for release, release after cancel and cancel,
 * two leases on one ledger with availableBytes asserted at every step, and a seeded differential run against an independent model
 * of both contracts (bytes equal the open reservations, ensure refused after cancel or release, first error reported, a retry
 * settles once). The injected failure is "throws before the ledger changed" or, for some seeds, "settles, then throws".
 *
 * Not pinned on purpose: the TYPE of the cancelled refusal (the card does not name one) and mutants that cannot be told apart
 * from the real Reservation (it already makes cancel idempotent).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger, type Reservation } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  ExportMemoryRefusal,
  reserveExportMemory,
  type ExportMemoryLease,
  type ExportMemoryPolicy,
} from '../export-memory-gate.ts';

const policy = (budgetBytes: number): ExportMemoryPolicy => ({
  ledger: new WorkspaceMemoryLedger(budgetBytes),
  canvasCopies: 2,
  encoderCopies: 1,
  qualified: true,
});

/** width * height * 4 * (2 canvases + 1 encoder copy), the policy above. */
const peak = (w: number, h: number) => w * h * 4 * 3;

type Kind = 'cancel' | 'drain' | 'fail';
type Plan = {
  calls: number;
  /** Settlement call numbers (1-based, across every reservation and kind) that throw. */
  failOn: Set<number>;
  /** 'before': throw without settling; 'after': settle for real, then throw. */
  mode: 'before' | 'after';
  thrown: (n: number) => unknown;
  log: Array<{ n: number; idx: number; kind: Kind }>;
  reservations: Reservation[];
};
const newPlan = (extra: Partial<Plan> = {}): Plan => ({
  calls: 0,
  failOn: new Set(),
  mode: 'before',
  thrown: (n) => new Error(`injected#${n}`),
  log: [],
  reservations: [],
  ...extra,
});

/** Count every settlement the lease asks of a reservation and throw on the chosen call numbers. */
function instrument(p: ExportMemoryPolicy, plan: Plan): void {
  const reserve = p.ledger.tryReserve.bind(p.ledger);
  vi.spyOn(p.ledger, 'tryReserve').mockImplementation((finalBytes, peakExtraBytes) => {
    const result = reserve(finalBytes, peakExtraBytes);
    if (!result.ok) return result;
    const reservation = result.reservation;
    const idx = plan.reservations.push(reservation) - 1;
    for (const kind of ['cancel', 'drain', 'fail'] as const) {
      const original = reservation[kind].bind(reservation);
      vi.spyOn(reservation, kind).mockImplementation(() => {
        plan.calls += 1;
        const n = plan.calls;
        plan.log.push({ n, idx, kind });
        const fails = plan.failOn.has(n);
        if (fails && plan.mode === 'before') throw plan.thrown(n);
        original();
        if (fails) throw plan.thrown(n);
      });
    }
    return result;
  });
}

const attempted = (plan: Plan, afterCall: number) => plan.log.filter((e) => e.n > afterCall).map((e) => e.idx);
const caught = (fn: () => void): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return new Error('did not throw');
};

/** Four reservations: 6,000,000 + 1,200,000 + 600,000 + 600,000 = 8,400,000 bytes, budget 40,000,000. */
const BUDGET = 40_000_000;
const SIZES = [6_000_000, 1_200_000, 600_000, 600_000];
function fourReservations(plan: Plan) {
  const p = policy(BUDGET);
  instrument(p, plan);
  const lease = reserveExportMemory(p, 1000, 500);
  lease.ensure(1200, 500);
  lease.ensure(1300, 500);
  lease.ensure(1400, 500);
  expect(plan.reservations).toHaveLength(4);
  expect(lease.bytes).toBe(8_400_000);
  return { p, lease };
}
const held = (p: ExportMemoryPolicy) => {
  const s = p.ledger.snapshot();
  return s.unmaterializedBytes + s.headroomBytes;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('export lease settlement: every reservation is attempted, the first error is reported, a retry settles the rest once', () => {
  it.each([1, 2, 3, 4])(
    'release: settlement %i of 4 throws, the other three still settle, a retry touches only the failed one',
    (n) => {
      const plan = newPlan();
      const { p, lease } = fourReservations(plan);
      plan.failOn = new Set([n]);
      expect(caught(() => lease.release())).toEqual(new Error(`injected#${n}`));
      expect(plan.log.map((e) => e.idx)).toEqual([0, 1, 2, 3]);
      expect(lease.bytes).toBe(SIZES[n - 1]);
      expect(held(p)).toBe(SIZES[n - 1]);
      expect(p.ledger.snapshot()).toMatchObject({ openReservations: 1, availableBytes: BUDGET - SIZES[n - 1]! });
      expect(() => lease.ensure(1000, 500)).toThrow(/already released/);

      plan.failOn = new Set();
      const before = plan.calls;
      lease.release();
      expect(attempted(plan, before)).toEqual([n - 1]);
      expect(lease.bytes).toBe(0);
      expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET, cancelledBytes: 0 });
      const afterRetry = plan.calls;
      lease.release();
      expect(plan.calls).toBe(afterRetry);
      p.ledger.assertConsistent();
    }
  );

  it.each([1, 2, 3, 4])(
    'release after cancel: draining reservation %i of 4 throws, the others drain, a retry drains only that one',
    (n) => {
      const plan = newPlan();
      const { p, lease } = fourReservations(plan);
      lease.cancel();
      const before = plan.calls;
      plan.failOn = new Set([before + n]);
      expect(caught(() => lease.release())).toEqual(new Error(`injected#${before + n}`));
      expect(attempted(plan, before)).toEqual([0, 1, 2, 3]);
      expect(plan.log.filter((e) => e.n > before).every((e) => e.kind === 'drain')).toBe(true);
      expect(lease.bytes).toBe(SIZES[n - 1]);
      expect(p.ledger.snapshot()).toMatchObject({ openReservations: 1, cancelledBytes: SIZES[n - 1] });

      plan.failOn = new Set();
      const mid = plan.calls;
      lease.release();
      expect(attempted(plan, mid)).toEqual([n - 1]);
      expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, cancelledBytes: 0, availableBytes: BUDGET });
      expect(lease.bytes).toBe(0);
      p.ledger.assertConsistent();
    }
  );

  it.each([1, 2, 3, 4])(
    'cancel: cancellation %i of 4 throws, the others are cancelled, ensure stays refused, a retry cancels only that one',
    (n) => {
      const plan = newPlan();
      const { p, lease } = fourReservations(plan);
      plan.failOn = new Set([n]);
      expect(caught(() => lease.cancel())).toEqual(new Error(`injected#${n}`));
      expect(plan.log.map((e) => e.idx)).toEqual([0, 1, 2, 3]);
      expect(lease.bytes).toBe(8_400_000);
      expect(p.ledger.snapshot().cancelledBytes).toBe(8_400_000 - SIZES[n - 1]!);
      expect(() => lease.ensure(1400, 500)).toThrow(/cancelled/);

      plan.failOn = new Set();
      const before = plan.calls;
      lease.cancel();
      expect(attempted(plan, before)).toEqual([n - 1]);
      expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 8_400_000, openReservations: 4 });
      lease.release();
      expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, openReservations: 0, availableBytes: BUDGET });
      p.ledger.assertConsistent();
    }
  );

  it('cancel and release report the FIRST of several failures, attempt the rest, and a reservation that fails twice is retried a third time', () => {
    const plan = newPlan();
    const { p, lease } = fourReservations(plan);
    plan.failOn = new Set([2, 4]); // reservations 1 and 3 fail in the first pass
    expect(caught(() => lease.release())).toEqual(new Error('injected#2'));
    expect(lease.bytes).toBe(SIZES[1]! + SIZES[3]!);
    expect(held(p)).toBe(SIZES[1]! + SIZES[3]!);

    plan.failOn = new Set([5]); // pass 2: reservation 1 fails again, reservation 3 settles
    expect(caught(() => lease.release())).toEqual(new Error('injected#5'));
    expect(plan.log.filter((e) => e.n >= 5).map((e) => e.idx)).toEqual([1, 3]);
    expect(lease.bytes).toBe(SIZES[1]);

    plan.failOn = new Set();
    lease.release();
    expect(lease.bytes).toBe(0);
    expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
    const perReservation = plan.log.reduce<number[]>((m, e) => ((m[e.idx] = (m[e.idx] ?? 0) + 1), m), []);
    expect(perReservation).toEqual([1, 3, 1, 2]);
    p.ledger.assertConsistent();
  });

  it('cancel reports the first of two failures and still cancels the reservation after them', () => {
    const plan = newPlan();
    const { p, lease } = fourReservations(plan);
    plan.failOn = new Set([1, 3]);
    expect(caught(() => lease.cancel())).toEqual(new Error('injected#1'));
    expect(plan.log.map((e) => e.idx)).toEqual([0, 1, 2, 3]);
    expect(p.ledger.snapshot().cancelledBytes).toBe(SIZES[1]! + SIZES[3]!);
    plan.failOn = new Set();
    lease.cancel();
    expect(p.ledger.snapshot().cancelledBytes).toBe(8_400_000);
    lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
  });

  it('release directly after a partially failed cancel returns every reservation once: cancelled ones drain, the pending one is failed', () => {
    const plan = newPlan();
    const { p, lease } = fourReservations(plan);
    plan.failOn = new Set([2]);
    expect(caught(() => lease.cancel())).toEqual(new Error('injected#2'));
    plan.failOn = new Set();
    const before = plan.calls;
    lease.release();
    expect(plan.log.filter((e) => e.n > before).map((e) => `${e.kind}${e.idx}`)).toEqual([
      'drain0',
      'fail1',
      'drain2',
      'drain3',
    ]);
    expect(lease.bytes).toBe(0);
    expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, cancelledBytes: 0, availableBytes: BUDGET });
    p.ledger.assertConsistent();
  });

  it.each([undefined, 0, '', null, false])(
    'a thrown %j from a settlement is still reported by release and by cancel',
    (value) => {
      const plan = newPlan({ thrown: () => value });
      const p = policy(BUDGET);
      instrument(p, plan);
      const lease = reserveExportMemory(p, 1000, 500);
      plan.failOn = new Set([1]);
      let reportedCancel = false;
      let seenCancel: unknown = 'nothing';
      try {
        lease.cancel();
      } catch (error) {
        reportedCancel = true;
        seenCancel = error;
      }
      expect(reportedCancel).toBe(true);
      expect(seenCancel).toBe(value);
      plan.failOn = new Set([2]);
      let reportedRelease = false;
      let seenRelease: unknown = 'nothing';
      try {
        lease.release();
      } catch (error) {
        reportedRelease = true;
        seenRelease = error;
      }
      expect(reportedRelease).toBe(true);
      expect(seenRelease).toBe(value);
      expect(lease.bytes).toBe(6_000_000);
      plan.failOn = new Set();
      lease.cancel(); // released already: a no-op
      lease.release();
      expect(lease.bytes).toBe(0);
      expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
    }
  );
});

describe('export lease after release or cancel', () => {
  it('cancel after a partially failed release is a no-op: it cancels nothing, and a retry still releases the leftover', () => {
    const plan = newPlan();
    const { p, lease } = fourReservations(plan);
    plan.failOn = new Set([2]);
    expect(caught(() => lease.release())).toEqual(new Error('injected#2'));
    const calls = plan.calls;
    expect(() => lease.cancel()).not.toThrow();
    expect(plan.calls).toBe(calls);
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, openReservations: 1 });
    expect(plan.reservations[1]!.state).toBe('pending');
    plan.failOn = new Set();
    lease.release();
    expect(plan.log[plan.log.length - 1]).toMatchObject({ idx: 1, kind: 'fail' });
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, openReservations: 0, availableBytes: BUDGET });
  });

  it('cancel, release, then ensure reports the lease as released, not as cancelled', () => {
    const p = policy(20_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.cancel();
    lease.release();
    expect(() => lease.ensure(1000, 500)).toThrow(/already released/);
    expect(() => lease.ensure(1100, 500)).toThrow(/already released/);
  });

  it('after cancel every ensure says cancelled, whatever the size, and never asks the ledger', () => {
    const p = policy(7_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.cancel();
    const ask = vi.spyOn(p.ledger, 'tryReserve');
    for (const [w, h] of [
      [1000, 500],
      [1100, 500],
      [100_000, 500],
      [0, 0],
      [-1, 5],
      [1.5, 2],
      [Number.NaN, 3],
    ] as const) {
      expect(() => lease.ensure(w, h)).toThrow(/cancelled/);
    }
    expect(ask).not.toHaveBeenCalled();
    expect(lease.bytes).toBe(6_000_000);
    expect(p.ledger.snapshot()).toMatchObject({
      availableBytes: 1_000_000,
      openReservations: 1,
      cancelledBytes: 6_000_000,
    });
  });

  it('an equal-size ensure opens no reservation, so a lease never carries a zero-byte record', () => {
    const p = policy(20_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.ensure(1000, 500);
    lease.ensure(900, 400);
    expect(p.ledger.snapshot().openReservations).toBe(1);
    lease.ensure(1200, 500);
    lease.ensure(1200, 500);
    expect(p.ledger.snapshot().openReservations).toBe(2);
    lease.release();
    expect(p.ledger.snapshot().openReservations).toBe(0);
  });

  it('two leases on one ledger: availableBytes is exact at every step of cancel, refused growth, release and regrowth', () => {
    const p = policy(20_000_000);
    const snap = () => {
      const s = p.ledger.snapshot();
      return [s.availableBytes, s.cancelledBytes, s.openReservations];
    };
    const a = reserveExportMemory(p, 1000, 500); // 6M
    const b = reserveExportMemory(p, 1000, 500); // 6M
    expect(snap()).toEqual([8_000_000, 0, 2]);
    a.cancel();
    expect(snap()).toEqual([8_000_000, 6_000_000, 2]);
    b.ensure(1200, 500); // B grows by 1.2M out of free space while A is cancelled
    expect(snap()).toEqual([6_800_000, 6_000_000, 3]);
    expect(() => a.ensure(1200, 500)).toThrow(/cancelled/); // A may not take B's room
    expect(snap()).toEqual([6_800_000, 6_000_000, 3]);
    const refused = caught(() => b.ensure(3000, 500));
    expect(refused).toBeInstanceOf(ExportMemoryRefusal);
    expect(snap()).toEqual([6_800_000, 6_000_000, 3]);
    expect(b.bytes).toBe(7_200_000);
    a.release();
    expect(snap()).toEqual([12_800_000, 0, 2]);
    b.ensure(2000, 500); // 12M: grows by 4.8M into what A gave back
    expect(snap()).toEqual([8_000_000, 0, 3]);
    expect(b.bytes).toBe(12_000_000);
    b.cancel();
    b.release();
    expect(snap()).toEqual([20_000_000, 0, 0]);
    p.ledger.assertConsistent();
  });
});

/** An independent model of the contracts: 1153 (no admission after cancel) and 1155 (bytes == open reservations). */
describe('export lease: seeded differential run against a model', () => {
  const rng = (seed: number) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  type Res = { bytes: number; state: 'pending' | 'cancelled' | 'closed' };
  type Model = { res: Res[]; held: number; cancelled: boolean; released: boolean };
  const isOpen = (r: Res) => r.state !== 'closed';

  it.each(Array.from({ length: 120 }, (_, i) => i + 1))('seed %i', (seed) => {
    const budget = 30_000_000;
    const rand = rng(seed * 7919);
    const plan = newPlan({ mode: rand() < 0.3 ? 'after' : 'before' });
    const p = policy(budget);
    instrument(p, plan);
    const leases: ExportMemoryLease[] = [];
    const models: Model[] = [];
    for (let i = 0; i < 1 + Math.floor(rand() * 3); i += 1) {
      const w = 200 + Math.floor(rand() * 600);
      const h = 100 + Math.floor(rand() * 300);
      try {
        leases.push(reserveExportMemory(p, w, h));
        models.push({
          res: [{ bytes: peak(w, h), state: 'pending' }],
          held: peak(w, h),
          cancelled: false,
          released: false,
        });
      } catch (error) {
        expect(error).toBeInstanceOf(ExportMemoryRefusal);
      }
    }
    const openSum = (m: Model) => m.res.filter(isOpen).reduce((t, r) => t + r.bytes, 0);
    const agree = (where: string) => {
      const all = models.reduce((t, m) => t + openSum(m), 0);
      models.forEach((m, i) => expect(leases[i]!.bytes, `${where}: lease ${i} bytes`).toBe(openSum(m)));
      const s = p.ledger.snapshot();
      expect(s.unmaterializedBytes + s.headroomBytes, `${where}: ledger held`).toBe(all);
      expect(s.availableBytes, `${where}: available`).toBe(budget - all);
      expect(s.openReservations, `${where}: open`).toBe(models.reduce((t, m) => t + m.res.filter(isOpen).length, 0));
      expect(s.cancelledBytes, `${where}: cancelled`).toBe(
        models.reduce((t, m) => t + m.res.filter((r) => r.state === 'cancelled').reduce((a, r) => a + r.bytes, 0), 0)
      );
      p.ledger.assertConsistent();
    };
    agree('init');
    for (let step = 0; step < 40 && leases.length > 0; step += 1) {
      const i = Math.floor(rand() * leases.length);
      const lease = leases[i]!;
      const m = models[i]!;
      plan.failOn = new Set();
      if (rand() < 0.6)
        for (let j = 0; j < 3; j += 1) if (rand() < 0.5) plan.failOn.add(plan.calls + 1 + Math.floor(rand() * 5));
      const pick = rand();
      const where = `step ${step} lease ${i}`;
      if (pick < 0.5) {
        const w = 200 + Math.floor(rand() * 900);
        const h = 100 + Math.floor(rand() * 400);
        const err = caught(() => lease.ensure(w, h));
        if (m.released) expect(String((err as Error).message)).toMatch(/already released/);
        else if (m.cancelled) expect(String((err as Error).message)).toMatch(/cancelled/);
        else if (peak(w, h) > m.held) {
          const need = peak(w, h) - m.held;
          if (need > budget - models.reduce((t, mm) => t + openSum(mm), 0))
            expect(err).toBeInstanceOf(ExportMemoryRefusal);
          else {
            expect((err as Error).message).toBe('did not throw');
            m.res.push({ bytes: need, state: 'pending' });
            m.held += need;
          }
        } else expect((err as Error).message).toBe('did not throw');
      } else {
        const kind = pick < 0.75 ? 'cancel' : 'release';
        if (kind === 'cancel' && !m.released) m.cancelled = true;
        if (kind === 'release') m.released = true;
        const skip = kind === 'cancel' && m.released;
        let first: string | null = null;
        if (!skip) {
          let callNo = plan.calls;
          for (const r of m.res) {
            const acts = kind === 'cancel' ? r.state === 'pending' : r.state !== 'closed';
            if (!acts) continue;
            callNo += 1;
            const fails = plan.failOn.has(callNo);
            if (fails && first === null) first = `injected#${callNo}`;
            if (!fails || plan.mode === 'after') r.state = kind === 'cancel' ? 'cancelled' : 'closed';
          }
        }
        const err = caught(() => lease[kind]());
        if (first === null) expect((err as Error).message).toBe('did not throw');
        else expect((err as Error).message).toBe(first);
      }
      agree(where);
    }
    plan.failOn = new Set();
    for (const lease of leases) lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: budget, openReservations: 0, cancelledBytes: 0 });
    for (const lease of leases) expect(lease.bytes).toBe(0);
  });
});
