import v8 from 'node:v8';
import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

import {
  LedgerError,
  WorkspaceMemoryLedger,
  type HolderCapability,
  type LedgerSnapshot,
  type Reservation,
} from '../architecture-workspace-memory-ledger.ts';
import {
  acquireHolder,
  reserveForHolder,
  reserveForHolderWithScratch,
  type HolderLease,
  type HolderLedger,
  ReleaseUncertainError,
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
const holderCapability = (release: () => boolean = () => true): HolderCapability =>
  Object.freeze({ release }) as HolderCapability;
const sharedBitmap = { id: 'bitmap' };

/**
 * A real collection, for the one claim a property listing cannot prove: that a spent lease does not keep the identity
 * (the decoded bitmap) reachable. `gc` is made available to this file through V8 and a fresh context, then run several
 * times across macrotasks, because a `WeakRef` target is kept alive until the end of the job that created or read it.
 */
v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc') as () => void;
const collected = async (ref: WeakRef<object>): Promise<boolean> => {
  for (let round = 0; round < 6 && ref.deref() !== undefined; round += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    collectGarbage();
  }
  return ref.deref() === undefined;
};
/** Build the identity inside its own scope so no local of the test keeps it alive. */
const withIdentity = <T>(build: (identity: object) => T): { ref: WeakRef<object>; result: T } => {
  const identity = { pixels: new Array<number>(64).fill(1) };
  return { ref: new WeakRef(identity), result: build(identity) };
};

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

  it('NEGATIVE CONTROL: a lease that releases by identity undercounts once the identity is re-acquired, so the capability is what the tests depend on', () => {
    // Deliberately reconstruct the obsolete identity-only API in this test
    // using the latest capability. The authoritative ledger cannot do this now.
    const current = new Map<string, HolderCapability>();
    const naiveLease = (ledger: WorkspaceMemoryLedger, identity: string) => {
      current.set(identity, ledger.adopt(identity, 100));
      return { release: () => current.get(identity)?.release() };
    };
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = naiveLease(ledger, 'shared');
    a.release();
    naiveLease(ledger, 'shared');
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
      adopt: () => holderCapability(),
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

describe('what a lease exposes and keeps (PEMSG-1715)', () => {
  it('has no identity: a lease that outlives its release cannot keep the allocation (the decoded bitmap) alive', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, sharedBitmap, 100));
    expect('identity' in a).toBe(false);
    expect(Object.keys(a).sort()).toEqual(['bytes', 'release', 'released', 'state']);
    expect(JSON.stringify(a)).not.toContain('bitmap');
    a.release();
    expect((Object.values(a) as unknown[]).some((value) => value === sharedBitmap)).toBe(false);
  });

  it('a released lease that is still referenced does not keep the identity alive (a real collection, not a property listing)', async () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const { ref, result: held } = withIdentity((identity) => lease(acquireHolder(ledger, identity, 100)));
    expect(counts(ledger).live).toBe(100);
    held.release();
    expect(counts(ledger)).toMatchObject({ live: 0, allocations: 0 });
    expect(await collected(ref)).toBe(true);
    expect(held.released).toBe(true); // the lease is still here and still answers
  });

  it('the same holds for a lease that came through a reservation, and for a release that was refused as unknown', async () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const { ref, result } = withIdentity((identity) => {
      const reserved = reserveForHolder(ledger, 100, 20);
      if (!reserved.ok) throw new Error('expected a reservation');
      return { pending: reserved.pending, lease: lease(reserved.pending.acquire(identity)) };
    });
    result.lease.release();
    expect(await collected(ref)).toBe(true);
    expect(result.pending.state).toBe('materialized');

    // A ledger that no longer knows the capability: the release error is uncertain and the identity is not retained.
    const forgetful: HolderLedger = {
      adopt: () =>
        holderCapability(() => {
          throw new LedgerError('unknown-identity', 'no live allocation has that identity');
        }),
    };
    const second = withIdentity((identity) => lease(acquireHolder(forgetful, identity, 10)));
    expect(() => second.result.release()).toThrow(LedgerError);
    expect(second.result.state).toBe('uncertain');
    expect(await collected(second.ref)).toBe(true);
  });

  it('control: while a lease is ACTIVE the identity is still reachable, so the probes above can tell held from collected', async () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const { ref, result: held } = withIdentity((identity) => lease(acquireHolder(ledger, identity, 100)));
    expect(await collected(ref)).toBe(false);
    held.release();
    expect(await collected(ref)).toBe(true);
  });

  it('bytes is the size the holder passed, on both ways in', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    expect(lease(acquireHolder(ledger, 'adopted', 137)).bytes).toBe(137);
    const reserved = reserveForHolder(ledger, 211, 5);
    if (!reserved.ok) throw new Error('expected a reservation');
    const acquired = reserved.pending.acquire('reserved');
    if (!acquired.ok) throw new Error('expected a lease');
    expect(acquired.lease.bytes).toBe(211);
  });

  it('the pending reservation shows its final and peak bytes, and an omitted peak is 0, not a hidden extra', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const reserved = reserveForHolder(ledger, 100); // fits only if the default peak is 0
    if (!reserved.ok) throw new Error(`expected a reservation, got ${reserved.code}`);
    expect(reserved.pending.finalBytes).toBe(100);
    expect(reserved.pending.peakExtraBytes).toBe(0);
    expect(counts(ledger)).toMatchObject({ unmaterialized: 100, headroom: 0, available: 0 });
    const peaked = reserveForHolder(new WorkspaceMemoryLedger(1000), 100, 40);
    if (!peaked.ok) throw new Error('expected a reservation');
    expect(peaked.pending.finalBytes).toBe(100);
    expect(peaked.pending.peakExtraBytes).toBe(40);
  });
});

describe('a scratch reservation that throws rolls back the first grant (PEWORK-1415)', () => {
  /** The real ledger, whose second `tryReserve` throws; the first grant's `fail` is counted and may throw after it. */
  const faulty = (boom: Error, cleanupError?: Error) => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const fails: number[] = [];
    let calls = 0;
    const reserving: ReservingLedger = {
      adopt: (identity, bytes) => ledger.adopt(identity, bytes),
      tryReserve(finalBytes, peakExtraBytes) {
        calls += 1;
        if (calls === 2) throw boom;
        const granted = ledger.tryReserve(finalBytes, peakExtraBytes);
        if (!granted.ok) return granted;
        const real = granted.reservation;
        return {
          ok: true,
          reservation: {
            get state() {
              return real.state;
            },
            finalBytes: real.finalBytes,
            peakExtraBytes: real.peakExtraBytes,
            materialize: (identity: object) => real.materialize(identity),
            cancel: () => real.cancel(),
            drain: () => real.drain(),
            fail() {
              fails.push(real.finalBytes);
              real.fail();
              if (cleanupError) throw cleanupError;
            },
          } as unknown as Reservation,
        };
      },
    };
    return { ledger, reserving, fails };
  };

  const thrownBy = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error('expected a throw');
  };

  it('fails the first grant once and rethrows the original error', () => {
    const boom = new Error('scratch reservation defect');
    const { ledger, reserving, fails } = faulty(boom);
    expect(thrownBy(() => reserveForHolderWithScratch(reserving, 100, 50, 40))).toBe(boom);
    expect(fails).toEqual([100]);
    expect(counts(ledger)).toEqual(ZERO);
    ledger.assertConsistent();
  });

  it('keeps the original error when the rollback itself throws', () => {
    const boom = new Error('scratch reservation defect');
    const { ledger, reserving, fails } = faulty(boom, new Error('cleanup defect'));
    expect(thrownBy(() => reserveForHolderWithScratch(reserving, 100, 50))).toBe(boom);
    expect(fails).toEqual([100]);
    expect(counts(ledger)).toEqual(ZERO);
  });
});

describe('release semantics', () => {
  it('calls the underlying release exactly once however often the lease is released', () => {
    const calls: HolderCapability[] = [];
    const capability: HolderCapability = holderCapability(() => (calls.push(capability), true));
    const spy: HolderLedger = { adopt: () => capability };
    const a = lease(acquireHolder(spy, 'id', 1));
    for (let i = 0; i < 5; i += 1) a.release();
    expect(calls).toEqual([capability]);
  });

  it('a re-entrant release from inside the underlying release does not release again', () => {
    const calls: string[] = [];
    const ref: { held?: HolderLease } = {};
    const reentrant: HolderLedger = {
      adopt: () =>
        holderCapability(() => {
          calls.push('release');
          ref.held?.release();
          return true;
        }),
    };
    ref.held = lease(acquireHolder(reentrant, 'id', 1));
    ref.held.release();
    expect(calls).toEqual(['release']);
  });

  describe('a release whose effect is unknown is never retried (PEMSG-1523, PEMSG-1465 HOLDER-RELEASE-UNKNOWN)', () => {
    /** A ledger that DOES give the reference back and THEN throws a plain Error: the worst case for a retry. */
    const throwsAfterEffect = (real: WorkspaceMemoryLedger, calls: unknown[] = []): HolderLedger => ({
      adopt: (identity, bytes) => {
        const delegated = real.adopt(identity, bytes);
        return holderCapability(() => {
          calls.push(delegated);
          delegated.release();
          throw new Error('after the effect');
        });
      },
    });

    it('A and B share 100: A releases, the ledger decrements and throws; the retry does not decrement again, B keeps its bytes', () => {
      const real = new WorkspaceMemoryLedger(1000);
      const calls: unknown[] = [];
      const faulty = throwsAfterEffect(real, calls);
      const a = lease(acquireHolder(faulty, sharedBitmap, 100));
      const b = lease(acquireHolder(real, sharedBitmap, 100));
      expect(() => a.release()).toThrowError('after the effect');
      expect(a.state).toBe('uncertain');
      expect(a.released).toBe(false); // not claimed freed
      expect(counts(real).live).toBe(100); // the ledger did drop A's reference: B holds the 100 bytes
      expect(() => a.release()).toThrow(ReleaseUncertainError); // the retry
      expect(() => a.release()).toThrow(ReleaseUncertainError); // and again
      expect(calls).toHaveLength(1); // the ledger was asked exactly once
      expect(counts(real)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 }); // B was not touched
      b.release();
      expect(counts(real)).toEqual(ZERO);
    });

    it('a throw BEFORE the effect leaves the reference counted (a possible leak, never a lie), and is not retried either', () => {
      const real = new WorkspaceMemoryLedger(1000);
      const calls: unknown[] = [];
      const beforeEffect: HolderLedger = {
        adopt: (identity, bytes) => {
          const delegated = real.adopt(identity, bytes);
          return holderCapability(() => {
            calls.push(delegated);
            throw new TypeError('before the effect');
          });
        },
      };
      const a = lease(acquireHolder(beforeEffect, 'x', 100));
      expect(() => a.release()).toThrow(TypeError);
      expect(a.state).toBe('uncertain');
      expect(() => a.release()).toThrow(ReleaseUncertainError);
      expect(calls).toHaveLength(1);
      expect(counts(real)).toEqual({ ...ZERO, live: 100, available: 900, allocations: 1 }); // still counted as held
    });

    it('the error says what is not known, carries the first failure as its cause and the bytes still at stake', () => {
      const first = new Error('boom');
      const a = lease(
        acquireHolder(
          {
            adopt: () =>
              holderCapability(() => {
                throw first;
              }),
          },
          'x',
          42
        )
      );
      expect(() => a.release()).toThrow(first);
      let thrown: unknown;
      try {
        a.release();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ReleaseUncertainError);
      expect(thrown).toBeInstanceOf(Error);
      const uncertain = thrown as ReleaseUncertainError;
      expect(uncertain.name).toBe('ReleaseUncertainError');
      expect(uncertain.bytes).toBe(42);
      expect(uncertain.cause).toBe(first);
      expect(uncertain.message).toMatch(/42-byte/);
      expect(uncertain.message).toMatch(/not retried/);
    });

    it('anything that is not a LedgerError is uncertain, including a thrown string or undefined', () => {
      for (const thrown of ['text', undefined, 7, null]) {
        const a = lease(
          acquireHolder(
            {
              adopt: () =>
                holderCapability(() => {
                  throw thrown;
                }),
            },
            'x',
            1
          )
        );
        let first: unknown = 'not thrown';
        try {
          a.release();
        } catch (error) {
          first = error;
        }
        expect(first).toBe(thrown);
        expect(a.state).toBe('uncertain');
        expect(() => a.release()).toThrow(ReleaseUncertainError);
      }
    });

    it('a typed ledger error is still an unknown effect and is never retried', () => {
      let calls = 0;
      const structurallyTyped: HolderLedger = {
        adopt: () =>
          holderCapability(() => {
            calls += 1;
            throw new LedgerError('size-mismatch', 'a structural ledger can throw after or before its effect');
          }),
      };
      const a = lease(acquireHolder(structurallyTyped, 'x', 10));
      expect(() => a.release()).toThrow(LedgerError);
      expect(a.state).toBe('uncertain');
      expect(() => a.release()).toThrow(ReleaseUncertainError);
      expect(calls).toBe(1);
    });
  });

  it('failure and re-entry before or after the effect: the ledger always equals an independent set of holders', () => {
    const FAULTS = ['none', 'throw-before', 'throw-after', 'reenter-before', 'reenter-after'] as const;
    for (const faultA of FAULTS) {
      for (const faultB of FAULTS) {
        const label = `A ${faultA}, B ${faultB}`;
        const real = new WorkspaceMemoryLedger(100);
        const charged = new Set<string>(); // who still has a reference, kept by the test and never read from the ledger
        const check = (at: string) => {
          real.assertConsistent();
          expect(real.snapshot().liveBytes, `${label}: ${at}`).toBe(charged.size > 0 ? 60 : 0);
        };
        const hold = (name: string, fault: (typeof FAULTS)[number]): HolderLease => {
          const ref: { self?: HolderLease } = {};
          const ledger: HolderLedger = {
            adopt: (identity, bytes) => {
              const inner = real.adopt(identity, bytes);
              charged.add(name);
              return holderCapability(() => {
                if (fault === 'throw-before') throw new Error('before');
                if (fault === 'reenter-before') ref.self?.release();
                check(`${name} before the effect`);
                const took = inner.release();
                charged.delete(name);
                check(`${name} after the effect`);
                if (fault === 'throw-after') throw new Error('after');
                if (fault === 'reenter-after') ref.self?.release();
                return took;
              });
            },
          };
          ref.self = lease(acquireHolder(ledger, 'X', 60));
          return ref.self;
        };
        const releaseTwice = (held: HolderLease, fault: string) => {
          const throws = fault.startsWith('throw');
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (throws) expect(() => held.release(), label).toThrow();
            else held.release();
            check(`attempt ${attempt}`);
          }
          expect(held.state, label).toBe(throws ? 'uncertain' : 'released');
        };

        const a = hold('A', faultA);
        const b = hold('B', faultB);
        releaseTwice(a, faultA);
        const c = hold('C', 'none'); // the same identity again, while A is spent
        releaseTwice(a, faultA);
        releaseTwice(b, faultB);
        releaseTwice(c, 'none');
        expect(charged.size, label).toBe([faultA, faultB].filter((f) => f === 'throw-before').length);
      }
    }
  });

  it('state walks active -> releasing (inside the ledger call) -> released, and released reads true from the call on', () => {
    const seen: Array<[string, boolean]> = [];
    const ref: { held?: HolderLease } = {};
    const ledger: HolderLedger = {
      adopt: () => holderCapability(() => (seen.push([ref.held!.state, ref.held!.released]), true)),
    };
    ref.held = lease(acquireHolder(ledger, 'id', 5));
    expect([ref.held.state, ref.held.released]).toEqual(['active', false]);
    ref.held.release();
    expect(seen).toEqual([['releasing', true]]);
    expect([ref.held.state, ref.held.released]).toEqual(['released', true]);
  });

  it('the sole lease cannot be spent through an allocation identity', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'x', 10));
    expect(Reflect.get(ledger, 'release')).toBeUndefined();
    expect(counts(ledger).live).toBe(10);
    expect(a.released).toBe(false);
    expect(() => a.release()).not.toThrow();
    expect(a.released).toBe(true);
    expect(() => a.release()).not.toThrow();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('a stale lease cannot free a later holder after exact release and same-identity reacquisition', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const stale = lease(acquireHolder(ledger, 'x', 100));
    stale.release();
    const fresh = lease(acquireHolder(ledger, 'x', 100));
    stale.release();
    expect(counts(ledger).live).toBe(100);
    expect(fresh.released).toBe(false);
    fresh.release();
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('the capability does not call a patched public identity-release method', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const held = lease(acquireHolder(ledger, 'x', 10));
    let intercepted = 0;
    Object.defineProperty(ledger, 'release', {
      value: () => {
        intercepted += 1;
      },
    });
    held.release();
    expect(intercepted).toBe(0);
    expect(counts(ledger)).toEqual(ZERO);
  });

  it('is frozen: the lease cannot be mutated or rebound to another identity', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = lease(acquireHolder(ledger, 'a', 10));
    const b = lease(acquireHolder(ledger, 'b', 20));
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => {
      (a as { bytes: unknown }).bytes = 99;
    }).toThrow(TypeError);
    expect(a.bytes).toBe(10);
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
