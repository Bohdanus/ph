/**
 * PEWORK-2051: admission for one Magic Wand click, asked before the canvas is read. The click holds the page as other
 * heavy work does, so none starts while a file is being opened, another operation owns memory or a release is owed, and
 * it reserves its working set on the shared workspace ledger. Both are given back when the click has finished; the
 * committed selection is accounted where selections are. The figures are planning estimates over what `magicWand.ts` and
 * `flood-fill.ts` allocate, not measurements.
 */
import { checkedAdd, checkedMul, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { MAX_READBACK_CHUNK_PIXELS } from '../util/canvas-image-data.ts';
import { isRasterSelectionSizeWithinBudget } from '../util/selection-mask.ts';
import { holdForegroundMemory } from './foreground-authority.ts';
import type { Size } from './general-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { pageView } from './open-physical-scope.ts';
import { edgeMapBytes, ENCODE_COPIES, FLOOD_BYTES_PER_PIXEL, packedBytes } from './quick-selection-admission.ts';

/** The largest of the click's phases, in bytes, for a document of `size` (positive integers). */
export function magicWandWorkingSetBytes(
  { width, height }: Size,
  { contiguous, hiDpiReadback }: Readonly<{ contiguous: boolean; hiDpiReadback: boolean }>
): number {
  const image = rgba8Bytes(width, height);
  const pixels = checkedMul(width, height);
  /** The picture, plus the one strip of a denser backing it is read through. */
  const reading = checkedAdd(image, hiDpiReadback ? checkedMul(MAX_READBACK_CHUNK_PIXELS, 4) : 0);
  const masked = checkedAdd(image, pixels);
  const filling = checkedAdd(masked, contiguous ? checkedMul(pixels, FLOOD_BYTES_PER_PIXEL) : 0);
  // The mask is either traced through an edge map or, past the edge limit, packed; never both.
  const selecting = checkedAdd(masked, Math.max(edgeMapBytes(pixels), checkedMul(packedBytes(pixels), ENCODE_COPIES)));
  return Math.max(reading, filling, selecting);
}

export type MagicWandAdmission =
  Readonly<{ ok: true; release: () => void }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (code: RasterCommandRefusal['code'], reason: string): MagicWandAdmission => ({
  ok: false,
  refusal: { code, message: `Magic Wand did not select: ${reason}` },
});

/**
 * `release` must run once the click is over, however it ends. Nothing is reserved without a ledger, or for a size or
 * canvas the readback turns away before it allocates; the page is held all the same.
 */
export function admitMagicWandClick(
  canvas: HTMLCanvasElement | null,
  logicalSize: Size,
  contiguous: boolean,
  releasingBackings: boolean
): MagicWandAdmission {
  // The page lets the owner of a release take heavy custody inside it, so a click has to ask about one itself. Asked
  // first: a release runs inside a retirement, whose receipt is not yet owed memory.
  if (releasingBackings || pageView().releaseExecuting()) {
    return refused('commit-refused', 'the previous edit is still finishing. Try again.');
  }
  // Retried here because the hold below refuses other work before it looks: memory still owed after a retry will not free
  // itself by waiting.
  if (pageView().retryUnsettledMemory()) {
    return refused(
      'over-memory-budget',
      'memory from an earlier operation could not be released. Save your work and reload the page.'
    );
  }
  const releasePage = holdForegroundMemory('magic wand selection');
  if (!releasePage) {
    return refused('commit-refused', 'the editor is busy with another operation. Try again once it has finished.');
  }

  const ledger = getWorkspaceLedger();
  const width = Math.floor(logicalSize.width);
  const height = Math.floor(logicalSize.height);
  if (!ledger || !canvas || canvas.width <= 0 || canvas.height <= 0 || !(width > 0) || !(height > 0)) {
    return { ok: true, release: releasePage };
  }
  if (!isRasterSelectionSizeWithinBudget(width, height)) return { ok: true, release: releasePage };

  let admitted = false;
  try {
    const hiDpiReadback = canvas.width !== width || canvas.height !== height;
    const granted = ledger.tryReserve(0, magicWandWorkingSetBytes({ width, height }, { contiguous, hiDpiReadback }));
    if (!granted.ok) {
      return refused('over-memory-budget', 'not enough memory. Try again when other work finishes, or close a photo.');
    }
    admitted = true;
    return {
      ok: true,
      release: () => {
        try {
          if (granted.reservation.state === 'pending') granted.reservation.fail();
        } finally {
          releasePage();
        }
      },
    };
  } finally {
    if (!admitted) releasePage();
  }
}
