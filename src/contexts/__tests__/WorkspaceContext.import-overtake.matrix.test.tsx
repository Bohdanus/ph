/**
 * PEWORK-1445: which workspace operations overtake an import that is still decoding, and which leave it alone.
 *
 * REAL: StoreProvider, WorkspaceProvider and useApp. REPLACED: the raster decode, which the test releases, canvas surface staging,
 * and a dispatch wrapper that can make the store refuse a close or throw after it took one.
 *
 * Fails if: the last photo's close, on any of its exits (normal, a store fault after it took effect), lets a late decode publish
 * into the empty workspace; if a refused close, or the close of a parked photo, overtakes an import (the import must still open);
 * if an overtaken import leaves its decoded rasters open; if the counter moves more than once for one operation; or if an import
 * asked for after the operation does not open.
 */
import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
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

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  const { useCallback } = await import('react');
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const wrapped = useCallback(
        (action: Parameters<typeof dispatch>[0]) => {
          const armed = wrapper.arm?.type === action.type ? wrapper.arm : null;
          if (armed) wrapper.arm = null;
          if (armed?.mode === 'swallow') return;
          dispatch(action);
          if (armed?.mode === 'after') throw wrapper.error;
        },
        [dispatch]
      );
      return [store, wrapped] as const;
    },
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
    layers: { L: layer({ kind: 'image', bitmap: document.createElement('canvas'), size, isBedrock: true }) },
    warnings: [] as string[],
  },
});

/** A decoded single image whose raster still has to be copied. */
const single = (fileName = 'single.png') => ({ fileName, image: document.createElement('img') });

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
    close: async (documentId: string) => {
      let outcome: unknown;
      await act(async () => {
        outcome = await api.owner.closePhoto(idOf(documentId), discard);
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
function startImport(env: Env, data: ReturnType<typeof psd> | ReturnType<typeof single>) {
  let opened!: Promise<boolean>;
  act(() => {
    opened = env.api().app.setImageFromUpload(data as never);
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

describe('the last photo closes while an import is decoding', () => {
  it('drops a PSD import and a single-image import, frees both rasters, and moves the counter once', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const first = startImport(env, psd());
    const second = startImport(env, single());
    const before = documentImportRevision();
    expect(await env.close('a')).toMatchObject({ ok: true, activeId: null });
    expect(documentImportRevision()).toBe(before + 1);
    await decode.release();
    expect(await settle(first)).toBe(false);
    expect(await settle(second)).toBe(false);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(0);
    expect(decode.made.length).toBeGreaterThan(0);
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
  });

  it('still drops it when the store took the close and then threw', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    const before = documentImportRevision();
    wrapper.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode: 'after' };
    const only = env.api().owner.workspace.getSnapshot().sessions[0]!.id;
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      await expect(env.api().owner.closePhoto(only, () => Promise.resolve('discard'))).resolves.toMatchObject({
        ok: true,
        activeId: null,
      });
    });
    expect(reported).toHaveBeenCalledWith(expect.any(String), wrapper.error);
    reported.mockRestore();
    expect(documentImportRevision()).toBe(before + 1);
    await decode.release();
    expect(await settle(opened)).toBe(false);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(0);
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
  });

  it('does not drop it when the store refuses the close: the photo is still open, so the import still opens', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    const before = documentImportRevision();
    wrapper.arm = { type: 'CLOSE_LIVE_DOCUMENT', mode: 'swallow' };
    expect(await env.close('a')).toMatchObject({ ok: false, reason: 'store-refused' });
    expect(documentImportRevision()).toBe(before);
    await decode.release();
    expect(await settle(opened)).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
  });

  it('opens an import asked for after the close, also after the workspace was opened again', async () => {
    const env = mount(1);
    expect(await env.close('a')).toMatchObject({ ok: true });
    const decode = holdDecode();
    await decode.release();
    await act(async () => {
      expect(await env.api().app.setImageFromUpload(psd('later.psd'))).toBe(true);
    });
    expect(env.live().fileName).toBe('later.psd');
    expect(env.sessions()).toBe(1);
  });

  it('reports a decode that fails after the close instead of dropping it silently, and publishes nothing', async () => {
    const env = mount(1);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    expect(await env.close('a')).toMatchObject({ ok: true });
    const failure = new Error('decode failed');
    const settled = opened().then(
      () => 'resolved',
      (error: unknown) => error
    );
    await decode.reject(failure);
    expect(await settled).toBe(failure);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(0);
  });
});

describe('closes that leave the photo they were asked on in place of another', () => {
  it('the active photo with a neighbour: the switch to the neighbour overtakes it, once', async () => {
    const env = mount(2);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    const before = documentImportRevision();
    expect(await env.close('b')).toMatchObject({ ok: true });
    expect(documentImportRevision()).toBe(before + 1);
    await decode.release();
    expect(await settle(opened)).toBe(false);
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
  });

  it('a parked photo: nothing moves on screen, so the import is not overtaken and opens', async () => {
    const env = mount(2);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    const before = documentImportRevision();
    expect(await env.close('a')).toMatchObject({ ok: true });
    expect(documentImportRevision()).toBe(before);
    await decode.release();
    expect(await settle(opened)).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
  });

  it('closing the active photo without a neighbour parks the others: the import may not publish into the shell', async () => {
    // Leaving a photo without a neighbour needs the memory ledger, because it is the way back that is admitted.
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(1_000_000_000),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
    const env = mount(2);
    const decode = holdDecode();
    const opened = startImport(env, psd());
    const before = documentImportRevision();
    expect(env.closeAside('b')).toMatchObject({ ok: true });
    expect(documentImportRevision()).toBe(before + 1);
    await decode.release();
    expect(await settle(opened)).toBe(false);
    expect(env.live().hasImage).toBe(false);
    expect(env.sessions()).toBe(1);
    for (const raster of decode.made) expect(raster.close).toHaveBeenCalledTimes(1);
  });
});
