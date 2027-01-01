/**
 * PEWORK-1539 / PEDEC-50: a held approved PSD import owns the editor until physical settlement.
 * Last and parked Close must refuse before reaching the injected Store fault. Once the first
 * import settles, fresh Close still exercises the exact pre-effect/refusal/post-effect fault
 * paths, accepted state, and physical retirement. Real Store/Workspace/approval, controlled raster
 * conversion and surface staging only; no latest-wins close or fake authority.
 */
import { useLayoutEffect } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { prepareDocumentSurfaces } from '../../util/document-surfaces.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { pageView } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges, type ReplacementApproval } from '../UnsavedChangesContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: vi.fn(() => ({ commit: () => {}, cancel: () => {} })),
}));

/** What the armed dispatch meets: a throw before the store, no store at all, or a throw once the store has acted. */
type Fault = 'before' | 'refuse' | 'after';

const injected = vi.hoisted(() => ({
  arm: null as null | { type: string; mode: Fault },
  error: new Error('injected close fault'),
  /** Every action type the store was handed. */
  handed: [] as string[],
}));

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  const { useCallback } = await import('react');
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const faulted = useCallback(
        (action: Parameters<typeof dispatch>[0]) => {
          const mode = injected.arm?.type === action.type ? injected.arm.mode : null;
          if (mode) injected.arm = null;
          if (mode === 'before') throw injected.error;
          if (mode === 'refuse') return;
          injected.handed.push(action.type);
          dispatch(action);
          if (mode === 'after') throw injected.error;
        },
        [dispatch]
      );
      return [store, faulted] as const;
    },
  };
});

vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  return {
    ...actual,
    createStoreWorkspace: (host: Parameters<typeof actual.createStoreWorkspace>[0]) =>
      actual.createStoreWorkspace({
        ...host,
        dispatch(action) {
          const mode = injected.arm?.type === action.type ? injected.arm.mode : null;
          if (mode) injected.arm = null;
          if (mode === 'before') throw injected.error;
          if (mode === 'refuse') return;
          injected.handed.push(action.type);
          host.dispatch(action);
          if (mode === 'after') throw injected.error;
        },
      }),
  };
});

afterEach(() => {
  injected.arm = null;
  injected.handed.length = 0;
  vi.unstubAllGlobals();
});

const A = 'pe1539-a';
const B = 'pe1539-b';
const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

const raster = () => ({ ...size, close: vi.fn() });
type Raster = ReturnType<typeof raster>;

const imageLayer = (id: string, order: number, bitmap: ImageBitmap | HTMLCanvasElement): Layer => ({
  id,
  name: id,
  isBedrock: order === 0,
  bitmap: null,
  tmpCanvas: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: frame,
  presentationBounds: null,
  operations: [],
  source: order === 0 ? { kind: 'image', bitmap, size, isBedrock: true } : { kind: 'image', bitmap, pos: frame },
});

/** An edited photo, so that replacing it asks the user. */
const photo = (documentId: string, bitmap: Raster): Payload => {
  const layers = { L: imageLayer('L', 0, bitmap as unknown as ImageBitmap) };

  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        layerId: 'L',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      hasImage: true,
      hasUnsavedChanges: true,
      fileName: `${documentId}.png`,
      totalSize: size,
      documentFrame: frame,
      layers,
      activeLayerId: 'L',
    },
  };
};

/** A decoded PSD with three raster layers, each of which the import still has to copy. */
const psd = (fileName: string) => ({
  fileName,
  document: {
    size,
    layers: Object.fromEntries(
      ['one', 'two', 'three'].map((id, order) => {
        const source = Object.assign(document.createElement('canvas'), size);
        return [id, imageLayer(id, order, source)];
      })
    ),
    warnings: [] as string[],
  },
});

/** A alone, or A parked beside a live B. */
function mount(photos: 1 | 2) {
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, app: useApp(), owner: useEditorWorkspace(), unsaved: useUnsavedChanges() };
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
        <UnsavedChangesProvider>
          <Probe />
        </UnsavedChangesProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  const rasterA = raster();
  act(() => {
    api.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo(A, rasterA) });
    api.store.adoptLayerBitmaps([rasterA as unknown as ImageBitmap]);
  });
  if (photos === 2) {
    act(() => {
      expect(api.owner.addPhoto({ label: `${B}.png`, payload: photo(B, raster()) }).ok).toBe(true);
    });
  }
  const registry = () => api.owner.workspace.getSnapshot();
  const listed = () => registry().sessions.map((session) => [session.id, session.data.documentId]);
  const idOf = (documentId: string) => listed().find((entry) => entry[1] === documentId)![0]!;
  const requestClose = (documentId: string, decide = () => Promise.resolve('discard' as const)) =>
    api.owner.closePhoto(idOf(documentId), decide).then(
      (resolved) => ({ resolved }),
      (rejected: unknown) => ({ rejected })
    );
  return {
    api: () => api,
    live: () => api.store.getCurrentState(),
    rasterA,
    registry,
    listed,
    idOf,
    requestClose,
    /** Closes with an explicit discard, and reports how the close ended. */
    close: async (documentId: string) => {
      let ended: unknown;
      await act(async () => {
        ended = await requestClose(documentId);
      });
      return ended;
    },
  };
}
type Env = ReturnType<typeof mount>;

/**
 * File > Open as the header does it: the revision, then the approval, then the import. The conversions run one at a time:
 * the first layer is released, so that the import already owns a temporary raster, and the second is held in flight when
 * the close arrives. The third has not started.
 */
async function holdImport(env: Env) {
  const startedAtRevision = documentImportRevision();
  let asked!: Promise<ReplacementApproval | null>;
  act(() => {
    asked = env.api().unsaved.requestReplacement('open-document');
  });
  fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
  const granted = (await asked)!;
  const approval = { isCurrent: granted.isCurrent, renew: vi.fn(granted.renew) };

  const waiting: Array<() => void> = [];
  const temporaries: Raster[] = [];
  const closeRequests: Promise<unknown>[] = [];
  let hold = true;
  vi.stubGlobal('createImageBitmap', () => {
    const next = raster();
    temporaries.push(next);
    if (!hold) return Promise.resolve(next);
    return new Promise((resolve) => {
      waiting.push(() => resolve(next));
    });
  });
  let opened!: Promise<boolean>;
  act(() => {
    opened = env.api().app.setImageFromUpload(psd('incoming.psd'), { startedAtRevision, approval });
  });
  let finishing: Promise<boolean | undefined> | undefined;
  const finish = () => {
    if (!finishing) {
      finishing = (async () => {
        hold = false;
        let published: boolean | undefined;
        await act(async () => {
          waiting.splice(0).forEach((resolve) => resolve());
          published = await opened;
        });
        expect(pageView().heavyHeld()).toBe(false);
        expect(pageView().hasUnsettledMemory()).toBe(false);
        return published;
      })();
    }
    return finishing;
  };
  const drain = async () => {
    // Disarm before releasing the decoder in case a broken Close queued itself.
    injected.arm = null;
    await Promise.allSettled([finish(), ...closeRequests]);
  };
  try {
    expect(temporaries).toHaveLength(1);
    await act(async () => waiting.shift()!());
    expect(temporaries).toHaveLength(2);
  } catch (error) {
    await drain();
    throw error;
  }

  return { approval, temporaries, closeRequests, finish, drain };
}

const closedTimes = (rasters: readonly Raster[]) => rasters.map((made) => made.close.mock.calls.length);

// A refusal must be before the question or faulted dispatch, not an apparent rollback after side effects.
async function refuseHeldClose(env: Env, documentId: string, pending: Awaited<ReturnType<typeof holdImport>>) {
  const before = env.live();
  const registry = env.registry();
  const revision = documentImportRevision();
  const generation = getAssetRegistry().getDocumentGeneration(documentId);
  const handed = injected.handed.slice();
  const stagedSurfaces = vi.mocked(prepareDocumentSurfaces).mock.calls.length;
  const armed = injected.arm;
  const decision = vi.fn(async () => 'discard' as const);
  const ended = vi.fn();
  expect(pageView().heavyHeld()).toBe(true);
  // Flush work that can settle now, without awaiting a possibly queued Close.
  await act(async () => {
    const request = env.requestClose(documentId, decision);
    pending.closeRequests.push(request);
    void request.then(ended);
  });
  expect(ended, 'Close settles before the held PSD conversion is released').toHaveBeenCalledExactlyOnceWith({
    resolved: { ok: false, reason: 'busy' },
  });
  expect(decision).not.toHaveBeenCalled();
  expect(injected.arm).toBe(armed);
  expect(injected.handed).toEqual(handed);
  expect(prepareDocumentSurfaces).toHaveBeenCalledTimes(stagedSurfaces);
  expect(env.live()).toBe(before);
  expect(env.registry()).toEqual(registry);
  expect(documentImportRevision()).toBe(revision);
  expect(getAssetRegistry().getDocumentGeneration(documentId)).toBe(generation);
  expect(env.rasterA.close).not.toHaveBeenCalled();
  expect(pending.temporaries).toHaveLength(2);
  expect(closedTimes(pending.temporaries)).toEqual([0, 0]);
  expect(pending.approval.isCurrent()).toBe(true);
}

async function expectImportAccepted(env: Env, pending: Awaited<ReturnType<typeof holdImport>>, activeId: string) {
  expect(await pending.finish()).toBe(true);
  expect(pending.approval.renew).not.toHaveBeenCalled();
  expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  expect(env.live()).toMatchObject({ fileName: 'incoming.psd', hasImage: true, hasUnsavedChanges: false });
  expect(env.live().history).toHaveLength(1);
  expect(env.registry().activeId).toBe(activeId);
  expect(env.idOf(env.live().documentId)).toBe(activeId);
  expect(closedTimes(pending.temporaries)).toEqual([0, 0, 0]);
}

const empty = { documentId: 'uninitialized', hasImage: false, hasUnsavedChanges: false, history: [] };
describe('the last Close fault cannot overtake an approved PSD import', () => {
  it('held Close refuses without consuming the fault; fresh last Close accepts then reports the observer fault', async () => {
    const env = mount(1);
    const originalActive = env.idOf(A);
    const pending = await holdImport(env);
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      injected.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode: 'after' };
      await refuseHeldClose(env, A, pending);
      await expectImportAccepted(env, pending, originalActive);
      expect(env.rasterA.close).toHaveBeenCalledTimes(1);

      const entered = env.live().documentId;
      expect(await env.close(entered)).toMatchObject({ resolved: { ok: true, activeId: null } });
      expect(injected.arm).toBeNull();
      expect(reported).toHaveBeenCalledWith(expect.any(String), injected.error);
      expect(env.live()).toMatchObject(empty);
      expect(env.registry()).toMatchObject({ activeId: null, sessions: [] });
      expect(closedTimes(pending.temporaries)).toEqual([1, 1, 1]);

      await act(async () => {
        const approval = (await env.api().unsaved.requestReplacement('open-document'))!;
        const options = { startedAtRevision: documentImportRevision(), approval };
        expect(await env.api().app.setImageFromUpload(psd('later.psd'), options)).toBe(true);
      });
      expect(env.live()).toMatchObject({ fileName: 'later.psd', hasImage: true, hasUnsavedChanges: false });
      expect(env.live().history).toHaveLength(1);
      expect(env.registry().sessions.map((session) => session.data.documentId)).toEqual([env.live().documentId]);
      expect(env.registry().activeId).toBe(env.idOf(env.live().documentId));
      expect(closedTimes(pending.temporaries)).toEqual([1, 1, 1, 0, 0, 0]);
    } finally {
      await pending.drain();
      reported.mockRestore();
    }
  });

  it.each([
    ['the dispatch throws before the store acts', 'before', { rejected: injected.error }],
    ['the store refuses the close', 'refuse', { resolved: { ok: false, reason: 'store-refused' } }],
  ] as const)(
    '%s: held Close refuses; fresh fault leaves the accepted import intact',
    async (_name, mode, expected) => {
      const env = mount(1);
      const originalActive = env.idOf(A);
      const pending = await holdImport(env);
      try {
        injected.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode };
        await refuseHeldClose(env, A, pending);
        await expectImportAccepted(env, pending, originalActive);
        expect(env.rasterA.close).toHaveBeenCalledTimes(1);
        const accepted = env.live();
        const registry = env.registry();
        const revision = documentImportRevision();
        const generation = getAssetRegistry().getDocumentGeneration(accepted.documentId);
        const token = env.api().owner.captureLivePresentationToken();
        expect(await env.close(accepted.documentId)).toEqual(expected);
        expect(injected.arm).toBeNull();
        expect(env.live()).toBe(accepted);
        expect(env.registry()).toEqual(registry);
        expect(env.api().owner.checkLivePresentationToken(token)).toEqual({ ok: true });
        expect(documentImportRevision()).toBe(revision);
        expect(getAssetRegistry().getDocumentGeneration(accepted.documentId)).toBe(generation);
        expect(closedTimes(pending.temporaries)).toEqual([0, 0, 0]);
        expect(await env.close(accepted.documentId)).toMatchObject({ resolved: { ok: true, activeId: null } });
        expect(env.live()).toMatchObject(empty);
        expect(env.registry()).toMatchObject({ activeId: null, sessions: [] });
        expect(closedTimes(pending.temporaries)).toEqual([1, 1, 1]);
      } finally {
        await pending.drain();
      }
    }
  );
});

describe('parked Close cannot overtake an approved PSD import into live B', () => {
  it.each([
    ['the release succeeds', null],
    ['the release throws before the store acts', 'before'],
    ['the store releases A and then throws', 'after'],
  ] as const)('%s: B imports first; fresh parked Close preserves the accepted B', async (_name, mode) => {
    const env = mount(2);
    const parkedA = env.idOf(A);
    const activeId = env.idOf(B);
    const pending = await holdImport(env);
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      if (mode) injected.arm = { type: 'RELEASE_PARKED_DOCUMENT', mode };
      await refuseHeldClose(env, A, pending);
      await expectImportAccepted(env, pending, activeId);
      expect(env.rasterA.close).not.toHaveBeenCalled();
      const revision = documentImportRevision();
      const accepted = env.live();
      const registry = env.registry();
      expect(await env.close(A)).toEqual(
        mode === 'before' ? { rejected: injected.error } : { resolved: { ok: true, closedId: parkedA, activeId } }
      );
      expect(injected.arm).toBeNull();
      if (mode === 'before') {
        expect(env.registry()).toEqual(registry);
        expect(env.rasterA.close).not.toHaveBeenCalled();
        expect(await env.close(A)).toEqual({ resolved: { ok: true, closedId: parkedA, activeId } });
      }
      if (mode === 'after') expect(reported).toHaveBeenCalledWith(expect.any(String), injected.error);
      expect(env.rasterA.close).toHaveBeenCalledTimes(1);
      expect(env.live()).toBe(accepted);
      expect(documentImportRevision()).toBe(revision);
      expect(env.listed()).toEqual([[activeId, accepted.documentId]]);
      expect(closedTimes(pending.temporaries)).toEqual([0, 0, 0]);
    } finally {
      await pending.drain();
      reported.mockRestore();
    }
  });
});
