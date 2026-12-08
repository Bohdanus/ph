import type { Ctx2D } from '../contexts/general-types.ts';

const RATIO_ATTR = 'data-hidpi-ratio';

/**
 * Downsample a HiDPI bitmap to document resolution using center-pixel sampling.
 * Matches the algorithm in `downsampleCanvasBacking` (e2e/helpers/file-roundtrip.spec.ts).
 * This ensures export rendering produces the same document pixels as the test verification.
 */
export function downsampleBitmapToDocumentResolution(
  bitmap: HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement,
  documentWidth: number,
  documentHeight: number
): HTMLCanvasElement {
  const backingWidth = bitmap.width;
  const backingHeight = bitmap.height;

  const scale = Math.round(backingWidth / documentWidth); // Assume uniform integer scale

  if (scale <= 1) {
    // Already at document resolution or smaller - return as canvas
    if (bitmap instanceof HTMLCanvasElement) return bitmap;
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    return canvas;
  }

  const offset = Math.floor(scale / 2);

  // Create a temporary canvas to read the bitmap pixels
  const tempCanvas = document.createElement('canvas');
  tempCanvas.width = backingWidth;
  tempCanvas.height = backingHeight;
  const tempCtx = tempCanvas.getContext('2d')!;
  tempCtx.drawImage(bitmap, 0, 0);
  const srcData = tempCtx.getImageData(0, 0, backingWidth, backingHeight);

  // Create output canvas at document resolution
  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = documentWidth;
  dstCanvas.height = documentHeight;
  const dstCtx = dstCanvas.getContext('2d')!;
  const dstData = dstCtx.createImageData(documentWidth, documentHeight);

  // Center-pixel sampling: sample at (x*scale + offset, y*scale + offset)
  for (let y = 0; y < documentHeight; y++) {
    for (let x = 0; x < documentWidth; x++) {
      const srcX = x * scale + offset;
      const srcY = y * scale + offset;
      const srcIdx = (srcY * backingWidth + srcX) * 4;
      const dstIdx = (y * documentWidth + x) * 4;
      dstData.data[dstIdx] = srcData.data[srcIdx];
      dstData.data[dstIdx + 1] = srcData.data[srcIdx + 1];
      dstData.data[dstIdx + 2] = srcData.data[srcIdx + 2];
      dstData.data[dstIdx + 3] = srcData.data[srcIdx + 3];
    }
  }

  dstCtx.putImageData(dstData, 0, 0);
  return dstCanvas;
}

export function resizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, ratio = 1) {
  const targetWidth = Math.round(width * ratio);
  const targetHeight = Math.round(height * ratio);

  const needsResize = canvas.width !== targetWidth || canvas.height !== targetHeight;

  if (needsResize) {
    // Setting width/height resets the context transform to identity
    if (canvas.width !== targetWidth) canvas.width = targetWidth;
    if (canvas.height !== targetHeight) canvas.height = targetHeight;
  }

  // Always ensure the correct transform is applied when ratio differs from 1.
  // If the canvas was already at the right size but the transform was lost
  // (e.g., external code called setTransform), we need to reapply it.
  if (ratio !== 1) {
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.getTransform === 'function') {
      // Check if the current transform matches the expected scale
      const transform = ctx.getTransform();
      if (
        transform.a !== ratio ||
        transform.b !== 0 ||
        transform.c !== 0 ||
        transform.d !== ratio ||
        transform.e !== 0 ||
        transform.f !== 0
      ) {
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      }
    }
    try {
      canvas.setAttribute?.(RATIO_ATTR, String(ratio));
    } catch {
      // Ignore in test environments
    }
  } else {
    // Ratio is 1: the width/height assignment above already reset the transform
    // to identity. Just remove the HiDPI attribute.
    try {
      canvas.removeAttribute?.(RATIO_ATTR);
    } catch {
      // Ignore in test environments
    }
  }
}

/**
 * Clear the backing-store rectangle under an identity transform.
 * The active clipping region still limits the cleared area.
 */
export function clearCanvasBackingStore(ctx: Ctx2D) {
  ctx.save();
  try {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  } finally {
    ctx.restore();
  }
}

export function resetOverlayAlpha(ctx: Ctx2D) {
  ctx.globalAlpha = 1;
}
