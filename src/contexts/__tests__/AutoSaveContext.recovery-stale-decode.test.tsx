import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave, type AutoSaveContextType } from '../AutoSaveContext.tsx';
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import type { LoadPsdOptions, PsdDocument } from '../psd-utils.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import type { DocumentFrame } from '../document-frame.ts';

// PEWORK-95: a Recover that a newer replacement overtook, or that the provider's teardown ended, while the stored copy was
// read or the codec was fetched, decodes nothing and leaves the copy and its offer where they were. The StoreProvider and the
// `useApp` import are real; the IndexedDB slot (held by the test) and the PSD codec (counted) are replaced as in the
// recovery-import-receipt suite. The holds are controlled schedules, not reproductions of a reported loss. The copy and the
// offer stay as they were at the moment the request is abandoned; a replacement that publishes later is judged by the save
// effect as for any replacement over an offer on display, which these tests do not cover.

const storage = vi.hoisted(() => ({
  slot: null as { metadata: unknown; buffer: ArrayBuffer } | null,
  clears: 0,
  /** While set, the next read of the slot waits for it, and the read is announced through `reading`. */
  hold: null as Promise<void> | null,
  reading: 0,
}));

const psd = vi.hoisted(() => ({
  documents: new Map<string, () => unknown>(),
  loads: 0,
  /** Loads that went on to read the copy: the work the question exists to save. */
  decodes: 0,
  /** While set, a load waits for it after it started: the codec fetch yield. */
  hold: null as Promise<void> | null,
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: vi.fn(async () => {
    const hold = storage.hold;
    if (hold) {
      storage.hold = null;
      storage.reading += 1;
      await hold;
    }
    return storage.slot ? { metadata: storage.slot.metadata, buffer: storage.slot.buffer.slice(0) } : null;
  }),
  saveAutosave: vi.fn(async (record: { metadata: unknown; buffer: ArrayBuffer }) => {
    storage.slot = { metadata: record.metadata, buffer: record.buffer.slice(0) };
  }),
  clearAutosave: vi.fn(async () => {
    storage.clears += 1;
    storage.slot = null;
  }),
  clearAutosaveIfCurrent: vi.fn(async (accepts: (record: { metadata: unknown; buffer: ArrayBuffer }) => boolean) => {
    const current = storage.slot;
    if (!current) return { status: 'missing' };
    if (!accepts({ metadata: current.metadata, buffer: current.buffer.slice(0) })) {
      return { status: 'other-copy', current: current.metadata };
    }
    storage.clears += 1;
    storage.slot = null;
    return { status: 'deleted', deleted: current.metadata };
  }),
}));

vi.mock('../psd-utils.ts', () => ({
  loadPsd: vi.fn(async (buffer: ArrayBuffer, options: LoadPsdOptions = {}) => {
    psd.loads += 1;
    const hold = psd.hold;
    if (hold) {
      psd.hold = null;
      await hold;
    }
    // The real codec asks here, after its own yield and before it reads a byte.
    if (options.isWanted && !options.isWanted()) throw new Error('The PSD load was superseded before it was decoded');
    psd.decodes += 1;
    const key = new TextDecoder().decode(buffer);
    const build = psd.documents.get(key);
    if (!build) throw new Error(`Unreadable PSD bytes: ${key}`);
    return build();
  }),
  savePsd: vi.fn(
    async (layers: LayersRecord) => new TextEncoder().encode(`replacement:${Object.keys(layers).length}`).buffer
  ),
}));

const SIZE = { width: 40, height: 30 };
const FRAME: DocumentFrame = { x: 0, y: 0, ...SIZE };
const A_BYTES = 'psd:A-two-layers';

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function imageLayer(id: string, order: number): Layer {
  const raster = { width: SIZE.width, height: SIZE.height, close: vi.fn() } as unknown as ImageBitmap;
  return {
    id,
    name: id,
    isBedrock: order === 0,
    tmpCanvas: null,
    bitmap: raster,
    source: { kind: 'image', bitmap: raster, name: id, isBedrock: order === 0, size: SIZE } as ImageLayerSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, ...SIZE },
    presentationBounds: null,
    operations: [],
  };
}

function psdDocument(ids: string[]): PsdDocument {
  return {
    size: { ...SIZE },
    warnings: [],
    layers: Object.fromEntries(ids.map((id, order) => [id, imageLayer(id, order)])) as LayersRecord,
  };
}

const A_METADATA: AutosaveMetadata = {
  fileName: 'a.psd',
  documentId: 'crashed-a.psd',
  documentRevision: 3,
  branchRevision: 0,
  historyIndex: 2,
  toolName: 'draw',
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: { ...SIZE },
  documentFrame: FRAME,
  savedAt: 1_000,
};

interface Harness {
  store: StoreData;
  autoSave: AutoSaveContextType;
  app: UseAppType;
}

function mountApp(): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    const [store] = useStore();
    harness.store = store;
    harness.autoSave = useAutoSave();
    harness.app = useApp();
    return null;
  };
  render(
    createElement(
      StoreProvider,
      null,
      createElement(
        UnsavedChangesProvider,
        null,
        createElement(CurrentToolProvider, null, createElement(AutoSaveProvider, null, createElement(Probe)))
      )
    )
  );
  return harness;
}

async function reload(): Promise<Harness> {
  cleanup();
  const harness = mountApp();
  await waitFor(() => expect(harness.autoSave.isCheckingAutosave).toBe(false));
  return harness;
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** A gate the test opens; the promise is what the held operation waits for. */
function gate() {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function openDocument(app: Harness, fileName: string, layerId: string) {
  await act(async () => {
    await app.app.setImageFromUpload({ fileName, document: psdDocument([layerId]) });
    await flush();
  });
  expect(app.store.fileName).toBe(fileName);
}

const storedText = () => (storage.slot ? new TextDecoder().decode(storage.slot.buffer) : null);

beforeEach(() => {
  storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
  storage.clears = 0;
  storage.hold = null;
  storage.reading = 0;
  psd.documents.clear();
  psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke']));
  psd.loads = 0;
  psd.decodes = 0;
  psd.hold = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Recover whose request was overtaken before the codec ran (PEWORK-95)', () => {
  it('control: an undisturbed Recover decodes the copy once and opens it', async () => {
    const app = await reload();

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });

    expect(psd.loads).toBe(1);
    expect(psd.decodes).toBe(1);
    expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']);
  });

  it('control: a copy that cannot be decoded is still reported as a failure to recover', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    storage.slot = { metadata: A_METADATA, buffer: bytes('psd:damaged') };
    const app = await reload();

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });

    expect(error).toHaveBeenCalledWith('AutoSave: Failed to recover document', expect.any(Error));
    expect(storedText()).toBe('psd:damaged');
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
  });

  it('decodes nothing for a copy whose request a newer replacement overtook while the slot was read', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = await reload();
    const held = gate();
    storage.hold = held.promise;
    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(storage.reading).toBe(1);

    await openDocument(app, 'b.psd', 'b-only');
    await act(async () => {
      held.open();
      await recovery;
      await flush();
    });

    expect(psd.loads).toBe(0);
    expect(app.store.fileName).toBe('b.psd');
    expect(Object.keys(app.store.layers)).toEqual(['b-only']);
    // The copy is the only durable one of the crashed session: it and its offer stay.
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(error).not.toHaveBeenCalled();
  });

  it('decodes nothing when the provider is torn down while the slot is read', async () => {
    const app = await reload();
    const held = gate();
    storage.hold = held.promise;
    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(storage.reading).toBe(1);

    cleanup();
    held.open();
    await recovery;
    await flush();

    expect(psd.loads).toBe(0);
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('abandons the decode quietly when it is overtaken while the codec is being fetched', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = await reload();
    const held = gate();
    psd.hold = held.promise;
    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(psd.loads).toBe(1);
    expect(psd.decodes).toBe(0);

    await openDocument(app, 'b.psd', 'b-only');
    await act(async () => {
      held.open();
      await recovery;
      await flush();
    });

    // The codec's question was asked after the overtaking replacement and answered no: nothing was read.
    expect(psd.decodes).toBe(0);
    expect(app.store.fileName).toBe('b.psd');
    expect(Object.keys(app.store.layers)).toEqual(['b-only']);
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    // Overtaken is an answer, not a failure to recover.
    expect(error).not.toHaveBeenCalled();
  });
});
