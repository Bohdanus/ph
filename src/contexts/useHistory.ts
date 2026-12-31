import { restoreToolRasterBacking } from './raster-processor-backing.ts';
import { useStore } from './StoreContext.tsx';
import { useLayers } from './useLayer.ts';
import type { Layer, LayersRecord } from './layer-types.ts';
import type { HistoryItem } from './history-types.ts';
import type { ToolArgs } from './tool-types.ts';
import { findToolProcessor, type ToolResult } from '../tools/toolProcessors.ts';
import { createLayerSource, getSortedLayersArray, MissingInsertionAnchorError } from './layer-utils.ts';
import { commandStatusScope, reportCommandRefusal } from '../hooks/command-status-store.ts';
import { composeDocumentSample, drawLayersToCanvas } from './layer-renderer.ts';
import { documentSampleStack, requiresDocumentSample } from '../tools/documentSample.ts';
import { foregroundAdmits } from './foreground-authority.ts';
import { HistoryReplayEntryError, replayHistory } from './history-replay.ts';
import {
  argsInFrame,
  grownFrameAfter,
  isIdleOnSmallerRaster,
  RasterFrameMismatchError,
  rasterFrameOf,
  worksOnlyOutside,
  type RasterFrame,
  type ReplayedRasterStep,
} from './raster-frame.ts';
import {
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  SELECTION_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  TOOL_ACTION,
} from '../util/constants.ts';
import { updateHistoryTimeline } from './history-timeline.ts';
import { documentFrameFromSize, type DocumentFrame } from './document-frame.ts';
import type { MigrationDiagnostic } from './history-adapter.ts';
import type { DurableDocument } from './history-model.ts';
import {
  durableEntryTitle,
  documentFrameHistoryTitle,
  selectionHistoryTitle,
  toolArgsHistoryTitle,
} from './history-provenance.ts';
import { hasEnabledAffine, operationsRetainedAfterBake, stageProcessorInputForTool } from './presentation-evaluator.ts';
import { useDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { isTextToolArgs } from '../util/typeGuards.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { readSelectionMove } from '../tools/moveSelection.ts';
import { eraser } from '../tools/eraser.ts';

/**
 * A live commit moves its raster from `tmpCanvas` into `bitmap` (`PROMOTE_LAYER_PRESENTATIONS`), and every later edit
 * treats `tmpCanvas` as a cache it may drop: a move, a filter, a transform, a rotated crop. Replay promotes nothing, so
 * a raster that only `tmpCanvas` holds goes into both fields, as `resizeLayers` does.
 */
function holdRaster(layer: Layer): Layer {
  const { tmpCanvas } = layer;
  if (!tmpCanvas) return layer;
  // Text and shape layers too: their source can redraw them, but a brush or an eraser edits the raster.
  return { ...layer, bitmap: tmpCanvas };
}

/**
 * Whether a step that a switch leaves with nothing to do had its whole work outside the raster it now gets. The
 * timeline before the switch says so: a step that did nothing there either loses nothing. A comparison that cannot be
 * made answers 'unchecked', so the switch is refused rather than assumed safe.
 */
function lostWork(
  idle: ReadonlyMap<string, RasterFrame>,
  replayBefore: (observe: (step: ReplayedRasterStep) => void) => unknown
): 'lost' | 'unchecked' | null {
  let lost = false;
  try {
    replayBefore((step) => {
      const present = idle.get(step.historyId);
      if (present && !lost) lost = worksOnlyOutside(step, present);
    });
  } catch (error) {
    console.error('History replay: checking a switch against the timeline before it failed', error);
    return lost ? 'lost' : 'unchecked';
  }
  return lost ? 'lost' : null;
}

/** Undo/redo timing for Phase 0 replay budget measurement (ADR-0003). */
const undoRedoTimings: number[] = [];
const UNDO_REDO_TIMING_SAMPLE_LIMIT = 512;
const collectUndoRedoTimings = import.meta.env.DEV;

function recordUndoRedoTiming(start: number): void {
  if (!collectUndoRedoTimings) return;
  if (undoRedoTimings.length === UNDO_REDO_TIMING_SAMPLE_LIMIT) undoRedoTimings.shift();
  undoRedoTimings.push(performance.now() - start);
}

export function getUndoRedoTimings(): readonly number[] {
  return undoRedoTimings;
}

export function clearUndoRedoTimings(): void {
  undoRedoTimings.length = 0;
}

export function getUndoRedoTimingStats(): { count: number; avgMs: number; maxMs: number; minMs: number } {
  if (undoRedoTimings.length === 0) {
    return { count: 0, avgMs: 0, maxMs: 0, minMs: 0 };
  }
  const sum = undoRedoTimings.reduce((a, b) => a + b, 0);
  return {
    count: undoRedoTimings.length,
    avgMs: sum / undoRedoTimings.length,
    maxMs: Math.max(...undoRedoTimings),
    minMs: Math.min(...undoRedoTimings),
  };
}

export function getHistoryItemTitle(item: HistoryItem) {
  const { actionName, args, layerSource } = item;

  if (layerSource?.kind === 'tool') {
    return layerSource.args.toolName;
  }

  if (actionName === TOOL_ACTION) {
    // A filter command's state is named for its filter ("Gaussian Blur"); see `toolArgsHistoryTitle`.
    return toolArgsHistoryTitle(args) ?? (args as ToolArgs).toolName;
  }

  // The Magic Eraser on the Background makes an ordinary layer and erases it in one state, named for the tool.
  if (actionName === NEW_LAYER_ACTION && (args as ToolArgs | undefined)?.toolName === 'magic-eraser')
    return 'magic-eraser';

  if (actionName === SET_DOCUMENT_FRAME_ACTION) return documentFrameHistoryTitle(args);
  if (actionName === SELECTION_ACTION) {
    const selectionArgs = args as { nextSelectionState?: unknown } | null | undefined;
    return selectionHistoryTitle(selectionArgs?.nextSelectionState);
  }
  if (actionName === SET_LAYER_OPACITY_ACTION) return 'set layer opacity';
  if (actionName === SET_LAYER_FILL_OPACITY_ACTION) return 'set layer fill opacity';

  return actionName;
}

export type HistoryPanelRow = Readonly<{
  item: HistoryItem;
  originalIndex: number;
  title: string | undefined;
  isActive: boolean;
  isCurrent: boolean;
}>;

export type HistoryPanelProjection = Readonly<{
  source: 'legacy' | 'durable';
  rows: readonly HistoryPanelRow[];
}>;

export type HistoryPanelProjectionInput = Readonly<{
  history: readonly HistoryItem[];
  historyIndex: number;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  durableStatus?: string;
  durableDocument?: DurableDocument | null;
}>;

function legacyHistoryPanelRows(history: readonly HistoryItem[], historyIndex: number): readonly HistoryPanelRow[] {
  return Object.freeze(
    history.map((item, originalIndex) => ({
      item,
      originalIndex,
      title: getHistoryItemTitle(item),
      isActive: originalIndex <= historyIndex,
      isCurrent: originalIndex === historyIndex,
    }))
  );
}

function hasUniqueIds(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length;
}

/**
 * Selects one complete history-panel authority. Durable rows are admitted only
 * when they are a one-to-one, title/effective-enabled-state match for legacy
 * rows. The opening document row has no durable entry, so ordinary timelines
 * intentionally remain on the complete legacy projection.
 */
export function selectHistoryPanelProjection(input: HistoryPanelProjectionInput): HistoryPanelProjection {
  const legacyRows = legacyHistoryPanelRows(input.history, input.historyIndex);
  const durable = input.durableDocument;
  if (
    input.durableStatus !== 'current' ||
    !durable ||
    durable.documentId !== input.documentId ||
    durable.documentRevision !== input.documentRevision ||
    durable.branchRevision !== input.branchRevision ||
    durable.history.length !== input.history.length ||
    durable.cursor !== input.historyIndex ||
    (input.history.length === 0
      ? input.historyIndex !== -1
      : input.historyIndex < 0 || input.historyIndex >= input.history.length)
  ) {
    return { source: 'legacy', rows: legacyRows };
  }

  const legacyIds = input.history.map((item) => item.id);
  const durableIds = durable.history.map((entry) => entry.id);
  if (!hasUniqueIds(legacyIds) || !hasUniqueIds(durableIds)) {
    return { source: 'legacy', rows: legacyRows };
  }

  const durableRows: HistoryPanelRow[] = [];
  for (let index = 0; index < input.history.length; index += 1) {
    const item = input.history[index];
    const entry = durable.history[index];
    if (!item || !entry || item.id !== entry.id || !entry.provenance) {
      return { source: 'legacy', rows: legacyRows };
    }
    const legacyTitle = getHistoryItemTitle(item);
    const durableTitle = durableEntryTitle(entry.provenance, entry.operation);
    if (legacyTitle !== durableTitle || Boolean(item.disabled) !== !entry.enabled) {
      return { source: 'legacy', rows: legacyRows };
    }
    durableRows.push({
      item,
      originalIndex: index,
      title: durableTitle,
      isActive: index <= input.historyIndex,
      isCurrent: index === input.historyIndex,
    });
  }

  return { source: 'durable', rows: Object.freeze(durableRows) };
}

/** Whether replay stopped because a layer's recorded place is gone, however the error was wrapped on the way. */
function refusedForMissingAnchor(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof MissingInsertionAnchorError) return true;
  }
  return false;
}

export const useHistory = () => {
  const [
    {
      canvasRef,
      currentArgs: currentArgsRef,
      history,
      historyIndex,
      branchRevision = 0,
      durableDocument,
      durableStatus,
      documentId,
      documentRevision,
      clearPreviewLayers,
      getCurrentState,
      isReleasingBackings,
      publishDurableNavigationPresentation,
      replayAnchor,
      beginHistoryReplayPresentation,
      isHistoryReplayPresentationCurrent,
      hasPendingHistoryReplayPresentation,
      cancelHistoryReplayPresentation,
      finalizeHistoryReplayPresentation,
    },
    dispatch,
  ] = useStore();

  // History navigation shares the same synchronous draft commit boundary as
  // tool changes and exports. Each useLayers scope reads the provider's live
  // currentArgs/layer refs, and cross-scope commits are covered by useLayer tests.
  const { commitDirtyTool } = useLayers();
  const dpr = useDevicePixelRatio();

  function commitPendingTextDraft(): 'none' | 'committed' | 'blocked' {
    const before = getCurrentState();
    const args = currentArgsRef?.current;
    if (!isTextToolArgs(args) || !args.rect) return 'none';
    // A Text-shaped ref under another active tool is not safe to commit through
    // the Text branch of commitDirtyTool. Leave it intact and refuse navigation.
    if (before.toolName !== 'text') return 'blocked';
    if (args.editingLayerId) {
      const editedLayer = before.layers[args.editingLayerId];
      if (!editedLayer || editedLayer.source?.kind !== 'tool' || !isTextToolArgs(editedLayer.source.args)) {
        // commitDirtyTool's stale-target fallback clears this draft. Preflight
        // synchronously against the same live store snapshot to preserve it.
        return 'blocked';
      }
    }

    if (commitDirtyTool() === null) return 'blocked';
    const remainingArgs = currentArgsRef?.current;
    // Catch a stale useLayers closure or any commit path that returned without
    // consuming the active Text session. Navigation must not clear its preview.
    if (isTextToolArgs(remainingArgs) && remainingArgs.rect) return 'blocked';
    return 'committed';
  }

  function canUndo() {
    return getCurrentState().historyIndex > 0;
  }

  function undo() {
    const current = getCurrentState();
    if (current.historyIndex <= 0) return Promise.resolve();
    const target = current.history[current.historyIndex - 1];
    if (!target) return Promise.resolve();
    return resetHistoryTo({
      historyId: target.id,
      documentId: current.documentId,
      documentRevision: current.documentRevision,
    });
  }

  function canRedo() {
    const current = getCurrentState();
    return current.historyIndex < current.history.length - 1;
  }

  function redo() {
    const current = getCurrentState();
    if (current.historyIndex >= current.history.length - 1) return Promise.resolve();
    const target = current.history[current.historyIndex + 1];
    if (!target) return Promise.resolve();
    return resetHistoryTo({
      historyId: target.id,
      documentId: current.documentId,
      documentRevision: current.documentRevision,
    });
  }
  //
  // function getLayerHistory(layerId: LayerId) {
  //   return history.filter((item) => item.layerId === layerId);
  // }

  function drawReplay(replayLayers: LayersRecord, frame: DocumentFrame) {
    const canvas = canvasRef.current;
    return !canvas || drawLayersToCanvas(canvas, getSortedLayersArray(replayLayers), frame, undefined, dpr, true);
  }

  /**
   * The commands of this hook name a row and nothing else: a caller cannot hand the replay a timeline or a branch of its own. A
   * numeric target is a position in the accepted timeline now. Only `toggleDisabled`, which derives its timeline from the accepted
   * one itself, passes a plan, and it is not reachable from outside the hook.
   */
  async function replayToRow(
    requestedTarget: number | { historyId: string; documentId: string; documentRevision: number },
    plan?: Readonly<{ entries: HistoryItem[]; branchRevision: number }>
  ) {
    // PEWORK-1629: while a foreground decode holds the page the Store refuses the replay's publication (PEWORK-1749), so it is
    // refused here, before it commits a Text draft, stages a copy or starts a raster processor for a timeline it cannot apply.
    if (!foregroundAdmits() || isReleasingBackings?.()) return Promise.resolve();
    let current = getCurrentState();
    const stableTarget = typeof requestedTarget === 'number' ? null : requestedTarget;
    let replayEntries = stableTarget ? current.history : (plan?.entries ?? current.history);
    let replayBranchRevision = stableTarget ? current.branchRevision : (plan?.branchRevision ?? current.branchRevision);
    let targetIndex =
      typeof requestedTarget === 'number'
        ? requestedTarget
        : current.documentId === requestedTarget.documentId &&
            current.documentRevision === requestedTarget.documentRevision
          ? replayEntries.findIndex((entry) => entry.id === requestedTarget.historyId)
          : -1;
    const replayDocumentId = current.documentId;
    const replayDocumentRevision = current.documentRevision;
    const timingStart = collectUndoRedoTimings ? performance.now() : 0;
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= replayEntries.length) {
      recordUndoRedoTiming(timingStart);
      return Promise.resolve();
    }
    const targetEntry = replayEntries[targetIndex];
    // A disabled opening row has no prior document state. Legacy replay skips
    // it, which would otherwise publish an empty canvas from a clickable row.
    if (targetIndex === 0 && targetEntry?.disabled && targetEntry.actionName === OPEN_DOCUMENT_ACTION) {
      recordUndoRedoTiming(timingStart);
      return Promise.resolve();
    }

    const targetHistoryId = targetEntry?.id;
    const activeTextDraft = isTextToolArgs(currentArgsRef?.current) && Boolean(currentArgsRef.current.rect);
    // A malformed sparse timeline can still be replayed for the existing
    // diagnostic path, but it cannot safely anchor a commit-before-navigation.
    if (!targetHistoryId && activeTextDraft) {
      recordUndoRedoTiming(timingStart);
      return Promise.resolve();
    }
    const pendingTextCommit = commitPendingTextDraft();
    if (pendingTextCommit === 'blocked') {
      recordUndoRedoTiming(timingStart);
      return Promise.resolve();
    }
    if (pendingTextCommit === 'committed') {
      if (!targetHistoryId) {
        recordUndoRedoTiming(timingStart);
        return Promise.resolve();
      }
      current = getCurrentState();
      if (current.documentId !== replayDocumentId || current.documentRevision !== replayDocumentRevision) {
        recordUndoRedoTiming(timingStart);
        return Promise.resolve();
      }
      // Committing at a non-tip cursor prunes the redo suffix. Resolve the
      // caller's original row by ID, never by its pre-commit numeric index.
      replayEntries = current.history;
      replayBranchRevision = current.branchRevision;
      targetIndex = replayEntries.findIndex((entry) => entry.id === targetHistoryId);
      if (targetIndex < 0) {
        recordUndoRedoTiming(timingStart);
        return Promise.resolve();
      }
    }
    // A superseded replay can move the cursor without publishing pixels.
    const anchor = replayAnchor?.current;
    const reusableAnchor =
      anchor &&
      hasPendingHistoryReplayPresentation?.(current.documentId, current.documentRevision) &&
      isHistoryReplayPresentationCurrent?.(anchor.attempt) &&
      current.historyIndex === anchor.cursor &&
      current.branchRevision === anchor.branch &&
      current.history.length === anchor.entries.length &&
      current.history.every((item, i) => item === anchor.entries[i])
        ? anchor
        : null;
    // An edit committed after a rollback threw sits on an unpainted state. It is kept, but it is no accepted state
    // to roll back to: only the anchor's own target can still be one (PEWORK-1435). A healthy parked replay differs:
    // an edit supersedes it, so the edited state is the rollback target like any other.
    const unverified = reusableAnchor
      ? Boolean(reusableAnchor.unverified)
      : Boolean(
          (anchor?.rollbackThrew || anchor?.unverified) &&
          hasPendingHistoryReplayPresentation?.(current.documentId, current.documentRevision)
        );
    // A navigation that reuses the anchor takes the thrown rollback with it: the store it starts from is still
    // unpainted. Its own restore of the anchor's target is verified and settles; ending without one does not.
    const rollbackThrew = Boolean(reusableAnchor?.rollbackThrew);
    const previousReplay = reusableAnchor
      ? reusableAnchor.rollback
      : {
          updates: {
            layers: current.layers,
            deletedLayers: current.deletedLayers,
            activeLayerId: current.activeLayerId,
            totalSize: current.totalSize,
            documentFrame: current.documentFrame,
            documentResolution: current.documentResolution ?? null,
            selections: current.selections,
            activeSelectionId: current.activeSelectionId,
            hasUnsavedChanges: current.hasUnsavedChanges,
          },
          timeline: {
            entries: current.history,
            cursor: current.historyIndex,
            branchRevision: current.branchRevision,
          },
          preserveHasUnsavedChanges: true,
        };
    let replayDispatched = false;
    let attemptId: number | null = null;
    const isCurrentAttempt = (id: number) => isHistoryReplayPresentationCurrent?.(id) ?? true;
    // Ends an attempt that painted and restored nothing. Over an unpainted state it stays pending instead.
    const release = (id: number) => {
      if (!unverified && !rollbackThrew) cancelHistoryReplayPresentation?.(id);
    };
    const isReplayTimelineCurrent = () => {
      const latest = getCurrentState();
      return (
        latest.documentId === replayDocumentId &&
        latest.documentRevision === replayDocumentRevision &&
        latest.branchRevision === replayBranchRevision &&
        latest.historyIndex === targetIndex &&
        latest.history.length === replayEntries.length &&
        latest.history.every((entry, index) => entry === replayEntries[index])
      );
    };
    // Legacy replay remains the structural substrate and complete fallback. The
    // durable publication paints the normal path when every identity, coverage,
    // and materialization gate succeeds.
    try {
      const initialFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
      const replayTimeline = (entries: readonly HistoryItem[], observe?: (step: ReplayedRasterStep) => void) =>
        replayHistory(
          entries,
          targetIndex,
          current.totalSize,
          {
            // Replay layers keep their tmpCanvas, and the renderer draws from it.
            createLayer: ({ layerId, layers: runtimeLayers, source, insertAfterLayerId }) => {
              const backingScale = source.kind === 'tool' ? (source.backingScale ?? dpr) : dpr;
              return holdRaster(
                createLayerSource({ layerId, layers: runtimeLayers, source, insertAfterLayerId, backingScale })
              );
            },
            applyRasterTool: (layer, args, context) => {
              const bitmap = layer.tmpCanvas ?? layer.bitmap;
              if (!bitmap) return layer;
              // A tool with no processor (see `PIXEL_FREE_TOOLS`) rasterizes nothing, so the layer is
              // left exactly as it was rather than replaced with an empty canvas.
              const processor = context.processor ?? findToolProcessor(args.toolName);
              if (!processor) return layer;
              // The presented raster, not the raw one: a layer carrying a retained affine or filter
              // is staged at its evaluated extent first, so a stroke commits against the geometry
              // the screen showed. An evaluator throw here fails the navigation closed through the
              // `catch` below, exactly as one from the publication does — `drawReplay` runs the same
              // evaluation over the same layer — so it adds no failure class, only an earlier failure.
              const staged = stageProcessorInputForTool(layer, bitmap, processor, args.toolName !== 'transform');
              const rasterFrame = rasterFrameOf(
                layer.grownFrame,
                staged.bounds,
                staged.rasterSize,
                hasEnabledAffine(layer)
              );
              // The processor's output, once it is known to be this step's alone: only the built-in eraser promises
              // a canvas nobody else holds. Another one may hand back a cache or an input it only borrows.
              let ownOutput: ToolResult[0] | undefined;
              let replayed: Layer | undefined;
              try {
                // Sample All Layers: the document as replayed up to this stroke, which is what the
                // live preview composited from the committed layers when the stroke was made.
                const record = args as unknown as Record<string, unknown>;
                const documentSample = requiresDocumentSample(record)
                  ? (composeDocumentSample(
                      documentSampleStack(getSortedLayersArray(context.layers), record, ({ id }) => id === layer.id),
                      context.documentFrame
                    ) ?? undefined)
                  : undefined;
                let processed: ToolResult;
                try {
                  processed = processor.imageProcessor({
                    bitmap: staged.bitmap,
                    size: staged.rasterSize,
                    ...(staged.backing ? { backing: staged.backing.canvas } : {}),
                    ...(documentSample ? { documentSample } : {}),
                    layerOrigin: { x: staged.bounds.x, y: staged.bounds.y },
                    layerExtent: { width: staged.bounds.width, height: staged.bounds.height },
                  })(argsInFrame(args, context.rasterFrame, rasterFrame, Boolean(staged.backing)));
                } finally {
                  // Composited for this one stroke; no result borrows it.
                  if (documentSample) releaseCanvas(documentSample.bitmap as OffscreenCanvas);
                }
                const [canvas, patch] = processed;
                if (Object.is(processor.imageProcessor, eraser)) ownOutput = canvas;
                // A selection move and a Smudge carry pixels past the raster's edges, so none is out of their reach.
                if (args.toolName !== 'smudge' && !readSelectionMove(args)) {
                  observe?.({
                    historyId: context.historyId ?? '',
                    recorded: context.rasterFrame,
                    present: rasterFrame,
                    dense: Boolean(staged.backing),
                    before: staged.bitmap,
                    after: canvas,
                  });
                }
                // Published at the bounds that raster occupies, with the operations baked into it
                // dropped from the list the renderer evaluates again. Keeping both was the double
                // application: `getLayerBitmap()` prefers this canvas and `drawLayerSource()` then
                // re-evaluated a transform and a filter the canvas already carried, at the layer's
                // original `pos` instead of the evaluated one. The disabled entries survive, so
                // `toggleDisabled()` still governs them.
                replayed = holdRaster({
                  ...layer,
                  grownFrame: grownFrameAfter(rasterFrame, staged.bounds, patch, args.toolName),
                  pos: patch ? { ...staged.bounds, ...patch } : { ...staged.bounds },
                  operations: operationsRetainedAfterBake(layer),
                  source: undefined,
                  tmpCanvas: restoreToolRasterBacking(
                    staged.backing,
                    canvas,
                    staged.bounds,
                    patch,
                    processor,
                    args,
                    staged.rasterSize
                  ),
                  presentationBounds: null,
                });
                return replayed;
              } finally {
                // Retire step-owned scratch after its last read. A staged canvas or backing can also be the
                // replay result, so keep it when ownership moves to the returned layer.
                const own = new Set([staged.bitmap, staged.backing?.canvas, ownOutput]);
                own.delete(bitmap);
                own.delete(replayed?.tmpCanvas ?? undefined);
                for (const surface of own) {
                  if (surface) releaseCanvas(surface);
                }
              }
            },
          },
          initialFrame,
          current.documentResolution ?? null
        );
      // Only a switch is checked: undo, redo and a jump always go where they are asked.
      const idle = new Map<string, RasterFrame>();
      let uncompared = false;
      const replay = replayTimeline(
        replayEntries,
        plan &&
          ((step) => {
            // Caught here so that a failed comparison reads as a refusal, not as a broken replay.
            try {
              if (isIdleOnSmallerRaster(step)) idle.set(step.historyId, step.present);
            } catch (error) {
              console.error('History replay: comparing a step of the switch failed', error);
              uncompared = true;
            }
          })
      );
      if (uncompared) throw new RasterFrameMismatchError(true);
      const loss = idle.size > 0 ? lostWork(idle, (observe) => replayTimeline(current.history, observe)) : null;
      if (loss) throw new RasterFrameMismatchError(loss === 'unchecked');
      const sortedLayers = getSortedLayersArray(replay.layers);
      const nextActiveLayerId =
        current.activeLayerId && replay.layers[current.activeLayerId]
          ? current.activeLayerId
          : (sortedLayers[sortedLayers.length - 1]?.id ?? null);
      dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: {
            layers: replay.layers,
            deletedLayers: { ...current.deletedLayers },
            activeLayerId: nextActiveLayerId,
            totalSize: replay.totalSize,
            documentFrame: replay.documentFrame,
            documentResolution: replay.documentResolution,
            selections: replay.selections,
            activeSelectionId: replay.activeSelectionId,
          },
          timeline: { entries: replayEntries, cursor: targetIndex, branchRevision: replayBranchRevision },
        },
      });
      replayDispatched = true;
      // The dispatch is synchronous. Starting the token immediately after it
      // keeps a dispatch failure from superseding an accepted async replay,
      // while still fencing that older publication before it can resume.
      attemptId = beginHistoryReplayPresentation(replayDocumentId, replayDocumentRevision);
      if (attemptId === 0) {
        // Refused: a foreground Open took the document between the entry check and here, so the dispatch changed nothing either.
        // A refusal writes no anchor and moves no pending attempt.
        attemptId = null;
        replayDispatched = false;
        return Promise.resolve();
      }
      if (replayAnchor) {
        replayAnchor.current = {
          attempt: attemptId,
          rollback: previousReplay,
          cursor: targetIndex,
          branch: replayBranchRevision,
          entries: replayEntries,
          unverified,
          rollbackThrew,
        };
      }
      const outcome = publishDurableNavigationPresentation
        ? await publishDurableNavigationPresentation(attemptId)
        : { status: 'legacy-fallback' as const, reason: 'stale' as const, cursor: targetIndex };
      if (!isCurrentAttempt(attemptId)) {
        release(attemptId);
        return;
      }
      // A synchronous legacy fallback can resolve before React publishes the
      // next render. Another edit may append to the timeline in that gap while
      // this attempt token is still current. Check the dispatcher's latest
      // snapshot before painting: the finalizer runs too late to prevent stale
      // pixels or preview cleanup.
      if (!isReplayTimelineCurrent()) {
        release(attemptId);
        return;
      }
      const painted =
        outcome.status === 'durable'
          ? (() => {
              const canvas = canvasRef.current;
              return (
                !canvas ||
                drawLayersToCanvas(canvas, getSortedLayersArray(outcome.layers), outcome.frame, undefined, dpr, true)
              );
            })()
          : outcome.status === 'stale'
            ? // Still this attempt and this timeline, so only the durable projection went stale: a Save that completes
              // while it composes does that. Cancelling here would leave the moved cursor unpainted and no longer
              // pending. Paint the store's own layers instead; a refused draw rolls back like any other.
              drawReplay(getCurrentState().layers, getCurrentState().documentFrame)
            : drawReplay(replay.layers, replay.documentFrame);
      if (!isCurrentAttempt(attemptId) || !isReplayTimelineCurrent()) {
        release(attemptId);
        return;
      }
      if (!painted) {
        // APPLY_HISTORY_REPLAY advances logical history before the asynchronous
        // durable presentation gate can finish. Restore the prior timeline when
        // the final legacy/durable draw cannot be accepted, so an unavailable
        // presentation never leaves the cursor pointing at pixels the user did
        // not see.
        dispatch({ type: 'APPLY_HISTORY_REPLAY', payload: previousReplay });
        replayDispatched = false;
        throw new Error('Unable to publish replayed history presentation');
      }
      if (!isCurrentAttempt(attemptId)) {
        cancelHistoryReplayPresentation?.(attemptId);
        return;
      }
      if (replayAnchor) replayAnchor.current = null;
      // Dropped HERE, after the replay has been published and applied, and not
      // ahead of it. A navigation that throws — a converter refusal, a tool
      // processor, a refused publication — leaves the visible canvas and the
      // store exactly as they were, so clearing first would discard an
      // in-progress tool draft for a navigation that changed nothing. Once a
      // replay IS on screen the clear is still required, and `drawAllLayers` in
      // `useLayer` is the only thing that recomposites a preview over the
      // layers: left standing, the draft would survive in state while its
      // pixels were gone from the canvas, so the next `commitDirtyTool()` would
      // apply a stroke the user could no longer see.
      //
      // The paint is accepted from here on. A failing cleanup step is reported and never rolls the accepted
      // result back (PEWORK-297): each step runs on its own, so a throwing preview clear still lets the
      // presentation be finalized and its departed bitmaps be retired exactly once.
      try {
        clearPreviewLayers?.();
      } catch (cleanupError) {
        console.error('History replay: clearing the tool preview failed after an accepted paint', cleanupError);
      }
      let finalized: boolean | undefined;
      try {
        finalized = finalizeHistoryReplayPresentation?.({
          attemptId,
          documentId: replayDocumentId,
          documentRevision: replayDocumentRevision,
          branchRevision: replayBranchRevision,
          historyIndex: targetIndex,
        });
      } catch (cleanupError) {
        console.error('History replay: finalizing the presentation failed after an accepted paint', cleanupError);
        finalized = false;
      }
      if (finalized === false) cancelHistoryReplayPresentation?.(attemptId);
      // Reported HERE rather than inside `replayHistory`, which collects instead
      // of logging (see `ReplayDiagnostic`): replay runs on every undo, redo and
      // history-panel click, so a per-item log inside that loop would re-emit the
      // same refusal on every navigation. One line per refused entry per replay,
      // naming the code and passing the error VALUE so the stack survives —
      // matching the throw report below. HANDOFF.md §98 is why this exists at all:
      // skipping a malformed entry is correct, and doing it silently is a user
      // edit that vanished unnoticed.
      for (const diagnostic of replay.diagnostics) {
        console.error(`History replay skipped an entry (${diagnostic.code})`, diagnostic.error);
      }
    } catch (error) {
      if (attemptId !== null && !isCurrentAttempt(attemptId)) {
        cancelHistoryReplayPresentation?.(attemptId);
        return Promise.resolve();
      }
      // Publication can reject after another same-stack edit has replaced the
      // replay timeline. The success path fences its paint above; fence this
      // failure path too before restoring the older snapshot or reporting that
      // the newer document is unavailable.
      if (replayDispatched && !isReplayTimelineCurrent()) {
        if (attemptId !== null) release(attemptId);
        return Promise.resolve();
      }
      let restoreAccepted = replayDispatched;
      if (
        attemptId === null &&
        reusableAnchor &&
        replayAnchor?.current === reusableAnchor &&
        hasPendingHistoryReplayPresentation?.(replayDocumentId, replayDocumentRevision) &&
        isCurrentAttempt(reusableAnchor.attempt) &&
        getCurrentState() === current
      ) {
        // This replay failed before it dispatched, while the store still shows the unpainted target of an older
        // navigation. Supersede that navigation, so its late completion can no longer paint or roll back, and restore
        // the last accepted state. The anchor moves to the new attempt first: if the restore itself throws, the
        // attempt stays pending (Save and autosave keep refusing) and the next navigation can still roll back to the
        // accepted state instead of taking the unpainted one for it.
        const superseding = beginHistoryReplayPresentation(replayDocumentId, replayDocumentRevision);
        // 0 is a refusal (a foreground Open holds the document): the older navigation stays as it was.
        if (superseding !== 0) {
          attemptId = superseding;
          replayAnchor.current = { ...reusableAnchor, attempt: attemptId };
          restoreAccepted = true;
        }
      }
      if (attemptId === null && hasPendingHistoryReplayPresentation?.(replayDocumentId, replayDocumentRevision)) {
        // A newer request failed while a previously accepted replay is still
        // composing. Its failure must not invalidate the replay already in
        // flight or publish a status against that replay's logical state.
        console.error('History replay is unavailable', error);
        return Promise.resolve();
      }
      if (restoreAccepted) {
        // This replay, or the older one it superseded, has already moved logical state, but the final presentation
        // can throw before it paints. Restore the prior cursor/layers before
        // reporting the failed target as unavailable.
        try {
          dispatch({ type: 'APPLY_HISTORY_REPLAY', payload: previousReplay });
        } catch (rollbackError) {
          const held = replayAnchor?.current;
          if (held && held.attempt === attemptId) held.rollbackThrew = true;
          throw rollbackError;
        }
      }
      // The entry that failed, when replay names one: it can lie before the navigation's target.
      const failed =
        error instanceof HistoryReplayEntryError
          ? { id: error.historyId, actionName: error.actionName }
          : replayEntries[targetIndex];
      const reason = error instanceof Error ? error.message : String(error);
      const diagnostic: MigrationDiagnostic = {
        historyId: failed?.id,
        actionName: failed?.actionName,
        severity: 'error',
        code: 'conversion-failed',
        message: reason,
      };
      console.error('History replay is unavailable', error);
      // A rollback that throws leaves this block above and keeps its attempt pending, and so does an unverified restore
      // below. From here a failing report or cleanup step must not leave the attempt pending for good.
      // A switch refused for a later step's pixels published nothing, so the accepted durable document still stands.
      const refusedUnpublished = error instanceof RasterFrameMismatchError && !replayDispatched && !restoreAccepted;
      if (!refusedUnpublished) {
        try {
          dispatch({ type: 'SET_DURABLE_STATUS', payload: { status: 'unavailable', diagnostics: [diagnostic] } });
        } catch (statusError) {
          console.error(
            'History replay: reporting the unavailable presentation failed after the rollback',
            statusError
          );
        }
      }
      // The durable status is not shown to users; say why the click did nothing (PEWORK-1882).
      if (refusedForMissingAnchor(error)) {
        reportCommandRefusal(
          {
            code: 'history-anchor-missing',
            message: 'History was not changed: a later layer would lose its place in the stack without that step.',
          },
          commandStatusScope(getCurrentState())
        );
      } else if (error instanceof RasterFrameMismatchError) {
        reportCommandRefusal(
          {
            code: 'history-raster-changed',
            message: error.unchecked
              ? 'History was not changed: it could not be checked that a later edit would be kept.'
              : "History was not changed: a later edit would lie outside the layer's pixels.",
          },
          commandStatusScope(getCurrentState())
        );
      }
      if (attemptId !== null && !unverified) {
        let finalized: boolean | undefined;
        try {
          finalized = finalizeHistoryReplayPresentation?.({
            attemptId,
            documentId: replayDocumentId,
            documentRevision: replayDocumentRevision,
            branchRevision: previousReplay.timeline.branchRevision,
            historyIndex: previousReplay.timeline.cursor,
          });
        } catch (cleanupError) {
          console.error('History replay: finalizing the presentation failed after the rollback', cleanupError);
          finalized = false;
        }
        if (finalized === false) cancelHistoryReplayPresentation?.(attemptId);
      }
    } finally {
      recordUndoRedoTiming(timingStart);
    }

    return Promise.resolve();
  }

  function toggleDisabled(historyId: string) {
    // The same refusal as a navigation, before the Text draft is committed or the timeline recomputed (PEWORK-1629).
    if (!foregroundAdmits() || isReleasingBackings?.()) return Promise.resolve();
    let current = getCurrentState();
    const entry = current.history.find((item) => item.id === historyId);
    if (entry && current.history[0] === entry && entry.actionName === OPEN_DOCUMENT_ACTION && !entry.disabled)
      return Promise.resolve();
    let timeline = updateHistoryTimeline(
      { entries: current.history, cursor: current.historyIndex, branchRevision: current.branchRevision },
      { type: 'toggle-disabled', entryId: historyId }
    );
    if (timeline.entries === current.history) return Promise.resolve();

    const pendingTextCommit = commitPendingTextDraft();
    if (pendingTextCommit === 'blocked') return Promise.resolve();
    if (pendingTextCommit === 'committed') {
      current = getCurrentState();
      const latestEntry = current.history.find((item) => item.id === historyId);
      if (!latestEntry) return Promise.resolve();
      if (
        latestEntry === current.history[0] &&
        latestEntry.actionName === OPEN_DOCUMENT_ACTION &&
        !latestEntry.disabled
      )
        return Promise.resolve();
      timeline = updateHistoryTimeline(
        { entries: current.history, cursor: current.historyIndex, branchRevision: current.branchRevision },
        { type: 'toggle-disabled', entryId: historyId }
      );
      if (timeline.entries === current.history) return Promise.resolve();
    }

    // recalculate current state
    return replayToRow(current.historyIndex, {
      entries: [...timeline.entries],
      branchRevision: timeline.branchRevision,
    });
  }

  /** Replays the accepted timeline to a row: by its stable identity, or (compatibility) by its position in the accepted timeline now. */
  function resetHistoryTo(
    requestedTarget: number | { historyId: string; documentId: string; documentRevision: number }
  ): Promise<void> {
    return replayToRow(requestedTarget);
  }

  return {
    canUndo,
    undo,
    canRedo,
    redo,
    resetHistoryTo,
    toggleDisabled,
    historyPanelProjection: selectHistoryPanelProjection({
      history,
      historyIndex,
      documentId,
      documentRevision,
      branchRevision,
      durableStatus,
      durableDocument,
    }),
  };
};
