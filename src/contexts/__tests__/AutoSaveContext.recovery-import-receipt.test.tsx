import { act, cleanup, render, waitFor, fireEvent, screen } from '@testing-library/react';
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
import { loadAutosave } from '../autosave-storage.ts';

// PEWORK-1425: a recovered copy belongs to the exact document its import opened, not to whichever document is live
// when Recover resumes. The StoreProvider and the `useApp` import are real; the IndexedDB slot, the PSD codec and
// the canvas renderer are replaced as in the recovery-retention suite. The import's result is held behind a gate
// after its real publication. In the app only a few microtasks separate the two, so no user event is known to land
// there: the gate is a controlled schedule, not a reproduction of a reported loss.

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

const imports = vi.hoisted(() => ({ afterPublication: null as (() => Promise<void>) | null }));

vi.mock('../../hooks/useApp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useApp.ts')>();
  return {
    ...actual,
    useApp: () => {
      const app = actual.useApp();
      return {
        ...app,
        setImageFromUpload: async (...args: Parameters<UseAppType['setImageFromUpload']>) => {
          const opened = await app.setImageFromUpload(...args);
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
  /** Null when the app is mounted without a workspace. */
  workspace: EditorWorkspace | null;
}

function mountApp(withWorkspace = false): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    const [store] = useStore();
    harness.store = store;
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

const NOT_SAVED_WARNING = 'Your current work is not saved automatically until you choose.';

describe('AutoSaveProvider recovery import receipt (PEWORK-1425)', () => {
  it('retires exactly copy A when its document is replaced before the import result arrives', async () => {
    const app = await reload();
    const a1 = await recoverUpToPublication(app);

    await open(app, 'b.psd', 'b-only');
    expect(app.store.documentId).not.toBe(a1.documentId);
    await a1.finish();

    expect(app.store.fileName).toBe('b.psd');
    expect(app.store.hasUnsavedChanges).toBe(false);
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);
    expect(app.autoSave.autosaveMetadata).toBeNull();
  });

  it('never makes the document opened after A1 the owner of copy A', async () => {
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await open(app, 'b.psd', 'b-only');
    await a1.finish();

    // A record with A's identity is in the slot while B is live. B did not open it, so replacing B must keep it.
    storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
    storage.clears = 0;
    await open(app, 'c.psd', 'c-only');

    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('keeps copy A and its offer when A1 was replaced before it was ever shown', async () => {
    const app = await reload();
    // B replaces A1 in the same batch: no commit of the provider ever saw A1.
    imports.afterPublication = async () => {
      app.app.setBlankImage({ size: { ...SIZE }, name: 'b', backgroundColor: '#ffffff' } as never);
    };
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });

    expect(Object.keys(app.store.layers)).not.toContain('a-stroke');
    expect(app.store.hasUnsavedChanges).toBe(true);
    expect(storedText()).toBe(A_BYTES);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
  });

  it('never warns that work is unsaved while a successful recovery is being settled', async () => {
    // The copy is found only after unsaved work exists, so its offer stands over that work, with the warning.
    let found = () => {};
    const gate = new Promise<void>((resolve) => {
      found = resolve;
    });
    vi.mocked(loadAutosave).mockImplementationOnce(async () => {
      await gate;
      return { metadata: A_METADATA, buffer: bytes(A_BYTES) };
    });
    const app = mountApp();
    await act(async () => {
      await app.app.setImageFromUpload(
        { fileName: 'new.psd', document: psdDocument(['new-only']) },
        { hasUnsavedChanges: true }
      );
      found();
      await flush();
    });
    await waitFor(() => expect(document.body.textContent).toContain(NOT_SAVED_WARNING));

    // Every node put on the page, not the page as it is when the observer runs: a warning that flashes is gone by then.
    const added: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) added.push(...record.addedNodes);
    });
    let release = () => {};
    imports.afterPublication = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = app.autoSave.recoverFromAutosave();
      await flush();
    });
    fireEvent.click(await screen.findByRole('button', { name: /replace|discard|continue|open/i }));
    await waitFor(() => expect(Object.keys(app.store.layers)).toContain('a-stroke'));
    observer.observe(document.body, { childList: true, subtree: true });

    await act(async () => {
      release();
      await recovery;
      await flush();
    });
    added.push(...observer.takeRecords().flatMap((record) => [...record.addedNodes]));
    observer.disconnect();

    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(added.some((node) => node.textContent?.includes(NOT_SAVED_WARNING))).toBe(false);
  });

  it('control: the document that opened copy A retires it when it is replaced later', async () => {
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await a1.finish();
    expect(app.store.documentId).toBe(a1.documentId);
    expect(app.store.hasUnsavedChanges).toBe(true);
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);

    await open(app, 'b.psd', 'b-only');
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);
  });

  it('control: an import that fails after publication still binds copy A to the document it opened', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = await reload();
    imports.afterPublication = async () => {
      throw new Error('failed after publication');
    };
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(log).toHaveBeenCalledWith('AutoSave: Failed to recover document', expect.any(Error));
    expect(Object.keys(app.store.layers)).toContain('a-stroke');
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);

    await open(app, 'b.psd', 'b-only');
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);
  });

  it('control: an import that published nothing leaves copy A, its offer and its ownership alone', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke'], ['unsupported']));
    const app = await reload();
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
      await flush();
    });
    expect(app.store.hasImage).toBe(false);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('autosaves the document that replaced A1 before the import result arrived', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await reload();
    const a1 = await recoverUpToPublication(app);
    await act(async () => {
      app.app.setBlankImage({ size: { ...SIZE }, name: 'b', backgroundColor: '#ffffff' } as never);
      await flush();
    });
    await a1.finish();
    expect(storedText()).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(storedText()).toMatch(/^replacement:1/);
  });
});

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

describe('a second photo made active before the import result arrives (PEWORK-1425)', () => {
  it.each([
    ['clean', false],
    ['dirty', true],
  ])('a %s photo B is not bound to copy A, which stays stored, on offer and protected', async (_name, dirty) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await reload(true);
    const a1 = await recoverUpToPublication(app);
    await addPhotoB(app, dirty);
    expect(storedText()).toBe(A_BYTES);
    await a1.finish();

    expect(app.store.documentId).toBe('photo-b');
    expect(app.store.hasUnsavedChanges).toBe(dirty);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    // Copy A is held again, so unsaved work in B is not being saved and the offer says so.
    expect(document.body.textContent?.includes(NOT_SAVED_WARNING)).toBe(dirty);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(storedText()).toBe(A_BYTES);

    // B is replaced: had it been made the owner, copy A would go with it.
    await open(app, 'c.psd', 'c-only');
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('binds copy A to A1 when A1 is live again by the time the result arrives', async () => {
    const app = await reload(true);
    const a1 = await recoverUpToPublication(app);
    await addPhotoB(app, false);
    const { sessions } = app.workspace!.workspace.getSnapshot();
    const a1Session = sessions.find(({ data }) => data.documentId === a1.documentId)!;
    await act(async () => {
      await app.workspace!.workspace.switchTo(a1Session.id);
      await flush();
    });
    expect(app.store.documentId).toBe(a1.documentId);
    await a1.finish();

    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);
    await open(app, 'c.psd', 'c-only');
    expect(storedText()).toBeNull();
    expect(storage.clears).toBe(1);
  });
});
