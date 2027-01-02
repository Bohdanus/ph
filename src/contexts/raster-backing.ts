import type { BitmapSource, Pos, Size } from './general-types.ts';
import { MAX_AFFINE_PIXELS } from '../util/raster-limits.ts';
import { retireCanvas } from './retire-canvas.ts';

type Backing = Readonly<{
  canvas: OffscreenCanvas;
  baseline: ImageData;
  scaleX: number;
  scaleY: number;
  limit: number;
}>;

export function assertBackingBudget(width: number, height: number, limit = MAX_AFFINE_PIXELS) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    !Number.isSafeInteger(width * height) ||
    width * height > limit
  ) {
    throw new RangeError('Raster backing exceeds the pixel budget');
  }
}

function context(canvas: BitmapSource): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D {
  if (!('getContext' in canvas)) throw new Error('Raster backing requires a canvas');
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (!ctx) throw new Error('Raster backing requires a 2D context');
  return ctx;
}

function readPixels(bitmap: BitmapSource): ImageData {
  assertBackingBudget(bitmap.width, bitmap.height);
  if ('getContext' in bitmap) return context(bitmap).getImageData(0, 0, bitmap.width, bitmap.height);
  const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
  try {
    const ctx = context(surface);
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  } finally {
    retireCanvas(surface);
  }
}

/**
 * Keep a private copy of the original pixel grid while a processor works in
 * document pixels. A resized source can have different scales on the two axes.
 */
export function captureRasterBacking(
  original: BitmapSource,
  logical: BitmapSource,
  size: Size,
  limit?: number,
  owned = false
): Backing | undefined {
  if (original.width <= size.width && original.height <= size.height) return undefined;
  if (size.width < 1 || size.height < 1 || logical.width !== size.width || logical.height !== size.height) {
    throw new Error('Invalid logical raster for backing preservation');
  }
  if (original.width < size.width || original.height < size.height) {
    throw new Error('Raster backing must cover the logical pixel grid');
  }
  assertBackingBudget(original.width, original.height, limit);
  const canvas =
    owned && original instanceof OffscreenCanvas ? original : new OffscreenCanvas(original.width, original.height);
  const scaleX = original.width / size.width;
  const scaleY = original.height / size.height;
  try {
    if (canvas !== original) context(canvas).drawImage(original, 0, 0, original.width, original.height);
    return { canvas, baseline: readPixels(logical), scaleX, scaleY, limit: limit ?? MAX_AFFINE_PIXELS };
  } catch (error) {
    // No caller receives the private copy. An owned original stays with its owner.
    if (canvas !== original) retireCanvas(canvas);
    throw error;
  }
}

/** The same bytes read as one word per RGBA cell, without a copy; undefined when the view cannot be read that way. */
function rgbaWords(bytes: ArrayBufferView): Uint32Array | undefined {
  if (!ArrayBuffer.isView(bytes) || bytes.byteOffset % 4 || bytes.byteLength % 4) return undefined;
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/**
 * Copy changed logical pixels into the original backing grid. Pixels in
 * unchanged cells keep their original bytes, including subpixel detail.
 */
export function restoreRasterBacking(
  backing: Backing | undefined,
  processed: BitmapSource,
  bounds: Pos,
  patch?: Partial<Pos>,
  eraserCoverage?: BitmapSource,
  /** A Background stroke: the colour that covers what the coverage says an erase would have removed. */
  eraserPaint?: readonly [number, number, number]
): BitmapSource {
  if (!backing) return processed;
  const { baseline, scaleX, scaleY } = backing;
  assertBackingBudget(processed.width, processed.height, backing.limit);
  const offsetX = bounds.x - (patch?.x ?? bounds.x);
  const offsetY = bounds.y - (patch?.y ?? bounds.y);
  if (
    !Number.isInteger(offsetX) ||
    !Number.isInteger(offsetY) ||
    offsetX < 0 ||
    offsetY < 0 ||
    offsetX + baseline.width > processed.width ||
    offsetY + baseline.height > processed.height
  ) {
    throw new Error('Invalid raster backing placement');
  }
  let canvas = backing.canvas;
  // Anchor the old grid at its integer copy position. Rounding the total
  // extent independently would shift cell boundaries after fractional growth.
  const copyX = Math.round(offsetX * scaleX);
  const copyY = Math.round(offsetY * scaleY);
  const width = copyX + canvas.width + Math.round((processed.width - offsetX - baseline.width) * scaleX);
  const height = copyY + canvas.height + Math.round((processed.height - offsetY - baseline.height) * scaleY);
  assertBackingBudget(width, height, backing.limit);
  if (eraserCoverage) {
    const { width: coverageWidth, height: coverageHeight } = eraserCoverage;
    assertBackingBudget(coverageWidth, coverageHeight);
    if (coverageWidth !== processed.width || coverageHeight !== processed.height || offsetX || offsetY) {
      throw new Error('Invalid eraser coverage placement');
    }
  }
  if (width !== canvas.width || height !== canvas.height || offsetX || offsetY) {
    canvas = new OffscreenCanvas(width, height);
  }
  try {
    if (canvas !== backing.canvas) context(canvas).drawImage(backing.canvas, copyX, copyY);
    // An eraser restore decides from its coverage alone; only the ordinary one looks at, and copies, processed pixels.
    const read = eraserCoverage
      ? { coverage: readPixels(eraserCoverage), result: undefined }
      : { coverage: undefined, result: readPixels(processed).data };
    const { coverage } = read;
    if (
      coverage &&
      (coverage.width !== processed.width || coverage.height !== processed.height || offsetX || offsetY)
    ) {
      throw new Error('Invalid eraser coverage placement');
    }
    // Most cells are unchanged, so compare each as one word; equality of a whole word does not depend on byte order.
    const resultWords = read.result && rgbaWords(read.result);
    const baselineWords = read.result && rgbaWords(baseline.data);
    const changedAt = (x: number, y: number) => {
      if (read.coverage) return read.coverage.data[(y * processed.width + x) * 4 + 3] !== 255;
      const originalX = x - offsetX;
      const originalY = y - offsetY;
      const inside = originalX >= 0 && originalX < baseline.width && originalY >= 0 && originalY < baseline.height;
      const cell = y * processed.width + x;
      const previousCell = originalY * baseline.width + originalX;
      // A cell outside either view falls through to the per-channel rule.
      if (
        resultWords &&
        baselineWords &&
        cell >= 0 &&
        cell < resultWords.length &&
        (!inside || previousCell < baselineWords.length)
      ) {
        return resultWords[cell] !== (inside ? baselineWords[previousCell] : 0);
      }
      const source = cell * 4;
      const previous = previousCell * 4;
      for (let channel = 0; channel < 4; channel++) {
        if (read.result[source + channel] !== (inside ? baseline.data[previous + channel] : 0)) return true;
      }
      return false;
    };
    // Find the affected logical cells before reading the much larger backing.
    let left = processed.width;
    let top = processed.height;
    let right = -1;
    let bottom = -1;
    for (let y = 0; y < processed.height; y++) {
      for (let x = 0; x < processed.width; x++) {
        if (!changedAt(x, y)) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    if (right < 0) return canvas;
    const physicalLeft = Math.max(0, copyX + Math.floor((left - offsetX) * scaleX));
    const physicalRight = Math.min(canvas.width, copyX + Math.ceil((right + 1 - offsetX) * scaleX));
    const physicalTop = Math.max(0, copyY + Math.floor((top - offsetY) * scaleY));
    const physicalBottom = Math.min(canvas.height, copyY + Math.ceil((bottom + 1 - offsetY) * scaleY));
    const ctx = context(canvas);
    const bandWidth = physicalRight - physicalLeft;
    const rows = Math.max(1, Math.floor((1024 * 1024) / bandWidth));
    for (let row = physicalTop; row < physicalBottom; row += rows) {
      const bandHeight = Math.min(rows, physicalBottom - row);
      const band = ctx.getImageData(physicalLeft, row, bandWidth, bandHeight);
      for (let y = 0; y < bandHeight; y++) {
        const logicalY = Math.min(processed.height - 1, Math.floor((row + y - copyY + 0.5) / scaleY) + offsetY);
        for (let x = 0; x < bandWidth; x++) {
          const logicalX = Math.min(
            processed.width - 1,
            Math.floor((physicalLeft + x - copyX + 0.5) / scaleX) + offsetX
          );
          if (!changedAt(logicalX, logicalY)) continue;
          const source = (logicalY * processed.width + logicalX) * 4;
          const dest = (y * bandWidth + x) * 4;
          if (read.coverage === undefined) {
            band.data[dest] = read.result[source]!;
            band.data[dest + 1] = read.result[source + 1]!;
            band.data[dest + 2] = read.result[source + 2]!;
            band.data[dest + 3] = read.result[source + 3]!;
            continue;
          }
          if (eraserPaint) {
            const weight = 1 - read.coverage.data[source + 3]! / 255;
            if (!(weight > 0)) continue;
            const kept = (band.data[dest + 3]! / 255) * (1 - weight);
            const total = weight + kept;
            for (let channel = 0; channel < 3; channel++) {
              band.data[dest + channel] = Math.round(
                (eraserPaint[channel]! * weight + band.data[dest + channel]! * kept) / total
              );
            }
            band.data[dest + 3] = Math.round(total * 255);
            continue;
          }
          const alpha = Math.round((band.data[dest + 3]! * read.coverage.data[source + 3]!) / 255);
          band.data[dest + 3] = alpha;
          if (!alpha) band.data.fill(0, dest, dest + 4);
        }
      }
      ctx.putImageData(band, physicalLeft, row);
    }
    return canvas;
  } catch (error) {
    // The caller never receives a grown canvas from a restore that failed; the backing stays its own.
    if (canvas !== backing.canvas) retireCanvas(canvas);
    throw error;
  }
}
