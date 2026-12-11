import { useCallback, useLayoutEffect, useRef } from 'react';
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
import { isFilterGalleryPreview } from './filter-gallery-draft.ts';
import type { LayerId } from '../contexts/layer-types.ts';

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
  return Boolean(preview && !isFilterGalleryPreview(preview));
};

/** The layer the stack was composed for, in the document it belongs to. */
type Draft = Readonly<{ layerId: LayerId; documentId: string; documentRevision: number }>;

export type FilterGalleryOptions = Readonly<{
  /**
   * Called when the draft is discarded because its layer or document went away, so the panel can
   * empty the stack it is showing. Not called for the panel's own Cancel or a successful Apply.
   */
  onDraftDiscarded?: () => void;
}>;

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
 *
 * **The draft belongs to one layer** (PEWORK-240). The stack is bound to the layer it was first
 * previewed on, in its document. Selecting another layer, deleting that layer, or replacing the
 * document discards the draft: its preview is cancelled, so the layer shows its own pixels again,
 * `onDraftDiscarded` lets the panel empty its stack, and nothing is recorded. Without the binding,
 * Cancel and Apply read the CURRENT active layer: Cancel left the first layer's preview on the
 * canvas and Apply filtered the second layer. Leaving the gallery for another tool discards the
 * draft too, in `goToTool` (`filter-gallery-draft.ts`), because the switch commits before this hook
 * unmounts.
 */
export const useFilterGallery = ({ onDraftDiscarded }: FilterGalleryOptions = {}) => {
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

  const draftRef = useRef<Draft | null>(null);
  const onDraftDiscardedRef = useRef(onDraftDiscarded);
  useLayoutEffect(() => {
    onDraftDiscardedRef.current = onDraftDiscarded;
  });

  /** Cancels `layerId`'s preview if it is this panel's own. Records nothing. */
  const cancelOwnPreview = useCallback(
    (layerId: LayerId | null | undefined) => {
      if (layerId && isFilterGalleryPreview(previewLayers.current[layerId])) cancelLayerPreview(layerId);
    },
    [cancelLayerPreview, previewLayers]
  );

  /**
   * Discards the draft when it no longer belongs to the active layer of this document, and says
   * whether it did. Run after every store change and again at the start of each call, so no call
   * can act on a draft whose layer is no longer the one the user is looking at.
   */
  const discardStaleDraft = useCallback((): boolean => {
    const draft = draftRef.current;
    if (!draft) return false;
    const current =
      draft.documentId === documentId &&
      draft.documentRevision === documentRevision &&
      draft.layerId === activeLayerId &&
      layers[draft.layerId] !== undefined;
    if (current) return false;
    draftRef.current = null;
    cancelOwnPreview(draft.layerId);
    onDraftDiscardedRef.current?.();
    return true;
  }, [activeLayerId, cancelOwnPreview, documentId, documentRevision, layers]);

  // A layout effect, so the panel never paints a stack whose draft has gone, and so it runs before
  // `CurrentToolProvider` rehydrates the tool args from the remembered (by then emptied) stack.
  useLayoutEffect(() => {
    discardStaleDraft();
  }, [discardStaleDraft]);

  /** Binds the draft to the active layer, unless it is already bound there. */
  const bindDraft = useCallback(() => {
    if (!activeLayerId || draftRef.current) return;
    draftRef.current = { layerId: activeLayerId, documentId, documentRevision };
  }, [activeLayerId, documentId, documentRevision]);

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
      // The stack was composed for a layer that is no longer active: it has been emptied, and
      // nothing of it may preview on the layer that is.
      if (discardStaleDraft()) {
        record(RASTER_COMMAND_OK, scope);
        return RASTER_COMMAND_OK;
      }
      const built = buildArgs(stack);
      let result: RasterCommandResult;
      if (built.kind === 'empty') {
        cancelOwnPreview(activeLayerId);
        draftRef.current = null;
        result = RASTER_COMMAND_OK;
      } else if (built.kind === 'refused') {
        // Still this layer's stack: a refusal the user resolves in place (Layer from Background,
        // Unlock) must not hand the stack to whichever layer is selected next.
        cancelOwnPreview(activeLayerId);
        bindDraft();
        result = { ok: false, refusal: built.refusal };
      } else {
        bindDraft();
        result = tempUpdateLayer({ id: built.layerId, toolArgs: built.toolArgs })
          ? RASTER_COMMAND_OK
          : { ok: false, refusal: rasterCommandFailure('filter', 'preview-failed') };
      }
      record(result, scope);
      return result;
    },
    [activeLayerId, bindDraft, buildArgs, cancelOwnPreview, discardStaleDraft, record, scope, tempUpdateLayer]
  );

  /** Commits `stack`, previewed on the active layer, to it as one history state. */
  const applyStack = useCallback(
    async (stack: FilterStack): Promise<RasterCommandResult> => {
      // A stack composed for another layer is never applied to this one, and Apply commits only a
      // stack that was previewed here: with no draft on the active layer there is nothing to apply.
      const built: BuiltArgs = discardStaleDraft() ? { kind: 'empty' } : buildArgs(stack);
      let result: RasterCommandResult;
      if (built.kind === 'refused') result = { ok: false, refusal: built.refusal };
      else if (built.kind === 'empty' || draftRef.current === null)
        result = { ok: false, refusal: rasterCommandFailure('filter', 'nothing-to-apply') };
      else {
        if (previewLayers.current[built.layerId]) cancelLayerPreview(built.layerId);
        const committed = await updateLayerByTool({ id: built.layerId, toolArgs: built.toolArgs });
        if (committed) draftRef.current = null;
        result = committed
          ? RASTER_COMMAND_OK
          : { ok: false, refusal: rasterCommandFailure('filter', 'commit-refused') };
      }
      record(result, scope);
      return result;
    },
    [buildArgs, cancelLayerPreview, discardStaleDraft, previewLayers, record, scope, updateLayerByTool]
  );

  /** Discards the draft's preview, on the layer it belongs to. Records nothing. */
  const cancelPreview = useCallback((): void => {
    const draft = draftRef.current;
    draftRef.current = null;
    cancelOwnPreview(draft?.layerId ?? activeLayerId);
    record(RASTER_COMMAND_OK, scope);
  }, [activeLayerId, cancelOwnPreview, record, scope]);

  return { previewStack, applyStack, cancelPreview, refusal, status: refusal ?? failure };
};
