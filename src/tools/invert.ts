import { createSelectionAlphaMask, createSelectionRegionMask } from '../util/selection.ts';
import { MAX_RASTER_SELECTION_PIXELS, readRasterSelectionMask } from '../util/selection-mask.ts';
import { completeRectangleRegion } from '../util/selection-coverage.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type { PositionedRasterSelectionMask, SelectionPointPaths, Size } from '../contexts/general-types.ts';
import type { CreatorToolParams, ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * `Image ▸ Adjustments ▸ Invert` (`Ctrl+I` / `Cmd+I`): a command, not a tool, so it has no
 * options bar and nothing to configure. It commits destructively, as Adobe documents the menu
 * command — "this method makes direct adjustments to the image layer and discards image
 * information" — rather than as a retained adjustment layer.
 */
export type InvertToolArgs = {
  toolName: 'invert';
  /**
   * The active selection, rebased into the staged raster's local coordinates exactly as
   * `FillToolArgs.selection` is, so replay builds the same mask from the stored args alone.
   * Absent, the whole layer is inverted.
   */
  selection?: {
    points: SelectionPointPaths;
    rasterMask?: PositionedRasterSelectionMask;
    featherRadius: number;
    antiAlias: boolean;
  };
};

/**
 * Invert RGB in place, leaving alpha untouched: Adobe's "a pixel … with a value of 255 is changed
 * to 0, and a pixel with a value of 5 is changed to 250", per channel.
 *
 * With a mask, each pixel moves toward its inverse by its selection coverage, so a feathered or
 * anti-aliased edge blends instead of stepping.
 */
export const invertPixels = (data: Uint8ClampedArray, selectionMask: Uint8Array | null): void => {
  for (let pixel = 0, offset = 0; offset < data.length; pixel++, offset += 4) {
    const coverage = selectionMask ? selectionMask[pixel] / 255 : 1;
    if (coverage === 0) continue;

    for (let channel = offset; channel < offset + 3; channel++) {
      const value = data[channel];
      data[channel] = value + (255 - 2 * value) * coverage;
    }
  }
};

/**
 * Whether coverage built over the selection's bounds alone gives the bytes a whole-raster mask gives. Only a readable
 * packed mask does: a polygon is rasterized by the canvas, which is not re-run here at another origin.
 *
 * Not `regionalSelectionMask`: this path indexes `data` by `size`, so it refuses a fractional raster size that one floors.
 */
const hasBoundedCoverage = ({ rasterMask, featherRadius }: NonNullable<InvertToolArgs['selection']>, size: Size) => {
  if (!rasterMask || !Number.isInteger(size.width) || !Number.isInteger(size.height)) return false;
  const { width, height, data, x, y } = rasterMask;
  // From the distance transform's own "infinity" up, a mask with no solid pixel would cover pixels far outside it.
  if (!Number.isFinite(featherRadius) || featherRadius < 0 || featherRadius >= 1_000_000) return false;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !readRasterSelectionMask({ width, height, data })) return false;
  // At least as large as the region, so the helper's pixel limit cannot refuse what the whole mask accepts.
  const reach = 2 * Math.ceil(featherRadius) + 2;
  return Math.min(size.width, width + reach) * Math.min(size.height, height + reach) <= MAX_RASTER_SELECTION_PIXELS;
};

/**
 * Run a pointwise adjustment over a whole raster's `data` with the selection's coverage. Where the coverage is bounded (a
 * packed mask, or one rectangle on whole pixels), `adjust` gets one row of the selected region at a time and the mask
 * covers that region only.
 */
export const adjustSelectedPixels = (
  data: Uint8ClampedArray,
  size: Size,
  selection: InvertToolArgs['selection'],
  adjust: (pixels: Uint8ClampedArray, mask: Uint8Array | null) => void
): void => {
  if (!selection) {
    adjust(data, null);
    return;
  }
  // A readable packed mask never consults the outline, so none is passed.
  const region = hasBoundedCoverage(selection, size)
    ? createSelectionRegionMask({ ...selection, points: [] }, size)
    : completeRectangleRegion(selection, size);
  if (region === undefined) {
    adjust(data, createSelectionAlphaMask(selection, size, selection));
    return;
  }
  if (!region) return;
  const { alpha, bounds } = region;
  for (let row = 0; row < bounds.height; row += 1) {
    const start = ((bounds.y + row) * size.width + bounds.x) * 4;
    const coverage = alpha.subarray(row * bounds.width, (row + 1) * bounds.width);
    adjust(data.subarray(start, start + bounds.width * 4), coverage);
  }
};

export const invert =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const { size } = params;
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d')!;

      if (!('bitmap' in params)) return [canvas];

      ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);
      const imageData = ctx.getImageData(0, 0, size.width, size.height);

      const { selection } = args as unknown as InvertToolArgs;
      adjustSelectedPixels(imageData.data, size, selection, invertPixels);
      ctx.putImageData(imageData, 0, 0);

      return [canvas];
    } catch (error) {
      // No caller receives a canvas the run did not finish.
      releaseCanvas(canvas);
      throw error;
    }
  };
