/**
 * PEWORK-1445 / PEDEC-50: an admitted import owns the editor until physical settlement.
 * REAL StoreProvider, WorkspaceProvider, useApp; controlled native conversion, surface staging,
 * and a dispatch port that can refuse or throw after an accepted close.
 * Competing topology and another import refuse with no revision/native/roster change. After cancellation,
 * success or failure, a fresh command owns exactly its intended photo. The historical close fault modes
 * must still execute at their real dispatch boundary, not during the refused busy entry.
 */
import { useLayoutEffect } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { pageView } from '../open-physical-scope.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';

vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: () => ({ commit: () => {}, cancel: () => {} }),
}));

const wrapper = vi.hoisted(() => ({
  /** What the next dispatch of this type does: 'swallow' ignores it, 'after' acts and then throws. */
  arm: null as null | { type: string; mode: 'swallow' | 'after' },
  error: new Error('injected dispatch fault'),
}));

vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  return {
    ...actual,
    createStoreWorkspace: (host: Parameters<typeof actual.createStoreWorkspace>[0]) =>
      actual.createStoreWorkspace({
        ...host,
        dispatch(action) {
          const armed = wrapper.arm?.type === action.type ? wrapper.arm : null;
          if (armed) wrapper.arm = null;
          if (armed?.mode === 'swallow') return;
          host.dispatch(action);
          if (armed?.mode === 'after') throw wrapper.error;
        },
      }),
  };
});

afterEach(() => {
  setExportMemoryPolicy(null);
  wrapper.arm = null;
  vi.unstubAllGlobals();
});

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

const layer = (source: Layer['source']): Layer => ({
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
  source,
});

const photo = (documentId: string, hasUnsavedChanges: boolean): Payload => ({
  documentId,
  history: [
    {
      id: `open-${documentId}`,
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: {
        layers: { L: layer({ kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true }) },
        size,
        frame,
      },
    },
  ],
  historyIndex: 0,
  updates: {
    hasImage: true,
    hasUnsavedChanges,
    fileName: `${documentId}.png`,
    totalSize: size,
    documentFrame: frame,
    layers: { L: layer({ kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true }) },
    activeLayerId: 'L',
  },
});

/** A decoded PSD whose one raster layer still has to be copied, which is where the import waits. */
const psd = (fileName = 'incoming.psd') => ({
  fileName,
  document: {
    size,
    layers: {
      L: layer({ kind: 'image', bitmap: Object.assign(document.createElement('canvas'), size), size, isBedrock: true }),
    },
    warnings: [] as string[],
  },
});

/** A decoded single image whose raster still has to be copied. */
const single = (fileName = 'single.png') => ({ fileName, image: Object.assign(document.createElement('img'), size) });

/** Photos `a` (edited) and, with two, `b` (live). */
function mount(photos: 1 | 2) {
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, app: useApp(), owner: useEditorWorkspace() };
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
  act(() => api.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo('a', true) }));
  if (photos === 2) {
    act(() => {
      expect(api.owner.addPhoto({ label: 'b.png', payload: photo('b', false) }).ok).toBe(true);
    });
  }
  const discard = () => Promise.resolve('discard' as const);
  const idOf = (documentId: string) =>
    api.owner.workspace.getSnapshot().sessions.find((session) => session.data.documentId === documentId)!.id;
  return {
    api: () => api,
    live: () => api.store.getCurrentState(),
    sessions: () => api.owner.workspace.getSnapshot().sessions.length,
    close: async (documentId: string, decide = discard) => {
      let outcome: unknown;
      await act(async () => {
        outcome = await api.owner.closePhoto(idOf(documentId), decide);
      });
      return outcome;
    },
    closeAside: (documentId: string) => {
      let outcome: unknown;
      act(() => {
        outcome = api.owner.closeActiveWithoutNeighbor(idOf(documentId));
      });
      return outcome;
    },
  };
}
type Env = ReturnType<typeof mount>;

/** Every raster the decode made; `release` lets the held decodes finish, `reject` makes them fail. */
function holdDecode() {
  const waiting: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const made: Array<{ width: number; height: number; close: ReturnType<typeof vi.fn> }> = [];
  let hold = true;
  vi.stubGlobal('createImageBitmap', () => {
    const next = { width: size.width, height: size.height, close: vi.fn() };
    made.push(next);
    if (!hold) return Promise.resolve(next);
    return new Promise((resolve, reject) => {
      waiting.push({ resolve: () => resolve(next), reject });
    });
  });
  return {
    made,
    release: async () => {
      hold = false;
      await act(async () => waiting.splice(0).forEach((entry) => entry.resolve()));
    },
    reject: async (error: Error) => {
      hold = false;
      await act(async () => waiting.splice(0).forEach((entry) => entry.reject(error)));
    },
  };
}

/** Starts an import whose decode is held, and returns what it will settle with. */
function startImport(env: Env, data: ReturnType<typeof psd> | ReturnType<typeof single>, callerIsLive?: () => boolean) {
  let opened!: Promise<boolean>;
  act(() => {
    opened = env.api().app.setImageFromUpload(data as never, { callerIsLive });
  });
  return () => opened;
}

const settle = async (opened: () => Promise<boolean>) => {
  let value: boolean | undefined;
  await act(async () => {
    value = await opened();
  });
  return value;
};

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

function assertUnchanged(
  env: Env,
  state: ReturnType<Env['live']>,
  roster: ReturnType<ReturnType<Env['api']>['owner']['workspace']['getSnapshot']>,
  revision: number
) {
  expect(env.live().documentId).toBe(state.documentId);
  expect(env.live().history).toBe(state.history);
  expect(env.api().owner.workspace.getSnapshot()).toBe(roster);
  expect(documentImportRevision()).toBe(revision);
}

async function heldClose(env: Env, id: string, closeAside = false) {
  const state = env.live();
  const roster = env.api().owner.workspace.getSnapshot();
  const revision = documentImportRevision();
  const decide = vi.fn(async () => 'discard' as const);
  expect(closeAside ? env.closeAside(id) : await env.close(id, decide)).toMatchObject({ ok: false, reason: 'busy' });
  expect(decide).not.toHaveBeenCalled();
  assertUnchanged(env, state, roster, revision);
}

async function releaseImport(decode: ReturnType<typeof holdDecode>, opened: () => Promise<boolean>, expected: boolean) {
  await decode.release();
  expect(await settle(opened)).toBe(expected);
  await settlePage();
}

describe('imports exclude closing the last photo', () => {
  it('refuses another import before native start and leaves the first in custody until it settles', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const first = startImport(env, psd());
    const before = documentImportRevision();
    try {
      expect(decode.made).toHaveLength(1);
      expect(pageView().heavyHeld()).toBe(true);
      const state = env.live();
      const roster = env.api().owner.workspace.getSnapshot();
      const second = startImport(env, single());
      expect(await settle(second)).toBe(false);
      expect(decode.made).toHaveLength(1);
      assertUnchanged(env, state, roster, before);
      await heldClose(env, 'a');
      expect(decode.made[0]!.close).not.toHaveBeenCalled();
    } finally {
      await releaseImport(decode, first, true);
    }
    expect(env.live().fileName).toBe('incoming.psd');
    expect(env.sessions()).toBe(1);
    const accepted = env.live().documentId;
    const beforeClose = documentImportRevision();
    expect(await env.close(accepted)).toMatchObject({ ok: true, activeId: null });
    expect(documentImportRevision()).toBe(beforeClose + 1);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(0);
    expect(decode.made[0]!.close).toHaveBeenCalledTimes(1);
    const beforeFresh = decode.made.length;
    expect(await settle(startImport(env, single()))).toBe(true);
    await settlePage();
    expect(decode.made.length).toBeGreaterThan(beforeFresh);
    expect(env.live().fileName).toBe('single.png');
    expect(env.live().history).toHaveLength(1);
    expect(env.sessions()).toBe(1);
  });

  it('does not execute an armed close fault until cancellation and physical settlement; accepted post-effect close counts once', async () => {
    const env = mount(1);
    const decode = holdDecode();
    let wanted = true;
    const opened = startImport(env, psd(), () => wanted);
    const before = documentImportRevision();
    wrapper.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode: 'after' };
    try {
      expect(decode.made).toHaveLength(1);
      await heldClose(env, 'a');
      expect(wrapper.arm).not.toBeNull();
    } finally {
      wanted = false;
      await releaseImport(decode, opened, false);
    }
    expect(env.live().documentId).toBe('a');
    expect(documentImportRevision()).toBe(before);
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await env.close('a')).toMatchObject({ ok: true, activeId: null });
      expect(wrapper.arm).toBeNull();
      expect(reported).toHaveBeenCalledWith(expect.any(String), wrapper.error);
    } finally {
      reported.mockRestore();
    }
    expect(documentImportRevision()).toBe(before + 1);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(0);
  });

  it('a busy close cannot consume a refusal fault; a fresh store-refused close leaves the accepted import intact', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    wrapper.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode: 'swallow' };
    try {
      expect(decode.made).toHaveLength(1);
      await heldClose(env, 'a');
      expect(wrapper.arm).not.toBeNull();
    } finally {
      await releaseImport(decode, opened, true);
    }
    expect(env.live().fileName).toBe('incoming.psd');
    const state = env.live();
    const roster = env.api().owner.workspace.getSnapshot();
    const revision = documentImportRevision();
    expect(await env.close(state.documentId)).toMatchObject({ ok: false, reason: 'store-refused' });
    expect(wrapper.arm).toBeNull();
    assertUnchanged(env, state, roster, revision);
    expect(await env.close(state.documentId)).toMatchObject({ ok: true });
  });

  it('opens an import asked for after an accepted last-photo close', async () => {
    const env = mount(1);
    expect(await env.close('a')).toMatchObject({ ok: true });
    const decode = holdDecode();
    await decode.release();
    await act(async () => {
      expect(await env.api().app.setImageFromUpload(psd('later.psd'))).toBe(true);
    });
    expect(env.live().fileName).toBe('later.psd');
    expect(env.sessions()).toBe(1);
    await settlePage();
  });

  it('reports the exact decode failure, preserves the photo while busy, and admits a fresh close after settlement', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    const failure = new Error('decode failed');
    const settled = opened().then(
      () => 'resolved',
      (error: unknown) => error
    );
    try {
      expect(decode.made).toHaveLength(1);
      await heldClose(env, 'a');
    } finally {
      await decode.reject(failure);
      expect(await settled).toBe(failure);
      await settlePage();
    }
    expect(env.live().documentId).toBe('a');
    expect(env.sessions()).toBe(1);
    expect(await env.close('a')).toMatchObject({ ok: true, activeId: null });
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(0);
  });
});

describe('imports exclude independent multi-photo topology', () => {
  it('the active photo with a neighbour: refusal preserves both until a cancelled import drains; the fresh close restores dirty A', async () => {
    const env = mount(2);
    const decode = holdDecode();
    let wanted = true;
    const opened = startImport(env, psd(), () => wanted);
    const before = documentImportRevision();
    try {
      expect(decode.made).toHaveLength(1);
      await heldClose(env, 'b');
    } finally {
      wanted = false;
      await releaseImport(decode, opened, false);
    }
    expect(env.live().documentId).toBe('b');
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
    expect(await env.close('b')).toMatchObject({ ok: true });
    expect(documentImportRevision()).toBe(before + 1);
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
    expect(env.sessions()).toBe(1);
  });

  it('a parked photo close is refused during import, then closes without changing the new live photo or import revision', async () => {
    const env = mount(2);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    try {
      expect(decode.made).toHaveLength(1);
      await heldClose(env, 'a');
    } finally {
      await releaseImport(decode, opened, true);
    }
    expect(env.live().fileName).toBe('incoming.psd');
    const live = env.live();
    const revision = documentImportRevision();
    expect(await env.close('a')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe(live.documentId);
    expect(env.live().history).toBe(live.history);
    expect(documentImportRevision()).toBe(revision);
    expect(env.sessions()).toBe(1);
  });

  it('pressure close into the shell refuses during a held import; after cancellation it parks A and the shell refuses another upload', async () => {
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(1_000_000_000),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
    const env = mount(2);
    const decode = holdDecode();
    let wanted = true;
    const opened = startImport(env, psd(), () => wanted);
    const before = documentImportRevision();
    try {
      expect(decode.made).toHaveLength(1);
      await heldClose(env, 'b', true);
    } finally {
      wanted = false;
      await releaseImport(decode, opened, false);
    }
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
    expect(env.closeAside('b')).toMatchObject({ ok: true });
    expect(documentImportRevision()).toBe(before + 1);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(1);
    const allocated = decode.made.length;
    expect(await settle(startImport(env, psd('refused.psd')))).toBe(false);
    expect(decode.made).toHaveLength(allocated);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(1);
  });
});
