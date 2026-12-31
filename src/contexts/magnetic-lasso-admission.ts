/**
 * PEWORK-2052: admission for the Magnetic Lasso's first click, asked before the canvas is read. Building the edge map holds
 * the page as other heavy work does, and reserves its working set on the shared workspace ledger. What the draft keeps
 * between clicks, the gradient and the scratch of one path search, stays reserved until the draft is over; the page is not
 * held for that. The figures are planning estimates over what `magneticLasso.ts` allocates, not measurements.
 */
import { checkedAdd, checkedMul, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { MAX_READBACK_CHUNK_PIXELS } from '../util/canvas-image-data.ts';
import { MAX_MAGNETIC_PATH_AREA } from '../util/magneticLasso.ts';
import { isRasterSelectionSizeWithinBudget } from '../util/selection-mask.ts';
import type { Size } from './general-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { holdPageForSelectionRead } from './selection-read-hold.ts';

/** Per pixel of one path search: its three typed arrays and, at worst, the entries it keeps on its queue. */
const SEARCH_BYTES_PER_PIXEL = 64;
/** The three rows of luminance the gradient pass keeps, four bytes a pixel. */
const LUMA_RING_BYTES_PER_COLUMN = 12;

/** What the first click takes for a document of `size` (positive integers): for the read, and for as long as it drafts. */
export function magneticLassoBytes(
  { width, height }: Size,
  hiDpiReadback: boolean
): Readonly<{ reading: number; retained: number }> {
  const reading = checkedAdd(
    checkedAdd(rgba8Bytes(width, height), checkedMul(width, LUMA_RING_BYTES_PER_COLUMN)),
    hiDpiReadback ? checkedMul(MAX_READBACK_CHUNK_PIXELS, 4) : 0
  );
  const retained = checkedAdd(
    checkedMul(checkedMul(width, height), 4),
    checkedMul(MAX_MAGNETIC_PATH_AREA, SEARCH_BYTES_PER_PIXEL)
  );
  return { reading, retained };
}

export type MagneticLassoAdmission =
  | Readonly<{
      ok: true;
      /** The canvas has been read and the edge map built: gives back the page and the bytes only the read needed. */
      finishReading: () => void;
      /** The draft is over, or never began: gives back the rest. Safe to call more than once, and before the above. */
      release: () => void;
    }>
  | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

const refused = (code: RasterCommandRefusal['code'], reason: string): MagneticLassoAdmission => ({
  ok: false,
  refusal: { code, message: `Magnetic Lasso did not start: ${reason}` },
});

/**
 * Nothing is reserved without a ledger, or for a size or canvas the readback turns away before it allocates; the page is
 * held all the same.
 */
export function admitMagneticLassoDraft(
  canvas: HTMLCanvasElement | null,
  logicalSize: Size,
  releasingBackings: boolean
): MagneticLassoAdmission {
  const hold = holdPageForSelectionRead('magnetic lasso selection', releasingBackings);
  if (!hold.ok) return refused(hold.code, hold.reason);

  const ledger = getWorkspaceLedger();
  const width = Math.floor(logicalSize.width);
  const height = Math.floor(logicalSize.height);
  const read =
    ledger !== null &&
    canvas !== null &&
    canvas.width > 0 &&
    canvas.height > 0 &&
    width > 0 &&
    height > 0 &&
    isRasterSelectionSizeWithinBudget(width, height);
  if (!read) return { ok: true, finishReading: hold.release, release: hold.release };

  let admitted = false;
  try {
    const bytes = magneticLassoBytes({ width, height }, canvas.width !== width || canvas.height !== height);
    const reading = ledger.tryReserve(0, bytes.reading);
    const retained = reading.ok ? ledger.tryReserve(0, bytes.retained) : reading;
    if (!reading.ok || !retained.ok) {
      if (reading.ok) reading.reservation.fail();
      return refused('over-memory-budget', 'not enough memory. Try again when other work finishes, or close a photo.');
    }
    admitted = true;
    const finishReading = () => {
      try {
        if (reading.reservation.state === 'pending') reading.reservation.fail();
      } finally {
        hold.release();
      }
    };
    return {
      ok: true,
      finishReading,
      release: () => {
        try {
          if (retained.reservation.state === 'pending') retained.reservation.fail();
        } finally {
          finishReading();
        }
      },
    };
  } finally {
    if (!admitted) hold.release();
  }
}
