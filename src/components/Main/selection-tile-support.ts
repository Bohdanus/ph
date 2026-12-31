import type { Point, Size } from '../../contexts/general-types.ts';
import type { PaintSelectionSnapshot } from '../../tools/draw.ts';
import { isCanonicalRasterSelectionMask } from '../../util/selection-mask.ts';

/** A rectangle in document space outside which a captured selection has no coverage. */
export type SelectionSupport = Readonly<{ left: number; top: number; right: number; bottom: number }>;

// Past these limits the rasterizer's own precision and distance arithmetic are not worth reasoning about.
const MAX_SUPPORT_COORDINATE = 2 ** 20;
const MAX_SUPPORT_FEATHER = 2 ** 16;

function hasUsableCoordinate(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_SUPPORT_COORDINATE;
}

/** The corners of the geometry `createSelectionMaskCanvas` rasterizes, or `null` when that is not certain. */
function geometryCorners({ rasterMask, points }: PaintSelectionSnapshot): readonly Point[] | null {
  if (rasterMask) {
    const { x, y, width, height, data } = rasterMask;
    // A malformed packed mask falls back to the polygon inside the rasterizer. That path stays unculled.
    if (!isCanonicalRasterSelectionMask({ width, height, data })) return null;
    return [
      { x, y },
      { x: x + width, y: y + height },
    ];
  }
  if (!points.every((contour) => contour.every(({ x, y }) => hasUsableCoordinate(x) && hasUsableCoordinate(y)))) {
    return null;
  }
  return points.filter((contour) => contour.length >= 3).flat();
}

/**
 * The conservative coverage support of a captured selection, feather and antialias spread included.
 * `null` means unknown: the caller must build the mask everywhere.
 */
export function paintSelectionSupport(selection: PaintSelectionSnapshot): SelectionSupport | null {
  const { featherRadius, antiAlias } = selection;
  if (!Number.isFinite(featherRadius) || featherRadius > MAX_SUPPORT_FEATHER) return null;

  const corners = geometryCorners(selection);
  if (!corners || corners.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const { x, y } of corners) {
    if (!hasUsableCoordinate(x) || !hasUsableCoordinate(y)) return null;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  // The rasterizer's own padding, plus one guard pixel for fractional origins and edge sampling.
  const spread = Math.max(antiAlias === false ? 0 : 1, Math.ceil(featherRadius)) + 1;
  return {
    left: Math.floor(minX) - spread,
    top: Math.floor(minY) - spread,
    right: Math.ceil(maxX) + spread,
    bottom: Math.ceil(maxY) + spread,
  };
}

/** Whether every pixel of a tile at `origin` (document space) is certain to have zero selection coverage. */
export function isTileOutsideSupport(support: SelectionSupport, origin: Point, size: Size): boolean {
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y)) return false;
  return (
    origin.x + size.width <= support.left ||
    origin.x >= support.right ||
    origin.y + size.height <= support.top ||
    origin.y >= support.bottom
  );
}
