// What a tool does before it stages or reads a raster of its own, and with what it made for that read.
import { pageView } from '../../contexts/open-physical-scope.ts';
import type { RasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';

/**
 * The page's memory owner for one read, or null during a release, an Open, a topology command, other heavy work, or while
 * earlier memory is still owed. The caller releases it once its edit is committed or given up.
 */
export const admitToolRead = (label: string) => (pageView().releaseExecuting() ? null : pageView().holdHeavy(label));

/** What a tool shows when the page refused its read. */
export const busyToolRefusal = (tool: string): RasterCommandRefusal =>
  Object.freeze({
    code: 'over-memory-budget',
    message: `${tool} could not start while other work is using memory. Nothing was changed. Try again.`,
  });

/** A raster made for one read. A reset that fails stays owed to the page, which refuses heavy work until it is confirmed. */
export const retireScratch = (canvas: { width: number; height: number }) => {
  pageView().retire(canvas, () => {
    releaseCanvas(canvas);
    return canvas.width === 0 && canvas.height === 0;
  });
};
