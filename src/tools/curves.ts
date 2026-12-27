import { createSelectionAlphaMask } from '../util/selection.ts';
import {
  applyCurvesLuts,
  buildCurvesLuts,
  isIdentityCurves,
  normalizeCurvesAdjustment,
} from '../util/curves-adjust.ts';
import type { CurvesAdjustment } from '../util/curves-adjust.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type { PositionedRasterSelectionMask, SelectionPointPaths } from '../contexts/general-types.ts';
import type { CreatorToolParams, ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * `Image ▸ Adjustments ▸ Curves`. Like Invert it commits destructively to the layer's pixels, as
 * Adobe documents the menu command, rather than as a retained adjustment layer.
 */
export type CurvesToolArgs = {
  toolName: 'curves';
  curves: CurvesAdjustment;
  /**
   * The active selection, rebased into the staged raster's local coordinates exactly as
   * `InvertToolArgs.selection` is, so replay builds the same mask from the stored args alone.
   * Absent, the whole layer is adjusted.
   */
  selection?: {
    points: SelectionPointPaths;
    rasterMask?: PositionedRasterSelectionMask;
    featherRadius: number;
    antiAlias: boolean;
  };
};

export const curves =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const { size } = params;
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d')!;

      if (!('bitmap' in params)) return [canvas];

      ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);

      const { selection, curves: stored } = args as unknown as CurvesToolArgs;
      const adjustment = normalizeCurvesAdjustment(stored);
      if (isIdentityCurves(adjustment)) return [canvas];

      const imageData = ctx.getImageData(0, 0, size.width, size.height);
      const selectionMask = selection ? createSelectionAlphaMask(selection, size, selection) : null;

      applyCurvesLuts(imageData.data, buildCurvesLuts(adjustment), selectionMask);
      ctx.putImageData(imageData, 0, 0);

      return [canvas];
    } catch (error) {
      // No caller receives a canvas the run did not finish.
      releaseCanvas(canvas);
      throw error;
    }
  };
