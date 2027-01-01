import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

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

const surfaces = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock('../../util/document-surfaces.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/document-surfaces.ts')>();
  return {
    ...actual,
    prepareDocumentSurfaces: (...args: Parameters<typeof actual.prepareDocumentSurfaces>) => {
      const staged = actual.prepareDocumentSurfaces(...args);
      return {
        ...staged,
        cancel: () => {
          staged.cancel();
          surfaces.cancel();
        },
      };
    },
  };
});

const tickets = vi.hoisted(() => ({ wrap: undefined as undefined | ((ticket: OpenTicket) => OpenTicket) }));
vi.mock('../open-ticket.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../open-ticket.ts')>();
  return {
    ...actual,
    createOpenTicket: (...args: Parameters<typeof actual.createOpenTicket>) => {
      const ticket = actual.createOpenTicket(...args);
      return tickets.wrap?.(ticket) ?? ticket;
    },
  };
});

// Runs after a replacement has committed, so a throw here is a publication failure the store already accepted.
const textCache = vi.hoisted(() => ({ clear: vi.fn() }));
vi.mock('../../tools/text.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/text.ts')>();
  return {
    ...actual,
    clearTextRasterCache: () => {
      textCache.clear();
      actual.clearTextRasterCache();
    },
  };
});

vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { acquireHolder, reserveForHolder, type PendingHolder } from '../../engine/memory/workspace-holder-lease.ts';
import type { OpenTicket } from '../open-ticket.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { documentImportRevision, overtakeDocumentImports } from '../../hooks/useApp.ts';
import { noteDocumentRequest } from '../../hooks/document-requests.ts';
import { stubChooser } from './second-photo-chooser.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import WorkspaceCarousel from '../../components/PhotoCarousel/WorkspaceCarousel.tsx';

const FIRST_SIZE = { width: 4, height: 3 };
const SECOND_SIZE = { width: 3, height: 2 };
const outgoingHold = {
  bytes: { photo: 0, workspace: 0 },
  commit: () => true,
  drain: () => ({ ok: true as const }),
  rollback: () => true,
};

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
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  const secondPhoto = useSecondPhotoOpen();
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('photo-a', 'a.png', FIRST_SIZE) })}>
        Seed A
      </button>
      <button onClick={() => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true })}>Mark A dirty</button>
      <button onClick={() => dispatch({ type: 'PARK_LIVE_DOCUMENT' })}>Park A</button>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('photo-c', 'c.png', FIRST_SIZE) })}>
        Replace with C
      </button>
      <button disabled={!secondPhoto.available || secondPhoto.busy} onClick={secondPhoto.openPicker}>
        Add Photo
      </button>
      <button
        onClick={() => {
          // Twice before React can disable anything, as a repeated menu activation would.
          secondPhoto.openPicker();
          secondPhoto.openPicker();
        }}
      >
        Activate twice
      </button>
      <div data-testid="live-document">{store.getCurrentState().documentId}</div>
      <div data-testid="live-file">{store.getCurrentState().fileName}</div>
      <div data-testid="live-dirty">{String(store.getCurrentState().hasUnsavedChanges)}</div>
      <div data-testid="live-resolution">{String(store.getCurrentState().documentResolution)}</div>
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
    surfaces.cancel.mockReset();
    textCache.clear.mockReset();
    tickets.wrap = undefined;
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
      outgoing: outgoingHold,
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
    vi.restoreAllMocks();
  });

  it('keeps the picker unavailable when admission is off and does not decode', () => {
    admissionMock.available = false;
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    expect(screen.getByRole('button', { name: 'Add Photo' })).toBeDisabled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('opens no picker and reserves nothing in the workspace shell (PEWORK-581)', () => {
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Park A' }));
    const click = stubChooser();

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));

    expect(click).not.toHaveBeenCalled();
    // No chooser was made, so there is no element a file could arrive on.
    expect(screen.queryByTestId('second-photo-file-input')).toBeNull();
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it.each([
    ['photo.avif', 'image/avif'],
    ['photo.psd', 'image/vnd.adobe.photoshop'],
    ['photo.tif', 'image/tiff'],
    ['photo.svg', 'image/svg+xml'],
  ])('hands the importer a PNG, whatever %s claims to be (PEWORK-628)', async (name, type) => {
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a'));

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    const file = new File(['png bytes'], name, { type });
    fireEvent.change(screen.getByTestId('second-photo-file-input'), { target: { files: [file] } });

    // The photo keeps the name the user picked; only the decoder is chosen for it.
    await waitFor(() => expect(screen.getByRole('tab', { name })).toBeInTheDocument());
    const [[routed]] = vi.mocked(loadDocumentFile).mock.calls;
    expect([routed.name, routed.type, routed.size]).toEqual(['photo.png', 'image/png', file.size]);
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
    expect(loadDocumentFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'photo.png', type: 'image/png', size: file.size }),
      { isWanted: expect.any(Function) }
    );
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

  it('keeps the added photo charged until Open has closed its bitmap (PEWORK-1457)', async () => {
    const availableDuringClose: number[] = [];
    bitmapClose.mockImplementation(() => availableDuringClose.push(ledger.snapshot().availableBytes));
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png bytes'], 'second.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'second.png' })).toBeInTheDocument());

    // A replacement that keeps nothing: the added photo departs.
    fireEvent.click(screen.getByRole('button', { name: 'Replace with C' }));

    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('photo-c'));
    expect(availableDuringClose).toEqual([1024 - SECOND_SIZE.width * SECOND_SIZE.height * 4]);
    expect(ledger.snapshot().availableBytes).toBe(1024);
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
    const attach = vi.spyOn(getAssetRegistry(), 'attachDocumentRelease').mockImplementation((_id, release) => {
      release();
      return () => {};
    });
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

  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const addButton = () => screen.getByRole('button', { name: 'Add Photo' });
  const input = () => screen.getByTestId('second-photo-file-input') as HTMLInputElement;
  const pick = (name = 'b.png') =>
    fireEvent.change(input(), { target: { files: [new File(['png bytes'], name, { type: 'image/png' })] } });
  const bitmapOf = (width: number, height: number) => ({ width, height, close: bitmapClose }) as unknown as ImageBitmap;

  function seedAndPick(seeded: () => void = () => undefined) {
    const view = renderHarness();
    click('Seed A');
    click('Mark A dirty');
    seeded();
    click('Add Photo');
    pick();
    return view;
  }

  /** Holds the file decode until `finish`. */
  function holdDecode() {
    let resolve!: (value: { fileName: string; image: HTMLImageElement }) => void;
    vi.mocked(loadDocumentFile).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    return () => act(async () => resolve({ fileName: 'b.png', image: document.createElement('img') }));
  }

  /** Nothing was published: A is as it was, the charge is back and the picker works again. */
  async function expectRefused(message: string, live = 'photo-a') {
    expect(await screen.findByRole('status')).toHaveTextContent(message);
    expect(screen.getByTestId('live-document')).toHaveTextContent(live);
    expect(screen.queryByRole('tab', { name: 'b.png' })).toBeNull();
    expect(ledger.snapshot().availableBytes).toBe(1024);
    expect(addButton()).toBeEnabled();
  }

  it('publishes nothing when the live document changed while decoding', async () => {
    seedAndPick();
    const finish = holdDecode();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    click('Replace with C');
    await finish();
    await expectRefused('active photo changed', 'photo-c');
    // Refused where the loader returns, before a native bitmap is made for a photo nobody wants (PEMSG-7460).
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    expect(bitmapClose).not.toHaveBeenCalled();
  });

  it('publishes nothing when another replacement began after the pick', async () => {
    const finish = holdDecode();
    seedAndPick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    overtakeDocumentImports();
    await finish();
    await expectRefused('active photo changed');
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    expect(bitmapClose).not.toHaveBeenCalled();
  });

  it('overtakes an Open that was still decoding when the photo is published', async () => {
    const before = documentImportRevision();
    seedAndPick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(documentImportRevision()).toBeGreaterThan(before);
  });

  it('publishes nothing when an Open was asked for after the pick, even one still in its picker', async () => {
    const finish = holdDecode();
    seedAndPick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    const revision = documentImportRevision();
    noteDocumentRequest();
    await finish();
    await expectRefused('Another open or new image was started');
    // Not overtaken: that Open still applies when its file arrives.
    expect(documentImportRevision()).toBe(revision);
  });

  it('is not put off by a request made before the pick', async () => {
    noteDocumentRequest();
    seedAndPick();
    await screen.findByRole('tab', { name: 'b.png' });
  });

  it('opens a picker again after a completed add', async () => {
    seedAndPick();
    await screen.findByRole('tab', { name: 'b.png' });
    const opened = stubChooser();
    click('Add Photo');
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('keeps A and gives everything back while text is being composed', async () => {
    const finish = holdDecode();
    seedAndPick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    fireEvent.compositionStart(document.body);
    try {
      await finish();
      await expectRefused('Finish the current edit');
      expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
      expect(bitmapClose).toHaveBeenCalledTimes(1);
      expect(surfaces.cancel).toHaveBeenCalledTimes(1);
    } finally {
      fireEvent.compositionEnd(document.body);
    }
  });

  it('opens a photo whose orientation turns it a quarter turn from the header', async () => {
    const qualifiesDecoded = vi.fn(() => true);
    admissionMock.reserve.mockResolvedValue({ ...(await admissionMock.reserve()), qualifiesDecoded });
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(bitmapOf(SECOND_SIZE.height, SECOND_SIZE.width));
    seedAndPick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(screen.getByTestId('live-size')).toHaveTextContent('2x3');
    expect(qualifiesDecoded).toHaveBeenCalledWith(SECOND_SIZE.height, SECOND_SIZE.width);
  });

  it('carries the file pixels per inch onto the added photo as its resolution', async () => {
    vi.mocked(loadDocumentFile).mockResolvedValueOnce({
      fileName: 'b.png',
      image: document.createElement('img'),
      resolution: 300,
    });
    seedAndPick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(screen.getByTestId('live-resolution')).toHaveTextContent('300');
  });

  it('refuses a raster that matches the header in neither orientation', async () => {
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(bitmapOf(SECOND_SIZE.width, 4));
    seedAndPick();
    await expectRefused('did not match its PNG header');
    expect(bitmapClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is empty', 0, 0],
    ['has no numbers', Number.NaN, Number.NaN],
    ['is turned and one pixel short', SECOND_SIZE.height, SECOND_SIZE.width - 1],
  ])('refuses a raster that %s before staging it, and closes it once', async (_why, width, height) => {
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(bitmapOf(width, height));
    seedAndPick();
    await expectRefused('did not match its PNG header');
    expect(screen.getByTestId('live-file')).toHaveTextContent('a.png');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(surfaces.cancel).not.toHaveBeenCalled();
    expect(bitmapClose).toHaveBeenCalledTimes(1);
  });

  // Open defect (PEWORK-1205 owns the repair): swapped axes are accepted whether or not the file carries an
  // orientation. The case states the wanted refusal; remove `.fails` when it holds.
  it.fails('refuses a quarter turn that no orientation in the file accounts for', async () => {
    // The profile covers the turned size, so only the axes are left to refuse it.
    admissionMock.reserve.mockResolvedValue({ ...(await admissionMock.reserve()), qualifiesDecoded: () => true });
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(bitmapOf(SECOND_SIZE.height, SECOND_SIZE.width));
    seedAndPick();
    const tab = () => screen.queryByRole('tab', { name: 'b.png' });
    // Either outcome ends the wait: the photo gets its tab, or its bitmap is closed.
    await waitFor(() => expect(tab() !== null || bitmapClose.mock.calls.length > 0).toBe(true));
    expect(tab()).toBeNull();
  });

  it('does not publish when the reservation was cancelled before adoption', async () => {
    vi.mocked(globalThis.createImageBitmap).mockImplementationOnce(async () => {
      pending!.cancel();
      return bitmapOf(SECOND_SIZE.width, SECOND_SIZE.height);
    });
    seedAndPick();
    await expectRefused('cancelled');
    expect(bitmapClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['before decoding', 1],
    ['after the file was decoded', 2],
    ['immediately before native conversion', 3],
    ['after the bitmap was made', 4],
  ])('says so and gives everything back when admission lapses %s', async (_when, lapsedOnCall) => {
    let calls = 0;
    const granted = await admissionMock.reserve();
    admissionMock.reserve.mockResolvedValue({ ...granted, isCurrent: () => ++calls < lapsedOnCall });
    seedAndPick();
    await expectRefused('became unavailable');
    expect(loadDocumentFile).toHaveBeenCalledTimes(lapsedOnCall === 1 ? 0 : 1);
    expect(bitmapClose).toHaveBeenCalledTimes(lapsedOnCall === 4 ? 1 : 0);
  });

  it('opens one picker per add and recovers from a dismissed or empty one', async () => {
    renderHarness();
    click('Seed A');
    const opened = stubChooser();

    click('Add Photo');
    expect(addButton()).toBeDisabled();
    fireEvent(input(), new Event('cancel'));
    expect(addButton()).toBeEnabled();

    click('Add Photo');
    fireEvent.change(input(), { target: { files: [] } });
    expect(addButton()).toBeEnabled();
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it('opens one picker when activated twice before the next render', () => {
    renderHarness();
    click('Seed A');
    const opened = stubChooser();
    click('Activate twice');
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('publishes nothing when the user left the photo and came back while decoding', async () => {
    seedAndPick();
    await screen.findByRole('tab', { name: 'b.png' });
    const second = reserveForHolder(ledger, SECOND_SIZE.width * SECOND_SIZE.height * 4);
    if (!second.ok) throw new Error('test reservation failed');
    admissionMock.reserve.mockResolvedValue({ ...(await admissionMock.reserve()), pending: second.pending });
    const finish = holdDecode();
    vi.mocked(loadDocumentFile).mockClear();
    click('Add Photo');
    pick('late.png');
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());

    // Same active photo and document afterwards: only the activation count says the user was away.
    fireEvent.click(screen.getByRole('tab', { name: /a\.png/ }));
    await waitFor(() => expect(screen.getByTestId('live-file')).toHaveTextContent('a.png'));
    fireEvent.click(screen.getByRole('tab', { name: 'b.png' }));
    await waitFor(() => expect(screen.getByTestId('live-file')).toHaveTextContent('b.png'));
    await finish();

    expect(await screen.findByRole('status')).toHaveTextContent('active photo changed');
    expect(screen.queryByRole('tab', { name: 'late.png' })).toBeNull();
    expect(second.pending.state).not.toBe('pending');
    expect(ledger.snapshot().availableBytes).toBe(1024 - SECOND_SIZE.width * SECOND_SIZE.height * 4);
  });

  it.each([
    ['the photo is published', false],
    ['the photo is refused', true],
  ])('releases decoder scratch only once the decode has settled, when %s', async (_how, overtaken) => {
    const drained = vi.fn();
    const granted = await admissionMock.reserve();
    admissionMock.reserve.mockResolvedValue({ ...granted, scratch: { bytes: 100, held: true, drained } });
    const finish = holdDecode();
    seedAndPick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    if (overtaken) overtakeDocumentImports();
    expect(drained).not.toHaveBeenCalled();

    await finish();

    await waitFor(() => expect(drained).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('tab', { name: 'b.png' }) === null).toBe(overtaken);
  });

  const CHARGE = SECOND_SIZE.width * SECOND_SIZE.height * 4;
  const OTHER_BYTES = 100;

  function otherHolder() {
    const other = acquireHolder(ledger, {}, OTHER_BYTES);
    if (!other.ok) throw new Error('test holder failed');
    return other.lease;
  }

  function grantAgain(wrap: (pending: PendingHolder) => PendingHolder = (held) => held) {
    const next = reserveForHolder(ledger, CHARGE);
    if (!next.ok) throw new Error('test reservation failed');
    admissionMock.reserve.mockResolvedValue({
      ok: true,
      ...SECOND_SIZE,
      finalBytes: CHARGE,
      peakExtraBytes: 0,
      pending: wrap(next.pending),
      outgoing: outgoingHold,
      isCurrent: () => true,
    });
  }

  /** The ticket adopts the bitmap, then `addPhoto` declines it because text is being composed. */
  async function failAfterAdoption(inject: () => void = () => undefined) {
    const finish = holdDecode();
    // After the seed: seeding A also disposes a document, which must not take the fault.
    seedAndPick(inject);
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    fireEvent.compositionStart(document.body);
    try {
      await finish();
      await screen.findByRole('status');
    } finally {
      fireEvent.compositionEnd(document.body);
    }
  }

  /** A is as it was, `held` bytes stay charged beside the unrelated holder, and the next add works. */
  async function expectRecovered(message: string, held: number, other: { state: string }) {
    await expectRefusedKeeping(message, held);
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(other.state).toBe('active');

    tickets.wrap = undefined;
    grantAgain();
    click('Add Photo');
    pick('next.png');
    await screen.findByRole('tab', { name: 'next.png' });
    expect(ledger.snapshot().availableBytes).toBe(1024 - OTHER_BYTES - held - CHARGE);
    fireEvent.click(screen.getByRole('tab', { name: /a\.png/ }));
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a'));
    expect(screen.getByTestId('live-size')).toHaveTextContent('4x3');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
  }

  async function expectRefusedKeeping(message: string, held: number) {
    expect(await screen.findByRole('status')).toHaveTextContent(message);
    expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a');
    expect(screen.queryByRole('tab', { name: 'b.png' })).toBeNull();
    expect(addButton()).toBeEnabled();
    expect(ledger.snapshot().availableBytes).toBe(1024 - OTHER_BYTES - held);
  }

  const boom = new Error('cleanup fault');
  const fail = () => {
    throw boom;
  };

  it.each<[string, number, () => void]>([
    [
      'document disposal',
      CHARGE,
      () => {
        const registry = getAssetRegistry();
        const dispose = registry.disposeDocument.bind(registry);
        vi.spyOn(registry, 'disposeDocument').mockImplementationOnce((id) => {
          dispose(id);
          fail();
        });
      },
    ],
    ['staged surface cancel', CHARGE, () => surfaces.cancel.mockImplementationOnce(fail)],
    ['bitmap close', CHARGE, () => bitmapClose.mockImplementationOnce(fail)],
    [
      'ticket settlement',
      0,
      () => {
        tickets.wrap = (ticket) => {
          let reads = 0;
          return {
            ...ticket,
            get state() {
              // The first read after adoption is the provider's own check; the next one is cleanup's.
              if (ticket.state !== 'pending' && ++reads > 1) fail();
              return ticket.state;
            },
          };
        };
      },
    ],
  ])('recovers when %s throws after adoption', async (_step, held, inject) => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const other = otherHolder();

    await failAfterAdoption(inject);

    expect(surfaces.cancel).toHaveBeenCalledTimes(1);
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith(expect.stringContaining('Add Photo cleanup failed'), boom);
    await expectRecovered('Finish the current edit', held, other);
  });

  it('keeps the charge and records the fault when giving the charge back throws', async () => {
    const other = otherHolder();
    grantAgain((held) => ({
      ...held,
      get state() {
        return held.state;
      },
      acquire: (identity) => {
        const acquired = held.acquire(identity);
        return acquired.ok ? { ok: true, lease: { ...acquired.lease, release: fail } } : acquired;
      },
    }));
    // The reservation from `beforeEach` is not used here.
    pending!.fail();

    await failAfterAdoption();

    expect(getAssetRegistry().releaseFailures.map((failure) => failure.error)).toContain(boom);
    await expectRecovered('Finish the current edit', CHARGE, other);
  });

  it('recovers when settling a reservation that was never adopted throws', async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const other = otherHolder();
    vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('PNG decode failed.'));
    tickets.wrap = (ticket) => ({
      ...ticket,
      get state() {
        return ticket.state;
      },
      fail,
    });

    seedAndPick();

    await screen.findByRole('status');
    expect(reported).toHaveBeenCalledWith(expect.stringContaining('Add Photo cleanup failed'), boom);
    await expectRecovered('PNG decode failed.', CHARGE, other);
  });

  it('keeps the reservation while a bitmap that was never adopted will not close', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const other = otherHolder();
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(bitmapOf(SECOND_SIZE.width, 4));
    bitmapClose.mockImplementationOnce(fail);

    seedAndPick();

    await screen.findByRole('status');
    await expectRecovered('did not match its PNG header', CHARGE, other);
  });

  // Both refusals `adopt` can give a still pending reservation: the sizes disagree, or the ledger declines.
  const refusals: Array<[string, (held: PendingHolder) => PendingHolder]> = [
    ['the decoded size', (held) => ({ ...held, state: 'pending', finalBytes: CHARGE + 4 })],
    [
      'the ledger',
      (held) => ({
        ...held,
        get state() {
          return held.state;
        },
        acquire: () => ({ ok: false, code: 'over-budget', message: 'ledger refusal' }),
      }),
    ],
  ];

  /** A grant whose adoption is refused; `held` is the real reservation behind it. */
  function grantRefusing(wrap: (held: PendingHolder) => PendingHolder) {
    let held!: PendingHolder;
    grantAgain((next) => {
      held = next;
      const wrapped = wrap(next);
      return Object.defineProperty({ ...wrapped }, 'state', { get: () => next.state });
    });
    pending!.fail();
    return () => held;
  }

  it.each(refusals)('closes the bitmap before returning the charge when %s refuses adoption', async (_why, wrap) => {
    const availableDuringClose: number[] = [];
    bitmapClose.mockImplementation(() => availableDuringClose.push(ledger.snapshot().availableBytes));
    const held = grantRefusing(wrap);

    seedAndPick();

    await screen.findByRole('status');
    expect(availableDuringClose).toEqual([1024 - CHARGE]);
    expect(held().state).toBe('failed');
    expect(ledger.snapshot().availableBytes).toBe(1024);
  });

  it.each(refusals)('keeps the charge when %s refuses adoption and the bitmap will not close', async (_why, wrap) => {
    bitmapClose.mockImplementation(fail);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const held = grantRefusing(wrap);

    seedAndPick();

    await screen.findByRole('status');
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    expect(held().state).toBe('pending');
    expect(ledger.snapshot().availableBytes).toBe(1024 - CHARGE);
    held().fail();
  });

  /** The store cannot take ownership of the published bitmap, so nothing else will ever close it. */
  function refuseTracking() {
    const track = DocumentPresentationScope.prototype.trackPublished;
    vi.spyOn(DocumentPresentationScope.prototype, 'trackPublished').mockImplementation(function (
      this: DocumentPresentationScope,
      documentId,
      bitmap
    ) {
      if ((bitmap as ImageBitmap).close === bitmapClose) fail();
      track.call(this, documentId, bitmap);
    });
  }

  const departures: Array<[string, () => void, () => void]> = [
    ['it is closed', () => undefined, () => click('Close b.png')],
    ['another document replaces it', () => undefined, () => click('Replace with C')],
    ['publication had already thrown', () => textCache.clear.mockImplementationOnce(fail), () => click('Close b.png')],
  ];

  async function addUntracked(arrange: () => void) {
    renderHarness();
    click('Seed A');
    refuseTracking();
    click('Add Photo');
    arrange();
    pick();
    expect(await screen.findByRole('status')).toHaveTextContent('presentation cache could not be registered');
    expect(bitmapClose).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBe(1024 - CHARGE);
  }

  it.each(departures)(
    'closes an untracked bitmap before returning its charge when %s',
    async (_how, arrange, leave) => {
      const availableDuringClose: number[] = [];
      bitmapClose.mockImplementation(() => availableDuringClose.push(ledger.snapshot().availableBytes));
      await addUntracked(arrange);

      leave();

      await waitFor(() => expect(ledger.snapshot().availableBytes).toBe(1024));
      expect(availableDuringClose).toEqual([1024 - CHARGE]);
    }
  );

  it.each(departures)(
    'keeps the charge of an untracked bitmap that will not close when %s',
    async (_how, arrange, leave) => {
      bitmapClose.mockImplementation(fail);
      await addUntracked(arrange);

      leave();

      await waitFor(() => expect(bitmapClose).toHaveBeenCalledTimes(1));
      expect(getAssetRegistry().releaseFailures.map((failure) => failure.error)).toContain(boom);
      expect(ledger.snapshot().availableBytes).toBe(1024 - CHARGE);
    }
  );

  it('keeps the accepted photo and its charge when publication throws after the store took it', async () => {
    renderHarness();
    click('Seed A');
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    click('Add Photo');
    textCache.clear.mockImplementationOnce(fail);
    pick();

    expect(await screen.findByRole('status')).toHaveTextContent('workspace cleanup reported an error');
    expect(screen.getByRole('tab', { name: 'b.png' })).toBeInTheDocument();
    expect(screen.getByTestId('live-file')).toHaveTextContent('b.png');
    expect(bitmapClose).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBe(1024 - CHARGE);
    expect(addButton()).toBeEnabled();
  });

  it('ignores a cancel that arrives after its photo was chosen: the add goes on and nothing newer is disturbed', async () => {
    renderHarness();
    click('Seed A');
    const finishOld = holdDecode();
    click('Add Photo');
    const answered = input();
    pick('old.png');
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));

    // The chooser that produced the photo is out of service: a late event of it can neither end the add nor free the busy flag.
    fireEvent(answered, new Event('cancel'));
    click('Add Photo');

    expect(addButton()).toBeDisabled();
    expect(screen.queryByTestId('second-photo-file-input')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    await finishOld();
    expect(await screen.findByRole('tab', { name: 'old.png' })).toBeInTheDocument();
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
  });

  it('takes the message away on its own', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      admissionMock.reserve.mockResolvedValue({ ok: false, reason: 'over-budget', message: 'Not enough memory.' });
      seedAndPick();
      await screen.findByRole('status');
      await act(() => vi.advanceTimersByTimeAsync(8_000));
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the message be dismissed', async () => {
    admissionMock.reserve.mockResolvedValue({ ok: false, reason: 'over-budget', message: 'Not enough memory.' });
    seedAndPick();
    await screen.findByRole('status');
    click('Dismiss message');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
