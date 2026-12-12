import { createSelectionAlphaMask } from '../util/selection.ts';
import { applyFilterStackCpu } from '../filters/filter-stack.ts';
import {
  applyFilterStackV2,
  readStoredFilterStack,
  type FilterAlgorithmRun,
  type StoredFilterStack,
} from '../filters/filter-contract.ts';
import { takePrecomputedFilterResult } from '../filters/precomputed-filter-result.ts';
import { FilterShaderError, getWebGL2FilterRunner } from '../filters/webgl2-filter-runner.ts';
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

/**
 * One filter's algorithm on the GPU when it has a GPU form and WebGL2 runs, and on its CPU reference
 * otherwise. A `FilterShaderError` (no program, a raster over the texture limit, a lost context)
 * falls back to the CPU from the same untouched input, so the bytes are the reference's either way.
 * Any other error is the algorithm's own (an out-of-range parameter) and is not caught.
 */
export const runFilterOnGpuOrCpu = (
  ...[algorithm, raster, params, edge]: Parameters<FilterAlgorithmRun>
): { pixels: Uint8ClampedArray; backend: FilterBackend } => {
  const gpu = algorithm.gpu;
  const runner = gpu ? getWebGL2FilterRunner() : null;
  // The GPU limits each side of a texture, not the pixel count, so a wide or tall layer well inside
  // the whole-layer budget (25000 x 1000 is 25 million pixels) can still be one it cannot take. That
  // is expected, not a fault: it goes straight to the CPU reference, with no error reported.
  if (gpu && runner && raster.width <= runner.maxTextureSize && raster.height <= runner.maxTextureSize) {
    try {
      const pixels =
        'fragmentShader' in gpu
          ? runner.runFragment(raster.data, raster.width, raster.height, gpu.fragmentShader)
          : gpu.run(runner, raster, params);
      return { pixels, backend: 'webgl2' };
    } catch (error) {
      if (!(error instanceof FilterShaderError)) throw error;
      console.error('The WebGL2 filter path failed; using the CPU reference', error);
    }
  }
  return { pixels: algorithm.cpu(raster, params, edge), backend: 'cpu' };
};

/**
 * Synchronous, as every tool processor must be: preview (`tempUpdateLayer`), commit and history
 * replay all destructure the returned tuple immediately.
 *
 * The stack is read strictly (`readStoredFilterStack`): an unknown version, type or algo, or a bad
 * parameter, throws a `FilterContractError` naming the entry, and no pixels are returned.
 *
 * Version 1 keeps its own path, byte for byte: the GPU runs where WebGL2 exists and the CPU reference
 * otherwise, the two byte-identical by construction and by test, so the committed pixels do not
 * depend on which device replays them. A GPU failure (lost context, a driver that refuses the
 * program) falls back to the CPU rather than returning the unfiltered input as if it had succeeded.
 *
 * Version 2 runs each filter's registered GPU form where WebGL2 runs (`runFilterOnGpuOrCpu`) and its
 * CPU reference otherwise, the two byte-identical; the whole raster is filtered and the selection is
 * applied once, as premultiplied masked replacement. `lastBackend` is `webgl2` only when every
 * enabled filter ran on the GPU. A filter whose dialog already ran it in slices (Median, Surface
 * Blur, Dust and Scratches) hands its bytes over once through `precomputed-filter-result.ts`, which
 * checks them against this exact raster; replay and redo have no such entry and run the reference.
 */
export const filter =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const { size } = params;
    const canvas = new OffscreenCanvas(size.width, size.height);
    const ctx = canvas.getContext('2d')!;

    if (!('bitmap' in params)) return [canvas];

    const { selection, stack: stored } = args as unknown as FilterToolArgs;
    const stack = readStoredFilterStack(stored);

    ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);
    if (!stack.filters.some((entry) => entry.enabled)) return [canvas];

    const imageData = ctx.getImageData(0, 0, size.width, size.height);
    const selectionMask = selection ? createSelectionAlphaMask(selection, size, selection) : null;

    if (stack.version === 2) {
      const backends = new Set<FilterBackend>();
      const run: FilterAlgorithmRun = (algorithm, raster, filterParams, edge) => {
        // A result the filter's dialog computed ahead, in slices, for exactly this algorithm,
        // these parameters and these bytes (PEWORK-248); anything else is a miss and runs below.
        const precomputed = takePrecomputedFilterResult(algorithm, raster, filterParams);
        if (precomputed) {
          backends.add('cpu');
          return precomputed;
        }
        const { pixels, backend } = runFilterOnGpuOrCpu(algorithm, raster, filterParams, edge);
        backends.add(backend);
        return pixels;
      };
      imageData.data.set(applyFilterStackV2(imageData.data, size.width, size.height, stack, selectionMask, run));
      lastBackend = backends.size === 1 && backends.has('webgl2') ? 'webgl2' : 'cpu';
      ctx.putImageData(imageData, 0, 0);
      return [canvas];
    }

    let result: Uint8ClampedArray | null = null;
    const runner = getWebGL2FilterRunner();
    // The GPU limits each side of a texture, not the pixel count, so a wide or tall layer well
    // inside the whole-layer budget (25000 x 1000 is 25 million pixels) can still be one the GPU
    // cannot take. That is expected, not a fault: it goes straight to the CPU reference, which
    // produces the same bytes, without reporting an error for what is an ordinary layer.
    if (runner && size.width <= runner.maxTextureSize && size.height <= runner.maxTextureSize) {
      try {
        result = runner.run(imageData.data, size.width, size.height, stack, selectionMask);
        lastBackend = 'webgl2';
      } catch (error) {
        console.error('The WebGL2 filter path failed; using the CPU reference', error);
        result = null;
      }
    }
    if (!result) {
      applyFilterStackCpu(imageData.data, stack, selectionMask);
      lastBackend = 'cpu';
    } else {
      imageData.data.set(result);
    }

    ctx.putImageData(imageData, 0, 0);
    return [canvas];
  };
