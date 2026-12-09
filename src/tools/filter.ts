import { createSelectionAlphaMask } from '../util/selection.ts';
import { activeFilters, applyFilterStackCpu, normalizeFilterStack, type FilterStack } from '../filters/filter-stack.ts';
import { getWebGL2FilterRunner } from '../filters/webgl2-filter-runner.ts';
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
  stack: FilterStack;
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
 * Synchronous, as every tool processor must be: preview (`tempUpdateLayer`), commit and history
 * replay all destructure the returned tuple immediately.
 *
 * The GPU path runs where WebGL2 exists; the CPU reference runs otherwise. The two are byte-identical
 * by construction and by test, so the committed pixels do not depend on which device replays them.
 * A GPU failure (lost context, a driver that refuses the program) falls back to the CPU rather than
 * returning the unfiltered input as if it had succeeded.
 */
export const filter =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const { size } = params;
    const canvas = new OffscreenCanvas(size.width, size.height);
    const ctx = canvas.getContext('2d')!;

    if (!('bitmap' in params)) return [canvas];

    ctx.drawImage(params.bitmap, 0, 0, size.width, size.height);

    const { selection, stack: stored } = args as unknown as FilterToolArgs;
    const stack = normalizeFilterStack(stored);
    if (activeFilters(stack).length === 0) return [canvas];

    const imageData = ctx.getImageData(0, 0, size.width, size.height);
    const selectionMask = selection ? createSelectionAlphaMask(selection, size, selection) : null;

    let result: Uint8ClampedArray | null = null;
    const runner = getWebGL2FilterRunner();
    if (runner) {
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
