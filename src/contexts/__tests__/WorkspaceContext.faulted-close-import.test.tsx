/**
 * PEWORK-1539: a photo is closed while an approved PSD import is still decoding, and the store's part in the close faults.
 *
 * REAL: StoreProvider, WorkspaceProvider, UnsavedChangesProvider (the question and its approval), useApp and the asset
 * registry. REPLACED: the raster decode, which the test releases, canvas surface staging, which is counted, and a dispatch
 * wrapper that can refuse a close or throw before or after the store takes it.
 *
 * WorkspaceContext.import-overtake.matrix.test.tsx counts the overtakes of the close exits. This file pins what the user is
 * left with when the import also holds an approval. That matters: an emptied workspace has nothing to lose, so the approval
 * renews itself without a question, and only the overtake keeps the late PSD from opening.
 *
 * Fails if: after a last close that the store took and then threw on, the late import replaces, stages or records anything,
 * asks again, leaves a temporary raster open or closes one twice, or the close error or the next import is lost; if a last
 * close the store did not take releases A or drops the import; or if closing a parked A drops an import into the live B.
 */
import { useLayoutEffect } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { prepareDocumentSurfaces } from '../../util/document-surfaces.ts';
import { getAssetRegistry } from '../asset-registry.ts';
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
  return {
    api: () => api,
    live: () => api.store.getCurrentState(),
    rasterA,
    registry,
    listed,
    idOf,
    /** Closes with an explicit discard, and reports how the close ended. */
    close: async (documentId: string) => {
      let ended: unknown;
      await act(async () => {
        ended = await api.owner
          .closePhoto(idOf(documentId), () => Promise.resolve('discard'))
          .then(
            (resolved) => ({ resolved }),
            (rejected: unknown) => ({ rejected })
          );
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
  expect(temporaries).toHaveLength(1);
  await act(async () => waiting.shift()!());
  expect(temporaries).toHaveLength(2);

  return {
    approval,
    temporaries,
    finish: async () => {
      hold = false;
      let published: boolean | undefined;
      await act(async () => {
        waiting.splice(0).forEach((resolve) => resolve());
        published = await opened;
      });
      return published;
    },
  };
}

const closedTimes = (rasters: readonly Raster[]) => rasters.map((made) => made.close.mock.calls.length);

describe('the last close reaches the store and then throws while an approved PSD import is decoding', () => {
  it('leaves an empty workspace that the late import cannot touch, and the next import opens', async () => {
    const env = mount(1);
    const pending = await holdImport(env);
    injected.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode: 'after' };

    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});

    const ended = await env.close(A);

    expect(ended).toMatchObject({ resolved: { ok: true, activeId: null } });
    expect(reported).toHaveBeenCalledWith(expect.any(String), injected.error);
    reported.mockRestore();
    const empty = { documentId: 'uninitialized', hasImage: false, hasUnsavedChanges: false, history: [] };
    const closed = env.live();
    expect(closed).toMatchObject(empty);
    expect(env.registry()).toMatchObject({ activeId: null, sessions: [] });
    expect(env.rasterA.close).toHaveBeenCalledTimes(1);
    injected.handed.length = 0;
    vi.mocked(prepareDocumentSurfaces).mockClear();

    expect(await pending.finish()).toBe(false);

    expect(injected.handed).not.toContain('REPLACE_DOCUMENT');
    expect(prepareDocumentSurfaces).not.toHaveBeenCalled();
    expect(pending.approval.renew).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(env.live()).toMatchObject({ ...empty, documentRevision: closed.documentRevision });
    expect(env.registry()).toMatchObject({ activeId: null, sessions: [] });
    // Overtaken by the close: the conversion in flight was awaited and closed, and the third layer never started.
    expect(closedTimes(pending.temporaries)).toEqual([1, 1]);

    await act(async () => {
      const approval = (await env.api().unsaved.requestReplacement('open-document'))!;
      const options = { startedAtRevision: documentImportRevision(), approval };
      expect(await env.api().app.setImageFromUpload(psd('later.psd'), options)).toBe(true);
    });

    expect(env.live()).toMatchObject({ fileName: 'later.psd', hasImage: true, hasUnsavedChanges: false });
    expect(env.live().history).toHaveLength(1);
    expect(env.registry().sessions.map((session) => session.data.documentId)).toEqual([env.live().documentId]);
    expect(env.registry().activeId).toBe(env.idOf(env.live().documentId));
    // The new document holds its three rasters; the abandoned ones are not closed again.
    expect(closedTimes(pending.temporaries)).toEqual([1, 1, 0, 0, 0]);
  });
});

describe('the store does not take the last close while an approved PSD import is decoding', () => {
  it.each([
    ['the dispatch throws before the store acts', 'before', { rejected: injected.error }],
    ['the store refuses the close', 'refuse', { resolved: { ok: false, reason: 'store-refused' } }],
  ] as const)('%s: A, its approval and the import all stay good', async (_name, mode, expected) => {
    const env = mount(1);
    const pending = await holdImport(env);
    const revision = documentImportRevision();
    const generation = getAssetRegistry().getDocumentGeneration(A);
    const token = env.api().owner.captureLivePresentationToken();
    const before = env.live();
    const sessions = env.listed();
    const { activeId, activationEpoch } = env.registry();
    injected.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode };

    expect(await env.close(A)).toEqual(expected);

    expect(env.registry()).toMatchObject({ activeId, activationEpoch });
    expect(env.listed()).toEqual(sessions);
    expect(env.live()).toMatchObject({
      documentId: A,
      documentRevision: before.documentRevision,
      historyIndex: before.historyIndex,
      hasImage: true,
      hasUnsavedChanges: true,
    });
    expect(env.live().history).toBe(before.history);
    expect(env.live().layers).toBe(before.layers);
    expect(env.api().owner.checkLivePresentationToken(token)).toEqual({ ok: true });
    expect(documentImportRevision()).toBe(revision);
    expect(getAssetRegistry().getDocumentGeneration(A)).toBe(generation);
    expect(env.rasterA.close).not.toHaveBeenCalled();
    expect(closedTimes(pending.temporaries)).toEqual([0, 0]);
    expect(pending.approval.isCurrent()).toBe(true);

    expect(await pending.finish()).toBe(true);

    expect(pending.approval.renew).not.toHaveBeenCalled();
    expect(env.live().fileName).toBe('incoming.psd');
    // The import replaces A inside A's session, and only that replacement releases A.
    expect(env.listed()).toEqual([[activeId, env.live().documentId]]);
    expect(env.rasterA.close).toHaveBeenCalledTimes(1);
    expect(closedTimes(pending.temporaries)).toEqual([0, 0, 0]);
  });
});

describe('closing a parked A while an approved PSD import into the live B is decoding', () => {
  it.each([
    ['the release succeeds', null],
    ['the release throws before the store acts', 'before'],
    ['the store releases A and then throws', 'after'],
  ] as const)('%s: the import still opens in B', async (_name, mode) => {
    const env = mount(2);
    const pending = await holdImport(env);
    const revision = documentImportRevision();
    const parkedA = env.idOf(A);
    const { activeId } = env.registry();
    if (mode) injected.arm = { type: 'RELEASE_PARKED_DOCUMENT', mode };

    expect(await env.close(A)).toEqual(
      mode === 'before' ? { rejected: injected.error } : { resolved: { ok: true, closedId: parkedA, activeId } }
    );

    expect(injected.arm).toBeNull();
    expect(documentImportRevision()).toBe(revision);
    expect(env.live().documentId).toBe(B);
    expect(pending.approval.isCurrent()).toBe(true);
    expect(closedTimes(pending.temporaries)).toEqual([0, 0]);

    expect(await pending.finish()).toBe(true);

    expect(pending.approval.renew).not.toHaveBeenCalled();
    expect(env.live().fileName).toBe('incoming.psd');
    expect(env.registry().activeId).toBe(activeId);
    expect(env.idOf(env.live().documentId)).toBe(activeId);
    expect(closedTimes(pending.temporaries)).toEqual([0, 0, 0]);
  });
});
