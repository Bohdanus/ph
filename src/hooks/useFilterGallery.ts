import { useCallback } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { stageProcessorInput } from '../contexts/presentation-evaluator.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import { activeFilters, normalizeFilterStack, type FilterStack } from '../filters/filter-stack.ts';
import type { FilterToolArgs } from '../tools/filter.ts';

/**
 * `Filter ▸ Filter Gallery`: live preview, Apply and Cancel for a filter stack on the active layer.
 *
 * - **Preview** goes through `tempUpdateLayer`, the path Brightness/Contrast previews through, so
 *   nothing reaches history while the user edits the stack.
 * - **Apply** discards that preview and records the same args through `updateLayerByTool`: one
 *   `TOOL_ACTION`, one raster history state, exactly as `useApplyCurves` commits.
 * - **Cancel** discards the preview and records nothing.
 *
 * Preview and Apply build their args in one place, so what the user sees is what Apply commits,
 * including the selection clip. The rules about which layers are refused mirror `useInvertLayer`:
 * no bedrock, and no layer that holds another tool's uncommitted preview.
 */
export const useFilterGallery = () => {
  const [{ layers, activeLayerId, selections, activeSelectionId, previewLayers }] = useStore();
  const { tempUpdateLayer, cancelLayerPreview, updateLayerByTool } = useLayers();

  const buildArgs = useCallback(
    (input: FilterStack): { layerId: string; toolArgs: FilterToolArgs } | null => {
      const layer = activeLayerId ? layers[activeLayerId] : undefined;
      if (!layer || layer.isBedrock) return null;
      const foreignPreview = previewLayers.current[layer.id];
      if (foreignPreview && foreignPreview.toolArgs?.toolName !== 'filter') return null;

      const stack = normalizeFilterStack(input);
      if (activeFilters(stack).length === 0) return null;

      const bitmap = layer.tmpCanvas ?? layer.bitmap;
      if (!bitmap) return null;

      const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
      let selection: FilterToolArgs['selection'];
      if (activeSelection) {
        try {
          const staged = stageProcessorInput(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
          selection = { ...getSelectionProcessorSnapshot(activeSelection, staged.bounds) };
        } catch (error) {
          console.error(`Filter Gallery cannot stage the active layer ${layer.id}`, error);
          return null;
        }
      }
      return { layerId: layer.id, toolArgs: { toolName: 'filter', stack, ...(selection ? { selection } : {}) } };
    },
    [activeLayerId, activeSelectionId, layers, previewLayers, selections]
  );

  /** Shows `stack` on the canvas without recording anything; an empty stack clears the preview. */
  const previewStack = useCallback(
    (stack: FilterStack): boolean => {
      const built = buildArgs(stack);
      if (!built) {
        const own = activeLayerId ? previewLayers.current[activeLayerId] : undefined;
        if (own?.toolArgs?.toolName === 'filter') cancelLayerPreview(activeLayerId ?? undefined);
        return false;
      }
      return tempUpdateLayer({ id: built.layerId, toolArgs: built.toolArgs });
    },
    [activeLayerId, buildArgs, cancelLayerPreview, previewLayers, tempUpdateLayer]
  );

  /** Commits `stack` to the active layer as one history state. */
  const applyStack = useCallback(
    async (stack: FilterStack): Promise<boolean> => {
      const built = buildArgs(stack);
      if (!built) return false;
      if (previewLayers.current[built.layerId]) cancelLayerPreview(built.layerId);
      return updateLayerByTool({ id: built.layerId, toolArgs: built.toolArgs });
    },
    [buildArgs, cancelLayerPreview, previewLayers, updateLayerByTool]
  );

  /** Discards the live preview, if this panel owns one. Records nothing. */
  const cancelPreview = useCallback((): void => {
    const own = activeLayerId ? previewLayers.current[activeLayerId] : undefined;
    if (own?.toolArgs?.toolName === 'filter') cancelLayerPreview(activeLayerId ?? undefined);
  }, [activeLayerId, cancelLayerPreview, previewLayers]);

  return { previewStack, applyStack, cancelPreview };
};
