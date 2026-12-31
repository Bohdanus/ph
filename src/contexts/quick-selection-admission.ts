/**
 * PEWORK-1482: admission for one Quick Selection stroke's working set, on the shared workspace ledger. It is asked
 * before the readback, for the most any later moment of the stroke can hold, so that a mode change never needs a second
 * grant. The figures are planning estimates over what the tool, `quickSelection.ts` and `flood-fill.ts` allocate, not
 * measurements.
 */
import { checkedAdd, checkedMul, rgba8Bytes } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { RasterCommandRefusal } from '../hooks/raster-command-refusal.ts';
import { quickSelectionPreviewSize } from '../tools/quickSelection.ts';
import { MAX_READBACK_CHUNK_PIXELS } from '../util/canvas-image-data.ts';
import { selectionPointPathsToContours } from '../util/selection.ts';
import { isRasterSelectionSizeWithinBudget, MAX_VECTOR_SELECTION_BOUNDARY_EDGES } from '../util/selection-mask.ts';
import type { Selection, Size } from './general-types.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

/** The visited byte and the Int32 queue entry of the flood-fill workspace. */
export const FLOOD_BYTES_PER_PIXEL = 5;
/** The preview mask byte and its Uint32 count, both absent while the preview mask is the mask itself. */
const PREVIEW_BYTES_PER_PIXEL = 5;
/** An edge-map entry, its loop vertex and the copies of that vertex made on the way to a selection. */
const TRACE_BYTES_PER_EDGE = 256;
/** The bounded seed caches and fill signatures. */
const SEED_CACHE_BYTES = 512 * 1024;
/** Packed bytes, binary text and base64 text of a mask too complex to trace, in multiples of its packed size. */
export const ENCODE_COPIES = 5;
/** Binary text, cached bytes and the reader's copy of a packed mask. */
const DECODE_COPIES = 3;
/** The absolute and the frame-local copy of one point of a vector selection. */
const BASE_BYTES_PER_POINT = 128;
/** The rows of the ImageData strip an outline canvas is painted through. */
const OUTLINE_STRIP_ROWS = 64;

const sum = (...bytes: number[]): number => bytes.reduce(checkedAdd, 0);
export const packedBytes = (pixels: number): number => Math.ceil(pixels / 8);
export const edgeMapBytes = (pixels: number): number =>
  checkedMul(Math.min(MAX_VECTOR_SELECTION_BOUNDARY_EDGES, checkedMul(pixels, 4)), TRACE_BYTES_PER_EDGE);

/** What turning the active selection into the stroke's starting mask holds, the mask included. */
function baseMaskBytes(pixels: number, selection: Selection | null): number {
  if (!selection) return 0;
  const { rasterMask } = selection;
  if (rasterMask) {
    return sum(pixels, checkedMul(packedBytes(checkedMul(rasterMask.width, rasterMask.height)), DECODE_COPIES));
  }
  const points = selectionPointPathsToContours(selection.points).reduce((total, contour) => total + contour.length, 0);
  return sum(pixels, checkedMul(points, BASE_BYTES_PER_POINT));
}

/** The largest of the stroke's phases, in bytes, for a document of `size` (positive integers). */
export function quickSelectionWorkingSetBytes(
  { width, height }: Size,
  { hiDpiReadback, baseSelection }: Readonly<{ hiDpiReadback: boolean; baseSelection: Selection | null }>
): number {
  const image = rgba8Bytes(width, height);
  const pixels = checkedMul(width, height);
  const preview = quickSelectionPreviewSize(width, height);
  const previewPixels = checkedMul(preview.width, preview.height);
  /** Held from the first dab to the end of the stroke, whatever its modes turn out to be. */
  const stroke = sum(
    image,
    pixels,
    preview.scale === 1 ? 0 : checkedMul(previewPixels, PREVIEW_BYTES_PER_PIXEL),
    checkedMul(pixels, FLOOD_BYTES_PER_PIXEL),
    packedBytes(pixels),
    SEED_CACHE_BYTES
  );
  const outlineCanvas = rgba8Bytes(preview.width + 2, preview.height + 2);
  const shownPreview = Math.max(outlineCanvas, edgeMapBytes(previewPixels));
  // A mask is either traced through an edge map or, past the edge limit, packed; never both.
  const trace = (area: number) => Math.max(edgeMapBytes(area), checkedMul(packedBytes(area), ENCODE_COPIES));

  return Math.max(
    sum(image, hiDpiReadback ? checkedMul(MAX_READBACK_CHUNK_PIXELS, 4) : 0),
    sum(stroke, baseMaskBytes(pixels, baseSelection)),
    // The next preview is traced and drawn while the last one is still on hand.
    sum(
      stroke,
      shownPreview,
      outlineCanvas,
      trace(previewPixels),
      checkedMul(packedBytes(previewPixels), DECODE_COPIES),
      rgba8Bytes(preview.width + 2, OUTLINE_STRIP_ROWS)
    ),
    sum(stroke, shownPreview, trace(pixels))
  );
}

export type QuickSelectionAdmission =
  Readonly<{ ok: true; release: () => void }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

/** `null` when nothing is gated: no ledger, or a size or canvas the readback turns away before it allocates. */
export function admitQuickSelectionStroke(
  canvas: HTMLCanvasElement | null,
  logicalSize: Size,
  baseSelection: Selection | null
): QuickSelectionAdmission | null {
  const ledger = getWorkspaceLedger();
  if (!ledger || !canvas || canvas.width <= 0 || canvas.height <= 0) return null;
  const width = Math.floor(logicalSize.width);
  const height = Math.floor(logicalSize.height);
  if (!(width > 0) || !(height > 0) || !isRasterSelectionSizeWithinBudget(width, height)) return null;

  const hiDpiReadback = canvas.width !== width || canvas.height !== height;
  const granted = ledger.tryReserve(
    0,
    quickSelectionWorkingSetBytes({ width, height }, { hiDpiReadback, baseSelection })
  );
  if (!granted.ok) {
    return {
      ok: false,
      refusal: {
        code: 'over-memory-budget',
        message:
          'Quick Selection did not start: not enough memory. Try again when other work finishes, or close a photo.',
      },
    };
  }
  return {
    ok: true,
    release: () => {
      if (granted.reservation.state === 'pending') granted.reservation.fail();
    },
  };
}
