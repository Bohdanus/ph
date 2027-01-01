/**
 * PEWORK-1075: the Save dialog's freshness guard and current-presentation rebind (and the
 * stale-acknowledgement protection of acceptance (5), PEWORK-1429), through the REAL
 * `App` composition (`EditorApp` mounts `FileProvider` OUTSIDE `StoreProvider`; see `save-dialog-live-store.tsx`).
 *
 * REAL: `App`, every provider in the order `EditorApp` mounts them, `DesktopHeader`'s File > Save, `commitDirtyTool`,
 * the real `SaveDialog`, the real store, `useApp().handleImageSave` (the acknowledgement) and the real export path in
 * `useFile.tsx`. The document is the app's own development startup document (`E2EDefaultDocument`, 800x600 blank).
 * WRAPPED (call-through spies, behaviour unchanged): `useStore`, `useOptionalStore`, `useLayers` and `useHistory` (so
 * the test can reach the live store and make real edits and undos), `renderExportCanvas`, `composeDurableDocument`,
 * `replayDurableAtCursor`. The multi-photo switch in (5) uses the real `createStoreWorkspace` binding over the live
 * store, because no UI constructs one yet (store-workspace.ts).
 * MOCKED: the encoders' sinks only (`saveImageToDisk`, `downloadBlob`, and `savePsd` records its input and runs the
 * encoder's own pre-rasterize freshness callback), `createImageBitmap` (jsdom has none; a hand-resolved stand-in so a
 * presentation promotion can land while the dialog is open) and the AVIF pre-warm.
 * NOT HERE: real pixels. jsdom has no raster; PNG pixels and the PSD layer/pixel round-trip are checked in a real
 * browser (see the PEWORK-1075 report).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App.tsx';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../testing/e2e-startup.ts';
import type { Action, StoreData } from '../contexts/StoreContext.tsx';
import type { LayersRecord } from '../contexts/layer-types.ts';
import type { EditorWorkspace } from '../contexts/WorkspaceContext.tsx';
import { downloadBlob, saveImageToDisk } from '../contexts/image-load-save-utils.ts';
import { renderExportCanvas } from '../contexts/export-canvas.ts';
import { savePsd } from '../contexts/psd-utils.ts';
import { composeDurableDocument } from '../contexts/durable-compositor.ts';
import { replayDurableAtCursor } from '../contexts/durable-replay.ts';
import { OPEN_DOCUMENT_ACTION } from '../util/constants.ts';
import { pageView } from '../contexts/open-physical-scope.ts';

type LayersApi = { createBlankLayer: (params: object) => void };

const captured = vi.hoisted(() => ({
  store: null as unknown,
  dispatch: null as unknown,
  layers: null as unknown,
  history: null as unknown,
  optionalStoreResults: [] as unknown[],
  workspace: null as EditorWorkspace | null,
  /** When set, `handleImageSave` calls are parked here instead of running, to hold the acknowledgement. */
  heldAcknowledgements: null as null | Array<() => void>,
}));

vi.mock('../contexts/WorkspaceContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/WorkspaceContext.tsx')>();
  return {
    ...actual,
    useEditorWorkspace: () => {
      const owner = actual.useEditorWorkspace();
      captured.workspace = owner;
      return owner;
    },
  };
});
vi.mock('../hooks/useApp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useApp.ts')>();
  return {
    ...actual,
    useApp: () => {
      const value = actual.useApp();
      return {
        ...value,
        handleImageSave: (data: Parameters<typeof value.handleImageSave>[0]) => {
          if (captured.heldAcknowledgements) captured.heldAcknowledgements.push(() => value.handleImageSave(data));
          else value.handleImageSave(data);
        },
      };
    },
  };
});

vi.mock('../contexts/StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const value = actual.useStore();
      captured.store = value[0];
      captured.dispatch = value[1];
      return value;
    },
    useOptionalStore: () => {
      const value = actual.useOptionalStore();
      captured.optionalStoreResults.push(value);
      return value;
    },
  };
});
vi.mock('../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const value = actual.useLayers();
      captured.layers = value;
      return value;
    },
  };
});
vi.mock('../contexts/useHistory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/useHistory.ts')>();
  return {
    ...actual,
    useHistory: () => {
      const value = actual.useHistory();
      captured.history = value;
      return value;
    },
  };
});
vi.mock('../contexts/image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/image-load-save-utils.ts')>();
  return { ...actual, downloadBlob: vi.fn(), saveImageToDisk: vi.fn() };
});
vi.mock('../contexts/export-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/export-canvas.ts')>();
  return { ...actual, renderExportCanvas: vi.fn(actual.renderExportCanvas) };
});
vi.mock('../contexts/psd-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/psd-utils.ts')>();
  return { ...actual, savePsd: vi.fn() };
});
vi.mock('../contexts/durable-compositor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/durable-compositor.ts')>();
  return { ...actual, composeDurableDocument: vi.fn(actual.composeDurableDocument) };
});
vi.mock('../contexts/durable-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/durable-replay.ts')>();
  return { ...actual, replayDurableAtCursor: vi.fn(actual.replayDurableAtCursor) };
});
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const REOPEN_GUIDANCE = /changed while the Save dialog was open\. Close and reopen it before exporting/;

const live = () => (captured.store as StoreData & { getCurrentState: () => StoreData }).getCurrentState();
const dispatch = (action: Action) => act(() => (captured.dispatch as (action: Action) => void)(action));

/** Hand-resolved `createImageBitmap`: every presentation promotion waits until the test lets it land. */
type PendingBitmap = { resolve: () => void; bitmap: ImageBitmap & { close: ReturnType<typeof vi.fn> } };
let pendingBitmaps: PendingBitmap[] = [];

/** A raster encode the test finishes by hand. */
let rasterFinishers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('lightshopy_landing_viewed', 'true');
  sessionStorage.setItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY, '1');
  captured.optionalStoreResults.length = 0;
  pendingBitmaps = [];
  rasterFinishers = [];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(
      (source: { width?: number; height?: number }) =>
        new Promise<ImageBitmap>((resolve) => {
          const bitmap = {
            width: source.width ?? 1,
            height: source.height ?? 1,
            close: vi.fn(),
          } as unknown as PendingBitmap['bitmap'];
          pendingBitmaps.push({ bitmap, resolve: () => resolve(bitmap) });
        })
    )
  );
  vi.mocked(saveImageToDisk).mockImplementation(() => Promise.resolve());
  vi.mocked(savePsd).mockImplementation(async (_layers, _size, _frame, beforeRasterize) => {
    beforeRasterize?.();
    return new ArrayBuffer(8);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });

async function landPendingPresentations() {
  await act(async () => {
    for (const pending of pendingBitmaps.splice(0)) pending.resolve();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

/** Mounts the real app and waits for its startup document; lands its first presentation promotion. */
async function mountApp() {
  render(<App />);
  await waitFor(() => expect(live().hasImage).toBe(true));
  await landPendingPresentations();
}

/** File > Save, exactly as a user opens it from the desktop header. */
async function openSaveFromFileMenu() {
  fireEvent.click(screen.getByTestId('header-file-menu-button'));
  await act(async () => {
    fireEvent.click(screen.getByTestId('header-file-save-button'));
  });
  expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
}

function chooseFormat(format: string) {
  fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: format } });
}

async function pressSave() {
  await act(async () => {
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  });
  await flush();
}

/** A real accepted edit: a new layer through the real layer API, one history entry. */
function realEdit() {
  act(() => {
    (captured.layers as LayersApi).createBlankLayer({
      color: '#ff0000',
      opacity: 1,
      pos: { x: 0, y: 0, width: 5, height: 5 },
    });
  });
}

function documentSnapshot() {
  const state = live();
  return {
    documentId: state.documentId,
    documentRevision: state.documentRevision,
    branchRevision: state.branchRevision,
    historyIndex: state.historyIndex,
    historyIds: state.history.map((entry) => entry.id),
    layerIds: Object.keys(state.layers).sort(),
    hasUnsavedChanges: state.hasUnsavedChanges,
    fileName: state.fileName,
  };
}

function replacementPayload(documentId: string, hasUnsavedChanges: boolean) {
  const state = live();
  const layers = state.layers as LayersRecord;
  const bedrockId = Object.keys(layers)[0]!;
  return {
    documentId,
    history: [
      {
        id: `baseline-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: bedrockId,
        documentSource: { layers, size: state.totalSize, frame: state.documentFrame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: { ...state.totalSize },
      documentFrame: { ...state.documentFrame },
      hasImage: true,
      hasUnsavedChanges,
      fileName: `${documentId}.png`,
    },
  } as Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
}

describe('composition: the real app keeps the legacy export route and gains the live store', () => {
  it('FileProvider has no ancestor store in the real app, so durable export stays unreachable (PEWORK-269 unchanged)', async () => {
    await mountApp();
    // Every `useOptionalStore()` call in the real tree comes from FileProvider, above StoreProvider. A provider
    // reorder that put FileProvider under the store would make the durable route reachable: this fails first.
    expect(captured.optionalStoreResults.length).toBeGreaterThan(0);
    expect(captured.optionalStoreResults.every((value) => value === null)).toBe(true);
  });

  it('(1) same accepted revision, PNG: exports the live records, legacy route, document and history unchanged, acknowledged', async () => {
    await mountApp();
    const before = documentSnapshot();
    await openSaveFromFileMenu();
    await pressSave();

    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(renderExportCanvas).toHaveBeenCalledTimes(1);
    const [layers, size, frame] = vi.mocked(renderExportCanvas).mock.calls[0]!;
    expect(layers).toBe(live().layers);
    expect(size).toEqual({ width: 800, height: 600 });
    expect(frame).toEqual(live().documentFrame);
    expect(replayDurableAtCursor).not.toHaveBeenCalled();
    expect(composeDurableDocument).not.toHaveBeenCalled();
    expect(screen.queryByTestId('save-dialog')).toBeNull();
    const after = documentSnapshot();
    expect({ ...after, fileName: undefined, hasUnsavedChanges: undefined }).toEqual({
      ...before,
      fileName: undefined,
      hasUnsavedChanges: undefined,
    });
    expect(after.fileName).toMatch(/\(copy\)/);
    expect(after.hasUnsavedChanges).toBe(false);
  });

  it('(1) same accepted revision, PSD: the encoder receives the live records and downloads once, legacy route', async () => {
    await mountApp();
    const before = documentSnapshot();
    await openSaveFromFileMenu();
    chooseFormat('psd');
    await pressSave();

    expect(savePsd).toHaveBeenCalledTimes(1);
    expect(vi.mocked(savePsd).mock.calls[0]![0]).toBe(live().layers);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(composeDurableDocument).not.toHaveBeenCalled();
    expect(documentSnapshot().historyIds).toEqual(before.historyIds);
    expect(documentSnapshot().historyIndex).toBe(before.historyIndex);
  });
});

describe('(2) the document changes while the dialog is open: refused before encoding, nothing lost', () => {
  async function expectRefusedAndPreserved(change: () => Promise<void> | void, mount = true) {
    if (mount) await mountApp();
    await openSaveFromFileMenu();
    fireEvent.change(screen.getByTestId('save-dialog-filename-input'), { target: { value: 'my export' } });
    chooseFormat('image/jpeg');
    await change();
    const changed = documentSnapshot();
    await pressSave();

    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REOPEN_GUIDANCE);
    // The dialog stays open with the user's options.
    expect((screen.getByTestId('save-dialog-filename-input') as HTMLInputElement).value).toBe('my export');
    expect((screen.getByTestId('save-dialog-format-select') as HTMLSelectElement).value).toBe('image/jpeg');
    // The current document, its dirty state and its history are exactly what the change left.
    expect(documentSnapshot()).toEqual(changed);
  }

  it('a same-document accepted edit (a new history entry)', async () => {
    await expectRefusedAndPreserved(() => {
      realEdit();
      expect(live().history.length).toBe(2);
      expect(live().hasUnsavedChanges).toBe(true);
    });
  });

  it('a replacement document with matching dimensions', async () => {
    await expectRefusedAndPreserved(() => {
      const size = { ...live().totalSize };
      dispatch({ type: 'REPLACE_DOCUMENT', payload: replacementPayload('replacement-doc', true) });
      expect(live().documentId).toBe('replacement-doc');
      expect(live().totalSize).toEqual(size);
    });
  });

  it('an undo of an accepted edit (same document, only the history cursor moves)', async () => {
    await mountApp();
    realEdit();
    await landPendingPresentations();
    await expectRefusedAndPreserved(async () => {
      await act(async () => {
        await (captured.history as { undo: () => unknown }).undo();
      });
      expect(live().historyIndex).toBe(0);
    }, false);
  });
});

describe('(3) only the disposable presentation cache changes: export the current backing', () => {
  it('a promotion that lands while the dialog is open is what gets exported, not the staged cache', async () => {
    await mountApp();
    // A real dirty presentation: a new layer publishes a tmpCanvas and requests its promotion, which waits.
    realEdit();
    const stagedId = Object.keys(live().layers).find((id) => live().layers[id]!.tmpCanvas)!;
    expect(stagedId).toBeDefined();
    const stagedCanvas = live().layers[stagedId]!.tmpCanvas;
    await openSaveFromFileMenu();
    const before = documentSnapshot();
    await landPendingPresentations();
    const promoted = live().layers[stagedId]!;
    expect(promoted.tmpCanvas).toBeNull();
    expect(promoted.bitmap).not.toBe(stagedCanvas);
    expect(documentSnapshot()).toEqual(before); // logical state, history and geometry unchanged
    await pressSave();

    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    const exported = vi.mocked(renderExportCanvas).mock.calls[0]![0];
    expect(exported[stagedId]).toBe(promoted);
    expect(exported[stagedId]!.tmpCanvas).toBeNull();
  });
});

describe('(4) cancel/reopen and a tool-driven Save keep their normal semantics', () => {
  it('cancel settles nothing and changes nothing; the reopened dialog saves and acknowledges', async () => {
    await mountApp();
    const before = documentSnapshot();
    await openSaveFromFileMenu();
    fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
    await flush();
    expect(screen.queryByTestId('save-dialog')).toBeNull();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    expect(documentSnapshot()).toEqual(before);

    await openSaveFromFileMenu();
    await pressSave();
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(live().hasUnsavedChanges).toBe(false);
  });

  it('an edit made after a cancel is picked up by the reopened dialog (the snapshot is per open)', async () => {
    await mountApp();
    await openSaveFromFileMenu();
    fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
    await flush();
    realEdit();
    await openSaveFromFileMenu();
    await pressSave();
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(Object.keys(vi.mocked(renderExportCanvas).mock.calls[0]![0])).toHaveLength(2);
    expect(live().hasUnsavedChanges).toBe(false);
  });

  it('a pending tool preview is committed by File > Save itself and that Save goes through', async () => {
    await mountApp();
    const state = live();
    const id = Object.keys(state.layers)[0]!;
    const base = state.layers[id]!;
    // A staged Invert preview, as an adjustment leaves it: File > Save's commitDirtyTool turns it into a history entry.
    // The preview map is the store's own ref (on the context value, not on the reducer state).
    (captured.store as StoreData).previewLayers.current[id] = {
      layer: { ...base, tmpCanvas: document.createElement('canvas'), operations: [...base.operations] },
      baseLayer: base,
      toolArgs: { toolName: 'invert' },
    } as never;
    const historyBefore = state.history.length;
    await openSaveFromFileMenu();
    expect(live().history.length).toBe(historyBefore + 1);
    await pressSave();
    expect(screen.queryByTestId('save-dialog-error')).toBeNull();
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(live().hasUnsavedChanges).toBe(false);
  });
});

/**
 * ACCEPTANCE (5) of PEWORK-1075, delivered by PEWORK-1429: the Save tells `handleImageSave` when the live document is no
 * longer the exported state, so a late acknowledgement neither names another photo nor marks a newer edit clean. It does
 * not use PEWORK-580's pinned-save acknowledgement (src/engine/workspace/pinned-save.ts). The shared first-wins
 * authority refuses Add/Switch until physical encoding settles; delayed acknowledgement is a separate lifetime.
 */
describe('(5) an export already accepted keeps going; a stale acknowledgement does not clear other or later edits', () => {
  beforeEach(() => {
    vi.mocked(saveImageToDisk).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          rasterFinishers.push(resolve);
        })
    );
  });

  async function startAcceptedRasterExport(mount = true) {
    if (mount) await mountApp();
    await openSaveFromFileMenu();
    await pressSave();
    expect(rasterFinishers).toHaveLength(1); // accepted: rendered and handed to the encoder
    return vi.mocked(renderExportCanvas).mock.calls[0]![0];
  }

  async function finishEncode() {
    await act(async () => {
      rasterFinishers.shift()!();
    });
    await flush();
  }

  function workspaceOverLiveStore() {
    if (!captured.workspace) throw new Error('Workspace not mounted');
    return captured.workspace;
  }

  it('refuses Add during an accepted encode, acknowledges A, then admits a fresh dirty B', async () => {
    await mountApp();
    realEdit();
    await landPendingPresentations();
    expect(live().hasUnsavedChanges).toBe(true);
    const binding = workspaceOverLiveStore();
    const before = documentSnapshot();
    const roster = binding.workspace.getSnapshot();
    const exportedLayers = await startAcceptedRasterExport(false);
    try {
      expect(pageView().heavyHeld()).toBe(true);
      act(() => {
        expect(binding.addPhoto({ label: 'b.png', payload: replacementPayload('photo-b', true) })).toEqual({
          ok: false,
          reason: 'busy',
        });
      });
      expect(documentSnapshot()).toEqual(before);
      expect(binding.workspace.getSnapshot()).toEqual(roster);
      expect(saveImageToDisk).toHaveBeenCalledTimes(1);
      expect(renderExportCanvas).toHaveBeenCalledTimes(1);
      expect(exportedLayers).toBe(live().layers);
      expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    } finally {
      await finishEncode();
    }
    expect(pageView().heavyHeld()).toBe(false);
    expect(screen.queryByTestId('save-dialog')).toBeNull();
    expect(live().documentId).toBe(before.documentId);
    expect(live().hasUnsavedChanges).toBe(false);
    expect(live().fileName).toMatch(/\(copy\)/);
    act(() => {
      expect(binding.addPhoto({ label: 'b.png', payload: replacementPayload('photo-b', true) }).ok).toBe(true);
    });
    expect(live().documentId).toBe('photo-b');
    expect(live().hasUnsavedChanges).toBe(true);
    expect(live().fileName).toBe('photo-b.png');
    expect(binding.workspace.getSnapshot().sessions).toHaveLength(roster.sessions.length + 1);
  });

  it('CONTROL: held encode refuses Switch; activation after physical settlement still acknowledges the same A revision', async () => {
    await mountApp();
    realEdit();
    await landPendingPresentations();
    const binding = workspaceOverLiveStore();
    const a = binding.workspace.getSnapshot().activeId!;
    act(() => {
      expect(binding.addPhoto({ label: 'b.png', payload: replacementPayload('photo-b', true) }).ok).toBe(true);
    });
    const b = binding.workspace.getSnapshot().activeId!;
    expect(b).not.toBe(a);
    const beforeB = documentSnapshot();
    await act(async () => {
      await expect(binding.workspace.switchTo(a)).resolves.toEqual({ ok: true });
    });
    await landPendingPresentations();
    const beforeA = documentSnapshot();
    expect(beforeA.hasUnsavedChanges).toBe(true);
    const roster = binding.workspace.getSnapshot();
    await startAcceptedRasterExport(false);
    let deliver: (() => void) | undefined;
    try {
      expect(pageView().heavyHeld()).toBe(true);
      await act(async () => {
        await expect(binding.workspace.switchTo(b)).resolves.toEqual({ ok: false, reason: 'busy' });
      });
      expect(documentSnapshot()).toEqual(beforeA);
      expect(binding.workspace.getSnapshot()).toEqual(roster);
      expect(saveImageToDisk).toHaveBeenCalledTimes(1);
      expect(renderExportCanvas).toHaveBeenCalledTimes(1);
      deliver = await finishEncodeHoldingAcknowledgement();
      expect(pageView().heavyHeld()).toBe(false);
      expect(documentSnapshot()).toEqual(beforeA); // the ACK has not run yet
      await act(async () => {
        await expect(binding.workspace.switchTo(b)).resolves.toEqual({ ok: true });
      });
      expect(documentSnapshot()).toEqual(beforeB);
      await act(async () => {
        await expect(binding.workspace.switchTo(a)).resolves.toEqual({ ok: true });
      });
      expect(documentSnapshot()).toEqual(beforeA);
      deliver();
      deliver = undefined;
      expect(live().hasUnsavedChanges).toBe(false);
      expect(live().fileName).toMatch(/\(copy\)/);
      await act(async () => {
        await expect(binding.workspace.switchTo(b)).resolves.toEqual({ ok: true });
      });
      expect(documentSnapshot()).toEqual(beforeB);
    } finally {
      if (rasterFinishers.length) await finishEncode();
      deliver?.();
      captured.heldAcknowledgements = null;
    }
  });

  it('a later edit to the same photo during the encode is not marked clean by the earlier export', async () => {
    await startAcceptedRasterExport();
    dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false });
    realEdit();
    expect(live().hasUnsavedChanges).toBe(true);
    await finishEncode();

    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('save-dialog')).toBeNull();
    expect(live().hasUnsavedChanges).toBe(true);
  });

  async function finishEncodeHoldingAcknowledgement() {
    captured.heldAcknowledgements = [];
    await finishEncode();
    expect(captured.heldAcknowledgements).toHaveLength(1);
    const [deliver] = captured.heldAcknowledgements;
    captured.heldAcknowledgements = null;
    return () => act(() => deliver!());
  }

  it('the photo changes after the encode but before the acknowledgement: the other photo is left alone', async () => {
    await startAcceptedRasterExport();
    const deliver = await finishEncodeHoldingAcknowledgement();
    const binding = workspaceOverLiveStore();
    act(() => {
      expect(binding.addPhoto({ label: 'b.png', payload: replacementPayload('photo-b', true) }).ok).toBe(true);
    });
    await deliver();
    expect(live().documentId).toBe('photo-b');
    expect(live().hasUnsavedChanges).toBe(true);
    expect(live().fileName).toBe('photo-b.png');
  });

  it('an edit made after the encode but before the acknowledgement stays unsaved', async () => {
    await startAcceptedRasterExport();
    const deliver = await finishEncodeHoldingAcknowledgement();
    dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false });
    realEdit();
    await deliver();
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('an undo after the encode but before the acknowledgement stays unsaved', async () => {
    await mountApp();
    realEdit();
    await openSaveFromFileMenu();
    await pressSave();
    const deliver = await finishEncodeHoldingAcknowledgement();
    await act(async () => {
      await (captured.history as { undo: () => unknown }).undo();
    });
    await deliver();
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('a document that replaces the saved one before the acknowledgement keeps its name and save state', async () => {
    await startAcceptedRasterExport();
    const deliver = await finishEncodeHoldingAcknowledgement();
    dispatch({ type: 'REPLACE_DOCUMENT', payload: replacementPayload('photo-c', true) });
    const name = live().fileName;
    await deliver();
    expect(live().documentId).toBe('photo-c');
    expect(live().fileName).toBe(name);
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('CONTROL: nothing changes during the encode, so the export is acknowledged as before', async () => {
    await startAcceptedRasterExport();
    await finishEncode();
    expect(live().hasUnsavedChanges).toBe(false);
    expect(live().fileName).toMatch(/\(copy\)/);
  });
});
