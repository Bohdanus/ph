/**
 * PEWORK-1419: a photo is not parked while a History navigation of it is still provisional.
 *
 * `useHistory` moves the cursor and layers first, then publishes and paints, and rolls back when the paint is refused. A photo
 * parked in between would keep the unaccepted state for good: its navigation can no longer finish or roll back.
 *
 * REAL: StoreProvider, WorkspaceProvider, useHistory and the provider's publish step, which the test can park before it runs.
 * REPLACED: the canvas draw, which records the opacity it is given and is accepted or refused by the test. "Painted" below is
 * that recorded opacity, not canvas bytes (jsdom has none).
 *
 * The document is a literal: rows O, A, B, C with layer opacity 1, 0.9, 0.8, 0.7 and the cursor on C.
 */
import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { captureDocumentSlice } from '../document-slice.ts';
import type { HistoryItem } from '../history-types.ts';
import * as renderer from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import * as storeModule from '../StoreContext.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import type { StorePresentationToken } from '../../engine/workspace/store-session.ts';
import { testPrivatePresentation } from '../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

afterEach(() => vi.restoreAllMocks());

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

/** Every document has the same layer id and file name on purpose. */
function payload(documentId: string): Payload {
  const layer: Layer = {
    id: 'L',
    name: 'L',
    isBedrock: true,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos: frame,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
  };
  const row = (name: string, opacity: number): HistoryItem => ({
    id: `${name}-${documentId}`,
    layerId: 'L',
    actionName: SET_LAYER_OPACITY_ACTION,
    args: { opacity },
  });
  return {
    documentId,
    history: [
      {
        id: `O-${documentId}`,
        layerId: 'L',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers: { L: layer }, size, frame },
      },
      row('A', 0.9),
      row('B', 0.8),
      row('C', 0.7),
    ],
    historyIndex: 3,
    updates: {
      layers: { L: { ...layer, opacity: 0.7 } },
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'L',
      fileName: 'photo.png',
      hasImage: true,
    },
  };
}

function mount() {
  const control = { park: 0, parked: [] as Array<() => void>, accept: true, replaysAllowed: Infinity };
  const painted: number[] = [];
  vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation((_canvas, layers) => {
    if (control.accept) painted.push(layers[0]!.opacity);
    return control.accept;
  });
  const realUseStore = storeModule.useStore;
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [store, dispatch] = realUseStore();
    return [
      {
        ...store,
        publishDurableNavigationPresentation: (attemptId?: number) => {
          if (control.park <= 0) return store.publishDurableNavigationPresentation(attemptId);
          control.park -= 1;
          return new Promise((resolve) => {
            control.parked.push(() => resolve(store.publishDurableNavigationPresentation(attemptId)));
          });
        },
      },
      (action: Action) => {
        if (action.type === 'APPLY_HISTORY_REPLAY' && control.replaysAllowed-- <= 0) throw new Error('rollback failed');
        dispatch(action);
      },
    ];
  });
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, history: useHistory(), owner: useEditorWorkspace() };
  }
  let api!: ReturnType<typeof useProbe>;
  function Probe() {
    const probe = useProbe();
    useLayoutEffect(() => {
      api = probe;
    });
    return <canvas ref={probe.store.canvasRef} />;
  }
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <Probe />
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => api.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  const live = () => api.store.getCurrentState();
  const add = (id: string) => {
    let outcome!: ReturnType<typeof api.owner.addPhoto>;
    act(() => {
      outcome = api.owner.addPhoto({ label: 'photo.png', payload: payload(id) });
    });
    return outcome;
  };
  return {
    control,
    painted,
    live,
    add,
    api: () => api,
    registry: () => api.owner.workspace.getSnapshot(),
    pending: () => api.store.hasPendingHistoryReplayPresentation(live().documentId, live().documentRevision),
    /** Starts a navigation and leaves it parked at its publish step. */
    async hold(direction: 'undo' | 'redo') {
      control.park += 1;
      let done!: Promise<void>;
      await act(async () => {
        done = api.history[direction]() as Promise<void>;
      });
      return async (accept: boolean) => {
        control.accept = accept;
        await act(async () => {
          control.parked.shift()!();
          await done;
        });
        control.accept = true;
      };
    },
    switchTo: (id: string) => act(async () => void (await api.owner.workspace.switchTo(id))),
  };
}
type Env = ReturnType<typeof mount>;
const cursor = (env: Env) => [env.live().documentId, env.live().historyIndex, env.live().layers.L!.opacity];

/** Runs `attempt` and proves it changed nothing: not the store, the registry, the navigation, or any asset. */
function expectUntouched(env: Env, attempt: () => void) {
  const assets = getAssetRegistry();
  const spies = [vi.spyOn(assets, 'disposeDocument'), vi.spyOn(assets, 'reconcileDocumentAssets')];
  const generation = assets.getDocumentGeneration('p');
  const [state, registry, anchor] = [env.live(), env.registry(), env.api().store.replayAnchor!.current];
  expect(env.pending()).toBe(true);
  attempt();
  expect(env.live()).toBe(state);
  expect(env.registry()).toBe(registry);
  expect(env.api().store.replayAnchor!.current).toBe(anchor);
  expect(anchor).not.toBeNull();
  expect(env.pending()).toBe(true);
  expect(assets.getDocumentGeneration('p')).toBe(generation);
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
}

describe('adding a photo while the live one has an unaccepted navigation', () => {
  it('Undo: refused and nothing moves; once accepted the add succeeds and A returns exactly as accepted', async () => {
    const env = mount();
    const a = env.registry().activeId!;
    const settle = await env.hold('undo');
    expect(cursor(env)).toEqual(['a', 2, 0.8]);
    expect(env.painted).toEqual([]); // the store says B, the screen still shows C
    expectUntouched(env, () => expect(env.add('p')).toEqual({ ok: false, reason: 'busy' }));

    await settle(true);
    expect(env.painted).toEqual([0.8]);
    const accepted = captureDocumentSlice(env.live());
    expect(env.add('p')).toMatchObject({ ok: true });
    expect(cursor(env)).toEqual(['p', 3, 0.7]);
    await env.switchTo(a);
    expect(cursor(env)).toEqual(['a', 2, 0.8]);
    for (const [key, value] of Object.entries(accepted)) {
      expect(env.live()[key as keyof typeof accepted], key).toBe(value);
    }
  });

  it('Redo: refused while held; after a refused paint the add parks the rolled-back state, not the target', async () => {
    const env = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = env.registry().activeId!;
    await act(async () => void (await env.api().history.undo()));
    const settle = await env.hold('redo');
    expect(cursor(env)).toEqual(['a', 3, 0.7]);
    expectUntouched(env, () => expect(env.add('p')).toEqual({ ok: false, reason: 'busy' }));

    await settle(false);
    expect(cursor(env)).toEqual(['a', 2, 0.8]);
    expect(env.add('p')).toMatchObject({ ok: true });
    await env.switchTo(a);
    expect(cursor(env)).toEqual(['a', 2, 0.8]);
  });

  it('stays refused after a rollback that itself failed, because the state was never accepted', async () => {
    const env = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    env.control.accept = false;
    env.control.replaysAllowed = 1; // the navigation's own dispatch; the rollback throws
    await act(
      async () =>
        void (await env
          .api()
          .history.undo()
          .catch(() => undefined))
    );
    env.control.accept = true;
    env.control.replaysAllowed = Infinity;
    expect(cursor(env)).toEqual(['a', 2, 0.8]);
    expect(env.painted).toEqual([]);
    expectUntouched(env, () => expect(env.add('p')).toEqual({ ok: false, reason: 'busy' }));

    // A later navigation that is really painted recovers it.
    await act(async () => void (await env.api().history.undo()));
    expect(env.painted).toEqual([0.9]);
    expect(env.add('p')).toMatchObject({ ok: true });
  });

  it('a superseded navigation that completes late does not lift the refusal of the newer one', async () => {
    const env = mount();
    const first = await env.hold('undo');
    const second = await env.hold('undo');
    expect(cursor(env)).toEqual(['a', 1, 0.9]);
    await first(true);
    expectUntouched(env, () => expect(env.add('p')).toEqual({ ok: false, reason: 'busy' }));
    await second(true);
    expect(env.painted).toEqual([0.9]);
    expect(env.add('p')).toMatchObject({ ok: true });
  });
});

describe('the store fence, without the workspace', () => {
  it('a retaining replacement without semantic authority is refused, including same-id; ordinary reset is not', async () => {
    const env = mount();
    await env.hold('undo');
    const replace = (id: string, retainOutgoing: boolean) =>
      env.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: { ...payload(id), retainOutgoing } });
    expectUntouched(env, () => act(() => replace('p', true)));
    expectUntouched(env, () => act(() => replace('a', true)));
    act(() => replace('a', false));
    expect(cursor(env)).toEqual(['a', 3, 0.7]);
  });

  it('an ordinary replacement, which discards the outgoing document, still goes through', async () => {
    const env = mount();
    const settle = await env.hold('undo');
    act(() => env.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('p') }));
    expect(cursor(env)).toEqual(['p', 3, 0.7]);
    await settle(true); // the late completion touches nothing of the new document
    expect(cursor(env)).toEqual(['p', 3, 0.7]);
    expect(env.painted).toEqual([]);
  });
});

it('closing an unrelated parked photo is allowed while the live one has an unaccepted navigation', async () => {
  const env = mount();
  const a = env.registry().activeId!;
  expect(env.add('p')).toMatchObject({ ok: true });
  const settle = await env.hold('undo');
  const state = env.live();
  await act(async () =>
    expect(await env.api().owner.closePhoto(a, async () => 'discard')).toMatchObject({ ok: true, closedId: a })
  );
  expect(env.live()).toBe(state);
  expect(env.pending()).toBe(true);
  await settle(true);
  expect(cursor(env)).toEqual(['p', 2, 0.8]);
});

describe('a canvas result while the live photo has an unaccepted navigation (PEWORK-1427)', () => {
  const publish = (env: Env, token: StorePresentationToken | null) => {
    const paint = vi.fn();
    const outcome = testPrivatePresentation(env.api().owner, token, () => void paint());
    expect(paint).toHaveBeenCalledTimes(outcome.ok ? 1 : 0);
    return outcome;
  };

  it.each([
    ['accepted Undo', true, { ok: false, reason: 'revision-changed' }],
    ['rolled-back Undo', false, { ok: true }],
  ])('is refused, and cannot be requested, until the %s settles', async (_name, accept, settled) => {
    const env = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const token = env.api().owner.captureLivePresentationToken();
    expect(publish(env, token)).toMatchObject({ ok: true });
    const settle = await env.hold('undo');

    expect(publish(env, token)).toEqual({ ok: false, reason: 'revision-changed' });
    expect(env.api().owner.captureLivePresentationToken()).toBeNull();

    await settle(accept);
    expect(env.pending()).toBe(false);
    expect(publish(env, token)).toMatchObject(settled);
    expect(publish(env, env.api().owner.captureLivePresentationToken())).toMatchObject({ ok: true });
  });

  it('is refused while a Redo back to its own cursor is not accepted yet', async () => {
    const env = mount();
    const token = env.api().owner.captureLivePresentationToken();
    await act(async () => void (await env.api().history.undo()));
    const settle = await env.hold('redo');

    expect(cursor(env)).toEqual(['a', 3, 0.7]);
    expect(publish(env, token)).toEqual({ ok: false, reason: 'history-pending' });

    await settle(true);
    expect(publish(env, token)).toMatchObject({ ok: true });
  });
});
