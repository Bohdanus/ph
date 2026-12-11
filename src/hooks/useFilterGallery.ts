import { useCallback } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { stageProcessorInput } from '../contexts/presentation-evaluator.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import { activeFilters, normalizeFilterStack, type FilterStack } from '../filters/filter-stack.ts';
import type { FilterToolArgs } from '../tools/filter.ts';
import {
  RASTER_COMMAND_OK,
  rasterCommandFailure,
  rasterCommandRefusal,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from './raster-command-refusal.ts';
import { commandStatusScope, useScopedCommandFailure } from './command-status-store.ts';

type BuiltArgs =
  | Readonly<{ kind: 'args'; layerId: string; toolArgs: FilterToolArgs }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'refused'; refusal: RasterCommandRefusal }>;

/** Another tool's uncommitted preview sits on `layerId`; this panel's own preview is not one. */
const hasForeignPreview = (
  previews: Readonly<Record<string, { toolArgs?: { toolName?: string } } | undefined>>,
  layerId: string
) => {
  const preview = previews[layerId];
  return Boolean(preview && preview.toolArgs?.toolName !== 'filter');
};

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
 * no locked layer, and no layer that holds another tool's uncommitted preview (this panel's own
 * preview is the one it replaces, so it is not a refusal). The bedrock (Background) layer is
 * filtered in place, as in Photoshop.
 *
 * No refusal is silent: `refusal` is the reason known before Apply, which disables it, and `status`
 * adds the reason the last preview or Apply was refused for.
 */
export const useFilterGallery = () => {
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
  const { tempUpdateLayer, cancelLayerPreview, updateLayerByTool } = useLayers();
  const scope = commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId });
  const { failure, record } = useScopedCommandFailure(scope);

  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const refusal: RasterCommandRefusal | null = rasterCommandRefusal('filter', {
    layer: activeLayer,
    layers,
    foreignPreview: Boolean(activeLayer && hasForeignPreview(previewLayers.current, activeLayer.id)),
  });

  const buildArgs = useCallback(
    (input: FilterStack): BuiltArgs => {
      const layer = activeLayerId ? layers[activeLayerId] : undefined;
      const refused = rasterCommandRefusal('filter', {
        layer,
        layers,
        foreignPreview: Boolean(layer && hasForeignPreview(previewLayers.current, layer.id)),
      });
      if (refused) return { kind: 'refused', refusal: refused };
      // `rasterCommandRefusal` answers `no-layer` and `no-pixels` first, so both are present here.
      const target = layer!;
      const bitmap = (target.tmpCanvas ?? target.bitmap)!;

      const stack = normalizeFilterStack(input);
      if (activeFilters(stack).length === 0) return { kind: 'empty' };

      const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
      let selection: FilterToolArgs['selection'];
      if (activeSelection) {
        try {
          const staged = stageProcessorInput(target, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
          selection = { ...getSelectionProcessorSnapshot(activeSelection, staged.bounds) };
        } catch (error) {
          console.error(`Filter Gallery cannot stage the active layer ${target.id}`, error);
          return { kind: 'refused', refusal: rasterCommandFailure('filter', 'stage-failed') };
        }
      }
      return {
        kind: 'args',
        layerId: target.id,
        toolArgs: { toolName: 'filter', stack, ...(selection ? { selection } : {}) },
      };
    },
    [activeLayerId, activeSelectionId, layers, previewLayers, selections]
  );

  /**
   * Shows `stack` on the canvas without recording anything; an empty stack clears the preview.
   * A refused preview clears this panel's own preview too, so the canvas never shows a stack the
   * status says cannot run.
   */
  const previewStack = useCallback(
    (stack: FilterStack): RasterCommandResult => {
      const built = buildArgs(stack);
      let result: RasterCommandResult;
      if (built.kind !== 'args') {
        const own = activeLayerId ? previewLayers.current[activeLayerId] : undefined;
        if (own?.toolArgs?.toolName === 'filter') cancelLayerPreview(activeLayerId ?? undefined);
        result = built.kind === 'refused' ? { ok: false, refusal: built.refusal } : RASTER_COMMAND_OK;
      } else {
        result = tempUpdateLayer({ id: built.layerId, toolArgs: built.toolArgs })
          ? RASTER_COMMAND_OK
          : { ok: false, refusal: rasterCommandFailure('filter', 'preview-failed') };
      }
      record(result, scope);
      return result;
    },
    [activeLayerId, buildArgs, cancelLayerPreview, previewLayers, record, scope, tempUpdateLayer]
  );

  /** Commits `stack` to the active layer as one history state. */
  const applyStack = useCallback(
    async (stack: FilterStack): Promise<RasterCommandResult> => {
      const built = buildArgs(stack);
      let result: RasterCommandResult;
      if (built.kind === 'refused') result = { ok: false, refusal: built.refusal };
      else if (built.kind === 'empty')
        result = { ok: false, refusal: rasterCommandFailure('filter', 'nothing-to-apply') };
      else {
        if (previewLayers.current[built.layerId]) cancelLayerPreview(built.layerId);
        result = (await updateLayerByTool({ id: built.layerId, toolArgs: built.toolArgs }))
          ? RASTER_COMMAND_OK
          : { ok: false, refusal: rasterCommandFailure('filter', 'commit-refused') };
      }
      record(result, scope);
      return result;
    },
    [buildArgs, cancelLayerPreview, previewLayers, record, scope, updateLayerByTool]
  );

  /** Discards the live preview, if this panel owns one. Records nothing. */
  const cancelPreview = useCallback((): void => {
    const own = activeLayerId ? previewLayers.current[activeLayerId] : undefined;
    if (own?.toolArgs?.toolName === 'filter') cancelLayerPreview(activeLayerId ?? undefined);
    record(RASTER_COMMAND_OK, scope);
  }, [activeLayerId, cancelLayerPreview, previewLayers, record, scope]);

  return { previewStack, applyStack, cancelPreview, refusal, status: refusal ?? failure };
};
