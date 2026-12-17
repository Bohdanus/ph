import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

/**
 * PEWORK-578: the store binding, through the real provider. Two photos share file name, layer ids and size. The registry says which
 * photo is active, the store says which is live, and they only ever move together.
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
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

type Harness = { current: ReturnType<typeof useHarness> };

function setup(wrapHost?: (host: StoreWorkspaceHost) => StoreWorkspaceHost) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const base: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action: Action) => result.current.dispatch(action),
  };
  const binding = createStoreWorkspace(wrapHost ? wrapHost(base) : base);
  return { result, binding };
}

const live = (result: Harness) => result.current.store.getCurrentState();

function twoPhotos() {
  const env = setup();
  act(() => {
    env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
  });
  const a = env.binding.adoptLive('photo.jpg')!;
  let b = '';
  act(() => {
    const outcome = env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
    if (outcome.ok) b = outcome.sessionId;
  });
  return { ...env, a, b };
}

afterEach(() => vi.restoreAllMocks());

describe('store workspace: the registry and the live photo move together', () => {
  it('adopting the live photo and adding a second leaves B live and active, A parked and registered', () => {
    const { result, binding, a, b } = twoPhotos();

    const snapshot = binding.workspace.getSnapshot();
    expect(b).not.toBe('');
    expect(snapshot.sessions.map((s) => s.id)).toEqual([a, b]);
    expect(snapshot.activeId).toBe(b);
    expect(live(result).documentId).toBe('photo-b');
    expect(snapshot.sessions[0]!.data.documentId).toBe('photo-a');
  });

  it('switching reinstates A as the same document, B is parked with the edit it had, and Undo works on each', async () => {
    const { result, binding, a, b } = twoPhotos();
    act(() => {
      result.current.layers.removeLayer('target');
    });
    expect(live(result).layers.target).toBeUndefined();

    await act(async () => {
      await expect(binding.workspace.switchTo(a)).resolves.toEqual({ ok: true });
    });
    expect(live(result).documentId).toBe('photo-a');
    expect(live(result).layers.target?.name).toBe('A-target');
    expect(binding.workspace.getSnapshot().activeId).toBe(a);

    await act(async () => {
      await expect(binding.workspace.switchTo(b)).resolves.toEqual({ ok: true });
    });
    expect(live(result).documentId).toBe('photo-b');
    expect(live(result).layers.target).toBeUndefined();

    act(() => {
      result.current.history.undo();
    });
    expect(live(result).layers.target?.name).toBe('B-target');
    expect(live(result).documentId).toBe('photo-b');
  });

  it('an edit made to A before B was added is kept: A returns with it', async () => {
    const env = setup();
    act(() => {
      env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    const a = env.binding.adoptLive('photo.jpg')!;
    act(() => {
      env.result.current.layers.removeLayer('target');
    });
    act(() => {
      env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
    });

    await act(async () => {
      await env.binding.workspace.switchTo(a);
    });

    expect(live(env.result).documentId).toBe('photo-a');
    expect(live(env.result).layers.target).toBeUndefined();
  });

  it('a store that refuses the switch leaves the registry and the live photo exactly as they were', async () => {
    const env = setup((host) => ({
      ...host,
      dispatch: (action) => {
        if (action.type !== 'SWITCH_DOCUMENT') host.dispatch(action);
      },
    }));
    act(() => {
      env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    const a = env.binding.adoptLive('photo.jpg')!;
    let b = '';
    act(() => {
      const outcome = env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
      if (outcome.ok) b = outcome.sessionId;
    });
    const registryBefore = env.binding.workspace.getSnapshot();

    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.workspace.switchTo(a);
    });

    expect(outcome).toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(env.binding.workspace.getSnapshot()).toBe(registryBefore);
    expect(env.binding.workspace.getSnapshot().activeId).toBe(b);
    expect(live(env.result).documentId).toBe('photo-b');
  });

  it('refuses to switch, and to add a photo, when something replaced the live photo behind the registry', async () => {
    const { result, binding, a } = twoPhotos();
    act(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-rogue', 'R') });
    });
    const registryBefore = binding.workspace.getSnapshot();

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.workspace.switchTo(a);
    });
    expect(outcome).toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(binding.workspace.getSnapshot()).toBe(registryBefore);
    expect(live(result).documentId).toBe('photo-rogue');

    let added: unknown;
    act(() => {
      added = binding.addPhoto({ label: 'x', payload: replacePayload('photo-c', 'C') });
    });
    expect(added).toEqual({ ok: false, reason: 'live-mismatch' });
    expect(live(result).documentId).toBe('photo-rogue');
  });

  it('addPhoto with no active session is refused and does not touch the store', () => {
    const { result, binding } = setup();
    act(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    let outcome: unknown;
    act(() => {
      outcome = binding.addPhoto({ label: 'x', payload: replacePayload('photo-b', 'B') });
    });

    expect(outcome).toEqual({ ok: false, reason: 'no-active-photo' });
    expect(live(result).documentId).toBe('photo-a');
  });

  it('a payload naming a parked photo is refused before the store is touched', () => {
    const { result, binding, a } = twoPhotos();
    const before = binding.workspace.getSnapshot();
    void a;

    let outcome: unknown;
    act(() => {
      outcome = binding.addPhoto({ label: 'again', payload: replacePayload('photo-a', 'A2') });
    });

    expect(outcome).toEqual({ ok: false, reason: 'duplicate-document' });
    expect(binding.workspace.getSnapshot()).toBe(before);
    expect(live(result).documentId).toBe('photo-b');
  });

  it('a payload naming the LIVE photo is refused before the store is touched: accepted A is not reset', () => {
    const { result, binding } = twoPhotos();
    const stateBefore = live(result);
    const registryBefore = binding.workspace.getSnapshot();

    let outcome: unknown;
    act(() => {
      outcome = binding.addPhoto({ label: 'again', payload: replacePayload('photo-b', 'B-again') });
    });

    expect(outcome).toEqual({ ok: false, reason: 'duplicate-document' });
    expect(live(result)).toBe(stateBefore);
    expect(binding.workspace.getSnapshot()).toBe(registryBefore);
  });

  it('syncActive refuses a live photo the registry did not open, and writes nothing', () => {
    const { result, binding } = twoPhotos();
    act(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-rogue', 'R') });
    });
    const registryBefore = binding.workspace.getSnapshot();

    expect(binding.syncActive()).toBe(false);

    expect(binding.workspace.getSnapshot()).toBe(registryBefore);
  });

  it('adoptLive refuses the pre-document placeholder', () => {
    const { binding } = setup();

    expect(binding.adoptLive('nothing')).toBeNull();
    expect(binding.workspace.getSnapshot().sessions).toEqual([]);
  });

  it('a registry listener that throws while the switch activates B rolls the registry back and leaves A live', async () => {
    const { result, binding, a, b } = twoPhotos();
    const before = binding.workspace.getSnapshot();
    const off = binding.workspace.subscribe(() => {
      throw new Error('listener failed');
    });

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.workspace.switchTo(a);
    });
    off();

    expect(outcome).toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(binding.workspace.getSnapshot().activeId).toBe(b);
    expect(binding.workspace.getSnapshot()).toBe(before);
    expect(live(result).documentId).toBe('photo-b');
  });

  it('addPhoto changes the registry in ONE step: no listener sees the new photo live but the old one active', () => {
    const env = setup();
    act(() => {
      env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    env.binding.adoptLive('photo.jpg');
    const seen: { active: string | null; live: string }[] = [];
    env.binding.workspace.subscribe(() => {
      const snapshot = env.binding.workspace.getSnapshot();
      const active = snapshot.sessions.find((session) => session.id === snapshot.activeId);
      seen.push({ active: active?.data.documentId ?? null, live: live(env.result).documentId });
    });

    act(() => {
      env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
    });

    expect(seen).toEqual([{ active: 'photo-b', live: 'photo-b' }]);
  });

  it('closing a parked photo releases its assets and ends its session; the active photo and unknown ids are refused', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { result, binding, a, b } = twoPhotos();

    expect(binding.close(b)).toBe(false);
    expect(binding.close('session-99')).toBe(false);
    expect(dispose).not.toHaveBeenCalledWith('photo-a');

    expect(binding.close(a)).toBe(true);
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(1);
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([b]);
    expect(live(result).documentId).toBe('photo-b');

    await expect(binding.workspace.switchTo(a)).resolves.toMatchObject({ ok: false, reason: 'closed' });
    expect(binding.close(a)).toBe(false);
  });

  it('syncActive saves the live slice into the active session and is inert with no session', () => {
    const empty = setup();
    expect(empty.binding.syncActive()).toBe(false);

    const { result, binding, b } = twoPhotos();
    act(() => {
      result.current.layers.removeLayer('target');
    });
    expect(binding.syncActive()).toBe(true);

    const record = binding.workspace.getSnapshot().sessions.find((s) => s.id === b)!;
    expect(record.data.layers.target).toBeUndefined();
  });
});
