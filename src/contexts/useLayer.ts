import { useCallback, useEffect, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useStore } from './StoreContext.tsx';
import type { BitmapSource, Ctx2D, RectXY } from './general-types.ts';
import { useSetToolArgs } from './set-tool-args.ts';
import {
  isUnpromotedCropRasterLayer,
  isLayerBlendMode,
  type BlankLayerSource,
  type ImageLayerSource,
  type Layer,
  type LayerId,
  type LayerOperationArgs,
  type LayersRecord,
  type ToolLayerSource,
} from './layer-types.ts';
import {
  createLayerOperation,
  createAffineLayerOperation,
  createLayerSource,
  deriveLayerNameAndOrder,
  getSortedLayersArray,
  insertLayerRecordAfter,
} from './layer-utils.ts';
import { drawLayerSource, drawLayersToCanvas } from './layer-renderer.ts';
import { useDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { isDocumentGestureOpen } from '../hooks/document-gesture.ts';
import { assertWithinDocumentPixelBudget } from './raster-utils.ts';

import type { BlankImageParams, FileImageParams, FullArgs, ToolArgs, ToolName } from './tool-types.ts';
import {
  type CreatorToolParams,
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
import { isValidTextLayerGeometry } from './text-layer-edit.ts';
import { getActiveSelection, selectionPointPathsToContours } from '../util/selection.ts';
import {
  type ActionType,
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  MERGE_ACTION,
  NEW_LAYER_ACTION,
  REMOVE_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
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
import type { EraserToolArgs } from '../tools/eraser.ts';
import type { DodgeBurnToolArgs } from '../tools/dodgeBurn.ts';
import type { SpongeToolArgs } from '../tools/sponge.ts';
import type { HistoryItem, NewHistoryItem } from './history-types.ts';
import { createHistoryItem } from './history-utils.ts';
import { planHistoryAppend } from './history-append.ts';
import { derivedLayerPropertyPatch, isSetLayerPropertiesAction } from './history-adapter.ts';
import type { LayerPresentationRequest } from './layer-presentation.ts';
import {
  drawEvaluatedPresentation,
  evaluatePresentation,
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
} from './document-frame.ts';
import {
  documentAffineToLayerLocal,
  isIdentityAffineTransform,
  isTrapezoidOnlyTransform,
  normalizeTransformHistoryArgs,
  rotationAffineAroundPoint,
  rasterizeBounds,
  transformToolArgsToAffine,
  validateAffineTransform,
} from './affine-transform.ts';

type LayerDrawResult = 'rendered' | 'deferred' | 'failed';
type SmallCapsDraftPreviewResult = LayerDrawResult | 'unavailable' | 'overlay-deferred';
type SmallCapsEditLayerMode = 'preserve' | 'show-committed' | 'hide-committed';

const SMALL_CAPS_PRESENTATION_RETRY_BASE_DELAY_MS = 250;
const SMALL_CAPS_PRESENTATION_RETRY_MAX_DELAY_MS = 2_000;
const smallCapsDraftOnLastPaintByCanvas = new WeakMap<HTMLCanvasElement, boolean>();

export type LayerEditParams = {
  id?: LayerId | null;
  toolArgs: ToolArgs;
};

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

  if (isUnpromotedCropRasterLayer(layer)) {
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
};

/**
 * Extend only a legacy eraser brush-mode stroke from the previous preview.
 *
 * Incremental is allowed ONLY when:
 * - Both current and previous are eraser brush-mode (not pencil, not block)
 * - Flow is absent from both args: Flow-aware strokes need the original per-stroke alpha budget
 * - All raster-affecting settings are identical (lineWidth, alpha, hardness, spacing, color)
 * - Previous points are an exact prefix of current points
 * The shared endpoint is preserved so brush spacing/falloff remains continuous.
 * Any mismatch falls back to full processing.
 */
export const getIncrementalEraserArgs = (toolArgs: ToolArgs, previousToolArgs?: ToolArgs): EraserToolArgs | null => {
  if (toolArgs.toolName !== 'eraser' || !previousToolArgs || previousToolArgs.toolName !== 'eraser') return null;

  const current = toolArgs as EraserToolArgs;
  const previous = previousToolArgs as EraserToolArgs;

  // Only brush mode supports incremental
  if (current.mode !== 'brush' || previous.mode !== 'brush') return null;
  if (typeof current.flow === 'number' || typeof previous.flow === 'number') return null;

  // All raster-affecting settings must be identical
  if (
    current.lineWidth !== previous.lineWidth ||
    current.alpha !== previous.alpha ||
    current.flow !== previous.flow ||
    current.hardness !== previous.hardness ||
    current.spacing !== previous.spacing ||
    current.color !== previous.color
  ) {
    return null;
  }

  const currentSelection = current.selection;
  const previousSelection = previous.selection;
  if ((currentSelection === undefined) !== (previousSelection === undefined)) return null;
  if (currentSelection && previousSelection) {
    const currentContours = selectionPointPathsToContours(currentSelection.points);
    const previousContours = selectionPointPathsToContours(previousSelection.points);
    const currentMask = currentSelection.rasterMask;
    const previousMask = previousSelection.rasterMask;
    if (
      currentSelection.featherRadius !== previousSelection.featherRadius ||
      currentSelection.antiAlias !== previousSelection.antiAlias ||
      (currentMask === undefined) !== (previousMask === undefined) ||
      (currentMask !== undefined &&
        previousMask !== undefined &&
        (currentMask.x !== previousMask.x ||
          currentMask.y !== previousMask.y ||
          currentMask.width !== previousMask.width ||
          currentMask.height !== previousMask.height ||
          currentMask.data !== previousMask.data)) ||
      currentContours.length !== previousContours.length ||
      !currentContours.every(
        (contour, contourIndex) =>
          contour.length === previousContours[contourIndex]?.length &&
          contour.every(
            (point, pointIndex) =>
              point.x === previousContours[contourIndex]?.[pointIndex]?.x &&
              point.y === previousContours[contourIndex]?.[pointIndex]?.y
          )
      )
    ) {
      return null;
    }
  }

  const currentPoints = current.points;
  const previousPoints = previous.points;
  if (
    !currentPoints ||
    !previousPoints ||
    previousPoints.length === 0 ||
    currentPoints.length <= previousPoints.length
  ) {
    return null;
  }
  if (
    !previousPoints.every((point, index) => point.x === currentPoints[index]?.x && point.y === currentPoints[index]?.y)
  ) {
    return null;
  }

  // Preserve the shared endpoint (previousPoints.length - 1) so spacing/falloff is continuous
  return { ...current, points: currentPoints.slice(previousPoints.length - 1) };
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

function normalizeCommittedToolArgs(layer: Layer, args: ToolArgs): ToolArgs | object | null {
  args = normalizeToolArgs(args);
  if (!isTransformArgs(args)) return args;
  const retained = normalizeTransformHistoryArgs(args, layer.pos);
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
 */
function canvasFilterRefusal(candidateToolName: ToolName): Error | null {
  if (!findToolProcessor(candidateToolName)?.requiresCanvasFilter) return null;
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

/**
 * Returns the appended Dodge/Burn args only when tool name, exposure, range, size, hardness, and
 * the exact point prefix are unchanged. The shared endpoint is preserved to maintain continuity.
 */
function getIncrementalDodgeBurnArgs(prevArgs: ToolArgs | undefined, currArgs: ToolArgs): DodgeBurnToolArgs | null {
  if (!prevArgs || prevArgs.toolName !== currArgs.toolName) return null;
  if (!isDodgeBurnToolArgs(prevArgs) || !isDodgeBurnToolArgs(currArgs)) return null;

  const prev = prevArgs as DodgeBurnToolArgs;
  const curr = currArgs as DodgeBurnToolArgs;

  if (prev.exposure !== curr.exposure) return null;
  if (prev.range !== curr.range) return null;
  // Protect Tones switches the arithmetic, so a mid-stroke toggle cannot extend the old preview.
  if ((prev.protectTones === true) !== (curr.protectTones === true)) return null;
  if (prev.size !== curr.size) return null;
  if (prev.hardness !== curr.hardness) return null;

  const prevPoints = prev.points;
  const currPoints = curr.points;

  if (!Array.isArray(prevPoints) || !Array.isArray(currPoints)) return null;
  if (prevPoints.length === 0) return null;

  // Current points must start with the previous points as a prefix
  if (currPoints.length <= prevPoints.length) return null;

  // Check exact point prefix match
  for (let i = 0; i < prevPoints.length; i++) {
    const pp = prevPoints[i];
    const cp = currPoints[i];
    if (pp.x !== cp.x || pp.y !== cp.y) return null;
  }

  // Preserve shared endpoint: last point of prev === first new point of curr
  // This is already enforced by the prefix check above since the prefix includes the last point

  return { ...curr, points: currPoints.slice(prevPoints.length - 1) };
}

function isDodgeBurnToolArgs(args: ToolArgs): args is DodgeBurnToolArgs {
  return args.toolName === 'dodge' || args.toolName === 'burn';
}

/**
 * Returns the appended Sponge args only when tool name, mode, flow, vibrance, size, hardness, and
 * the exact point prefix are unchanged. The shared endpoint is preserved to maintain continuity.
 */
function getIncrementalSpongeArgs(prevArgs: ToolArgs | undefined, currArgs: ToolArgs): SpongeToolArgs | null {
  if (!prevArgs || prevArgs.toolName !== currArgs.toolName) return null;
  if (currArgs.toolName !== 'sponge') return null;

  const prev = prevArgs as SpongeToolArgs;
  const curr = currArgs as SpongeToolArgs;

  if (prev.mode !== curr.mode) return null;
  if (prev.flow !== curr.flow) return null;
  if (prev.vibrance !== curr.vibrance) return null;
  // Scene-linear switches the arithmetic, so a mid-stroke toggle cannot extend the old preview.
  if ((prev.sceneLinear === true) !== (curr.sceneLinear === true)) return null;
  if (prev.size !== curr.size) return null;
  if (prev.hardness !== curr.hardness) return null;

  const prevPoints = prev.points;
  const currPoints = curr.points;

  if (!Array.isArray(prevPoints) || !Array.isArray(currPoints)) return null;
  if (prevPoints.length === 0) return null;

  // Current points must start with the previous points as a prefix
  if (currPoints.length <= prevPoints.length) return null;

  // Check exact point prefix match
  for (let i = 0; i < prevPoints.length; i++) {
    const pp = prevPoints[i];
    const cp = currPoints[i];
    if (pp.x !== cp.x || pp.y !== cp.y) return null;
  }

  // Preserve shared endpoint: last point of prev === first new point of curr
  // This is already enforced by the prefix check above since the prefix includes the last point

  return { ...curr, points: currPoints.slice(prevPoints.length - 1) };
}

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

export const useLayers = () => {
  const [
    {
      canvasRef,
      getCurrentState,
      isStoreMounted,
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
      previewLayers: previewLayersRef,
      promoteLayerPresentation,
      publishRuntimePresentation,
      adoptLayerBitmaps: storeAdoptLayerBitmaps,
    },
    dispatch,
  ] = useStore();

  const setToolArgs = useSetToolArgs();
  const documentFrame = currentDocumentFrame ?? documentFrameFromSize(totalSize);
  const dpr = useDevicePixelRatio();
  const smallCapsDraftCanvasRef = useRef<OffscreenCanvas | HTMLCanvasElement | null>(null);
  const smallCapsDraftLayerIdRef = useRef<LayerId | null>(null);
  const smallCapsPresentationRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const smallCapsPresentationRetryAttemptRef = useRef(0);
  const bedrockConversionClaimsRef = useRef(new Set<string>());
  const keyboardNudgeContinuationRef = useRef<KeyboardNudgeContinuation | null>(null);
  const drawAllLayersRef = useRef<((reportFailure?: boolean) => LayerDrawResult) | null>(null);

  useEffect(
    () => () => {
      if (smallCapsPresentationRetryTimerRef.current !== null) {
        clearTimeout(smallCapsPresentationRetryTimerRef.current);
      }
      smallCapsPresentationRetryTimerRef.current = null;
      smallCapsPresentationRetryAttemptRef.current = 0;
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
  const adoptLayerBitmaps = (bitmaps: readonly BitmapSource[]) => {
    const distinct = [...new Set(bitmaps)];
    if (!distinct.length) return;
    storeAdoptLayerBitmaps(distinct);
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

  const _addLayer = (
    layer: Layer,
    historyItem: NewHistoryItem,
    newDocument?: {
      size: { width: number; height: number };
      hasUnsavedChanges: boolean;
      fileName: string;
    },
    currentLayers: LayersRecord = layers
  ) => {
    const entry = createHistoryItem(historyItem);
    if (newDocument) {
      previewLayersRef.current = {};
      dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: uuidv4(),
          history: [entry],
          updates: {
            layers: { [layer.id]: layer },
            activeLayerId: layer.id,
            deletedLayers: {},
            totalSize: { ...newDocument.size },
            documentFrame: documentFrameFromSize(newDocument.size),
            fileName: newDocument.fileName,
            hasImage: true,
            hasUnsavedChanges: newDocument.hasUnsavedChanges,
            selections: [],
            activeSelectionId: null,
            selectionDraft: { status: 'idle' },
            selectionCleared: null,
            selectionClipboard: null,
          },
        },
      });
      requestPresentation(layer);
      return;
    }

    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: insertLayerRecordAfter(currentLayers, layer, historyItem.insertAfterLayerId),
          activeLayerId: layer.id,
        },
        historyItem: entry,
      },
    });
    requestPresentation(layer);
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

  const createBlankLayer = (
    params: BlankImageParams,
    replaceDocument = false,
    insertAfterLayerId?: LayerId,
    newDocumentOptions: { hasUnsavedChanges?: boolean } = { hasUnsavedChanges: true }
  ) => {
    if ('size' in params && params.size.width > 0 && params.size.height > 0) {
      assertWithinDocumentPixelBudget(params.size, 'Document');
    }
    let currentLayers: LayersRecord;
    let currentState: ReturnType<typeof getCurrentState> | null = null;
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
        const committed = commitDirtyTool(false, undefined, { baseLayers: current.layers });
        if (committed === null) return;
        currentLayers = committed;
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
    const newLayer = createLayerSource({ layers: currentLayers, source, insertAfterLayerId: layerInsertionAnchor });

    _addLayer(
      newLayer,
      {
        layerId: newLayer.id,
        actionName: NEW_LAYER_ACTION,
        layerSource: source,
        ...(layerInsertionAnchor !== undefined ? { insertAfterLayerId: layerInsertionAnchor } : {}),
      },
      replaceDocument
        ? {
            size: 'size' in params ? params.size : { width: params.pos.width, height: params.pos.height },
            hasUnsavedChanges: newDocumentOptions.hasUnsavedChanges ?? true,
            fileName: '',
          }
        : undefined,
      currentLayers
    );
  };

  const createLayerFromBitmap = async (
    params: FileImageParams,
    replaceDocument = false,
    isCurrentRequest?: () => boolean
  ) => {
    // A document gesture owns its in-flight preview until its pointer-up/cancel
    // path decides whether to publish it. Do not let an append commit that draft
    // or change activeLayerId underneath the gesture.
    if (!replaceDocument && isDocumentGestureOpen()) return false;

    const requestState = getCurrentState();
    const requestDocumentId = requestState.documentId;
    const requestDocumentRevision = requestState.documentRevision;
    if (!replaceDocument) {
      // Staged tool state belongs to this render, but cache-only publications may
      // have advanced the live layer records. Admit only the logical snapshot and
      // commit onto the live record so unrelated caches are preserved.
      const renderIsCurrent = renderSnapshotIsCurrent(requestState);
      if (
        !isStoreMounted() ||
        requestState.documentId !== documentId ||
        requestState.documentRevision !== documentRevision ||
        (!renderIsCurrent && hasPendingDirtyToolState())
      ) {
        return false;
      }
      // When the render is stale but there is no staged tool work, the dirty
      // commit would be a no-op. Skip that stale closure and let the append below
      // use the live layer record after raster materialization. A staged preview
      // still requires a current render because its writer publishes a full map.
      if (renderIsCurrent && commitDirtyTool(false, undefined, { baseLayers: requestState.layers }) === null)
        return false;
    }

    const ownsMaterializedBitmap = typeof (params.bitmap as { close?: unknown }).close !== 'function';
    const bitmap = await immutableRaster(params.bitmap);
    const latestState = getCurrentState();
    const requestIsCurrent =
      latestState.documentId === requestDocumentId && latestState.documentRevision === requestDocumentRevision;
    if (
      !isStoreMounted() ||
      (isCurrentRequest && !isCurrentRequest()) ||
      (!replaceDocument && (!requestIsCurrent || isDocumentGestureOpen()))
    ) {
      if (ownsMaterializedBitmap) (bitmap as ImageBitmap).close();
      return false;
    }

    // Bitmap preparation yields, so the render snapshot captured when the request
    // started may no longer be the document's layer set. Rebase the create against
    // the dispatcher's synchronous state immediately before publishing its history
    // row; otherwise two successful imports can append both entries while the
    // second full layer-map update erases the first layer.
    const currentLayers = replaceDocument ? {} : latestState.layers;
    const source: ImageLayerSource = {
      kind: 'image',
      ...params,
      bitmap,
    };
    const newLayer = createLayerSource({ layers: currentLayers, source });

    _addLayer(
      newLayer,
      {
        layerId: newLayer.id,
        actionName: NEW_LAYER_ACTION,
        layerSource: source,
      },
      replaceDocument
        ? {
            size: params.isBedrock ? params.size : { width: params.pos.width, height: params.pos.height },
            hasUnsavedChanges: false,
            fileName: params.name ?? '',
          }
        : undefined,
      currentLayers
    );
    // One registration covers all three aliases the raster now has: `layer.bitmap`,
    // `layer.source.bitmap` (the `source` object is stored verbatim on the layer) and
    // the live history entry's `layerSource.bitmap`. They are the same object, and
    // `trackPublished` keys on a `Set`.
    adoptLayerBitmaps([source.bitmap]);
    return true;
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

    const newLayer = createLayerSource({ layers: currentLayers, source, backingScale });
    return { newLayer, source };
  };

  const createLayerFromTool = (sourceArgs: Optional<FullArgs, 'pos'>) => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      isDocumentGestureOpen() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(current)
    ) {
      return null;
    }
    const currentLayers = current.layers;
    const { newLayer, source } = buildLayerFromTool(sourceArgs, dpr, currentLayers);

    // `_addLayer` publishes the layer and requests its presentation cache.
    _addLayer(
      newLayer,
      {
        layerId: newLayer.id,
        actionName: NEW_LAYER_ACTION,
        layerSource: source,
      },
      undefined,
      currentLayers
    );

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
      name: rebuilt.name,
      source: rebuilt.source,
      pos: { ...rebuilt.pos },
      bitmap: rebuilt.bitmap,
      tmpCanvas: rebuilt.tmpCanvas,
      presentationBounds: null,
    };
  };

  const replaceLayerSource = (id: LayerId, source: EditableToolLayerSource): Layer | null => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      isDocumentGestureOpen() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(current)
    ) {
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

    delete previewLayersRef.current[id];
    const item = {
      layerId: id,
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      args: { source: nextLayer.source },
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
        currentFrame: current.documentFrame ?? documentFrameFromSize(current.totalSize),
        currentLayer: layer,
      });
    } catch (error) {
      console.error('Unable to plan durable history for a layer source edit', error);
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
    return nextLayer;
  };

  const updateLayerByTool = async ({
    id = activeLayerId,
    toolArgs: inputToolArgs,
  }: LayerEditParams): Promise<boolean> => {
    let ownsStagedPreview = false;
    const refuse = () => {
      const current = getCurrentState();
      if (
        id &&
        current.documentId === documentId &&
        current.documentRevision === documentRevision &&
        (ownsStagedPreview || previewLayersRef.current[id])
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

    // Same reason as the lock above, and checked here for the same reason: `updateLayerByTool` is
    // the function that appends the `TOOL_ACTION` history entry, so a tool refused only at the
    // pixel write would still get a history state with no pixel change behind it.
    const refusal = canvasFilterRefusal(toolArgsToolName);
    if (refusal) {
      console.error(refusal);
      return refuse();
    }

    // Whole-document merging is not a transparent step inside a tool, and there is
    // no processor flag that asks for one: `mergeAllLayers` below is reached by the
    // user pressing `Merge all` in `ToolbarsRight/Move/Reposition.tsx` or
    // `ToolbarsRight/Colors/Color.tsx`, and a tool that genuinely needs the
    // flattened raster calls it explicitly. What was removed here was a branch that
    // only two tests could reach, by mutating the `toolProcessors` record at
    // runtime — a branch nothing verified.

    // should mark layer dirty
    if (!tempUpdateLayer({ id, toolArgs })) return refuse();
    ownsStagedPreview = true;
    // should pick that dirty later and do all hardening. `id` is the ownership scope: this
    // function records ONE `TOOL_ACTION` entry, for ONE layer, so no other layer's pixels may
    // ride out in the record it is about to publish.
    //
    // Nothing between preview creation and dispatch awaits, so no event can interleave inside this
    // window. The synchronous store may still contain a presentation-only publication from a prior
    // event; `renderSnapshotIsCurrent` admits that case, and the owned commit is rebased onto the
    // latest layer record below so caches on unrelated layers are preserved.
    const committedLayers = commitDirtyTool(true, id, { baseLayers: initialState.layers });
    if (committedLayers === null) return refuse();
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
    // keep the current cache while publishing the new logical operation.
    const keepsSourceRaster =
      processor.commit === 'layer-operation' ||
      processor.commit === 'geometry' ||
      (isTransformArgs(toolArgs) && toolArgs.trapezoid === 0);
    const committedLayerWithCurrentCache = keepsSourceRaster
      ? { ...committedLayer, bitmap: latestLayer.bitmap }
      : committedLayer;
    // Merge the owned edit onto the live record so unrelated presentation-cache
    // publications that landed during this synchronous window are preserved.
    const outgoingLayers = { ...latestState.layers, [id]: committedLayerWithCurrentCache };
    const committedArgs = normalizeCommittedToolArgs(committedLayerWithCurrentCache, toolArgs);
    if (!committedArgs) return refuse();
    const item = { layerId: id, actionName: TOOL_ACTION, args: committedArgs } as const;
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
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { layers: outgoingLayers },
        historyItem: planned?.entry ?? createHistoryItem(item),
        durableEntry: planned?.durableEntry,
        ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
      },
    });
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
    }: { preservePreviewState?: boolean; baseLayers?: LayersRecord } = {}
  ): LayersRecord | null => {
    const requestState = getCurrentState();
    const requestIsCurrentDocument =
      requestState.documentId === documentId && requestState.documentRevision === documentRevision;
    if (!isStoreMounted() || !requestIsCurrentDocument) return null;
    const baseLayers = requestIsCurrentDocument ? requestState.layers : requestedBaseLayers;
    // can be run safely if no dirty layer

    // special case
    // A scoped commit of another tool's preview (Invert runs without becoming the current tool) is
    // not a text commit, and taking this branch would return before that preview is consumed.
    const ownedToolName = ownedLayerId ? previewLayersRef.current[ownedLayerId]?.toolArgs?.toolName : undefined;
    const isForeignScopedCommit = ownedToolName !== undefined && ownedToolName !== 'text';
    if (toolName === 'text' && !isForeignScopedCommit /* || toolName === 'crop'*/) {
      const args = currentArgsRef.current as TextToolArgs & ToolArgs;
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
        const replaced = replaceLayerSource(activeLayer.id, {
          kind: 'tool',
          args: replacementArgs,
          pos: { ...originalPos },
        });
        if (!replaced) return null;

        const { editingLayerId, ...persistedArgs } = args;
        void editingLayerId;
        const cleared = clearTextDraftArgs(persistedArgs);
        if (setToolArgs) setToolArgs(cleared);
        else currentArgsRef.current = cleared;
        clearOverlay();
        return { ...baseLayers, [activeLayer.id]: replaced };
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
        else currentArgsRef.current = closed;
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
        else currentArgsRef.current = discarded;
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
        else currentArgsRef.current = cleared;
        clearOverlay();
        return baseLayers;
      }
      if (activeLayer?.source?.kind === 'tool' && activeLayer.source.args.toolName === 'text') {
        const measuredRect = calculateNewRect(args, canvasRef, totalSize) ?? args.rect;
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
          const replaced = replaceLayerSource(activeLayer.id, source);
          if (!replaced) return null;

          const { editingLayerId, ...persistedArgs } = args;
          void editingLayerId;
          const cleared = clearTextDraftArgs(persistedArgs);
          if (setToolArgs) setToolArgs(cleared);
          else currentArgsRef.current = cleared;
          clearOverlay();
          return { ...baseLayers, [activeLayer.id]: replaced };
        }
      }
      if (requestedLayerId) return null;

      const { editingLayerId, ...persistedArgs } = args;
      void editingLayerId;
      const layer = createLayerFromTool({ args: { ...persistedArgs, placeholderUntouched: false } });
      if (!layer) return null;
      const cleared = clearTextDraftArgs(persistedArgs);
      if (setToolArgs) {
        setToolArgs(cleared);
      } else {
        currentArgsRef.current = cleared;
      }
      return { ...baseLayers, [layer.id]: layer };
    }

    const committedLayers = { ...baseLayers } as LayersRecord;
    let hasPreviewLayers = false;
    // Keyed by layer id so the record that is actually published is the one that
    // asks for a cache promotion.
    const pendingPresentations = new Map<LayerId, Layer>();

    const pendingToolEdits: Array<{ layerId: LayerId; args: ToolArgs | object }> = [];
    for (const [id, preview] of Object.entries(previewLayersRef.current)) {
      // The ownership scope, ahead of the publication boundary below: a preview the caller does
      // not own is still a draft, and a draft the caller did not stage must not become published
      // state on this caller's history entry.
      if (ownedLayerId && id !== ownedLayerId) continue;
      // The publication boundary, not a second copy of the preview guard: `commitDirtyTool` is
      // reached from the tool switch, the merge and the new-document paths as well as from
      // `updateLayerByTool`, so this is where a preview that no longer renders stops becoming a
      // published layer and a history state.
      const previewToolName = (preview.toolArgs as ToolArgs | undefined)?.toolName;
      const previewRefusal = previewToolName ? canvasFilterRefusal(previewToolName) : null;
      if (previewRefusal) {
        console.error(previewRefusal);
        continue;
      }
      const liveLayer = baseLayers[id];
      if (!liveLayer) {
        if (!preservePreviewState) delete previewLayersRef.current[id];
        continue;
      }
      if (
        preview.toolArgs &&
        (!preview.baseLayer ||
          !sameLayerMaterializationInputs(preview.baseLayer, liveLayer) ||
          isLayerLocked(liveLayer))
      ) {
        console.error('Unable to commit a tool preview after its layer inputs or lock state changed');
        if (!preservePreviewState) delete previewLayersRef.current[id];
        continue;
      }
      const previewToolArgs = preview.toolArgs as ToolArgs | undefined;
      const previewProcessor = previewToolName ? findToolProcessor(previewToolName) : null;
      const retainsSourceRaster =
        previewProcessor?.commit === 'layer-operation' ||
        previewProcessor?.commit === 'geometry' ||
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
      hasPreviewLayers = true;
      if (preview.toolArgs) {
        const committedArgs = normalizeCommittedToolArgs(layer, preview.toolArgs);
        if (committedArgs) pendingToolEdits.push({ layerId: id, args: committedArgs });
      }
      if (layer.tmpCanvas) pendingPresentations.set(id, layer);
    }
    // Autosave snapshots preserve previews because they return layers without publishing history.
    if (!preservePreviewState) {
      if (ownedLayerId) delete previewLayersRef.current[ownedLayerId];
      else previewLayersRef.current = {};
    }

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
          dispatch({
            type: 'COMMIT_DOCUMENT_EDIT',
            payload: {
              ...(index === 0 ? { updates: { layers: committedLayers } } : {}),
              historyItem: planned?.entry ?? createHistoryItem(item),
              durableEntry: planned?.durableEntry,
              ...(planned ? { durableDiagnostics: planned.diagnostics } : {}),
            },
          });
        }
      }
    }
    // Promotion is requested after publication. A deferred caller publishes the
    // same records in this tick, and the store re-checks the canvas identity
    // before a promotion can reach a layer.
    if (!preservePreviewState) {
      requestPresentations(pendingPresentations.values());
    }
    return committedLayers;
  };

  const getLayersForAutosave = (): LayersRecord | null => {
    if (toolName !== 'text') return commitDirtyTool(true, undefined, { preservePreviewState: true });

    // Serialize the live text editor as a layer snapshot without committing or closing it.
    const args = currentArgsRef.current;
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
      const measuredRect = calculateNewRect(args, canvasRef, totalSize) ?? args.rect;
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

  const getCurrentLayerWriteState = () => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
      current.documentId !== documentId ||
      current.documentRevision !== documentRevision ||
      isDocumentGestureOpen()
    ) {
      return null;
    }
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
    const layer = current.layers[id];
    if (!layer) return;
    if (
      (actionName === SET_LAYER_OPACITY_ACTION ||
        actionName === SET_LAYER_FILL_OPACITY_ACTION ||
        actionName === SET_LAYER_BLEND_MODE_ACTION) &&
      (layer.isBedrock || isLayerLocked(layer))
    ) {
      return;
    }
    if (actionName === SET_LAYER_BLEND_MODE_ACTION && !isLayerBlendMode(patch.blendMode)) return;
    if (
      actionName === SET_LAYER_FILL_OPACITY_ACTION &&
      (typeof patch.fillOpacity !== 'number' ||
        !Number.isFinite(patch.fillOpacity) ||
        patch.fillOpacity < 0 ||
        patch.fillOpacity > 1)
    ) {
      return;
    }
    if (
      (actionName === LOCK_LAYER_ACTION && patch.locked !== true) ||
      (actionName === UNLOCK_LAYER_ACTION && patch.locked !== false) ||
      ((actionName === LOCK_LAYER_ACTION || actionName === UNLOCK_LAYER_ACTION) && layer.isBedrock)
    ) {
      return;
    }
    if (actionName === LOCK_LAYER_ACTION && activeTextEditArgs()) {
      return;
    }
    const item = { layerId: id, actionName, args: patch };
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
    // commit and not revert. Falls back to the caller's patch only when the
    // derivation refused, which keeps the pre-derivation behaviour for a
    // malformed rename.
    const runtimePatch = derivedLayerPropertyPatch(planned?.durableEntry) ?? patch;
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

  const setActiveLayer = (id?: LayerId | null) => dispatch({ type: 'SET_ACTIVE_LAYER', payload: id ?? null });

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
  function tempUpdateLayer({ id = activeLayerId, toolArgs: inputToolArgs }: LayerEditParams): boolean {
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
    const preview = previewLayersRef.current[id];
    const previewBaseLayer = preview?.baseLayer ?? layer;

    // A `ctx.filter` assignment the engine discards leaves the layer unchanged, so the tool is
    // refused here rather than previewed as a no-op that `commitDirtyTool` later records. Above
    // the `commit` branches because the flag belongs to the tool, not to how it commits, and the
    // live-slider bars (Blur, Colors, Levels) reach the preview through this function alone.
    if (processor.requiresCanvasFilter) {
      const refusal = canvasFilterRefusal(toolArgsToolName);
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
        const transform = transformToolArgsToAffine(toolArgs, layer.pos);
        if (!transform) return false;
        const previewLayer = {
          ...layer,
          operations: [...layer.operations, createAffineLayerOperation(transform)],
          tmpCanvas: null,
          presentationBounds: null,
        };
        previewLayersRef.current[id] = { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs };
        drawAllLayers();
        return true;
      } catch (error) {
        console.error(error);
        return false;
      }
    }

    if (processor.commit === 'layer-operation') {
      const previewLayer = {
        ...layer,
        operations: [...layer.operations, createLayerOperation(toolArgs as LayerOperationArgs)],
        tmpCanvas: null,
        presentationBounds: null,
      };
      previewLayersRef.current[id] = { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs };
      drawAllLayers();
      return true;
    }

    if (processor.commit === 'geometry') {
      const { move, resize } = toolArgs as RepositionToolArgs;
      const positionPatch = resize ?? move;
      if (!positionPatch) return false;
      const previewLayer = {
        ...layer,
        pos: { ...layer.pos, ...positionPatch },
        tmpCanvas: null,
        presentationBounds: null,
      };
      previewLayersRef.current[id] = { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs };
      drawAllLayers();
      return true;
    }

    // Check for incremental eraser brush-mode
    let incrementalEraserArgs: EraserToolArgs | null = null;
    let canIncrementalEraser = false;
    if (toolArgs.toolName === 'eraser' && preview?.layer.tmpCanvas) {
      incrementalEraserArgs = getIncrementalEraserArgs(toolArgs, preview.toolArgs);
      canIncrementalEraser = incrementalEraserArgs !== null;
    }

    // Check for incremental dodge/burn
    let incrementalDodgeBurnArgs: DodgeBurnToolArgs | null = null;
    if (
      !canIncrementalEraser &&
      (toolArgs.toolName === 'dodge' || toolArgs.toolName === 'burn') &&
      preview?.layer.tmpCanvas
    ) {
      incrementalDodgeBurnArgs = getIncrementalDodgeBurnArgs(preview.toolArgs, toolArgs);
    }
    const canIncrementalDodgeBurn = incrementalDodgeBurnArgs !== null;

    // Check for incremental sponge
    let incrementalSpongeArgs: SpongeToolArgs | null = null;
    if (
      !canIncrementalEraser &&
      !canIncrementalDodgeBurn &&
      toolArgs.toolName === 'sponge' &&
      preview?.layer.tmpCanvas
    ) {
      incrementalSpongeArgs = getIncrementalSpongeArgs(preview.toolArgs, toolArgs);
    }
    const canIncrementalSponge = incrementalSpongeArgs !== null;

    const processorLayer =
      canIncrementalEraser || canIncrementalDodgeBurn || canIncrementalSponge ? preview!.layer : layer;
    const bitmap =
      canIncrementalEraser || canIncrementalDodgeBurn || canIncrementalSponge
        ? preview!.layer.tmpCanvas
        : (layer.tmpCanvas ?? layer.bitmap);
    if (!bitmap && (processor.commit === 'raster' || !processor.creator)) {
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
    let input: ReturnType<typeof stageProcessorInputForTool> | null;
    try {
      input = bitmap ? stageProcessorInputForTool(processorLayer, bitmap, processor) : null;
      const processorParams: ProcessorToolParams | CreatorToolParams = input
        ? ({ bitmap: input.bitmap, size: input.rasterSize } as ProcessorToolParams)
        : ({ size: layer.pos } as CreatorToolParams);
      // Pass previousCanvas only for the legacy incremental eraser brush-mode path.
      if (canIncrementalEraser && preview?.layer.tmpCanvas) {
        (processorParams as ProcessorToolParams).previousCanvas = preview.layer.tmpCanvas;
      }
      // Pass previousCanvas for incremental dodge/burn
      if (canIncrementalDodgeBurn && preview?.layer.tmpCanvas) {
        (processorParams as ProcessorToolParams).previousCanvas = preview.layer.tmpCanvas;
      }
      // Pass previousCanvas for incremental sponge
      if (canIncrementalSponge && preview?.layer.tmpCanvas) {
        (processorParams as ProcessorToolParams).previousCanvas = preview.layer.tmpCanvas;
      }
      result = processor.imageProcessor(processorParams)(
        incrementalEraserArgs ?? incrementalDodgeBurnArgs ?? incrementalSpongeArgs ?? toolArgs
      );
    } catch (error) {
      console.error(error);
      return false;
    }

    const [canvas, positionPatch] = result;

    // Trapezoid transforms use the same raster boundary as pixel processors even though the
    // shared processor registry labels them `affine-operation` for ordinary transforms. Replay
    // already routes this branch through `applyRasterTool`; the live preview must publish the
    // same baked bounds and drop the retained operations or undo/redo will diverge.
    const rasterBoundary = processor.commit === 'raster' || (isTransformArgs(toolArgs) && toolArgs.trapezoid !== 0);
    const bakedPresentation = rasterBoundary && input !== null && input.presentationIsBaked;
    const publishedPosition = bakedPresentation && input ? input.bounds : layer.pos;
    const previewLayer = {
      ...layer,
      pos: positionPatch ? { ...publishedPosition, ...positionPatch } : { ...publishedPosition },
      ...(bakedPresentation ? { operations: operationsRetainedAfterBake(layer) } : {}),
      ...(processor.commit === 'raster' || (isTransformArgs(toolArgs) && toolArgs.trapezoid !== 0)
        ? { source: undefined }
        : {}),
      tmpCanvas: canvas,
      presentationBounds: null,
    };
    previewLayersRef.current[id] = { layer: previewLayer, baseLayer: previewBaseLayer, toolArgs };

    drawAllLayers();
    return true;
  }

  function cancelLayerPreview(id = activeLayerId) {
    if (id) delete previewLayersRef.current[id];
    drawAllLayers();
  }

  const beginTextLayerEdit = (id: LayerId) => {
    const layer = layers[id];
    if (!layer || isLayerLocked(layer)) return;
    previewLayersRef.current[id] = {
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
    };
    drawAllLayers();
  };

  const drawAllLayers = useCallback(
    (reportFailure = true): LayerDrawResult => {
      const canvas = canvasRef.current;
      if (!canvas) return 'deferred';

      const setDevPaintState = (source: 'pending' | 'rendering' | 'durable' | 'legacy' | 'failed', cursor: number) => {
        if (!import.meta.env.DEV) return;
        if (canvas.dataset.presentationPaintSource !== source) canvas.dataset.presentationPaintSource = source;
        const cursorValue = String(cursor);
        if (canvas.dataset.presentationPaintCursor !== cursorValue)
          canvas.dataset.presentationPaintCursor = cursorValue;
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
      // Live gestures stay on the legacy base: incremental tools depend on the
      // preview layer's temporary canvas and are published only after commit.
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
          if (smallCapsPresentationRetryTimerRef.current !== null) {
            clearTimeout(smallCapsPresentationRetryTimerRef.current);
          }
          smallCapsPresentationRetryTimerRef.current = null;
          smallCapsPresentationRetryAttemptRef.current = 0;
          smallCapsDraftOnLastPaintByCanvas.set(
            canvas,
            previewLayerIds.some((id) => previewLayersRef.current[id]?.previewType === 'small-caps-text-draft')
          );
          setDevPaintState(durableProjection ? 'durable' : 'legacy', durableProjection?.historyCursor ?? historyIndex);
          return 'rendered';
        } else {
          setDevPaintState('failed', durableProjection?.historyCursor ?? historyIndex);
          if (reportFailure) console.error('Unable to publish runtime layer presentation');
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
            previewLayersRef.current[editingLayerId] = {
              layer: {
                ...layer,
                visible: false,
                bitmap: null,
                tmpCanvas: null,
                presentationBounds: null,
              },
              toolArgs: undefined,
            };
            changed = true;
          }
        } else if (layer && editLayerMode === 'show-committed' && preview) {
          delete previewLayersRef.current[editingLayerId];
          changed = true;
        } else if (preview && layer && preview.layer.tmpCanvas === smallCapsDraftCanvasRef.current) {
          previewLayersRef.current[editingLayerId] = {
            layer: {
              ...layer,
              visible: false,
              bitmap: null,
              tmpCanvas: null,
              presentationBounds: null,
            },
            toolArgs: undefined,
          };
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
      measuredRect = calculateNewRect({ ...args, rect: candidateRect }, canvasRef, totalSize) ?? candidateRect;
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
    previewLayersRef.current[layerId] = {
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
    };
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

  const applyDocumentCrop = (rect: { x1: number; y1: number; x2: number; y2: number }, angle = 0): boolean => {
    const current = getCurrentState();
    if (
      !isStoreMounted() ||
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
    // this one because a crop here keeps the pixels instead of discarding them.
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
    const transform =
      angle === 0
        ? undefined
        : rotationAffineAroundPoint((-angle * Math.PI) / 180, {
            x: nextFrame.x + nextFrame.width / 2,
            y: nextFrame.y + nextFrame.height / 2,
          });
    const documentTransform = transform && !isIdentityAffineTransform(transform) ? transform : undefined;
    if (!documentTransform && documentFrameEquals(currentFrame, nextFrame)) return false;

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
      // Cropping is a legacy document edit. If its optional durable plan fails,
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
    dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          documentFrame: nextFrame,
          totalSize: documentFrameSize(nextFrame),
          ...(documentTransform ? { layers: nextLayers } : {}),
        },
        historyItem: entry,
        ...(planned ? { durableEntry: planned.durableEntry, durableDiagnostics: planned.diagnostics } : {}),
      },
    });
    return true;
  };

  async function mergeLayers(name: string): Promise<Layer | null> {
    if (!isStoreMounted() || isDocumentGestureOpen()) return null;
    const requestState = getCurrentState();
    if (
      requestState.documentId !== documentId ||
      requestState.documentRevision !== documentRevision ||
      !renderSnapshotIsCurrent(requestState) ||
      renderSelector.source === 'pending'
    ) {
      return null;
    }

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
    if (!canvas) return null;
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
      });

      const newLayers = { [layer.id]: layer } as LayersRecord;
      dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: newLayers, activeLayerId: layer.id },
          historyItem: createHistoryItem({
            layerId: layer.id,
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
    return mergeLayers('Merged Layer');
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
   * Refused unless the backing layer is the entire stack. Both layer constructors
   * place a created layer at `maxOrder + 1` (`createLayerSource` in the live path,
   * `sourceToRuntimeLayer` in the durable one), so converting under any other layer
   * would stack an opaque copy of the whole frame on top of it — and do so
   * identically on every replay, which is what makes this a rule rather than a
   * nicety. Widening it needs a stacking seam this one action does not have: either
   * a second `REORDER_ACTION` entry, or a source-edit operation that admits a
   * raster, which `replace-layer-source` deliberately does not.
   */
  async function convertBedrockLayer(id?: LayerId | null): Promise<Layer | null> {
    const bedrockId = id ?? activeLayerId ?? undefined;
    if (!bedrockId || !isStoreMounted() || isDocumentGestureOpen()) return null;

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
      !requestLayer.visible ||
      Object.keys(requestState.layers).length !== 1
    ) {
      return null;
    }

    // A replacement may reuse both ids; revision-scoping keeps an outgoing async raster from
    // blocking a conversion against the replacement's live pixels.
    const claimKey = `${requestState.documentId}:${requestState.documentRevision}:${bedrockId}`;
    if (bedrockConversionClaimsRef.current.has(claimKey)) return null;
    bedrockConversionClaimsRef.current.add(claimKey);

    let bitmap: ImageLayerSource['bitmap'] | null = null;
    let ownsBitmap = false;
    let adopted = false;
    let rasterCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
    let sourcePosition: Layer['pos'] | null = null;
    try {
      // Flush a completed preview before capturing the source pixels. An open
      // gesture was refused above because its draft still belongs to its owner.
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
        Object.keys(conversionState.layers).length !== 1 ||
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
        isDocumentGestureOpen() ||
        hasPendingDirtyToolState() ||
        latestState.documentId !== conversionState.documentId ||
        latestState.documentRevision !== conversionState.documentRevision ||
        !timelineUnchanged ||
        !documentGeometryUnchanged ||
        Object.keys(latestState.layers).length !== 1 ||
        !latestBedrock?.isBedrock ||
        !layersDifferOnlyByPresentation(conversionState.layers, latestState.layers)
      ) {
        return null;
      }

      const source: ImageLayerSource = {
        kind: 'image',
        bitmap,
        name: latestBedrock.name,
        pos: { ...sourcePosition! },
        isBedrock: false,
      };

      const converted = createLayerSource({ layerId: bedrockId, layers: latestState.layers, source });

      _addLayer(
        converted,
        { layerId: bedrockId, actionName: NEW_LAYER_ACTION, layerSource: source },
        undefined,
        latestState.layers
      );
      // One registration covers all three aliases the raster now has:
      // `layer.bitmap`, `layer.source.bitmap` and the entry's `layerSource.bitmap`.
      adoptLayerBitmaps([bitmap]);
      adopted = true;
      drawAllLayers();
      return converted;
    } finally {
      bedrockConversionClaimsRef.current.delete(claimKey);
      if (rasterCanvas) {
        rasterCanvas.width = 0;
        rasterCanvas.height = 0;
      }
      if (bitmap && ownsBitmap && !adopted) (bitmap as ImageBitmap).close();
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
    publishSmallCapsTextDraftPreview,
    clearSmallCapsTextDraftPreview,
  };
};
