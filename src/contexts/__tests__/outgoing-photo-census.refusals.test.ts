import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { AssetRegistry, getAssetRegistry } from '../asset-registry.ts';
import {
  takeOutgoingPhotoCensus,
  type CensusRefusalReason,
  type PhotoCensusSources,
} from '../outgoing-photo-census.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../hooks/document-gesture.ts';
import { clearSelectionDragPreview, publishSelectionDragPreview } from '../../hooks/selection-drag-preview.ts';
import { clearTextRasterCache } from '../../tools/text.ts';
import { offerPrecomputedFilterResult, clearPrecomputedFilterResult } from '../../filters/precomputed-filter-result.ts';
import { prepareDocumentSurfaces, registerDocumentSurface } from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

/**
 * PEWORK-577 slice 1: the refusal table. Every reason a census can give is pinned from both sides (the trigger refuses, the
 * nearest state that is not the trigger does not), and the order in which the checks run is pinned for every pair of
 * triggers that can be applied and removed in one test. Reasons that cannot be undone in a process (a cached FFT plan, a GPU
 * run that failed to dispose, canvases that could not be freed) are pinned by the author's own files, which keep them last.
 *
 * Mutants this file is meant to kill: a check removed or narrowed (`open[0]`, tool list, staged canvases on the overlays,
 * the node budget at zero), a size accepted that is not a count (NaN, fractions, negatives), a class admitted that is not
 * one of the platform's (typed-array and array subclasses, null-prototype records), and a default budget changed.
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

function open() {
  const documentId = `refusals-${++sequence}`;
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
  const raster = bitmap();
  const layer = {
    ...createMockLayer({ id: 'base', name: 'base', pos: { x: 0, y: 0, ...size } }),
    bitmap: raster,
    source: { kind: 'image', bitmap: raster, pos: { x: 0, y: 0, ...size } },
  } as Layer;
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
            documentSource: { layers: { base: layer }, size, frame },
          },
        ],
        updates: { layers: { base: layer }, deletedLayers: {}, totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  const sources: PhotoCensusSources = {
    get store() {
      return result.current[0];
    },
    // A registry of this photo's own: the store's singleton is shared with the other tests.
    registry: new AssetRegistry(),
    openDocumentIds: () => [documentId],
  };
  return { documentId, sources, dispatch: result.current[1], store: () => result.current[0] };
}

type Photo = ReturnType<typeof open>;

const reason = (sources: PhotoCensusSources): CensusRefusalReason | 'ok' => {
  const result = takeOutgoingPhotoCensus(sources);
  return result.ok ? 'ok' : result.reason;
};

function census(sources: PhotoCensusSources) {
  const result = takeOutgoingPhotoCensus(sources);
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result;
}

function plant(photo: Photo, value: unknown) {
  photo.store().currentArgs.current = { toolName: 'draw', planted: value } as never;
}

const withState = (photo: Photo, patch: object): PhotoCensusSources => {
  const state = { ...photo.store().getCurrentState(), ...patch };
  return { ...photo.sources, store: { ...photo.store(), getCurrentState: () => state } };
};

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
  const left = getAssetRegistry().censusHoldings();
  expect([left.assets.length, left.cache.length]).toEqual([0, 0]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  releaseDocumentGesture('paint-stroke', 9);
  clearSelectionDragPreview();
  clearPrecomputedFilterResult();
  clearTextRasterCache();
});

describe('each trigger, and the state next to it', () => {
  it('no-document: the store before any photo was opened', () => {
    const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
    const photo = open();
    expect(reason(photo.sources)).toBe('ok');
    expect(reason({ ...photo.sources, store: result.current[0], openDocumentIds: () => ['uninitialized'] })).toBe(
      'no-document'
    );
  });

  it('multiple-photos: any list of open photos but exactly the store’s own', () => {
    const photo = open();
    const { documentId } = photo;
    const listed = (ids: string[]) => reason({ ...photo.sources, openDocumentIds: () => ids });
    expect(listed([documentId])).toBe('ok');
    expect(listed([documentId, 'parked'])).toBe('multiple-photos');
    expect(listed(['parked', documentId])).toBe('multiple-photos');
    expect(listed([])).toBe('multiple-photos');
    // One photo, but not the one the store shows.
    expect(listed(['someone-else'])).toBe('multiple-photos');
  });

  it('foreign-holding: a raster that belongs to another photo, wherever the registry or scope names it', async () => {
    const photo = open();
    const bare = (registry: AssetRegistry) => ({ ...photo.sources, registry });
    expect(reason(bare(new AssetRegistry()))).toBe('ok');

    const owned = new AssetRegistry();
    owned.registerBorrowed(photo.documentId, bitmap());
    expect(reason(bare(owned))).toBe('ok');

    const asset = new AssetRegistry();
    asset.registerBorrowed('other', bitmap());
    expect(reason(bare(asset))).toBe('foreign-holding');

    // Registered for another photo and since reconciled away: only a lease holds it, and the record names who registered it.
    const pinned = new AssetRegistry();
    const id = pinned.registerBorrowed('other', bitmap());
    const lease = await pinned.resolve(id);
    pinned.reconcileDocumentAssets('other', new Set());
    expect(reason(bare(pinned))).toBe('foreign-holding');
    lease.release();

    // One raster registered for this photo and for another: the record names this photo, the baseline names both.
    const shared = new AssetRegistry();
    const sharedBitmap = bitmap();
    shared.registerBorrowed(photo.documentId, sharedBitmap);
    expect(reason(bare(shared))).toBe('ok');
    shared.registerBorrowed('other', sharedBitmap);
    expect(reason(bare(shared))).toBe('foreign-holding');

    const cached = new AssetRegistry();
    await cached.materialize({ key: 'k', documentId: 'other', producer: () => bitmap() });
    expect(reason(bare(cached))).toBe('foreign-holding');

    const global = new AssetRegistry();
    await global.materialize({ key: 'global-k', producer: () => bitmap() });
    expect(reason(bare(global))).toBe('ok');
  });

  it('pending-history and no-presentation-scope', () => {
    const photo = open();
    const store = photo.store();
    expect(reason({ ...photo.sources, store: { ...store, hasPendingHistoryReplayPresentation: () => true } })).toBe(
      'pending-history'
    );
    expect(reason({ ...photo.sources, store: { ...store, hasPendingHistoryReplayPresentation: () => false } })).toBe(
      'ok'
    );
    expect(reason({ ...photo.sources, store: { ...store, censusPresentationHoldings: undefined as never } })).toBe(
      'no-presentation-scope'
    );
  });

  it('selection: a committed selection, an active id, or a draft', () => {
    const photo = open();
    expect(reason(withState(photo, {}))).toBe('ok');
    expect(reason(withState(photo, { selections: [{}] }))).toBe('selection');
    expect(reason(withState(photo, { activeSelectionId: 's' }))).toBe('selection');
    expect(reason(withState(photo, { selectionDraft: { status: 'draft' } }))).toBe('selection');
    expect(reason(withState(photo, { selectionDraft: { status: 'idle' } }))).toBe('ok');
  });

  it('preview: a selection drag, a tool preview or a layer preview', () => {
    const photo = open();
    publishSelectionDragPreview({ kind: 'marquee' });
    expect(reason(photo.sources)).toBe('preview');
    clearSelectionDragPreview();
    expect(reason(photo.sources)).toBe('ok');

    photo.store().transientToolPreview.current = true;
    expect(reason(photo.sources)).toBe('preview');
    photo.store().transientToolPreview.current = false;

    photo.store().previewLayers.current = { base: {} as never };
    expect(reason(photo.sources)).toBe('preview');
    photo.store().previewLayers.current = {};
    expect(reason(photo.sources)).toBe('ok');
  });

  it('gesture and durable-projection', () => {
    const photo = open();
    claimDocumentGesture('paint-stroke', 1);
    expect(reason(photo.sources)).toBe('gesture');
    releaseDocumentGesture('paint-stroke', 1);
    expect(reason(photo.sources)).toBe('ok');
    expect(reason(withState(photo, { durableRenderProjection: { layers: {} } }))).toBe('durable-projection');
    expect(reason(withState(photo, { durableRenderProjection: null }))).toBe('ok');
  });

  it('unsupported-tool: Draw and Move are the only tools that are admitted', () => {
    const photo = open();
    for (const tool of ['draw', 'reposition']) expect(reason(withState(photo, { toolName: tool })), tool).toBe('ok');
    for (const tool of ['text', 'crop', 'levels', 'blur', 'select', 'brush', 'eraser', '', 'Draw']) {
      expect(reason(withState(photo, { toolName: tool })), tool).toBe('unsupported-tool');
    }
  });

  it('pending-work: a materialization in flight, a filter result waiting, canvases staged on any of the three refs', () => {
    const photo = open();
    const busy = new AssetRegistry();
    void busy.materialize({ key: 'k', documentId: photo.documentId, producer: () => Promise.race<never>([]) });
    expect(reason({ ...photo.sources, registry: busy })).toBe('pending-work');
    expect(reason(photo.sources)).toBe('ok');

    offerPrecomputedFilterResult({
      algorithm: {} as never,
      params: {},
      input: { data: new Uint8ClampedArray(4), width: 1, height: 1 },
      output: new Uint8ClampedArray(4),
    });
    expect(reason(photo.sources)).toBe('pending-work');
    clearPrecomputedFilterResult();
    expect(reason(photo.sources)).toBe('ok');

    for (const name of ['canvasRef', 'toolOverlayRef', 'rectOverlayRef', 'selectionAntsOverlayRef'] as const) {
      const ref = photo.store()[name];
      const canvas = document.createElement('canvas');
      ref.current = canvas;
      const unregister = registerDocumentSurface(ref, { replace: () => undefined, current: () => canvas });
      const staged = prepareDocumentSurfaces([ref], 'next', 10, 10, 1);
      expect(reason(photo.sources), name).toBe('pending-work');
      staged.cancel();
      expect(reason(photo.sources), `${name} after cancel`).toBe('ok');
      unregister();
      ref.current = null;
    }
  });

  it('release-failure: a registry whose release threw', () => {
    const photo = open();
    const failed = new AssetRegistry();
    expect(reason({ ...photo.sources, registry: failed })).toBe('ok');
    failed.attachDocumentRelease('x', () => {
      throw new Error('release');
    });
    failed.disposeDocument('x');
    expect(reason({ ...photo.sources, registry: failed })).toBe('release-failure');
  });
});

describe('what the walk refuses, from every root that reaches it', () => {
  it('unsupported-layer: text, shapes and operations, but not retained paint, and not an empty list of operations', () => {
    const photo = open();
    const bad = [
      { kind: 'tool', args: { toolName: 'text' } },
      { kind: 'tool', args: { toolName: 'shape' } },
      { kind: 'tool', args: {} },
      { kind: 'tool' },
      { operations: [{ id: 'o' }] },
    ];
    for (const value of bad) {
      plant(photo, value);
      expect(reason(photo.sources), JSON.stringify(value)).toBe('unsupported-layer');
    }
    for (const value of [{ kind: 'tool', args: { toolName: 'draw' } }, { operations: [] }, { kind: 'image' }]) {
      plant(photo, value);
      expect(reason(photo.sources), JSON.stringify(value)).toBe('ok');
    }
    // From the other roots as well: the clipboard, a deleted layer and the replay anchor.
    photo.store().currentArgs.current = null as never;
    photo.store().replayAnchor!.current = { rollback: { updates: { layers: { x: { operations: [{}] } } } } } as never;
    expect(reason(photo.sources)).toBe('unsupported-layer');
    photo.store().replayAnchor!.current = null;
    photo.store().currentArgsForCommit.current = { operations: [{}] } as never;
    expect(reason(photo.sources)).toBe('unsupported-layer');
  });

  it('accessor, function and symbol-key, in an object, an array, a Map and a Set, and without calling anything', () => {
    const photo = open();
    const getter = vi.fn(() => 1);
    const accessor = () => Object.defineProperty({}, 'g', { get: getter, enumerable: true });
    const indexed = () => Object.defineProperty([bitmap()], 1, { get: getter, enumerable: true });
    const symbolic = () => ({ [Symbol('s')]: 1 });
    const fn = () => () => undefined;
    const cases: [string, () => unknown, CensusRefusalReason][] = [
      ['accessor on an object', accessor, 'accessor'],
      ['accessor on an array index', indexed, 'accessor'],
      ['accessor inside a Map value', () => new Map([['k', accessor()]]), 'accessor'],
      ['accessor inside a Set', () => new Set([accessor()]), 'accessor'],
      ['symbol key', symbolic, 'symbol-key'],
      ['symbol key inside a Map key', () => new Map([[symbolic(), 1]]), 'symbol-key'],
      ['function in an object', () => ({ f: fn() }), 'function'],
      ['function in an array', () => [bitmap(), fn()], 'function'],
      ['function as a Map key', () => new Map([[fn(), 1]]), 'function'],
      ['function as a Map value', () => new Map([['k', fn()]]), 'function'],
      ['function in a Set', () => new Set([fn()]), 'function'],
      ['function as the value itself', fn, 'function'],
    ];
    for (const [label, make, expected] of cases) {
      plant(photo, make());
      expect(reason(photo.sources), label).toBe(expected);
    }
    expect(getter).not.toHaveBeenCalled();
    // The state itself: a getter on it, a symbol on it.
    const state = photo.store().getCurrentState();
    const read = vi.fn(() => 1);
    const withGetter = Object.defineProperty({ ...state }, 'late', { get: read, enumerable: true });
    expect(reason({ ...photo.sources, store: { ...photo.store(), getCurrentState: () => withGetter } })).toBe(
      'accessor'
    );
    expect(read).not.toHaveBeenCalled();
    const withSymbol = { ...state, [Symbol('late')]: 1 };
    expect(reason({ ...photo.sources, store: { ...photo.store(), getCurrentState: () => withSymbol } })).toBe(
      'symbol-key'
    );
  });

  it('unknown-instance: a class the census does not know, including subclasses of the ones it does', () => {
    const photo = open();
    class Subclassed extends Uint8Array {}
    class Listed extends Array {}
    class Mapped extends Map {}
    const cases: [string, unknown][] = [
      ['a user class', new (class Surface {})()],
      ['a WeakMap', new WeakMap()],
      ['a subclass of a typed array', new Subclassed(4)],
      ['an array subclass', Listed.from([bitmap()])],
      ['a Map subclass', new Mapped()],
      ['a SharedArrayBuffer', typeof SharedArrayBuffer === 'function' ? new SharedArrayBuffer(8) : new (class S {})()],
      ['a Date', new Date(0)],
      ['a RegExp', /x/],
      ['a Promise', Promise.resolve()],
      ['an element that is not a canvas or an image', document.createElement('div')],
      ['a Map with a property of its own', Object.assign(new Map(), { raster: bitmap() })],
      ['a Set with a property of its own', Object.assign(new Set(), { raster: bitmap() })],
    ];
    for (const [label, value] of cases) {
      plant(photo, value);
      expect(reason(photo.sources), label).toBe('unknown-instance');
    }
    // The ones it does know, and their null-prototype cousins, are fine.
    const nullProto = Object.assign(Object.create(null), { raster: bitmap(3, 3) });
    plant(photo, nullProto);
    expect(census(photo.sources).holdings.map(({ identity }) => identity)).toContain(nullProto.raster);
  });

  it('unmeasurable: a size that is not a count, and an image that has not loaded', () => {
    const photo = open();
    for (const bad of [NaN, -1, 1.5, Infinity, -Infinity, 2 ** 53, '10' as unknown as number]) {
      plant(photo, bitmap(bad, 10));
      expect(reason(photo.sources), String(bad)).toMatch(/^(unmeasurable|byte-overflow)$/);
      plant(photo, bitmap(10, bad));
      expect(reason(photo.sources), String(bad)).toMatch(/^(unmeasurable|byte-overflow)$/);
    }
    for (const bad of [NaN, -1, 1.5, -Infinity, '10' as unknown as number]) {
      plant(photo, bitmap(bad, 10));
      expect(reason(photo.sources), `strictly unmeasurable ${String(bad)}`).toBe('unmeasurable');
    }
    plant(photo, bitmap(0, 0));
    expect(reason(photo.sources), 'an empty bitmap is a size, not a failure').toBe('ok');
    plant(photo, document.createElement('img'));
    expect(reason(photo.sources)).toBe('unmeasurable');
  });

  it('byte-overflow: one surface, a sum of surfaces, a display canvas', () => {
    const photo = open();
    plant(photo, bitmap(2 ** 30, 2 ** 30));
    expect(reason(photo.sources)).toBe('byte-overflow');
    plant(photo, [bitmap(2 ** 25, 2 ** 25), bitmap(2 ** 25, 2 ** 25)]);
    expect(reason(photo.sources)).toBe('byte-overflow');
    plant(photo, bitmap(1000, 1000));
    expect(reason(photo.sources)).toBe('ok');
    // Display canvases are summed apart from the holdings: each is exact, and their sum is not.
    const wide = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 2 ** 25;
      canvas.height = 2 ** 25;
      return canvas;
    };
    plant(photo, null);
    photo.store().canvasRef.current = wide();
    expect(reason(photo.sources)).toBe('ok');
    photo.store().toolOverlayRef.current = wide();
    expect(reason(photo.sources)).toBe('byte-overflow');
  });

  it('node-limit: exactly the budget is admitted, one more is not, and a budget of zero admits nothing', () => {
    const photo = open();
    const at = (maxNodes: number) => reason({ ...photo.sources, maxNodes });
    let low = 0;
    let high = 100_000;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (at(middle) === 'ok') high = middle;
      else low = middle;
    }
    expect(at(0)).toBe('node-limit');
    expect(at(1)).toBe('node-limit');
    expect(at(high - 1)).toBe('node-limit');
    expect(at(high)).toBe('ok');
    expect(at(high + 1)).toBe('ok');
    expect(high).toBeGreaterThan(5);
  });

  it('point-limit: the default budgets, the exact ones, and the lists that are not lists of points', () => {
    const photo = open();
    const numbers = (length: number) => Array.from({ length }, (_, index) => index);
    plant(photo, numbers(2_000_000));
    expect(reason(photo.sources)).toBe('ok');
    plant(photo, numbers(2_000_001));
    expect(reason(photo.sources)).toBe('point-limit');

    // A budget of nothing is a budget, not an absent one.
    plant(photo, [1]);
    expect(reason({ ...photo.sources, maxPointElements: 0 })).toBe('point-limit');
    expect(reason({ ...photo.sources, maxPointBytes: 0 })).toBe('point-limit');

    plant(photo, [numbers(100), numbers(100)]);
    expect(reason({ ...photo.sources, maxPointElements: 200 })).toBe('ok');
    expect(reason({ ...photo.sources, maxPointElements: 199 })).toBe('point-limit');
    expect(reason({ ...photo.sources, maxPointBytes: 1600 })).toBe('ok');
    expect(reason({ ...photo.sources, maxPointBytes: 1599 })).toBe('point-limit');

    // Records of up to eight numbers are points; nine are not, and then they are walked, and counted, as objects.
    const record = (keys: number) =>
      Object.fromEntries(Array.from({ length: keys }, (_, index) => [`k${index}`, index]));
    const eight = [record(8), record(8)];
    const nine = [record(9), record(9)];
    plant(photo, eight);
    expect(census(photo.sources).holdings.find(({ identity }) => identity === eight)).toMatchObject({ bytes: 128 });
    plant(photo, nine);
    expect(census(photo.sources).holdings.find(({ identity }) => identity === nine)).toBeUndefined();
    // A record of nothing is not a point.
    const empty = [{}, {}];
    plant(photo, empty);
    expect(census(photo.sources).holdings.find(({ identity }) => identity === empty)).toBeUndefined();
    // Records with a null prototype are points as well.
    const bare = [
      Object.assign(Object.create(null), { x: 1, y: 2 }),
      Object.assign(Object.create(null), { x: 3, y: 4 }),
    ];
    plant(photo, bare);
    expect(census(photo.sources).holdings.find(({ identity }) => identity === bare)).toMatchObject({ bytes: 32 });
    // A list that is mostly points and holds one other thing is walked, and the other thing is found.
    const mixed = [...eight, bitmap(4, 4)];
    plant(photo, mixed);
    expect(census(photo.sources).holdings.some(({ identity }) => identity === mixed)).toBe(false);
    expect(census(photo.sources).totals.photo['gpu-or-display']).toBeGreaterThanOrEqual(64);
    // A string in a record makes it no point, and the string is counted.
    const labelled = [{ x: 1, label: 'abcdefghij' }];
    plant(photo, labelled);
    const before = census(photo.sources).stringBytes.photo;
    plant(photo, [{ x: 1, label: '' }]);
    expect(before - census(photo.sources).stringBytes.photo).toBe(20);
  });

  // Pins the default of 64 MiB of points. A list names one record a million times over, so it costs a walk and no memory.
  it('point-limit: the default budget of 64 MiB, to the byte', () => {
    const photo = open();
    const record = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`k${index}`, index]));
    const atLimit = Array.from({ length: 1_048_576 }, () => record);
    plant(photo, atLimit);
    expect(reason(photo.sources)).toBe('ok');
    atLimit.push(record);
    plant(photo, atLimit);
    expect(reason(photo.sources)).toBe('point-limit');
  });

  it('changed and unreadable: a root that moves during the walk, and a walk that throws', () => {
    const photo = open();
    const late = bitmap();
    const registry = photo.sources.registry;
    plant(
      photo,
      new Proxy(
        {},
        {
          ownKeys: () => {
            registry.registerBorrowed(photo.documentId, late);
            return [];
          },
        }
      )
    );
    expect(reason(photo.sources)).toBe('changed');
    plant(
      photo,
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('hostile');
          },
        }
      )
    );
    expect(reason(photo.sources)).toBe('unreadable');
  });
});

describe('the order in which refusals are given', () => {
  type Trigger = {
    name: CensusRefusalReason;
    apply: (photo: Photo, sources: PhotoCensusSources) => PhotoCensusSources;
    leave?: () => void;
  };
  const same = (sources: PhotoCensusSources) => sources;
  // From the first check to the last. A trigger earlier in this list wins over every one after it. What sits in the arguments
  // is walked before the registry's assets, so a foreign asset comes after the two walk refusals.
  const triggers: Trigger[] = [
    { name: 'multiple-photos', apply: (_, s) => ({ ...s, openDocumentIds: () => [...s.openDocumentIds(), 'parked'] }) },
    {
      name: 'pending-history',
      apply: (_, s) => ({ ...s, store: { ...s.store, hasPendingHistoryReplayPresentation: () => true } }),
    },
    {
      name: 'selection',
      apply: (_, s) => {
        const state = { ...s.store.getCurrentState(), selections: [{}] as never };
        return { ...s, store: { ...s.store, getCurrentState: () => state } };
      },
    },
    {
      name: 'preview',
      apply: (photo, s) => {
        photo.store().transientToolPreview.current = true;
        return same(s);
      },
      leave: () => undefined,
    },
    {
      name: 'gesture',
      apply: (_, s) => {
        claimDocumentGesture('paint-stroke', 9);
        return same(s);
      },
    },
    {
      name: 'durable-projection',
      apply: (_, s) => {
        const state = { ...s.store.getCurrentState(), durableRenderProjection: { layers: {} } as never };
        return { ...s, store: { ...s.store, getCurrentState: () => state } };
      },
    },
    {
      name: 'unsupported-tool',
      apply: (_, s) => {
        const state = { ...s.store.getCurrentState(), toolName: 'blur' as never };
        return { ...s, store: { ...s.store, getCurrentState: () => state } };
      },
    },
    {
      name: 'pending-work',
      apply: (photo, s) => {
        void s.registry.materialize({
          key: 'k',
          documentId: photo.documentId,
          producer: () => Promise.race<never>([]),
        });
        return same(s);
      },
    },
    {
      name: 'release-failure',
      apply: (_, s) => {
        s.registry.attachDocumentRelease('x', () => {
          throw new Error('release');
        });
        s.registry.disposeDocument('x');
        return same(s);
      },
    },
    {
      name: 'unsupported-layer',
      apply: (photo, s) => {
        plant(photo, { operations: [{}] });
        return same(s);
      },
    },
    {
      name: 'accessor',
      apply: (photo, s) => {
        plant(photo, Object.defineProperty({}, 'g', { get: () => 1, enumerable: true }));
        return same(s);
      },
    },
    {
      name: 'foreign-holding',
      apply: (_, s) => {
        s.registry.registerBorrowed('other', bitmap());
        return same(s);
      },
    },
  ];

  it('no-presentation-scope, which is found while reading the roots, comes before everything else', () => {
    const photo = open();
    for (const trigger of triggers) {
      const sources = trigger.apply(photo, photo.sources);
      expect(
        reason({ ...sources, store: { ...sources.store, censusPresentationHoldings: undefined as never } }),
        trigger.name
      ).toBe('no-presentation-scope');
      cleanUp(photo);
    }
  });

  it('no-document comes before every check that needs a document', () => {
    const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
    const store = result.current[0];
    expect(reason({ ...open().sources, store, openDocumentIds: () => ['uninitialized', 'parked'] })).toBe(
      'no-document'
    );
    expect(
      reason({
        ...open().sources,
        store: { ...store, hasPendingHistoryReplayPresentation: () => true },
        openDocumentIds: () => [],
      })
    ).toBe('no-document');
  });

  it('gives the earlier check of any two triggers, every time, and the same answer on a second ask', () => {
    for (let first = 0; first < triggers.length; first += 1) {
      for (let second = first + 1; second < triggers.length; second += 1) {
        const photo = open();
        let sources = photo.sources;
        // Applied late-to-early, so that the later check is already in place when the earlier one arrives.
        sources = triggers[second]!.apply(photo, sources);
        sources = triggers[first]!.apply(photo, sources);
        const label = `${triggers[first]!.name} before ${triggers[second]!.name}`;
        expect(reason(sources), label).toBe(triggers[first]!.name);
        expect(reason(sources), `${label}, again`).toBe(triggers[first]!.name);
        cleanUp(photo);
      }
    }
  });

  function cleanUp(photo: Photo) {
    releaseDocumentGesture('paint-stroke', 9);
    photo.store().transientToolPreview.current = false;
    photo.store().currentArgs.current = null as never;
  }
});
