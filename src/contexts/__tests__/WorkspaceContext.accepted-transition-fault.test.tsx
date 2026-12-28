/**
 * PEWORK-1500: a fault raised after the store has accepted a photo must not undo the workspace's record of it.
 *
 * The real StoreProvider, WorkspaceProvider, registry and ledger run. Faults are INJECTED (no listener in the app is known
 * to throw): around the real store dispatch, before or after it acts, and in the sampler store call that both the view
 * restore and the view reset make. Photos are judged by their pixels, history and dirtiness.
 *
 * Fails if: a fault after acceptance leaves the registry naming another photo than the live one, loses or duplicates a
 * session, returns the switch's memory or staged canvases before the paint, or hides the original error. The cases that
 * throw before acceptance fail if the accepted photo is then moved at all.
 */
import { StrictMode, useLayoutEffect, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { inspectWorkspaceRegistry } from '../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { DocumentSlice } from '../document-slice.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  captureRulerMeasurement,
  resetRulerMeasurementForTest,
  setRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';
import { publishDocumentSurfaces, registerDocumentSurface } from '../../util/document-surfaces.ts';

type Fault = {
  dispatch: 'before' | 'after' | null;
  view: 'restore' | 'reset' | null;
  /** The ruler step that follows the samplers, in either. */
  ruler: boolean;
};

const injected = vi.hoisted(() => ({
  fault: { dispatch: null, view: null, ruler: false } as Fault,
  dispatchError: new Error('injected dispatch fault'),
  viewError: new Error('injected view fault'),
  rulerError: new Error('injected ruler fault'),
  cancelledSurfaces: 0,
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
          const moves =
            action.type === 'SWITCH_DOCUMENT' ||
            (action.type === 'REPLACE_DOCUMENT' && action.payload.retainOutgoing === true);
          const when = moves ? injected.fault.dispatch : null;
          if (when) injected.fault.dispatch = null;
          if (when === 'before') throw injected.dispatchError;
          dispatch(action);
          if (when === 'after') throw injected.dispatchError;
        },
        [dispatch]
      );
      return [store, faulted] as const;
    },
  };
});

vi.mock('../../tools/color-sampler-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/color-sampler-store.ts')>();
  return {
    ...actual,
    restoreColorSamplers: (snapshot?: Parameters<typeof actual.restoreColorSamplers>[0]) => {
      if (injected.fault.view === (snapshot ? 'restore' : 'reset')) {
        injected.fault.view = null;
        throw injected.viewError;
      }
      actual.restoreColorSamplers(snapshot);
    },
  };
});

vi.mock('../../tools/ruler-measurement-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/ruler-measurement-store.ts')>();
  return {
    ...actual,
    restoreRulerMeasurement: (snapshot?: Parameters<typeof actual.restoreRulerMeasurement>[0]) => {
      if (injected.fault.ruler) {
        injected.fault.ruler = false;
        throw injected.rulerError;
      }
      actual.restoreRulerMeasurement(snapshot);
    },
  };
});

vi.mock('../../util/document-surfaces.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/document-surfaces.ts')>();
  return {
    ...actual,
    prepareDocumentSurfaces: (...args: Parameters<typeof actual.prepareDocumentSurfaces>) => {
      const staged = actual.prepareDocumentSurfaces(...args);
      return {
        ...staged,
        cancel: () => {
          injected.cancelledSurfaces += 1;
          staged.cancel();
        },
      };
    },
  };
});

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);

type Rgba = [number, number, number, number];
type Carrier = ImageBitmap & { pixels: Uint8ClampedArray };

function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return { width, height, pixels: bytes, close: vi.fn(() => bytes.fill(0)) } as unknown as Carrier;
}

/** Each photo has pixels of its own; the layer id and size are shared, so a mix-up shows only in the content. */
const BASE = { a: 20, b: 90, c: 160 } as const;
type Name = keyof typeof BASE;
const id = (name: Name) => `pe1500-${name}`;

function payload(name: Name): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const documentId = id(name);
  const pixels = Array.from({ length: size.width * size.height }, (_, i): Rgba => [BASE[name], i, 7, 255]).flat();
  const bitmap = makeBitmap(size.width, size.height, pixels);
  const pos = { x: 0, y: 0, ...size };
  const layer: Layer = {
    id: 'base',
    name: documentId,
    order: 0,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: `${documentId}.png`, isBedrock: false, pos },
  };
  const layers = { base: layer };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'base',
      fileName: `${documentId}.png`,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </StrictMode>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  // What the canvas area does for staged canvases: puts them on screen once their photo has committed.
  useLayoutEffect(
    () => publishDocumentSurfaces(store.canvasRef, store.documentId),
    [store.canvasRef, store.documentId]
  );
  return { store, dispatch, layers: useLayers(), workspace: useEditorWorkspace() };
}

let ledger: WorkspaceMemoryLedger;
let holdFrames = false;
const frames: FrameRequestCallback[] = [];
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const image = readPixelSource(source);
      if (!image) throw new Error('Cannot copy a source without pixels');
      return makeBitmap(image.width, image.height, image.data);
    })
  );
  const nextFrame = window.requestAnimationFrame.bind(window);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    if (!holdFrames) return nextFrame(callback);
    frames.push(callback);
    return 0;
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  ledger = new WorkspaceMemoryLedger(1_000_000_000);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
});

afterEach(async () => {
  injected.fault.dispatch = null;
  injected.fault.view = null;
  injected.fault.ruler = false;
  injected.cancelledSurfaces = 0;
  resetRulerMeasurementForTest();
  holdFrames = false;
  await act(async () => {
    for (const run of frames.splice(0)) run(0);
  });
  // A switch returns its memory after the paint, and the next test may only install a ledger once it has.
  await waitFor(() => expect(reservations()).toBe(0));
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const name of ['a', 'b', 'c'] as const) getAssetRegistry().disposeDocument(id(name));
});

function openA() {
  const stage = document.createElement('canvas');
  stage.width = size.width;
  stage.height = size.height;
  const hook = renderHook(useHarness, { wrapper: Wrapper });
  act(() => {
    const { canvasRef, toolOverlayRef, rectOverlayRef } = hook.result.current.store;
    canvasRef.current = stage;
    toolOverlayRef.current = document.createElement('canvas');
    rectOverlayRef.current = document.createElement('canvas');
    for (const ref of [canvasRef, toolOverlayRef, rectOverlayRef]) {
      registerDocumentSurface(ref, {
        current: () => ref.current,
        replace: (canvas) => {
          ref.current = canvas;
        },
      });
    }
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') });
  });
  return hook;
}

type Hook = ReturnType<typeof openA>;
const now = (hook: Hook) => hook.result.current;
const live = (hook: Hook) => now(hook).store.getCurrentState();
const registry = (hook: Hook) => inspectWorkspaceRegistry(now(hook).workspace);

function rendered(layers: LayersRecord) {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  expect(drawLayersToCanvas(canvas, Object.values(layers), frame)).toBe(true);
  return Array.from(readPixelSource(canvas)!.data);
}

const facts = (slice: DocumentSlice | ReturnType<typeof live>) => ({
  documentId: slice.documentId,
  pixels: rendered(slice.layers),
  actions: slice.history.map((entry) => entry.actionName),
  entryIds: slice.history.map((entry) => entry.id),
  cursor: slice.historyIndex,
  dirty: slice.hasUnsavedChanges,
});
type Facts = ReturnType<typeof facts>;

/** Paints one pixel through the real tool path, so the photo is dirty and has a second history row. */
async function paint(hook: Hook, color: string): Promise<Facts> {
  const before = live(hook).historyIndex;
  await act(async () => {
    await now(hook).layers.updateLayerByTool({
      toolArgs: { toolName: 'paint-bucket', pos: { x: 0, y: 0 }, color, tolerance: 0, contiguous: true, alpha: 1 },
    });
  });
  await waitFor(() => expect(live(hook).historyIndex).toBe(before + 1));
  const painted = facts(live(hook));
  expect(painted.dirty).toBe(true);
  return painted;
}

const addRequest = (name: Name) => ({ label: `${id(name)}.png`, payload: payload(name) });

function add(hook: Hook, name: Name) {
  act(() => {
    expect(now(hook).workspace.addPhoto(addRequest(name)).ok).toBe(true);
  });
}

const sessionOf = (hook: Hook, name: Name) => {
  const found = registry(hook).sessions.find((session) => session.data.documentId === id(name));
  if (!found) throw new Error(`no session for ${name}`);
  return found;
};

async function switchTo(hook: Hook, name: Name) {
  const target = sessionOf(hook, name).id;
  let outcome: unknown;
  await act(async () => {
    outcome = await now(hook).workspace.workspace.switchTo(target);
  });
  return outcome;
}

async function activate(hook: Hook, name: Name) {
  const target = sessionOf(hook, name).id;
  let outcome: unknown;
  await act(async () => {
    outcome = await now(hook).workspace.activateFromShell(target);
  });
  return outcome;
}

/** The registry, the sessions and the live editor all say the same: `active` is shown, every other photo is parked intact. */
function expectWorkspace(hook: Hook, active: Name | null, photos: Partial<Record<Name, Facts>>) {
  const names = Object.keys(photos) as Name[];
  const { activeId, sessions } = registry(hook);
  expect(sessions.map((session) => [session.data.documentId, session.label])).toEqual(
    names.map((name) => [id(name), `${id(name)}.png`])
  );
  expect(activeId).toBe(active === null ? null : sessionOf(hook, active).id);
  expect(live(hook).documentId).toBe(active === null ? 'uninitialized' : id(active));
  if (active !== null) expect(facts(live(hook))).toEqual(photos[active]);
  for (const name of names) {
    const { data } = sessionOf(hook, name);
    if (name === active) expect(data).toMatchObject({ live: true, documentId: id(name) });
    else expect(facts(data as DocumentSlice)).toEqual(photos[name]);
  }
}

const reservations = () => ledger.snapshot().openReservations;

/** The memory of the switch is still held, and goes back only once the held frame has run. */
async function expectHeldUntilPaint() {
  await waitFor(() => expect(frames.length).toBeGreaterThan(0));
  expect(reservations()).toBe(1);
  holdFrames = false;
  await act(async () => {
    for (const run of frames.splice(0)) run(0);
  });
  await waitFor(() => expect(reservations()).toBe(0));
}

const reported = (error: Error) => expect(consoleError).toHaveBeenCalledWith(expect.any(String), error);

describe('Add Photo', () => {
  async function dirtyA() {
    const hook = openA();
    return { hook, a: await paint(hook, '#c80000') };
  }

  function addFailing(hook: Hook): unknown {
    let thrown: unknown;
    act(() => {
      try {
        now(hook).workspace.addPhoto(addRequest('b'));
      } catch (error) {
        thrown = error;
      }
    });
    return thrown;
  }

  /** B accepted, clean from its own pixels; then a normal switch there and back, and a close of the parked photo. */
  async function expectAcceptedB(hook: Hook, a: Facts) {
    const b = facts(live(hook));
    expect(b).toMatchObject({ documentId: id('b'), cursor: 0, dirty: false, entryIds: [`open-${id('b')}`] });
    expect(b.pixels.slice(0, 4)).toEqual([BASE.b, 0, 7, 255]);
    expectWorkspace(hook, 'b', { a, b });
    expect(reservations()).toBe(0);
    expect(await switchTo(hook, 'a')).toEqual({ ok: true });
    expectWorkspace(hook, 'a', { a, b });
    expect(await switchTo(hook, 'b')).toEqual({ ok: true });
    expectWorkspace(hook, 'b', { a, b });
    const parked = sessionOf(hook, 'a').id;
    await act(async () => {
      expect(await now(hook).workspace.closePhoto(parked, async () => 'discard')).toMatchObject({ ok: true });
    });
    expectWorkspace(hook, 'b', { b });
  }

  it('a throw before the store dispatch leaves A everywhere', async () => {
    const { hook, a } = await dirtyA();
    injected.fault.dispatch = 'before';
    expect(addFailing(hook)).toBe(injected.dispatchError);
    expectWorkspace(hook, 'a', { a });
    expect(reservations()).toBe(0);
    add(hook, 'b');
    await expectAcceptedB(hook, a);
  });

  it('a throw after the store dispatch keeps B everywhere and still surfaces', async () => {
    const { hook, a } = await dirtyA();
    injected.fault.dispatch = 'after';
    expect(addFailing(hook)).toBe(injected.dispatchError);
    await expectAcceptedB(hook, a);
  });

  it('a throw in the view reset keeps B everywhere and is reported', async () => {
    const { hook, a } = await dirtyA();
    injected.fault.view = 'reset';
    add(hook, 'b');
    reported(injected.viewError);
    await expectAcceptedB(hook, a);
  });

  it('a view reset throw does not replace the error of the dispatch that accepted B', async () => {
    const { hook, a } = await dirtyA();
    injected.fault.dispatch = 'after';
    injected.fault.view = 'reset';
    expect(addFailing(hook)).toBe(injected.dispatchError);
    reported(injected.viewError);
    await expectAcceptedB(hook, a);
  });
});

/** A and B open, both edited; B is live. */
async function twoPhotos() {
  const hook = openA();
  const a = await paint(hook, '#c80000');
  add(hook, 'b');
  const b = await paint(hook, '#00c800');
  return { hook, a, b };
}

const accepted: [string, Fault][] = [
  ['a throw after the store dispatch', { dispatch: 'after', view: null, ruler: false }],
  ['a throw in the view restore', { dispatch: null, view: 'restore', ruler: false }],
  ['both', { dispatch: 'after', view: 'restore', ruler: false }],
];

function arm(fault: Fault) {
  Object.assign(injected.fault, fault);
}

function expectReported(fault: Fault) {
  if (fault.dispatch) reported(injected.dispatchError);
  if (fault.view) reported(injected.viewError);
}

describe('switching to a parked photo', () => {
  it('a throw before the store dispatch leaves B everywhere and returns the memory', async () => {
    const { hook, a, b } = await twoPhotos();
    injected.fault.dispatch = 'before';
    expect(await switchTo(hook, 'a')).toEqual({
      ok: false,
      reason: 'publish-failed',
      error: injected.dispatchError,
    });
    expectWorkspace(hook, 'b', { a, b });
    expect(reservations()).toBe(0);
    expect(await switchTo(hook, 'a')).toEqual({ ok: true });
    expectWorkspace(hook, 'a', { a, b });
  });

  it.each(accepted)('%s keeps A everywhere and holds its memory until the paint', async (_name, fault) => {
    const { hook, a, b } = await twoPhotos();
    await waitFor(() => expect(reservations()).toBe(0));
    arm(fault);
    holdFrames = true;
    expect(await switchTo(hook, 'a')).toEqual({ ok: true });
    expectWorkspace(hook, 'a', { a, b });
    expectReported(fault);
    await expectHeldUntilPaint();

    expect(await switchTo(hook, 'b')).toEqual({ ok: true });
    expectWorkspace(hook, 'b', { a, b });
    await waitFor(() => expect(reservations()).toBe(0));
  });
});

describe('leaving the workspace shell', () => {
  /** A and B parked, none live. */
  async function shell() {
    const { hook, a, b } = await twoPhotos();
    add(hook, 'c');
    const third = sessionOf(hook, 'c').id;
    act(() => {
      expect(now(hook).workspace.closeActiveWithoutNeighbor(third)).toMatchObject({ ok: true });
    });
    await waitFor(() => expect(reservations()).toBe(0));
    expectWorkspace(hook, null, { a, b });
    return { hook, a, b };
  }

  it('a throw before the store dispatch leaves the shell, returns the memory and frees the staged canvases', async () => {
    const { hook, a, b } = await shell();
    injected.fault.dispatch = 'before';
    const stage = now(hook).store.canvasRef.current;
    expect(await activate(hook, 'a')).toEqual({ ok: false, reason: 'publish-failed', error: injected.dispatchError });
    expectWorkspace(hook, null, { a, b });
    expect(reservations()).toBe(0);
    expect(injected.cancelledSurfaces).toBe(1);
    expect(now(hook).store.canvasRef.current).toBe(stage);
    expect(await activate(hook, 'a')).toEqual({ ok: true });
    expectWorkspace(hook, 'a', { a, b });
  });

  it.each(accepted)('%s keeps A everywhere, its canvases and its memory until the paint', async (_name, fault) => {
    const { hook, a, b } = await shell();
    const stage = now(hook).store.canvasRef.current;
    arm(fault);
    holdFrames = true;
    expect(await activate(hook, 'a')).toEqual({ ok: true });
    expectWorkspace(hook, 'a', { a, b });
    expect(injected.cancelledSurfaces).toBe(0);
    expect(now(hook).store.canvasRef.current).not.toBe(stage);
    expectReported(fault);
    await expectHeldUntilPaint();

    expect(await switchTo(hook, 'b')).toEqual({ ok: true });
    expectWorkspace(hook, 'b', { a, b });
    await waitFor(() => expect(reservations()).toBe(0));
  });
});

const line = (x: number) => ({ start: { x: 0, y: 0 }, end: { x, y: 1 } });
const shownLine = () => captureRulerMeasurement().measurement;

describe('a fault in one step of the view', () => {
  it('a reset that fails at the samplers still clears the ruler, so B neither shows nor keeps the line of A', async () => {
    const hook = openA();
    setRulerMeasurement(line(1));
    injected.fault.view = 'reset';
    add(hook, 'b');
    reported(injected.viewError);
    expect(shownLine()).toBeNull();

    await switchTo(hook, 'a');
    expect(shownLine()).toEqual(line(1));
    await switchTo(hook, 'b');
    expect(shownLine()).toBeNull();
  });

  it('a restore that fails at the samplers still puts back the ruler of the arriving photo', async () => {
    const hook = openA();
    setRulerMeasurement(line(1));
    add(hook, 'b');
    setRulerMeasurement(line(2));
    injected.fault.view = 'restore';
    expect(await switchTo(hook, 'a')).toEqual({ ok: true });
    reported(injected.viewError);
    expect(shownLine()).toEqual(line(1));
    expect(await switchTo(hook, 'b')).toEqual({ ok: true });
    expect(shownLine()).toEqual(line(2));
  });

  it('reports every step that failed', () => {
    const hook = openA();
    injected.fault.view = 'reset';
    injected.fault.ruler = true;
    add(hook, 'b');
    expect(consoleError).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ errors: [injected.viewError, injected.rulerError] })
    );
    expect(live(hook).documentId).toBe(id('b'));
  });
});

describe('a view reset that fails while a photo closes', () => {
  it('closing without a neighbour still releases the photo and its memory', async () => {
    const { hook, a } = await twoPhotos();
    await waitFor(() => expect(reservations()).toBe(0));
    const b = sessionOf(hook, 'b').id;
    const assets = getAssetRegistry().getDocumentGeneration(id('b'));
    injected.fault.view = 'reset';
    act(() => {
      expect(now(hook).workspace.closeActiveWithoutNeighbor(b)).toEqual({ ok: true, closedId: b });
    });
    reported(injected.viewError);
    expect(getAssetRegistry().getDocumentGeneration(id('b'))).not.toBe(assets);
    expectWorkspace(hook, null, { a });
  });

  it('closing the only photo still succeeds', async () => {
    const hook = openA();
    const only = sessionOf(hook, 'a').id;
    injected.fault.view = 'reset';
    await act(async () => {
      await expect(now(hook).workspace.closePhoto(only, async () => 'discard')).resolves.toEqual({
        ok: true,
        closedId: only,
        activeId: null,
      });
    });
    reported(injected.viewError);
    expect(registry(hook)).toMatchObject({ activeId: null, sessions: [] });
    expect(live(hook).hasImage).toBe(false);
  });
});
