/**
 * PEWORK-1477: a second photo whose decoder scratch has just been returned is memory a refused overlay growth may now fit
 * in, so the provider asks again. Nothing is asked before that, while the scratch is still held.
 *
 * The admission module is stood in for, and the decode is held by hand. The ledger, the provider, the store and the display
 * backing module are the real ones.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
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

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  applyDisplayBacking,
  disposeDisplayBacking,
  keptDisplayScale,
  useDisplayBackingRevision,
} from '../display-backing.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';

const SIZE = { width: 4, height: 3 };
const SECOND = { width: 3, height: 2 };
const BUDGET = 1024;
const outgoingHold = {
  bytes: { photo: 0, workspace: 0 },
  commit: () => true,
  drain: () => ({ ok: true as const }),
  rollback: () => true,
};

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = { x: 0, y: 0, ...SIZE };
  const layer = createMockLayer({ id: `${documentId}-base`, name: 'a.png', order: 0, isBedrock: true, pos: frame });
  const layers = { [layer.id]: layer };
  return {
    documentId,
    history: [
      {
        id: `${documentId}-open`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    updates: {
      fileName: 'a.png',
      totalSize: SIZE,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

function Harness() {
  const [, dispatch] = useStore();
  const secondPhoto = useSecondPhotoOpen();
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('display-retry-a') })}>
        Seed A
      </button>
      <button onClick={secondPhoto.openPicker}>Add Photo</button>
    </>
  );
}

let ledger: WorkspaceMemoryLedger;
const fillers: { fail: () => void }[] = [];

beforeEach(() => {
  ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  vi.mocked(loadDocumentFile).mockReset();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ ...SECOND, close: vi.fn() }) as unknown as ImageBitmap)
  );
});

afterEach(() => {
  cleanup();
  disposeDisplayBacking();
  for (const reservation of fillers.splice(0)) {
    try {
      reservation.fail();
    } catch {
      /* already returned */
    }
  }
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
});

describe('a second photo that returns its decoder scratch', () => {
  it('asks a refused overlay growth again, and not before the scratch is returned', async () => {
    // A growth that is refused: the 3 x 3 overlays cannot be 5 x 5 with nothing free.
    const refs = [0, 1, 2].map(() => ({ current: document.createElement('canvas') }));
    applyDisplayBacking(refs, 3, 3, 1);
    const taken = ledger.tryReserve(0, ledger.snapshot().availableBytes);
    if (!taken.ok) throw new Error('could not fill the ledger');
    fillers.push(taken.reservation);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(keptDisplayScale()).toBe(1);
    const revision = renderHook(() => useDisplayBackingRevision());
    const before = revision.result.current;

    const drained = vi.fn();
    const held = reserveForHolder(new WorkspaceMemoryLedger(BUDGET), SECOND.width * SECOND.height * 4);
    if (!held.ok) throw new Error('test reservation failed');
    admissionMock.reserve.mockReset();
    admissionMock.reserve.mockResolvedValue({
      ok: true,
      ...SECOND,
      finalBytes: SECOND.width * SECOND.height * 4,
      peakExtraBytes: 0,
      pending: held.pending,
      outgoing: outgoingHold,
      scratch: { bytes: 100, held: true, drained },
      isCurrent: () => true,
    });
    let finish!: (value: { fileName: string; image: HTMLImageElement }) => void;
    vi.mocked(loadDocumentFile).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    render(
      <StoreProvider>
        <WorkspaceProvider>
          <SecondPhotoProvider>
            <Harness />
          </SecondPhotoProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png bytes'], 'b.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    expect(drained).not.toHaveBeenCalled();
    expect(revision.result.current).toBe(before);

    await act(async () => finish({ fileName: 'b.png', image: document.createElement('img') }));
    await waitFor(() => expect(drained).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(revision.result.current).toBe(before + 1));
  });
});
