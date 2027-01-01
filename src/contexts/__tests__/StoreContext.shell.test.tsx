import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { createWorkspaceStore } from '../../engine/workspace/workspace-store.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { captureDocumentSlice, type DocumentSlice } from '../document-slice.ts';
import type { Selection } from '../general-types.ts';
import { createHistoryItem } from '../history-utils.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { issueSaveReceipt } from '../save-receipt.ts';
import { SHELL_ACTION_POLICY, StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { releaseParked } from '../../__tests__/fixtures/parked-release.ts';

/**
 * PEWORK-581: the workspace shell. The active photo has been parked and nothing took its place, so the store has no live
 * document while other photos are still open. Everything runs through the real provider; the photos share a file name, size and
 * layer ids, so nothing keyed on those can pass by accident.
 */
type ActionType = keyof typeof SHELL_ACTION_POLICY;

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const BOOM = new Error('boom');

function photoLayers(tag: string): LayersRecord {
  const make = (id: string, order: number, isBedrock: boolean): Layer =>
    ({
      ...createMockLayer({ id, name: `${tag}-${id}`, order, isBedrock, pos: { x: 0, y: 0, ...size } }),
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock,
        ...(isBedrock ? { size } : { pos: { x: 0, y: 0, ...size } }),
      },
    }) as Layer;
  return { base: make('base', 0, true), target: make('target', 1, false) };
}

function replaceAction(documentId: string, tag: string, retainOutgoing: boolean): Action {
  const layers = photoLayers(tag);
  return {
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
  };
}

type Harness = { current: ReturnType<typeof useHarness> };
function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch };
}
const live = (result: Harness): StoreData => result.current.store.getCurrentState();
const send = (result: Harness, action: Action) => act(() => result.current.dispatch(action));
const bitmap = () =>
  ({ width: 1, height: 1, close: vi.fn() }) as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };

// The asset registry is process-wide and never revives a disposed id, so every test opens its own documents.
let photoSerial = 0;

/** Photo A parked, photo B live. */
function twoPhotos() {
  const tag = `p581-shell-${++photoSerial}`;
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  const idA = `${tag}-a`;
  const idB = `${tag}-b`;
  send(result, replaceAction(idA, 'A', false));
  const a = captureDocumentSlice(live(result));
  send(result, replaceAction(idB, 'B', true));
  const b = captureDocumentSlice(live(result));
  return { result, unmount, tag, idA, idB, a, b };
}

/** Both photos parked, nothing live. */
function shell() {
  const h = twoPhotos();
  send(h.result, { type: 'PARK_LIVE_DOCUMENT' });
  expect(h.result.current.store.isWorkspaceShell()).toBe(true);
  return h;
}

// The close and park reducers take no payload, so the slice capture of the pristine workspace is where one can be made to throw.
const captureControl = vi.hoisted(() => ({ failWith: null as Error | null }));
vi.mock('../document-slice.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../document-slice.ts')>();
  return {
    ...actual,
    captureDocumentSlice: ((state: StoreData) => {
      if (captureControl.failWith && state.documentId === 'uninitialized') throw captureControl.failWith;
      return actual.captureDocumentSlice(state);
    }) as typeof actual.captureDocumentSlice,
  };
});

afterEach(() => {
  captureControl.failWith = null;
  vi.restoreAllMocks();
});

describe('PARK_LIVE_DOCUMENT', () => {
  it('leaves no live document, keeps the photo open, and disposes and releases nothing', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const releaseScope = vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument');
    const { result, idA, idB, b } = twoPhotos();
    send(result, { type: 'SET_COLOR', payload: '#123456' });
    expect(result.current.store.isWorkspaceShell()).toBe(false);

    send(result, { type: 'PARK_LIVE_DOCUMENT' });

    const state = live(result);
    expect(state).toMatchObject({
      documentId: 'uninitialized',
      hasImage: false,
      history: [],
      layers: {},
      selections: [],
    });
    expect(state.documentRevision).toBe(b.documentRevision + 1);
    expect(state.renderSelector).toMatchObject({
      documentId: 'uninitialized',
      documentRevision: b.documentRevision + 1,
    });
    expect(state.color).toBe('#123456');
    expect(result.current.store.documentId).toBe('uninitialized');
    expect(result.current.store.isWorkspaceShell()).toBe(true);
    for (const id of [idA, idB]) {
      expect(dispose).not.toHaveBeenCalledWith(id);
      expect(releaseScope).not.toHaveBeenCalledWith(id);
    }
  });

  it("clears the departing photo's drafts, replay anchor and view", () => {
    const { result } = twoPhotos();
    result.current.store.previewLayers.current = { target: {} as never };
    result.current.store.replayAnchor!.current = { attempt: 1 } as never;
    act(() => result.current.store.setViewState({ panX: 40, zoom: 3 }));

    send(result, { type: 'PARK_LIVE_DOCUMENT' });

    expect(result.current.store.previewLayers.current).toEqual({});
    expect(result.current.store.replayAnchor!.current).toBeNull();
    expect(result.current.store.viewStateRef.current).toMatchObject({ panX: 0, zoom: 1 });
  });

  it("keeps the parked photo's bitmaps open while it is parked and after it returns", () => {
    const { result, b } = twoPhotos();
    const raster = bitmap();
    act(() => result.current.store.adoptLayerBitmaps([raster]));

    send(result, { type: 'PARK_LIVE_DOCUMENT' });
    expect(raster.close).not.toHaveBeenCalled();

    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
    expect(raster.close).not.toHaveBeenCalled();
  });

  it('is refused with no document, and while a history replay is unpublished', () => {
    const { result: empty } = renderHook(useHarness, { wrapper: StoreProvider });
    const pristine = live(empty);
    send(empty, { type: 'PARK_LIVE_DOCUMENT' });
    expect(live(empty)).toBe(pristine);
    expect(empty.current.store.isWorkspaceShell()).toBe(false);

    const { result } = twoPhotos();
    const state = live(result);
    const attempt = result.current.store.beginHistoryReplayPresentation(state.documentId, state.documentRevision);
    send(result, { type: 'PARK_LIVE_DOCUMENT' });
    expect(live(result)).toBe(state);

    result.current.store.cancelHistoryReplayPresentation(attempt);
    send(result, { type: 'PARK_LIVE_DOCUMENT' });
    expect(result.current.store.isWorkspaceShell()).toBe(true);
  });

  it('whose reducer throws keeps the photo live and not parked', () => {
    const { result, idB } = twoPhotos();
    const before = live(result);

    captureControl.failWith = BOOM;
    expect(() => send(result, { type: 'PARK_LIVE_DOCUMENT' })).toThrow(BOOM);
    captureControl.failWith = null;

    expect(live(result)).toBe(before);
    // Observed through its effect: only a parked id can be released.
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    send(result, releaseParked(idB));
    expect(dispose).not.toHaveBeenCalled();
  });

  it('followed at once by the release of that photo ends only that photo', () => {
    const { result, a, idA, idB } = twoPhotos();
    const raster = bitmap();
    const charge = vi.fn();
    act(() => result.current.store.adoptLayerBitmaps([raster]));
    getAssetRegistry().attachDocumentRelease(idB, charge);
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');

    act(() => {
      result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
      result.current.dispatch(releaseParked(idB));
    });

    expect(raster.close).toHaveBeenCalledTimes(1);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalledWith(idA);
    expect(result.current.store.isWorkspaceShell()).toBe(true);
    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    expect(live(result).layers).toBe(a.layers);
  });
});

describe('leaving the shell', () => {
  it('a switch reinstates the parked photo exactly, and the placeholder is not parked in its place', () => {
    const { result, a, idB } = shell();

    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: a } });

    expect(captureDocumentSlice(live(result))).toEqual(a);
    expect(live(result).history).toBe(a.history);
    expect(live(result).layers).toBe(a.layers);
    expect(result.current.store.isWorkspaceShell()).toBe(false);

    // With B released nothing may be left parked, or closing the last photo would be refused.
    send(result, releaseParked(idB));
    send(result, { type: 'CLOSE_LIVE_DOCUMENT' });
    expect(live(result).documentId).toBe('uninitialized');
    expect(result.current.store.isWorkspaceShell()).toBe(false);
  });

  it('a replay attempt filed under the placeholder does not hold a switch up', () => {
    const { result, a, idA } = shell();
    const state = live(result);
    result.current.store.beginHistoryReplayPresentation(state.documentId, state.documentRevision);

    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: a } });

    expect(live(result).documentId).toBe(idA);
  });

  it('a switch to a photo that is not parked is refused, in the shell and in an ordinary empty workspace', () => {
    const { result, a } = shell();
    const before = live(result);
    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: { ...a, documentId: 'never-opened' } } });
    expect(live(result)).toBe(before);

    const { result: empty } = renderHook(useHarness, { wrapper: StoreProvider });
    const pristine = live(empty);
    send(empty, { type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    expect(live(empty)).toBe(pristine);
  });

  it('a photo reactivated before the parking effects have run keeps its bitmaps and assets', () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    let returnTo: DocumentSlice | null = null;
    // Reacts in the layout phase of the commit that shows the shell, before that commit's passive cleanups.
    function ReactivateAtOnce({ children }: { children: ReactNode }) {
      const [store, rawDispatch] = useStore();
      const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
      useLayoutEffect(() => {
        if (!returnTo || !store.isWorkspaceShell()) return;
        const incoming = returnTo;
        returnTo = null;
        dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
      });
      return children;
    }
    const { result } = renderHook(useHarness, {
      wrapper: ({ children }) => (
        <StoreProvider>
          <ReactivateAtOnce>{children}</ReactivateAtOnce>
        </StoreProvider>
      ),
    });
    const id = `p581-shell-${++photoSerial}-quick`;
    send(result, replaceAction(id, 'A', false));
    const raster = bitmap();
    act(() => result.current.store.adoptLayerBitmaps([raster]));

    returnTo = captureDocumentSlice(live(result));
    send(result, { type: 'PARK_LIVE_DOCUMENT' });

    expect(returnTo).toBeNull();
    expect(live(result).documentId).toBe(id);
    expect(raster.close).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalledWith(id);
  });

  it('a failed release keeps that photo fenced and the shell closed to new documents until a retry succeeds', () => {
    const { result, unmount, tag, a, idB, b } = shell();
    const charge = vi.fn();
    getAssetRegistry().attachDocumentRelease(idB, charge);
    vi.spyOn(DocumentPresentationScope.prototype, 'releaseDocument').mockImplementationOnce(() => {
      throw BOOM;
    });
    const release = () => send(result, releaseParked(idB));

    expect(release).toThrow(BOOM);
    const before = live(result);
    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
    send(result, replaceAction(`${tag}-new`, 'N', false));
    expect(live(result)).toBe(before);
    expect(result.current.store.isWorkspaceShell()).toBe(true);
    expect(charge).not.toHaveBeenCalled();

    release();
    release();
    // The retry frees the way out, but proves nothing was closed, so the charge stays until teardown.
    expect(charge).not.toHaveBeenCalled();
    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    expect(live(result).documentId).toBe(a.documentId);
    unmount();
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it('releasing the last parked photo leaves an ordinary empty workspace that can open a document', () => {
    const { result, tag, idA, idB } = shell();
    send(result, releaseParked(idA));
    expect(result.current.store.isWorkspaceShell()).toBe(true);
    send(result, releaseParked(idB));
    expect(result.current.store.isWorkspaceShell()).toBe(false);

    send(result, replaceAction(`${tag}-new`, 'N', false));

    expect(live(result).documentId).toBe(`${tag}-new`);
  });

  it('unmounting from the shell ends every parked photo', () => {
    const { result, unmount, idA, idB } = shell();
    const charge = vi.fn();
    getAssetRegistry().attachDocumentRelease(idA, charge);
    getAssetRegistry().attachDocumentRelease(idB, charge);
    void result;

    unmount();

    expect(charge).toHaveBeenCalledTimes(2);
  });
});

const selection: Selection = {
  id: 'late',
  isActive: true,
  lifecycle: 'committed',
  geometry: 'polygon',
} as unknown as Selection;

type Shell = ReturnType<typeof shell>;

/** One real payload per action kind. The type makes a new kind fail to compile here until it has one. */
const SAMPLES: Record<ActionType, (h: Shell) => Record<string, unknown>> = {
  SET_HAS_IMAGE: () => ({ payload: true }),
  SET_HAS_UNSAVED_CHANGES: () => ({ payload: true }),
  SET_FILE_NAME: () => ({ payload: 'late.png' }),
  SET_ORIGINAL_IMAGE: () => ({ payload: true }),
  SET_SIZE: () => ({ payload: { width: 5, height: 5 } }),
  SET_TOOL_NAME: () => ({ payload: 'brush' }),
  SET_LAYERS: () => ({ payload: photoLayers('late') }),
  SET_ACTIVE_LAYER: () => ({ payload: 'target' }),
  ADD_LAYER: () => ({ payload: { layers: photoLayers('late'), activeLayerId: 'target' } }),
  PROMOTE_LAYER_PRESENTATIONS: () => ({
    payload: { promotions: [{ layerId: 'target', canvas: document.createElement('canvas'), bitmap: bitmap() }] },
  }),
  REORDER_LAYERS: () => ({ payload: { layerToMoveId: 'target', afterWhichLayerId: null } }),
  BATCH_UPDATES: () => ({ payload: { fileName: 'late.png', hasUnsavedChanges: true } }),
  APPLY_SAVE_RECEIPT: () => ({
    payload: {
      receipt: issueSaveReceipt({
        documentId: 'late-document',
        fileName: 'late.png',
        cursor: { documentRevision: 0, branchRevision: 0, historyIndex: 0 },
      }),
      markSaved: true,
    },
  }),
  COMMIT_DOCUMENT_EDIT: () => ({
    payload: {
      updates: { layers: photoLayers('late') },
      historyItem: createHistoryItem({ layerId: 'target', actionName: 'late edit' } as never),
    },
  }),
  APPLY_HISTORY_REPLAY: ({ a }) => ({
    payload: {
      updates: { layers: a.layers, documentFrame: frame, totalSize: size },
      timeline: { entries: a.history, cursor: 0, branchRevision: 0 },
    },
  }),
  REPLACE_DOCUMENT: ({ tag }) => ({ ...replaceAction(`${tag}-new`, 'N', false) }),
  SWITCH_DOCUMENT: ({ a }) => ({ payload: { incoming: a } }),
  RELEASE_PARKED_DOCUMENT: ({ idB }) => releaseParked(idB),
  CLOSE_LIVE_DOCUMENT: () => ({}),
  PARK_LIVE_DOCUMENT: () => ({}),
  SET_DURABLE_STATUS: () => ({ payload: { status: 'stale', diagnostics: [] } }),
  SET_COLOR: () => ({ payload: '#abcdef' }),
  SET_BACKGROUND_COLOR: () => ({ payload: '#abcdef' }),
  SWAP_COLORS: () => ({}),
  RESET_COLORS: () => ({}),
  SET_SELECTIONS: () => ({ payload: [selection] }),
  ADD_SELECTION: () => ({ payload: selection }),
  COMMIT_SELECTION: () => ({ payload: selection }),
  UPDATE_SELECTION: () => ({ payload: selection }),
  MOVE_SELECTION: () => ({ payload: selection }),
  SET_ACTIVE_SELECTION: () => ({ payload: 'late' }),
  START_SELECTION_DRAFT: () => ({ payload: { sourceTool: 'freehand-lasso' } }),
  CANCEL_SELECTION_DRAFT: () => ({}),
  SET_SELECTION_CLIPBOARD: () => ({ payload: null }),
  MARK_SELECTION_COPIED: () => ({ payload: { id: 'late' } }),
  CLEAR_SELECTIONS: () => ({}),
  PUBLISH_RUNTIME_PRESENTATION: () => ({ payload: { layers: {} } }),
  ADOPT_LAYER_BITMAPS: () => ({ payload: { bitmaps: [bitmap()] } }),
  SET_DURABLE_PRESENTATION: () => ({ payload: { record: { status: 'unpublished', cursor: null, reason: null } } }),
  COMMIT_HISTORY_PLAN: () => ({ payload: { replay: {}, presentation: null } }),
};

const ALLOWED: ActionType[] = [
  'ADOPT_LAYER_BITMAPS',
  'PROMOTE_LAYER_PRESENTATIONS',
  'RELEASE_PARKED_DOCUMENT',
  'RESET_COLORS',
  'SET_BACKGROUND_COLOR',
  'SET_COLOR',
  'SET_SELECTION_CLIPBOARD',
  'SET_TOOL_NAME',
  'SWAP_COLORS',
  'SWITCH_DOCUMENT',
];
const ALL = Object.keys(SHELL_ACTION_POLICY) as ActionType[];
const REFUSED = ALL.filter((type) => !ALLOWED.includes(type));
/** Every kind takes this one path at run time; the internal ones are only hidden from the public type. */
const sendKind = (h: Shell, type: ActionType) => send(h.result, { type, ...SAMPLES[type](h) } as unknown as Action);

describe('the edit fence of the shell', () => {
  it('allows exactly the named kinds', () => {
    expect(ALL.filter((type) => SHELL_ACTION_POLICY[type] === 'allowed').sort()).toEqual(ALLOWED);
  });

  it.each(REFUSED)('refuses %s: no state change, no live document, and the parked photos stay reachable', (type) => {
    const h = shell();
    const { result, a, b } = h;
    const before = live(result);

    sendKind(h, type);

    expect(live(result)).toBe(before);
    expect(result.current.store.documentId).toBe('uninitialized');
    expect(result.current.store.isWorkspaceShell()).toBe(true);
    for (const incoming of [a, b]) {
      send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming } });
      expect(captureDocumentSlice(live(result))).toEqual(incoming);
    }
  });

  it('refuses a new document beside parked ones even when it asks to retain the outgoing one', () => {
    const { result, tag } = shell();
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const before = live(result);

    send(result, replaceAction(`${tag}-new`, 'N', true));

    expect(live(result)).toBe(before);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('lets the shared tool and colours change, and nothing of a document with them', () => {
    const { result } = shell();
    const documentBefore = captureDocumentSlice(live(result));

    send(result, { type: 'SET_TOOL_NAME', payload: 'brush' as never });
    send(result, { type: 'SET_COLOR', payload: '#111111' });
    send(result, { type: 'SET_BACKGROUND_COLOR', payload: '#222222' });
    send(result, { type: 'SWAP_COLORS' });
    expect(live(result)).toMatchObject({ toolName: 'brush', color: '#222222', backgroundColor: '#111111' });
    send(result, { type: 'RESET_COLORS' });
    expect(live(result)).toMatchObject({ color: '#000000', backgroundColor: '#ffffff' });
    const clipboard = { id: 'clip' } as never;
    send(result, { type: 'SET_SELECTION_CLIPBOARD', payload: clipboard });
    expect(live(result).selectionClipboard).toBe(clipboard);

    expect(captureDocumentSlice(live(result))).toEqual(documentBefore);
    expect(result.current.store.isWorkspaceShell()).toBe(true);
  });

  it('closes a presentation bitmap that arrives late instead of leaking it', () => {
    const { result } = shell();
    const before = live(result);
    const late = bitmap();

    send(result, {
      type: 'PROMOTE_LAYER_PRESENTATIONS',
      payload: { promotions: [{ layerId: 'target', canvas: document.createElement('canvas'), bitmap: late }] },
    });

    expect(late.close).toHaveBeenCalledTimes(1);
    expect(live(result)).toBe(before);
  });

  it('takes ownership of a raster whose edit was refused and closes it when a photo returns, unless that photo owns it too', () => {
    const { result, b } = twoPhotos();
    const shared = bitmap();
    const orphan = bitmap();
    act(() => result.current.store.adoptLayerBitmaps([shared]));
    send(result, { type: 'PARK_LIVE_DOCUMENT' });

    act(() => result.current.store.adoptLayerBitmaps([orphan, shared]));
    send(result, { type: 'SWITCH_DOCUMENT', payload: { incoming: b } });

    expect(orphan.close).toHaveBeenCalledTimes(1);
    expect(shared.close).not.toHaveBeenCalled();
  });

  it('does not fence a workspace that has a live photo, or one with no photo at all', () => {
    const { result } = twoPhotos();
    send(result, { type: 'SET_FILE_NAME', payload: 'renamed.png' });
    expect(live(result).fileName).toBe('renamed.png');

    const { result: empty } = renderHook(useHarness, { wrapper: StoreProvider });
    send(empty, { type: 'SET_FILE_NAME', payload: 'untitled.png' });
    expect(live(empty).fileName).toBe('untitled.png');
  });
});

describe('the registry and the store together', () => {
  function bind(h: ReturnType<typeof twoPhotos>) {
    const { result, a } = h;
    const workspace = createWorkspaceStore<DocumentSlice, DocumentSlice>({
      prepare: async (target) => target.data,
      publish: () => {
        throw new Error('unexpected outgoing photo');
      },
      publishFromEmpty: (incoming) => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
        if (live(result).documentId !== incoming.documentId) throw new Error('the store refused the switch');
      },
    });
    const sessionA = workspace.open({ label: 'photo.jpg', data: a });
    const sessionB = workspace.openActive({ label: 'photo.jpg', data: h.b });
    const park = () =>
      act(() =>
        workspace.commit(() => {
          workspace.parkActive(sessionB, captureDocumentSlice(live(result)));
          result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
          if (!result.current.store.isWorkspaceShell()) throw new Error('the store refused to park');
        })
      );
    return { workspace, sessionA, sessionB, park };
  }

  it('park, then activate the survivor: both sides agree at every step', async () => {
    const h = twoPhotos();
    const { workspace, sessionA, park } = bind(h);

    park();
    expect(workspace.getSnapshot().activeId).toBeNull();
    expect(h.result.current.store.isWorkspaceShell()).toBe(true);

    await act(async () => {
      await expect(workspace.switchTo(sessionA)).resolves.toEqual({ ok: true });
    });
    expect(workspace.getSnapshot().activeId).toBe(sessionA);
    expect(live(h.result).documentId).toBe(h.idA);
  });

  it('a store that refuses to park rolls the registry back to the photo that is still live', () => {
    const h = twoPhotos();
    const { workspace, sessionB, park } = bind(h);
    const state = live(h.result);
    h.result.current.store.beginHistoryReplayPresentation(state.documentId, state.documentRevision);

    expect(park).toThrow('the store refused to park');

    expect(workspace.getSnapshot().activeId).toBe(sessionB);
    expect(live(h.result)).toBe(state);
  });
});
