/**
 * PEWORK-1500: a close whose store acted and then threw has happened, so it resolves, reports the store error and leaves
 * the view as a completed close does.
 *
 * REAL: StoreProvider, WorkspaceProvider and the memory ledger. A dispatch wrapper calls the real dispatch and then throws, which is
 * the shape of a disposal fault in the store (it throws after the new state is in place).
 *
 * 1. Closing the only photo, when CLOSE_LIVE_DOCUMENT took effect and then threw.
 * 2. Closing the active photo without a neighbour, when PARK_LIVE_DOCUMENT took effect and then threw (PEWORK-1535).
 *
 * Fails if: either close is rejected or reports nothing, the closed photo's ruler line or sampler marker stays, or the
 * registry names a photo the store does not show.
 */
import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { addColorSampler, captureColorSamplers, resetColorSamplersForTest } from '../../tools/color-sampler-store.ts';
import {
  captureRulerMeasurement,
  resetRulerMeasurementForTest,
  setRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';

vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: () => ({ commit: () => {}, cancel: () => {} }),
}));

const wrapper = vi.hoisted(() => ({
  /** The next dispatch of this type acts and then throws. */
  after: null as string | null,
  refuse: null as string | null,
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
          if (wrapper.refuse === action.type) {
            wrapper.refuse = null;
            return;
          }
          const throwAfter = wrapper.after === action.type;
          if (throwAfter) wrapper.after = null;
          host.dispatch(action);
          if (throwAfter) throw wrapper.error;
        },
      }),
  };
});

afterEach(() => {
  wrapper.after = null;
  wrapper.refuse = null;
  setExportMemoryPolicy(null);
  resetColorSamplersForTest();
  resetRulerMeasurementForTest();
  vi.restoreAllMocks();
});

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

const layer = (): Layer => ({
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
});

const photo = (documentId: string, hasUnsavedChanges: boolean): Payload => ({
  documentId,
  history: [
    {
      id: `open-${documentId}`,
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: { layers: { L: layer() }, size, frame },
    },
  ],
  historyIndex: 0,
  updates: {
    hasImage: true,
    hasUnsavedChanges,
    fileName: `${documentId}.png`,
    totalSize: size,
    documentFrame: frame,
    layers: { L: layer() },
    activeLayerId: 'L',
  },
});

function mount(photos: 1 | 2) {
  setExportMemoryPolicy({
    ledger: new WorkspaceMemoryLedger(1_000_000_000),
    canvasCopies: 1,
    encoderCopies: 0,
    qualified: true,
  });
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, owner: useEditorWorkspace() };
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
  // The photo on screen has a ruler line and a sampler marker of its own.
  act(() => {
    setRulerMeasurement({ start: { x: 0, y: 0 }, end: { x: 5, y: 5 } });
    addColorSampler({ x: 1, y: 1 }, '#ff0000');
  });
  return {
    api: () => api,
    live: () => api.store.getCurrentState(),
    registry: () => api.owner.workspace.getSnapshot(),
    idOf: (documentId: string) =>
      api.owner.workspace.getSnapshot().sessions.find((session) => session.data.documentId === documentId)!.id,
  };
}

describe('closing the only photo when the store took the close and then threw', () => {
  async function closeOnly() {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = mount(1);
    wrapper.after = 'CLOSE_LIVE_DOCUMENT';
    let outcome: unknown;
    let thrown: unknown;
    await act(async () => {
      try {
        outcome = await env.api().owner.closePhoto(env.idOf('a'), () => Promise.resolve('discard'));
      } catch (error) {
        thrown = error;
      }
    });
    return { env, outcome, thrown, reported };
  }

  it('the photo is closed whatever else happens', async () => {
    const { env } = await closeOnly();
    expect(env.registry()).toMatchObject({ activeId: null, sessions: [] });
    expect(env.live().hasImage).toBe(false);
  });

  it('does not reject a close that completed, and reports the store error instead', async () => {
    const { outcome, thrown, reported } = await closeOnly();
    expect(thrown).toBeUndefined();
    expect(outcome).toMatchObject({ ok: true, activeId: null });
    expect(reported).toHaveBeenCalledWith(expect.any(String), wrapper.error);
  });

  it('still clears the ruler line and the sampler marker of the photo that closed', async () => {
    await closeOnly();
    expect(captureRulerMeasurement().measurement).toBeNull();
    expect(captureColorSamplers().samplers).toEqual([]);
  });
});

describe('closing the active photo without a neighbour when the store parked it and then threw', () => {
  async function closeAside() {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = mount(2);
    wrapper.after = 'PARK_LIVE_DOCUMENT';
    const closedId = env.idOf('b');
    let thrown: unknown;
    let outcome: unknown;
    act(() => {
      try {
        outcome = env.api().owner.closeActiveWithoutNeighbor(closedId);
      } catch (error) {
        thrown = error;
      }
    });
    return { env, thrown, outcome, reported, closedId };
  }

  it('the close completes: the store shows nothing live, and the error is reported rather than thrown', async () => {
    const { env, thrown, outcome, reported, closedId } = await closeAside();
    expect(thrown).toBeUndefined();
    expect(outcome).toEqual({ ok: true, closedId });
    expect(env.live().hasImage).toBe(false);
    expect(reported).toHaveBeenCalledWith(expect.any(String), wrapper.error);
    // The closed photo is gone and the other one is still open.
    expect(env.registry().sessions.map((session) => session.data.documentId)).toEqual(['a']);
  });

  it('the registry follows the store: no photo is active while none is live', async () => {
    const { env } = await closeAside();
    expect(env.registry().activeId).toBeNull();
  });
});

describe('parked Close proves lower Store acceptance rather than dispatch return', () => {
  it('does not resurrect the retired parked photo when the accepted action later throws', async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = mount(2);
    const id = env.idOf('a');
    const before = env.live();
    wrapper.after = 'RELEASE_PARKED_DOCUMENT';
    await act(async () => {
      expect(await env.api().owner.closePhoto(id, async () => 'discard')).toMatchObject({ ok: true, closedId: id });
    });
    expect(env.live()).toBe(before);
    expect(env.registry().sessions.map(({ data }) => data.documentId)).toEqual(['b']);
    expect(reported).toHaveBeenCalledWith(expect.any(String), wrapper.error);
    await act(async () => {
      expect(await env.api().owner.workspace.switchTo(id)).toMatchObject({ ok: false });
    });
  });
  it('preserves accepted parked state when the dispatch returns without Store acceptance', async () => {
    const env = mount(2);
    const id = env.idOf('a');
    const before = env.registry();
    wrapper.refuse = 'RELEASE_PARKED_DOCUMENT';
    await act(async () => {
      expect(await env.api().owner.closePhoto(id, async () => 'discard')).toEqual({
        ok: false,
        reason: 'store-refused',
      });
    });
    expect(env.registry()).toBe(before);
    await act(async () => {
      expect(await env.api().owner.closePhoto(id, async () => 'discard')).toMatchObject({ ok: true, closedId: id });
    });
    expect(env.registry().sessions.map(({ data }) => data.documentId)).toEqual(['b']);
  });
});
