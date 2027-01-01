import type { Selection, Size } from './general-types.ts';
import type { DocumentFrameHistoryArgs, HistoryItem } from './history-types.ts';
import {
  cloneDocumentFrame,
  documentFrameFromSize,
  documentFrameSize,
  isValidDocumentFrame,
  type DocumentFrame,
} from './document-frame.ts';
import {
  createAffineLayerOperation,
  createLayerOperation,
  createInsertionAnchors,
  insertLayerRecordAfter,
  reorderLayers,
  withRecordedName,
} from './layer-utils.ts';
import {
  isUnpromotedCropRasterLayer,
  isLayerBlendMode,
  isToolSourceRematerializedAtBounds,
  type Layer,
  type LayerId,
  type LayerOperationArgs,
  type LayerSource,
  type LayersRecord,
} from './layer-types.ts';
import type { NewBedrockSize, ToolArgs } from './tool-types.ts';
import { commitKindForArgs, type ToolProcessorDefinition } from '../tools/toolProcessors.ts';
import { selectionsAfterToolArgs } from '../tools/moveSelection.ts';
import { classifyHistoryProcessor } from '../tools/historyProcessorClassification.ts';
import type { ActionType } from '../util/constants.ts';
import { requireCanvasFilter } from '../util/canvas-filter.ts';
import type { RepositionToolArgs } from '../tools/reposition.ts';
import { imageSizeRefusal, isResampleMethod, resizeLayers, resizeOrigin, type SkippedResize } from './image-size.ts';
import { clipLayersToFrame } from './delete-cropped.ts';
import type { RasterFrame } from './raster-frame.ts';
import {
  isResolutionChange,
  recordedResolutionChange,
  resolutionBaseline,
  type DocumentResolution,
} from './document-resolution.ts';
import {
  getTransformFromHistoryArgs,
  isTrapezoidOnlyTransform,
  type AffineTransform,
  type RetainedTransformHistoryArgs,
} from './affine-transform.ts';
import {
  activeSelectionIdFromSnapshot,
  cloneSelection,
  deriveSelectionBaseline,
  isValidLegacySelectionSnapshot,
  type SelectionHistoryArgs,
} from './selection-baseline.ts';
import { documentAffineToLayerLocal, isIdentityAffineTransform, validateAffineTransform } from './affine-transform.ts';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  MERGE_ACTION,
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REMOVE_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  RENAME_LAYER_ACTION,
  REORDER_ACTION,
  SELECTION_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_DOCUMENT_RESOLUTION_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  SHOW_LAYER_ACTION,
  TOOL_ACTION,
  UNLOCK_LAYER_ACTION,
} from '../util/constants.ts';

/**
 * A history entry this replay refused to apply.
 *
 * The refusal itself is the correct behaviour — a malformed entry is skipped
 * rather than allowed to corrupt the replayed state — but a skip is a silent
 * loss of a user edit unless something reports it, and HANDOFF.md §98 makes the
 * console the app's only error channel. Collected rather than logged at the
 * throw site because `replayHistory` runs on every undo, redo and history-panel
 * click, and these catches sit inside the per-item loop: logging per item turns
 * one refused entry into one line per navigation, repeated forever. The caller
 * reports the whole set once per replay.
 */
export type ReplayDiagnostic = Readonly<{
  historyId?: string;
  actionName?: ActionType;
  code:
    | 'canvas-filter-unsupported'
    | 'invalid-affine-transform'
    | 'invalid-layer-blend-mode'
    | 'invalid-document-transform'
    | 'invalid-layer-opacity'
    | 'invalid-layer-fill-opacity'
    | 'invalid-layer-source'
    | 'invalid-selection-snapshot';
  error: unknown;
}>;

/**
 * A raster processor threw while replaying one history entry. Replay is not skipped past it: a tool
 * that cannot reproduce its stored pixels (a filter stack this build does not know, for one) fails
 * the whole navigation, which leaves the document as it was. This names the entry that failed,
 * which need not be the navigation's target, so the failure can be reported against it. The
 * message is the processor's own; `cause` is its error.
 */
export class HistoryReplayEntryError extends Error {
  readonly historyId: string;
  readonly actionName: ActionType;

  constructor(historyId: string, actionName: ActionType, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'HistoryReplayEntryError';
    this.historyId = historyId;
    this.actionName = actionName;
  }
}

export type HistoryReplayResult = {
  layers: LayersRecord;
  totalSize: Size;
  documentFrame: DocumentFrame;
  documentResolution: DocumentResolution;
  selections: Selection[];
  activeSelectionId: string | null;
  /** Refused entries, in timeline order. Empty on a clean replay. */
  diagnostics: ReplayDiagnostic[];
};

export type HistoryReplayDependencies = {
  createLayer: (input: {
    layerId: LayerId;
    layers: LayersRecord;
    source: LayerSource;
    insertAfterLayerId?: LayerId;
  }) => Layer;
  /**
   * `context` is the document replayed up to (not including) this entry: the layers and frame a
   * Sample All Layers stroke composites to pick its colour up from (`src/tools/documentSample.ts`).
   */
  applyRasterTool: (layer: Layer, args: ToolArgs, context: RasterReplayContext) => Layer;
  /** Told of each raster the replay makes itself (Image Size, Delete Cropped Pixels), so its owner can give it back. */
  madeRaster?: (raster: Layer['tmpCanvas']) => void;
};

/**
 * What a raster replay step may read besides the layer. `processor` is the implementation the item
 * was recorded with (`src/tools/processorVersions.ts`), which is the registry's only while the
 * item's version is the registry's.
 */
export type RasterReplayContext = Readonly<{
  layers: LayersRecord;
  documentFrame: DocumentFrame;
  processor?: ToolProcessorDefinition;
  historyId?: string;
  /** The raster the item's args were recorded in (`raster-frame.ts`). */
  rasterFrame?: RasterFrame;
}>;

function hasUsableBitmap(bitmap: Layer['bitmap']): boolean {
  return Boolean(
    bitmap && Number.isFinite(bitmap.width) && Number.isFinite(bitmap.height) && bitmap.width > 0 && bitmap.height > 0
  );
}

function canRematerializeLayerSource(layer: Layer): boolean {
  const source = layer.source;
  if (source?.kind === 'image') return hasUsableBitmap(layer.bitmap);
  return source?.kind === 'tool' && isToolSourceRematerializedAtBounds(source.args.toolName);
}

/** A matrix valid on its own, over layers with extent: only the affine limits at these sizes can refuse it. */
function refusedOnlyByLayerSize(transform: AffineTransform | undefined, sizes: readonly Size[]): boolean {
  if (!transform || !sizes.every((size) => size.width > 0 && size.height > 0)) return false;
  try {
    validateAffineTransform(transform);
    return true;
  } catch {
    return false;
  }
}

function cloneLayer(layer: Layer): Layer {
  return {
    ...layer,
    pos: { ...layer.pos },
    operations: layer.operations.map((operation) =>
      operation.kind === 'affine-transform'
        ? { ...operation, transform: { ...operation.transform } }
        : { ...operation, ...(operation.kind ? { kind: operation.kind } : {}), args: { ...operation.args } }
    ),
  };
}

function cloneLayers(layers: LayersRecord): LayersRecord {
  return Object.fromEntries(Object.values(layers).map((layer) => [layer.id, cloneLayer(layer)]));
}

function unpromotedBlankRaster(layer: Layer): Layer['tmpCanvas'] {
  return layer.source?.kind === 'blank' && isUnpromotedCropRasterLayer(layer) ? layer.tmpCanvas : null;
}

export function replayHistory(
  history: readonly HistoryItem[],
  targetIndex: number,
  initialSize: Size,
  dependencies: HistoryReplayDependencies,
  initialFrame: DocumentFrame = documentFrameFromSize(initialSize),
  initialResolution: DocumentResolution = null
): HistoryReplayResult {
  let layers: LayersRecord = {};
  const firstFrameTransition = history.find((item) => item.actionName === SET_DOCUMENT_FRAME_ACTION);
  const baselineFrame = (firstFrameTransition?.args as DocumentFrameHistoryArgs | undefined)?.previousFrame;
  let documentFrame = cloneDocumentFrame(isValidDocumentFrame(baselineFrame) ? baselineFrame : initialFrame);
  let documentResolution = resolutionBaseline(history, initialResolution);
  const selectionBaseline = deriveSelectionBaseline(history);
  let selections: Selection[] = selectionBaseline.selections.map((selection) => ({ ...selection }));
  let activeSelectionId: string | null = selectionBaseline.activeSelectionId;
  const diagnostics: ReplayDiagnostic[] = [];
  let skippedResize: SkippedResize = null;

  const anchors = createInsertionAnchors();

  /** A layer that a resize or a trim left as it was keeps its raster, which is whoever's it already was. */
  const madeFrom = (before: LayersRecord, after: LayersRecord): LayersRecord => {
    for (const [id, layer] of Object.entries(after)) {
      if (layer !== before[id]) dependencies.madeRaster?.(layer.tmpCanvas);
    }
    return after;
  };

  for (let index = 0; index <= targetIndex; index += 1) {
    const item = history[index];
    if (!item) continue;
    if (item.disabled) {
      const skipped = item.layerSource ?? (item.args as LayerSource | undefined);
      // Layer from Background replaces the Background, so switching it off takes no layer out of the stack.
      if (
        (item.actionName === NEW_LAYER_ACTION ||
          (item.actionName === TOOL_ACTION && item.layerSource?.kind === 'tool')) &&
        !(skipped?.kind === 'image' && skipped.fromBackground === true)
      ) {
        anchors.skip(
          item.layerId,
          item.insertAfterLayerId,
          Object.values(layers).map((layer) => [layer.id, layer.order] as const)
        );
      }
      const frames = item.actionName === SET_DOCUMENT_FRAME_ACTION ? (item.args as DocumentFrameHistoryArgs) : null;
      if (
        frames?.resample !== undefined &&
        isValidDocumentFrame(frames.previousFrame) &&
        isValidDocumentFrame(frames.nextFrame)
      ) {
        const actual = resizeOrigin(frames.previousFrame, documentFrame, skippedResize);
        skippedResize = { recorded: frames.nextFrame, actual };
      }
      continue;
    }

    const { actionName, args, documentSource, layerId, layerSource } = item;
    const source = layerSource ?? (args as LayerSource | undefined);
    if (documentSource) {
      // A document replacement means to be a WHOLE new document, so it is honoured
      // only as the first entry, which is how one is ever written: the single
      // production producer is `REPLACE_DOCUMENT` with `history: [entry]`
      // from the document-replacement path in `useApp`. Carried mid-history it would replace
      // the layer record and resize the canvas from anywhere in the timeline, which
      // is the same class of defect as the mid-history bedrock source below, so it is
      // refused — the durable converter already refuses it, reporting
      // `document-replacement` and holding the previous state
      // through `history-adapter`. Unreachable in production today, so this is a
      // parity repair rather than a fix for something a user can see.
      if (index === 0) {
        layers = cloneLayers(documentSource.layers);
        documentFrame = documentSource.frame
          ? cloneDocumentFrame(documentSource.frame)
          : documentFrameFromSize(documentSource.size);
      }
      continue;
    }
    // A bedrock source sizes the DOCUMENT, so it may only establish the frame for
    // the initial document entry. A later layer or tool commit is an ordinary edit:
    // committing a background layer, or any geometric figure, must not resize the
    // canvas. A `documentSource` above still replaces the frame outright, and
    // `SET_DOCUMENT_FRAME` below still sets it explicitly, so a crop — the one
    // action that means to change the document size — is unaffected.
    if (index === 0) {
      if (source?.isBedrock) {
        documentFrame = documentFrameFromSize(source.size);
      } else if ((args as NewBedrockSize | undefined)?.isBedrock) {
        documentFrame = documentFrameFromSize((args as NewBedrockSize).size);
      }
    }

    if (actionName === SET_DOCUMENT_RESOLUTION_ACTION) {
      const change = recordedResolutionChange(args);
      if (!isResolutionChange(change)) {
        throw new HistoryReplayEntryError(item.id, actionName, new TypeError('Resolution history value is malformed'));
      }
      documentResolution = change.next;
      continue;
    }

    if (actionName === SET_DOCUMENT_FRAME_ACTION) {
      const frameArgs = args as DocumentFrameHistoryArgs | undefined;
      const nextFrame = frameArgs?.nextFrame;
      if (!isValidDocumentFrame(nextFrame)) continue;

      if (frameArgs?.resample !== undefined || frameArgs?.resolution !== undefined) {
        const { previousFrame, resample, transform, resolution } = frameArgs;
        try {
          if (
            !isResampleMethod(resample) ||
            !isValidDocumentFrame(previousFrame) ||
            transform !== undefined ||
            (resolution !== undefined && !isResolutionChange(resolution))
          ) {
            throw new TypeError('Image Size history value is malformed');
          }
          // Recomputed from the layers as replayed, so switching an earlier entry off or on is honoured.
          const origin = resizeOrigin(previousFrame, documentFrame, skippedResize);
          // Those layers can be larger than the ones the command admitted.
          const refusal = imageSizeRefusal(documentFrameSize(nextFrame), origin, layers);
          if (refusal !== null) throw new Error(refusal);
          layers = madeFrom(layers, resizeLayers(layers, origin, nextFrame, resample));
          if (resolution !== undefined) documentResolution = resolution.next;
        } catch (error) {
          throw new HistoryReplayEntryError(item.id, actionName, error);
        }
        selections = [];
        activeSelectionId = null;
      }

      if (frameArgs?.deleteCropped !== undefined) {
        const { deleteCropped, resample, transform } = frameArgs;
        try {
          if (deleteCropped !== true || resample !== undefined || transform !== undefined) {
            throw new TypeError('Delete Cropped Pixels history value is malformed');
          }
          // Trimmed again from the layers as replayed, which can differ from those the command saw.
          layers = madeFrom(layers, clipLayersToFrame(layers, nextFrame));
        } catch (error) {
          throw new HistoryReplayEntryError(item.id, actionName, error);
        }
      }

      let transform = frameArgs?.transform;
      if (transform !== undefined) {
        try {
          transform = validateAffineTransform(transform);
          if (!isIdentityAffineTransform(transform)) {
            const transformedLayers = Object.values(layers).map((layer) => {
              const localTransform = validateAffineTransform(documentAffineToLayerLocal(transform!, layer.pos), {
                width: layer.pos.width,
                height: layer.pos.height,
              });
              return {
                ...layer,
                operations: [...layer.operations, createAffineLayerOperation(localTransform, `${item.id}:${layer.id}`)],
                // Unpromoted blank and retained-paint layers have no bitmap fallback yet.
                // Keep their source raster as the base for the retained crop transform.
                tmpCanvas: isUnpromotedCropRasterLayer(layer) ? layer.tmpCanvas : null,
                presentationBounds: null,
              };
            });
            layers = Object.fromEntries(transformedLayers.map((layer) => [layer.id, layer]));
          }
        } catch (error) {
          // As for a layer's affine below: an earlier row may have made a layer too large for it.
          const sizes = Object.values(layers).map((layer) => layer.pos);
          if (refusedOnlyByLayerSize(frameArgs?.transform, sizes)) {
            throw new HistoryReplayEntryError(item.id, actionName, error);
          }
          diagnostics.push({
            historyId: item.id,
            actionName,
            code: 'invalid-document-transform',
            error,
          });
          continue;
        }
      }
      documentFrame = cloneDocumentFrame(nextFrame);
      skippedResize = null;
      continue;
    }

    if (actionName === SELECTION_ACTION) {
      const next = (args as SelectionHistoryArgs | undefined)?.nextSelectionState;
      if (next != null && !isValidLegacySelectionSnapshot(next)) {
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-selection-snapshot',
          error: new TypeError('Selection history value is not a valid selection snapshot'),
        });
        continue;
      }
      selections = next?.selections.map(cloneSelection) ?? [];
      activeSelectionId = activeSelectionIdFromSnapshot(selections, next?.activeSelectionId);
      continue;
    }

    if (actionName === NEW_LAYER_ACTION || (actionName === TOOL_ACTION && layerSource?.kind === 'tool')) {
      if (!source) continue;
      const insertAfterLayerId = anchors.resolve(item.insertAfterLayerId, (id) => Object.hasOwn(layers, id));
      const layer = withRecordedName(dependencies.createLayer({ layerId, layers, source, insertAfterLayerId }), item);
      layers = insertLayerRecordAfter(layers, layer, insertAfterLayerId);
      anchors.added(layer.id, item.insertAfterLayerId);
      continue;
    }
    if (actionName === SHOW_LAYER_ACTION || actionName === HIDE_LAYER_ACTION) {
      const layer = layers[layerId];
      if (layer) layers = { ...layers, [layerId]: { ...layer, visible: actionName === SHOW_LAYER_ACTION } };
      continue;
    }
    if (actionName === RENAME_LAYER_ACTION) {
      const layer = layers[layerId];
      if (layer) layers = { ...layers, [layerId]: { ...layer, name: (args as { name: string }).name } };
      continue;
    }
    if (actionName === SET_LAYER_OPACITY_ACTION) {
      const opacity = (args as { opacity?: unknown } | undefined)?.opacity;
      if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-layer-opacity',
          error: new TypeError('Layer opacity history value must be a finite number between 0 and 1'),
        });
        continue;
      }
      const layer = layers[layerId];
      if (layer) layers = { ...layers, [layerId]: { ...layer, opacity: (args as { opacity: number }).opacity } };
      continue;
    }
    if (actionName === SET_LAYER_FILL_OPACITY_ACTION) {
      const fillOpacity = (args as { fillOpacity?: unknown } | undefined)?.fillOpacity;
      if (typeof fillOpacity !== 'number' || !Number.isFinite(fillOpacity) || fillOpacity < 0 || fillOpacity > 1) {
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-layer-fill-opacity',
          error: new TypeError('Layer fill opacity history value must be a finite number between 0 and 1'),
        });
        continue;
      }
      const layer = layers[layerId];
      if (layer) layers = { ...layers, [layerId]: { ...layer, fillOpacity } };
      continue;
    }
    if (actionName === SET_LAYER_BLEND_MODE_ACTION) {
      const blendMode = (args as { blendMode?: unknown } | undefined)?.blendMode;
      if (!isLayerBlendMode(blendMode)) {
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-layer-blend-mode',
          error: new TypeError('Layer blend mode history value is not supported'),
        });
        continue;
      }
      const layer = layers[layerId];
      if (layer) layers = { ...layers, [layerId]: { ...layer, blendMode } };
      continue;
    }
    if (actionName === LOCK_LAYER_ACTION || actionName === UNLOCK_LAYER_ACTION) {
      const layer = layers[layerId];
      if (layer) layers = { ...layers, [layerId]: { ...layer, locked: actionName === LOCK_LAYER_ACTION } };
      continue;
    }
    if (actionName === REORDER_ACTION) {
      const { layerToMoveId, afterWhichLayerId } = args as {
        layerToMoveId: LayerId;
        afterWhichLayerId?: LayerId | null;
      };
      anchors.reordered(layerToMoveId, afterWhichLayerId);
      if (!layers[layerToMoveId] || (afterWhichLayerId && !layers[afterWhichLayerId])) continue;
      layers = cloneLayers(layers);
      reorderLayers({ layers, layerToMoveId, afterWhichLayerId });
      continue;
    }
    if (actionName === MERGE_ACTION) {
      if (!source) continue;
      const layer = withRecordedName(dependencies.createLayer({ layerId, layers, source }), item);
      layers = { [layer.id]: layer };
      continue;
    }
    if (actionName === REPLACE_LAYER_SOURCE_ACTION) {
      const layer = layers[layerId];
      const replacementSource = (args as { source?: unknown } | undefined)?.source;
      if (!layer) continue;
      if (!replacementSource || typeof replacementSource !== 'object' || Array.isArray(replacementSource)) {
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-layer-source',
          error: new TypeError('Layer source history value must be an object'),
        });
        continue;
      }
      if ((replacementSource as { kind?: unknown }).kind !== 'tool') {
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-layer-source',
          error: new TypeError('Layer source history value must be a tool source'),
        });
        continue;
      }
      const replacement = dependencies.createLayer({
        layerId,
        layers,
        source: replacementSource as LayerSource,
      });
      layers = {
        ...layers,
        [layerId]: {
          ...layer,
          pos: { ...replacement.pos },
          source: replacement.source,
          bitmap: replacement.bitmap,
          // Preserve the creator's rendered replacement; replay should not discard its raster and
          // rely on a different reconstruction path.
          tmpCanvas: replacement.tmpCanvas,
          presentationBounds: null,
          // A new source is a new raster: no earlier growth applies to it (PEWORK-2027).
          grownFrame: undefined,
          operations: [...layer.operations],
          lastHistoryId: item.id,
        },
      };
      continue;
    }
    if (actionName === REMOVE_ACTION) {
      layers = Object.fromEntries(Object.entries(layers).filter(([id]) => id !== layerId));
      continue;
    }
    // An `open document` row is the baseline, adopted above when it carries a source; without one it has nothing to apply.
    if (actionName === OPEN_DOCUMENT_ACTION) continue;
    // Every action the app writes has an arm above. Anything else is an edit this build cannot reproduce.
    if (actionName !== TOOL_ACTION) {
      throw new HistoryReplayEntryError(item.id, actionName, new Error(`Unknown history action ${String(actionName)}`));
    }

    const toolArgs = args as ToolArgs;
    if (!toolArgs?.toolName) continue;
    // Classified before the layer is looked up, so an unknown tool is refused even when its layer is gone.
    // A recognized tool with no processor (see `PIXEL_FREE_TOOLS`) rasterizes nothing, so there is
    // nothing to replay for it. Unreachable today, because such a tool never writes a history item.
    // The implementation the item was RECORDED with, not the registry's current one: an old stroke
    // must keep rendering as it did. A tool or version nobody implements fails the replay closed.
    let processor: ToolProcessorDefinition;
    try {
      const classified = classifyHistoryProcessor(item, toolArgs.toolName);
      if (classified.kind === 'pixel-free') continue;
      processor = classified.processor;
    } catch (error) {
      throw new HistoryReplayEntryError(item.id, actionName, error);
    }
    const layer = layers[layerId];
    if (!layer) continue;

    // The commit kind of THIS edit: a Blur brush stroke replays as a raster edit, a whole-layer Blur as a filter.
    const commit = commitKindForArgs(processor, toolArgs);
    if (commit === 'layer-operation') {
      // A retained filter this browser cannot apply must not be re-appended: the layer would then
      // present unchanged pixels that no replay reproduces, and `layer-renderer` would refuse to
      // draw it at all. Skipping is the same refusal the commit path makes, at replay time.
      if (processor.requiresCanvasFilter) {
        try {
          requireCanvasFilter(toolArgs.toolName);
        } catch (error) {
          // The `tempUpdateLayer()` canvas-filter gate refuses the same tool and logs it
          // there, before any `TOOL_ACTION` exists, so this catch is a backstop for
          // a timeline that arrived some other way. It records rather than logs,
          // because replay repeats: see `ReplayDiagnostic`.
          diagnostics.push({
            historyId: item.id,
            actionName,
            code: 'canvas-filter-unsupported',
            error,
          });
          continue;
        }
      }
      layers = {
        ...layers,
        [layerId]: {
          ...layer,
          operations: [...layer.operations, createLayerOperation(toolArgs as LayerOperationArgs, item.id)],
        },
      };
      continue;
    }
    if (commit === 'affine-operation') {
      const trapezoid = toolArgs.toolName === 'transform' ? (toolArgs.trapezoid ?? 0) : 0;
      if (toolArgs.toolName === 'transform' && trapezoid !== 0) {
        try {
          if (!isTrapezoidOnlyTransform(toolArgs)) continue;
        } catch {
          continue;
        }
        layers = {
          ...layers,
          [layerId]: dependencies.applyRasterTool(layer, toolArgs, { layers, documentFrame, processor }),
        };
        continue;
      }
      try {
        const transform = getTransformFromHistoryArgs(toolArgs, layer.pos);
        if (!transform) continue;
        layers = {
          ...layers,
          [layerId]: {
            ...layer,
            operations: [...layer.operations, createAffineLayerOperation(transform, item.id)],
          },
        };
      } catch (error) {
        // The affine is validated against `layer.pos` AS IT IS NOW; `normalizeCommittedToolArgs()`
        // admitted it against the pos the layer had at commit. Switching an earlier resize off can
        // make the limits refuse it here: that is a real edit, so the navigation fails and the last
        // accepted state stays. A transform that could never have been committed is skipped instead.
        const recorded = (toolArgs as Partial<RetainedTransformHistoryArgs>).transform;
        if (refusedOnlyByLayerSize(recorded, [layer.pos])) {
          throw new HistoryReplayEntryError(item.id, actionName, error);
        }
        // Recorded, not logged — see `ReplayDiagnostic`.
        diagnostics.push({
          historyId: item.id,
          actionName,
          code: 'invalid-affine-transform',
          error,
        });
      }
      continue;
    }
    if (commit === 'geometry') {
      const { move, resize } = toolArgs as RepositionToolArgs;
      const patch = resize ?? move;
      if (patch) {
        const pos = { ...layer.pos, ...patch };
        const sizeChanged = pos.width !== layer.pos.width || pos.height !== layer.pos.height;
        layers = {
          ...layers,
          [layerId]: {
            ...layer,
            pos,
            // Blank sources keep only their unpromoted raster. Other caches remain
            // unless a canonical image, text, or vector source can rebuild them.
            tmpCanvas:
              layer.source?.kind === 'blank'
                ? unpromotedBlankRaster(layer)
                : sizeChanged && canRematerializeLayerSource(layer)
                  ? null
                  : layer.tmpCanvas,
            presentationBounds: null,
          },
        };
      }
      continue;
    }
    if (commit === 'document-operation') continue;
    let replayed: Layer;
    try {
      replayed = dependencies.applyRasterTool(layer, toolArgs, {
        layers,
        documentFrame,
        processor,
        historyId: item.id,
        rasterFrame: item.rasterFrame,
      });
    } catch (error) {
      throw new HistoryReplayEntryError(item.id, actionName, error);
    }
    layers = { ...layers, [layerId]: replayed };
    // A selection move carries its outline along with the pixels.
    selections = selectionsAfterToolArgs(selections, toolArgs);
  }

  const activeSelection = activeSelectionId && selections.some((selection) => selection.id === activeSelectionId);
  return {
    layers,
    totalSize: documentFrameSize(documentFrame),
    documentFrame,
    documentResolution,
    selections,
    activeSelectionId: activeSelection ? activeSelectionId : null,
    diagnostics,
  };
}
