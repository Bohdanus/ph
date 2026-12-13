/**
 * PEWORK-301 (found by the PEWORK-290 independent review): who owns an export request after the Save dialog is closed
 * and reopened while its encode is still running.
 *
 * THE SEAM (traced in `useFile.tsx`, 13 Dec 2026): `FileProvider` keeps ONE `saveResolverRef`, one `fileInput` and one
 * `fileInputStoreSnapshotRef` for the whole provider. `openSaveImageDialog` overwrites all three, and `handleImageSave`
 * (the dialog's `onSave`, an async closure over the OLD `fileInput`) reads `saveResolverRef.current` and tears the dialog
 * down WHEN ITS ENCODE FINISHES, on both the success and the failure path. It never asks whether the dialog it was started
 * for is still the current one.
 *
 * REACHABILITY: `SaveDialog` disables Cancel and the backdrop while saving but not Escape (`onEscape: onClose`), so the
 * user can close the dialog mid-encode (`handleSaveClose` resolves the caller with null) and open a new one (File >
 * Export again) while the old encode is still running. Replacement without any close (a second `openSaveImageDialog`
 * while one is open) is also reachable programmatically (keyboard shortcut plus the menu entry).
 *
 * THREE GROUPS, the same shape as the other `architecture-*` contract files:
 *   - CONTROL: the serial export, which must keep working whatever happens to the stale case.
 *   - BASELINE: what the code does TODAY, asserted exactly (a stale completion settles the NEW caller with the OLD result
 *     and closes the NEW dialog; a replaced caller never settles).
 *   - DESIRED: the contract the ticket asks for, written as `it.fails` so it turns red the day the seam is repaired and
 *     whoever repairs it removes the marker. Nothing here applies the repair. A candidate hunk was only compared in a
 *     throwaway worktree and is recorded on the card, not in the tree.
 *
 * MOCKED: the encoder only. `savePsd` is a gate the test resolves or rejects by hand; `downloadBlob` and
 * `saveImageToDisk` are spies. `FileProvider`, `useFile` and the real `SaveDialog` are the real code. No browser.
 * NOT COVERED: a replacement that keeps the SAME file name (the dialog's `key` comes from it, so there is no remount and a
 * stale failure would also surface in the still-mounted dialog through the old `handleSave` catch, which a resolver fence
 * does not address); a second reopen before the stale completion; the memory lease (PEDEC-27) lifetime across the stale completion (the lease is released in `finally` of
 * the old request, which this file does not change), durable eligibility (PEWORK-269), the raster export path (the PSD
 * path is the one with a hand-resolvable gate; the resolver/teardown seam is the same code for every format).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';
import { downloadBlob } from '../image-load-save-utils.ts';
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

describe('BASELINE: a stale completion after close and reopen (asserted exactly, so a repair shows up as a change here)', () => {
  it('the OLD encode finishing settles the NEW caller with the OLD result and closes the NEW dialog', async () => {
    mount();
    const first = await startExport('old.psd');
    await pressEscape();
    expect(first.settled).toHaveBeenCalledWith(null);

    const reopened = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
    });
    expect(dialogIsOpen()).toBe(true);
    expect(reopened).not.toHaveBeenCalled();

    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();

    // The defect, measured: the new request was resolved by the old one and its dialog is gone.
    expect(reopened).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledWith({ fileName: 'old (copy)', format: 'psd' });
    expect(dialogIsOpen()).toBe(false);
    // The old caller is not settled a second time.
    expect(first.settled).toHaveBeenCalledTimes(1);
  });

  it('the OLD encode FAILING settles the NEW caller with null (the failure path keeps the dialog open for a retry, so the dialog stays but its caller is already gone)', async () => {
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

    expect(reopened).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledWith(null);
    expect(dialogIsOpen()).toBe(true);
  });

  it('and that new dialog can then never report its own result: its caller was settled by the stale failure', async () => {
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
    expect(reopened).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(gates.length).toBe(2));
    await act(async () => {
      gates[1]!.resolve(new ArrayBuffer(8));
    });
    await flush();
    // The new export really ran and downloaded, yet its caller was already settled (null) by the old one, and nobody
    // is left to be told.
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledWith(null);
  });

  it('REPLACEMENT with no close: the first caller never settles', async () => {
    mount();
    const first = await startExport('old.psd');
    const second = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(second);
    });
    await flush();
    expect(first.settled).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });
});

describe('DESIRED: the new request is untouched by an old one, and an independent export still works', () => {
  it.fails('the old encode finishing leaves the new dialog open and its caller pending', async () => {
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

  it.fails('the old encode FAILING leaves the new dialog open and its caller pending', async () => {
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
  });

  it.fails(
    'after a stale completion, a second export from the new dialog resolves ITS caller with ITS own result',
    async () => {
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
    }
  );

  it.fails('a REPLACED request settles its caller once with null instead of never', async () => {
    mount();
    const first = await startExport('old.psd');
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd'));
    });
    await flush();
    expect(first.settled).toHaveBeenCalledTimes(1);
    expect(first.settled).toHaveBeenCalledWith(null);
  });

  it('CONTROL (order): when the NEW export completes first, its caller gets its own result and the old completion afterwards settles nobody twice', async () => {
    mount();
    const first = await startExport('old.psd');
    await pressEscape();
    const reopened = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(inputFor('new.psd')).then(reopened);
    });
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(gates.length).toBe(2));
    await act(async () => {
      gates[1]!.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(reopened).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledWith({ fileName: 'new (copy)', format: 'psd' });

    await act(async () => {
      first.gate.resolve(new ArrayBuffer(8));
    });
    await flush();
    expect(reopened).toHaveBeenCalledTimes(1);
    expect(first.settled).toHaveBeenCalledTimes(1);
    expect(downloadBlob).toHaveBeenCalledTimes(2);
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
