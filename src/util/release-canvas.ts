/** Canvases a cache still hands out. Whoever receives one did not make it. */
const cacheOwned = new WeakSet<object>();

/** Marks a canvas a cache keeps handing out, so that no receiver can give its backing store back. */
export const keepForCache = <T extends object>(canvas: T): T => {
  cacheOwned.add(canvas);
  return canvas;
};

/** Whether a cache keeps handing this canvas out: nobody who receives it owes its backing back. */
export const isKeptForCache = (canvas: object): boolean => cacheOwned.has(canvas);

/**
 * Gives back the backing store of a canvas the caller made. A canvas a cache keeps is left as it is. It never throws, so the caller's own answer or error stands:
 * each side is tried, and what cannot be reset is left to the garbage collector.
 */
export const releaseCanvas = (canvas: { width: number; height: number }) => {
  if (isKeptForCache(canvas)) return;
  try {
    canvas.width = 0;
  } catch {
    // The other side is still worth trying.
  }
  try {
    canvas.height = 0;
  } catch {
    // Left to the garbage collector.
  }
};
