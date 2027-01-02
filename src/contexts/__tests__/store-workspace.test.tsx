import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { pageView } from '../open-physical-scope.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { releaseParked } from '../../__tests__/fixtures/parked-release.ts';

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
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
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

function twoPhotos(wrapHost?: (host: StoreWorkspaceHost) => StoreWorkspaceHost) {
  const env = setup(wrapHost);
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

// Normal public transactions must use the mounted authority. Keep the detached controller above
// only for the historical host-fault and registry-internal characterizations that intentionally inject
// failures into its ports; those tests are not proof that raw mutation is permitted in the real editor.
function setupMounted() {
  const view = renderHook(
    () => {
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
  const { result } = view;
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') }));
  const binding = result.current.owner;
  const snapshot = binding.workspace.getSnapshot();
  expect(snapshot.sessions).toHaveLength(1);
  expect(snapshot.sessions[0]?.data.documentId).toBe('photo-a');
  return { result, binding, a: snapshot.activeId! };
}
type Mounted = ReturnType<typeof setupMounted>;
function addMounted(env: Mounted, id: string, payload: ReturnType<typeof replacePayload>) {
  let session = '';
  act(() => {
    const outcome = env.binding.addPhoto({ label: 'photo.jpg', payload });
    expect(outcome).toMatchObject({ ok: true });
    if (outcome.ok) session = outcome.sessionId;
  });
  expect(session).not.toBe('');
  expect(live(env.result).documentId).toBe(id);
  expect(env.binding.workspace.getSnapshot().activeId).toBe(session);
  return session;
}
function twoMounted() {
  const env = setupMounted();
  return { ...env, b: addMounted(env, 'photo-b', replacePayload('photo-b', 'B')) };
}
function threeMounted() {
  const env = twoMounted();
  return { ...env, c: addMounted(env, 'photo-c', replacePayload('photo-c', 'C')) };
}
async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}
async function removeMounted(result: Mounted['result']) {
  const prior = live(result).historyIndex;
  await act(async () => {
    result.current.layers.removeLayer('target');
  });
  expect(live(result).historyIndex).toBe(prior + 1);
  expect(live(result).layers.target).toBeUndefined();
  await settlePage();
}
async function switchMounted(env: Mounted, id: string) {
  await act(async () => {
    expect(await env.binding.workspace.switchTo(id)).toEqual({ ok: true });
  });
  const snapshot = env.binding.workspace.getSnapshot();
  expect(snapshot.activeId).toBe(id);
  expect(snapshot.sessions.find((session) => session.id === id)?.data.documentId).toBe(live(env.result).documentId);
}
async function undoMounted(result: Mounted['result']) {
  await act(async () => {
    await result.current.history.undo();
  });
  await settlePage();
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
    const { result, binding, a, b } = twoMounted();
    await removeMounted(result);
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

    await undoMounted(result);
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

  it('a store whose reducer throws rolls the registry back, leaves the parked set alone, and a later valid switch works (PEWORK-946)', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    let poison = true;
    const env = setup((host) => ({
      ...host,
      dispatch: (action) => {
        if (poison && action.type === 'SWITCH_DOCUMENT') {
          const incoming = Object.defineProperty({ ...action.payload.incoming }, 'layers', {
            enumerable: true,
            get() {
              throw new Error('boom');
            },
          });
          host.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
          return;
        }
        host.dispatch(action);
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
    const liveBefore = live(env.result);

    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.workspace.switchTo(a);
    });

    expect(outcome).toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(env.binding.workspace.getSnapshot().activeId).toBe(b);
    expect(env.binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual(
      registryBefore.sessions.map((s) => s.id)
    );
    expect(live(env.result)).toBe(liveBefore);
    // B is live and must not have been parked by the failed switch: releasing it is refused.
    act(() => {
      env.result.current.dispatch(releaseParked('photo-b'));
    });
    expect(dispose).not.toHaveBeenCalledWith('photo-b');

    poison = false;
    await act(async () => {
      await expect(env.binding.workspace.switchTo(a)).resolves.toEqual({ ok: true });
    });
    expect(live(env.result).documentId).toBe('photo-a');
    expect(env.binding.workspace.getSnapshot().activeId).toBe(a);
    // B is parked now, so it can be released, and A (live) cannot.
    act(() => {
      env.result.current.dispatch(releaseParked('photo-b'));
    });
    expect(dispose).toHaveBeenCalledWith('photo-b');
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

  it('adoptLive refuses the pre-document placeholder', () => {
    const { binding } = setup();

    expect(binding.adoptLive('nothing')).toBeNull();
    expect(binding.workspace.getSnapshot().sessions).toEqual([]);
  });

  it('a registry listener that throws after a switch neither undoes it nor splits registry and live photo; it is reported', async () => {
    const errors: unknown[] = [];
    const env = setup((host) => ({ ...host, onListenerError: (error) => errors.push(error) }));
    act(() => {
      env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    const a = env.binding.adoptLive('photo.jpg')!;
    act(() => {
      env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
    });
    const boom = new Error('listener failed');
    const later = vi.fn();
    const off = env.binding.workspace.subscribe(() => {
      throw boom;
    });
    env.binding.workspace.subscribe(later);

    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.workspace.switchTo(a);
    });
    off();

    expect(outcome).toEqual({ ok: true });
    expect(env.binding.workspace.getSnapshot().activeId).toBe(a);
    expect(live(env.result).documentId).toBe('photo-a');
    // One transaction, one notification, every listener ran.
    expect(later).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([boom]);
  });

  it('a switch whose publish throws after saving the outgoing photo restores the registry, and says so once', async () => {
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
    act(() => {
      env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
    });
    const before = env.binding.workspace.getSnapshot();
    const seen: unknown[] = [];
    env.binding.workspace.subscribe(() => seen.push(env.binding.workspace.getSnapshot()));

    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.workspace.switchTo(a);
    });

    expect(outcome).toMatchObject({ ok: false, reason: 'publish-failed' });
    // The outgoing save publish made reentrantly is part of the failed step: undone with it. Listeners hear once, of `before`.
    expect(env.binding.workspace.getSnapshot()).toBe(before);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(before);
    expect(live(env.result).documentId).toBe('photo-b');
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
});

describe('presentation tokens at the registry activation epoch (PEWORK-574 review)', () => {
  it('a token taken on A is refused after A to B to A, though SWITCH_DOCUMENT restored every store field of A', async () => {
    const { result, binding, a, b } = twoPhotos();
    await act(async () => {
      await binding.workspace.switchTo(a);
    });
    const onA = live(result);
    const token = binding.captureLivePresentationToken()!;
    expect(binding.observeLive()).toMatchObject({ sessionId: 'photo-a', active: true });

    await act(async () => {
      await binding.workspace.switchTo(b);
    });
    expect(binding.observeLive()).toMatchObject({ sessionId: 'photo-b' });
    await act(async () => {
      await binding.workspace.switchTo(a);
    });

    const back = live(result);
    expect([back.documentId, back.documentRevision, back.branchRevision, back.historyIndex]).toEqual([
      onA.documentId,
      onA.documentRevision,
      onA.branchRevision,
      onA.historyIndex,
    ]);
    expect(binding.checkLivePresentationToken(token)).toEqual({ ok: false, reason: 'activation-changed' });
    // A token taken now is good.
    expect(binding.checkLivePresentationToken(binding.captureLivePresentationToken())).toEqual({ ok: true });
  });

  it('the live photo is not active when the registry disagrees with it', () => {
    const { result, binding } = twoPhotos();
    act(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-rogue', 'R') });
    });

    expect(binding.observeLive()).toMatchObject({ sessionId: 'photo-rogue', active: false });
  });
});

describe('closing one photo (PEWORK-579)', () => {
  const discard = async () => 'discard' as const;
  const cancel = async () => 'cancel' as const;

  function threePhotos() {
    const env = twoPhotos();
    let c = '';
    act(() => {
      const outcome = env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-c', 'C') });
      if (outcome.ok) c = outcome.sessionId;
    });
    return { ...env, c };
  }

  it('closing a PARKED photo releases only it: the live photo and the other parked photo are the very same objects', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { result, binding, a, b, c } = threePhotos();
    const liveBefore = live(result);
    const recordB = binding.workspace.getSnapshot().sessions.find((s) => s.id === b)!;

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(a, discard);
    });

    expect(outcome).toEqual({ ok: true, closedId: a, activeId: c });
    expect(dispose.mock.calls.filter(([id]) => id === 'photo-a')).toHaveLength(1);
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
    expect(live(result)).toBe(liveBefore);
    expect(binding.workspace.getSnapshot().sessions.find((s) => s.id === b)).toBe(recordB);
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([b, c]);
  });

  it('invalidates an outstanding close decision without closing either photo', async () => {
    const { result, binding, a, b } = twoPhotos();
    const before = binding.workspace.getSnapshot();
    let answer!: (value: 'discard') => void;
    const decision = new Promise<'discard'>((resolve) => {
      answer = resolve;
    });
    const pending = binding.closePhoto(a, () => decision);
    binding.cancelPendingOperations();
    answer('discard');
    await expect(pending).resolves.toEqual({ ok: false, reason: 'cancelled' });
    expect(binding.workspace.getSnapshot()).toBe(before);
    expect(live(result).documentId).toBe('photo-b');
    await act(async () => {
      await expect(binding.closePhoto(a, async () => 'discard')).resolves.toEqual({
        ok: true,
        closedId: a,
        activeId: b,
      });
    });
  });

  it('Cancel changes nothing at all', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { result, binding, a } = twoPhotos();
    const registryBefore = binding.workspace.getSnapshot();
    const liveBefore = live(result);

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(a, cancel);
    });

    expect(outcome).toEqual({ ok: false, reason: 'cancelled' });
    expect(binding.workspace.getSnapshot()).toBe(registryBefore);
    expect(live(result)).toBe(liveBefore);
    expect(dispose).not.toHaveBeenCalledWith('photo-a');
  });

  it('the dialog is asked about the requested photo, and a photo closed while the user decided is not closed again', async () => {
    const { binding, a } = twoPhotos();
    const asked: string[] = [];
    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(a, async (record) => {
        asked.push(record.id);
        // Someone else closes the same photo while the dialog is open.
        binding.close(a);
        return 'discard';
      });
    });

    expect(asked).toEqual([a]);
    expect(outcome).toEqual({ ok: false, reason: 'closed' });
  });

  it('a photo edited while the user was deciding is stale-target and stays open (active and parked)', async () => {
    const env = twoPhotos();
    const { result, binding, a, b } = env;
    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(b, async () => {
        result.current.layers.removeLayer('target');
        return 'discard';
      });
    });
    expect(outcome).toEqual({ ok: false, reason: 'stale-target' });
    expect(live(result).documentId).toBe('photo-b');
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b]);

    await act(async () => {
      outcome = await binding.closePhoto(a, async () => {
        binding.workspace.update(a, { data: { ...binding.workspace.getSnapshot().sessions[0]!.data } });
        return 'discard';
      });
    });
    expect(outcome).toEqual({ ok: false, reason: 'stale-target' });
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b]);
  });

  it('an Undo on the ACTIVE photo while the user was deciding is stale-target: the answer was about other content', async () => {
    const { result, binding, a, b } = twoPhotos();
    act(() => {
      result.current.layers.removeLayer('target');
    });
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const before = live(result);

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(b, async () => {
        result.current.history.undo();
        return 'discard';
      });
    });

    const after = live(result);
    // Undo moved only the cursor: the document and branch revisions are what they were when the question was asked.
    expect(after.historyIndex).toBe(before.historyIndex - 1);
    expect(after.documentRevision).toBe(before.documentRevision);
    expect(after.branchRevision).toBe(before.branchRevision);
    expect(outcome).toEqual({ ok: false, reason: 'stale-target' });
    expect(after.documentId).toBe('photo-b');
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b]);
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
  });

  it('closing the ACTIVE photo makes its neighbour live with its own edits and history, then releases it; Undo works', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { result, binding, a, b } = twoMounted();
    await act(async () => {
      expect(await binding.workspace.switchTo(a)).toEqual({ ok: true });
    });
    await removeMounted(result);
    await act(async () => {
      expect(await binding.workspace.switchTo(b)).toEqual({ ok: true });
    });

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(b, discard);
    });

    expect(outcome).toEqual({ ok: true, closedId: b, activeId: a });
    expect(live(result).documentId).toBe('photo-a');
    expect(live(result).layers.target).toBeUndefined();
    // The registry tombstones disposed ids, so the render effect's own cleanup may repeat the call harmlessly.
    expect(dispose).toHaveBeenCalledWith('photo-b');
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a]);

    await undoMounted(result);
    expect(live(result).layers.target?.name).toBe('A-target');
  });

  it('historical host fault: an injected edit during neighbour preparation keeps the edited photo open', async () => {
    let release: (() => void) | null = null;
    let holding = false;
    const env = setup((host) => ({
      ...host,
      prepare: async (target) => {
        if (holding)
          await new Promise<void>((resolve) => {
            release = () => resolve();
          });
        return target.data;
      },
    }));
    act(() => {
      env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    const a = env.binding.adoptLive('photo.jpg')!;
    let b = '';
    act(() => {
      const added = env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
      if (added.ok) b = added.sessionId;
    });
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    holding = true;

    let closing!: Promise<unknown>;
    await act(async () => {
      closing = env.binding.closePhoto(b, async () => 'discard');
      for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
    });
    expect(release).not.toBeNull();
    // The decision is made; the neighbour is preparing; the user removes a layer from B meanwhile.
    act(() => {
      env.result.current.layers.removeLayer('target');
    });
    // This detached host fixture injects an edit during preparation, unlike ordinary mounted policy.
    // Wait for that edit's independent physical work to settle before resuming the faulted host.
    expect(live(env.result).layers.target).toBeUndefined();
    await settlePage();
    let outcome: unknown;
    await act(async () => {
      release!();
      outcome = await closing;
    });

    expect(outcome).toEqual({ ok: false, reason: 'edited-while-switching' });
    // The switch to A happened; B stays open as a parked photo that keeps the edit.
    expect(live(env.result).documentId).toBe('photo-a');
    const snapshot = env.binding.workspace.getSnapshot();
    expect(snapshot.activeId).toBe(a);
    expect(snapshot.sessions.map((s) => s.id)).toEqual([a, b]);
    expect(snapshot.sessions.find((s) => s.id === b)?.data.hasUnsavedChanges).toBe(true);
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
    holding = false;
    await act(async () => {
      expect(await env.binding.workspace.switchTo(b)).toEqual({ ok: true });
    });
    expect(live(env.result).layers.target).toBeUndefined();
  });

  it('cancels a close while the neighboring photo is preparing', async () => {
    let release!: () => void;
    const env = setup((host) => ({
      ...host,
      prepare: async (target) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return target.data;
      },
    }));
    act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') }));
    const a = env.binding.adoptLive('A')!;
    let b = '';
    act(() => {
      const added = env.binding.addPhoto({ label: 'B', payload: replacePayload('photo-b', 'B') });
      if (added.ok) b = added.sessionId;
    });
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = env.binding.closePhoto(b, async () => 'discard');
      await Promise.resolve();
    });
    expect(release).toBeTypeOf('function');
    env.binding.cancelPendingOperations();
    await act(async () => {
      release();
      await expect(pending).resolves.toEqual({ ok: false, reason: 'cancelled' });
    });
    expect(live(env.result).documentId).toBe('photo-b');
    expect(env.binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b]);
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
  });

  it('does not close the target if cleanup occurs after the neighbor switch commits', async () => {
    const { result, binding, a, b } = twoPhotos();
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const unsubscribe = binding.workspace.subscribe(() => {
      if (binding.workspace.getSnapshot().activeId === a) binding.cancelPendingOperations();
    });
    await act(async () => {
      await expect(binding.closePhoto(b, async () => 'discard')).resolves.toEqual({
        ok: false,
        reason: 'cancelled-after-switch',
      });
    });
    unsubscribe();
    expect(live(result).documentId).toBe('photo-a');
    expect(binding.workspace.getSnapshot().sessions.map((session) => session.id)).toEqual([a, b]);
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
  });

  it('refuses a switch when a gesture begins during neighbor preparation', async () => {
    let release!: () => void;
    let busy = false;
    const env = setup((host) => ({
      ...host,
      canTransition: () => !busy,
      prepare: async (target) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return target.data;
      },
    }));
    act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') }));
    const a = env.binding.adoptLive('A')!;
    act(() => {
      env.binding.addPhoto({ label: 'B', payload: replacePayload('photo-b', 'B') });
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = env.binding.workspace.switchTo(a);
      await Promise.resolve();
    });
    busy = true;
    await act(async () => {
      release();
      await expect(pending).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });
    });
    expect(live(env.result).documentId).toBe('photo-b');
    expect(env.binding.workspace.getSnapshot().activeId).not.toBe(a);
    await expect(env.binding.closePhoto(a, async () => 'discard')).resolves.toEqual({ ok: false, reason: 'busy' });
  });

  it('reports a completed switch when new work makes the close busy', async () => {
    let busy = false;
    const env = setup((host) => ({ ...host, canTransition: () => !busy }));
    act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') }));
    const a = env.binding.adoptLive('A')!;
    let b = '';
    act(() => {
      const added = env.binding.addPhoto({ label: 'B', payload: replacePayload('photo-b', 'B') });
      if (added.ok) b = added.sessionId;
    });
    const stop = env.binding.workspace.subscribe(() => {
      if (env.binding.workspace.getSnapshot().activeId === a) busy = true;
    });
    await act(async () => {
      await expect(env.binding.closePhoto(b, async () => 'discard')).resolves.toEqual({
        ok: false,
        reason: 'busy-after-switch',
      });
    });
    stop();
    expect(live(env.result).documentId).toBe('photo-a');
    expect(env.binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b]);
  });

  it('closing the active photo prefers the NEXT photo, and the previous one when it is last', async () => {
    const { result, binding, a, b, c } = threePhotos();
    await act(async () => {
      await binding.workspace.switchTo(b);
    });
    await act(async () => {
      await binding.closePhoto(b, discard);
    });
    expect(live(result).documentId).toBe('photo-c');

    await act(async () => {
      await binding.closePhoto(c, discard);
    });
    expect(live(result).documentId).toBe('photo-a');
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a]);
  });

  it('a neighbour switch the store refuses keeps the closing photo open, live and active', async () => {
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
      const added = env.binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
      if (added.ok) b = added.sessionId;
    });
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const registryBefore = env.binding.workspace.getSnapshot();

    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.closePhoto(b, discard);
    });

    expect(outcome).toEqual({ ok: false, reason: 'neighbor-failed' });
    expect(env.binding.workspace.getSnapshot()).toBe(registryBefore);
    expect(live(env.result).documentId).toBe('photo-b');
    expect(dispose).not.toHaveBeenCalledWith('photo-b');
    void a;
  });

  it('closing the LAST photo empties the workspace and disposes the document', async () => {
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const { result, binding } = setup();
    act(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') });
    });
    const a = binding.adoptLive('photo.jpg')!;
    const revisionBefore = live(result).documentRevision;

    let outcome: unknown;
    await act(async () => {
      outcome = await binding.closePhoto(a, discard);
    });

    expect(outcome).toEqual({ ok: true, closedId: a, activeId: null });
    expect(live(result).documentId).toBe('uninitialized');
    expect(live(result).hasImage).toBe(false);
    expect(live(result).layers).toEqual({});
    expect(live(result).documentRevision).toBeGreaterThan(revisionBefore);
    expect(dispose).toHaveBeenCalledWith('photo-a');
    expect(binding.workspace.getSnapshot().sessions).toEqual([]);
    expect(binding.workspace.getSnapshot().activeId).toBeNull();
  });

  it('refuses to close the active photo when something replaced the live photo behind the registry, and never asks', async () => {
    const { result, binding, b } = twoPhotos();
    act(() => {
      result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-rogue', 'R') });
    });
    const ask = vi.fn(async () => 'discard' as const);

    await expect(binding.closePhoto(b, ask)).resolves.toEqual({ ok: false, reason: 'live-mismatch' });
    expect(ask).not.toHaveBeenCalled();
    expect(live(result).documentId).toBe('photo-rogue');
  });

  it('a user switch while the neighbour is preparing supersedes the close: the closing photo stays open and parked', async () => {
    const { result, binding, a, b, c } = threePhotos();
    await act(async () => {
      await binding.workspace.switchTo(b);
    });
    let outcome: unknown;
    await act(async () => {
      const closing = binding.closePhoto(b, discard);
      // closePhoto is waiting on the decision; the user switches to C first.
      await Promise.resolve();
      const userSwitch = binding.workspace.switchTo(c);
      outcome = await closing;
      await userSwitch;
    });

    expect(outcome).toMatchObject({ ok: false });
    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b, c]);
    void result;
  });

  it('Cancel on the ACTIVE photo changes nothing, and a DIRTY parked photo is untouched by closing another', async () => {
    const { result, binding, a, b, c } = threeMounted();
    await removeMounted(result);
    await act(async () => {
      await binding.workspace.switchTo(a);
    });
    const dirtyC = binding.workspace.getSnapshot().sessions.find((s) => s.id === c)!;
    expect(dirtyC.data.hasUnsavedChanges).toBe(true);
    const liveBefore = live(result);

    await act(async () => {
      await expect(binding.closePhoto(a, cancel)).resolves.toEqual({ ok: false, reason: 'cancelled' });
    });
    expect(live(result)).toBe(liveBefore);

    await act(async () => {
      await binding.closePhoto(b, discard);
    });
    expect(binding.workspace.getSnapshot().sessions.find((s) => s.id === c)).toBe(dirtyC);
    expect(live(result)).toBe(liveBefore);
    await act(async () => {
      expect(await binding.workspace.switchTo(c)).toEqual({ ok: true });
    });
    expect(live(result).layers.target).toBeUndefined();
    expect(live(result).hasUnsavedChanges).toBe(true);
  });

  it('unknown, malformed and already closed targets are refused without asking', async () => {
    const { binding, a, b } = twoPhotos();
    const ask = vi.fn(async () => 'discard' as const);

    await expect(binding.closePhoto('session-99', ask)).resolves.toEqual({ ok: false, reason: 'missing-target' });
    await expect(binding.closePhoto(undefined, ask)).resolves.toEqual({ ok: false, reason: 'missing-target' });
    await act(async () => {
      await binding.closePhoto(a, async () => 'discard');
    });
    await expect(binding.closePhoto(a, ask)).resolves.toEqual({ ok: false, reason: 'closed' });
    expect(ask).not.toHaveBeenCalled();
    void b;
  });

  it('a late discard for a closed photo cannot resurrect or close its neighbour (identical file names)', async () => {
    const { result, binding, a, b } = twoPhotos();
    let release: (value: 'discard') => void = () => undefined;
    const first = binding.closePhoto(
      a,
      () =>
        new Promise<'discard'>((resolve) => {
          release = resolve;
        })
    );
    await act(async () => {
      binding.close(a);
    });
    release('discard');
    await expect(first).resolves.toEqual({ ok: false, reason: 'closed' });

    expect(binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([b]);
    expect(live(result).documentId).toBe('photo-b');
  });
});

describe('Close authority before confirmation and release (PEWORK-1634)', () => {
  // Desired controls until the shared workspace owner can refuse before effects.
  it.fails.each(['switch', 'edit', 'second close', 'add'] as const)(
    'refuses a competing %s while a dirty active close is awaiting a decision',
    async (command) => {
      const { result, binding, a, b } = twoPhotos();
      act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
      const before = live(result);
      expect(before.hasUnsavedChanges).toBe(true);
      const snapshot = binding.workspace.getSnapshot();
      let resolveDecision!: (value: 'cancel') => void;
      const decision = new Promise<'cancel'>((resolve) => {
        resolveDecision = resolve;
      });
      const ask = vi.fn(() => decision);
      const secondAsk = vi.fn(async () => 'cancel' as const);
      const first = binding.closePhoto(b, ask);
      let outcome: unknown;
      try {
        expect(ask).toHaveBeenCalledTimes(1);
        await act(async () => {
          if (command === 'switch') outcome = await binding.workspace.switchTo(a);
          else if (command === 'edit') result.current.layers.removeLayer('target');
          else if (command === 'second close') outcome = await binding.closePhoto(b, secondAsk);
          else outcome = binding.addPhoto({ label: 'C', payload: replacePayload('photo-c', 'C') });
        });
      } finally {
        resolveDecision('cancel');
        await first;
      }

      expect({
        secondDecisionCalls: secondAsk.mock.calls.length,
        active: binding.workspace.getSnapshot().activeId,
        sessions: binding.workspace.getSnapshot().sessions.map(({ id }) => id),
        sameDocument: live(result) === before,
        accepted: (outcome as { ok?: boolean } | undefined)?.ok === true,
      }).toEqual({
        secondDecisionCalls: 0,
        active: b,
        sessions: snapshot.sessions.map(({ id }) => id),
        sameDocument: true,
        accepted: false,
      });
    }
  );

  it.fails('refuses Close before asking when the live photo has provisional History', async () => {
    let historyPending = () => false;
    const { result, binding, b } = twoPhotos((host) => ({ ...host, hasPendingHistory: () => historyPending() }));
    const store = result.current.store;
    const liveBefore = live(result);
    historyPending = () =>
      store.hasPendingHistoryReplayPresentation(liveBefore.documentId, liveBefore.documentRevision);
    const attempt = store.beginHistoryReplayPresentation(liveBefore.documentId, liveBefore.documentRevision);
    expect(attempt).not.toBeNull();
    expect(historyPending()).toBe(true);
    const ask = vi.fn(async () => 'cancel' as const);
    try {
      const outcome = await binding.closePhoto(b, ask);
      expect({ asked: ask.mock.calls.length, closed: outcome.ok, sameLive: live(result) === liveBefore }).toEqual({
        asked: 0,
        closed: false,
        sameLive: true,
      });
    } finally {
      if (attempt !== null) store.cancelHistoryReplayPresentation(attempt);
    }
  });

  it.fails('keeps the workspace record when Store has no parked document to release', async () => {
    const { result, binding, a } = twoPhotos();
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    // Simulate an existing registry/Store mismatch using Store's real release path.
    act(() => result.current.dispatch({ type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId: 'photo-a' } }));
    expect(dispose).toHaveBeenCalledExactlyOnceWith('photo-a');
    dispose.mockClear();
    const before = binding.workspace.getSnapshot();
    const liveBefore = live(result);
    let outcome: Awaited<ReturnType<typeof binding.closePhoto>> | undefined;
    await act(async () => {
      outcome = await binding.closePhoto(a, async () => 'discard');
    });

    expect({
      reportedClosed: outcome?.ok,
      sameRegistry: binding.workspace.getSnapshot() === before,
      sameLive: live(result) === liveBefore,
      extraRetirement: dispose.mock.calls.length,
    }).toEqual({ reportedClosed: false, sameRegistry: true, sameLive: true, extraRetirement: 0 });
  });

  it('releases a real parked photo once without changing the live neighbor', async () => {
    const { result, binding, a, b } = twoPhotos();
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const before = live(result);
    await act(async () => {
      await expect(binding.closePhoto(a, async () => 'discard')).resolves.toEqual({
        ok: true,
        closedId: a,
        activeId: b,
      });
    });
    expect(dispose).toHaveBeenCalledExactlyOnceWith('photo-a');
    expect(live(result)).toBe(before);
    expect(binding.workspace.getSnapshot().sessions.map(({ id }) => id)).toEqual([b]);
  });
});

describe('addPhoto and the new photo dirty flag (PEWORK-1044)', () => {
  function withFlag(documentId: string, flag: boolean | 'omit') {
    const payload = replacePayload(documentId, 'B');
    const { hasUnsavedChanges: _drop, ...rest } = payload.updates;
    void _drop;
    return { ...payload, updates: flag === 'omit' ? rest : { ...rest, hasUnsavedChanges: flag } };
  }
  async function dirtyA() {
    const env = setupMounted();
    await removeMounted(env.result);
    expect(live(env.result).hasUnsavedChanges).toBe(true);
    return env;
  }
  function add(env: Mounted, flag: boolean | 'omit') {
    return addMounted(env, 'photo-b', withFlag('photo-b', flag));
  }

  it('a payload without the flag opens clean over a dirty photo, in the live store and in its own session', async () => {
    const env = await dirtyA();
    const b = add(env, 'omit');
    expect(live(env.result).documentId).toBe('photo-b');
    expect(live(env.result).hasUnsavedChanges).toBe(false);
    const session = env.binding.workspace.getSnapshot().sessions.find((s) => s.id === b)!;
    expect(session.data.hasUnsavedChanges).toBe(false);
  });

  it('an explicit dirty payload is honoured, over a clean photo as well as a dirty one', async () => {
    const env = await dirtyA();
    add(env, true);
    expect(live(env.result).hasUnsavedChanges).toBe(true);

    const clean = setupMounted();
    expect(live(clean.result).hasUnsavedChanges).toBe(false);
    add(clean, true);
    expect(live(clean.result).hasUnsavedChanges).toBe(true);
  });

  it('an explicit clean payload stays clean over a dirty photo', async () => {
    const env = await dirtyA();
    add(env, false);
    expect(live(env.result).hasUnsavedChanges).toBe(false);
  });

  it('the parked outgoing photo keeps its own dirty flag, and it is live again, still dirty, after a switch back', async () => {
    const env = await dirtyA();
    const b = add(env, 'omit');
    const parked = env.binding.workspace.getSnapshot().sessions.find((s) => s.id === env.a)!;
    expect(parked.data.hasUnsavedChanges).toBe(true);

    await switchMounted(env, env.a);
    expect(live(env.result).documentId).toBe('photo-a');
    expect(live(env.result).hasUnsavedChanges).toBe(true);
    await switchMounted(env, b);
    expect(live(env.result).hasUnsavedChanges).toBe(false);
  });

  it('a clean outgoing photo parks clean, so a dirty payload does not leak back into it', () => {
    const env = setupMounted();
    const a = env.a;
    add(env, true);
    const parked = env.binding.workspace.getSnapshot().sessions.find((s) => s.id === a)!;
    expect(parked.data.hasUnsavedChanges).toBe(false);
  });

  it('the flag default is not a history event: B starts with exactly its one baseline entry, A keeps its entries, Undo and an edit still work', async () => {
    const env = await dirtyA();
    const aHistory = live(env.result).history;
    const b = add(env, 'omit');
    const state = live(env.result);
    expect(state.history).toHaveLength(1);
    expect(state.history[0]!.actionName).toBe(OPEN_DOCUMENT_ACTION);
    expect(state.historyIndex).toBe(0);
    // Public snapshots intentionally do not expose parked History/layers. Check the actual A round trip.
    await switchMounted(env, env.a);
    expect(live(env.result).history).toEqual(aHistory);
    await switchMounted(env, b);
    expect(live(env.result).history).toEqual(state.history);
    await removeMounted(env.result);
    expect(live(env.result).history).toHaveLength(2);
    expect(live(env.result).hasUnsavedChanges).toBe(true);
    await undoMounted(env.result);
    expect(live(env.result).layers.target?.name).toBe('B-target');
    expect(live(env.result).history).toHaveLength(2);
    expect(live(env.result).historyIndex).toBe(0);
  });
});
