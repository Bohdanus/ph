import { restoreToolRasterBacking } from './raster-processor-backing.ts';
import type { Layer, LayerId, LayersRecord } from './layer-types.ts';
import type { HistoryItem } from './history-types.ts';
import type { Selection, Size } from './general-types.ts';
import { findToolProcessor, isBuiltinImageProcessor, type ToolResult } from '../tools/toolProcessors.ts';
import { createLayerSource, getSortedLayersArray } from './layer-utils.ts';
import { composeDocumentSample } from './layer-renderer.ts';
import { documentSampleStack, requiresDocumentSample } from '../tools/documentSample.ts';
import { replayHistory, type ReplayDiagnostic } from './history-replay.ts';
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
import { reportQuietly } from './quiet-report.ts';
import { pageView } from './open-physical-scope.ts';
import { documentFrameFromSize, type DocumentFrame } from './document-frame.ts';
import type { DocumentResolution } from './document-resolution.ts';
import { hasEnabledAffine, operationsRetainedAfterBake, stageProcessorInputForTool } from './presentation-evaluator.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { readSelectionMove } from '../tools/moveSelection.ts';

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
 * The check an observer of a switch makes after it compared a step: did the comparison leave memory owed to the page (a tile whose
 * reset did not take)? Then the replay ends there and the switch is refused, because the next step would run a processor, and
 * allocate, while that tile is still owed. Only what became owed after this call counts: a comparison refuses by itself when
 * something was owed before it, and a switch that compares nothing is not held up by debt that is not its own.
 */
function stopWhenMemoryBecomesOwed(): () => void {
  const owedBefore = pageView().hasUnsettledMemory();
  return () => {
    if (!owedBefore && pageView().hasUnsettledMemory()) {
      throw new Error('A comparison of the switch left memory owed to the page');
    }
  };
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
  // Set only when the replay is ended on purpose, because the answer is found: that end is not a failure.
  let ended = false;
  const stopIfOwed = stopWhenMemoryBecomesOwed();
  try {
    replayBefore((step) => {
      const present = idle.get(step.historyId);
      if (present && !lost) {
        lost = worksOnlyOutside(step, present);
        stopIfOwed();
        // One step that would be lost refuses the switch, whatever the rest of the timeline does: its steps need not run.
        if (lost) {
          ended = true;
          throw new Error('A step of the switch would be lost');
        }
      }
    });
  } catch (error) {
    if (!ended) reportQuietly('History replay: checking a switch against the timeline before it failed', error);
    return lost ? 'lost' : 'unchecked';
  }
  return lost ? 'lost' : null;
}

/**
 * The accepted state a replay starts from, and the timeline a switch is compared with. These are fields of the Store's own accepted
 * state: a caller that holds the page reads them from there, and the replay never takes a layer, a frame or a selection from anyone
 * else.
 */
export type ReplayBasis = Readonly<{
  history: readonly HistoryItem[];
  totalSize: Size;
  documentFrame: DocumentFrame | undefined;
  documentResolution: DocumentResolution | undefined;
  deletedLayers: LayersRecord;
  activeLayerId: LayerId | null;
}>;

export type HistoryReplayBuildInput = Readonly<{
  /** The accepted state the replay is made against. */
  accepted: ReplayBasis;
  /** The timeline to replay: the accepted rows, or for a switch the rows with one flag flipped. */
  entries: readonly HistoryItem[];
  /** The row to replay to, an index into `entries`. */
  targetIndex: number;
  /** Whether `entries` is a switch of the accepted rows (a toggle): the replay is then compared with the accepted timeline. */
  switched: boolean;
  /** The display's pixel ratio, for the canvases a replayed layer is given. */
  dpr: number;
}>;

/** What a replay brings: exactly the fields a navigation writes, and no other field of the Store. */
export type HistoryReplayUpdates = Readonly<{
  layers: LayersRecord;
  deletedLayers: LayersRecord;
  activeLayerId: LayerId | null;
  totalSize: Size;
  documentFrame: DocumentFrame;
  documentResolution: DocumentResolution;
  selections: Selection[];
  activeSelectionId: string | null;
}>;

export type HistoryReplayBuild = Readonly<{
  updates: HistoryReplayUpdates;
  /** The entries replay refused, in timeline order (a skipped entry is reported by the caller once the replay is accepted). */
  diagnostics: readonly ReplayDiagnostic[];
  /**
   * For a replay that was not accepted, once the accepted state is back: gives back the canvases this replay made that
   * none of `holders` holds. `holders` is every layer that can still be drawn.
   */
  releaseUnheld: (holders: readonly Layer[]) => void;
}>;

/**
 * The canvases one replay made, recorded where each is made. Nothing else is ever released: an image layer's bitmap, a
 * document source and a canvas a processor keeps all belong to somebody else.
 */
function replaySurfaces() {
  const made = new Set<NonNullable<Layer['tmpCanvas']>>();
  return {
    own(surface: Layer['tmpCanvas'] | undefined) {
      if (surface) made.add(surface);
    },
    /** Gives back every canvas made here that none of `holders` holds; with no holder, all of them. */
    releaseUnheld(holders: readonly Layer[] = []) {
      const held = new Set<unknown>(holders.flatMap((layer) => [layer.bitmap, layer.tmpCanvas]));
      for (const surface of made) {
        if (held.has(surface)) continue;
        made.delete(surface);
        releaseCanvas(surface);
      }
    },
  };
}

/**
 * The replay of a timeline to a row, as the one pure step both navigations share (PEWORK-1672): the layers, frame, resolution and
 * selections the row shows, and the active layer. Synchronous, and it writes nothing: it reads only its input and returns what it
 * made. The canvases it made on the way and does not return are already released. Throws what replay throws (a refused entry, a missing insertion anchor) and, for a switch, a `RasterFrameMismatchError` when
 * a later edit would lie outside the pixels it now gets or that could not be checked.
 */
export function buildHistoryReplay(input: HistoryReplayBuildInput): HistoryReplayBuild {
  const { accepted, entries: replayEntries, targetIndex, switched, dpr } = input;
  const initialFrame = accepted.documentFrame ?? documentFrameFromSize(accepted.totalSize);
  const replayTimeline = (
    surfaces: ReturnType<typeof replaySurfaces>,
    entries: readonly HistoryItem[],
    observe?: (step: ReplayedRasterStep) => void
  ) =>
    replayHistory(
      entries,
      targetIndex,
      accepted.totalSize,
      {
        // Replay layers keep their tmpCanvas, and the renderer draws from it.
        createLayer: ({ layerId, layers: runtimeLayers, source, insertAfterLayerId }) => {
          const backingScale = source.kind === 'tool' ? (source.backingScale ?? dpr) : dpr;
          const created = holdRaster(
            createLayerSource({ layerId, layers: runtimeLayers, source, insertAfterLayerId, backingScale })
          );
          if (
            source.kind !== 'tool' ||
            isBuiltinImageProcessor(findToolProcessor(source.args.toolName)?.imageProcessor)
          ) {
            surfaces.own(created.tmpCanvas);
          }
          return created;
        },
        madeRaster: surfaces.own,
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
          // The processor's output, once it is known to be this step's alone: a built-in one makes a canvas nobody
          // else holds, or hands back its input. Another one may hand back a cache or an input it only borrows.
          const builtin = isBuiltinImageProcessor(processor.imageProcessor);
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
            if (builtin) ownOutput = canvas;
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
            // The layer's new raster is this replay's when this step made it; an untouched input stays whose it was.
            const output = replayed.tmpCanvas;
            if (
              output !== bitmap &&
              (builtin || output !== canvas || output === staged.bitmap || output === staged.backing?.canvas)
            ) {
              surfaces.own(output);
            }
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
      accepted.documentResolution ?? null
    );
  // Only a switch is checked: undo, redo and a jump always go where they are asked.
  const made = replaySurfaces();
  const compared = replaySurfaces();
  let replay: ReturnType<typeof replayTimeline>;
  try {
    const idle = new Map<string, RasterFrame>();
    // The refusal a failed comparison ends the replay with: the replay wraps what its steps throw, so the builder says it itself.
    let uncompared: RasterFrameMismatchError | undefined;
    const stopIfOwed = stopWhenMemoryBecomesOwed();
    try {
      replay = replayTimeline(
        made,
        replayEntries,
        switched
          ? (step) => {
              try {
                if (isIdleOnSmallerRaster(step)) idle.set(step.historyId, step.present);
                stopIfOwed();
              } catch (error) {
                reportQuietly('History replay: comparing a step of the switch failed', error);
                // A comparison that failed is a refusal and the replay ends here: a later step would run a processor (and allocate)
                // while the tile this one was reading may still be owed to the page, for a switch that is refused anyway.
                uncompared = new RasterFrameMismatchError(true);
                throw uncompared;
              }
            }
          : undefined
      );
    } catch (error) {
      throw uncompared ?? error;
    }
    const loss =
      idle.size > 0 ? lostWork(idle, (observe) => replayTimeline(compared, accepted.history, observe)) : null;
    if (loss) throw new RasterFrameMismatchError(loss === 'unchecked');
  } catch (error) {
    made.releaseUnheld();
    throw error;
  } finally {
    // The comparison replay is read while it runs and never published.
    compared.releaseUnheld();
  }
  // A later step can have replaced, deleted or merged away what an earlier one made.
  made.releaseUnheld(Object.values(replay.layers));
  const sortedLayers = getSortedLayersArray(replay.layers);
  const nextActiveLayerId =
    accepted.activeLayerId && replay.layers[accepted.activeLayerId]
      ? accepted.activeLayerId
      : (sortedLayers[sortedLayers.length - 1]?.id ?? null);
  return {
    updates: {
      layers: replay.layers,
      deletedLayers: { ...accepted.deletedLayers },
      activeLayerId: nextActiveLayerId,
      totalSize: replay.totalSize,
      documentFrame: replay.documentFrame,
      documentResolution: replay.documentResolution,
      selections: replay.selections,
      activeSelectionId: replay.activeSelectionId,
    },
    diagnostics: replay.diagnostics,
    releaseUnheld: (holders) => made.releaseUnheld(holders),
  };
}
