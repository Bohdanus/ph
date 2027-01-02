import { stageProcessorInputForTool } from '../contexts/presentation-evaluator.ts';
import type { Layer } from '../contexts/layer-types.ts';
import { pageView } from '../contexts/open-physical-scope.ts';
import { retireScratch } from '../contexts/retire-scratch.ts';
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
/** Pixels read back per task by {@link readLayerFilterRasterInBands}: about 4 MB, a few milliseconds even on a slow runner. */
export const READ_BAND_PIXELS = 1 << 20;

/** A surface that could not be given back is still there, and reading a whole layer beside it would add to it. */
const owedMemory = () => new Error('Memory from an earlier step could not be freed yet, so the layer was not read.');

/** A sliced filter allocates its whole output next, so a canvas the read could not give back ends it here. */
const refuseOwedMemory = (raster: FilterRaster): FilterRaster => {
  if (pageView().hasUnsettledMemory()) throw owedMemory();
  return raster;
};

/**
 * The staged, drawn layer: the one OffscreenCanvas both readers read back from. Everything that has to see
 * the layer as it is now (staging, the draw) happens here, in one task, so a read in bands afterwards reads
 * a private copy that later edits cannot change. A surface staging made is given back once it is drawn; the
 * layer's own raster, which staging hands through when it makes none, is left alone. The returned canvas is
 * the reader's to give back.
 */
function drawLayerForFilter(layer: Layer): {
  canvas: OffscreenCanvas;
  context: OffscreenCanvasRenderingContext2D;
  width: number;
  height: number;
} {
  const bitmap = layer.tmpCanvas ?? layer.bitmap;
  const processor = findToolProcessor('filter');
  if (!bitmap || !processor) throw new Error('This layer has no pixels to filter.');
  if (pageView().retryUnsettledMemory()) throw owedMemory();
  const staged = stageProcessorInputForTool(layer, bitmap, processor);
  let drawnLayer: ReturnType<typeof drawLayerForFilter>;
  try {
    const { width, height } = staged.rasterSize;
    const canvas = new OffscreenCanvas(width, height);
    let drawn = false;
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('A 2D canvas context is required to read the layer.');
      context.drawImage(staged.bitmap, 0, 0, width, height);
      drawn = true;
      drawnLayer = { canvas, context, width, height };
    } finally {
      if (!drawn) retireScratch(canvas);
    }
  } finally {
    if (staged.bitmap !== bitmap) retireScratch(staged.bitmap as OffscreenCanvas);
  }
  if (pageView().hasUnsettledMemory()) {
    retireScratch(drawnLayer.canvas);
    throw owedMemory();
  }
  return drawnLayer;
}

/** The one readback of the file (the decode-site inventory counts it once): rows `y..y + rows` of the drawn layer. */
function readRows(context: OffscreenCanvasRenderingContext2D, width: number, y: number, rows: number) {
  return context.getImageData(0, y, width, rows).data;
}

export function readLayerFilterRaster(layer: Layer): FilterRaster {
  const { canvas, context, width, height } = drawLayerForFilter(layer);
  let raster: FilterRaster;
  try {
    raster = { width, height, data: readRows(context, width, 0, height) };
  } finally {
    retireScratch(canvas);
  }
  return refuseOwedMemory(raster);
}

/**
 * The same raster as {@link readLayerFilterRaster}, read back a band of whole rows at a time with `yieldBetween`
 * awaited after each band, so no single task holds the page for the whole readback of a 12 MP layer (a 48 MB
 * `getImageData` measured at over 200 ms in one task on a shared macOS runner; CI run 49239384203). The processor
 * compares these bytes with its own whole read, and Chrome 159 with the GPU on converts partial alpha differently in a
 * read of a few thousand pixels (measured up to 4000). So the rows are shared out evenly, with no short band left over:
 * at the default budget every band of a split raster is about half a budget or more. A caller that passes a budget of a
 * few thousand pixels gets no such promise.
 */
export async function readLayerFilterRasterInBands(
  layer: Layer,
  yieldBetween: () => Promise<void>,
  bandPixels: number = READ_BAND_PIXELS,
  signal?: AbortSignal
): Promise<FilterRaster> {
  signal?.throwIfAborted();
  if (!Number.isFinite(bandPixels)) throw new RangeError('bandPixels must be finite');
  const { canvas, context, width, height } = drawLayerForFilter(layer);
  let raster: FilterRaster;
  try {
    const most = Math.max(1, Math.floor(bandPixels / Math.max(1, width)));
    const bands = Math.ceil(height / most);
    // One band is the whole raster, and a readback's array is already the caller's own: no second plane to copy into.
    const single = bands === 1 && width > 0;
    let data: Uint8ClampedArray | null = single ? null : new Uint8ClampedArray(width * height * 4);
    for (let band = 0; band < bands; band++) {
      const y = Math.floor((band * height) / bands);
      const bandHeight = Math.floor(((band + 1) * height) / bands) - y;
      signal?.throwIfAborted();
      const read = readRows(context, width, y, bandHeight);
      if (single) data = read;
      else data!.set(read, y * width * 4);
      signal?.throwIfAborted();
      if (band + 1 < bands) {
        try {
          await yieldBetween();
        } catch (error) {
          // A cancelled run takes precedence over a scheduler rejection.
          signal?.throwIfAborted();
          throw error;
        }
      }
    }
    signal?.throwIfAborted();
    raster = { width, height, data: data! };
  } finally {
    retireScratch(canvas);
  }
  return refuseOwedMemory(raster);
}
