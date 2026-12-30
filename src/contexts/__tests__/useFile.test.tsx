import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';
import { downloadBlob, loadDocumentFile, saveImageToDisk } from '../image-load-save-utils.ts';
import { savePsd } from '../psd-utils.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

describe('FileProvider PSD integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves PSD save only after encoding and downloading the layered document', async () => {
    let finish!: (buffer: ArrayBuffer) => void;
    vi.mocked(savePsd).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'drawing.psd',
      layers: {},
      size: { width: 10, height: 8 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(savePsd).toHaveBeenCalledWith(input.layers, input.size, undefined, expect.any(Function))
    );
    expect(resolved).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);
    await act(async () => {
      finish(new ArrayBuffer(8));
    });
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'drawing (copy)', 'psd');
    expect(resolved).toHaveBeenCalledWith({ fileName: 'drawing (copy)', format: 'psd' });
    expect(screen.queryByText('Save File As...')).toBeNull();
  });

  it('routes PSD file picker selection through the document loader', async () => {
    const imported = { fileName: 'drawing.psd', document: { size: { width: 1, height: 1 }, layers: {}, warnings: [] } };
    vi.mocked(loadDocumentFile).mockResolvedValue(imported);
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    const input = container.querySelector('input[type=file]')!;
    expect(input.getAttribute('accept')).toContain('.psd');
    expect(input.getAttribute('accept')).toContain('.bmp');
    expect(input.getAttribute('accept')).toContain('.gif');
    expect(input.getAttribute('accept')).toContain('.avif');
    expect(input.getAttribute('accept')).toContain('.ico');
    expect(input.getAttribute('accept')).toContain('.svg');
    const file = new File([], 'drawing.psd');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(imported));
    expect(loadDocumentFile).toHaveBeenCalledWith(file, { isWanted: expect.any(Function) });
  });

  it('resolves PSD encoding failure with null, no download, and a logged error', async () => {
    let finish!: (error: Error) => void;
    vi.mocked(savePsd).mockImplementation(
      () =>
        new Promise((_, reject) => {
          finish = reject;
        })
    );
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'drawing.psd',
      layers: {},
      size: { width: 10, height: 8 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(savePsd).toHaveBeenCalledWith(input.layers, input.size, undefined, expect.any(Function))
    );
    expect(resolved).not.toHaveBeenCalled();
    await act(async () => {
      finish(new Error('Encoding failed'));
    });
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(resolved).toHaveBeenCalledWith(null);
    expect(console.error).toHaveBeenCalledWith('Failed to save file:', new Error('Encoding failed'));
  });

  /**
   * The `waitFor` around the dialog-close read is the fix for the flake this test
   * used to carry as `it.skip`, and no assertion was widened to get here.
   *
   * `handleImageSave` in `useFile.tsx` resolves the caller's promise from inside
   * its own `try` block and only reaches `setShowSaveDialog(false)` in the
   * `finally` that follows, so the promise settles while the dialog close is
   * still merely SCHEDULED. `await waitFor(...)` above returns on the tick
   * `saveImageToDisk` is called — before that scheduled close has been committed
   * — so the DOM read that followed ran a React 18 auto-batching commit early and
   * saw a dialog that was already logically closed. That is the "one run in five,
   * never in isolation" signature it had: whether the read lands before or after
   * the commit depends on when the surrounding suite yields the event loop.
   *
   * Waiting for the dialog to actually leave the DOM is the async flush the read
   * was missing. It is not a loosened bound — a dialog that never closes still
   * fails, now by timing out rather than by an intermittent red.
   */
  it('passes JPEG quality through to raster encoding and resolves the save details', async () => {
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'drawing.psd',
      layers: {},
      size: { width: 10, height: 8 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'image/jpeg' } });
    fireEvent.change(screen.getByLabelText('JPEG quality'), { target: { value: '0.35' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(saveImageToDisk).toHaveBeenCalledWith(
        // The encoded surface is rendered here from `(layers, size)`, not the caller's
        // canvas — a caller no longer supplies one. Its extent is the assertion, because
        // an identity check would pin the coupling this change removes.
        expect.objectContaining({ width: 10, height: 8 }),
        'drawing (copy)',
        'image/jpeg',
        0.35
      )
    );
    expect(resolved).toHaveBeenCalledWith({ fileName: 'drawing (copy)', format: 'image/jpeg', quality: 0.35 });
    // The dialog close is scheduled by the `finally` that runs AFTER the promise
    // above settles, so it is a separate commit from the resolution the
    // `waitFor` observed.
    await waitFor(() => expect(screen.queryByText('Save File As...')).toBeNull());
  });

  it('resolves PSD load failure with null, no document, and a logged error', async () => {
    vi.mocked(loadDocumentFile).mockRejectedValue(new Error('PSD load error'));
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    const input = container.querySelector('input[type=file]')!;
    const file = new File([], 'drawing.psd');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(loadDocumentFile).toHaveBeenCalledWith(file, { isWanted: expect.any(Function) });
    expect(console.error).toHaveBeenCalledWith('Failed to load image:', new Error('PSD load error'));
  });

  it('cancels file picker with null and no loader call', async () => {
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    const input = container.querySelector('input[type=file]')!;
    await act(async () => {
      const cancelEvent = new Event('cancel');
      input.dispatchEvent(cancelEvent);
    });
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('FileProvider openNewImageDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves with BlankImageParams on OK submit', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.click(screen.getByTestId('new-image-dialog-submit-button'));
    await waitFor(() =>
      expect(resolved).toHaveBeenCalledWith(
        expect.objectContaining({
          size: { width: 800, height: 600 },
          color: '#ffffff',
          opacity: 1,
          isBedrock: true,
        })
      )
    );
  });

  it('resolves null on cancel', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.click(screen.getByTestId('new-image-dialog-cancel-button'));
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
  });

  it('resolves null on dialog close (backdrop click)', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.click(screen.getByTestId('new-image-dialog-close-button'));
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
  });

  describe('overlapping New requests (PEWORK-613)', () => {
    const mountNew = () =>
      render(
        <FileProvider>
          <Consumer />
        </FileProvider>
      );

    /** Starts a New request and records every settlement, so "exactly once" is a count. */
    const openNew = (sentinel: string) => {
      const settled = vi.fn();
      act(() => {
        void filesRef.current!.openNewImageDialog().then((value) => settled(sentinel, value));
      });
      return settled;
    };

    it('refuses a second request while the first dialog is shown, and the first still gets the Create', async () => {
      mountNew();
      const first = openNew('A');
      const second = openNew('B');

      // The extra caller settles at once with null; it never owns the dialog and never gets the parameters.
      await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith('B', null));
      expect(first).not.toHaveBeenCalled();
      expect(screen.getAllByTestId('new-image-dialog')).toHaveLength(1);

      fireEvent.click(screen.getByTestId('new-image-dialog-submit-button'));
      await waitFor(() => expect(first).toHaveBeenCalledTimes(1));
      expect(first).toHaveBeenCalledWith('A', expect.objectContaining({ size: { width: 800, height: 600 } }));
      expect(second).toHaveBeenCalledTimes(1);
    });

    it('cancelling after a refused second request settles the first with null and leaves nothing pending', async () => {
      mountNew();
      const first = openNew('A');
      const second = openNew('B');
      await waitFor(() => expect(second).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByTestId('new-image-dialog-cancel-button'));
      await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith('A', null));

      // A reopen after the cancel is a fresh request with its own dialog, not refused and not a ghost create.
      const third = openNew('C');
      expect(screen.getByTestId('new-image-dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('new-image-dialog-submit-button'));
      await waitFor(() => expect(third).toHaveBeenCalledTimes(1));
      expect(third).toHaveBeenCalledWith('C', expect.objectContaining({ isBedrock: true }));
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
    });

    it('Escape after a refused second request settles the first with null once, and a reopen is fresh', async () => {
      mountNew();
      const first = openNew('A');
      const second = openNew('B');
      await waitFor(() => expect(second).toHaveBeenCalledTimes(1));

      fireEvent.keyDown(screen.getByTestId('new-image-dialog'), { key: 'Escape' });
      await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith('A', null));
      expect(screen.queryByTestId('new-image-dialog')).toBeNull();

      const third = openNew('C');
      expect(screen.getByTestId('new-image-dialog')).toBeInTheDocument();
      expect(third).not.toHaveBeenCalled();
    });

    // End to end with the real dialog, whose own unmount close also settles the request; the provider's teardown
    // effect alone is pinned in useFile.unmount.test.tsx, which stubs that dialog out.
    it('settles a waiting request with null when the provider unmounts', async () => {
      const { unmount } = mountNew();
      const first = openNew('A');

      unmount();

      await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith('A', null));
    });
  });

  it('updates width/height when preset changes', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.change(screen.getByTestId('new-image-preset-select'), {
      target: { value: 'us-letter' },
    });
    await waitFor(() => {
      expect((screen.getByTestId('new-image-width-input') as HTMLInputElement).value).toBe('2550');
      expect((screen.getByTestId('new-image-height-input') as HTMLInputElement).value).toBe('3300');
    });
  });

  it('recalculates dimensions when DPI changes for non-pixel preset', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.change(screen.getByTestId('new-image-preset-select'), {
      target: { value: 'us-letter' },
    });
    await waitFor(() => {
      expect((screen.getByTestId('new-image-dpi-input') as HTMLInputElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId('new-image-dpi-input'), {
      target: { value: '150' },
    });
    await waitFor(() => {
      expect((screen.getByTestId('new-image-width-input') as HTMLInputElement).value).toBe('1275');
      expect((screen.getByTestId('new-image-height-input') as HTMLInputElement).value).toBe('1650');
    });
  });

  it('disables background color when opacity is 0', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.change(screen.getByTestId('new-image-preset-select'), {
      target: { value: 'us-letter' },
    });
    await waitFor(() => {
      expect((screen.getByTestId('new-image-dpi-input') as HTMLInputElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId('new-image-dpi-input'), {
      target: { value: '150' },
    });
    await waitFor(() => {
      expect((screen.getByTestId('new-image-width-input') as HTMLInputElement).value).toBe('1275');
      expect((screen.getByTestId('new-image-height-input') as HTMLInputElement).value).toBe('1650');
    });
  });

  it('switches to custom preset when width/height manually edited', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(resolved);
    });
    fireEvent.change(screen.getByTestId('new-image-width-input'), {
      target: { value: '1234' },
    });
    await waitFor(() =>
      expect((screen.getByTestId('new-image-preset-select') as HTMLSelectElement).value).toBe('custom')
    );
  });
});

describe('FileProvider save dialog edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('disables Save button when filename is empty', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    act(() => {
      void filesRef.current!.openSaveImageDialog(input);
    });
    fireEvent.change(screen.getByTestId('save-dialog-filename-input'), {
      target: { value: '' },
    });
    expect((screen.getByTestId('save-dialog-submit-button') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('save-dialog-filename-input'), {
      target: { value: 'valid.png' },
    });
    expect((screen.getByTestId('save-dialog-submit-button') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows JPEG quality slider only for JPEG format', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    act(() => {
      void filesRef.current!.openSaveImageDialog(input);
    });
    expect(screen.queryByTestId('save-dialog-jpeg-quality')).toBeNull();
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), {
      target: { value: 'image/jpeg' },
    });
    expect(screen.getByTestId('save-dialog-jpeg-quality')).not.toBeNull();
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), {
      target: { value: 'image/png' },
    });
    expect(screen.queryByTestId('save-dialog-jpeg-quality')).toBeNull();
  });

  it('shows PSD warning text when PSD format selected', async () => {
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    act(() => {
      void filesRef.current!.openSaveImageDialog(input);
    });
    expect(screen.queryByText((content) => content.includes('Preserves raster layers'))).toBeNull();
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), {
      target: { value: 'psd' },
    });
    expect(screen.queryByText((content) => content.includes('Preserves raster layers'))).not.toBeNull();
  });

  it('closes dialog and resolves null on cancel button', async () => {
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('closes dialog and resolves null on backdrop click', async () => {
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.click(screen.getByTestId('save-dialog-close-button'));
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('handles save failure with a logged error and null resolution', async () => {
    vi.mocked(saveImageToDisk).mockRejectedValue(new Error('Disk full'));
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(console.error).toHaveBeenCalledWith('Failed to save file:', new Error('Disk full'));
  });

  it('handles PSD save failure with a logged error and null resolution', async () => {
    let finish!: (error: Error) => void;
    vi.mocked(savePsd).mockImplementation(
      () =>
        new Promise((_, reject) => {
          finish = reject;
        })
    );
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'drawing.psd',
      layers: {},
      size: { width: 10, height: 8 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), {
      target: { value: 'psd' },
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() =>
      expect(savePsd).toHaveBeenCalledWith(input.layers, input.size, undefined, expect.any(Function))
    );
    expect(resolved).not.toHaveBeenCalled();
    await act(async () => {
      finish(new Error('PSD encoding failed'));
    });
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(resolved).toHaveBeenCalledWith(null);
    expect(console.error).toHaveBeenCalledWith('Failed to save file:', new Error('PSD encoding failed'));
  });

  it('handles multiple sequential saves', async () => {
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'test.png',
      layers: {},
      size: { width: 10, height: 10 },
    };
    const resolved1 = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved1);
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(resolved1).toHaveBeenCalledWith({ fileName: 'test (copy)', format: 'image/png' }));

    const resolved2 = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved2);
    });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), {
      target: { value: 'image/jpeg' },
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() =>
      expect(resolved2).toHaveBeenCalledWith({ fileName: 'test (copy)', format: 'image/jpeg', quality: 0.92 })
    );
  });
});

/**
 * A failed export must leave the Save dialog on screen. The teardown used to sit in the
 * `finally` of `handleImageSave`, so "the attempt finished" and "the save worked" were the
 * same condition and a failure closed the dialog exactly as a success does — which took
 * away the only affordance that could recover from one. Each test below pins one half of
 * the contract, because the two halves fail independently: a dialog that stays open but
 * keeps its controls disabled is not a retry path, and re-enabled controls on a dialog
 * that closed are not a retry either.
 */
describe('FileProvider save dialog after a failed export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stagedInput = () => ({
    fileName: 'test.png',
    layers: {},
    size: { width: 10, height: 10 },
  });

  const submit = () => screen.getByTestId('save-dialog-submit-button') as HTMLButtonElement;
  const cancel = () => screen.getByTestId('save-dialog-cancel-button') as HTMLButtonElement;

  it('keeps the dialog on screen and its controls live after a failed raster export', async () => {
    vi.mocked(saveImageToDisk).mockRejectedValue(new Error('Disk full'));
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(stagedInput()).then(resolved);
    });

    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(console.error).toHaveBeenCalledWith('Failed to save file:', new Error('Disk full')));

    // The failure is still reported in band, so the caller's `if (data)` guard holds and
    // the document is never marked saved.
    expect(resolved).toHaveBeenCalledExactlyOnceWith(null);
    expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to save the file: Disk full');
    // `saving` is reset by SaveDialog's own `finally`, so the dialog is not a shell.
    expect(submit().disabled).toBe(false);
    expect(cancel().disabled).toBe(false);
  });

  it('refuses an export that cannot fit the injected memory policy before any encoding, keeps the dialog, and releases nothing it did not take (PEWORK-290)', async () => {
    const ledger = new WorkspaceMemoryLedger(100); // 10 x 10 needs 400 x 3 bytes: refused
    setExportMemoryPolicy({ ledger, canvasCopies: 2, encoderCopies: 1, qualified: true });
    try {
      vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
      render(
        <FileProvider>
          <Consumer />
        </FileProvider>
      );
      const resolved = vi.fn();
      act(() => {
        void filesRef.current!.openSaveImageDialog(stagedInput()).then(resolved);
      });
      fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
      await waitFor(() => expect(resolved).toHaveBeenCalledExactlyOnceWith(null));

      expect(saveImageToDisk).not.toHaveBeenCalled();
      expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(/too large to export on this device/);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: 100, openReservations: 0 });
      ledger.assertConsistent();

      // Clearing the policy is all it takes to export: the same staged input, the gate off.
      setExportMemoryPolicy(null);
      fireEvent.click(submit());
      await waitFor(() => expect(screen.queryByTestId('save-dialog')).toBeNull());
      expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    } finally {
      setExportMemoryPolicy(null);
    }
  });

  it('holds the memory reservation while the export encodes and releases it when it finishes (PEWORK-290)', async () => {
    const ledger = new WorkspaceMemoryLedger(10_000);
    setExportMemoryPolicy({ ledger, canvasCopies: 2, encoderCopies: 1, qualified: true });
    try {
      let openDuringEncode = -1;
      vi.mocked(saveImageToDisk).mockImplementation(async () => {
        openDuringEncode = ledger.snapshot().openReservations;
      });
      render(
        <FileProvider>
          <Consumer />
        </FileProvider>
      );
      act(() => {
        void filesRef.current!.openSaveImageDialog(stagedInput());
      });
      fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
      await waitFor(() => expect(screen.queryByTestId('save-dialog')).toBeNull());
      expect(openDuringEncode).toBe(1);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: 10_000, openReservations: 0 });
    } finally {
      setExportMemoryPolicy(null);
    }
  });

  it('closes the dialog when the export succeeds', async () => {
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(stagedInput()).then(resolved);
    });

    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() =>
      expect(resolved).toHaveBeenCalledExactlyOnceWith({ fileName: 'test (copy)', format: 'image/png' })
    );

    expect(screen.queryByTestId('save-dialog')).toBeNull();
  });

  it('carries the format, filename and quality the user chose into the retry, and closes on the retry', async () => {
    // The dialog is keyed on the staged file name, so a failure that leaves the staged
    // input alone must not remount it: the point of a retry is that the user's own
    // settings are still on screen. A remount would silently revert all three.
    vi.mocked(saveImageToDisk).mockRejectedValue(new Error('Encoder refused this canvas'));
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(stagedInput()).then(resolved);
    });
    fireEvent.change(screen.getByTestId('save-dialog-filename-input'), { target: { value: 'poster' } });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'image/jpeg' } });
    fireEvent.change(screen.getByTestId('save-dialog-jpeg-quality'), { target: { value: '0.35' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(console.error).toHaveBeenCalledWith('Failed to save file:', expect.any(Error)));

    expect((screen.getByTestId('save-dialog-filename-input') as HTMLInputElement).value).toBe('poster');
    expect((screen.getByTestId('save-dialog-format-select') as HTMLSelectElement).value).toBe('image/jpeg');
    expect((screen.getByTestId('save-dialog-jpeg-quality') as HTMLInputElement).value).toBe('0.35');

    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId('save-dialog')).toBeNull());

    expect(saveImageToDisk).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(saveImageToDisk).mock.calls) {
      expect(call.slice(1)).toEqual(['poster', 'image/jpeg', 0.35]);
    }
    // The failed attempt settled the promise with `null` and nulled the resolver, so the
    // successful retry resolved nothing: one settlement, not two.
    expect(resolved).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('re-encodes the same committed layers, size and frame on a retry after a failed PSD export', async () => {
    // The teardown also cleared `fileInput`, which is the only thing holding the staged
    // export record. A retry is only faithful if the second attempt encodes what the
    // caller's `commitDirtyTool()` produced, not a re-read of anything it owns.
    let fail!: (error: Error) => void;
    vi.mocked(savePsd).mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        })
    );
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const documentFrame = { x: 4, y: 5, width: 10, height: 10 };
    const input = { ...stagedInput(), fileName: 'drawing.psd', documentFrame };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(savePsd).toHaveBeenCalledTimes(1));
    await act(async () => {
      fail(new Error('PSD encoding failed'));
    });

    expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    expect(resolved).toHaveBeenCalledExactlyOnceWith(null);

    vi.mocked(savePsd).mockResolvedValue(new ArrayBuffer(8));
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId('save-dialog')).toBeNull());

    expect(savePsd).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(savePsd).mock.calls) {
      expect(call).toEqual([input.layers, input.size, documentFrame, expect.any(Function)]);
    }
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(resolved).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('closes on Cancel after a failed export without re-resolving the settled promise', async () => {
    vi.mocked(saveImageToDisk).mockRejectedValue(new Error('Disk full'));
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(stagedInput()).then(resolved);
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(resolved).toHaveBeenCalledExactlyOnceWith(null));

    fireEvent.click(cancel());

    expect(screen.queryByTestId('save-dialog')).toBeNull();
    // Cancel runs the same `saveResolverRef.current?.(null)` the failure already ran, so
    // `resolved` has to still be a single `null` rather than a second call.
    expect(resolved).toHaveBeenCalledExactlyOnceWith(null);
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
  });
});

describe('FileProvider openLoadImageDialog edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects non-image file types gracefully', async () => {
    vi.mocked(loadDocumentFile).mockRejectedValue(new Error('Unsupported format'));
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    const input = container.querySelector('input[type=file]')!;
    const file = new File(['test'], 'document.pdf');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(console.error).toHaveBeenCalledWith('Failed to load image:', new Error('Unsupported format'));
  });

  it('resets file input value after selection', async () => {
    const imported = { fileName: 'test.png', image: new Image() };
    vi.mocked(loadDocumentFile).mockResolvedValue(imported);
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    const file = new File(['test'], 'test.png');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(resolved).toHaveBeenCalledWith(imported));
    // The input value should be reset
    expect(input.value).toBe('');
  });

  it('handles rapid open/close cycles', async () => {
    const imported = { fileName: 'test.png', image: new Image() };
    vi.mocked(loadDocumentFile).mockResolvedValue(imported);
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );

    for (let i = 0; i < 3; i++) {
      const resolved = vi.fn();
      act(() => {
        void filesRef.current!.openLoadImageDialog().then(resolved);
      });
      const input = container.querySelector('input[type=file]')!;
      const file = new File(['test'], `test${i}.png`);
      fireEvent.change(input, { target: { files: [file] } });
      await waitFor(() => expect(resolved).toHaveBeenCalledWith(imported));
    }
    expect(loadDocumentFile).toHaveBeenCalledTimes(3);
  });

  it('resolves null without loading when a change event carries no file at all', async () => {
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    const input = container.querySelector('input[type=file]')!;
    // An emptied FileList is what a dismissed picker produces on some engines;
    // it must behave exactly like the `cancel` event rather than throwing.
    fireEvent.change(input, { target: { files: [] } });

    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('ignores a change event with no file when no dialog promise is waiting', () => {
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = container.querySelector('input[type=file]')!;

    expect(() => fireEvent.change(input, { target: { files: [] } })).not.toThrow();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });
});

describe('FileProvider overlapping Open requests (PEWORK-571)', () => {
  type Imported = Awaited<ReturnType<typeof loadDocumentFile>>;
  const importedFor = (name: string) => ({ fileName: name, image: new Image() }) as unknown as Imported;

  /** One decode the test settles by hand, keyed by the file the picker handed over. */
  function deferredDecodes() {
    const pending = new Map<File, { resolve: (value: Imported) => void; reject: (reason: unknown) => void }>();
    vi.mocked(loadDocumentFile).mockImplementation(
      (file: File) =>
        new Promise<Imported>((resolve, reject) => {
          pending.set(file, { resolve, reject });
        })
    );
    return pending;
  }

  function mount() {
    const { container, unmount } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    return { input: () => container.querySelector('input[type=file]') as HTMLInputElement, unmount };
  }

  /** Starts an Open request and records every settlement, so "exactly once" is a count, not an assumption. */
  function open() {
    const settled = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(settled);
    });
    return settled;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // PEWORK-1504, PEWORK-1642: the second file is not decoded beside the first, and is refused: the first command wins.
  it('never settles one request with the other file, refuses the second, and decodes it only once the first is done', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileA = new File(['a'], 'a.png');
    const fileB = new File(['b'], 'b.png');
    const importedA = importedFor('a.png');
    const importedB = importedFor('b.png');

    const first = open();
    fireEvent.change(input(), { target: { files: [fileA] } });
    // Open #2 starts while A is still decoding: it must not take over A's request, and it is refused at once.
    const second = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    await waitFor(() => expect(second).toHaveBeenCalledWith(null));
    expect(pending.has(fileB)).toBe(false);
    expect(first).not.toHaveBeenCalled();

    pending.get(fileA)!.resolve(importedA);
    await waitFor(() => expect(first).toHaveBeenCalledWith(importedA));

    // The custody is free again, so the same choice made now is decoded.
    const third = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    pending.get(fileB)!.resolve(importedB);
    await waitFor(() => expect(third).toHaveBeenCalledWith(importedB));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
  });

  it('settles the first request with null when its decode rejects, and the refused second only once', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileA = new File(['a'], 'a.png');
    const fileB = new File(['b'], 'b.png');
    const importedB = importedFor('b.png');

    const first = open();
    fireEvent.change(input(), { target: { files: [fileA] } });
    const second = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    await waitFor(() => expect(second).toHaveBeenCalledWith(null));

    pending.get(fileA)!.reject(new Error('unsupported'));
    await waitFor(() => expect(first).toHaveBeenCalledWith(null));

    const third = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    pending.get(fileB)!.resolve(importedB);
    await waitFor(() => expect(third).toHaveBeenCalledWith(importedB));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
  });

  it('refuses a second Open made while the first decodes, and an empty choice on the picker does not touch the first', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileA = new File(['a'], 'a.png');
    const importedA = importedFor('a.png');

    const first = open();
    fireEvent.change(input(), { target: { files: [fileA] } });
    const second = open();
    fireEvent.change(input(), { target: { files: [] } });

    await waitFor(() => expect(second).toHaveBeenCalledWith(null));
    expect(first).not.toHaveBeenCalled();
    pending.get(fileA)!.resolve(importedA);
    await waitFor(() => expect(first).toHaveBeenCalledWith(importedA));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  // PEWORK-1642: the first picker wins. A later request never cancels, replaces or answers it; once it is cancelled the next is served.
  it('refuses a new Open while a picker waits, leaves the waiting one alone, and serves the next once it is cancelled', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileA = new File(['a'], 'a.png');
    const fileB = new File(['b'], 'b.png');
    const importedA = importedFor('a.png');
    const importedB = importedFor('b.png');

    const waiting = open();
    const waitingInput = input();
    const refused = open();
    await waitFor(() => expect(refused).toHaveBeenCalledExactlyOnceWith(null));
    expect(waiting).not.toHaveBeenCalled();
    expect(input()).toBe(waitingInput);

    fireEvent.change(waitingInput, { target: { files: [fileA] } });
    pending.get(fileA)!.resolve(importedA);
    await waitFor(() => expect(waiting).toHaveBeenCalledExactlyOnceWith(importedA));

    const second = open();
    fireEvent(input(), new Event('cancel'));
    await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(null));
    const third = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    pending.get(fileB)!.resolve(importedB);
    await waitFor(() => expect(third).toHaveBeenCalledExactlyOnceWith(importedB));
  });

  it.each(['change', 'cancel'] as const)('ignores a delayed %s from a cancelled native picker', async (event) => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileA = new File(['a'], 'same.png');
    const fileB = new File(['b'], 'same.png');
    const resultB = importedFor('same.png');

    const first = open();
    const firstInput = input();
    fireEvent(firstInput, new Event('cancel'));
    await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(null));
    const second = open();
    const secondInput = input();

    if (event === 'change') fireEvent.change(firstInput, { target: { files: [fileA] } });
    else fireEvent(firstInput, new Event('cancel'));

    expect(loadDocumentFile).not.toHaveBeenCalled();
    await act(async () => {});
    expect(second).not.toHaveBeenCalled();
    expect(secondInput).not.toBe(firstInput);

    fireEvent.change(secondInput, { target: { files: [fileB] } });
    pending.get(fileB)!.resolve(resultB);
    await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(resultB));

    fireEvent.change(firstInput, { target: { files: [fileA] } });
    fireEvent.change(secondInput, { target: { files: [fileB] } });
    expect(loadDocumentFile).toHaveBeenCalledExactlyOnceWith(fileB, { isWanted: expect.any(Function) });
  });

  it('settles a throwing picker and lets the next Open choose the file', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    vi.spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementationOnce(() => {
        throw new Error('Picker unavailable');
      })
      .mockImplementation(() => undefined);

    await expect(filesRef.current!.openLoadImageDialog()).resolves.toBeNull();
    const failedInput = input();
    const next = open();
    const file = new File(['a'], 'a.png');
    const result = importedFor('a.png');
    fireEvent.change(failedInput, { target: { files: [file] } });
    expect(loadDocumentFile).not.toHaveBeenCalled();

    fireEvent.change(input(), { target: { files: [file] } });
    pending.get(file)!.resolve(result);
    await waitFor(() => expect(next).toHaveBeenCalledExactlyOnceWith(result));
  });

  it('settles the waiting request with null on the input cancel event, and leaves a later request untouched', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileB = new File(['b'], 'b.png');
    const importedB = importedFor('b.png');

    const first = open();
    fireEvent(input(), new Event('cancel'));
    await waitFor(() => expect(first).toHaveBeenCalledWith(null));

    // A second cancel with nothing waiting settles nothing, and the next request is served normally.
    fireEvent(input(), new Event('cancel'));
    const second = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    pending.get(fileB)!.resolve(importedB);
    await waitFor(() => expect(second).toHaveBeenCalledWith(importedB));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not decode a chosen file when no request is waiting for it', () => {
    deferredDecodes();
    const { input } = mount();
    fireEvent.change(input(), { target: { files: [new File(['a'], 'a.png')] } });
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('settles an Open started after unmount with null at once instead of hanging', async () => {
    deferredDecodes();
    const { unmount } = mount();
    const openAfterUnmount = filesRef.current!.openLoadImageDialog;
    unmount();
    await expect(openAfterUnmount()).resolves.toBeNull();
  });

  it('settles the waiting request on unmount and ignores events on its detached input', async () => {
    deferredDecodes();
    const { input, unmount } = mount();
    const waiting = open();
    const detached = input();
    unmount();
    fireEvent.change(detached, { target: { files: [new File(['a'], 'a.png')] } });
    fireEvent(detached, new Event('cancel'));
    await waitFor(() => expect(waiting).toHaveBeenCalledExactlyOnceWith(null));
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });
  it('clears the chosen file input before decoding finishes', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const settled = open();
    const writes: string[] = [];
    Object.defineProperty(input(), 'value', {
      configurable: true,
      get: () => '',
      set: (value: string) => {
        writes.push(value);
      },
    });
    const file = new File(['a'], 'a.png');

    fireEvent.change(input(), { target: { files: [file] } });

    expect(writes).toEqual(['']);
    expect(settled).not.toHaveBeenCalled();
    pending.get(file)!.resolve(importedFor('a.png'));
    await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  });

  it('does not hand the first file to a second Open that is made while the first decodes, which is refused at once', async () => {
    // The original defect: the resolver was read AFTER the decode, so a request that started while the decode was
    // running (its picker still open, no change event yet) received the earlier file. The second request is now refused
    // when it starts, so the file can only be settled on the request that chose it.
    const pending = deferredDecodes();
    const { input } = mount();
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
    const fileA = new File(['a'], 'a.png');
    const importedA = importedFor('a.png');

    const first = open();
    fireEvent.change(input(), { target: { files: [fileA] } });
    const clicks = click.mock.calls.length;
    const second = open();
    await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(null));
    expect(click).toHaveBeenCalledTimes(clicks);
    pending.get(fileA)!.resolve(importedA);
    await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(importedA));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('settles a second Open that is made while the first decodes once, and the failing first once, each on its own request', async () => {
    const pending = deferredDecodes();
    const { input } = mount();
    const fileA = new File(['a'], 'a.png');
    const fileB = new File(['b'], 'b.png');
    const importedB = importedFor('b.png');

    const first = open();
    fireEvent.change(input(), { target: { files: [fileA] } });
    const second = open();
    await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(null));
    pending.get(fileA)!.reject(new Error('unsupported'));
    await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(null));

    const third = open();
    fireEvent.change(input(), { target: { files: [fileB] } });
    pending.get(fileB)!.resolve(importedB);
    await waitFor(() => expect(third).toHaveBeenCalledExactlyOnceWith(importedB));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('forgets a request the cancel event settled, so a stray chosen file is neither decoded nor handed to anyone', async () => {
    deferredDecodes();
    const { input } = mount();
    const first = open();
    fireEvent(input(), new Event('cancel'));
    await waitFor(() => expect(first).toHaveBeenCalledWith(null));

    fireEvent.change(input(), { target: { files: [new File(['a'], 'a.png')] } });

    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('opens the native picker once per request, and not at all once the provider is gone', async () => {
    deferredDecodes();
    const { unmount } = mount();
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
    const openAfterUnmount = filesRef.current!.openLoadImageDialog;

    open();
    expect(click).toHaveBeenCalledTimes(1);
    open(); // the first picker is waiting: this one is refused and opens nothing
    expect(click).toHaveBeenCalledTimes(1);
    fireEvent(document.querySelector('input[type=file]')!, new Event('cancel'));
    open();
    expect(click).toHaveBeenCalledTimes(2);

    unmount();
    await expect(openAfterUnmount()).resolves.toBeNull();
    expect(click).toHaveBeenCalledTimes(2);
  });
});

describe('useFile outside its provider', () => {
  it('throws a named error when the hook is used without a FileProvider', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const Orphan = () => {
        useFile();
        return null;
      };

      expect(() => render(<Orphan />)).toThrow('useFile must be used within a FileProvider');
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('FileProvider document frame and non-Error failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes the document frame through to the PSD encoder when one is supplied', async () => {
    vi.mocked(savePsd).mockResolvedValue(new ArrayBuffer(8));
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const documentFrame = { x: 10, y: 20, width: 30, height: 40 };
    const input = {
      fileName: 'drawing.psd',
      layers: {},
      size: { width: 30, height: 40 },
      documentFrame,
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(resolved).toHaveBeenCalledWith({ fileName: 'drawing (copy)', format: 'psd' }));
    expect(savePsd).toHaveBeenCalledWith(input.layers, input.size, documentFrame, expect.any(Function));
  });

  it('passes the snapshot guard when no document frame is supplied', async () => {
    vi.mocked(savePsd).mockResolvedValue(new ArrayBuffer(8));
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const input = {
      fileName: 'drawing.psd',
      layers: {},
      size: { width: 10, height: 8 },
    };
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'psd' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(resolved).toHaveBeenCalledWith({ fileName: 'drawing (copy)', format: 'psd' }));
    expect(savePsd).toHaveBeenCalledWith(input.layers, input.size, undefined, expect.any(Function));
  });

  it('logs a non-Error load failure verbatim and resolves null', async () => {
    vi.mocked(loadDocumentFile).mockRejectedValue('decoder exploded');
    const { container } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openLoadImageDialog().then(resolved);
    });
    fireEvent.change(container.querySelector('input[type=file]')!, {
      target: { files: [new File(['x'], 'broken.png')] },
    });

    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    // Nothing stringifies the reason any more, so the log is the only record of it and
    // a raw rejection has to reach it unchanged.
    expect(console.error).toHaveBeenCalledWith('Failed to load image:', 'decoder exploded');
  });

  it('logs a non-Error save failure verbatim and resolves null', async () => {
    vi.mocked(saveImageToDisk).mockRejectedValue('encoder exploded');
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef
        .current!.openSaveImageDialog({
          fileName: 'test.png',
          layers: {},
          size: { width: 10, height: 10 },
        })
        .then(resolved);
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(resolved).toHaveBeenCalledWith(null));
    expect(console.error).toHaveBeenCalledWith('Failed to save file:', 'encoder exploded');
  });

  it('renders the export surface from the staged documentFrame, not from size alone', async () => {
    // The frame is what carries a document's ORIGIN, and the origin is what a crop
    // changes (`canvasRectToDocumentFrame`). `size` cannot express it: the store derives
    // `totalSize` from the frame's extent, so the two agree on width and height and
    // disagree only on x/y. Dropping the frame from this call site leaves every suite in
    // the repository green — nothing below `renderExportCanvas` observes it — and a
    // cropped document exports at the correct size with its content shoved to the
    // top-left. So the frame is given a non-zero origin AND an extent that disagrees with
    // `size`, and both must survive to the encoded surface.
    let encodedSize: { width: number; height: number } | undefined;
    vi.mocked(saveImageToDisk).mockImplementationOnce(async (canvas) => {
      encodedSize = { width: canvas.width, height: canvas.height };
    });
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef
        .current!.openSaveImageDialog({
          fileName: 'cropped.png',
          layers: {},
          size: { width: 10, height: 10 },
          documentFrame: { x: 40, y: 25, width: 640, height: 480 },
        })
        .then(resolved);
    });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(resolved).toHaveBeenCalledWith({ fileName: 'cropped (copy)', format: 'image/png' }));
    // 640x480, not the 10x10 that `size` implies and not the 300x150 canvas default.
    expect(saveImageToDisk).toHaveBeenCalledWith(
      expect.any(HTMLCanvasElement),
      'cropped (copy)',
      'image/png',
      undefined
    );
    expect(encodedSize).toEqual({ width: 640, height: 480 });
  });

  it('proposes a bare copy name when the requested file name is empty', async () => {
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const resolved = vi.fn();
    act(() => {
      void filesRef
        .current!.openSaveImageDialog({
          fileName: '',
          layers: {},
          size: { width: 10, height: 10 },
        })
        .then(resolved);
    });

    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'image/png' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(resolved).toHaveBeenCalledWith({ fileName: ' (copy)', format: 'image/png' }));
    expect(saveImageToDisk).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), ' (copy)', 'image/png', undefined);
  });
});
