import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { sameLayerMaterializationInputs } from '../contexts/layer-presentation.ts';
import { describeProcessorStaging } from '../contexts/presentation-evaluator.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import { activeFilters, normalizeFilterStack, type FilterStack } from '../filters/filter-stack.ts';
import { filterStackNeedsGpu, withGpuRunScope } from '../filters/gpu-filter-dispatch.ts';
import type { GpuFailureReason, GpuLifecycleSnapshot } from '../filters/gpu-runner-lifecycle.ts';
import { getGpuState } from '../filters/webgl2-filter-runner.ts';
import type { FilterToolArgs } from '../tools/filter.ts';
import {
  RASTER_COMMAND_OK,
  rasterCommandFailure,
  rasterCommandRefusal,
  rasterCommandSize,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from './raster-command-refusal.ts';
import { commandStatusScope, useScopedCommandFailure, retireCommandRefusal } from './command-status-store.ts';
import {
  isFilterGalleryPreview,
  ownsPreviewSlot,
  registerFilterGalleryDraftOwner,
  releaseDraftPreview,
  reusableDraftPreview,
  sameDraftDocument,
  type FilterGalleryDraft,
} from './filter-gallery-draft.ts';
import type { Layer, LayerId, LayerPreviewRecord } from '../contexts/layer-types.ts';
import type { Selection } from '../contexts/general-types.ts';
import { filterDialogGpuRefusal, filterGpuRefusal, filterMenuGpuRefusal } from './filter-gpu-refusal.ts';
import {
  filterGalleryAdmissionRefusal,
  filterLiveGpuState,
  gpuPeekOf,
  gpuProbeOnAdmittedPage,
  runnerGpuAvailable,
  runnerGpuMaxSide,
  type GpuAnswer,
  type LiveFilterRunPurpose,
} from './filter-run-admission.ts';
import { useGpuState } from './useGpuState.ts';
import { useGpuRetryWhileRefused, usePreviewWhenGpuBack } from './useGpuRetryWhileRefused.ts';

/** The name the Gallery's reasons use (`rasterCommandRefusal`'s label for `filter`). */
const GALLERY_LABEL = 'Filter Gallery';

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
  /** Whether the WebGL2 path can run now; the runner's own answer unless a test supplies another. */
  gpuAvailable?: () => boolean;
  /** The longest raster side the GPU takes, or null when unknown; the runner's own answer unless a test supplies another. */
  gpuMaxSide?: () => number | null;
  /** The GPU lifecycle, for the reason the GPU cannot run; `getGpuState` unless a test supplies another. */
  gpuState?: () => GpuLifecycleSnapshot;
  /** What a runner already in hand answers, asked of nothing that can create one; the runner's own unless a test supplies the questions. */
  gpuPeek?: () => GpuAnswer;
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
export const useFilterGallery = ({
  onDraftDiscarded,
  gpuAvailable = runnerGpuAvailable,
  gpuMaxSide = runnerGpuMaxSide,
  gpuState = getGpuState,
  gpuPeek = gpuPeekOf(gpuAvailable, gpuMaxSide),
}: FilterGalleryOptions = {}) => {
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
  const { failure, begin } = useScopedCommandFailure(scope);

  const draftRef = useRef<FilterGalleryDraft | null>(null);
  const draftVersionRef = useRef(0);
  const [draftVersion, setDraftVersion] = useState(0);
  const mountedRef = useRef(false);
  const applyingVersionRef = useRef<number | null>(null);
  const liveRef = useRef({
    getCurrentState,
    layerCallbacks,
    onDraftDiscarded,
    gpuAvailable,
    gpuMaxSide,
    gpuState,
    gpuPeek,
  });
  const advanceDraftVersion = useCallback(() => {
    const next = draftVersionRef.current + 1;
    draftVersionRef.current = next;
    if (mountedRef.current) setDraftVersion(next);
    return next;
  }, []);
  useLayoutEffect(() => {
    liveRef.current = {
      getCurrentState,
      layerCallbacks,
      onDraftDiscarded,
      gpuAvailable,
      gpuMaxSide,
      gpuState,
      gpuPeek,
    };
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
    // PEWORK-2046: with no draft left, a refused Copy's reason is no longer true. Cancel changes no scope that would hide it.
    if (!draftRef.current) retireCommandRefusal('filter-draft-pending');
  });

  // The tool switch discards the draft before it commits (`goToTool`), and an unmount for any other
  // reason must not leave this draft's preview behind for a later commit to record. Export and
  // autosave read the draft's record instead, to leave it out (`filterGalleryDraftPreviews`).
  useLayoutEffect(() => {
    mountedRef.current = true;
    const unregister = registerFilterGalleryDraftOwner({
      discard: (emptyPanel) => discardDraft(emptyPanel),
      holdsDraft: () => draftRef.current !== null,
      holdsGalleryDraft: (current) => draftRef.current !== null && sameDraftDocument(draftRef.current, current),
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
      retireCommandRefusal('filter-draft-pending');
    };
  }, [discardDraft, previewLayers]);

  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const activePreview = activeLayer ? previewLayers.current[activeLayer.id] : undefined;
  // PEWORK-1033: the Gallery's filters (Invert) run on the GPU only. Once the lifecycle is `blocked`
  // nothing will change until a reload, so Apply is disabled with that reason; this never probes the GPU.
  // `useGpuState` re-renders on a lifecycle change; the value read is the `gpuState` option, as `buildArgs` reads it.
  useGpuState();
  const gpuLifecycle = gpuState();
  const refusal: RasterCommandRefusal | null =
    rasterCommandRefusal('filter', {
      layer: activeLayer,
      layers,
      // Advisory, for the render: another tool's preview. Each call judges the exact record instead.
      foreignPreview: Boolean(activePreview && !isFilterGalleryPreview(activePreview)),
      hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
    }) ?? (activeLayer ? filterMenuGpuRefusal(gpuLifecycle, GALLERY_LABEL) : null);

  /**
   * PEWORK-1033: why `stack` must not run on `target` now, or null: the GPU (from the lifecycle, as the dialog
   * asks it) and then the admission gate, as a preview or as Apply's commit. Asked before anything is staged, and
   * only for a run of the processor: never for replay, nor for an Apply that publishes its preview's record.
   */
  const runRefusal = useCallback(
    (
      stack: FilterStack,
      target: Layer,
      selected: Selection | null,
      purpose: LiveFilterRunPurpose
    ): RasterCommandRefusal | null => {
      const size = rasterCommandSize(target);
      const needsGpu = filterStackNeedsGpu(stack);
      const live = liveRef.current;
      let available = false;
      let maxSide: number | null = null;
      if (needsGpu) {
        const probed = gpuProbeOnAdmittedPage(GALLERY_LABEL, live);
        if (!probed.ok) return probed.refusal;
        available = probed.value.available;
        maxSide = probed.value.maxSide;
        const noGpu = filterDialogGpuRefusal(
          { gpuAvailable: available, gpuState: live.gpuState(), ...size, gpuMaxSide: maxSide },
          GALLERY_LABEL
        );
        if (noGpu) return noGpu;
      }
      return filterGalleryAdmissionRefusal(
        {
          stack,
          ...size,
          hasSelection: Boolean(selected),
          rasterMask: selected?.rasterMask,
          purpose,
          gpuState: filterLiveGpuState(available, live.gpuState()),
          maxTextureSize: maxSide,
        },
        GALLERY_LABEL
      );
    },
    []
  );

  /**
   * The args for `input` on the active layer, read from the live store. With a purpose, `runRefusal` is asked
   * before anything is staged; Apply passes none and asks only when it will run the processor.
   */
  const buildArgs = useCallback(
    (input: FilterStack, purpose: LiveFilterRunPurpose | null): BuiltArgs => {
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
      const refusedToRun = purpose === null ? null : runRefusal(stack, target, activeSelection, purpose);
      if (refusedToRun) return { kind: 'refused', refusal: refusedToRun };
      let selection: FilterToolArgs['selection'];
      if (activeSelection) {
        try {
          // The selection needs only the staged raster's frame: a run stages the pixels itself, and an Apply that
          // publishes its preview's record, or that the gate refuses, stages none (PEWORK-1528).
          const frame = describeProcessorStaging(target, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
          selection = { ...getSelectionProcessorSnapshot(activeSelection, frame.bounds) };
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
    [previewLayers, runRefusal]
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

  /** The refusal for a run's own GPU failure (`withGpuRunScope`), or null when it had none. */
  const gpuRunRefusal = useCallback(
    (gpuFailure: GpuFailureReason | null): RasterCommandRefusal | null =>
      gpuFailure
        ? filterGpuRefusal(gpuFailure, GALLERY_LABEL, { blocked: liveRef.current.gpuState().state === 'blocked' })
        : null,
    []
  );

  /**
   * Shows `stack` on the canvas without recording anything. A stack with no visible filter, or one
   * that is refused, shows no preview, so the canvas never shows a stack the status says cannot run.
   */
  const previewStack = useCallback(
    (stack: FilterStack): RasterCommandResult => {
      // A callback retained by an older render cannot create a preview in a replacement draft.
      if (draftVersion !== draftVersionRef.current) return RASTER_COMMAND_OK;
      const completeStatus = begin();
      // The stack was composed for a layer that is no longer active: it has been emptied, and
      // nothing of it may preview on the layer that is.
      if (discardStaleDraft()) {
        completeStatus(RASTER_COMMAND_OK);
        return RASTER_COMMAND_OK;
      }
      const { getCurrentState: current, layerCallbacks: live } = liveRef.current;
      const releaseOwnPreview = () => {
        const draft = draftRef.current;
        if (draft) releaseDraftPreview(draft, current(), previewLayers.current, live.cancelLayerPreview);
      };
      // PEWORK-2049: an emptied stack is no draft at all, even on a layer that would refuse one. There is nothing to
      // apply or cancel, so nothing may hold the photo.
      const built = normalizeFilterStack(stack).filters.length === 0 ? null : buildArgs(stack, 'preview');
      let result: RasterCommandResult;
      if (!built) {
        // Revoked, not only cleared: a callback kept from before this one must not bring the draft back.
        discardDraft(false);
        result = RASTER_COMMAND_OK;
      } else if (built.kind === 'empty') {
        // Hidden filters are still this layer's stack.
        releaseOwnPreview();
        bindDraft(stack, null);
        result = RASTER_COMMAND_OK;
      } else if (built.kind === 'refused') {
        // Still this layer's stack: a refusal the user resolves in place (Unlock) must not hand the
        // stack to whichever layer is selected next.
        releaseOwnPreview();
        bindDraft(stack, null);
        result = { ok: false, refusal: built.refusal };
      } else {
        // The run's own GPU failure, if it had one (`withGpuRunScope`): `tempUpdateLayer` reports only false.
        const { value: previewed, gpuFailure } = withGpuRunScope(() =>
          live.tempUpdateLayer({ id: built.layerId, toolArgs: built.toolArgs })
        );
        if (previewed) {
          // `tempUpdateLayer` writes a new record on every preview: that record is this draft's token.
          bindDraft(stack, previewLayers.current[built.layerId] ?? null);
          result = RASTER_COMMAND_OK;
        } else {
          bindDraft(stack, draftRef.current?.entry ?? null);
          result = {
            ok: false,
            refusal: gpuRunRefusal(gpuFailure) ?? rasterCommandFailure('filter', 'preview-failed'),
          };
        }
      }
      completeStatus(result);
      return result;
    },
    [begin, bindDraft, buildArgs, discardDraft, discardStaleDraft, draftVersion, gpuRunRefusal, previewLayers]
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
      const completeStatus = begin();
      const stale = discardStaleDraft();
      const draft = draftRef.current;
      // The reason the active layer refuses comes first, as it does for the other commands; then a
      // draft that is gone, or a stack it did not preview, is nothing to apply.
      // No purpose: the GPU and admission are asked below, only if Apply will run the processor.
      const built = buildArgs(stack, null);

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
        // The one record Apply may publish instead of computing, or null: compute once.
        const reusable = reusableDraftPreview(draft, state, previewLayers.current, built.toolArgs);
        // PEWORK-1033: publishing the preview's record runs nothing and allocates nothing, so only a recompute
        // asks the GPU and the admission gate, as a commit.
        const target = state.layers[built.layerId];
        const refusedToRun =
          reusable || !target
            ? null
            : runRefusal(
                normalizeFilterStack(stack),
                target,
                getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null),
                'commit'
              );
        if (refusedToRun) {
          completeStatus({ ok: false, refusal: refusedToRun });
          return { ok: false, refusal: refusedToRun };
        }

        applyingVersionRef.current = draftVersion;
        // Keep a current, empty draft while the writer runs so the post-dispatch render does not
        // mistake the consumed preview for an unrelated stale draft. On refusal, restore the
        // original record; the guarded cache path never clears it on a failed ownership check.
        const committing: FilterGalleryDraft = { ...draft, entry: null };
        const retryDraft: FilterGalleryDraft = reusable ? draft : { ...draft, entry: null };
        draftRef.current = committing;
        try {
          if (!reusable) releaseDraftPreview(draft, state, previewLayers.current, live.cancelLayerPreview);
          // The processor runs in the synchronous part of the commit, so the scope sees this Apply's own
          // GPU failure and no other run's.
          const started = withGpuRunScope(() =>
            live.updateLayerByTool({
              id: built.layerId,
              toolArgs: built.toolArgs,
              ...(reusable
                ? {
                    expectedPreview: {
                      record: reusable,
                      layerId: draft.layerId,
                      documentId: draft.documentId,
                      documentRevision: draft.documentRevision,
                      branchRevision: draft.branchRevision,
                      historyIndex: draft.historyIndex,
                    },
                  }
                : {}),
            })
          );
          const committed = await started.value;
          if (committed && draftRef.current === committing) {
            draftRef.current = null;
            advanceDraftVersion();
          } else if (draftRef.current === committing) {
            draftRef.current = retryDraft;
          }
          result = committed
            ? RASTER_COMMAND_OK
            : {
                ok: false,
                refusal: gpuRunRefusal(started.gpuFailure) ?? rasterCommandFailure('filter', 'commit-refused'),
              };
        } catch (error) {
          // A writer that rejects reports nothing. The History says whether it took the edit first: if not, the draft
          // stays for an explicit retry and the failure is shown; if so, the draft is spent.
          if (current().history === state.history) {
            if (draftRef.current === committing) {
              // A recomputing writer stages its result before publishing it; a later flush would record that.
              if (!reusable) live.cancelLayerPreview(built.layerId);
              draftRef.current = retryDraft;
            }
            completeStatus({ ok: false, refusal: rasterCommandFailure('filter', 'commit-refused') });
          } else if (draftRef.current === committing) {
            draftRef.current = null;
            advanceDraftVersion();
            // The stack is committed; left in the panel it would preview a second time on top of itself.
            liveRef.current.onDraftDiscarded?.();
          }
          throw error;
        } finally {
          if (applyingVersionRef.current === draftVersion) applyingVersionRef.current = null;
        }
      }
      completeStatus(result);
      return result;
    },
    [advanceDraftVersion, begin, buildArgs, discardStaleDraft, draftVersion, gpuRunRefusal, previewLayers, runRefusal]
  );

  /** Discards the draft's own preview, on the layer it belongs to. Records nothing. */
  const cancelPreview = useCallback((): void => {
    if (draftVersion !== draftVersionRef.current) return;
    const completeStatus = begin();
    discardDraft(false);
    completeStatus(RASTER_COMMAND_OK);
  }, [begin, discardDraft, draftVersion]);

  // PEWORK-1036: a GPU refusal left on screen asks the GPU again after the backoff, and the draft previews again
  // when the GPU is back.
  const gpuRefused = (refusal ?? failure)?.code === 'needs-gpu';
  useGpuRetryWhileRefused(gpuRefused);
  // Never while an Apply is in flight: its own GPU check may bring the GPU back, and the draft is the commit's.
  const previewDraftAgain = useCallback(() => {
    const draft = draftRef.current;
    if (draft && applyingVersionRef.current === null) previewStack(draft.stack);
  }, [previewStack]);
  usePreviewWhenGpuBack(gpuRefused, gpuLifecycle.state, previewDraftAgain);

  return { previewStack, applyStack, cancelPreview, refusal, status: refusal ?? failure };
};
