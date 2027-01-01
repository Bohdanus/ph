import { releaseCanvas } from '../util/release-canvas.ts';
import { pageView } from './open-physical-scope.ts';

/**
 * Gives back a raster the caller made for one read. A reset that does not take stays owed to the page, which refuses
 * heavy work until a retry confirms it. Never call it on a borrowed or published canvas: a reset empties it.
 */
export function retireScratch(canvas: { width: number; height: number }, onSettled?: () => void): boolean {
  return pageView().retire(canvas, () => {
    releaseCanvas(canvas);
    if (canvas.width !== 0 || canvas.height !== 0) return false;
    onSettled?.();
    return true;
  });
}
