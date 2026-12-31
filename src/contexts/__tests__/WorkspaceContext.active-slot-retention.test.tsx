/**
 * PEWORK-1414: the workspace registry keeps no copy of the live photo's document state.
 *
 * REAL: StoreProvider, WorkspaceProvider, useLayers, useHistory. REPLACED: the final canvas draw (jsdom has none).
 *
 * The oracle is reachability: every object the registry snapshot can reach is enumerated and tested against identities taken
 * from the store before it moved on. It proves what the registry references, not process memory: another owner (React, the
 * asset registry) may still hold the same object, and no garbage collection is timed here.
 */
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { captureDocumentSlice } from '../document-slice.ts';
import { pageView } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { inspectWorkspaceRegistry } from '../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});
afterEach(() => vi.restoreAllMocks());

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);

function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const make = (): Record<string, Layer> => ({
    base: createMockLayer({
      id: 'base',
      name: id,
      isBedrock: true,
      pos: { x: 0, y: 0, ...size },
      source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
    }),
    top: createMockLayer({
      id: 'top',
      name: id,
      order: 1,
      pos: { x: 0, y: 0, ...size },
      source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: { x: 0, y: 0, ...size } },
    }),
  });
  return {
    documentId: id,
    // The live layers are separate objects from the opening row's, so an edit supersedes them everywhere.
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers: make(), size, frame },
      },
    ],
    updates: {
      layers: make(),
      totalSize: size,
      documentFrame: frame,
      fileName: id,
      hasImage: true,
      activeLayerId: 'top',
    },
  };
}

function setup() {
  let renders = 0;
  const { result } = renderHook(
    () => {
      renders += 1;
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), history: useHistory(), owner: useEditorWorkspace() };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreProvider>
          <WorkspaceProvider>{children}</WorkspaceProvider>
        </StoreProvider>
      ),
    }
  );
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  const live = () => result.current.store.getCurrentState();
  const registry = () => inspectWorkspaceRegistry(result.current.owner);
  return {
    result,
    live,
    registry,
    renders: () => renders,
    opacity: (value: number) =>
      act(() => result.current.layers.updateLayer('top', { opacity: value }, SET_LAYER_OPACITY_ACTION)),
    undo: () => act(async () => void (await result.current.history.undo())),
    redo: () => act(async () => void (await result.current.history.redo())),
    switchTo: (id: string) =>
      act(async () => expect(await result.current.owner.workspace.switchTo(id)).toEqual({ ok: true })),
    addB: () => act(() => expect(result.current.owner.addPhoto({ label: 'b', payload: payload('b') }).ok).toBe(true)),
  };
}

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

function reachable(...roots: unknown[]): Set<unknown> {
  const seen = new Set<unknown>();
  const queue = [...roots];
  while (queue.length) {
    const value = queue.pop();
    if (typeof value !== 'object' || value === null || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Map) queue.push(...value.keys(), ...value.values());
    else if (value instanceof Set) queue.push(...value);
    else queue.push(...Object.values(value));
  }
  return seen;
}

type Env = ReturnType<typeof setup>;
/** Superseded: gone from the live document. Then the registry must not reach it either. */
function expectReleased(env: Env, name: string, value: unknown) {
  expect(typeof value === 'object' && value !== null, `${name} is an object`).toBe(true);
  expect(reachable(captureDocumentSlice(env.live())).has(value), `${name} left the live document`).toBe(false);
  expect(reachable(env.registry()).has(value), `${name} is reachable from the registry`).toBe(false);
}

describe('the active session slot does not retain superseded document state', () => {
  it('releases the layers, history array and durable document an edit replaced, with no registry write', () => {
    const env = setup();
    const before = env.live();
    const registry = env.registry();
    env.opacity(0.5);
    expect(env.live().layers.top!.opacity).toBe(0.5);
    expectReleased(env, 'layers record', before.layers);
    expectReleased(env, 'edited layer', before.layers.top);
    expectReleased(env, 'history array', before.history);
    expectReleased(env, 'durable document', before.durableDocument);
    expect(env.registry()).toBe(registry);
  });

  it('asks about closing the active photo with its current unsaved flag, not the one it became live with', async () => {
    const env = setup();
    act(() => env.result.current.dispatch({ type: 'BATCH_UPDATES', payload: { hasUnsavedChanges: false } }));
    env.addB();
    const [a] = env.registry().sessions.map((session) => session.id);
    await env.switchTo(a!);
    env.opacity(0.5);
    expect(env.live().hasUnsavedChanges).toBe(true);
    await settlePage();
    let asked: unknown;
    await act(async () => {
      await expect(
        env.result.current.owner.closePhoto(a, async (record) => {
          asked = record.data.hasUnsavedChanges;
          return 'cancel';
        })
      ).resolves.toEqual({ ok: false, reason: 'cancelled' });
    });
    expect(asked).toBe(true);
  });

  it('after A to B to A, releases a redo row that a new edit pruned, and leaves parked B untouched', async () => {
    const env = setup();
    const a = env.registry().activeId!;
    env.opacity(0.5);
    expect(env.live().layers.top!.opacity).toBe(0.5);
    await settlePage();
    env.opacity(0.3);
    expect(env.live().layers.top!.opacity).toBe(0.3);
    await settlePage();
    const pruned = env.live().history[2];
    env.addB();
    const b = env.registry().activeId!;
    await env.switchTo(a);
    const returned = env.live();
    const epoch = env.registry().activationEpoch;
    const parkedB = env.registry().sessions.find((session) => session.id === b);
    expect(returned.history[2]).toBe(pruned);

    await env.undo();
    // Undo keeps the row on purpose: the live timeline can still redo it.
    expect(env.live().history).toContain(pruned);
    await settlePage();
    env.opacity(0.9);
    expect(env.live().history.map((row) => row.args)).toEqual([undefined, { opacity: 0.5 }, { opacity: 0.9 }]);

    expectReleased(env, 'pruned redo row', pruned);
    expectReleased(env, 'returned layers record', returned.layers);
    expectReleased(env, 'returned durable document', returned.durableDocument);
    expect(env.registry().activationEpoch).toBe(epoch);
    expect(env.registry().sessions.find((session) => session.id === b)).toBe(parkedB);
  });

  it('a single-photo File > Open keeps the slot and holds nothing of either document', () => {
    const env = setup();
    const replaced = env.live();
    act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('c') }));
    const opened = env.live();
    env.opacity(0.5);
    expect(env.registry().sessions.map((session) => session.data.documentId)).toEqual(['c']);
    expectReleased(env, 'replaced layers record', replaced.layers);
    expectReleased(env, 'opened layers record', opened.layers);
  });

  it('releases a presentation cache that was replaced at the same revision and cursor', async () => {
    const env = setup();
    const bitmap = () => ({ ...size, close: vi.fn() }) as unknown as ImageBitmap;
    const publish = (next: ImageBitmap) =>
      act(() =>
        env.result.current.store.publishRuntimePresentation({
          ...env.live().layers,
          top: { ...env.live().layers.top!, bitmap: next },
        })
      );
    const first = bitmap();
    publish(first);
    expect(env.live().layers.top!.bitmap).toBe(first);
    env.addB();
    const { sessions } = env.registry();
    // Parked: the registry is now the owner, and must reach it.
    expect(reachable(env.registry()).has(first)).toBe(true);
    await env.switchTo(sessions[0]!.id);
    const { documentRevision, branchRevision, historyIndex } = env.live();
    publish(bitmap());
    expect(env.live()).toMatchObject({ documentRevision, branchRevision, historyIndex });
    expectReleased(env, 'replaced bitmap', first);
  });
});

describe('what the lighter slot must not lose', () => {
  it('A to B to A gives back the exact accepted document, dirty flag and cursor of both photos', async () => {
    const env = setup();
    const a = env.registry().activeId!;
    env.opacity(0.5);
    expect(env.live().layers.top!.opacity).toBe(0.5);
    await settlePage();
    env.opacity(0.3);
    expect(env.live().layers.top!.opacity).toBe(0.3);
    await settlePage();
    await env.undo();
    await settlePage();
    const sliceA = captureDocumentSlice(env.live());
    expect([sliceA.layers.top!.opacity, sliceA.historyIndex, sliceA.hasUnsavedChanges]).toEqual([0.5, 1, true]);
    env.addB();
    const b = env.registry().activeId!;
    const sliceB = captureDocumentSlice(env.live());
    expect(sliceB.hasUnsavedChanges).toBe(false);

    await env.switchTo(a);
    for (const [key, value] of Object.entries(sliceA)) expect(env.live()[key as keyof typeof sliceA], key).toBe(value);
    await env.redo();
    expect(env.live().layers.top!.opacity).toBe(0.3);
    await settlePage();
    await env.switchTo(b);
    for (const [key, value] of Object.entries(sliceB)) expect(env.live()[key as keyof typeof sliceB], key).toBe(value);
    await env.switchTo(a);
    expect([env.live().layers.top!.opacity, env.live().historyIndex]).toEqual([0.3, 2]);
  });

  it('a refused switch puts the parked slice back, so the next switch still restores it', async () => {
    const env = setup();
    const a = env.registry().activeId!;
    env.opacity(0.5);
    await settlePage();
    const layersA = env.live().layers;
    env.addB();
    const before = env.registry();
    // B has a navigation in flight, so the store refuses to leave it.
    const { documentId, documentRevision } = env.live();
    const attempt = env.result.current.store.beginHistoryReplayPresentation(documentId, documentRevision);
    await act(async () =>
      expect(await env.result.current.owner.workspace.switchTo(a)).toMatchObject({
        ok: false,
        reason: 'busy',
      })
    );
    expect(env.registry()).toBe(before);
    env.result.current.store.cancelHistoryReplayPresentation(attempt);
    await settlePage();
    await env.switchTo(a);
    expect(env.live().layers).toBe(layersA);
  });

  it('refuses Add while an accepted edit owns presentation, then parks the exact settled A', async () => {
    const env = setup();
    const registry = env.registry();
    const a = registry.activeId!;
    env.opacity(0.5);
    const edited = env.live();
    expect(edited.layers.top!.opacity).toBe(0.5);
    expect(pageView().heavyHeld()).toBe(true);
    act(() => {
      expect(env.result.current.owner.addPhoto({ label: 'b', payload: payload('b') })).toMatchObject({
        ok: false,
        reason: 'busy',
      });
    });
    expect(env.live()).toBe(edited);
    expect(env.registry()).toBe(registry);
    await settlePage();
    const acceptedA = captureDocumentSlice(env.live());
    env.addB();
    expect(env.registry().sessions).toHaveLength(2);
    expect(env.live().documentId).toBe('b');
    await env.switchTo(a);
    for (const [key, value] of Object.entries(acceptedA))
      expect(env.live()[key as keyof typeof acceptedA], key).toBe(value);
  });

  it('the active slot can never be restored as a document', () => {
    const env = setup();
    env.addB();
    const active = env.registry().sessions.find((session) => session.id === env.registry().activeId)!;
    expect(active.data).toEqual({ live: true, documentId: 'b', hasImage: true, hasUnsavedChanges: false });
  });

  it('keeps the dirty flag a photo returned with, for the unload guard while its render is one step behind', async () => {
    const env = setup();
    const a = env.registry().activeId!;
    env.opacity(0.5);
    await settlePage();
    env.addB();
    await env.switchTo(a);
    expect(env.registry().sessions[0]!.data).toMatchObject({ documentId: 'a', hasUnsavedChanges: true });
  });

  it('an edit causes no registry notification and no extra render of a store consumer', () => {
    const env = setup();
    const heard = vi.fn();
    env.result.current.owner.workspace.subscribe(heard);
    env.opacity(0.5);
    const start = env.renders();
    act(() => env.result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
    expect(env.renders() - start).toBe(1);
    expect(heard).not.toHaveBeenCalled();
  });
});
