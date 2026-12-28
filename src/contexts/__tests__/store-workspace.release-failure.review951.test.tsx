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

/**
 * A failed release must leave the session available for retry. Closing a
 * partially disposed live document must also keep the workspace consistent.
 */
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

/** A is parked, B is live and active. */
function twoPhotos(aId: string, bId: string) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const binding = createStoreWorkspace({
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action: Action) => result.current.dispatch(action),
  });
  act(() => {
    result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(aId, 'A') });
  });
  const a = binding.adoptLive('photo.jpg')!;
  let b = '';
  act(() => {
    const outcome = binding.addPhoto({ label: 'photo.jpg', payload: replacePayload(bId, 'B') });
    if (outcome.ok) b = outcome.sessionId;
  });
  return { result, binding, a, b };
}

afterEach(() => vi.restoreAllMocks());

describe('closing a parked photo when the store throws while releasing it', () => {
  it('propagates the store failure to the caller instead of reporting a close that did not complete', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { binding, a } = twoPhotos('r951-ws1-a', 'r951-ws1-b');
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });

    await act(async () => {
      await expect(binding.closePhoto(a, async () => 'discard')).rejects.toBe(BOOM);
    });
  });

  it('a failed parked release retains its session for retry before closing the last photo', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { binding, a, b } = twoPhotos('r951-ws2-a', 'r951-ws2-b');
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });
    await act(async () => {
      await expect(binding.closePhoto(a, async () => 'discard')).rejects.toBe(BOOM);
    });

    expect(binding.workspace.getSnapshot().sessions.some((session) => session.id === a)).toBe(true);
    act(() => {
      expect(binding.close(a)).toBe(true);
    });
    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(b, async () => 'discard');
    });

    expect(outcome).toMatchObject({ ok: true });
  });

  it('the workspace API can retry the release of a photo whose release threw', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { binding, a } = twoPhotos('r951-ws3-a', 'r951-ws3-b');
    dispose.mockImplementationOnce(() => {
      throw BOOM;
    });
    await act(async () => {
      await expect(binding.closePhoto(a, async () => 'discard')).rejects.toBe(BOOM);
    });

    act(() => {
      binding.close(a);
    });

    expect(dispose.mock.calls.filter(([id]) => id === 'r951-ws3-a')).toHaveLength(2);
  });
  it('removes the last session if a partial live close commits before throwing', async () => {
    const { result } = renderHook(useHarness, { wrapper: StoreProvider });
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action: Action) => result.current.dispatch(action),
    });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('r1055-last', 'A') }));
    const session = binding.adoptLive('photo.jpg')!;
    const bitmap = {
      width: 4,
      height: 4,
      close: vi.fn(() => {
        throw BOOM;
      }),
    } as unknown as ImageBitmap;
    getAssetRegistry().registerBaseline('r1055-last', bitmap);
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      await expect(binding.closePhoto(session, async () => 'discard')).resolves.toMatchObject({ ok: true });
    });
    expect(reported).toHaveBeenCalledWith(expect.any(String), BOOM);
    reported.mockRestore();
    expect(result.current.store.getCurrentState().documentId).toBe('uninitialized');
    expect(binding.workspace.getSnapshot().sessions).toHaveLength(0);
  });
});
