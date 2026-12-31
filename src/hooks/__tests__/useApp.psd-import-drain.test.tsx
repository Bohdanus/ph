import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createOpenDecodeLane, holdUpload, publishUpload } from '../../contexts/open-decode-lane.ts';
import { documentImportRevision, useApp } from '../useApp.ts';

/**
 * Interrupted layered PSD imports, driven through the real `useApp` and `StoreProvider`.
 *
 * `createImageBitmap` is a stub whose every call is a promise the test settles itself, so
 * the order in which each layer's raster is created, refused or finished is explicit and no
 * test sleeps. The conversions run one at a time (PEWORK-1672/1690): the next layer starts only after the previous one
 * settled and the import is still wanted, and nothing more starts after a refusal. The assertions are about what happens
 * AFTER each decode: every conversion that started is awaited, then only the rasters the import created itself are closed.
 */

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

// The physical retirement queue outlives each provider. Recover only deliberately faulted
// test-owned bitmaps; never reset the real page scope or optimistic-ledger state.
const faulted = new Set<Raster>();
beforeEach(() => {
  expect(pageView().hasUnsettledMemory()).toBe(false);
});
afterEach(() => {
  try {
    for (const owned of faulted) owned.close.mockImplementation(() => undefined);
    if (faulted.size > 0) expect(pageView().retryUnsettledMemory()).toBe(false);
  } finally {
    faulted.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

const size = { width: 20, height: 10 };

type Raster = { width: number; height: number; close: ReturnType<typeof vi.fn> };

function raster(): Raster {
  return { ...size, close: vi.fn() };
}

/** A mutable source: no `close`, so the import must create (and own) an immutable raster for it. */
function mutableSource(): HTMLCanvasElement {
  return { ...size } as unknown as HTMLCanvasElement;
}

function imageLayer(id: string, order: number, source: unknown): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source as ImageBitmap, pos, isBedrock: false },
  } as Layer;
}

function blankLayer(id: string): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, pos, isBedrock: false },
  };
}

interface Deferred {
  resolve: (bitmap: Raster) => void;
  reject: (reason: unknown) => void;
  promise: Promise<Raster>;
}

/** One controlled `createImageBitmap` promise per mutable source, settled only when the test says so. */
function stubCreateImageBitmap(sources: readonly unknown[]) {
  const pending = new Map<unknown, Deferred>();
  for (const source of sources) {
    let resolve!: Deferred['resolve'];
    let reject!: Deferred['reject'];
    const promise = new Promise<Raster>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pending.set(source, { resolve, reject, promise });
  }
  // Anything the test did not register (the store's own presentation caches for a New document)
  // settles immediately with a raster of its own, never one of the import's.
  const stub = vi.fn((source: unknown) => pending.get(source)?.promise ?? Promise.resolve(raster()));
  vi.stubGlobal('createImageBitmap', stub);
  return { stub, pending: (source: unknown) => pending.get(source)! };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, app: useApp() };
}

function mount() {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  const layer = blankLayer('old');
  const layers = { old: layer };
  const frame = documentFrameFromSize(size);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'old-document',
        history: [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'old',
            documentSource: { layers, size, frame },
          }),
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: 'old', totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  return { result, unmount };
}

function setup() {
  return mount().result;
}

type Harness = ReturnType<typeof setup>;

/** Everything a rejected or superseded import must leave alone. */
function snapshot(result: Harness) {
  const { store } = result.current;
  return {
    documentId: store.documentId,
    layers: store.layers,
    layerIds: Object.keys(store.layers),
    history: store.history,
    historyLength: store.history.length,
    historyIndex: store.historyIndex,
    hasUnsavedChanges: store.hasUnsavedChanges,
    activeLayerId: store.activeLayerId,
    fileName: store.fileName,
    previewLayers: store.previewLayers.current,
    pixels: Object.values(store.layers).map((layer) => layer.bitmap),
  };
}

function expectUnchanged(result: Harness, before: ReturnType<typeof snapshot>) {
  const after = snapshot(result);
  expect(after).toEqual(before);
  expect(after.layers).toBe(before.layers);
  expect(after.history).toBe(before.history);
  expect(after.previewLayers).toBe(before.previewLayers);
  after.pixels.forEach((pixel, index) => expect(pixel).toBe(before.pixels[index]));
}

/** File > New, flushed until the store has finished publishing the new document's presentation. */
async function commitNewDocument(result: Harness) {
  await act(async () => {
    result.current.app.setBlankImage({ size, color: '#ffffff', opacity: 1, isBedrock: true });
  });
}

function document2(layers: Layer[]): PsdDocument {
  return { size, warnings: [], layers: Object.fromEntries(layers.map((layer) => [layer.id, layer])) };
}

describe('interrupted layered PSD import drains before it cleans up', () => {
  it('(A) converts one layer at a time, stops after the refusal, closes each owned raster once and never the borrowed one', async () => {
    const result = setup();
    const before = snapshot(result);
    const borrowed = raster();
    const sources = { early: mutableSource(), refused: mutableSource(), late: mutableSource() };
    const { stub, pending } = stubCreateImageBitmap(Object.values(sources));
    const incoming = document2([
      imageLayer('borrowed', 0, borrowed),
      imageLayer('early', 1, sources.early),
      imageLayer('refused', 2, sources.refused),
      imageLayer('late', 3, sources.late),
    ]);

    let outcome: 'pending' | 'resolved' | 'rejected' = 'pending';
    const failure = new Error('layer decode refused');
    let importPromise!: Promise<boolean>;
    await act(async () => {
      importPromise = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: incoming });
      importPromise.then(
        () => (outcome = 'resolved'),
        () => (outcome = 'rejected')
      );
    });
    // Only the first layer was started.
    expect(stub).toHaveBeenCalledTimes(1);

    const earlyRaster = raster();
    await act(async () => {
      pending(sources.early).resolve(earlyRaster);
    });
    // The second layer did start once the first had settled; nothing is closed or settled yet.
    expect(stub).toHaveBeenCalledTimes(2);
    expect(stub.mock.calls[1]![0]).toBe(sources.refused);
    expect(outcome).toBe('pending');
    expect(earlyRaster.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);

    await act(async () => {
      pending(sources.refused).reject(failure);
      await expect(importPromise).rejects.toBe(failure);
    });

    expect(earlyRaster.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
    // The third layer was never started, so nothing of it exists to be closed.
    expect(stub).toHaveBeenCalledTimes(2);
  });

  it('(B) a superseded import refused late releases only its own rasters and leaves the newer document intact', async () => {
    const result = setup();
    const borrowed = raster();
    const sources = { first: mutableSource(), refused: mutableSource() };
    const { pending } = stubCreateImageBitmap(Object.values(sources));
    const incoming = document2([
      imageLayer('borrowed', 0, borrowed),
      imageLayer('first', 1, sources.first),
      imageLayer('refused', 2, sources.refused),
    ]);

    const failure = new Error('late refusal');
    let importPromise!: Promise<boolean>;
    await act(async () => {
      importPromise = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: incoming });
      importPromise.catch(() => undefined);
    });
    const ownedByA = raster();
    await act(async () => {
      pending(sources.first).resolve(ownedByA);
    });

    // Document B is committed (File > New) while A's raster creation is outstanding.
    await commitNewDocument(result);
    const documentB = result.current.store.documentId;
    expect(documentB).not.toBe('old-document');
    const before = snapshot(result);
    expect(before.layerIds).toHaveLength(1);

    await act(async () => {
      pending(sources.refused).reject(failure);
      await expect(importPromise).rejects.toBe(failure);
    });

    expect(ownedByA.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
    expect(result.current.store.documentId).toBe(documentB);
  });

  it('(B2) a superseded import resolves false after the conversion in flight, closes its raster once and starts no more', async () => {
    const result = setup();
    const borrowed = raster();
    const sources = { first: mutableSource(), second: mutableSource() };
    const { stub, pending } = stubCreateImageBitmap(Object.values(sources));
    const incoming = document2([
      imageLayer('borrowed', 0, borrowed),
      imageLayer('first', 1, sources.first),
      imageLayer('second', 2, sources.second),
    ]);
    let importPromise!: Promise<boolean>;
    await act(async () => {
      importPromise = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: incoming });
    });
    await commitNewDocument(result);
    const before = snapshot(result);

    const owned = raster();
    await act(async () => {
      pending(sources.first).resolve(owned);
      await expect(importPromise).resolves.toBe(false);
    });

    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
    // The first layer's conversion was in flight when the import was overtaken: it was awaited, the second never started.
    const startedSources = stub.mock.calls
      .map(([source]) => source)
      .filter((source) => Object.values(sources).includes(source as never));
    expect(startedSources).toEqual([sources.first]);
  });

  it('(C) a clean import hands ownership to the document and releases it once, on replacement', async () => {
    const result = setup();
    const borrowed = raster();
    const sources = { first: mutableSource(), second: mutableSource() };
    const { pending } = stubCreateImageBitmap(Object.values(sources));
    const incoming = document2([
      imageLayer('borrowed', 0, borrowed),
      imageLayer('first', 1, sources.first),
      imageLayer('second', 2, sources.second),
    ]);
    let importPromise!: Promise<boolean>;
    await act(async () => {
      importPromise = result.current.app.setImageFromUpload({ fileName: 'c.psd', document: incoming });
    });
    const owned = [raster(), raster()];
    await act(async () => {
      pending(sources.first).resolve(owned[0]!);
      pending(sources.second).resolve(owned[1]!);
      await expect(importPromise).resolves.toBe(true);
    });

    const { store } = result.current;
    expect(store.documentId).not.toBe('old-document');
    expect(store.layers.first!.bitmap).toBe(owned[0]);
    expect(store.layers.second!.bitmap).toBe(owned[1]);
    expect(store.layers.borrowed!.bitmap).toBe(borrowed);
    expect(store.history).toHaveLength(1);
    for (const bitmap of [...owned, borrowed]) expect(bitmap.close).not.toHaveBeenCalled();

    await commitNewDocument(result);

    expect(result.current.store.layers.first).toBeUndefined();
    // The published document adopted every raster it references, borrowed included, so its release closes each once.
    for (const bitmap of [...owned, borrowed]) expect(bitmap.close).toHaveBeenCalledTimes(1);
  });
});

/** Two layers the import must copy (and so owns) around one it only borrows. */
function threeLayerImport() {
  const borrowed = raster();
  const sources = { first: mutableSource(), second: mutableSource() };
  const stubbed = stubCreateImageBitmap(Object.values(sources));
  const incoming = document2([
    imageLayer('borrowed', 0, borrowed),
    imageLayer('first', 1, sources.first),
    imageLayer('second', 2, sources.second),
  ]);
  return { borrowed, sources, incoming, ...stubbed };
}

async function startImport(result: Harness, document: PsdDocument) {
  let promise!: Promise<boolean>;
  await act(async () => {
    promise = result.current.app.setImageFromUpload({ fileName: 'd.psd', document });
    promise.catch(() => undefined);
  });
  return { promise };
}

describe('a layered PSD import whose editor is torn down publishes nothing', () => {
  it('(D) unmounted while decoding: resolves false, closes its own rasters once, leaves the document alone', async () => {
    const { result, unmount } = mount();
    const { getCurrentState } = result.current.store;
    const { borrowed, sources, incoming, stub, pending } = threeLayerImport();
    const { promise } = await startImport(result, incoming);

    unmount();
    const owned = raster();
    await act(async () => {
      pending(sources.first).resolve(owned);
      // Resolve the unrequested control too, so an unexpected start cannot leave a hung test.
      pending(sources.second).resolve(raster());
      await expect(promise).resolves.toBe(false);
    });

    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(getCurrentState().documentId).toBe('old-document');
    // The first layer's conversion was awaited; the second never started, and a published document would have had
    // presentation copies made for it.
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it('(E) called after teardown: does no work and asks nothing', async () => {
    const { result, unmount } = mount();
    const { setImageFromUpload } = result.current.app;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { sources, incoming, stub, pending } = threeLayerImport();
    unmount();

    const outcome = setImageFromUpload({ fileName: 'e.psd', document: { ...incoming, warnings: ['flattened'] } });
    // An import that wrongly starts waits on these; settling them makes that a failure, not a hang.
    pending(sources.first).resolve(raster());
    pending(sources.second).resolve(raster());
    await expect(outcome).resolves.toBe(false);

    expect(stub).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it.each([
    ['a layered document', (document: PsdDocument) => ({ fileName: 'x.psd', document })],
    ['a single image', () => ({ fileName: 'x.png', image: raster() as unknown as HTMLImageElement })],
  ])('(F) a torn-down editor asked to open %s does not overtake a live import', async (_name, upload) => {
    const live = mount().result;
    const dead = mount();
    const { setImageFromUpload } = dead.result.current.app;
    dead.unmount();
    const { sources, incoming, pending } = threeLayerImport();
    const { promise } = await startImport(live, incoming);

    await act(async () => {
      await expect(setImageFromUpload(upload(document2([])))).resolves.toBe(false);
      pending(sources.first).resolve(raster());
      pending(sources.second).resolve(raster());
      await expect(promise).resolves.toBe(true);
    });
    expect(live.current.store.documentId).not.toBe('old-document');
  });
});

describe('a raster that will not close does not strand the others', () => {
  function reported() {
    return vi.spyOn(console, 'error').mockImplementation(() => undefined);
  }

  /** Fails until the test explicitly restores its own mock close. */
  function failingRaster(failure: Error): Raster {
    const owned = {
      ...size,
      close: vi.fn(() => {
        throw failure;
      }),
    };
    faulted.add(owned);
    return owned;
  }

  function recoverRetirement(owned: Raster[]) {
    for (const item of owned) item.close.mockImplementation(() => undefined);
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(pageView().heavyHeld()).toBe(false);
  }

  it('(G) a cancelled import still closes the rest, resolves false and reports the failure', async () => {
    const errors = reported();
    const result = setup();
    const { borrowed, sources, incoming, pending } = threeLayerImport();
    const { promise } = await startImport(result, incoming);

    const closeFailure = new Error('close refused');
    const owned = [failingRaster(closeFailure), raster()];
    await act(async () => {
      pending(sources.first).resolve(owned[0]!);
    });
    // The document is replaced while the second conversion is in flight: it is awaited, then everything made is closed.
    await commitNewDocument(result);
    const replacement = snapshot(result);
    await act(async () => {
      pending(sources.second).resolve(owned[1]!);
      await expect(promise).resolves.toBe(false);
    });

    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    // First attempt records custody silently. A retry while the fault persists reports the exact error.
    expect(errors).not.toHaveBeenCalledWith('Physical custody: retirement remains unsettled', expect.any(Error));
    expect(pageView().hasUnsettledMemory()).toBe(true);
    errors.mockClear();
    expect(pageView().retryUnsettledMemory()).toBe(true);
    expect(errors).toHaveBeenCalledExactlyOnceWith('Physical custody: retirement remains unsettled', closeFailure);
    expect(owned[0]!.close).toHaveBeenCalledTimes(2);
    expect(owned[1]!.close).toHaveBeenCalledTimes(1);
    recoverRetirement([owned[0]!]);
    expect(owned[0]!.close).toHaveBeenCalledTimes(3);
    expect(owned[1]!.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, replacement);
    errors.mockRestore();
  });

  it('(H) a refused decode keeps its own error when a close fails, and reports both close failures', async () => {
    const errors = reported();
    const result = setup();
    const before = snapshot(result);
    const borrowed = raster();
    const sources = { first: mutableSource(), second: mutableSource(), refused: mutableSource() };
    const { pending, stub } = stubCreateImageBitmap(Object.values(sources));
    const { promise } = await startImport(
      result,
      document2([
        imageLayer('borrowed', 0, borrowed),
        imageLayer('first', 1, sources.first),
        imageLayer('second', 2, sources.second),
        imageLayer('refused', 3, sources.refused),
      ])
    );

    const decodeFailure = new Error('layer decode refused');
    const closeFailures = [new Error('first close'), new Error('second close')];
    const owned = closeFailures.map(failingRaster);
    await act(async () => {
      pending(sources.first).resolve(owned[0]!);
      pending(sources.second).resolve(owned[1]!);
      pending(sources.refused).reject(decodeFailure);
      await expect(promise).rejects.toBe(decodeFailure);
    });

    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalledWith('Physical custody: retirement remains unsettled', expect.any(Error));
    expect(pageView().hasUnsettledMemory()).toBe(true);
    errors.mockClear();
    const revision = documentImportRevision();
    const nativeCalls = stub.mock.calls.length;
    await act(async () => {
      await expect(
        result.current.app.setImageFromUpload({
          fileName: 'refused.psd',
          document: document2([imageLayer('refused', 0, mutableSource())]),
        })
      ).resolves.toBe(false);
    });
    expect(stub).toHaveBeenCalledTimes(nativeCalls);
    expect(documentImportRevision()).toBe(revision);
    expectUnchanged(result, before);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(errors.mock.calls).toHaveLength(2);
    for (const [index, failure] of closeFailures.entries()) {
      expect(errors.mock.calls[index]?.[0]).toBe('Physical custody: retirement remains unsettled');
      expect(errors.mock.calls[index]?.[1]).toBe(failure);
    }
    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(2);
    recoverRetirement(owned);
    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(3);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
    errors.mockRestore();
  });
});

/** Actual canvas sources with controlled bitmap completions, so the test allocates only tiny fixtures. */
function conversionFixture() {
  const sources = ['#d02020', '#207030', '#2040b0'].map((color) => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d')!;
    context.fillStyle = color;
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas;
  });
  const borrowed = raster();
  const owned = sources.map(() => raster());
  const incoming = document2([
    imageLayer('red', 0, sources[0]),
    imageLayer('borrowed', 1, borrowed),
    imageLayer('green', 2, sources[1]),
    imageLayer('blue', 3, sources[2]),
  ]);
  const { stub, pending } = stubCreateImageBitmap(sources);
  const started = () =>
    stub.mock.calls.map(([source]) => source).filter((source) => sources.includes(source as HTMLCanvasElement));
  return { sources, borrowed, owned, incoming, started, pending, stub };
}

describe('layered PSD conversion admissions (PEWORK-1690)', () => {
  it.each([false, true])('publishes the converted layers and baseline together (recovery: %s)', async (recover) => {
    const result = setup();
    const { sources, borrowed, owned, incoming, pending, started } = conversionFixture();
    const onPublished = vi.fn();
    let promise!: Promise<boolean>;
    await act(async () => {
      promise = result.current.app.setImageFromUpload(
        { fileName: 'four-layer.psd', document: incoming },
        { hasUnsavedChanges: recover, onPublished }
      );
    });

    await act(async () => {
      sources.forEach((source, index) => pending(source).resolve(owned[index]!));
      await expect(promise).resolves.toBe(true);
    });

    const { store } = result.current;
    expect(started()).toEqual(sources);
    expect(onPublished).toHaveBeenCalledExactlyOnceWith({ documentId: store.documentId });
    expect(store.hasUnsavedChanges).toBe(recover);
    expect(store.historyIndex).toBe(0);
    expect(store.history).toHaveLength(1);
    expect(store.activeLayerId).toBe('blue');
    const expected = { red: owned[0], borrowed, green: owned[1], blue: owned[2] };
    expect(Object.keys(store.layers)).toEqual(Object.keys(expected));
    for (const [id, bitmap] of Object.entries(expected)) {
      expect(store.layers[id]!.bitmap).toBe(bitmap);
      expect(store.history[0]!.documentSource?.layers[id]?.bitmap).toBe(bitmap);
      expect(bitmap!.close).not.toHaveBeenCalled();
    }
  });

  it('callerIsLive false before the call: no warning, no revision, no conversion, nothing changed', async () => {
    const result = setup();
    const before = snapshot(result);
    const { incoming, started } = conversionFixture();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const revision = documentImportRevision();
    let outcome: boolean | undefined;
    await act(async () => {
      outcome = await result.current.app.setImageFromUpload(
        { fileName: 'ended.psd', document: { ...incoming, warnings: ['flattened'] } },
        { callerIsLive: () => false }
      );
    });

    expect(outcome).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(documentImportRevision()).toBe(revision);
    expect(started()).toEqual([]);
    expectUnchanged(result, before);
    confirm.mockRestore();
  });

  it('a caller whose authority ends while a layer converts starts no further layer, closes what was made and opens nothing', async () => {
    const result = setup();
    const before = snapshot(result);
    const { sources, borrowed, owned, incoming, pending, started } = conversionFixture();
    const live = { value: true };
    let promise!: Promise<boolean>;
    await act(async () => {
      promise = result.current.app.setImageFromUpload(
        { fileName: 'ended.psd', document: incoming },
        { callerIsLive: () => live.value }
      );
    });
    expect(started()).toEqual(sources.slice(0, 1));
    await act(async () => pending(sources[0]!).resolve(owned[0]!));
    expect(started()).toEqual(sources.slice(0, 2));

    // The authority ends while the second conversion is in flight: it is awaited, and the third never starts.
    live.value = false;
    await act(async () => {
      pending(sources[1]!).resolve(owned[1]!);
      pending(sources[2]!).resolve(owned[2]!);
      await expect(promise).resolves.toBe(false);
    });

    expect(started()).toEqual(sources.slice(0, 2));
    expect(owned[0]!.close).toHaveBeenCalledTimes(1);
    expect(owned[1]!.close).toHaveBeenCalledTimes(1);
    expect(owned[2]!.close).not.toHaveBeenCalled();
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
  });

  it('a caller that stays live publishes as usual', async () => {
    const result = setup();
    const { sources, owned, incoming, pending } = conversionFixture();
    let promise!: Promise<boolean>;
    await act(async () => {
      promise = result.current.app.setImageFromUpload(
        { fileName: 'live.psd', document: incoming },
        { callerIsLive: () => true }
      );
    });
    await act(async () => {
      for (const [index, source] of sources.entries()) {
        pending(source).resolve(owned[index]!);
        await Promise.resolve();
      }
      await expect(promise).resolves.toBe(true);
    });
    for (const bitmap of owned) expect(bitmap.close).not.toHaveBeenCalled();
  });

  it('starts each layer only after the previous one settled, in layer order, then publishes', async () => {
    const result = setup();
    const { sources, owned, incoming, pending, started } = conversionFixture();
    let promise!: Promise<boolean>;
    await act(async () => {
      promise = result.current.app.setImageFromUpload({ fileName: 'four-layer.psd', document: incoming });
    });
    expect(started()).toEqual(sources.slice(0, 1));

    await act(async () => pending(sources[0]!).resolve(owned[0]!));
    expect(started()).toEqual(sources.slice(0, 2));
    await act(async () => pending(sources[1]!).resolve(owned[1]!));
    expect(started()).toEqual(sources);
    await act(async () => {
      pending(sources[2]!).resolve(owned[2]!);
      await expect(promise).resolves.toBe(true);
    });

    expect(started()).toEqual(sources);
    for (const bitmap of owned) expect(bitmap.close).not.toHaveBeenCalled();
  });

  async function interrupt(kind: 'first rejection' | 'overtaken' | 'unmounted') {
    const { result, unmount } = mount();
    const { getCurrentState } = result.current.store;
    const { sources, borrowed, owned, incoming, pending, started } = conversionFixture();
    const before = snapshot(result);
    const failure = new Error('first layer conversion rejected');
    const { promise } = await startImport(result, incoming);
    const outcome = promise.then(
      (published) => ({ published }),
      (reason: unknown) => ({ reason })
    );
    const startedBeforeFirstSettlement = started();
    if (kind === 'overtaken') await commitNewDocument(result);
    const accepted = snapshot(result);
    if (kind === 'unmounted') unmount();

    await act(async () => {
      if (kind === 'first rejection') pending(sources[0]!).reject(failure);
      else pending(sources[0]!).resolve(owned[0]!);
    });
    const startedAfterInterruption = started();
    await act(async () => {
      // Resolve even unrequested controls so an unexpected start cannot leave a hung test.
      sources.slice(1).forEach((source, index) => pending(source).resolve(owned[index + 1]!));
      await outcome;
    });

    return {
      sources,
      borrowed,
      owned,
      failure,
      outcome: await outcome,
      before,
      accepted,
      after: getCurrentState(),
      startedBeforeFirstSettlement,
      startedAfterInterruption,
      startedAfterDrain: started(),
    };
  }

  it.each(['first rejection', 'overtaken', 'unmounted'] as const)(
    'drains each started bitmap after %s and preserves the accepted document',
    async (kind) => {
      const probe = await interrupt(kind);
      expect(probe.outcome).toEqual(kind === 'first rejection' ? { reason: probe.failure } : { published: false });
      expect(probe.after.documentId).toBe(probe.accepted.documentId);
      expect(probe.after.layers).toEqual(probe.accepted.layers);
      expect(probe.after.history).toEqual(probe.accepted.history);
      for (const [id, layer] of Object.entries(probe.accepted.layers)) {
        expect(probe.after.layers[id]?.bitmap).toBe(layer.bitmap);
      }
      expect(probe.after.historyIndex).toBe(probe.accepted.historyIndex);
      expect(probe.after.hasUnsavedChanges).toBe(probe.accepted.hasUnsavedChanges);
      if (kind === 'overtaken') expect(probe.accepted.documentId).not.toBe(probe.before.documentId);
      else expect(probe.accepted.documentId).toBe(probe.before.documentId);
      expect(probe.borrowed.close).not.toHaveBeenCalled();
      for (let index = 0; index < probe.sources.length; index++) {
        const created =
          probe.startedAfterDrain.includes(probe.sources[index]!) && !(kind === 'first rejection' && index === 0);
        expect(probe.owned[index]!.close).toHaveBeenCalledTimes(created ? 1 : 0);
      }
    }
  );

  it('keeps the synchronous middle failure when an earlier bitmap close also throws', async () => {
    const result = setup();
    const before = snapshot(result);
    const { sources, borrowed, owned, incoming, started, pending, stub } = conversionFixture();
    const conversionError = new Error('middle conversion threw');
    const closeError = new Error('first owned bitmap close threw');
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const convert = stub.getMockImplementation()!;
    stub.mockImplementation((source) => {
      if (source === sources[1]) throw conversionError;
      return convert(source);
    });
    faulted.add(owned[0]!);
    owned[0]!.close.mockImplementation(() => {
      throw closeError;
    });

    try {
      const { promise } = await startImport(result, incoming);
      await act(async () => {
        pending(sources[0]!).resolve(owned[0]!);
        pending(sources[2]!).resolve(owned[2]!);
        await expect(promise).rejects.toBe(conversionError);
      });
      // The first layer converted and the second threw: the third was never dispatched, so nothing of it exists.
      expect(started()).toEqual(sources.slice(0, 2));
      expect(owned[0]!.close).toHaveBeenCalledTimes(1);
      expect(owned[2]!.close).not.toHaveBeenCalled();
      expect(borrowed.close).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalledWith('Physical custody: retirement remains unsettled', expect.any(Error));
      expect(pageView().hasUnsettledMemory()).toBe(true);
      report.mockClear();
      expect(pageView().retryUnsettledMemory()).toBe(true);
      expect(report).toHaveBeenCalledExactlyOnceWith('Physical custody: retirement remains unsettled', closeError);
      expect(owned[0]!.close).toHaveBeenCalledTimes(2);
      owned[0]!.close.mockImplementation(() => undefined);
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      expect(pageView().heavyHeld()).toBe(false);
      expect(owned[0]!.close).toHaveBeenCalledTimes(3);
      expect(owned[2]!.close).not.toHaveBeenCalled();
      expect(borrowed.close).not.toHaveBeenCalled();
      expectUnchanged(result, before);
    } finally {
      report.mockRestore();
    }
  });

  it.each(['first rejection', 'overtaken', 'unmounted'] as const)(
    'starts only the delegated first layer and stops dispatch after %s',
    async (kind) => {
      const probe = await interrupt(kind);
      expect({
        beforeSettlement: probe.startedBeforeFirstSettlement,
        afterInterruption: probe.startedAfterInterruption,
        afterDrain: probe.startedAfterDrain,
      }).toEqual({
        beforeSettlement: probe.sources.slice(0, 1),
        afterInterruption: probe.sources.slice(0, 1),
        afterDrain: probe.sources.slice(0, 1),
      });
    }
  );
});

describe('an import published under the claim of an Open lane (PEWORK-1642)', () => {
  /** A real lane whose one decode answers with the fixture's document, and the claim it hands out for it. */
  async function claimed(incoming: PsdDocument) {
    const lane = createOpenDecodeLane(async () => ({ fileName: 'held.psd', document: incoming }), {
      dropped: vi.fn(),
      busy: vi.fn(),
      started: vi.fn(),
      idle: vi.fn(),
    });
    const claim = (await lane.enter(new File(['x'], 'held.psd'), () => true))!;
    holdUpload(claim);
    return { lane, claim };
  }

  it('stops at the conversion in flight when the lane goes away: no further layer, its rasters closed once, nothing opened', async () => {
    const result = setup();
    const before = snapshot(result);
    const { sources, borrowed, owned, incoming, pending, started } = conversionFixture();
    const { lane, claim } = await claimed(incoming);
    let promise!: Promise<boolean>;
    await act(async () => {
      promise = publishUpload(claim.data, (guard, isLive) =>
        result.current.app.setImageFromUpload(claim.data, { approval: guard(undefined), callerIsLive: isLive })
      );
    });
    expect(started()).toEqual(sources.slice(0, 1));

    // The provider's effect ends (a hidden tree, a remount) while the store stays live and the first conversion is out.
    lane.unmount();
    await act(async () => {
      pending(sources[0]!).resolve(owned[0]!);
      for (const source of sources.slice(1)) pending(source).resolve(raster());
      await expect(promise).resolves.toBe(false);
    });

    expect(started()).toEqual(sources.slice(0, 1));
    expect(owned[0]!.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
  });

  it('opens the document when the lane stays', async () => {
    const result = setup();
    const { sources, owned, incoming, pending } = conversionFixture();
    const { claim } = await claimed(incoming);
    let promise!: Promise<boolean>;
    await act(async () => {
      promise = publishUpload(claim.data, (guard, isLive) =>
        result.current.app.setImageFromUpload(claim.data, { approval: guard(undefined), callerIsLive: isLive })
      );
    });
    await act(async () => {
      for (const [index, source] of sources.entries()) {
        pending(source).resolve(owned[index]!);
        await Promise.resolve();
      }
      await expect(promise).resolves.toBe(true);
    });

    for (const bitmap of owned) expect(bitmap.close).not.toHaveBeenCalled();
    expect(Object.keys(result.current.store.layers)).toEqual(['red', 'borrowed', 'green', 'blue']);
  });
});

describe('the first admitted import wins (PEWORK-1672, PEMSG-7419)', () => {
  const colored = (color: string) => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d')!;
    context.fillStyle = color;
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas;
  };

  /** Two layered imports, A then B, every conversion of which is a promise the test settles. */
  function twoImports() {
    const a = [colored('#d02020'), colored('#207030')];
    const b = [colored('#2040b0'), colored('#a0a020')];
    const ownedA = a.map(() => raster());
    const ownedB = b.map(() => raster());
    const docA = document2([imageLayer('a1', 0, a[0]), imageLayer('a2', 1, a[1])]);
    const docB = document2([imageLayer('b1', 0, b[0]), imageLayer('b2', 1, b[1])]);
    const { stub, pending } = stubCreateImageBitmap([...a, ...b]);
    const started = () =>
      stub.mock.calls
        .map(([source]) => source)
        .filter((source) => a.includes(source as HTMLCanvasElement) || b.includes(source as HTMLCanvasElement));
    return { a, b, ownedA, ownedB, docA, docB, pending, started };
  }

  it('refuses a second import while the first converts: no warning, no revision, no conversion, nothing changed', async () => {
    const result = setup();
    const before = snapshot(result);
    const { a, b, ownedA, ownedB, docA, docB, pending, started } = twoImports();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    let first!: Promise<boolean>;
    await act(async () => {
      first = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: docA });
    });
    expect(started()).toEqual([a[0]]);
    const revision = documentImportRevision();

    let refused!: boolean;
    await act(async () => {
      refused = await result.current.app.setImageFromUpload({
        fileName: 'b.psd',
        document: { ...docB, warnings: ['flattened'] },
      });
    });

    expect(refused).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(documentImportRevision()).toBe(revision);
    expect(started()).toEqual([a[0]]);
    expectUnchanged(result, before);
    for (const bitmap of ownedB) expect(bitmap.close).not.toHaveBeenCalled();

    // The first import is not overtaken by the refusal: it converts its second layer and opens.
    await act(async () => pending(a[0]!).resolve(ownedA[0]!));
    expect(started()).toEqual(a);
    await act(async () => {
      pending(a[1]!).resolve(ownedA[1]!);
      await expect(first).resolves.toBe(true);
    });
    expect(Object.keys(result.current.store.layers)).toEqual(['a1', 'a2']);
    for (const bitmap of ownedA) expect(bitmap.close).not.toHaveBeenCalled();

    // Asked again once the holder is done, the second import is admitted.
    let second!: Promise<boolean>;
    await act(async () => {
      second = result.current.app.setImageFromUpload({ fileName: 'b.psd', document: docB });
    });
    expect(started()).toEqual([...a, b[0]]);
    await act(async () => pending(b[0]!).resolve(ownedB[0]!));
    await act(async () => {
      pending(b[1]!).resolve(ownedB[1]!);
      await expect(second).resolves.toBe(true);
    });
    expect(Object.keys(result.current.store.layers)).toEqual(['b1', 'b2']);
    confirm.mockRestore();
  });

  it('frees the holder when the first import fails, so the next one is admitted', async () => {
    const result = setup();
    const { a, b, ownedB, docA, docB, pending, started } = twoImports();
    const failure = new Error('conversion failed');
    let first!: Promise<boolean>;
    await act(async () => {
      first = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: docA });
    });
    const rejected = expect(first).rejects.toBe(failure);
    await act(async () => {
      await expect(result.current.app.setImageFromUpload({ fileName: 'b.psd', document: docB })).resolves.toBe(false);
    });
    expect(started()).toEqual([a[0]]);

    await act(async () => pending(a[0]!).reject(failure));
    await rejected;

    let second!: Promise<boolean>;
    await act(async () => {
      second = result.current.app.setImageFromUpload({ fileName: 'b.psd', document: docB });
    });
    expect(started()).toEqual([a[0], b[0]]);
    await act(async () => pending(b[0]!).resolve(ownedB[0]!));
    await act(async () => {
      pending(b[1]!).resolve(ownedB[1]!);
      await expect(second).resolves.toBe(true);
    });
  });

  it('keeps the holder until an import that was overtaken has drained its conversion and closed what it made', async () => {
    const result = setup();
    const { a, b, ownedA, docA, docB, pending, started } = twoImports();
    let first!: Promise<boolean>;
    await act(async () => {
      first = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: docA });
    });
    // A New document overtakes the import, which still has its first conversion out.
    act(() => result.current.app.setBlankImage({ color: '#ffffff', opacity: 1, size, isBedrock: true }));
    await act(async () => {
      await expect(result.current.app.setImageFromUpload({ fileName: 'b.psd', document: docB })).resolves.toBe(false);
    });
    expect(started()).toEqual([a[0]]);

    await act(async () => {
      pending(a[0]!).resolve(ownedA[0]!);
      await expect(first).resolves.toBe(false);
    });
    expect(ownedA[0]!.close).toHaveBeenCalledTimes(1);
    expect(started()).toEqual([a[0]]);

    let second!: Promise<boolean>;
    await act(async () => {
      second = result.current.app.setImageFromUpload({ fileName: 'b.psd', document: docB });
    });
    expect(started()).toEqual([a[0], b[0]]);
    await act(async () => pending(b[0]!).resolve(raster()));
    await act(async () => {
      pending(b[1]!).resolve(raster());
      await expect(second).resolves.toBe(true);
    });
  });
});
