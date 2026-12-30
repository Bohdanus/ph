/**
 * PEWORK-1500, the memory side: the second photo's charge stays consistent with the registry and the ledger when a view step
 * fails after the store accepted a photo.
 *
 * REAL: StoreProvider, WorkspaceProvider, SecondPhotoProvider, WorkspaceCarousel, the open ticket and the memory ledger.
 * REPLACED: the admission grant, the file decode and the image bitmap. The fault is INJECTED in the sampler step of the view,
 * which both the arrival of a photo and its clean start run.
 *
 * Fails if: a fault after acceptance leaves the added photo without a tab or session, closes its bitmap or returns its charge
 * while it is open, keeps the charge after it is closed, or tells the user the photo did not open.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const admissionMock = vi.hoisted(() => ({ reserve: vi.fn() }));

vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => true,
  hasSecondPhotoOpenAdmission: () => true,
  reserveSecondPhotoOpen: (...args: unknown[]) => admissionMock.reserve(...args),
}));

vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});

const fault = vi.hoisted(() => ({ armed: false, error: new Error('injected sampler fault') }));

vi.mock('../../tools/color-sampler-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/color-sampler-store.ts')>();
  return {
    ...actual,
    restoreColorSamplers: (snapshot?: Parameters<typeof actual.restoreColorSamplers>[0]) => {
      if (fault.armed) {
        fault.armed = false;
        throw fault.error;
      }
      actual.restoreColorSamplers(snapshot);
    },
  };
});

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import WorkspaceCarousel from '../../components/PhotoCarousel/WorkspaceCarousel.tsx';

const FIRST_SIZE = { width: 4, height: 3 };
const SECOND_SIZE = { width: 3, height: 2 };
const CHARGE = SECOND_SIZE.width * SECOND_SIZE.height * 4;
const outgoingHold = {
  bytes: { photo: 0, workspace: 0 },
  commit: () => true,
  drain: () => ({ ok: true as const }),
  rollback: () => true,
};

function firstPhoto(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = { x: 0, y: 0, ...FIRST_SIZE };
  const layer = createMockLayer({ id: 'a-base', name: 'a.png', order: 0, isBedrock: true, pos: frame });
  const layers = { [layer.id]: layer };
  return {
    documentId: 'photo-a',
    history: [
      {
        id: 'photo-a-open',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: FIRST_SIZE, frame },
      },
    ],
    updates: {
      fileName: 'a.png',
      totalSize: FIRST_SIZE,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

function Harness() {
  const [store, dispatch] = useStore();
  const secondPhoto = useSecondPhotoOpen();
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: firstPhoto() })}>Seed A</button>
      <button onClick={() => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true })}>Mark A dirty</button>
      <button disabled={!secondPhoto.available || secondPhoto.busy} onClick={secondPhoto.openPicker}>
        Add Photo
      </button>
      <div data-testid="live-document">{store.getCurrentState().documentId}</div>
      <div data-testid="live-file">{store.getCurrentState().fileName}</div>
      <div data-testid="live-dirty">{String(store.getCurrentState().hasUnsavedChanges)}</div>
      <WorkspaceCarousel />
    </>
  );
}

describe('the second photo when a view step fails after the store accepted a photo', () => {
  let ledger: WorkspaceMemoryLedger;
  let bitmapClose: ReturnType<typeof vi.fn>;
  let reported: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fault.armed = false;
    admissionMock.reserve.mockReset();
    vi.mocked(loadDocumentFile).mockReset();
    ledger = new WorkspaceMemoryLedger(1024);
    bitmapClose = vi.fn();
    const reservation = reserveForHolder(ledger, CHARGE);
    if (!reservation.ok) throw new Error('test reservation failed');
    admissionMock.reserve.mockResolvedValue({
      ok: true,
      ...SECOND_SIZE,
      finalBytes: CHARGE,
      peakExtraBytes: 0,
      pending: reservation.pending,
      outgoing: outgoingHold,
      isCurrent: () => true,
    });
    vi.mocked(loadDocumentFile).mockResolvedValue({ fileName: 'b.png', image: document.createElement('img') });
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(
        async () =>
          ({ width: SECOND_SIZE.width, height: SECOND_SIZE.height, close: bitmapClose }) as unknown as ImageBitmap
      )
    );
    reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const live = () => screen.getByTestId('live-file');
  const available = () => ledger.snapshot().availableBytes;

  async function seedAndAdd() {
    render(
      <StoreProvider>
        <WorkspaceProvider>
          <SecondPhotoProvider>
            <Harness />
          </SecondPhotoProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    click('Seed A');
    click('Mark A dirty');
    await waitFor(() => expect(screen.getByTestId('live-document')).toHaveTextContent('photo-a'));
    click('Add Photo');
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png bytes'], 'b.png', { type: 'image/png' })] },
    });
  }

  it('keeps the added photo open and charged, then returns the charge when it closes', async () => {
    fault.armed = true;
    await seedAndAdd();

    // The store took the photo, so it is open and nothing is said against it; the fault is only reported.
    await screen.findByRole('tab', { name: 'b.png' });
    expect(live()).toHaveTextContent('b.png');
    expect(screen.queryByRole('status')).toBeNull();
    expect(reported).toHaveBeenCalledWith(expect.any(String), fault.error);
    expect(available()).toBe(1024 - CHARGE);
    expect(bitmapClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Add Photo' })).toBeEnabled();

    // A switch whose view step fails keeps the charge for the photo that is now parked.
    fault.armed = true;
    fireEvent.click(screen.getByRole('tab', { name: /a\.png/ }));
    await waitFor(() => expect(live()).toHaveTextContent('a.png'));
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(available()).toBe(1024 - CHARGE);
    expect(bitmapClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: 'b.png' }));
    await waitFor(() => expect(live()).toHaveTextContent('b.png'));

    // Closing it, with the neighbour's view step failing too, returns the charge once.
    fault.armed = true;
    click('Close b.png');
    await waitFor(() => expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull());
    expect(live()).toHaveTextContent('a.png');
    expect(screen.getByTestId('live-dirty')).toHaveTextContent('true');
    expect(available()).toBe(1024);
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    expect(reported.mock.calls.filter((call: unknown[]) => call[1] === fault.error)).toHaveLength(3);
  });
});
