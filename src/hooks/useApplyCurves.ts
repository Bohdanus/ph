import { useCallback } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { describeProcessorStaging } from '../contexts/presentation-evaluator.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import { isIdentityCurves, normalizeCurvesAdjustment, type CurvesAdjustment } from '../util/curves-adjust.ts';
import type { CurvesToolArgs } from '../tools/curves.ts';
import {
  RASTER_COMMAND_OK,
  rasterCommandFailure,
  rasterCommandRefusal,
  selectionCommitFailure,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from './raster-command-refusal.ts';
import { commandStatusScope, useScopedCommandFailure } from './command-status-store.ts';

/**
 * `Image ▸ Adjustments ▸ Curves ▸ Apply`. One call is one `TOOL_ACTION` through `updateLayerByTool`,
 * which already refuses a locked layer before any history append. Everything below mirrors
 * `useInvertLayer` on purpose, for the same reasons: the bedrock is the document's backing image and
 * no raster edit targets it; a layer holding another tool's uncommitted preview is refused because
 * the pixels computed here would overwrite that preview; and the active selection is snapshotted
 * into the staged raster's local space so the stored args replay without live store state.
 *
 * No refusal is silent: `refusal` is the reason known before Apply, which disables it, and
 * `status` adds the reason the last Apply was refused for, so the panel can show it next to an
 * Apply that is enabled again.
 *
 * The curves are normalised before they are stored, so history never holds out-of-range or
 * oversized knot data, and an unchanged (identity) curve set records nothing at all.
 */
export const useApplyCurves = () => {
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
  const scope = commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId });
  const { failure, record } = useScopedCommandFailure(scope);

  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const refusal: RasterCommandRefusal | null = rasterCommandRefusal('curves', {
    layer: activeLayer,
    layers,
    foreignPreview: Boolean(activeLayer && previewLayers.current[activeLayer.id]),
    hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
  });

  const run = useCallback(
    async (curves: CurvesAdjustment): Promise<RasterCommandResult> => {
      const layer = activeLayerId ? layers[activeLayerId] : undefined;
      const refused = rasterCommandRefusal('curves', {
        layer,
        layers,
        foreignPreview: Boolean(layer && previewLayers.current[layer.id]),
        hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
      });
      if (refused) return { ok: false, refusal: refused };
      // `rasterCommandRefusal` answers `no-layer` and `no-pixels` first, so both are present here.
      const target = layer!;
      const bitmap = (target.tmpCanvas ?? target.bitmap)!;

      const normalized = normalizeCurvesAdjustment(curves);
      if (isIdentityCurves(normalized))
        return { ok: false, refusal: rasterCommandFailure('curves', 'nothing-to-apply') };

      const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
      let selection: CurvesToolArgs['selection'];
      if (activeSelection) {
        let staged: ReturnType<typeof describeProcessorStaging>;
        try {
          staged = describeProcessorStaging(target, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
        } catch (error) {
          console.error(`Curves cannot stage the active layer ${target.id}`, error);
          return { ok: false, refusal: rasterCommandFailure('curves', 'stage-failed') };
        }
        selection = { ...getSelectionProcessorSnapshot(activeSelection, staged.bounds) };
      }

      const toolArgs: CurvesToolArgs = { toolName: 'curves', curves: normalized, ...(selection ? { selection } : {}) };
      let committed: boolean;
      try {
        committed = await updateLayerByTool({ id: target.id, toolArgs });
      } catch (error) {
        // A throw from the store would otherwise reject the promise the panel does not await, so
        // neither the user nor the panel's restore of the curve would ever see it.
        console.error(`Curves could not be applied to layer ${target.id}`, error);
        return { ok: false, refusal: rasterCommandFailure('curves', 'commit-refused') };
      }
      if (committed) return RASTER_COMMAND_OK;
      const commitRefusal = selection
        ? selectionCommitFailure('curves', target, bitmap)
        : rasterCommandFailure('curves', 'commit-refused');
      return { ok: false, refusal: commitRefusal };
    },
    [activeLayerId, activeSelectionId, layers, previewLayers, selections, updateLayerByTool]
  );

  const applyCurves = useCallback(
    async (curves: CurvesAdjustment): Promise<RasterCommandResult> => {
      let result: RasterCommandResult;
      try {
        result = await run(curves);
      } catch (error) {
        // Whatever threw outside the layer edit (reading the selection, normalising) is still a refusal
        // the panel can restore from and the notice can show, never a rejection nobody awaits.
        console.error('Curves could not be applied', error);
        result = { ok: false, refusal: rasterCommandFailure('curves', 'commit-refused') };
      }
      record(result, scope);
      return result;
    },
    [record, run, scope]
  );

  // What a late refusal must still match to be put back: the document (its id and its revision, since
  // a replacement document may reuse the id) and the layer it was pressed on. The history position is
  // left out on purpose: a commit is also refused because history moved under it, and then the user's
  // curve is exactly what should come back.
  const fence = JSON.stringify([documentId, documentRevision, activeLayerId]);

  return { applyCurves, refusal, status: refusal ?? failure, fence };
};
