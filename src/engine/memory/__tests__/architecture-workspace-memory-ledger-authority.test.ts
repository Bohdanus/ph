import { describe, expect, it } from 'vitest';

import {
  LedgerError,
  Reservation,
  WorkspaceMemoryLedger,
  workspaceMemoryHasAllocation,
  type LedgerErrorCode,
} from '../architecture-workspace-memory-ledger.ts';

// PEWORK-329. The ledger's settlement was three public `@internal` methods: `materializeReservation` checked only that
// the reservation was open, not that it was not cancelled, so a direct call after `cancel()` moved the charge to live
// while the cancelled counters stayed and the reservation still said `cancelled`; `markCancelled` twice counted the
// bytes twice; `releaseReservation` on a pending reservation ended it behind its back. Settlement is now private to the
// ledger and reached only by the reservation's own state machine through a module-private object, so there is no
// ledger property to call, patch or capture. These tests drive the real ledger and re-derive every counter with
// `assertConsistent()` after every step.

const codeOf = (run: () => unknown): LedgerErrorCode | 'no-error' => {
  try {
    run();
    return 'no-error';
  } catch (error) {
    if (error instanceof LedgerError) return error.code;
    throw error;
  }
};

const SETTLEMENT_NAMES = ['materializeReservation', 'releaseReservation', 'markCancelled', 'release'] as const;

describe('there is no direct settlement entry point', () => {
  it('the ledger and its prototype expose none of the old method names, nor any other settlement hook', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    for (const name of SETTLEMENT_NAMES) {
      expect(name in ledger, name).toBe(false);
      expect(Object.getOwnPropertyNames(WorkspaceMemoryLedger.prototype)).not.toContain(name);
    }
    expect(Object.getOwnPropertyNames(WorkspaceMemoryLedger.prototype).sort()).toEqual(
      ['adopt', 'assertConsistent', 'budgetBytes', 'constructor', 'reserve', 'snapshot', 'tryReserve'].sort()
    );
    expect(Object.getOwnPropertySymbols(ledger)).toEqual([]);
    expect(Object.getOwnPropertySymbols(WorkspaceMemoryLedger.prototype)).toEqual([]);
  });

  it('the old call shapes no longer compile', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const reservation = ledger.reserve(10);
    const never = (): void => {
      // @ts-expect-error settlement is private to the ledger now
      ledger.materializeReservation(reservation, 'x');
      // @ts-expect-error likewise for release
      ledger.releaseReservation(reservation);
      // @ts-expect-error likewise for cancel
      ledger.markCancelled(reservation);
      // @ts-expect-error raw identity release removed; use exact capability
      ledger.release('x');
    };
    expect(typeof never).toBe('function');
  });

  it('the reservation fields cannot be rewritten at run time to desynchronise the counters', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(400, 100);
    expect(() => {
      (r as unknown as { finalBytes: number }).finalBytes = 1;
    }).toThrow(TypeError);
    expect(() => {
      (r as unknown as { peakExtraBytes: number }).peakExtraBytes = 1;
    }).toThrow(TypeError);
    expect([r.finalBytes, r.peakExtraBytes]).toEqual([400, 100]);
    r.materialize('z');
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 400, unmaterializedBytes: 0, headroomBytes: 0 });
  });
});

describe('allocation inspection stays outside the ledger instance API', () => {
  it('reads allocation ownership without changing ledger accounting or its public prototype', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const identity = {};
    const before = ledger.snapshot();

    expect(workspaceMemoryHasAllocation(undefined, identity)).toBe(false);
    expect(workspaceMemoryHasAllocation(null, identity)).toBe(false);
    expect(workspaceMemoryHasAllocation(ledger, identity)).toBe(false);
    expect(ledger.snapshot()).toEqual(before);

    const holder = ledger.adopt(identity, 20);
    const adopted = ledger.snapshot();
    expect(workspaceMemoryHasAllocation(ledger, identity)).toBe(true);
    expect(ledger.snapshot()).toEqual(adopted);
    expect(Object.getOwnPropertyNames(WorkspaceMemoryLedger.prototype)).not.toContain('hasAllocation');

    holder.release();
    expect(workspaceMemoryHasAllocation(ledger, identity)).toBe(false);
    ledger.assertConsistent();
  });
});

describe('shadowing the reservation getters cannot desynchronise the counters', () => {
  it('an own property on the instance, and a patched prototype getter, leave every settlement exact', () => {
    // The ledger settles from the sizes it recorded when it granted the reservation, not from the public getters,
    // which an instance can shadow and a prototype can patch (a settlement that read them subtracted 1 from 400).
    const ledger = new WorkspaceMemoryLedger(10_000);
    const r = ledger.reserve(400, 100);
    Object.defineProperty(r, 'finalBytes', { value: 1 });
    Object.defineProperty(r, 'peakExtraBytes', { value: 2 });
    r.materialize('shadowed');
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 400, unmaterializedBytes: 0, headroomBytes: 0 });

    const proto = Object.getOwnPropertyDescriptor(Reservation.prototype, 'finalBytes');
    const protoPeak = Object.getOwnPropertyDescriptor(Reservation.prototype, 'peakExtraBytes');
    try {
      Object.defineProperty(Reservation.prototype, 'finalBytes', { get: () => 3, configurable: true });
      Object.defineProperty(Reservation.prototype, 'peakExtraBytes', { get: () => 4, configurable: true });
      const c = ledger.reserve(50, 20);
      c.cancel();
      expect(ledger.snapshot().cancelledBytes).toBe(70);
      c.drain();
      const f = ledger.reserve(60, 10);
      f.fail();
    } finally {
      Object.defineProperty(Reservation.prototype, 'finalBytes', proto!);
      Object.defineProperty(Reservation.prototype, 'peakExtraBytes', protoPeak!);
    }
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 400,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      cancelledBytes: 0,
      openReservations: 0,
    });
  });
});

describe('patching the ledger cannot capture or replay a settlement', () => {
  /** Replace every method of the ledger and its prototype with a recorder, run `act`, then restore. */
  const spied = (ledger: WorkspaceMemoryLedger, act: () => void): unknown[][] => {
    const calls: unknown[][] = [];
    const targets: object[] = [ledger, WorkspaceMemoryLedger.prototype];
    const restores: Array<() => void> = [];
    for (const target of targets) {
      for (const name of [...SETTLEMENT_NAMES, 'reserve', 'adopt', 'snapshot']) {
        const had = Object.getOwnPropertyDescriptor(target, name);
        Object.defineProperty(target, name, {
          configurable: true,
          writable: true,
          value: (...args: unknown[]) => {
            calls.push([name, ...args]);
          },
        });
        restores.push(() =>
          had ? Object.defineProperty(target, name, had) : delete (target as Record<string, unknown>)[name]
        );
      }
    }
    try {
      act();
    } finally {
      for (const restore of restores.reverse()) restore();
    }
    return calls;
  };

  it('cancelling, materializing, failing and draining never call a patched ledger property', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const a = ledger.reserve(100);
    const b = ledger.reserve(200);
    const c = ledger.reserve(300);
    const calls = spied(ledger, () => {
      a.cancel();
      a.drain();
      b.materialize('b');
      c.fail();
    });
    expect(calls).toEqual([]);
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 200, unmaterializedBytes: 0, cancelledBytes: 0 });
  });

  it('nothing a patched method could have captured can settle a victim reservation afterwards', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const victim = ledger.reserve(400, 100);
    victim.cancel();
    const before = ledger.snapshot();
    const foreign = new Reservation(ledger, 1, 0); // built over the real ledger, never granted by it
    const captured = spied(ledger, () => {
      // A `this` that is not the victim cannot reach the victim: a forged reservation is refused, and rebinding the
      // prototype methods onto it changes nothing about the victim.
      expect(codeOf(() => Reflect.apply(Reservation.prototype.cancel, foreign, []))).toBe('settled');
      expect(codeOf(() => Reflect.apply(Reservation.prototype.fail, foreign, []))).toBe('settled');
      expect(codeOf(() => Reflect.apply(Reservation.prototype.materialize, foreign, ['f']))).toBe('settled');
    }).flat();
    expect(captured).toEqual([]);
    expect(ledger.snapshot()).toEqual(before);
    ledger.assertConsistent();
    expect(victim.state).toBe('cancelled');
  });
});

describe('forged and foreign reservations settle nothing', () => {
  it('a forged Reservation (the public constructor) is refused as before and the counters do not move', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    ledger.reserve(100).materialize('kept');
    const before = ledger.snapshot();
    const forged = new Reservation(ledger, 400, 0);
    expect(codeOf(() => forged.materialize('f'))).toBe('settled');
    expect(codeOf(() => forged.cancel())).toBe('settled');
    expect(codeOf(() => forged.fail())).toBe('settled');
    expect(ledger.snapshot()).toEqual(before);
    ledger.assertConsistent();
  });

  it('a reservation built over something that is not a ledger is refused with a ledger error', () => {
    const orphan = new Reservation({} as unknown as WorkspaceMemoryLedger, 1, 0);
    expect(codeOf(() => orphan.cancel())).toBe('settled');
    expect(codeOf(() => orphan.materialize('x'))).toBe('settled');
    expect(codeOf(() => orphan.fail())).toBe('settled');
  });

  it('a reservation over a primitive, null or undefined is refused with a ledger error, not a TypeError', () => {
    for (const notALedger of [undefined, null, 0, 'x', true, Symbol('s')]) {
      const orphan = new Reservation(notALedger as unknown as WorkspaceMemoryLedger, 1, 0);
      expect(
        codeOf(() => orphan.cancel()),
        String(notALedger)
      ).toBe('settled');
      expect(
        codeOf(() => orphan.materialize('x')),
        String(notALedger)
      ).toBe('settled');
      expect(
        codeOf(() => orphan.fail()),
        String(notALedger)
      ).toBe('settled');
    }
    // A function is an object: `#open in` is simply false for it.
    const fn = new Reservation((() => {}) as unknown as WorkspaceMemoryLedger, 1, 0);
    expect(codeOf(() => fn.cancel())).toBe('settled');
  });

  it('a reservation settles only with the ledger that granted it', () => {
    const a = new WorkspaceMemoryLedger(10_000);
    const b = new WorkspaceMemoryLedger(10_000);
    const theirs = b.reserve(300);
    const mine = a.reserve(100);
    const before = [a.snapshot(), b.snapshot()];
    // `this` rebinding cannot move a reservation to the other ledger.
    expect(() => Reflect.apply(Reservation.prototype.cancel, mine, [])).not.toThrow();
    b.assertConsistent();
    expect(b.snapshot()).toEqual(before[1]);
    expect(a.snapshot().cancelledBytes).toBe(100);
    theirs.materialize('t');
    a.assertConsistent();
    b.assertConsistent();
  });
});

describe('the ordinary lifecycle is unchanged, with the books checked after every step', () => {
  it('reserve -> materialize shares an identity, charged once', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    ledger.adopt('bitmap', 400);
    const r = ledger.reserve(400, 50);
    expect(ledger.snapshot().availableBytes).toBe(10_000 - 400 - 400 - 50);
    r.materialize('bitmap');
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 400,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      liveAllocations: 1,
    });
    expect(r.state).toBe('materialized');
  });

  it('reserve -> fail returns everything at once', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const r = ledger.reserve(400, 100);
    r.fail();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 0, headroomBytes: 0, openReservations: 0 });
    expect(codeOf(() => r.fail())).toBe('settled');
  });

  it('cancel keeps the bytes, is idempotent, and drain releases them exactly once', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const r = ledger.reserve(400, 100);
    r.cancel();
    r.cancel();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 500, unmaterializedBytes: 400, headroomBytes: 100 });
    expect(codeOf(() => r.materialize('late'))).toBe('cancelled');
    ledger.assertConsistent();
    r.drain();
    r.drain();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({
      cancelledBytes: 0,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      openReservations: 0,
    });
    expect(r.state).toBe('drained');
    expect(codeOf(() => r.fail())).toBe('settled');
  });

  it('a cancelled reservation can still be failed, which ends it and clears the cancelled bytes once', () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    const r = ledger.reserve(400, 100);
    r.cancel();
    r.fail();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 0, unmaterializedBytes: 0, headroomBytes: 0 });
  });

  it('two ledgers keep independent authorities: each settles only its own', () => {
    const a = new WorkspaceMemoryLedger(1000);
    const b = new WorkspaceMemoryLedger(1000);
    const ra = a.reserve(100);
    const rb = b.reserve(200);
    ra.materialize('one');
    rb.cancel();
    a.assertConsistent();
    b.assertConsistent();
    expect(a.snapshot().liveBytes).toBe(100);
    expect(b.snapshot().cancelledBytes).toBe(200);
  });
});
