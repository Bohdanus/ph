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
 * `materialize` and returns an opaque `HolderLease`. `lease.release()` gives that one reference back exactly once; a
 * second, repeated or re-entrant call is a no-op. There is no second byte counter, no budget, no policy and no change to
 * the ledger: the ledger stays the only authority for bytes, sharing and cancellation.
 *
 * FAILURE IS A VALUE. A refused acquisition (over budget, invalid size, size mismatch, an unknown reservation state,
 * a cancelled or settled reservation) returns `{ ok: false, code, ... }` and NO lease, and leaves the ledger exactly as
 * the ledger left it. Anything that is not a `LedgerError` is a defect and is rethrown.
 *
 * WHAT IT DOES NOT DO (adapter limits, stated so nobody reads more into it):
 *  - It guards only against a LEASE releasing twice. A raw `ledger.release(identity)` made outside any lease is still
 *    unguarded and can still release another holder's reference; adopting this adapter means routing every holder of an
 *    identity through leases.
 *  - A lease releases ONE reference to an identity, not "its own" bytes: the ledger counts holders per identity, so a
 *    lease cannot tell which co-holder it is. It cannot be transferred or split; ownership moves by acquiring a new lease
 *    and releasing the old one.
 *  - If something else already removed the allocation, `release()` surfaces the ledger's `unknown-identity` error once,
 *    marks the lease released, and is a no-op afterwards: it never retries into someone else's reference.
 *  - A failed `acquireFromReservation` does NOT settle the reservation (the ledger's rules stand): the caller still
 *    owns `fail()` / `drain()`. Cancellation stays governed by the ledger (bytes are kept until `drain`).
 */
import {
  LedgerError,
  type AllocationIdentity,
  type LedgerErrorCode,
  type Reservation,
} from './architecture-workspace-memory-ledger.ts';

/** The two ledger operations a lease needs; the real `WorkspaceMemoryLedger` satisfies it. */
export type HolderLedger = Readonly<{
  adopt(identity: AllocationIdentity, bytes: number): void;
  release(identity: AllocationIdentity): void;
}>;

export type HolderLease = Readonly<{
  identity: AllocationIdentity;
  bytes: number;
  readonly released: boolean;
  /** Give back this lease's one reference. Idempotent and re-entrancy safe; throws only if the ledger no longer knows the identity. */
  release(): void;
}>;

export type AcquireResult =
  | Readonly<{ ok: true; lease: HolderLease }>
  | Readonly<{ ok: false; code: LedgerErrorCode; message: string; needed?: number; available?: number }>;

function makeLease(ledger: HolderLedger, identity: AllocationIdentity, bytes: number): HolderLease {
  let released = false;
  return Object.freeze({
    identity,
    bytes,
    get released() {
      return released;
    },
    release() {
      if (released) return;
      // Marked BEFORE the call: a re-entrant release, or a retry after a throw, can never reach the ledger again.
      released = true;
      ledger.release(identity);
    },
  });
}

function refusal(error: unknown): AcquireResult {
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

/**
 * The decode finished: materialize the reservation under `identity` and hold the one reference that creates. A cancelled
 * reservation, a settled one or a size mismatch is a refusal with no lease; the reservation is left as the ledger leaves it.
 */
export function acquireFromReservation(
  ledger: HolderLedger,
  reservation: Reservation,
  identity: AllocationIdentity
): AcquireResult {
  try {
    reservation.materialize(identity);
  } catch (error) {
    return refusal(error);
  }
  return { ok: true, lease: makeLease(ledger, identity, reservation.finalBytes) };
}
