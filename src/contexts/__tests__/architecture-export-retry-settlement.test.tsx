/**
 * PEWORK-311 (found by the PEWORK-301 review): who acknowledges a SUCCESSFUL export that follows a FAILED attempt in the
 * same Save dialog.
 *
 * THE SEAM. `openSaveImageDialog` returns a promise settled through `saveResolverRef`. A failed encode settles that
 * promise with `null` and clears the resolver (so "retries cannot settle an already-completed promise"), but keeps the
 * dialog open with its input staged. A retry in the SAME dialog can then encode and download successfully, close the
 * dialog, and find no resolver: nobody is told. The real callers (File > Save, the keyboard shortcut) acknowledge a save
 * only from the settled value (`if (data) handleImageSave(data)`), so the document keeps its old file name and stays
 * `hasUnsavedChanges: true although the file was written.
 *
 * WHAT IS REAL: `FileProvider`, `useFile`, the real `SaveDialog` and the real export memory gate, the real `StoreProvider`
 * and the real `useApp().handleImageSave`, and a caller written exactly like the two production callers. MOCKED: the PSD
 * encoder (a gate the test resolves or rejects by hand), `downloadBlob` (a spy) and the canvas renderer. No browser.
 *
 * COUNTS KEPT SEPARATE (the card asks for it): attempts (`savePsd` calls), physical downloads (`downloadBlob` calls),
 * caller settlements (the caller's `await`), and application acknowledgments (store file name / dirty flag).
 *
 * TRIPWIRES (`it.fails`) describe the required end state in terms of the OBSERVABLE contract (caller settlements, the
 * store, downloads), not of a mechanism, because the settlement policy is an owner decision (see below). They pass today
 * only because the behaviour is missing; flip them to `it` when a repair lands. A tripwire makes no assertion about the
 * settlements BEFORE the successful retry (when a failed attempt settles the caller is the policy choice below, and is
 * pinned by the CONTROLs), so each one fails today only on the missing acknowledgment and passes under either repair.
 *
 * OWNER DECISION (not made here). Two compatible repairs: (A) per-attempt settlement: a successful retry notifies a
 * fresh per-attempt acknowledgment path owned by the useFile writer; (B) per-dialog settlement: the promise stays
 * pending across failed attempts and settles on success or close. (B) changes the failure contract the current callers
 * and the 301 tests rely on (a failed attempt settles `null` immediately); (A) keeps it. Recommendation: (A).
 * Production edits belong to the designated shared useFile/SaveDialog writer; none are made here.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
import { downloadBlob, saveImageToDisk } from '../image-load-save-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { savePsd } from '../psd-utils.ts';
import { useLayers } from '../useLayer.ts';
import type { ImageSaveResponse } from '../useFile.tsx';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    // jsdom has no 2d context: the stand-in must at least give the target canvas the document frame's size.
    drawLayersToCanvas: vi.fn(
      (canvas: HTMLCanvasElement, _layers: unknown, frame?: { width: number; height: number }) => {
        if (frame) {
          canvas.width = frame.width;
          canvas.height = frame.height;
        }
        return true;
      }
    ),
  };
});
vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, downloadBlob: vi.fn(), saveImageToDisk: vi.fn() };
});
vi.mock('../psd-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../psd-utils.ts')>();
  return { ...actual, savePsd: vi.fn() };
});

type Gate = {
  resolve: (buffer: ArrayBuffer) => void;
  reject: (error: Error) => void;
  layersAtCall: unknown;
  /** The freshness callback the real encoder calls just before it rasterizes. */
  refresh: (() => void) | undefined;
};
let gates: Gate[] = [];

interface Harness {
  store: StoreData;
  app: UseAppType;
  layers: ReturnType<typeof useLayers>;
  dispatch: ReturnType<typeof useStore>[1];
  files: ReturnType<typeof useFile>;
}
const harness = {} as Harness;

function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const layers = useLayers();
  const files = useFile();
  useLayoutEffect(() => {
    harness.store = store;
    harness.dispatch = dispatch;
    harness.app = app;
    harness.layers = layers;
    harness.files = files;
  });
  return null;
}

const BLANK = { color: '#ffffff', opacity: 1, size: { width: 20, height: 10 }, isBedrock: true } as const;

/** Mount a real document that has unsaved changes. */
async function mountDirtyDocument() {
  render(
    <StoreProvider>
      <FileProvider>
        <Probe />
      </FileProvider>
    </StoreProvider>
  );
  await act(async () => {
    harness.app.setBlankImage({ ...BLANK });
  });
  await waitFor(() => expect(harness.store.hasImage).toBe(true));
  expect(harness.store.hasUnsavedChanges).toBe(true);
}

/** The caller, written like File > Save and the keyboard shortcut: acknowledge a save only from the settled value. */
const settlements: Array<ImageSaveResponse | null> = [];
function callSave(): Promise<void> {
  const { store, files, app } = harness;
  return files
    .openSaveImageDialog({
      fileName: store.fileName,
      layers: store.layers,
      size: store.totalSize,
      documentFrame: store.documentFrame,
    })
    .then((data) => {
      settlements.push(data);
      if (data) app.handleImageSave(data);
    });
}

/** Opens the dialog (the real caller), chooses PSD and presses Save; returns the gate of that attempt. */
async function startExport(): Promise<Gate> {
  act(() => {
    void callSave();
  });
  fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
  await pressSave();
  return gates[gates.length - 1]!;
}

async function pressSave(): Promise<Gate> {
  const before = gates.length;
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(gates.length).toBe(before + 1));
  return gates[before]!;
}

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
const dialogIsOpen = () => screen.queryByRole('dialog') !== null;
const fail = async (gate: Gate, message = 'encode exploded') => {
  await act(async () => {
    gate.reject(new Error(message));
  });
  await flush();
};
const succeed = async (gate: Gate) => {
  await act(async () => {
    gate.resolve(new ArrayBuffer(8));
  });
  await flush();
};
beforeEach(() => {
  vi.clearAllMocks();
  gates = [];
  settlements.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(savePsd).mockImplementation(
    (layers: unknown, _size: unknown, _frame: unknown, refresh?: () => void) =>
      new Promise<ArrayBuffer>((resolve, reject) => {
        gates.push({ resolve, reject, layersAtCall: layers, refresh });
      })
  );
});

afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

describe('CONTROL: what already works', () => {
  it('a serial success settles the caller once, names the document, clears dirty, downloads once', async () => {
    await mountDirtyDocument();
    const gate = await startExport();
    await succeed(gate);

    expect(settlements).toEqual([{ fileName: expect.stringMatching(/\(copy\)$/), format: 'psd' }]);
    expect(gates).toHaveLength(1); // attempts
    expect(downloadBlob).toHaveBeenCalledTimes(1); // physical downloads
    expect(harness.store.hasUnsavedChanges).toBe(false); // acknowledgment
    expect(harness.store.fileName).toBe((settlements[0] as ImageSaveResponse).fileName);
    expect(dialogIsOpen()).toBe(false);
  });

  it('a failure without a retry settles the caller once with null, changes nothing, keeps the dialog with its error', async () => {
    await mountDirtyDocument();
    const nameBefore = harness.store.fileName;
    const gate = await startExport();
    await fail(gate);

    expect(settlements).toEqual([null]);
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(harness.store.hasUnsavedChanges).toBe(true);
    expect(harness.store.fileName).toBe(nameBefore);
    expect(dialogIsOpen()).toBe(true);
    expect(screen.getByText(/encode exploded/)).toBeInTheDocument();
  });

  it('failure then an explicit close: still exactly one settlement (null), no second one from the close', async () => {
    await mountDirtyDocument();
    const gate = await startExport();
    await fail(gate);
    fireEvent.click(screen.getByRole('button', { name: /cancel|close/i }));
    await flush();

    expect(settlements).toEqual([null]);
    expect(dialogIsOpen()).toBe(false);
    expect(harness.store.hasUnsavedChanges).toBe(true);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('the memory lease of every raster attempt, failed or successful, is held while it runs and drained after', async () => {
    const ledger = new WorkspaceMemoryLedger(10_000_000);
    setExportMemoryPolicy({ ledger, canvasCopies: 2, encoderCopies: 1, qualified: true });
    const finishers: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    vi.mocked(saveImageToDisk).mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          finishers.push({ resolve, reject });
        })
    );
    // No store: the 301 tests stage a bare input the same way, so the raster path has nothing durable to compose.
    function Bare() {
      const files = useFile();
      useLayoutEffect(() => {
        harness.files = files;
      });
      return null;
    }
    render(
      <FileProvider>
        <Bare />
      </FileProvider>
    );
    act(() => {
      // The raster path renders the staged layers; the 301 tests stage an empty record the same way.
      void harness.files.openSaveImageDialog({
        fileName: 'lease.png',
        layers: {},
        size: { width: 10, height: 8 },
      } as unknown as Parameters<typeof harness.files.openSaveImageDialog>[0]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(finishers).toHaveLength(1));
    expect(ledger.snapshot().openReservations).toBe(1); // held while the attempt runs
    await act(async () => {
      finishers[0]!.reject(new Error('raster encode failed'));
    });
    await flush();
    expect(ledger.snapshot().openReservations).toBe(0); // drained by the failed attempt

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(finishers).toHaveLength(2));
    expect(ledger.snapshot().openReservations).toBe(1);
    await act(async () => {
      finishers[1]!.resolve();
    });
    await flush();
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: 10_000_000 });
    ledger.assertConsistent();
  });

  it('a retry in the same dialog encodes the same staged input again and downloads exactly once', async () => {
    await mountDirtyDocument();
    const first = await startExport();
    await fail(first);
    const second = await pressSave();
    await succeed(second);

    expect(gates).toHaveLength(2); // attempts
    expect(second.layersAtCall).toBe(first.layersAtCall); // the retry encodes the captured input
    expect(downloadBlob).toHaveBeenCalledTimes(1); // only the successful attempt downloads
    expect(dialogIsOpen()).toBe(false);
  });
});

describe('a successful retry after a failed attempt is acknowledged', () => {
  it.fails(
    'TRIPWIRE: failure -> retry success: the document is named and clean, the file was written once',
    async () => {
      await mountDirtyDocument();
      const gate1 = await startExport();
      await fail(gate1);
      // No assertion on the settlements here: when the first failure settles the caller is the owner's policy choice
      // (A: at once, B: not until the dialog ends), pinned by the CONTROLs. The tripwire states the end state only.

      const gate2 = await pressSave();
      await succeed(gate2);

      expect(downloadBlob).toHaveBeenCalledTimes(1);
      // The file exists, so the application must know: the name and the clean flag reflect the saved document.
      expect(harness.store.fileName).toMatch(/\(copy\)$/);
      expect(harness.store.hasUnsavedChanges).toBe(false);
    }
  );

  it.fails('TRIPWIRE: two failures then a success are acknowledged once, by the success only', async () => {
    await mountDirtyDocument();
    const gate1 = await startExport();
    await fail(gate1);
    const gate2 = await pressSave();
    await fail(gate2, 'second failure');
    const gate3 = await pressSave();
    await succeed(gate3);

    expect(gates).toHaveLength(3);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(harness.store.fileName).toMatch(/\(copy\)$/);
    expect(harness.store.hasUnsavedChanges).toBe(false);
  });

  it.fails(
    'TRIPWIRE: failure -> retry with a CHANGED file name: the document takes the name that was written',
    async () => {
      await mountDirtyDocument();
      const gate1 = await startExport();
      await fail(gate1);
      fireEvent.change(screen.getByTestId('save-dialog-filename-input'), { target: { value: 'renamed' } });
      const gate2 = await pressSave();
      await succeed(gate2);

      expect(downloadBlob).toHaveBeenCalledTimes(1);
      expect(vi.mocked(downloadBlob).mock.calls[0]![1]).toBe('renamed');
      expect(harness.store.fileName).toBe('renamed');
      expect(harness.store.hasUnsavedChanges).toBe(false);
    }
  );
});

describe('a real edit between the captured export and its acknowledgment', () => {
  /** A document whose earlier state was saved: the next dirty flag can only come from a newer edit. */
  const markClean = () =>
    act(() => {
      harness.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false });
    });
  /** A real history-changing edit (a new layer), not just a flag flip. */
  const realEdit = () =>
    act(() => {
      harness.layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos: { x: 0, y: 0, width: 5, height: 5 } });
    });

  const rasterFinishers: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  beforeEach(() => {
    rasterFinishers.length = 0;
    vi.mocked(saveImageToDisk).mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          rasterFinishers.push({ resolve, reject });
        })
    );
  });
  /** Real caller, default raster format, Save pressed; resolves once the attempt is encoding. */
  const startRasterExport = async () => {
    act(() => {
      void callSave();
    });
    const before = rasterFinishers.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rasterFinishers.length).toBe(before + 1));
    return rasterFinishers[before]!;
  };
  const retryRaster = async () => {
    const before = rasterFinishers.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rasterFinishers.length).toBe(before + 1));
    return rasterFinishers[before]!;
  };

  it('CONTROL (raster): a failed attempt settles the caller once with null, downloads and acknowledges nothing, keeps the dialog', async () => {
    await mountDirtyDocument();
    const nameBefore = harness.store.fileName;
    const finisher = await startRasterExport();
    await act(async () => {
      finisher.reject(new Error('raster encode failed'));
    });
    await flush();

    expect(settlements).toEqual([null]);
    expect(rasterFinishers).toHaveLength(1); // attempts
    expect(harness.store.fileName).toBe(nameBefore);
    expect(harness.store.hasUnsavedChanges).toBe(true);
    expect(dialogIsOpen()).toBe(true);
  });

  it('CONTROL (PSD): a real edit while the encode runs makes the export fail closed: caller null, nothing downloaded, still dirty', async () => {
    await mountDirtyDocument();
    markClean();
    const gate = await startExport();
    realEdit();
    await act(async () => {
      try {
        gate.refresh?.(); // the real encoder checks freshness just before it rasterizes
        gate.resolve(new ArrayBuffer(8));
      } catch (error) {
        gate.reject(error as Error);
      }
    });
    await flush();

    expect(settlements).toEqual([null]);
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(harness.store.hasUnsavedChanges).toBe(true);
    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(/changed while the Save dialog was open/);
  });

  it('CONTROL (PSD): failure -> a real edit -> retry fails closed at the start of the attempt, never encodes the stale input', async () => {
    await mountDirtyDocument();
    markClean();
    const gate1 = await startExport();
    await fail(gate1);
    realEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await flush();

    expect(gates).toHaveLength(1); // no second encode started
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(settlements).toEqual([null]);
    expect(screen.getByTestId('save-dialog-error').textContent).toMatch(/changed while the Save dialog was open/);
  });

  it.fails(
    'TRIPWIRE (raster): a real edit made while a raster export encodes is not marked clean by that export',
    async () => {
      await mountDirtyDocument();
      markClean();
      const finisher = await startRasterExport();
      realEdit();
      expect(harness.store.hasUnsavedChanges).toBe(true);
      await act(async () => {
        finisher.resolve();
      });
      await flush();

      expect(settlements).toHaveLength(1);
      expect(harness.store.fileName).toBe((settlements[0] as ImageSaveResponse).fileName); // the save is acknowledged
      expect(harness.store.hasUnsavedChanges).toBe(true); // the newer edit is not in the file
    }
  );

  it.fails(
    'TRIPWIRE (raster): failure -> retry success is acknowledged: the document is named and clean, written once',
    async () => {
      await mountDirtyDocument();
      const first = await startRasterExport();
      await act(async () => {
        first.reject(new Error('raster encode failed'));
      });
      await flush();
      // No assertion on the settlements here, for the reason given in the PSD tripwire above; the raster CONTROL
      // pins what the first failure does today.
      const second = await retryRaster();
      await act(async () => {
        second.resolve();
      });
      await flush();

      expect(saveImageToDisk).toHaveBeenCalledTimes(2); // attempts
      expect(harness.store.fileName).toMatch(/\(copy\)$/);
      expect(harness.store.hasUnsavedChanges).toBe(false);
    }
  );
});

describe('ownership across dialogs', () => {
  it('a retry that is still encoding when the dialog is replaced (same file name) succeeds into the void: one download, nobody acknowledged, the new dialog stays open', async () => {
    await mountDirtyDocument();
    const nameBefore = harness.store.fileName;
    const gate1 = await startExport();
    await fail(gate1);
    const gate2 = await pressSave(); // the retry is in flight
    act(() => {
      void callSave(); // the dialog is replaced under the same name; the old caller was already settled null
    });
    await flush();
    await succeed(gate2); // the old retry completes late

    expect(downloadBlob).toHaveBeenCalledTimes(1); // the physical download happened
    expect(settlements).toEqual([null]); // the new caller is still pending, nobody was told about the old retry
    expect(harness.store.fileName).toBe(nameBefore);
    expect(harness.store.hasUnsavedChanges).toBe(true);
    expect(dialogIsOpen()).toBe(true); // the late completion did not close the new dialog
  });
});
