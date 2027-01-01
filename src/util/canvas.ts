import type { Ctx2D } from '../contexts/general-types.ts';

const RATIO_ATTR = 'data-hidpi-ratio';

/**
 * Writes the backing size of a canvas. Each write of `width` or `height` allocates at once, so growing the width while the old
 * height still holds can ask for far more than either size does (100x4000 to 4000x100 passes through 4000x4000); then the
 * height goes first, and it must have taken before the width grows. One function owns this order, for a resize and for
 * putting an older backing back alike.
 */
export function writeBackingSize(canvas: HTMLCanvasElement, targetWidth: number, targetHeight: number, always = false) {
  // `always` writes each axis even when it already holds: a write clears the pixels and resets the context, which is what putting
  // an older backing back relies on when the size did not change.
  if (!always && canvas.width === targetWidth && canvas.height === targetHeight) return;
  const heightFirst =
    Number.isSafeInteger(targetWidth) &&
    Number.isSafeInteger(targetHeight) &&
    targetHeight >= 0 &&
    targetWidth > canvas.width &&
    targetHeight < canvas.height;
  if (heightFirst) {
    canvas.height = targetHeight;
    if (canvas.height !== targetHeight) throw new Error('Canvas height was not resized before width growth');
  }
  const rewrite = always && !heightFirst;
  if (rewrite || canvas.width !== targetWidth) canvas.width = targetWidth;
  if (rewrite || canvas.height !== targetHeight) canvas.height = targetHeight;
}

export function resizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, ratio = 1) {
  const targetWidth = Math.round(width * ratio);
  const targetHeight = Math.round(height * ratio);

  // Setting width/height resets the context transform to identity
  writeBackingSize(canvas, targetWidth, targetHeight);

  // Always ensure the exact expected transform, at every ratio. Writing width/height resets it, but a
  // resize that leaves the backing store the same size (0.8 -> 1 on a tiny canvas, or 2x -> 1x with a
  // doubled logical size) writes nothing, so a scale from the previous ratio would survive into 1:1
  // painting and disagree with the absent ratio attribute that readback treats as 1x. The check is a
  // read, and only a mismatch writes the transform: the backing pixels are never touched.
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  if (ctx && typeof ctx.getTransform === 'function') {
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
    if (ratio !== 1) canvas.setAttribute?.(RATIO_ATTR, String(ratio));
    else canvas.removeAttribute?.(RATIO_ATTR);
  } catch {
    // Ignore in test environments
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
