import { useCallback } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { stageProcessorInput } from '../contexts/presentation-evaluator.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import { isIdentityCurves, normalizeCurvesAdjustment, type CurvesAdjustment } from '../util/curves-adjust.ts';
import type { CurvesToolArgs } from '../tools/curves.ts';

/**
 * `Image ▸ Adjustments ▸ Curves ▸ Apply`. One call is one `TOOL_ACTION` through `updateLayerByTool`,
 * which already refuses a locked layer before any history append. Everything below mirrors
 * `useInvertLayer` on purpose, for the same reasons: the bedrock is the document's backing image and
 * no raster edit targets it; a layer holding another tool's uncommitted preview is refused because
 * the pixels computed here would overwrite that preview; and the active selection is snapshotted
 * into the staged raster's local space so the stored args replay without live store state.
 *
 * The curves are normalised before they are stored, so history never holds out-of-range or
 * oversized knot data, and an unchanged (identity) curve set records nothing at all.
 */
export const useApplyCurves = () => {
  const [{ layers, activeLayerId, selections, activeSelectionId, previewLayers }] = useStore();
  const { updateLayerByTool } = useLayers();

  const applyCurves = useCallback(
    async (curves: CurvesAdjustment): Promise<void> => {
      const layer = activeLayerId ? layers[activeLayerId] : undefined;
      if (!layer || layer.isBedrock || previewLayers.current[layer.id]) return;

      const normalized = normalizeCurvesAdjustment(curves);
      if (isIdentityCurves(normalized)) return;

      const bitmap = layer.tmpCanvas ?? layer.bitmap;
      if (!bitmap) return;

      const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
      let selection: CurvesToolArgs['selection'];
      if (activeSelection) {
        let staged: ReturnType<typeof stageProcessorInput>;
        try {
          staged = stageProcessorInput(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
        } catch (error) {
          console.error(`Curves cannot stage the active layer ${layer.id}`, error);
          return;
        }
        selection = { ...getSelectionProcessorSnapshot(activeSelection, staged.bounds) };
      }

      const toolArgs: CurvesToolArgs = { toolName: 'curves', curves: normalized, ...(selection ? { selection } : {}) };
      await updateLayerByTool({ id: layer.id, toolArgs });
    },
    [activeLayerId, activeSelectionId, layers, previewLayers, selections, updateLayerByTool]
  );

  return { applyCurves };
};
