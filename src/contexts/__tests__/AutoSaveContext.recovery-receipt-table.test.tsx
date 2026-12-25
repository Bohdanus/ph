import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, Fragment, type ReactNode } from 'react';

import { StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../WorkspaceContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave, type AutoSaveContextType } from '../AutoSaveContext.tsx';
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import type { PsdDocument } from '../psd-utils.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

// A table of what happens to a recovered copy for each way the import's result and a later document can interleave.
// The StoreProvider, the workspace and the `useApp` import are real; the IndexedDB slot, the PSD codec and the canvas
// renderer are replaced. The expected answer is the one rule written here, not read from the provider:
//   a recovered copy is retired exactly once, and only when the document the import published was shown and then
//   replaced; it is kept, offered again and protected when that document was never shown or is only parked; and
//   whatever happens, the slot is never cleared by a document that did not open it.

const storage = vi.hoisted(() => ({
  slot: null as { metadata: unknown; buffer: ArrayBuffer } | null,
  clears: 0,
}));

const psd = vi.hoisted(() => ({
  documents: new Map<string, () => unknown>(),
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

const imports = vi.hoisted(() => ({
  afterPublication: null as (() => Promise<void>) | null,
  /** Every receipt the import gave, with the id of the live document at the moment it was given. */
  receipts: [] as { documentId: string; liveDocumentId: string | null; importSettled: boolean }[],
  live: null as (() => string) | null,
  /** Rewrites the id the receipt carries, to stand for a receipt that names no document. */
  rewriteId: null as ((id: string) => string) | null,
  /** Calls the receipt handler a second time with the same receipt. */
  repeat: false,
  /** Makes the receipt handler throw after it has recorded the receipt. */
  throwInHandler: false,
}));

vi.mock('../../hooks/useApp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useApp.ts')>();
  return {
    ...actual,
    useApp: () => {
      const app = actual.useApp();
      return {
        ...app,
        setImageFromUpload: async (...args: Parameters<UseAppType['setImageFromUpload']>) => {
          const [source, options] = args;
          let settled = false;
          const wrapped = options
            ? {
                ...options,
                onPublished: (receipt: { documentId: string }) => {
                  imports.receipts.push({
                    documentId: receipt.documentId,
                    liveDocumentId: imports.live ? imports.live() : null,
                    importSettled: settled,
                  });
                  const given = imports.rewriteId ? { documentId: imports.rewriteId(receipt.documentId) } : receipt;
                  options.onPublished?.(given);
                  if (imports.repeat) options.onPublished?.(given);
                  if (imports.throwInHandler) throw new Error('the receipt handler failed');
                },
              }
            : options;
          const opened = await app.setImageFromUpload(source, wrapped);
          settled = true;
          const hold = imports.afterPublication;
          imports.afterPublication = null;
          if (opened && hold) await hold();
          return opened;
        },
      };
    },
  };
});

vi.mock('../psd-utils.ts', () => ({
  loadPsd: vi.fn(async (buffer: ArrayBuffer) => {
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

interface Harness {
  store: StoreData;
  autoSave: AutoSaveContextType;
  app: UseAppType;
  /** The id of the document the store holds right now, not the one last rendered. */
  live: () => string;
  /** Null when the app is mounted without a workspace. */
  workspace: EditorWorkspace | null;
}

function mountApp(withWorkspace = false): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    const [store] = useStore();
    harness.store = store;
    harness.live = () => store.getCurrentState().documentId;
    harness.autoSave = useAutoSave();
    harness.app = useApp();
    return null;
  };
  harness.workspace = null;
  const WorkspaceProbe = () => {
    harness.workspace = useEditorWorkspace();
    return null;
  };
  const tree = (children: ReactNode) => {
    const providers = createElement(
      UnsavedChangesProvider,
      null,
      createElement(CurrentToolProvider, null, createElement(AutoSaveProvider, null, children))
    );
    return createElement(
      StoreProvider,
      null,
      withWorkspace
        ? createElement(
            WorkspaceProvider,
            null,
            createElement(Fragment, null, createElement(WorkspaceProbe), providers)
          )
        : providers
    );
  };
  render(tree(createElement(Probe)));
  return harness;
}

/** A browser reload: the React tree is gone, only the IndexedDB slot survives. */
async function reload(withWorkspace = false): Promise<Harness> {
  cleanup();
  const harness = mountApp(withWorkspace);
  await waitFor(() => expect(harness.autoSave.isCheckingAutosave).toBe(false));
  return harness;
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function storedText() {
  return storage.slot ? decode(storage.slot.buffer) : null;
}

beforeEach(() => {
  storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
  storage.clears = 0;
  psd.documents.clear();
  psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke']));
  imports.afterPublication = null;
  imports.receipts.length = 0;
  imports.live = null;
  imports.rewriteId = null;
  imports.repeat = false;
  imports.throwInHandler = false;
  psd.saves = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Starts Recover and stops it after A1 is published and rendered, before the provider learns the result. */
async function recoverUpToPublication(app: Harness) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  imports.afterPublication = () => gate;
  let recovery: Promise<void> = Promise.resolve();
  await act(async () => {
    recovery = app.autoSave.recoverFromAutosave();
    await flush();
  });
  await waitFor(() => expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']));
  return {
    documentId: app.store.documentId,
    finish: () =>
      act(async () => {
        release();
        await recovery;
        await flush();
      }),
  };
}

async function open(app: Harness, fileName: string, layerId: string) {
  await act(async () => {
    await app.app.setImageFromUpload({ fileName, document: psdDocument([layerId]) });
    await flush();
  });
  expect(app.store.fileName).toBe(fileName);
}

/** Makes photo B live beside A1, which is parked and stays open. */
async function addPhotoB(app: Harness, dirty: boolean) {
  const layers = psdDocument(['b-only']).layers;
  const payload: Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] = {
    documentId: 'photo-b',
    history: [
      {
        id: 'open-b',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'b-only',
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: 'b-only',
      fileName: 'b.psd',
      hasImage: true,
      hasUnsavedChanges: dirty,
    },
  };
  await act(async () => {
    expect(app.workspace!.addPhoto({ label: 'b.psd', payload })).toMatchObject({ ok: true });
    await flush();
  });
  expect(app.store.documentId).toBe('photo-b');
}

function track(app: Harness) {
  imports.live = app.live;
}

describe('the receipt of a recovered import', () => {
  it('names the document that was live when it was given, once, before the import settles', async () => {
    const app = await reload();
    track(app);
    const a1 = await recoverUpToPublication(app);
    expect(imports.receipts).toEqual([
      { documentId: a1.documentId, liveDocumentId: a1.documentId, importSettled: false },
    ]);
    await a1.finish();
    expect(imports.receipts).toHaveLength(1);
    expect(app.autoSave.autosaveMetadata).toBeNull();
  });

  it('does not fail the import when the handler throws: the document stays open and is bound as usual', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    imports.throwInHandler = true;
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await a1.finish();
    expect(log).toHaveBeenCalledWith(
      'A document import receipt handler failed; the document stays open',
      expect.any(Error)
    );
    // The import itself did not fail, so nothing blames the document's rasters for it.
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('rasters were not adopted'), expect.anything());
    expect(log).not.toHaveBeenCalledWith('AutoSave: Failed to recover document', expect.anything());
    expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']);
    expect(app.autoSave.autosaveMetadata).toBeNull();
  });

  it('is harmless when the same receipt is given twice', async () => {
    imports.repeat = true;
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await a1.finish();
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);
    await open(app, 'b.psd', 'b-only');
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);
  });

  it('runs one import for two Recover calls made while the first is pending', async () => {
    const app = await reload();
    track(app);
    let release: () => void = () => {};
    imports.afterPublication = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    await act(async () => {
      first = app.autoSave.recoverFromAutosave();
      await flush();
      second = app.autoSave.recoverFromAutosave();
      await flush();
    });
    await waitFor(() => expect(Object.keys(app.store.layers).sort()).toEqual(['a-background', 'a-stroke']));
    await act(async () => {
      release();
      await Promise.all([first, second]);
      await flush();
    });
    expect(imports.receipts).toHaveLength(1);
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });
});

describe('what the recovery leaves running', () => {
  it('writes the recovered document over copy A once it has finished and its copy is its own', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await a1.finish();
    expect(storedText()).toBe(A_BYTES);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(storedText()).toMatch(/^replacement:2:/);
    expect(app.autoSave.autosaveMetadata).toBeNull();
  });

  it('does not write over copy A while a second photo made active keeps it offered', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await reload(true);
    const a1 = await recoverUpToPublication(app);
    await addPhotoB(app, true);
    await a1.finish();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(storedText()).toBe(A_BYTES);
    expect(psd.saves).toBe(0);
  });

  it('lets a Recover that published nothing be run again, and the second one publish', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke'], ['unsupported']));
    const app = await reload();
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(app.store.hasImage).toBe(false);
    expect(imports.receipts).toEqual([]);

    confirm.mockReturnValue(true);
    track(app);
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(imports.receipts).toHaveLength(1);
    expect(Object.keys(app.store.layers)).toContain('a-stroke');
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);
  });
});

describe('who owns the recovered copy', () => {
  it('retires exactly copy A when a workspace is mounted and A1 is replaced by an Open before the result arrives', async () => {
    const app = await reload(true);
    const a1 = await recoverUpToPublication(app);
    await open(app, 'b.psd', 'b-only');
    expect(app.store.documentId).not.toBe(a1.documentId);
    await a1.finish();

    expect(app.store.fileName).toBe('b.psd');
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);
    expect(app.autoSave.autosaveMetadata).toBeNull();
  });

  it('retires copy A once when A1 is replaced twice before the result arrives, and never again', async () => {
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await open(app, 'b.psd', 'b-only');
    await open(app, 'c.psd', 'c-only');
    await a1.finish();
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);

    // A record with copy A's identity put back is not retired by C's replacement: C never opened it.
    storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
    storage.clears = 0;
    await open(app, 'd.psd', 'd-only');
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('keeps copy A and says so when its retirement fails, without leaving the recovery stuck', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const storageModule = await import('../autosave-storage.ts');
    vi.mocked(storageModule.clearAutosaveIfCurrent).mockRejectedValueOnce(new Error('storage is busy'));
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await open(app, 'b.psd', 'b-only');
    await a1.finish();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Failed to retire'), expect.any(Error));
    expect(storedText()).toBe(A_BYTES);
    // The recovery is over: a later replacement is not blocked by it.
    await open(app, 'c.psd', 'c-only');
    expect(app.store.fileName).toBe('c.psd');
  });

  it('keeps the slot untouched when the provider is unmounted before the result arrives', async () => {
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    cleanup();
    await a1.finish();
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('keeps the copy offered, the slot intact and Recover available when the receipt names no document', async () => {
    imports.rewriteId = () => 'a-document-nobody-has';
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await a1.finish();
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);

    // The opened document did not become the owner of the copy: replacing it clears nothing.
    await open(app, 'b.psd', 'b-only');
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });
});
