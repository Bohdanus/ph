/**
 * WHERE: src/contexts/__tests__/store-workspace.addphoto-inherits-other-fields.open-defect.test.tsx
 * (new file; pure jsdom, real StoreProvider; no git, no hooks, no files).
 *
 * OPEN DEFECT, landed as `it.fails` tripwires (flip each to `it` when the defect is fixed). They fail at 77b23dff8. Not a PEWORK-1044 acceptance failure (that card is about
 * `hasUnsavedChanges` and is met); it is the same defect CLASS the card fixed for one field.
 *
 * REPLACE_DOCUMENT is `{ ...state, ...payload.updates, ... }`. PEWORK-1044 defaults ONE document-owned field
 * (`hasUnsavedChanges`) in addPhoto. Every other document-owned slice key (`DOCUMENT_SLICE_KEYS`: deletedLayers,
 * activeLayerId, selections, activeSelectionId, selectionDraft, selectionCleared, fileName, hasImage) is still
 * inherited from the OUTGOING photo when the payload omits it. The two production openers (useApp open file,
 * useLayer new/paste) name all of them explicitly, and addPhoto has no production caller yet, so nothing is
 * broken today; the first real addPhoto caller that builds its payload from the tests' shape (layers, totalSize,
 * documentFrame, hasImage, fileName) would open photo B with photo A's trash, active layer id and selection.
 *
 * Suggested fix when addPhoto gets a caller: default every document-owned key from `captureDocumentSlice(initialState)`
 * (or require the payload to name them in the type) instead of defaulting one flag.
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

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
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

describe('OPEN DEFECT (it.fails): addPhoto and the other document-owned fields (PEWORK-1044 review)', () => {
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

  it.fails("B does not open with A's deleted layers (the trash is per document)", () => {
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

  it.fails("B does not open with an active layer id that is not one of B's layers", () => {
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
