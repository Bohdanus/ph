import { createElement, type ReactNode } from 'react';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { getAssetRegistry, AssetRegistry } from '../asset-registry.ts';
import { isPhotoCensusCurrent, takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { BitmapSource } from '../general-types.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../hooks/document-gesture.ts';
import { clearSelectionDragPreview, publishSelectionDragPreview } from '../../hooks/selection-drag-preview.ts';
import { clearTextRasterCache, text, textRasterCacheHoldings } from '../../tools/text.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION, type ActionType } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

/**
 * PEWORK-577 slice 1. The store, the asset registry and the presentation scope are the real ones. `ImageBitmap` is stood in
 * for, because jsdom has none and the census admits platform classes only.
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

function imageLayer(id: string, source: BitmapSource, extra: Partial<Layer> = {}): Layer {
  return {
    ...createMockLayer({ id, name: id, pos: { x: 0, y: 0, ...size } }),
    bitmap: source,
    source: { kind: 'image', bitmap: source, pos: { x: 0, y: 0, ...size } },
    ...extra,
  } as Layer;
}

type OpenOptions = {
  layers: LayersRecord;
  deletedLayers?: LayersRecord;
  redoSource?: BitmapSource;
  strokes?: readonly object[];
};

function open({ layers, deletedLayers = {}, redoSource, strokes = [] }: OpenOptions) {
  const documentId = `census-${++sequence}`;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreProvider, { children: createElement(WorkspaceProvider, { children }) });
  const { result } = renderHook(() => ({ store: useStore(), owner: useEditorWorkspace() }), { wrapper });
  act(() => {
    result.current.store[1]({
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
          // Behind the cursor: only history names this raster.
          ...(redoSource
            ? [
                {
                  id: `redo-${documentId}`,
                  actionName: NEW_LAYER_ACTION as ActionType,
                  layerId: 'gone',
                  layerSource: { kind: 'image' as const, bitmap: redoSource, pos: { x: 0, y: 0, ...size } },
                },
              ]
            : []),
        ],
        historyIndex: strokes.length,
        updates: { layers, deletedLayers, totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  const sources: PhotoCensusSources = {
    get store() {
      return result.current.store[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => [documentId],
  };
  return {
    documentId,
    sources,
    dispatch: result.current.store[1],
    store: () => result.current.store[0],
    owner: () => result.current.owner,
  };
}

/** One layer over one bitmap. */
function openOne(raster = bitmap()) {
  return { raster, ...open({ layers: { base: imageLayer('base', raster) } }) };
}

function census(sources: PhotoCensusSources) {
  const result = takeOutgoingPhotoCensus(sources);
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result;
}

const reason = (sources: PhotoCensusSources) => {
  const result = takeOutgoingPhotoCensus(sources);
  return result.ok ? 'ok' : result.reason;
};

const holdingOf = (sources: PhotoCensusSources, identity: unknown) =>
  census(sources).holdings.filter((holding) => holding.identity === identity);

/** Puts an arbitrary value where the walk will reach it, through the store's real in-progress arguments ref. */
function plant(sources: PhotoCensusSources, value: unknown) {
  sources.store.currentArgs.current = { toolName: 'draw', planted: value } as never;
}

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
  // The store's registry is a singleton: anything a test leaves in it would refuse the next one for the wrong reason.
  const left = getAssetRegistry().censusHoldings();
  expect([left.assets.length, left.cache.length]).toEqual([0, 0]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearSelectionDragPreview();
  clearTextRasterCache();
});

describe('what the census counts', () => {
  it('counts a backing once however many aliases it has, and equal-sized separate backings separately', () => {
    const shared = bitmap(20, 10);
    const twin = bitmap(20, 10);
    const { sources, store } = open({
      layers: { base: imageLayer('base', shared), top: imageLayer('top', twin, { tmpCanvas: shared }) },
    });
    store().adoptLayerBitmaps([shared]);

    expect(holdingOf(sources, shared)).toEqual([
      { identity: shared, bytes: 800, byteClass: 'gpu-or-display', owner: 'photo' },
    ]);
    expect(holdingOf(sources, twin)).toHaveLength(1);
    expect(census(sources).totals.photo).toMatchObject({ 'gpu-or-display': 1600, encoded: 0 });
  });

  it('counts a deleted layer and a raster only retained history still names', () => {
    const deleted = bitmap(3, 3);
    const historyOnly = bitmap(5, 5);
    const { sources } = open({
      layers: { base: imageLayer('base', bitmap()) },
      deletedLayers: { gone: imageLayer('gone', deleted) },
      redoSource: historyOnly,
    });

    // An empty registry, so the store's own conversion cannot be what names these.
    const alone = { ...sources, registry: new AssetRegistry() };
    expect(holdingOf(alone, deleted)).toHaveLength(1);
    expect(holdingOf(alone, historyOnly)).toHaveLength(1);
  });

  it('counts the rollback anchor of a replay', () => {
    const { sources, store } = openOne();
    const anchored = bitmap(4, 4);
    store().replayAnchor!.current = {
      attempt: 0,
      cursor: 0,
      branch: 0,
      entries: [],
      rollback: { updates: { layers: { old: imageLayer('old', anchored) } } },
    } as never;

    expect(holdingOf(sources, anchored)).toHaveLength(1);
  });

  it('counts registry assets nothing else names, including one only a lease pins', async () => {
    const { sources, documentId } = openOne();
    const unnamed = bitmap(6, 6);
    const registry = getAssetRegistry();
    const id = registry.registerBorrowed(documentId, unnamed);
    expect(holdingOf(sources, unnamed)).toHaveLength(1);

    const lease = await registry.resolve(id);
    registry.reconcileDocumentAssets(documentId, new Set());
    expect(holdingOf(sources, unnamed)).toHaveLength(1);
    lease.release();
    expect(holdingOf(sources, unnamed)).toHaveLength(0);
  });

  it('counts document cache entries as the photo and global ones as the workspace', async () => {
    const { sources, documentId } = openOne();
    const registry = getAssetRegistry();
    const own = bitmap(7, 7);
    const global = bitmap(8, 8);
    const ownLease = await registry.materialize({ key: 'own', documentId, producer: () => own });
    const globalLease = await registry.materialize({ key: `global-${documentId}`, producer: () => global });

    expect(holdingOf(sources, own)[0]?.owner).toBe('photo');
    expect(holdingOf(sources, global)[0]?.owner).toBe('workspace');
    ownLease.release();
    globalLease.release();
    registry.clearMaterializations();
  });

  it('counts what the store itself published, a pinned lease and a bitmap whose close failed', () => {
    const { sources, store, documentId } = openOne();
    const published = bitmap(2, 2);
    const pinned = bitmap(3, 2);
    const stuck = bitmap(4, 2);
    store().adoptLayerBitmaps([published]);
    store().adoptLayerBitmaps([pinned], { documentId, release: () => undefined });
    for (const held of [published, pinned]) expect(holdingOf(sources, held)).toHaveLength(1);

    store().adoptLayerBitmaps([stuck], {
      documentId,
      release: () => {
        throw new Error('close failed');
      },
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { documentRevision, branchRevision, historyIndex } = store().getCurrentState();
    const attemptId = store().beginHistoryReplayPresentation(documentId, documentRevision);
    store().finalizeHistoryReplayPresentation({
      attemptId,
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
    });
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();

    expect(holdingOf(sources, stuck)).toHaveLength(1);
    expect(holdingOf(sources, published)).toHaveLength(0);
  });

  it('marks the clipboard workspace-owned, also where the photo aliases it', () => {
    const { sources, raster, dispatch } = openOne();
    const clip = bitmap(9, 9);
    const setClipboard = (value: ImageBitmap) =>
      act(() =>
        dispatch({
          type: 'SET_SELECTION_CLIPBOARD',
          payload: { bitmap: value, copiedAt: 1, name: 'clip', pos: { x: 0, y: 0, ...size }, sourceSelectionId: 's' },
        })
      );
    setClipboard(clip);
    expect(holdingOf(sources, clip)[0]?.owner).toBe('workspace');
    expect(census(sources).totals.workspace['gpu-or-display']).toBe(324);

    setClipboard(raster);
    expect(holdingOf(sources, raster)).toEqual([expect.objectContaining({ owner: 'workspace' })]);
    expect(census(sources).totals.photo['gpu-or-display']).toBe(0);
  });

  it('counts cached text surfaces as the workspace', () => {
    const { sources } = openOne();
    const before = census(sources).totals.workspace['gpu-or-display'];
    text({ size: { width: 11, height: 3 } })({ toolName: 'text', text: 'a', fontSize: 12 } as never);

    expect(census(sources).totals.workspace['gpu-or-display']).toBe(before + 11 * 3 * 4);
  });

  it('reports the display canvases apart from the holdings', () => {
    const { sources } = openOne();
    const canvas = document.createElement('canvas');
    canvas.width = 30;
    canvas.height = 20;
    sources.store.canvasRef.current = canvas;

    expect(census(sources).displayBytes).toBe(2400);
    expect(holdingOf(sources, canvas)).toHaveLength(0);
  });

  it('counts the marching-ants overlay while it is hidden, and sees it resized', () => {
    const { sources } = openOne();
    const canvas = document.createElement('canvas');
    canvas.width = 30;
    canvas.height = 20;
    canvas.style.display = 'none';
    sources.store.selectionAntsOverlayRef.current = canvas;
    const taken = census(sources);

    expect(taken.displayBytes).toBe(2400);
    canvas.width = 60;
    expect(isPhotoCensusCurrent(taken, sources)).toBe(false);
  });

  it('counts typed arrays by their backing buffer and blobs as encoded', () => {
    const { sources } = openOne();
    const buffer = new ArrayBuffer(64);
    const blob = new Blob(['12345']);
    plant(sources, [new Uint8Array(buffer, 0, 4), new Uint32Array(buffer, 8, 2), new Map([['b', blob]])]);

    expect(holdingOf(sources, buffer)).toEqual([expect.objectContaining({ bytes: 64, byteClass: 'cpu' })]);
    const { totals, stringBytes } = census(sources);
    expect(totals.photo).toMatchObject({ cpu: 64 + stringBytes.photo, encoded: 5 });
  });

  it('allocates, reads and closes no raster', () => {
    const { sources, raster } = openOne();
    const created = vi.spyOn(document, 'createElement');
    const contexts = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    const bitmaps = vi.spyOn(globalThis, 'createImageBitmap');
    const Offscreen = vi.fn();
    vi.stubGlobal('OffscreenCanvas', Offscreen);

    census(sources);

    expect(created).not.toHaveBeenCalled();
    expect(contexts).not.toHaveBeenCalled();
    expect(bitmaps).not.toHaveBeenCalled();
    expect(Offscreen).not.toHaveBeenCalled();
    expect((raster as unknown as FakeImageBitmap).close).not.toHaveBeenCalled();
  });
});

describe('what the census refuses', () => {
  it('a store with no document, and a second open photo', () => {
    const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
    const { sources, documentId } = openOne();
    expect(reason(sources)).toBe('ok');
    expect(reason({ ...sources, store: result.current[0], openDocumentIds: () => ['uninitialized'] })).toBe(
      'no-document'
    );
    expect(reason({ ...sources, openDocumentIds: () => [documentId, 'parked'] })).toBe('multiple-photos');
  });

  it('a registry asset or a cache entry that belongs to another photo', async () => {
    const { sources } = openOne();
    const registry = new AssetRegistry();
    const withRegistry = { ...sources, registry };
    expect(reason(withRegistry)).toBe('ok');
    registry.registerBorrowed('other', bitmap());
    expect(reason(withRegistry)).toBe('foreign-holding');

    const cached = new AssetRegistry();
    await cached.materialize({ key: 'k', documentId: 'other', producer: () => bitmap() });
    expect(reason({ ...sources, registry: cached })).toBe('foreign-holding');
  });

  it('a bitmap the store still publishes for a parked photo', () => {
    const { sources, store, owner, documentId } = openOne();
    const next = `${documentId}-next`;
    const after = { ...sources, registry: new AssetRegistry(), openDocumentIds: () => [next] };
    const parkAndOpen = () =>
      act(() =>
        expect(
          owner().addPhoto({
            label: 'Next',
            payload: {
              documentId: next,
              history: [],
              updates: { layers: {}, totalSize: size, documentFrame: frame, hasImage: true },
            },
          })
        ).toMatchObject({ ok: true })
      );
    store().adoptLayerBitmaps([bitmap()]);
    parkAndOpen();

    expect(takeOutgoingPhotoCensus(after)).toEqual({ ok: false, reason: 'foreign-holding', detail: 'presentation' });
  });

  it('a store that cannot show its presentation scope', () => {
    const { sources, store } = openOne();
    expect(reason(sources)).toBe('ok');
    expect(reason({ ...sources, store: { ...store(), censusPresentationHoldings: undefined as never } })).toBe(
      'no-presentation-scope'
    );
  });

  it('pending history replay', () => {
    const { sources, documentId, store } = openOne();
    const attempt = store().beginHistoryReplayPresentation(documentId, store().getCurrentState().documentRevision);
    expect(reason(sources)).toBe('pending-history');
    store().cancelHistoryReplayPresentation(attempt);
    expect(reason(sources)).toBe('ok');
  });

  it('a pending materialization and a failed release', () => {
    const { sources, documentId } = openOne();
    const busy = new AssetRegistry();
    void busy.materialize({ key: 'k', documentId, producer: () => Promise.race<never>([]) });
    expect(reason({ ...sources, registry: busy })).toBe('pending-work');

    const failed = new AssetRegistry();
    failed.attachDocumentRelease('x', () => {
      throw new Error('release');
    });
    failed.disposeDocument('x');
    expect(reason({ ...sources, registry: failed })).toBe('release-failure');
  });

  it('a selection or a selection draft', () => {
    const { sources, store } = openOne();
    const withState = (patch: object): PhotoCensusSources => {
      const state = { ...store().getCurrentState(), ...patch };
      return { ...sources, store: { ...store(), getCurrentState: () => state } };
    };
    expect(reason(withState({}))).toBe('ok');
    expect(reason(withState({ selections: [{}] }))).toBe('selection');
    expect(reason(withState({ activeSelectionId: 's' }))).toBe('selection');
    expect(reason(withState({ selectionDraft: { status: 'draft', sourceTool: 'x' } }))).toBe('selection');
    expect(reason(withState({ durableRenderProjection: { layers: {} } }))).toBe('durable-projection');
  });

  it('a selection drag, a tool preview, a layer preview or an open gesture', () => {
    const { sources, store } = openOne();
    publishSelectionDragPreview({ kind: 'marquee' });
    expect(reason(sources)).toBe('preview');
    clearSelectionDragPreview();

    store().transientToolPreview.current = true;
    expect(reason(sources)).toBe('preview');
    store().transientToolPreview.current = false;

    store().previewLayers.current = { base: {} as never };
    expect(reason(sources)).toBe('preview');
    store().previewLayers.current = {};

    claimDocumentGesture('paint' as never, 1);
    expect(reason(sources)).toBe('gesture');
    releaseDocumentGesture('paint' as never, 1);
    expect(reason(sources)).toBe('ok');
  });

  it('a tool other than Draw or Move', () => {
    const { sources, dispatch } = openOne();
    act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' }));
    expect(reason(sources)).toBe('ok');
    act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'blur' }));
    expect(reason(sources)).toBe('unsupported-tool');
  });

  it('text or shape sources and layer operations, but not retained paint', () => {
    const { sources } = openOne();
    plant(sources, { kind: 'tool', args: { toolName: 'draw' } });
    expect(reason(sources)).toBe('ok');
    plant(sources, { kind: 'tool', args: { toolName: 'text' } });
    expect(reason(sources)).toBe('unsupported-layer');
    plant(sources, { operations: [{ id: 'o' }] });
    expect(reason(sources)).toBe('unsupported-layer');
  });

  it('a getter, without calling it, and a symbol key', () => {
    const { sources } = openOne();
    const get = vi.fn(() => bitmap());
    plant(sources, Object.defineProperty({}, 'raster', { get, enumerable: true }));
    expect(reason(sources)).toBe('accessor');
    expect(get).not.toHaveBeenCalled();

    plant(sources, { [Symbol('hidden')]: 1 });
    expect(reason(sources)).toBe('symbol-key');
  });

  it('a function, a class it does not know and a duck-typed bitmap', () => {
    const { sources } = openOne();
    plant(sources, () => undefined);
    expect(reason(sources)).toBe('function');
    plant(sources, new (class Surface {})());
    expect(reason(sources)).toBe('unknown-instance');
    plant(sources, new WeakMap());
    expect(reason(sources)).toBe('unknown-instance');
    plant(sources, { width: 10, height: 10, close: () => undefined });
    expect(reason(sources)).toBe('function');
  });

  it('a surface it cannot measure and sizes past exact arithmetic', () => {
    const { sources } = openOne();
    plant(sources, document.createElement('img'));
    expect(reason(sources)).toBe('unmeasurable');
    plant(sources, bitmap(2 ** 30, 2 ** 30));
    expect(reason(sources)).toBe('byte-overflow');
    plant(sources, [bitmap(2 ** 25, 2 ** 25), bitmap(2 ** 25, 2 ** 25)]);
    expect(reason(sources)).toBe('byte-overflow');
  });

  it('more nodes than its budget, before listing a huge array', () => {
    const { sources } = openOne();
    expect(reason({ ...sources, maxNodes: 5_000 })).toBe('ok');
    plant(sources, new Array(10_000).fill('a'));
    const listed = vi.spyOn(Reflect, 'ownKeys');
    expect(reason({ ...sources, maxNodes: 5_000 })).toBe('node-limit');
    expect(listed.mock.calls.some(([value]) => Array.isArray(value) && value.length === 10_000)).toBe(false);
    plant(sources, new Set(Array.from({ length: 10_000 }, (_, index) => index)));
    expect(reason({ ...sources, maxNodes: 5_000 })).toBe('node-limit');
    plant(sources, Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`k${index}`, 1])));
    expect(reason({ ...sources, maxNodes: 5_000 })).toBe('node-limit');
  });

  it('a Map or a Set carrying properties of its own', () => {
    const { sources } = openOne();
    for (const container of [new Map(), new Set()]) {
      plant(sources, container);
      expect(reason(sources)).toBe('ok');
      plant(sources, Object.assign(container, { raster: bitmap() }));
      expect(reason(sources)).toBe('unknown-instance');
    }
  });

  it('state that moves during the walk', () => {
    const { sources, documentId } = openOne();
    const registry = getAssetRegistry();
    const late = bitmap();
    plant(
      sources,
      new Proxy(
        {},
        {
          ownKeys: () => {
            registry.registerBorrowed(documentId, late);
            return [];
          },
        }
      )
    );
    expect(reason(sources)).toBe('changed');
  });

  it('a walk that throws', () => {
    const { sources } = openOne();
    plant(
      sources,
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('hostile');
          },
        }
      )
    );
    expect(reason(sources)).toBe('unreadable');
  });
});

describe('strings and stroke points', () => {
  it('counts two bytes for each character of each distinct string, keys included', () => {
    const { sources } = openOne();
    const cpu = (value: unknown) => {
      plant(sources, value);
      return census(sources).totals.photo.cpu;
    };
    const empty = cpu(['']);
    const long = 'a'.repeat(1_000_000);

    expect(cpu([long]) - empty).toBe(2_000_000);
    expect(cpu([long, long]) - empty).toBe(2_000_000);
    expect(cpu({ ['k'.repeat(1_000)]: '' }) - cpu({ '': '' })).toBe(2_000);
  });

  const stroke = (points: number, seed: number) => ({
    toolName: 'draw',
    color: '#000000',
    lineWidth: 4,
    points: Array.from({ length: points }, (_, index) => ({ x: seed + index, y: index })),
    pointTimes: Array.from({ length: points }, (_, index) => index),
  });

  it('counts a long Draw history as bytes instead of refusing it for its points', () => {
    const strokes = Array.from({ length: 200 }, (_, index) => stroke(500, index));
    const { sources } = open({ layers: { base: imageLayer('base', bitmap()) }, strokes });

    const result = census(sources);
    const first = result.holdings.filter(({ identity }) => identity === strokes[0]!.points);
    expect(first).toEqual([{ identity: strokes[0]!.points, bytes: 8_000, byteClass: 'cpu', owner: 'photo' }]);
    expect(result.totals.photo.cpu).toBeGreaterThanOrEqual(200 * 500 * 3 * 8);
  });

  it('bounds the points and their bytes', () => {
    const { sources } = openOne();
    plant(sources, [stroke(600, 0), stroke(600, 1)]);
    expect(reason(sources)).toBe('ok');
    expect(reason({ ...sources, maxPointElements: 1_000 })).toBe('point-limit');
    expect(reason({ ...sources, maxPointBytes: 1_000 })).toBe('point-limit');
  });

  it('still refuses or counts whatever hides in an array of points', () => {
    const { sources } = openOne();
    const points = () => Array.from({ length: 50 }, (_, index) => ({ x: index, y: index }) as object);
    const hostile = points();
    const get = vi.fn(() => 1);
    hostile.push(Object.defineProperty({}, 'x', { get, enumerable: true }));
    plant(sources, hostile);
    expect(reason(sources)).toBe('accessor');
    expect(get).not.toHaveBeenCalled();

    plant(sources, [...points(), { x: () => 1 }]);
    expect(reason(sources)).toBe('function');

    const tagged = bitmap(3, 3);
    plant(sources, Object.assign(points(), { raster: tagged }));
    expect(holdingOf(sources, tagged)).toHaveLength(1);
  });
});

describe('what else the walk reaches', () => {
  it('counts a backing only the commit arguments name', () => {
    const { sources } = openOne();
    const only = bitmap(5, 2);
    sources.store.currentArgsForCommit.current = { toolName: 'draw', planted: only } as never;

    expect(holdingOf(sources, only)).toHaveLength(1);
  });

  it('counts ImageData by its pixel buffer', () => {
    class FakeImageData {
      private readonly pixels = new Uint8ClampedArray(4 * 6);
      get data() {
        return this.pixels;
      }
    }
    vi.stubGlobal('ImageData', FakeImageData);
    const { sources } = openOne();
    const image = new FakeImageData();
    plant(sources, image);

    expect(holdingOf(sources, image.data.buffer)).toEqual([expect.objectContaining({ bytes: 24, byteClass: 'cpu' })]);
  });

  it('counts a canvas once however many places name it', () => {
    const { sources } = openOne();
    const canvas = document.createElement('canvas');
    canvas.width = 10;
    canvas.height = 10;
    sources.store.canvasRef.current = canvas;
    sources.store.toolOverlayRef.current = canvas;
    expect(census(sources).displayBytes).toBe(400);

    plant(sources, canvas);
    expect(census(sources).displayBytes).toBe(0);
    expect(holdingOf(sources, canvas)).toHaveLength(1);
  });
});

describe('rechecking a census', () => {
  it('holds while nothing moves and fails after a store, registry or in-place change', () => {
    const { sources, documentId, dispatch } = openOne();
    const list: unknown[] = [];
    plant(sources, list);
    const first = census(sources);
    expect(isPhotoCensusCurrent(first, sources)).toBe(true);

    list.push(new ArrayBuffer(8));
    expect(isPhotoCensusCurrent(first, sources)).toBe(false);
    list.pop();
    expect(isPhotoCensusCurrent(first, sources)).toBe(true);

    getAssetRegistry().registerBorrowed(documentId, bitmap());
    expect(isPhotoCensusCurrent(first, sources)).toBe(false);

    const second = census(sources);
    act(() => dispatch({ type: 'SET_FILE_NAME', payload: 'renamed.png' }));
    expect(isPhotoCensusCurrent(second, sources)).toBe(false);
  });

  /** Takes a census, makes one change and asks whether the census still holds. */
  function holdsAfter(sources: PhotoCensusSources, change: () => void) {
    const before = census(sources);
    expect(isPhotoCensusCurrent(before, sources)).toBe(true);
    change();
    return isPhotoCensusCurrent(before, sources);
  }

  it('fails when one backing is swapped for another of the same size', () => {
    const { sources } = openOne();
    const list: unknown[] = [new ArrayBuffer(8)];
    plant(sources, list);
    expect(holdsAfter(sources, () => (list[0] = new ArrayBuffer(8)))).toBe(false);
  });

  it('fails when a backing changes size', () => {
    const { sources } = openOne();
    const canvas = document.createElement('canvas');
    plant(sources, canvas);
    expect(holdsAfter(sources, () => (canvas.width += 1))).toBe(false);
  });

  it('fails when a backing changes owner', () => {
    const { sources, dispatch } = open({ layers: {} });
    // The walk reaches a later key first, so the backing keeps its place among the holdings and only its owner moves.
    const clip = { copiedAt: 1, bitmap: bitmap(), name: 'n', pos: { x: 0, y: 0, ...size }, sourceSelectionId: 's' };
    act(() => dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: clip }));
    const buffer = new ArrayBuffer(8);
    plant(sources, buffer);
    expect(holdingOf(sources, buffer)[0]?.owner).toBe('photo');
    expect(holdsAfter(sources, () => (clip.copiedAt = buffer as never))).toBe(false);
  });

  it('fails when a display canvas changes size', () => {
    const { sources } = openOne();
    const canvas = document.createElement('canvas');
    sources.store.canvasRef.current = canvas;
    expect(holdsAfter(sources, () => (canvas.width += 1))).toBe(false);
  });

  it('fails when a string appears in place', () => {
    const { sources } = openOne();
    const list: unknown[] = [];
    plant(sources, list);
    expect(holdsAfter(sources, () => list.push('appeared'))).toBe(false);
  });

  it('fails on a new lease in the registry or in the presentation scope, with the same backings', async () => {
    const { sources, store, documentId } = openOne();
    const registry = getAssetRegistry();
    const extra = bitmap();
    const id = registry.registerBorrowed(documentId, extra);
    const before = census(sources);
    const lease = await registry.resolve(id);
    expect(isPhotoCensusCurrent(before, sources)).toBe(false);
    lease.release();

    store().adoptLayerBitmaps([extra]);
    expect(
      holdsAfter(sources, () => store().adoptLayerBitmaps([extra], { documentId, release: () => undefined }))
    ).toBe(false);
  });

  it('fails when the text cache lets go of a surface something else still holds', () => {
    const { sources, dispatch } = openOne();
    text({ size: { width: 4, height: 4 } })({ toolName: 'text', text: 'a', fontSize: 12 } as never);
    const surface = textRasterCacheHoldings().find((held) => typeof held !== 'string') as OffscreenCanvas;
    act(() =>
      dispatch({
        type: 'SET_SELECTION_CLIPBOARD',
        payload: { bitmap: surface, copiedAt: 1, name: 'n', pos: { x: 0, y: 0, ...size }, sourceSelectionId: 's' },
      })
    );
    const before = census(sources);
    const stillCounted = () => holdingOf(sources, surface);
    clearTextRasterCache();
    expect(stillCounted()).toHaveLength(1);
    expect(isPhotoCensusCurrent(before, sources)).toBe(false);
  });

  it('fails when a display canvas is replaced by another of the same size', () => {
    const { sources } = openOne();
    sources.store.canvasRef.current = document.createElement('canvas');
    expect(holdsAfter(sources, () => (sources.store.canvasRef.current = document.createElement('canvas')))).toBe(false);
  });
});
