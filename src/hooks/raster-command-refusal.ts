import type { Layer, LayersRecord } from '../contexts/layer-types.ts';
import { getProcessorRasterSize, processorPresentationBounds } from '../contexts/presentation-evaluator.ts';
import { findToolProcessor } from '../tools/toolProcessors.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';

/**
 * Why `Image ▸ Adjustments ▸ Invert`, `Image ▸ Adjustments ▸ Curves`, `Filter ▸ Filter Gallery` and
 * the filter commands (`Filter ▸ Blur ▸ Gaussian Blur…`, which run the `filter` processor and name
 * themselves with `label`) cannot change the active layer, as a code the tests assert and a sentence
 * the user reads.
 *
 * The three commands share one write path (`updateLayerByTool`) and one set of refusals, so the
 * reasons live here once instead of three times. `rasterCommandRefusal` answers before anything
 * runs, which is what lets a panel disable Apply with its reason and the menu disable Invert with
 * its reason. The two failure codes cover what can only be known by trying: staging the layer for
 * the selection mask, and the commit itself, which reports nothing but `false`.
 *
 * The background (bedrock) layer is not refused. As in Photoshop, these three commands edit the
 * Background's pixels in place and it stays the Background: one `TOOL_ACTION`, replayed on top of
 * the layer's original source (operator decision of 2026-12-11, recorded in
 * `docs/HISTORY-MIGRATION.md`, "Operator rulings").
 */
export type RasterCommand = 'invert' | 'curves' | 'filter';

export type RasterCommandRefusalCode =
  | 'no-layer'
  | 'no-pixels'
  | 'over-pixel-limit'
  | 'needs-gpu'
  | 'selection-over-pixel-limit'
  | 'locked'
  | 'pending-preview'
  | 'nothing-to-apply'
  | 'stage-failed'
  | 'preview-failed'
  | 'commit-refused'
  | 'cancelled';

export type RasterCommandRefusal = Readonly<{ code: RasterCommandRefusalCode; message: string }>;

export type RasterCommandResult = Readonly<{ ok: true }> | Readonly<{ ok: false; refusal: RasterCommandRefusal }>;

export const RASTER_COMMAND_OK: RasterCommandResult = Object.freeze({ ok: true });

const COMMAND_LABELS: Record<RasterCommand, string> = {
  invert: 'Invert',
  curves: 'Curves',
  filter: 'Filter Gallery',
};

/**
 * Whether the Layers panel offers `Layer from Background` for `layer`. `LayersTab` renders the
 * control from this predicate. It mirrors `convertBedrockLayer()`'s own refusals: a hidden backing
 * layer, or one with any other layer in the document, is refused there. No raster command depends
 * on it: Invert, Curves and Filter Gallery edit the Background in place.
 */
export function canConvertBackgroundLayer(layer: Layer | null | undefined, layers: LayersRecord): boolean {
  return Boolean(layer?.isBedrock && layer.visible && Object.keys(layers).length === 1);
}

/** The raster the command would stage for `layer`, in pixels: the size `tempUpdateLayer` checks. */
export function rasterCommandPixelCount(layer: Layer): number {
  const { width, height } = getProcessorRasterSize(processorPresentationBounds(layer));
  return width * height;
}

/** The same raster's sides, for a rule that needs them as well as the count. */
export function rasterCommandSize(layer: Layer): Readonly<{ width: number; height: number }> {
  return getProcessorRasterSize(processorPresentationBounds(layer));
}

function refusal(code: RasterCommandRefusalCode, message: string): RasterCommandRefusal {
  return Object.freeze({ code, message });
}

/** The refusal for a reason only known by trying. */
export function rasterCommandFailure(
  command: RasterCommand,
  code: Extract<
    RasterCommandRefusalCode,
    'nothing-to-apply' | 'stage-failed' | 'preview-failed' | 'commit-refused' | 'cancelled'
  >,
  label: string = COMMAND_LABELS[command]
): RasterCommandRefusal {
  switch (code) {
    case 'nothing-to-apply':
      return refusal(code, `${label} has nothing to apply yet.`);
    case 'stage-failed':
      return refusal(code, `${label} could not read this layer's pixels. Nothing was changed.`);
    case 'preview-failed':
      return refusal(code, `${label} could not preview on this layer.`);
    case 'commit-refused':
      return refusal(code, `${label} could not be applied to this layer. Nothing was changed.`);
    case 'cancelled':
      return refusal(code, `${label} was cancelled. Nothing was changed.`);
  }
}

/**
 * The most pixels a filter dialog will run on the CPU reference, on the main thread, when WebGL2 is
 * missing or lost. Gaussian Blur at radius 64 costs about 0.23 s at this size and about 4 s per
 * megapixel above it (PEWORK-242/244 measured 16 s at 4 MP): a preview would freeze the page on
 * every change. Beyond it the dialog says why it cannot run, instead of freezing.
 */
export const FILTER_DIALOG_CPU_MAX_PIXELS = 65_536;

/**
 * The refusal for a filter dialog that would run the CPU reference on a raster too large for it:
 * null while the GPU path can run, or the raster is small enough to do without it.
 *
 * The GPU path takes a raster only when both sides fit its texture limit (`runFilterOnGpuOrCpu`); a longer side goes
 * to the CPU reference with WebGL2 still reported available. A caller that passes `width`, `height` and `gpuMaxSide`
 * gets that case refused like a missing WebGL2; one that leaves them out gets the earlier answer.
 */
export function filterDialogGpuRefusal(
  {
    pixels,
    gpuAvailable,
    width,
    height,
    gpuMaxSide,
  }: Readonly<{ pixels: number; gpuAvailable: boolean; width?: number; height?: number; gpuMaxSide?: number | null }>,
  label: string,
  cpuMaxPixels: number = FILTER_DIALOG_CPU_MAX_PIXELS
): RasterCommandRefusal | null {
  if (pixels <= cpuMaxPixels) return null;
  if (gpuAvailable) {
    const sideOver =
      gpuMaxSide !== undefined &&
      gpuMaxSide !== null &&
      ((width !== undefined && width > gpuMaxSide) || (height !== undefined && height > gpuMaxSide));
    if (!sideOver) return null;
    return refusal(
      'needs-gpu',
      `${label} cannot run on this GPU for a layer ${[width, height].map((side) => (side === undefined ? '?' : side.toLocaleString())).join(' x ')} pixels: a side is over its texture limit of ${gpuMaxSide!.toLocaleString()} pixels, and layers over ${cpuMaxPixels.toLocaleString()} pixels are too large for the CPU reference. Nothing was changed.`
    );
  }
  return refusal(
    'needs-gpu',
    `${label} needs WebGL2 on layers over ${cpuMaxPixels.toLocaleString()} pixels, and WebGL2 is not available in this browser right now. This layer has ${pixels.toLocaleString()} pixels. Nothing was changed.`
  );
}

export type RasterCommandTarget = Readonly<{
  layer: Layer | null | undefined;
  /** The document's layers. No rule reads them since the background rule was removed. */
  layers: LayersRecord;
  /** Another tool's uncommitted preview sits on `layer`; its pixels would be overwritten. */
  foreignPreview: boolean;
  /**
   * A selection is active, so the command builds a mask over the layer, and the mask has its own,
   * smaller, bound (`MAX_RASTER_SELECTION_PIXELS`). Absent means no selection.
   */
  hasSelection?: boolean;
}>;

/**
 * The reason `command` cannot run on `target.layer` right now, or null when it can.
 *
 * The order is the order a user can act on.
 *
 * The whole-layer limit is the staging budget `toolProcessors.ts` registers for the command, the same
 * number `tempUpdateLayer` enforces, so the reason and the write path cannot disagree. A selection
 * adds the mask's own bound, which stays below it (`raster-filter-limit.ts`): the same layer that is
 * filtered whole is refused inside a selection, with a reason that says so and says how to proceed.
 */
export function rasterCommandRefusal(
  command: RasterCommand,
  { layer, foreignPreview, hasSelection = false }: RasterCommandTarget,
  label: string = COMMAND_LABELS[command]
): RasterCommandRefusal | null {
  if (!layer) return refusal('no-layer', `${label} needs an active layer. Select one in the Layers panel.`);
  if (!(layer.tmpCanvas ?? layer.bitmap)) return refusal('no-pixels', `${label} cannot run: this layer has no pixels.`);

  const limit = findToolProcessor(command)?.maxStagingPixelCount;
  if (limit !== undefined) {
    const pixels = rasterCommandPixelCount(layer);
    if (!Number.isSafeInteger(pixels) || pixels > limit) {
      return refusal(
        'over-pixel-limit',
        `${label} works on layers up to ${limit.toLocaleString()} pixels. This layer has ${pixels.toLocaleString()} pixels.`
      );
    }
    if (hasSelection && pixels > MAX_RASTER_SELECTION_PIXELS) {
      return refusal(
        'selection-over-pixel-limit',
        `${label} inside a selection works on layers up to ${MAX_RASTER_SELECTION_PIXELS.toLocaleString()} pixels. This layer has ${pixels.toLocaleString()} pixels. Deselect to apply it to the whole layer.`
      );
    }
  }

  if (layer.locked === true) {
    return refusal('locked', `${label} cannot change a locked layer. Unlock it in the Layers panel first.`);
  }
  if (foreignPreview) {
    return refusal(
      'pending-preview',
      `Another tool's change to this layer is not applied yet. Switch tools to apply it, then use ${label}.`
    );
  }
  return null;
}
