/**
 * PEWORK-307: a holder-specific release capability over the PEWORK-274 workspace memory ledger.
 *
 * THE GAP. Identity-based `release(identity)` could not tie a release to the acquisition that earned it. After a raw
 * release and re-acquisition of the same identity, a stale lease could decrement the new holder's reference. The ledger
 * now issues one opaque capability per acquisition and accepts that exact capability on release.
 *
 * WHAT THIS IS. A narrow adapter. Acquiring a holder takes exactly one reference through the ledger's own `adopt` or
 * `materialize` and returns a small frozen `HolderLease` handle: its `bytes`, `released` and `state`, and `release()`. It
 * neither keeps nor exposes the identity (which for the ledger is typically the decoded bitmap), so a lease that outlives
 * its release cannot keep that object alive. `lease.release()` gives that one reference back exactly once; a second,
 * repeated or re-entrant call is a no-op. There is no second byte counter, no budget, no policy and no change to the
 * ledger: the ledger stays the only authority for bytes, sharing and cancellation.
 *
 * TWO WAYS IN.
 *  - `acquireHolder(ledger, identity, bytes)`: an allocation that already exists (the ledger's `adopt`).
 *  - `reserveForHolder(ledger, finalBytes, peakExtraBytes)`: a decode that has not finished. The adapter reserves through
 *    the ledger and keeps the reservation PAIRED with that same ledger, so a lease can never be bound to a different
 *    ledger than the one that holds the reference (a bare `Reservation` has no public ledger, so accepting one beside a
 *    separate `ledger` argument could not be checked). Its `fail` / `cancel` / `drain` / `state` are the ledger's own and
 *    its `acquire(identity)` is `materialize`. `peakExtraBytes` comes back at `acquire`, so it is only for scratch the
 *    decoder has provably dropped by then.
 *  - `reserveForHolderWithScratch(...)` (PEWORK-1415): the same, plus scratch that may outlive the adoption (the source
 *    Blob, decoder or transfer buffers). It is a second reservation, and only its producer's `drained()` returns it.
 *
 * FAILURE IS A VALUE. A refused acquisition (over budget, invalid size, size mismatch, a cancelled or settled
 * reservation) returns `{ ok: false, code, ... }` and NO lease, and leaves the ledger exactly as the ledger left it. A
 * refused `acquire` does not settle the reservation: the caller still owns `fail()` / `drain()`. Anything that is not a
 * `LedgerError` is a defect and is rethrown.
 *
 * WHAT IT DOES NOT DO (adapter limits, stated so nobody reads more into it):
 *  - It does not stop a direct `ledger.release(identity)` from ending the ONLY holder of an identity, a lease included
 *    (with several holders the ledger refuses it as `ambiguous-release`). The lease stays safe when that happens: its
 *    capability is retired, and cannot release a later acquisition of the same identity.
 *  - A lease cannot be transferred or split; ownership moves by acquiring a new lease and releasing the old one.
 *  - If the ledger no longer knows the capability, it returns false and the lease becomes released. If the capability
 *    throws, WHAT IT DID IS UNKNOWN: it may have given the
 *    reference back before it threw. The lease then becomes `uncertain`: the first call rethrows that defect, every later
 *    call throws `ReleaseUncertainError`, and the capability is never called again, because a second release after
 *    an unknown effect could give back ANOTHER holder's reference. The hold is reported, not claimed freed; until the
 *    caller reconciles it against the ledger's own snapshot it may be a leak, and a leak is the safer error.
 */
import {
  LedgerError,
  checkedBytes,
  type AllocationIdentity,
  type LedgerErrorCode,
  type HolderCapability,
  type Reservation,
  type TryReserveResult,
} from './architecture-workspace-memory-ledger.ts';

/** The ledger operation needed to acquire a holder; the returned token owns its exact release. */
export type HolderLedger = Readonly<{
  adopt(identity: AllocationIdentity, bytes: number): HolderCapability;
}>;

/** A ledger that can also grant reservations. */
export type ReservingLedger = HolderLedger &
  Readonly<{ tryReserve(finalBytes: number, peakExtraBytes?: number): TryReserveResult }>;

/**
 * `active` holds one reference; `releasing` is inside the capability call; `released` gave it back (or the capability
 * was already stale); `uncertain` means the capability threw without saying whether it took effect.
 */
export type HolderState = 'active' | 'releasing' | 'released' | 'uncertain';

/** A release whose effect on the ledger is unknown, and which will therefore never be retried. */
export class ReleaseUncertainError extends Error {
  /** The bytes this lease stood for: what may still be counted as held. */
  readonly bytes: number;
  constructor(bytes: number, options?: { cause?: unknown }) {
    super(
      `the release capability for a ${bytes}-byte holder threw before it said whether it took effect; it was not retried, ` +
        'and the hold is reported, not claimed freed',
      options
    );
    this.name = 'ReleaseUncertainError';
    this.bytes = bytes;
  }
}

export type HolderLease = Readonly<{
  bytes: number;
  /** True once `release` was called and the capability did not leave the outcome unknown (also while the call is in progress). */
  readonly released: boolean;
  readonly state: HolderState;
  /**
   * Give back this lease's one reference. Idempotent and re-entrancy safe. A stale token returns false; any throw makes
   * the lease `uncertain` (that throw once, then `ReleaseUncertainError`).
   */
  release(): void;
}>;

export type Refusal = Readonly<{
  ok: false;
  code: LedgerErrorCode;
  message: string;
  needed?: number;
  available?: number;
}>;
export type AcquireResult = Readonly<{ ok: true; lease: HolderLease }> | Refusal;

function makeLease(capability: HolderCapability, bytes: number): HolderLease {
  let state: HolderState = 'active';
  // The token carries no allocation identity, and is dropped as soon as the lease is spent.
  let held: HolderCapability | undefined = capability;
  let failure: unknown;
  return Object.freeze({
    bytes,
    get released() {
      return state === 'releasing' || state === 'released';
    },
    get state() {
      return state;
    },
    release() {
      if (state === 'uncertain') throw new ReleaseUncertainError(bytes, { cause: failure });
      if (state !== 'active') return;
      // Marked BEFORE the call: a re-entrant release can never reach the ledger a second time.
      state = 'releasing';
      const target = held as HolderCapability;
      held = undefined;
      try {
        target.release();
      } catch (error) {
        // Even a typed error can be thrown before or after the token changes the ledger. Treat every throw as uncertain:
        // retrying could release another reference if the first call took effect.
        state = 'uncertain';
        failure = error;
        throw error;
      }
      state = 'released';
    },
  });
}

function refusal(error: unknown): Refusal {
  if (!(error instanceof LedgerError)) throw error;
  return {
    ok: false,
    code: error.code,
    message: error.message,
    ...(error.needed !== undefined ? { needed: error.needed } : {}),
    ...(error.available !== undefined ? { available: error.available } : {}),
  };
}

/** Bring an allocation that already exists under the ledger (or share a known identity) and hold exactly one reference. */
export function acquireHolder(ledger: HolderLedger, identity: AllocationIdentity, bytes: number): AcquireResult {
  try {
    const capability = ledger.adopt(identity, bytes);
    if (!capability || typeof capability.release !== 'function') {
      throw new TypeError('the ledger did not return a holder release capability');
    }
    return { ok: true, lease: makeLease(capability, bytes) };
  } catch (error) {
    return refusal(error);
  }
}

/** A granted reservation paired with the ledger that granted it. */
export type PendingHolder = Readonly<{
  /** The ledger's own reservation state, for inspection only. */
  readonly state: Reservation['state'];
  readonly finalBytes: number;
  readonly peakExtraBytes: number;
  /**
   * The decode finished: materialize under `identity` and hold the one reference that creates. A cancelled reservation,
   * a settled one or a size mismatch is a refusal with no lease, and the reservation is left as the ledger leaves it.
   */
  acquire(identity: AllocationIdentity): AcquireResult;
  fail(): void;
  cancel(): void;
  drain(): void;
}>;

/** Reserve through the ledger and keep the reservation paired with it. A refusal is the ledger's own, as a value. */
export function reserveForHolder(
  ledger: ReservingLedger,
  finalBytes: number,
  peakExtraBytes = 0
): Readonly<{ ok: true; pending: PendingHolder }> | Refusal {
  const granted = ledger.tryReserve(finalBytes, peakExtraBytes);
  if (!granted.ok) {
    const { ok, ...rest } = granted;
    void ok;
    return { ok: false, ...rest };
  }
  const reservation = granted.reservation;
  const pending: PendingHolder = Object.freeze({
    get state() {
      return reservation.state;
    },
    finalBytes: reservation.finalBytes,
    peakExtraBytes: reservation.peakExtraBytes,
    acquire(identity: AllocationIdentity): AcquireResult {
      try {
        const capability = reservation.materialize(identity);
        return { ok: true, lease: makeLease(capability, reservation.finalBytes) };
      } catch (error) {
        return refusal(error);
      }
    },
    fail: () => reservation.fail(),
    cancel: () => reservation.cancel(),
    drain: () => reservation.drain(),
  });
  return { ok: true, pending };
}

/** Scratch a producer still holds. Settling the open itself (adopt, cancel, fail, close) never returns these bytes. */
export type ScratchHold = Readonly<{
  bytes: number;
  /** True while the bytes are still charged. */
  readonly held: boolean;
  /**
   * For the producer alone, once its buffers are really gone: a resolved decode promise or a closed photo is not proof.
   * Idempotent. If the settlement throws, the bytes stay charged and the call can be repeated: the reservation ends once.
   */
  drained(): void;
}>;

/**
 * Reserve the retained bytes and the producer's scratch in one synchronous step, or neither. A refusal reports the need
 * of both together and leaves the ledger as it was.
 */
export function reserveForHolderWithScratch(
  ledger: ReservingLedger,
  finalBytes: number,
  scratchBytes: number,
  peakExtraBytes = 0
): Readonly<{ ok: true; pending: PendingHolder; scratch: ScratchHold }> | Refusal {
  try {
    checkedBytes(scratchBytes, 'scratchBytes');
  } catch (error) {
    return refusal(error);
  }
  const final = reserveForHolder(ledger, finalBytes, peakExtraBytes);
  if (!final.ok) {
    if (final.code !== 'over-budget') return final;
    return overBudget(finalBytes + peakExtraBytes + scratchBytes, final.available ?? 0);
  }
  let granted: TryReserveResult;
  try {
    granted = ledger.tryReserve(0, scratchBytes);
  } catch (error) {
    // Only the first grant is known to exist. Give it back; a failed rollback must not replace the original error.
    try {
      final.pending.fail();
    } catch {
      /* the reservation error below is the one to report */
    }
    throw error;
  }
  if (!granted.ok) {
    final.pending.fail();
    const { ok, ...rest } = granted;
    void ok;
    if (rest.code !== 'over-budget') return { ok: false, ...rest };
    const own = finalBytes + peakExtraBytes;
    return overBudget(own + scratchBytes, own + (rest.available ?? 0));
  }
  const reservation = granted.reservation;
  const scratch: ScratchHold = Object.freeze({
    bytes: scratchBytes,
    get held() {
      return reservation.state === 'pending';
    },
    drained() {
      if (reservation.state === 'pending') reservation.fail();
    },
  });
  return { ok: true, pending: final.pending, scratch };
}

const overBudget = (needed: number, available: number): Refusal => ({
  ok: false,
  code: 'over-budget',
  message: `needs ${needed} bytes, ${available} available`,
  needed,
  available,
});
