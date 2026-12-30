/**
 * PEWORK-1535: parking the photo on screen, where the park dispatch throws. Through the real store and registry. A fault
 * before the store takes the park changes nothing; once the store shows the shell the close completes and the fault is
 * only reported. No known route makes that dispatch throw.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 80, height: 60 };
const frame = documentFrameFromSize(size);
const BOOM = new Error('boom');

const overtaken = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/document-import-revision.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/document-import-revision.ts')>();
  return { ...actual, overtakeDocumentImports: overtaken };
});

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

/** A is parked with an edit, B is live and dirty. Every host call is recorded in order. */
function twoPhotos() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const calls: string[] = [];
  const state = {
    busy: false,
    historyPending: false,
    refuse: null as Action['type'] | null,
    releaseThrows: false,
    /** The park dispatch throws: before the store takes it, or after. */
    parkFault: null as 'before' | 'after' | 'elsewhere' | null,
    /** While set, a switch stays in preparation until it resolves. */
    preparing: null as Promise<void> | null,
    paint: 'waits' as 'waits' | 'rejects' | 'throws',
  };
  const painted: typeof unpainted = [];
  unpainted = painted;
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => {
      calls.push(action.type);
      const park = action.type === 'PARK_LIVE_DOCUMENT';
      if (park && state.parkFault === 'before') throw BOOM;
      if (park && state.parkFault === 'elsewhere') {
        // Not the park at all: some third document is published, and then the dispatch throws.
        result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('third') });
        throw BOOM;
      }
      if (action.type === 'RELEASE_PARKED_DOCUMENT' && state.releaseThrows) throw BOOM;
      if (action.type !== state.refuse) result.current.dispatch(action);
      if (park && state.parkFault === 'after') throw BOOM;
    },
    canTransition: () => !state.busy,
    prepare: async (target) => {
      await state.preparing;
      return target.data;
    },
    hasPendingHistory: () => state.historyPending,
    stageSurfaces: () => ({ cancel: () => undefined }),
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
  return { result, binding, a, b, docA, docB, calls, state, painted, live, snapshot, record };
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

function installLedger(budget: number): WorkspaceMemoryLedger {
  const ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}

afterEach(async () => {
  for (const waiter of unpainted.splice(0)) waiter.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  cleanup();
  vi.restoreAllMocks();
  setExportMemoryPolicy(null);
});

/** `twoPhotos` leaves B on screen and dirty and A parked. Closes B back to the shell with the park dispatch faulting. */
function closeForOutcome(env: Env, when: 'before' | 'after' | 'elsewhere') {
  // Setting the photos up overtakes imports of its own.
  overtaken.mockClear();
  env.state.parkFault = when;
  let thrown: unknown;
  let outcome: unknown;
  act(() => {
    try {
      outcome = env.binding.closeActiveWithoutNeighbor(env.b);
    } catch (error) {
      thrown = error;
    }
  });
  env.state.parkFault = null;
  return { thrown, outcome };
}

/** The same close, for the cases that only ask what was thrown. */
function closeWithFault(env: Env, when: 'before' | 'after' | 'elsewhere') {
  return closeForOutcome(env, when).thrown;
}

describe('the park dispatch throws before the store takes it', () => {
  it('changes nothing, and the same close works when asked again', () => {
    const env = twoPhotos();
    const registry = env.snapshot();
    const live = env.live();

    expect(closeWithFault(env, 'before')).toBe(BOOM);

    expect(env.snapshot()).toBe(registry);
    expect(env.live()).toBe(live);
    expect(overtaken).not.toHaveBeenCalled();
    expect(closeActive(env, env.b)).toEqual({ ok: true, closedId: env.b });
  });
});

describe('the park dispatch throws over something that is not the shell', () => {
  it('is not taken for an accepted park: the error is rethrown and the registry is unchanged', () => {
    const env = twoPhotos();
    const registry = env.snapshot();

    expect(closeWithFault(env, 'elsewhere')).toBe(BOOM);

    expect(env.live().documentId).toBe('third');
    expect(env.snapshot()).toBe(registry);
    expect(overtaken).not.toHaveBeenCalled();
    expect(env.calls).not.toContain('RELEASE_PARKED_DOCUMENT');
  });
});

describe('the park dispatch throws after the store took it', () => {
  it('completes the close, reports the fault, and leaves no photo active over the shell', () => {
    const env = twoPhotos();
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(closeWithFault(env, 'after')).toBeUndefined();

    expect(reported).toHaveBeenCalledWith(expect.any(String), BOOM);
    expect(env.live().documentId).not.toBe(env.docB);
    expect(env.snapshot().activeId).toBeNull();
    expect(env.snapshot().sessions.map((session) => session.id)).toEqual([env.a]);
    expect(env.calls.filter((call) => call === 'PARK_LIVE_DOCUMENT')).toHaveLength(1);
    expect(overtaken).toHaveBeenCalledTimes(1);
    expect(env.calls.filter((call) => call === 'RELEASE_PARKED_DOCUMENT')).toHaveLength(1);
  });

  it('leaves the other photo reachable from the shell, with its edit', async () => {
    const env = twoPhotos();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const parked = env.snapshot().sessions.find((session) => session.id === env.a)?.data;

    closeWithFault(env, 'after');

    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
    expect(env.snapshot().activeId).toBe(env.a);
    expect(env.live().history).toEqual(parked && 'history' in parked ? parked.history : null);
    expect(env.live().hasUnsavedChanges).toBe(true);
    expect(env.live().historyIndex).toBe(parked && 'historyIndex' in parked ? parked.historyIndex : null);
  });

  it('keeps the closed photo parked when its release fails, with the other still reachable', async () => {
    const env = twoPhotos();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    env.state.releaseThrows = true;

    const { thrown, outcome } = closeForOutcome(env, 'after');

    expect(thrown).toBeUndefined();
    expect(outcome).toEqual({ ok: false, reason: 'release-failed', error: BOOM });
    expect(env.snapshot().activeId).toBeNull();
    expect(env.snapshot().sessions.map((session) => session.id)).toEqual([env.a, env.b]);
    await expect(activate(env, env.b)).resolves.toEqual({ ok: false, reason: 'release-failed' });
    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
  });
});
