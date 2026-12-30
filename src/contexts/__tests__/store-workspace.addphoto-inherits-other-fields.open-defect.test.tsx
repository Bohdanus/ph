import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { pageView } from '../open-physical-scope.ts';
import { StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { useLayers } from '../useLayer.ts';
import { OPEN_DOCUMENT_ACTION, REMOVE_ACTION } from '../../util/constants.ts';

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

/** The imported B payload deliberately omits document-owned fields. */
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
  return { store, dispatch, layers: useLayers(), binding: useEditorWorkspace() };
}

function documentSnapshot(state: StoreData) {
  return {
    documentId: state.documentId,
    fileName: state.fileName,
    hasUnsavedChanges: state.hasUnsavedChanges,
    activeLayerId: state.activeLayerId,
    historyIndex: state.historyIndex,
    history: state.history.map(({ id, actionName, layerId }) => ({ id, actionName, layerId })),
    layers: Object.entries(state.layers)
      .map(([id, layer]) => ({
        id,
        name: layer.name,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    deletedLayers: Object.entries(state.deletedLayers)
      .map(([id, layer]) => ({
        id,
        name: layer.name,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function liveDocumentSnapshot(state: StoreData) {
  return {
    ...documentSnapshot(state),
    documentRevision: state.documentRevision,
    branchRevision: state.branchRevision,
    rasterState: Object.entries(state.layers)
      .map(([id, layer]) => ({ id, hasBitmap: layer.bitmap !== null, hasTmpCanvas: layer.tmpCanvas !== null }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    deletedRasterState: Object.entries(state.deletedLayers)
      .map(([id, layer]) => ({ id, hasBitmap: layer.bitmap !== null, hasTmpCanvas: layer.tmpCanvas !== null }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function workspaceSnapshot(snapshot: {
  activeId: string | null;
  sessions: ReadonlyArray<Readonly<{ id: string; label: string; data: Readonly<{ documentId: string }> }>>;
}) {
  return {
    activeId: snapshot.activeId,
    sessions: snapshot.sessions
      .map(({ id, label, data }) => ({ id, label, documentId: data.documentId }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function openA() {
  const { result } = renderHook(useHarness, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: minimalPayload('photo-a', 'A', ['base', 'target']),
    });
  });
  const snapshot = result.current.binding.workspace.getSnapshot();
  expect(snapshot.sessions).toHaveLength(1);
  expect(snapshot.sessions[0]?.data.documentId).toBe('photo-a');
  return { result, binding: result.current.binding, a: snapshot.activeId! };
}

function addB(env: ReturnType<typeof openA>) {
  let sessionId = '';
  act(() => {
    const outcome = env.binding.addPhoto({ label: 'B.jpg', payload: minimalPayload('photo-b', 'B', ['base']) });
    expect(outcome).toMatchObject({ ok: true });
    if (outcome.ok) sessionId = outcome.sessionId;
  });
  expect(sessionId).not.toBe('');
  return sessionId;
}

function expectB(env: ReturnType<typeof openA>, sessionId: string) {
  const state = env.result.current.store.getCurrentState();
  expect(state.documentId).toBe('photo-b');
  expect(Object.keys(state.layers)).toEqual(['base']);
  expect(state.layers.base?.name).toBe('B-base');
  expect(state.deletedLayers).toEqual({});
  expect(state.activeLayerId).toBeNull();
  expect(state.history.map(({ id, actionName }) => ({ id, actionName }))).toEqual([
    { id: 'baseline-photo-b', actionName: OPEN_DOCUMENT_ACTION },
  ]);
  expect(env.binding.workspace.getSnapshot().activeId).toBe(sessionId);
}

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

describe('addPhoto isolates document-owned fields', () => {
  it("B does not open with A's deleted layers (the trash is per document)", async () => {
    const env = openA();
    try {
      act(() => env.result.current.layers.removeLayer('target'));
      const removedA = env.result.current.store.getCurrentState();
      expect(removedA.layers.target).toBeUndefined();
      expect(Object.keys(removedA.deletedLayers)).toEqual(['target']);
      expect(removedA.deletedLayers.target).toMatchObject({ name: 'A-target', bitmap: null, tmpCanvas: null });
      expect(pageView().heavyHeld()).toBe(true);

      const beforeStore = liveDocumentSnapshot(removedA);
      const rosterBefore = env.binding.workspace.getSnapshot();
      const beforeRoster = workspaceSnapshot(rosterBefore);
      act(() => {
        expect(env.binding.addPhoto({ label: 'B.jpg', payload: minimalPayload('photo-b', 'B', ['base']) })).toEqual({
          ok: false,
          reason: 'busy',
        });
      });
      expect(env.result.current.store.getCurrentState()).toBe(removedA);
      expect(liveDocumentSnapshot(env.result.current.store.getCurrentState())).toEqual(beforeStore);
      expect(env.binding.workspace.getSnapshot()).toBe(rosterBefore);
      expect(workspaceSnapshot(env.binding.workspace.getSnapshot())).toEqual(beforeRoster);

      await settlePage();
      const b = addB(env);
      expectB(env, b);
    } finally {
      await settlePage();
    }
  });

  it('restores the outgoing trash and selected surviving layer after switching back', async () => {
    const env = openA();
    try {
      act(() => expect(env.result.current.layers.setActiveLayer('target')).toBe(true));
      expect(env.result.current.store.getCurrentState().activeLayerId).toBe('target');
      const selectedA = env.result.current.store.getCurrentState();
      const historyBefore = selectedA.history;
      const cursorBefore = selectedA.historyIndex;

      act(() => env.result.current.layers.removeLayer('target'));
      const removedA = env.result.current.store.getCurrentState();
      const trash = removedA.deletedLayers;
      expect(removedA.documentId).toBe('photo-a');
      expect(removedA.layers.target).toBeUndefined();
      expect(removedA.layers.base?.name).toBe('A-base');
      expect(removedA.activeLayerId).toBe('base');
      expect(trash.target).toMatchObject({ name: 'A-target', bitmap: null, tmpCanvas: null });
      expect(removedA.history).toHaveLength(historyBefore.length + 1);
      expect(removedA.historyIndex).toBe(cursorBefore + 1);
      expect(removedA.history.at(-1)).toMatchObject({ actionName: REMOVE_ACTION, layerId: 'target' });
      const removedSnapshot = documentSnapshot(removedA);

      await settlePage();
      const b = addB(env);
      expectB(env, b);
      const photoBSnapshot = documentSnapshot(env.result.current.store.getCurrentState());

      await act(async () => {
        await expect(env.binding.workspace.switchTo(env.a)).resolves.toEqual({ ok: true });
      });
      const restoredA = env.result.current.store.getCurrentState();
      expect(restoredA.documentId).toBe('photo-a');
      expect(restoredA.activeLayerId).toBe('base');
      expect(restoredA.deletedLayers).toBe(trash);
      expect(restoredA.deletedLayers.target).toMatchObject({ name: 'A-target', bitmap: null, tmpCanvas: null });
      expect(restoredA.history).toBe(removedA.history);
      expect(documentSnapshot(restoredA)).toEqual(removedSnapshot);

      await act(async () => {
        await expect(env.binding.workspace.switchTo(b)).resolves.toEqual({ ok: true });
      });
      expect(documentSnapshot(env.result.current.store.getCurrentState())).toEqual(photoBSnapshot);
    } finally {
      await settlePage();
    }
  });

  it("B does not open with an active layer id that is not one of B's layers", async () => {
    const env = openA();
    try {
      act(() => expect(env.result.current.layers.setActiveLayer('target')).toBe(true));
      const selectedA = env.result.current.store.getCurrentState();
      expect(selectedA.activeLayerId).toBe('target');
      const aSnapshot = documentSnapshot(selectedA);
      const b = addB(env);
      expectB(env, b);
      await act(async () => {
        await expect(env.binding.workspace.switchTo(env.a)).resolves.toEqual({ ok: true });
      });
      expect(env.result.current.store.getCurrentState().activeLayerId).toBe('target');
      expect(documentSnapshot(env.result.current.store.getCurrentState())).toEqual(aSnapshot);
    } finally {
      await settlePage();
    }
  });
});
