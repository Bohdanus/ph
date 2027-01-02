/**
 * The order and the cost of resizing a canvas backing. A canvas reallocates on every write of `width` or `height`, so a
 * resize that changes both passes through a backing that has the new size on one axis and the old on the other. The rule is
 * the one `resizeCanvas` applies (PEWORK-2164): when the width grows while the height shrinks, the height is written first,
 * so that 100x400 to 300x150 passes through 100x150 and not through 300x400. Every other resize writes the width first, and
 * its mixed backing is never larger than the larger of the two ends. One helper states it, so that putting the old pixels
 * back writes in the same order and the reservation made before the first destructive write covers what both directions pass
 * through.
 */
export type BackingSize = Readonly<{ width: number; height: number }>;

const bytesOf = ({ width, height }: BackingSize): number => width * height * 4;

/** The height goes first exactly when the width grows and the height shrinks, as in `resizeCanvas`. */
export function resizeHeightFirst(current: BackingSize, next: BackingSize): boolean {
  return next.width > current.width && next.height < current.height;
}

/** The largest backing a resize from `current` to `next` passes through, in the order `resizeHeightFirst` chooses. */
export function resizeBackingPeakBytes(current: BackingSize, next: BackingSize): number {
  if (current.width === next.width || current.height === next.height) return bytesOf(next);
  const between = resizeHeightFirst(current, next)
    ? { width: current.width, height: next.height }
    : { width: next.width, height: current.height };
  return Math.max(bytesOf(next), bytesOf(between));
}
