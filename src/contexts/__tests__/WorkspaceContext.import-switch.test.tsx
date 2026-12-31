/**
 * PEWORK-1445 / PEDEC-50: an admitted import retains its photo until settlement; a refused Switch or Close cannot overtake it.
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

function photo(documentId: string, hasUnsavedChanges: boolean): Payload {
  const color = documentId === 'a' ? '#224466' : '#aa5522';
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        layerId: 'L',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: {
          layers: { L: layer({ kind: 'blank', color, opacity: 1, size, isBedrock: true }) },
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
      layers: { L: layer({ kind: 'blank', color, opacity: 1, size, isBedrock: true }) },
      activeLayerId: 'L',
    },
  };
}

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
  const source = document.createElement('canvas');
  const incoming = {
    fileName: 'incoming.psd',
    document: {
      size,
      layers: { L: layer({ kind: 'image', bitmap: source, size, isBedrock: true }) },
      warnings: [] as string[],
    },
  };
  const waiting: Array<() => void> = [];
  const commands: Promise<unknown>[] = [];
  const raster = () => ({ width: size.width, height: size.height, close: vi.fn() });
  const made: ReturnType<typeof raster>[] = [];
  let hold = true;
  vi.stubGlobal('createImageBitmap', (input: ImageBitmapSource) => {
    const next = raster();
    if (input !== source) return Promise.resolve(next);
    made.push(next);
    if (!hold) return Promise.resolve(next);
    return new Promise((resolve) => {
      waiting.push(() => resolve(next));
    });
  });
  function release() {
    hold = false;
    waiting.splice(0).forEach((resolve) => resolve());
  }
  return {
    incoming,
    made,
    release,
    async expectBusy(label: string, command: () => Promise<unknown>) {
      await act(async () => {
        const outcome = command();
        commands.push(outcome);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} did not refuse while the PSD decode was held`)), 500);
        });
        try {
          expect(await Promise.race([outcome, deadline]), label).toMatchObject({ ok: false, reason: 'busy' });
        } finally {
          clearTimeout(timer);
        }
      });
    },
    async settle(opened: Promise<boolean>) {
      await act(async () => {
        release();
        // A wrongly queued command may complete only after the decode is freed.
        await Promise.allSettled([opened, ...commands]);
      });
    },
  };
}

function captureLayerContents(layers: Record<string, Layer>) {
  return Object.values(layers).map(({ id, name, opacity, visible, order, pos, source }) => ({
    id,
    name,
    opacity,
    visible,
    order,
    pos,
    source: source?.kind === 'blank' ? source : source?.kind,
  }));
}

function expectHeldImportPreserves(env: ReturnType<typeof mount>) {
  const original = env.live();
  const readContents = () => {
    const state = env.live();
    return structuredClone({
      documentId: state.documentId,
      fileName: state.fileName,
      dirty: state.hasUnsavedChanges,
      frame: state.documentFrame,
      activeLayerId: state.activeLayerId,
      documentRevision: state.documentRevision,
      branchRevision: state.branchRevision,
      cursor: state.historyIndex,
      layers: captureLayerContents(state.layers),
      history: state.history.map(({ id, actionName, layerId, documentSource }) => ({
        id,
        actionName,
        layerId,
        sourceLayers: documentSource && captureLayerContents(documentSource.layers),
      })),
      workspace: env.api().owner.workspace.getSnapshot(),
    });
  };
  const before = readContents();
  return (label: string) => {
    expect(readContents(), label).toEqual(before);
    expect(env.live().layers, label).toBe(original.layers);
    expect(env.live().history, label).toBe(original.history);
  };
}

describe('an import that is decoding while the user switches photos', () => {
  it('refuses Switch while import owns B, then accepts a fresh Switch to the intact dirty A', async () => {
    const env = mount();
    const aId = env.idOf('a');
    const bId = env.idOf('b');
    const closeQuestion = vi.fn(async () => 'discard' as const);
    const assertPreserved = expectHeldImportPreserves(env);
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(decode.incoming);
    });
    try {
      expect(decode.made).toHaveLength(1);
      await decode.expectBusy('Switch to parked A', () => env.api().owner.workspace.switchTo(aId));
      assertPreserved('after refused Switch to A');
      await decode.expectBusy('Close parked A', () => env.api().owner.closePhoto(aId, closeQuestion));
      assertPreserved('after refused Close of parked A');
      await decode.expectBusy('Close active B', () => env.api().owner.closePhoto(bId, closeQuestion));
      assertPreserved('after refused Close of active B');
      expect(closeQuestion).not.toHaveBeenCalled();
      expect(decode.made).toHaveLength(1);
      expect(decode.made[0]!.close).not.toHaveBeenCalled();
    } finally {
      await decode.settle(opened);
    }
    expect(await opened).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
    expect(env.live().documentId).not.toBe('a');
    expect(env.live().documentId).not.toBe('b');
    const openedWorkspace = env.api().owner.workspace.getSnapshot();
    expect(openedWorkspace.sessions.map((session) => session.data.documentId)).toEqual(['a', env.live().documentId]);
    expect(openedWorkspace.sessions.find((session) => session.id === openedWorkspace.activeId)?.data.documentId).toBe(
      env.live().documentId
    );
    expect(decode.made).toHaveLength(1);
    expect(env.live().layers.L?.bitmap).toBe(decode.made[0]);
    expect(decode.made[0]!.close).not.toHaveBeenCalled();
    await act(async () => expect(await env.api().owner.workspace.switchTo(aId)).toMatchObject({ ok: true }));
    expect(env.live().documentId).toBe('a');
    expect(env.live().fileName).toBe('a.png');
    expect(env.live().hasUnsavedChanges).toBe(true);
    expect(env.live().history).toEqual(photo('a', true).history);
    expect(env.live().layers.L?.source).toEqual(photo('a', true).updates.layers?.L?.source);
    expect(env.live().documentFrame).toEqual(frame);
    // Fresh semantic closes are admitted only after the accepted import and Switch have both settled.
    const replacementId = openedWorkspace.activeId!;
    await act(async () => expect(await env.api().owner.closePhoto(aId, closeQuestion)).toMatchObject({ ok: true }));
    await act(async () =>
      expect(await env.api().owner.closePhoto(replacementId, closeQuestion)).toMatchObject({ ok: true })
    );
    expect(env.api().owner.workspace.getSnapshot().sessions).toEqual([]);
    expect(env.live().hasImage).toBe(false);
    expect(decode.made[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('still opens an import started after the switch', async () => {
    const env = mount();
    await act(async () => expect(await env.api().owner.workspace.switchTo(env.idOf('a'))).toMatchObject({ ok: true }));
    const decode = holdDecode();
    decode.release();

    await act(async () => {
      expect(await env.api().app.setImageFromUpload(decode.incoming)).toBe(true);
    });

    expect(env.live().fileName).toBe('incoming.psd');
  });
});

// The last photo may close only after an admitted import has actually settled.
describe('an import that is decoding while the last photo is closed', () => {
  const discard = () => Promise.resolve('discard' as const);
  const closeB = async (env: ReturnType<typeof mount>) => {
    await act(async () => expect(await env.api().owner.closePhoto(env.idOf('a'), discard)).toMatchObject({ ok: true }));
    await act(async () => expect(await env.api().owner.closePhoto(env.idOf('b'), discard)).toMatchObject({ ok: true }));
    expect(env.api().owner.workspace.getSnapshot().sessions).toEqual([]);
  };

  it('refuses the last Close until a caller-cancelled import physically settles, then admits a fresh Close', async () => {
    const env = mount();
    await act(async () => expect(await env.api().owner.closePhoto(env.idOf('a'), discard)).toMatchObject({ ok: true }));
    const bId = env.idOf('b');
    const assertPreserved = expectHeldImportPreserves(env);
    const closeQuestion = vi.fn(discard);
    const decode = holdDecode();
    let wanted = true;
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(decode.incoming, { callerIsLive: () => wanted });
    });
    try {
      expect(decode.made).toHaveLength(1);
      await decode.expectBusy('Close during decode', () => env.api().owner.closePhoto(bId, closeQuestion));
      assertPreserved('after refused Close during decode');
      wanted = false;
      assertPreserved('after caller cancellation');
      await decode.expectBusy('Close after caller cancellation', () => env.api().owner.closePhoto(bId, closeQuestion));
      assertPreserved('after refused Close following cancellation');
      expect(closeQuestion).not.toHaveBeenCalled();
      expect(decode.made).toHaveLength(1);
      expect(decode.made[0]!.close).not.toHaveBeenCalled();
    } finally {
      await decode.settle(opened);
    }
    expect(await opened).toBe(false);
    assertPreserved('after late cancelled decode settles');
    expect(decode.made).toHaveLength(1);
    expect(decode.made[0]!.close).toHaveBeenCalledTimes(1);
    await act(async () => expect(await env.api().owner.closePhoto(bId, closeQuestion)).toMatchObject({ ok: true }));
    expect(env.api().owner.workspace.getSnapshot().sessions).toEqual([]);
    expect(env.live().hasImage).toBe(false);
  });

  it('still opens an import started after the last close', async () => {
    const env = mount();
    await closeB(env);
    const decode = holdDecode();
    decode.release();

    await act(async () => {
      expect(await env.api().app.setImageFromUpload(decode.incoming)).toBe(true);
    });

    expect(env.live().fileName).toBe('incoming.psd');
  });
});
