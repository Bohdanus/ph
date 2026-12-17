/**
 * PEWORK-1026: the detector input contract and its exact inverse.
 *
 * The detector sees an upright raster R made from the document by three steps, applied to continuous pixel-edge
 * coordinates (pixel (i, j) is the square [i, i + 1] x [j, j + 1]):
 *
 *   1. crop:    local = doc - (crop.x, crop.y)                     local grid is crop.width (w) x crop.height (h)
 *   2. orient:  upright = O(local), EXIF meaning (the transform that displays the stored grid upright):
 *                 1 (x, y)          2 (w - x, y)      3 (w - x, h - y)  4 (x, h - y)       upright grid w x h
 *                 5 (y, x)          6 (h - y, x)      7 (h - y, w - x)  8 (y, w - x)       upright grid h x w
 *               (6 = rotate 90 degrees clockwise, 8 = 90 counter-clockwise, 5 = transpose, 7 = transverse)
 *   3. resize:  raster = (upright.x * rasterWidth / ow, upright.y * rasterHeight / oh), (ow, oh) the upright size
 *
 * `rasterToDocument` undoes the three steps in reverse order. Every orientation map is a bijection of the closed
 * rectangle onto the closed rectangle, so the round trip is exact up to floating-point rounding of the resize.
 */
import type { Point } from '../../../../contexts/general-types.ts';
import { isRasterSelectionSizeWithinBudget } from '../../../../util/selection-mask.ts';
import type { DetectorInputTransform, ExifOrientation } from './types.ts';

/** Whether this orientation swaps the axes (the upright grid is h x w). */
export const swapsAxes = (orientation: ExifOrientation): boolean => orientation >= 5;

/** Map a point of a w x h stored grid to the upright grid (EXIF orientation semantics). */
export function orientPoint(point: Point, w: number, h: number, orientation: ExifOrientation): Point {
  const { x, y } = point;
  switch (orientation) {
    case 1:
      return { x, y };
    case 2:
      return { x: w - x, y };
    case 3:
      return { x: w - x, y: h - y };
    case 4:
      return { x, y: h - y };
    case 5:
      return { x: y, y: x };
    case 6:
      return { x: h - y, y: x };
    case 7:
      return { x: h - y, y: w - x };
    case 8:
      return { x: y, y: w - x };
  }
}

/** Exact inverse of `orientPoint`: a point of the upright grid back to the w x h stored grid. */
export function unorientPoint(point: Point, w: number, h: number, orientation: ExifOrientation): Point {
  const { x, y } = point;
  switch (orientation) {
    case 1:
      return { x, y };
    case 2:
      return { x: w - x, y };
    case 3:
      return { x: w - x, y: h - y };
    case 4:
      return { x, y: h - y };
    case 5:
      return { x: y, y: x };
    case 6:
      // forward: x' = h - y, y' = x
      return { x: y, y: h - x };
    case 7:
      // forward: x' = h - y, y' = w - x
      return { x: w - y, y: h - x };
    case 8:
      // forward: x' = y, y' = w - x
      return { x: w - y, y: x };
  }
}

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Check a transform supplied by the capture port. Never throws. Returns a detail string on refusal, null when valid:
 * integer document and raster sizes within the selection budget, an integer crop inside the document, and an
 * orientation in 1..8.
 */
export function checkDetectorInputTransform(transform: DetectorInputTransform): string | null {
  try {
    const { documentWidth, documentHeight, crop, orientation, rasterWidth, rasterHeight } = transform;
    if (!isPositiveSafeInteger(documentWidth) || !isPositiveSafeInteger(documentHeight)) return 'document size';
    if (!isRasterSelectionSizeWithinBudget(documentWidth, documentHeight)) return 'document over budget';
    if (!isPositiveSafeInteger(rasterWidth) || !isPositiveSafeInteger(rasterHeight)) return 'raster size';
    if (!isRasterSelectionSizeWithinBudget(rasterWidth, rasterHeight)) return 'raster over budget';
    if (typeof orientation !== 'number' || !Number.isInteger(orientation) || orientation < 1 || orientation > 8) {
      return 'orientation';
    }
    if (!crop || typeof crop !== 'object') return 'crop';
    const { x, y, width, height } = crop;
    if (!isNonNegativeSafeInteger(x) || !isNonNegativeSafeInteger(y)) return 'crop origin';
    if (!isPositiveSafeInteger(width) || !isPositiveSafeInteger(height)) return 'crop size';
    if (x + width > documentWidth || y + height > documentHeight) return 'crop outside document';
    return null;
  } catch {
    return 'unreadable';
  }
}

function uprightSize(transform: DetectorInputTransform): { width: number; height: number } {
  const { crop, orientation } = transform;
  return swapsAxes(orientation)
    ? { width: crop.height, height: crop.width }
    : { width: crop.width, height: crop.height };
}

/** Document point -> detector raster point (the forward contract; used by fixtures and overlays). */
export function documentToRaster(point: Point, transform: DetectorInputTransform): Point {
  const { crop, orientation, rasterWidth, rasterHeight } = transform;
  const upright = orientPoint({ x: point.x - crop.x, y: point.y - crop.y }, crop.width, crop.height, orientation);
  const size = uprightSize(transform);
  return { x: (upright.x * rasterWidth) / size.width, y: (upright.y * rasterHeight) / size.height };
}

/** Detector raster point -> document point: the exact inverse of `documentToRaster`. */
export function rasterToDocument(point: Point, transform: DetectorInputTransform): Point {
  const { crop, orientation, rasterWidth, rasterHeight } = transform;
  const size = uprightSize(transform);
  const upright = { x: (point.x * size.width) / rasterWidth, y: (point.y * size.height) / rasterHeight };
  const local = unorientPoint(upright, crop.width, crop.height, orientation);
  return { x: local.x + crop.x, y: local.y + crop.y };
}

/** Normalized detector coordinates (MediaPipe convention) -> document point. */
export function normalizedToDocument(point: Point, transform: DetectorInputTransform): Point {
  return rasterToDocument({ x: point.x * transform.rasterWidth, y: point.y * transform.rasterHeight }, transform);
}
