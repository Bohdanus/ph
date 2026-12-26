/**
 * PEWORK-628 S1: the open admission gate. A PNG open is admitted or refused from its first 33 bytes, and an admitted
 * open holds a ledger reservation for the decoded RGBA8 raster BEFORE the browser is asked to decode anything.
 *
 * Pure and synchronous: the header verdict and the reservation happen in one call, so nothing can interleave
 * between them. A header refusal never reaches the ledger. A refusal never throws for byte content; a value that is
 * neither a known refusal nor a grant is a defect and is rethrown. A defective `peakExtraBytes` (caller defect, not
 * file content) throws a RangeError before anything is read or reserved.
 *
 * WHAT A GRANT GUARANTEES. The reservation is the final RGBA8 raster (`width * height * 4`) plus the caller's
 * `peakExtraBytes` (default 0). With the default it does NOT cover the encoded file, decoder buffers or the working
 * memory of a 16-bit PNG: a grant says the final raster fits, not that the whole decode does.
 *
 * CANCELLATION. There is no AbortSignal: a caller that cancels after the grant exists must settle the grant itself
 * (`pending.fail()` or `pending.cancel()` then `drain()`), or the bytes stay held. `scratch`, when asked for, is settled
 * separately by the decoder (`scratch.drained()`).
 */
import { admitPngHeader, type PngAdmissionLimits } from './png-open-preflight.ts';
import {
  reserveForHolder,
  reserveForHolderWithScratch,
  type PendingHolder,
  type Refusal,
  type ReservingLedger,
  type ScratchHold,
} from './workspace-holder-lease.ts';

export type OpenRefusalReason =
  | 'incomplete'
  | 'unsupported-format'
  | 'invalid-header'
  | 'over-width'
  | 'over-height'
  | 'over-budget'
  | 'invalid-size'
  | 'size-mismatch';

export type OpenRefusal = Readonly<{
  ok: false;
  reason: OpenRefusalReason;
  width?: number;
  height?: number;
  /** Bytes the open needed (`over-budget`; absent when `detail` is `metadata-limit`). */
  needed?: number;
  /** Bytes still free (`over-budget`). Always bytes; never a pixel limit. */
  available?: number;
  /** The pixel limit that was exceeded (`over-width`, `over-height`). */
  limit?: number;
  detail?: string;
}>;

export type OpenGrant = Readonly<{
  ok: true;
  width: number;
  height: number;
  finalBytes: number;
  peakExtraBytes: number;
  pending: PendingHolder;
  /** Present when `scratchBytes` was asked for: charged until the decoder calls `drained()`, whatever happens to `pending`. */
  scratch?: ScratchHold;
}>;

export type OpenAdmissionOptions = Readonly<{
  limits?: PngAdmissionLimits;
  /** Extra bytes gone by the time the bitmap is adopted; they are returned at adoption. */
  peakExtraBytes?: number;
  /** Extra bytes the decoder may still hold after adoption; only `grant.scratch.drained()` returns them. */
  scratchBytes?: number;
}>;

export function admitPngOpen(
  header: Uint8Array,
  ledger: ReservingLedger,
  options: OpenAdmissionOptions = {}
): OpenGrant | OpenRefusal {
  const peakExtraBytes = options.peakExtraBytes ?? 0;
  if (!Number.isSafeInteger(peakExtraBytes) || peakExtraBytes < 0) {
    throw new RangeError(`peakExtraBytes must be a non-negative safe integer, got ${String(peakExtraBytes)}`);
  }
  const { scratchBytes } = options;
  if (scratchBytes !== undefined && (!Number.isSafeInteger(scratchBytes) || scratchBytes < 0)) {
    throw new RangeError(`scratchBytes must be a non-negative safe integer, got ${String(scratchBytes)}`);
  }
  const admission = admitPngHeader(header, options.limits);
  if (!admission.ok) {
    switch (admission.reason) {
      case 'incomplete':
        return { ok: false, reason: 'incomplete' };
      case 'unsupported':
        return { ok: false, reason: 'unsupported-format' };
      case 'invalid':
        // A legal header whose raster size overflows is too big, not damaged.
        if (admission.detail === 'rgba8-overflow')
          return { ok: false, reason: 'over-budget', detail: 'rgba8-overflow' };
        return { ok: false, reason: 'invalid-header', ...(admission.detail ? { detail: admission.detail } : {}) };
      case 'over-width':
        return {
          ok: false,
          reason: 'over-width',
          ...(admission.declared !== undefined ? { width: admission.declared } : {}),
          ...(admission.limit !== undefined ? { limit: admission.limit } : {}),
        };
      case 'over-height':
        return {
          ok: false,
          reason: 'over-height',
          ...(admission.declared !== undefined ? { height: admission.declared } : {}),
          ...(admission.limit !== undefined ? { limit: admission.limit } : {}),
        };
      case 'over-bytes':
        return {
          ok: false,
          reason: 'over-budget',
          ...(admission.declared !== undefined ? { needed: admission.declared } : {}),
          ...(admission.limit !== undefined ? { available: admission.limit } : {}),
        };
      default:
        throw new Error(`unknown header admission refusal: ${String((admission as { reason: unknown }).reason)}`);
    }
  }

  const { width, height, rgba8Bytes } = admission;
  const reserved: Readonly<{ ok: true; pending: PendingHolder; scratch?: ScratchHold }> | Refusal =
    scratchBytes === undefined
      ? reserveForHolder(ledger, rgba8Bytes, peakExtraBytes)
      : reserveForHolderWithScratch(ledger, rgba8Bytes, scratchBytes, peakExtraBytes);
  if (reserved.ok) {
    return {
      ok: true,
      width,
      height,
      finalBytes: reserved.pending.finalBytes,
      peakExtraBytes: reserved.pending.peakExtraBytes,
      pending: reserved.pending,
      ...(reserved.scratch ? { scratch: reserved.scratch } : {}),
    };
  }
  const base = {
    ok: false as const,
    width,
    height,
    ...(reserved.needed !== undefined ? { needed: reserved.needed } : {}),
    ...(reserved.available !== undefined ? { available: reserved.available } : {}),
  };
  switch (reserved.code) {
    case 'over-budget':
      return { ...base, reason: 'over-budget' };
    case 'metadata-limit':
      // The ledger is full of entries, not bytes, so there are no byte figures to report. It clears as holders let go.
      return { ...base, reason: 'over-budget', detail: 'metadata-limit' };
    default:
      // For a validated request (final bytes come from a checked header and peakExtraBytes is validated above)
      // tryReserve answers only over-budget or metadata-limit. Any other code is a defect and is thrown, not mapped.
      throw new Error(`unexpected ledger refusal on open admission: ${reserved.code}: ${reserved.message}`);
  }
}
