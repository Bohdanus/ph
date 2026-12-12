import { stageProcessorInputForTool } from '../contexts/presentation-evaluator.ts';
import type { Layer } from '../contexts/layer-types.ts';
import type { FilterRaster } from '../filters/filter-registry.ts';
import { findToolProcessor } from '../tools/toolProcessors.ts';

/**
 * The straight-alpha RGBA8 raster the `filter` processor would filter for `layer` right now
 * (PEWORK-248): the same staging (`tempUpdateLayer` stages `tmpCanvas ?? bitmap` for the processor's
 * own pixel budget), the same canvas, the same `drawImage` and `getImageData` as `tools/filter.ts`,
 * so a result computed from these bytes in slices is the result the processor would compute, and
 * `takePrecomputedFilterResult` finds the two rasters equal. Throws what staging or the canvas
 * throws (a layer over the budget, no 2D context); the caller reports it as a refusal.
 */
export function readLayerFilterRaster(layer: Layer): FilterRaster {
  const bitmap = layer.tmpCanvas ?? layer.bitmap;
  const processor = findToolProcessor('filter');
  if (!bitmap || !processor) throw new Error('This layer has no pixels to filter.');
  const staged = stageProcessorInputForTool(layer, bitmap, processor);
  const { width, height } = staged.rasterSize;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('A 2D canvas context is required to read the layer.');
  context.drawImage(staged.bitmap, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  return { width, height, data };
}
