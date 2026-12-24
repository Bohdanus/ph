import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const admissionMock = vi.hoisted(() => ({
  enabled: true,
  available: true,
  reserve: vi.fn(),
}));

vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => admissionMock.enabled,
  hasSecondPhotoOpenAdmission: () => admissionMock.available,
  reserveSecondPhotoOpen: (...args: unknown[]) => admissionMock.reserve(...args),
}));

vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type PendingHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import WorkspaceCarousel from '../../components/PhotoCarousel/WorkspaceCarousel.tsx';

const FIRST_SIZE = { width: 4, height: 3 };
const SECOND_SIZE = { width: 3, height: 2 };

function payload(documentId: string, fileName: string, size: typeof FIRST_SIZE) {
  const frame = { x: 0, y: 0, ...size };
  const layer = createMockLayer({
    id: `${documentId}-base`,
    name: fileName,
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...size },
  });
  const layers = { [layer.id]: layer };
  return {
    documentId,
    history: [
      {
        id: `${documentId}-open`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size, frame },
      },
    ],
    updates: {
      fileName,
      totalSize: size,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  } satisfies Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
}

function Harness() {
  const [store, dispatch] = useStore();
  const secondPhoto = useSecondPhotoOpen();
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('photo-a', 'a.png', FIRST_SIZE) })}>
        Seed A
      </button>
      <button onClick={() => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true })}>Mark A dirty</button>
      <button disabled={!secondPhoto.available || secondPhoto.busy} onClick={secondPhoto.openPicker}>
        Add Photo
      </button>
      <div data-testid="live-document">{store.getCurrentState().documentId}</div>
      <div data-testid="live-file">{store.getCurrentState().fileName}</div>
      <div data-testid="live-dirty">{String(store.getCurrentState().hasUnsavedChanges)}</div>
      <div data-testid="live-size">
        {store.getCurrentState().totalSize.width}x{store.getCurrentState().totalSize.height}
      </div>
      <WorkspaceCarousel />
    </>
  );
}

function renderHarness() {
  return render(
    <StoreProvider>
      <WorkspaceProvider>
        <SecondPhotoProvider>
          <Harness />
        </SecondPhotoProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
}

describe('second-photo picker integration', () => {
  let ledger: WorkspaceMemoryLedger;
  let bitmapClose: ReturnType<typeof vi.fn>;
  let pending: PendingHolder | undefined;

  beforeEach(() => {
    admissionMock.enabled = true;
    admissionMock.available = true;
    admissionMock.reserve.mockReset();
    vi.mocked(loadDocumentFile).mockReset();
    ledger = new WorkspaceMemoryLedger(1024);
    bitmapClose = vi.fn();
    const reservation = reserveForHolder(ledger, SECOND_SIZE.width * SECOND_SIZE.height * 4);
    if (!reservation.ok) throw new Error('test reservation failed');
    pending = reservation.pending;
    admissionMock.reserve.mockResolvedValue({
      ok: true,
      width: SECOND_SIZE.width,
      height: SECOND_SIZE.height,
      finalBytes: SECOND_SIZE.width * SECOND_SIZE.height * 4,
      peakExtraBytes: 0,
      pending: reservation.pending,
      isCurrent: () => true,
    });
    vi.mocked(loadDocumentFile).mockResolvedValue({
      fileName: 'second.png',
      image: document.createElement('img'),
    });
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(
        async () =>
          ({ width: SECOND_SIZE.width, height: SECOND_SIZE.height, close: bitmapClose }) as unknown as ImageBitmap
      )
    );
  });

  afterEach(() => {
    if (pending?.state === 'pending') pending.fail();
    pending = undefined;
    vi.unstubAllGlobals();
  });

  it('keeps the picker unavailable when admission is off and does not decode', () => {
    admissionMock.available = false;
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    expect(screen.getByRole('button', { name: 'Add Photo' })).toBeDisabled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('opens, switches and closes the added photo through the live workspace', async () => {
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Mark A dirty' }));

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    const input = screen.getByTestId('second-photo-file-input') as HTMLInputElement;
    const file = new File(['png bytes'], 'second.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByRole('tab', { name: 'second.png' })).toBeInTheDocument());
    expect(loadDocumentFile).toHaveBeenCalledExactlyOnceWith(file);
    expect(screen.getByTestId('live-file')).toHaveTextContent('second.png');
    expect(screen.getByTestId('live-size')).toHaveTextContent('3x2');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('false');
    expect(ledger.snapshot().availableBytes).toBe(1024 - SECOND_SIZE.width * SECOND_SIZE.height * 4);

    fireEvent.click(screen.getByRole('tab', { name: /a\.png/ }));
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a'));
    expect(screen.getByTestId('live-file')).toHaveTextContent('a.png');
    expect(screen.getByTestId('live-size')).toHaveTextContent('4x3');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');

    fireEvent.click(screen.getByRole('tab', { name: 'second.png' }));
    await waitFor(() => expect(screen.getByTestId('live-file')).toHaveTextContent('second.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Close second.png' }));
    await waitFor(() => expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull());
    expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a');
    expect(screen.getByTestId('live-file')).toHaveTextContent('a.png');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(ledger.snapshot().availableBytes).toBe(1024);
    expect(bitmapClose).toHaveBeenCalledTimes(1);
  });

  it('refuses before reading the whole file and leaves the active photo untouched', async () => {
    admissionMock.reserve.mockResolvedValue({ ok: false, reason: 'over-budget', message: 'Not enough memory.' });
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark A dirty' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png bytes'], 'rejected.png', { type: 'image/png' })] },
    });

    expect(await screen.findByRole('status')).toHaveTextContent('Not enough memory.');
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a');
    expect(screen.getByTestId('live-file')).toHaveTextContent('a.png');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(screen.queryByRole('tab', { name: 'rejected.png' })).toBeNull();
  });

  it('releases the reservation after decode failure and leaves the active photo untouched', async () => {
    vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('PNG decode failed.'));
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark A dirty' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png bytes'], 'broken.png', { type: 'image/png' })] },
    });

    expect(await screen.findByRole('status')).toHaveTextContent('PNG decode failed.');
    expect(ledger.snapshot().availableBytes).toBe(1024);
    expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a');
    expect(screen.getByTestId('live-file')).toHaveTextContent('a.png');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(screen.queryByRole('tab', { name: 'broken.png' })).toBeNull();
    expect(bitmapClose).not.toHaveBeenCalled();
  });

  it('does not publish a photo whose charge was released as it was adopted', async () => {
    // What the registry does when the document was disposed, or it shut down, before the charge arrived.
    const attach = vi
      .spyOn(getAssetRegistry(), 'attachDocumentRelease')
      .mockImplementation((_id, release) => release());
    try {
      renderHarness();
      fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
      fireEvent.click(screen.getByRole('button', { name: 'Mark A dirty' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
      fireEvent.change(screen.getByTestId('second-photo-file-input'), {
        target: { files: [new File(['png bytes'], 'late.png', { type: 'image/png' })] },
      });

      expect(await screen.findByRole('status')).toHaveTextContent('could not be kept in memory');
      expect(attach).toHaveBeenCalled();
      expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a');
      expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
      expect(screen.queryByRole('tab', { name: 'late.png' })).toBeNull();
      expect(ledger.snapshot().availableBytes).toBe(1024);
      expect(bitmapClose).toHaveBeenCalledTimes(1);
    } finally {
      attach.mockRestore();
    }
  });

  it('keeps the reservation until a decode drains after the provider unmounts', async () => {
    let finishDecode!: (value: { fileName: string; image: HTMLImageElement }) => void;
    vi.mocked(loadDocumentFile).mockReturnValueOnce(
      new Promise((resolve) => {
        finishDecode = resolve;
      })
    );
    const view = renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png bytes'], 'late.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
    expect(ledger.snapshot().availableBytes).toBe(1024 - SECOND_SIZE.width * SECOND_SIZE.height * 4);

    view.unmount();
    finishDecode({ fileName: 'late.png', image: document.createElement('img') });
    await waitFor(() => expect(ledger.snapshot().availableBytes).toBe(1024));
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
  });
});
