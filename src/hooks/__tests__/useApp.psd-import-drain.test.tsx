import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { useApp } from '../useApp.ts';

/**
 * Interrupted layered PSD imports, driven through the real `useApp` and `StoreProvider`.
 *
 * `createImageBitmap` is a stub whose every call is a promise the test settles itself, so
 * the order in which each layer's raster is created, refused or finished is explicit and no
 * test sleeps. The assertions are about what happens AFTER decode: the import waits for every
 * layer to settle, then closes only the rasters it created itself.
 */

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

afterEach(() => vi.unstubAllGlobals());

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
  it('(A) waits for the slowest layer, then closes each owned raster once and never the borrowed one', async () => {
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
    expect(stub).toHaveBeenCalledTimes(3);

    const earlyRaster = raster();
    const lateRaster = raster();
    await act(async () => {
      pending(sources.early).resolve(earlyRaster);
      pending(sources.refused).reject(failure);
    });
    // One layer refused, but the import is still draining: nothing is closed or settled yet.
    expect(outcome).toBe('pending');
    expect(earlyRaster.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);

    await act(async () => {
      pending(sources.late).resolve(lateRaster);
      await expect(importPromise).rejects.toBe(failure);
    });

    expect(earlyRaster.close).toHaveBeenCalledTimes(1);
    expect(lateRaster.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
    expect(stub).toHaveBeenCalledTimes(3);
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

  it('(B2) a superseded import that decodes cleanly resolves false and closes its rasters once', async () => {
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
      importPromise = result.current.app.setImageFromUpload({ fileName: 'a.psd', document: incoming });
    });
    await commitNewDocument(result);
    const before = snapshot(result);

    const rasters = [raster(), raster()];
    await act(async () => {
      pending(sources.first).resolve(rasters[0]!);
      pending(sources.second).resolve(rasters[1]!);
      await expect(importPromise).resolves.toBe(false);
    });

    for (const owned of rasters) expect(owned.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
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
    const owned = [raster(), raster()];
    await act(async () => {
      pending(sources.first).resolve(owned[0]!);
      pending(sources.second).resolve(owned[1]!);
      await expect(promise).resolves.toBe(false);
    });

    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(getCurrentState().documentId).toBe('old-document');
    // A published document would have had presentation copies made for it.
    expect(stub).toHaveBeenCalledTimes(2);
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

  function failingRaster(failure: Error): Raster {
    return {
      ...size,
      close: vi.fn(() => {
        throw failure;
      }),
    };
  }

  it('(G) a cancelled import still closes the rest, resolves false and reports the failure', async () => {
    const errors = reported();
    const result = setup();
    const { borrowed, sources, incoming, pending } = threeLayerImport();
    const { promise } = await startImport(result, incoming);
    await commitNewDocument(result);

    const closeFailure = new Error('close refused');
    const owned = [failingRaster(closeFailure), raster()];
    await act(async () => {
      pending(sources.first).resolve(owned[0]!);
      pending(sources.second).resolve(owned[1]!);
      await expect(promise).resolves.toBe(false);
    });

    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('abandoned PSD import'), closeFailure);
    errors.mockRestore();
  });

  it('(H) a refused decode keeps its own error when a close fails, and reports both close failures', async () => {
    const errors = reported();
    const result = setup();
    const borrowed = raster();
    const sources = { first: mutableSource(), second: mutableSource(), refused: mutableSource() };
    const { pending } = stubCreateImageBitmap(Object.values(sources));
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
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('abandoned PSD import'),
      expect.objectContaining({ errors: closeFailures })
    );
    errors.mockRestore();
  });
});
