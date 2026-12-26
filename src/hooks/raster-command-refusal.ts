import type { Layer, LayersRecord } from '../contexts/layer-types.ts';
import type { BitmapSource } from '../contexts/general-types.ts';
import {
  getProcessorRasterSize,
  processorPresentationBounds,
  stageProcessorInput,
} from '../contexts/presentation-evaluator.ts';
import { findToolProcessor } from '../tools/toolProcessors.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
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
  | 'cancelled'
  | 'over-memory-budget'
  | 'over-time-budget'
  | 'over-replay-freeze-ceiling'
  | 'background-layer'
  | 'hidden-layer'
  | 'not-raster'
  | 'transformed-layer'
  | 'empty-selection'
  | 'filtered-text'
  | 'text-not-editable'
  | 'text-overflow'
  | 'text-transformed'
  | 'text-outside-canvas';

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
 * control from this predicate. A hidden backing layer is refused, as `convertBedrockLayer()`
 * refuses it. No raster command depends on it: Invert, Curves and Filter Gallery edit the
 * Background in place.
 */
export function canConvertBackgroundLayer(layer: Layer | null | undefined): boolean {
  return Boolean(layer?.isBedrock && layer.visible);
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
 * The reason for a commit of Invert or Curves that answered `false` inside a selection, where the commit says no more
 * than that. Staging is tried here, after the refusal and never before an edit, so a canvas or draw failure in it is
 * reported as `stage-failed`, the sentence that says the layer's pixels could not be read (PEWORK-1563).
 */
export function selectionCommitFailure(
  command: Extract<RasterCommand, 'invert' | 'curves'>,
  layer: Layer,
  bitmap: BitmapSource
): RasterCommandRefusal {
  try {
    const staged = stageProcessorInput(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
    if (staged.bitmap !== bitmap) releaseCanvas(staged.bitmap as OffscreenCanvas);
  } catch (error) {
    console.error(`${COMMAND_LABELS[command]} cannot stage the active layer ${layer.id}`, error);
    return rasterCommandFailure(command, 'stage-failed');
  }
  return rasterCommandFailure(command, 'commit-refused');
}

/**
 * The refusal of a filter run the admission gate (`filters/filter-admission.ts`, PEWORK-1028/1033) turned down
 * before anything was allocated: an estimate over this device's measured budget, or (freeze guard) a step
 * whose replay would freeze the page. `estimate` is the gate's own sentence, with the figures; without one
 * the code's general sentence is used.
 */
export function rasterCommandBudgetRefusal(
  code: Extract<RasterCommandRefusalCode, 'over-memory-budget' | 'over-time-budget' | 'over-replay-freeze-ceiling'>,
  label: string,
  estimate?: string
): RasterCommandRefusal {
  if (typeof estimate === 'string' && estimate.trim() !== '') return refusal(code, estimate);
  switch (code) {
    case 'over-memory-budget':
      return refusal(
        code,
        `${label} needs more memory than this device was measured to handle for a layer this size. Try a smaller layer. Nothing was changed.`
      );
    case 'over-time-budget':
      return refusal(
        code,
        `${label} would take longer than this device allows for one step on a layer this size. Try a smaller radius or layer. Nothing was changed.`
      );
    case 'over-replay-freeze-ceiling':
      return refusal(
        code,
        `${label} on a layer this size would freeze the page for too long when it is undone or redone. Nothing was changed.`
      );
  }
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
