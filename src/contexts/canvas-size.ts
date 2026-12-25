import type { DocumentFrame } from './document-frame.ts';
import type { Size } from './general-types.ts';
import { MAX_PSD_PIXELS, MAX_PSD_SIDE } from '../util/raster-limits.ts';

/** The nine places `Image > Canvas Size` can hold the current canvas in the new one, in reading order. */
export const CANVAS_ANCHORS = [
  'top-left',
  'top',
  'top-right',
  'left',
  'center',
  'right',
  'bottom-left',
  'bottom',
  'bottom-right',
] as const;

export type CanvasAnchor = (typeof CANVAS_ANCHORS)[number];

/**
 * How much of a signed size change falls on the left (or top) side. `position` is 0 when the
 * anchor is on that side, 1 when it is centred and 2 when it is on the opposite side.
 *
 * A centred odd change does not divide evenly. The half is rounded towards zero, so the extra pixel
 * is always added to, or taken from, the right and bottom. Rounding towards zero, not down, is what
 * makes +n followed by -n return to the original frame.
 */
function leadingShare(delta: number, position: number): number {
  return Math.trunc((delta * position) / 2);
}

/** The document frame of `size` that keeps the content in place relative to `anchor`. */
export function canvasSizeFrame(frame: DocumentFrame, size: Size, anchor: CanvasAnchor): DocumentFrame {
  const index = CANVAS_ANCHORS.indexOf(anchor);
  return {
    x: frame.x - leadingShare(size.width - frame.width, index % 3),
    y: frame.y - leadingShare(size.height - frame.height, Math.floor(index / 3)),
    width: size.width,
    height: size.height,
  };
}

/**
 * Why the canvas cannot become `size`, or null when it can. The limits are the PSD ones, because
 * autosave writes a PSD: a canvas grown past them could no longer be autosaved or saved in layers.
 * A document that was opened above them may still shrink.
 */
export function canvasSizeRefusal(size: Size, current: Size): string | null {
  const { width, height } = size;
  if (![width, height].every((side) => Number.isInteger(side) && side >= 1)) {
    return 'The new width and height must each be a whole number of pixels, at least 1.';
  }
  const grows = width > current.width || height > current.height;
  if (grows && (width > MAX_PSD_SIDE || height > MAX_PSD_SIDE || width * height > MAX_PSD_PIXELS)) {
    const side = MAX_PSD_SIDE.toLocaleString('en-US');
    const area = MAX_PSD_PIXELS.toLocaleString('en-US');
    return `The new canvas is too large. The limit is ${side} pixels per side and ${area} pixels in total.`;
  }
  return null;
}
