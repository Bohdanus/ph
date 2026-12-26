/**
 * Gives back the backing store of a canvas the caller made. It never throws, so the caller's own answer or error stands:
 * each side is tried, and what cannot be reset is left to the garbage collector.
 */
export const releaseCanvas = (canvas: { width: number; height: number }) => {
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
