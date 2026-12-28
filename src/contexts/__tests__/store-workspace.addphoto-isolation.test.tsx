// Reviewer proposal for PEWORK-628 (commit 0e82fd9b0). Goes at src/contexts/__tests__/store-workspace.addphoto-isolation.test.tsx.
// Passes at HEAD. Kills mutants M17 (selections reset dropped), M18 (activeSelectionId), M19 (selectionDraft), M20 (selectionCleared),
// M21 (fileName), M23 (hasImage) and M24 (layers). The landed isolation tests only probe deletedLayers and activeLayerId, so the
// other seven reset fields could be deleted without a test noticing. A B payload that omits a document-owned field must start
// from the EMPTY value, never from the outgoing photo's, and the outgoing photo must get its own value back on a switch.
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
import type { Selection } from '../general-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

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
  return { base: make('base', 0, true) };
}

type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

function payload(documentId: string, tag: string, sparse: boolean): Payload {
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
    updates: sparse
      ? { totalSize: size, documentFrame: frame }
      : { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${tag}.jpg` },
  };
}

const selection = (id: string): Selection => ({
  id,
  isActive: true,
  points: [
    [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
    ],
  ],
  pos: { x: 0, y: 0, width: 4, height: 4 },
  geometry: 'polygon',
  sourceTool: 'freehand-lasso',
  lifecycle: 'committed',
});

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch };
}

function openA() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const binding = createStoreWorkspace({
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => result.current.dispatch(action),
  });
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('photo-a', 'A', false) }));
  const aId = binding.adoptLive('A.jpg')!;
  const live = () => result.current.store.getCurrentState();
  const addB = (sparse: boolean) =>
    act(() => {
      expect(binding.addPhoto({ label: 'B.jpg', payload: payload('photo-b', 'B', sparse) }).ok).toBe(true);
    });
  return { result, binding, aId, live, addB };
}

describe('addPhoto starts every document-owned field empty (PEWORK-628 0e82fd9b0)', () => {
  it('B does not open with A selections or active selection, and A gets them back', async () => {
    const env = openA();
    act(() => env.result.current.dispatch({ type: 'ADD_SELECTION', payload: selection('s1') }));
    expect(env.live().selections.map((s) => s.id)).toEqual(['s1']);
    expect(env.live().activeSelectionId).toBe('s1');
    env.addB(false);
    expect(env.live().documentId).toBe('photo-b');
    expect(env.live().selections).toEqual([]);
    expect(env.live().activeSelectionId).toBeNull();
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.aId)).resolves.toEqual({ ok: true });
    });
    expect(env.live().selections.map((s) => s.id)).toEqual(['s1']);
    expect(env.live().activeSelectionId).toBe('s1');
  });

  it('B does not open with A selection draft', () => {
    const env = openA();
    act(() =>
      env.result.current.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'freehand-lasso' } })
    );
    expect(env.live().selectionDraft.status).toBe('draft');
    env.addB(false);
    expect(env.live().documentId).toBe('photo-b');
    expect(env.live().selectionDraft).toEqual({ status: 'idle' });
  });

  it('B does not open with A cleared-selection record', () => {
    const env = openA();
    act(() => env.result.current.dispatch({ type: 'ADD_SELECTION', payload: selection('s1') }));
    act(() => env.result.current.dispatch({ type: 'CLEAR_SELECTIONS' }));
    expect(env.live().selectionCleared).not.toBeNull();
    env.addB(false);
    expect(env.live().documentId).toBe('photo-b');
    expect(env.live().selectionCleared).toBeNull();
  });

  it('a payload that omits fileName, hasImage and layers opens with the EMPTY values, not A values', () => {
    const env = openA();
    expect(env.live().fileName).toBe('A.jpg');
    expect(env.live().hasImage).toBe(true);
    expect(Object.keys(env.live().layers)).toEqual(['base']);
    env.addB(true);
    const state = env.live();
    expect(state.documentId).toBe('photo-b');
    expect(state.fileName).toBe('');
    expect(state.hasImage).toBe(false);
    expect(state.layers).toEqual({});
  });
});
