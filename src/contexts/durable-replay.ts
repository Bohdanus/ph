import { contentFrameAfterScale, type ContentFrame } from './raster-frame.ts';
import { documentFrameSize, type DocumentFrame } from './document-frame.ts';
import {
  cloneDurableDocument,
  cloneLayerSnapshot,
  cloneSelectionSnapshot,
  type DurableDocument,
  type DurableLayerSnapshot,
  type DurableOperation,
  type SelectionSnapshot,
} from './history-model.ts';
import { RETAINED_PAINT_SOURCE_TOOL_NAMES, type LayerId } from './layer-types.ts';
import { reachesOutside } from './delete-cropped.ts';
import type { ToolArgs } from './tool-types.ts';
import type { Pos, Size } from './general-types.ts';
import { documentAffineToLayerLocal, type AffineTransform } from './affine-transform.ts';
import type { DocumentResolution } from './document-resolution.ts';
import { resizeOrigin, scaleLayerPos, type ResampleMethod, type SkippedResize } from './image-size.ts';
import { createInsertionAnchors, setLayerMapEntryAfter } from './layer-utils.ts';
import { documentSampleStack, requiresDocumentSample } from '../tools/documentSample.ts';
import { selectionsAfterToolArgs } from '../tools/moveSelection.ts';

/**
 * A raster edit can grow its layer, and by how much depends on pixels, which this reducer never reads. So from a
 * layer's first raster edit on, `snapshot.pos` is only where the layer would be had nothing grown: the reducer also
 * keeps, by operation index, what changed its place afterwards, and materialization walks that beside the operations.
 */
export type DurablePlacement = Readonly<{
  /** The layer's place at its first raster edit; `null`: where its source arrives (Image Size, Delete Cropped). */
  start: Pos | null;
  /** What moves and resizes set before the operation at that index (`operations.length`: after the last one). */
  moves: Readonly<Record<number, Partial<Pos>>>;
  /** A whole-document transform, kept in document space because its layer-local form depends on the place. */
  documentTransforms: Readonly<Record<number, AffineTransform>>;
}>;

/** The place the layer's operations start from: its own, unless a raster edit may have grown it since. */
export function startPos(layer: DurableReplayLayer): Pos {
  return layer.placement?.start ?? layer.snapshot.pos;
}

/** The place of a layer that was at `start`, once the moves up to the operation at `index` are applied. */
export function placedAt(start: Pos, placement: DurablePlacement | undefined, index = Infinity): Pos {
  // Integer keys enumerate in ascending order, so the latest move wins.
  return Object.entries(placement?.moves ?? {}).reduce(
    (pos, [at, move]) => (Number(at) <= index ? { ...pos, ...move } : pos),
    start
  );
}

/** The operation at `index` as it applies to a layer standing at `pos`. */
export function operationAt(layer: DurableReplayLayer, index: number, pos: Pos): DurableOperation {
  const operation = layer.operations[index]!;
  const transform = layer.placement?.documentTransforms[index];
  return transform && operation.kind === 'apply-affine-transform'
    ? { ...operation, transform: documentAffineToLayerLocal(transform, pos) }
    : operation;
}

export type DurableReplayLayer = Readonly<{
  snapshot: DurableLayerSnapshot;
  operations: readonly DurableOperation[];
  /**
   * Sample All Layers: for the index of each raster operation in `operations` that reads the
   * document composite (`requiresDocumentSample`), the document replayed up to (not including)
   * that operation, cut to the layers it samples (`documentSampleStack`). Materialization
   * composites it with the durable compositor and hands it to the processor. The captured layers
   * are the same frozen records this reducer already built, so capturing costs one map copy, not a
   * pixel. Absent when no operation needs it.
   */
  documentSamples?: Readonly<Record<number, DurableReplayResult>>;
  /**
   * Image Size: this layer's pixels are `layer` as it was then, operations included, resampled to
   * `size`. It takes the place of `snapshot.source`, which still says what the layer was made from.
   */
  resampledFrom?: Readonly<{
    layer: DurableReplayLayer;
    size: Size;
    method: ResampleMethod;
    /** The document's scale factors, which carry the earlier state's content frame. */
    factor?: Readonly<{ x: number; y: number }>;
    /** Present when `layer` may have grown: its real place is then scaled between these, and `size` is not used. */
    frames?: Readonly<{ previous: DocumentFrame; next: DocumentFrame }>;
  }>;
  /**
   * Delete Cropped Pixels: this layer's pixels are `layer` as it was then, operations included, with
   * what lay outside `frame` made transparent. It takes the place of `snapshot.source` likewise.
   */
  clippedFrom?: Readonly<{ layer: DurableReplayLayer; frame: DocumentFrame }>;
  /** Present once the layer's place may differ from `snapshot.pos`. */
  placement?: DurablePlacement;
  /**
   * The scale of the layer's raster before its first raster edit (`raster-frame.ts`). Later changes follow from
   * `placement` and from the pixels, which materialization reads.
   */
  contentFrame?: ContentFrame;
}>;

/** The durable reading of `isRasterLayer`: a raster edit of a text or shape layer leaves pixels. */
function holdsPixels({ snapshot: { source }, operations, resampledFrom, clippedFrom }: DurableReplayLayer): boolean {
  if (resampledFrom || clippedFrom || operations.some(({ kind }) => kind === 'apply-raster-processor')) return true;
  if (source.kind === 'legacy-tool')
    return RETAINED_PAINT_SOURCE_TOOL_NAMES.has(source.toolName as ToolArgs['toolName']);
  return source.kind !== 'text' && source.kind !== 'vector';
}

export type DurableReplayResult = Readonly<{
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  durableRevision: number;
  cursor: number;
  frame: DocumentFrame;
  /**
   * `documentFrameSize(frame)`, so a cross-replay oracle can read the same field
   * off this result and off `HistoryReplayResult`. `Math.max(1, Math.ceil(…))` is
   * the legacy rule and is deliberately the same one.
   */
  totalSize: Size;
  /** The document's pixels per inch at this cursor; absent when it has none. */
  resolution?: number;
  layers: Readonly<Record<LayerId, DurableReplayLayer>>;
  selections: SelectionSnapshot;
  activeLayerId: LayerId | null;
}>;

function layerWithSnapshot(layer: DurableReplayLayer, snapshot: DurableLayerSnapshot): DurableReplayLayer {
  return Object.freeze({
    snapshot: cloneLayerSnapshot(snapshot),
    operations: Object.freeze([...layer.operations]),
    ...(layer.documentSamples ? { documentSamples: layer.documentSamples } : {}),
    ...(layer.resampledFrom ? { resampledFrom: layer.resampledFrom } : {}),
    ...(layer.clippedFrom ? { clippedFrom: layer.clippedFrom } : {}),
    ...(layer.placement ? { placement: layer.placement } : {}),
    ...(layer.contentFrame ? { contentFrame: layer.contentFrame } : {}),
  });
}

function placementOf(
  start: Pos | null,
  documentTransforms: DurablePlacement['documentTransforms'] = {},
  moves: DurablePlacement['moves'] = {}
): DurablePlacement {
  return Object.freeze({
    start: start && Object.freeze({ ...start }),
    moves: Object.freeze(moves),
    documentTransforms: Object.freeze(documentTransforms),
  });
}

/** `layer` with `change` made to its place, in its snapshot and, once that can be wrong, beside its operations. */
function movedLayer(layer: DurableReplayLayer, change: Partial<Pos>): DurableReplayLayer {
  const moved = layerWithSnapshot(
    layer,
    cloneLayerSnapshot({ ...layer.snapshot, pos: { ...layer.snapshot.pos, ...change } })
  );
  const { placement } = layer;
  if (!placement) {
    const contentFrame = contentFrameAfterScale(
      layer.contentFrame,
      moved.snapshot.pos.width / layer.snapshot.pos.width,
      moved.snapshot.pos.height / layer.snapshot.pos.height
    );
    return contentFrame ? Object.freeze({ ...moved, contentFrame }) : moved;
  }
  const at = layer.operations.length;
  const moves = { ...placement.moves, [at]: Object.freeze({ ...placement.moves[at], ...change }) };
  return Object.freeze({ ...moved, placement: placementOf(placement.start, placement.documentTransforms, moves) });
}

function addOperation(
  layer: DurableReplayLayer,
  operation: DurableOperation,
  documentSample?: DurableReplayResult
): DurableReplayLayer {
  const documentSamples = documentSample
    ? Object.freeze({ ...layer.documentSamples, [layer.operations.length]: documentSample })
    : layer.documentSamples;
  return Object.freeze({
    snapshot: layer.snapshot,
    operations: Object.freeze([...layer.operations, operation]),
    ...(documentSamples ? { documentSamples } : {}),
    ...(layer.resampledFrom ? { resampledFrom: layer.resampledFrom } : {}),
    ...(layer.clippedFrom ? { clippedFrom: layer.clippedFrom } : {}),
    ...(layer.placement ? { placement: layer.placement } : {}),
    ...(layer.contentFrame ? { contentFrame: layer.contentFrame } : {}),
  });
}

/** The layer records a stroke on `layerId` composites, in the order the compositor stacks them. */
function sampledLayers(
  layers: ReadonlyMap<LayerId, DurableReplayLayer>,
  layerId: LayerId,
  args: Readonly<Record<string, unknown>>
): Map<LayerId, DurableReplayLayer> {
  const bottomToTop = [...layers].sort(([, left], [, right]) => left.snapshot.order - right.snapshot.order);
  return new Map(documentSampleStack(bottomToTop, args, ([id]) => id === layerId));
}

/** Pure logical reducer. It never resolves an asset and never creates a canvas. */
export function replayDurableDocument(document: DurableDocument, targetCursor = document.cursor): DurableReplayResult {
  /**
   * Total cursor clamp: a non-finite or non-integer index has no position in the
   * timeline and refuses to `-1`; a finite integer is clamped into `[-1, tip]`.
   * Kept byte-identical in `history-model.ts` and `durable-replay.ts`;
   * `setDurableCursor` refuses with the same `Number.isInteger` predicate.
   */
  const normalizedCursor = Number.isInteger(targetCursor)
    ? Math.max(-1, Math.min(targetCursor, document.history.length - 1))
    : -1;
  const layers = new Map<LayerId, DurableReplayLayer>();
  for (const snapshot of document.baseline.layers) {
    layers.set(snapshot.id, Object.freeze({ snapshot: cloneLayerSnapshot(snapshot), operations: Object.freeze([]) }));
  }
  let frame = Object.freeze({ ...document.baseline.frame });
  let resolution: DocumentResolution = document.baseline.resolution ?? null;
  let selections = cloneSelectionSnapshot(document.baseline.selections);
  let activeLayerId = document.baseline.activeLayerId;
  let skippedResize: SkippedResize = null;

  const anchors = createInsertionAnchors();

  for (let index = 0; index <= normalizedCursor; index += 1) {
    const entry = document.history[index];
    if (!entry) continue;
    const operation = entry.operation;
    if (!entry.enabled) {
      if (operation.kind === 'create-layer') {
        anchors.skip(
          operation.layer.id,
          operation.insertAfterLayerId,
          [...layers.values()].map(({ snapshot }) => [snapshot.id, snapshot.order] as const)
        );
      }
      if (operation.kind === 'set-document-frame' && operation.resample !== undefined) {
        const actual = resizeOrigin(operation.previous, frame, skippedResize);
        skippedResize = { recorded: operation.next, actual };
      }
      continue;
    }
    switch (operation.kind) {
      case 'create-layer':
        setLayerMapEntryAfter(
          layers,
          operation.layer.id,
          Object.freeze({ snapshot: cloneLayerSnapshot(operation.layer), operations: Object.freeze([]) }),
          anchors.resolve(operation.insertAfterLayerId, (id) => layers.has(id))
        );
        anchors.added(operation.layer.id, operation.insertAfterLayerId);
        activeLayerId = operation.layer.id;
        break;
      case 'remove-layer':
        layers.delete(operation.layerId);
        if (activeLayerId === operation.layerId) {
          activeLayerId =
            [...layers.values()].sort((left, right) => right.snapshot.order - left.snapshot.order)[0]?.snapshot.id ??
            null;
        }
        break;
      case 'set-layer-properties': {
        const layer = layers.get(operation.layerId);
        if (!layer) break;
        const { pos, ...patch } = operation.patch;
        const patched = layerWithSnapshot(layer, cloneLayerSnapshot({ ...layer.snapshot, ...patch }));
        layers.set(operation.layerId, pos ? movedLayer(patched, pos) : patched);
        break;
      }
      case 'reposition-layer': {
        const layer = layers.get(operation.layerId);
        if (!layer) break;
        layers.set(
          operation.layerId,
          movedLayer(layer, {
            ...(operation.move ? { x: operation.move.x, y: operation.move.y } : {}),
            ...(operation.resize ? { ...operation.resize } : {}),
          })
        );
        break;
      }
      case 'reorder-layers': {
        for (const [id, order] of Object.entries(operation.orderByLayerId)) {
          const layer = layers.get(id);
          if (!layer) continue;
          layers.set(id, layerWithSnapshot(layer, cloneLayerSnapshot({ ...layer.snapshot, order })));
        }
        break;
      }
      case 'apply-filter':
      case 'apply-affine-transform': {
        const layer = layers.get(operation.layerId);
        if (layer) layers.set(operation.layerId, addOperation(layer, operation));
        break;
      }
      case 'apply-raster-processor': {
        const layer = layers.get(operation.layerId);
        if (!layer) break;
        const documentSample = requiresDocumentSample(operation.args)
          ? replayResult(
              sampledLayers(layers, operation.layerId, operation.args),
              frame,
              selections,
              activeLayerId,
              index - 1
            )
          : undefined;
        const placed = layer.placement
          ? layer
          : Object.freeze({ ...layer, placement: placementOf(layer.snapshot.pos) });
        layers.set(operation.layerId, addOperation(placed, operation, documentSample));
        // A selection move carries its outline along with the pixels.
        const moved = selectionsAfterToolArgs(selections.selections, operation.args);
        if (moved !== selections.selections) selections = cloneSelectionSnapshot({ ...selections, selections: moved });
        break;
      }
      case 'set-document-frame':
        if (operation.resample !== undefined) {
          const origin = resizeOrigin(operation.previous, frame, skippedResize);
          for (const [layerId, layer] of layers) {
            const pos = scaleLayerPos(layer.snapshot.pos, origin, operation.next);
            const factor = Object.freeze({
              x: operation.next.width / origin.width,
              y: operation.next.height / origin.height,
            });
            // A raster-edited layer's frame comes out of its earlier state's pixels, and is scaled there.
            const contentFrame = layer.placement
              ? undefined
              : contentFrameAfterScale(layer.contentFrame, factor.x, factor.y);
            layers.set(
              layerId,
              Object.freeze({
                snapshot: cloneLayerSnapshot({ ...layer.snapshot, pos }),
                operations: Object.freeze([]),
                ...(contentFrame ? { contentFrame } : {}),
                resampledFrom: Object.freeze({
                  layer,
                  factor,
                  size: Object.freeze({ width: pos.width, height: pos.height }),
                  method: operation.resample,
                  ...(layer.placement
                    ? { frames: Object.freeze({ previous: origin, next: Object.freeze({ ...operation.next }) }) }
                    : {}),
                }),
                ...(layer.placement ? { placement: placementOf(null) } : {}),
              })
            );
          }
          selections = cloneSelectionSnapshot({ selections: [], activeSelectionId: null });
        }
        if (operation.deleteCropped) {
          for (const [layerId, layer] of layers) {
            // A layer that may have grown can reach outside where its recorded place does not.
            if (!holdsPixels(layer) || !(layer.placement || reachesOutside(layer.snapshot.pos, operation.next)))
              continue;
            layers.set(
              layerId,
              Object.freeze({
                snapshot: layer.snapshot,
                operations: Object.freeze([]),
                clippedFrom: Object.freeze({ layer, frame: Object.freeze({ ...operation.next }) }),
                ...(layer.contentFrame ? { contentFrame: layer.contentFrame } : {}),
                ...(layer.placement ? { placement: placementOf(null) } : {}),
              })
            );
          }
        }
        frame = Object.freeze({ ...operation.next });
        if (operation.resolution) resolution = operation.resolution.next;
        skippedResize = null;
        break;
      case 'set-document-resolution':
        resolution = operation.resolution.next;
        break;
      case 'transform-document': {
        frame = Object.freeze({ ...operation.next });
        skippedResize = null;
        for (const [layerId, layer] of layers) {
          const transform = documentAffineToLayerLocal(operation.transform, layer.snapshot.pos);
          const { placement } = layer;
          const placed = placement
            ? Object.freeze({
                ...layer,
                placement: placementOf(
                  placement.start,
                  { ...placement.documentTransforms, [layer.operations.length]: operation.transform },
                  placement.moves
                ),
              })
            : layer;
          const transformed = addOperation(
            placed,
            Object.freeze({ kind: 'apply-affine-transform', layerId, transform })
          );
          layers.set(layerId, transformed);
        }
        break;
      }
      case 'replace-layer-source': {
        const layer = layers.get(operation.layerId);
        // Absent layer is a no-op, the same answer `remove-layer`,
        // `set-layer-properties` and `reposition-layer` give for an id the
        // document does not hold.
        if (!layer) break;
        // The retained operations SURVIVE a source rewrite. A source edit is an
        // edit of the layer's arguments, not of the edits already applied to it:
        // Photoshop keeps a live filter or transform on a type layer whose text is
        // retyped, and `materializeLayer` renders the new source and then applies
        // `layer.operations`, which is what makes the two agree. Clearing them
        // would drop a user's blur on the next edit to their type.
        layers.set(
          operation.layerId,
          layerWithSnapshot(
            // A new source also replaces pixels that an earlier Image Size or crop made, and the place they had.
            {
              ...layer,
              resampledFrom: undefined,
              clippedFrom: undefined,
              contentFrame: undefined,
              placement: layer.placement && placementOf(operation.pos, layer.placement.documentTransforms),
            },
            cloneLayerSnapshot({ ...layer.snapshot, pos: { ...operation.pos }, source: operation.source })
          )
        );
        break;
      }
      case 'merge-document':
        for (const id of operation.removedLayerIds) layers.delete(id);
        layers.set(
          operation.result.id,
          Object.freeze({ snapshot: cloneLayerSnapshot(operation.result), operations: Object.freeze([]) })
        );
        activeLayerId = operation.result.id;
        break;
      case 'set-selection':
        selections = cloneSelectionSnapshot(operation.after);
        break;
      default: {
        // This switch is the durable replay authority's whole reading of an
        // operation, so a kind it does not name is an operation the replay
        // SILENTLY SKIPS — the layer never receives it and the document renders
        // as though it were never committed. That is a wrong answer with no
        // diagnostic, which is the worst shape a gap can take here, so adding a
        // kind to `DurableOperation` without giving it a replay arm is a
        // typecheck error rather than a silent divergence.
        const _exhaustive: never = operation;
        void _exhaustive;
        break;
      }
    }
  }

  return replayResult(layers, frame, selections, activeLayerId, normalizedCursor);

  /** The frozen result for the state built so far; `cursor` is the last entry it includes. */
  function replayResult(
    layerMap: ReadonlyMap<LayerId, DurableReplayLayer>,
    resultFrame: DocumentFrame,
    resultSelections: SelectionSnapshot,
    resultActiveLayerId: LayerId | null,
    cursor: number
  ): DurableReplayResult {
    const layerRecord = Object.freeze(Object.fromEntries(layerMap.entries()));
    const activeSelectionId =
      resultSelections.activeSelectionId !== null &&
      resultSelections.activeSelectionId.length > 0 &&
      resultSelections.selections.some((selection) => selection.id === resultSelections.activeSelectionId)
        ? resultSelections.activeSelectionId
        : null;
    return Object.freeze({
      documentId: document.documentId,
      documentRevision: document.documentRevision,
      branchRevision: document.branchRevision,
      durableRevision: document.durableRevision,
      cursor,
      frame: resultFrame,
      totalSize: documentFrameSize(resultFrame),
      ...(resolution !== null ? { resolution } : {}),
      layers: layerRecord,
      selections: Object.freeze({ ...resultSelections, activeSelectionId }),
      activeLayerId:
        resultActiveLayerId && layerRecord[resultActiveLayerId]
          ? resultActiveLayerId
          : ([...layerMap.values()].sort((left, right) => right.snapshot.order - left.snapshot.order)[0]?.snapshot.id ??
            null),
    });
  }
}

export function replayDurableAtCursor(document: DurableDocument, cursor: number): DurableReplayResult {
  return replayDurableDocument(cloneDurableDocument(document), cursor);
}
