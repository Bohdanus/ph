import { v4 as uuidv4 } from 'uuid';

import type { Layer, LayerId, LayerOperation, LayerOperationArgs, LayerSource, LayersRecord } from './layer-types.ts';
import { type CreatorToolParams, findToolProcessor } from '../tools/toolProcessors.ts';
import { isPaintBlendMode } from '../tools/brush.ts';
import type { Point, Pos } from './general-types.ts';
import { ellipsify } from '../util/string.ts';
import { retireScratch } from './retire-scratch.ts';
import type { AffineTransform } from './affine-transform.ts';
import { isPointInLayer } from './affine-transform.ts';
import type { ToolArgs } from './tool-types.ts';

/**
 * Converts a Record of layers into a sorted array ordered by layer order (ascending).
 * @param layersRecord - Record mapping layer IDs to Layer objects
 * @returns Array of layers sorted by order
 */
export function getSortedLayersArray(layersRecord: Record<LayerId, Layer>): Layer[] {
  return Object.values(layersRecord).sort((a, b) => a.order - b.order);
}

/**
 * The layer `id` of the document a caller was rendered from, as the Store holds it now. `undefined` once that layer is
 * removed or that document replaced, which a row or a callback can outlive until React renders again (PEWORK-2154).
 */
export function getLiveLayer(
  live: { documentId: string; layers: LayersRecord },
  documentId: string,
  id: LayerId
): Layer | undefined {
  return live.documentId === documentId && Object.prototype.hasOwnProperty.call(live.layers, id)
    ? live.layers[id]
    : undefined;
}

/** A create records the layer it went above, and replay refuses when that layer is not there. */
export class MissingInsertionAnchorError extends Error {
  constructor(afterLayerId: LayerId) {
    super(`Cannot insert a layer after missing layer "${afterLayerId}"`);
    this.name = 'MissingInsertionAnchorError';
  }
}

export function insertLayerRecordAfter(layers: LayersRecord, layer: Layer, afterLayerId?: LayerId): LayersRecord {
  // A record replacing one with its own id keeps that key's position, which breaks equal-order ties.
  if (afterLayerId === undefined) return { ...layers, [layer.id]: layer };

  const entries = Object.entries(layers).filter(([id]) => id !== layer.id);
  const anchorIndex = entries.findIndex(([id]) => id === afterLayerId);
  if (anchorIndex < 0) throw new MissingInsertionAnchorError(afterLayerId);
  entries.splice(anchorIndex + 1, 0, [layer.id, layer]);
  return Object.fromEntries(entries);
}

/**
 * Where a create goes when the layer it was added above is missing because the History row that made it is switched off
 * (PEWORK-1882). Each switched-off layer keeps the layer it sits directly on, as if it were still there, and the
 * recorded anchor is followed down through them. Anything else is handed back as recorded, so that it is still refused:
 * an anchor no switched-off row made, one with nothing under it, one whose layer underneath has since been deleted,
 * or one that a reorder has since disturbed.
 */
export function createInsertionAnchors() {
  /** Switched-off layer to the layer directly under it, present or switched off; null once that cannot be told. */
  const below = new Map<LayerId, LayerId | null>();

  /** A layer went directly above `under`, so whatever switched-off layer sat there now sits on the new one. */
  const insertedAbove = (under: LayerId, layerId: LayerId): void => {
    for (const [id, value] of below) if (value === under && id !== layerId) below.set(id, layerId);
  };

  /** The highest switched-off layer stacked directly on `id`, or `id` itself. */
  const topOfSwitchedOff = (id: LayerId): LayerId => {
    const seen = new Set([id]);
    let top = id;
    for (const entries = [...below]; ;) {
      const next = entries.find(([other, under]) => under === top && !seen.has(other));
      if (!next) return top;
      top = next[0];
      seen.add(top);
    }
  };

  return {
    resolve(anchorId: LayerId | undefined, has: (id: LayerId) => boolean): LayerId | undefined {
      const seen = new Set<LayerId>();
      let id = anchorId;
      while (id !== undefined && !has(id)) {
        const next = below.get(id);
        if (!next || seen.has(id)) return anchorId;
        seen.add(id);
        id = next;
      }
      return id;
    },
    /** A create that is switched on, with its anchor as recorded. */
    added(layerId: LayerId, anchorId: LayerId | undefined): void {
      if (anchorId !== undefined) insertedAbove(anchorId, layerId);
    },
    /** A switched-off create, with its anchor as recorded. `stack` is each present layer and its order. */
    skip(layerId: LayerId, anchorId: LayerId | undefined, stack: ReadonlyArray<readonly [LayerId, number]>): void {
      const present = new Set(stack.map(([id]) => id));
      // A create that names a layer already there, or already switched off, gives that layer no new place.
      if (present.has(layerId) || below.has(layerId)) return;
      // With no anchor the layer would have gone on top, above any switched-off layer already up there.
      const top = [...stack].sort((left, right) => left[1] - right[1]).at(-1)?.[0];
      const under =
        anchorId === undefined
          ? top === undefined
            ? undefined
            : topOfSwitchedOff(top)
          : present.has(anchorId) || below.has(anchorId)
            ? anchorId
            : undefined;
      if (anchorId !== undefined && under !== undefined) insertedAbove(under, layerId);
      below.set(layerId, under ?? null);
    },
    /** A reorder that is switched on named these layers: a switched-off layer on or under one of them is lost. */
    reordered(...ids: ReadonlyArray<LayerId | null | undefined>): void {
      const named = new Set(ids);
      for (const [id, under] of below) if (named.has(id) || (under !== null && named.has(under))) below.set(id, null);
    },
  };
}

export function setLayerMapEntryAfter<T>(
  layers: Map<LayerId, T>,
  layerId: LayerId,
  layer: T,
  afterLayerId?: LayerId
): void {
  const entries = [...layers.entries()].filter(([id]) => id !== layerId);
  if (afterLayerId === undefined) {
    layers.set(layerId, layer);
    return;
  }

  const anchorIndex = entries.findIndex(([id]) => id === afterLayerId);
  if (anchorIndex < 0) throw new MissingInsertionAnchorError(afterLayerId);
  entries.splice(anchorIndex + 1, 0, [layerId, layer]);
  layers.clear();
  for (const [id, value] of entries) layers.set(id, value);
}

/**
 * Converts an array of layers into a Record indexed by layer ID.
 * @param layersArray - Array of Layer objects
 * @returns Record mapping layer IDs to Layer objects
 */
export function layersArrayToRecord(layersArray: Layer[]): Record<LayerId, Layer> {
  return layersArray.reduce<Record<LayerId, Layer>>((acc, layer) => {
    acc[layer.id] = layer;
    return acc;
  }, Object.create(null));
}

export const minLayerOrder = (layers: LayerOrderRecord) => {
  const values = Object.values(layers);
  if (values.length === 0) return 0;
  return values.reduce((min, layer) => Math.min(min, layer.order), Infinity);
};

export const maxLayerOrder = (layers: LayerOrderRecord) => {
  const values = Object.values(layers);
  if (values.length === 0) return 0;
  return values.reduce((max, layer) => Math.max(max, layer.order), -Infinity);
};

// export function _createImageLayer({ bitmap, size }: { bitmap:  }) {
//   const canvas = document.createElement('canvas');
//   canvas.width = size.width;
//   canvas.height = size.height;
//
//   const ctx = canvas.getContext('2d')!;
//   ctx.drawImage(bitmap, 0, 0);
//
//   return canvas;
// }

// export function _createBlankLayer({ color, opacity, size }: BlankImageParams) {
//   const canvas = document.createElement('canvas');
//   canvas.width = size.width;
//   canvas.height = size.height;
//
//   const ctx = canvas.getContext('2d')!;
//   ctx.fillStyle = color;
//   ctx.globalAlpha = opacity;
//   ctx.fillRect(0, 0, size.width, size.height);
//
//   return canvas;
// }

// export async function _createToolLayer({ toolName, args, rect }: FullArgs) {
//   const canvas = document.createElement('canvas');
//   canvas.width = rect.width;
//   canvas.height = rect.height;
//
//   const ctx = canvas.getContext('2d')!;
//   await toolsMap[toolName].imageProcessor({ canvas, ctx } as CreatorToolParams)(args);
//
//   return canvas;
// }
//
// export async function restoreLayerFromHistory(layer: Layer, historyLength?: number): Promise<Partial<Layer>> {
//   let canvas: HTMLCanvasElement;
//   if (layer.source.kind === 'image') {
//     canvas = _createImageLayer(layer.source);
//   } else if (layer.source.kind === 'blank') {
//     canvas = _createBlankLayer(layer.source);
//   } else if (layer.source.kind === 'tool') {
//     canvas = await _createToolLayer(layer.source);
//   } else {
//     throw new Error(`Unsupported layer source kind: ${(layer.source as any).kind}`);
//   }
//
//   historyLength ??= layer.history.length;
//   const ctx = canvas.getContext('2d')!;
//
//   let newSize = { width: canvas.width, height: canvas.height };
//
//   for (let i = 0; i < historyLength; i++) {
//     const historyItem = layer.history[i];
//     const { toolName, args } = historyItem;
//     await toolsMap[toolName].imageProcessor({ canvas, ctx })(args, (width: number, height: number) => {
//       newSize = { width, height };
//     });
//   }
//
//   return { bitmap: canvas, historyLength, size: newSize };
// }

export function createLayerOperation(args: LayerOperationArgs, id = uuidv4()): LayerOperation {
  // Keep the legacy filter shape readable; the optional `kind: 'filter'`
  // remains accepted when loading newer serialized documents.
  return Object.freeze({ id, args: Object.freeze({ ...args }), enabled: true });
}

export function createAffineLayerOperation(transform: AffineTransform, id = uuidv4()) {
  return Object.freeze({
    id,
    kind: 'affine-transform' as const,
    transform: Object.freeze({ ...transform }),
    enabled: true as const,
  });
}

/**
 * The part of a layer set that naming and placement read. Durable snapshots carry
 * the same fields, so both conversion and replay share this derivation.
 */
export type LayerOrderRecord = Record<LayerId, { order: number; name?: string }>;

type LayerSourceParams = {
  layerId?: LayerId;
  layers: LayerOrderRecord;
  source: LayerSource;
  insertAfterLayerId?: LayerId;
};

/**
 * The blend mode a stroke's layer composites with, read off the tool args.
 *
 * The layer is created before the stroke is rasterized, so the options bar's `Mode`
 * has to be resolved here rather than while drawing. Replay re-enters this function
 * with the same history entry's args during `resetHistoryTo()`, which is
 * what keeps undo, redo and the durable shadow in agreement: the mode rides in
 * `layerSource.args`, so it is already carried by both
 * through `history-adapter`'s recursive plain-value conversion.
 *
 * Gated on the paint tool names on purpose. `kind: 'tool'` covers every creator
 * tool, and no other one of them exposes a `Mode` control, so an unrecognised value
 * must not be able to reach the renderer as an operation the canvas silently
 * ignores — nor should a stray `blendMode` key on a text or shape args object
 * decide how that layer composites. A mode this build does not recognise, from a
 * document written by one that offered it, falls back to Normal.
 */
export function toolLayerBlendMode(args: ToolArgs): Layer['blendMode'] {
  const paintArgs = args as { toolName?: unknown; blendMode?: unknown };
  if (paintArgs.toolName !== 'brush' && paintArgs.toolName !== 'pencil' && paintArgs.toolName !== 'color-replacement') {
    return 'source-over';
  }

  return isPaintBlendMode(paintArgs.blendMode) ? paintArgs.blendMode : 'source-over';
}

function getNameFromSource(source: LayerSource) {
  switch (source.kind) {
    case 'image':
      return ellipsify(source.name) || 'Image';
    case 'blank':
      return 'Blank';
    case 'tool':
      return source.args.toolName;
  }
}

/**
 * Derives a created layer's unique name and stack position. An empty layer set
 * yields `1`, making the first layer `'<name> 1'` rather than `'<name>'` at order `0`.
 *
 * It is exported, and separate from {@link createLayerSource}, because the durable
 * converter must derive the same pair from a set of durable snapshots and has no
 * runtime layer to build. Reaching the rule through the factory would drag its
 * rasterisation with it — an `OffscreenCanvas` per blank source, a creator tool's
 * `imageProcessor` per tool source — and a conversion that wants two fields would
 * start failing on args no conversion ever needed.
 */
function orderImmediatelyAfter(layers: LayerOrderRecord, afterLayerId: LayerId): number {
  const ordered = Object.entries(layers).sort(([, left], [, right]) => left.order - right.order);
  const targetIndex = ordered.findIndex(([id]) => id === afterLayerId);
  if (targetIndex < 0) throw new MissingInsertionAnchorError(afterLayerId);

  const target = ordered[targetIndex]![1];
  if (!Number.isFinite(target.order)) {
    throw new RangeError(`Cannot insert a layer after "${afterLayerId}" because its order is not finite`);
  }

  const next = ordered[targetIndex + 1]?.[1];
  if (!next) {
    const order = target.order + 1;
    return Number.isFinite(order) && order > target.order ? order : target.order;
  }
  if (!Number.isFinite(next.order) || next.order < target.order) {
    throw new RangeError(`Cannot insert a layer after "${afterLayerId}" because adjacent layer order is invalid`);
  }
  if (next.order === target.order) return target.order;

  const midpoint = target.order / 2 + next.order / 2;
  if (Number.isFinite(midpoint) && midpoint > target.order && midpoint < next.order) return midpoint;

  // Equal orders are ordered by the record/map position, which the insertion helpers preserve.
  return target.order;
}

export function deriveLayerNameAndOrder(
  layers: LayerOrderRecord,
  source: LayerSource,
  insertAfterLayerId?: LayerId,
  layerId?: LayerId,
  issuedNames: readonly string[] = []
) {
  const maxOrder = maxLayerOrder(layers);
  // A create naming a layer that is already there replaces it where it sits (Layer from Background).
  const replaced = layerId !== undefined && Object.hasOwn(layers, layerId) ? layers[layerId] : undefined;
  // With the Background's opening row switched off there is nothing to replace: it still goes underneath.
  const underneath = source.kind === 'image' && source.fromBackground === true && Object.keys(layers).length > 0;
  const order =
    insertAfterLayerId !== undefined
      ? orderImmediatelyAfter(layers, insertAfterLayerId)
      : (replaced?.order ?? (underneath ? minLayerOrder(layers) - 1 : maxOrder + 1));
  const takenNames = new Set([
    ...Object.values(layers).flatMap((layer) => (layer.name ? [layer.name] : [])),
    ...issuedNames,
  ]);
  const baseName = getNameFromSource(source);
  let nameOrder = Math.max(1, Math.ceil(maxOrder + 1));
  let name = `${baseName} ${nameOrder}`;
  while (takenNames.has(name)) {
    nameOrder += 1;
    name = `${baseName} ${nameOrder}`;
  }
  return { name, order };
}

/** A replayed layer takes the name its History item recorded; without one the derived name stands. */
export const withRecordedName = <T extends { name: string }>(layer: T, { layerName }: { layerName?: string }): T =>
  layerName === undefined ? layer : { ...layer, name: layerName };

/**
 * The names History holds up to the cursor, switched-off rows included. A new layer takes none of them again,
 * because switching a row back on brings its name back. Undone rows are past the cursor and are dropped by the
 * next edit.
 */
export const issuedLayerNames = (
  history: ReadonlyArray<{ layerName?: string; documentSource?: { layers: LayersRecord } }>,
  historyIndex: number
): string[] =>
  history.slice(0, historyIndex + 1).flatMap(({ layerName, documentSource }) => {
    // An opened file's layers came with their names: they are issued too.
    const opened = Object.values(documentSource?.layers ?? {}).map((layer) => layer.name);
    return layerName === undefined ? opened : [layerName, ...opened];
  });

export function createLayerSource({
  layerId: idFromHistory,
  layers,
  source,
  insertAfterLayerId,
  backingScale: requestedBackingScale,
  issuedNames,
  blankCanvas,
}: LayerSourceParams & {
  backingScale?: number;
  issuedNames?: readonly string[];
  /** The canvas to draw a blank layer on, already the source's size, for a caller that must hold it before it is used. */
  blankCanvas?: OffscreenCanvas;
}): Layer {
  const { kind, isBedrock } = source;
  const backingScale = requestedBackingScale ?? (source.kind === 'tool' ? (source.backingScale ?? 1) : 1);
  const id = idFromHistory ?? uuidv4(); // when layer is re-created from history it should get the saved id
  const { name, order } = deriveLayerNameAndOrder(layers, source, insertAfterLayerId, idFromHistory, issuedNames);

  let pos: Pos;
  if (isBedrock) {
    pos = { x: 0, y: 0, ...source.size };
  } else {
    pos = { ...source.pos };
  }
  if (pos.width === 0 || pos.height === 0) {
    throw new Error('Layer width and height must be greater than 0');
  }

  const layer: Layer = {
    id,
    name,

    blendMode: 'source-over',
    locked: false,
    opacity: 1,
    fillOpacity: 1,
    order,
    pos,
    source,
    operations: [],
    presentationBounds: null,
    visible: true,
    isBedrock: isBedrock ?? false,

    bitmap: null,
    tmpCanvas: null,
  };

  const { width, height } = pos;

  if (kind === 'image') {
    layer.bitmap = source.bitmap;
  } else if (kind === 'blank') {
    const canvas = blankCanvas ?? new OffscreenCanvas(width, height);
    try {
      // Initialize even a transparent source so the browser can materialize its presentation bitmap.
      const ctx = canvas.getContext('2d');

      if (source.opacity > 0) {
        if (!ctx) throw new Error('Unable to initialize blank layer canvas');
        ctx.fillStyle = source.color;
        if (source.opacity !== 1) {
          ctx.globalAlpha = source.opacity;
        }
        // The bitmap is layer-local even when the layer itself has a document-space origin.
        ctx.fillRect(0, 0, width, height);
      }
    } catch (error) {
      // A canvas made here is given back, through the page's receipt so that a reset that does not take stays owed, before the
      // setup error goes on: no layer carries it, so nobody else can. A caller's own canvas stays the caller's.
      if (!blankCanvas) retireScratch(canvas);
      throw error;
    }

    layer.tmpCanvas = canvas;
  } else if (kind === 'tool') {
    // and this is a creator tool
    const processor = findToolProcessor(source.args.toolName);
    // Unreachable: only a creator tool produces a `tool` source, and a tool with no processor
    // (`PIXEL_FREE_TOOLS`) is never a creator. Named rather than left as a `TypeError` on
    // `undefined.imageProcessor`, so the violation says what it is.
    if (!processor) throw new Error(`Tool ${source.args.toolName} has no processor to create a layer from`);
    const [canvas, patch] = processor.imageProcessor({ size: pos, backingScale } as CreatorToolParams)(source.args);
    if (patch) {
      layer.pos = { ...layer.pos, ...patch };
    }

    layer.blendMode = toolLayerBlendMode(source.args);
    layer.tmpCanvas = canvas;
  }

  return layer;
}

export function getLayerIdByPoint(layers: LayersRecord, { x, y }: Point): LayerId | null {
  const sortedLayers = getSortedLayersArray(layers).reverse(); // check top layers first

  for (const layer of sortedLayers) {
    if (!layer.visible) continue;

    try {
      if (isPointInLayer(layer, { x, y })) return layer.id;
    } catch {
      // Invalid historical geometry must not make pointer hit testing fail.
    }
  }

  return null;
}

/** Apply the historical layer-order arithmetic used by replayHistory. */
export function reorderLayerOrderValues({
  orderByLayerId,
  layerToMoveId,
  afterWhichLayerId,
}: {
  orderByLayerId: Record<LayerId, number>;
  layerToMoveId: LayerId;
  afterWhichLayerId?: LayerId | null;
}): Record<LayerId, number> | null {
  if (!Object.hasOwn(orderByLayerId, layerToMoveId)) return null;
  if (afterWhichLayerId && !Object.hasOwn(orderByLayerId, afterWhichLayerId)) return null;

  const next = { ...orderByLayerId };
  if (!afterWhichLayerId) {
    const minOrder = Object.values(next).reduce((minimum, order) => Math.min(minimum, order), Infinity);
    next[layerToMoveId] = minOrder - 1;
    return next;
  }

  const targetOrder = next[afterWhichLayerId]!;
  for (const id in next) {
    if (next[id]! > targetOrder) next[id] += 2;
  }
  next[layerToMoveId] = targetOrder + 1;
  return next;
}

export function reorderLayers({
  layers,
  layerToMoveId,
  afterWhichLayerId,
}: {
  layers: LayersRecord;
  layerToMoveId: LayerId;
  afterWhichLayerId?: LayerId | null;
}) {
  if (!layers[layerToMoveId]) {
    console.error('Layer not found');
    return;
  }

  if (afterWhichLayerId && !layers[afterWhichLayerId]) {
    console.error('Target layer not found');
    return;
  }

  const orderByLayerId = reorderLayerOrderValues({
    orderByLayerId: Object.fromEntries(Object.values(layers).map((layer) => [layer.id, layer.order])),
    layerToMoveId,
    afterWhichLayerId,
  });
  if (!orderByLayerId) return;
  for (const [id, order] of Object.entries(orderByLayerId)) layers[id]!.order = order;
}
