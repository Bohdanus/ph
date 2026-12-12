import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { isEqual } from 'lodash-es';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { sameLayerMaterializationInputs } from '../contexts/layer-presentation.ts';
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
import {
  isFilterGalleryPreview,
  ownsPreviewSlot,
  registerFilterGalleryDraftOwner,
  releaseDraftPreview,
  sameDraftDocument,
  type FilterGalleryDraft,
} from './filter-gallery-draft.ts';
import type { LayerId, LayerPreviewRecord } from '../contexts/layer-types.ts';

type BuiltArgs =
  | Readonly<{ kind: 'args'; layerId: string; toolArgs: FilterToolArgs }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'refused'; refusal: RasterCommandRefusal }>;

/** The same filters in the same order and state; the comparison Apply makes against its draft. */
const sameStack = (a: FilterStack, b: FilterStack) =>
  JSON.stringify(normalizeFilterStack(a)) === JSON.stringify(normalizeFilterStack(b));

/**
 * Another preview sits on `layerId`: anything in its slot except the record this draft installed.
 * That includes a Filter Gallery preview this draft did not install.
 */
const hasForeignPreview = (
  previews: Readonly<Record<LayerId, LayerPreviewRecord | undefined>>,
  layerId: LayerId,
  draft: FilterGalleryDraft | null
) => {
  const preview = previews[layerId];
  return Boolean(preview && !(draft && draft.layerId === layerId && draft.entry === preview));
};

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
 * - **Apply** commits the exact owned preview through `updateLayerByTool` when its document,
 *   layer, history scope and normalized args still match. An authorized cache miss recomputes
 *   through the same writer; either path records one `TOOL_ACTION` and one raster history state.
 * - **Cancel** discards the preview and records nothing.
 *
 * Preview and Apply build their args in one place, so what the user sees is what Apply commits,
 * including the selection clip. The rules about which layers are refused mirror `useInvertLayer`:
 * no locked layer, and no layer that holds another uncommitted preview (this draft's own preview is
 * the one it replaces, so it is not a refusal). The bedrock (Background) layer is filtered in
 * place, as in Photoshop.
 *
 * No refusal is silent: `refusal` is the reason known before Apply, which disables it, and `status`
 * adds the reason the last preview or Apply was refused for.
 *
 * **The draft belongs to one layer** (PEWORK-240, `filter-gallery-draft.ts`). The stack is bound to
 * the layer it was first previewed on, in its document. Selecting another layer, deleting that
 * layer, replacing the document, or anything else that takes this draft's preview out of the
 * layer's slot (an undo clears every preview) discards the draft: its own preview is cancelled, so
 * the layer shows its own pixels again, `onDraftDiscarded` lets the panel empty its stack, and
 * nothing is recorded. Leaving the gallery for another tool discards it too, through
 * `discardFilterGalleryDrafts` in `goToTool`, because the switch commits before this hook unmounts.
 *
 * Every call reads the live store (`getCurrentState`) and the latest layer callbacks, so a call
 * made from an older render, or one that lands after the scope moved on, judges the scope as it is
 * now. A cleanup removes only the exact preview record the draft installed, and Apply commits only
 * the stack its draft previewed, on that draft's layer, while the draft is still current.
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
      getCurrentState,
    },
  ] = useStore();
  const layerCallbacks = useLayers();
  const scope = commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId });
  const { failure, record } = useScopedCommandFailure(scope);

  const draftRef = useRef<FilterGalleryDraft | null>(null);
  const draftVersionRef = useRef(0);
  const [draftVersion, setDraftVersion] = useState(0);
  const mountedRef = useRef(false);
  const applyingVersionRef = useRef<number | null>(null);
  const liveRef = useRef({ getCurrentState, layerCallbacks, onDraftDiscarded });
  const advanceDraftVersion = useCallback(() => {
    const next = draftVersionRef.current + 1;
    draftVersionRef.current = next;
    if (mountedRef.current) setDraftVersion(next);
    return next;
  }, []);
  useLayoutEffect(() => {
    liveRef.current = { getCurrentState, layerCallbacks, onDraftDiscarded };
  });

  /** Whether `draft` is still this document's draft on the active layer, holding its own preview. */
  const isCurrentDraft = useCallback(
    (draft: FilterGalleryDraft): boolean => {
      const state = liveRef.current.getCurrentState();
      if (draft.generation !== draftVersionRef.current) return false;
      if (!sameDraftDocument(draft, state)) return false;
      const layer = state.layers[draft.layerId];
      if (state.activeLayerId !== draft.layerId || !layer || !sameLayerMaterializationInputs(draft.baseLayer, layer))
        return false;
      // A draft that installed a preview must still find exactly that record in the slot: an undo
      // clears it, and a newer preview replaces it. The base-layer check above also fences a
      // same-id layer replacement before Apply can recompute against the new layer.
      return draft.entry === null || previewLayers.current[draft.layerId] === draft.entry;
    },
    [previewLayers]
  );

  /** Ends the current draft, removing its preview only if that preview is still its own. */
  const discardDraft = useCallback(
    (notify: boolean): boolean => {
      const draft = draftRef.current;
      if (!draft) return false;
      draftRef.current = null;
      advanceDraftVersion();
      const { getCurrentState: current, layerCallbacks: live, onDraftDiscarded: discarded } = liveRef.current;
      releaseDraftPreview(draft, current(), previewLayers.current, live.cancelLayerPreview);
      if (notify) discarded?.();
      return true;
    },
    [advanceDraftVersion, previewLayers]
  );

  /** Discards the draft if it is no longer current, and says whether it did. */
  const discardStaleDraft = useCallback((): boolean => {
    const draft = draftRef.current;
    if (!draft || isCurrentDraft(draft)) return false;
    return discardDraft(true);
  }, [discardDraft, isCurrentDraft]);

  // After every render: a layout effect, so the panel never paints a stack whose draft has gone, and
  // so it runs before `CurrentToolProvider` rehydrates the tool args from the remembered stack.
  useLayoutEffect(() => {
    discardStaleDraft();
  });

  // The tool switch discards the draft before it commits (`goToTool`), and an unmount for any other
  // reason must not leave this draft's preview behind for a later commit to record. Export and
  // autosave read the draft's record instead, to leave it out (`filterGalleryDraftPreviews`).
  useLayoutEffect(() => {
    mountedRef.current = true;
    const unregister = registerFilterGalleryDraftOwner({
      discard: (emptyPanel) => discardDraft(emptyPanel),
      preview: () => {
        const draft = draftRef.current;
        if (!draft) return null;
        return ownsPreviewSlot(draft, liveRef.current.getCurrentState(), previewLayers.current) ? draft.entry : null;
      },
    });
    return () => {
      mountedRef.current = false;
      unregister();
      discardDraft(false);
    };
  }, [discardDraft, previewLayers]);

  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const activePreview = activeLayer ? previewLayers.current[activeLayer.id] : undefined;
  const refusal: RasterCommandRefusal | null = rasterCommandRefusal('filter', {
    layer: activeLayer,
    layers,
    // Advisory, for the render: another tool's preview. Each call judges the exact record instead.
    foreignPreview: Boolean(activePreview && !isFilterGalleryPreview(activePreview)),
    hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
  });

  /** The args for `input` on the active layer, read from the live store. */
  const buildArgs = useCallback(
    (input: FilterStack): BuiltArgs => {
      const state = liveRef.current.getCurrentState();
      const layer = state.activeLayerId ? state.layers[state.activeLayerId] : undefined;
      const refused = rasterCommandRefusal('filter', {
        layer,
        layers: state.layers,
        foreignPreview: Boolean(layer && hasForeignPreview(previewLayers.current, layer.id, draftRef.current)),
        hasSelection: Boolean(getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null)),
      });
      if (refused) return { kind: 'refused', refusal: refused };
      // `rasterCommandRefusal` answers `no-layer` and `no-pixels` first, so both are present here.
      const target = layer!;
      const bitmap = (target.tmpCanvas ?? target.bitmap)!;

      const stack = normalizeFilterStack(input);
      if (activeFilters(stack).length === 0) return { kind: 'empty' };

      const activeSelection = getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null);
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
    [previewLayers]
  );

  /**
   * Binds `stack` to the active layer as this draft, keeping the layer it is already bound to.
   * `entry` is the preview record now in the slot on this draft's behalf, or `null` for none.
   */
  const bindDraft = useCallback(
    (stack: FilterStack, entry: LayerPreviewRecord | null) => {
      const state = liveRef.current.getCurrentState();
      const previous = draftRef.current;
      const layerId = previous?.layerId ?? state.activeLayerId;
      if (!layerId) return;
      const baseLayer = previous?.baseLayer ?? entry?.baseLayer ?? state.layers[layerId];
      if (!baseLayer) return;
      const generation = advanceDraftVersion();
      draftRef.current = {
        documentId: state.documentId,
        documentRevision: state.documentRevision,
        layerId,
        baseLayer,
        branchRevision: state.branchRevision ?? 0,
        historyIndex: state.historyIndex,
        generation,
        stack: normalizeFilterStack(stack),
        entry,
      };
    },
    [advanceDraftVersion]
  );

  /**
   * Shows `stack` on the canvas without recording anything. A stack with no visible filter, or one
   * that is refused, shows no preview, so the canvas never shows a stack the status says cannot run.
   */
  const previewStack = useCallback(
    (stack: FilterStack): RasterCommandResult => {
      // A callback retained by an older render cannot create a preview in a replacement draft.
      if (draftVersion !== draftVersionRef.current) return RASTER_COMMAND_OK;
      // The stack was composed for a layer that is no longer active: it has been emptied, and
      // nothing of it may preview on the layer that is.
      if (discardStaleDraft()) {
        record(RASTER_COMMAND_OK, scope);
        return RASTER_COMMAND_OK;
      }
      const { getCurrentState: current, layerCallbacks: live } = liveRef.current;
      const releaseOwnPreview = () => {
        const draft = draftRef.current;
        if (draft) releaseDraftPreview(draft, current(), previewLayers.current, live.cancelLayerPreview);
      };
      const built = buildArgs(stack);
      let result: RasterCommandResult;
      if (built.kind === 'empty') {
        releaseOwnPreview();
        // Hidden filters are still this layer's stack; an emptied stack is no draft at all.
        if (normalizeFilterStack(stack).filters.length === 0) draftRef.current = null;
        else bindDraft(stack, null);
        result = RASTER_COMMAND_OK;
      } else if (built.kind === 'refused') {
        // Still this layer's stack: a refusal the user resolves in place (Unlock) must not hand the
        // stack to whichever layer is selected next.
        releaseOwnPreview();
        bindDraft(stack, null);
        result = { ok: false, refusal: built.refusal };
      } else if (live.tempUpdateLayer({ id: built.layerId, toolArgs: built.toolArgs })) {
        // `tempUpdateLayer` writes a new record on every preview: that record is this draft's token.
        bindDraft(stack, previewLayers.current[built.layerId] ?? null);
        result = RASTER_COMMAND_OK;
      } else {
        bindDraft(stack, draftRef.current?.entry ?? null);
        result = { ok: false, refusal: rasterCommandFailure('filter', 'preview-failed') };
      }
      record(result, scope);
      return result;
    },
    [bindDraft, buildArgs, discardStaleDraft, draftVersion, previewLayers, record, scope]
  );

  /**
   * Commits `stack` to its draft's layer as one history state. Apply validates the draft first: it
   * must still be current (same document, its layer active, its own preview in the slot), and
   * `stack` must be the stack it previewed. Otherwise Apply does nothing: no history, and no
   * preview is touched.
   */
  const applyStack = useCallback(
    async (stack: FilterStack): Promise<RasterCommandResult> => {
      const nothing = { ok: false, refusal: rasterCommandFailure('filter', 'nothing-to-apply') } as const;
      // This must precede reading draftRef: a delayed callback may carry an identical stack but
      // belong to a closed/replaced draft on the same document and layer.
      if (draftVersion !== draftVersionRef.current) return nothing;
      if (applyingVersionRef.current === draftVersion) return nothing;
      const stale = discardStaleDraft();
      const draft = draftRef.current;
      // The reason the active layer refuses comes first, as it does for the other commands; then a
      // draft that is gone, or a stack it did not preview, is nothing to apply.
      const built = buildArgs(stack);

      let result: RasterCommandResult;
      if (built.kind === 'refused') result = { ok: false, refusal: built.refusal };
      else if (
        built.kind === 'empty' ||
        stale ||
        !draft ||
        draft.generation !== draftVersion ||
        built.layerId !== draft.layerId ||
        !sameStack(draft.stack, stack)
      )
        result = nothing;
      else {
        const { getCurrentState: current, layerCallbacks: live } = liveRef.current;
        const state = current();
        const preview = draft.entry;
        const cachedRaster = preview?.layer?.tmpCanvas;
        const reusePreview =
          preview !== null &&
          preview !== undefined &&
          ownsPreviewSlot(draft, state, previewLayers.current) &&
          state.activeLayerId === draft.layerId &&
          (state.branchRevision ?? 0) === draft.branchRevision &&
          state.historyIndex === draft.historyIndex &&
          preview.toolArgs?.toolName === 'filter' &&
          isEqual(preview.toolArgs, built.toolArgs) &&
          !!cachedRaster &&
          cachedRaster.width > 0 &&
          cachedRaster.height > 0 &&
          sameLayerMaterializationInputs(draft.baseLayer, state.layers[draft.layerId]);

        applyingVersionRef.current = draftVersion;
        // Keep a current, empty draft while the writer runs so the post-dispatch render does not
        // mistake the consumed preview for an unrelated stale draft. On refusal, restore the
        // original record; the guarded cache path never clears it on a failed ownership check.
        const committing: FilterGalleryDraft = { ...draft, entry: null };
        const retryDraft: FilterGalleryDraft = reusePreview ? draft : { ...draft, entry: null };
        draftRef.current = committing;
        try {
          if (!reusePreview) releaseDraftPreview(draft, state, previewLayers.current, live.cancelLayerPreview);
          const committed = await live.updateLayerByTool({
            id: built.layerId,
            toolArgs: built.toolArgs,
            ...(reusePreview && preview
              ? {
                  expectedPreview: {
                    record: preview,
                    layerId: draft.layerId,
                    documentId: draft.documentId,
                    documentRevision: draft.documentRevision,
                    branchRevision: draft.branchRevision,
                    historyIndex: draft.historyIndex,
                  },
                }
              : {}),
          });
          if (committed && draftRef.current === committing) {
            draftRef.current = null;
            advanceDraftVersion();
          } else if (draftRef.current === committing) {
            draftRef.current = retryDraft;
          }
          result = committed
            ? RASTER_COMMAND_OK
            : { ok: false, refusal: rasterCommandFailure('filter', 'commit-refused') };
        } finally {
          if (applyingVersionRef.current === draftVersion) applyingVersionRef.current = null;
        }
      }
      record(result, scope);
      return result;
    },
    [advanceDraftVersion, buildArgs, discardStaleDraft, draftVersion, previewLayers, record, scope]
  );

  /** Discards the draft's own preview, on the layer it belongs to. Records nothing. */
  const cancelPreview = useCallback((): void => {
    if (draftVersion !== draftVersionRef.current) return;
    discardDraft(false);
    record(RASTER_COMMAND_OK, scope);
  }, [discardDraft, draftVersion, record, scope]);

  return { previewStack, applyStack, cancelPreview, refusal, status: refusal ?? failure };
};
