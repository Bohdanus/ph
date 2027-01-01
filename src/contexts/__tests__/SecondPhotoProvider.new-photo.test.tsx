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
/** What the seeded photo's workspace holds on the internal clipboard. */
const seed = vi.hoisted(() => ({ clipboard: null as unknown }));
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
import { beginAutosaveActivity } from '../autosave-activity.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { disposeDisplayBacking } from '../display-backing.ts';
import { noteDocumentRequest } from '../../hooks/document-requests.ts';
import { blankDocument, drawBlankLayer } from '../new-document.ts';
import { pageView } from '../open-physical-scope.ts';
import { installTestOnlySecondPhotoProfile } from '../second-photo-open-admission.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { releaseWorkspaceCharge } from '../workspace-memory-charge.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';
import { stubChooser } from './second-photo-chooser.ts';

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
              updates: {
                ...first.updates,
                fileName: 'a.png',
                toolName: 'reposition',
                selectionClipboard: seed.clipboard as never,
              },
            },
          });
        }}
      >
        Seed A
      </button>
      <button onClick={secondPhoto.newPhoto}>New</button>
      <button onClick={secondPhoto.openPicker}>Add</button>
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

/** Ends the autosave a test left running, so that it cannot refuse the next one's New. */
let endAutosave: (() => void) | undefined;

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
  seed.clipboard = null;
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
  vi.useRealTimers();
  endAutosave?.();
  endAutosave = undefined;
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

  /** Makes the canvas's `axis` refuse to be set while `stuck.on`, so that its reset cannot be confirmed. */
  function holdAxis(canvas: OffscreenCanvas, axis: 'width' | 'height', stuck: { on: boolean }): void {
    let size = canvas[axis];
    Object.defineProperty(canvas, axis, {
      configurable: true,
      get: () => size,
      set: (next: number) => {
        if (stuck.on) throw new Error('the canvas would not reset');
        size = next;
      },
    });
  }

  it.each(['width', 'height'] as const)(
    'keeps everything charged while the %s of that canvas will not reset, and returns it once a retry frees it',
    async (axis) => {
      await renderEditor();
      const before = live();
      const charged = nothingCharged();
      const stuck = { on: true };
      const transfer = vi.mocked(OffscreenCanvas.prototype.transferToImageBitmap);
      transfer.mockImplementationOnce(function (this: OffscreenCanvas) {
        holdAxis(this, axis, stuck);
        throw new Error('no bitmap');
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      click('New');
      await answerNewDialog(7, 5);

      expect(await screen.findByText(/no bitmap/)).toBeInTheDocument();
      expect(live()).toEqual(before);
      const held = nothingCharged();
      expect(held.openReservations).toBeGreaterThan(0);
      expect(held.availableBytes).toBeLessThan(charged.availableBytes);

      // A New asked for meanwhile starts nothing: it reads no pixels, takes no room and changes neither photo.
      click('New');
      await answerNewDialog(6, 6);
      await waitFor(() => expect(screen.queryByTestId('new-image-dialog')).not.toBeInTheDocument());
      expect(transfer).toHaveBeenCalledTimes(1);
      expect(live()).toEqual(before);

      // A later command retries the same receipt: while the reset still fails nothing is credited.
      act(() => {
        pageView().retryUnsettledMemory();
      });
      expect(nothingCharged()).toEqual(held);

      // The next ordinary New drives the retry itself: the old one's memory comes back and this one opens. Nothing left
      // over can hide: the ledger would refuse to be replaced after the test.
      stuck.on = false;
      click('New');
      await answerNewDialog(7, 5);
      await waitFor(() => expect(live().sessions).toBe(2));
      expect(pageView().hasUnsettledMemory()).toBe(false);
      await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
      click('Probe custody');
      expect(screen.getByTestId('custody').textContent).toBe('free');
    }
  );

  it('returns the refused New exactly to where the ledger was once its canvas is freed', async () => {
    await renderEditor();
    const charged = nothingCharged();
    const stuck = { on: true };
    vi.mocked(OffscreenCanvas.prototype.transferToImageBitmap).mockImplementationOnce(function (this: OffscreenCanvas) {
      holdAxis(this, 'width', stuck);
      throw new Error('no bitmap');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click('New');
    await answerNewDialog(7, 5);
    expect(await screen.findByText(/no bitmap/)).toBeInTheDocument();
    // The custody went back with this one, so its memory warning is a passing message.
    expect(screen.getByText(/could not be confirmed freed/)).toBeInTheDocument();
    await act(async () => void (await vi.advanceTimersByTimeAsync(8_100)));
    expect(screen.queryByText(/could not be confirmed freed/)).toBeNull();

    stuck.on = false;
    act(() => {
      pageView().retryUnsettledMemory();
    });

    expect(nothingCharged()).toEqual(charged);
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it('opens the new image when the canvas was freed although its reset reported an error', async () => {
    await renderEditor();
    const moved = vi.mocked(OffscreenCanvas.prototype.transferToImageBitmap).getMockImplementation()!;
    vi.mocked(OffscreenCanvas.prototype.transferToImageBitmap).mockImplementation(function (this: OffscreenCanvas) {
      const bitmap = moved.call(this);
      let width = this.width;
      Object.defineProperty(this, 'width', {
        get: () => width,
        set: (next: number) => {
          width = next;
          throw new Error('reported after the reset');
        },
      });
      return bitmap;
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    click('New');
    await answerNewDialog(7, 5);

    await waitFor(() => expect(live().sessions).toBe(2));
    expect(logged.mock.calls.some(([message]) => String(message).includes('its reset reported an error'))).toBe(true);
    await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it.each(['constructor', 'context', 'fill'] as const)(
    'gives back every byte when the canvas fails at its %s',
    async (step) => {
      await renderEditor();
      const before = live();
      const charged = nothingCharged();
      const made: OffscreenCanvas[] = [];
      const Canvas = OffscreenCanvas;
      const getContext = Canvas.prototype.getContext;
      if (step === 'constructor') {
        vi.stubGlobal(
          'OffscreenCanvas',
          class extends Canvas {
            constructor(width: number, height: number) {
              if (width === 7 && height === 5) throw new Error('canvas constructor failed');
              super(width, height);
            }
          }
        );
      } else {
        vi.spyOn(Canvas.prototype, 'getContext').mockImplementation(function (this: OffscreenCanvas, ...args) {
          const context = Reflect.apply(getContext, this, args) as OffscreenCanvasRenderingContext2D;
          if (this.width !== 7 || this.height !== 5) return context;
          made.push(this);
          if (step === 'context') throw new Error('canvas context failed');
          vi.spyOn(context, 'fillRect').mockImplementation(() => {
            throw new Error('canvas fill failed');
          });
          return context;
        });
      }
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      click('New');
      await answerNewDialog(7, 5);

      expect(await screen.findByText(new RegExp(`canvas ${step} failed`))).toBeInTheDocument();
      expect(made.map((canvas) => [canvas.width, canvas.height])).toEqual(step === 'constructor' ? [] : [[0, 0]]);
      expect(live()).toEqual(before);
      await waitFor(() => expect(nothingCharged()).toEqual(charged));
      click('Probe custody');
      expect(screen.getByTestId('custody').textContent).toBe('free');
    }
  );

  it('allocates nothing when settling an older canvas ends what this New was asked for', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    const registry = getAssetRegistry();
    const generationOf = registry.getDocumentGeneration.bind(registry);
    let tries = 0;
    // Debt that appears once this New is already decoding; its own retry settles it, and that settlement asks for another open.
    vi.spyOn(registry, 'getDocumentGeneration').mockImplementationOnce((id) => {
      pageView().retire({}, () => {
        if (++tries === 1) return false;
        noteDocumentRequest();
        return true;
      });
      return generationOf(id);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    click('New');
    await answerNewDialog(7, 5);

    expect(await screen.findByText(/Another open or new image was started/)).toBeInTheDocument();
    expect(tries).toBe(2);
    expect(OffscreenCanvas.prototype.transferToImageBitmap).not.toHaveBeenCalled();
    expect(live()).toEqual(before);
    await waitFor(() => expect(nothingCharged()).toEqual(charged));
  });

  it('leaves the internal clipboard with the workspace', async () => {
    const clip = {
      bitmap: new Bitmap(2, 2),
      copiedAt: 1,
      name: 'clip',
      pos: { x: 0, y: 0 },
      sourceSelectionId: 'selection',
    };
    seed.clipboard = clip;
    await renderEditor();

    click('New');
    await answerNewDialog(7, 5);

    await waitFor(() => expect(live().sessions).toBe(2));
    expect(mounted!.getCurrentState().selectionClipboard).toBe(clip);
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

  const fieldValue = (testId: string) => screen.getByTestId<HTMLInputElement>(testId).value;

  async function submitNewDialog() {
    await act(async () => {
      fireEvent.submit(screen.getByTestId('new-image-dialog-form'));
    });
  }

  it('keeps the dialog and what was typed while a recovery copy is being saved, and creates that on the next press', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    endAutosave = beginAutosaveActivity();

    click('New');
    await screen.findByTestId('new-image-dialog');
    fireEvent.change(screen.getByTestId('new-image-background-color-input'), { target: { value: '#00ff00' } });
    fireEvent.change(screen.getByTestId('new-image-opacity-input'), { target: { value: '0.5' } });
    await answerNewDialog(7, 5);
    await submitNewDialog();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Cannot create a new image yet: a recovery copy is being saved. Try again in a moment.'
    );
    expect(document.body.textContent).not.toContain('pending-work');
    expect(fieldValue('new-image-width-input')).toBe('7');
    expect(fieldValue('new-image-height-input')).toBe('5');
    expect(fieldValue('new-image-background-color-input')).toBe('#00ff00');
    expect(fieldValue('new-image-opacity-input')).toBe('0.5');
    expect(OffscreenCanvas.prototype.transferToImageBitmap).not.toHaveBeenCalled();
    expect(live()).toEqual(before);
    expect(nothingCharged()).toEqual(charged);

    // The save ending creates nothing by itself: only the next press does.
    await act(async () => {
      endAutosave!();
    });
    expect(screen.getByTestId('new-image-dialog')).toBeInTheDocument();
    expect(live()).toEqual(before);

    await submitNewDialog();

    await waitFor(() => expect(live().sessions).toBe(2));
    expect(live()).toMatchObject({ size: { width: 7, height: 5 } });
    expect(screen.queryByTestId('new-image-dialog')).not.toBeInTheDocument();
    expect(OffscreenCanvas.prototype.transferToImageBitmap).toHaveBeenCalledTimes(1);
  });

  it('creates nothing when the dialog is closed after that refusal', async () => {
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    endAutosave = beginAutosaveActivity();

    click('New');
    await answerNewDialog(7, 5);
    await act(async () => {
      fireEvent.click(screen.getByTestId('new-image-dialog-close-button'));
    });
    await act(async () => {
      endAutosave!();
    });

    expect(screen.queryByTestId('new-image-dialog')).not.toBeInTheDocument();
    expect(live()).toEqual(before);
    expect(nothingCharged()).toEqual(charged);
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });

  it('says the same in plain words when a photo is added while a recovery copy is being saved', async () => {
    stubChooser();
    await renderEditor();
    const before = live();
    const charged = nothingCharged();
    endAutosave = beginAutosaveActivity();

    click('Add');
    const input = screen.getByTestId('second-photo-file-input');
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.png', { type: 'image/png' })] });
    await act(async () => {
      fireEvent.change(input);
    });

    expect(
      await screen.findByText('Cannot open "b.png" yet: a recovery copy is being saved. Try again in a moment.')
    ).toBeInTheDocument();
    expect(live()).toEqual(before);
    await waitFor(() => expect(nothingCharged()).toEqual(charged));
    click('Probe custody');
    expect(screen.getByTestId('custody').textContent).toBe('free');
  });
});
