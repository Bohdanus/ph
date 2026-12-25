/**
 * PEWORK-1443: admission for the mutable copy an append makes of its source, on the same ledger as an open. Reserved
 * before the copy: the copy itself, plus the source that stands beside it until the append settles. The source's share is
 * returned then. The copy stays charged until it is closed, which the presentation scope does once no document names it.
 */
import { LedgerError, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type PendingHolder } from '../engine/memory/workspace-holder-lease.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import type { Size } from './general-types.ts';
import type { ImageLayerSource } from './layer-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

export type AppendCharge = Readonly<{
  /** Gives back everything still reserved; nothing once the copy is kept. */
  abandon(): void;
  /** Charges the published copy alone. The result closes it and only then returns the charge. */
  keep(copy: ImageBitmap): (() => void) | undefined;
}>;

export type AppendAdmission =
  Readonly<{ ok: true; charge: AppendCharge }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (message: string): AppendAdmission => ({
  ok: false,
  refusal: { code: 'over-memory-budget', message },
});

const appendCharge = (pending: PendingHolder): AppendCharge => ({
  abandon: () => {
    if (pending.state === 'pending') pending.fail();
  },
  keep: (copy) => {
    const acquired = pending.acquire(copy);
    if (!acquired.ok) return undefined;
    return () => {
      // In this order, so that a close that throws leaves the bytes charged.
      copy.close();
      acquired.lease.release();
    };
  },
});

/** `null` when there is no ledger: the append is then not gated. Ask only for a source that will be copied. */
export function admitAppendCopy(source: ImageLayerSource['bitmap'] | Size): AppendAdmission | null {
  const ledger = getWorkspaceLedger();
  if (!ledger) return null;
  // An image element's `width` is its layout width; the copy is made at the natural size.
  const { naturalWidth, naturalHeight, width, height } = source as {
    naturalWidth?: number;
    naturalHeight?: number;
    width?: number;
    height?: number;
  };
  let bytes: number;
  try {
    bytes = rgba8Bytes(naturalWidth ?? (width as number), naturalHeight ?? (height as number));
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refused('Layer not added: the size of the image cannot be measured.');
  }
  const reserved = reserveForHolder(ledger, bytes, bytes);
  if (!reserved.ok) {
    return refused('Layer not added: not enough memory. Try again when other work finishes, or close a photo.');
  }
  return { ok: true, charge: appendCharge(reserved.pending) };
}

/**
 * The same question for a caller that must refuse before doing something it cannot take back. Holds nothing, so it
 * answers for the append's own admission only when nothing in between awaits.
 */
export function probeAppendCopy(size: Size): RasterCommandRefusal | null {
  const admission = admitAppendCopy(size);
  if (!admission) return null;
  if (!admission.ok) return admission.refusal;
  admission.charge.abandon();
  return null;
}
