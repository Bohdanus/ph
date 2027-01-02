import { restoreToolRasterBacking } from './raster-processor-backing.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { retireCanvas } from './retire-canvas.ts';
import { FreshBacking } from './physical-backing-custody.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { captureDataToken, checkDataToken } from '../engine/workspace/session-identity.ts';
import { useCallback, useEffect, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { isEqual } from 'lodash-es';
import { useStore, wasDocumentEditAccepted, type StoreData } from './StoreContext.tsx';
import { submitOwnWrite, type EditorOperation } from './editor-authority.ts';
import type { ReplacementApproval } from './UnsavedChangesContext.tsx';
import type { BitmapSource, Ctx2D, Pos, RectXY, Size } from './general-types.ts';
import { useSetToolArgs } from './set-tool-args.ts';
import {
  StaleOwnerError,
  announceForegroundRefusal,
  foregroundAdmits,
  refuseWhileForegroundHeld,
  refuseWhilePageOperationHeld,
} from './foreground-authority.ts';
import type { ResultReceipt } from './open-decode-lane.ts';
import { beginHeavyResource, pageView, type HeavyRelease } from './open-physical-scope.ts';
import { admitAppendCopy, claimAppendBacking, type AppendCharge } from './append-admission.ts';
import {
  carryAppendRefusal,
  commandStatusScope,
  reportAppendRefusal,
  retireAppendRefusal,
} from '../hooks/command-status-store.ts';
import {
  isUnpromotedCropRasterLayer,
  isLayerBlendMode,
  type BlankLayerSource,
  type ImageLayerSource,
  type Layer,
  type LayerId,
  type LayerOperationArgs,
  type LayerPreviewRecord,
  type LayersRecord,
  type ToolLayerSource,
} from './layer-types.ts';
import {
  createLayerOperation,
  createAffineLayerOperation,
  createLayerSource,
  issuedLayerNames,
  deriveLayerNameAndOrder,
  getSortedLayersArray,
  getLiveLayer,
  insertLayerRecordAfter,
} from './layer-utils.ts';
import { grownFrameAfter, rasterFrameOf, type RasterFrame } from './raster-frame.ts';
import { composeDocumentSample, drawLayerSource, drawLayersToCanvas } from './layer-renderer.ts';
import { markPaintedDocument, paintedDocument } from './painted-document.ts';
import { createSmudgePreviewSession, type SmudgePreviewSession } from '../tools/smudge-preview-session.ts';
import {
  documentSampleStack,
  requiresDocumentSample,
  type DocumentSample,
  type DocumentSampleReadback,
} from '../tools/documentSample.ts';
import { useDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import {
  isDocumentGestureOpen,
  refuseWhileDocumentGestureOpen,
  refuseWhileOperationHeld,
} from '../hooks/document-gesture.ts';
import {
  discardFilterGalleryDraftsBeforeLayerCommand,
  filterGalleryDraftPreviews,
} from '../hooks/filter-gallery-draft.ts';
import { beginLayerWork } from '../hooks/layer-work.ts';
import { assertWithinDocumentPixelBudget } from './raster-utils.ts';
import { type CanvasAnchor, canvasSizeFrame, canvasSizeRefusal } from './canvas-size.ts';
import { toDocumentResolution, type DocumentResolution, type ResolutionChange } from './document-resolution.ts';
import { imageSizeRefusal, type ResampleMethod, resizeLayers } from './image-size.ts';
import { clipLayersToFrame, deleteCroppedCropRefusal, hasCroppedPixels } from './delete-cropped.ts';

import type { BlankImageParams, FileImageParams, FullArgs, ToolArgs, ToolName } from './tool-types.ts';
import {
  type CreatorToolParams,
  commitKindForArgs,
  findToolProcessor,
  type ProcessorToolParams,
  type ToolResult,
} from '../tools/toolProcessors.ts';
import { requireCanvasFilter } from '../util/canvas-filter.ts';
import { clearCanvasBackingStore } from '../util/canvas.ts';
import {
  layersDifferOnlyByPresentation,
  sameLayerExceptPresentation,
  sameLayerMaterializationInputs,
} from './layer-presentation.ts';
import { calculateNewRect, reduceRect, sortRect, sortRoundRect, sortedRectToPos } from '../util/rect.ts';
import type { Optional } from '../util/type-utils.ts';
import { isTextToolArgs } from '../util/typeGuards.ts';
import { isTextOriginPinned, isValidTextLayerGeometry } from './text-layer-edit.ts';
import { getActiveSelection } from '../util/selection.ts';
import {
  readSelectionMove,
  selectionsAfterToolArgs,
  type LiftOnce,
  type SelectionLift,
} from '../tools/moveSelection.ts';
import {
  type ActionType,
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  MERGE_ACTION,
  NEW_LAYER_ACTION,
  REMOVE_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_DOCUMENT_RESOLUTION_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  RENAME_LAYER_ACTION,
  SHOW_LAYER_ACTION,
  TOOL_ACTION,
  UNLOCK_LAYER_ACTION,
} from '../util/constants.ts';
import { clearTextDraftArgs, renderText, type TextToolArgs } from '../tools/text.ts';
import { normalizeColorsToolArgs } from '../tools/colors.ts';
import { normalizeLevelsToolArgs } from '../tools/levels.ts';
import { normalizeBlurToolArgs } from '../tools/blur.ts';
import { canvasRectToLocal } from '../util/rect.ts';
import type { RepositionToolArgs } from '../tools/reposition.ts';
import type { TransformToolArgs } from '../tools/transform.ts';
import type {
  DocumentFrameHistoryArgs,
  DocumentResolutionHistoryArgs,
  HistoryItem,
  NewHistoryItem,
} from './history-types.ts';
import { createHistoryItem } from './history-utils.ts';
import { newDocumentUpdates } from './new-document.ts';
import { planHistoryAppend } from './history-append.ts';
import { derivedLayerPropertyPatch, isSetLayerPropertiesAction, layerPropertyKeyFor } from './history-adapter.ts';
import type { BitmapLease, LayerPresentationRequest } from './layer-presentation.ts';
import {
  drawEvaluatedPresentation,
  evaluatePresentation,
  hasEnabledAffine,
  operationsRetainedAfterBake,
  retainedPresentationOperations,
  stageProcessorInputForTool,
} from './presentation-evaluator.ts';
import {
  canvasRectToDocumentFrame,
  canvasToDocumentPos,
  documentFrameEquals,
  documentFrameFromSize,
  documentFrameSize,
  isValidDocumentFrame,
  type DocumentFrame,
} from './document-frame.ts';
import {
  documentAffineToLayerLocal,
  getLayerAffineTransform,
  isIdentityAffineTransform,
  isTrapezoidOnlyTransform,
  normalizeTransformHistoryArgs,
  rotationAffineAroundPoint,
  rasterizeBounds,
  transformToolArgsToAffine,
  validateAffineTransform,
  type AffineTransform,
} from './affine-transform.ts';

type LayerDrawResult = 'rendered' | 'deferred' | 'failed';

/**
 * The command that holds the page, named by a write that is its own (PEWORK-1672): the operation the Store's authority issued. Asked
 * at the entry of the write, before anything is built or discarded: only an operation that is the Store's current one and ready is
 * believed (a callback, an object shaped like one, an ended or waiting command is none, and the write is refused). Then, with the
 * EXACT action object right before it is dispatched, it spends the command's one-shot permit on that object; false refuses the write
 * and nothing is dispatched. It is not a general permission: the Text flush alone takes one, and only down to the two leaves that write.
 */
export type OwnedSubmit = EditorOperation;

/** Whether the Store accepted the exact action a writer dispatched, recorded even when the dispatch threw (PEMSG-11350). */
type WriteReceipt = { accepted: boolean };

/**
 * Gives back the canvas of a blank layer the Store never took (PEWORK-2167). A reset that fails stays owed to the page, which
 * refuses new heavy work until a retry zeroes the canvas. It never throws: the caller's own answer or error stands.
 */
function retireRefusedBlank(canvas: { width: number; height: number }) {
  try {
    const backing = new FreshBacking(getWorkspaceLedger(), canvas.width, canvas.height, 0, { reserve: false });
    backing.bind(canvas as OffscreenCanvas);
    backing.release();
  } catch (error) {
    console.error('Releasing the canvas of a refused new layer failed', error);
  }
}
type SmallCapsDraftPreviewResult = LayerDrawResult | 'unavailable' | 'overlay-deferred';
type SmallCapsEditLayerMode = 'preserve' | 'show-committed' | 'hide-committed';

const SMALL_CAPS_PRESENTATION_RETRY_BASE_DELAY_MS = 250;
const SMALL_CAPS_PRESENTATION_RETRY_MAX_DELAY_MS = 2_000;
const smallCapsDraftOnLastPaintByCanvas = new WeakMap<HTMLCanvasElement, boolean>();

export type ExpectedLayerPreview = Readonly<{
  /** Exact preview record the caller is authorized to publish. */
  record: LayerPreviewRecord;
  layerId: LayerId;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
}>;

export type LayerEditParams = {
  id?: LayerId | null;
  toolArgs: ToolArgs;
  /** Strict cache-commit path. A stale token refuses without changing any preview. */
  expectedPreview?: ExpectedLayerPreview;
  /** A sampling stroke's kept composite pixels, handed to the processor. See `DocumentSampleReadback`. */
  documentReadback?: DocumentSampleReadback;
};

/** A change made to a Background's pixels as it becomes an ordinary layer. `null` abandons the conversion. */
export type BackgroundEdit = (raster: BitmapSource, bounds: Pos) => { canvas: OffscreenCanvas; args: ToolArgs } | null;

function createPresentationCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  const safeWidth = Math.max(1, Math.ceil(width));
  const safeHeight = Math.max(1, Math.ceil(height));
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(safeWidth, safeHeight);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = safeWidth;
    canvas.height = safeHeight;
    return canvas;
  }
  throw new Error('No canvas implementation is available for a document transform');
}

function transformLayerForDocument(
  layer: Layer,
  transform: ReturnType<typeof rotationAffineAroundPoint>,
  operationId: string
): Layer {
  const layerTransform = validateAffineTransform(documentAffineToLayerLocal(transform, layer.pos), {
    width: layer.pos.width,
    height: layer.pos.height,
  });
  const operations = [...layer.operations, createAffineLayerOperation(layerTransform, operationId)];
  if (!layer.tmpCanvas) {
    return { ...layer, operations, tmpCanvas: null, presentationBounds: null };
  }

  // Without `presentationBounds` the cache is not a picture at its own size: it is the layer's raster, held in `bitmap`
  // too (replay leaves one so) and possibly in device pixels, or it does not show the layer's operations. Transforming
  // it by this one alone would misplace it or hide them. The renderer applies the operations to it.
  if (
    isUnpromotedCropRasterLayer(layer) ||
    (!layer.presentationBounds && (layer.bitmap === layer.tmpCanvas || layer.operations.some(({ enabled }) => enabled)))
  ) {
    return { ...layer, operations, presentationBounds: null };
  }

  const position = layer.presentationBounds ?? layer.pos;
  const sourceSize = { width: layer.tmpCanvas.width, height: layer.tmpCanvas.height };
  const cacheTransform = validateAffineTransform(documentAffineToLayerLocal(transform, position), sourceSize);
  const evaluation = evaluatePresentation({
    position,
    sourceSize,
    operations: [createAffineLayerOperation(cacheTransform, operationId)],
  });
  const rasterSize = rasterizeBounds(evaluation.localBounds);
  const canvas = createPresentationCanvas(rasterSize.width, rasterSize.height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Unable to create a canvas context for a document transform');
  drawEvaluatedPresentation(context, layer.tmpCanvas, evaluation, { kind: 'bounds' });
  return { ...layer, operations, tmpCanvas: canvas, presentationBounds: evaluation.bounds };
}

type EditableToolLayerSource = {
  kind: 'tool';
  args: ToolArgs;
  pos: Layer['pos'];
  isBedrock?: false;
  /** Raster scale of the source being replaced, when the replacement must keep it. */
  backingScale?: number;
};

function isTransformArgs(args: ToolArgs): args is TransformToolArgs {
  return args.toolName === 'transform';
}

function normalizeToolArgs(args: ToolArgs): ToolArgs {
  if (args.toolName === 'color') return normalizeColorsToolArgs(args);
  if (args.toolName === 'levels') return normalizeLevelsToolArgs(args);
  if (args.toolName === 'blur') return normalizeBlurToolArgs(args);
  return args;
}

/** `baseLayer` is the layer without this edit: a reference point is placed on what it already presents. */
function normalizeCommittedToolArgs(layer: Layer, args: ToolArgs, baseLayer: Layer): ToolArgs | object | null {
  args = normalizeToolArgs(args);
  if (!isTransformArgs(args)) return args;
  const retained = normalizeTransformHistoryArgs(args, layer.pos, getLayerAffineTransform(baseLayer));
  if (retained && isIdentityAffineTransform(retained.transform)) return null;
  return retained ?? args;
}

function sameHistoryEntries(left: readonly HistoryItem[], right: readonly HistoryItem[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

async function immutableRaster(bitmap: ImageLayerSource['bitmap']): Promise<ImageLayerSource['bitmap']> {
  if (typeof (bitmap as { close?: unknown }).close === 'function') return bitmap;
  if (!globalThis.createImageBitmap) {
    throw new Error('createImageBitmap is required to import a mutable raster source');
  }
  return globalThis.createImageBitmap(bitmap as CanvasImageSource);
}

/**
 * The refusal as a value, so a caller decides what to do with it rather than unwinding through
 * `requireCanvasFilter` itself: `tempUpdateLayer` runs on every pointer move, where a throw would
 * escape into a React event handler.
 *
 * With `args` the refusal is judged on THIS edit: a Blur brush stroke runs the deterministic
 * kernel and never assigns `ctx.filter`, so it is not refused on an engine without it. Without
 * `args` (a retained operation, which is a filter by construction) it is judged on the tool name.
 */
function canvasFilterRefusal(candidateToolName: ToolName, args?: unknown): Error | null {
  const processor = findToolProcessor(candidateToolName);
  if (!processor?.requiresCanvasFilter) return null;
  if (args !== undefined && commitKindForArgs(processor, args) !== 'layer-operation') return null;
  try {
    requireCanvasFilter(candidateToolName);
    return null;
  } catch (error) {
    return error as Error;
  }
}

/**
 * Whether a layer's own protection forbids a tool writing to it.
 *
 * PSD import maps protection flags to `locked` and export maps it back to composite + position
 * protection. Tool and layer-property mutation entry points consult this predicate so they share
 * one lock policy.
 *
 * `=== true` rather than a truthiness test, so a future flag-shaped value is a compile error
 * rather than a layer that silently locks itself.
 */
const isLayerLocked = (layer: Layer): boolean => layer.locked === true;

// A frame allocates SIX surfaces at its own size — the staging canvas `drawLayersToCanvas`
// composites into (`layer-renderer.ts:195`), the visible canvas it resizes to (`:238`), the
// snapshot it restores from (`:136`, `:236`), and the tool, rect and selection-ant overlays
// (`Main.tsx:142,169,177`) — so the ceiling that matters is the LOWEST any target browser
// imposes, not the highest. That is 2^24, iOS Safari's maximum canvas AREA, and it fails
// SILENTLY there: `getContext('2d')` still returns a context and every draw becomes a no-op, so
// an over-area document renders blank with nothing to catch. This app ships mobile surfaces.
// At 4 bytes per RGBA pixel 2^24 is 64MiB per surface and 384MiB for the six; Chrome's 2^28
// would have been 1GiB each, 6GiB for one commit.
//
// SIDE is sqrt(AREA) rather than a browser constant, because an area ceiling bounds how many
// PIXELS a surface holds and says nothing about its longest edge, and a crop rect can be dragged
// arbitrarily far past an edge at low zoom. Since 4096 * 4096 IS the area ceiling, SIDE subsumes
// AREA: the area arm can never refuse what the side arm would not. It is kept as the statement
// of the budget and the arm that names the pixel count in the warning.
//
// Crop-local, and NOT a document-size limit: nothing else in the stack caps a frame, so a PSD
// open or a canvas resize bypasses both ceilings here entirely.
export const MAX_DOCUMENT_FRAME_SIDE = 4096;
export const MAX_DOCUMENT_FRAME_AREA = 16777216;

export type ArrangeLayerCommand = 'bring-to-front' | 'bring-forward' | 'send-backward' | 'send-to-back';

type KeyboardNudgeContinuation = {
  documentId: string;
  documentRevision: number;
  layerId: LayerId;
  renderHistory: readonly HistoryItem[];
  renderHistoryIndex: number;
  renderBranchRevision: number;
  expectedHistory: readonly HistoryItem[];
  expectedHistoryIndex: number;
  expectedBranchRevision: number;
  expectedLayers: LayersRecord;
};

/**
 * Renders are numbered by the store snapshot they saw, and each preview record keeps the number it
 * was staged from. A refused edit uses this to leave alone a preview staged from a later snapshot
 * than its own. Comparing store values cannot tell that: a store that changes and changes back makes
 * an old render look current again. A record that is not listed here is treated as leftover.
 */
const snapshotNumbers = new WeakMap<object, number>();
const previewStagedFrom = new WeakMap<LayerPreviewRecord, number>();
let snapshotsNumbered = 0;
function numberOfSnapshot(snapshot: object): number {
  let number = snapshotNumbers.get(snapshot);
  if (number === undefined) {
    snapshotsNumbered += 1;
    number = snapshotsNumbered;
    snapshotNumbers.set(snapshot, number);
  }
  return number;
}

/**
 * Reads a layer property patch once, through its own data descriptors, and
 * returns a fresh plain object holding exactly those values. Getters, proxies
 * and a revoked proxy cannot change what the validator, the planner and the
 * runtime layer see: they all use this snapshot and never the caller's object.
 * A non-rename patch must carry only the property it names; a rename may carry
 * extra data fields, which the derived operation ignores. Returns null on any
 * refusal, including a throw while reflecting on the caller's object.
 */
function snapshotLayerPatch(patch: unknown, key: string, allowExtraFields: boolean): Partial<Layer> | null {
  if (typeof patch !== 'object' || patch === null) return null;
  try {
    const keys = Reflect.ownKeys(patch);
    if (!keys.includes(key)) return null;
    if (!allowExtraFields && keys.length !== 1) return null;
    const snapshot: Record<string, unknown> = {};
    for (const own of keys) {
      if (typeof own !== 'string') return null;
      const descriptor = Object.getOwnPropertyDescriptor(patch, own);
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        if (own === key || !allowExtraFields) return null;
        continue;
      }
      Object.defineProperty(snapshot, own, {
        value: descriptor.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return snapshot as Partial<Layer>;
  } catch {
    return null;
  }
}

export const useLayers = () => {
  const storeContext = useStore();
  const [
    {
      canvasRef,
      getCurrentState,
      isStoreMounted,
      isReleasingBackings,
      isWorkspaceShell,
      toolOverlayRef,
      layers,
      activeLayerId,
      totalSize,
      documentFrame: currentDocumentFrame,
      toolName,
      history,
      historyIndex,
      branchRevision = 0,
      documentId,
      documentRevision,
      durablePresentation,
      durableRenderProjection,
      renderSelector,
      currentArgs: currentArgsRef,
      currentArgsForCommit: currentArgsForCommitRef,
      transientToolPreview: transientToolPreviewRef,
      previewLayers: previewLayersRef,
      promoteLayerPresentation,
      publishRuntimePresentation,
      adoptLayerBitmaps: storeAdoptLayerBitmaps,
      ownsReadyOperation,
      hasPendingHistoryReplayPresentation,
    },
    dispatch,
  ] = storeContext;
  const renderedFrom = numberOfSnapshot(storeContext[0]);

  /**
   * A write that claims to be a command's own, and is not the operation THIS Store issued and still admits (a genuine operation of
   * another Store is not this Store's command): refused before anything is built, discarded or closed.
   */
  const deniesOwner = (owned: OwnedSubmit | undefined) => owned !== undefined && !ownsReadyOperation(owned);

  /**
   * Asked at the entry of a writer: the Store would refuse its edit only after it had dropped a preview or a draft (PEWORK-1664).
   * A write is refused here, before it builds or touches anything, while the releases of the previous transition run, and while a
   * semantic command (a History command) holds the page unless the write is that command's own (`owned`): the draft, the preview
   * and the overlay it was about to consume are then left as they are.
   */
  const refusesEdits = (owned = false) => (isReleasingBackings?.() ?? false) || (!owned && pageView().operationHeld());

  const setToolArgs = useSetToolArgs();
  const setFallbackToolArgs = (args: ToolArgs) => {
    currentArgsRef.current = args;
    currentArgsForCommitRef.current = args;
  };
  const documentFrame = currentDocumentFrame ?? documentFrameFromSize(totalSize);
  const dpr = useDevicePixelRatio();
  const smallCapsDraftCanvasRef = useRef<OffscreenCanvas | HTMLCanvasElement | null>(null);
  const smallCapsDraftLayerIdRef = useRef<LayerId | null>(null);
  const smallCapsPresentationRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const smallCapsPresentationRetryAttemptRef = useRef(0);
  /** Stops the one page watcher that a refused display paint armed to repaint once the page has settled, or null. */
  const refusedPaintWatchRef = useRef<(() => void) | null>(null);
  const bedrockConversionClaimsRef = useRef(new Set<string>());
  // One slot: the composite of the committed layers record a sampling stroke is previewing
  // against. Every pointer move of a stroke and its commit reuse it; `depth` tells a Current & Below
  // composite from a deeper one. The hook owns the composed surface and nothing it was drawn from.
  // Processors run synchronously, so no release below can land while one is reading it; replay
  // composes its own.
  const documentSampleRef = useRef<{
    layers: LayersRecord;
    frame: DocumentFrame;
    depth: number;
    sample: DocumentSample | null;
  } | null>(null);
  const releaseDocumentSample = useCallback(() => {
    const surface = documentSampleRef.current?.sample?.bitmap as OffscreenCanvas | undefined;
    documentSampleRef.current = null;
    // Every caller has work to finish after this: a commit, a cancel's redraw, the next composite.
    if (surface) releaseCanvas(surface);
  }, []);
  // A replaced document or an unmount ends any gesture. Selecting another layer does not: a held
  // stroke still commits against the composite it was previewed with.
  useEffect(() => releaseDocumentSample, [documentId, documentRevision, releaseDocumentSample]);
  const documentSampleFor = (
    layersRecord: LayersRecord,
    frame: DocumentFrame,
    args: Readonly<Record<string, unknown>>,
    paintedId: LayerId,
    passive: boolean
  ): DocumentSample | undefined => {
    const stack = documentSampleStack(getSortedLayersArray(layersRecord), args, ({ id }) => id === paintedId);
    const cached = documentSampleRef.current;
    if (
      cached &&
      cached.layers === layersRecord &&
      cached.depth === stack.length &&
      documentFrameEquals(cached.frame, frame)
    ) {
      return cached.sample ?? undefined;
    }
    releaseDocumentSample();
    const sample = composeDocumentSample(stack, frame, { passive });
    // A sample refused because the page owes memory is not kept as this gesture's answer: once the debt settles, the next
    // preview composes one. Any other refusal is kept, so a pointer move does not ask for it again.
    if (sample || !pageView().hasUnsettledMemory()) {
      documentSampleRef.current = { layers: layersRecord, frame, depth: stack.length, sample };
    }
    return sample ?? undefined;
  };
  // Lets a live Smudge preview resume from the previous pointer move (`smudge-preview-session.ts`). It decides by
  // value whether its state still applies; releasing it here is only about giving the memory back.
  const smudgePreviewRef = useRef<SmudgePreviewSession | null>(null);
  /** The pixels a selection move is dragging, cut once from the committed layer it names. */
  const selectionLiftRef = useRef<{ layer: Layer; selection: object; lift: SelectionLift | null } | null>(null);
  const releasePreviewScratch = useCallback(() => {
    smudgePreviewRef.current?.release();
    const held = selectionLiftRef.current;
    if (held?.lift) releaseCanvas(held.lift.moved);
    selectionLiftRef.current = null;
  }, []);
  useEffect(() => releasePreviewScratch, [documentId, documentRevision, activeLayerId, releasePreviewScratch]);
  const keyboardNudgeContinuationRef = useRef<KeyboardNudgeContinuation | null>(null);
  const drawAllLayersRef = useRef<((reportFailure?: boolean) => LayerDrawResult) | null>(null);
  /**
   * A display paint that was refused because the page owes memory leaves the last accepted pixels on the canvas, and nothing else
   * would repaint them once the debt settles. This asks the page, once, to say when it is free again (the same notice the other
   * presentations that were put off wait for): no timer, no polling and no retry of its own. One is pending per editor. When it is
   * told it unregisters before it does anything, and it paints the latest accepted state only if the page owes nothing, runs no
   * release and is held by no command; otherwise it waits for the page's next notice. A paint that succeeds, or an unmount, ends it.
   */
  const armRepaintAfterDebt = useCallback(function arm() {
    if (refusedPaintWatchRef.current) return;
    refusedPaintWatchRef.current = pageView().watchReleaseEnd(() => {
      refusedPaintWatchRef.current?.();
      refusedPaintWatchRef.current = null;
      const page = pageView();
      if (page.hasUnsettledMemory() || page.releaseExecuting() || page.operationHeld()) {
        arm();
        return;
      }
      drawAllLayersRef.current?.(false);
    });
  }, []);

  useEffect(
    () => () => {
      if (smallCapsPresentationRetryTimerRef.current !== null) {
        clearTimeout(smallCapsPresentationRetryTimerRef.current);
      }
      smallCapsPresentationRetryTimerRef.current = null;
      smallCapsPresentationRetryAttemptRef.current = 0;
      refusedPaintWatchRef.current?.();
      refusedPaintWatchRef.current = null;
      drawAllLayersRef.current = null;
    },
    []
  );

  /**
   * Hands adopted rasters to the presentation scope. It has to run *after* the
   * action that published them: the scope is keyed by the document that owns the
   * bitmap, so an import registered before its `REPLACE_DOCUMENT` would be filed
   * under the outgoing document id and closed by that document's release.
   */
  const adoptLayerBitmaps = (bitmaps: readonly BitmapSource[], lease?: BitmapLease) => {
    const distinct = [...new Set(bitmaps)];
    if (!distinct.length) return;
    if (lease) storeAdoptLayerBitmaps(distinct, lease);
    else storeAdoptLayerBitmaps(distinct);
  };

  /**
   * Presentation caches are materialized after the layer is published. The store
   * owns the promotion, so a layer record the caller already dispatched is never
   * mutated from a late async callback. One call per commit keeps the
   * publication to a single store transition.
   */
  const requestPresentations = (candidates: Iterable<Layer>) => {
    const requests: LayerPresentationRequest[] = [];
    for (const layer of candidates) {
      if (layer.tmpCanvas) requests.push({ layerId: layer.id, canvas: layer.tmpCanvas });
    }
    if (requests.length) promoteLayerPresentation(requests);
  };
  const requestPresentation = (layer: Layer) => requestPresentations([layer]);

  function clearOverlay() {
    // Preview records are shared by the document store, but each hook call has
    // its own draft refs. A tool switch commits through useApp's hook instance,
    // so the record's tag is the cross-scope ownership signal.
    for (const [id, preview] of Object.entries(previewLayersRef.current)) {
      if (preview.previewType !== 'small-caps-text-draft') continue;
      const canvas = preview.layer.tmpCanvas;
      if (canvas && 'getContext' in canvas) {
        const draftCanvas = canvas as HTMLCanvasElement | OffscreenCanvas;
        draftCanvas.width = 0;
        draftCanvas.height = 0;
      }
      delete previewLayersRef.current[id];
    }
    smallCapsDraftLayerIdRef.current = null;
    const localDraftCanvas = smallCapsDraftCanvasRef.current;
    if (localDraftCanvas) {
      localDraftCanvas.width = 0;
      localDraftCanvas.height = 0;
    }
    const overlayCtx = toolOverlayRef.current?.getContext('2d');
    if (!overlayCtx) return;
    clearCanvasBackingStore(overlayCtx);
  }

  /** A fault of what runs after a write the Store accepted cannot undo the write: it is said, never raised (PEMSG-11350). */
  const reportAfterAccept = (what: string, error: unknown) => {
    try {
      console.error(`${what} failed after the Store accepted the write`, error);
    } catch {
      // A diagnostic sink that fails cannot be reported to anything, and must not undo an accepted write.
    }
  };

  // Dispatch can publish the edit and then throw during retirement. In that
  // case the history entry already owns the raster and it must remain live.
  const isPublishedImage = (
    layerId: LayerId,
    bitmap: ImageLayerSource['bitmap'],
    previousHistory: ReturnType<typeof getCurrentState>['history']
  ) => {
    const current = getCurrentState();
    const entry = current.history[current.historyIndex];
    return (
      current.history !== previousHistory &&
      entry?.layerId === layerId &&
      entry.layerSource?.kind === 'image' &&
      entry.layerSource.bitmap === bitmap
    );
  };

  const _addLayer = (
    layer: Layer,
    historyItem: NewHistoryItem,
    newDocument?: {
      size: { width: number; height: number };
      hasUnsavedChanges: boolean;
      fileName: string;
      resolution?: DocumentResolution;
      /** An Open's file: the replacement carries its receipt, which the Store accepts at the commit. */
      result?: ResultReceipt;
    },
    currentLayers: LayersRecord = layers,
    owned?: OwnedSubmit,
    receipt?: WriteReceipt
  ): boolean => {
    const entry = createHistoryItem(historyItem);
    if (newDocument) {
      const replacementId = uuidv4();
      const outgoingPreviews = previewLayersRef.current;
      previewLayersRef.current = {};
      let accepted = false;
      try {
        dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: replacementId,
            result: newDocument.result,
            history: [entry],
            updates: { ...newDocumentUpdates(layer, newDocument), selectionClipboard: null },
          },
        });
      } finally {
        // Read even when the dispatch threw: a fault after acceptance leaves the replacement live. A replacement the store
        // refused, by answer or by throwing first, leaves the live document as it was: its previews stay.
        accepted = getCurrentState().documentId === replacementId;
        if (receipt) receipt.accepted = accepted;
        if (!accepted) previewLayersRef.current = outgoingPreviews;
      }
      // Its layer is not drawn over a document that refused it.
      if (!accepted) return false;
      requestPresentation(layer);
      return true;
    }

    const action = {
      type: 'COMMIT_DOCUMENT_EDIT' as const,
      payload: {
        updates: {
          layers: insertLayerRecordAfter(currentLayers, layer, historyItem.insertAfterLayerId),
          activeLayerId: layer.id,
        },
        historyItem: entry,
      },
    };
    // A command's own write spends its permit on this exact object, once, right before it is dispatched; no permit, no dispatch.
    if (owned && !submitOwnWrite(owned, action)) return false;
    let answered: boolean | undefined;
    try {
      dispatch(action);
    } finally {
      // Recorded even when the dispatch threw: the Store's receipt for this exact action tells the caller whether a fault came
      // before the write or after it.
      if (receipt) receipt.accepted = answered = wasDocumentEditAccepted(action);
    }
    if (!(answered ?? wasDocumentEditAccepted(action))) return false;
    requestPresentation(layer);
    return true;
  };

  /** Read at the moment of creation: a flushed draft may just have added a row. A new document has no History. */
  const namesInHistory = () => {
    const current = getCurrentState();
    return issuedLayerNames(current.history, current.historyIndex);
  };

  const hasPendingDirtyToolState = () =>
    Object.keys(previewLayersRef.current).length > 0 ||
    (isTextToolArgs(currentArgsRef.current) && Boolean(currentArgsRef.current.rect));

  const renderSnapshotIsCurrent = (current = getCurrentState()) => {
    const currentFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    const currentLayersMatchRender = layersDifferOnlyByPresentation(layers, current.layers);
    const currentHistoryMatchesRender =
      current.history.length === history.length && current.history.every((entry, index) => entry === history[index]);

    return (
      current.documentId === documentId &&
      current.documentRevision === documentRevision &&
      currentLayersMatchRender &&
      currentHistoryMatchesRender &&
      current.historyIndex === historyIndex &&
      (current.branchRevision ?? 0) === branchRevision &&
      current.activeLayerId === activeLayerId &&
      current.toolName === toolName &&
      current.totalSize.width === totalSize.width &&
      current.totalSize.height === totalSize.height &&
      documentFrameEquals(currentFrame, documentFrame)
    );
  };

  const installPreview = (layerId: LayerId, record: LayerPreviewRecord) => {
    previewStagedFrom.set(record, renderedFrom);
    previewLayersRef.current[layerId] = record;
  };

  /**
   * A History replay whose pixels are not painted yet owns the live canvas and the preview state: a new document does not take
   * their place, and nothing it would resize, clear or allocate is touched while that replay is outstanding (PEWORK-1660).
   */
  const hasUnpublishedReplay = (state: ReturnType<typeof getCurrentState>) =>
    hasPendingHistoryReplayPresentation(state.documentId, state.documentRevision);

  const createBlankLayer = (
    params: BlankImageParams,
    replaceDocument = false,
    insertAfterLayerId?: LayerId,
    newDocumentOptions: { hasUnsavedChanges?: boolean; resolution?: number } = { hasUnsavedChanges: true }
  ) => {
    // PEWORK-581: the store refuses both a new document and a new layer in the workspace shell.
    if (isWorkspaceShell() || refusesEdits()) return;
    if (replaceDocument && hasUnpublishedReplay(getCurrentState())) return;
    if ('size' in params && params.size.width > 0 && params.size.height > 0) {
      assertWithinDocumentPixelBudget(params.size, 'Document');
    }
    let currentLayers: LayersRecord;
    let currentState: ReturnType<typeof getCurrentState> | null = null;
    let endsGalleryDrafts = false;
    if (replaceDocument) {
      currentLayers = {};
    } else {
      // A gesture owns its unpublished preview and target layer until it finishes.
      // Creating a blank layer here would flush that preview mid-stroke and change
      // the active target beneath the owner.
      if (isDocumentGestureOpen()) return;

      const current = getCurrentState();
      currentState = current;
      if (!isStoreMounted() || current.documentId !== documentId || current.documentRevision !== documentRevision) {
        return;
      }

      if (renderSnapshotIsCurrent(current)) {
        // A Filter Gallery draft is not an edit to flush: only its Apply commits it (PEWORK-261), and the flush leaves it out.
        const committed = commitDirtyTool(false, undefined, { baseLayers: current.layers });
        if (committed === null) return;
        currentLayers = committed;
        endsGalleryDrafts = true;
      } else {
        // A stale render can safely append only when there is no staged tool state
        // for its full layer map to publish. Rebase the new layer on the live map.
        if (hasPendingDirtyToolState()) return;
        currentLayers = current.layers;
      }
    }

    const source: BlankLayerSource = { kind: 'blank', ...params };
    let layerInsertionAnchor = replaceDocument ? undefined : insertAfterLayerId;
    if (layerInsertionAnchor && !currentLayers[layerInsertionAnchor]) {
      const liveActiveLayerId = currentState?.activeLayerId;
      layerInsertionAnchor = liveActiveLayerId && currentLayers[liveActiveLayerId] ? liveActiveLayerId : undefined;
    }
    const newLayer = createLayerSource({
      layers: currentLayers,
      source,
      insertAfterLayerId: layerInsertionAnchor,
      issuedNames: replaceDocument ? [] : namesInHistory(),
    });

    const receipt: WriteReceipt = { accepted: false };
    try {
      _addLayer(
        newLayer,
        {
          layerId: newLayer.id,
          layerName: newLayer.name,
          actionName: NEW_LAYER_ACTION,
          layerSource: source,
          ...(layerInsertionAnchor !== undefined ? { insertAfterLayerId: layerInsertionAnchor } : {}),
        },
        replaceDocument
          ? {
              size: 'size' in params ? params.size : { width: params.pos.width, height: params.pos.height },
              hasUnsavedChanges: newDocumentOptions.hasUnsavedChanges ?? true,
              fileName: '',
              resolution: newDocumentOptions.resolution,
            }
          : undefined,
        currentLayers,
        undefined,
        receipt
      );
    } finally {
      if (!receipt.accepted && newLayer.tmpCanvas) retireRefusedBlank(newLayer.tmpCanvas);
      // Only a layer that was really added ends the draft: a refused command leaves it for its own Apply (PEWORK-2176).
      if (receipt.accepted && endsGalleryDrafts) discardFilterGalleryDraftsBeforeLayerCommand();
    }
    return receipt.accepted;
  };

  const createLayerFromBitmap = async (
    params: FileImageParams,
    replaceDocument = false,
    isCurrentRequest?: () => boolean,
    // A position that depends on the document (a centred paste) is resolved from the state the layer
    // is published into: the frame can move (a crop) while the raster below is still materialising.
    // Kept out of `params`, which is recorded as the layer's source.
    resolvePos?: (state: ReturnType<typeof getCurrentState>) => Pos,
    // For a replacement only: the user's yes to discarding the document, re-checked at the point of publication.
    approval?: ReplacementApproval,
    // For a replacement only: the file's pixels per inch, which is the document's and not the layer's.
    resolution?: number,
    // Called once the published document references the raster, which the caller must then leave open. This can happen
    // before a later step throws, so a caller that closes a refused raster needs it as well as the result.
    onBitmapAccepted?: () => void,
    // For a replacement that publishes under a decode custody: runs the publication as that custody's owner, so the Store's
    // foreground gate admits it (PEWORK-1749). Absent for every other caller, whose writes the gate may refuse.
    runAsOwner?: <T>(fn: () => T) => T,
    // For an Open's replacement: the receipt of the file, carried by the replacement the Store accepts it from.
    result?: ResultReceipt,
    operationOwner?: HeavyRelease,
    incomingBacking?: AppendCharge
  ) => {
    // A document gesture owns its in-flight preview until its pointer-up/cancel
    // path decides whether to publish it. Do not let an append commit that draft
    // or change activeLayerId underneath the gesture.
    if (!replaceDocument && (isDocumentGestureOpen() || refusesEdits())) return false;
    // PEWORK-581: the store refuses the layer in the workspace shell, so materialize nothing and report nothing added.
    if (isWorkspaceShell()) return false;

    const requestState = getCurrentState();
    const requestDocumentId = requestState.documentId;
    const requestDocumentRevision = requestState.documentRevision;
    // The caller's params may be a live object. Its bitmap is taken here once, and left out of the spread that records the rest of
    // the params as the layer's source, so no later read can answer differently. This local decides what the input is, whom its
    // backing belongs to, what is admitted and what is handed to the raster step, whatever a callback in between does to the params.
    const { bitmap: inputBitmap, ...paramsWithoutBitmap } = params;
    const ownsMaterializedBitmap = typeof (inputBitmap as { close?: unknown }).close !== 'function';
    const renderIsCurrent = !replaceDocument && renderSnapshotIsCurrent(requestState);
    // An input that arrives with the charge of the operation that decoded it (a system Paste) is appended only if that exact charge
    // still confirms exactly this bitmap, for this operation, and has not been spent or released: a close-bearing bitmap is not proof
    // of its own backing. The claim is one-shot, and `incomingCurrent` asks it again at every step that follows a callback.
    // A close-bearing input carried without a charge is the caller's own bitmap and is appended without a claim.
    const incomingProof =
      replaceDocument || ownsMaterializedBitmap || !incomingBacking
        ? null
        : claimAppendBacking(incomingBacking, operationOwner, inputBitmap);
    const incomingCurrent = () =>
      replaceDocument || ownsMaterializedBitmap || !incomingBacking || incomingProof?.() === true;
    if (!incomingCurrent()) return false;

    if (!replaceDocument) {
      // Staged tool state belongs to this render, but cache-only publications may
      // have advanced the live layer records. Admit only the logical snapshot and
      // commit onto the live record so unrelated caches are preserved.
      if (
        !isStoreMounted() ||
        requestState.documentId !== documentId ||
        requestState.documentRevision !== documentRevision ||
        (!renderIsCurrent && hasPendingDirtyToolState())
      ) {
        return false;
      }
    }

    // Independent append gets one real operation, or an explicit same-owner
    // grant from Paste. Never borrow an ambient heavy owner.
    const ownsOperation = !replaceDocument && operationOwner === undefined;
    const appendOwner = replaceDocument ? undefined : (operationOwner ?? pageView().holdHeavy('layer append'));
    if (!replaceDocument && !appendOwner) {
      reportAppendRefusal(
        { code: 'over-memory-budget', message: 'Layer not added: another operation owns the editor.' },
        commandStatusScope(requestState)
      );
      return false;
    }
    const command = appendOwner ? beginHeavyResource(appendOwner) : undefined;
    if (appendOwner && !command) {
      if (ownsOperation) appendOwner();
      reportAppendRefusal(
        { code: 'over-memory-budget', message: 'Layer not added: another operation owns the editor.' },
        commandStatusScope(requestState)
      );
      return false;
    }
    try {
      command?.start();
      // PEWORK-1443: asked before the copy, and before the flush below, which a refusal could not take back.
      const admission =
        !replaceDocument && ownsMaterializedBitmap && appendOwner ? admitAppendCopy(inputBitmap, appendOwner) : null;
      if (admission && !admission.ok) {
        reportAppendRefusal(admission.refusal, commandStatusScope(requestState));
        return false;
      }
      const charge = admission?.charge;

      let bitmap: ImageLayerSource['bitmap'] | undefined;
      let publication: {
        layerId: LayerId;
        history: ReturnType<typeof getCurrentState>['history'];
        statusScope: string;
      } | null = null;
      let transferred = false;
      let privateRelease: (() => void) | undefined;
      // A new layer goes to the document it was asked for, so that one stays on screen until the raster is ready.
      let endWork: (() => void) | undefined;
      // The published raster changes hands: the presentation scope gets it, and its charge with it.
      const handOver = (published: ImageLayerSource['bitmap']) => {
        const release = privateRelease;
        // A replacement leaves the document a reason was about, so it takes none with it.
        try {
          if (publication && !replaceDocument) {
            carryAppendRefusal(publication.statusScope, commandStatusScope(getCurrentState()));
          }
          onBitmapAccepted?.();
        } finally {
          // The layer, source and history aliases name the same raster.
          // Once the Store accepted the exact edit, only its retained document custody may close this raster.
          adoptLayerBitmaps([published], release && { documentId: requestDocumentId, release });
          charge?.transfer();
        }
      };
      try {
        if (!replaceDocument) {
          retireAppendRefusal();
          endWork = beginLayerWork(requestDocumentId);
        }
        // When the render is stale but there is no staged tool work, the dirty
        // commit would be a no-op. Skip that stale closure and let the append below
        // use the live layer record after raster materialization. A staged preview
        // still requires a current render because its writer publishes a full map.
        if (renderIsCurrent) {
          // A Filter Gallery draft is not an edit to flush: only its Apply commits it (PEWORK-261).
          discardFilterGalleryDraftsBeforeLayerCommand();
          if (commitDirtyTool(false, undefined, { baseLayers: requestState.layers }) === null) return false;
        }
        // Dirty-tool cleanup was an external callback boundary. Check immediately before native copy.
        if (pageView().retryUnsettledMemory() || (command && !command.current()) || !incomingCurrent()) return false;
        charge?.start();
        bitmap = await immutableRaster(inputBitmap);
        if (charge) {
          privateRelease = charge.keep(bitmap as ImageBitmap);
          if (!privateRelease) return false;
        }

        // PEWORK-601: an edit made while the raster materialised is asked about. A request that can no longer open is not.
        while (
          approval &&
          !approval.isCurrent() &&
          isStoreMounted() &&
          !isWorkspaceShell() &&
          (!isCurrentRequest || isCurrentRequest())
        ) {
          if (!(await approval.renew())) return false;
        }

        const latestState = getCurrentState();
        const requestIsCurrent =
          latestState.documentId === requestDocumentId && latestState.documentRevision === requestDocumentRevision;
        if (
          !isStoreMounted() ||
          // Parked while the raster was materialized: a replacement has no request identity of its own to catch this.
          isWorkspaceShell() ||
          (isCurrentRequest && !isCurrentRequest()) ||
          (!replaceDocument && (!requestIsCurrent || isDocumentGestureOpen() || !command?.current()))
        ) {
          return false;
        }

        // Rebase concurrent valid appends onto the live layer record.
        const currentLayers = replaceDocument ? {} : latestState.layers;
        const source: ImageLayerSource = {
          kind: 'image',
          ...paramsWithoutBitmap,
          ...(resolvePos ? { pos: resolvePos(latestState) } : {}),
          bitmap,
        };
        const newLayer = createLayerSource({
          layers: currentLayers,
          source,
          issuedNames: replaceDocument ? [] : namesInHistory(),
        });
        publication = {
          layerId: newLayer.id,
          history: latestState.history,
          statusScope: commandStatusScope(latestState),
        };
        const publish = () =>
          _addLayer(
            newLayer,
            { layerId: newLayer.id, layerName: newLayer.name, actionName: NEW_LAYER_ACTION, layerSource: source },
            replaceDocument
              ? {
                  size: params.isBedrock ? params.size : { width: params.pos.width, height: params.pos.height },
                  hasUnsavedChanges: false,
                  fileName: params.name ?? '',
                  resolution,
                  result,
                }
              : undefined,
            currentLayers
          );
        if ((command && !command.current()) || !incomingCurrent()) return false;
        let taken: boolean;
        try {
          taken = runAsOwner ? runAsOwner(publish) : publish();
        } catch (error) {
          // A command that no longer holds the page publishes nothing, which is what a replacement the Store refused did.
          if (!(error instanceof StaleOwnerError)) throw error;
          taken = false;
        }
        // A replacement the store refused published nothing: no raster changes hands, the copy made for it is closed below,
        // and the caller is told it was not opened.
        if (!taken) return false;
        transferred = true;
        handOver(bitmap);
        return true;
      } finally {
        try {
          endWork?.();
        } finally {
          try {
            if (!transferred && bitmap) {
              if (publication && isPublishedImage(publication.layerId, bitmap, publication.history)) {
                // A post-publication failure leaves the new layer and history live.
                handOver(bitmap);
              } else if (privateRelease) {
                privateRelease();
              } else if (ownsMaterializedBitmap && !charge) {
                // Replacement conversion remains the Open owner's private result.
                const rejected = bitmap as ImageBitmap;
                pageView().retire(rejected, () => {
                  rejected.close();
                  return true;
                });
              }
            }
          } finally {
            // Only now that the copy is gone or was never made; a no-op once the charge moved to the published copy.
            charge?.abandon();
          }
        }
      }
    } finally {
      command?.finish();
      if (ownsOperation) appendOwner?.();
    }
  };
  const buildLayerFromTool = (
    sourceArgs: Optional<FullArgs, 'pos'>,
    backingScale = 1,
    currentLayers: LayersRecord = layers
  ) => {
    const { args, pos } = sourceArgs;

    let source: ToolLayerSource;

    if (!pos) {
      if (!('rect' in args) || !args.rect) {
        throw new Error('Missing rect in args');
      }
      const rect = sortRect(args.rect);
      const localPos = sortedRectToPos(rect);
      const newPos = canvasToDocumentPos(localPos, documentFrame);
      const worldRect = {
        x1: rect.x1 + documentFrame.x,
        y1: rect.y1 + documentFrame.y,
        x2: rect.x2 + documentFrame.x,
        y2: rect.y2 + documentFrame.y,
      };
      const newRect = reduceRect(worldRect, newPos);

      source = {
        kind: 'tool',
        ...sourceArgs,
        args: { ...args, rect: newRect },
        pos: newPos,
        backingScale,
      };
    } else {
      // Shape and draw callers derive `pos` from document-space points. The
      // no-pos branch above is the only path that converts canvas geometry;
      // subtracting the frame here would move a cropped layer twice.
      source = {
        kind: 'tool',
        ...sourceArgs,
        args: { ...args },
        pos: { ...pos },
        backingScale,
      } as ToolLayerSource; // clone args anyway
    }

    const newLayer = createLayerSource({ layers: currentLayers, source, backingScale, issuedNames: namesInHistory() });
    return { newLayer, source };
  };

  /**
   * Creates a layer from a tool's draft and answers it only when the Store accepted it. Refused before anything is built while a
   * file is opened or a command that is not `owned` holds the page; refused after the build, the layer is private staging that is
   * given back and the overlay and the draft stay as they were.
   */
  const createLayerFromTool = (
    sourceArgs: Optional<FullArgs, 'pos'>,
    owned?: OwnedSubmit,
    receipt: WriteReceipt = { accepted: false }
  ) => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      deniesOwner(owned) ||
      refusesEdits(owned !== undefined) ||
      isDocumentGestureOpen() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(current)
    ) {
      return null;
    }
    if (!foregroundAdmits()) {
      announceForegroundRefusal();
      return null;
    }
    const currentLayers = current.layers;
    const { newLayer, source } = buildLayerFromTool(sourceArgs, dpr, currentLayers);

    // A refused write may give back its private raster, but a creator can already have shared it through a cache. Once accepted
    // the History owns it, and a fault that comes after (PEWORK-1879) must leave it live.
    const retirePrivateRaster = () => {
      if (newLayer.tmpCanvas && 'width' in newLayer.tmpCanvas) releaseCanvas(newLayer.tmpCanvas);
    };
    let accepted: boolean;
    try {
      // `_addLayer` publishes the layer and requests its presentation cache.
      accepted = _addLayer(
        newLayer,
        {
          layerId: newLayer.id,
          layerName: newLayer.name,
          actionName: NEW_LAYER_ACTION,
          layerSource: source,
        },
        undefined,
        currentLayers,
        owned,
        receipt
      );
    } catch (error) {
      if (!receipt.accepted) retirePrivateRaster();
      throw error;
    }
    if (!accepted) {
      retirePrivateRaster();
      return null;
    }

    clearOverlay();
    return newLayer;
  };

  const buildReplacementLayerSource = (
    id: LayerId,
    source: EditableToolLayerSource,
    currentLayers: LayersRecord = layers
  ): Layer | null => {
    const layer = currentLayers[id];
    if (!layer || source.kind !== 'tool') return null;
    if (isLayerLocked(layer)) return null;
    const nextSource = { ...source, args: { ...source.args }, pos: { ...source.pos } };
    const currentArgs = layer.source?.kind === 'tool' ? layer.source.args : null;
    const nextArgs = nextSource.args as ToolArgs & { editingLayerId?: unknown };
    if (
      currentArgs &&
      JSON.stringify({ ...currentArgs, editingLayerId: undefined }) ===
        JSON.stringify({ ...nextArgs, editingLayerId: undefined }) &&
      layer.pos.x === nextSource.pos.x &&
      layer.pos.y === nextSource.pos.y
    ) {
      return layer;
    }
    // Render the replacement before returning it so export uses the same source and raster.
    let rebuilt: Layer;
    try {
      rebuilt = createLayerSource({ layerId: id, layers: currentLayers, source: nextSource });
    } catch (error) {
      console.error('Unable to render a replacement layer source', error);
      return null;
    }
    return {
      ...layer,
      source: rebuilt.source,
      pos: { ...rebuilt.pos },
      bitmap: rebuilt.bitmap,
      tmpCanvas: rebuilt.tmpCanvas,
      presentationBounds: null,
      // A new source is a new raster: no earlier growth applies to it (PEWORK-2027).
      grownFrame: undefined,
    };
  };

  /** Replaces a layer's tool source and answers it only when the Store accepted it; refused, the preview and the layer stay as they were. */
  const replaceLayerSource = (
    id: LayerId,
    source: EditableToolLayerSource,
    owned?: OwnedSubmit,
    receipt?: WriteReceipt
  ): Layer | null => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      deniesOwner(owned) ||
      refusesEdits(owned !== undefined) ||
      isDocumentGestureOpen() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(current)
    ) {
      return null;
    }
    if (!foregroundAdmits()) {
      announceForegroundRefusal();
      return null;
    }
    const currentLayers = current.layers;
    const layer = currentLayers[id];
    const nextLayer = buildReplacementLayerSource(id, source, currentLayers);
    if (!layer || !nextLayer) return null;
    if (nextLayer === layer) {
      delete previewLayersRef.current[id];
      drawAllLayers();
      return layer;
    }

    const item = {
      layerId: id,
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      args: { source: nextLayer.source },
    } as const;
    // A refused replacement gives back only private backing. A creator's cached backing may already be shared with another layer;
    // it must stay live even if the write is refused or throws before acceptance.
    const refuse = () => {
      if (nextLayer.tmpCanvas && nextLayer.tmpCanvas !== layer.tmpCanvas && 'width' in nextLayer.tmpCanvas)
        releaseCanvas(nextLayer.tmpCanvas);
      return null;
    };
    let planned: ReturnType<typeof planHistoryAppend> | undefined;
    try {
      planned = planHistoryAppend({
        item,
        timeline: {
          entries: current.history,
          cursor: current.historyIndex,
          branchRevision: current.branchRevision ?? 0,
        },
        currentFrame: current.documentFrame ?? documentFrameFromSize(current.totalSize),
        currentLayer: layer,
      });
    } catch (error) {
      console.error('Unable to plan durable history for a layer source edit', error);
    }
    let historyItem: ReturnType<typeof createHistoryItem>;
    try {
      historyItem = planned?.entry ?? createHistoryItem(item);
    } catch (error) {
      refuse();
      throw error;
    }
    const action = {
      type: 'COMMIT_DOCUMENT_EDIT' as const,
      payload: {
        updates: { layers: { ...current.layers, [id]: nextLayer } },
        historyItem,
        durableEntry: planned?.durableEntry,
        ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
      },
    };
    let permitted: boolean;
    try {
      permitted = !owned || submitOwnWrite(owned, action);
    } catch (error) {
      refuse();
      throw error;
    }
    if (!permitted) return refuse();
    let thrown: { error: unknown } | undefined;
    try {
      dispatch(action);
    } catch (error) {
      thrown = { error };
    }
    const accepted = wasDocumentEditAccepted(action);
    if (receipt) receipt.accepted = accepted;
    if (!accepted) {
      refuse();
      if (thrown) throw thrown.error;
      return null;
    }
    // The preview that this replacement consumed goes only now that it is accepted, and also when something after the Store's
    // acceptance threw: left behind, a later flush would write it a second time.
    delete previewLayersRef.current[id];
    if (thrown) throw thrown.error;
    return nextLayer;
  };

  /** A commit ends its gesture whatever it answers, so the gesture's composite goes with it. */
  const updateLayerByTool = async (params: LayerEditParams): Promise<boolean> => {
    try {
      return commitLayerByTool(params);
    } finally {
      releaseDocumentSample();
    }
  };

  const commitLayerByTool = ({
    id = activeLayerId,
    toolArgs: inputToolArgs,
    expectedPreview,
    documentReadback,
  }: LayerEditParams): boolean => {
    // Before `refuse`, which would drop the preview.
    if (refusesEdits()) return false;
    let ownsStagedPreview = false;
    let ownRecord: LayerPreviewRecord | undefined;
    const refuse = () => {
      const current = getCurrentState();
      const record = id ? previewLayersRef.current[id] : undefined;
      // A writer the store has moved past may drop its leftovers, but not a preview staged from a
      // later snapshot than its own: that one belongs to a newer edit.
      const replaced =
        record !== undefined &&
        (previewStagedFrom.get(record) ?? 0) > renderedFrom &&
        !renderSnapshotIsCurrent(current);
      if (
        !expectedPreview &&
        id &&
        current.documentId === documentId &&
        current.documentRevision === documentRevision &&
        (ownsStagedPreview ? record === undefined || record === ownRecord : record !== undefined && !replaced)
      ) {
        cancelLayerPreview(id);
      }
      return false;
    };
    // This writer publishes a complete layer record and appends against the
    // render's history snapshot. If dispatch has already advanced the document
    // before React renders that update, refusing is safer than overwriting the
    // newer layer map or appending to an obsolete cursor.
    const initialState = getCurrentState();
    if (!isStoreMounted() || !renderSnapshotIsCurrent(initialState)) return refuse();

    const toolArgs = normalizeToolArgs(inputToolArgs);
    const toolArgsToolName = toolArgs.toolName;
    const processor = findToolProcessor(toolArgsToolName);
    // Statically enforced, not by convention: a tool with no processor (`PIXEL_FREE_TOOLS`) has no
    // pixel operation, so it is not reachable through this path at all.
    if (!processor) return refuse();
    if (!id || !layers[id]) return refuse();
    // Before `tempUpdateLayer`, not only inside it: this is the function that appends the
    // `TOOL_ACTION` history entry, so a locked layer refused only at the pixel write would still
    // get a history state with no pixel change behind it. Undo would then restore nothing, look
    // broken, and leave the user with a state they cannot reason about.
    if (isLayerLocked(layers[id])) return refuse();
    if (processor.commit === 'document-operation') return refuse();
    // The entry moves pixels and outline together, so it needs the outline it names.
    const selectionMove = readSelectionMove(toolArgs);
    if (selectionMove && !initialState.selections.some((selection) => selection.id === selectionMove.selectionId))
      return refuse();

    // Same reason as the lock above, and checked here for the same reason: `updateLayerByTool` is
    // the function that appends the `TOOL_ACTION` history entry, so a tool refused only at the
    // pixel write would still get a history state with no pixel change behind it.
    const refusal = canvasFilterRefusal(toolArgsToolName, toolArgs);
    if (refusal) {
      console.error(refusal);
      return refuse();
    }

    if (expectedPreview) {
      const currentLayer = initialState.layers[id];
      const record = expectedPreview.record;
      const currentPreview = previewLayersRef.current[id];
      const raster = record.layer.tmpCanvas;
      if (
        expectedPreview.layerId !== id ||
        initialState.activeLayerId !== id ||
        initialState.documentId !== expectedPreview.documentId ||
        initialState.documentRevision !== expectedPreview.documentRevision ||
        (initialState.branchRevision ?? 0) !== expectedPreview.branchRevision ||
        initialState.historyIndex !== expectedPreview.historyIndex ||
        currentPreview !== record ||
        record.toolArgs?.toolName !== 'filter' ||
        !isEqual(record.toolArgs, toolArgs) ||
        !record.baseLayer ||
        !currentLayer ||
        !sameLayerMaterializationInputs(record.baseLayer, currentLayer) ||
        !raster ||
        raster.width <= 0 ||
        raster.height <= 0
      ) {
        // A strict cache commit never falls back to the current layer and never clears the slot
        // when its ownership token has gone stale. The caller may safely retry only through a
        // separately authorized recompute after it revalidates the draft.
        return false;
      }
    }

    // Whole-document merging is not a transparent step inside a tool, and there is
    // no processor flag that asks for one: `mergeAllLayers` below is reached by the
    // user pressing `Merge all` in `ToolbarsRight/Move/Reposition.tsx` or
    // `ToolbarsRight/Colors/Color.tsx`, and a tool that genuinely needs the
    // flattened raster calls it explicitly. What was removed here was a branch that
    // only two tests could reach, by mutating the `toolProcessors` record at
    // runtime — a branch nothing verified.

    // A strict Filter Gallery commit publishes the record already in the owned preview slot.
    // Ordinary tool commits still stage their raster through `tempUpdateLayer` as before.
    if (!expectedPreview) {
      // The committed pixels are always rendered from the source, never from kept preview state.
      releasePreviewScratch();
      if (!tempUpdateLayer({ id, toolArgs, documentReadback }, 'commit')) return refuse();
      ownsStagedPreview = true;
      ownRecord = previewLayersRef.current[id];
    }
    // should pick that dirty later and do all hardening. `id` is the ownership scope: this
    // function records ONE `TOOL_ACTION` entry, for ONE layer, so no other layer's pixels may
    // ride out in the record it is about to publish.
    //
    // Nothing between preview creation and dispatch awaits, so no event can interleave inside this
    // window. The synchronous store may still contain a presentation-only publication from a prior
    // event; `renderSnapshotIsCurrent` admits that case, and the owned commit is rebased onto the
    // latest layer record below so caches on unrelated layers are preserved.
    // Read before the flush consumes the preview.
    const rasterFrame = previewLayersRef.current[id]?.rasterFrame;
    let consumeStaged: (() => void) | undefined;
    const committedLayers = commitDirtyTool(true, id, {
      baseLayers: initialState.layers,
      takeStaged: (consume, published) => {
        if (published.has(id)) consumeStaged = consume;
      },
    });
    // A map alone proves nothing: a preview that was left out (stale inputs, refused filter) has no pixels in it, and a
    // History row written for it would record an edit that did not happen.
    if (committedLayers === null || !consumeStaged) return refuse();
    const latestState = getCurrentState();
    if (
      !isStoreMounted() ||
      latestState.documentId !== documentId ||
      latestState.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(latestState)
    ) {
      return refuse();
    }
    const committedLayer = committedLayers[id];
    const latestLayer = latestState.layers[id];
    if (!committedLayer || !latestLayer) return refuse();
    // Retained geometry/layer operations invalidate presentation bounds but keep
    // the source raster. If the render closure carried an older promoted bitmap,
    // keep the current cache while publishing the new logical operation. A Blur
    // brush stroke is a raster commit and keeps none of that, whatever the registry says.
    const commit = commitKindForArgs(processor, toolArgs);
    const keepsSourceRaster =
      commit === 'layer-operation' || commit === 'geometry' || (isTransformArgs(toolArgs) && toolArgs.trapezoid === 0);
    const committedLayerWithCurrentCache = keepsSourceRaster
      ? { ...committedLayer, bitmap: latestLayer.bitmap }
      : committedLayer;
    // Merge the owned edit onto the live record so unrelated presentation-cache
    // publications that landed during this synchronous window are preserved.
    const outgoingLayers = { ...latestState.layers, [id]: committedLayerWithCurrentCache };
    const committedArgs = normalizeCommittedToolArgs(committedLayerWithCurrentCache, toolArgs, latestLayer);
    if (!committedArgs) return refuse();
    const item = {
      layerId: id,
      actionName: TOOL_ACTION,
      args: committedArgs,
      ...(rasterFrame ? { rasterFrame } : {}),
    } as const;
    let planned: ReturnType<typeof planHistoryAppend> | undefined;
    try {
      planned = planHistoryAppend({
        item,
        timeline: {
          entries: latestState.history,
          cursor: latestState.historyIndex,
          branchRevision: latestState.branchRevision ?? 0,
        },
        currentFrame: latestState.documentFrame ?? documentFrameFromSize(latestState.totalSize),
        // The closure's layer can be stale after a pointer move. The committed
        // record is the one the store is about to publish and the one affine
        // validation must grade.
        currentLayer: committedLayerWithCurrentCache,
      });
    } catch (error) {
      console.error('Unable to plan durable history for a tool commit', error);
    }
    // Recheck the live record at the publication boundary. This protects the layer set independently
    // of the render closure used to stage the tool preview.
    if (!latestState.layers[id]) return refuse();
    const action = {
      type: 'COMMIT_DOCUMENT_EDIT' as const,
      payload: {
        updates: {
          layers: outgoingLayers,
          ...(selectionMove ? { selections: selectionsAfterToolArgs(latestState.selections, toolArgs) } : {}),
        },
        historyItem: planned?.entry ?? createHistoryItem(item),
        durableEntry: planned?.durableEntry,
        ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
      },
    };
    try {
      dispatch(action);
    } catch (error) {
      if (!wasDocumentEditAccepted(action)) {
        refuse();
        throw error;
      }
      reportAfterAccept('A tool commit', error);
    }
    // The Store can turn a write down without throwing, so only its receipt is acceptance (PEWORK-1255).
    // Only an accepted write takes the preview and promotes its canvas (PEWORK-2176).
    if (!wasDocumentEditAccepted(action)) return refuse();
    consumeStaged();
    return true;
  };

  /**
   * Commit one keyboard Move nudge against the synchronous store state. Arrow
   * repeats can arrive before React publishes the previous dispatch, so this
   * path rebases only a sequence of its own nudges while keeping tool gestures
   * and arbitrary stale layer writes behind the normal snapshot guard.
   */
  const nudgeLayerByKeyboard = ({
    id,
    deltaX,
    deltaY,
    distance,
  }: {
    id: LayerId;
    deltaX: number;
    deltaY: number;
    distance: number;
  }): boolean => {
    const reject = () => {
      keyboardNudgeContinuationRef.current = null;
      return false;
    };
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      refusesEdits() ||
      isDocumentGestureOpen() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      !current.hasImage ||
      current.toolName !== 'reposition' ||
      current.activeLayerId !== id ||
      current.totalSize.width !== totalSize.width ||
      current.totalSize.height !== totalSize.height ||
      !documentFrameEquals(current.documentFrame ?? documentFrameFromSize(current.totalSize), documentFrame) ||
      getActiveSelection(current.selections, current.activeSelectionId) !== null ||
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY) ||
      !Number.isFinite(distance) ||
      distance <= 0
    ) {
      return reject();
    }

    const layer = current.layers[id];
    if (!layer || layer.isBedrock || isLayerLocked(layer)) return reject();

    const preview = previewLayersRef.current[id];
    if (preview) {
      const previewArgs = preview.toolArgs;
      const isNoOpMovePreview =
        previewArgs?.toolName === 'reposition' &&
        'move' in previewArgs &&
        !!previewArgs.move &&
        previewArgs.move.x === layer.pos.x &&
        previewArgs.move.y === layer.pos.y &&
        !('resize' in previewArgs && previewArgs.resize) &&
        preview.layer.pos.x === layer.pos.x &&
        preview.layer.pos.y === layer.pos.y &&
        preview.layer.pos.width === layer.pos.width &&
        preview.layer.pos.height === layer.pos.height &&
        sameLayerExceptPresentation(layer, preview.layer);
      if (!isNoOpMovePreview) return reject();
      // Move's final repaint can stage an identity geometry preview after its
      // no-displacement release. It owns no edit and must not block a later key
      // nudge or be flushed as a history row.
      delete previewLayersRef.current[id];
    }

    const currentBranchRevision = current.branchRevision ?? 0;
    const timelineMatchesRender =
      sameHistoryEntries(current.history, history) &&
      current.historyIndex === historyIndex &&
      currentBranchRevision === branchRevision;
    let sequence: KeyboardNudgeContinuation;
    if (timelineMatchesRender) {
      if (!layersDifferOnlyByPresentation(layers, current.layers)) return reject();
      sequence = {
        documentId,
        documentRevision,
        layerId: id,
        renderHistory: history,
        renderHistoryIndex: historyIndex,
        renderBranchRevision: branchRevision,
        expectedHistory: current.history,
        expectedHistoryIndex: current.historyIndex,
        expectedBranchRevision: currentBranchRevision,
        expectedLayers: current.layers,
      };
    } else {
      const continuation = keyboardNudgeContinuationRef.current;
      if (
        !continuation ||
        continuation.documentId !== documentId ||
        continuation.documentRevision !== documentRevision ||
        continuation.layerId !== id ||
        continuation.renderHistory !== history ||
        continuation.renderHistoryIndex !== historyIndex ||
        continuation.renderBranchRevision !== branchRevision ||
        !sameHistoryEntries(continuation.expectedHistory, current.history) ||
        continuation.expectedHistoryIndex !== current.historyIndex ||
        continuation.expectedBranchRevision !== currentBranchRevision ||
        !layersDifferOnlyByPresentation(continuation.expectedLayers, current.layers)
      ) {
        return reject();
      }
      sequence = continuation;
    }

    const x = layer.pos.x + deltaX * distance;
    const y = layer.pos.y + deltaY * distance;
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === layer.pos.x && y === layer.pos.y)) return reject();
    const nextLayer: Layer = {
      ...layer,
      pos: { ...layer.pos, x, y },
      // A baked raster and its bounds are one presentation cache. Translate both
      // together so retained operations stay skipped for that cache; an
      // unpromoted raster without baked bounds remains available for rendering.
      presentationBounds: layer.presentationBounds
        ? {
            ...layer.presentationBounds,
            x: layer.presentationBounds.x + deltaX * distance,
            y: layer.presentationBounds.y + deltaY * distance,
          }
        : null,
    };
    const item = {
      layerId: id,
      actionName: TOOL_ACTION,
      args: { toolName: 'reposition', move: { x, y } },
    } as const;

    let planned: ReturnType<typeof planHistoryAppend> | undefined;
    try {
      planned = planHistoryAppend({
        item,
        timeline: {
          entries: current.history,
          cursor: current.historyIndex,
          branchRevision: currentBranchRevision,
        },
        currentFrame: current.documentFrame ?? documentFrameFromSize(current.totalSize),
        currentLayer: nextLayer,
      });
    } catch (error) {
      console.error('Unable to plan durable history for a keyboard layer nudge', error);
    }

    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { layers: { ...current.layers, [id]: nextLayer } },
        historyItem: planned?.entry ?? createHistoryItem(item),
        durableEntry: planned?.durableEntry,
        ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
      },
    });

    const committed = getCurrentState();
    keyboardNudgeContinuationRef.current = {
      ...sequence,
      expectedHistory: committed.history,
      expectedHistoryIndex: committed.historyIndex,
      expectedBranchRevision: committed.branchRevision ?? 0,
      expectedLayers: committed.layers,
    };
    return true;
  };

  /**
   * A Text draft's write, judged by the Store's receipt for the exact action it dispatched and not by whether the write returned
   * (PEMSG-11350). A fault before the receipt is the caller's error: nothing was written, the draft stays and the writer gave back
   * its raster. A fault after it (a listener, the presentation request, the overlay) is said and the write stands: answering
   * 'stood' lets the flush spend the draft once, so the next flush cannot write it a second time.
   */
  const writeTextDraft = (write: (receipt: WriteReceipt) => Layer | null): Layer | 'stood' | null => {
    const receipt: WriteReceipt = { accepted: false };
    try {
      return write(receipt);
    } catch (error) {
      if (!receipt.accepted) throw error;
      reportAfterAccept('The Text write', error);
      return 'stood';
    }
  };

  /** The overlay of an accepted draft: a fault here cannot undo the write, and must not keep the flush from finishing. */
  const clearOverlayAfterAccept = () => {
    try {
      clearOverlay();
    } catch (error) {
      reportAfterAccept('Clearing the overlay', error);
    }
  };

  // honestly, the only dirty tool that needs saving is text and maybe crop
  /**
   * `ownedLayerId` is the ownership scope, and `undefined` is "every preview the map holds".
   * It is `LayerId | undefined` and not `LayerId | null | undefined` so an absent scope has ONE
   * spelling: the type can no longer be read as "null means unscoped", which would be a second
   * way to say the same thing that a call site could use by accident. The one scoped caller
   * narrows its id to `LayerId` before it gets here (`updateLayerByTool` returns above unless
   * `id` is truthy), so nothing has to pass `null`.
   *
   * The tool switch, the merge, the new-document and the export paths own no single layer and
   * must land all of them, which is what an unscoped call means. A caller committing ONE layer's
   * edit — only `updateLayerByTool` does, and it appends exactly one `TOOL_ACTION` entry for
   * exactly one layer — names that layer instead. Folding the rest of the preview map into the
   * record it publishes would put another layer's draft pixels into committed state that no
   * history entry reproduces, and clearing that preview would make them unrecoverable: a later
   * navigation clears the drafts and rebuilds every layer from the timeline, which names no
   * change to the layer whose pixels were published. So a scoped call leaves every preview and
   * every dirty cache it does not own exactly where it found them.
   */
  const commitDirtyTool = (
    deferDispatch = false,
    ownedLayerId?: LayerId,
    {
      preservePreviewState = false,
      baseLayers: requestedBaseLayers = layers,
      owned,
      takeStaged,
    }: {
      preservePreviewState?: boolean;
      baseLayers?: LayersRecord;
      owned?: OwnedSubmit;
      /** A deferred caller receives the layers whose previews are in the result, and what its accepted write takes. */
      takeStaged?: (consume: () => void, published: ReadonlySet<LayerId>) => void;
    } = {}
  ): LayersRecord | null => {
    const requestState = getCurrentState();
    const requestIsCurrentDocument =
      requestState.documentId === documentId && requestState.documentRevision === documentRevision;
    // A command's own flush is the Text draft and nothing else: any other tool's commit goes through no permit.
    if (owned && (toolName !== 'text' || ownedLayerId !== undefined)) return null;
    // Before any of the branches below, which close a Text draft with no Store write to refuse. The dry run that keeps previews is
    // never Text's; a Text draft asked that way is refused like any other flush while a command holds the page.
    if (deniesOwner(owned)) return null;
    if (
      !isStoreMounted() ||
      !requestIsCurrentDocument ||
      ((!preservePreviewState || toolName === 'text') && refusesEdits(owned !== undefined))
    )
      return null;
    const baseLayers = requestIsCurrentDocument ? requestState.layers : requestedBaseLayers;
    // can be run safely if no dirty layer

    // special case
    // A scoped commit of another tool's preview (Invert runs without becoming the current tool) is
    // not a text commit, and taking this branch would return before that preview is consumed.
    const ownedToolName = ownedLayerId ? previewLayersRef.current[ownedLayerId]?.toolArgs?.toolName : undefined;
    const isForeignScopedCommit = ownedToolName !== undefined && ownedToolName !== 'text';
    if (toolName === 'text' && !isForeignScopedCommit /* || toolName === 'crop'*/) {
      const committedArgs = currentArgsForCommitRef.current;
      const args = (
        transientToolPreviewRef.current && isTextToolArgs(committedArgs) ? committedArgs : currentArgsRef.current
      ) as TextToolArgs & ToolArgs;
      // Successful sources capture angle before their clear path. Angle is per-layer geometry;
      // character formatting remains reusable for the next text draft.
      // An empty existing edit is a source replacement, not a new empty layer. Keep its original
      // geometry and position so deleting all characters does not shrink the raster origin.
      if (!args.text && args.rect && args.editingLayerId) {
        const activeLayer = baseLayers[args.editingLayerId];
        const activeTextArgs =
          activeLayer?.source?.kind === 'tool' && isTextToolArgs(activeLayer.source.args)
            ? activeLayer.source.args
            : null;
        const originalRect = activeTextArgs?.rect;
        const originalPos = activeLayer?.pos;
        if (!activeLayer || !activeTextArgs || !originalPos || !isValidTextLayerGeometry(originalRect, originalPos)) {
          return null;
        }

        const replacementArgs = { ...args, text: '', rect: originalRect, placeholderUntouched: false };
        delete replacementArgs.editingLayerId;
        const replaced = writeTextDraft((receipt) =>
          replaceLayerSource(
            activeLayer.id,
            {
              kind: 'tool',
              args: replacementArgs,
              pos: { ...originalPos },
            },
            owned,
            receipt
          )
        );
        if (!replaced) return null;

        const { editingLayerId, ...persistedArgs } = args;
        void editingLayerId;
        const cleared = clearTextDraftArgs(persistedArgs);
        if (setToolArgs) setToolArgs(cleared);
        else setFallbackToolArgs(cleared);
        clearOverlayAfterAccept();
        return replaced === 'stood' ? getCurrentState().layers : { ...baseLayers, [activeLayer.id]: replaced };
      }

      // An emptied new draft has no source to replace. Close it on implicit commit rather than
      // leaving an editor open that cannot create a valid raster.
      if (!args.text && args.rect) {
        const { editingLayerId, ...persistedArgs } = args;
        void editingLayerId;
        const closed = clearTextDraftArgs(persistedArgs);
        clearSmallCapsTextDraftPreview(args.editingLayerId);
        if (args.editingLayerId) cancelLayerPreview(args.editingLayerId);
        if (setToolArgs) setToolArgs(closed);
        else setFallbackToolArgs(closed);
        clearOverlay();
        return baseLayers;
      }
      if (!args.text || !args.rect) return baseLayers;
      // An UNTOUCHED placeholder is discarded, not committed. This is the implicit path — a tool
      // switch, or a click elsewhere on the canvas — and a box the user never typed into is not a
      // layer: clicking with the Type tool and then clicking away in Photoshop leaves the document
      // unchanged, and the placeholder is a preview of the font rather than content. The explicit
      // Commit button deliberately still commits it, because there the user has said "take this".
      // The flag is the whole of the test: a string comparison would discard real content that
      // happens to be those words, which is the defect the flag replaced.
      if (args.placeholderUntouched === true) {
        const { editingLayerId, ...persistedArgs } = args;
        void editingLayerId;
        const discarded = clearTextDraftArgs(persistedArgs);
        clearSmallCapsTextDraftPreview(args.editingLayerId);
        if (args.editingLayerId) cancelLayerPreview(args.editingLayerId);
        if (setToolArgs) setToolArgs(discarded);
        else setFallbackToolArgs(discarded);
        clearOverlay();
        return baseLayers;
      }

      const requestedLayerId = (args as TextToolArgs).editingLayerId;
      const activeLayer = requestedLayerId
        ? baseLayers[requestedLayerId]
        : activeLayerId
          ? baseLayers[activeLayerId]
          : undefined;
      if (
        requestedLayerId &&
        (!activeLayer || activeLayer.source?.kind !== 'tool' || activeLayer.source.args.toolName !== 'text')
      ) {
        const cleared = clearTextDraftArgs(args);
        delete cleared.editingLayerId;
        cancelLayerPreview(requestedLayerId);
        if (setToolArgs) setToolArgs(cleared);
        else setFallbackToolArgs(cleared);
        clearOverlay();
        return baseLayers;
      }
      if (activeLayer?.source?.kind === 'tool' && activeLayer.source.args.toolName === 'text') {
        const pinned = isTextOriginPinned(requestedLayerId ? activeLayer : undefined);
        const measuredRect = calculateNewRect(args, canvasRef, totalSize, pinned) ?? args.rect;
        const pos = canvasToDocumentPos(sortedRectToPos(sortRect(measuredRect)), documentFrame);
        // A new drag on a different origin creates a new text layer. Selection hydration
        // preserves the active layer's origin, which is the explicit in-place-edit signal.
        if (requestedLayerId || (pos.x === activeLayer.pos.x && pos.y === activeLayer.pos.y)) {
          const replacementArgs = { ...args };
          delete replacementArgs.editingLayerId;
          const source: ToolLayerSource = {
            kind: 'tool',
            // Layer-LOCAL, because that is what the create arm stores and what `createLayerSource`
            // renders from: the creator builds a `pos`-sized canvas and draws at the rect's own
            // coordinates. An unreduced canvas-space rect puts the ink outside that canvas whenever
            // the document frame is not the origin — MEASURED on a crop with `documentFrame.x` at
            // -100, a replace armed rendered an EMPTY layer at the right position. The origin
            // comparison above still uses the un-reduced rect, so the guard is unaffected.
            args: {
              ...replacementArgs,
              rect: canvasRectToLocal(measuredRect, pos, documentFrame),
              placeholderUntouched: false,
            },
            pos,
          };
          const replaced = writeTextDraft((receipt) => replaceLayerSource(activeLayer.id, source, owned, receipt));
          if (!replaced) return null;

          const { editingLayerId, ...persistedArgs } = args;
          void editingLayerId;
          const cleared = clearTextDraftArgs(persistedArgs);
          if (setToolArgs) setToolArgs(cleared);
          else setFallbackToolArgs(cleared);
          clearOverlayAfterAccept();
          return replaced === 'stood' ? getCurrentState().layers : { ...baseLayers, [activeLayer.id]: replaced };
        }
      }
      if (requestedLayerId) return null;

      const { editingLayerId, ...persistedArgs } = args;
      void editingLayerId;
      const layer = writeTextDraft((receipt) =>
        createLayerFromTool({ args: { ...persistedArgs, placeholderUntouched: false } }, owned, receipt)
      );
      if (!layer) return null;
      const cleared = clearTextDraftArgs(persistedArgs);
      if (setToolArgs) {
        setToolArgs(cleared);
      } else {
        setFallbackToolArgs(cleared);
      }
      // The writer clears the overlay itself once it answers a layer; after a fault it did not get that far.
      if (layer === 'stood') {
        clearOverlayAfterAccept();
        return getCurrentState().layers;
      }
      return { ...baseLayers, [layer.id]: layer };
    }

    const committedLayers = { ...baseLayers } as LayersRecord;
    let hasPreviewLayers = false;
    // Keyed by layer id so the record that is actually published is the one that
    // asks for a cache promotion.
    const pendingPresentations = new Map<LayerId, Layer>();

    const pendingToolEdits: Array<{ layerId: LayerId; args: ToolArgs | object; rasterFrame?: RasterFrame }> = [];
    // A Filter Gallery draft is not a pending edit: only its Apply commits it (PEWORK-240). An
    // unscoped flush that did not discard it first (export, the autosave snapshot) leaves the
    // exact record an open gallery's draft installed out of the layers it returns and the history
    // it records, and keeps it previewing in its slot (PEWORK-262). Any other record is flushed.
    const galleryDrafts = ownedLayerId ? null : filterGalleryDraftPreviews();
    // The records this flush publishes, and those that can no longer be published, by identity: a newer one in the
    // same slot, or one that appeared meanwhile, is another edit and is not this flush's to drop.
    const staged: [LayerId, LayerPreviewRecord][] = [];
    const discarded: [LayerId, LayerPreviewRecord][] = [];
    for (const [id, preview] of Object.entries(previewLayersRef.current)) {
      // The ownership scope, ahead of the publication boundary below: a preview the caller does
      // not own is still a draft, and a draft the caller did not stage must not become published
      // state on this caller's history entry.
      if (ownedLayerId && id !== ownedLayerId) continue;
      // So is a selection move still being dragged: its release commits pixels and outline together,
      // and publishing the pixels alone here (Save mid-drag) would leave the outline behind.
      if (galleryDrafts?.has(preview) || (!ownedLayerId && readSelectionMove(preview.toolArgs))) continue;
      // The publication boundary, not a second copy of the preview guard: `commitDirtyTool` is
      // reached from the tool switch, the merge and the new-document paths as well as from
      // `updateLayerByTool`, so this is where a preview that no longer renders stops becoming a
      // published layer and a history state.
      const previewToolName = (preview.toolArgs as ToolArgs | undefined)?.toolName;
      const previewRefusal = previewToolName ? canvasFilterRefusal(previewToolName, preview.toolArgs) : null;
      if (previewRefusal) {
        console.error(previewRefusal);
        discarded.push([id, preview]);
        continue;
      }
      const liveLayer = baseLayers[id];
      if (!liveLayer) {
        discarded.push([id, preview]);
        continue;
      }
      if (
        preview.toolArgs &&
        (!preview.baseLayer ||
          !sameLayerMaterializationInputs(preview.baseLayer, liveLayer) ||
          isLayerLocked(liveLayer))
      ) {
        console.error('Unable to commit a tool preview after its layer inputs or lock state changed');
        discarded.push([id, preview]);
        continue;
      }
      const previewToolArgs = preview.toolArgs as ToolArgs | undefined;
      const previewProcessor = previewToolName ? findToolProcessor(previewToolName) : null;
      const previewCommit = previewProcessor ? commitKindForArgs(previewProcessor, previewToolArgs) : null;
      const retainsSourceRaster =
        previewCommit === 'layer-operation' ||
        previewCommit === 'geometry' ||
        (previewToolArgs !== undefined && isTransformArgs(previewToolArgs) && previewToolArgs.trapezoid === 0);
      const layer = {
        ...preview.layer,
        // A preview owns pixels and geometry, while the store owns the latest
        // independent layer properties. Rebase those properties so a same-turn
        // hide, rename, opacity, blend, or reorder cannot be undone by flushing
        // a callback retained from the preview's render.
        name: liveLayer.name,
        isBedrock: liveLayer.isBedrock,
        visible: liveLayer.visible,
        opacity: liveLayer.opacity,
        ...(Object.hasOwn(liveLayer, 'fillOpacity') ? { fillOpacity: liveLayer.fillOpacity } : {}),
        locked: liveLayer.locked,
        blendMode: liveLayer.blendMode,
        order: liveLayer.order,
        ...(retainsSourceRaster && baseLayers[id] ? { bitmap: baseLayers[id].bitmap } : {}),
        pos: { ...preview.layer.pos },
        operations: [...preview.layer.operations],
      };
      committedLayers[id] = layer;
      staged.push([id, preview]);
      hasPreviewLayers = true;
      if (preview.toolArgs) {
        const committedArgs = normalizeCommittedToolArgs(layer, preview.toolArgs, liveLayer);
        if (committedArgs)
          pendingToolEdits.push({ layerId: id, args: committedArgs, rasterFrame: preview.rasterFrame });
      }
      if (layer.tmpCanvas) pendingPresentations.set(id, layer);
    }
    const dropExact = (records: readonly [LayerId, LayerPreviewRecord][]) => {
      for (const [id, record] of records) {
        if (previewLayersRef.current[id] === record) delete previewLayersRef.current[id];
      }
    };
    // Autosave snapshots preserve previews because they return layers without publishing history.
    // What is published stays in its slot until the write is accepted; what cannot be (stale, locked, unrenderable) goes now.
    if (!preservePreviewState) dropExact(discarded);

    // Find every remaining dirty layer and save detached copies. A document-scoped
    // commit can carry more than one staged cache; stopping at the first one leaves
    // later layers dirty and makes their promotion depend on an unrelated layer order.
    for (const layer of Object.values(committedLayers)) {
      if (ownedLayerId && layer.id !== ownedLayerId) continue;
      if (layer.tmpCanvas) {
        const detachedLayer = { ...layer, pos: { ...layer.pos } };
        pendingPresentations.set(detachedLayer.id, detachedLayer);
        committedLayers[layer.id] = detachedLayer;
        hasPreviewLayers = true;
      }
    }

    // Run only once the write is accepted, so a promotion that cannot be asked for is reported, not thrown.
    const consume = () => {
      dropExact(staged);
      try {
        requestPresentations(pendingPresentations.values());
      } catch (error) {
        reportAfterAccept('A layer presentation', error);
      }
    };
    // One logical edit is taken only by its accepted write (PEWORK-2176). Several rows, and a cache with no logical
    // change, are taken as they are published: all-or-none publication of several rows is PEWORK-318's.
    const oneEdit = !deferDispatch && pendingToolEdits.length === 1;
    const takenNow = !preservePreviewState && !deferDispatch && !oneEdit;
    if (takenNow) dropExact(staged);

    if (hasPreviewLayers && !deferDispatch) {
      if (!pendingToolEdits.length) {
        // No logical change to record: publish the already-known layer records so
        // their promoted cache can land through the presentation boundary.
        publishRuntimePresentation(committedLayers);
      } else {
        for (const [index, pendingEdit] of pendingToolEdits.entries()) {
          const item = {
            layerId: pendingEdit.layerId,
            actionName: TOOL_ACTION,
            args: pendingEdit.args,
            ...(pendingEdit.rasterFrame ? { rasterFrame: pendingEdit.rasterFrame } : {}),
          } as const;
          let planned: ReturnType<typeof planHistoryAppend> | undefined;
          try {
            // A prior preview in this same flush may already have dispatched an
            // append. Always plan against the store's synchronous live timeline
            // so redo truncation, cursor, revision, and frame are exact.
            const appendState = getCurrentState();
            if (
              !isStoreMounted() ||
              appendState.documentId !== documentId ||
              appendState.documentRevision !== documentRevision
            ) {
              return null;
            }
            planned = planHistoryAppend({
              item,
              timeline: {
                entries: appendState.history,
                cursor: appendState.historyIndex,
                branchRevision: appendState.branchRevision ?? 0,
              },
              currentFrame: appendState.documentFrame ?? documentFrameFromSize(appendState.totalSize),
              currentLayer: committedLayers[pendingEdit.layerId],
            });
          } catch (error) {
            console.error('Unable to plan durable history for a tool commit', error);
          }
          const action = {
            type: 'COMMIT_DOCUMENT_EDIT' as const,
            payload: {
              ...(index === 0 ? { updates: { layers: committedLayers } } : {}),
              historyItem: planned?.entry ?? createHistoryItem(item),
              durableEntry: planned?.durableEntry,
              ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
            },
          };
          try {
            dispatch(action);
          } catch (error) {
            // Thrown before the Store took it: the caller hears it, and a single draft stays staged.
            if (!oneEdit || !wasDocumentEditAccepted(action)) throw error;
            reportAfterAccept('A tool commit', error);
          }
          if (!oneEdit) continue;
          // The Store can turn a write down without throwing, so only its receipt is acceptance (PEWORK-1255). Refused,
          // the draft stays staged for a later flush, and no command goes on as if it had been published.
          if (!wasDocumentEditAccepted(action)) return null;
          consume();
          return getCurrentState().layers;
        }
      }
    }
    // Promotion is requested after publication; the store re-checks the canvas identity before a promotion can reach a
    // layer. A deferred caller asks for both once its own write is accepted.
    if (takenNow) requestPresentations(pendingPresentations.values());
    else if (deferDispatch && !preservePreviewState) takeStaged?.(consume, new Set(staged.map(([id]) => id)));
    return committedLayers;
  };

  const getLayersForAutosave = (): LayersRecord | null => {
    if (toolName !== 'text') return commitDirtyTool(true, undefined, { preservePreviewState: true });

    // Serialize the live text editor as a layer snapshot without committing or closing it.
    const committedArgs = currentArgsForCommitRef.current;
    const args =
      transientToolPreviewRef.current && isTextToolArgs(committedArgs) ? committedArgs : currentArgsRef.current;
    if (!isTextToolArgs(args) || !args.rect) return layers;

    if (!args.text && args.editingLayerId) {
      const activeLayer = layers[args.editingLayerId];
      const activeTextArgs =
        activeLayer?.source?.kind === 'tool' && isTextToolArgs(activeLayer.source.args)
          ? activeLayer.source.args
          : null;
      const originalRect = activeTextArgs?.rect;
      const originalPos = activeLayer?.pos;
      if (!activeLayer || !activeTextArgs || !originalPos || !isValidTextLayerGeometry(originalRect, originalPos)) {
        return null;
      }

      const replacementArgs = { ...args, text: '', rect: originalRect, placeholderUntouched: false };
      delete replacementArgs.editingLayerId;
      const replaced = buildReplacementLayerSource(activeLayer.id, {
        kind: 'tool',
        args: replacementArgs,
        pos: { ...originalPos },
      });
      return replaced ? { ...layers, [activeLayer.id]: replaced } : null;
    }

    if (!args.text || args.placeholderUntouched === true) return layers;

    const requestedLayerId = args.editingLayerId;
    const activeLayer = requestedLayerId ? layers[requestedLayerId] : activeLayerId ? layers[activeLayerId] : undefined;
    if (
      requestedLayerId &&
      (!activeLayer || activeLayer.source?.kind !== 'tool' || activeLayer.source.args.toolName !== 'text')
    ) {
      return layers;
    }

    if (activeLayer?.source?.kind === 'tool' && activeLayer.source.args.toolName === 'text') {
      const pinned = isTextOriginPinned(requestedLayerId ? activeLayer : undefined);
      const measuredRect = calculateNewRect(args, canvasRef, totalSize, pinned) ?? args.rect;
      const pos = canvasToDocumentPos(sortedRectToPos(sortRect(measuredRect)), documentFrame);
      if (requestedLayerId || (pos.x === activeLayer.pos.x && pos.y === activeLayer.pos.y)) {
        const replacementArgs = { ...args };
        delete replacementArgs.editingLayerId;
        const source: EditableToolLayerSource = {
          kind: 'tool',
          args: {
            ...replacementArgs,
            rect: canvasRectToLocal(measuredRect, pos, documentFrame),
            placeholderUntouched: false,
          },
          pos,
        };
        const replaced = buildReplacementLayerSource(activeLayer.id, source);
        return replaced ? { ...layers, [activeLayer.id]: replaced } : null;
      }
    }
    if (requestedLayerId) return null;

    const { editingLayerId, ...persistedArgs } = args;
    void editingLayerId;
    const { newLayer } = buildLayerFromTool(
      {
        args: { ...persistedArgs, placeholderUntouched: false },
      },
      dpr
    );
    return { ...layers, [newLayer.id]: newLayer };
  };

  const activeTextEditArgs = () => {
    const args = currentArgsRef.current;
    return args?.toolName === 'text' && args.rect ? args : null;
  };

  // The layer writers below act on LIVE state, but only on behalf of the document this render was
  // for. The identity of that document (its generated id and document revision) is captured
  // once per render as a data token and judged against the live store by the session-identity check
  // (PEWORK-576), not by hand-written field comparisons: a replaced document, even one with the same
  // file name, layer ids and size, is another session, and a moved document revision is refused with
  // a typed reason. The branch revision is pinned to 0 on both sides (see below), so it never refuses.
  // There is no fallback to "whatever is active": a missing or malformed identity refuses the write.
  // KNOWN LIMIT: SWITCH_DOCUMENT (the multi-photo workspace) reinstates a parked document with the SAME
  // id and document revision, so after A -> B -> A a writer retained from A's earlier render is
  // admitted again against A. That is the same document, and the writers rebase onto live state, but
  // it is not "the same activation"; a gate that must refuse it needs the registry's activation epoch. The raw ids are used (not `store-session.ts`, which reads the pre-document
  // placeholder as no session) so that the legacy single-document behavior is unchanged: a store that
  // never opened a document is its own constant identity here, as it was before.
  const liveSessionObservation = (current: StoreData) =>
    ({
      sessionId: current.documentId,
      revision: current.documentRevision,
      // The branch is NOT part of this gate's identity: every append moves it, and the writers below
      // are deliberately retained callbacks that rebase onto the live timeline after a same-turn
      // append (the "retained" tests in useLayer.history.test.tsx). Pinned to 0 on both sides.
      branchRevision: 0,
      closed: false,
      active: true,
      activationEpoch: 1,
    }) as const;
  // `captureDataToken` throws on a malformed identity (empty id, non-integer revision). Rendering must never
  // throw for that, so a malformed identity becomes no token, and a write with no token is refused.
  const layerWriteToken = (() => {
    try {
      return captureDataToken({ sessionId: documentId, revision: documentRevision, branchRevision: 0 });
    } catch {
      return null;
    }
  })();

  const getCurrentLayerWriteState = () => {
    const current = getCurrentState();
    if (!isStoreMounted() || refusesEdits() || isDocumentGestureOpen()) return null;
    if (!layerWriteToken || !checkDataToken(layerWriteToken, liveSessionObservation(current)).ok) return null;
    return current;
  };

  const removeLayer = (id: LayerId) => {
    const current = getCurrentLayerWriteState();
    if (!current) return;
    const layer = current.layers[id];
    if (!layer || isLayerLocked(layer)) return;
    if (activeTextEditArgs()?.editingLayerId === id) return;

    const { [id]: removedLayer, ...remainingLayers } = current.layers;
    const deletedLayer = { ...removedLayer, bitmap: null, tmpCanvas: null };
    delete previewLayersRef.current[id];
    const newDeletedLayers = { ...current.deletedLayers, [id]: deletedLayer };

    const sorted = getSortedLayersArray(remainingLayers);
    const nextActiveLayerId =
      current.activeLayerId === id ? (sorted.length > 0 ? sorted[sorted.length - 1].id : null) : current.activeLayerId;
    const updates = {
      layers: remainingLayers,
      deletedLayers: newDeletedLayers,
      activeLayerId: nextActiveLayerId,
    };
    const item = { layerId: id, actionName: REMOVE_ACTION, args: {} } as const;

    try {
      const { entry, durableEntry, diagnostics } = planHistoryAppend({
        item,
        timeline: {
          entries: current.history,
          cursor: current.historyIndex,
          branchRevision: current.branchRevision,
        },
        currentFrame: current.documentFrame ?? documentFrameFromSize(current.totalSize),
      });
      dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: { updates, historyItem: entry, durableEntry, durableDiagnostics: diagnostics },
      });
    } catch (error) {
      // The plan is a projection, so a failure in it must not reject a valid
      // removal. Re-dispatch the same edit with no durable plan, exactly as the
      // selection writers do; the store rebuilds durable state from the legacy
      // timeline instead. Nothing has been appended and no layer has left the
      // record yet, so this is the whole edit rather than a repair of it.
      console.error('Unable to plan durable history for a layer removal', error);
      dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: { updates, historyItem: createHistoryItem(item), durableEntry: undefined },
      });
    }

    clearOverlay();
  };

  const updateLayer = (id: LayerId, patch: Partial<Layer>, actionName: ActionType) => {
    const current = getCurrentLayerWriteState();
    if (!current) return;
    if (typeof id !== 'string' || !Object.hasOwn(current.layers, id)) return;
    const layer = current.layers[id];
    if (!layer) return;
    const key = layerPropertyKeyFor(actionName);
    if (!key) return;
    // Everything below reads this snapshot, never the caller's object again.
    const snapshot = snapshotLayerPatch(patch, key, actionName === RENAME_LAYER_ACTION);
    if (!snapshot) return;
    const value: unknown = (snapshot as Record<string, unknown>)[key];
    if (
      ((key === 'opacity' || key === 'fillOpacity') &&
        (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) ||
      (key === 'blendMode' && !isLayerBlendMode(value)) ||
      (key === 'visible' && value !== (actionName === SHOW_LAYER_ACTION)) ||
      (key === 'locked' && value !== (actionName === LOCK_LAYER_ACTION))
    ) {
      return;
    }
    if (
      (actionName === SET_LAYER_OPACITY_ACTION ||
        actionName === SET_LAYER_FILL_OPACITY_ACTION ||
        actionName === SET_LAYER_BLEND_MODE_ACTION) &&
      (layer.isBedrock || isLayerLocked(layer))
    ) {
      return;
    }
    if (actionName === SET_LAYER_BLEND_MODE_ACTION && !isLayerBlendMode(snapshot.blendMode)) return;
    if (
      actionName === SET_LAYER_FILL_OPACITY_ACTION &&
      (typeof snapshot.fillOpacity !== 'number' ||
        !Number.isFinite(snapshot.fillOpacity) ||
        snapshot.fillOpacity < 0 ||
        snapshot.fillOpacity > 1)
    ) {
      return;
    }
    if (
      (actionName === LOCK_LAYER_ACTION && snapshot.locked !== true) ||
      (actionName === UNLOCK_LAYER_ACTION && snapshot.locked !== false) ||
      ((actionName === LOCK_LAYER_ACTION || actionName === UNLOCK_LAYER_ACTION) && layer.isBedrock)
    ) {
      return;
    }
    if (actionName === LOCK_LAYER_ACTION && activeTextEditArgs()) {
      return;
    }
    const item = { layerId: id, actionName, args: snapshot };
    let planned: ReturnType<typeof planHistoryAppend> | undefined;
    if (isSetLayerPropertiesAction(actionName)) {
      try {
        planned = planHistoryAppend({
          item,
          timeline: {
            entries: current.history,
            cursor: current.historyIndex,
            branchRevision: current.branchRevision,
          },
          currentFrame: current.documentFrame ?? documentFrameFromSize(current.totalSize),
        });
      } catch (error) {
        // The durable translation is a shadow of the property edit. A planner
        // failure must not prevent the legacy timeline and runtime layer from
        // accepting the user's action.
        console.error('Unable to plan durable history for a layer property update', error);
      }
    }
    // The runtime layer takes the DERIVED patch, not the caller's: the durable
    // entry is what the store will publish, and letting a caller reach the live
    // layer with fields legacy replay would ignore makes the layer change on
    // commit and not revert. When nothing could be derived it takes the named
    // property alone, for the same reason: a rename may arrive with extra fields.
    const runtimePatch = derivedLayerPropertyPatch(planned?.durableEntry) ?? { [key]: value };
    const newLayers = { ...current.layers, [id]: { ...layer, ...runtimePatch } } as LayersRecord;
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { layers: newLayers },
        historyItem: planned?.entry ?? createHistoryItem(item),
        ...(planned ? { durableEntry: planned.durableEntry } : {}),
        ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
      },
    });
    drawAllLayers();
  };

  const moveLayerAfter = (layerToMoveId: LayerId, afterWhichLayerId?: LayerId | null) => {
    const current = getCurrentLayerWriteState();
    const layerToMove = current?.layers[layerToMoveId];
    if (!layerToMove || layerToMove.isBedrock || isLayerLocked(layerToMove)) return;
    if ((afterWhichLayerId != null && !current?.layers[afterWhichLayerId]) || afterWhichLayerId === layerToMoveId) {
      return;
    }
    dispatch({
      type: 'REORDER_LAYERS',
      payload: { layerToMoveId, afterWhichLayerId },
    });
    drawAllLayers();
  };

  const arrangeLayer = (command: ArrangeLayerCommand) => {
    const current = getCurrentLayerWriteState();
    const currentActiveLayerId = current?.activeLayerId;
    if (!current || !currentActiveLayerId) return;
    const layerToMove = current.layers[currentActiveLayerId];
    if (!layerToMove || layerToMove.isBedrock || isLayerLocked(layerToMove)) return;

    const sortedLayers = getSortedLayersArray(current.layers);
    const currentIndex = sortedLayers.findIndex((layer) => layer.id === currentActiveLayerId);
    if (currentIndex < 0) return;

    const bedrockIndex = sortedLayers.findIndex((layer) => layer.isBedrock);
    const bedrockId = bedrockIndex >= 0 ? sortedLayers[bedrockIndex]!.id : null;
    let afterWhichLayerId: LayerId | null | undefined;

    switch (command) {
      case 'bring-to-front':
        if (currentIndex === sortedLayers.length - 1) return;
        afterWhichLayerId = sortedLayers.at(-1)!.id;
        break;
      case 'bring-forward':
        if (currentIndex === sortedLayers.length - 1) return;
        afterWhichLayerId = sortedLayers[currentIndex + 1]!.id;
        break;
      case 'send-backward':
        if (currentIndex <= bedrockIndex + 1) return;
        afterWhichLayerId = sortedLayers[currentIndex - 2]?.id ?? bedrockId;
        break;
      case 'send-to-back':
        if (currentIndex <= bedrockIndex + 1) return;
        afterWhichLayerId = bedrockId;
        break;
    }

    moveLayerAfter(currentActiveLayerId, afterWhichLayerId);
  };

  /** Chooses the active layer. `false` means it was refused and nothing changed, so a caller must not go on as if it had chosen. */
  const setActiveLayer = (id?: LayerId | null): boolean => {
    // A pending asynchronous edit (PH-03) is aimed at the layer that is active: choosing another is refused, and said, rather than
    // retargeting what the user already asked for (PEWORK-1633). A pointer gesture does not gate this, as a tool selects layers in its own.
    // Nor while a semantic command (a History command) holds the page: refused, and said, as the Store would refuse it unsaid.
    // Nor while a file is being opened: the Store drops the choice then, and `true` would let a caller act on it (PEWORK-1656).
    if (refuseWhileOperationHeld() || refuseWhilePageOperationHeld() || refuseWhileForegroundHeld() || refusesEdits())
      return false;
    // A caller rendered before its layer was removed or its document replaced is refused here (PEWORK-2154). A later edit of
    // the same document does not make it stale, and a pointer gesture may choose layers of its own.
    const target = id ?? null;
    const current = getCurrentState();
    if (!isStoreMounted() || isWorkspaceShell() || current.documentId !== documentId) return false;
    if (target !== null && !getLiveLayer(current, documentId, target)) return false;
    dispatch({ type: 'SET_ACTIVE_LAYER', payload: target });
    // The Store decides; its answer is read rather than assumed.
    const accepted = getCurrentState();
    return accepted.documentId === documentId && accepted.activeLayerId === target;
  };

  const toggleVisibility = (id: LayerId) => {
    const current = getCurrentLayerWriteState();
    const isVisible = current?.layers[id]?.visible;
    if (typeof isVisible !== 'boolean') return;
    updateLayer(id, { visible: !isVisible }, isVisible ? HIDE_LAYER_ACTION : SHOW_LAYER_ACTION);
  };

  // THE MAIN POINT IS THAT THIS method does not leave any trace in history and REACT lifecycle
  //
  // The `boolean` is load-bearing: `updateLayerByTool` appends the `TOOL_ACTION` history entry
  // only after this succeeds. Filter args are normalized before rendering, and the same args
  // are recorded in history.
  function tempUpdateLayer(
    { id = activeLayerId, toolArgs: inputToolArgs, documentReadback }: LayerEditParams,
    purpose: 'preview' | 'commit' = 'preview'
  ): boolean {
    const toolArgs = normalizeToolArgs(inputToolArgs);
    if (!id) return false;

    const renderedLayer = layers[id];
    const currentState = getCurrentState();
    const layer = currentState.layers[id];
    // Cache promotion is allowed to outlive this render, but the preview must
    // read and retain the current cache. In particular, a presentation cache
    // that promotion just replaced may already have been closed.
    if (
      !isStoreMounted() ||
      currentState.documentId !== documentId ||
      currentState.documentRevision !== documentRevision ||
      !renderedLayer ||
      !layer ||
      !sameLayerExceptPresentation(renderedLayer, layer)
    )
      return false;

    // The ONE place a tool's pixels or geometry reach a layer, which is what makes this the guard
    // for all thirteen `commit: 'raster'` tools at once rather than thirteen copies of the check.
    // Above every `commit` branch below it, because the flag a PSD round-trips is composite AND
    // position protection — see `isLayerLocked`.
    if (isLayerLocked(layer)) return false;

    const { toolName: toolArgsToolName } = toolArgs;
    const processor = findToolProcessor(toolArgsToolName);
    if (!processor) return false;
    // The commit kind of THIS edit: a Blur brush stroke is a raster commit, a whole-layer Blur a retained filter.
    const commit = commitKindForArgs(processor, toolArgs);
    const preview = previewLayersRef.current[id];
    // A commit renders from the live layer, so a base that differs from it only by a republished cache is that layer:
    // keeping the older one would leave the finished edit out of its own flush (PEWORK-2176).
    const previewBaseLayer =
      purpose === 'commit' && sameLayerExceptPresentation(preview?.baseLayer, layer)
        ? layer
        : (preview?.baseLayer ?? layer);

    // A `ctx.filter` assignment the engine discards leaves the layer unchanged, so the tool is
    // refused here rather than previewed as a no-op that `commitDirtyTool` later records. Above
    // the `commit` branches because the flag belongs to the tool, not to how it commits, and the
    // live-slider bars (Blur, Colors, Levels) reach the preview through this function alone.
    if (processor.requiresCanvasFilter) {
      const refusal = canvasFilterRefusal(toolArgsToolName, toolArgs);
      if (refusal) {
        console.error(refusal);
        return false;
      }
    }

    if (isTransformArgs(toolArgs) && toolArgs.trapezoid !== 0) {
      try {
        if (!isTrapezoidOnlyTransform(toolArgs)) return false;
      } catch (error) {
        console.error(error);
        return false;
      }
    }

    if (isTransformArgs(toolArgs) && toolArgs.trapezoid === 0) {
      try {
        const transform = transformToolArgsToAffine(toolArgs, layer.pos, getLayerAffineTransform(layer));
        if (!transform) return false;
        const previewLayer = {
          ...layer,
          operations: [...layer.operations, createAffineLayerOperation(transform)],
          tmpCanvas: null,
          presentationBounds: null,
        };
        installPreview(id, { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs });
        drawAllLayers();
        return true;
      } catch (error) {
        console.error(error);
        return false;
      }
    }

    if (commit === 'layer-operation') {
      const previewLayer = {
        ...layer,
        operations: [...layer.operations, createLayerOperation(toolArgs as LayerOperationArgs)],
        tmpCanvas: null,
        presentationBounds: null,
      };
      installPreview(id, { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs });
      drawAllLayers();
      return true;
    }

    if (commit === 'geometry') {
      const { move, resize } = toolArgs as RepositionToolArgs;
      const positionPatch = resize ?? move;
      if (!positionPatch) return false;
      const previewLayer = {
        ...layer,
        pos: { ...layer.pos, ...positionPatch },
        tmpCanvas: null,
        presentationBounds: null,
      };
      installPreview(id, { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs });
      drawAllLayers();
      return true;
    }

    // No stroke tool extends its previous preview (PEWORK-200 for Dodge, Burn and Sponge, PEWORK-234
    // for the Eraser). Extending with only the appended segment re-applies the shared endpoint dab
    // and every overlap, and restarts the dab spacing at the segment start, so the preview drifts from
    // the commit and snaps back on release. Every preview re-renders the whole stroke from the
    // committed raster, which is exactly what the commit does. The price is work proportional to the
    // stroke length on EVERY pointer move (so quadratic over a stroke) plus a full-raster read-back
    // and write-back; no cap or throttle is chosen, see docs/implementation/ph-tonal-preview-cost.md
    // (PEWORK-397) for the measurements and the open decision. Smudge avoids most of that price without that
    // drift: it still plans the whole stroke, and reuses engine state only for dabs that came out identical.
    const bitmap = layer.tmpCanvas ?? layer.bitmap;
    if (!bitmap && (commit === 'raster' || !processor.creator)) {
      console.error('No active layer or bitmap to update preview');
      return false;
    }

    // This is the call every live pointer move reaches, so it is the one that has to be
    // guarded. A trapezoid-only transform satisfies `commit: 'affine-operation'`, so it
    // falls past both early returns above and lands here, and `transform` throws for
    // several argument shapes (`src/tools/transform.ts`: a non-finite or over-tapered
    // trapezoid, a non-invertible homography, degenerate affine bounds). Without the
    // guard the throw escapes `tempUpdateLayer` into a React event handler.
    let result: ToolResult;
    let input: ReturnType<typeof stageProcessorInputForTool> | null = null;
    let processed: ToolResult[0] | undefined;
    // The staged copies and a replaced processor output are this call's working surfaces. The layer's own raster,
    // handed over unstaged, is only borrowed, and what is published belongs to the preview record.
    const releaseWorkingSurfaces = (published?: ToolResult[0]) => {
      for (const surface of new Set([input?.bitmap, input?.backing?.canvas, processed])) {
        if (surface && surface !== bitmap && surface !== published) releaseCanvas(surface as OffscreenCanvas);
      }
    };
    try {
      input = bitmap
        ? stageProcessorInputForTool(layer, bitmap, processor, commit === 'raster' && !isTransformArgs(toolArgs))
        : null;
      // Sample All Layers reads the COMMITTED document (previews live outside state), so every
      // preview of a stroke and its commit see the same stroke-start composite.
      const argsRecord = toolArgs as unknown as Record<string, unknown>;
      const documentSample =
        input && requiresDocumentSample(argsRecord)
          ? documentSampleFor(
              currentState.layers,
              currentState.documentFrame ?? documentFrameFromSize(currentState.totalSize),
              argsRecord,
              id,
              // A preview asks on every pointer move and starts no retry of the page's debt; the commit does.
              purpose === 'preview'
            )
          : undefined;
      const liftOnce: LiftOnce = (selection, cut) => {
        const held = selectionLiftRef.current;
        if (held?.layer === layer && held.selection === selection) return held.lift;
        // Only previews of this hook draw from the held cut, so a superseded one is given back here.
        if (held?.lift) releaseCanvas(held.lift.moved);
        selectionLiftRef.current = null;
        const lift = cut();
        selectionLiftRef.current = { layer, selection, lift };
        return lift;
      };
      const processorParams: ProcessorToolParams | CreatorToolParams = input
        ? ({
            bitmap: input.bitmap,
            size: input.rasterSize,
            ...(input.backing ? { backing: input.backing.canvas } : {}),
            ...(documentSample ? { documentSample, documentReadback } : {}),
            layerOrigin: { x: input.bounds.x, y: input.bounds.y },
            layerExtent: { width: input.bounds.width, height: input.bounds.height },
            ...(toolArgsToolName === 'smudge' && purpose === 'preview'
              ? { smudgePreview: (smudgePreviewRef.current ??= createSmudgePreviewSession()) }
              : {}),
            ...(purpose === 'preview' && readSelectionMove(toolArgs) ? { liftOnce } : {}),
          } as ProcessorToolParams)
        : ({ size: layer.pos } as CreatorToolParams);
      result = processor.imageProcessor(processorParams)(toolArgs);
      processed = result[0];
      if (input?.backing) {
        result[0] = restoreToolRasterBacking(
          input.backing,
          result[0],
          input.bounds,
          result[1],
          processor,
          toolArgs,
          input.rasterSize
        );
      }
    } catch (error) {
      console.error(error);
      releaseWorkingSurfaces();
      return false;
    }

    const [canvas, positionPatch] = result;

    // Trapezoid transforms use the same raster boundary as pixel processors even though the
    // shared processor registry labels them `affine-operation` for ordinary transforms. Replay
    // already routes this branch through `applyRasterTool`; the live preview must publish the
    // same baked bounds and drop the retained operations or undo/redo will diverge.
    const rasterBoundary = commit === 'raster' || (isTransformArgs(toolArgs) && toolArgs.trapezoid !== 0);
    const bakedPresentation = rasterBoundary && input !== null && input.presentationIsBaked;
    const publishedPosition = bakedPresentation && input ? input.bounds : layer.pos;
    const rasterFrame =
      rasterBoundary && input
        ? rasterFrameOf(layer.grownFrame, input.bounds, input.rasterSize, hasEnabledAffine(layer))
        : undefined;
    const previewLayer = {
      ...layer,
      ...(rasterFrame && input
        ? { grownFrame: grownFrameAfter(rasterFrame, input.bounds, positionPatch, toolArgsToolName) }
        : {}),
      pos: positionPatch ? { ...publishedPosition, ...positionPatch } : { ...publishedPosition },
      ...(bakedPresentation ? { operations: operationsRetainedAfterBake(layer) } : {}),
      ...(commit === 'raster' || (isTransformArgs(toolArgs) && toolArgs.trapezoid !== 0) ? { source: undefined } : {}),
      tmpCanvas: canvas,
      presentationBounds: null,
    };
    installPreview(id, {
      layer: previewLayer,
      baseLayer: previewBaseLayer,
      toolArgs,
      ...(rasterFrame && commit === 'raster' ? { rasterFrame } : {}),
    });
    releaseWorkingSurfaces(canvas);

    drawAllLayers();
    return true;
  }

  function cancelLayerPreview(id = activeLayerId) {
    releasePreviewScratch();
    releaseDocumentSample();
    if (id) delete previewLayersRef.current[id];
    drawAllLayers();
  }

  const beginTextLayerEdit = (id: LayerId) => {
    const layer = layers[id];
    if (!layer || isLayerLocked(layer)) return;
    installPreview(id, {
      // Hide the committed source while its live editor preview is visible. Clearing only the
      // runtime raster lets drawLayerSource recreate retained text from its source args, which
      // leaves the old glyphs underneath newly typed text; the visibility override exists only in
      // this transient preview record and is never persisted.
      layer: {
        ...layer,
        visible: false,
        bitmap: null,
        tmpCanvas: null,
        presentationBounds: null,
      },
      toolArgs: undefined,
    });
    drawAllLayers();
  };

  const drawAllLayers = useCallback(
    (reportFailure = true): LayerDrawResult => {
      const canvas = canvasRef.current;
      if (!canvas) return 'deferred';

      const setDevPaintState = (
        source: 'pending' | 'rendering' | 'durable' | 'legacy' | 'failed',
        cursor: number,
        previewLayerCount: number | null = null,
        committedPaint: ReturnType<typeof paintedDocument> = null
      ) => {
        if (!import.meta.env.DEV) return;
        if (canvas.dataset.presentationPaintSource !== source) canvas.dataset.presentationPaintSource = source;
        const cursorValue = String(cursor);
        if (canvas.dataset.presentationPaintCursor !== cursorValue)
          canvas.dataset.presentationPaintCursor = cursorValue;
        if (previewLayerCount === null) delete canvas.dataset.presentationPreviewLayerCount;
        else canvas.dataset.presentationPreviewLayerCount = String(previewLayerCount);
        if (committedPaint) {
          canvas.dataset.presentationPaintDocumentId = committedPaint.documentId;
          canvas.dataset.presentationPaintSequence = String(committedPaint.paint);
        } else {
          delete canvas.dataset.presentationPaintDocumentId;
          delete canvas.dataset.presentationPaintSequence;
        }
      };

      // Navigation has moved logical state but no complete presentation authority
      // has been accepted yet. Keep the prior canvas intact until then.
      if (renderSelector.source === 'pending') {
        setDevPaintState('pending', historyIndex);
        return 'deferred';
      }
      setDevPaintState('rendering', historyIndex);

      const previewLayerIds = Object.keys(previewLayersRef.current);
      const hasPreview = previewLayerIds.length > 0;
      // Live gestures stay on the legacy base: while any preview layer exists the frame is composed from the live
      // layer record plus the preview layers, never from the durable projection, which holds committed state only and
      // is published after the gesture commits.
      const durableProjection =
        !hasPreview &&
        renderSelector.source === 'durable' &&
        renderSelector.historyCursor === historyIndex &&
        durablePresentation.status === 'durable' &&
        durablePresentation.cursor !== null &&
        durableRenderProjection &&
        durableRenderProjection.documentId === documentId &&
        durableRenderProjection.documentRevision === documentRevision &&
        durableRenderProjection.branchRevision === branchRevision &&
        durableRenderProjection.historyCursor === durablePresentation.cursor &&
        documentFrameEquals(durableRenderProjection.frame, documentFrame) &&
        documentFrameEquals(renderSelector.frame, documentFrame)
          ? durableRenderProjection
          : null;
      const durableLayers = durableProjection?.layers ?? null;
      const renderLayers = hasPreview
        ? ({
            ...layers,
            ...Object.fromEntries(Object.entries(previewLayersRef.current).map(([id, preview]) => [id, preview.layer])),
          } as LayersRecord)
        : (durableLayers ?? layers);
      const sorted = getSortedLayersArray(renderLayers);
      const renderFrame = durableProjection ? durableProjection.frame : documentFrame;
      try {
        if (drawLayersToCanvas(canvas, sorted, renderFrame, new Set(previewLayerIds), dpr)) {
          // A newer accepted paint ends the repaint that an earlier refusal was waiting to make.
          refusedPaintWatchRef.current?.();
          refusedPaintWatchRef.current = null;
          if (smallCapsPresentationRetryTimerRef.current !== null) {
            clearTimeout(smallCapsPresentationRetryTimerRef.current);
          }
          smallCapsPresentationRetryTimerRef.current = null;
          smallCapsPresentationRetryAttemptRef.current = 0;
          smallCapsDraftOnLastPaintByCanvas.set(
            canvas,
            previewLayerIds.some((id) => previewLayersRef.current[id]?.previewType === 'small-caps-text-draft')
          );
          // A preview is provisional: only committed pixels may be read back as this document's.
          if (!hasPreview) markPaintedDocument(canvas, documentId);
          setDevPaintState(
            durableProjection ? 'durable' : 'legacy',
            durableProjection?.historyCursor ?? historyIndex,
            previewLayerIds.length,
            import.meta.env.DEV && !hasPreview ? paintedDocument(canvas) : null
          );
          return 'rendered';
        } else {
          setDevPaintState('failed', durableProjection?.historyCursor ?? historyIndex);
          // A mandatory paint (no preview in it) that the page's debt refused is repainted once, by the page's own notice. It is
          // said once for the episode: while that repaint is pending a further refusal is not reported again.
          const owedPage = !hasPreview && pageView().hasUnsettledMemory();
          const newEpisode = refusedPaintWatchRef.current === null;
          if (owedPage) armRepaintAfterDebt();
          if (reportFailure && (newEpisode || !owedPage)) console.error('Unable to publish runtime layer presentation');
          return 'failed';
        }
      } catch (error) {
        setDevPaintState('failed', durableProjection?.historyCursor ?? historyIndex);
        // Pointer-move callers must not receive renderer failures through React's
        // event boundary. The renderer already preserves the last good canvas.
        if (reportFailure) console.error('Unable to publish runtime layer presentation', error);
        return 'failed';
      }
    },
    [
      armRepaintAfterDebt,
      branchRevision,
      canvasRef,
      documentFrame,
      documentId,
      documentRevision,
      dpr,
      durablePresentation,
      durableRenderProjection,
      historyIndex,
      layers,
      previewLayersRef,
      renderSelector,
    ]
  );

  useEffect(() => {
    drawAllLayersRef.current = drawAllLayers;
  }, [drawAllLayers]);

  const scheduleSmallCapsPresentationRetry = useCallback(function retrySmallCapsPresentation() {
    if (smallCapsPresentationRetryTimerRef.current !== null) return;
    const delay = Math.min(
      SMALL_CAPS_PRESENTATION_RETRY_BASE_DELAY_MS * 2 ** smallCapsPresentationRetryAttemptRef.current,
      SMALL_CAPS_PRESENTATION_RETRY_MAX_DELAY_MS
    );
    smallCapsPresentationRetryAttemptRef.current += 1;
    smallCapsPresentationRetryTimerRef.current = setTimeout(() => {
      smallCapsPresentationRetryTimerRef.current = null;
      // An optional retry does not paint over a page that a command holds: that attempt is dropped, and nothing re-arms it. The
      // accepted preview is painted by the next ordinary draw, which every accepted state and every request for it makes.
      if (pageView().operationHeld()) {
        smallCapsPresentationRetryAttemptRef.current = 0;
        return;
      }
      if ((drawAllLayersRef.current?.(false) ?? 'deferred') !== 'rendered') retrySmallCapsPresentation();
    }, delay);
  }, []);

  const clearSmallCapsTextDraftPreview = useCallback(
    (editingLayerId?: LayerId, editLayerMode: SmallCapsEditLayerMode = 'preserve'): boolean => {
      let changed = false;
      const draftLayerId = smallCapsDraftLayerIdRef.current;
      if (draftLayerId) {
        delete previewLayersRef.current[draftLayerId];
        smallCapsDraftLayerIdRef.current = null;
        changed = true;
      }

      if (editingLayerId) {
        const preview = previewLayersRef.current[editingLayerId];
        const layer = layers[editingLayerId];
        if (layer && editLayerMode === 'hide-committed') {
          const alreadyHidden =
            preview?.layer.visible === false &&
            preview.layer.bitmap === null &&
            preview.layer.tmpCanvas === null &&
            preview.layer.presentationBounds === null &&
            preview.toolArgs === undefined &&
            preview.previewType === undefined;
          if (!alreadyHidden) {
            const hidden: LayerPreviewRecord = {
              layer: {
                ...layer,
                visible: false,
                bitmap: null,
                tmpCanvas: null,
                presentationBounds: null,
              },
              toolArgs: undefined,
            };
            previewStagedFrom.set(hidden, snapshotsNumbered);
            previewLayersRef.current[editingLayerId] = hidden;
            changed = true;
          }
        } else if (layer && editLayerMode === 'show-committed' && preview) {
          delete previewLayersRef.current[editingLayerId];
          changed = true;
        } else if (preview && layer && preview.layer.tmpCanvas === smallCapsDraftCanvasRef.current) {
          const hidden: LayerPreviewRecord = {
            layer: {
              ...layer,
              visible: false,
              bitmap: null,
              tmpCanvas: null,
              presentationBounds: null,
            },
            toolArgs: undefined,
          };
          previewStagedFrom.set(hidden, snapshotsNumbered);
          previewLayersRef.current[editingLayerId] = hidden;
          changed = true;
        }
      }

      const draftCanvas = smallCapsDraftCanvasRef.current;
      if (draftCanvas) {
        draftCanvas.width = 0;
        draftCanvas.height = 0;
      }
      if (changed) {
        const drawResult = drawAllLayers();
        if (drawResult !== 'rendered') {
          scheduleSmallCapsPresentationRetry();
        }
      }
      return changed;
    },
    [drawAllLayers, layers, previewLayersRef, scheduleSmallCapsPresentationRetry]
  );

  function publishSmallCapsTextDraftPreview(args: TextToolArgs, repaintRect: RectXY): SmallCapsDraftPreviewResult {
    // The preview is optional, and a command that holds the page has frozen the draft: nothing is measured, allocated, rendered,
    // installed or painted for it (PEMSG-11357, PEMSG-11386, PEMSG-11399). 'deferred' is the answer the caller already reads as no
    // fallback layout, no retry and no layout or chrome, and it leaves the accepted preview and pixels as they are.
    if (pageView().operationHeld()) return 'deferred';
    const editingLayer = args.editingLayerId ? layers[args.editingLayerId] : undefined;
    const clearAndReportUnavailable = (): SmallCapsDraftPreviewResult => {
      clearSmallCapsTextDraftPreview(args.editingLayerId, 'show-committed');
      const canvas = canvasRef.current;
      return !args.editingLayerId && canvas && smallCapsDraftOnLastPaintByCanvas.get(canvas)
        ? 'overlay-deferred'
        : 'unavailable';
    };
    if (
      !args.smallCaps ||
      args.allCaps ||
      !args.text ||
      !args.rect ||
      !Number.isFinite(repaintRect.x1) ||
      !Number.isFinite(repaintRect.y1) ||
      !Number.isFinite(repaintRect.x2) ||
      !Number.isFinite(repaintRect.y2) ||
      (args.editingLayerId &&
        (!editingLayer ||
          editingLayer.source?.kind !== 'tool' ||
          editingLayer.source.args.toolName !== 'text' ||
          isLayerLocked(editingLayer)))
    ) {
      return clearAndReportUnavailable();
    }

    let draftCanvas: OffscreenCanvas | HTMLCanvasElement;
    let measuredRect: RectXY;
    let position: Layer['pos'];
    let localRect: ReturnType<typeof sortRect>;
    const sourceArgs: TextToolArgs = { ...args };
    delete sourceArgs.editingLayerId;
    try {
      const candidateRect = sortRect(repaintRect);
      const pinned = isTextOriginPinned(editingLayer);
      measuredRect = calculateNewRect({ ...args, rect: candidateRect }, canvasRef, totalSize, pinned) ?? candidateRect;
      position = canvasToDocumentPos(sortedRectToPos(sortRect(measuredRect)), documentFrame);
      localRect = sortRect(canvasRectToLocal(measuredRect, position, documentFrame));

      const width = Math.ceil(position.width);
      const height = Math.ceil(position.height);
      if (width <= 0 || height <= 0) {
        return clearAndReportUnavailable();
      }

      draftCanvas = smallCapsDraftCanvasRef.current ?? createPresentationCanvas(width, height);
      if (draftCanvas.width !== width) draftCanvas.width = width;
      if (draftCanvas.height !== height) draftCanvas.height = height;
      smallCapsDraftCanvasRef.current = draftCanvas;
      const draftContext = draftCanvas.getContext('2d');
      if (!draftContext) {
        const result = clearAndReportUnavailable();
        // A canvas that failed to create its 2D context remains unusable. Drop it only
        // after clearing previews so that cleanup can still match layers to this canvas.
        if (smallCapsDraftCanvasRef.current === draftCanvas) smallCapsDraftCanvasRef.current = null;
        return result;
      }
      draftContext.clearRect(0, 0, draftCanvas.width, draftCanvas.height);
      renderText(draftContext as Ctx2D, { ...sourceArgs, rect: localRect }, { overflowIndicator: false });
    } catch {
      return clearAndReportUnavailable();
    }

    const source: ToolLayerSource = {
      kind: 'tool',
      args: { ...sourceArgs, rect: localRect },
      pos: { ...position },
    };
    let layerId = args.editingLayerId;
    let layer = layerId ? editingLayer : undefined;

    if (!layerId) {
      layerId = smallCapsDraftLayerIdRef.current ?? undefined;
      layer = layerId ? previewLayersRef.current[layerId]?.layer : undefined;
      if (!layer) {
        const { name, order } = deriveLayerNameAndOrder(layers, source);
        layerId = uuidv4();
        layer = {
          id: layerId,
          name,
          isBedrock: false,
          tmpCanvas: draftCanvas,
          bitmap: null,
          visible: true,
          opacity: 1,
          fillOpacity: 1,
          locked: false,
          blendMode: 'source-over',
          order,
          pos: { ...position },
          presentationBounds: null,
          source,
          operations: [],
        };
        smallCapsDraftLayerIdRef.current = layerId;
      }
    }

    if (!layerId || !layer) {
      return clearAndReportUnavailable();
    }
    installPreview(layerId, {
      layer: {
        ...layer,
        pos: { ...position },
        source,
        bitmap: null,
        tmpCanvas: draftCanvas,
        presentationBounds: null,
      },
      toolArgs: undefined,
      previewType: 'small-caps-text-draft',
    });
    const drawResult = drawAllLayers();
    if (drawResult === 'failed') {
      const canvas = canvasRef.current;
      if (!args.editingLayerId && canvas && smallCapsDraftOnLastPaintByCanvas.get(canvas)) {
        scheduleSmallCapsPresentationRetry();
        return 'deferred';
      }
      clearSmallCapsTextDraftPreview(args.editingLayerId, 'show-committed');
      return 'failed';
    }
    if (drawResult === 'deferred') scheduleSmallCapsPresentationRetry();
    return drawResult;
  }

  /** The one history writer for a document frame change, shared by Crop, Canvas Size and Image Size. */
  const commitDocumentFrame = (
    current: ReturnType<typeof getCurrentState>,
    nextFrame: DocumentFrame,
    {
      documentTransform,
      command,
      resample,
      resolution,
      deleteCropped,
    }: { documentTransform?: AffineTransform } & Pick<
      DocumentFrameHistoryArgs,
      'command' | 'resample' | 'resolution' | 'deleteCropped'
    > = {}
  ): boolean => {
    const currentFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    // The append boundary derives the same durable entry as the adapter. The
    // store publishes it only when its preconditions prove the durable shadow
    // still describes this legacy append; otherwise it rebuilds the shadow.
    const item = {
      layerId: 'document',
      actionName: SET_DOCUMENT_FRAME_ACTION,
      args: {
        previousFrame: currentFrame,
        nextFrame,
        ...(documentTransform ? { transform: documentTransform } : {}),
        ...(command ? { command } : {}),
        ...(resample ? { resample } : {}),
        ...(resolution ? { resolution } : {}),
        ...(deleteCropped ? { deleteCropped } : {}),
      },
    } as const;
    let planned: ReturnType<typeof planHistoryAppend> | undefined;
    try {
      planned = planHistoryAppend({
        item,
        timeline: {
          entries: current.history,
          cursor: current.historyIndex,
          branchRevision: current.branchRevision ?? 0,
        },
        currentFrame,
      });
    } catch (error) {
      // A frame change is a legacy document edit. If its optional durable plan fails,
      // still append the exact frame change and let StoreContext rebuild the
      // shadow from the authoritative history.
      console.error('Unable to plan durable history for a document frame change', error);
    }
    const entry = planned?.entry ?? createHistoryItem(item);
    let nextLayers = current.layers;
    if (documentTransform) {
      try {
        nextLayers = Object.fromEntries(
          Object.values(current.layers).map((layer) => [
            layer.id,
            transformLayerForDocument(layer, documentTransform, `${entry.id}:${layer.id}`),
          ])
        );
      } catch (error) {
        console.warn('applyDocumentCrop refused a document rotation that exceeds layer transform limits', error);
        return false;
      }
    }
    if (resample) {
      try {
        nextLayers = resizeLayers(current.layers, currentFrame, nextFrame, resample);
      } catch (error) {
        console.warn('applyImageSize could not resample every layer, so nothing was changed', error);
        return false;
      }
    }
    if (deleteCropped) {
      try {
        nextLayers = clipLayersToFrame(current.layers, nextFrame);
      } catch (error) {
        console.warn('applyDocumentCrop could not delete the cropped pixels, so nothing was changed', error);
        return false;
      }
    }
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          documentFrame: nextFrame,
          totalSize: documentFrameSize(nextFrame),
          ...(resolution ? { documentResolution: resolution.next } : {}),
          ...(documentTransform || resample || deleteCropped ? { layers: nextLayers } : {}),
          // An unfinished selection is in the old coordinates; its tool drops it when the frame changes.
          ...(resample ? { selectionDraft: { status: 'idle' as const } } : {}),
          // Replay clears the selection at this entry too, so undo brings it back.
          ...(resample && current.selections.length > 0
            ? {
                selections: [],
                activeSelectionId: null,
                selectionCleared: { status: 'cleared' as const, version: (current.selectionCleared?.version ?? 0) + 1 },
              }
            : {}),
        },
        historyItem: entry,
        ...(planned ? { durableEntry: planned.durableEntry, durableDiagnostics: planned.diagnostics } : {}),
      },
    });
    if (resample || deleteCropped) {
      requestPresentations(Object.values(nextLayers).filter((layer) => layer !== current.layers[layer.id]));
    }
    return true;
  };

  /** The history writer for a resolution on its own. It reads and writes no frame, layer or selection. */
  const commitDocumentResolution = (current: ReturnType<typeof getCurrentState>, resolution: ResolutionChange) => {
    const item = {
      layerId: 'document',
      actionName: SET_DOCUMENT_RESOLUTION_ACTION,
      args: { resolution } satisfies DocumentResolutionHistoryArgs,
    } as const;
    const planned = planHistoryAppend({
      item,
      timeline: {
        entries: current.history,
        cursor: current.historyIndex,
        branchRevision: current.branchRevision ?? 0,
      },
      currentFrame: current.documentFrame ?? documentFrameFromSize(current.totalSize),
    });
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { documentResolution: resolution.next },
        historyItem: planned.entry,
        durableEntry: planned.durableEntry,
        durableDiagnostics: planned.diagnostics,
      },
    });
  };

  /**
   * The Crop tool's commit. Layers keep their pixels unless `deleteCropped` is on, which trims every
   * raster layer to the new frame in the same entry. That option can be refused: `onRefused` then
   * gets the reason, nothing changes and the caller keeps its crop box.
   */
  const applyDocumentCrop = (
    rect: { x1: number; y1: number; x2: number; y2: number },
    angle = 0,
    { deleteCropped, onRefused }: { deleteCropped?: true; onRefused?: (reason: string) => void } = {}
  ): boolean => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      refusesEdits() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(current)
    ) {
      return false;
    }
    const currentFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);

    if (![rect.x1, rect.y1, rect.x2, rect.y2, angle].every((value) => Number.isFinite(value))) {
      console.warn('applyDocumentCrop refused a non-finite crop rectangle');
      return false;
    }

    // Unclamped on purpose, and that is the whole feature: Photoshop's crop box may be dragged
    // past the image edge, which extends the canvas. `sortRoundRect` sorts, rounds each edge once
    // and derives the extent from the rounded edges, so a rect reaching past an edge grows the
    // frame and a rect reaching before the origin anchors the frame negatively. A rect that
    // overlaps nothing is accepted too — Photoshop hands back an empty canvas, and undo restores
    // this one: by default the pixels are kept, and Delete Cropped Pixels is undone by replay.
    const { x, y, width, height } = sortRoundRect(rect);
    if (width <= 0 || height <= 0) return false;
    if (
      width > MAX_DOCUMENT_FRAME_SIDE ||
      height > MAX_DOCUMENT_FRAME_SIDE ||
      width * height > MAX_DOCUMENT_FRAME_AREA
    ) {
      // Refused silently this would read as a crop that did nothing, which is indistinguishable
      // from a broken tool; the refusal names the size and the pixel count that were refused, and
      // the ceiling it is measured against, rather than claiming a single canvas gave up.
      console.warn(
        `applyDocumentCrop refused ${width}x${height} (${width * height}px): past the ${MAX_DOCUMENT_FRAME_SIDE}px per-side or ${MAX_DOCUMENT_FRAME_AREA}px area frame ceiling, and a frame allocates six canvas surfaces at that size`
      );
      return false;
    }

    const nextFrame = canvasRectToDocumentFrame({ x, y, width, height }, currentFrame);
    if (!isValidDocumentFrame(nextFrame)) return false;
    if (deleteCropped) {
      // An edit that is still open would be left outside the trim, or commit its old pixels over it.
      const reason =
        isDocumentGestureOpen() || hasPendingDirtyToolState()
          ? 'Delete Cropped Pixels cannot run now. Finish the current edit, then try again.'
          : deleteCroppedCropRefusal(nextFrame, angle, current.layers);
      if (reason !== null) {
        onRefused?.(reason);
        return false;
      }
    }
    // A deleting crop is never rotated: a full turn is no turn.
    const transform =
      angle === 0 || deleteCropped
        ? undefined
        : rotationAffineAroundPoint((-angle * Math.PI) / 180, {
            x: nextFrame.x + nextFrame.width / 2,
            y: nextFrame.y + nextFrame.height / 2,
          });
    const documentTransform = transform && !isIdentityAffineTransform(transform) ? transform : undefined;
    // The same frame still edits the document when a layer holds pixels outside it.
    if (
      !documentTransform &&
      documentFrameEquals(currentFrame, nextFrame) &&
      !(deleteCropped && hasCroppedPixels(current.layers, nextFrame))
    ) {
      return false;
    }

    const applied = commitDocumentFrame(current, nextFrame, { documentTransform, deleteCropped });
    if (!applied && deleteCropped) {
      onRefused?.('The cropped pixels could not be deleted. There may not be enough memory.');
    }
    return applied;
  };

  /**
   * `Image > Canvas Size`: gives the document frame a new size around `anchor`. No layer is read or
   * written, so pixels left outside a smaller canvas stay on their layers, and the area a larger
   * one adds is transparent wherever no layer has pixels, around a Background layer too.
   *
   * Returns false, with nothing changed, when the size is refused or the document is busy. A size
   * equal to the current one is accepted and records nothing. Another tool's finished but
   * uncommitted edit is committed first, as its own entry, as for the other document commands.
   */
  const applyCanvasSize = (size: Size, anchor: CanvasAnchor): boolean => {
    const requested = getCurrentState();
    // A file being opened refuses here too: the Store would refuse the write only after the layers were made.
    // The question that says so comes first: refusesEdits also answers for a command that holds the page, but silently.
    if (!isStoreMounted() || refuseWhilePageOperationHeld() || refusesEdits() || refuseWhileDocumentGestureOpen())
      return false;
    if (!renderSnapshotIsCurrent(requested)) return false;
    if (canvasSizeRefusal(size, requested.totalSize, requested.layers) !== null) return false;
    if (size.width === requested.totalSize.width && size.height === requested.totalSize.height) return true;
    // A crop box is stored relative to the frame, so moving the frame would move it over the content.
    const toolArgs = currentArgsRef.current;
    if (toolArgs?.toolName === 'crop' && toolArgs.rect) return false;

    discardFilterGalleryDraftsBeforeLayerCommand();
    if (commitDirtyTool(false, undefined, { baseLayers: requested.layers }) === null) return false;
    const current = getCurrentState();
    // The edit just committed can have enlarged a layer.
    if (canvasSizeRefusal(size, current.totalSize, current.layers) !== null) return false;
    const currentFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    return commitDocumentFrame(current, canvasSizeFrame(currentFrame, size, anchor), { command: 'canvas-size' });
  };

  /**
   * `Image > Image Size`: resamples every layer, hidden and locked ones included, and scales its place,
   * as one entry. Pixels outside the frame are kept. An active selection is cleared by the same entry.
   *
   * Returns null when it is done, or the reason nothing was changed. All sizes are checked before
   * anything is allocated, and also before another tool's finished edit is committed: that edit can
   * itself be what Image Size cannot resize. The edit then becomes its own entry, as for Canvas Size.
   *
   * `method` null is Resample off: `size` must be the size the document has. `resolution` (ppi) is set
   * in the same entry when it is given and differs. When only the resolution changes, whatever the
   * method, no layer is read, copied or refused, and the selection stays.
   */
  const applyImageSize = (size: Size, method: ResampleMethod | null, resolution?: number): string | null => {
    const busy = 'The image could not be resized now. Finish the current edit, then try again.';
    const requested = getCurrentState();
    if (!isStoreMounted() || refuseWhilePageOperationHeld() || refusesEdits() || refuseWhileDocumentGestureOpen())
      return busy;
    if (!renderSnapshotIsCurrent(requested)) return busy;
    // A crop box is stored relative to the frame, and an open text box would become a text layer.
    const toolArgs = currentArgsRef.current;
    if ((toolArgs?.toolName === 'crop' || toolArgs?.toolName === 'text') && toolArgs.rect) return busy;
    const ppi = resolution === undefined ? null : toDocumentResolution(resolution);
    if (resolution !== undefined && ppi === null) return 'The resolution is not usable.';
    const resolutionChangeIn = (state: typeof requested): ResolutionChange | undefined => {
      const previous = state.documentResolution ?? null;
      return ppi !== null && ppi !== previous ? { previous, next: ppi } : undefined;
    };
    if (size.width === requested.totalSize.width && size.height === requested.totalSize.height) {
      if (!resolutionChangeIn(requested)) return null;
      discardFilterGalleryDraftsBeforeLayerCommand();
      if (commitDirtyTool(false, undefined, { baseLayers: requested.layers }) === null) return busy;
      const current = getCurrentState();
      commitDocumentResolution(current, resolutionChangeIn(current)!);
      return null;
    }
    if (method === null) return 'The number of pixels can only change with Resample on.';

    const refusalIn = (state: typeof requested, staged: LayersRecord) =>
      imageSizeRefusal(size, state.documentFrame ?? documentFrameFromSize(state.totalSize), staged);
    // A filter draft is discarded below, never committed, so it does not count.
    const drafts = filterGalleryDraftPreviews();
    const staged = { ...requested.layers };
    for (const [id, preview] of Object.entries(previewLayersRef.current)) {
      if (staged[id] && !drafts.has(preview)) staged[id] = preview.layer;
    }
    const refusal = refusalIn(requested, staged);
    if (refusal !== null) return refusal;

    discardFilterGalleryDraftsBeforeLayerCommand();
    if (commitDirtyTool(false, undefined, { baseLayers: requested.layers }) === null) return busy;
    const current = getCurrentState();
    const committedRefusal = refusalIn(current, current.layers);
    if (committedRefusal !== null) return committedRefusal;
    const { x, y } = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    const applied = commitDocumentFrame(
      current,
      { x, y, ...size },
      { command: 'image-size', resample: method, resolution: resolutionChangeIn(current) }
    );
    return applied ? null : 'The image could not be resized. There may not be enough memory.';
  };

  async function mergeLayers(name: string): Promise<Layer | null> {
    if (!isStoreMounted() || refusesEdits() || isDocumentGestureOpen()) return null;
    const requestState = getCurrentState();
    if (
      requestState.documentId !== documentId ||
      requestState.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(requestState) ||
      renderSelector.source === 'pending'
    ) {
      return null;
    }

    // A deferred repaint can leave the preceding photo on this same element.
    // Check before discarding drafts, then again after the dirty tool has flushed.
    const hasForeignPaint = (canvas: HTMLCanvasElement | null) => {
      const paint = canvas && paintedDocument(canvas);
      return paint !== null && paint.documentId !== requestState.documentId;
    };
    if (hasForeignPaint(canvasRef.current)) return null;

    // A Filter Gallery draft is not an edit to flush: only its Apply commits it (PEWORK-261).
    discardFilterGalleryDraftsBeforeLayerCommand();
    const currentLayers = commitDirtyTool(false, undefined, { baseLayers: requestState.layers });
    if (currentLayers === null) return null;

    const mergeState = getCurrentState();
    if (
      !isStoreMounted() ||
      isDocumentGestureOpen() ||
      mergeState.documentId !== requestState.documentId ||
      hasPendingDirtyToolState() ||
      !layersDifferOnlyByPresentation(currentLayers, mergeState.layers)
    ) {
      return null;
    }

    const canvas = canvasRef.current;
    if (!canvas || hasForeignPaint(canvas)) return null;
    const mergeFrame = mergeState.documentFrame ?? documentFrameFromSize(mergeState.totalSize);
    const canvasBitmap = await createImageBitmap(canvas);
    let published = false;
    try {
      const latestState = getCurrentState();
      const timelineUnchanged =
        sameHistoryEntries(mergeState.history, latestState.history) &&
        mergeState.historyIndex === latestState.historyIndex &&
        (mergeState.branchRevision ?? 0) === (latestState.branchRevision ?? 0);
      const documentGeometryUnchanged =
        mergeState.totalSize.width === latestState.totalSize.width &&
        mergeState.totalSize.height === latestState.totalSize.height &&
        documentFrameEquals(mergeFrame, latestState.documentFrame ?? documentFrameFromSize(latestState.totalSize));
      if (
        !isStoreMounted() ||
        isDocumentGestureOpen() ||
        latestState.documentId !== mergeState.documentId ||
        latestState.documentRevision !== mergeState.documentRevision ||
        !timelineUnchanged ||
        !documentGeometryUnchanged ||
        hasPendingDirtyToolState() ||
        canvasRef.current !== canvas ||
        !layersDifferOnlyByPresentation(mergeState.layers, latestState.layers)
      ) {
        return null;
      }

      const source = {
        kind: 'image',
        bitmap: canvasBitmap,
        name,
        pos: { x: mergeFrame.x, y: mergeFrame.y, ...mergeState.totalSize },
        isBedrock: false,
      } satisfies ImageLayerSource;

      const layer = createLayerSource({
        layers: latestState.layers,
        source,
        issuedNames: namesInHistory(),
      });

      const newLayers = { [layer.id]: layer } as LayersRecord;
      dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: newLayers, activeLayerId: layer.id },
          historyItem: createHistoryItem({
            layerId: layer.id,
            layerName: layer.name,
            actionName: MERGE_ACTION,
            args: source,
          }),
        },
      });
      published = true;
      // The merged raster is created by a bare `createImageBitmap`, so this is the only
      // registration it will ever get. It is aliased by `layer.bitmap`,
      // `layer.source.bitmap` and the merge entry's `args` at once.
      adoptLayerBitmaps([source.bitmap]);
      return layer;
    } finally {
      if (!published && typeof (canvasBitmap as { close?: unknown }).close === 'function') canvasBitmap.close();
    }
  }

  async function mergeAllLayers(): Promise<Layer | null> {
    const endWork = beginLayerWork(documentId);
    try {
      return await mergeLayers('Merged Layer');
    } finally {
      endWork();
    }
  }

  /**
   * The explicit Layer-from-Background action: turn the document's backing image
   * into an ordinary editable layer, so the tools that refuse a bedrock layer can
   * be used. It is one deliberate click, never a side effect of a refused gesture.
   *
   * NOT `mergeLayers()` above. That command collapses the whole stack into the
   * composited canvas, which is Flatten's job and a separate explicit command;
   * reusing it here would destroy every layer above the backing image instead of
   * unlocking the one the user was refused on.
   *
   * `NEW_LAYER_ACTION` is the smallest existing seam that replays a raster source:
   * `replayHistory`'s create arm installs whatever `source` the entry names, and
   * naming the bedrock layer's OWN id makes that arm replace the record rather than
   * add a second one. So the panel keeps the same row, `activeLayerId` stays valid,
   * and an undo replays past the entry and rebuilds the backing layer from the
   * document's own first entry. The durable shadow derives the same `create-layer`
   * operation from the same entry (`history-adapter.ts`'s create arm registers the
   * raster as an asset), so both models describe the same document.
   *
   * `pos` is copied verbatim from the bedrock layer and the document frame is never
   * touched, which is what preserves the pixels: a non-bedrock source is positioned
   * by `pos` alone, where `createLayerSource` re-pins a bedrock one to the origin.
   *
   * The layer keeps its place in the stack, as in Photoshop: a create that names a
   * layer already there takes its order instead of `maxOrder + 1`
   * (`deriveLayerNameAndOrder`, shared by `createLayerSource` in the live path and
   * legacy replay and by `sourceToRuntimeLayer` in the durable one). So layers
   * above stay above it, with no second reorder entry.
   */
  /** `edit` changes the pixels as part of the conversion, so both are one history state, named for its tool. */
  async function convertBedrockLayer(id?: LayerId | null, edit?: BackgroundEdit): Promise<Layer | null> {
    const bedrockId = id ?? activeLayerId ?? undefined;
    if (
      !bedrockId ||
      !isStoreMounted() ||
      refuseWhilePageOperationHeld() ||
      refusesEdits() ||
      refuseWhileDocumentGestureOpen()
    )
      return null;

    // This action can await raster materialization. Admit it only from a current
    // logical snapshot; a cache-only promotion is safe, but a pending edit,
    // replacement, or concurrent history write must not be captured and replayed
    // as a conversion.
    const requestState = getCurrentState();
    const requestLayer = requestState.layers[bedrockId];
    if (
      requestState.documentId !== documentId ||
      requestState.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(requestState) ||
      renderSelector.source === 'pending' ||
      !requestLayer?.isBedrock ||
      !requestLayer.visible
    ) {
      return null;
    }

    // A replacement may reuse both ids; revision-scoping keeps an outgoing async raster from
    // blocking a conversion against the replacement's live pixels.
    const claimKey = `${requestState.documentId}:${requestState.documentRevision}:${bedrockId}`;
    if (bedrockConversionClaimsRef.current.has(claimKey)) return null;
    bedrockConversionClaimsRef.current.add(claimKey);
    const endWork = beginLayerWork(requestState.documentId);

    let bitmap: ImageLayerSource['bitmap'] | null = null;
    let ownsBitmap = false;
    let adopted = false;
    let publicationHistory: ReturnType<typeof getCurrentState>['history'] | null = null;
    let rasterCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
    let sourcePosition: Layer['pos'];
    try {
      // Flush a completed preview before capturing the source pixels. An open
      // gesture was refused above because its draft still belongs to its owner, and a
      // Filter Gallery draft is discarded, not flushed: only its Apply commits it (PEWORK-261).
      discardFilterGalleryDraftsBeforeLayerCommand();
      const committedLayers = commitDirtyTool(false, undefined, { baseLayers: requestState.layers });
      if (committedLayers === null) return null;

      // A dirty commit can synchronously append its own history row. Capture the
      // resulting state, not the pre-flush render snapshot, for the async guard.
      const conversionState = getCurrentState();
      const bedrock = conversionState.layers[bedrockId];
      if (
        !isStoreMounted() ||
        isDocumentGestureOpen() ||
        hasPendingDirtyToolState() ||
        conversionState.documentId !== requestState.documentId ||
        conversionState.documentRevision !== requestState.documentRevision ||
        !bedrock?.isBedrock ||
        !layersDifferOnlyByPresentation(committedLayers, conversionState.layers)
      ) {
        return null;
      }

      // A filter with spatial spill such as Blur has no finite source bound in
      // the layer-operation model. Baking only the current frame would discard
      // pixels that a later canvas expansion should reveal, so keep that
      // operation on the editable Background until history can retain its full
      // footprint.
      if (
        bedrock.operations.some(
          (operation) => operation.enabled && operation.kind === 'filter' && operation.args.toolName === 'blur'
        )
      ) {
        console.error('Unable to convert a Background with a retained Blur operation');
        return null;
      }

      let pixels = bedrock.tmpCanvas ?? bedrock.bitmap;
      if (!pixels) return null;
      sourcePosition = { ...(bedrock.presentationBounds ?? bedrock.pos) };

      const hasVisibleRetainedOperations = bedrock.operations.some((operation) => operation.enabled);
      if (!bedrock.presentationBounds && hasVisibleRetainedOperations) {
        // Freeze the same retained operations the renderer displays. Include both
        // the full evaluated layer extent and the current frame: the frame is a
        // viewport, while filters can paint beyond the source edge into it.
        try {
          for (const operation of bedrock.operations) {
            if (!operation.enabled || operation.kind === 'affine-transform') continue;
            const refusal = canvasFilterRefusal(operation.args.toolName);
            if (refusal) {
              console.error(refusal);
              return null;
            }
          }

          const presentation = evaluatePresentation({
            position: bedrock.pos,
            sourceSize: { width: bedrock.pos.width, height: bedrock.pos.height },
            operations: retainedPresentationOperations(bedrock),
          });
          const frame = conversionState.documentFrame ?? documentFrameFromSize(conversionState.totalSize);
          const bounds = presentation.bounds;
          const left = frame.x - Math.ceil(frame.x - Math.min(frame.x, bounds.x));
          const top = frame.y - Math.ceil(frame.y - Math.min(frame.y, bounds.y));
          const right = frame.x + Math.ceil(Math.max(frame.x + frame.width, bounds.x + bounds.width) - frame.x);
          const bottom = frame.y + Math.ceil(Math.max(frame.y + frame.height, bounds.y + bounds.height) - frame.y);
          const rasterFrame = { x: left, y: top, width: right - left, height: bottom - top };
          const rasterSize = documentFrameSize(rasterFrame);
          assertWithinDocumentPixelBudget(rasterSize, 'Background layer conversion');
          rasterFrame.width = rasterSize.width;
          rasterFrame.height = rasterSize.height;
          rasterCanvas = createPresentationCanvas(rasterSize.width, rasterSize.height);
          const context = rasterCanvas.getContext('2d');
          if (!context) return null;
          if (!drawLayerSource(context as CanvasRenderingContext2D, bedrock, bedrock.pos, rasterFrame)) return null;

          pixels = rasterCanvas;
          sourcePosition = { ...rasterFrame };
          ownsBitmap = true;
        } catch (error) {
          console.error('Unable to materialize the Background layer presentation', error);
          return null;
        }
      } else {
        // A raster tool writes its newest pixels to tmpCanvas while the older
        // source bitmap remains attached for cache and replay purposes. The
        // renderer reads tmpCanvas first, so conversion must do the same.
        ownsBitmap = typeof (pixels as { close?: unknown }).close !== 'function';
      }

      let editArgs: ToolArgs | undefined;
      if (edit) {
        const edited = edit(pixels, sourcePosition);
        if (rasterCanvas && rasterCanvas !== edited?.canvas) retireCanvas(rasterCanvas);
        if (!edited) return null;
        rasterCanvas = edited.canvas;
        pixels = edited.canvas;
        ownsBitmap = true;
        editArgs = edited.args;
      }

      // Through `immutableRaster`, so the editable layer can never alias a
      // mutable surface. The request keeps the original pixels alive until this
      // copy settles; only a copy owned by this conversion may be closed on
      // refusal below.
      bitmap = await immutableRaster(pixels);
      if (rasterCanvas) {
        rasterCanvas.width = 0;
        rasterCanvas.height = 0;
        rasterCanvas = null;
      }

      const latestState = getCurrentState();
      const latestBedrock = latestState.layers[bedrockId];
      const timelineUnchanged =
        latestState.history === conversionState.history &&
        latestState.historyIndex === conversionState.historyIndex &&
        (latestState.branchRevision ?? 0) === (conversionState.branchRevision ?? 0);
      const documentGeometryUnchanged =
        latestState.totalSize.width === conversionState.totalSize.width &&
        latestState.totalSize.height === conversionState.totalSize.height &&
        documentFrameEquals(
          latestState.documentFrame ?? documentFrameFromSize(latestState.totalSize),
          conversionState.documentFrame ?? documentFrameFromSize(conversionState.totalSize)
        );
      if (
        !isStoreMounted() ||
        // Also a file that started opening during the copy: the Store would refuse the write and the copy would be adopted.
        refuseWhileDocumentGestureOpen() ||
        hasPendingDirtyToolState() ||
        latestState.documentId !== conversionState.documentId ||
        latestState.documentRevision !== conversionState.documentRevision ||
        !timelineUnchanged ||
        !documentGeometryUnchanged ||
        !latestBedrock?.isBedrock ||
        !layersDifferOnlyByPresentation(conversionState.layers, latestState.layers)
      ) {
        return null;
      }

      const source: ImageLayerSource = {
        kind: 'image',
        bitmap,
        name: latestBedrock.name,
        pos: { ...sourcePosition },
        isBedrock: false,
        fromBackground: true,
      };

      const converted = createLayerSource({
        layerId: bedrockId,
        layers: latestState.layers,
        source,
        issuedNames: namesInHistory(),
      });

      publicationHistory = latestState.history;
      _addLayer(
        converted,
        {
          layerId: bedrockId,
          layerName: converted.name,
          actionName: NEW_LAYER_ACTION,
          layerSource: source,
          ...(editArgs ? { args: editArgs } : {}),
        },
        undefined,
        latestState.layers
      );
      // One registration covers all three aliases the raster now has:
      // `layer.bitmap`, `layer.source.bitmap` and the entry's `layerSource.bitmap`.
      adopted = true;
      adoptLayerBitmaps([bitmap]);
      // No draw here: this render still holds the Background, whose raster the publication has just released. The
      // canvas keeps its last frame until the redraw that follows the new layer record.
      return converted;
    } finally {
      endWork();
      bedrockConversionClaimsRef.current.delete(claimKey);
      if (rasterCanvas) {
        rasterCanvas.width = 0;
        rasterCanvas.height = 0;
      }
      if (bitmap && !adopted) {
        if (publicationHistory && isPublishedImage(bedrockId, bitmap, publicationHistory)) {
          adoptLayerBitmaps([bitmap]);
        } else if (ownsBitmap) {
          (bitmap as ImageBitmap).close();
        }
      }
    }
  }

  return {
    createBlankLayer,
    createLayerFromBitmap,
    createLayerFromTool,
    replaceLayerSource,

    tempUpdateLayer,
    updateLayerByTool,
    nudgeLayerByKeyboard,
    commitDirtyTool,
    getLayersForAutosave,
    cancelLayerPreview,
    beginTextLayerEdit,

    removeLayer,

    updateLayer,
    setActiveLayer,
    toggleVisibility,
    moveLayerAfter,
    arrangeLayer,

    drawAllLayers,
    mergeAllLayers,
    convertBedrockLayer,
    applyDocumentCrop,
    applyCanvasSize,
    applyImageSize,
    publishSmallCapsTextDraftPreview,
    clearSmallCapsTextDraftPreview,
  };
};
