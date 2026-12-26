import { documentRequestCount } from '../../hooks/document-requests.ts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave, type AutoSaveContextType } from '../AutoSaveContext.tsx';
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
import { loadAutosave, type AutosaveMetadata, type AutosaveRecord } from '../autosave-storage.ts';
import type { PsdDocument } from '../psd-utils.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import type { DocumentFrame } from '../document-frame.ts';

// PEWORK-66: the recovery copy must survive Recover until something durable replaces it. These
// cases mount the real StoreProvider and the real `useApp` import boundary; only the IndexedDB slot,
// the PSD codec and the canvas renderer are replaced, because jsdom has neither IndexedDB nor canvas.

const storage = vi.hoisted(() => ({
  slot: null as { metadata: unknown; buffer: ArrayBuffer } | null,
  clears: 0,
}));

const psd = vi.hoisted(() => ({
  documents: new Map<string, () => unknown>(),
  gate: null as Promise<void> | null,
  saves: 0,
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: vi.fn(async () =>
    storage.slot ? { metadata: storage.slot.metadata, buffer: storage.slot.buffer.slice(0) } : null
  ),
  saveAutosave: vi.fn(async (record: { metadata: unknown; buffer: ArrayBuffer }) => {
    storage.slot = { metadata: record.metadata, buffer: record.buffer.slice(0) };
  }),
  clearAutosave: vi.fn(async () => {
    storage.clears += 1;
    storage.slot = null;
  }),
  // PEWORK-1067: a replaced document's copy is retired by compare-delete; a delete it commits counts as a clear.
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
  loadPsd: vi.fn(async (buffer: ArrayBuffer) => {
    if (psd.gate) await psd.gate;
    const key = new TextDecoder().decode(buffer);
    const build = psd.documents.get(key);
    if (!build) throw new Error(`Unreadable PSD bytes: ${key}`);
    return build();
  }),
  savePsd: vi.fn(async (layers: LayersRecord) => {
    psd.saves += 1;
    return bytes(`replacement:${Object.keys(layers).length}:${psd.saves}`);
  }),
}));

const SIZE = { width: 40, height: 30 };
const FRAME: DocumentFrame = { x: 0, y: 0, ...SIZE };
const A_BYTES = 'psd:A-two-layers';
const B_BYTES = 'psd:B-one-layer';

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function decode(buffer: ArrayBuffer | undefined): string {
  return buffer ? new TextDecoder().decode(buffer) : '';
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

function psdDocument(ids: string[], warnings: string[] = []): PsdDocument {
  return {
    size: { ...SIZE },
    warnings,
    layers: Object.fromEntries(ids.map((id, order) => [id, imageLayer(id, order)])) as LayersRecord,
  };
}

function metadata(fileName: string, savedAt: number): AutosaveMetadata {
  return {
    fileName,
    documentId: `crashed-${fileName}`,
    documentRevision: 3,
    branchRevision: 0,
    historyIndex: 2,
    toolName: 'draw',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { ...SIZE },
    documentFrame: FRAME,
    savedAt,
  };
}

const A_METADATA = metadata('a.psd', 1_000);
const B_METADATA = metadata('b.psd', 2_000);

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
  const tree = (children: ReactNode) =>
    createElement(
      StoreProvider,
      null,
      createElement(
        UnsavedChangesProvider,
        null,
        createElement(CurrentToolProvider, null, createElement(AutoSaveProvider, null, children))
      )
    );
  render(tree(createElement(Probe)));
  return harness;
}

/** A browser reload: the React tree is gone, only the IndexedDB slot survives. */
async function reload(): Promise<Harness> {
  cleanup();
  const harness = mountApp();
  await waitFor(() => expect(harness.autoSave.isCheckingAutosave).toBe(false));
  return harness;
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function storedText() {
  return storage.slot ? decode(storage.slot.buffer) : null;
}

function storedMetadata() {
  return (storage.slot?.metadata ?? null) as AutosaveMetadata | null;
}

beforeEach(() => {
  storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
  storage.clears = 0;
  psd.documents.clear();
  psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke']));
  psd.documents.set(B_BYTES, () => psdDocument(['b-only']));
  psd.gate = null;
  psd.saves = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AutoSaveProvider recovery retention (real StoreProvider)', () => {
  it('offers the same two-layer document again after Recover and an immediate second reload', async () => {
    let app = await reload();
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);

    const requests = documentRequestCount();
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });
    expect(documentRequestCount()).toBe(requests + 1); // a recovery is a request (PEWORK-628)
    expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']);
    // The recovered document is still unsaved work, not a clean open.
    expect(app.store.hasUnsavedChanges).toBe(true);
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);

    // Second reload before any replacement autosave could commit.
    app = await reload();
    expect(storedText()).toBe(A_BYTES);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });
    expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']);
    expect(app.store.hasUnsavedChanges).toBe(true);
  });

  // Add Photo compares this count when it publishes, which can be while the recovery still waits for an answer.
  it('counts a recovery the moment it is asked for, before any prompt is answered', async () => {
    const app = await reload();
    const requests = documentRequestCount();
    let recovering = Promise.resolve();

    act(() => {
      recovering = app.autoSave.recoverFromAutosave();
    });

    expect(documentRequestCount()).toBe(requests + 1);
    await act(async () => {
      await recovering;
    });
  });

  it('keeps the prompt and the stored bytes when the PSD warning is declined', async () => {
    psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke'], ['Masks are unsupported']));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const app = await reload();

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(app.store.hasImage).toBe(false);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(screen.getByTestId('autosave-recovery-banner')).toBeInTheDocument();
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);

    // Accepting the warning on a second attempt still recovers.
    confirm.mockReturnValue(true);
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });
    expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']);
    expect(storedText()).toBe(A_BYTES);
  });

  it('never deletes on Escape, and an explicit Dismiss deletes exactly the offered copy', async () => {
    const app = await reload();
    const dialog = screen.getByTestId('autosave-recovery-banner');

    await act(async () => {
      fireEvent.keyDown(dialog, { key: 'Escape' });
      fireEvent.keyDown(document.body, { key: 'Escape' });
      await flush();
    });
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);

    await act(async () => {
      fireEvent.click(screen.getByTestId('autosave-recovery-dismiss-button'));
      await flush();
    });
    await waitFor(() => expect(app.autoSave.autosaveMetadata).toBeNull());
    expect(storage.slot).toBeNull();
    expect(storage.clears).toBe(1);
  });

  it('does not let a Dismiss of stale copy A delete a newer copy B', async () => {
    const app = await reload();
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);

    // A newer copy replaces the slot after A was offered.
    storage.slot = { metadata: B_METADATA, buffer: bytes(B_BYTES) };

    await act(async () => {
      await app.autoSave.dismissAutosave();
    });

    expect(storedText()).toBe(B_BYTES);
    expect(storedMetadata()).toEqual(B_METADATA);
    expect(storage.clears).toBe(0);
    // The newer copy is still offered rather than silently hidden.
    expect(app.autoSave.autosaveMetadata).toEqual(B_METADATA);
  });

  it('does not let a paused stale recovery of A replace an ordinary open of B or clear its copy', async () => {
    let releaseA: () => void = () => {};
    psd.gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const app = await reload();

    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = app.autoSave.recoverFromAutosave();
      await flush();
    });

    // While A is still being decoded, the user opens B through the ordinary path; B wins.
    psd.gate = null;
    await act(async () => {
      await app.app.setImageFromUpload({ fileName: 'b.psd', document: psdDocument(['b-only']) });
    });
    expect(Object.keys(app.store.layers)).toEqual(['b-only']);
    const winningDocumentId = app.store.documentId;

    await act(async () => {
      releaseA();
      await recovery;
    });

    expect(Object.keys(app.store.layers)).toEqual(['b-only']);
    expect(app.store.documentId).toBe(winningDocumentId);
    expect(app.store.fileName).toBe('b.psd');
    // The pending copy was never consumed, so it is still on disk and still offered.
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
  });

  it('control: a committed replacement autosave of the recovered document is what the next reload offers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let app = await reload();
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });
    const recoveredDocumentId = app.store.documentId;

    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await flush();
    });
    await waitFor(() => expect(storedText()).toMatch(/^replacement:2:/));
    expect(storedMetadata()?.documentId).toBe(recoveredDocumentId);
    expect(storage.clears).toBe(0);

    app = await reload();
    expect(app.autoSave.autosaveMetadata?.documentId).toBe(recoveredDocumentId);
  });

  it('control: an ordinary PSD open is still a clean document', async () => {
    storage.slot = null;
    const app = await reload();
    await act(async () => {
      await app.app.setImageFromUpload({ fileName: 'b.psd', document: psdDocument(['b-only']) });
    });
    expect(app.store.hasImage).toBe(true);
    expect(app.store.hasUnsavedChanges).toBe(false);
    expect(Object.keys(app.store.layers)).toEqual(['b-only']);
  });
});

// PEWORK-1569: a startup read that never settles must not keep the editor behind the loader, and must not
// be taken to mean the slot is empty.
describe('AutoSaveProvider startup read that does not settle', () => {
  const STARTUP_CHECK_WAIT_MS = 10_000;

  function heldStartupRead() {
    let resolve!: (record: AutosaveRecord | null) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<AutosaveRecord | null>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    vi.mocked(loadAutosave).mockClear();
    vi.mocked(loadAutosave).mockImplementationOnce(() => promise);
    return { resolve, reject };
  }

  const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  async function mountPastTheWait(): Promise<Harness> {
    const harness = mountApp();
    await wait(STARTUP_CHECK_WAIT_MS - 1);
    expect(harness.autoSave.isCheckingAutosave).toBe(true);
    await wait(1);
    expect(harness.autoSave.isCheckingAutosave).toBe(false);
    return harness;
  }

  async function paintSomething(harness: Harness) {
    await act(async () => {
      await harness.app.setImageFromUpload(
        { fileName: 'work.psd', document: psdDocument(['one']) },
        {
          hasUnsavedChanges: true,
        }
      );
    });
    await wait(60_000);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
    storage.clears = 0;
    psd.saves = 0;
  });

  it('ends the visible check, writes nothing, and offers the stored copy when the read answers', async () => {
    const read = heldStartupRead();
    const harness = await mountPastTheWait();

    await paintSomething(harness);
    expect(psd.saves).toBe(0);
    expect(decode(storage.slot?.buffer)).toBe(A_BYTES);
    expect(loadAutosave).toHaveBeenCalledTimes(1);

    await act(async () => read.resolve({ metadata: A_METADATA, buffer: bytes(A_BYTES) }));
    await wait(60_000);
    expect(harness.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(decode(storage.slot?.buffer)).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('saves the work already made once a late read finds the slot empty', async () => {
    storage.slot = null;
    const read = heldStartupRead();
    const harness = await mountPastTheWait();

    await paintSomething(harness);
    expect(psd.saves).toBe(0);

    await act(async () => read.resolve(null));
    await wait(60_000);
    expect(storedText()).toBe('replacement:1:1');
  });

  it('retries a late failure and still finds the copy', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = heldStartupRead();
    const harness = await mountPastTheWait();

    await act(async () => read.reject(new Error('blocked for too long')));
    await wait(30_000);
    expect(loadAutosave).toHaveBeenCalledTimes(2);
    expect(harness.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
