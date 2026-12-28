import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function photoLayers(tag: string, ids: string[]): LayersRecord {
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
  return Object.fromEntries(ids.map((id, order) => [id, make(id, order, order === 0)]));
}

type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

/** The shape every landed addPhoto test uses: layers, size, frame, hasImage, fileName and nothing else. */
function minimalPayload(documentId: string, tag: string, ids: string[]): Payload {
  const layers = photoLayers(tag, ids);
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
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${tag}.jpg` },
  };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers() };
}

describe('addPhoto isolates document-owned fields', () => {
  function openA() {
    const { result } = renderHook(useHarness, { wrapper: StoreProvider });
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action) => result.current.dispatch(action),
    });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: minimalPayload('photo-a', 'A', ['base', 'target']),
      });
    });
    binding.adoptLive('A.jpg');
    return { result, binding };
  }
  /** B has only a base layer and its payload does not name deletedLayers, activeLayerId or selections. */
  const addB = ({ binding }: ReturnType<typeof openA>) =>
    act(() => void binding.addPhoto({ label: 'B.jpg', payload: minimalPayload('photo-b', 'B', ['base']) }));

  it("B does not open with A's deleted layers (the trash is per document)", () => {
    const env = openA();
    act(() => {
      env.result.current.layers.removeLayer('target');
    });
    expect(Object.keys(env.result.current.store.getCurrentState().deletedLayers)).not.toHaveLength(0); // A has trash
    addB(env);
    const state = env.result.current.store.getCurrentState();
    expect(state.documentId).toBe('photo-b');
    expect(state.deletedLayers).toEqual({});
  });

  it('restores the outgoing trash and active layer after switching back', async () => {
    const env = openA();
    const a = env.binding.workspace.getSnapshot().activeId!;
    act(() => env.result.current.layers.removeLayer('target'));
    const trash = env.result.current.store.getCurrentState().deletedLayers;
    addB(env);
    expect(env.result.current.store.getCurrentState().deletedLayers).toEqual({});
    await act(async () => {
      await expect(env.binding.workspace.switchTo(a)).resolves.toEqual({ ok: true });
    });
    expect(env.result.current.store.getCurrentState().deletedLayers).toEqual(trash);
  });

  it("B does not open with an active layer id that is not one of B's layers", () => {
    const env = openA();
    act(() => {
      env.result.current.dispatch({ type: 'SET_ACTIVE_LAYER', payload: 'target' });
    });
    expect(env.result.current.store.getCurrentState().activeLayerId).toBe('target'); // the probe is meaningful
    addB(env);
    const state = env.result.current.store.getCurrentState();
    expect(state.documentId).toBe('photo-b');
    expect(state.activeLayerId === null || state.activeLayerId in state.layers).toBe(true);
  });
});
