/**
 * PEWORK-1774: File > New in the multi-photo editor opens the image beside the current photo.
 *
 * The real FileProvider and its New dialog, the store, the workspace, the provider, the admission with the test-only profile
 * and the ledger are mounted in the app's own order. Only canvas staging is wrapped, so that one test can make it fail. jsdom
 * has no pixels and no real memory: what is pinned here is what becomes of the two documents, the custody and the ledger.
 *
 * Fails if: New replaces the current photo, or changes its History, size or unsaved state; a cancelled dialog, a refusal for
 * memory or a failed staging changes anything or leaves a byte charged or the custody taken; or a third photo, which the
 * memory count cannot cover yet, replaces one instead of being refused.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const staging = vi.hoisted(() => ({ fail: false }));
vi.mock('../../util/document-surfaces.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/document-surfaces.ts')>();
  return {
    ...actual,
    prepareDocumentSurfaces: (...args: Parameters<typeof actual.prepareDocumentSurfaces>) => {
      if (staging.fail) throw new Error('no second canvas');
      return actual.prepareDocumentSurfaces(...args);
    },
  };
});

import WorkspaceCarousel from '../../components/PhotoCarousel/WorkspaceCarousel.tsx';
import {
  WorkspaceMemoryLedger,
  workspaceMemoryHasAllocation,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { NEW_LAYER_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { disposeDisplayBacking } from '../display-backing.ts';
import { blankDocument, drawBlankLayer } from '../new-document.ts';
import { pageView } from '../open-physical-scope.ts';
import { installTestOnlySecondPhotoProfile } from '../second-photo-open-admission.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { releaseWorkspaceCharge } from '../workspace-memory-charge.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

const FIRST = { width: 4, height: 3 };
const BUDGET = 1024 * 1024;
/** Every document a test had live, so that what each was charged can be returned before the next one's ledger. */
const documents = new Set<string>();
/** The mounted store: the workspace's share of the outgoing photo's charge is held under its canvas. */
let mounted: ReturnType<typeof useStore>[0] | undefined;

function Harness() {
  const [store, dispatch] = useStore();
  const { workspace } = useEditorWorkspace();
  const secondPhoto = useSecondPhotoOpen();
  const { reserveOpen } = useFile();
  const state = store.getCurrentState();
  const { sessions } = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  useEffect(() => {
    documents.add(state.documentId);
    mounted = store;
  });
  return (
    <>
      <button
        onClick={() => {
          const params = { color: '#ff0000', opacity: 1, size: FIRST, isBedrock: true as const };
          const drawn = drawBlankLayer(params, new OffscreenCanvas(FIRST.width, FIRST.height));
          const first = blankDocument(drawn, new Bitmap(FIRST.width, FIRST.height) as unknown as ImageBitmap, params);
          dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: 'photo-a',
              history: first.history,
              updates: { ...first.updates, fileName: 'a.png', toolName: 'reposition' },
            },
          });
        }}
      >
        Seed A
      </button>
      <button onClick={secondPhoto.newPhoto}>New</button>
      <button
        onClick={() => {
          const hold = reserveOpen();
          screen.getByTestId('custody').textContent = hold ? 'free' : 'taken';
          hold?.release();
        }}
      >
        Probe custody
      </button>
      <output data-testid="custody" />
      <div data-testid="live">
        {JSON.stringify({
          documentId: state.documentId,
          fileName: state.fileName,
          size: state.totalSize,
          dirty: state.hasUnsavedChanges,
          history: state.history.map((entry) => entry.id),
          actions: state.history.map((entry) => entry.actionName),
          sessions: sessions.length,
        })}
      </div>
      <WorkspaceCarousel />
    </>
  );
}

const live = () => JSON.parse(screen.getByTestId('live').textContent!);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

async function answerNewDialog(width: number, height: number) {
  await screen.findByTestId('new-image-dialog');
  fireEvent.change(screen.getByTestId('new-image-width-input'), { target: { value: String(width) } });
  fireEvent.change(screen.getByTestId('new-image-height-input'), { target: { value: String(height) } });
  await act(async () => {
    fireEvent.submit(screen.getByTestId('new-image-dialog-form'));
  });
}

/** jsdom has no ImageBitmap, and the memory count reads one by its prototype: a plain object would be refused. */
class Bitmap {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  close() {}
}

let ledger: WorkspaceMemoryLedger;

const useLedger = (budget: number) => {
  ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
};

async function renderEditor() {
  render(
    <FileProvider>
      <StoreProvider>
        <WorkspaceProvider>
          <SecondPhotoProvider>
            <Harness />
          </SecondPhotoProvider>
        </WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
  click('Seed A');
  await waitFor(() => expect(live()).toMatchObject({ documentId: 'photo-a', dirty: true, sessions: 1 }));
}

const nothingCharged = () => ({
  availableBytes: ledger.snapshot().availableBytes,
  openReservations: ledger.snapshot().openReservations,
  liveBytes: ledger.snapshot().liveBytes,
});

beforeEach(() => {
  staging.fail = false;
  vi.stubGlobal('devicePixelRatio', 1);
  vi.stubGlobal('ImageBitmap', Bitmap);
  vi.spyOn(OffscreenCanvas.prototype, 'transferToImageBitmap').mockImplementation(function (this: OffscreenCanvas) {
    return new Bitmap(this.width, this.height) as unknown as ImageBitmap;
  });
  useLedger(BUDGET);
  expect(
    installTestOnlySecondPhotoProfile({ kind: 'test-only', maxWidth: 64, maxHeight: 64, maxEncodedBytes: 1024 })
  ).toBe(true);
});

afterEach(() => {
  cleanup();
  for (const id of documents) getAssetRegistry().disposeDocument(id);
  documents.clear();
  if (mounted) releaseWorkspaceCharge({ store: mounted });
  disposeDisplayBacking();
  installTestOnlySecondPhotoProfile(null);
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('File > New beside the open photo', () => {
  it('opens the new image in its own tab and leaves the unsaved one as it was', async () => {
    await renderEditor();
    const first = live();

    click('New');
    await answerNewDialog(7, 5);

    await waitFor(() => expect(live().sessions).toBe(2));
    const second = live();
    expect(second.documentId).not.toBe('photo-a');
    expect(second).toMatchObject({ fileName: '', size: { width: 7, height: 5 }, dirty: true });
    expect(second.actions).toEqual([NEW_LAYER_ACTION]);
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    // One raster, and it is the one the ledger charged: a canvas kept beside it would be memory nothing accounts for.
    const [layer] = Object.values(mounted!.getCurrentState().layers);
    expect(layer.tmpCanvas).toBeNull();
    expect(workspaceMemoryHasAllocation(ledger, layer.bitmap!)).toBe(true);
    await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');

    fireEvent.click(screen.getByRole('tab', { name: /a\.png/ }));
    await waitFor(() => expect(live().documentId).toBe('photo-a'));
    expect(live()).toMatchObject({ fileName: 'a.png', size: FIRST, dirty: true, history: first.history });
    // The switch holds room for a moment while its canvases are replaced.
    await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
  });

  it('changes nothing when the dialog is cancelled', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();

    click('New');
    await screen.findByTestId('new-image-dialog');
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('taken');
    await act(async () => {
      fireEvent.click(screen.getByTestId('new-image-dialog-close-button'));
    });

    expect(live()).toEqual(before);
    expect(nothingCharged()).toEqual(charged);
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it('refuses, and keeps the photo, when both cannot be held in memory', async () => {
    useLedger(2_000);
    await renderEditor();
    const before = live();
    const charged = nothingCharged();

    click('New');
    await answerNewDialog(64, 64);

    expect(await screen.findByText(/Cannot create a new image: .*not enough memory/)).toBeInTheDocument();
    expect(OffscreenCanvas.prototype.transferToImageBitmap).not.toHaveBeenCalled();
    expect(live()).toEqual(before);
    await waitFor(() => expect(nothingCharged()).toEqual(charged));
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it('gives back every byte when the canvases for the new image cannot be staged', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    staging.fail = true;

    click('New');
    await answerNewDialog(7, 5);

    expect(await screen.findByText(/no second canvas/)).toBeInTheDocument();
    expect(live()).toEqual(before);
    await waitFor(() => expect(nothingCharged()).toEqual(charged));
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it('resets the canvas and gives back every byte when its pixels cannot be moved to a bitmap', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    const drawnOn: OffscreenCanvas[] = [];
    vi.mocked(OffscreenCanvas.prototype.transferToImageBitmap).mockImplementation(function (this: OffscreenCanvas) {
      drawnOn.push(this);
      throw new Error('no bitmap');
    });

    click('New');
    await answerNewDialog(7, 5);

    expect(await screen.findByText(/no bitmap/)).toBeInTheDocument();
    expect(drawnOn.map((canvas) => [canvas.width, canvas.height])).toEqual([[0, 0]]);
    expect(live()).toEqual(before);
    await waitFor(() => expect(nothingCharged()).toEqual(charged));
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it('keeps the memory charged and the custody taken while that canvas cannot be reset', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    let stuck = true;
    vi.mocked(OffscreenCanvas.prototype.transferToImageBitmap).mockImplementation(function (this: OffscreenCanvas) {
      let width = this.width;
      Object.defineProperty(this, 'width', {
        get: () => width,
        set: (next: number) => {
          if (stuck) throw new Error('the canvas would not reset');
          width = next;
        },
      });
      throw new Error('no bitmap');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    click('New');
    await answerNewDialog(7, 5);

    expect(await screen.findByText(/no bitmap/)).toBeInTheDocument();
    expect(live()).toEqual(before);
    expect(ledger.snapshot().availableBytes).toBeLessThan(charged.availableBytes);
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('taken');

    // The page retries the same receipt, and once the reset works the canvas is gone. The reservation stays until a reload,
    // as it does for a bitmap that will not close.
    stuck = false;
    act(() => {
      pageView().retryUnsettledMemory();
    });
    expect(pageView().hasUnsettledMemory()).toBe(false);
    // This ledger is left holding that reservation on purpose; let the next test install its own.
    vi.spyOn(ledger, 'snapshot').mockReturnValue({ ...ledger.snapshot(), liveAllocations: 0, openReservations: 0 });
  });

  it('refuses a third image and keeps both, while the memory of only one other can be counted', async () => {
    await renderEditor();
    click('New');
    await answerNewDialog(7, 5);
    await waitFor(() => expect(live().sessions).toBe(2));
    await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
    const before = live();

    click('New');
    await answerNewDialog(6, 6);

    expect(await screen.findByText(/Cannot create a new image/)).toBeInTheDocument();
    expect(live()).toEqual(before);
  });
});
