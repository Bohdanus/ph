import { createSelectionAlphaMask } from '../util/selection.ts';
import { regionalSelectionMask } from '../util/selection-coverage.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import {
  applyFilterStackV2InPlace,
  readStoredFilterStack,
  type FilterAlgorithmRun,
  type StoredFilterStack,
} from '../filters/filter-contract.ts';
import { takePrecomputedFilterResult } from '../filters/precomputed-filter-result.ts';
import {
  filterStackNeedsGpu,
  requireGpuForRaster,
  runFilterAlgorithm,
  runFilterStackV1OnGpu,
} from '../filters/gpu-filter-dispatch.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type { PositionedRasterSelectionMask, SelectionPointPaths } from '../contexts/general-types.ts';
import type { CreatorToolParams, ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * `Filter ▸ Filter Gallery`: an ordered stack of filters applied to the active layer, previewed
 * live and committed as one raster history state on Apply. Like Invert and Curves it is
 * destructive once applied; the stack is not retained on the layer as a smart filter.
 */
export type FilterToolArgs = {
  toolName: 'filter';
  /**
   * Version 1 (Invert, which the Filter Gallery still writes) or version 2 (`filter-contract.ts`).
   * Read strictly on every run: a stack this build cannot reproduce throws, so preview, Apply and
   * replay never show the unfiltered layer as if it had been filtered.
   */
  stack: StoredFilterStack;
  /**
   * The active selection, rebased into the staged raster's local coordinates exactly as
   * `InvertToolArgs.selection` is, so replay builds the same mask from the stored args alone.
   * Absent, the whole layer is filtered.
   */
  selection?: {
    points: SelectionPointPaths;
    rasterMask?: PositionedRasterSelectionMask;
    featherRadius: number;
    antiAlias: boolean;
  };
};

/** Which implementation produced the last result, for diagnostics and tests. */
export type FilterBackend = 'webgl2' | 'cpu';
let lastBackend: FilterBackend | null = null;
export const getLastFilterBackend = (): FilterBackend | null => lastBackend;

/**
 * The strict check of stored filter args, without running them: the durable history converter calls
 * it so a stack this build cannot reproduce is reported against its own history entry.
 */
export const validateFilterToolArgs = (args: ToolArgs): void => {
  readStoredFilterStack((args as unknown as FilterToolArgs).stack);
};

/** A selection that reaches no pixel of the raster: an empty region, not the absence of a selection. */
const NOTHING_SELECTED = { alpha: new Uint8Array(0), bounds: { x: 0, y: 0, width: 0, height: 0 } };

/**
 * Synchronous, as every tool processor must be: preview (`tempUpdateLayer`), commit and history
 * replay all destructure the returned tuple immediately.
 *
 * The stack is read strictly (`readStoredFilterStack`): an unknown version, type or algo, or a bad
 * parameter, throws a `FilterContractError` naming the entry, and no pixels are returned.
 *
 * GPU only (PEWORK-1027): version 1 (Invert) and every version 2 filter with a GPU form run on the
 * GPU or throw a `FilterGpuUnavailableError` naming why (`filters/gpu-filter-dispatch.ts`); the CPU
 * functions are test oracles and are never called for them. A throw here fails the preview, the
 * commit or the history navigation closed, so nothing unfiltered is shown or recorded as filtered.
 *
 * Version 2 runs each filter through `runFilterAlgorithm`: the GPU form, or, for a filter with no GPU
 * form (Box Blur, the sliced studio filters on replay), its CPU function; the whole raster is filtered and the selection is
 * applied once, as premultiplied masked replacement. `lastBackend` is `webgl2` only when every
 * enabled filter ran on the GPU. A filter whose dialog already ran it in slices (Median, Surface
 * Blur, Dust and Scratches) hands its bytes over once through `precomputed-filter-result.ts`, which
 * checks them against this exact raster; replay and redo have no such entry and run the reference.
 */
export const filter =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const { size } = params;
    const { selection, stack: stored } = args as unknown as FilterToolArgs;
    const stack = 'bitmap' in params ? readStoredFilterStack(stored) : null;
    // A GPU refusal before any staging: no canvas or pixel copy is made for a run that cannot happen.
    if (stack && filterStackNeedsGpu(stack)) requireGpuForRaster(size.width, size.height);
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');

      if (!stack || !('bitmap' in params)) return [canvas];
      if (!ctx) throw new Error('A 2D canvas context is required for filtering');

      ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);
      if (!stack.filters.some((entry) => entry.enabled)) return [canvas];

      const imageData = ctx.getImageData(0, 0, size.width, size.height);
      if (stack.version === 2) {
        // Only where the selection can reach (PEWORK-2070); the filters below still read the whole raster.
        const selected = selection ? (regionalSelectionMask(selection, size) ?? NOTHING_SELECTED) : null;
        const backends = new Set<FilterBackend>();
        const run: FilterAlgorithmRun = (algorithm, raster, filterParams, edge) => {
          // A result the filter's dialog computed ahead, in slices, for exactly this algorithm,
          // these parameters and these bytes (PEWORK-248); anything else is a miss and runs below.
          const precomputed = takePrecomputedFilterResult(algorithm, raster, filterParams);
          if (precomputed) {
            backends.add('cpu');
            return precomputed;
          }
          const { pixels, backend } = runFilterAlgorithm(algorithm, raster, filterParams, edge);
          backends.add(backend);
          return pixels;
        };
        const mask = selected?.alpha ?? null;
        applyFilterStackV2InPlace(imageData.data, size.width, size.height, stack, mask, run, selected?.bounds);
        lastBackend = backends.size === 1 && backends.has('webgl2') ? 'webgl2' : 'cpu';
        ctx.putImageData(imageData, 0, 0);
        return [canvas];
      }

      const selectionMask = selection ? createSelectionAlphaMask(selection, size, selection) : null;
      imageData.data.set(runFilterStackV1OnGpu(imageData.data, size.width, size.height, stack, selectionMask));
      lastBackend = 'webgl2';

      ctx.putImageData(imageData, 0, 0);
      return [canvas];
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  };
