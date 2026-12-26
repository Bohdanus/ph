/**
 * Gives back the backing store of a canvas the caller made and does not keep. It never throws and tries each side on
 * its own, so a refused reset neither replaces the failure the caller is reporting nor leaves the other side holding
 * its memory, and a loop over several canvases (`made.forEach(retireCanvas)`) cannot stop at the first refusal. When
 * a reset is refused, garbage collection remains the final owner. Never call it on a canvas that was published or
 * borrowed: a reset empties it.
 */
export function retireCanvas(canvas: { width: number; height: number }): void {
  try {
    canvas.width = 0;
  } catch {
    // The other side is still worth trying.
  }
  try {
    canvas.height = 0;
  } catch {
    // Garbage collection remains the final owner.
  }
}
