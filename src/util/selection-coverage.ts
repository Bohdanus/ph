import {
  createSelectionAlphaMask,
  createSelectionRegionMask,
  getMaskedCopyBounds,
  rasterSelectionRegionBounds,
  selectionPointPathsToContours,
  type SelectionProcessorSnapshot,
} from './selection.ts';
import { MAX_RASTER_SELECTION_PIXELS, readRasterSelectionMask } from './selection-mask.ts';
import type { Point, Pos, SelectionPointPaths, Size } from '../contexts/general-types.ts';

/** A processor's selection snapshot, whose outline may be one contour or several. */
export type CoverageSelection = Omit<SelectionProcessorSnapshot, 'points'> & { points: SelectionPointPaths };

/** The selection's alpha over `bounds`; a pixel outside them has none. */
export type RegionalSelectionMask = { alpha: Uint8Array; bounds: Pos };

/** From here the distance transform reads a feather as unbounded, and a region no longer holds all the whole raster would. */
const UNBOUNDED_FEATHER = 1_000_000;

/** Up to here a coordinate, and its offset into a region, is exact in the canvas rasterizer's single precision. */
const MAX_EXACT_COORDINATE = 2 ** 23;

const isWholeCoordinate = (value: number) => Number.isInteger(value) && Math.abs(value) <= MAX_EXACT_COORDINATE;

/**
 * The outline's four corners, if it is one rectangle on whole pixels with its sides along the axes, wound either way
 * from any corner; `null` for every other outline. Such a rectangle has no partial pixel, so where it is rasterized
 * does not change its coverage.
 */
export function wholePixelRectangle(points: SelectionPointPaths): Point[] | null {
  const contours = selectionPointPathsToContours(points);
  const corners = contours[0];
  if (contours.length !== 1 || corners?.length !== 4) return null;
  if (!corners.every(({ x, y }) => isWholeCoordinate(x) && isWholeCoordinate(y))) return null;

  const [a, b, c, d] = corners as [Point, Point, Point, Point];
  const acrossFirst = a.y === b.y && b.x === c.x && c.y === d.y && d.x === a.x;
  const downFirst = a.x === b.x && b.y === c.y && c.x === d.x && d.y === a.y;
  // Opposite corners differ both ways, or the outline encloses nothing.
  return (acrossFirst || downFirst) && a.x !== c.x && a.y !== c.y ? corners : null;
}

/**
 * The coverage of one rectangle on whole pixels, computed only where it can reach: `null` when it reaches no pixel, and
 * `undefined` for every other selection, and for one reaching more than the selection pixel limit, so that the caller
 * keeps its own whole-raster mask.
 */
export function rectangleSelectionRegion(
  { points, rasterMask, featherRadius = 0, antiAlias = true }: CoverageSelection,
  size: Size
): RegionalSelectionMask | null | undefined {
  if (rasterMask || !(featherRadius >= 0 && featherRadius < UNBOUNDED_FEATHER)) return undefined;
  const corners = wholePixelRectangle(points);
  if (!corners) return undefined;
  const whole = { width: Math.floor(size.width), height: Math.floor(size.height) };
  const reach = getMaskedCopyBounds(corners, featherRadius, whole);
  if (!reach) return null;
  if (reach.width * reach.height > MAX_RASTER_SELECTION_PIXELS) return undefined;
  return createSelectionRegionMask({ points: [corners], featherRadius, antiAlias }, whole);
}

/**
 * `rectangleSelectionRegion` for a processor that indexes its pixels by `size` and replays stored snapshots as they are:
 * only a complete one, over a raster of whole pixels, is read by region.
 */
export function completeRectangleRegion(
  selection: CoverageSelection,
  size: Size
): RegionalSelectionMask | null | undefined {
  const { points, featherRadius, antiAlias } = selection;
  if (!Array.isArray(points) || typeof antiAlias !== 'boolean' || !Number.isFinite(featherRadius)) return undefined;
  if (!Number.isInteger(size.width) || !Number.isInteger(size.height)) return undefined;
  return rectangleSelectionRegion(selection, size);
}

/**
 * The selection's coverage of a `size` raster, `null` when it reaches no pixel of it. A packed selection, or one
 * rectangle on whole pixels, is computed only where it can reach, if that is within the selection pixel limit, however
 * large the raster; anything else keeps the whole-raster mask. Both give the same alpha at every pixel.
 */
export function regionalSelectionMask(selection: CoverageSelection, size: Size): RegionalSelectionMask | null {
  const { rasterMask, featherRadius = 0, antiAlias = true } = selection;
  // Whole pixels, as the whole-raster mask counts them: a fractional size would index the alpha between pixels.
  const whole = { width: Math.floor(size.width), height: Math.floor(size.height) };
  const boundedFeather = featherRadius >= 0 && featherRadius < UNBOUNDED_FEATHER;
  if (
    rasterMask &&
    // A mask placed nowhere (a position that is not a number) reaches nothing on the whole raster and has no region.
    Number.isFinite(rasterMask.x) &&
    Number.isFinite(rasterMask.y) &&
    boundedFeather &&
    readRasterSelectionMask({ width: rasterMask.width, height: rasterMask.height, data: rasterMask.data })
  ) {
    // Sized before anything is allocated: the limit counts the pixels the selection reaches, not those of the raster.
    const reach = rasterSelectionRegionBounds(rasterMask, featherRadius, whole);
    if (!reach) return null;
    if (reach.width * reach.height <= MAX_RASTER_SELECTION_PIXELS) {
      return createSelectionRegionMask({ points: [], rasterMask, featherRadius, antiAlias }, whole);
    }
  }
  const rectangle = rectangleSelectionRegion(selection, size);
  if (rectangle !== undefined) return rectangle;
  return {
    alpha: createSelectionAlphaMask(selection, size, selection),
    bounds: { x: 0, y: 0, ...whole },
  };
}

/** How much of pixel (`x`, `y`) a tool takes, 0..1. With no selection every pixel takes all of it. */
export type SelectionCoverage = (x: number, y: number) => number;

export function selectionCoverage(selection: CoverageSelection | undefined, size: Size): SelectionCoverage {
  if (!selection) return () => 1;
  const mask = regionalSelectionMask(selection, size);
  if (!mask) return () => 0;
  const { alpha, bounds } = mask;
  return (x, y) => {
    const column = x - bounds.x;
    const row = y - bounds.y;
    if (column < 0 || row < 0 || column >= bounds.width || row >= bounds.height) return 0;
    return alpha[row * bounds.width + column]! / 255;
  };
}
