/**
 * PEWORK-307: a holder-specific release capability over the PEWORK-274 workspace memory ledger.
 *
 * THE GAP. `WorkspaceMemoryLedger.adopt(identity, bytes)` and `Reservation.materialize(identity)` each add one holder to
 * a SHARED identity, and `release(identity)` removes one holder, but nothing ties a release to the holder that earned it.
 * A consumer that releases twice while another holder is live therefore takes the OTHER holder's reference, and the
 * ledger undercounts retained memory (the bytes are freed while a bitmap still exists). The ledger is not integrated
 * yet, so this is an API-level gap, not a demonstrated user-facing defect.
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
 *    its `acquire(identity)` is `materialize`.
 *
 * FAILURE IS A VALUE. A refused acquisition (over budget, invalid size, size mismatch, a cancelled or settled
 * reservation) returns `{ ok: false, code, ... }` and NO lease, and leaves the ledger exactly as the ledger left it. A
 * refused `acquire` does not settle the reservation: the caller still owns `fail()` / `drain()`. Anything that is not a
 * `LedgerError` is a defect and is rethrown.
 *
 * WHAT IT DOES NOT DO (adapter limits, stated so nobody reads more into it):
 *  - It guards only against a LEASE releasing twice. A raw `ledger.release(identity)` made outside any lease is still
 *    unguarded and can still release another holder's reference; adopting this adapter means routing every holder of an
 *    identity through leases.
 *  - A lease releases ONE reference to an identity, not "its own" bytes: the ledger counts holders per identity and has
 *    no per-holder token. So if some raw release removes the allocation and ANOTHER holder then re-acquires the same
 *    identity, a stale lease's `release()` frees that new holder's reference. That is only possible after a raw release
 *    bypassed the leases (pinned by a test as a known limit; closing it needs a generation token in the ledger).
 *  - A lease cannot be transferred or split; ownership moves by acquiring a new lease and releasing the old one.
 *  - If the ledger no longer knows the identity, `release()` surfaces the ledger's `unknown-identity` error once and is a
 *    no-op afterwards. If the ledger's release throws anything else, WHAT IT DID IS UNKNOWN: the ledger may have given the
 *    reference back before it threw. The lease then becomes `uncertain`: the first call rethrows that defect, every later
 *    call throws `ReleaseUncertainError`, and the ledger is never asked again, because a second `release(identity)` after
 *    an unknown effect could give back ANOTHER holder's reference. The hold is reported, not claimed freed; until the
 *    caller reconciles it against the ledger's own snapshot it may be a leak, and a leak is the safer error.
 */
import {
  LedgerError,
  type AllocationIdentity,
  type LedgerErrorCode,
  type Reservation,
  type TryReserveResult,
} from './architecture-workspace-memory-ledger.ts';

/** The two ledger operations a lease needs; the real `WorkspaceMemoryLedger` satisfies it. */
export type HolderLedger = Readonly<{
  adopt(identity: AllocationIdentity, bytes: number): void;
  release(identity: AllocationIdentity): void;
}>;

/** A ledger that can also grant reservations. */
export type ReservingLedger = HolderLedger &
  Readonly<{ tryReserve(finalBytes: number, peakExtraBytes?: number): TryReserveResult }>;

/**
 * `active` holds one reference; `releasing` is inside the ledger call; `released` gave it back (or the ledger said it no
 * longer knew the identity); `uncertain` means the ledger call threw something that does not say whether it took effect.
 */
export type HolderState = 'active' | 'releasing' | 'released' | 'uncertain';

/** A release whose effect on the ledger is unknown, and which will therefore never be retried. */
export class ReleaseUncertainError extends Error {
  /** The bytes this lease stood for: what may still be counted as held. */
  readonly bytes: number;
  constructor(bytes: number, options?: { cause?: unknown }) {
    super(
      `the ledger release of a ${bytes}-byte holder threw before it said whether it took effect; it was not retried, ` +
        'and the hold is reported, not claimed freed',
      options
    );
    this.name = 'ReleaseUncertainError';
    this.bytes = bytes;
  }
}

export type HolderLease = Readonly<{
  bytes: number;
  /** True once `release` was called and the ledger did not leave the outcome unknown (also while the call is in progress). */
  readonly released: boolean;
  readonly state: HolderState;
  /**
   * Give back this lease's one reference. Idempotent and re-entrancy safe. A ledger `unknown-identity` error surfaces once;
   * any other throw from the ledger makes the lease `uncertain` (that throw once, then `ReleaseUncertainError`).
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

function makeLease(ledger: HolderLedger, identity: AllocationIdentity, bytes: number): HolderLease {
  let state: HolderState = 'active';
  // Dropped as soon as the lease is spent, whatever the outcome: nothing may ask the ledger again, so nothing needs it.
  let held: AllocationIdentity | undefined = identity;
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
      const target = held as AllocationIdentity;
      held = undefined;
      try {
        ledger.release(target);
      } catch (error) {
        if (error instanceof LedgerError) {
          // Raised before the ledger changes anything (unknown identity): nothing was taken and nothing can be retried.
          state = 'released';
        } else {
          // Anything else says nothing about whether the reference was given back. Never ask again: a second release of
          // this identity could give back another holder's reference. Report the hold; do not guess a compensation.
          state = 'uncertain';
          failure = error;
        }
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
    ledger.adopt(identity, bytes);
  } catch (error) {
    return refusal(error);
  }
  return { ok: true, lease: makeLease(ledger, identity, bytes) };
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
        reservation.materialize(identity);
      } catch (error) {
        return refusal(error);
      }
      return { ok: true, lease: makeLease(ledger, identity, reservation.finalBytes) };
    },
    fail: () => reservation.fail(),
    cancel: () => reservation.cancel(),
    drain: () => reservation.drain(),
  });
  return { ok: true, pending };
}
