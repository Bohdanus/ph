/**
 * An owner write made from a release callback is refused by the page, in whichever Store it is made (PEWORK-1672, PEMSG-10872).
 *
 * The Store's own flag covers the synchronous releases of one provider. A close that is retried later by another provider, a release
 * the registry runs, a disposal list: none of them is under that flag, yet each is a callback that must not edit the document. Every case
 * runs through mounted Stores and the real page scope; only the callback is the test's. The writes are made through the Store's own
 * dispatch and the History hook, so the guard is the lower one: no UI is asked.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { finishDisposals } from '../disposal-errors.ts';
import * as compositor from '../durable-compositor.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore, type PublicAction } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';

type Commit = Extract<PublicAction, { type: 'COMMIT_DOCUMENT_EDIT' }>;

const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };
const BOOM = new Error('close failed');

function blankLayer(id: string, order: number): Layer {
  return {
    ...createMockLayer({ id, order, isBedrock: false, pos: frame }),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: frame },
    tmpCanvas: null,
  };
}

function openPayload(id: string): Extract<PublicAction, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers: LayersRecord = { a: blankLayer('a', 0), b: blankLayer('b', 1) };
  return {
    documentId: id,
    history: [
      { id: `${id}-open`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: 'a',
      hasImage: true,
      totalSize: size,
      documentFrame: frame,
      fileName: `${id}.png`,
    },
  };
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <WorkspaceProvider>{children}</WorkspaceProvider>
    </StoreProvider>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, history: useHistory(), clipboard: useSelectionClipboard(), layers: useLayers() };
}

/** A mounted Store with a document open and one accepted crop, so that Undo and Toggle have something to act on. */
function mountEditor(documentId: string) {
  const mounted = renderHook(useHarness, { wrapper: Wrapper });
  const api = () => mounted.result.current;
  const live = () => api().store.getCurrentState();
  act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload(documentId) }));
  const item: HistoryItem = {
    id: `${documentId}-crop`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  const crop: Commit = {
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
      historyItem: item,
      durableEntry: deriveSetDocumentFrameEntry(item, frame),
    },
  };
  act(() => api().dispatch(crop));
  expect(live().history.map(({ id }) => id)).toEqual([`${documentId}-open`, item.id]);
  return { ...mounted, api, live, cropId: item.id };
}

type Editor = ReturnType<typeof mountEditor>;

/**
 * Every kind of owner write a callback could make, made through the lower gates. The synchronous half of what each did is read at once;
 * `settled` awaits the rest, so that a continuation after a first `await` is held to the same account.
 */
function tryEveryOwnerWrite(editor: Editor) {
  const before = editor.live();
  const heavy = vi.spyOn(pageView(), 'holdHeavy');
  const pending: Array<Promise<unknown>> = [];
  const later = (call: () => Promise<unknown>) => pending.push(call().catch(() => undefined));
  editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'renamed-from-a-release.png' });
  const item: HistoryItem = {
    id: 'late-crop',
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: cropped, nextFrame: frame },
  };
  editor.api().dispatch({
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: frame, totalSize: size },
      historyItem: item,
      durableEntry: deriveSetDocumentFrameEntry(item, cropped),
    },
  });
  later(() => editor.api().history.undo());
  later(() => editor.api().history.toggleDisabled(editor.cropId));
  later(() => editor.api().history.resetHistoryTo(0));
  // The clipboard commands take custody and allocate before they write anything, so they ask before they take it.
  later(() => editor.api().clipboard.pasteSelectionClipboard());
  later(() => editor.api().clipboard.pasteSystemClipboardImage());
  later(() => editor.api().clipboard.layerViaCopy());
  return { before, heavy, pending, untouched: editor.live() === before, heavyTaken: heavy.mock.calls.length };
}

type Attempt = ReturnType<typeof tryEveryOwnerWrite>;

/** What the writes had done, and how many times custody was asked for, once every continuation has run. */
async function settled(editor: Editor, attempt: Attempt) {
  await act(async () => {
    await Promise.all(attempt.pending);
  });
  return {
    untouched: attempt.untouched && editor.live() === attempt.before,
    heavyTaken: attempt.heavy.mock.calls.length,
  };
}

const REFUSED = { untouched: true, heavyTaken: 0 };

/** The page's own phase, as a registered retirement the first attempt of which fails and a later retry runs. */
function owedReceipt(onRetry: () => void, failRetries = false) {
  const receipt = {};
  let calls = 0;
  let failing = failRetries;
  const attempt = () => {
    calls++;
    if (calls === 1) throw BOOM;
    onRetry();
    if (failing) throw BOOM;
    return true;
  };
  expect(pageView().retire(receipt, attempt)).toBe(false);
  expect(pageView().hasUnsettledMemory()).toBe(true);
  return { receipt, calls: () => calls, stopFailing: () => (failing = false) };
}

let consoleWarn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(pageView().hasUnsettledMemory()).toBe(false);
  expect(pageView().releaseExecuting()).toBe(false);
});

afterEach(() => {
  cleanup();
  // A case that left a receipt owed settles it here, so that the page is clean for the next one.
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  // A phase left open would refuse every later case for good: it is blamed on the case that left it, and cleared.
  const leaked = pageView().releaseExecuting();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  expect(leaked).toBe(false);
});

describe('a close that another provider retries later', () => {
  it('refuses every owner write made from it in a Store that was mounted after the close first failed', async () => {
    const first = mountEditor('doc-first');
    let attempt: Attempt | undefined;
    // Mounted only after the receipt is owed, and the retry reaches it through this holder.
    const mounted: { second?: Editor } = {};
    const { calls } = owedReceipt(() => {
      attempt = tryEveryOwnerWrite(mounted.second!);
    });
    first.unmount();
    const second = (mounted.second = mountEditor('doc-second'));
    const before = second.live();

    expect(pageView().retryUnsettledMemory()).toBe(false);

    expect(calls()).toBe(2);
    expect(await settled(second, attempt!)).toEqual(REFUSED);
    expect(second.live()).toBe(before);
    expect(second.live().fileName).toBe('doc-second.png');
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('SET_FILE_NAME'));
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('COMMIT_DOCUMENT_EDIT'));
    // Settled by that retry, and the document is editable again at once.
    expect(pageView().hasUnsettledMemory()).toBe(false);
    act(() => second.api().dispatch({ type: 'SET_FILE_NAME', payload: 'after.png' }));
    expect(second.live().fileName).toBe('after.png');
  });

  it('refuses them from the first attempt of a receipt as well, which no retry is running', async () => {
    const editor = mountEditor('doc-first-attempt');
    let attempt: Attempt | undefined;
    expect(
      pageView().retire({}, () => {
        attempt = tryEveryOwnerWrite(editor);
        return true;
      })
    ).toBe(true);
    expect(await settled(editor, attempt!)).toEqual(REFUSED);
    expect(editor.live().fileName).toBe('doc-first-attempt.png');
    expect(pageView().releaseExecuting()).toBe(false);
  });

  it('refuses them in the same Store too', async () => {
    const editor = mountEditor('doc-same');
    let attempt: Attempt | undefined;
    owedReceipt(() => {
      attempt = tryEveryOwnerWrite(editor);
    });
    pageView().retryUnsettledMemory();
    expect(await settled(editor, attempt!)).toEqual(REFUSED);
    expect(editor.live().fileName).toBe('doc-same.png');
  });

  it('ends the phase when the retry throws, keeps the receipt owed, and never leaves the editor locked by a failed debt', async () => {
    const editor = mountEditor('doc-throw');
    let attempt: Attempt | undefined;
    const { stopFailing } = owedReceipt(() => {
      attempt = tryEveryOwnerWrite(editor);
    }, true);

    expect(pageView().retryUnsettledMemory()).toBe(true);

    expect(await settled(editor, attempt!)).toEqual(REFUSED);
    expect(pageView().releaseExecuting()).toBe(false);
    // Still owed: nothing was credited, and a later retry may try again.
    expect(pageView().hasUnsettledMemory()).toBe(true);
    act(() => editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'editable-with-debt.png' }));
    expect(editor.live().fileName).toBe('editable-with-debt.png');
    // The exact reattempt is still available and settles it once the close works.
    stopFailing();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});

describe('a release that the registry or a disposal list runs', () => {
  it('refuses the owner writes of a second Store that is mounted beside the first', async () => {
    const accepted = mountEditor('doc-releasing');
    const beside = mountEditor('doc-beside');
    let attempt: Attempt | undefined;
    const registry = getAssetRegistry();
    registry.attachDocumentRelease('doc-releasing', () => {
      attempt = tryEveryOwnerWrite(beside);
    });

    registry.disposeDocument('doc-releasing');

    expect(await settled(beside, attempt!)).toEqual(REFUSED);
    expect(beside.live().fileName).toBe('doc-beside.png');
    expect(accepted.live().documentId).toBe('doc-releasing');
    act(() => beside.api().dispatch({ type: 'SET_FILE_NAME', payload: 'after-release.png' }));
    expect(beside.live().fileName).toBe('after-release.png');
  });

  it('refuses them from a step of a disposal list, and from the step after one that threw', async () => {
    const editor = mountEditor('doc-list');
    const attempts: Attempt[] = [];
    expect(() =>
      finishDisposals([
        () => {
          attempts.push(tryEveryOwnerWrite(editor));
          throw BOOM;
        },
        () => {
          attempts.push(tryEveryOwnerWrite(editor));
        },
      ])
    ).toThrow(BOOM);
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) expect(await settled(editor, attempt)).toEqual(REFUSED);
    act(() => editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'after-list.png' }));
    expect(editor.live().fileName).toBe('after-list.png');
  });
});

describe('the optional presentation of an accepted edit', () => {
  /** The durable revision each composition of the last `watchCompositions` was asked for. */
  let composedRevisions: number[] = [];

  /** Records, at the moment each composition starts, whether the page was running a release callback. */
  function watchCompositions() {
    const original = compositor.composeDurableDocument;
    const startedInPhase: boolean[] = [];
    composedRevisions = [];
    vi.spyOn(compositor, 'composeDurableDocument').mockImplementation((...args) => {
      startedInPhase.push(pageView().releaseExecuting());
      composedRevisions.push(args[1].operationSetRevision);
      return original(...args);
    });
    return startedInPhase;
  }

  it('starts after the edit has released, never while a release callback runs, and then starts', async () => {
    // No crop in this history: a document frame edit is not composed in the background.
    const mounted = renderHook(useHarness, { wrapper: Wrapper });
    const editor = { api: () => mounted.result.current };
    act(() => editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload('doc-append') }));
    await act(async () => {});
    const startedInPhase = watchCompositions();

    await act(async () => {
      editor.api().layers.updateLayer('a', { name: 'renamed' }, RENAME_LAYER_ACTION);
    });

    expect(startedInPhase.length, 'the optional composition ran (so the next check is not vacuous)').toBeGreaterThan(0);
    expect(startedInPhase).not.toContain(true);
  });

  it('records only the latest intent when several edits are accepted before the page is free, and starts it once', async () => {
    const mounted = renderHook(useHarness, { wrapper: Wrapper });
    const editor = { api: () => mounted.result.current };
    act(() => editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload('doc-latest') }));
    await act(async () => {});
    const startedInPhase = watchCompositions();

    await act(async () => {
      editor.api().layers.updateLayer('a', { name: 'first' }, RENAME_LAYER_ACTION);
      editor.api().layers.updateLayer('a', { name: 'second' }, RENAME_LAYER_ACTION);
    });

    expect(mounted.result.current.store.getCurrentState().history.map(({ actionName }) => actionName)).toEqual([
      OPEN_DOCUMENT_ACTION,
      RENAME_LAYER_ACTION,
      RENAME_LAYER_ACTION,
    ]);
    expect(startedInPhase, 'one composition, started outside any release').toEqual([false]);
    expect(composedRevisions, 'and it is the newest edit that was composed').toEqual([
      mounted.result.current.store.getCurrentState().durableDocument?.durableRevision,
    ]);
  });

  it('holds the page from the acceptance of the edit, before the composition may start, and lets go when it has settled', async () => {
    const mounted = renderHook(useHarness, { wrapper: Wrapper });
    const editor = { api: () => mounted.result.current };
    act(() => editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload('doc-held') }));
    await act(async () => {});
    const startedInPhase = watchCompositions();
    let heldAtAcceptance = false;
    let startedAtAcceptance = true;

    await act(async () => {
      editor.api().layers.updateLayer('a', { name: 'renamed' }, RENAME_LAYER_ACTION);
      heldAtAcceptance = pageView().heavyHeld();
      startedAtAcceptance = startedInPhase.length > 0;
    });

    expect(heldAtAcceptance, 'no Open, Add or drop can begin between the accepted edit and its presentation').toBe(
      true
    );
    expect(startedAtAcceptance, 'and yet nothing was composed inside the release').toBe(false);
    expect(startedInPhase).toEqual([false]);
    await vi.waitFor(() => expect(pageView().heavyHeld(), 'the custody is given back when it has settled').toBe(false));
  });

  it('allocates nothing for an edit whose document was replaced before the release ended, and lets go of the page', async () => {
    const mounted = renderHook(useHarness, { wrapper: Wrapper });
    const editor = { api: () => mounted.result.current };
    act(() => editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload('doc-gone') }));
    await act(async () => {});
    const startedInPhase = watchCompositions();

    await act(async () => {
      editor.api().layers.updateLayer('a', { name: 'renamed' }, RENAME_LAYER_ACTION);
      editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload('doc-next') });
    });

    expect(mounted.result.current.store.getCurrentState().documentId).toBe('doc-next');
    expect(startedInPhase, 'no composition started for the document that went away').toEqual([]);
    await vi.waitFor(() => expect(pageView().heavyHeld()).toBe(false));
  });
});

describe('a close that the registry makes outside any disposal list', () => {
  it('is a release phase too: the last reader of an asset whose document is gone closes it, and may not write', async () => {
    const editor = mountEditor('doc-reader');
    const registry = getAssetRegistry();
    let attempt: Attempt | undefined;
    const raster = {
      width: 4,
      height: 4,
      close: vi.fn(() => {
        attempt = tryEveryOwnerWrite(editor);
      }),
    };
    const assetId = registry.registerBaseline('doc-reader', raster as unknown as ImageBitmap, { ownership: 'adopt' });
    const lease = await registry.resolve(assetId);
    // The baseline goes with the document; the reader still holds the asset open, so nothing has closed yet.
    registry.disposeDocument('doc-reader');
    expect(raster.close).not.toHaveBeenCalled();

    lease.release();

    expect(raster.close).toHaveBeenCalledTimes(1);
    expect(await settled(editor, attempt!)).toEqual(REFUSED);
    act(() => editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'after-reader.png' }));
    expect(editor.live().fileName).toBe('after-reader.png');
  });
});

describe('ordinary Copy asked while a release executes', () => {
  beforeEach(() => {
    stubPixelOffscreenCanvas();
    installPixelCanvasElement();
  });
  afterEach(() => vi.unstubAllGlobals());

  // The Store refuses the clipboard write by itself, so only what Copy did before that write shows that it asked first.
  it('takes no custody, makes and reads no snapshot, marks nothing and keeps the earlier clipboard', () => {
    const editor = mountEditor('doc-copy');
    const composite = document.createElement('canvas');
    composite.width = cropped.width;
    composite.height = cropped.height;
    editor.api().store.canvasRef.current = composite;
    // Inside the frame the editor's one accepted crop left, in document space.
    const marquee = createCommittedRectangleSelection({
      id: 'selection',
      rect: { x1: cropped.x, y1: cropped.y, x2: cropped.x + 2, y2: cropped.y + 2 },
      imageSize: size,
    })!;
    // Feathered, because only then does the Copy of a rectangle read pixels back.
    act(() =>
      editor.api().dispatch({
        type: 'COMMIT_SELECTION',
        payload: { ...marquee, metadata: { ...marquee.metadata, featherRadius: 1 } },
      })
    );
    const copy = () => {
      let answer: boolean | undefined;
      act(() => {
        answer = editor.api().clipboard.copyActiveSelection();
      });
      return answer;
    };
    expect(copy()).toBe(true);
    const selection = () => editor.live().selections.find((candidate) => candidate.id === 'selection');
    const earlier = { clipboard: editor.live().selectionClipboard, selection: selection() };
    expect(earlier.clipboard).not.toBeNull();

    const context = Object.getPrototypeOf(composite.getContext('2d')) as CanvasRenderingContext2D;
    const made = vi.fn();
    const Real = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          super(width, height);
          made();
        }
      }
    );
    const work = {
      custody: vi.spyOn(pageView(), 'holdHeavy'),
      canvases: made,
      draws: vi.spyOn(context, 'drawImage'),
      reads: vi.spyOn(context, 'getImageData'),
    };

    expect(pageView().runRelease(copy)).toBe(false);

    for (const [name, spy] of Object.entries(work)) expect(spy, name).not.toHaveBeenCalled();
    expect(editor.live().selectionClipboard).toBe(earlier.clipboard);
    expect(selection()).toBe(earlier.selection);

    // The same Copy once the phase has closed: it succeeds, and does the work the refusal above was watched for.
    expect(copy()).toBe(true);
    expect(work.custody).toHaveBeenCalled();
    expect(work.canvases).toHaveBeenCalled();
    expect(work.draws).toHaveBeenCalled();
    expect(work.reads).toHaveBeenCalled();
    expect(editor.live().selectionClipboard).not.toBe(earlier.clipboard);
    expect(selection()).not.toBe(earlier.selection);
  });
});

describe('the release phase of the Store itself', () => {
  /** Replaces the document, which converts and releases assets, while recording whether a phase is open at each registry transaction. */
  function replaceWhileObserving(editor: Editor, id: string, observe: () => void) {
    const registry = getAssetRegistry();
    const begin = registry.beginDocumentAssetTransaction.bind(registry);
    vi.spyOn(registry, 'beginDocumentAssetTransaction').mockImplementation((...args) => {
      observe();
      return begin(...args);
    });
    act(() => editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload(id) }));
  }

  it('is open while an accepted transition is converted and released, and closed when the dispatch returns', () => {
    const editor = mountEditor('doc-converted');
    const seen: boolean[] = [];
    replaceWhileObserving(editor, 'doc-replacement', () => seen.push(pageView().releaseExecuting()));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(editor.live().documentId).toBe('doc-replacement');
    expect(pageView().releaseExecuting()).toBe(false);
  });

  it('is closed again when the conversion throws, and the editor admits an edit at once', () => {
    const editor = mountEditor('doc-throwing');
    const seen: boolean[] = [];
    let thrown = false;
    try {
      replaceWhileObserving(editor, 'doc-never', () => {
        seen.push(pageView().releaseExecuting());
        throw BOOM;
      });
    } catch (error) {
      thrown = error === BOOM;
    }
    expect(seen).toEqual([true]);
    expect(pageView().releaseExecuting()).toBe(false);
    // Whether the conversion's own failure reached the caller or was contained, nothing is left locked.
    void thrown;
    act(() => editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'after-throw.png' }));
    expect(editor.live().fileName).toBe('after-throw.png');
  });
});

describe('control: with no release executing', () => {
  it('the same writes take effect, so the refusals above are the page and not a harness that does nothing', async () => {
    const editor = mountEditor('doc-control');
    const heavy = vi.spyOn(pageView(), 'holdHeavy');

    act(() => editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'renamed.png' }));
    expect(editor.live().fileName).toBe('renamed.png');

    const afterRename = editor.live();
    await act(async () => {
      await editor.api().history.undo();
    });
    expect(editor.live()).not.toBe(afterRename);
    expect(editor.live().historyIndex).toBe(0);

    await act(async () => {
      await editor.api().clipboard.pasteSelectionClipboard();
      await editor.api().clipboard.layerViaCopy();
    });
    expect(heavy).toHaveBeenCalled();
  });
});
