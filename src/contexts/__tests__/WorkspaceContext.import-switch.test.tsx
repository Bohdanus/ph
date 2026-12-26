/**
 * PEWORK-1445: an import that is still decoding when the user switches photos must not publish onto the photo switched to.
 *
 * REAL: StoreProvider, WorkspaceProvider and useApp. REPLACED: the raster decode, which the test releases, and canvas surface staging.
 */
import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useApp } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

// The app's canvas registration is not part of this test.
vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: () => ({ commit: () => {}, cancel: () => {} }),
}));

afterEach(() => vi.unstubAllGlobals());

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
const incoming = () => ({
  fileName: 'incoming.psd',
  document: {
    size,
    layers: { L: layer({ kind: 'image', bitmap: document.createElement('canvas'), size, isBedrock: true }) },
    warnings: [] as string[],
  },
});

function mount() {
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
  act(() => {
    expect(api.owner.addPhoto({ label: 'b.png', payload: photo('b', false) }).ok).toBe(true);
  });
  return {
    api: () => api,
    live: () => api.store.getCurrentState(),
    idOf: (documentId: string) =>
      api.owner.workspace.getSnapshot().sessions.find((session) => session.data.documentId === documentId)!.id,
  };
}

function holdDecode() {
  const waiting: Array<() => void> = [];
  const raster = () => ({ width: size.width, height: size.height, close: vi.fn() });
  const made: ReturnType<typeof raster>[] = [];
  let hold = true;
  vi.stubGlobal('createImageBitmap', () => {
    const next = raster();
    made.push(next);
    if (!hold) return Promise.resolve(next);
    return new Promise((resolve) => {
      waiting.push(() => resolve(next));
    });
  });
  return {
    made,
    release() {
      hold = false;
      waiting.splice(0).forEach((resolve) => resolve());
    },
  };
}

describe('an import that is decoding while the user switches photos', () => {
  it('opens nothing over the photo switched to, and frees what it decoded', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(incoming());
    });
    await act(async () => void (await env.api().owner.workspace.switchTo(env.idOf('a'))));
    const before = env.live();

    await act(async () => {
      decode.release();
      expect(await opened).toBe(false);
    });

    expect(env.live().documentId).toBe('a');
    expect(env.live().layers).toBe(before.layers);
    expect(env.live().hasUnsavedChanges).toBe(true);
    expect(decode.made).toHaveLength(1);
    expect(decode.made[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('still opens an import started after the switch', async () => {
    const env = mount();
    await act(async () => void (await env.api().owner.workspace.switchTo(env.idOf('a'))));
    holdDecode().release();

    await act(async () => {
      expect(await env.api().app.setImageFromUpload(incoming())).toBe(true);
    });

    expect(env.live().fileName).toBe('incoming.psd');
  });
});

// PEWORK-1445 (PEMSG-6188): the last close leaves no photo and no shell, so only the close itself can overtake.
describe('an import that is decoding while the last photo is closed', () => {
  const discard = () => Promise.resolve('discard' as const);
  const closeB = async (env: ReturnType<typeof mount>) => {
    await act(async () => expect(await env.api().owner.closePhoto(env.idOf('a'), discard)).toMatchObject({ ok: true }));
    await act(async () => expect(await env.api().owner.closePhoto(env.idOf('b'), discard)).toMatchObject({ ok: true }));
    expect(env.api().owner.workspace.getSnapshot().sessions).toEqual([]);
  };

  it('publishes nothing into the empty workspace, and frees what it decoded', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(incoming());
    });
    await closeB(env);
    const closed = env.live().documentId;

    await act(async () => {
      decode.release();
      expect(await opened).toBe(false);
    });

    expect(env.live().documentId).toBe(closed);
    expect(env.live().hasImage).toBe(false);
    expect(decode.made).toHaveLength(1);
    expect(decode.made[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('still opens an import started after the last close', async () => {
    const env = mount();
    await closeB(env);
    holdDecode().release();

    await act(async () => {
      expect(await env.api().app.setImageFromUpload(incoming())).toBe(true);
    });

    expect(env.live().fileName).toBe('incoming.psd');
  });
});
