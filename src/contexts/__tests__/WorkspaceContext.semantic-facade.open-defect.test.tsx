import { act, cleanup, renderHook } from '@testing-library/react';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import * as samplers from '../../tools/color-sampler-store.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { FileProvider } from '../useFile.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

// PEWORK-1753: complementary qualification only. PR218 covers direct Store/registry mutation and close-decision aliases.
// Move startup to the genuine admitted semantic Open/Add when the PE1672 runtime supplies that entry.
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 2, height: 2 };
const frame = { x: 0, y: 0, ...size };
const rgbaA = [220, 32, 54, 255];
const rgbaB = [21, 100, 203, 255];
let serial = 0;

type ReplacePayload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
function photo(documentId: string, rgba: number[]): ReplacePayload {
  const pixels = Uint8ClampedArray.from([...rgba, ...rgba, ...rgba, ...rgba]);
  const bitmap = { ...size, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as ImageBitmap;
  const layers = {
    art: {
      ...createMockLayer({ id: 'art', name: 'portrait', order: 0, isBedrock: false, pos: frame }),
      bitmap,
      source: { kind: 'image' as const, bitmap, pos: frame },
    },
  };
  return {
    documentId,
    history: [
      {
        id: `${documentId}-open`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'art',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: 'art',
      hasImage: true,
      hasUnsavedChanges: true,
      fileName: 'same-name.png',
      totalSize: size,
      documentFrame: frame,
      selections: [
        {
          id: 'selection',
          points: [
            [
              { x: 0, y: 0 },
              { x: 1, y: 0 },
              { x: 1, y: 1 },
            ],
          ],
          isActive: true,
          pos: { x: 0, y: 0, width: 1, height: 1 },
          geometry: 'polygon',
          lifecycle: 'committed',
        },
      ],
      activeSelectionId: 'selection',
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <FileProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
}

function accepted(state: StoreData) {
  const output = document.createElement('canvas');
  Object.assign(output, size);
  expect(drawLayersToCanvas(output, Object.values(state.layers), frame)).toBe(true);
  return {
    documentId: state.documentId,
    revision: state.documentRevision,
    branch: state.branchRevision,
    history: state.history.map(({ id }) => id),
    cursor: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    name: state.layers.art?.name,
    selection: state.selections[0]?.points.map((path) => path.map(({ x, y }) => ({ x, y }))),
    pixels: [...readPixelSource(output)!.data],
  };
}

function mountA() {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
  const a = `facade-a-${++serial}`;
  const b = `facade-b-${serial}`;
  const mounted = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, owner: useEditorWorkspace() };
    },
    { wrapper: Wrapper }
  );
  const api = () => mounted.result.current;
  const live = () => api().store.getCurrentState();
  const original = photo(a, rgbaA);
  act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: original }));
  const acceptedA = accepted(live());
  const workspace = api().owner.workspace;
  const idA = workspace.getSnapshot().activeId!;
  expect(idA).toBeTruthy();
  const topology = () => {
    const { activeId, activationEpoch, sessions } = workspace.getSnapshot();
    return {
      activeId,
      activationEpoch,
      identities: sessions.map(({ id, data }) => [id, data.documentId]),
      live: live().documentId,
    };
  };
  const addB = () => api().owner.addPhoto({ label: 'same-name.png', payload: photo(b, rgbaB) });
  return { api, live, workspace, a, b, idA, acceptedA, original, topology, addB };
}

function mountAB() {
  const editor = mountA();
  act(() => expect(editor.addB()).toMatchObject({ ok: true }));
  expect(editor.live().documentId).toBe(editor.b);
  expect(accepted(editor.live()).pixels).toEqual([...rgbaB, ...rgbaB, ...rgbaB, ...rgbaB]);
  return editor;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  samplers.resetColorSamplersForTest();
});

describe('PEDEC-50 public Workspace facade and coherent acceptance (PEWORK-1753)', () => {
  it.each(['open', 'openActive', 'parkActive', 'close', 'update', 'commit', 'cancelPendingSwitch'] as const)(
    'does not expose raw registry writer %s at the runtime boundary',
    (entry) => {
      const editor = mountAB();
      // A TS Pick or an undefined placeholder is not a private runtime facade.
      expect(Reflect.has(editor.workspace, entry)).toBe(false);
    }
  );

  it.each(['adoptLive', 'close', 'cancelPendingOperations', 'publishLivePresentation'] as const)(
    'does not expose the private controller operation %s on the mounted context',
    (entry) => {
      const editor = mountAB();
      expect(Reflect.has(editor.api().owner, entry)).toBe(false);
    }
  );

  it('returns stable frozen value observations without keeping a mutable record on the public read surface', () => {
    const editor = mountAB();
    const snapshot = editor.workspace.getSnapshot();
    expect(editor.workspace.getSnapshot()).toBe(snapshot);
    expect(Object.keys(snapshot).sort()).toEqual(['activationEpoch', 'activeId', 'sessions']);
    expect(snapshot.sessions.map(({ data }) => data)).toEqual([
      { documentId: editor.a, hasImage: true, hasUnsavedChanges: true, live: false },
      { documentId: editor.b, hasImage: true, hasUnsavedChanges: true, live: true },
    ]);
    for (const value of [
      snapshot,
      snapshot.sessions,
      ...snapshot.sessions,
      ...snapshot.sessions.map(({ data }) => data),
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(Reflect.set(snapshot.sessions[0]!.data, 'documentId', editor.b)).toBe(false);
    expect(Reflect.set(snapshot.sessions, '0', snapshot.sessions[1])).toBe(false);
    expect(editor.workspace.getSnapshot()).toBe(snapshot);
    expect(editor.live().documentId).toBe(editor.b);
  });

  it('does not expose mutable parked content or backing through the public snapshot', async () => {
    const editor = mountAB();
    const before = editor.topology();
    const generation = getAssetRegistry().getDocumentGeneration(editor.a);
    const observe = vi.fn();
    const unsubscribe = editor.workspace.subscribe(observe);
    let exposedBacking = false;
    try {
      const parked = editor.workspace.getSnapshot().sessions.find(({ id }) => id === editor.idA)!;
      expect(parked).toBeDefined();
      // Model a JS caller that sees the actual shape rather than trusting its TS readonly surface.
      const data = parked.data as Partial<StoreData>;
      if (data.history?.[0]) Reflect.set(data.history[0], 'id', 'illegal-history');
      if (data.selections?.[0]?.points[0]?.[0]) Reflect.set(data.selections[0].points[0][0], 'x', 55);
      if (data.layers?.art) {
        exposedBacking =
          Boolean(data.layers.art.bitmap) ||
          (data.layers.art.source?.kind === 'image' && Boolean(data.layers.art.source.bitmap));
        Reflect.set(data.layers.art, 'name', 'illegal-layer');
      }
      expect(editor.topology()).toEqual(before);
      expect(getAssetRegistry().getDocumentGeneration(editor.a)).toBe(generation);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
    await act(async () => expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: true }));
    expect({ exposedBacking, restored: accepted(editor.live()) }).toEqual({
      exposedBacking: false,
      restored: editor.acceptedA,
    });
  });

  it('publishes the accepted Store and Workspace pair before calling the external view observer', () => {
    const editor = mountA();
    const snapshots: ReturnType<typeof editor.topology>[] = [];
    const restore = samplers.restoreColorSamplers;
    const observer = vi.spyOn(samplers, 'restoreColorSamplers').mockImplementation((snapshot) => {
      snapshots.push(editor.topology());
      restore(snapshot);
    });
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(observer).toHaveBeenCalled();
    expect(snapshots.map(({ live }) => live)).toEqual([editor.b]);
    expect(editor.live().documentId).toBe(editor.b);
    expect(editor.topology().identities.find(([id]) => id === editor.topology().activeId)?.[1]).toBe(editor.b);
    // Every observable epoch is a complete pair. The final state alone is not the oracle.
    expect(
      snapshots.every(({ activeId, identities, live }) => identities.find(([id]) => id === activeId)?.[1] === live)
    ).toBe(true);
    expect(
      snapshots.some(
        ({ activeId, identities, live }) =>
          live === editor.b && identities.find(([id]) => id === activeId)?.[1] === editor.b
      )
    ).toBe(true);
  });

  it('retains the earlier accepted same-name photo after a real switch', async () => {
    const editor = mountAB();
    await act(async () => expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: true }));
    expect(accepted(editor.live())).toEqual(editor.acceptedA);
    expect(editor.topology().identities.find(([id]) => id === editor.topology().activeId)?.[1]).toBe(editor.a);
  });
});

describe('PEDEC-50 semantic acceptance across synchronous observers (PEWORK-1753)', () => {
  it('refuses a direct retaining replacement without the exact semantic Add delegation', () => {
    const editor = mountA();
    const before = editor.topology();
    act(() =>
      editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: { ...photo(editor.b, rgbaB), retainOutgoing: true } })
    );
    expect(editor.topology()).toEqual(before);
    expect(accepted(editor.live())).toEqual(editor.acceptedA);
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(editor.live().documentId).toBe(editor.b);
  });

  it('does not replace accepted A when Add metadata preparation throws', () => {
    const editor = mountA();
    const before = editor.topology();
    const fault = new Error('label unavailable');
    expect(() =>
      act(() =>
        editor.api().owner.addPhoto({
          get label(): string {
            throw fault;
          },
          payload: photo(editor.b, rgbaB),
        })
      )
    ).toThrow(fault);
    expect(editor.topology()).toEqual(before);
    expect(accepted(editor.live())).toEqual(editor.acceptedA);
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(editor.live().documentId).toBe(editor.b);
  });

  it('refuses an independent Store edit during Add preparation and preserves the outgoing photo', async () => {
    const editor = mountA();
    const before = editor.topology();
    const container = document.createElement('div');
    Object.defineProperties(container, {
      clientWidth: { value: 100 },
      offsetWidth: { value: 100 },
      clientHeight: { value: 80 },
      offsetHeight: { value: 80 },
    });
    editor.api().store.containerRef.current = container;
    let entered = false;
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(() => {
      if (!entered) {
        entered = true;
        editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'changed-during-add.png' });
      }
      return new DOMRect(0, 0, 100, 80);
    });
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(entered).toBe(true);
    expect(editor.topology().live).toBe(editor.b);
    await act(async () => expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: true }));
    expect(editor.live().fileName).toBe('same-name.png');
    expect(accepted(editor.live())).toEqual(editor.acceptedA);
    expect(editor.topology().identities).toContainEqual(before.identities[0]);
  });

  it('cannot overwrite a later accepted photo through a reentrant external view callback', () => {
    const editor = mountA();
    const c = `facade-view-c-${serial}`;
    const restore = samplers.restoreColorSamplers;
    let nested: ReturnType<typeof editor.addB> | undefined;
    let entered = false;
    vi.spyOn(samplers, 'restoreColorSamplers').mockImplementation((snapshot) => {
      if (!entered && editor.live().documentId === editor.b) {
        entered = true;
        nested = editor.api().owner.addPhoto({ label: 'same-name.png', payload: photo(c, [98, 36, 11, 255]) });
        if (nested.ok) {
          samplers.syncColorSamplerFrame({ documentId: c, ...frame });
          samplers.addColorSampler({ x: 1, y: 1 }, '#abcdef');
        }
      }
      restore(snapshot);
    });
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(entered).toBe(true);
    expect(nested).toBeDefined();
    if (nested?.ok) {
      expect(editor.live().documentId).toBe(c);
      expect(editor.topology().identities.find(([id]) => id === editor.topology().activeId)?.[1]).toBe(c);
      expect(samplers.captureColorSamplers().samplers).toMatchObject([{ point: { x: 1, y: 1 }, color: '#abcdef' }]);
    } else {
      expect(editor.live().documentId).toBe(editor.b);
      expect(editor.topology().identities.map(([, doc]) => doc)).not.toContain(c);
    }
  });

  it('refuses independent Switch, Close and direct Store park during accepted Add delivery', async () => {
    const editor = mountA();
    const restore = samplers.restoreColorSamplers;
    const decide = vi.fn(async () => 'discard' as const);
    let switching: ReturnType<typeof editor.workspace.switchTo> | undefined;
    let closing: ReturnType<ReturnType<typeof editor.api>['owner']['closePhoto']> | undefined;
    vi.spyOn(samplers, 'restoreColorSamplers').mockImplementationOnce((snapshot) => {
      switching = editor.workspace.switchTo(editor.idA);
      closing = editor.api().owner.closePhoto(editor.idA, decide);
      editor.api().dispatch({ type: 'PARK_LIVE_DOCUMENT' });
      restore(snapshot);
    });
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(await switching).toEqual({ ok: false, reason: 'busy' });
    expect(await closing).toEqual({ ok: false, reason: 'busy' });
    expect(decide).not.toHaveBeenCalled();
    expect(editor.live().documentId).toBe(editor.b);
    expect(editor.topology().identities.find(([id]) => id === editor.topology().activeId)?.[1]).toBe(editor.b);
    await act(async () => expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: true }));
    expect(accepted(editor.live())).toEqual(editor.acceptedA);
  });

  it('does not expose the outgoing photo view to a subscriber of the accepted incoming photo', () => {
    const editor = mountA();
    samplers.syncColorSamplerFrame({ documentId: editor.a, ...frame });
    samplers.addColorSampler({ x: 1, y: 1 }, '#abcdef');
    expect(samplers.captureColorSamplers().samplers).toMatchObject([{ point: { x: 1, y: 1 }, color: '#abcdef' }]);
    const observations: { topology: ReturnType<typeof editor.topology>; samplers: unknown }[] = [];
    const stop = editor.workspace.subscribe(() => {
      if (editor.live().documentId === editor.b) {
        observations.push({
          topology: editor.topology(),
          samplers: samplers.captureColorSamplers().samplers,
        });
      }
    });
    try {
      act(() => expect(editor.addB()).toMatchObject({ ok: true }));
      expect(observations.length).toBeGreaterThan(0);
      for (const { topology, samplers: markers } of observations) {
        expect(topology.identities.find(([id]) => id === topology.activeId)?.[1]).toBe(editor.b);
        expect(markers).toEqual([]);
      }
    } finally {
      stop();
    }
  });

  it('refuses raw last Close and publishes empty Store, registry and view together on semantic Close', async () => {
    const editor = mountA();
    const before = editor.topology();
    samplers.syncColorSamplerFrame({ documentId: editor.a, ...frame });
    samplers.addColorSampler({ x: 1, y: 1 }, '#abcdef');
    act(() => editor.api().dispatch({ type: 'CLOSE_LIVE_DOCUMENT' }));
    expect(editor.topology()).toEqual(before);
    expect(samplers.captureColorSamplers().samplers).toHaveLength(1);
    const observations: { topology: ReturnType<typeof editor.topology>; samplers: unknown }[] = [];
    const stop = editor.workspace.subscribe(() => {
      observations.push({ topology: editor.topology(), samplers: samplers.captureColorSamplers().samplers });
    });
    try {
      await act(async () =>
        expect(await editor.api().owner.closePhoto(editor.idA, async () => 'discard')).toMatchObject({ ok: true })
      );
      expect(observations.length).toBeGreaterThan(0);
      for (const { topology, samplers: markers } of observations) {
        expect(topology.live).toBe('uninitialized');
        expect(topology.activeId).toBeNull();
        expect(topology.identities).toEqual([]);
        expect(markers).toEqual([]);
      }
    } finally {
      stop();
    }
  });

  it('does not undo accepted topology when a view port and its diagnostic sink both throw', () => {
    const editor = mountA();
    const view = vi.spyOn(samplers, 'restoreColorSamplers').mockImplementationOnce(() => {
      throw new Error('injected view failure');
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('injected diagnostic failure');
    });
    act(() => expect(editor.addB()).toMatchObject({ ok: true }));
    expect(view).toHaveBeenCalledOnce();
    expect(diagnostic).toHaveBeenCalled();
    const topology = editor.topology();
    expect(topology.live).toBe(editor.b);
    expect(topology.identities.find(([id]) => id === topology.activeId)?.[1]).toBe(editor.b);
    expect(accepted(editor.live()).pixels).toEqual([...rgbaB, ...rgbaB, ...rgbaB, ...rgbaB]);
  });

  it('does not let an earlier publication overwrite a later accepted photo view', () => {
    const editor = mountA();
    const c = `facade-c-${serial}`;
    const observations: ReturnType<typeof editor.topology>[] = [];
    let nested: ReturnType<typeof editor.addB> | undefined;
    let entered = false;
    const stop = editor.workspace.subscribe(() => {
      observations.push(editor.topology());
      if (entered || editor.live().documentId !== editor.b) return;
      entered = true;
      nested = editor.api().owner.addPhoto({
        label: 'same-name.png',
        payload: photo(c, [98, 36, 11, 255]),
      });
      if (nested.ok) {
        samplers.syncColorSamplerFrame({ documentId: c, ...frame });
        samplers.addColorSampler({ x: 1, y: 1 }, '#abcdef');
      }
    });
    try {
      act(() => expect(editor.addB()).toMatchObject({ ok: true }));
      expect(entered).toBe(true);
      expect(nested).toBeDefined();
      expect(
        observations.every(({ activeId, identities, live }) => identities.find(([id]) => id === activeId)?.[1] === live)
      ).toBe(true);
      if (nested?.ok) {
        expect(editor.live().documentId).toBe(c);
        expect(editor.topology().identities.find(([id]) => id === editor.topology().activeId)?.[1]).toBe(c);
        expect(samplers.captureColorSamplers().samplers).toMatchObject([{ point: { x: 1, y: 1 }, color: '#abcdef' }]);
      } else {
        expect(editor.live().documentId).toBe(editor.b);
        expect(editor.topology().identities.map(([, doc]) => doc)).not.toContain(c);
      }
    } finally {
      stop();
    }
  });

  it('refuses an independent Store edit during Switch preparation and preserves accepted outgoing state', async () => {
    const editor = mountAB();
    const before = editor.topology();
    const container = document.createElement('div');
    Object.defineProperties(container, {
      clientWidth: { value: 100 },
      offsetWidth: { value: 100 },
      clientHeight: { value: 80 },
      offsetHeight: { value: 80 },
    });
    editor.api().store.containerRef.current = container;
    let entered = false;
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(() => {
      if (!entered) {
        entered = true;
        editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'changed-during-preparation.png' });
      }
      return new DOMRect(0, 0, 100, 80);
    });
    const observations: ReturnType<typeof editor.topology>[] = [];
    const stop = editor.workspace.subscribe(() => observations.push(editor.topology()));
    try {
      await act(async () => expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: true }));
      expect(entered).toBe(true);
      expect(editor.live().documentId).toBe(editor.a);
      expect(accepted(editor.live())).toEqual(editor.acceptedA);
      expect(
        observations.every(({ live, activeId, identities }) => identities.find(([id]) => id === activeId)?.[1] === live)
      ).toBe(true);
      const bId = before.identities.find(([, doc]) => doc === editor.b)![0];
      await act(async () => expect(await editor.workspace.switchTo(bId)).toMatchObject({ ok: true }));
      expect(editor.live().fileName).toBe('same-name.png');
      expect(accepted(editor.live()).pixels).toEqual([...rgbaB, ...rgbaB, ...rgbaB, ...rgbaB]);
    } finally {
      stop();
    }
  });

  it('keeps outgoing geometry measurement and incoming publication on coherent accepted epochs', async () => {
    const editor = mountAB();
    const container = document.createElement('div');
    Object.defineProperties(container, {
      clientWidth: { value: 100 },
      offsetWidth: { value: 100 },
      clientHeight: { value: 80 },
      offsetHeight: { value: 80 },
    });
    editor.api().store.containerRef.current = container;
    const measure: string[][] = [];
    const notify: string[][] = [];
    const readAcceptedPair = () => {
      const topology = editor.topology();
      return [topology.live, topology.identities.find(([id]) => id === topology.activeId)?.[1] ?? 'none'];
    };
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(() => {
      measure.push(readAcceptedPair());
      return new DOMRect(0, 0, 100, 80);
    });
    const stop = editor.workspace.subscribe(() => notify.push(readAcceptedPair()));
    try {
      await act(async () => expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: true }));
      expect(accepted(editor.live())).toEqual(editor.acceptedA);
      expect(measure[0]).toEqual([editor.b, editor.b]);
      expect(measure.every(([store, workspace]) => store === workspace)).toBe(true);
      expect(notify).toContainEqual([editor.a, editor.a]);
      expect(notify.every(([store, workspace]) => store === workspace)).toBe(true);
    } finally {
      stop();
    }
  });
});

describe('one Workspace registry per Store lifetime', () => {
  it('shares one private registry between sibling presentation providers', async () => {
    installPixelCanvasElement();
    stubPixelOffscreenCanvas();
    const a = `sibling-a-${++serial}`;
    const b = `sibling-b-${serial}`;
    const c = `sibling-c-${serial}`;
    const probes: ReturnType<typeof useEditorWorkspace>[] = [];
    function Capture({ slot }: { slot: number }) {
      const value = useEditorWorkspace();
      useLayoutEffect(() => {
        probes[slot] = value;
      }, [slot, value]);
      return null;
    }
    const mounted = renderHook(
      () => {
        const [store, dispatch] = useStore();
        return { store, dispatch };
      },
      {
        wrapper: ({ children }) => (
          <FileProvider>
            <StoreProvider>
              <WorkspaceProvider>
                <Capture slot={0} />
              </WorkspaceProvider>
              <WorkspaceProvider>
                <Capture slot={1} />
              </WorkspaceProvider>
              {children}
            </StoreProvider>
          </FileProvider>
        ),
      }
    );
    act(() => mounted.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo(a, rgbaA) }));
    expect(probes[0]!.workspace.getSnapshot()).toBe(probes[1]!.workspace.getSnapshot());
    act(() => expect(probes[0]!.addPhoto({ label: 'B', payload: photo(b, rgbaB) })).toMatchObject({ ok: true }));
    act(() => expect(probes[1]!.addPhoto({ label: 'C', payload: photo(c, rgbaA) })).toMatchObject({ ok: true }));
    expect(probes[0]!.workspace.getSnapshot()).toBe(probes[1]!.workspace.getSnapshot());
    expect(probes[0]!.workspace.getSnapshot().sessions.map(({ data }) => data.documentId)).toEqual([a, b, c]);
    const aId = probes[0]!.workspace.getSnapshot().sessions[0]!.id;
    await act(async () => expect(await probes[1]!.workspace.switchTo(aId)).toMatchObject({ ok: true }));
    expect(mounted.result.current.store.getCurrentState().documentId).toBe(a);
  });

  it('keeps parked content if a presentation provider remounts within a surviving Store', async () => {
    installPixelCanvasElement();
    stubPixelOffscreenCanvas();
    const a = `remount-a-${++serial}`;
    const b = `remount-b-${serial}`;
    let owner!: ReturnType<typeof useEditorWorkspace>;
    function Capture() {
      const value = useEditorWorkspace();
      useLayoutEffect(() => {
        owner = value;
      }, [value]);
      return null;
    }
    function Layout({ children }: { children: ReactNode }) {
      const [key, setKey] = useState(0);
      useLayoutEffect(() => {
        change = () => setKey(key + 1);
      }, [key]);
      return (
        <FileProvider>
          <StoreProvider>
            <WorkspaceProvider key={key}>
              <Capture />
            </WorkspaceProvider>
            {children}
          </StoreProvider>
        </FileProvider>
      );
    }
    let change!: () => void;
    const mounted = renderHook(
      () => {
        const [store, dispatch] = useStore();
        return { store, dispatch };
      },
      { wrapper: Layout }
    );
    act(() => mounted.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo(a, rgbaA) }));
    act(() => expect(owner.addPhoto({ label: 'B', payload: photo(b, rgbaB) })).toMatchObject({ ok: true }));
    const snapshot = owner.workspace.getSnapshot();
    const stale = owner;
    const aId = snapshot.sessions[0]!.id;
    act(() => change());
    expect(owner).not.toBe(stale);
    expect(owner.workspace.getSnapshot()).toBe(snapshot);
    const decide = vi.fn(async () => 'discard' as const);
    await act(async () => expect(await stale.closePhoto(aId, decide)).toEqual({ ok: false, reason: 'busy' }));
    expect(decide).not.toHaveBeenCalled();
    expect(owner.workspace.getSnapshot()).toBe(snapshot);
    await act(async () => expect(await owner.workspace.switchTo(aId)).toMatchObject({ ok: true }));
    expect(accepted(mounted.result.current.store.getCurrentState()).pixels).toEqual([
      ...rgbaA,
      ...rgbaA,
      ...rgbaA,
      ...rgbaA,
    ]);
  });
});
