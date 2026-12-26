/**
 * PEWORK-1538: a selection copy asks the shared workspace ledger for its scratch before any of it is allocated.
 * Nothing is held: it answers for the allocations that follow only while nothing in between awaits, and the snapshot
 * the clipboard then retains is not charged here.
 */
import { LedgerError, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../engine/memory/workspace-holder-lease.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { selectionCopyBuildsMask } from '../util/selection.ts';
import type { Selection, Size } from './general-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

/** RGBA surfaces count 4 bytes a pixel. A mask adds a readback, its coverage and the result beside the snapshot. */
const SNAPSHOT = 4;
const MASKED = SNAPSHOT + 4 + 1 + 1;
/** The canvas a contour is filled on to find its coverage, and that canvas's readback. */
const DRAWN_COVERAGE = 4 + 4;
/** Two seed planes and two float distance planes. */
const FEATHER = 2 + 8;

/** The most bytes a pixel of the snapshot the copy of `selection` holds at once, the retained snapshot included. */
export function selectionCopyBytesPerPixel(selection: Selection): number {
  if (!selectionCopyBuildsMask(selection)) return SNAPSHOT;
  const feathered = (selection.metadata?.featherRadius ?? 0) > 0;
  const packed = selection.geometry !== 'rectangle' && Boolean(selection.rasterMask);
  return MASKED + (packed ? 0 : DRAWN_COVERAGE) + (feathered ? FEATHER : 0);
}

/**
 * What decoding a packed raster mask holds at once when the decode cache misses (`cachedRasterSelectionBytes` and
 * `decodeRasterSelectionMask`): the string `atob` makes, the packed plane built from it, and the `.slice()` handed to
 * the copy, each a byte for every eight pixels. The pixels are the MASK's, which the snapshot can be smaller than.
 */
function selectionCopyDecodeBytes(selection: Selection): number {
  // The condition under which `copySelectionToCanvas` decodes.
  if (selection.geometry === 'rectangle' || !selection.rasterMask) return 0;
  const { width, height } = selection.rasterMask;
  return 3 * Math.ceil((width * height) / 8);
}

/**
 * `null` when the copy fits, or when there is no ledger. `size` is the snapshot's. A layer made from the selection
 * then holds the snapshot beside the append's own immutable copy, which is what the append itself asks for.
 */
export function probeSelectionCopy(
  selection: Selection,
  size: Size,
  then: 'keeps-the-snapshot' | 'appends-a-layer'
): RasterCommandRefusal | null {
  const ledger = getWorkspaceLedger();
  if (!ledger) return null;
  const made = then === 'appends-a-layer' ? 'Layer not added' : 'Not copied';
  const refused = (reason: string): RasterCommandRefusal => ({
    code: 'over-memory-budget',
    message: `${made}: ${reason}`,
  });
  let bytes: number;
  try {
    const rgba = rgba8Bytes(size.width, size.height);
    bytes = (rgba / 4) * selectionCopyBytesPerPixel(selection) + selectionCopyDecodeBytes(selection);
    if (then === 'appends-a-layer') bytes = Math.max(bytes, 2 * rgba);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refused('the size of the selection cannot be measured.');
  }
  const reserved = reserveForHolder(ledger, bytes);
  if (!reserved.ok) return refused('not enough memory. Try again when other work finishes, or close a photo.');
  if (reserved.pending.state === 'pending') reserved.pending.fail();
  return null;
}
