/**
 * PEWORK-1538: a selection copy asks the shared workspace ledger for its scratch before any of it is allocated. A plain
 * Copy keeps the reservation while it copies and turns the snapshot's share into the clipboard's hold; anyone else only
 * gets an answer, which holds for the allocations that follow only while nothing in between awaits.
 */
import { LedgerError, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type PendingHolder } from '../engine/memory/workspace-holder-lease.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { selectionCopyBuildsMask } from '../util/selection.ts';
import type { Selection, Size } from './general-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

/** RGBA surfaces count 4 bytes a pixel. A mask adds a readback and its private coverage plane beside the snapshot. */
const SNAPSHOT = 4;
const MASKED = SNAPSHOT + 4 + 1;
/** The canvas a contour is filled on to find its coverage, and that canvas's readback. */
const DRAWN_COVERAGE = 4 + 4;
/** One float distance plane, and an alpha result beside the coverage it is measured from. */
const FEATHER = 5;

/** The most bytes a pixel of the snapshot the copy of `selection` holds at once, the retained snapshot included. */
export function selectionCopyBytesPerPixel(selection: Selection): number {
  if (!selectionCopyBuildsMask(selection)) return SNAPSHOT;
  const feathered = (selection.metadata?.featherRadius ?? 0) > 0;
  const packed = selection.geometry !== 'rectangle' && Boolean(selection.rasterMask);
  return MASKED + (packed ? 0 : DRAWN_COVERAGE) + (feathered ? FEATHER : 0);
}

/**
 * What decoding a packed raster mask holds at once when the decode cache misses (`cachedRasterSelectionBytes`): the
 * string `atob` makes and the packed plane built from it, each a byte for every eight pixels. The copy reads that plane
 * where it lies (`readRasterSelectionMask`). The pixels are the MASK's, which the snapshot can be smaller than.
 * An engine with `Uint8Array.fromBase64` makes the plane alone (PEWORK-2094); the figure keeps the string, for the
 * engines without it.
 */
function selectionCopyDecodeBytes(selection: Selection): number {
  // The condition under which `copySelectionToCanvas` decodes.
  if (selection.geometry === 'rectangle' || !selection.rasterMask) return 0;
  const { width, height } = selection.rasterMask;
  return 2 * Math.ceil((width * height) / 8);
}

export type SelectionCopyThen = 'keeps-the-snapshot' | 'appends-a-layer';
export type SelectionCopyReservation =
  | Readonly<{ refusal: RasterCommandRefusal; pending?: undefined }>
  | Readonly<{ refusal?: undefined; pending: PendingHolder }>;

/**
 * Reserves the most the copy holds at once, the snapshot as the part `pending.acquire` can keep and the rest given back
 * with it. `null` when there is no ledger. `size` is the snapshot's. A layer made from the selection then holds the
 * snapshot beside the append's own immutable copy, which is what the append itself asks for.
 */
export function reserveSelectionCopy(
  selection: Selection,
  size: Size,
  then: SelectionCopyThen,
  ledgerOverride?: WorkspaceMemoryLedger | null
): SelectionCopyReservation | null {
  const ledger = ledgerOverride === undefined ? getWorkspaceLedger() : ledgerOverride;
  if (!ledger) return null;
  const made = then === 'appends-a-layer' ? 'Layer not added' : 'Not copied';
  const refused = (reason: string): SelectionCopyReservation => ({
    refusal: { code: 'over-memory-budget', message: `${made}: ${reason}` },
  });
  let rgba: number;
  let bytes: number;
  try {
    rgba = rgba8Bytes(size.width, size.height);
    bytes = (rgba / 4) * selectionCopyBytesPerPixel(selection) + selectionCopyDecodeBytes(selection);
    if (then === 'appends-a-layer') bytes = Math.max(bytes, 2 * rgba);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refused('the size of the selection cannot be measured.');
  }
  const reserved = reserveForHolder(ledger, rgba, bytes - rgba);
  if (!reserved.ok) return refused('not enough memory. Try again when other work finishes, or close a photo.');
  return { pending: reserved.pending };
}

/** The same question for a caller that keeps nothing: `null` when the copy fits, or when there is no ledger. */
export function probeSelectionCopy(
  selection: Selection,
  size: Size,
  then: SelectionCopyThen
): RasterCommandRefusal | null {
  const reserved = reserveSelectionCopy(selection, size, then);
  reserved?.pending?.fail();
  return reserved?.refusal ?? null;
}
