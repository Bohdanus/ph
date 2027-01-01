import type { Layer, LayerOperation, LayerSource, LayersRecord } from './layer-types.ts';

/**
 * What a host's paint callback may read of the layers a History command is about to install: the plain metadata is detached and
 * frozen, the native rasters stay the one object they are. A callback that writes to a layer, its position, its presentation
 * bounds, its grown frame, its source arguments or stroke points, or the transform of an operation changes nothing the Store
 * keeps (strict mode throws on the write), and what it reads is what the Store will install. Nothing is drawn, copied or cloned
 * of a raster: `bitmap`, `tmpCanvas` and the bitmap of an image source are borrowed references, neither frozen nor owned, and a
 * layer still says which of them it has.
 *
 * A source is detached ONCE per source object, not once per paint. The renderer keeps a cache of "this bitmap holds exactly this
 * source" keyed by the bitmap and compared by the identity of the source, so a source copied afresh for every paint would make
 * every paint a cold comparison that allocates a source-sized surface and reads it back. The same source object gives the same
 * detached source; a source object that is new (an edit, a replay) is detached anew and legitimately misses. That trusts what the
 * cache already trusts: a state's source object is replaced when it changes, never written in place. It never compares sources
 * by structure and never takes an identity from the caller.
 *
 * The cache holds one entry per bitmap, and the state's own layer (drawn by an ordinary redraw) and the detached one (drawn by a
 * paint) share that bitmap. `sourceIdentity` gives both the same OPAQUE token, so the two read the one entry instead of replacing
 * each other's. The token is a frozen empty object: it is not the source, it leads to no source, and a host that is handed the
 * detached source and calls the helper learns nothing of the state's own mutable source object. The link from a source to its
 * token is made here and nowhere else, and is never taken from a caller.
 */

function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null || Array.isArray(value);
}

/** Copies plain objects and arrays; anything else (a native raster, a typed array) is the same reference. */
function detach<T>(value: T): T {
  if (!value || typeof value !== 'object' || !isPlain(value)) return value;
  if (Array.isArray(value)) return value.map(detach) as T;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, detach(item)])) as T;
}

function freezePlain<T>(value: T): T {
  if (!value || typeof value !== 'object' || !isPlain(value) || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freezePlain(item);
  return Object.freeze(value);
}

function detachOperation(operation: LayerOperation): LayerOperation {
  return freezePlain(detach(operation));
}

/** The detached form of each source object a paint has been shown, so that one source object has one detached source. */
const detachedSources = new WeakMap<object, LayerSource>();
/** The opaque token of a source object, and of every detached view of it: what a comparison by identity sees in its place. */
const sourceKeys = new WeakMap<object, object>();

/** The token of a source object, issued on first ask; a source this module detached has the token of the one it stands for. */
export function sourceIdentity(source: object): object {
  let key = sourceKeys.get(source);
  if (!key) {
    key = Object.freeze({});
    sourceKeys.set(source, key);
  }
  return key;
}

function detachSource(source: LayerSource): LayerSource {
  const known = detachedSources.get(source);
  if (known) return known;
  // The bitmap of an image source is a raster, kept by reference whatever it is made of, and is never frozen.
  let detached: LayerSource;
  if (source.kind === 'image') {
    const { bitmap, ...rest } = source;
    detached = Object.freeze({ ...freezePlain(detach(rest)), bitmap }) as LayerSource;
  } else {
    detached = freezePlain(detach(source));
  }
  detachedSources.set(source, detached);
  sourceKeys.set(detached, sourceIdentity(source));
  return detached;
}

function detachLayer(layer: Layer): Layer {
  const { bitmap, tmpCanvas, source, operations, ...rest } = layer;
  return Object.freeze({
    ...freezePlain(detach(rest)),
    bitmap,
    tmpCanvas,
    operations: operations ? Object.freeze(operations.map(detachOperation)) : operations,
    ...('source' in layer ? { source: source ? detachSource(source) : source } : {}),
  }) as Layer;
}

/** The layers of `record` as a host may be shown them: a fresh frozen record of detached layers, rasters borrowed. */
export function detachLayersForPaint(record: LayersRecord): LayersRecord {
  return Object.freeze(Object.fromEntries(Object.entries(record).map(([id, layer]) => [id, detachLayer(layer)])));
}
