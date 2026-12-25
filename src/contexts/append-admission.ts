/**
 * PEWORK-1443: admission for the mutable copy an append makes of its source, on the same ledger and with the same
 * retention as an open (`open-ticket.ts`). Reserved before the copy: the copy itself, plus the source that stands beside
 * it until the append settles. The source's share is returned then; the copy stays charged until its document is
 * disposed. Undo followed by a new edit closes the raster earlier than that; the charge stays, which only over-counts.
 */
import { LedgerError, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../engine/memory/workspace-holder-lease.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { getAssetRegistry } from './asset-registry.ts';
import type { ImageLayerSource } from './layer-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { createOpenTicket, type OpenTicket } from './open-ticket.ts';

export type AppendAdmission =
  Readonly<{ ok: true; ticket: OpenTicket }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (message: string): AppendAdmission => ({
  ok: false,
  refusal: { code: 'over-memory-budget', message },
});

/** `null` when there is no ledger: the append is then not gated. Ask only for a source that will be copied. */
export function admitAppendCopy(source: ImageLayerSource['bitmap']): AppendAdmission | null {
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
  return { ok: true, ticket: createOpenTicket(reserved.pending, getAssetRegistry()) };
}
