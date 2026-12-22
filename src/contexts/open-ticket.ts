/**
 * PEWORK-628 S3: the charge of one document open. A ticket wraps a reserved decode (a `PendingHolder`) and ties the
 * retained charge to the document: a decoded bitmap is charged when it is adopted and given back when the document is
 * disposed, not when the decode settles. The ledger stays the only authority for bytes.
 *
 * No call here throws a ledger settlement error: a call that no longer applies (the ticket already left `pending`) is a
 * no-op, or for `adopt` a typed refusal without side effects.
 */
import type { LedgerErrorCode } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { HolderLease, PendingHolder } from '../engine/memory/workspace-holder-lease.ts';
import type { AssetRegistry } from './asset-registry.ts';

/** `released` means the adopted charge was already given back (the document was disposed before or at adoption). */
export type OpenTicketState = 'pending' | 'adopted' | 'released' | 'failed' | 'cancelled' | 'drained';

export type OpenTicketRefusal = Readonly<{
  ok: false;
  code: LedgerErrorCode;
  message: string;
  needed?: number;
  available?: number;
}>;

/** Success carries no lease: the registry owns the release, which runs when the document is disposed. */
export type OpenTicketAdoptResult = Readonly<{ ok: true }> | OpenTicketRefusal;

export type OpenTicket = Readonly<{
  readonly state: OpenTicketState;
  /**
   * Charge the decoded bitmap and bind its release to the document. A refusal leaves the bitmap uncharged and, unless
   * the ticket was already settled or cancelled, returns the reservation. `expectedGeneration` is the document's
   * `getDocumentGeneration` as the caller saw it once the document was live; if the document was disposed (or disposed
   * and reopened) since, the charge is released immediately and `ok` is still returned with `state` reading `released`.
   */
  adopt(
    documentId: string,
    identity: ImageBitmap,
    width: number,
    height: number,
    expectedGeneration?: number
  ): OpenTicketAdoptResult;
  /** The decode failed: everything is returned at once. No-op once adopted, failed or drained. */
  fail(): void;
  /** Stop wanting the result; the bytes stay charged until `decodeSettled`. No-op once the ticket left `pending`. */
  cancel(): void;
  /** The producer stopped: a cancelled ticket now returns its bytes; otherwise nothing happens. */
  decodeSettled(): void;
}>;

export function createOpenTicket(
  pending: PendingHolder,
  registry: Pick<AssetRegistry, 'attachDocumentRelease'>
): OpenTicket {
  let lease: HolderLease | undefined;

  function refuse(code: LedgerErrorCode, message: string): OpenTicketRefusal {
    return { ok: false, code, message };
  }

  function adopt(
    documentId: string,
    identity: ImageBitmap,
    width: number,
    height: number,
    expectedGeneration?: number
  ): OpenTicketAdoptResult {
    const current = pending.state;
    if (current === 'cancelled' || current === 'drained') {
      return refuse('cancelled', 'the open was cancelled; the decoded bitmap is not charged');
    }
    if (current !== 'pending') return refuse('settled', `the open is already ${current}`);
    const decodedBytes = identity.width * identity.height * 4;
    if (
      !Number.isSafeInteger(identity.width) ||
      identity.width <= 0 ||
      !Number.isSafeInteger(identity.height) ||
      identity.height <= 0 ||
      !Number.isSafeInteger(decodedBytes) ||
      decodedBytes !== pending.finalBytes ||
      width !== identity.width ||
      height !== identity.height
    ) {
      pending.fail();
      return {
        ...refuse(
          'size-mismatch',
          `the decoded bitmap is ${decodedBytes} bytes, the reservation was for ${pending.finalBytes}`
        ),
        needed: decodedBytes,
        available: pending.finalBytes,
      };
    }
    const acquired = pending.acquire(identity);
    if (!acquired.ok) {
      // Any refusal other than a settled or cancelled reservation leaves it pending: return it so it cannot stay reserved.
      if (pending.state === 'pending') pending.fail();
      const { ok, ...rest } = acquired;
      void ok;
      return { ok: false, ...rest };
    }
    lease = acquired.lease;
    registry.attachDocumentRelease(documentId, acquired.lease.release, expectedGeneration);
    return { ok: true };
  }

  return Object.freeze({
    get state(): OpenTicketState {
      const state = pending.state;
      if (state !== 'materialized') return state;
      return lease?.released ? 'released' : 'adopted';
    },
    adopt,
    fail: () => {
      if (pending.state === 'pending' || pending.state === 'cancelled') pending.fail();
    },
    cancel: () => {
      if (pending.state === 'pending') pending.cancel();
    },
    decodeSettled: () => {
      if (pending.state === 'cancelled') pending.drain();
    },
  });
}
