/**
 * PEWORK-301 (found by the PEWORK-290 independent review): who owns an export request after the Save dialog is closed
 * and reopened, or replaced, while its encode is still running.
 *
 * THE SEAM. `FileProvider` keeps ONE `saveResolverRef`, one `fileInput` and one `fileInputStoreSnapshotRef`.
 * `openSaveImageDialog` overwrites them, and `handleImageSave` (the dialog's `onSave`, an async closure over the OLD
 * `fileInput`) used to settle `saveResolverRef.current` and tear the dialog down when ITS encode finished, on both the
 * success and the failure path, without asking whether its dialog was still the current one. Measured before the fix
 * (the baseline commit bb8ba746c/c175170de of this file pinned it exactly): an old success settled the NEW caller with
 * the OLD result and closed the NEW dialog; an old failure settled the new caller with null; a replaced request's caller
 * never settled.
 *
 * THE FIX (`useFile.tsx`): an operation identity (`saveOperationRef`, mirrored into render state for the dialog `key`).
 * Every open bumps it and settles a still-pending older caller once with null; `handleImageSave` captures it on entry
 * and only settles/tears down while it is still current. The rethrow and the lease release in `finally` are unchanged,
 * so a stale encode still drains its memory lease and still reports to its own (already unmounted) dialog.
 *
 * REACHABILITY. `SaveDialog` disables Cancel and the backdrop while saving but not Escape (`onEscape: onClose`), so the
 * user can close the dialog mid-encode (`handleSaveClose` settles the caller with null, the established cancellation
 * contract, unchanged) and open a new one while the old encode runs. Replacement without a close is also reachable.
 *
 * GROUPS: CONTROL (serial, cancellation, completion order, no-reopen), the stale-completion contract (success and
 * failure, refusal of a second encode while custody remains held, a fresh export after drain, a replaced request), the SAME-FILE-NAME cases (the dialog `key` used to
 * be the file name alone, so a replacement under one name kept the old dialog mounted with its `saving` and error), and
 * the memory-lease drain.
 *
 * MOCKED: the encoder only (`savePsd` is a gate the test resolves or rejects by hand; `saveImageToDisk` is a spy);
 * `FileProvider`, `useFile`, the real `SaveDialog` and the real export memory gate are the real code. No browser.
 * THE ENTRY WINDOW: the identity is captured before the first await, and the PSD path awaits the dynamic import of
 * `psd-utils` before it reaches the encoder, so 'a reopen in the same tick as Save' presses Save and reopens in one
 * synchronous act. A capture moved after that import takes the new request's identity and fails those two cases.
 * NOT COVERED: a second reopen before the stale completion beyond the two-generation cases here; the raster (non-PSD)
 * path (same resolver and teardown code, and no await before its encoder in this harness, so no entry window to test);
 * durable eligibility (PEWORK-269), which includes the await on `composeDurableDocument` that sits before the PSD
 * import: a reopen during that window needs a durable document in the store and is not exercised here.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';
import { downloadBlob, saveImageToDisk } from '../image-load-save-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { savePsd } from '../psd-utils.ts';

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

type Gate = { resolve: (buffer: ArrayBuffer) => void; reject: (error: Error) => void };
let gates: Gate[] = [];

const inputFor = (fileName: string) => ({ fileName, layers: {}, size: { width: 10, height: 8 } });

beforeEach(() => {
  vi.clearAllMocks();
  gates = [];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(savePsd).mockImplementation(
    () =>
      new Promise<ArrayBuffer>((resolve, reject) => {
        gates.push({ resolve, reject });
      })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Opens the Save dialog, chooses PSD (the path with a hand-resolvable encoder) and presses Save. */
async function startExport(fileName: string) {
  const settled = vi.fn();
  act(() => {
    void filesRef.current!.openSaveImageDialog(inputFor(fileName)).then(settled);
  });
  fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
  const before = gates.length;
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(gates.length).toBe(before + 1));
  return { settled, gate: gates[before]! };
}

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

/** The user presses Escape: allowed while saving, because only Cancel and the backdrop are disabled. */
async function pressEscape() {
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await flush();
}

const dialogIsOpen = () => screen.queryByRole('dialog') !== null;

function mount() {
  render(
    <FileProvider>
      <Consumer />
    </FileProvider>
  );
}

describe('CONTROL: serial exports', () => {
  it('an export that completes with no other dialog in between resolves its caller once and closes the dialog', async () => {
    mount();
    const first = await startExport('one.psd');
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    expect(first.settled).toHaveBeenCalledTimes(1);
    expect(first.settled).toHaveBeenCalledWith({ fileName: 'one (copy)', format: 'psd' });
    expect(dialogIsOpen()).toBe(false);
    expect(downloadBlob).toHaveBeenCalledTimes(1);

    const second = await startExport('two.psd');
    await act(async () => {
      second.gate.resolve(new ArrayBuffer(8));
    });
    expect(second.settled).toHaveBeenCalledTimes(1);
    expect(second.settled).toHaveBeenCalledWith({ fileName: 'two (copy)', format: 'psd' });
    expect(first.settled).toHaveBeenCalledTimes(1);
  });

  it('closing a dialog whose encode is running settles that caller once with null (the established cancellation contract)', async () => {
    mount();
    const first = await startExport('one.psd');
    await pressEscape();
    expect(first.settled).toHaveBeenCalledTimes(1);
    expect(first.settled).toHaveBeenCalledWith(null);
    expect(dialogIsOpen()).toBe(false);
  });
});

describe('a stale completion leaves the new request alone, and an independent export still works', () => {
  it('the old encode finishing leaves the new dialog open and its caller pending', async () => {
    mount();
    const first = await startExport('old.psd');
    await pressEscape();
    const reopened = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
    });
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();
    // The old completion really ran (otherwise "the new request is untouched" would hold vacuously).
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(reopened).not.toHaveBeenCalled();
    expect(dialogIsOpen()).toBe(true);
    expect(first.settled).toHaveBeenCalledTimes(1);
  });

  it('the old encode FAILING leaves the new dialog open and its caller pending', async () => {
    mount();
    const first = await startExport('old.psd');
    await pressEscape();
    const reopened = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
    });
    await act(async () => {
      first.gate.reject(new Error('old encode failed'));
    });
    await flush();
    // The old failure really ran: the stale dialog's own catch logs it.
    expect(console.error).toHaveBeenCalledWith('Failed to save file:', new Error('old encode failed'));
    expect(reopened).not.toHaveBeenCalled();
    expect(dialogIsOpen()).toBe(true);
    expect(first.settled).toHaveBeenCalledTimes(1);
  });

  it('after a stale completion, a second export from the new dialog resolves ITS caller with ITS own result', async () => {
    mount();
    const first = await startExport('old.psd');
    await pressEscape();
    const reopened = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
    });
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();

    expect(downloadBlob).toHaveBeenCalledTimes(1); // the old completion ran
    expect(dialogIsOpen()).toBe(true); // and left the new dialog usable
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(gates.length).toBe(2));
    await act(async () => {
      gates[1]!.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(reopened).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledWith({ fileName: 'new (copy)', format: 'psd' });
  });

  it('a REPLACED request settles its caller once with null instead of never', async () => {
    mount();
    const first = await startExport('old.psd');
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd'));
    });
    await flush();
    expect(first.settled).toHaveBeenCalledTimes(1);
    expect(first.settled).toHaveBeenCalledWith(null);
  });

  it('refuses a second encode while the abandoned first encode still owns physical custody, then accepts a fresh request', async () => {
    mount();
    const first = await startExport('old.psd');
    try {
      await pressEscape();
      const reopened = vi.fn();
      act(() => {
        void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
      });
      fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Save refused: another operation or unsettled physical memory holds the editor'
      );
      expect(gates).toHaveLength(1);
      expect(savePsd).toHaveBeenCalledTimes(1);
      expect(downloadBlob).not.toHaveBeenCalled();
      expect(reopened).toHaveBeenCalledExactlyOnceWith(null);
      expect(first.settled).toHaveBeenCalledExactlyOnceWith(null);
      expect(dialogIsOpen()).toBe(true);
      expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('psd');

      await act(async () => {
        first.gate.resolve(new ArrayBuffer(8));
      });
      await flush();
      expect(downloadBlob).toHaveBeenCalledTimes(1);
      expect(dialogIsOpen()).toBe(true);
      expect(reopened).toHaveBeenCalledExactlyOnceWith(null);

      await pressEscape();
      const fresh = await startExport('new.psd');
      expect(gates).toHaveLength(2);
      await act(async () => {
        fresh.gate.resolve(new ArrayBuffer(8));
      });
      await flush();
      expect(fresh.settled).toHaveBeenCalledExactlyOnceWith({ fileName: 'new (copy)', format: 'psd' });
      expect(reopened).toHaveBeenCalledExactlyOnceWith(null);
      expect(first.settled).toHaveBeenCalledExactlyOnceWith(null);
      expect(downloadBlob).toHaveBeenCalledTimes(2);
      expect(dialogIsOpen()).toBe(false);
    } finally {
      // Drain any encoder actually started, even when a refusal assertion catches a regression.
      await act(async () => {
        for (const gate of gates) gate.resolve(new ArrayBuffer(8));
      });
    }
  });

  it('a REPLACED request whose old encode later SUCCEEDS: the old caller stays settled once (null), the new dialog and caller are untouched', async () => {
    mount();
    const first = await startExport('old.psd');
    const second = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(second);
    });
    await flush();
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(downloadBlob).toHaveBeenCalledTimes(1); // the old encode really finished
    expect(first.settled).toHaveBeenCalledExactlyOnceWith(null);
    expect(second).not.toHaveBeenCalled();
    expect(dialogIsOpen()).toBe(true);
  });

  it('a THIRD open: only the newest request can be settled by its own export', async () => {
    mount();
    const first = await startExport('a.psd');
    const second = vi.fn();
    const third = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('b.psd')).then(second);
    });
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('c.psd')).then(third);
    });
    await flush();
    expect(second).toHaveBeenCalledExactlyOnceWith(null);
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(third).not.toHaveBeenCalled();
    expect(dialogIsOpen()).toBe(true);

    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(gates.length).toBe(2));
    await act(async () => {
      gates[1]!.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(third).toHaveBeenCalledExactlyOnceWith({ fileName: 'c (copy)', format: 'psd' });
    expect(first.settled).toHaveBeenCalledExactlyOnceWith(null);
    expect(second).toHaveBeenCalledTimes(1);
  });

  describe('a reopen in the same tick as Save, before the encode has reached its first long await', () => {
    // `handleImageSave` captures its request identity on entry, but the PSD path then awaits the dynamic import of
    // `psd-utils` (a chunk fetch the first time) before it reaches the encoder. A capture moved after that await
    // would take the NEW request's identity. Every case above waits for the encoder gate before it reopens, so the
    // old encode is always past that window; here Save and the reopen happen in one synchronous act, so they cannot be.
    async function saveAndReopenInTheSameTick() {
      mount();
      const settledOld = vi.fn();
      const reopened = vi.fn();
      act(() => {
        void filesRef.current!.openSaveImageDialog(inputFor('old.psd')).then(settledOld);
      });
      fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
      });
      // Nothing has been awaited since Save: the old encode cannot have reached the encoder yet.
      expect(gates).toHaveLength(0);
      // The replacement settled the old caller once with null, and the new dialog is fresh.
      await flush();
      expect(settledOld).toHaveBeenCalledExactlyOnceWith(null);
      expect(dialogIsOpen()).toBe(true);
      // The old encode does proceed to the encoder, so what follows is a real stale completion.
      await waitFor(() => expect(gates).toHaveLength(1));
      return { settledOld, reopened };
    }

    it('the old encode SUCCEEDING leaves the new dialog open and its caller pending', async () => {
      const { settledOld, reopened } = await saveAndReopenInTheSameTick();
      await act(async () => {
        gates[0]!.resolve(new ArrayBuffer(8));
      });
      await flush();
      expect(downloadBlob).toHaveBeenCalledTimes(1); // the old completion really ran
      expect(reopened).not.toHaveBeenCalled();
      expect(dialogIsOpen()).toBe(true);
      expect(settledOld).toHaveBeenCalledTimes(1);
    });

    it('the old encode FAILING leaves the new dialog open and its caller pending', async () => {
      const { settledOld, reopened } = await saveAndReopenInTheSameTick();
      await act(async () => {
        gates[0]!.reject(new Error('old encode failed'));
      });
      await flush();
      expect(console.error).toHaveBeenCalledWith('Failed to save file:', new Error('old encode failed'));
      expect(reopened).not.toHaveBeenCalled();
      expect(dialogIsOpen()).toBe(true);
      expect(settledOld).toHaveBeenCalledTimes(1);
    });
  });

  it('NEGATIVE CONTROL: a stale completion with NO reopen in between behaves as the serial control (so the cases above fail because of the reopen)', async () => {
    mount();
    const first = await startExport('old.psd');
    await pressEscape();
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(first.settled).toHaveBeenCalledTimes(1);
    expect(first.settled).toHaveBeenCalledWith(null);
    expect(dialogIsOpen()).toBe(false);
  });
});

describe('the same file name, and the memory lease', () => {
  const dialogSaving = () => screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled');

  it('REPLACEMENT under the SAME name remounts the dialog: a stale failure shows no error in it and Save is usable', async () => {
    mount();
    const first = await startExport('same.psd');
    const second = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('same.psd')).then(second);
    });
    await flush();
    // The old caller settled once with null; the new dialog is fresh, not the old one still saving.
    expect(first.settled).toHaveBeenCalledExactlyOnceWith(null);
    expect(dialogIsOpen()).toBe(true);
    expect(dialogSaving()).toBe(false);

    await act(async () => {
      first.gate.reject(new Error('old encode failed'));
    });
    await flush();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(second).not.toHaveBeenCalled();
    expect(dialogIsOpen()).toBe(true);
  });

  it('Escape then reopen under the SAME name: the old success neither closes nor settles the new dialog', async () => {
    mount();
    const first = await startExport('same.psd');
    await pressEscape();
    const reopened = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('same.psd')).then(reopened);
    });
    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(reopened).not.toHaveBeenCalled();
    expect(dialogIsOpen()).toBe(true);
    expect(dialogSaving()).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a retry inside ONE dialog keeps its settings and still settles its own caller (the key does not change on a failure)', async () => {
    mount();
    const settled = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('retry.psd')).then(settled);
    });
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(gates.length).toBe(1));
    await act(async () => {
      gates[0]!.reject(new Error('first attempt failed'));
    });
    await flush();
    expect(await screen.findByRole('alert')).toHaveTextContent('first attempt failed');
    expect(settled).toHaveBeenCalledExactlyOnceWith(null); // the failed attempt settled its caller, as before
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('psd');
  });

  it('the memory lease of an abandoned raster encode is held until that encode ends, then drained, whoever owns the dialog', async () => {
    const ledger = new WorkspaceMemoryLedger(10_000_000);
    setExportMemoryPolicy({ ledger, canvasCopies: 2, encoderCopies: 1, qualified: true });
    try {
      let finish: (() => void) | undefined;
      vi.mocked(saveImageToDisk).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      mount();
      act(() => {
        void filesRef.current!.openSaveImageDialog(inputFor('old.png'));
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(finish).toBeDefined());
      expect(ledger.snapshot().openReservations).toBe(1);
      await pressEscape();
      act(() => {
        void filesRef.current!.openSaveImageDialog(inputFor('new.png'));
      });
      await flush();
      // Closing and reopening neither frees nor double-charges: the old encode still holds what it was admitted.
      expect(ledger.snapshot().openReservations).toBe(1);
      await act(async () => {
        finish!();
      });
      await flush();
      expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: 10_000_000 });
      ledger.assertConsistent();
      // And the new dialog was not closed by the old completion.
      expect(dialogIsOpen()).toBe(true);
    } finally {
      setExportMemoryPolicy(null);
    }
  });
});
