import { retireScratch } from './retire-scratch.ts';

/**
 * A private canvas for a raster the document presentation makes: a document transform, the Small Caps draft and a
 * Background that becomes a layer. Where the browser has no offscreen canvas it is a DOM canvas sized in two steps. One
 * that took part of its size and then refused the rest, or did not take the size it was asked for, is not returned and
 * nobody else could give it back, so it goes back here through the exact receipt before the failure goes on (the failure is
 * not replaced). A canvas that will not empty stays owed to the page, which refuses heavy work beside it until a retry
 * confirms it.
 */
export function createPresentationCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  const safeWidth = Math.max(1, Math.ceil(width));
  const safeHeight = Math.max(1, Math.ceil(height));
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(safeWidth, safeHeight);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    try {
      canvas.width = safeWidth;
      canvas.height = safeHeight;
      if (canvas.width !== safeWidth || canvas.height !== safeHeight) {
        throw new Error('The canvas did not take the size it was asked for');
      }
      return canvas;
    } catch (error) {
      giveBack(canvas);
      throw error;
    }
  }
  throw new Error('No canvas implementation is available for a document transform');
}

function giveBack(canvas: HTMLCanvasElement): void {
  try {
    retireScratch(canvas);
  } catch {
    // The page could not take the receipt: the failure being reported stays.
  }
}
