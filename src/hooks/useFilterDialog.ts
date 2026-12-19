import { isEqual } from 'lodash-es';
import { TOOL_ACTION } from '../util/constants.ts';
import type { FilterHistoryTail } from '../contexts/filter-history-tail.ts';
import { isLiveFilterCandidate, LIVE_FILTER_MAX_LATENCY_MS } from './filter-live-eligibility.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { stageProcessorInput } from '../contexts/presentation-evaluator.ts';
import type { Layer, LayerId } from '../contexts/layer-types.ts';
import { sameLayerExceptPresentation, sameLayerMaterializationInputs } from '../contexts/layer-presentation.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../util/selection-mask.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../util/selection.ts';
import {
  clampFilterParam,
  isIdentityFilterStack,
  resolveFilterEdgeMode,
  type FilterStackV2,
} from '../filters/filter-contract.ts';
import { getGpuState, getWebGL2FilterRunner, subscribeGpuState } from '../filters/webgl2-filter-runner.ts';
import type { GpuFailureReason, GpuLifecycleSnapshot } from '../filters/gpu-runner-lifecycle.ts';
import { withGpuRunScope } from '../filters/gpu-filter-dispatch.ts';
import {
  getFilterDefinition,
  type FilterParams,
  type FilterRaster,
  type RegisteredFilterType,
} from '../filters/filter-registry.ts';
import { clearPrecomputedFilterResult, offerPrecomputedFilterResult } from '../filters/precomputed-filter-result.ts';
import { runSliced, yieldToEventLoop, type SlicedRunOptions } from '../filters/sliced-runner.ts';
import type { FilterToolArgs } from '../tools/filter.ts';
import {
  RASTER_COMMAND_OK,
  rasterCommandSize,
  rasterCommandFailure,
  rasterCommandPixelCount,
  rasterCommandRefusal,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from './raster-command-refusal.ts';
import {
  ownsPreviewSlot,
  reusableDraftPreview,
  registerFilterGalleryDraftOwner,
  releaseDraftPreview,
  type FilterPreviewDraft,
} from './filter-gallery-draft.ts';
import { readLayerFilterRasterInBands } from './filter-layer-raster.ts';
import { filterDialogGpuRefusal, filterGpuRefusal } from './filter-gpu-refusal.ts';
import { filterDialogAdmissionRefusal, filterLiveGpuState } from './filter-run-admission.ts';
import { useGpuRetryWhileRefused } from './useGpuRetryWhileRefused.ts';

/**
 * A filter command's dialog (PEWORK-245, FLT-06): `Filter ▸ Blur ▸ Gaussian Blur…` and the commands
 * that follow it. One filter and its parameters from the registry schema.
 *
 * **The session.** Opening the dialog captures the document (id, revision, branch and history
 * index), the active layer and, once it previews, the exact preview record it installed in that
 * layer's slot. It is a draft in `filter-gallery-draft.ts`'s sense and registers there, so the tool
 * switch and the layer commands discard it (the dialog closes, as Cancel would) and export and
 * autosave leave its preview out, exactly as for a Filter Gallery draft.
 *
 * - **Preview** goes through `tempUpdateLayer` and records nothing. It runs on the next animation
 *   frame after a change, with the values current then: a burst of slider input previews once,
 *   with the latest value, and a frame still pending when the dialog closes never runs. A preview
 *   that is refused or fails removes the dialog's own preview, so the canvas never shows a result
 *   for values the dialog no longer holds. Identity values (`FilterDefinition.isIdentity`) show the
 *   layer's own pixels without running the filter.
 * - **Automatic sessions** publish an owned preview after a short quiet period. Further changes
 *   replace the session’s unchanged history tail and render from the original raster. If the
 *   elapsed-time check fails, the dialog returns to explicit Apply. The check measures application
 *   work and cannot establish the time of the compositor’s next paint.
 * - **Cancel** removes only the preview record the session installed (a newer preview in the slot,
 *   another tool's or another session's, is left alone) and records nothing.
 * - **OK** first checks the session against the store as it is now: same document, revision,
 *   branch and history index, its layer still active, and, if it previewed, its own record still in
 *   the slot. Otherwise it records nothing and the dialog closes. Then it removes its own preview
 *   and commits the same args through `updateLayerByTool`: one `TOOL_ACTION`, named for the filter
 *   in the History panel (`toolArgsHistoryTitle`). Identity values record nothing.
 *
 * The args are a version 2 stack of this one filter, with the edge rule resolved now, for this
 * layer, and the active selection's snapshot, built the way the Filter Gallery builds them: what the
 * preview shows is what OK commits. Every call reads the live store and the latest layer callbacks.
 *
 * **Filters that run in slices** (PEWORK-248: Median, Surface Blur, Dust and Scratches, whose
 * definition says `execution: 'async-cpu-sliced'`). They cost seconds to minutes per megapixel on
 * the CPU, so there is no live preview and nothing is shown on the canvas until OK. OK reads the
 * layer's raster, runs the filter's `sliced` form cooperatively on the main thread (`runSliced`:
 * time-sliced, yielding to the event loop, with progress), and only when every slice is done offers
 * the bytes to the `filter` processor (`precomputed-filter-result.ts`) and commits through the same
 * `updateLayerByTool` call as any other filter: one `TOOL_ACTION`, replayed by its stored args alone.
 * Cancel (the button or Escape) while it runs aborts between slices and leaves the dialog open with
 * the values as they were; nothing is committed, no preview exists to remove, and the run's buffers
 * are dropped. Cancel when nothing runs closes the dialog as before. A session that ends mid-run
 * (the tool switch, an undo, an unmount) aborts the run and records nothing.
 */

/** The session a dialog captured when it opened. */
export type FilterDialogSession = FilterPreviewDraft & Readonly<{ branchRevision: number; historyIndex: number }>;

/** Schedules `run` once, soon; returns a function that cancels it if it has not run. */
export type PreviewScheduler = (run: () => void) => () => void;

const animationFrameScheduler: PreviewScheduler = (run) => {
  const handle = requestAnimationFrame(run);
  return () => cancelAnimationFrame(handle);
};

/** Each filter's values from its last OK, for this session of the app only (never stored). */
const rememberedParams = new Map<RegisteredFilterType, FilterParams>();

/** The values the dialog for `type` opens with: those of its last OK, else the schema defaults. */
export function initialFilterDialogParams(type: RegisteredFilterType): FilterParams {
  const definition = getFilterDefinition(type);
  const remembered = rememberedParams.get(type);
  return Object.fromEntries(
    definition.params.map((schema) => [schema.key, clampFilterParam(remembered?.[schema.key], schema)])
  );
}

/** For tests: forget every remembered value. */
export function forgetFilterDialogParamsForTests(): void {
  rememberedParams.clear();
}

/** The stored stack for `params` on `layer`: one entry, the current algo, the edge rule resolved now. */
export function filterDialogStack(
  type: RegisteredFilterType,
  params: FilterParams,
  layer: Pick<Layer, 'isBedrock'>
): FilterStackV2 {
  const definition = getFilterDefinition(type);
  return {
    version: 2,
    edge: resolveFilterEdgeMode(layer),
    filters: [{ id: type, type, algo: definition.algo, enabled: true, params: { ...params } }],
  };
}

type BuiltArgs =
  | Readonly<{ kind: 'args'; layerId: LayerId; stack: FilterStackV2; toolArgs: FilterToolArgs }>
  | Readonly<{ kind: 'refused'; refusal: RasterCommandRefusal }>;

export type FilterDialogOptions = Readonly<{
  type: RegisteredFilterType;
  /** Called once when the dialog's session ends: OK, Cancel, or a discard from outside. */
  onClose: () => void;
  /** When previews run; the next animation frame unless a test supplies another. */
  schedulePreview?: PreviewScheduler;
  /** Whether the WebGL2 path can run now; the runner's own answer unless a test supplies another. */
  gpuAvailable?: () => boolean;
  /** The longest raster side the GPU path takes; the runner's own answer unless a test supplies another. */
  gpuMaxSide?: () => number | null;
  /** The GPU lifecycle, for the reason the GPU cannot run; `getGpuState` unless a test supplies another. */
  gpuState?: () => GpuLifecycleSnapshot;
  /** For tests: the raster a sliced filter reads from the layer, in one task; `readLayerFilterRasterInBands` by default. */
  readRaster?: (layer: Layer) => FilterRaster;
  /** For tests: the scheduler, clock and slice budget of a sliced run; `runSliced`'s own by default. */
  slicedRun?: Pick<SlicedRunOptions, 'yieldToEventLoop' | 'now' | 'sliceBudgetMs'>;
  /** Override hardware admission in deterministic session tests. */
  liveCandidate?: (type: RegisteredFilterType, width: number, height: number) => boolean;
}>;

/** How far a sliced run is: whole percent, and the time left once enough has run to say. */
export type FilterRunProgress = Readonly<{ percent: number; etaMs: number | null }>;

/** The share of the work that must be done before the time left is estimated from the time taken. */
const ETA_AFTER_FRACTION = 0.05;

/** A context the runner cannot use, however it fails, is no WebGL2: the probe never throws. */
const webgl2Available = (): boolean => {
  try {
    return getWebGL2FilterRunner() !== null;
  } catch {
    return false;
  }
};

/** Thrown inside the read-and-plan phase when the dialog closed or Cancel was pressed between its tasks. */
class RunLeftError extends Error {}

/** The runner's texture limit per side, or null with no usable runner. */
const webgl2MaxSide = (): number | null => {
  try {
    return getWebGL2FilterRunner()?.maxTextureSize ?? null;
  } catch {
    return null;
  }
};

export const useFilterDialog = ({
  type,
  onClose,
  schedulePreview = animationFrameScheduler,
  gpuAvailable = webgl2Available,
  gpuMaxSide = webgl2MaxSide,
  gpuState = getGpuState,
  readRaster,
  slicedRun,
  liveCandidate = isLiveFilterCandidate,
}: FilterDialogOptions) => {
  const [{ previewLayers, getCurrentState, layers, activeLayerId, finishLiveFilterPresentation }] = useStore();
  const layerCallbacks = useLayers();
  const definition = getFilterDefinition(type);
  const label = definition.label;
  const sliced = definition.execution === 'async-cpu-sliced';

  const [params, setParams] = useState<FilterParams>(() => initialFilterDialogParams(type));
  const [preview, setPreview] = useState(true);
  const [status, setStatus] = useState<RasterCommandRefusal | null>(null);
  const [progress, setProgress] = useState<FilterRunProgress | null>(null);
  const [liveDisabled, setLiveDisabled] = useState(false);
  const [liveAdmitted, setLiveAdmitted] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  const liveApply = !sliced && !liveDisabled && liveAdmitted;
  const finishLiveRef = useRef<(() => Promise<RasterCommandResult>) | null>(null);
  const liveModeRef = useRef(false);
  const liveDisabledRef = useRef(false);
  useLayoutEffect(() => {
    liveModeRef.current = liveApply;
  }, [liveApply]);
  const baselineRef = useRef<Layer | null>(null);
  const tailRef = useRef<FilterHistoryTail | null>(null);
  const inputTimeRef = useRef<number | null>(null);
  const invalidDraftsRef = useRef(new Set<string>());
  const suspendedInputRef = useRef(false);
  const selectionRef = useRef<ReturnType<typeof getActiveSelection>>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestPreviewRef = useRef<(() => void) | null>(null);
  const cancelSettle = useCallback(() => {
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
  }, []);

  // PEWORK-1036: a GPU refusal left on screen asks the GPU again after the backoff; the subscription below re-previews.
  useGpuRetryWhileRefused(!sliced && status?.code === 'needs-gpu');

  const liveRef = useRef({
    getCurrentState,
    finishLiveFilterPresentation,
    layerCallbacks,
    onClose,
    schedulePreview,
    params,
    preview,
    gpuAvailable,
    gpuMaxSide,
    gpuState,
    readRaster,
    slicedRun,
  });
  useLayoutEffect(() => {
    liveRef.current = {
      getCurrentState,
      finishLiveFilterPresentation,
      layerCallbacks,
      onClose,
      schedulePreview,
      params,
      preview,
      gpuAvailable,
      gpuMaxSide,
      gpuState,
      readRaster,
      slicedRun,
    };
  });

  const sessionRef = useRef<FilterDialogSession | null>(null);
  const closedRef = useRef(false);
  /** The sliced run in flight, if any: aborting it is what Cancel does while it runs. */
  const abortRef = useRef<AbortController | null>(null);
  /** OK's commit is in flight: the history index it moves is the commit's own, not a stale session. */
  const committingRef = useRef(false);
  /** A preview or commit of this dialog is running: the GPU state changes it causes are its own news. */
  const runningRef = useRef(false);
  const cancelPendingRef = useRef<(() => void) | null>(null);

  const cancelPending = useCallback(() => {
    cancelPendingRef.current?.();
    cancelPendingRef.current = null;
  }, []);

  /** Removes the session's own preview, if the slot still holds exactly it; records nothing. */
  const releaseOwnPreview = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    const { getCurrentState: current, layerCallbacks: live } = liveRef.current;
    releaseDraftPreview(session, current(), previewLayers.current, live.cancelLayerPreview);
    sessionRef.current = { ...session, entry: null };
  }, [previewLayers]);

  /** Whether the session still describes the store: see "OK" above. */
  const isCurrentSession = useCallback(
    (session: FilterDialogSession): boolean => {
      const state = liveRef.current.getCurrentState();
      return (
        state.documentId === session.documentId &&
        state.documentRevision === session.documentRevision &&
        state.branchRevision === session.branchRevision &&
        state.historyIndex === session.historyIndex &&
        state.activeLayerId === session.layerId &&
        ((!liveModeRef.current && !tailRef.current) ||
          getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null) === selectionRef.current) &&
        Boolean(state.layers[session.layerId]) &&
        sameLayerMaterializationInputs(session.baseLayer, state.layers[session.layerId]) &&
        (session.entry === null || previewLayers.current[session.layerId] === session.entry)
      );
    },
    [previewLayers]
  );

  /** Ends the session: no pending preview, no preview of its own left behind, `onClose` once. */
  const close = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    cancelSettle();
    abortRef.current?.abort();
    cancelPending();
    releaseOwnPreview();
    const session = sessionRef.current;
    if (tailRef.current && session)
      liveRef.current.finishLiveFilterPresentation(tailRef.current, session.documentId, session.documentRevision);
    sessionRef.current = null;
    liveRef.current.onClose();
  }, [cancelPending, cancelSettle, releaseOwnPreview]);

  /** Why the command cannot run on the session's layer now, or null: `rasterCommandRefusal`'s answer. */
  const currentRefusal = useCallback((): RasterCommandRefusal | null => {
    const session = sessionRef.current;
    const state = liveRef.current.getCurrentState();
    const layer = session ? state.layers[session.layerId] : undefined;
    const slot = session ? previewLayers.current[session.layerId] : undefined;
    return rasterCommandRefusal(
      'filter',
      {
        layer,
        layers: state.layers,
        foreignPreview: Boolean(slot && slot !== session?.entry),
        hasSelection: Boolean(getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null)),
      },
      label
    );
  }, [label, previewLayers]);

  /**
   * PEWORK-1033: the admission gate's answer for `values` on the session's layer, or null when the run may
   * start (`filter-run-admission.ts`). The texture limit is `null` when unknown, never 0.
   */
  const admissionRefusal = useCallback(
    (values: FilterParams, purpose: 'preview' | 'commit'): RasterCommandRefusal | null => {
      const session = sessionRef.current;
      const live = liveRef.current;
      const state = live.getCurrentState();
      const target = session ? state.layers[session.layerId] : undefined;
      if (!target) return null;
      // A sliced filter has no GPU form: its plan is CPU only, and the GPU is not probed for it.
      const available = !sliced && live.gpuAvailable();
      return filterDialogAdmissionRefusal(
        {
          type,
          params: values,
          ...rasterCommandSize(target),
          hasSelection: Boolean(getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null)),
          purpose,
          gpuState: filterLiveGpuState(available, live.gpuState()),
          maxTextureSize: available ? (live.gpuMaxSide() ?? null) : null,
        },
        label
      );
    },
    [label, sliced, type]
  );

  /** The args for `values` on the session's layer, from the live store. */
  const buildArgs = useCallback(
    (values: FilterParams, purpose: 'preview' | 'commit'): BuiltArgs => {
      const session = sessionRef.current;
      const state = liveRef.current.getCurrentState();
      const layer = session ? state.layers[session.layerId] : undefined;
      const refused = currentRefusal();
      if (refused) return { kind: 'refused', refusal: refused };
      // `rasterCommandRefusal` answers `no-layer` and `no-pixels` first, so both are present here.
      const target = tailRef.current && baselineRef.current ? baselineRef.current : layer!;
      // A filter with a GPU form runs on the GPU only (PEWORK-1027): with no usable GPU, at any
      // size, or a side over its texture limit, refuse here, before anything runs. A sliced filter
      // has no GPU form, so the rule does not apply to it.
      const needsGpu = sliced
        ? null
        : filterDialogGpuRefusal(
            {
              gpuAvailable: liveRef.current.gpuAvailable(),
              gpuState: liveRef.current.gpuState(),
              ...rasterCommandSize(target),
              gpuMaxSide: liveRef.current.gpuMaxSide(),
            },
            label
          );
      if (needsGpu) return { kind: 'refused', refusal: needsGpu };
      // PEWORK-1033: a preview asks the admission gate here, before anything is staged. OK asks in `ok`,
      // after its identity check, so identity values still close the dialog without running.
      const stack = filterDialogStack(type, values, target);
      // Identity values run nothing (the preview shows the layer's own pixels), so they are not admitted.
      if (purpose === 'preview' && !isIdentityFilterStack(stack)) {
        const refusedToRun = admissionRefusal(values, 'preview');
        if (refusedToRun) return { kind: 'refused', refusal: refusedToRun };
      }

      const activeSelection = getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null);
      let selection: FilterToolArgs['selection'];
      if (activeSelection) {
        try {
          const bitmap = (target.tmpCanvas ?? target.bitmap)!;
          const staged = stageProcessorInput(target, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
          selection = { ...getSelectionProcessorSnapshot(activeSelection, staged.bounds) };
        } catch (error) {
          console.error(`${label} cannot stage the active layer ${target.id}`, error);
          return { kind: 'refused', refusal: rasterCommandFailure('filter', 'stage-failed', label) };
        }
      }
      return {
        kind: 'args',
        layerId: target.id,
        stack,
        toolArgs: { toolName: 'filter', stack, ...(selection ? { selection } : {}) },
      };
    },
    [admissionRefusal, currentRefusal, label, sliced, type]
  );

  /** The refusal for this run's own GPU failure (`withGpuRunScope`), or null when it had none. */
  const gpuRunRefusal = useCallback(
    (failure: GpuFailureReason | null): RasterCommandRefusal | null =>
      failure ? filterGpuRefusal(failure, label, { blocked: liveRef.current.gpuState().state === 'blocked' }) : null,
    [label]
  );

  /**
   * `run` as this dialog's own: GPU state changes it causes (the first open creating the context, a
   * failure it reports) do not ask for another preview.
   */
  const asOwnRun = useCallback(<T>(run: () => T): T => {
    const outer = runningRef.current;
    runningRef.current = true;
    try {
      return run();
    } finally {
      runningRef.current = outer;
    }
  }, []);

  /** Publish the exact owned preview, replacing only this session's unchanged history tail. */
  const commitLivePreview = useCallback(
    async (built: Extract<BuiltArgs, { kind: 'args' }>): Promise<boolean> => {
      const session = sessionRef.current;
      if (!session || !isCurrentSession(session) || committingRef.current) return false;
      const state = liveRef.current.getCurrentState();
      const record = reusableDraftPreview(session, state, previewLayers.current, built.toolArgs);
      if (!record) return false;
      if (!baselineRef.current) {
        // Presentation bitmaps may be retired after commit. Own a stable copy of the original raster.
        const source = session.baseLayer.tmpCanvas ?? session.baseLayer.bitmap;
        if (!source || source.width < 1 || source.height < 1) return false;
        try {
          const canvas = new OffscreenCanvas(source.width, source.height);
          const context = canvas.getContext('2d');
          if (!context) return false;
          context.drawImage(source, 0, 0);
          baselineRef.current = { ...session.baseLayer, bitmap: canvas, tmpCanvas: canvas };
        } catch {
          return false;
        }
      }
      const inputTime = inputTimeRef.current;
      const priorTail = tailRef.current;
      committingRef.current = true;
      try {
        let result = false;
        try {
          result = await liveRef.current.layerCallbacks.updateLayerByTool({
            id: built.layerId,
            toolArgs: built.toolArgs,
            expectedPreview: {
              record,
              layerId: session.layerId,
              documentId: session.documentId,
              documentRevision: session.documentRevision,
              branchRevision: session.branchRevision,
              historyIndex: session.historyIndex,
            },
            deferFilterPresentation: true,
            ...(tailRef.current ? { replaceFilterTail: tailRef.current } : {}),
          });
        } catch (error) {
          // Cleanup can fail after the store has published. Reconcile the exact
          // expected transition below before deciding whether another apply is safe.
          console.error('Live filter publication reported a failure', error);
          result = true;
        }
        if (!result) return false;
        const next = liveRef.current.getCurrentState();
        const entry = next.history[next.historyIndex];
        const layer = next.layers[session.layerId];
        if (
          !entry ||
          !layer ||
          next.documentId !== session.documentId ||
          next.documentRevision !== session.documentRevision ||
          entry.actionName !== TOOL_ACTION ||
          entry.layerId !== session.layerId ||
          (next.branchRevision ?? 0) !== session.branchRevision + 1 ||
          next.historyIndex !== session.historyIndex + (priorTail ? 0 : 1) ||
          (priorTail && entry.id !== priorTail.entryId) ||
          !isEqual(entry.args, built.toolArgs)
        )
          return false;
        tailRef.current = {
          entryId: entry.id,
          layerId: session.layerId,
          branchRevision: next.branchRevision ?? 0,
          cursor: next.historyIndex,
        };
        sessionRef.current = {
          ...session,
          baseLayer: layer,
          entry: null,
          documentRevision: next.documentRevision,
          branchRevision: next.branchRevision ?? 0,
          historyIndex: next.historyIndex,
        };
        rememberedParams.set(type, { ...built.stack.filters[0]!.params });
        if (inputTimeRef.current === inputTime) inputTimeRef.current = null;
        return true;
      } finally {
        committingRef.current = false;
        if (inputTimeRef.current !== null && inputTimeRef.current !== inputTime) requestPreviewRef.current?.();
      }
    },
    [isCurrentSession, previewLayers, type]
  );

  const scheduleLiveSettlement = useCallback(
    (built: Extract<BuiltArgs, { kind: 'args' }>) => {
      cancelSettle();
      if (!liveModeRef.current || inputTimeRef.current === null) return;
      const inputTime = inputTimeRef.current;
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        if (closedRef.current || !liveModeRef.current || inputTimeRef.current !== inputTime) return;
        if (performance.now() - inputTime > LIVE_FILTER_MAX_LATENCY_MS) {
          liveDisabledRef.current = true;
          setLiveDisabled(true);
          return;
        }
        void commitLivePreview(built)
          .catch((error: unknown) => {
            console.error('Live filter settlement failed', error);
            return false;
          })
          .then((committed) => {
            if ((!committed || performance.now() - inputTime > LIVE_FILTER_MAX_LATENCY_MS) && !closedRef.current) {
              liveDisabledRef.current = true;
              liveModeRef.current = false;
              setLiveDisabled(true);
            }
          });
      }, 100);
    },
    [cancelSettle, commitLivePreview]
  );

  /** One preview, with the values current now. */
  const runPreview = useCallback(() => {
    cancelPendingRef.current = null;
    const session = sessionRef.current;
    // No preview while OK's commit is in flight: the commit owns the layer until it settles.
    if (closedRef.current || !session || committingRef.current || invalidDraftsRef.current.size > 0) return;
    if (!isCurrentSession(session)) {
      close();
      return;
    }
    setPreviewReady(true);
    const { params: values, preview: showPreview, layerCallbacks: live } = liveRef.current;
    if (sliced) {
      // No preview, ever: it would run the CPU algorithm on the whole layer in one call. What the
      // dialog can say before OK is why the command cannot run on this layer, so it says that.
      setStatus(currentRefusal() ?? admissionRefusal(liveRef.current.params, 'preview'));
      return;
    }
    if (!showPreview) {
      releaseOwnPreview();
      setStatus(null);
      return;
    }
    const previewStarted = performance.now();
    const built = asOwnRun(() => buildArgs(values, 'preview'));
    if (built.kind === 'refused') {
      if (liveModeRef.current) {
        cancelSettle();
        liveDisabledRef.current = true;
        setLiveDisabled(true);
      }
      releaseOwnPreview();
      setStatus(built.refusal);
      return;
    }
    if (isIdentityFilterStack(built.stack) && !tailRef.current) {
      // The result is the layer's own pixels: show those, without running the filter.
      releaseOwnPreview();
      setStatus(null);
      return;
    }
    const { value: previewed, gpuFailure } = asOwnRun(() =>
      withGpuRunScope(() =>
        live.tempUpdateLayer({
          id: built.layerId,
          toolArgs: built.toolArgs,
          ...(tailRef.current && baselineRef.current
            ? {
                filterSession: {
                  baseline: baselineRef.current,
                  currentLayer: session.baseLayer,
                  tail: tailRef.current,
                },
              }
            : {}),
        })
      )
    );
    if (previewed) {
      // `tempUpdateLayer` writes a new record on every preview: that record is the session's token.
      sessionRef.current = { ...session, entry: previewLayers.current[built.layerId] ?? null };
      setStatus(null);
      if (performance.now() - previewStarted > LIVE_FILTER_MAX_LATENCY_MS) {
        cancelSettle();
        liveDisabledRef.current = true;
        setLiveDisabled(true);
      } else if (!liveModeRef.current && !liveDisabledRef.current) {
        const size = rasterCommandSize(session.baseLayer);
        if (liveCandidate(type, size.width, size.height)) {
          liveModeRef.current = true;
          setLiveAdmitted(true);
        }
      }
      scheduleLiveSettlement(built);
    } else {
      cancelSettle();
      if (liveModeRef.current) {
        liveDisabledRef.current = true;
        setLiveDisabled(true);
      }
      releaseOwnPreview();
      setStatus(gpuRunRefusal(gpuFailure) ?? rasterCommandFailure('filter', 'preview-failed', label));
    }
  }, [
    admissionRefusal,
    asOwnRun,
    buildArgs,
    close,
    currentRefusal,
    gpuRunRefusal,
    isCurrentSession,
    label,
    previewLayers,
    releaseOwnPreview,
    scheduleLiveSettlement,
    cancelSettle,
    liveCandidate,
    type,
    sliced,
  ]);

  const requestPreview = useCallback(() => {
    if (closedRef.current) return;
    cancelPending();
    cancelPendingRef.current = liveRef.current.schedulePreview(runPreview);
  }, [cancelPending, runPreview]);

  useLayoutEffect(() => {
    requestPreviewRef.current = requestPreview;
  }, [requestPreview]);

  // Open: capture the session and register it as a draft owner. Unmount: end it.
  useLayoutEffect(() => {
    const state = liveRef.current.getCurrentState();
    closedRef.current = false;
    selectionRef.current = getActiveSelection(state.selections ?? [], state.activeSelectionId ?? null);
    const baseLayer = state.activeLayerId ? state.layers[state.activeLayerId] : undefined;
    sessionRef.current = baseLayer
      ? {
          documentId: state.documentId,
          documentRevision: state.documentRevision,
          branchRevision: state.branchRevision,
          historyIndex: state.historyIndex,
          layerId: baseLayer.id,
          baseLayer,
          entry: null,
        }
      : null;
    if (!sessionRef.current)
      setStatus(rasterCommandRefusal('filter', { layer: undefined, layers: {}, foreignPreview: false }, label));
    const unregister = registerFilterGalleryDraftOwner({
      discard: () => {
        if (invalidDraftsRef.current.size) close();
        else if (liveModeRef.current && finishLiveRef.current) void finishLiveRef.current();
        else close();
      },
      preview: () => {
        const session = sessionRef.current;
        if (!session) return null;
        return ownsPreviewSlot(session, liveRef.current.getCurrentState(), previewLayers.current)
          ? session.entry
          : null;
      },
    });
    return () => {
      unregister();
      abortRef.current?.abort();
      cancelSettle();
      cancelPending();
      releaseOwnPreview();
      const session = sessionRef.current;
      if (!closedRef.current && tailRef.current && session)
        liveRef.current.finishLiveFilterPresentation(tailRef.current, session.documentId, session.documentRevision);
      sessionRef.current = null;
      closedRef.current = true;
    };
  }, [cancelPending, cancelSettle, close, label, previewLayers, releaseOwnPreview]);

  // Every change of values or of the Preview box asks for one preview, on the next frame.
  useEffect(() => {
    requestPreview();
  }, [params, preview, requestPreview]);

  // The GPU went away or came back: the preview and its reason follow (a filter with a GPU form only).
  // Only a change of state or reason counts, never a failure count alone, and never one this dialog's
  // own run caused: a preview that fails on the GPU must not ask for itself again (review finding 1).
  useEffect(() => {
    if (sliced) return undefined;
    let seen = getGpuState();
    return subscribeGpuState((next) => {
      const changed = next.state !== seen.state || next.reason !== seen.reason;
      seen = next;
      if (changed && !runningRef.current && !committingRef.current) requestPreview();
    });
  }, [requestPreview, sliced]);

  // After every render: a session the store has moved past (another document, an undo, its layer
  // gone or no longer active, its preview replaced) is over; the dialog closes and records nothing.
  useLayoutEffect(() => {
    let session = sessionRef.current;
    if (!session || closedRef.current || committingRef.current) return;
    const state = liveRef.current.getCurrentState();
    const layer = state.layers[session.layerId];
    // A published raster can be promoted from its canvas to an ImageBitmap while the
    // history and logical layer stay unchanged. Refresh the ownership fence after promotion.
    if (
      tailRef.current &&
      layer &&
      session.baseLayer.tmpCanvas &&
      !layer.tmpCanvas &&
      layer.bitmap &&
      sameLayerExceptPresentation(session.baseLayer, layer) &&
      state.documentId === session.documentId &&
      state.documentRevision === session.documentRevision &&
      state.branchRevision === session.branchRevision &&
      state.historyIndex === session.historyIndex &&
      state.activeLayerId === session.layerId
    ) {
      if (session.entry && previewLayers.current[session.layerId] === session.entry) {
        liveRef.current.layerCallbacks.cancelLayerPreview(session.layerId);
      }
      session = { ...session, baseLayer: layer, entry: null };
      sessionRef.current = session;
      requestPreview();
    }
    if (!isCurrentSession(session)) close();
  });

  const setDraftValidity = useCallback(
    (key: string, valid: boolean) => {
      const invalid = invalidDraftsRef.current;
      if (!valid) {
        if (invalid.size === 0) {
          suspendedInputRef.current = inputTimeRef.current !== null;
          inputTimeRef.current = null;
          cancelSettle();
          cancelPending();
          releaseOwnPreview();
        }
        invalid.add(key);
        return;
      }
      if (!invalid.delete(key) || invalid.size > 0) return;
      if (suspendedInputRef.current) {
        suspendedInputRef.current = false;
        inputTimeRef.current = performance.now();
      }
      // Restore the preview even when the corrected value equals the opening value.
      // An untouched opening value must not create a history entry.
      setParams({ ...liveRef.current.params });
    },
    [cancelPending, cancelSettle, releaseOwnPreview]
  );

  const setParam = useCallback(
    (key: string, value: number) => {
      const schema = definition.params.find((candidate) => candidate.key === key);
      if (!schema) return;
      const current = liveRef.current.params;
      const next = clampFilterParam(value, schema);
      if (current[key] === next) return;
      cancelSettle();
      if (invalidDraftsRef.current.size > 0) suspendedInputRef.current = true;
      else inputTimeRef.current = performance.now();
      const updated = { ...current, [key]: next };
      liveRef.current.params = updated;
      setParams(updated);
    },
    [cancelSettle, definition]
  );

  // While OK's commit is in flight the state is being recorded: Cancel cannot take it back. While a
  // sliced run is in flight, Cancel stops that run and keeps the dialog, with its values, open.
  const cancel = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      return;
    }
    if (committingRef.current) return;
    if (invalidDraftsRef.current.size) {
      close();
      return;
    }
    if (liveModeRef.current && finishLiveRef.current) void finishLiveRef.current();
    else close();
  }, [close]);

  /**
   * Runs the session's sliced filter on the layer's raster and, when every slice is done and the
   * session is still current, offers the bytes to the processor for OK's commit. Returns null when
   * the commit can go ahead, or the result OK should give instead (cancelled, failed, stale).
   */
  const runSlicedComputation = useCallback(
    async (
      session: FilterDialogSession,
      built: Extract<BuiltArgs, { kind: 'args' }>
    ): Promise<RasterCommandResult | null> => {
      const live = liveRef.current;
      const stale = { ok: false, refusal: rasterCommandFailure('filter', 'nothing-to-apply', label) } as const;
      const fail = (code: 'stage-failed' | 'commit-refused' | 'cancelled'): RasterCommandResult => {
        const refusal = rasterCommandFailure('filter', code, label);
        if (!closedRef.current) setStatus(refusal);
        return { ok: false, refusal };
      };
      const entry = built.stack.filters[0]!;
      const algorithm = definition.algorithms[entry.algo];
      const layer = live.getCurrentState().layers[session.layerId];
      if (!algorithm?.sliced || !layer) return fail('commit-refused');

      // The controller exists before the first await so a second OK press (which checks `abortRef`) and Cancel both
      // see a run in flight while the layer is being read in bands.
      const controller = new AbortController();
      abortRef.current = controller;
      const yieldTask = live.slicedRun?.yieldToEventLoop ?? yieldToEventLoop;
      let raster: FilterRaster;
      let job: ReturnType<NonNullable<typeof algorithm.sliced>['plan']>;
      try {
        if (live.readRaster) {
          raster = live.readRaster(layer);
          job = algorithm.sliced.plan(raster, entry.params, built.stack.edge);
        } else {
          // Three tasks, not one: the readback in bands, then the plan, then the first slice. A 12 MP layer made
          // these one 222 ms task inside the submit event (CI run 49239384203, macOS shard 2).
          raster = await readLayerFilterRasterInBands(layer, yieldTask, undefined, controller.signal);
          if (!closedRef.current && !isCurrentSession(session)) close();
          if (closedRef.current || controller.signal.aborted) throw new RunLeftError();
          await yieldTask();
          if (!closedRef.current && !isCurrentSession(session)) close();
          if (closedRef.current || controller.signal.aborted) throw new RunLeftError();
          job = algorithm.sliced.plan(raster, entry.params, built.stack.edge);
          await yieldTask();
        }
      } catch (error) {
        abortRef.current = null;
        if (!closedRef.current && !isCurrentSession(session)) close();
        if (closedRef.current) return stale;
        if (error instanceof RunLeftError || controller.signal.aborted) return fail('cancelled');
        console.error(`${label} cannot read the active layer ${layer.id}`, error);
        return fail('stage-failed');
      }
      if (closedRef.current) {
        abortRef.current = null;
        return stale;
      }
      if (controller.signal.aborted) {
        abortRef.current = null;
        return fail('cancelled');
      }

      const now = live.slicedRun?.now ?? (() => performance.now());
      const startedAt = now();
      let shownPercent = -1;
      const report = (fraction: number) => {
        if (closedRef.current) return;
        const percent = Math.floor(fraction * 100);
        if (percent === shownPercent) return;
        shownPercent = percent;
        const etaMs =
          fraction >= ETA_AFTER_FRACTION && fraction < 1 ? ((now() - startedAt) * (1 - fraction)) / fraction : null;
        setProgress({ percent, etaMs });
      };
      let outcome: Awaited<ReturnType<typeof runSliced<Uint8ClampedArray>>>;
      try {
        try {
          outcome = await runSliced(job, { ...live.slicedRun, signal: controller.signal, onProgress: report });
        } finally {
          // The bar is the run's: it goes away when the run does, before the commit begins.
          if (!closedRef.current) setProgress(null);
        }
        // The last slice and the commit are two tasks, not one: the commit stages, compares and records
        // a raster of the layer's size, which is as long as the biggest slice and not to be added to it.
        // Cancel still works across this yield, so the run stays cancellable until the commit starts.
        if (outcome.status === 'done') await (live.slicedRun?.yieldToEventLoop ?? yieldToEventLoop)();
      } catch (error) {
        console.error(`${label} failed while running`, error);
        return fail('commit-refused');
      } finally {
        abortRef.current = null;
      }

      if (closedRef.current) return stale;
      if (outcome.status === 'cancelled' || controller.signal.aborted) return fail('cancelled');
      if (!isCurrentSession(session)) {
        close();
        return stale;
      }
      offerPrecomputedFilterResult({ algorithm, params: entry.params, input: raster, output: outcome.value });
      return null;
    },
    [close, definition, isCurrentSession, label]
  );

  const ok = useCallback(async (): Promise<RasterCommandResult> => {
    const stale = { ok: false, refusal: rasterCommandFailure('filter', 'nothing-to-apply', label) } as const;
    if (closedRef.current || abortRef.current) return stale;
    if (invalidDraftsRef.current.size > 0)
      return { ok: false, refusal: rasterCommandFailure('filter', 'commit-refused', label) };
    cancelPending();
    const session = sessionRef.current;
    if (!session || !isCurrentSession(session)) {
      close();
      return stale;
    }
    const values = liveRef.current.params;
    // A live session, including an explicit fallback after a live commit, always
    // stages from its original baseline and publishes only the exact owned preview.
    if (liveModeRef.current || tailRef.current) {
      cancelSettle();
      if (inputTimeRef.current === null) {
        close();
        return RASTER_COMMAND_OK;
      }
      const built = asOwnRun(() => buildArgs(values, 'commit'));
      if (built.kind === 'refused') {
        setStatus(built.refusal);
        return { ok: false, refusal: built.refusal };
      }
      if (isIdentityFilterStack(built.stack) && !tailRef.current) {
        close();
        return RASTER_COMMAND_OK;
      }
      const refused = asOwnRun(() => admissionRefusal(values, 'commit'));
      if (refused) {
        setStatus(refused);
        return { ok: false, refusal: refused };
      }
      if (!reusableDraftPreview(session, liveRef.current.getCurrentState(), previewLayers.current, built.toolArgs)) {
        const { value: staged, gpuFailure } = asOwnRun(() =>
          withGpuRunScope(() =>
            liveRef.current.layerCallbacks.tempUpdateLayer({
              id: built.layerId,
              toolArgs: built.toolArgs,
              ...(tailRef.current && baselineRef.current
                ? {
                    filterSession: {
                      baseline: baselineRef.current,
                      currentLayer: session.baseLayer,
                      tail: tailRef.current,
                    },
                  }
                : {}),
            })
          )
        );
        if (!staged) {
          const refusal = gpuRunRefusal(gpuFailure) ?? rasterCommandFailure('filter', 'commit-refused', label);
          setStatus(refusal);
          return { ok: false, refusal };
        }
        sessionRef.current = { ...session, entry: previewLayers.current[built.layerId] ?? null };
      }
      const committed = await commitLivePreview(built).catch((error: unknown) => {
        console.error('Live filter publication failed', error);
        return false;
      });
      if (!committed) {
        liveDisabledRef.current = true;
        liveModeRef.current = false;
        setLiveDisabled(true);
        const refusal = rasterCommandFailure('filter', 'commit-refused', label);
        setStatus(refusal);
        return { ok: false, refusal };
      }
      close();
      return RASTER_COMMAND_OK;
    }
    const built = asOwnRun(() => buildArgs(values, 'commit'));
    if (built.kind === 'refused') {
      setStatus(built.refusal);
      return { ok: false, refusal: built.refusal };
    }
    if (isIdentityFilterStack(built.stack)) {
      rememberedParams.set(type, { ...values });
      close();
      return RASTER_COMMAND_OK;
    }
    // PEWORK-1033: OK asks the admission gate as a commit, before a sliced run reads the layer or the
    // processor stages it. The replay freeze guard stays 'off' until the checkpoint integration.
    const refusedToCommit = asOwnRun(() => admissionRefusal(values, 'commit'));
    if (refusedToCommit) {
      setStatus(refusedToCommit);
      // OK dropped the pending preview of these values: preview them now, so an older admitted preview does
      // not stay on the canvas under this refusal (a refused preview schedules nothing, so this cannot loop).
      requestPreview();
      return { ok: false, refusal: refusedToCommit };
    }
    if (sliced) {
      setStatus(null);
      const unfinished = await runSlicedComputation(session, built);
      if (unfinished) return unfinished;
    }
    // The commit replaces the preview: remove it (only the session's own) first.
    releaseOwnPreview();
    committingRef.current = true;
    let committed: boolean;
    let gpuFailure: GpuFailureReason | null;
    try {
      // The processor runs in the synchronous part of the commit, so the scope sees this commit's own
      // GPU failure and no other run's.
      const started = asOwnRun(() =>
        withGpuRunScope(() =>
          liveRef.current.layerCallbacks.updateLayerByTool({
            id: built.layerId,
            toolArgs: built.toolArgs,
          })
        )
      );
      gpuFailure = started.gpuFailure;
      committed = await started.value;
    } finally {
      committingRef.current = false;
      // The bytes are for this one commit: whether or not it went through, they are not kept.
      if (sliced) clearPrecomputedFilterResult();
    }
    if (!committed) {
      const refusal = gpuRunRefusal(gpuFailure) ?? rasterCommandFailure('filter', 'commit-refused', label);
      setStatus(refusal);
      requestPreview();
      return { ok: false, refusal };
    }
    rememberedParams.set(type, { ...values });
    // The commit moved the history index: the session is complete, not stale, and owns no preview.
    sessionRef.current = null;
    close();
    return RASTER_COMMAND_OK;
  }, [
    admissionRefusal,
    asOwnRun,
    buildArgs,
    cancelPending,
    cancelSettle,
    close,
    commitLivePreview,
    gpuRunRefusal,
    isCurrentSession,
    label,
    releaseOwnPreview,
    requestPreview,
    previewLayers,
    runSlicedComputation,
    sliced,
    type,
  ]);

  useLayoutEffect(() => {
    finishLiveRef.current = ok;
  }, [ok]);

  // The layer's raster size, for the estimate: the staging `tempUpdateLayer` would do.
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const pixelCount =
    activeLayer && (activeLayer.tmpCanvas ?? activeLayer.bitmap) ? rasterCommandPixelCount(activeLayer) : 0;
  const slicedForm = definition.algorithms[definition.algo]?.sliced;
  const estimateMs = sliced && slicedForm && pixelCount > 0 ? slicedForm.estimateMs(pixelCount, params) : null;

  return {
    definition,
    params,
    live: liveApply,
    previewReady,
    setParam,
    setDraftValidity,
    preview,
    setPreview,
    ok,
    cancel,
    status,
    /** Whether the filter runs in slices: no live preview, a progress bar, Cancel that stops the run. */
    sliced,
    /** The sliced run in flight, or null. */
    progress,
    /** The active layer's raster size in pixels, 0 when it has none. */
    pixelCount,
    /** A guide to the sliced run's duration on this layer with these values, in ms; null if not sliced. */
    estimateMs,
  };
};
