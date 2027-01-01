import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { captureDocumentSlice, type DocumentSlice } from '../document-slice.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { releaseParked } from '../../__tests__/fixtures/parked-release.ts';
import { issueParkedReleaseReceipt } from '../parked-release-receipt.ts';

/**
 * PEWORK-578: a photo can be parked while another is live, and a switch REINSTATES the parked photo's own document
 * (same id, revision, history, layers) instead of replacing it. Everything runs through the real provider and reducer, and the
 * two photos share a file name, layer ids and size, so nothing keyed on those can pass by accident.
 */
const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function photoLayers(tag: string): LayersRecord {
  const make = (id: string, order: number, isBedrock: boolean): Layer =>
    ({
      ...createMockLayer({ id, name: `${tag}-${id}`, order, isBedrock, pos: { x: 0, y: 0, width: 800, height: 600 } }),
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock,
        ...(isBedrock ? { size: { width: 800, height: 600 } } : { pos: { x: 0, y: 0, width: 800, height: 600 } }),
      },
    }) as Layer;
  return { base: make('base', 0, true), target: make('target', 1, false) };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

type Harness = { current: ReturnType<typeof useHarness> };

function openPhoto(result: Harness, documentId: string, tag: string, retainOutgoing: boolean) {
  const layers = photoLayers(tag);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        retainOutgoing,
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: 'photo.jpg' },
      },
    });
  });
}

const live = (result: Harness) => result.current.store.getCurrentState();
const leave = (result: Harness): DocumentSlice => captureDocumentSlice(live(result));

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  return result;
}

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

// A seam for the one reducer that cannot throw from its payload (CLOSE_LIVE_DOCUMENT has none): the slice capture it reads can be made to throw.
const captureControl = vi.hoisted(() => ({ failWith: null as Error | null }));
vi.mock('../document-slice.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../document-slice.ts')>();
  return {
    ...actual,
    captureDocumentSlice: ((...args: Parameters<typeof actual.captureDocumentSlice>) => {
      // Only the close reducer captures the pristine workspace; admission checks and the harness capture live documents.
      if (captureControl.failWith && args[0].documentId === 'uninitialized') throw captureControl.failWith;
      return actual.captureDocumentSlice(...args);
    }) as typeof actual.captureDocumentSlice,
  };
});

afterEach(() => {
  captureControl.failWith = null;
  vi.restoreAllMocks();
});

describe('parking and switching documents in the store', () => {
  it('replacing with retainOutgoing keeps the outgoing document alive; without it the outgoing is disposed as before', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);

    openPhoto(result, 'photo-b', 'B', true);
    expect(live(result).documentId).toBe('photo-b');
    expect(dispose).not.toHaveBeenCalledWith('photo-a');

    openPhoto(result, 'photo-c', 'C', false);
    expect(dispose).toHaveBeenCalledWith('photo-b');
  });

  it('a switch reinstates the parked photo as the SAME document: id, revision, history and layers', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const b = leave(result);
    expect(live(result).layers.target?.name).toBe('B-target');

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });

    const state = live(result);
    expect(state.documentId).toBe('photo-a');
    expect(state.documentRevision).toBe(a.documentRevision);
    expect(state.branchRevision).toBe(a.branchRevision);
    expect(state.history).toBe(a.history);
    expect(state.layers).toBe(a.layers);
    expect(state.layers.target?.name).toBe('A-target');

    // And B can come back the same way: the switch parked it.
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
    });
    expect(live(result).documentId).toBe('photo-b');
    expect(live(result).layers).toBe(b.layers);
  });

  it('an edit made to A survives leaving and returning, and Undo on the returned A works', async () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    act(() => {
      result.current.layers.removeLayer('target');
    });
    expect(live(result).layers.target).toBeUndefined();
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result).documentId).toBe('photo-a');
    expect(live(result).layers.target).toBeUndefined();

    await act(async () => {
      result.current.history.undo();
    });
    expect(live(result).layers.target).toBeDefined();
    expect(live(result).documentId).toBe('photo-a');
  });

  it('refuses a switch while the live photo has an unpublished history replay, and allows it once that attempt is cancelled', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const state = live(result);
    const attempt = result.current.store.beginHistoryReplayPresentation(state.documentId, state.documentRevision);

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result)).toBe(state);

    act(() => {
      result.current.store.cancelHistoryReplayPresentation(attempt);
    });
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result).documentId).toBe('photo-a');
  });

  it("a switch clears the departing photo's drafts and replay anchor", () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    result.current.store.previewLayers.current = { target: {} as never };
    result.current.store.replayAnchor!.current = { attempt: 1 } as never;

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });

    expect(result.current.store.previewLayers.current).toEqual({});
    expect(result.current.store.replayAnchor!.current).toBeNull();
  });

  it('a presentation promotion that began for A cannot reach B after A to B (same layer ids, different canvases)', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const bLayers = live(result).layers;
    const staleBitmap = { close: vi.fn() } as unknown as ImageBitmap;
    const aCanvas = a.layers.target!.tmpCanvas ?? document.createElement('canvas');

    act(() => {
      result.current.dispatch({
        type: 'PROMOTE_LAYER_PRESENTATIONS',
        payload: { promotions: [{ layerId: 'target', canvas: aCanvas, bitmap: staleBitmap }] },
      });
    });

    expect(live(result).layers).toBe(bLayers);
    expect(live(result).documentId).toBe('photo-b');
  });

  it('a switch changes only the document-owned fields: colours, tool and view are the same values', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    act(() => {
      result.current.dispatch({ type: 'SET_COLOR', payload: '#123456' });
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'brush' as never });
    });
    const before = live(result);

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });

    const after = live(result);
    expect(after.color).toBe('#123456');
    expect(after.toolName).toBe(before.toolName);
    expect(after.canvasRef).toBe(before.canvasRef);
    expect(after.selectionClipboard).toBe(before.selectionClipboard);
  });

  it('a switch does not dispose either photo, and the render effects do not either', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const b = leave(result);

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
    });

    expect(dispose).not.toHaveBeenCalledWith('photo-a');
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
    expect(releaseScope).not.toHaveBeenCalledWith('photo-a');
    expect(releaseScope).not.toHaveBeenCalledWith('photo-b');
  });

  it('after a switch the live photo is not parked: releasing it is refused, and it can be parked again later', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });

    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
    });

    expect(dispose).not.toHaveBeenCalledWith('photo-a');
    expect(live(result).documentId).toBe('photo-a');
  });

  it.each([
    ['an unknown document', () => photoSlice('never-opened')],
    ['the live document', null],
    ['a malformed slice', () => ({ documentId: 'photo-a' }) as unknown as DocumentSlice],
  ])('refuses to switch to %s and changes nothing', (_name, build) => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const before = live(result);
    const incoming = build ? build() : leave(result);
    void a;

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
    });

    expect(live(result)).toBe(before);
  });

  it('refuses to switch to a photo that was replaced without retention (it was disposed, not parked)', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', false);
    const before = live(result);

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });

    expect(live(result)).toBe(before);
  });

  it('a replacement may not take the id of a parked document', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    openPhoto(result, 'photo-b', 'B', true);
    const before = live(result);

    openPhoto(result, 'photo-a', 'A2', false);

    expect(live(result)).toBe(before);
  });

  it('retires a parked photo only against the receipt of its own accepted close, whatever else a caller supplies (PEWORK-1751)', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const own = issueParkedReleaseReceipt('photo-a');
    const forged = (receipt: unknown) =>
      ({ type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId: 'photo-a', receipt } }) as unknown as Parameters<
        typeof result.current.dispatch
      >[0];

    act(() => {
      result.current.dispatch(forged(undefined));
      result.current.dispatch(forged({ documentId: 'photo-a' }));
      result.current.dispatch(forged({ ...own }));
      result.current.dispatch(forged(issueParkedReleaseReceipt('photo-b')));
    });
    expect(dispose).not.toHaveBeenCalledWith('photo-a');
    expect(dispose).not.toHaveBeenCalledWith('photo-b');

    // A receipt issued for another photo was refused without being spent, so it still retires its own.
    act(() => result.current.dispatch(forged(own)));
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(1);
    act(() => result.current.dispatch(forged(own)));
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(1);
  });

  it('releasing a parked document disposes it once and ends its lifetime; a live or unknown id is refused', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);

    act(() => {
      result.current.dispatch(releaseParked('photo-b'));
      result.current.dispatch(releaseParked('nope'));
    });
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
    expect(dispose).not.toHaveBeenCalledWith('nope');

    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
      result.current.dispatch(releaseParked('photo-a'));
    });
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(1);

    const before = live(result);
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result)).toBe(before);
  });

  it('unmounting the provider disposes every parked document', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    openPhoto(result, 'photo-a', 'A', false);
    openPhoto(result, 'photo-b', 'B', true);

    unmount();

    expect(dispose).toHaveBeenCalledWith('photo-a');
    expect(dispose).toHaveBeenCalledWith('photo-b');
    expect(releaseScope).toHaveBeenCalledWith('photo-a');
  });

  it('the pre-document placeholder is never parked, even when the first photo asks to retain its outgoing', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    const placeholder = { ...leave(result), documentId: 'uninitialized' } as DocumentSlice;
    const first = result.current.store.getCurrentState().documentId;

    openPhoto(result, 'photo-a', 'A', true);

    expect(dispose).toHaveBeenCalledWith(first);
    const before = live(result);
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: placeholder } });
    });
    expect(live(result)).toBe(before);
  });
});

function photoSlice(documentId: string): DocumentSlice {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  openPhoto(result, documentId, 'X', false);
  const slice = leave(result);
  unmount();
  return slice;
}

describe('closing the live document', () => {
  it('leaves the empty workspace, disposes the document, and the revision keeps counting', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const revision = live(result).documentRevision;

    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });

    const state = live(result);
    expect(state.documentId).toBe('uninitialized');
    expect(state.hasImage).toBe(false);
    expect(state.history).toEqual([]);
    expect(state.documentRevision).toBe(revision + 1);
    expect(state.renderSelector.documentRevision).toBe(revision + 1);
    expect(dispose).toHaveBeenCalledWith('photo-a');
  });

  it('is refused with no document, and while a history replay is unpublished', () => {
    const result = setup();
    const empty = live(result);
    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    expect(live(result)).toBe(empty);

    openPhoto(result, 'photo-a', 'A', false);
    const state = live(result);
    result.current.store.beginHistoryReplayPresentation(state.documentId, state.documentRevision);
    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    expect(live(result)).toBe(state);
  });

  it('is refused while another photo is parked (it would strand it)', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    openPhoto(result, 'photo-b', 'B', true);
    const state = live(result);

    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });

    expect(live(result)).toBe(state);
  });

  it('does not touch shared state: colours and tool stay', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    act(() => {
      result.current.dispatch({ type: 'SET_COLOR', payload: '#123456' });
    });
    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    expect(live(result).color).toBe('#123456');
  });
});

/**
 * PEWORK-946: a dispatch that throws leaves the parked set and the live document as they were. The throw comes from the payload
 * itself (a getter that throws on a field the reducer reads after the dispatcher's admission checks), so no production hook is involved.
 * The parked set is observed through its effects: a parked id can be released or switched to, any other id cannot.
 */
const BOOM = new Error('boom');

function throwingSlice(slice: DocumentSlice): DocumentSlice {
  return Object.defineProperty({ ...slice }, 'layers', {
    enumerable: true,
    get() {
      throw BOOM;
    },
  });
}

describe('a throwing dispatch is atomic with respect to the parked set', () => {
  it('SWITCH_DOCUMENT whose reducer throws propagates, keeps A live as it was, keeps B parked and A not parked', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    openPhoto(result, 'photo-b', 'B', true);
    const bSlice = leave(result);
    openPhoto(result, 'photo-c', 'C', true);
    const before = live(result);

    expect(() => {
      act(() => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: throwingSlice(bSlice) } });
      });
    }).toThrow(BOOM);
    expect(live(result)).toBe(before);
    expect(live(result).documentId).toBe('photo-c');

    // C is still live, so releasing it is refused; B is still parked, so releasing it disposes it.
    act(() => {
      result.current.dispatch(releaseParked('photo-c'));
    });
    expect(dispose).not.toHaveBeenCalledWith('photo-c');
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: bSlice } });
    });
    expect(live(result).documentId).toBe('photo-b');
    // And C, which the failed switch must not have un-parked or parked wrongly, parks only with the successful one.
    act(() => {
      result.current.dispatch(releaseParked('photo-c'));
    });
    expect(dispose).toHaveBeenCalledWith('photo-c');
  });

  it('after a failed switch the outgoing photo is not parked: a release of it is refused and a later valid switch works', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);

    expect(() => {
      act(() => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: throwingSlice(a) } });
      });
    }).toThrow(BOOM);

    act(() => {
      result.current.dispatch(releaseParked('photo-b'));
    });
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
    expect(live(result).documentId).toBe('photo-b');

    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result).documentId).toBe('photo-a');
  });

  it('a failed switch leaves drafts and the replay anchor alone', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const draft = { target: {} as never };
    result.current.store.previewLayers.current = draft;

    expect(() => {
      act(() => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: throwingSlice(a) } });
      });
    }).toThrow(BOOM);

    expect(result.current.store.previewLayers.current).toBe(draft);
  });

  it('REPLACE_DOCUMENT whose projection throws neither parks nor disposes the outgoing photo', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const before = live(result);
    const layers = photoLayers('B');
    const updates = { layers, totalSize: size, documentFrame: frame, hasImage: true };
    Object.defineProperty(updates, 'fileName', {
      enumerable: true,
      get() {
        throw BOOM;
      },
    });

    for (const retainOutgoing of [true, false]) {
      expect(() => {
        act(() => {
          result.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: 'photo-b',
              retainOutgoing,
              history: [
                {
                  id: 'baseline-photo-b',
                  actionName: OPEN_DOCUMENT_ACTION,
                  layerId: 'base',
                  documentSource: { layers, size, frame },
                },
              ],
              historyIndex: 0,
              updates: updates as never,
            },
          });
        });
      }).toThrow(BOOM);
    }

    expect(live(result)).toBe(before);
    expect(dispose).not.toHaveBeenCalledWith('photo-a');
    // A is live and was never parked by the failed attempts, so a release of it is refused.
    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
    });
    expect(dispose).not.toHaveBeenCalledWith('photo-a');
    // And it is not a parked id either: a switch away to a real parked photo is not confused by it.
    openPhoto(result, 'photo-c', 'C', true);
    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
    });
    expect(dispose).toHaveBeenCalledWith('photo-a');
  });
});

/**
 * PEWORK-951: dispose and release run BEFORE the bookkeeping that forgets a document, so a throw leaves the document retryable
 * (released ids stay parked) or intact (a close whose reducer throws disposes nothing). Throws are injected at the existing seams:
 * the asset registry and presentation scope methods, and the capture of the pristine workspace that the close reducer reads.
 */
describe('dispose ordering for release and close', () => {
  it('RELEASE_PARKED_DOCUMENT whose dispose throws leaves the id parked, and a second release succeeds', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });

    expect(() => {
      act(() => {
        result.current.dispatch(releaseParked('photo-a'));
      });
    }).toThrow(BOOM);
    expect(releaseScope).not.toHaveBeenCalledWith('photo-a');

    // Still parked: a switch to it is allowed (it would be refused had the id been forgotten), so check release first.
    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
    });
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(2);
    expect(releaseScope).toHaveBeenCalledWith('photo-a');

    // Now it is gone for good: a third release is refused and a switch to it is refused.
    const before = live(result);
    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(2);
    expect(live(result)).toBe(before);
  });

  it('RELEASE_PARKED_DOCUMENT whose presentation release throws leaves the id parked and a retry completes it', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    releaseScope.mockImplementationOnce(() => {
      throw BOOM;
    });

    expect(() => {
      act(() => {
        result.current.dispatch(releaseParked('photo-a'));
      });
    }).toThrow(BOOM);

    // The registry already marked the document disposed, so the retry never frees twice; the presentation release runs again.
    act(() => {
      result.current.dispatch(releaseParked('photo-a'));
    });
    expect(releaseScope.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(2);

    const before = live(result);
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result)).toBe(before);
    expect(dispose).toHaveBeenCalledWith('photo-a');
  });

  it('CLOSE_LIVE_DOCUMENT whose reducer throws keeps the document live and disposes nothing; a later close succeeds', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const before = live(result);

    captureControl.failWith = BOOM;
    expect(() => {
      act(() => {
        result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      });
    }).toThrow(BOOM);
    captureControl.failWith = null;

    expect(live(result)).toBe(before);
    expect(live(result).documentId).toBe('photo-a');
    expect(dispose).not.toHaveBeenCalledWith('photo-a');

    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    expect(live(result).documentId).toBe('uninitialized');
    expect(dispose).toHaveBeenCalledWith('photo-a');
  });

  it('CLOSE_LIVE_DOCUMENT whose dispose throws keeps the document live and the workspace state unchanged', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const before = live(result);
    const draft = { target: {} as never };
    result.current.store.previewLayers.current = draft;
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });

    expect(() => {
      act(() => {
        result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
      });
    }).toThrow(BOOM);

    expect(live(result)).toBe(before);
    expect(result.current.store.previewLayers.current).toBe(draft);
  });
});

/**
 * PEWORK-951 independent review: what a refused or failed close must not touch, what a successful close must do, and that a release
 * forgets exactly the id it was given when several documents are parked.
 */
describe('close and release: refusals, success side effects and id identity', () => {
  it.each([
    ['an empty workspace', 'empty'],
    ['another photo is parked', 'parked'],
    ['an unpublished history replay', 'replay'],
  ] as const)('a close refused for %s disposes nothing', (_name, scenario) => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    if (scenario !== 'empty') openPhoto(result, 'photo-a', 'A', false);
    if (scenario === 'parked') openPhoto(result, 'photo-b', 'B', true);
    if (scenario === 'replay') {
      const state = live(result);
      result.current.store.beginHistoryReplayPresentation(state.documentId, state.documentRevision);
    }
    const before = live(result);
    dispose.mockClear();

    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });

    expect(live(result)).toBe(before);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('a close refused because another photo is parked never reaches the reducer', () => {
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    openPhoto(result, 'photo-b', 'B', true);
    const before = live(result);

    // The reducer is the only reader of the pristine workspace; a refused close that computed it would throw here.
    captureControl.failWith = BOOM;
    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    captureControl.failWith = null;

    expect(live(result)).toBe(before);
  });

  it('a successful close disposes the live id first, publishes the empty workspace to React and clears drafts, replay anchor and view', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const { store } = result.current;
    store.previewLayers.current = { target: {} as never };
    store.replayAnchor!.current = { attempt: 1 } as never;
    store.viewStateRef.current = { ...store.viewStateRef.current, zoom: 3, panX: 40, fitToScreen: false };
    dispose.mockClear();

    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });

    // The dispatcher disposes synchronously; the provider's effect cleanup only backs it up later.
    expect(dispose.mock.calls[0]).toEqual(['photo-a']);
    expect(result.current.store.documentId).toBe('uninitialized');
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(result.current.store.replayAnchor!.current).toBeNull();
    expect(result.current.store.viewStateRef.current).toMatchObject({ zoom: 1, panX: 0, fitToScreen: true });
  });

  it.each(['reducer', 'dispose'] as const)(
    'CLOSE_LIVE_DOCUMENT whose %s throws leaves drafts, replay anchor and view transform as they were',
    (failing) => {
      const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
      const result = setup();
      openPhoto(result, 'photo-a', 'A', false);
      const { store } = result.current;
      const draft = { target: {} as never };
      const anchor = { attempt: 1 } as never;
      const settledView = store.viewStateRef.current;
      const view = { ...settledView, zoom: 3, panX: 40, fitToScreen: false };
      store.previewLayers.current = draft;
      store.replayAnchor!.current = anchor;
      store.viewStateRef.current = view;
      if (failing === 'reducer') captureControl.failWith = BOOM;
      else
        dispose.mockImplementationOnce(() => {
          throw BOOM;
        });

      expect(() => {
        act(() => {
          result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
        });
      }).toThrow(BOOM);
      captureControl.failWith = null;

      expect(result.current.store.previewLayers.current).toBe(draft);
      expect(result.current.store.replayAnchor!.current).toBe(anchor);
      expect(result.current.store.viewStateRef.current).toBe(view);
      result.current.store.viewStateRef.current = settledView;
    }
  );

  it('releasing one of several parked documents disposes, releases and forgets exactly that id', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const result = setup();
    openPhoto(result, 'photo-a', 'A', false);
    const a = leave(result);
    openPhoto(result, 'photo-b', 'B', true);
    const b = leave(result);
    openPhoto(result, 'photo-c', 'C', true);
    const before = live(result);

    act(() => {
      result.current.dispatch(releaseParked('photo-b'));
    });

    expect(dispose).toHaveBeenCalledWith('photo-b');
    expect(releaseScope).toHaveBeenCalledWith('photo-b');
    expect(dispose).not.toHaveBeenCalledWith('photo-a');
    expect(releaseScope).not.toHaveBeenCalledWith('photo-a');
    // B is forgotten (a switch to it is refused); A is still parked (a switch to it is admitted).
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
    });
    expect(live(result)).toBe(before);
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    expect(live(result).documentId).toBe('photo-a');
  });
});
