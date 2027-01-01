import { act, render, renderHook, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileProvider, useFile, type FileContextType } from '../../contexts/useFile.tsx';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { openPhysicalScope, pageView } from '../../contexts/open-physical-scope.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentImportRevision, useApp } from '../useApp.ts';

/**
 * The terminal custody of an import that did not publish (PEWORK-1672, PEMSG-7437), driven through the real `useApp` and
 * `StoreProvider` with a `createImageBitmap` whose every call the test settles itself: an import's native rasters stay its own
 * until each is closed, so a close that did not happen keeps the next import out, and a caller predicate that throws stops the
 * import and closes what it made instead of leaving it behind.
 */

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

// The Open lane's loader is stood in for: the test only needs to know whether a file reached it (PEMSG-7462).
const loader = vi.hoisted(() => ({ loadDocumentFile: vi.fn() }));
vi.mock('../../contexts/image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: loader.loadDocumentFile };
});

// Even a failed assertion must not strand intentionally uncloseable test backing on the shared page.
const faultedImportRasters = new Set<Raster>();
// The page retirement queue is shared by this suite; teardown may retry only debt created after this clean boundary.
beforeEach(() => {
  expect(pageView().hasUnsettledMemory()).toBe(false);
});

afterEach(() => {
  try {
    for (const owned of faultedImportRasters) owned.close.mockReset();
    if (faultedImportRasters.size > 0) expect(pageView().retryUnsettledMemory()).toBe(false);
  } finally {
    faultedImportRasters.clear();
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

function document2(layers: Layer[]): PsdDocument {
  return { size, warnings: [], layers: Object.fromEntries(layers.map((layer) => [layer.id, layer])) };
}

/** The B import: one layer of its own, so what it converts shows whether it was admitted. */
function incomingB() {
  const source = mutableSource();
  return { source, document: { fileName: 'b.psd', document: document2([imageLayer('b', 1, source)]) } };
}

/** One attempt to open B: its raster settles at once, so an attempt that is wrongly admitted fails an assertion instead of hanging. */
async function attemptB(
  result: Harness,
  b: ReturnType<typeof incomingB>,
  created: ReturnType<typeof stubCreateImageBitmap>
): Promise<boolean> {
  let outcome: boolean | undefined;
  await act(async () => {
    const opening = result.current.app.setImageFromUpload(b.document);
    created.pending(b.source).resolve(raster());
    outcome = await opening;
  });
  return outcome as boolean;
}

/** An import A whose first layer converted and whose second refuses, with the first raster's close controlled by `close`. */
async function failedAfterOneLayer(result: Harness, closeBehaviour: (owned: Raster) => void) {
  const sources = { first: mutableSource(), refused: mutableSource() };
  const created = stubCreateImageBitmap(Object.values(sources));
  const failure = new Error('second layer refused');
  const owned = raster();
  faultedImportRasters.add(owned);
  closeBehaviour(owned);
  let importPromise!: Promise<boolean>;
  await act(async () => {
    importPromise = result.current.app.setImageFromUpload({
      fileName: 'a.psd',
      document: document2([imageLayer('first', 1, sources.first), imageLayer('refused', 2, sources.refused)]),
    });
    importPromise.catch(() => undefined);
  });
  expect(created.stub.mock.calls).toHaveLength(1);
  expect(created.stub.mock.calls[0]?.[0]).toBe(sources.first);
  await act(async () => {
    created.pending(sources.first).resolve(owned);
  });
  // Reject only a decoder that actually started; a refused admission never owns this deferred promise.
  expect(created.stub.mock.calls).toHaveLength(2);
  expect(created.stub.mock.calls[1]?.[0]).toBe(sources.refused);
  await act(async () => {
    created.pending(sources.refused).reject(failure);
    await expect(importPromise).rejects.toBe(failure);
  });
  return { owned, failure };
}

describe('a raster an abandoned import could not close keeps the next import out', () => {
  it("refuses B with nothing changed while A's raster will not close, keeps A's own error, and admits B once it has closed", async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const result = setup();
      const before = snapshot(result);
      const { owned } = await failedAfterOneLayer(result, (made) => {
        // The close in A's own cleanup fails, and so does the first attempt to retire it before the next import.
        made.close.mockImplementationOnce(() => {
          throw new Error('close refused');
        });
        made.close.mockImplementationOnce(() => {
          throw new Error('close refused again');
        });
      });
      expect(owned.close).toHaveBeenCalledTimes(1);
      expectUnchanged(result, before);
      expect(report).not.toHaveBeenCalledWith('Physical custody: retirement remains unsettled', expect.any(Error));
      report.mockClear();

      const revision = documentImportRevision();
      const b = incomingB();
      const created = stubCreateImageBitmap([b.source]);
      const refused = await attemptB(result, b, created);
      // The retry of A's retirement failed too: B started nothing, warned nothing and moved nothing.
      expect(refused).toBe(false);
      expect(owned.close).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenCalledWith('Physical custody: retirement remains unsettled', expect.any(Error));
      expect(created.stub).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(documentImportRevision()).toBe(revision);
      expectUnchanged(result, before);

      // The third attempt closes it: B is admitted, converts and publishes.
      const opened = await attemptB(result, b, created);
      expect(owned.close).toHaveBeenCalledTimes(3);
      expect(opened).toBe(true);
      expect(result.current.store.layers.b).toBeDefined();
    } finally {
      report.mockRestore();
      confirm.mockRestore();
    }
  });

  it('keeps refusing every later import for as long as the raster will not close, then recovers', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = setup();
      const { owned } = await failedAfterOneLayer(result, (made) => {
        made.close.mockImplementation(() => {
          throw new Error('never closes');
        });
      });
      const b = incomingB();
      const created = stubCreateImageBitmap([b.source]);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(await attemptB(result, b, created)).toBe(false);
      }
      expect(created.stub).not.toHaveBeenCalled();

      owned.close.mockReset();
      expect(await attemptB(result, b, created)).toBe(true);
    } finally {
      report.mockRestore();
    }
  });

  it('does not keep anything out when the close succeeds', async () => {
    const result = setup();
    const { owned } = await failedAfterOneLayer(result, () => undefined);
    expect(owned.close).toHaveBeenCalledTimes(1);
    const b = incomingB();
    const created = stubCreateImageBitmap([b.source]);
    expect(await attemptB(result, b, created)).toBe(true);
    expect(owned.close).toHaveBeenCalledTimes(1);
  });
});

describe('the retry that precedes an admission cannot be used to start two imports (PEWORK-1672, PEMSG-7457)', () => {
  /** A's first raster refuses its first close and, at the retry, runs `atRetry` before closing. */
  function reentering(atRetry: () => void) {
    return (made: Raster) => {
      let calls = 0;
      made.close.mockImplementation(() => {
        calls += 1;
        if (calls === 1) throw new Error('close refused');
        atRetry();
      });
    };
  }

  it('refuses an import that a closing raster starts while the retry runs, so only the import being admitted converts', async () => {
    const result = setup();
    const b = incomingB();
    const c = incomingB();
    let nested: Promise<boolean> | undefined;
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await failedAfterOneLayer(
        result,
        reentering(() => {
          nested = result.current.app.setImageFromUpload(b.document);
        })
      );
      const created = stubCreateImageBitmap([b.source, c.source]);
      const revision = documentImportRevision();

      let opened: boolean | undefined;
      await act(async () => {
        const opening = result.current.app.setImageFromUpload(c.document);
        // B asked from inside the retry: it was refused there, and the retry's own import is the only one that converts.
        expect(created.stub.mock.calls.map(([source]) => source)).toEqual([c.source]);
        created.pending(c.source).resolve(raster());
        opened = await opening;
      });

      expect(nested).toBeDefined();
      await expect(nested).resolves.toBe(false);
      expect(opened).toBe(true);
      expect(created.stub.mock.calls.map(([source]) => source)).toEqual([c.source]);
      expect(documentImportRevision()).toBe(revision + 1);
      expect(result.current.store.layers.b).toBeDefined();
    } finally {
      report.mockRestore();
    }
  });

  it('refuses an import whose caller went away while the retry ran, and holds nothing afterwards', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = setup();
      let live = true;
      await failedAfterOneLayer(
        result,
        reentering(() => {
          live = false;
        })
      );
      const c = incomingB();
      const created = stubCreateImageBitmap([c.source]);
      const revision = documentImportRevision();
      let refused: boolean | undefined;
      await act(async () => {
        refused = await result.current.app.setImageFromUpload(c.document, { callerIsLive: () => live });
      });
      expect(refused).toBe(false);
      expect(created.stub).not.toHaveBeenCalled();
      // Refused at the recheck, before the import took its revision.
      expect(documentImportRevision()).toBe(revision);

      // The hold was given back: a fresh import is admitted.
      const next = incomingB();
      expect(await attemptB(result, next, stubCreateImageBitmap([next.source]))).toBe(true);
    } finally {
      report.mockRestore();
    }
  });

  it("keeps A's own error and refuses B with false when the log sink throws", async () => {
    const sink = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('sink failed');
    });
    try {
      const result = setup();
      const { owned, failure } = await failedAfterOneLayer(result, (made) => {
        made.close.mockImplementation(() => {
          throw new Error('close refused');
        });
      });
      // A rejected with its own error, not the sink's (failedAfterOneLayer asserts rejects.toBe(failure)).
      expect(failure.message).toBe('second layer refused');
      const b = incomingB();
      const created = stubCreateImageBitmap([b.source]);
      expect(await attemptB(result, b, created)).toBe(false);
      expect(created.stub).not.toHaveBeenCalled();
      expect(owned.close.mock.calls.length).toBeGreaterThanOrEqual(2);

      owned.close.mockReset();
      sink.mockImplementation(() => undefined);
      expect(await attemptB(result, b, created)).toBe(true);
    } finally {
      sink.mockRestore();
    }
  });
});

describe('a caller predicate that throws stops the import and closes what it made', () => {
  it('stops before the next layer, closes the first raster once, starts no more, publishes nothing, and admits a fresh import', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = setup();
      const before = snapshot(result);
      const sources = { first: mutableSource(), second: mutableSource() };
      const created = stubCreateImageBitmap(Object.values(sources));
      let mode: 'live' | 'throws' = 'live';
      const callerIsLive = vi.fn(() => {
        if (mode === 'throws') throw new Error('predicate failed');
        return true;
      });
      let importPromise!: Promise<boolean>;
      await act(async () => {
        importPromise = result.current.app.setImageFromUpload(
          {
            fileName: 'a.psd',
            document: document2([imageLayer('first', 1, sources.first), imageLayer('second', 2, sources.second)]),
          },
          { callerIsLive }
        );
      });
      const owned = raster();
      mode = 'throws';
      await act(async () => {
        created.pending(sources.first).resolve(owned);
        await expect(importPromise).resolves.toBe(false);
      });

      expect(owned.close).toHaveBeenCalledTimes(1);
      expect(created.stub).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(
        'The caller of a PSD import could not say whether it is still wanted; the import stops',
        expect.any(Error)
      );
      expectUnchanged(result, before);

      // Nothing is held: a fresh import is admitted and publishes.
      const b = incomingB();
      const next = stubCreateImageBitmap([b.source]);
      expect(await attemptB(result, b, next)).toBe(true);
    } finally {
      report.mockRestore();
    }
  });

  it('stays stopped once it has thrown, even if the predicate answers yes again at the commit point', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = setup();
      const before = snapshot(result);
      const sources = { first: mutableSource(), second: mutableSource() };
      const created = stubCreateImageBitmap(Object.values(sources));
      let thrown = false;
      let armed = false;
      let importPromise!: Promise<boolean>;
      await act(async () => {
        importPromise = result.current.app.setImageFromUpload(
          {
            fileName: 'a.psd',
            document: document2([imageLayer('first', 1, sources.first), imageLayer('second', 2, sources.second)]),
          },
          {
            callerIsLive: () => {
              // Throws once, at the check before the second layer, and says yes at every check after it.
              if (armed && !thrown) {
                thrown = true;
                throw new Error('predicate failed once');
              }
              return true;
            },
          }
        );
      });
      const owned = raster();
      armed = true;
      await act(async () => {
        created.pending(sources.first).resolve(owned);
        await expect(importPromise).resolves.toBe(false);
      });

      expect(thrown).toBe(true);
      expect(created.stub).toHaveBeenCalledTimes(1);
      expect(owned.close).toHaveBeenCalledTimes(1);
      expectUnchanged(result, before);
    } finally {
      report.mockRestore();
    }
  });

  it('closes every raster once when it throws at the commit point, after the last conversion', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = setup();
      const before = snapshot(result);
      const sources = { only: mutableSource() };
      const created = stubCreateImageBitmap(Object.values(sources));
      let mode: 'live' | 'throws' = 'live';
      let importPromise!: Promise<boolean>;
      await act(async () => {
        importPromise = result.current.app.setImageFromUpload(
          { fileName: 'a.psd', document: document2([imageLayer('only', 1, sources.only)]) },
          {
            callerIsLive: () => {
              if (mode === 'throws') throw new Error('predicate failed late');
              return true;
            },
          }
        );
      });
      const owned = raster();
      mode = 'throws';
      await act(async () => {
        created.pending(sources.only).resolve(owned);
        await expect(importPromise).resolves.toBe(false);
      });

      expect(owned.close).toHaveBeenCalledTimes(1);
      expectUnchanged(result, before);
    } finally {
      report.mockRestore();
    }
  });
});

describe('a file is refused upstream, before any decode, while an earlier import left a raster unconfirmed (PEWORK-1672, PEMSG-7462)', () => {
  it("keeps B out of the loader while A's raster will not close, keeps A and its charge, and reads B once A's raster has closed", async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = setup();
      const before = snapshot(result);
      const { owned } = await failedAfterOneLayer(result, (made) => {
        made.close.mockImplementation(() => {
          throw new Error('never closes');
        });
      });
      expectUnchanged(result, before);

      // The real provider and lane of the same page: a file asked for now is refused before the loader is called.
      let files!: FileContextType;
      const Probe = () => {
        const api = useFile();
        useLayoutEffect(() => {
          files = api;
        });
        return null;
      };
      loader.loadDocumentFile.mockReset();
      loader.loadDocumentFile.mockImplementation(
        () =>
          new Promise(() => {
            // A decode that never ends: only whether it was started is looked at.
          })
      );
      render(
        <FileProvider>
          <Probe />
        </FileProvider>
      );
      const b = new File(['b'], 'b.psd');
      let refused: Promise<unknown> | undefined;
      act(() => {
        refused = files.decodeForOpen(b, () => true);
      });

      await expect(refused).resolves.toBeNull();
      expect(loader.loadDocumentFile).not.toHaveBeenCalled();
      expect(await screen.findByText(/could not be confirmed freed/)).toBeInTheDocument();
      // A's own raster was asked to close again by the refusal, and nothing of A or its charge moved.
      expect(owned.close.mock.calls.length).toBeGreaterThanOrEqual(2);
      expectUnchanged(result, before);

      // Once A's raster has closed (a verified end, not elapsed time) a fresh file reaches the loader.
      owned.close.mockReset();
      act(() => {
        void files.decodeForOpen(b, () => true);
      });
      expect(loader.loadDocumentFile).toHaveBeenCalledTimes(1);
    } finally {
      report.mockRestore();
    }
  });
});

describe('the retry between two layers of a PSD import (PEWORK-1918)', () => {
  /**
   * While the first layer converts, someone else is left owing memory. The second layer's turn asks for it again: `answer`
   * says how that goes, and may end this import's caller as it does.
   */
  async function secondLayerTurn(answer: (endCaller: () => void) => boolean) {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = setup();
    const before = snapshot(result);
    const sources = { first: mutableSource(), second: mutableSource() };
    const created = stubCreateImageBitmap(Object.values(sources));
    const rasters = [raster(), raster()];
    let live = true;
    let settling = false;
    let cleared = false;
    let importing!: Promise<unknown>;
    act(() => {
      importing = result.current.app
        .setImageFromUpload(
          {
            fileName: 'a.psd',
            document: document2([imageLayer('first', 1, sources.first), imageLayer('second', 2, sources.second)]),
          },
          { callerIsLive: () => live }
        )
        .catch((error: unknown) => error);
    });
    const owed = {};
    expect(pageView().retire(owed, () => cleared || (settling && answer(() => (live = false))))).toBe(false);
    settling = true;
    await act(async () => {
      created.pending(sources.first).resolve(rasters[0]!);
    });
    const startedSecond = created.stub.mock.calls.length === 2;
    await act(async () => {
      if (startedSecond) created.pending(sources.second).resolve(rasters[1]!);
      await importing;
    });
    const outcome = await importing;
    const closes = rasters.map((owned) => owned.close.mock.calls.length);
    expectUnchanged(result, before);
    // Whatever the answer was, nothing is left owing for the next case.
    cleared = true;
    expect(pageView().retryUnsettledMemory()).toBe(false);
    report.mockRestore();
    return { startedSecond, outcome, closes };
  }

  it('starts no second layer while the memory is still owed, and closes the first', async () => {
    const after = await secondLayerTurn(() => false);
    expect(after.startedSecond).toBe(false);
    expect(after.outcome).toBeInstanceOf(Error);
    expect(after.closes).toEqual([1, 0]);
  });

  const retryEndsCaller = (endCaller: () => void) => {
    endCaller();
    return true;
  };

  it('PEWORK-1918, as it is today: a retry that ends the caller still starts the second layer, then closes both', async () => {
    expect(await secondLayerTurn(retryEndsCaller)).toEqual({ startedSecond: true, outcome: false, closes: [1, 1] });
  });

  // Turns red once the loop asks whether it is still wanted after the retry: make it ordinary and delete the case above.
  it.fails('PEWORK-1918: a retry that ends the caller starts no second layer', async () => {
    expect((await secondLayerTurn(retryEndsCaller)).startedSecond).toBe(false);
  });
});

describe('a layered import beside someone else on the page (PEWORK-1922)', () => {
  /** Each takes the page, or leaves it owing memory, and returns what gives it back. */
  const occupants: Record<string, () => () => void> = {
    'an independent decode': () => {
      const token = Symbol('independent decode');
      expect(openPhysicalScope().hold(token)).toBe(true);
      expect(openPhysicalScope().startDecoding(token, 'other.png')).toBe(true);
      return () => openPhysicalScope().release(token);
    },
    'another heavy producer': () => {
      const release = pageView().holdHeavy('other work');
      expect(release).not.toBeNull();
      return release!;
    },
    'memory someone else still owes': () => {
      let settles = false;
      expect(pageView().retire({}, () => settles)).toBe(false);
      return () => {
        settles = true;
        expect(pageView().retryUnsettledMemory()).toBe(false);
      };
    },
  };

  it.each(Object.keys(occupants))(
    'converts and changes nothing beside %s, then imports once it is gone',
    async (who) => {
      const result = setup();
      const b = incomingB();
      const created = stubCreateImageBitmap([b.source]);
      const before = snapshot(result);
      const revision = documentImportRevision();
      const giveBack = occupants[who]!();
      let held = true;
      try {
        let refused: boolean | undefined;
        await act(async () => {
          refused = await result.current.app.setImageFromUpload(b.document);
        });
        expect(refused).toBe(false);
        expect(created.stub).not.toHaveBeenCalled();
        expect(documentImportRevision()).toBe(revision);
        expectUnchanged(result, before);
        act(() => giveBack());
        held = false;
      } finally {
        // A case that failed must not leave the next one a held page or an unsettled obligation.
        if (held) act(() => giveBack());
      }
      expect(await attemptB(result, b, created)).toBe(true);
      expect(created.stub).toHaveBeenCalledTimes(1);
      expect(result.current.store.layers.b).toBeDefined();
    }
  );
});
