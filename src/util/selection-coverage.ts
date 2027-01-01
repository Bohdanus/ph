import { createSelectionAlphaMask, createSelectionRegionMask, type SelectionProcessorSnapshot } from './selection.ts';
import { MAX_RASTER_SELECTION_PIXELS, readRasterSelectionMask } from './selection-mask.ts';
import type { Pos, SelectionPointPaths, Size } from '../contexts/general-types.ts';

/** A processor's selection snapshot, whose outline may be one contour or several. */
export type CoverageSelection = Omit<SelectionProcessorSnapshot, 'points'> & { points: SelectionPointPaths };

/** The selection's alpha over `bounds`; a pixel outside them has none. */
export type RegionalSelectionMask = { alpha: Uint8Array; bounds: Pos };

/**
 * The selection's coverage of a `size` raster, `null` when it reaches no pixel of it. A packed selection is computed
 * only where it can reach; anything else keeps the whole-raster mask. Both give the same alpha at every pixel.
 */
export function regionalSelectionMask(selection: CoverageSelection, size: Size): RegionalSelectionMask | null {
  const { rasterMask } = selection;
  // Whole pixels, as the whole-raster mask counts them: a fractional size would index the alpha between pixels.
  const whole = { width: Math.floor(size.width), height: Math.floor(size.height) };
  if (
    rasterMask &&
    // A mask placed nowhere (a position that is not a number) reaches nothing on the whole raster and has no region.
    Number.isFinite(rasterMask.x) &&
    Number.isFinite(rasterMask.y) &&
    whole.width * whole.height <= MAX_RASTER_SELECTION_PIXELS &&
    readRasterSelectionMask({ width: rasterMask.width, height: rasterMask.height, data: rasterMask.data })
  ) {
    const { featherRadius = 0, antiAlias = true } = selection;
    return createSelectionRegionMask({ points: [], rasterMask, featherRadius, antiAlias }, whole);
  }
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
