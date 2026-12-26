/**
 * PEWORK-1500: seeded sequences of workspace operations with injected faults, judged by an independent model.
 *
 * The real StoreProvider, WorkspaceProvider, registry and memory ledger run. The model below is written from the stated
 * behaviour, not from the code: once the store names the new photo as live, a later fault is reported and does not undo the
 * registry; a fault before that changes nothing at all; a close attempts every step and finishes; a switch keeps its memory until
 * the paint. After every operation the registry, the live store, each parked slice, the view (zoom, sampler and ruler), the
 * ledger, the release flags, the reported errors and the import counter are compared with the model.
 *
 * Faults are INJECTED (no listener in the app is known to throw): around the real store dispatch, before or after it acts; in the
 * view's three steps (transform, samplers, ruler), before the step applies or after it applied (a listener that throws after the
 * value was published); in the view capture; as a refused admission.
 *
 * Fails if: the registry and the store name different live photos, a photo has two sessions or none, a parked slice holds another
 * photo's content, a fault before acceptance changes anything (registry object, epochs, ledger, counter), a fault after it is lost
 * or reported twice, a switch returns its memory before the paint or keeps it afterwards, or a close skips a step.
 *
 * WORKSPACE_MODEL_SEEDS (default 24) sets how many seeded sequences run, WORKSPACE_MODEL_SEED_BASE (default 1) the first seed
 * and WORKSPACE_MODEL_LENGTH (default 12) the operations in each. A failing sequence is shrunk and printed with its seed.
 */
import { StrictMode, useLayoutEffect, type ReactNode } from 'react';
import { act, renderHook, type RenderHookResult } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { viewStateRef } from '../view-state.ts';
import { documentImportRevision } from '../../hooks/useApp.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  addColorSampler,
  captureColorSamplers,
  clearColorSamplers,
  colorSamplerEpoch,
  resetColorSamplersForTest,
} from '../../tools/color-sampler-store.ts';
import {
  captureRulerMeasurement,
  resetRulerMeasurementForTest,
  rulerEpoch,
  setRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';
import { publishDocumentSurfaces, registerDocumentSurface } from '../../util/document-surfaces.ts';

type When = 'before' | 'after';
type StepFault = 'pre' | 'post';
type ViewSlot = 'transform' | 'sampler' | 'ruler';
type Injection = {
  dispatch: { type: string; when: When }[];
  transform: StepFault | null;
  sampler: { kind: 'capture' | 'step'; when: StepFault } | null;
  ruler: { kind: 'capture' | 'step'; when: StepFault } | null;
  fired: string[];
};

const injected = vi.hoisted(() => ({
  /** True while the test itself reads the view: those reads are not faulted. */
  reading: false,
  state: { dispatch: [], transform: null, sampler: null, ruler: null, fired: [] } as Injection,
  errors: {
    dispatch: new Error('injected dispatch fault'),
    transform: new Error('injected transform fault'),
    sampler: new Error('injected sampler fault'),
    ruler: new Error('injected ruler fault'),
    release: new Error('injected release fault'),
  },
}));

const freshInjection = (): Injection => ({ dispatch: [], transform: null, sampler: null, ruler: null, fired: [] });

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  const { useCallback } = await import('react');
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const faulted = useCallback(
        (action: Parameters<typeof dispatch>[0]) => {
          const type =
            action.type === 'REPLACE_DOCUMENT' && action.payload.retainOutgoing !== true ? 'plain' : action.type;
          const index = injected.state.dispatch.findIndex((entry) => entry.type === type);
          const hit = index < 0 ? null : injected.state.dispatch.splice(index, 1)[0]!;
          const error = type === 'RELEASE_PARKED_DOCUMENT' ? injected.errors.release : injected.errors.dispatch;
          if (hit) injected.state.fired.push(type);
          if (hit?.when === 'before') throw error;
          dispatch(action);
          if (hit?.when === 'after') throw error;
        },
        [dispatch]
      );
      return [store, faulted] as const;
    },
  };
});

function viewFault(slot: 'sampler' | 'ruler', step: 'capture' | 'step'): StepFault | null {
  const armed = injected.state[slot];
  if (injected.reading || !armed || armed.kind !== step) return null;
  injected.state[slot] = null;
  injected.state.fired.push(slot);
  return armed.when;
}

vi.mock('../view-state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../view-state.ts')>();
  return {
    ...actual,
    viewStateForDocument: (...args: Parameters<typeof actual.viewStateForDocument>) => {
      const when = injected.reading ? null : injected.state.transform;
      if (!when) return actual.viewStateForDocument(...args);
      injected.state.transform = null;
      injected.state.fired.push('transform');
      if (when === 'pre') throw injected.errors.transform;
      // Applied, then the fault: the caller's own assignment never happens when this throws.
      actual.viewStateRef.current = actual.viewStateForDocument(...args);
      throw injected.errors.transform;
    },
  };
});

vi.mock('../../tools/color-sampler-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/color-sampler-store.ts')>();
  return {
    ...actual,
    captureColorSamplers: () => {
      if (viewFault('sampler', 'capture')) throw injected.errors.sampler;
      return actual.captureColorSamplers();
    },
    restoreColorSamplers: (saved?: Parameters<typeof actual.restoreColorSamplers>[0]) => {
      const when = viewFault('sampler', 'step');
      if (when === 'pre') throw injected.errors.sampler;
      actual.restoreColorSamplers(saved);
      if (when === 'post') throw injected.errors.sampler;
    },
  };
});

vi.mock('../../tools/ruler-measurement-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/ruler-measurement-store.ts')>();
  return {
    ...actual,
    captureRulerMeasurement: () => {
      if (viewFault('ruler', 'capture')) throw injected.errors.ruler;
      return actual.captureRulerMeasurement();
    },
    restoreRulerMeasurement: (saved?: Parameters<typeof actual.restoreRulerMeasurement>[0]) => {
      const when = viewFault('ruler', 'step');
      if (when === 'pre') throw injected.errors.ruler;
      actual.restoreRulerMeasurement(saved);
      if (when === 'post') throw injected.errors.ruler;
    },
  };
});

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);

type Rgba = [number, number, number, number];
type Carrier = ImageBitmap & { pixels: Uint8ClampedArray };
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return { width, height, pixels: bytes, close: vi.fn(() => bytes.fill(0)) } as unknown as Carrier;
}

/** Each photo has pixels of its own, so a mix-up of two photos shows in the content. */
function payload(documentId: string, shade: number, dirty: boolean): Payload {
  const pixels = Array.from({ length: size.width * size.height }, (_, i): Rgba => [shade, i, 7, 255]).flat();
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
      hasUnsavedChanges: dirty,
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
  return { store, dispatch, workspace: useEditorWorkspace() };
}
type Hook = RenderHookResult<ReturnType<typeof useHarness>, unknown>;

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
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const live = (hook: Hook) => hook.result.current.store.getCurrentState();
const registry = (hook: Hook) => hook.result.current.workspace.workspace.getSnapshot();
const workspaceOf = (hook: Hook) => hook.result.current.workspace;

function rendered(layers: LayersRecord) {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  if (!drawLayersToCanvas(canvas, Object.values(layers), frame)) throw new Error('cannot draw');
  return Array.from(readPixelSource(canvas)!.data);
}

type FactSource = {
  documentId: string;
  layers: LayersRecord;
  history: { id: string }[];
  historyIndex: number;
  hasUnsavedChanges: boolean;
};
const facts = (slice: FactSource) =>
  JSON.stringify({
    documentId: slice.documentId,
    pixels: rendered(slice.layers),
    entries: slice.history.map((entry) => entry.id),
    cursor: slice.historyIndex,
    dirty: slice.hasUnsavedChanges,
  });
const factsOfPayload = (p: Payload) =>
  facts({
    documentId: p.documentId,
    layers: p.updates.layers as LayersRecord,
    history: p.history,
    historyIndex: p.historyIndex ?? 0,
    hasUnsavedChanges: p.updates.hasUnsavedChanges ?? false,
  });

/* ------------------------------------------------------------------------------------------------------------------------ */
/* The model: what the workspace must look like, from the stated behaviour.                                                  */
/* ------------------------------------------------------------------------------------------------------------------------ */

/** What is on screen beside the document: the magnification, the sampler's marker and the ruler's line. */
type Mark = { zoom: number; ruler: number | null; sampler: number | null };
const CLEAN: Mark = { zoom: 1, ruler: null, sampler: null };
type Model = {
  /** Document ids in registry order. */
  order: string[];
  active: string | null;
  /** What each parked photo put away from the screen when it left. */
  entries: Map<string, Mark>;
  /** Releases that failed part way. */
  failed: Set<string>;
  shown: Mark;
  expectedFacts: Map<string, string>;
  next: number;
};

const newModel = (): Model => ({
  order: [],
  active: null,
  entries: new Map(),
  failed: new Set(),
  shown: { ...CLEAN },
  expectedFacts: new Map(),
  next: 0,
});

type Pre = 'dispatch' | 'capture-sampler' | 'capture-ruler' | 'admission';
type Post = {
  dispatch?: true;
  transform?: StepFault;
  sampler?: StepFault;
  ruler?: StepFault;
  release?: When;
};
type Fault = { pre?: Pre; post?: Post };

type Kind = 'open' | 'mark' | 'add' | 'switch' | 'close' | 'closeParked' | 'closeAside' | 'activate';
type Op = { pick: number; roll: number; force?: Readonly<{ kind: Kind; fault: Fault }> };

type Expected = {
  /** Resolves with exactly this. */
  value?: unknown;
  /** Rejects or throws this. */
  threw?: Error;
  /** The stated behaviour does not say which: only that the dispatch fault surfaced once, thrown or reported. */
  contested?: boolean;
  /** Every registry, store, view, ledger and counter fact is as before the operation. */
  unchanged: boolean;
  /** Groups of errors, one console.error call each. */
  reports: Error[][];
  revisionDelta: number;
  /** The switch's memory is held until the paint. */
  holds: 0 | 1;
};

const E = injected.errors;
const SLOTS: readonly ViewSlot[] = ['transform', 'sampler', 'ruler'];

/** The errors of the view steps a fault names, in the order the steps run. */
const viewErrors = (post: Post | undefined): Error[] => SLOTS.filter((slot) => post?.[slot]).map((slot) => E[slot]);

/** The view steps that follow a photo's arrival: its own, or a clean start. */
function arrive(model: Model, documentId: string, post: Post | undefined, reports: Error[][]): void {
  const own = model.entries.get(documentId) ?? CLEAN;
  model.entries.delete(documentId);
  if (post?.transform !== 'pre') model.shown.zoom = own.zoom;
  if (post?.sampler !== 'pre') model.shown.sampler = own.sampler;
  if (post?.ruler !== 'pre') model.shown.ruler = own.ruler;
  const errors = viewErrors(post);
  if (errors.length) reports.push(errors);
}

/** The view steps after the last live photo left: the store itself puts the magnification back, the steps do the rest. */
function leave(model: Model, post: Post | undefined, reports: Error[][]): void {
  model.shown.zoom = 1;
  if (post?.sampler !== 'pre') model.shown.sampler = null;
  if (post?.ruler !== 'pre') model.shown.ruler = null;
  const errors = viewErrors(post);
  if (errors.length) reports.push(errors);
}

const reportsOf = (post: Post | undefined): Error[][] => (post?.dispatch ? [[E.dispatch]] : []);

function neighbourOf(model: Model, documentId: string): string | undefined {
  const index = model.order.indexOf(documentId);
  return [...model.order.slice(index + 1), ...model.order.slice(0, index).reverse()].find(
    (candidate) => !model.failed.has(candidate)
  );
}

/** Applies the operation to the model and says what the real one must do. `ids` maps document ids to session ids. */
function predict(
  model: Model,
  kind: Kind,
  target: string | null,
  fault: Fault,
  ids: (documentId: string) => string,
  fresh: string
): Expected {
  const { pre, post } = fault;
  const refusal = (value: unknown): Expected => ({ value, unchanged: true, reports: [], revisionDelta: 0, holds: 0 });
  const thrown = (error: Error): Expected => ({
    threw: error,
    unchanged: true,
    reports: [],
    revisionDelta: 0,
    holds: 0,
  });
  const captureError = pre === 'capture-sampler' ? E.sampler : E.ruler;
  const active = model.active;
  switch (kind) {
    case 'add': {
      if (pre === 'dispatch') return thrown(E.dispatch);
      if (pre) return thrown(captureError);
      model.entries.set(active!, { ...model.shown });
      model.order.push(fresh);
      model.active = fresh;
      const reports: Error[][] = [];
      arrive(model, fresh, post, reports);
      // A replacement puts the magnification back itself, so a transform step that failed leaves nothing stale.
      model.shown.zoom = 1;
      const expected: Expected = { unchanged: false, reports, revisionDelta: 0, holds: 0 };
      // Add Photo's dispatch fault is the caller's to see, after the registry took the photo.
      if (post?.dispatch) return { ...expected, threw: E.dispatch };
      return { ...expected, value: expect.objectContaining({ ok: true }) };
    }
    case 'switch': {
      if (pre === 'admission') return refusal({ ok: false, reason: 'memory-denied' });
      if (pre) {
        const error = pre === 'dispatch' ? E.dispatch : captureError;
        return refusal({ ok: false, reason: 'publish-failed', error });
      }
      model.entries.set(active!, { ...model.shown });
      model.active = target;
      const reports = reportsOf(post);
      arrive(model, target!, post, reports);
      return { value: { ok: true }, unchanged: false, reports, revisionDelta: 1, holds: 1 };
    }
    case 'activate': {
      if (pre === 'admission') return refusal({ ok: false, reason: 'memory-denied' });
      if (pre) return refusal({ ok: false, reason: 'publish-failed', error: E.dispatch });
      model.active = target;
      const reports = reportsOf(post);
      arrive(model, target!, post, reports);
      return { value: { ok: true }, unchanged: false, reports, revisionDelta: 1, holds: 1 };
    }
    case 'close': {
      if (model.order.length === 1) {
        if (pre === 'dispatch') return thrown(E.dispatch);
        const reports: Error[][] = [];
        const contested = post?.dispatch === true;
        model.order = [];
        model.active = null;
        model.entries.clear();
        if (contested) model.shown.zoom = 1;
        else leave(model, post, reports);
        return {
          value: { ok: true, closedId: ids(active!), activeId: null },
          contested,
          unchanged: false,
          reports,
          revisionDelta: 1,
          holds: 0,
        };
      }
      const neighbour = neighbourOf(model, active!);
      if (!neighbour) return refusal({ ok: false, reason: 'neighbor-failed' });
      if (pre === 'admission') return refusal({ ok: false, reason: 'neighbor-denied' });
      if (pre) return refusal({ ok: false, reason: 'neighbor-failed' });
      model.entries.set(active!, { ...model.shown });
      model.active = neighbour;
      const reports = reportsOf(post);
      arrive(model, neighbour, post, reports);
      const expected: Expected = { unchanged: false, reports, revisionDelta: 1, holds: 1 };
      if (post?.release) {
        model.failed.add(active!);
        return { ...expected, threw: E.release };
      }
      const closedId = ids(active!);
      model.order = model.order.filter((id) => id !== active);
      model.entries.delete(active!);
      return { ...expected, value: { ok: true, closedId, activeId: ids(neighbour) } };
    }
    case 'closeParked': {
      if (post?.release) {
        model.failed.add(target!);
        return { threw: E.release, unchanged: false, reports: [], revisionDelta: 0, holds: 0 };
      }
      const closedId = ids(target!);
      model.order = model.order.filter((id) => id !== target);
      model.entries.delete(target!);
      model.failed.delete(target!);
      return {
        value: { ok: true, closedId, activeId: active === null ? null : ids(active) },
        unchanged: false,
        reports: [],
        revisionDelta: 0,
        holds: 0,
      };
    }
    case 'closeAside': {
      if (pre === 'dispatch') return thrown(E.dispatch);
      model.active = null;
      const reports = reportsOf(post);
      leave(model, post, reports);
      const closedId = ids(active!);
      const expected: Expected = { unchanged: false, reports, revisionDelta: 1, holds: 0 };
      if (post?.release) {
        model.failed.add(active!);
        return { ...expected, value: { ok: false, reason: 'release-failed', error: E.release } };
      }
      model.order = model.order.filter((id) => id !== active);
      model.entries.delete(active!);
      return { ...expected, value: { ok: true, closedId } };
    }
    case 'open':
    case 'mark':
      throw new Error('predicted elsewhere');
  }
}

/* ------------------------------------------------------------------------------------------------------------------------ */
/* Choosing the operation and the fault.                                                                                     */
/* ------------------------------------------------------------------------------------------------------------------------ */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every non-empty choice of failing view steps, each failing before it applies or after. */
const views: Post[] = (() => {
  const modes: (StepFault | undefined)[] = [undefined, 'pre', 'post'];
  const all: Post[] = [];
  for (const transform of modes)
    for (const sampler of modes)
      for (const ruler of modes) {
        if (transform || sampler || ruler) {
          all.push({
            ...(transform ? { transform } : {}),
            ...(sampler ? { sampler } : {}),
            ...(ruler ? { ruler } : {}),
          });
        }
      }
  return all;
})();
const withDispatch: Post[] = [
  { dispatch: true },
  ...views,
  { dispatch: true, sampler: 'post' },
  { dispatch: true, ruler: 'pre' },
];
const releases: Post[] = [{ release: 'before' }, { release: 'after' }];

function faultsFor(kind: Kind, last: boolean): Fault[] {
  const none: Fault = {};
  const capture: Fault[] = [{ pre: 'capture-sampler' }, { pre: 'capture-ruler' }];
  const posts = (list: Post[]): Fault[] => list.map((post) => ({ post }));
  switch (kind) {
    case 'add':
      return [none, none, { pre: 'dispatch' }, ...capture, ...posts(withDispatch)];
    case 'switch':
      return [none, none, { pre: 'dispatch' }, { pre: 'admission' }, ...capture, ...posts(withDispatch)];
    case 'activate':
      return [none, none, { pre: 'dispatch' }, { pre: 'admission' }, ...posts(withDispatch)];
    case 'close':
      return last
        ? [none, { pre: 'dispatch' }, ...posts(views), { post: { dispatch: true } }]
        : [
            none,
            { pre: 'dispatch' },
            { pre: 'admission' },
            ...capture,
            ...posts(withDispatch),
            ...posts(releases),
            { post: { dispatch: true, release: 'before' } },
          ];
    case 'closeParked':
      return [none, none, ...posts(releases)];
    case 'closeAside':
      // The park the store took and then reported as failed stands: reported once, the photo released like any other close.
      return [
        none,
        { pre: 'dispatch' },
        ...posts(withDispatch),
        ...posts(releases),
        { post: { dispatch: true, release: 'before' } },
      ];
    default:
      return [none];
  }
}

/* ------------------------------------------------------------------------------------------------------------------------ */
/* The run.                                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------------ */

const line = (k: number) => ({ start: { x: 0, y: 0 }, end: { x: k, y: 1 } });
const markKey = (mark: Mark) => `zoom=${mark.zoom} ruler=${mark.ruler} sampler=${mark.sampler}`;

function readShown(): Mark {
  injected.reading = true;
  const sampler = captureColorSamplers().samplers;
  const ruler = captureRulerMeasurement().measurement;
  injected.reading = false;
  return {
    zoom: viewStateRef.current.zoom,
    sampler: sampler.length ? sampler[0]!.point.x : null,
    ruler: ruler ? ruler.end.x : null,
  };
}

function snapshot(hook: Hook) {
  const state = live(hook);
  return {
    registry: registry(hook),
    live: `${state.documentId}|${state.hasImage}|${state.hasUnsavedChanges}|${state.documentRevision}|${state.historyIndex}|${state.history.map((entry) => entry.id).join(',')}`,
    ledger: JSON.stringify(ledger.snapshot()),
    shown: markKey(readShown()),
    epochs: `${colorSamplerEpoch()}/${rulerEpoch()}`,
    revision: documentImportRevision(),
    failed: JSON.stringify(registry(hook).sessions.map((s) => workspaceOf(hook).releaseFailed(s.id))),
    reportCalls: consoleError.mock.calls.length,
  };
}

function reportedGroups(from: number): Error[][] {
  const groups: Error[][] = [];
  for (const call of consoleError.mock.calls.slice(from)) {
    const second: unknown = call[1];
    if (second instanceof AggregateError) groups.push(second.errors as Error[]);
    else if (second instanceof Error) groups.push([second]);
  }
  return groups;
}

const tag = (error: unknown) => {
  const known = (Object.keys(E) as (keyof typeof E)[]).find((name) => E[name] === error);
  return known ?? `other:${String(error)}`;
};
const groupTags = (groups: Error[][]) => groups.map((group) => group.map(tag).sort().join('+')).sort();

async function drain() {
  holdFrames = false;
  for (let i = 0; i < 40 && ledger.snapshot().openReservations > 0; i++) {
    await act(async () => {
      for (const frameCallback of frames.splice(0)) frameCallback(0);
      await new Promise<void>((done) => {
        setTimeout(done, 0);
      });
    });
  }
}

async function mount(): Promise<{ hook: Hook; pristine: string }> {
  ledger = new WorkspaceMemoryLedger(1_000_000_000);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  resetColorSamplersForTest();
  resetRulerMeasurementForTest();
  viewStateRef.current = { ...viewStateRef.current, zoom: 1 };
  injected.state = freshInjection();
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
  });
  return { hook, pristine: JSON.stringify(ledger.snapshot()) };
}

type Step = { kind: Kind; target: string | null; fault: Fault };

/** The dispatch each operation's store step goes through, for arming a fault there. */
function dispatchOf(kind: Kind, last: boolean): string {
  if (kind === 'add') return 'REPLACE_DOCUMENT';
  if (kind === 'closeAside') return 'PARK_LIVE_DOCUMENT';
  if (kind === 'close' && last) return 'CLOSE_LIVE_DOCUMENT';
  return 'SWITCH_DOCUMENT';
}

/** Arms the faults of one step and returns what must fire. */
function arm(kind: Kind, fault: Fault, last: boolean): string[] {
  const { pre, post } = fault;
  const state = injected.state;
  const fires: string[] = [];
  if (pre === 'dispatch') {
    state.dispatch.push({ type: dispatchOf(kind, last), when: 'before' });
    fires.push(dispatchOf(kind, last));
  }
  if (pre === 'capture-sampler') {
    state.sampler = { kind: 'capture', when: 'pre' };
    fires.push('sampler');
  }
  if (pre === 'capture-ruler') {
    state.ruler = { kind: 'capture', when: 'pre' };
    fires.push('ruler');
  }
  if (post?.dispatch) {
    state.dispatch.push({ type: dispatchOf(kind, last), when: 'after' });
    fires.push(dispatchOf(kind, last));
  }
  if (post?.transform) {
    state.transform = post.transform;
    fires.push('transform');
  }
  if (post?.sampler) {
    state.sampler = { kind: 'step', when: post.sampler };
    fires.push('sampler');
  }
  if (post?.ruler) {
    state.ruler = { kind: 'step', when: post.ruler };
    fires.push('ruler');
  }
  if (post?.release) {
    state.dispatch.push({ type: 'RELEASE_PARKED_DOCUMENT', when: post.release });
    fires.push('RELEASE_PARKED_DOCUMENT');
  }
  return fires;
}

/** How often each kind of operation met each kind of fault, for the coverage check. */
const stats = new Map<string, number>();

/** Runs the sequence and returns the first disagreement with the model, or null. `trace` collects the steps that ran. */
async function run(seed: number, ops: readonly Op[], trace: Step[]): Promise<string | null> {
  const { hook, pristine } = await mount();
  const model = newModel();
  const sessionOf = (documentId: string) => {
    const found = registry(hook).sessions.find((session) => session.data.documentId === documentId);
    if (!found) throw new Error(`no session for ${documentId}`);
    return found.id;
  };
  const fail = (index: number, step: string, what: string) => `seed ${seed} step ${index} (${step}): ${what}`;
  try {
    for (let index = 0; index < ops.length; index++) {
      const { kind, target, fault } = resolve(model, ops[index]!);
      trace.push({ kind, target, fault });
      const label = `${kind}${target ? ` ${target}` : ''} ${JSON.stringify(fault)}`;
      const flavour = fault.pre
        ? `pre:${fault.pre}`
        : fault.post
          ? `post:${Object.keys(fault.post).join('+')}`
          : 'none';
      stats.set(`${kind} ${flavour}`, (stats.get(`${kind} ${flavour}`) ?? 0) + 1);
      const fresh = `m${seed}-${model.next}`;
      let adoptView = false;

      if (kind === 'mark') {
        const k = ++model.next;
        act(() => {
          viewStateRef.current = { ...viewStateRef.current, zoom: 1 + k / 100 };
          clearColorSamplers();
          addColorSampler({ x: k, y: 0 }, '#000000');
          setRulerMeasurement(line(k));
        });
        model.shown = { zoom: 1 + k / 100, sampler: k, ruler: k };
      } else if (kind === 'open') {
        model.next++;
        const p = payload(fresh, 20 + ((model.next * 37) % 200), model.next % 2 === 1);
        act(() => hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: p }));
        model.order = [fresh];
        model.active = fresh;
        model.expectedFacts.set(fresh, factsOfPayload(p));
      } else {
        const last = model.order.length === 1;
        const activeDocument = model.active;
        // A refusing admission: leave less than a switch needs. The ballast is counted in both snapshots.
        let ballast: { fail: () => void } | null = null;
        if (fault.pre === 'admission') {
          const granted = ledger.tryReserve(0, ledger.snapshot().availableBytes - 8);
          if (!granted.ok) return fail(index, label, 'could not set up a refusing ledger');
          ballast = granted.reservation;
        }
        const baseline = snapshot(hook);
        const reportsFrom = consoleError.mock.calls.length;
        const wantFired = arm(kind, fault, last);
        holdFrames = true;
        const expected = predict(model, kind, target, fault, sessionOf, fresh);
        const created =
          kind === 'add' ? payload(fresh, 20 + (((model.next + 1) * 37) % 200), (model.next + 1) % 2 === 1) : null;
        if (kind === 'add') model.next++;
        if (created && !expected.unchanged) model.expectedFacts.set(fresh, factsOfPayload(created));
        adoptView = expected.contested === true;

        let value: unknown;
        let thrown: unknown;
        const workspace = workspaceOf(hook);
        await act(async () => {
          try {
            if (kind === 'add') value = workspace.addPhoto({ label: `${fresh}.png`, payload: created! });
            else if (kind === 'switch') value = await workspace.workspace.switchTo(sessionOf(target!));
            else if (kind === 'activate') value = await workspace.activateFromShell(sessionOf(target!));
            else if (kind === 'close')
              value = await workspace.closePhoto(sessionOf(activeDocument!), async () => 'discard');
            else if (kind === 'closeParked')
              value = await workspace.closePhoto(sessionOf(target!), async () => 'discard');
            else value = workspace.closeActiveWithoutNeighbor(sessionOf(activeDocument!));
          } catch (error) {
            thrown = error;
          }
        });

        const after = snapshot(hook);
        const groups = reportedGroups(reportsFrom);
        if (expected.contested) {
          const tags = [...(thrown ? [tag(thrown)] : []), ...groupTags(groups)];
          if (tags.join() !== 'dispatch') return fail(index, label, `the dispatch fault surfaced as [${tags.join()}]`);
        } else {
          if (expected.threw) {
            if (thrown !== expected.threw) {
              return fail(
                index,
                label,
                `expected the throw ${tag(expected.threw)}, got ${String(thrown)} / ${JSON.stringify(value)}`
              );
            }
          } else {
            if (thrown !== undefined) return fail(index, label, `unexpected throw ${String(thrown)}`);
            try {
              expect(value).toEqual(expected.value);
            } catch (error) {
              const said = (error as Error).message.split('\n')[0];
              return fail(
                index,
                label,
                `result ${JSON.stringify(value)} differs from ${JSON.stringify(expected.value)}: ${said}`
              );
            }
          }
          const got = groupTags(groups);
          const want = groupTags(expected.reports);
          if (got.join('|') !== want.join('|')) {
            return fail(index, label, `reported [${got.join('|')}] expected [${want.join('|')}]`);
          }
        }
        if (injected.state.fired.slice().sort().join() !== wantFired.slice().sort().join()) {
          const armed = wantFired.join();
          return fail(
            index,
            label,
            `faults that fired [${injected.state.fired.join()}] differ from the ones armed [${armed}]`
          );
        }
        injected.state = freshInjection();
        ballast?.fail();

        // A fault before acceptance changes nothing at all.
        if (expected.unchanged) {
          for (const key of ['live', 'shown', 'epochs', 'revision', 'failed', 'reportCalls'] as const) {
            if (String(after[key]) !== String(baseline[key])) {
              return fail(index, label, `changed ${key}: ${String(baseline[key])} -> ${String(after[key])}`);
            }
          }
          if (after.registry !== baseline.registry) return fail(index, label, 'the registry object changed');
          if (after.ledger !== baseline.ledger) {
            return fail(index, label, `the ledger changed: ${baseline.ledger} -> ${after.ledger}`);
          }
        }
        if (after.revision - baseline.revision !== expected.revisionDelta) {
          const moved = after.revision - baseline.revision;
          return fail(index, label, `the import counter moved by ${moved}, expected ${expected.revisionDelta}`);
        }
        // The memory is held until the paint, and back after it.
        const held = ledger.snapshot().openReservations;
        if (held !== expected.holds) {
          return fail(index, label, `${held} reservation(s) held before the paint, expected ${expected.holds}`);
        }
        await drain();
        const drained = JSON.stringify(ledger.snapshot());
        if (drained !== pristine)
          return fail(index, label, `memory not back after the paint: ${drained} vs ${pristine}`);
      }

      if (adoptView) {
        // Not pinned down by the stated behaviour: continue from what is on screen.
        const { sampler, ruler } = readShown();
        model.shown = { zoom: model.shown.zoom, sampler, ruler };
      }
      const wrong = compare(hook, model);
      if (wrong) return fail(index, label, wrong);
    }
    return null;
  } finally {
    await drain();
    hook.unmount();
    setExportMemoryPolicy(null);
    for (let n = 0; n < 400; n++) getAssetRegistry().disposeDocument(`m${seed}-${n}`);
    resetColorSamplersForTest();
    resetRulerMeasurementForTest();
  }
}

function compare(hook: Hook, model: Model): string | null {
  const snap = registry(hook);
  const named = snap.sessions.map((session) => session.data.documentId);
  if (named.join() !== model.order.join()) return `sessions [${named.join()}] expected [${model.order.join()}]`;
  if (new Set(named).size !== named.length) return `a photo has two sessions: [${named.join()}]`;
  const activeDocument = snap.sessions.find((session) => session.id === snap.activeId)?.data.documentId ?? null;
  if (activeDocument !== model.active) return `registry active ${activeDocument} expected ${model.active}`;
  const state = live(hook);
  if (model.active === null) {
    if (state.hasImage) return `registry has no active photo but the store shows ${state.documentId}`;
  } else {
    if (state.documentId !== model.active) return `store live ${state.documentId}, registry active ${model.active}`;
    if (facts(state) !== model.expectedFacts.get(model.active)) {
      return `the live photo's content is not ${model.active}'s`;
    }
  }
  for (const session of snap.sessions) {
    const { data } = session;
    if (session.id === snap.activeId) {
      if (!('live' in data) || data.live !== true) return `active session ${data.documentId} is not a live slot`;
    } else if ('live' in data) {
      return `parked session ${data.documentId} holds a live slot`;
    } else if (facts(data) !== model.expectedFacts.get(data.documentId)) {
      return `parked slice ${data.documentId} holds other content`;
    }
    const failed = workspaceOf(hook).releaseFailed(session.id);
    if (failed !== model.failed.has(data.documentId)) return `release flag of ${data.documentId} is ${failed}`;
  }
  const shown = readShown();
  if (markKey(shown) !== markKey(model.shown)) return `view shows ${markKey(shown)} expected ${markKey(model.shown)}`;
  return null;
}

/** Chooses what the next operation is from the model's state, so that every operation applies. */
function resolve(model: Model, op: Op): Step {
  const { order, active } = model;
  const parked = order.filter((id) => id !== active);
  const switchable = parked.filter((id) => !model.failed.has(id));
  const candidates: Kind[] = [];
  if (order.length === 0) candidates.push('open');
  else if (active === null) {
    if (switchable.length) candidates.push('activate', 'activate');
    candidates.push('closeParked');
  } else if (order.length === 1) {
    // One photo: mostly grow the workspace, so that the others have something to work on.
    candidates.push('mark', 'add', 'add', 'add', 'add', 'close');
  } else {
    candidates.push('mark', 'add', 'close', 'close');
    if (switchable.length) candidates.push('switch', 'switch', 'switch', 'switch', 'closeAside');
    if (parked.length) candidates.push('closeParked');
    if (order.length >= 5) candidates.splice(candidates.indexOf('add'), 1);
  }
  const kind = op.force?.kind ?? candidates[op.pick % candidates.length]!;
  let target: string | null = null;
  if (kind === 'switch' || kind === 'activate') target = switchable[(op.pick >> 3) % switchable.length]!;
  if (kind === 'closeParked') {
    const pool = active === null ? order : parked;
    target = pool[(op.pick >> 3) % pool.length]!;
  }
  const faults = faultsFor(kind, order.length === 1);
  let fault = op.force?.fault ?? faults[op.roll % faults.length]!;
  // With every other photo unfinished there is no neighbour, so no fault could fire on the way there.
  if (kind === 'close' && order.length > 1 && !neighbourOf(model, active!)) fault = {};
  return { kind, target, fault };
}

function makeOps(seed: number, length: number): Op[] {
  const random = mulberry32(seed * 7919 + 13);
  return Array.from({ length }, () => ({
    pick: Math.floor(random() * 1_000_000),
    roll: Math.floor(random() * 1_000_000),
  }));
}

/** Drops operations while the sequence still disagrees in the same way. */
async function shrink(seed: number, ops: Op[], first: string): Promise<{ message: string; trace: Step[] }> {
  let best = ops;
  let message = first;
  const category = (text: string) => (text.split('): ')[1] ?? text).replace(/[0-9]+/g, 'N').slice(0, 40);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < best.length; i++) {
      const candidate = best.filter((_, index) => index !== i);
      const found = await run(seed, candidate, []);
      if (found !== null && category(found) === category(message)) {
        best = candidate;
        message = found;
        changed = true;
        i--;
      }
    }
  }
  const trace: Step[] = [];
  await run(seed, best, trace);
  return { message, trace };
}

const SEEDS = Number(process.env.WORKSPACE_MODEL_SEEDS ?? 24);
const BASE = Number(process.env.WORKSPACE_MODEL_SEED_BASE ?? 1);
const LENGTH = Number(process.env.WORKSPACE_MODEL_LENGTH ?? 12);
const CHUNK = 12;

describe('workspace operations with injected faults, against an independent model', () => {
  const chunks = Array.from({ length: Math.ceil(SEEDS / CHUNK) }, (_, i) => i);
  it.each(chunks)(
    'seeded sequences, chunk %i',
    async (chunk) => {
      const found: string[] = [];
      for (let n = chunk * CHUNK; n < Math.min(SEEDS, (chunk + 1) * CHUNK); n++) {
        const seed = BASE + n;
        const ops = makeOps(seed, LENGTH);
        const message = await run(seed, ops, []);
        if (message === null) continue;
        const small = await shrink(seed, ops, message);
        const steps = small.trace.map((s) => `${s.kind}${s.target ? `(${s.target})` : ''} ${JSON.stringify(s.fault)}`);
        found.push(`${small.message}\n  minimal sequence: ${steps.join(' ; ')}`);
      }
      expect(found).toEqual([]);
    },
    600_000
  );

  it('prints which operations met which faults when asked', () => {
    if (process.env.WORKSPACE_MODEL_STATS) {
      const lines = [...stats].sort().map(([key, count]) => `${count} ${key}`);
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    expect(stats.size).toBeGreaterThan(0);
  });
});

/** One scripted sequence per path and combination of failing steps: the model judges each. */
describe('closing a photo while view steps fail', () => {
  const combos = views;
  const forced = (kind: Kind, post?: Post): Op => ({ pick: 0, roll: 0, force: { kind, fault: post ? { post } : {} } });
  const open = forced('open');
  const add = forced('add');
  const mark = forced('mark');
  const paths: [string, (post: Post) => Op[]][] = [
    ['closing with a neighbour', (post) => [open, mark, add, forced('close', post)]],
    ['closing without a neighbour', (post) => [open, mark, add, forced('closeAside', post)]],
    ['closing the only photo', (post) => [open, mark, forced('close', post)]],
  ];
  const cases = paths.flatMap(([name, script]) => combos.map((post) => [name, post, script(post)] as const));
  it.each(cases)('%s, with %j failing', async (_name, _post, script) => {
    expect(await run(1, script, [])).toBeNull();
  });
});
