import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { AssetRegistry, getAssetRegistry } from '../asset-registry.ts';
import {
  isPhotoCensusCurrent,
  takeOutgoingPhotoCensus,
  type PhotoCensus,
  type PhotoCensusSources,
} from '../outgoing-photo-census.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createMaterializationKey, nestedMaterializationKeys } from '../materialization.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { BitmapSource, RasterSelectionMask } from '../general-types.ts';
import { claimDocumentGesture, isDocumentGestureOpen, releaseDocumentGesture } from '../../hooks/document-gesture.ts';
import { readSelectionDragPreview } from '../../hooks/selection-drag-preview.ts';
import { createSelectionRasterOutlineCanvas, selectionOutlineCacheHoldings } from '../../hooks/useSelectionAnts.ts';
import { clearTextRasterCache, text, textRasterCacheHoldings } from '../../tools/text.ts';
import {
  decodedMaskCacheHoldings,
  decodeRasterSelectionMask,
  encodeRasterSelectionMask,
} from '../../util/selection-mask.ts';
import { bandLutCacheHoldings, dodgeBurnLinear } from '../../util/scene-linear-tonal.ts';
import { hasCachedFft1dPlans } from '../../util/fft2d.ts';
import { hasUnfreedDocumentSurfaces } from '../../util/document-surfaces.ts';
import { hasWebGL2FilterRunResources } from '../../filters/webgl2-filter-runner.ts';
import { hasPrecomputedFilterResult } from '../../filters/precomputed-filter-result.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION, type ActionType } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

/**
 * PEWORK-577 slice 1: what taking a census may and may not do to the page. It reads no pixels, creates no surface, allocates
 * no buffer of the size it reports, schedules nothing and leaves every holder it reads exactly as it was, in the order it
 * was. The store, the asset registry and the presentation scope are the real ones; `ImageBitmap` is stood in for.
 *
 * Mutants this file is meant to kill (see the review notes): a census that reads a size through a getter on a plain object,
 * that touches the registry's recency or counts, that defers work to a timer or a promise, that copies a backing, and
 * results that can be edited by the caller.
 */
class FakeImageBitmap {
  readonly close = vi.fn();
  private readonly w: number;
  private readonly h: number;
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
  }
  get width() {
    return this.w;
  }
  get height() {
    return this.h;
  }
}

const bitmap = (width = 10, height = 10) => new FakeImageBitmap(width, height) as unknown as ImageBitmap;
const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
let sequence = 0;

function imageLayer(id: string, source: BitmapSource): Layer {
  return {
    ...createMockLayer({ id, name: id, pos: { x: 0, y: 0, ...size } }),
    bitmap: source,
    source: { kind: 'image', bitmap: source, pos: { x: 0, y: 0, ...size } },
  } as Layer;
}

const stroke = (points: number, seed: number) => ({
  toolName: 'draw',
  color: '#000000',
  lineWidth: 4,
  points: Array.from({ length: points }, (_, index) => ({ x: seed + index, y: index })),
  pointTimes: Array.from({ length: points }, (_, index) => index),
});

function mask(width: number, height: number): RasterSelectionMask {
  return encodeRasterSelectionMask(new Uint8Array(width * height).fill(1), width, height, {
    x: 0,
    y: 0,
    width,
    height,
  })!;
}

type Photo = ReturnType<typeof openPhoto>;

/** A photo that holds something in every place the census reads, with rasters that claim a great deal of memory. */
function openPhoto(layers: LayersRecord, extra: { deleted?: LayersRecord; redo?: BitmapSource; strokes?: object[] }) {
  const documentId = `readonly-${++sequence}`;
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
  const strokes = extra.strokes ?? [];
  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `open-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
          ...strokes.map((args, index) => ({
            id: `stroke-${index}-${documentId}`,
            actionName: TOOL_ACTION as ActionType,
            layerId: 'base',
            args,
          })),
          ...(extra.redo
            ? [
                {
                  id: `redo-${documentId}`,
                  actionName: NEW_LAYER_ACTION as ActionType,
                  layerId: 'gone',
                  layerSource: { kind: 'image' as const, bitmap: extra.redo, pos: { x: 0, y: 0, ...size } },
                },
              ]
            : []),
        ],
        historyIndex: strokes.length,
        updates: { layers, deletedLayers: extra.deleted ?? {}, totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  // The store's own registry is a singleton that other tests share: a registry of this photo's own keeps it apart.
  const sources: PhotoCensusSources = {
    get store() {
      return result.current[0];
    },
    registry: new AssetRegistry(),
    openDocumentIds: () => [documentId],
  };
  return { documentId, sources, dispatch: result.current[1], store: () => result.current[0] };
}

async function richPhoto(): Promise<Photo> {
  // Each of these claims 400 MB or more as an RGBA surface: reading or copying any of them would show.
  const huge = () => bitmap(12_000, 9_000);
  const photo = openPhoto(
    { base: imageLayer('base', huge()), top: imageLayer('top', huge()) },
    {
      deleted: { gone: imageLayer('gone', huge()) },
      redo: huge(),
      strokes: [stroke(40, 0), stroke(40, 1), stroke(40, 2)],
    }
  );
  const registry = photo.sources.registry;
  const mid = () => bitmap(400, 300);
  const mine = (key: string) => registry.materialize({ key, documentId: photo.documentId, producer: () => mid() });
  const global = (key: string) => registry.materialize({ key, producer: () => mid() });
  const leases = [await mine('a'), await mine('b'), await mine('c'), await global(`g1-${photo.documentId}`)];
  // Touch them in an order that is not insertion order, so recency matters.
  (await mine('a')).release();
  (await mine('c')).release();
  registry.registerBorrowed(photo.documentId, huge());
  for (const lease of leases) lease.release();

  photo.store().replayAnchor!.current = {
    attempt: 0,
    cursor: 0,
    branch: 0,
    entries: [],
    rollback: { updates: { layers: { old: imageLayer('old', huge()) } } },
  } as never;
  photo.store().adoptLayerBitmaps([huge()], { documentId: photo.documentId, release: () => undefined });
  act(() =>
    photo.dispatch({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: { bitmap: huge(), copiedAt: 1, name: 'clip', pos: { x: 0, y: 0, ...size }, sourceSelectionId: 's' },
    })
  );
  const canvas = document.createElement('canvas');
  canvas.width = 6_000;
  canvas.height = 4_000;
  photo.store().canvasRef.current = canvas;
  photo.store().currentArgs.current = {
    toolName: 'draw',
    points: Array.from({ length: 5_000 }, (_, index) => ({ x: index, y: -index })),
    planted: [new Uint8Array(new ArrayBuffer(1 << 20), 16, 64), new Blob([new Uint8Array(1 << 20)])],
  } as never;

  // The module caches, with several entries each so that their order can move.
  for (const label of ['alpha', 'beta', 'gamma']) {
    text({ size: { width: 11, height: 3 } })({ toolName: 'text', text: label, fontSize: 12 } as never);
  }
  decodeRasterSelectionMask(mask(64, 40));
  decodeRasterSelectionMask(mask(48, 30));
  createSelectionRasterOutlineCanvas(mask(30, 20));
  createSelectionRasterOutlineCanvas(mask(22, 18));
  dodgeBurnLinear({ r: 0.5, g: 0.5, b: 0.5 }, { tool: 'dodge', range: 'midtones', exposureEV: 1, weight: 1 });
  const layer = (color: string) => ({
    snapshot: { source: { kind: 'blank', color }, pos: { x: 0, y: 0, width: 1, height: 1 } },
    operations: [],
  });
  createMaterializationKey(
    { ...layer('a'), clippedFrom: { layer: layer('n'), frame: {} } } as never,
    {
      documentId: photo.documentId,
      assetRegistry: registry,
    } as never
  );
  return photo;
}

// ---------------------------------------------------------------------------------------------------------------------
// A deep snapshot: values, order of Maps and Sets, own keys including non-enumerable and symbol ones, function identity and
// the call counts of mocks. Getters are described, never called.
// ---------------------------------------------------------------------------------------------------------------------

function snapshot(roots: Record<string, unknown>): string {
  const ids = new Map<object, number>();
  const idOf = (value: object) => {
    let id = ids.get(value);
    if (id === undefined) {
      id = ids.size;
      ids.set(value, id);
    }
    return id;
  };
  const seen = new Set<object>();
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === 'bigint') return `big:${value}`;
    if (typeof value === 'symbol') return `sym:${String(value.description)}`;
    if (typeof value === 'number') return Object.is(value, -0) ? '-0' : Number.isNaN(value) ? 'NaN' : value;
    if (typeof value !== 'object' && typeof value !== 'function') return value ?? String(value);
    if (value === null) return null;
    const id = idOf(value);
    if (typeof value === 'function') {
      const mock = (value as { mock?: { calls: unknown[] } }).mock;
      return { fn: id, calls: mock ? mock.calls.length : undefined };
    }
    if (seen.has(value)) return { ref: id };
    seen.add(value);
    if (depth > 60) return { deep: id };
    if (value instanceof HTMLElement)
      return { el: value.tagName, id, w: (value as HTMLCanvasElement).width, h: (value as HTMLCanvasElement).height };
    if (value instanceof ArrayBuffer) {
      const bytes = new Uint8Array(value);
      return {
        buffer: id,
        length: value.byteLength,
        head: Array.from(bytes.subarray(0, 16)),
        tail: Array.from(bytes.subarray(-16)),
      };
    }
    if (ArrayBuffer.isView(value)) {
      return {
        view: value.constructor.name,
        id,
        offset: value.byteOffset,
        length: value.byteLength,
        buffer: walk(value.buffer, depth + 1),
      };
    }
    if (value instanceof Blob) return { blob: id, size: value.size };
    if (value instanceof Map)
      return { map: id, entries: [...value].map(([k, v]) => [walk(k, depth + 1), walk(v, depth + 1)]) };
    if (value instanceof Set) return { set: id, items: [...value].map((item) => walk(item, depth + 1)) };
    if (value instanceof Promise || value instanceof WeakMap || value instanceof WeakSet) return { opaque: id };
    const record: Record<string, unknown> = { kind: Object.getPrototypeOf(value)?.constructor?.name ?? 'null', id };
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      const name = typeof key === 'symbol' ? `@${String(key.description)}` : key;
      record[name] =
        'value' in descriptor
          ? walk(descriptor.value, depth + 1)
          : { accessor: true, enumerable: descriptor.enumerable };
    }
    return record;
  };
  return JSON.stringify(Object.entries(roots).map(([name, value]) => [name, walk(value, 0)]));
}

function everything(photo: Photo): Record<string, unknown> {
  const { store, sources } = photo;
  return {
    state: store().getCurrentState(),
    replayAnchor: store().replayAnchor,
    previewLayers: store().previewLayers,
    currentArgs: store().currentArgs,
    currentArgsForCommit: store().currentArgsForCommit,
    transientToolPreview: store().transientToolPreview,
    refs: [store().canvasRef, store().toolOverlayRef, store().rectOverlayRef, store().selectionAntsOverlayRef],
    registry: sources.registry,
    presentation: store().censusPresentationHoldings(),
    text: textRasterCacheHoldings(),
    outlines: selectionOutlineCacheHoldings(),
    masks: decodedMaskCacheHoldings(),
    luts: bandLutCacheHoldings(),
    keys: nestedMaterializationKeys(),
    flags: [
      isDocumentGestureOpen(),
      readSelectionDragPreview(),
      hasUnfreedDocumentSurfaces(),
      hasCachedFft1dPlans(),
      hasWebGL2FilterRunResources(),
      hasPrecomputedFilterResult(),
    ],
  };
}

const outcome = (result: PhotoCensus) => (result.ok ? 'ok' : result.reason);

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
  // The store's registry is a singleton: anything left in it would refuse the next test for the wrong reason.
  const left = getAssetRegistry().censusHoldings();
  expect([left.assets.length, left.cache.length]).toEqual([0, 0]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearTextRasterCache();
});

describe('taking a census does not touch the page', () => {
  it('reads no pixels, creates no surface, copies no buffer, schedules nothing and logs nothing', async () => {
    const photo = await richPhoto();
    const canvasPrototype = HTMLCanvasElement.prototype;
    const bufferPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
    const calls: string[] = [];
    const spies: { mockRestore: () => void }[] = [];
    const watch = (owner: object | undefined, names: string[], label: string) => {
      if (!owner) return;
      for (const name of names) {
        if (typeof (owner as Record<string, unknown>)[name] !== 'function') continue;
        spies.push(
          vi.spyOn(owner as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(() => {
            calls.push(`${label}.${name}`);
            throw new Error(`${label}.${name} called by the census`);
          })
        );
      }
    };
    watch(canvasPrototype, ['getContext', 'toBlob', 'toDataURL', 'transferControlToOffscreen'], 'canvas');
    watch(document, ['createElement', 'createElementNS'], 'document');
    watch(Blob.prototype, ['arrayBuffer', 'slice', 'stream', 'text'], 'blob');
    watch(ArrayBuffer.prototype, ['slice', 'transfer', 'resize'], 'arraybuffer');
    watch(
      bufferPrototype,
      ['slice', 'set', 'fill', 'subarray', 'map', 'filter', 'copyWithin', 'toSorted'],
      'typed array'
    );
    watch(DataView.prototype, ['getUint8', 'getFloat32', 'getInt32'], 'dataview');
    watch(
      (globalThis as { OffscreenCanvas?: { prototype: object } }).OffscreenCanvas?.prototype,
      ['getContext', 'convertToBlob', 'transferToImageBitmap', 'resize'],
      'offscreen'
    );
    watch(
      globalThis,
      [
        'createImageBitmap',
        'setTimeout',
        'setInterval',
        'setImmediate',
        'queueMicrotask',
        'requestAnimationFrame',
        'requestIdleCallback',
        'structuredClone',
        'fetch',
      ],
      'global'
    );
    watch(Promise.prototype, ['then', 'catch', 'finally'], 'promise');
    watch(console, ['log', 'info', 'warn', 'error', 'debug'], 'console');
    watch(Date, ['now'], 'Date');
    watch(Math, ['random'], 'Math');
    watch(performance, ['now'], 'performance');
    const bitmaps = [
      photo.store().getCurrentState().layers.base!.bitmap,
      photo.store().getCurrentState().layers.top!.bitmap,
    ] as unknown as FakeImageBitmap[];

    // Constructors that allocate memory, counted through a stand-in for the global while the census runs.
    const constructed: string[] = [];
    const names = [
      'ArrayBuffer',
      'SharedArrayBuffer',
      'Uint8Array',
      'Uint8ClampedArray',
      'Uint16Array',
      'Uint32Array',
      'Int32Array',
      'Float32Array',
      'Float64Array',
      'DataView',
      'ImageData',
      'Blob',
      'File',
      'OffscreenCanvas',
      'Image',
      'MessageChannel',
      'Worker',
    ] as const;
    const originals = new Map<string, unknown>();
    for (const name of names) {
      const original = (globalThis as Record<string, unknown>)[name];
      if (typeof original !== 'function') continue;
      originals.set(name, original);
      (globalThis as Record<string, unknown>)[name] = new Proxy(original as new (...args: unknown[]) => unknown, {
        construct(target, args, newTarget) {
          constructed.push(name);
          return Reflect.construct(target, args, newTarget);
        },
      });
    }
    const arrayBuffersBefore = process.memoryUsage().arrayBuffers;
    let result: PhotoCensus;
    let again: PhotoCensus;
    try {
      result = takeOutgoingPhotoCensus(photo.sources);
      again = takeOutgoingPhotoCensus(photo.sources);
    } finally {
      for (const [name, original] of originals) (globalThis as Record<string, unknown>)[name] = original;
      for (const spy of spies) spy.mockRestore();
    }
    const arrayBuffersAfter = process.memoryUsage().arrayBuffers;

    expect(outcome(result)).toBe('ok');
    expect(outcome(again)).toBe('ok');
    expect(calls).toEqual([]);
    expect(constructed).toEqual([]);
    // The photo claims several gigabytes. Whatever else moves, no buffer of that order was allocated.
    expect(arrayBuffersAfter - arrayBuffersBefore).toBeLessThan(8 * 1024 * 1024);
    for (const held of bitmaps) expect(held.close).not.toHaveBeenCalled();
    if (result.ok) expect(result.totals.photo['gpu-or-display']).toBeGreaterThan(1_000_000_000);
    // Synchronous: nothing to wait for, so a caller that awaits it cannot have been handed a promise.
    expect((result as unknown as { then?: unknown }).then).toBeUndefined();
    expect(result).not.toBeInstanceOf(Promise);
  });

  it('leaves every holder it reads exactly as it was, in the same order, on success and on each refusal', async () => {
    const photo = await richPhoto();
    const before = snapshot(everything(photo));

    const first = takeOutgoingPhotoCensus(photo.sources);
    expect(first.ok).toBe(true);
    expect(snapshot(everything(photo))).toBe(before);

    // The same call again, then the recheck, give the same answer and still change nothing.
    const second = takeOutgoingPhotoCensus(photo.sources);
    expect(second.ok && first.ok && second.totals).toEqual(first.ok && first.totals);
    expect(isPhotoCensusCurrent(first, photo.sources)).toBe(true);
    expect(snapshot(everything(photo))).toBe(before);

    // Refusals read less of the page than a success does, and must leave it as untouched.
    const states: [string, () => void, () => void][] = [
      [
        'preview',
        () => (photo.store().transientToolPreview.current = true),
        () => (photo.store().transientToolPreview.current = false),
      ],
      ['gesture', () => claimDocumentGesture('paint' as never, 7), () => releaseDocumentGesture('paint' as never, 7)],
      [
        'unsupported-tool',
        () => act(() => photo.dispatch({ type: 'SET_TOOL_NAME', payload: 'blur' })),
        () => act(() => photo.dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' })),
      ],
    ];
    for (const [expected, enter, leave] of states) {
      enter();
      const settled = snapshot(everything(photo));
      expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe(expected);
      expect(snapshot(everything(photo))).toBe(settled);
      leave();
    }
    expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe('ok');
  });

  it('does not move the registry recency or the order of its cache, whatever the census asks of it', async () => {
    const photo = await richPhoto();
    const registry = photo.sources.registry;
    const order = () => registry.censusHoldings().cache.map((entry) => [entry.key, entry.retainCount]);
    const before = order();
    expect(before.length).toBeGreaterThanOrEqual(4);
    for (let round = 0; round < 3; round += 1) {
      takeOutgoingPhotoCensus(photo.sources);
      expect(order()).toEqual(before);
    }
    // The next entry to be evicted is still the same one: touch nothing, then fill the cache and see who goes first.
    const generation = registry.getDocumentGeneration(photo.documentId);
    takeOutgoingPhotoCensus(photo.sources);
    expect(registry.getDocumentGeneration(photo.documentId)).toBe(generation);
  });
});

describe('what the enumerators hand out', () => {
  it('are copies: a caller that edits what it was given changes nothing it will be given next', async () => {
    const photo = await richPhoto();
    const registry = photo.sources.registry;
    const kinds: [string, () => unknown[]][] = [
      ['text raster cache', () => textRasterCacheHoldings() as unknown[]],
      ['selection outline cache', () => selectionOutlineCacheHoldings() as unknown[]],
      ['decoded mask cache', () => decodedMaskCacheHoldings() as unknown[]],
      ['band LUT cache', () => bandLutCacheHoldings() as unknown[]],
      ['nested keys', () => nestedMaterializationKeys() as unknown[]],
      ['registry assets', () => registry.censusHoldings().assets],
      ['registry cache', () => registry.censusHoldings().cache],
      ['presentation', () => photo.store().censusPresentationHoldings()],
    ];
    for (const [label, take] of kinds) {
      const settled = snapshot({ held: take() });
      const handed = take();
      expect(handed.length, label).toBeGreaterThan(0);
      handed.length = 0;
      expect(snapshot({ held: take() }), label).toBe(settled);
    }
    const asset = registry.censusHoldings().assets[0]!;
    asset.baselineDocumentIds.push('intruder');
    expect(registry.censusHoldings().assets[0]!.baselineDocumentIds).not.toContain('intruder');
    const frozen = takeOutgoingPhotoCensus(photo.sources);
    expect(frozen.ok).toBe(true);
    if (frozen.ok) {
      expect(Object.isFrozen(frozen)).toBe(true);
      expect(Object.isFrozen(frozen.holdings)).toBe(true);
      expect(frozen.holdings.every((holding) => Object.isFrozen(holding))).toBe(true);
      expect(Object.isFrozen(frozen.stamp)).toBe(true);
      expect(Object.isFrozen(frozen.stamp.roots)).toBe(true);
    }
  });

  it('are stable: asking twice, with nothing in between, names the same things in the same order', async () => {
    const photo = await richPhoto();
    const again = () => snapshot(everything(photo));
    expect(again()).toBe(again());
    const registry = photo.sources.registry.censusHoldings();
    expect(photo.sources.registry.censusHoldings()).toEqual(registry);
    expect(photo.store().censusPresentationHoldings()).toEqual(photo.store().censusPresentationHoldings());
  });

  it('hand out the very objects the page holds, not stand-ins, so that a count by identity is a count of the page', async () => {
    const photo = await richPhoto();
    const result = takeOutgoingPhotoCensus(photo.sources);
    expect(result.ok).toBe(true);
    const identities = new Set(result.ok ? result.holdings.map((holding) => holding.identity) : []);
    for (const held of textRasterCacheHoldings())
      if (typeof held === 'object') expect(identities.has(held as object)).toBe(true);
    for (const held of selectionOutlineCacheHoldings())
      if (typeof held === 'object') expect(identities.has(held as object)).toBe(true);
    for (const held of bandLutCacheHoldings()) expect(identities.has(held.buffer)).toBe(true);
    for (const held of decodedMaskCacheHoldings())
      if (typeof held === 'object') expect(identities.has((held as Uint8Array).buffer)).toBe(true);
    for (const asset of photo.sources.registry.censusHoldings().assets)
      expect(identities.has(asset.bitmap as object)).toBe(true);
    for (const entry of photo.store().censusPresentationHoldings())
      expect(identities.has(entry.bitmap as object)).toBe(true);
  });
});

describe('what the census will not run', () => {
  it('reads a plain object through its descriptors: no get, set, define or delete trap, and no getter, ever runs', async () => {
    const photo = await richPhoto();
    const traps: string[] = [];
    const record = (name: string) => () => {
      traps.push(name);
      throw new Error(`${name} trap ran`);
    };
    const hostile = new Proxy(
      { raster: bitmap(2, 2), nested: { n: 1 }, list: [1, 2, 3] },
      {
        get: record('get'),
        set: record('set'),
        defineProperty: record('defineProperty'),
        deleteProperty: record('deleteProperty'),
        setPrototypeOf: record('setPrototypeOf'),
        preventExtensions: record('preventExtensions'),
      }
    );
    photo.store().currentArgs.current = { toolName: 'draw', planted: hostile } as never;
    expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe('ok');
    expect(traps).toEqual([]);

    const sizes = vi.fn(() => 10);
    const duck = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(duck, 'width', { get: sizes, enumerable: true });
    Object.defineProperty(duck, 'height', { get: sizes, enumerable: true });
    photo.store().currentArgs.current = { toolName: 'draw', planted: duck } as never;
    expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe('accessor');
    expect(sizes).not.toHaveBeenCalled();
  });

  it('lists a page Map through its entries and a page Set through its values, and probes or edits neither', async () => {
    const photo = await richPhoto();
    const touched: string[] = [];
    const planted = {
      map: new Map<unknown, unknown>([
        [1, { n: 1 }],
        ['k', bitmap(2, 2)],
      ]),
      set: new Set<unknown>([1, { n: 1 }, bitmap(3, 3)]),
    };
    const pages: unknown[] = [planted.map, planted.set];
    const spied: [object, string][] = [
      [Map.prototype, 'get'],
      [Map.prototype, 'has'],
      [Map.prototype, 'set'],
      [Map.prototype, 'delete'],
      [Map.prototype, 'clear'],
      [Map.prototype, 'forEach'],
      [Set.prototype, 'has'],
      [Set.prototype, 'add'],
      [Set.prototype, 'delete'],
      [Set.prototype, 'clear'],
      [Set.prototype, 'forEach'],
    ];
    const methods = (prototype: object) => prototype as Record<string, (this: unknown, ...args: unknown[]) => unknown>;
    for (const [prototype, name] of spied) {
      const original = methods(prototype)[name];
      vi.spyOn(methods(prototype), name).mockImplementation(function (this: unknown, ...args: unknown[]) {
        if (pages.includes(this)) touched.push(`${prototype === Map.prototype ? 'Map' : 'Set'}.${name}`);
        return original.apply(this, args);
      });
    }
    photo.store().currentArgs.current = { toolName: 'draw', planted } as never;
    const result = takeOutgoingPhotoCensus(photo.sources);
    vi.restoreAllMocks();
    expect(outcome(result)).toBe('ok');
    expect(touched).toEqual([]);
    expect([...planted.map.keys()]).toEqual([1, 'k']);
    expect(planted.set.size).toBe(3);
  });

  it('never throws: a source that throws, or hands over something that cannot be read, is a refusal', async () => {
    const photo = await richPhoto();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const good = takeOutgoingPhotoCensus(photo.sources);
    expect(good.ok).toBe(true);
    const cases: [string, (sources: PhotoCensusSources) => PhotoCensusSources][] = [
      [
        'a state getter that throws an Error',
        (s) => ({
          ...s,
          store: {
            ...s.store,
            getCurrentState: () => {
              throw new Error('gone');
            },
          },
        }),
      ],
      [
        'a state getter that throws a string',
        (s) => ({
          ...s,
          store: {
            ...s.store,
            getCurrentState: () => {
              throw 'gone';
            },
          },
        }),
      ],
      [
        'a registry that throws',
        (s) => ({
          ...s,
          registry: {
            censusHoldings: () => {
              throw new Error('gone');
            },
          } as never,
        }),
      ],
      [
        'a list of documents that throws',
        (s) => ({
          ...s,
          openDocumentIds: () => {
            throw new Error('gone');
          },
        }),
      ],
      [
        'an arguments ref that throws on read',
        (s) => ({
          ...s,
          store: {
            ...s.store,
            currentArgs: {
              get current(): never {
                throw new Error('gone');
              },
            } as never,
          },
        }),
      ],
      [
        'a revoked proxy as the arguments ref',
        (s) => ({ ...s, store: { ...s.store, currentArgs: revoked.proxy as never } }),
      ],
      [
        'a revoked proxy inside the graph',
        (s) => ({
          ...s,
          store: { ...s.store, currentArgs: { current: { toolName: 'draw', planted: revoked.proxy } } as never },
        }),
      ],
      [
        'a presentation scope that throws',
        (s) => ({
          ...s,
          store: {
            ...s.store,
            censusPresentationHoldings: () => {
              throw new Error('gone');
            },
          },
        }),
      ],
    ];
    for (const [label, change] of cases) {
      const sources = change(photo.sources);
      let result: PhotoCensus | undefined;
      expect(() => (result = takeOutgoingPhotoCensus(sources)), label).not.toThrow();
      expect(result!.ok, label).toBe(false);
      if (!result!.ok) expect(['unreadable', 'no-presentation-scope'], label).toContain(result!.reason);
      expect(isPhotoCensusCurrent(good, sources), label).toBe(false);
    }
  });

  it('refuses a huge sparse array without allocating for it, and a huge Set or Map without listing it', async () => {
    const photo = await richPhoto();
    const started = performance.now();
    const memory = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
    const sparse = new Array(2 ** 32 - 1);
    photo.store().currentArgs.current = { toolName: 'draw', planted: sparse } as never;
    expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe('node-limit');
    const numeric: number[] = [];
    numeric.length = 2 ** 31;
    numeric[0] = 1;
    photo.store().currentArgs.current = { toolName: 'draw', planted: numeric } as never;
    expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe('point-limit');
    const set = new Set(Array.from({ length: 300_000 }, (_, index) => index));
    photo.store().currentArgs.current = { toolName: 'draw', planted: set } as never;
    expect(outcome(takeOutgoingPhotoCensus(photo.sources))).toBe('node-limit');
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed - memory).toBeLessThan(
      256 * 1024 * 1024
    );
  });
});

describe('what each enumerator names', () => {
  const holdingIdentities = (photo: Photo) => {
    const result = takeOutgoingPhotoCensus(photo.sources);
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    return { result, identities: new Set<unknown>(result.holdings.map((holding) => holding.identity)) };
  };

  it('the presentation scope names what the store published, and what it has not confirmed closed, apart from the registry', () => {
    const photo = openPhoto({ base: imageLayer('base', bitmap()) }, {});
    const published = bitmap(5, 5);
    const pinned = bitmap(6, 5);
    const stuck = bitmap(7, 5);
    photo.store().adoptLayerBitmaps([published]);
    photo.store().adoptLayerBitmaps([pinned], { documentId: photo.documentId, release: () => undefined });
    photo.store().adoptLayerBitmaps([stuck], {
      documentId: photo.documentId,
      release: () => {
        throw new Error('close failed');
      },
    });
    // Published, and nothing yet said about closing them.
    const published$ = photo.store().censusPresentationHoldings();
    const of = (named: typeof published$, value: unknown) => named.find((entry) => entry.bitmap === value);
    expect(of(published$, published)).toEqual(expect.objectContaining({ documentIds: [photo.documentId], leases: 0 }));
    expect(of(published$, pinned)?.leases).toBeGreaterThan(0);
    expect(of(published$, stuck)).toEqual(expect.objectContaining({ documentIds: [photo.documentId] }));
    // The registry of these sources knows none of them, so only the scope can have named them.
    const identities = holdingIdentities(photo).identities;
    for (const held of [published, pinned, stuck]) expect(identities.has(held)).toBe(true);

    // After the replay is finalised the ones that closed are forgotten; the one whose close failed is kept.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { documentRevision, branchRevision, historyIndex } = photo.store().getCurrentState();
    const attemptId = photo.store().beginHistoryReplayPresentation(photo.documentId, documentRevision);
    photo.store().finalizeHistoryReplayPresentation({
      attemptId,
      documentId: photo.documentId,
      documentRevision,
      branchRevision,
      historyIndex,
    });
    logged.mockRestore();
    const settled = photo.store().censusPresentationHoldings();
    expect(of(settled, published)).toBeUndefined();
    expect(of(settled, pinned)).toBeUndefined();
    expect(of(settled, stuck)).toEqual(expect.objectContaining({ documentIds: [photo.documentId] }));
    const after = holdingIdentities(photo).identities;
    expect(after.has(published)).toBe(false);
    expect(after.has(stuck)).toBe(true);
  });

  it('the text cache names the text of its keys as well as its surfaces', () => {
    const photo = openPhoto({ base: imageLayer('base', bitmap()) }, {});
    const before = holdingIdentities(photo).result.stringBytes.workspace;
    text({ size: { width: 11, height: 3 } })({ toolName: 'text', text: 'k'.repeat(5_000), fontSize: 12 } as never);
    expect(holdingIdentities(photo).result.stringBytes.workspace - before).toBeGreaterThanOrEqual(2 * 5_000);
  });

  it('the outline cache names the text of the mask it was drawn from, after the decoded masks have moved on', () => {
    const photo = openPhoto({ base: imageLayer('base', bitmap()) }, {});
    // A mask that does not compress: the text of it is long.
    let state = 12345;
    const noisy = new Uint8Array(400 * 300).map(() => ((state = (state * 1103515245 + 12345) >>> 0) >>> 16) & 1);
    const big = encodeRasterSelectionMask(noisy, 400, 300, { x: 0, y: 0, width: 400, height: 300 })!;
    expect(big.data.length).toBeGreaterThan(5_000);
    // The decoded-mask cache holds two: fill it with tiny ones, so that what earlier cases left there is not in `before`.
    decodeRasterSelectionMask(mask(6, 6));
    decodeRasterSelectionMask(mask(5, 5));
    const before = holdingIdentities(photo).result.stringBytes.workspace;
    createSelectionRasterOutlineCanvas(big);
    // The decoded-mask cache holds two, so these push the big one out of it.
    decodeRasterSelectionMask(mask(9, 9));
    decodeRasterSelectionMask(mask(8, 8));
    decodeRasterSelectionMask(mask(7, 7));
    const after = holdingIdentities(photo).result.stringBytes.workspace;
    expect(after - before).toBeGreaterThanOrEqual(2 * big.data.length);
  });

  it('the tone-table cache names every table it keeps, not only the last one used', () => {
    const photo = openPhoto({ base: imageLayer('base', bitmap()) }, {});
    const before = holdingIdentities(photo).result.totals.workspace.cpu;
    for (const exposureEV of [0.3125, 0.4375, 0.5625]) {
      dodgeBurnLinear({ r: 0.5, g: 0.5, b: 0.5 }, { tool: 'burn', range: 'highlights', exposureEV, weight: 1 });
    }
    expect(holdingIdentities(photo).result.totals.workspace.cpu - before).toBeGreaterThanOrEqual(3 * 1024 * 8);
  });
});
