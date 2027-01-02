/**
 * PEWORK-577/628: a read-only memory census of the open photo, used by the gated Add Photo admission path.
 *
 * It walks what the page can reach synchronously and counts each backing object once, by identity. Byte counts are nominal
 * (RGBA8 for surfaces, buffer length for CPU memory, blob size for encoded data, 8 bytes for each number in a list of points,
 * 2 bytes for each character of each distinct string): they are not process memory. It never reads pixels, copies a raster or
 * calls a getter it does not know, and anything it cannot account for is a refusal.
 *
 * Module caches are walked as workspace memory, or refuse while they hold anything it cannot reach. Left out because each is a
 * fixed size under 100 KB: the 1x1 hover probe, the sRGB lookup tables and the scratch arrays of the resamplers. The render
 * worker and the WebGPU caches are not started by the app. What components hold in React state cannot be reached.
 *
 * Also left out, so the totals are not everything the page holds: the carousel's thumbnails (a canvas of at most 256 px a
 * side and its encoded WebP for a photo), the layer panel's thumbnail canvases (48 x 32 for each listed layer) and the
 * AVIF encoder instance, which the file provider loads when it mounts. An autosave that is encoding or writing is a
 * refusal; one that starts after the census is not counted.
 *
 * Known refusals, left as they are: a photo after Levels or after a rotated crop, and one with a committed selection.
 */
import type { RuntimeAssetRegistry } from './asset-registry.ts';
import { DISPLAY_CANVAS_REFS } from './display-canvases.ts';
import { nestedMaterializationKeys } from './durable-compositor.ts';
import type { useStore } from './StoreContext.tsx';
import { RETAINED_PAINT_SOURCE_TOOL_NAMES } from './layer-types.ts';
import { isDocumentGestureOpen } from '../hooks/document-gesture.ts';
import { readSelectionDragPreview } from '../hooks/selection-drag-preview.ts';
import { textRasterCacheHoldings } from '../tools/text.ts';
import { selectionOutlineCacheHoldings } from '../hooks/useSelectionAnts.ts';
import { decodedMaskCacheHoldings } from '../util/selection-mask.ts';
import { bandLutCacheHoldings } from '../util/scene-linear-tonal.ts';
import { hasCachedFft1dPlans } from '../util/fft2d.ts';
import { hasUnfreedDocumentSurfaces, isDocumentSurfacePending } from '../util/document-surfaces.ts';
import { hasWebGL2FilterRunResources } from '../filters/webgl2-filter-runner.ts';
import { hasPrecomputedFilterResult } from '../filters/precomputed-filter-result.ts';
import { UNINITIALIZED_DOCUMENT_ID } from '../engine/workspace/store-session.ts';
import { isAutosaveRunning } from './autosave-activity.ts';

type Store = ReturnType<typeof useStore>[0];

export type PhotoCensusSources = Readonly<{
  store: Pick<
    Store,
    | 'getCurrentState'
    | 'replayAnchor'
    | 'previewLayers'
    | 'currentArgs'
    | 'currentArgsForCommit'
    | 'transientToolPreview'
    | 'hasPendingHistoryReplayPresentation'
    | 'canvasRef'
    | 'toolOverlayRef'
    | 'rectOverlayRef'
    | 'selectionAntsOverlayRef'
    | 'censusPresentationHoldings'
  >;
  registry: RuntimeAssetRegistry;
  /** Every photo the workspace holds, parked ones included. The registry cannot list a photo that owns no raster. */
  openDocumentIds: () => readonly string[];
  maxNodes?: number;
  /** Bounds on lists of points, which are counted as bytes without spending a node on each point. */
  maxPointElements?: number;
  maxPointBytes?: number;
}>;

export type CensusByteClass = 'cpu' | 'gpu-or-display' | 'encoded';
/** `workspace` memory is not released by closing the photo, so a caller must never credit it back for that. */
export type CensusOwner = 'photo' | 'workspace';

export type CensusHolding = Readonly<{
  identity: object;
  bytes: number;
  byteClass: CensusByteClass;
  owner: CensusOwner;
}>;

export type CensusRefusalReason =
  | 'no-document'
  | 'multiple-photos'
  | 'foreign-holding'
  | 'pending-history'
  | 'pending-work'
  | 'release-failure'
  | 'no-presentation-scope'
  | 'gpu-runner'
  | 'filter-plans'
  | 'point-limit'
  | 'selection'
  | 'preview'
  | 'gesture'
  | 'durable-projection'
  | 'unsupported-tool'
  | 'unsupported-layer'
  | 'accessor'
  | 'function'
  | 'symbol-key'
  | 'unknown-instance'
  | 'unmeasurable'
  | 'node-limit'
  | 'byte-overflow'
  | 'changed'
  | 'unreadable';

export type CensusStamp = Readonly<{ roots: readonly unknown[] }>;

export type PhotoCensus =
  | Readonly<{
      ok: true;
      documentId: string;
      generation: number;
      holdings: readonly CensusHolding[];
      totals: Readonly<Record<CensusOwner, Readonly<Record<CensusByteClass, number>>>>;
      /** Part of each owner's `cpu` total that no holding lists, because a string has no identity to adopt. */
      stringBytes: Readonly<Record<CensusOwner, number>>;
      /** The display canvases the store names, the marching-ants overlay included, apart from `holdings`. */
      displayBytes: number;
      stamp: CensusStamp;
    }>
  | Readonly<{ ok: false; reason: CensusRefusalReason; detail: string }>;

const DEFAULT_MAX_NODES = 250_000;
const DEFAULT_MAX_POINT_ELEMENTS = 2_000_000;
const DEFAULT_MAX_POINT_BYTES = 64 * 1024 * 1024;
/** A point is `{x, y}` with at most a few more measurements. */
const MAX_POINT_KEYS = 8;
const SUPPORTED_TOOLS: ReadonlySet<string> = new Set(['draw', 'reposition']);

/** Reducer-state slots that hold refs, functions or view settings. The live refs are read from the store value instead. */
const NOT_DOCUMENT_DATA: ReadonlySet<string> = new Set([
  'canvasRef',
  'toolOverlayRef',
  'rectOverlayRef',
  'selectionAntsOverlayRef',
  'containerRef',
  'currentArgs',
  'currentArgsForCommit',
  'transientToolPreview',
  'clearPreviewLayers',
  'promoteLayerPresentation',
  'publishRuntimePresentation',
  'adoptLayerBitmaps',
  'ownsReadyOperation',
  'publishHistoryPlan',
  'publishDurableNavigationPresentation',
  'beginHistoryReplayPresentation',
  'isHistoryReplayPresentationCurrent',
  'hasPendingHistoryReplayPresentation',
  'cancelHistoryReplayPresentation',
  'finalizeHistoryReplayPresentation',
  'previewLayers',
  'setViewState',
  'viewStateRef',
  'viewState',
]);

class Refusal extends Error {
  readonly reason: CensusRefusalReason;
  readonly detail: string;

  constructor(reason: CensusRefusalReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}

function refuse(reason: CensusRefusalReason, detail: string): never {
  throw new Refusal(reason, detail);
}

const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype) as object;

/** A platform size is read through the platform's own getter, so an own property cannot stand in for it. */
function platformValue(value: object, prototype: object, key: string, label: string): unknown {
  const accessor = Object.getOwnPropertyDescriptor(prototype, key)?.get;
  if (accessor) return accessor.call(value);
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (field && 'value' in field) return field.value;
  return refuse('unmeasurable', label);
}

function count(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return refuse('unmeasurable', label);
  return value;
}

function safeBytes(bytes: number, label: string): number {
  return Number.isSafeInteger(bytes) ? bytes : refuse('byte-overflow', label);
}

function surfaceBytes(value: object, prototype: object, keys: readonly [string, string], label: string): number {
  const [width, height] = keys.map((key) => count(platformValue(value, prototype, key, label), label));
  return safeBytes(width! * height! * 4, label);
}

function isPrototypeOfGlobal(prototype: object | null, name: string): boolean {
  const constructor = (globalThis as unknown as Record<string, { prototype?: object } | undefined>)[name];
  return !!constructor?.prototype && constructor.prototype === prototype;
}

const TYPED_ARRAY_NAMES = [
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'DataView',
];

type Backing = Readonly<{ identity: object; bytes: number; byteClass: CensusByteClass }>;

/** The memory behind a platform object, or null when `value` is not one this census knows. */
function backingOf(value: object, prototype: object | null, label: string): Backing | null {
  if (ArrayBuffer.isView(value)) {
    if (!TYPED_ARRAY_NAMES.some((name) => isPrototypeOfGlobal(prototype, name))) refuse('unknown-instance', label);
    const owner = value instanceof DataView ? DataView.prototype : TYPED_ARRAY_PROTOTYPE;
    const buffer = platformValue(value, owner, 'buffer', label) as object;
    return backingOf(buffer, Object.getPrototypeOf(buffer), label) ?? refuse('unknown-instance', label);
  }
  if (prototype === ArrayBuffer.prototype) {
    const bytes = count(platformValue(value, ArrayBuffer.prototype, 'byteLength', label), label);
    return { identity: value, bytes, byteClass: 'cpu' };
  }
  if (isPrototypeOfGlobal(prototype, 'ImageData')) {
    const data = platformValue(value, prototype!, 'data', label) as object;
    return backingOf(data, Object.getPrototypeOf(data), label) ?? refuse('unknown-instance', label);
  }
  if (isPrototypeOfGlobal(prototype, 'Blob') || isPrototypeOfGlobal(prototype, 'File')) {
    const bytes = count(platformValue(value, Blob.prototype, 'size', label), label);
    return { identity: value, bytes, byteClass: 'encoded' };
  }
  const surface = ['ImageBitmap', 'HTMLCanvasElement', 'OffscreenCanvas'].some((name) =>
    isPrototypeOfGlobal(prototype, name)
  );
  if (surface) {
    const bytes = surfaceBytes(value, prototype!, ['width', 'height'], label);
    return { identity: value, bytes, byteClass: 'gpu-or-display' };
  }
  if (isPrototypeOfGlobal(prototype, 'HTMLImageElement')) {
    const bytes = surfaceBytes(value, prototype!, ['naturalWidth', 'naturalHeight'], label);
    // A source still loading has no size yet, so nothing can be said about what it will hold.
    if (bytes === 0) refuse('unmeasurable', label);
    return { identity: value, bytes, byteClass: 'gpu-or-display' };
  }
  return null;
}

/** How many numbers `element` holds if it is a number or a small record of numbers, else null. No getter is called. */
function numbersIn(element: unknown, keys: string[]): number | null {
  if (typeof element === 'number') return 1;
  if (typeof element !== 'object' || element === null) return null;
  const prototype = Object.getPrototypeOf(element) as object | null;
  if (prototype !== Object.prototype && prototype !== null) return null;
  const own = Reflect.ownKeys(element);
  if (!own.length || own.length > MAX_POINT_KEYS) return null;
  for (const key of own) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(element, key)!;
    if (!('value' in descriptor) || typeof descriptor.value !== 'number') return null;
    keys.push(key);
  }
  return own.length;
}

class Walk {
  readonly holdings = new Map<object, CensusHolding>();
  /** Keyed by value, so a string many places name is counted once. */
  readonly strings = new Map<string, CensusOwner>();
  private readonly visited = new Set<object>();
  private nodes: number;
  private pointElements: number;
  private pointBytes: number;

  constructor({ maxNodes, maxPointElements, maxPointBytes }: PhotoCensusSources) {
    this.nodes = maxNodes ?? DEFAULT_MAX_NODES;
    this.pointElements = maxPointElements ?? DEFAULT_MAX_POINT_ELEMENTS;
    this.pointBytes = maxPointBytes ?? DEFAULT_MAX_POINT_BYTES;
  }

  private spend(nodes: number, label: string) {
    this.nodes -= nodes;
    if (this.nodes < 0) refuse('node-limit', label);
  }

  private string(value: string, owner: CensusOwner) {
    if (!this.strings.has(value)) this.strings.set(value, owner);
  }

  /** The first owner to reach a backing keeps it, so workspace roots are walked before photo roots. */
  root(value: unknown, owner: CensusOwner, label: string) {
    const stack: unknown[] = [value];
    while (stack.length) this.visit(stack.pop(), owner, label, stack);
  }

  /**
   * Counts a list of numbers or points as one holding. False leaves the list to the ordinary walk, which refuses or counts
   * whatever in it is something else.
   */
  private points(list: readonly unknown[], owner: CensusOwner, label: string): boolean {
    // An accessor's descriptor has no value, so it reads as not a point and reaches the walk, which refuses it uncalled.
    const at = (index: number) => Object.getOwnPropertyDescriptor(list, index)?.value as unknown;
    if (numbersIn(at(0), []) === null) return false;
    if (list.length > this.pointElements) refuse('point-limit', label);
    const keys: string[] = [];
    let bytes = 0;
    for (let index = 0; index < list.length; index += 1) {
      keys.length = 0;
      const numbers = numbersIn(at(index), keys);
      if (numbers === null) return false;
      for (const key of keys) this.string(key, owner);
      bytes += numbers * 8;
      if (bytes > this.pointBytes) refuse('point-limit', label);
    }
    // An extra property on the list could be anything, a raster included.
    if (Reflect.ownKeys(list).length !== list.length + 1) return false;
    this.pointElements -= list.length;
    this.pointBytes -= bytes;
    this.holdings.set(list, Object.freeze({ identity: list, bytes, byteClass: 'cpu', owner }));
    return true;
  }

  private visit(value: unknown, owner: CensusOwner, label: string, stack: unknown[]) {
    if (typeof value === 'function') refuse('function', label);
    if (typeof value === 'string') this.string(value, owner);
    if (typeof value !== 'object' || value === null || this.visited.has(value)) return;
    this.visited.add(value);
    this.spend(1, label);
    const prototype = Object.getPrototypeOf(value) as object | null;
    const isArray = Array.isArray(value) && prototype === Array.prototype;
    if (isArray && this.points(value as unknown[], owner, label)) return;
    if (isArray || (!Array.isArray(value) && (prototype === Object.prototype || prototype === null))) {
      // Refused before the key list of a huge array is allocated.
      if (isArray) this.spend((value as unknown[]).length, label);
      const keys = Reflect.ownKeys(value);
      if (!isArray) this.spend(keys.length, label);
      const data: Record<string, unknown> = Object.create(null);
      for (const key of keys) {
        if (typeof key !== 'string') refuse('symbol-key', label);
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!('value' in descriptor)) refuse('accessor', `${label}.${key}`);
        if (!isArray) {
          data[key] = descriptor.value;
          this.string(key, owner);
        }
        stack.push(descriptor.value);
      }
      if (!isArray) checkLayerData(data, label);
      return;
    }
    if (prototype === Map.prototype || prototype === Set.prototype) {
      if (Reflect.ownKeys(value).length) refuse('unknown-instance', label);
      const isMap = prototype === Map.prototype;
      const entries = isMap
        ? Map.prototype.entries.call(value as Map<unknown, unknown>)
        : Set.prototype.values.call(value as Set<unknown>);
      for (const entry of entries) {
        this.spend(1, label);
        if (isMap) stack.push(...(entry as [unknown, unknown]));
        else stack.push(entry);
      }
      return;
    }
    const backing = backingOf(value, prototype, label) ?? refuse('unknown-instance', label);
    if (!this.holdings.has(backing.identity)) this.holdings.set(backing.identity, Object.freeze({ ...backing, owner }));
  }
}

/** Text, shapes and layer operations are drawn on surfaces this census cannot see. */
function checkLayerData(data: Record<string, unknown>, label: string) {
  if (Array.isArray(data.operations) && data.operations.length > 0) refuse('unsupported-layer', `${label} operations`);
  if (data.kind !== 'tool') return;
  const args = data.args;
  const toolName =
    typeof args === 'object' && args !== null ? Object.getOwnPropertyDescriptor(args, 'toolName')?.value : undefined;
  if (!RETAINED_PAINT_SOURCE_TOOL_NAMES.has(toolName as never)) refuse('unsupported-layer', `${label} tool source`);
}

function presentationHoldings({ store }: PhotoCensusSources) {
  // Without the store's own scope its bitmaps would be missed without a trace.
  if (typeof store.censusPresentationHoldings !== 'function') refuse('no-presentation-scope', 'store');
  return store.censusPresentationHoldings();
}

/** Caches that belong to no document and so survive closing the photo. */
function moduleCacheHoldings(): readonly unknown[] {
  return [
    ...textRasterCacheHoldings(),
    ...selectionOutlineCacheHoldings(),
    ...decodedMaskCacheHoldings(),
    ...bandLutCacheHoldings(),
    // Listed by recency, so a cache hit alone would move the roots compared by position. A key is only its text: sorted,
    // the same keys read the same.
    ...[...nestedMaterializationKeys()].sort(),
  ];
}

/** The canvases the store names. A hidden one still holds its backing store. */
export function displayRefs({ store }: Pick<PhotoCensusSources, 'store'>) {
  return DISPLAY_CANVAS_REFS.map((key) => store[key]);
}

/** Everything the walk starts from, as identities: any difference between two reads means the photo changed. */
function readRoots(sources: PhotoCensusSources): unknown[] {
  const { store, registry } = sources;
  const state = store.getCurrentState();
  const held = registry.censusHoldings();
  const canvases = displayRefs(sources).map((ref) => ref.current);
  return [
    state,
    registry.getDocumentGeneration(state.documentId),
    store.replayAnchor?.current ?? null,
    store.previewLayers.current,
    store.currentArgs.current,
    store.currentArgsForCommit.current,
    ...sources.openDocumentIds(),
    held.pendingMaterializations,
    held.releaseFailures,
    ...held.assets.flatMap((asset) => [asset.bitmap, asset.retainCount, asset.baselineDocumentIds.join()]),
    ...held.cache.flatMap((entry) => [entry.bitmap, entry.metadata, entry.retainCount, entry.documentId]),
    ...presentationHoldings(sources).flatMap((entry) => [entry.bitmap, entry.documentIds.join(), entry.leases]),
    ...moduleCacheHoldings(),
    // Their sizes are compared as `displayBytes`.
    ...canvases,
  ];
}

function sameRoots(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
}

function requireIdle(sources: PhotoCensusSources) {
  const { store, registry } = sources;
  const state = store.getCurrentState();
  const { documentId } = state;
  if (documentId === UNINITIALIZED_DOCUMENT_ID) refuse('no-document', documentId);
  const open = sources.openDocumentIds();
  if (open.length !== 1 || open[0] !== documentId) refuse('multiple-photos', `${open.length} open`);
  if (store.hasPendingHistoryReplayPresentation(documentId, state.documentRevision)) {
    refuse('pending-history', 'replay');
  }
  if (state.selections.length || state.activeSelectionId !== null) refuse('selection', 'committed');
  if (state.selectionDraft.status !== 'idle') refuse('selection', 'draft');
  if (readSelectionDragPreview() !== null) refuse('preview', 'selection drag');
  if (store.transientToolPreview.current) refuse('preview', 'tool');
  if (Object.keys(store.previewLayers.current).length) refuse('preview', 'layers');
  if (isDocumentGestureOpen()) refuse('gesture', 'open');
  if (state.durableRenderProjection !== null) refuse('durable-projection', 'selected');
  if (!SUPPORTED_TOOLS.has(state.toolName)) refuse('unsupported-tool', state.toolName);
  const held = registry.censusHoldings();
  if (held.pendingMaterializations) refuse('pending-work', 'materialization');
  if (isAutosaveRunning()) refuse('pending-work', 'autosave');
  if (held.releaseFailures) refuse('release-failure', 'registry');
  if (hasUnfreedDocumentSurfaces()) refuse('release-failure', 'document canvases');
  if (hasPrecomputedFilterResult()) refuse('pending-work', 'filter result');
  if (displayRefs(sources).some(isDocumentSurfacePending)) {
    refuse('pending-work', 'staged canvases');
  }
  if (hasWebGL2FilterRunResources()) refuse('gpu-runner', 'textures of a run');
  if (hasCachedFft1dPlans()) refuse('filter-plans', 'FFT');
}

function walkSources(sources: PhotoCensusSources, documentId: string): Walk {
  const { store, registry } = sources;
  const walk = new Walk(sources);
  const state = store.getCurrentState();
  const held = registry.censusHoldings();
  const foreign = (ids: readonly (string | undefined)[], label: string) => {
    if (ids.some((id) => id !== undefined && id !== documentId)) refuse('foreign-holding', label);
  };

  walk.root(state.selectionClipboard, 'workspace', 'clipboard');
  for (const cached of moduleCacheHoldings()) walk.root(cached, 'workspace', 'module caches');
  for (const entry of held.cache) {
    foreign([entry.documentId], 'registry cache');
    if (entry.documentId !== undefined) continue;
    walk.root([entry.bitmap, entry.metadata, entry.key, entry.cacheKey], 'workspace', 'global cache');
  }

  for (const key of Reflect.ownKeys(state)) {
    if (typeof key !== 'string') refuse('symbol-key', 'state');
    if (key === 'selectionClipboard' || NOT_DOCUMENT_DATA.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(state, key)!;
    if (!('value' in descriptor)) refuse('accessor', `state.${key}`);
    walk.root(descriptor.value, 'photo', key);
  }
  walk.root(store.replayAnchor?.current ?? null, 'photo', 'replay anchor');
  walk.root(store.currentArgs.current, 'photo', 'current args');
  walk.root(store.currentArgsForCommit.current, 'photo', 'commit args');
  for (const asset of held.assets) {
    // With no baseline left, only a lease holds it, and the record names who registered it.
    foreign(asset.baselineDocumentIds.length ? asset.baselineDocumentIds : [asset.documentId], 'registry asset');
    walk.root(asset.bitmap, 'photo', 'registry asset');
  }
  for (const entry of held.cache) {
    if (entry.documentId === undefined) continue;
    walk.root([entry.bitmap, entry.metadata, entry.key, entry.cacheKey], 'photo', 'registry cache');
  }
  for (const entry of presentationHoldings(sources)) {
    foreign(entry.documentIds, 'presentation');
    walk.root(entry.bitmap, 'photo', 'presentation');
  }
  return walk;
}

function displayCanvasBytes(
  sources: Pick<PhotoCensusSources, 'store'>,
  holdings: ReadonlyMap<object, CensusHolding>
): number {
  let bytes = 0;
  const seen = new Set<object>(holdings.keys());
  for (const ref of displayRefs(sources)) {
    const canvas = ref.current;
    if (!canvas || seen.has(canvas)) continue;
    seen.add(canvas);
    const backing =
      backingOf(canvas, Object.getPrototypeOf(canvas), 'display') ?? refuse('unknown-instance', 'display');
    bytes = safeBytes(bytes + backing.bytes, 'display');
  }
  return bytes;
}

/** What the display canvases hold now, at their actual backing sizes; null when one of them cannot be measured. */
export function liveDisplayCanvasBytes(sources: Pick<PhotoCensusSources, 'store'>): number | null {
  try {
    return displayCanvasBytes(sources, new Map());
  } catch {
    return null;
  }
}

function stringBytesOf(strings: ReadonlyMap<string, CensusOwner>) {
  const bytes: Record<CensusOwner, number> = { photo: 0, workspace: 0 };
  for (const [value, owner] of strings) bytes[owner] = safeBytes(bytes[owner] + value.length * 2, 'strings');
  return bytes;
}

function totalsOf(holdings: Iterable<CensusHolding>, stringBytes: Readonly<Record<CensusOwner, number>>) {
  const totals: Record<CensusOwner, Record<CensusByteClass, number>> = {
    photo: { cpu: 0, 'gpu-or-display': 0, encoded: 0 },
    workspace: { cpu: 0, 'gpu-or-display': 0, encoded: 0 },
  };
  const strings = (['photo', 'workspace'] as const).map(
    (owner) => ({ owner, byteClass: 'cpu', bytes: stringBytes[owner] }) as const
  );
  for (const { owner, byteClass, bytes } of [...holdings, ...strings]) {
    totals[owner][byteClass] = safeBytes(totals[owner][byteClass] + bytes, 'total');
  }
  return totals;
}

/** Looks at nothing but this module's own refusal: anything else thrown may throw again when it is read. */
function refusalFor(thrown: unknown): PhotoCensus {
  try {
    if (thrown instanceof Refusal) return { ok: false, reason: thrown.reason, detail: thrown.detail };
  } catch {
    // A revoked proxy throws even from `instanceof`.
  }
  return { ok: false, reason: 'unreadable', detail: 'a source could not be read' };
}

/** Synchronous: a caller that must act on the result does so before yielding, or rechecks with `isPhotoCensusCurrent`. */
export function takeOutgoingPhotoCensus(sources: PhotoCensusSources): PhotoCensus {
  try {
    const roots = readRoots(sources);
    requireIdle(sources);
    const { documentId } = sources.store.getCurrentState();
    const walk = walkSources(sources, documentId);
    const displayBytes = displayCanvasBytes(sources, walk.holdings);
    const stringBytes = stringBytesOf(walk.strings);
    const totals = totalsOf(walk.holdings.values(), stringBytes);
    if (!sameRoots(roots, readRoots(sources))) refuse('changed', 'during the walk');
    return Object.freeze({
      ok: true,
      documentId,
      generation: sources.registry.getDocumentGeneration(documentId),
      holdings: Object.freeze([...walk.holdings.values()]),
      totals,
      stringBytes,
      displayBytes,
      stamp: Object.freeze({ roots: Object.freeze(roots) }),
    });
  } catch (error) {
    return refusalFor(error);
  }
}

/**
 * Whether a fresh census would name the same roots and the same backings. It walks again, because a container mutated in place
 * keeps its identity. A census holds references to what it counted, so drop it once it has been used.
 */
export function isPhotoCensusCurrent(census: PhotoCensus, sources: PhotoCensusSources): boolean {
  if (!census.ok) return false;
  const now = takeOutgoingPhotoCensus(sources);
  return (
    now.ok &&
    now.displayBytes === census.displayBytes &&
    now.stringBytes.photo === census.stringBytes.photo &&
    now.stringBytes.workspace === census.stringBytes.workspace &&
    sameRoots(census.stamp.roots, now.stamp.roots) &&
    now.holdings.length === census.holdings.length &&
    now.holdings.every((holding, index) => {
      const before = census.holdings[index]!;
      return holding.identity === before.identity && holding.bytes === before.bytes && holding.owner === before.owner;
    })
  );
}
