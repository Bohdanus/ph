/**
 * PEWORK-1420: a manual Save never exports a History state whose pixels have not been accepted.
 *
 * `useHistory` moves the store's cursor and layers to the target before the navigation is published and painted, and
 * rolls them back when the paint is refused. While that is pending the store shows a provisional state, and the cursor,
 * revisions and layers alone cannot tell it from an accepted one.
 *
 * REAL: the whole `<App/>` composition (`FileProvider` outside `StoreProvider`, the live-store bridge, the desktop
 * header, `useLayers`, `useHistory`, the Save dialog). REPLACED: the export renderer and the download/encoder sinks
 * (they record the opacity of the layer they are handed), the paint (accepted or refused by the test), and the
 * navigation's publish step, which the test can park before the provider's own publish runs.
 *
 * The oracle is a literal: the document has one added layer whose opacity is 0.4 in the newest state (A) and 0.7 one step back (B).
 *
 * NOT COVERED: real pixels and a native browser (PEWORK-1075 / PEWORK-297 lanes).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../../App.tsx';
import type { UseAppType } from '../../hooks/useApp.ts';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../../testing/e2e-startup.ts';
import { SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import { downloadBlob, saveImageToDisk } from '../image-load-save-utils.ts';
import type { LayersRecord } from '../layer-types.ts';
import { savePsd } from '../psd-utils.ts';
import type { StoreData } from '../StoreContext.tsx';

type HistoryApi = { undo: () => Promise<void>; redo: () => Promise<void> };
type LayersApi = {
  createBlankLayer: (params: object) => void;
  updateLayer: (id: string, patch: object, action: string) => void;
};

const captured = vi.hoisted(() => ({
  store: null as unknown,
  layers: null as unknown,
  history: null as unknown,
  app: null as unknown,
}));
const control = vi.hoisted(() => ({
  /** Park the next navigation at its publish step. */
  parkNext: false,
  parked: [] as Array<() => void>,
  paintAccepted: true,
  /** `APPLY_HISTORY_REPLAY` dispatches still allowed; the next one throws. */
  replaysAllowed: Number.POSITIVE_INFINITY,
  exported: [] as number[],
}));

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  type Value = ReturnType<typeof actual.useStore>;
  const wrapped = new WeakMap<object, Value>();
  return {
    ...actual,
    useStore: (): Value => {
      const value = actual.useStore();
      const [store, dispatch] = value;
      captured.store = store;
      const known = wrapped.get(store);
      if (known) return known;
      const next = [
        {
          ...store,
          publishDurableNavigationPresentation: (attemptId?: number) => {
            if (!control.parkNext) return store.publishDurableNavigationPresentation(attemptId);
            control.parkNext = false;
            return new Promise((resolve) => {
              control.parked.push(() => resolve(store.publishDurableNavigationPresentation(attemptId)));
            });
          },
        },
        (action: Parameters<typeof dispatch>[0]) => {
          if (action.type === 'APPLY_HISTORY_REPLAY') {
            if (control.replaysAllowed <= 0) throw new Error('rollback dispatch failed');
            control.replaysAllowed -= 1;
          }
          return dispatch(action);
        },
      ] as unknown as Value;
      wrapped.set(store, next);
      return next;
    },
  };
});
vi.mock('../useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useLayer.ts')>();
  return { ...actual, useLayers: () => (captured.layers = actual.useLayers()) };
});
vi.mock('../useHistory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useHistory.ts')>();
  return { ...actual, useHistory: () => (captured.history = actual.useHistory()) };
});
vi.mock('../../hooks/useApp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useApp.ts')>();
  return { ...actual, useApp: () => (captured.app = actual.useApp()) };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: () => control.paintAccepted };
});
vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, downloadBlob: vi.fn(), saveImageToDisk: vi.fn() };
});
vi.mock('../export-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../export-canvas.ts')>();
  return { ...actual, renderExportCanvas: vi.fn() };
});
vi.mock('../psd-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../psd-utils.ts')>();
  return { ...actual, savePsd: vi.fn() };
});
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const A = 0.4;
const B = 0.7;
const REFUSAL = /Close and reopen it before exporting/;

const live = () => (captured.store as StoreData & { getCurrentState: () => StoreData }).getCurrentState();
const history = () => captured.history as HistoryApi;
const addedLayer = (layers: LayersRecord) => Object.values(layers).find((layer) => !layer.isBedrock)!;
const shown = () => addedLayer(live().layers).opacity;
const pending = () => {
  const store = captured.store as StoreData;
  return store.hasPendingHistoryReplayPresentation(live().documentId, live().documentRevision);
};

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('lightshopy_landing_viewed', 'true');
  sessionStorage.setItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY, '1');
  control.parkNext = false;
  control.parked.length = 0;
  control.paintAccepted = true;
  control.replaysAllowed = Number.POSITIVE_INFINITY;
  control.exported.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: { width?: number; height?: number }) => ({
      width: source.width ?? 1,
      height: source.height ?? 1,
      close: vi.fn(),
    }))
  );
  vi.mocked(renderExportCanvas).mockImplementation((layers) => {
    control.exported.push(addedLayer(layers).opacity);
    return document.createElement('canvas');
  });
  vi.mocked(saveImageToDisk).mockReset().mockResolvedValue(undefined);
  vi.mocked(downloadBlob).mockReset();
  vi.mocked(savePsd)
    .mockReset()
    .mockImplementation(async (layers, _size, _frame, beforeRasterize) => {
      control.exported.push(addedLayer(beforeRasterize?.() ?? layers).opacity);
      return new ArrayBuffer(8);
    });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The real app, one added layer, two accepted opacity edits: B (0.7), then A (0.4), which is current and unsaved. */
async function mountAtA() {
  render(<App />);
  await waitFor(() => expect(live().hasImage).toBe(true));
  await flush();
  act(() =>
    (captured.layers as LayersApi).createBlankLayer({
      color: '#ff0000',
      opacity: 1,
      pos: { x: 0, y: 0, width: 5, height: 5 },
    })
  );
  await flush();
  for (const opacity of [B, A]) {
    act(() =>
      (captured.layers as LayersApi).updateLayer(addedLayer(live().layers).id, { opacity }, SET_LAYER_OPACITY_ACTION)
    );
    await flush();
  }
  expect(Object.values(live().layers).filter((layer) => !layer.isBedrock)).toHaveLength(1);
  expect(shown()).toBe(A);
  expect(live().hasUnsavedChanges).toBe(true);
}
async function navigateParked(direction: 'undo' | 'redo') {
  control.parkNext = true;
  let navigation!: Promise<void>;
  await act(async () => {
    navigation = history()[direction]();
  });
  await flush();
  expect(control.parked).toHaveLength(1);
  expect(pending()).toBe(true);
  return async () => {
    control.parked.splice(0).forEach((release) => release());
    await act(() => navigation);
    await flush();
  };
}
async function openSave() {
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
async function cancelSave() {
  fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
  await flush();
}
function expectRefused() {
  expect(control.exported).toEqual([]);
  expect(saveImageToDisk).not.toHaveBeenCalled();
  expect(downloadBlob).not.toHaveBeenCalled();
  expect(live().hasUnsavedChanges).toBe(true); // no clean acknowledgement
  expect(screen.getByTestId('save-dialog-error').textContent).toMatch(REFUSAL);
}

describe('manual Save while a History navigation is not accepted yet', () => {
  it('control: accepted A exports A, and an accepted Undo to B exports B', async () => {
    await mountAtA();
    await openSave();
    await pressSave();
    expect(control.exported).toEqual([A]);
    expect(live().hasUnsavedChanges).toBe(false);
    await act(() => history().undo());
    await flush();
    await openSave();
    await pressSave();
    expect(control.exported).toEqual([A, B]);
  });

  for (const format of ['image/png', 'psd']) {
    it(`${format}: Save opened and applied on provisional B is refused; once B is accepted a new Save exports B`, async () => {
      await mountAtA();
      const settle = await navigateParked('undo');
      expect(shown()).toBe(B); // logically at B; the pixels are not accepted
      const entries = live().history.length;
      await openSave();
      fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: format } });
      await pressSave();
      expectRefused();
      expect(live().history).toHaveLength(entries);
      await cancelSave();
      await settle();
      expect(pending()).toBe(false);
      await openSave();
      fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: format } });
      await pressSave();
      expect(control.exported).toEqual([B]);
      expect(live().hasUnsavedChanges).toBe(false);
    });
  }

  it('the paint of B is refused: B is never exported, and after the rollback to A a new Save exports A', async () => {
    await mountAtA();
    const settle = await navigateParked('undo');
    await openSave();
    await pressSave();
    expectRefused();
    await cancelSave();
    control.paintAccepted = false;
    await settle();
    expect(shown()).toBe(A);
    expect(pending()).toBe(false);
    await openSave();
    await pressSave();
    expect(control.exported).toEqual([A]);
  });

  it('Save opened on accepted A, then A returns provisionally (Undo accepted, Redo parked): equal state is not enough', async () => {
    await mountAtA();
    // A is itself a replayed state here, so the A that returns below matches it record for record.
    await act(() => history().undo());
    await flush();
    await act(() => history().redo());
    await flush();
    await openSave();
    const opened = live();
    await act(() => history().undo());
    await flush();
    const settle = await navigateParked('redo');
    expect(shown()).toBe(A);
    expect(live().historyIndex).toBe(opened.historyIndex);
    expect(live().documentRevision).toBe(opened.documentRevision);
    expect(live().branchRevision).toBe(opened.branchRevision);
    await pressSave();
    expectRefused();
    await settle();
  });

  it('a rollback that cannot be applied leaves B unaccepted: Save stays refused until a navigation is accepted', async () => {
    await mountAtA();
    control.paintAccepted = false;
    control.replaysAllowed = 1; // the navigation itself; its rollback throws
    await act(() =>
      history()
        .undo()
        .catch(() => undefined)
    );
    await flush();
    expect(shown()).toBe(B);
    expect(pending()).toBe(true);
    await openSave();
    await pressSave();
    expectRefused();
    await cancelSave();
    control.paintAccepted = true;
    control.replaysAllowed = Number.POSITIVE_INFINITY;
    await act(() => history().redo());
    await flush();
    expect(pending()).toBe(false);
    await openSave();
    await pressSave();
    expect(control.exported).toEqual([A]);
  });

  it('an export that already started from accepted A is not cancelled by a later provisional B', async () => {
    let finish!: () => void;
    vi.mocked(saveImageToDisk).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    await mountAtA();
    await openSave();
    await pressSave();
    const settle = await navigateParked('undo');
    finish();
    await flush();
    expect(control.exported).toEqual([A]);
    expect(screen.queryByTestId('save-dialog')).toBeNull();
    await settle();
  });
});

describe('PEWORK-1429: a Save marks clean only the state it wrote', () => {
  /** Starts a Save of accepted A and parks its encoder; the returned function lets the Save finish. */
  async function parkSaveOfA(format: string) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(saveImageToDisk).mockImplementation(() => gate);
    vi.mocked(savePsd).mockImplementation(async (layers, _size, _frame, beforeRasterize) => {
      control.exported.push(addedLayer(beforeRasterize?.() ?? layers).opacity);
      await gate;
      return new ArrayBuffer(8);
    });
    await mountAtA();
    await openSave();
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: format } });
    fireEvent.change(screen.getByTestId('save-dialog-filename-input'), { target: { value: 'written' } });
    await pressSave();
    expect(control.exported).toEqual([A]);
    return async () => {
      release();
      await flush();
      expect(control.exported).toEqual([A]);
      expect(screen.queryByTestId('save-dialog')).toBeNull(); // the Save itself succeeded
    };
  }
  const edit = () =>
    act(() =>
      (captured.layers as LayersApi).updateLayer(
        addedLayer(live().layers).id,
        { opacity: 0.2 },
        SET_LAYER_OPACITY_ACTION
      )
    );

  for (const format of ['image/png', 'psd']) {
    it(`${format}: an unchanged document is marked clean`, async () => {
      const finish = await parkSaveOfA(format);
      await finish();
      expect(live().hasUnsavedChanges).toBe(false);
      expect(live().fileName).toBe('written');
    });

    it(`${format}: an Undo during the Save stays unsaved`, async () => {
      const finish = await parkSaveOfA(format);
      await act(() => history().undo());
      await flush();
      await finish();
      expect(shown()).toBe(B);
      expect(live().hasUnsavedChanges).toBe(true);
      expect(live().fileName).toBe('written');
    });

    it(`${format}: an edit during the Save stays unsaved`, async () => {
      const finish = await parkSaveOfA(format);
      edit();
      await flush();
      await finish();
      expect(shown()).toBe(0.2);
      expect(live().hasUnsavedChanges).toBe(true);
      expect(live().fileName).toBe('written');
    });
  }

  it('an Undo that is still unaccepted when the Save finishes stays unsaved, also once it is accepted', async () => {
    const finish = await parkSaveOfA('image/png');
    const settle = await navigateParked('undo');
    await finish();
    expect(live().hasUnsavedChanges).toBe(true);
    await settle();
    expect(pending()).toBe(false);
    expect(shown()).toBe(B);
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('a document that replaced the saved one keeps its own name and unsaved state', async () => {
    const finish = await parkSaveOfA('image/png');
    const savedId = live().documentId;
    act(() =>
      (captured.app as UseAppType).setBlankImage({
        color: '#ffffff',
        opacity: 1,
        size: { width: 8, height: 6 },
        isBedrock: true,
      } as Parameters<UseAppType['setBlankImage']>[0])
    );
    await flush();
    expect(live().documentId).not.toBe(savedId);
    const name = live().fileName;
    await finish();
    expect(live().hasUnsavedChanges).toBe(true);
    expect(live().fileName).toBe(name);
  });
});
