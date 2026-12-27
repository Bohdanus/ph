import { useCallback } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { describeProcessorStaging } from '../contexts/presentation-evaluator.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import type { InvertToolArgs } from '../tools/invert.ts';
import {
  RASTER_COMMAND_OK,
  rasterCommandFailure,
  rasterCommandRefusal,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from './raster-command-refusal.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from './command-status-store.ts';

/**
 * `Image ▸ Adjustments ▸ Invert`, shared by the `mod+I` shortcut and the menu item so the two
 * cannot drift.
 *
 * One call is one `TOOL_ACTION` through `updateLayerByTool`, which already refuses a locked
 * layer before any history append. The bedrock (Background) layer is inverted in place, as in
 * Photoshop: it stays the bedrock (operator decision of 2026-12-11).
 *
 * A layer holding another tool's uncommitted preview (Levels, Color, Free Transform) is refused
 * too: the inversion would be computed from the stored pixels and overwrite that preview, so the
 * adjustment would vanish from the canvas and never reach history. Switching tools commits it.
 *
 * No refusal is silent. `refusal` is the reason known before a call, which the menu item shows
 * while it is disabled. Every refusal of a call, including the commit's own `false`, is returned
 * and published to the footer (`command-status-store.ts`), the one place the shortcut's reason can
 * appear. The reasons themselves are `raster-command-refusal.ts`'s.
 *
 * The active selection is snapshotted into the staged raster's local space, as `FillToolArea`
 * does, so the stored args replay without reading live store state.
 */
export const useInvertLayer = () => {
  const [
    {
      layers,
      activeLayerId,
      selections,
      activeSelectionId,
      previewLayers,
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
    },
  ] = useStore();
  const { updateLayerByTool } = useLayers();

  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const refusal: RasterCommandRefusal | null = rasterCommandRefusal('invert', {
    layer: activeLayer,
    layers,
    foreignPreview: Boolean(activeLayer && previewLayers.current[activeLayer.id]),
    hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
  });

  const run = useCallback(async (): Promise<RasterCommandResult> => {
    const layer = activeLayerId ? layers[activeLayerId] : undefined;
    const refused = rasterCommandRefusal('invert', {
      layer,
      layers,
      foreignPreview: Boolean(layer && previewLayers.current[layer.id]),
      hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
    });
    if (refused) return { ok: false, refusal: refused };
    // `rasterCommandRefusal` answers `no-layer` and `no-pixels` first, so both are present here.
    const target = layer!;
    const bitmap = (target.tmpCanvas ?? target.bitmap)!;

    const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
    let selection: InvertToolArgs['selection'];
    if (activeSelection) {
      let staged: ReturnType<typeof describeProcessorStaging>;
      try {
        staged = describeProcessorStaging(target, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
      } catch (error) {
        console.error(`Invert cannot measure the active layer ${target.id}`, error);
        return { ok: false, refusal: rasterCommandFailure('invert', 'stage-failed') };
      }
      selection = {
        ...getSelectionProcessorSnapshot(activeSelection, staged.bounds),
      };
    }

    const toolArgs: InvertToolArgs = { toolName: 'invert', ...(selection ? { selection } : {}) };
    const committed = await updateLayerByTool({ id: target.id, toolArgs });
    return committed ? RASTER_COMMAND_OK : { ok: false, refusal: rasterCommandFailure('invert', 'commit-refused') };
  }, [activeLayerId, activeSelectionId, layers, previewLayers, selections, updateLayerByTool]);

  const invertActiveLayer = useCallback(async (): Promise<RasterCommandResult> => {
    // The reason is scoped to the state the call ran against, so the footer drops it as soon as
    // the document, its history position or the active layer moves on.
    const scope = commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId });
    let result: RasterCommandResult;
    try {
      result = await run();
    } catch (error) {
      // The menu item and the shortcut do not await this: a throw would show no reason and go unhandled (PEWORK-1563).
      console.error('Invert could not be applied to the active layer', error);
      result = { ok: false, refusal: rasterCommandFailure('invert', 'commit-refused') };
    }
    if (result.ok) clearCommandStatus();
    else reportCommandRefusal(result.refusal, scope);
    return result;
  }, [activeLayerId, branchRevision, documentId, documentRevision, historyIndex, run]);

  return { invertActiveLayer, refusal };
};
