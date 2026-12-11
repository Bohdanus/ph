import type { Layer, LayersRecord } from '../contexts/layer-types.ts';
import { getProcessorRasterSize, processorPresentationBounds } from '../contexts/presentation-evaluator.ts';
import { findToolProcessor } from '../tools/toolProcessors.ts';

/**
 * Why `Image ▸ Adjustments ▸ Invert`, `Image ▸ Adjustments ▸ Curves` and `Filter ▸ Filter Gallery`
 * cannot change the active layer, as a code the tests assert and a sentence the user reads.
 *
 * The three commands share one write path (`updateLayerByTool`) and one set of refusals, so the
 * reasons live here once instead of three times. `rasterCommandRefusal` answers before anything
 * runs, which is what lets a panel disable Apply with its reason and the menu disable Invert with
 * its reason. The two failure codes cover what can only be known by trying: staging the layer for
 * the selection mask, and the commit itself, which reports nothing but `false`.
 *
 * The background refusal is a rule, not a defect. The operator ruling recorded in
 * `docs/HISTORY-MIGRATION.md` ("Operator rulings", Bedrock UX) keeps it, so the sentence tells the
 * user how to proceed rather than apologising: `Layer from Background` when the Layers panel offers
 * it, and plainly that it does not when it does not.
 */
export type RasterCommand = 'invert' | 'curves' | 'filter';

export type RasterCommandRefusalCode =
  | 'no-layer'
  | 'no-pixels'
  | 'over-pixel-limit'
  | 'background'
  | 'background-in-stack'
  | 'background-hidden'
  | 'locked'
  | 'pending-preview'
  | 'nothing-to-apply'
  | 'stage-failed'
  | 'preview-failed'
  | 'commit-refused';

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
 * control from this predicate, so a reason that points at the control can never point at one the
 * panel is not showing. It mirrors `convertBedrockLayer()`'s own refusals: a hidden backing layer, or
 * one with any other layer in the document, is refused there.
 */
export function canConvertBackgroundLayer(layer: Layer | null | undefined, layers: LayersRecord): boolean {
  return Boolean(layer?.isBedrock && layer.visible && Object.keys(layers).length === 1);
}

/** The raster the command would stage for `layer`, in pixels: the size `tempUpdateLayer` checks. */
export function rasterCommandPixelCount(layer: Layer): number {
  const { width, height } = getProcessorRasterSize(processorPresentationBounds(layer));
  return width * height;
}

function refusal(code: RasterCommandRefusalCode, message: string): RasterCommandRefusal {
  return Object.freeze({ code, message });
}

/** The refusal for a reason only known by trying. */
export function rasterCommandFailure(
  command: RasterCommand,
  code: Extract<RasterCommandRefusalCode, 'nothing-to-apply' | 'stage-failed' | 'preview-failed' | 'commit-refused'>
): RasterCommandRefusal {
  const label = COMMAND_LABELS[command];
  switch (code) {
    case 'nothing-to-apply':
      return refusal(code, `${label} has nothing to apply yet.`);
    case 'stage-failed':
      return refusal(code, `${label} could not read this layer's pixels. Nothing was changed.`);
    case 'preview-failed':
      return refusal(code, `${label} could not preview on this layer.`);
    case 'commit-refused':
      return refusal(code, `${label} could not be applied to this layer. Nothing was changed.`);
  }
}

export type RasterCommandTarget = Readonly<{
  layer: Layer | null | undefined;
  layers: LayersRecord;
  /** Another tool's uncommitted preview sits on `layer`; its pixels would be overwritten. */
  foreignPreview: boolean;
}>;

/**
 * The reason `command` cannot run on `target.layer` right now, or null when it can.
 *
 * The order is the order a user can act on. A layer above the pixel limit is reported before the
 * background rule, because converting the background would only lead to the limit.
 *
 * The limit is the staging budget `toolProcessors.ts` registers for the command, the same number
 * `tempUpdateLayer` enforces, so the reason and the write path cannot disagree. It is stated here,
 * not raised: raising it needs the FLT-04 measurement first.
 */
export function rasterCommandRefusal(
  command: RasterCommand,
  { layer, layers, foreignPreview }: RasterCommandTarget
): RasterCommandRefusal | null {
  const label = COMMAND_LABELS[command];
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
  }

  if (layer.isBedrock) {
    if (canConvertBackgroundLayer(layer, layers)) {
      return refusal(
        'background',
        `${label} cannot change the background image. Use Layer from Background in the Layers panel first.`
      );
    }
    if (Object.keys(layers).length > 1) {
      return refusal(
        'background-in-stack',
        `${label} cannot change the background image, and Layer from Background is only available while it is the only layer.`
      );
    }
    return refusal(
      'background-hidden',
      `${label} cannot change the background image. Show it to use Layer from Background.`
    );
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
