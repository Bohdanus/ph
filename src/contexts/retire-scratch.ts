import { isKeptForCache, releaseCanvas } from '../util/release-canvas.ts';
import { pageView } from './open-physical-scope.ts';

/**
 * Gives back a raster the caller made for one read. A reset that does not take stays owed to the page, which refuses
 * heavy work until a retry confirms it. Never call it on a borrowed or published canvas: a reset empties it. A canvas a cache keeps
 * handing out (`keepForCache`) is left as it is and owes nothing.
 */
export function retireScratch(canvas: { width: number; height: number }, onSettled?: () => void): boolean {
  // A canvas a cache keeps handing out is not the caller's to give back, and a reset never takes on it: nothing is owed, so the page
  // is not told of an obligation that no retry could ever settle.
  if (isKeptForCache(canvas)) {
    onSettled?.();
    return true;
  }
  return pageView().retire(canvas, () => {
    releaseCanvas(canvas);
    if (canvas.width !== 0 || canvas.height !== 0) return false;
    onSettled?.();
    return true;
  });
}
