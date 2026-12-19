/**
 * PROPOSED (independent review of PEWORK-1075). Paste as src/__tests__/App.save-live-snapshot.matrix.test.tsx.
 * Passes at 8e48be410 (HEAD). Same REAL <App/> composition and call-through spies as App.save-live-snapshot.test.tsx;
 * adds what that file leaves open:
 *  - the bridge is mounted exactly once and registers exactly once with the real FileProvider, across edits, dialog
 *    cycles and a refusal (the bridge is wrapped by a counting double that renders the real one);
 *  - which Layers-panel / view / dirty-flag actions made while the dialog is open refuse and which export;
 *  - a refusal never sets or clears the dirty flag (dirty=false stays false);
 *  - an undo back to the open-time history index is STILL refused (only branchRevision moved);
 *  - refusal, Cancel, reopen: the reopened dialog exports the current document and acknowledges it.
 * NOT HERE: real pixels and real pointer gestures (jsdom).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App.tsx';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../testing/e2e-startup.ts';
import type { Action, StoreData } from '../contexts/StoreContext.tsx';
import type { LiveStoreReader } from '../contexts/save-dialog-live-store.tsx';
import { downloadBlob, saveImageToDisk } from '../contexts/image-load-save-utils.ts';
import { renderExportCanvas } from '../contexts/export-canvas.ts';
import { savePsd } from '../contexts/psd-utils.ts';
import { SET_LAYER_OPACITY_ACTION } from '../util/constants.ts';

type LayersApi = { createBlankLayer: (params: object) => void };

const captured = vi.hoisted(() => ({
  store: null as unknown,
  dispatch: null as unknown,
  layers: null as unknown,
  history: null as unknown,
  optionalStoreResults: [] as unknown[],
}));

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
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const bridgeLog = vi.hoisted(() => ({ mounts: 0, unmounts: 0, events: [] as string[] }));
// Wraps the real bridge so the test sees how many are mounted and every connect/disconnect FileProvider receives.
vi.mock('../contexts/save-dialog-live-store.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/save-dialog-live-store.tsx')>();
  const react = await import('react');
  function CountingBridge() {
    react.useLayoutEffect(() => {
      bridgeLog.mounts += 1;
      return () => {
        bridgeLog.unmounts += 1;
      };
    }, []);
    const connect = react.useContext(actual.SaveDialogLiveStoreContext);
    const spied = react.useMemo(
      () =>
        connect === null
          ? null
          : (reader: LiveStoreReader) => {
              bridgeLog.events.push('connect');
              const disconnect = connect(reader);
              return () => {
                bridgeLog.events.push('disconnect');
                disconnect();
              };
            },
      [connect]
    );
    return react.createElement(
      actual.SaveDialogLiveStoreContext.Provider,
      { value: spied },
      react.createElement(actual.SaveDialogLiveStoreBridge)
    );
  }
  return { ...actual, SaveDialogLiveStoreBridge: CountingBridge };
});

const REOPEN_GUIDANCE = /changed while the Save dialog was open\. Close and reopen it before exporting/;

const live = () => (captured.store as StoreData & { getCurrentState: () => StoreData }).getCurrentState();
const dispatch = (action: Action) => act(() => (captured.dispatch as (action: Action) => void)(action));

/** Hand-resolved `createImageBitmap`: every presentation promotion waits until the test lets it land. */
type PendingBitmap = { resolve: () => void; bitmap: ImageBitmap & { close: ReturnType<typeof vi.fn> } };
let pendingBitmaps: PendingBitmap[] = [];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('lightshopy_landing_viewed', 'true');
  sessionStorage.setItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY, '1');
  captured.optionalStoreResults.length = 0;
  pendingBitmaps = [];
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

type LayerActions = {
  setActiveLayer: (id: string | null) => void;
  toggleVisibility: (id: string) => void;
  updateLayer: (id: string, patch: object, action: string) => void;
  removeLayer: (id: string) => void;
};
const layerApi = () => captured.layers as LayerActions;

describe('the bridge is mounted once and registers once with the real FileProvider', () => {
  it('one instance, one connect, no disconnect, across an edit, a refusal, a cancel and a successful Save', async () => {
    bridgeLog.mounts = 0;
    bridgeLog.unmounts = 0;
    bridgeLog.events.length = 0;
    await mountApp();
    expect(bridgeLog.mounts).toBe(1);
    expect(bridgeLog.events).toEqual(['connect']);

    await openSaveFromFileMenu();
    realEdit();
    await pressSave(); // refused
    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REOPEN_GUIDANCE);
    fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
    await flush();
    await openSaveFromFileMenu();
    await pressSave(); // exported
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);

    expect(bridgeLog.mounts).toBe(1);
    expect(bridgeLog.unmounts).toBe(0);
    expect(bridgeLog.events).toEqual(['connect']);
  });

  it('also on the first visit (landing page, then Start): the editor mounts one bridge and connects it once', async () => {
    bridgeLog.mounts = 0;
    bridgeLog.unmounts = 0;
    bridgeLog.events.length = 0;
    localStorage.removeItem('lightshopy_landing_viewed');
    sessionStorage.removeItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
    render(<App />);
    expect(bridgeLog.mounts).toBe(0); // the landing page has no editor, so no bridge
    await act(async () => {
      fireEvent.click(screen.getByTestId('landing-start-button'));
    });
    await flush();
    expect(bridgeLog.mounts).toBe(1);
    expect(bridgeLog.events).toEqual(['connect']);
  });
});

describe('actions made while the dialog is open: which refuse, which export', () => {
  type Row = { name: string; act: (ids: string[]) => void; outcome: 'refuse' | 'export' };
  const rows: Row[] = [
    { name: 'a Layers "new layer" click', act: () => realEdit(), outcome: 'refuse' },
    { name: 'hiding a layer', act: (ids) => act(() => layerApi().toggleVisibility(ids[1]!)), outcome: 'refuse' },
    {
      name: 'a layer opacity change',
      act: (ids) => act(() => layerApi().updateLayer(ids[1]!, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION)),
      outcome: 'refuse',
    },
    { name: 'deleting a layer', act: (ids) => act(() => layerApi().removeLayer(ids[1]!)), outcome: 'refuse' },
    {
      name: 'selecting another layer (no history entry)',
      act: (ids) => act(() => layerApi().setActiveLayer(ids[0]!)),
      outcome: 'export',
    },
    {
      name: 'zooming the view (no document change)',
      act: () => act(() => (captured.store as StoreData).setViewState({ zoom: 2 })),
      outcome: 'export',
    },
    {
      name: 'the dirty flag flipping (not compared)',
      act: () => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }),
      outcome: 'export',
    },
  ];

  for (const { name, act: change, outcome } of rows) {
    it(`${outcome === 'refuse' ? 'REFUSES' : 'exports'}: ${name}`, async () => {
      await mountApp();
      realEdit();
      await landPendingPresentations();
      const ids = Object.keys(live().layers);
      expect(ids).toHaveLength(2);
      await openSaveFromFileMenu();
      change(ids);
      const changed = documentSnapshot();
      await pressSave();

      if (outcome === 'refuse') {
        expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REOPEN_GUIDANCE);
        expect(renderExportCanvas).not.toHaveBeenCalled();
        expect(saveImageToDisk).not.toHaveBeenCalled();
        expect(downloadBlob).not.toHaveBeenCalled();
        expect(documentSnapshot()).toEqual(changed); // a refusal changes nothing, the dirty flag included
      } else {
        expect(screen.queryByTestId('save-dialog-error')).toBeNull();
        expect(saveImageToDisk).toHaveBeenCalledTimes(1);
        expect(vi.mocked(renderExportCanvas).mock.calls[0]![0]).toBe(live().layers);
        expect(live().hasUnsavedChanges).toBe(false); // the accepted export is acknowledged
      }
    });
  }
});

describe('a refusal is bookkeeping-neutral and does not latch', () => {
  it('a refusal with the dirty flag CLEAR leaves it clear (a refused press never marks the document dirty or saved)', async () => {
    await mountApp();
    await openSaveFromFileMenu();
    realEdit();
    dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false });
    const changed = documentSnapshot();
    await pressSave();

    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
    expect(live().hasUnsavedChanges).toBe(false);
    expect(live().fileName).toBe(changed.fileName);
    expect(documentSnapshot()).toEqual(changed);
  });

  it('an undo back to the open-time history index is still refused (the branch moved), and the dirty flag stays what the undo left', async () => {
    await mountApp();
    await openSaveFromFileMenu();
    const opened = documentSnapshot();
    realEdit();
    await act(async () => {
      await (captured.history as { undo: () => unknown }).undo();
    });
    const afterUndo = documentSnapshot();
    expect(afterUndo.historyIndex).toBe(opened.historyIndex);
    expect(afterUndo.branchRevision).not.toBe(opened.branchRevision);
    await pressSave();

    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
    expect(documentSnapshot()).toEqual(afterUndo);
  });

  it('refused, Cancel, reopen: the reopened dialog exports the CURRENT document and acknowledges it', async () => {
    await mountApp();
    await openSaveFromFileMenu();
    realEdit();
    await pressSave();
    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REOPEN_GUIDANCE);
    fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
    await flush();
    expect(screen.queryByTestId('save-dialog')).toBeNull();

    await openSaveFromFileMenu();
    expect(screen.queryByTestId('save-dialog-error')).toBeNull(); // the error did not outlive the dialog
    await pressSave();
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(Object.keys(vi.mocked(renderExportCanvas).mock.calls[0]![0])).toHaveLength(2);
    expect(live().hasUnsavedChanges).toBe(false);
    expect(live().fileName).toMatch(/\(copy\)/);
  });
});
