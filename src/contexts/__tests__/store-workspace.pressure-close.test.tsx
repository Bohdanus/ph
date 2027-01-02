/**
 * PEWORK-581: closing the active photo at the memory limit without preparing a neighbour, coming back from the workspace shell
 * that leaves, and the memory question an ordinary close asks before it switches. Through the real store and registry.
 */
import { useLayoutEffect, type ReactNode } from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../WorkspaceContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { neighborActivationBytes, shellActivationBytes } from '../activation-admission.ts';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentImportRevision } from '../../hooks/useApp.ts';
import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import { publishDocumentSurfaces } from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

const imports = vi.hoisted(() => ({ onOvertaken: (): unknown => undefined }));
vi.mock('../../hooks/document-import-revision.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/document-import-revision.ts')>();
  return {
    ...actual,
    overtakeDocumentImports: () => {
      imports.onOvertaken();
      actual.overtakeDocumentImports();
    },
  };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 80, height: 60 };
const frame = documentFrameFromSize(size);
const display = { totalSize: size, documentFrame: frame, layers: {} };
const BOOM = new Error('boom');

function replacePayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const make = (id: string, order: number, isBedrock: boolean) =>
    createMockLayer({ id, name: `${documentId}-${id}`, order, isBedrock, pos: { x: 0, y: 0, ...size } });
  const layers: LayersRecord = { base: make('base', 0, true), target: make('target', 1, false) };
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
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

let photoCount = 0;
/** Paints nobody has finished yet, over every workspace of the running test. */
let unpainted: { documentId: string; resolve: () => void }[] = [];

/** A is parked with an edit and a redo, B is live and dirty. Every host call is recorded in order. */
function twoPhotos() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const calls: string[] = [];
  const state = {
    busy: false,
    historyPending: false,
    refuse: null as Action['type'] | null,
    stageError: null as unknown,
    /** While set, a switch stays in preparation until it resolves. */
    preparing: null as Promise<void> | null,
    paint: 'waits' as 'waits' | 'rejects' | 'throws',
  };
  const painted: typeof unpainted = [];
  unpainted = painted;
  const cancelStaged = vi.fn();
  imports.onOvertaken = () => calls.push('overtake');
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => {
      calls.push(action.type);
      if (action.type !== state.refuse) result.current.dispatch(action);
    },
    canTransition: () => !state.busy,
    prepare: async (target) => {
      await state.preparing;
      return target.data;
    },
    hasPendingHistory: () => state.historyPending,
    stageSurfaces: (photo) => {
      calls.push(`stage:${photo.documentId}`);
      if (state.stageError) throw state.stageError;
      return { cancel: cancelStaged };
    },
    afterPaint: (documentId) => {
      if (state.paint === 'throws') throw BOOM;
      if (state.paint === 'rejects') return Promise.reject(BOOM);
      return new Promise<void>((resolve) => {
        painted.push({ documentId, resolve });
      });
    },
  };
  const binding = createStoreWorkspace(host);
  const n = ++photoCount;
  const docA = `pressure-a-${n}`;
  const docB = `pressure-b-${n}`;
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(docA) }));
  const a = binding.adoptLive('photo.png')!;
  act(() => {
    result.current.layers.removeLayer('target');
  });
  act(() => {
    result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
  });
  let b = '';
  act(() => {
    const outcome = binding.addPhoto({ label: 'photo.png', payload: replacePayload(docB) });
    if (outcome.ok) b = outcome.sessionId;
  });
  act(() => {
    result.current.layers.removeLayer('target');
  });
  calls.length = 0;
  // Room for anything; a test about the budget installs its own.
  installLedger(1_000_000_000);
  const live = () => result.current.store.getCurrentState();
  const snapshot = () => binding.workspace.getSnapshot();
  const record = (id: string) => snapshot().sessions.find((session) => session.id === id);
  return { result, binding, a, b, docA, docB, calls, state, painted, cancelStaged, live, snapshot, record };
}

type Env = ReturnType<typeof twoPhotos>;

function closeActive(env: Env, id: string) {
  let outcome!: ReturnType<Env['binding']['closeActiveWithoutNeighbor']>;
  act(() => {
    outcome = env.binding.closeActiveWithoutNeighbor(id);
  });
  return outcome;
}

async function activate(env: Env, id: string) {
  let outcome!: Awaited<ReturnType<Env['binding']['activateFromShell']>>;
  await act(async () => {
    outcome = await env.binding.activateFromShell(id);
  });
  return outcome;
}

async function closeOrdinary(env: Env, id: string) {
  let outcome!: Awaited<ReturnType<Env['binding']['closePhoto']>>;
  await act(async () => {
    outcome = await env.binding.closePhoto(id, async () => 'discard');
  });
  return outcome;
}

function installLedger(budget: number): WorkspaceMemoryLedger {
  const ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}

function failNextRelease() {
  vi.spyOn(getAssetRegistry(), 'disposeDocument').mockImplementationOnce(() => {
    throw BOOM;
  });
}

/** Gives a parked photo a size whose bytes are no safe integer. */
function makeUncountable(env: Env, id: string) {
  const data = env.record(id)!.data;
  env.binding.workspace.update(id, { data: { ...data, totalSize: { width: 1e9, height: 1e9 } } });
}

/** Paints finished: everything the workspace was waiting for resolves. */
async function paint(env: Env) {
  await act(async () => {
    for (const waiter of env.painted.splice(0)) waiter.resolve();
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  // A policy cannot be removed while its ledger still holds something.
  for (const waiter of unpainted.splice(0)) waiter.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  setExportMemoryPolicy(null);
});

describe('closeActiveWithoutNeighbor', () => {
  it('parks and releases only the active photo; the survivor keeps its very record, and nothing is staged or switched', () => {
    const env = twoPhotos();
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const survivor = env.record(env.a);

    expect(closeActive(env, env.b)).toEqual({ ok: true, closedId: env.b });

    expect(env.snapshot().activeId).toBeNull();
    expect(env.snapshot().sessions).toHaveLength(1);
    expect(env.record(env.a)).toBe(survivor);
    expect(survivor?.data).toMatchObject({ documentId: env.docA, hasUnsavedChanges: true });
    expect(env.live()).toMatchObject({ documentId: 'uninitialized', hasImage: false, layers: {} });
    expect(env.result.current.store.isWorkspaceShell()).toBe(true);
    // More than once is fine: React's own cleanup repeats the disposal, which does nothing the second time.
    expect(new Set(dispose.mock.calls.map(([id]) => id))).toEqual(new Set([env.docB]));
    // Imports are overtaken once the photo has left, before anything is freed.
    expect(env.calls).toEqual(['PARK_LIVE_DOCUMENT', 'overtake', 'RELEASE_PARKED_DOCUMENT']);
  });

  it('a failed release leaves the photo listed with its last edit, fenced and retryable', async () => {
    const env = twoPhotos();
    const layers = env.live().layers;
    vi.spyOn(getAssetRegistry(), 'disposeDocument').mockImplementationOnce(() => {
      throw BOOM;
    });

    expect(closeActive(env, env.b)).toEqual({ ok: false, reason: 'release-failed', error: BOOM });

    expect(env.snapshot().activeId).toBeNull();
    expect(env.record(env.b)?.data).toMatchObject({ documentId: env.docB });
    expect((env.record(env.b)!.data as { layers: unknown }).layers).toBe(layers);
    expect(env.result.current.store.isWorkspaceShell()).toBe(true);

    // Fenced: it cannot come back, and asking costs no memory.
    const ledger = installLedger(1_000_000);
    const reserve = vi.spyOn(ledger, 'tryReserve');
    env.calls.length = 0;
    await expect(activate(env, env.b)).resolves.toEqual({ ok: false, reason: 'release-failed' });
    expect(env.calls).toEqual([]);
    expect(reserve).not.toHaveBeenCalled();

    // Retryable, and the survivor is still there to return to.
    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: true, closedId: env.b, activeId: null });
    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
    expect(env.live().documentId).toBe(env.docA);
  });

  it.each([
    ['busy', (env: Env) => ((env.state.busy = true), env.b)],
    ['history-pending', (env: Env) => ((env.state.historyPending = true), env.b)],
    ['not-active', (env: Env) => env.a],
    ['missing-target', () => 'session-none'],
    [
      'closed',
      (env: Env) => {
        act(() => void env.binding.close(env.a));
        return env.a;
      },
    ],
    [
      'no-survivor',
      (env: Env) => {
        act(() => void env.binding.close(env.a));
        return env.b;
      },
    ],
    [
      'live-mismatch',
      (env: Env) => {
        act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('pressure-rogue') }));
        return env.b;
      },
    ],
  ] as const)('is refused as %s with the store and the registry untouched', (reason, arrange) => {
    const env = twoPhotos();
    const target = arrange(env);
    env.calls.length = 0;
    const live = env.live();
    const registry = env.snapshot();

    expect(closeActive(env, target)).toEqual({ ok: false, reason });

    expect(env.live()).toBe(live);
    expect(env.snapshot()).toBe(registry);
    expect(env.calls).toEqual([]);
  });

  it('a store that refuses to park leaves the photo active, keeps the imports and frees nothing', () => {
    const env = twoPhotos();
    env.state.refuse = 'PARK_LIVE_DOCUMENT';
    const live = env.live();
    const registry = env.snapshot();

    expect(closeActive(env, env.b)).toEqual({ ok: false, reason: 'store-refused' });

    expect(env.live()).toBe(live);
    expect(env.snapshot()).toBe(registry);
    expect(env.calls).toEqual(['PARK_LIVE_DOCUMENT']);
  });
});

it('closeActiveWithoutNeighbor is refused without a ledger: there would be no way back from the shell', () => {
  const env = twoPhotos();
  setExportMemoryPolicy(null);
  const registry = env.snapshot();
  const live = env.live();

  expect(closeActive(env, env.b)).toEqual({ ok: false, reason: 'no-ledger' });

  expect(env.calls).toEqual([]);
  expect(env.snapshot()).toBe(registry);
  expect(env.live()).toBe(live);
});

describe('activateFromShell', () => {
  const needed = shellActivationBytes(display, 1);

  it('reserves, stages, then switches, and gives the reservation back only after the first paint', async () => {
    const env = twoPhotos();
    const parked = env.record(env.a)!.data as unknown as Record<string, unknown>;
    closeActive(env, env.b);
    env.calls.length = 0;
    const ledger = installLedger(needed);
    const reserve = vi.spyOn(ledger, 'tryReserve');

    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });

    expect(reserve).toHaveBeenCalledExactlyOnceWith(0, needed);
    expect(env.calls).toEqual([`stage:${env.docA}`, 'SWITCH_DOCUMENT', 'overtake']);
    expect(env.cancelStaged).not.toHaveBeenCalled();
    expect(env.snapshot().activeId).toBe(env.a);
    const live = env.live() as unknown as Record<string, unknown>;
    for (const field of ['documentId', 'layers', 'history', 'historyIndex', 'hasUnsavedChanges', 'selections'])
      expect(live[field], field).toBe(parked[field]);

    expect(ledger.snapshot().availableBytes).toBe(0);
    expect(env.painted.map((waiter) => waiter.documentId)).toEqual([env.docA]);
    await paint(env);
    expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });
  });

  it('is denied one byte short: nothing is staged and the photo stays parked', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    env.calls.length = 0;
    const ledger = installLedger(needed - 1);
    const registry = env.snapshot();

    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'memory-denied' });

    expect(env.calls).toEqual([]);
    expect(env.snapshot()).toBe(registry);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('is refused without a ledger, which leaves nobody to ask: nothing is staged and the photo stays parked', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    env.calls.length = 0;
    setExportMemoryPolicy(null);
    const registry = env.snapshot();

    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'no-ledger' });

    expect(env.calls).toEqual([]);
    expect(env.snapshot()).toBe(registry);
    expect(env.result.current.store.isWorkspaceShell()).toBe(true);
  });

  it('is denied for a photo of a size that cannot be counted', async () => {
    const env = twoPhotos();
    makeUncountable(env, env.a);
    closeActive(env, env.b);
    env.calls.length = 0;
    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'memory-denied' });
    expect(env.calls).toEqual([]);
  });

  it('refuses a second activation while one is running, and the first still finishes', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    const ledger = installLedger(needed * 2);
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    await act(async () => {
      first = env.binding.activateFromShell(env.a);
      second = env.binding.activateFromShell(env.a);
      await Promise.all([first, second]);
    });

    await expect(second).resolves.toEqual({ ok: false, reason: 'busy' });
    await expect(first).resolves.toEqual({ ok: true });
    expect(ledger.snapshot().openReservations).toBe(1);
  });

  it('a refused switch cancels the staged canvases, returns the memory and stays in the shell', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    const ledger = installLedger(needed);
    env.state.refuse = 'SWITCH_DOCUMENT';
    const registry = env.snapshot();

    await expect(activate(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });

    expect(env.cancelStaged).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(env.snapshot()).toBe(registry);
    expect(env.painted).toEqual([]);

    env.state.refuse = null;
    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
  });

  it('owner cleanup while it runs cancels the staged canvases and returns the memory', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    const ledger = installLedger(needed);
    let running!: Promise<unknown>;
    await act(async () => {
      running = env.binding.activateFromShell(env.a);
      env.binding.cancelPendingOperations();
      await running;
    });

    await expect(running).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(env.cancelStaged).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(env.result.current.store.isWorkspaceShell()).toBe(true);
  });

  it('a canvas that cannot be staged returns the memory and leaves the photo parked', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    const ledger = installLedger(needed);
    env.state.stageError = BOOM;

    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'prepare-failed', error: BOOM });

    expect(ledger.snapshot().openReservations).toBe(0);
    expect(env.result.current.store.isWorkspaceShell()).toBe(true);
  });

  it('is only for the shell, for an open photo, and not during a gesture', async () => {
    const env = twoPhotos();
    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'not-shell' });
    closeActive(env, env.b);
    env.calls.length = 0;
    await expect(activate(env, env.b)).resolves.toEqual({ ok: false, reason: 'closed' });
    await expect(activate(env, 'session-none')).resolves.toEqual({ ok: false, reason: 'missing-target' });
    env.state.busy = true;
    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'busy' });
    expect(env.calls).toEqual([]);
  });

  it.each([['the same'], ['another']])(
    'a plain switch to %s photo while one is coming back is refused and disturbs nothing',
    async (which) => {
      const env = twoPhotos();
      const added = { id: '' };
      act(() => {
        const outcome = env.binding.addPhoto({ label: 'c', payload: replacePayload(`${env.docA}-c`) });
        if (outcome.ok) added.id = outcome.sessionId;
      });
      closeActive(env, added.id);
      const ledger = installLedger(needed * 2);
      let running!: Promise<unknown>;
      let plain!: Promise<unknown>;
      let heldWhileComingBack = 0;
      await act(async () => {
        running = env.binding.activateFromShell(env.a);
        plain = env.binding.workspace.switchTo(which === 'the same' ? env.a : env.b);
        heldWhileComingBack = ledger.snapshot().openReservations;
        await Promise.all([running, plain]);
      });

      await expect(plain).resolves.toEqual({ ok: false, reason: 'no-active-session' });
      await expect(running).resolves.toMatchObject({ ok: true });
      expect(heldWhileComingBack).toBe(1);
      expect(env.snapshot().activeId).toBe(env.a);
    }
  );

  it('a plain switch cannot leave the shell, because it asked for no memory', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    env.calls.length = 0;
    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.workspace.switchTo(env.a);
    });

    expect(outcome).toEqual({ ok: false, reason: 'no-active-session' });
    expect(env.calls).toEqual([]);
    expect(env.result.current.store.isWorkspaceShell()).toBe(true);
  });
});

describe('ordinary close of the active photo asks for memory before it switches', () => {
  const needed = neighborActivationBytes(display, display, 1);

  it('a denial keeps the photo active and live, exactly as it was, and never closes it another way', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed - 1);
    const live = env.live();
    const registry = env.snapshot();

    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: false, reason: 'neighbor-denied' });

    expect(env.live()).toBe(live);
    expect(env.snapshot()).toBe(registry);
    expect(env.calls).toEqual([]);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('switches and closes when it fits exactly, holding the memory until the neighbour has painted', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);

    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: true, closedId: env.b, activeId: env.a });

    expect(env.calls).toEqual(['SWITCH_DOCUMENT', 'overtake', 'RELEASE_PARKED_DOCUMENT']);
    expect(ledger.snapshot().availableBytes).toBe(0);
    await paint(env);
    expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });
  });

  it('asks after the user has decided, about the memory that is free then', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    let other: ReturnType<typeof ledger.reserve> | undefined;
    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.closePhoto(env.b, async () => {
        other = ledger.reserve(1);
        return 'discard';
      });
    });
    other?.fail();
    expect(outcome).toEqual({ ok: false, reason: 'neighbor-denied' });
  });

  it('a refused switch returns the memory at once', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    env.state.refuse = 'SWITCH_DOCUMENT';

    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: false, reason: 'neighbor-failed' });

    expect(ledger.snapshot().openReservations).toBe(0);
    expect(env.live().documentId).toBe(env.docB);
  });

  it('without a ledger it closes as before', async () => {
    const env = twoPhotos();
    setExportMemoryPolicy(null);
    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: true, closedId: env.b, activeId: env.a });
  });

  it('a neighbour of a size that cannot be counted is denied', async () => {
    const env = twoPhotos();
    makeUncountable(env, env.a);
    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: false, reason: 'neighbor-denied' });
    expect(env.live().documentId).toBe(env.docB);
  });

  it('passes over a neighbour whose release failed', async () => {
    const env = twoPhotos();
    let c = '';
    act(() => {
      const added = env.binding.addPhoto({ label: 'c', payload: replacePayload(`${env.docA}-c`) });
      if (added.ok) c = added.sessionId;
    });
    // In order: A, B whose release failed, C active. B is the nearest neighbour.
    await act(async () => void (await env.binding.workspace.switchTo(env.b)));
    failNextRelease();
    expect(closeActive(env, env.b)).toMatchObject({ reason: 'release-failed' });
    await expect(activate(env, c)).resolves.toEqual({ ok: true });

    await expect(closeOrdinary(env, c)).resolves.toEqual({ ok: true, closedId: c, activeId: env.a });
    expect(env.record(env.b)).toBeDefined();
  });

  it('with nothing but failed releases beside it, the photo stays open until one of them is closed again', async () => {
    const env = twoPhotos();
    failNextRelease();
    expect(closeActive(env, env.b)).toMatchObject({ reason: 'release-failed' });
    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });

    await expect(closeOrdinary(env, env.a)).resolves.toEqual({ ok: false, reason: 'neighbor-failed' });
    // Nor into the shell: the only photo left there could not be opened again.
    expect(closeActive(env, env.a)).toEqual({ ok: false, reason: 'no-survivor' });
    expect(env.live().documentId).toBe(env.docA);

    await expect(closeOrdinary(env, env.b)).resolves.toMatchObject({ ok: true });
    await expect(closeOrdinary(env, env.a)).resolves.toEqual({ ok: true, closedId: env.a, activeId: null });
  });

  it('closing a parked one asks for nothing', async () => {
    const env = twoPhotos();
    await act(async () => void (await env.binding.workspace.switchTo(env.a)));
    await paint(env);
    const reserve = vi.spyOn(installLedger(0), 'tryReserve');
    await expect(closeOrdinary(env, env.b)).resolves.toMatchObject({ ok: true });
    expect(reserve).not.toHaveBeenCalled();
  });
});

describe('an ordinary switch asks for memory before anything else (PEWORK-1449)', () => {
  const needed = neighborActivationBytes(display, display, 1);
  type Choice = Awaited<ReturnType<Env['binding']['workspace']['switchTo']>>;

  async function choose(env: Env, id: string) {
    let outcome!: Choice;
    await act(async () => {
      outcome = await env.binding.workspace.switchTo(id);
    });
    return outcome;
  }

  /** Every switch from now on stays in preparation until the returned call. */
  function holdPreparation(env: Env): () => void {
    let finish!: () => void;
    env.state.preparing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    return finish;
  }

  function addThird(env: Env): string {
    let c = '';
    act(() => {
      const added = env.binding.addPhoto({ label: 'c', payload: replacePayload(`${env.docA}-c`) });
      if (added.ok) c = added.sessionId;
    });
    return c;
  }

  describe('PEWORK-1635 first-wins policy (qualification only)', () => {
    it.each([
      ['preparing', 'valid switch'],
      ['preparing', 'invalid switch'],
      ['preparing', 'close'],
      ['painting', 'valid switch'],
      ['painting', 'invalid switch'],
      ['painting', 'close'],
    ] as const)('preserves the first activation during %s when a %s arrives', async (phase, request) => {
      const env = twoPhotos();
      const c = addThird(env);
      expect(env.snapshot().activeId).toBe(c);
      const ledger = installLedger(needed);
      const ask = vi.spyOn(ledger, 'tryReserve');
      const finishPreparation = phase === 'preparing' ? holdPreparation(env) : undefined;
      let first!: Promise<Choice>;
      let competing: Promise<{ ok: boolean }> | undefined;
      const beforeRelease = await (async () => {
        await act(async () => {
          first = env.binding.workspace.switchTo(env.a);
        });
        if (phase === 'painting') await expect(first).resolves.toEqual({ ok: true });

        expect(ask).toHaveBeenCalledTimes(1);
        expect(ledger.snapshot()).toMatchObject({ availableBytes: 0, openReservations: 1 });
        const accepted = env.live();
        const registry = env.snapshot();
        env.calls.length = 0;
        ask.mockClear();
        const decide = vi.fn(async () => 'discard' as const);
        let response: { ok: boolean } | undefined;
        await act(async () => {
          competing =
            request === 'close'
              ? env.binding.closePhoto(registry.activeId!, decide)
              : env.binding.workspace.switchTo(request === 'valid switch' ? env.b : 'missing-photo');
          void competing.then(
            (outcome) => {
              response = outcome;
            },
            () => {}
          );
        });

        return {
          response,
          reservedAgain: ask.mock.calls.length,
          decided: decide.mock.calls.length,
          calls: [...env.calls],
          sameLive: env.live() === accepted,
          sameRegistry: env.snapshot() === registry,
          ledger: ledger.snapshot(),
        };
      })().finally(async () => {
        // Release the boundary even when setup fails or the old code queues a switch.
        if (finishPreparation) {
          env.state.preparing = null;
          await act(async () => finishPreparation());
        }
        await paint(env);
        await Promise.allSettled([first, competing]);
        await paint(env);
      });
      const firstOutcome = await first;
      await competing;

      expect.soft(beforeRelease).toMatchObject({
        response: { ok: false },
        reservedAgain: 0,
        decided: 0,
        calls: [],
        sameLive: true,
        sameRegistry: true,
        ledger: { availableBytes: 0, openReservations: 1 },
      });
      if (request !== 'invalid switch') {
        expect.soft(beforeRelease.response).toMatchObject({ reason: 'busy' });
      }
      expect.soft(firstOutcome).toEqual({ ok: true });
      expect.soft(env.snapshot().activeId).toBe(env.a);
      expect.soft(env.live().documentId).toBe(env.docA);
      expect.soft(env.calls.filter((call) => call === 'SWITCH_DOCUMENT')).toHaveLength(phase === 'preparing' ? 1 : 0);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });

      await expect(choose(env, c)).resolves.toEqual({ ok: true });
      await paint(env);
      expect(env.snapshot().activeId).toBe(c);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });
    });
  });

  it('asks once, before it dispatches, and holds the memory until the paint', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    const ask = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...args) => {
      env.calls.push('reserve');
      return ask(...args);
    });

    await expect(choose(env, env.a)).resolves.toEqual({ ok: true });

    expect(env.calls).toEqual(['reserve', 'SWITCH_DOCUMENT', 'overtake']);
    expect(ledger.snapshot().availableBytes).toBe(0);
    await paint(env);
    expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });
  });

  it('a denial changes nothing, and the same choice works once the memory is free', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    const other = ledger.reserve(1);
    const live = env.live();
    const registry = env.snapshot();

    await expect(choose(env, env.a)).resolves.toEqual({ ok: false, reason: 'memory-denied' });

    expect(env.live()).toBe(live);
    expect(env.snapshot()).toBe(registry);
    expect(env.calls).toEqual([]);
    expect(env.painted).toEqual([]);
    expect(ledger.snapshot().openReservations).toBe(1);

    other.fail();
    await expect(choose(env, env.a)).resolves.toEqual({ ok: true });
  });

  it('a switch the store refuses returns the memory at once', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    env.state.refuse = 'SWITCH_DOCUMENT';

    await expect(choose(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });

    expect(ledger.snapshot().openReservations).toBe(0);
    expect(env.live().documentId).toBe(env.docB);
  });

  it('a busy editor is refused as before, without asking', async () => {
    const env = twoPhotos();
    const reserve = vi.spyOn(installLedger(0), 'tryReserve');
    env.state.busy = true;

    await expect(choose(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'prepare-failed' });

    expect(reserve).not.toHaveBeenCalled();
  });

  it('without a ledger nothing is asked and no paint is waited for', async () => {
    const env = twoPhotos();
    setExportMemoryPolicy(null);

    await expect(choose(env, env.a)).resolves.toEqual({ ok: true });

    expect(env.painted).toEqual([]);
  });

  it.each([['rejects'], ['throws']] as const)('a wait for the paint that %s still returns the memory', async (how) => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    env.state.paint = how;

    await expect(choose(env, env.a)).resolves.toEqual({ ok: true });

    await vi.waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
  });

  it('the same choice again while it prepares is given the memory of the first', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    const finish = holdPreparation(env);
    let outcomes!: Choice[];
    await act(async () => {
      const first = env.binding.workspace.switchTo(env.a);
      const second = env.binding.workspace.switchTo(env.a);
      finish();
      outcomes = await Promise.all([first, second]);
    });

    expect(outcomes).toEqual([{ ok: false, reason: 'superseded' }, { ok: true }]);
    expect(ledger.snapshot().openReservations).toBe(1);
    await paint(env);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it.each([['the photo on screen is chosen'], ['the editor goes away']])(
    'a preparation that never ends returns its memory when %s',
    async (what) => {
      const env = twoPhotos();
      const ledger = installLedger(needed);
      holdPreparation(env);
      await act(async () => {
        void env.binding.workspace.switchTo(env.a);
      });
      expect(ledger.snapshot().openReservations).toBe(1);

      await act(async () => {
        if (what === 'the editor goes away') env.binding.cancelPendingOperations();
        else void env.binding.workspace.switchTo(env.b);
      });

      expect(ledger.snapshot().openReservations).toBe(0);
      expect(env.live().documentId).toBe(env.docB);
    }
  );

  it('a return from the shell that never ends its preparation gives its memory back with the editor', async () => {
    const env = twoPhotos();
    closeActive(env, env.b);
    const ledger = installLedger(needed);
    holdPreparation(env);
    await act(async () => {
      void env.binding.activateFromShell(env.a);
    });
    expect(ledger.snapshot().openReservations).toBe(1);

    env.binding.cancelPendingOperations();

    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('a newer choice that is denied stops the one before it', async () => {
    const env = twoPhotos();
    addThird(env);
    const ledger = installLedger(needed);
    const finish = holdPreparation(env);
    const live = env.live();
    let first!: Promise<Choice>;
    let second!: Promise<Choice>;
    await act(async () => {
      first = env.binding.workspace.switchTo(env.a);
      makeUncountable(env, env.b);
      second = env.binding.workspace.switchTo(env.b);
      finish();
      await Promise.all([first, second]);
    });

    await expect(first).resolves.toEqual({ ok: false, reason: 'superseded' });
    await expect(second).resolves.toEqual({ ok: false, reason: 'memory-denied' });
    expect(env.live()).toBe(live);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it.each([
    ['its photo is closed', 'stale-target'],
    ['another photo is opened', 'stale-active'],
  ])('a preparation returns its memory when %s meanwhile', async (what, reason) => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    const finish = holdPreparation(env);
    let running!: Promise<Choice>;
    await act(async () => {
      running = env.binding.workspace.switchTo(env.a);
    });

    if (what === 'its photo is closed') await closeOrdinary(env, env.a);
    else addThird(env);
    await act(async () => {
      finish();
      await running;
    });

    await expect(running).resolves.toEqual({ ok: false, reason });
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('closing the photo on screen meanwhile asks once for itself and takes the place of the choice', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed * 2);
    const reserve = vi.spyOn(ledger, 'tryReserve');
    const finish = holdPreparation(env);
    let choice!: Promise<Choice>;
    let close!: ReturnType<Env['binding']['closePhoto']>;
    let heldWhileBothPrepare = 0;
    await act(async () => {
      choice = env.binding.workspace.switchTo(env.a);
      close = env.binding.closePhoto(env.b, async () => 'discard');
      await Promise.resolve();
      heldWhileBothPrepare = ledger.snapshot().openReservations;
      finish();
      await Promise.all([choice, close]);
    });

    await expect(choice).resolves.toEqual({ ok: false, reason: 'superseded' });
    await expect(close).resolves.toEqual({ ok: true, closedId: env.b, activeId: env.a });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(heldWhileBothPrepare).toBe(1);
    await paint(env);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  /** A is live and not painted yet, with room for one switch only; B is asked for again. */
  async function switchBackBeforePaint() {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    await expect(choose(env, env.a)).resolves.toEqual({ ok: true });
    env.calls.length = 0;
    const settled: Choice[] = [];
    let back!: Promise<Choice>;
    await act(async () => {
      back = env.binding.workspace.switchTo(env.b);
      void back.then((outcome) => settled.push(outcome));
    });
    return { env, ledger, back, settled };
  }

  it('a switch back before the paint waits for it, and takes back nothing meanwhile', async () => {
    const { env, ledger, back, settled } = await switchBackBeforePaint();
    expect(settled).toEqual([]);
    expect(env.calls).toEqual([]);
    expect(env.live().documentId).toBe(env.docA);
    expect(ledger.snapshot()).toMatchObject({ availableBytes: 0, openReservations: 1 });

    await paint(env);

    await expect(back).resolves.toEqual({ ok: true });
    expect(env.live().documentId).toBe(env.docB);
    expect(ledger.snapshot().openReservations).toBe(1);
  });

  it('a switch back is denied after the paint when there is still no room', async () => {
    const { env, ledger, back, settled } = await switchBackBeforePaint();
    // Something else takes the memory as the paint returns it.
    vi.spyOn(ledger, 'tryReserve').mockReturnValue({ ok: false, code: 'over-budget', message: 'full' });

    await paint(env);

    await expect(back).resolves.toEqual({ ok: false, reason: 'memory-denied' });
    expect(settled).toHaveLength(1);
    expect(env.live().documentId).toBe(env.docA);
  });

  it.each([
    'the photo on screen is chosen',
    'the editor goes away',
    'another photo is opened',
    'the photo on screen is closed',
  ])('a switch waiting for the paint is dropped when %s', async (what) => {
    const { env, back } = await switchBackBeforePaint();
    if (what === 'another photo is opened') addThird(env);
    await act(async () => {
      if (what === 'the photo on screen is chosen') void env.binding.workspace.switchTo(env.a);
      if (what === 'the editor goes away') env.binding.cancelPendingOperations();
      if (what === 'the photo on screen is closed') await env.binding.closePhoto(env.a, async () => 'discard');
    });
    env.calls.length = 0;

    await paint(env);

    await expect(back).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(env.calls).toEqual([]);
  });

  it('closing the photo on screen takes over the memory of a switch still preparing', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    const finish = holdPreparation(env);
    let choice!: Promise<Choice>;
    let close!: ReturnType<Env['binding']['closePhoto']>;
    await act(async () => {
      choice = env.binding.workspace.switchTo(env.a);
      close = env.binding.closePhoto(env.b, async () => 'discard');
      // The close has asked and is preparing its own switch before either preparation ends.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      finish();
      await Promise.all([choice, close]);
    });

    await expect(choice).resolves.toEqual({ ok: false, reason: 'superseded' });
    await expect(close).resolves.toEqual({ ok: true, closedId: env.b, activeId: env.a });
    await paint(env);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('a denied close stops the switch whose memory it took over', async () => {
    const env = twoPhotos();
    const ledger = installLedger(needed);
    const finish = holdPreparation(env);
    const live = env.live();
    let choice!: Promise<Choice>;
    await act(async () => {
      choice = env.binding.workspace.switchTo(env.a);
    });
    vi.spyOn(ledger, 'tryReserve').mockReturnValueOnce({ ok: false, code: 'over-budget', message: 'full' });

    await expect(closeOrdinary(env, env.b)).resolves.toEqual({ ok: false, reason: 'neighbor-denied' });
    await act(async () => {
      finish();
      await choice;
    });

    await expect(choice).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(env.live()).toBe(live);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('closing the photo on screen still asks only once', async () => {
    const env = twoPhotos();
    const reserve = vi.spyOn(installLedger(needed), 'tryReserve');

    await expect(closeOrdinary(env, env.b)).resolves.toMatchObject({ ok: true });

    expect(reserve).toHaveBeenCalledTimes(1);
  });
});

it('adoptLive refuses while photos are open and none is active: the live document is not theirs', () => {
  const env = twoPhotos();
  const rogue = env.live();
  const binding = createStoreWorkspace({
    getCurrentState: () => rogue,
    dispatch: () => undefined,
  });
  binding.workspace.open({ label: 'one', data: env.record(env.a)!.data });
  binding.workspace.open({ label: 'two', data: env.record(env.a)!.data });
  const active = binding.workspace.getSnapshot().activeId;
  expect(binding.workspace.parkActive(active, env.record(env.a)!.data)).toBe(true);

  expect(binding.adoptLive('rogue')).toBeNull();
  expect(binding.workspace.getSnapshot().sessions).toHaveLength(2);
});

describe('what showing a photo is estimated to take', () => {
  const RASTER = 80 * 60 * 4;
  const sized = (width: number, height: number) => ({
    totalSize: { width, height },
    documentFrame: documentFrameFromSize({ width, height }),
    layers: {},
  });

  it('counts six surfaces of the photo in device pixels, on either way in, when the size does not change', () => {
    expect(shellActivationBytes(display, 1)).toBe(6 * RASTER);
    expect(shellActivationBytes(display, 2)).toBe(24 * RASTER);
    expect(neighborActivationBytes(display, display, 1)).toBe(6 * RASTER);
  });

  it('counts the canvases on screen and the ones that replace them when the size changes, with nothing deducted', () => {
    // Four display canvases and a copy of the outgoing size, then the staging canvas and four display canvases of the new one.
    expect(neighborActivationBytes(sized(40, 30), display, 1)).toBe(5 * (RASTER / 4) + 5 * RASTER);
    // The last canvas has mixed sides for a moment. Shrinking, the width goes first: new width at the old height.
    expect(neighborActivationBytes(display, sized(40, 30), 1)).toBe(5 * RASTER + 4 * (RASTER / 4) + 40 * 60 * 4);
    // Turned a quarter, the height goes first (PEWORK-2164), so nothing larger than a photo exists (PEWORK-2226).
    expect(neighborActivationBytes(sized(60, 80), display, 1)).toBe(10 * RASTER);
  });

  it('adds the surfaces that text and shape layers are drawn again on, for the photo and for the layer list', () => {
    const layer = (toolName: string, visible = true, bitmap: unknown = null) =>
      createMockLayer({
        visible,
        bitmap: bitmap as Layer['bitmap'],
        pos: { x: 0, y: 0, width: 10.5, height: 10 },
        source: { kind: 'tool', args: { toolName } } as unknown as Layer['source'],
      });
    const extra = (item: Layer, ratio: number) =>
      shellActivationBytes({ ...display, layers: { item } }, ratio) - shellActivationBytes(display, ratio);
    const listed = 11 * 10 * 4;

    expect(extra(layer('text'), 1)).toBe(2 * listed);
    expect(extra(layer('text'), 2)).toBe(21 * 20 * 4 + listed);
    expect(extra(layer('text', false), 2), 'the layer list draws hidden layers too, never above 1x').toBe(listed);
    expect(extra(layer('shape', false), 2)).toBe(listed);
    // Comparing a shape with its bitmap draws it once and reads both back.
    expect(extra(layer('shape', false, { width: 21, height: 20 }), 2)).toBe(listed + 3 * (21 * 20 * 4));
    expect(extra(layer('text', false, { width: 21, height: 20 }), 2), 'text is not compared').toBe(listed);
    expect(extra(layer('draw'), 2)).toBe(0);
    expect(neighborActivationBytes(display, { ...display, layers: { a: layer('text'), b: layer('shape') } }, 1)).toBe(
      6 * RASTER + 4 * listed
    );
  });
});

describe('in the editor provider', () => {
  let frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    // Photos still waiting for a frame hold memory.
    for (const callback of frames.splice(0)) callback(0);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  });

  let workspace!: EditorWorkspace;
  let store!: ReturnType<typeof useStore>[0];
  let dispatch!: ReturnType<typeof useStore>[1];

  /** The display canvases of the editor, published the way its canvas area publishes them. */
  function Surfaces(): ReactNode {
    const [current, send] = useStore();
    const owner = useEditorWorkspace();
    useLayoutEffect(() => {
      store = current;
      dispatch = send;
      workspace = owner;
    });
    useLayoutEffect(() => {
      publishDocumentSurfaces(current.canvasRef, current.documentId);
    }, [current.canvasRef, current.documentId]);
    return (
      <>
        <DocumentSurface surfaceRef={current.canvasRef} data-testid="main" />
        <DocumentSurface surfaceRef={current.toolOverlayRef} data-testid="tool" />
        <DocumentSurface surfaceRef={current.rectOverlayRef} data-testid="rect" />
      </>
    );
  }

  function openTwo(prefix: string): [string, string] {
    render(
      <StoreProvider>
        <WorkspaceProvider>
          <Surfaces />
        </WorkspaceProvider>
      </StoreProvider>
    );
    act(() => dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(`${prefix}-a`) }));
    act(() => {
      workspace.addPhoto({ label: 'b', payload: replacePayload(`${prefix}-b`) });
    });
    installLedger(1_000_000_000);
    return workspace.workspace.getSnapshot().sessions.map((session) => session.id) as [string, string];
  }

  it('a photo too large to stage at this pixel ratio is not stranded: it comes back on the canvases already there', async () => {
    const [a, b] = openTwo('oversized');
    act(() => void workspace.closeActiveWithoutNeighbor(b));
    const before = store.canvasRef.current;
    vi.stubGlobal('devicePixelRatio', 200);
    installLedger(shellActivationBytes(display, 200));

    await act(async () => {
      await expect(workspace.activateFromShell(a)).resolves.toEqual({ ok: true });
    });

    expect(store.documentId).toBe('oversized-a');
    expect(store.canvasRef.current).toBe(before);
  });

  it('an import that got past the shell guards is overtaken by the photo that comes back', async () => {
    const [a, b] = openTwo('import');
    act(() => void workspace.closeActiveWithoutNeighbor(b));
    // What an import holds from its start and compares before it publishes.
    const begun = documentImportRevision();

    await act(async () => {
      await expect(workspace.activateFromShell(a)).resolves.toEqual({ ok: true });
    });

    expect(documentImportRevision()).toBeGreaterThan(begun);
  });

  it('waits for the photo to be committed before it waits for the paint', async () => {
    const [a, b] = openTwo('commit');
    act(() => void workspace.closeActiveWithoutNeighbor(b));
    const committedAtFrame: string[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      committedAtFrame.push(store.documentId);
      return frames.push(callback);
    });
    const ledger = installLedger(shellActivationBytes(display, 1));

    // React commits only when this callback is over, so a paint asked for inside it would be one of the empty workspace.
    await act(async () => {
      await workspace.activateFromShell(a);
      await Promise.resolve();
      expect(store.documentId, 'live, but not committed yet').not.toBe('commit-a');
      expect(committedAtFrame).toEqual([]);
    });

    expect(committedAtFrame).toEqual(['commit-a']);
    await act(async () => {
      frames.shift()!(0);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    });
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('returns the memory when the editor goes away before the photo is committed', async () => {
    const [a, b] = openTwo('unmounted');
    act(() => void workspace.closeActiveWithoutNeighbor(b));
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      setTimeout(() => callback(0), 0);
      return 1;
    });
    const ledger = installLedger(shellActivationBytes(display, 1));

    await act(async () => {
      await workspace.activateFromShell(a);
      expect(ledger.snapshot().openReservations).toBe(1);
      cleanup();
    });

    await vi.waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
  });

  it.each(['shell', 'ordinary'] as const)(
    'returns %s activation memory when the page hides before paint',
    async (route) => {
      const [a, b] = openTwo('hidden');
      if (route === 'shell') act(() => void workspace.closeActiveWithoutNeighbor(b));
      const needed =
        route === 'shell' ? shellActivationBytes(display, 1) : neighborActivationBytes(display, display, 1);
      const ledger = installLedger(needed);
      const reserve = vi.spyOn(ledger, 'tryReserve');
      await act(async () => {
        const outcome = await (route === 'shell' ? workspace.activateFromShell(a) : workspace.workspace.switchTo(a));
        expect(outcome).toEqual({ ok: true });
      });
      expect(reserve).toHaveBeenCalledTimes(1);
      const result = reserve.mock.results[0]!.value;
      if (!result.ok) throw new Error('the activation was not granted a reservation');
      const release = vi.spyOn(result.reservation, 'fail');
      expect(frames).toHaveLength(1);
      // Becoming visible is not a paint.
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });
      });
      expect(ledger.snapshot().openReservations).toBe(1);

      // A hidden page is given no frames.
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });
      });

      expect(release).toHaveBeenCalledTimes(1);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });

      // A queued frame can still arrive after the fallback. It must not release again.
      await act(async () => {
        frames.shift()!(0);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });
      });
      expect(release).toHaveBeenCalledTimes(1);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: needed, openReservations: 0 });
    }
  );

  it('stops listening for the page to be hidden once the frame has come', async () => {
    const [a, b] = openTwo('listener');
    act(() => void workspace.closeActiveWithoutNeighbor(b));
    const ledger = installLedger(shellActivationBytes(display, 1));
    const listening = new Set<EventListenerOrEventListenerObject>();
    const add = document.addEventListener.bind(document);
    const remove = document.removeEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === 'visibilitychange') listening.add(listener);
        add(type, listener, options);
      }
    );
    vi.spyOn(document, 'removeEventListener').mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === 'visibilitychange') listening.delete(listener);
        remove(type, listener, options);
      }
    );

    await act(async () => {
      await workspace.activateFromShell(a);
    });
    expect(listening.size).toBeGreaterThan(0);
    await act(async () => {
      frames.shift()!(0);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    });

    expect(ledger.snapshot().openReservations).toBe(0);
    expect(listening.size).toBe(0);
  });

  it('overtakes imports, publishes staged canvases of the photo size, and frees the reservation after a painted frame', async () => {
    const [a, b] = openTwo('provider');
    const begun = documentImportRevision();
    act(() => {
      expect(workspace.closeActiveWithoutNeighbor(b)).toEqual({ ok: true, closedId: b });
    });
    expect(documentImportRevision()).toBeGreaterThan(begun);
    expect(store.isWorkspaceShell()).toBe(true);

    const before = store.canvasRef.current;
    const ledger = installLedger(shellActivationBytes(display, 1));
    await act(async () => {
      await expect(workspace.activateFromShell(a)).resolves.toEqual({ ok: true });
    });

    expect(store.documentId).toBe('provider-a');
    expect(store.canvasRef.current).not.toBe(before);
    for (const ref of [store.canvasRef, store.toolOverlayRef, store.rectOverlayRef])
      expect({ width: ref.current?.width, height: ref.current?.height }).toEqual(size);

    expect(ledger.snapshot().openReservations, 'held until a frame is painted').toBe(1);
    expect(frames).toHaveLength(1);
    await act(async () => {
      frames.shift()!(0);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    });
    expect(ledger.snapshot().openReservations).toBe(0);
  });
});
