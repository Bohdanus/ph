import type { Size } from '../contexts/general-types.ts';
import { MAX_RASTER_SELECTION_PIXELS } from './selection-mask.ts';

/** The most backing pixels one strip of a resampled readback holds. */
export const MAX_READBACK_CHUNK_PIXELS = 1_048_576;

function sourceYForLogicalPixel(logicalY: number, scaleY: number, backingHeight: number): number {
  return Math.min(backingHeight - 1, Math.floor((logicalY + 0.5) * scaleY));
}

function sourceXForLogicalPixel(logicalX: number, scaleX: number, backingWidth: number): number {
  return Math.min(backingWidth - 1, Math.floor((logicalX + 0.5) * scaleX));
}

function findLogicalChunkBottom(
  logicalTop: number,
  logicalHeight: number,
  backingHeight: number,
  scaleY: number,
  maxSourceRows: number
): number {
  const firstSourceY = sourceYForLogicalPixel(logicalTop, scaleY, backingHeight);
  let lower = logicalTop + 1;
  let upper = logicalHeight;
  let best = lower;

  while (lower <= upper) {
    const middle = Math.floor((lower + upper) / 2);
    const lastSourceY = sourceYForLogicalPixel(middle - 1, scaleY, backingHeight);
    if (lastSourceY - firstSourceY + 1 <= maxSourceRows) {
      best = middle;
      lower = middle + 1;
    } else {
      upper = middle - 1;
    }
  }

  return best;
}

function findLogicalChunkRight(
  logicalLeft: number,
  logicalWidth: number,
  backingWidth: number,
  scaleX: number,
  maxSourceColumns: number
): number {
  const firstSourceX = sourceXForLogicalPixel(logicalLeft, scaleX, backingWidth);
  let lower = logicalLeft + 1;
  let upper = logicalWidth;
  let best = lower;

  while (lower <= upper) {
    const middle = Math.floor((lower + upper) / 2);
    const lastSourceX = sourceXForLogicalPixel(middle - 1, scaleX, backingWidth);
    if (lastSourceX - firstSourceX + 1 <= maxSourceColumns) {
      best = middle;
      lower = middle + 1;
    } else {
      upper = middle - 1;
    }
  }

  return best;
}

/**
 * Read the composited document canvas on its logical pixel grid.
 *
 * The displayed canvas can have a device-pixel-ratio-sized backing bitmap, while pointer
 * positions and selection geometry remain in document pixels. `getImageData` addresses the
 * backing bitmap, so this samples each logical pixel at its centre and copies only bounded
 * source rectangles into the logical result.
 */
export function readCanvasImageDataAtLogicalSize(
  canvas: HTMLCanvasElement | null,
  logicalSize: Size
): ImageData | null {
  const width = Number.isFinite(logicalSize.width) ? Math.floor(logicalSize.width) : 0;
  const height = Number.isFinite(logicalSize.height) ? Math.floor(logicalSize.height) : 0;
  const area = width * height;
  if (
    !canvas ||
    canvas.width <= 0 ||
    canvas.height <= 0 ||
    width <= 0 ||
    height <= 0 ||
    !Number.isSafeInteger(area) ||
    area > MAX_RASTER_SELECTION_PIXELS
  ) {
    return null;
  }

  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    // The common 1x backing already is the logical grid. Returning that readback directly
    // avoids holding a second full RGBA frame while Magic Wand or Magnetic Lasso builds its
    // own mask/gradient buffer.
    if (canvas.width === width && canvas.height === height) {
      return ctx.getImageData(0, 0, width, height);
    }

    // `resizeCanvas()` rounds the backing dimensions but applies the unrounded device
    // pixel ratio to the context transform. Recover that authored ratio when available;
    // deriving it from (for example) 5 backing pixels / 3 document pixels shifts the
    // last logical pixel centre from backing column 3 to column 4 at DPR 1.5.
    const ratioAttribute = canvas.getAttribute?.('data-hidpi-ratio');
    const declaredRatio = ratioAttribute === null || ratioAttribute === undefined ? Number.NaN : Number(ratioAttribute);
    const hasDeclaredRatio =
      Number.isFinite(declaredRatio) &&
      declaredRatio > 0 &&
      canvas.width === Math.round(width * declaredRatio) &&
      canvas.height === Math.round(height * declaredRatio);
    const scaleX = hasDeclaredRatio ? declaredRatio : canvas.width / width;
    const scaleY = hasDeclaredRatio ? declaredRatio : canvas.height / height;
    if (!Number.isFinite(scaleX) || scaleX <= 0 || !Number.isFinite(scaleY) || scaleY <= 0) {
      return null;
    }
    // Budget the sampled backing rectangle returned by getImageData, not an estimated logical row count.
    const firstSampledSourceX = sourceXForLogicalPixel(0, scaleX, canvas.width);
    const lastSampledSourceX = sourceXForLogicalPixel(width - 1, scaleX, canvas.width);
    const sampledSourceWidth = lastSampledSourceX - firstSampledSourceX + 1;
    const maxSourceRowsPerChunk = Math.max(1, Math.floor(MAX_READBACK_CHUNK_PIXELS / sampledSourceWidth));
    const imageData = ctx.createImageData(width, height);

    let logicalTop = 0;
    while (logicalTop < height) {
      const logicalBottom = findLogicalChunkBottom(logicalTop, height, canvas.height, scaleY, maxSourceRowsPerChunk);
      const firstSourceY = sourceYForLogicalPixel(logicalTop, scaleY, canvas.height);
      const lastSourceY = sourceYForLogicalPixel(logicalBottom - 1, scaleY, canvas.height);
      const sourceHeight = lastSourceY - firstSourceY + 1;
      if (sourceHeight < 1 || sourceHeight > maxSourceRowsPerChunk) return null;

      let logicalLeft = 0;
      while (logicalLeft < width) {
        const maxSourceColumnsPerChunk = Math.floor(MAX_READBACK_CHUNK_PIXELS / sourceHeight);
        const logicalRight = findLogicalChunkRight(logicalLeft, width, canvas.width, scaleX, maxSourceColumnsPerChunk);
        const firstSourceX = sourceXForLogicalPixel(logicalLeft, scaleX, canvas.width);
        const lastSourceX = sourceXForLogicalPixel(logicalRight - 1, scaleX, canvas.width);
        const sourceWidth = lastSourceX - firstSourceX + 1;
        if (
          sourceWidth < 1 ||
          sourceWidth > maxSourceColumnsPerChunk ||
          sourceWidth * sourceHeight > MAX_READBACK_CHUNK_PIXELS
        ) {
          return null;
        }
        const source = ctx.getImageData(firstSourceX, firstSourceY, sourceWidth, sourceHeight);

        for (let logicalY = logicalTop; logicalY < logicalBottom; logicalY += 1) {
          const sourceY = sourceYForLogicalPixel(logicalY, scaleY, canvas.height);
          const sourceRow = (sourceY - firstSourceY) * sourceWidth * 4;
          const targetRow = logicalY * width * 4;
          for (let logicalX = logicalLeft; logicalX < logicalRight; logicalX += 1) {
            const sourceX = sourceXForLogicalPixel(logicalX, scaleX, canvas.width);
            const sourceOffset = sourceRow + (sourceX - firstSourceX) * 4;
            const targetOffset = targetRow + logicalX * 4;
            imageData.data[targetOffset] = source.data[sourceOffset]!;
            imageData.data[targetOffset + 1] = source.data[sourceOffset + 1]!;
            imageData.data[targetOffset + 2] = source.data[sourceOffset + 2]!;
            imageData.data[targetOffset + 3] = source.data[sourceOffset + 3]!;
          }
        }
        logicalLeft = logicalRight;
      }
      logicalTop = logicalBottom;
    }

    return imageData;
  } catch (error) {
    console.error(error);
    return null;
  }
}
