import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  createOpenDecodeLane,
  holdUpload,
  markRefusedBeforePublication,
  outcomeOfFailure,
  publishUpload,
} from '../../contexts/open-decode-lane.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../document-gesture.ts';
import { useApp } from '../useApp.ts';

/**
 * A layered PSD import that fails before it published anything, under the claim of a real Open lane and through the real
 * `useApp` (PEWORK-1672, PEMSG-7422). The importer says the failure came before publication, so the lane frees the decoded
 * private canvases exactly once per unique backing and never a raster that was already an ImageBitmap; a failure after the
 * document was published says nothing, so the live backing stays and the receipt stays truthful.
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

function document2(layers: Layer[]): PsdDocument {
  return { size, warnings: [], layers: Object.fromEntries(layers.map((layer) => [layer.id, layer])) };
}

/** A decoded private canvas: its backing store counts the times it was given back. */
function privateCanvas() {
  const state = { width: size.width, height: size.height, released: 0 };
  return Object.assign(
    {
      getContext: () => null,
      get width() {
        return state.width;
      },
      set width(value: number) {
        if (value === 0) state.released += 1;
        state.width = value;
      },
      get height() {
        return state.height;
      },
      set height(value: number) {
        state.height = value;
      },
    },
    { released: () => state.released }
  );
}

type PrivateCanvas = ReturnType<typeof privateCanvas>;

/** Layers: one already an ImageBitmap (borrowed) and three decoded canvases, the third optionally shared by one more layer. */
function fixture(sharedThird = false) {
  const borrowed = raster();
  const canvases = [privateCanvas(), privateCanvas(), privateCanvas()];
  const sources = canvases as unknown as HTMLCanvasElement[];
  const created = stubCreateImageBitmap(sources);
  const document = document2([
    imageLayer('borrowed', 0, borrowed),
    imageLayer('first', 1, sources[0]),
    imageLayer('second', 2, sources[1]),
    imageLayer('third', 3, sources[2]),
    ...(sharedThird ? [imageLayer('third-again', 4, sources[2])] : []),
  ]);
  return { borrowed, canvases, sources, created, document };
}

/** A real lane's claim for one decoded document, and the publisher a command would run for it. */
async function claimed(document: PsdDocument) {
  const lane = createOpenDecodeLane(async () => ({ fileName: 'held.psd', document }), {
    dropped: vi.fn(),
    busy: vi.fn(),
    started: vi.fn(),
    idle: vi.fn(),
  });
  const claim = (await lane.enter(new File(['x'], 'held.psd'), () => true))!;
  holdUpload(claim);
  const publish = (result: Harness, approval?: Parameters<typeof claim.guard>[0]) =>
    publishUpload(claim.data, (guard, isLive) =>
      result.current.app.setImageFromUpload(claim.data, { approval: guard(approval), callerIsLive: isLive })
    );
  return { lane, claim, publish };
}

const released = (canvases: PrivateCanvas[]) => canvases.map((canvas) => canvas.released());

describe('a failure before anything was published frees the decoded private canvases once', () => {
  it('first layer converts, second refuses, third never starts: the original error, every canvas released once, borrowed never, lane free', async () => {
    const result = setup();
    const before = snapshot(result);
    const { borrowed, canvases, sources, created, document } = fixture(true);
    const { lane, publish } = await claimed(document);
    const failure = new Error('second layer refused');
    const owned = raster();

    let published!: Promise<boolean>;
    await act(async () => {
      published = publish(result);
      published.catch(() => undefined);
    });
    await act(async () => {
      created.pending(sources[0]!).resolve(owned);
    });
    await act(async () => {
      created.pending(sources[1]!).reject(failure);
      await expect(published).rejects.toBe(failure);
    });

    // The third was never started, so nothing of it was converted; the decoded canvases of all three are given back, one time each.
    const started = created.stub.mock.calls.map(([source]) => source);
    expect(started).toEqual([sources[0], sources[1]]);
    expect(released(canvases)).toEqual([1, 1, 1]);
    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
    // The custody ended: a new command is admitted.
    const next = lane.reserve();
    expect(next).not.toBeNull();
    next!.release();
  });

  it('an approval whose renewal throws frees them too, and the renewal error is the one thrown', async () => {
    const result = setup();
    const before = snapshot(result);
    const { borrowed, canvases, sources, created, document } = fixture();
    const { publish } = await claimed(document);
    const failure = new Error('renewal failed');
    const converted = [raster(), raster(), raster()];

    let published!: Promise<boolean>;
    await act(async () => {
      published = publish(result, {
        isCurrent: () => false,
        renew: async () => {
          throw failure;
        },
      });
      published.catch(() => undefined);
    });
    await act(async () => {
      for (const [index, source] of sources.entries()) {
        created.pending(source).resolve(converted[index]!);
        await Promise.resolve();
      }
      await expect(published).rejects.toBe(failure);
    });

    expect(released(canvases)).toEqual([1, 1, 1]);
    for (const made of converted) expect(made.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
  });

  it('a failure at the commit point that published nothing frees them as well', async () => {
    const result = setup();
    const before = snapshot(result);
    const { canvases, sources, created, document } = fixture();
    const { publish } = await claimed(document);
    const converted = [raster(), raster(), raster()];
    expect(claimDocumentGesture('brush-stroke', 1)).toBe(true);

    try {
      let published!: Promise<boolean>;
      await act(async () => {
        published = publish(result);
        published.catch(() => undefined);
      });
      await act(async () => {
        for (const [index, source] of sources.entries()) {
          created.pending(source).resolve(converted[index]!);
          await Promise.resolve();
        }
        await expect(published).rejects.toThrow('Finish the current gesture before opening a document');
      });
    } finally {
      releaseDocumentGesture('brush-stroke', 1);
    }

    expect(released(canvases)).toEqual([1, 1, 1]);
    for (const made of converted) expect(made.close).toHaveBeenCalledTimes(1);
    expectUnchanged(result, before);
  });

  it('a failure that carries no mark says nothing: a plain throw from the publisher frees nothing', async () => {
    const result = setup();
    const { canvases, document } = fixture();
    const { claim } = await claimed(document);
    const failure = new Error('publisher blew up');

    await expect(
      publishUpload(claim.data, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(released(canvases)).toEqual([0, 0, 0]);
    expect(result.current.store.documentId).toBe('old-document');
  });
});

describe('a refusal mark belongs to one import (PEWORK-1672)', () => {
  it('an error object marked for one import frees nothing of another import that throws the same object, and a mark is spent once read', async () => {
    const a = fixture();
    const b = fixture();
    const claimA = await claimed(a.document);
    const claimB = await claimed(b.document);
    const shared = new Error('a shared error object');
    markRefusedBeforePublication(shared, claimA.claim.data);

    // B throws the very object that was marked for A: B's data is not refused, and A's own mark is untouched.
    await expect(
      publishUpload(claimB.claim.data, async () => {
        throw shared;
      })
    ).rejects.toBe(shared);
    expect(released(b.canvases)).toEqual([0, 0, 0]);

    // A's own import threw it: refused once, and the mark is spent.
    await expect(
      publishUpload(claimA.claim.data, async () => {
        throw shared;
      })
    ).rejects.toBe(shared);
    expect(outcomeOfFailure(shared, claimA.claim.data)).toBeUndefined();
    expect(released(a.canvases)).toEqual([1, 1, 1]);
  });

  it('a mark names another error object for the same data: only the marked object refuses it', async () => {
    const a = fixture();
    const { claim } = await claimed(a.document);
    markRefusedBeforePublication(new Error('the marked one'), claim.data);

    await expect(
      publishUpload(claim.data, async () => {
        throw new Error('another one');
      })
    ).rejects.toThrow('another one');
    expect(released(a.canvases)).toEqual([0, 0, 0]);
  });

  it('a mark made for this import frees exactly its data, once', async () => {
    const a = fixture();
    const { claim } = await claimed(a.document);
    const failure = new Error('before publication');
    markRefusedBeforePublication(failure, claim.data);

    await expect(
      publishUpload(claim.data, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(released(a.canvases)).toEqual([1, 1, 1]);
  });
});

describe('a failure after the document was published keeps the live backing and the truthful receipt', () => {
  it('an observer that throws after publication leaves the canvases alone and the import accepted', async () => {
    const result = setup();
    const { canvases, sources, created, document } = fixture();
    const { claim } = await claimed(document);
    const converted = [raster(), raster(), raster()];
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const published: Array<{ documentId: string }> = [];

    try {
      let opened!: Promise<boolean>;
      await act(async () => {
        opened = publishUpload(claim.data, (guard, isLive) =>
          result.current.app.setImageFromUpload(claim.data, {
            approval: guard(undefined),
            callerIsLive: isLive,
            onPublished: (receipt) => {
              published.push(receipt);
              throw new Error('receipt observer failed');
            },
          })
        );
      });
      await act(async () => {
        for (const [index, source] of sources.entries()) {
          created.pending(source).resolve(converted[index]!);
          await Promise.resolve();
        }
        await expect(opened).resolves.toBe(true);
      });
    } finally {
      report.mockRestore();
    }

    // The document is open and its receipt was given once; the decoded canvases were never freed by the lane.
    expect(published).toHaveLength(1);
    expect(result.current.store.documentId).toBe(published[0]!.documentId);
    expect(released(canvases)).toEqual([0, 0, 0]);
    for (const made of converted) expect(made.close).not.toHaveBeenCalled();
  });
});
