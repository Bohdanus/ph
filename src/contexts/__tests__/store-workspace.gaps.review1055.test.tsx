import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { createStoreWorkspace } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

/** PEWORK-1055 independent review: workspace-binding tests for the mutants that survive the landed tests. */
const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const BOOM = new Error('boom');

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

function replacePayload(documentId: string, tag: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = photoLayers(tag);
  return {
    documentId,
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
  };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

afterEach(() => vi.restoreAllMocks());

describe('closing the last photo when the failing disposal never started (PEWORK-1055 review)', () => {
  // Mutant: the catch closes the session unconditionally. The store still has the photo live, so the binding would disagree.
  it('keeps the session and the live photo, and a retry closes both', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { result } = renderHook(useHarness, { wrapper: StoreProvider });
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action: Action) => result.current.dispatch(action),
    });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('g1055-keep', 'A') }));
    const session = binding.adoptLive('photo.jpg')!;
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });
    await act(async () => {
      await expect(binding.closePhoto(session, async () => 'discard')).rejects.toBe(BOOM);
    });
    expect(result.current.store.getCurrentState().documentId).toBe('g1055-keep');
    expect(binding.workspace.getSnapshot().sessions).toHaveLength(1);

    await act(async () => {
      await expect(binding.closePhoto(session, async () => 'discard')).resolves.toMatchObject({ ok: true });
    });
    expect(result.current.store.getCurrentState().documentId).toBe('uninitialized');
    expect(binding.workspace.getSnapshot().sessions).toHaveLength(0);
  });
});

describe('addPhoto when the replacement commits before the dispatch throws (PEWORK-1055 review)', () => {
  // Mutants: the catch registers nothing / registers when nothing committed / swallows the error / forgets to save the outgoing slice.
  it('registers the committed photo, saves the outgoing slice, rethrows, and leaves the binding usable', async () => {
    const { result } = renderHook(useHarness, { wrapper: StoreProvider });
    let failReplace = false;
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action: Action) => {
        result.current.dispatch(action);
        if (failReplace && action.type === 'REPLACE_DOCUMENT') throw BOOM;
      },
    });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('g1055-add-a', 'A') }));
    const a = binding.adoptLive('photo.jpg')!;
    // An edit made after adoption: only the outgoing slice captured by addPhoto carries it.
    act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));

    failReplace = true;
    let thrown: unknown;
    act(() => {
      try {
        binding.addPhoto({ label: 'b.jpg', payload: replacePayload('g1055-add-b', 'B') });
      } catch (error) {
        thrown = error;
      }
    });
    failReplace = false;

    expect(thrown).toBe(BOOM);
    const snapshot = binding.workspace.getSnapshot();
    expect(snapshot.sessions).toHaveLength(2);
    expect(snapshot.sessions.find((session) => session.id === snapshot.activeId)?.data.documentId).toBe('g1055-add-b');
    expect(snapshot.sessions.find((session) => session.id === a)?.data.hasUnsavedChanges).toBe(true);

    await act(async () => {
      await expect(binding.workspace.switchTo(a)).resolves.toMatchObject({ ok: true });
    });
    expect(result.current.store.getCurrentState().documentId).toBe('g1055-add-a');
  });
});

describe('closing a parked photo (PEWORK-1055 review)', () => {
  // Mutant: the RELEASE dispatch runs before the session is removed, so a release callback still sees the session.
  it('has already removed the session when the document release callbacks run', () => {
    const { result } = renderHook(useHarness, { wrapper: StoreProvider });
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action: Action) => result.current.dispatch(action),
    });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('g1055-order-a', 'A') }));
    const a = binding.adoptLive('photo.jpg')!;
    act(() => {
      binding.addPhoto({ label: 'b.jpg', payload: replacePayload('g1055-order-b', 'B') });
    });
    let sessionVisibleDuringRelease: boolean | undefined;
    getAssetRegistry().attachDocumentRelease('g1055-order-a', () => {
      sessionVisibleDuringRelease = binding.workspace.getSnapshot().sessions.some((session) => session.id === a);
    });
    act(() => {
      expect(binding.close(a)).toBe(true);
    });
    expect(sessionVisibleDuringRelease).toBe(false);
  });
});
