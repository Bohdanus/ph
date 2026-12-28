import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  HIDE_LAYER_ACTION,
  MERGE_ACTION,
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REMOVE_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  RENAME_LAYER_ACTION,
  REORDER_ACTION,
  SHOW_LAYER_ACTION,
  TOOL_ACTION,
} from '../../util/constants.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerOperationArgs, LayerSource, LayersRecord, ToolLayerSource } from '../layer-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { getSortedLayersArray } from '../layer-utils.ts';
import { updateHistoryTimeline } from '../history-timeline.ts';
import { createMockCanvasContext } from '../../test/setup.ts';

const devicePixelRatioMock = vi.hoisted(() => ({ value: 1 }));

vi.mock('../../hooks/useDevicePixelRatio.ts', () => ({
  useDevicePixelRatio: vi.fn(() => devicePixelRatioMock.value),
}));

/**
 * What this file's store mock is NOT evidence for.
 *
 * `createDispatch` re-implements the `APPLY_HISTORY_REPLAY` projection in eight
 * lines of test code. It cannot detect that the real reducer ignores a field,
 * mis-orders a projection, or reconverts differently, so the assertions below
 * are evidence of exactly one thing: what `useHistory` dispatches.
 *
 * Exclusions — no assertion in this file may be cited as proof of:
 *
 * 1. anything about what the STORE does with the payload — only what the hook
 *    dispatches is in scope;
 * 2. durable state, in any form — the mock has no durable projection at all;
 * 3. `hasUnsavedChanges` transitions in the real reducer — the mock mirrors the
 *    compensation flag only; the provider-level proof lives in StoreContext tests;
 * 4. selection projection through the reducer — the assertion that reads
 *    `selections` back out of `storeStateMock` reads state the mock just wrote
 *    from the same payload, so it is a tautology. The dispatch payload is the
 *    assertion; the state read is a tautology;
 * 5. asset-retirement or presentation-scope effects.
 *
 * `branchRevision` is deliberately NOT an exclusion: the mock reads it from the
 * payload, which is what the real projection does, so it is faithful on that
 * field.
 *
 * Where a real provider is mandatory, and therefore not here: every durable
 * assertion, and the reducer's own `APPLY_HISTORY_REPLAY` arm.
 */
const historyPresentationEvents = vi.hoisted(() => [] as string[]);
const historyReplayAttemptState = vi.hoisted(() => ({
  value: 0,
  pending: false,
  pendingDocumentId: null as string | null,
  pendingDocumentRevision: null as number | null,
}));

const storeStateMock = vi.hoisted(() => ({
  canvasRef: { current: null as HTMLCanvasElement | null },
  history: [] as HistoryItem[],
  historyIndex: -1,
  layers: {} as LayersRecord,
  deletedLayers: {},
  activeLayerId: null as string | null,
  totalSize: { width: 128, height: 64 },
  documentFrame: null as DocumentFrame | null,
  selections: [] as Array<{
    id: string;
    isActive: boolean;
    points: [];
    pos: { x: number; y: number; width: number; height: number };
  }>,
  activeSelectionId: null as string | null,
  branchRevision: 0,
  documentId: 'document-1',
  documentRevision: 0,
  hasUnsavedChanges: false,
  clearPreviewLayers: vi.fn(() => {
    historyPresentationEvents.push('preview-clear');
  }),
  publishDurableNavigationPresentation: undefined as
    | ((
        attemptId: number
      ) => Promise<
        | { status: 'stale'; reason: 'stale'; cursor: number }
        | { status: 'legacy-fallback'; reason: 'stale'; cursor: number }
      >)
    | undefined,
  beginHistoryReplayPresentation: vi.fn((documentId: string, documentRevision: number) => {
    historyReplayAttemptState.value += 1;
    historyReplayAttemptState.pending = true;
    historyReplayAttemptState.pendingDocumentId = documentId;
    historyReplayAttemptState.pendingDocumentRevision = documentRevision;
    historyPresentationEvents.push('begin');
    return historyReplayAttemptState.value;
  }),
  isHistoryReplayPresentationCurrent: vi.fn(
    (attemptId: number) => historyReplayAttemptState.pending && attemptId === historyReplayAttemptState.value
  ),
  hasPendingHistoryReplayPresentation: vi.fn(
    (documentId: string, documentRevision: number) =>
      historyReplayAttemptState.pending &&
      historyReplayAttemptState.pendingDocumentId === documentId &&
      historyReplayAttemptState.pendingDocumentRevision === documentRevision
  ),
  cancelHistoryReplayPresentation: vi.fn((attemptId: number) => {
    if (attemptId === historyReplayAttemptState.value) {
      historyReplayAttemptState.pending = false;
      historyReplayAttemptState.pendingDocumentId = null;
      historyReplayAttemptState.pendingDocumentRevision = null;
    }
  }),
  finalizeHistoryReplayPresentation: vi.fn((token: { attemptId: number }) => {
    historyPresentationEvents.push('finalize');
    if (token.attemptId !== historyReplayAttemptState.value || !historyReplayAttemptState.pending) return false;
    historyReplayAttemptState.pending = false;
    historyReplayAttemptState.pendingDocumentId = null;
    historyReplayAttemptState.pendingDocumentRevision = null;
    return true;
  }),
}));

const dispatchMock = vi.hoisted(() => vi.fn());
const commitDirtyToolMock = vi.hoisted(() => vi.fn(() => ({})));

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [storeStateMock, dispatchMock],
}));

// This suite calls `useHistory()` directly against a deliberately mocked store,
// rather than rendering a React hook tree. Keep the unrelated layer hook behind
// a boundary; real StoreProvider commit behavior is covered in useLayer.text.
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({ commitDirtyTool: commitDirtyToolMock }),
}));

const { useHistory, clearUndoRedoTimings, getUndoRedoTimingStats } = await import('../useHistory.ts');

// The renderer now stages every presentation on a canvas created through
// document.createElement, so a failing publication must be simulated through the
// module boundary rather than through the visible canvas context.
const rendererControl = vi.hoisted(() => ({
  drawCalls: [] as Array<{
    canvas: HTMLCanvasElement;
    layers: readonly Layer[];
    frame: DocumentFrame;
    requireVisibleLayerBitmaps: boolean;
  }>,
  result: null as boolean | null,
  failure: null as unknown,
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    drawLayersToCanvas: (
      canvas: HTMLCanvasElement,
      layers: readonly Layer[],
      frame: DocumentFrame,
      silentMissingLayerIds?: ReadonlySet<string>,
      backingScale = 1,
      requireVisibleLayerBitmaps = false
    ) => {
      rendererControl.drawCalls.push({ canvas, layers, frame, requireVisibleLayerBitmaps });
      historyPresentationEvents.push('draw');
      if (rendererControl.failure !== null) throw rendererControl.failure;
      return (
        rendererControl.result ??
        actual.drawLayersToCanvas(
          canvas,
          layers,
          frame,
          silentMissingLayerIds,
          backingScale,
          requireVisibleLayerBitmaps
        )
      );
    },
  };
});

const replayControl = vi.hoisted(() => ({
  failure: null as unknown,
  replayCount: 0,
  // The conversion inputs, so an assertion can pin what the whole-timeline
  // rebuild was asked to convert rather than only what it published. `readonly`
  // because `replayHistory` takes its timeline that way.
  calls: [] as Array<{ entries: readonly HistoryItem[]; targetIndex: number }>,
}));

vi.mock('../history-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-replay.ts')>();
  return {
    ...actual,
    replayHistory: (...args: Parameters<typeof actual.replayHistory>) => {
      replayControl.replayCount += 1;
      replayControl.calls.push({ entries: args[0], targetIndex: args[1] });
      if (replayControl.failure !== null) throw replayControl.failure;
      return actual.replayHistory(...args);
    },
  };
});

const canvasContexts: CanvasRenderingContext2D[] = [];
// Every 2D context the file's `OffscreenCanvas` mock hands out, so a test can read back the
// draw a replay made into its own staging surface rather than only what the processor was
// afterwards handed.
const offscreenContexts: CanvasRenderingContext2D[] = [];

// Capture dimensions while the staged input is still live.
function observeStagedShapeInput(processed: OffscreenCanvas) {
  const snapshot = vi.fn();
  const processor = vi.spyOn(toolProcessors.shape, 'imageProcessor').mockImplementation((input) => {
    if (!('bitmap' in input)) throw new Error('Expected a staged bitmap');
    snapshot({ ...input, bitmap: { width: input.bitmap.width, height: input.bitmap.height } });
    return () => [processed];
  });
  return { processor, snapshot };
}

// vi.restoreAllMocks() in beforeEach also drops the global canvas context stub
// installed by src/test/setup.ts, so every test re-installs it before rendering.
function installCanvasContextStub() {
  canvasContexts.length = 0;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext(this: HTMLCanvasElement) {
    const context = createMockCanvasContext(this) as unknown as CanvasRenderingContext2D;
    canvasContexts.push(context);
    return context;
  });
}

function contextFor(canvas: HTMLCanvasElement | null) {
  return [...canvasContexts].reverse().find((context) => (context.canvas as unknown) === canvas);
}

function drawImageCallsFor(source: unknown) {
  return canvasContexts.flatMap((context) =>
    vi.mocked(context.drawImage).mock.calls.filter((call) => call[0] === source)
  );
}

type DispatchedAction = {
  type: string;
  payload?: {
    status?: string;
    diagnostics?: Record<string, unknown>[];
    updates?: Record<string, unknown>;
    timeline?: { entries: HistoryItem[]; cursor: number; branchRevision: number };
  };
};

function dispatchedActions(): DispatchedAction[] {
  return dispatchMock.mock.calls.map((call) => call[0] as DispatchedAction);
}

function dispatchedTypes(): string[] {
  return dispatchedActions().map((action) => action.type);
}

function createLayerSource(isBedrock = true) {
  return {
    kind: 'blank' as const,
    color: '#ffffff',
    opacity: 1,
    isBedrock,
    size: { width: 128, height: 64 },
  };
}

function createHistory(sourceIn: 'layerSource' | 'args'): HistoryItem[] {
  const source = createLayerSource();
  const firstItemBase: HistoryItem = {
    id: 'h-1',
    layerId: 'layer-1',
    actionName: NEW_LAYER_ACTION,
  };

  const firstItem =
    sourceIn === 'layerSource' ? { ...firstItemBase, layerSource: source } : { ...firstItemBase, args: source };

  return [
    firstItem,
    {
      id: 'h-2',
      layerId: 'layer-1',
      actionName: RENAME_LAYER_ACTION,
      args: { name: 'Layer 1' },
    },
  ] as HistoryItem[];
}

function makeReplayLayer(id: string, order: number, bitmap: ImageBitmap): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
  };
}

function resetStoreState(history: HistoryItem[]) {
  historyReplayAttemptState.value = 0;
  historyReplayAttemptState.pending = false;
  historyReplayAttemptState.pendingDocumentId = null;
  historyReplayAttemptState.pendingDocumentRevision = null;
  Object.assign(storeStateMock, {
    canvasRef: { current: document.createElement('canvas') },
    history,
    historyIndex: history.length - 1,
    documentId: 'document-1',
    documentRevision: 0,
    layers: {},
    deletedLayers: {},
    activeLayerId: null,
    totalSize: { width: 128, height: 64 },
    documentFrame: null,
    selections: [],
    activeSelectionId: null,
    branchRevision: 0,
    hasUnsavedChanges: false,
    getCurrentState: () => storeStateMock,
    publishDurableNavigationPresentation: undefined,
    beginHistoryReplayPresentation: vi.fn((documentId: string, documentRevision: number) => {
      historyReplayAttemptState.value += 1;
      historyReplayAttemptState.pending = true;
      historyReplayAttemptState.pendingDocumentId = documentId;
      historyReplayAttemptState.pendingDocumentRevision = documentRevision;
      historyPresentationEvents.push('begin');
      return historyReplayAttemptState.value;
    }),
    isHistoryReplayPresentationCurrent: vi.fn(
      (attemptId: number) => historyReplayAttemptState.pending && attemptId === historyReplayAttemptState.value
    ),
    hasPendingHistoryReplayPresentation: vi.fn(
      (documentId: string, documentRevision: number) =>
        historyReplayAttemptState.pending &&
        historyReplayAttemptState.pendingDocumentId === documentId &&
        historyReplayAttemptState.pendingDocumentRevision === documentRevision
    ),
    cancelHistoryReplayPresentation: vi.fn((attemptId: number) => {
      if (attemptId === historyReplayAttemptState.value) {
        historyReplayAttemptState.pending = false;
        historyReplayAttemptState.pendingDocumentId = null;
        historyReplayAttemptState.pendingDocumentRevision = null;
      }
    }),
    finalizeHistoryReplayPresentation: vi.fn((token: { attemptId: number }) => {
      historyPresentationEvents.push('finalize');
      if (token.attemptId !== historyReplayAttemptState.value || !historyReplayAttemptState.pending) return false;
      historyReplayAttemptState.pending = false;
      historyReplayAttemptState.pendingDocumentId = null;
      historyReplayAttemptState.pendingDocumentRevision = null;
      return true;
    }),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createDispatch() {
  return vi.fn((action: { type: string; payload: unknown }) => {
    if (action.type === 'APPLY_HISTORY_REPLAY') {
      historyPresentationEvents.push('replay-dispatch');
      const payload = action.payload as {
        updates: Record<string, unknown>;
        timeline: { entries: HistoryItem[]; cursor: number; branchRevision: number };
        preserveHasUnsavedChanges?: boolean;
      };
      Object.assign(storeStateMock, payload.updates, {
        history: [...payload.timeline.entries],
        historyIndex: payload.timeline.cursor,
        branchRevision: payload.timeline.branchRevision,
        hasUnsavedChanges: payload.preserveHasUnsavedChanges
          ? (payload.updates.hasUnsavedChanges ?? storeStateMock.hasUnsavedChanges)
          : true,
      });
    } else if (action.type === 'COMMIT_DOCUMENT_EDIT') {
      historyPresentationEvents.push('edit-dispatch');
      const payload = action.payload as { updates: Record<string, unknown>; historyItem: HistoryItem };
      const timeline = updateHistoryTimeline(
        {
          entries: storeStateMock.history,
          cursor: storeStateMock.historyIndex,
          branchRevision: storeStateMock.branchRevision,
        },
        { type: 'append', entry: payload.historyItem }
      );
      Object.assign(storeStateMock, payload.updates, {
        history: [...timeline.entries],
        historyIndex: timeline.cursor,
        branchRevision: timeline.branchRevision,
        hasUnsavedChanges: true,
      });
    } else if (action.type === 'SET_DURABLE_STATUS') {
      historyPresentationEvents.push('status-dispatch');
    }
  });
}

describe('useHistory undo replay', () => {
  beforeAll(() => {
    class MockOffscreenCanvas {
      width: number;
      height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        // The full mock context rather than the three drawing fields this used to expose:
        // replaying a layer that carries a retained affine rasterizes it through
        // `drawEvaluatedPresentation` in `replayProcessorInput`, which needs `save`,
        // `transform` and `drawImage` to exist at all.
        const context = createMockCanvasContext(this) as unknown as CanvasRenderingContext2D;
        offscreenContexts.push(context);
        return context;
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (bitmap: { width: number; height: number }) => {
        if (!bitmap) throw new Error('Missing bitmap source');
        return { width: bitmap.width, height: bitmap.height, close: vi.fn() };
      })
    );
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    dispatchMock.mockReset();
    rendererControl.drawCalls.length = 0;
    rendererControl.result = null;
    rendererControl.failure = null;
    replayControl.failure = null;
    replayControl.replayCount = 0;
    replayControl.calls = [];
    devicePixelRatioMock.value = 1;
    historyPresentationEvents.length = 0;
    installCanvasContextStub();
    offscreenContexts.length = 0;
  });

  it('undoes history when NEW_LAYER source is stored in layerSource', () => {
    resetStoreState(createHistory('layerSource'));
    const dispatch = createDispatch();
    dispatchMock.mockImplementation(dispatch);

    const { undo } = useHistory();

    expect(() => undo()).not.toThrow();
    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'APPLY_HISTORY_REPLAY',
      })
    );
  });

  it('keeps compatibility with history where NEW_LAYER source is stored in args', () => {
    resetStoreState(createHistory('args'));
    const dispatch = createDispatch();
    dispatchMock.mockImplementation(dispatch);

    const { undo } = useHistory();

    expect(() => undo()).not.toThrow();
    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'APPLY_HISTORY_REPLAY',
      })
    );
  });

  function setup(history = createHistory('layerSource')) {
    resetStoreState(history);
    const dispatch = createDispatch();
    dispatchMock.mockImplementation(dispatch);
    return { state: storeStateMock, dispatch };
  }

  /**
   * A commit that lands on a cursor with redo entries behind it is the only way this timeline
   * ever branches, and `useHistory` cannot cause one: it exposes no `addHistoryEntry`, and the
   * append is the reducer's single-writer path. So the commit is fed through the same
   * `createDispatch` fake the rest of this file uses, which runs the real `updateHistoryTimeline`
   * — and the test is titled for what it actually exercises, the append contract, rather than for
   * a hook call that no longer exists.
   */
  function commitAndBranch() {
    const { state } = setup();
    state.historyIndex = 0;
    dispatchMock({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        historyItem: { id: 'h-branch', layerId: 'layer-1', actionName: RENAME_LAYER_ACTION, args: { name: 'Branch' } },
      },
    });
    return state;
  }

  it('discards the redo entries and bumps the branch revision when a commit lands on a cursor with redo behind it', () => {
    const state = commitAndBranch();

    expect(state.history.map((entry) => entry.id)).toEqual(['h-1', 'h-branch']);
    expect(state.history[1]).not.toHaveProperty('imagePromise');
    expect(state.historyIndex).toBe(1);
    expect(state.branchRevision).toBe(1);
  });

  it('carries the branched timeline and its revision into every replay the hook dispatches afterwards', () => {
    const state = commitAndBranch();
    const branchedEntries = state.history.map((entry) => entry.id);
    dispatchMock.mockClear();

    useHistory().undo();

    // The branch belongs to the store, so the hook can only forward what it read. An action
    // carrying the pre-branch cursor, a revision left at 0, or the pre-branch entries would let
    // the next commit branch off a position the user has already undone.
    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'APPLY_HISTORY_REPLAY',
      payload: expect.objectContaining({
        timeline: {
          entries: expect.any(Array),
          cursor: 0,
          branchRevision: 1,
        },
      }),
    });
    const undone = dispatchedActions()[0].payload as unknown as {
      timeline: { entries: HistoryItem[] };
    };
    expect(undone.timeline.entries.map((entry) => entry.id)).toEqual(branchedEntries);
    expect(state.historyIndex).toBe(0);

    useHistory().redo();

    // Redo walks the same branched timeline, and the revision is not consumed by navigation: a
    // revision that reset on the way back would let two different timelines share a number.
    expect(dispatchedActions().at(-1)).toMatchObject({
      type: 'APPLY_HISTORY_REPLAY',
      payload: { timeline: { cursor: 1, branchRevision: 1 } },
    });
    expect(state.branchRevision).toBe(1);
  });

  it.each([NEW_LAYER_ACTION, TOOL_ACTION] as const)('restores tool-created layers recorded as %s', (actionName) => {
    const canvas = new OffscreenCanvas(20, 30);
    vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [canvas, { width: 20, height: 30 }]);
    const source = {
      kind: 'tool',
      args: { toolName: 'shape' },
      pos: { x: 5, y: 10, width: 20, height: 30 },
    } as ToolLayerSource & { pos: { x: number; y: number; width: number; height: number } };
    const { state } = setup([
      createHistory('layerSource')[0],
      { id: 'tool', layerId: 'shape', actionName, layerSource: source },
    ]);
    state.activeLayerId = 'shape';
    useHistory().undo();
    expect(state.layers.shape).toBeUndefined();
    expect(state.activeLayerId).toBe('layer-1');
    useHistory().redo();
    expect(state.layers.shape.pos).toEqual(source.pos);
    expect(state.layers.shape.tmpCanvas).toBe(canvas);
    expect(state.historyIndex).toBe(1);
  });

  it('rebuilds tool-created history layers at the current device pixel ratio', async () => {
    const canvas = new OffscreenCanvas(20, 30);
    const pos = { x: 5, y: 10, width: 20, height: 30 };
    const source = {
      kind: 'tool',
      args: { toolName: 'shape' },
      pos,
    } as ToolLayerSource & { pos: typeof pos };
    const processor = vi
      .spyOn(toolProcessors.shape, 'imageProcessor')
      .mockReturnValue(() => [canvas, { width: 20, height: 30 }]);
    const history = [
      createHistory('layerSource')[0],
      { id: 'tool', layerId: 'shape', actionName: NEW_LAYER_ACTION, layerSource: source },
    ] as HistoryItem[];
    resetStoreState(history);
    dispatchMock.mockImplementation(createDispatch());
    devicePixelRatioMock.value = 2;

    await useHistory().resetHistoryTo(1);

    expect(processor).toHaveBeenCalledWith({ size: pos, backingScale: 2 });
    expect(storeStateMock.layers.shape.tmpCanvas).toBe(canvas);
  });

  it('replays a tool layer at its recorded backing scale after the active DPR changes', async () => {
    const canvas = new OffscreenCanvas(40, 60);
    const pos = { x: 5, y: 10, width: 20, height: 30 };
    const source: ToolLayerSource & { pos: typeof pos } = {
      kind: 'tool',
      args: { toolName: 'shape' } as ToolLayerSource['args'],
      pos,
      backingScale: 2,
    };
    const processor = vi
      .spyOn(toolProcessors.shape, 'imageProcessor')
      .mockReturnValue(() => [canvas, { width: 20, height: 30 }]);
    const history = [
      createHistory('layerSource')[0],
      { id: 'tool', layerId: 'shape', actionName: NEW_LAYER_ACTION, layerSource: source },
    ] as HistoryItem[];
    resetStoreState(history);
    dispatchMock.mockImplementation(createDispatch());
    devicePixelRatioMock.value = 1;

    await useHistory().resetHistoryTo(1);

    expect(processor).toHaveBeenLastCalledWith({ size: pos, backingScale: 2 });
    expect(storeStateMock.layers.shape.tmpCanvas).toBe(canvas);
  });

  it.each([NEW_LAYER_ACTION, MERGE_ACTION] as const)(
    'replays image sources for %s without saving null canvases',
    (actionName) => {
      const bitmap = { width: 40, height: 20 } as ImageBitmap;
      const { state } = setup([
        createHistory('layerSource')[0],
        {
          id: 'image',
          layerId: 'image',
          actionName,
          layerSource: { kind: 'image', bitmap, isBedrock: true, size: { width: 40, height: 20 } },
        },
      ]);
      useHistory().resetHistoryTo(1);
      expect(state.layers.image.bitmap).toBe(bitmap);
      // The replayed layer is drawn on the staging canvas first and only then
      // composited onto the visible canvas.
      expect(drawImageCallsFor(bitmap)).toEqual([[bitmap, 0, 0, 40, 20]]);
      const visibleContext = contextFor(state.canvasRef.current);
      // The DOCUMENT keeps the frame the initial entry established — 128x64, from
      // `resetStoreState`'s `totalSize` and `createHistory('layerSource')[0]`'s own
      // bedrock source. An imported image appended at cursor 1 is a layer commit, not
      // a document-size authority: only the initial entry's bedrock source can set the frame, so replaying past it
      // must not resize the canvas to the bitmap's 40x20. Only `documentSource` and an
      // explicit `SET_DOCUMENT_FRAME` may do that, and a replace-document import is
      // already a single-entry history whose bedrock sits at index 0.
      expect(visibleContext?.clearRect).toHaveBeenCalledWith(0, 0, 128, 64);
      expect(visibleContext?.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0);
      // An image source is replayed BY REFERENCE: `createLayerSource` assigns
      // `layer.bitmap = source.bitmap` and never builds a canvas for it
      // (`layer-utils.ts:203-204`), and no replay path materializes one. So the
      // replayed raster layer carries the imported bitmap and no `tmpCanvas` at all,
      // which is what "without saving null canvases" claims. The bedrock blank layer
      // is the control that makes it a real assertion rather than a vacuous one: it
      // DOES get a cache, sized from its own source's 128x64.
      expect(state.layers.image.tmpCanvas).toBeNull();
      if (actionName === MERGE_ACTION) {
        expect(Object.keys(state.layers)).toEqual(['image']);
      } else {
        const bedrockCache = state.layers['layer-1'].tmpCanvas;
        expect(bedrockCache).not.toBeNull();
        expect(bedrockCache && { width: bedrockCache.width, height: bedrockCache.height }).toEqual({
          width: 128,
          height: 64,
        });
      }
    }
  );

  it('passes imported bitmaps to raster tool replay without persisting a cache', async () => {
    const bitmap = { width: 40, height: 20 } as ImageBitmap;
    const canvas = new OffscreenCanvas(40, 20);
    const processor = vi
      .spyOn(toolProcessors.shape, 'imageProcessor')
      .mockReturnValue(() => [canvas, { x: 12, y: 0, width: 40, height: 20 }]);
    const { state } = setup([
      {
        id: 'image',
        layerId: 'image',
        actionName: NEW_LAYER_ACTION,
        layerSource: { kind: 'image', bitmap, isBedrock: true, size: { width: 40, height: 20 } },
      },
      {
        id: 'edit',
        layerId: 'image',
        actionName: TOOL_ACTION,
        args: { toolName: 'shape' },
      },
    ]);
    useHistory().resetHistoryTo(1);
    expect(processor).toHaveBeenCalledWith({
      bitmap,
      size: expect.objectContaining({ width: 40 }),
      layerOrigin: { x: 0, y: 0 },
      layerExtent: { width: 40, height: 20 },
    });
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(state.layers.image.tmpCanvas).toBe(canvas);
    expect(state.layers.image.pos.x).toBe(12);
  });

  it('replays a tool entry for a layer carrying an affine at its evaluated extent, not at layer.pos', () => {
    const bitmap = { width: 40, height: 20 } as ImageBitmap;
    const processed = new OffscreenCanvas(80, 40);
    const { processor, snapshot } = observeStagedShapeInput(processed);
    const layers: LayersRecord = {
      top: {
        ...makeReplayLayer('top', 1, bitmap),
        pos: { x: 10, y: 5, width: 40, height: 20 },
        operations: [
          {
            id: 'op-scale',
            kind: 'affine-transform',
            enabled: true,
            transform: { a: 2, b: 0, c: 0, d: 2, e: 5, f: 3 },
          },
        ],
      },
    };
    const { state } = setup([
      {
        id: 'psd',
        layerId: 'top',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers, size: { width: 300, height: 200 } },
      },
      { id: 'edit', layerId: 'top', actionName: TOOL_ACTION, args: { toolName: 'shape' } },
    ]);

    useHistory().resetHistoryTo(1);

    // The evaluator's own bounds, which is what the live pointer move hands this same
    // processor (`useLayer.ts:730`): the affine's own offset added to the layer origin, and
    // twice the extent. `layer.pos` — 40x20 at (10, 5) — is what replay used to pass, so a
    // raster processor read the wrong buffer at the wrong size while the screen, which goes
    // through the evaluator, showed the evaluated one.
    expect(snapshot).toHaveBeenCalledWith({
      bitmap: expect.objectContaining({ width: 80, height: 40 }),
      size: { width: 80, height: 40 },
      // Where that buffer sits in the document: the evaluated extent's origin, not `layer.pos`.
      layerOrigin: { x: 15, y: 8 },
      layerExtent: { width: 80, height: 40 },
    });
    // Follow the staged canvas by identity. Its dimensions are reset once the processor returns.
    const [input] = processor.mock.calls[0];
    const surface = offscreenContexts.find((context) => 'bitmap' in input && context.canvas === input.bitmap);
    expect(surface?.drawImage).toHaveBeenNthCalledWith(1, bitmap, 0, 0, 40, 20);
    expect(surface?.transform).toHaveBeenCalledWith(2, 0, 0, 2, 5, 3);
    expect(state.layers.top.tmpCanvas).toBe(processed);
    // Published at the bounds that baked raster occupies, with the baked operation gone from the
    // list the renderer evaluates again. Keeping both was the double application: `getLayerBitmap`
    // prefers this canvas, and `drawLayerSource` then re-evaluated a transform it already carried,
    // at `pos` instead of at the extent. This is the durable contract too —
    // `materialization.ts` advances `origin`/`size` to the evaluated bounds for exactly this
    // reason, so the two replay paths now publish the same layer.
    expect(state.layers.top.pos).toEqual({ x: 15, y: 8, width: 80, height: 40 });
    expect(state.layers.top.operations).toEqual([]);
  });

  it('passes integer staged pixels to history processors and keeps fractional replay bounds', () => {
    const bitmap = { width: 40, height: 20 } as ImageBitmap;
    const processed = new OffscreenCanvas(41, 20);
    const { snapshot } = observeStagedShapeInput(processed);
    const layers: LayersRecord = {
      top: {
        ...makeReplayLayer('top', 1, bitmap),
        pos: { x: 10, y: 5, width: 40, height: 20 },
        operations: [
          {
            id: 'fractional-scale',
            kind: 'affine-transform',
            enabled: true,
            transform: { a: 1.0125, b: 0, c: 0, d: 1, e: 0, f: 0 },
          },
        ],
      },
    };
    const { state } = setup([
      {
        id: 'psd',
        layerId: 'top',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers, size: { width: 300, height: 200 } },
      },
      { id: 'edit', layerId: 'top', actionName: TOOL_ACTION, args: { toolName: 'shape' } },
    ]);

    useHistory().resetHistoryTo(1);

    expect(snapshot).toHaveBeenCalledWith({
      bitmap: expect.objectContaining({ width: 41, height: 20 }),
      size: { width: 41, height: 20 },
      layerOrigin: { x: 10, y: 5 },
      // The logical extent stays fractional while the pixel grid is the integer one.
      layerExtent: { width: 40.5, height: 20 },
    });
    expect(state.layers.top.pos).toEqual({ x: 10, y: 5, width: 40.5, height: 20 });
  });

  it('replays a pixel edit against a resized layer presentation', () => {
    const bitmap = { width: 40, height: 20 } as ImageBitmap;
    const processed = new OffscreenCanvas(80, 40);
    const { snapshot } = observeStagedShapeInput(processed);
    const layers: LayersRecord = {
      top: {
        ...makeReplayLayer('top', 1, bitmap),
        pos: { x: 10, y: 5, width: 80, height: 40 },
      },
    };
    const { state } = setup([
      {
        id: 'psd',
        layerId: 'top',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers, size: { width: 300, height: 200 } },
      },
      { id: 'edit', layerId: 'top', actionName: TOOL_ACTION, args: { toolName: 'shape' } },
    ]);

    useHistory().resetHistoryTo(1);

    expect(snapshot).toHaveBeenCalledWith({
      bitmap: expect.objectContaining({ width: 80, height: 40 }),
      size: { width: 80, height: 40 },
      layerOrigin: { x: 10, y: 5 },
      layerExtent: { width: 80, height: 40 },
    });
    expect(state.layers.top.pos).toEqual({ x: 10, y: 5, width: 80, height: 40 });
  });

  it('keeps a disabled operation on a layer whose enabled ones it baked into the raster', () => {
    // A disabled entry contributed to no presentation, so it is not in the baked raster and
    // dropping it would remove it from `toggleDisabled()`'s reach: the user could never switch
    // their own adjustment back on.
    const bitmap = { width: 40, height: 20 } as ImageBitmap;
    const processed = new OffscreenCanvas(40, 20);
    vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [processed]);
    const layers: LayersRecord = {
      top: {
        ...makeReplayLayer('top', 1, bitmap),
        pos: { x: 10, y: 5, width: 40, height: 20 },
        operations: [
          {
            id: 'op-blur-off',
            kind: 'filter',
            enabled: false,
            args: { toolName: 'blur', radius: 3 } as LayerOperationArgs,
          },
        ],
      },
    };
    const { state } = setup([
      {
        id: 'psd',
        layerId: 'top',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers, size: { width: 300, height: 200 } },
      },
      { id: 'edit', layerId: 'top', actionName: TOOL_ACTION, args: { toolName: 'shape' } },
    ]);

    useHistory().resetHistoryTo(1);

    expect(state.layers.top.operations.map((operation) => operation.id)).toEqual(['op-blur-off']);
    // Nothing was presented, so nothing moved: the layer is published where it already was.
    expect(state.layers.top.pos).toEqual({ x: 10, y: 5, width: 40, height: 20 });
  });

  it('leaves the store completely untouched when toggleDisabled names an entry the timeline does not hold', () => {
    const { state } = setup();
    const entries = state.history;
    const branchRevision = state.branchRevision;
    const historyIndex = state.historyIndex;
    const layers = state.layers;

    useHistory().toggleDisabled('not-in-the-timeline');

    // `updateHistoryTimeline` returns the SAME timeline object when no entry matches
    // (`history-timeline.ts:25`), and `useHistory.ts:154` short-circuits on that
    // reference identity. A deep compare there would look equivalent while letting
    // an unknown id fall through to `resetHistoryTo`, which replays the document and
    // repaints the canvas in response to a request that names nothing.
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(rendererControl.drawCalls).toEqual([]);
    expect(state.history).toBe(entries);
    expect(state.branchRevision).toBe(branchRevision);
    expect(state.historyIndex).toBe(historyIndex);
    expect(state.layers).toBe(layers);
  });

  it('skips dependent edits when creation is disabled and restores them when re-enabled', () => {
    const history = createHistory('layerSource');
    history.push(
      ...([HIDE_LAYER_ACTION, SHOW_LAYER_ACTION, REORDER_ACTION] as const).map((actionName, i) => ({
        id: `dependent-${i}`,
        layerId: 'layer-1',
        actionName,
        args: { layerToMoveId: 'layer-1' },
      }))
    );
    const { state } = setup(history);
    useHistory().toggleDisabled('h-1');
    expect(state.layers).toEqual({});
    expect(state.activeLayerId).toBeNull();
    expect(state.historyIndex).toBe(4);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(state.history[0]).toMatchObject({ id: 'h-1', actionName: NEW_LAYER_ACTION, disabled: true });
    expect(state.branchRevision).toBe(1);
    useHistory().toggleDisabled('h-1');
    expect(state.layers['layer-1']).toMatchObject({ name: 'Layer 1', visible: true });
    expect(state.history[0].disabled).toBe(false);
    expect(state.branchRevision).toBe(2);
  });

  it('preserves the current state when disabling a create that a later create uses as its insertion anchor', async () => {
    const source: LayerSource = {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock: false,
      pos: { x: 0, y: 0, width: 40, height: 20 },
    };
    const history: HistoryItem[] = [
      {
        id: 'opening',
        layerId: 'base',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: {
          layers: { base: makeReplayLayer('base', 0, { width: 40, height: 20 } as ImageBitmap) },
          size: { width: 128, height: 64 },
        },
      },
      { id: 'anchor', layerId: 'anchor', actionName: NEW_LAYER_ACTION, layerSource: source },
      {
        id: 'dependent',
        layerId: 'dependent',
        actionName: NEW_LAYER_ACTION,
        layerSource: source,
        insertAfterLayerId: 'anchor',
      },
    ];
    const { state } = setup(history);

    await useHistory().resetHistoryTo(2);
    expect(Object.keys(state.layers)).toEqual(['base', 'anchor', 'dependent']);

    dispatchMock.mockClear();
    replayControl.calls = [];
    rendererControl.drawCalls.length = 0;
    const previousHistory = state.history;
    const previousLayers = state.layers;
    const previousActiveLayerId = state.activeLayerId;
    const previousCursor = state.historyIndex;
    const previousBranchRevision = state.branchRevision;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await useHistory().toggleDisabled('anchor');

    expect(replayControl.calls).toHaveLength(1);
    expect(replayControl.calls[0]?.targetIndex).toBe(2);
    expect(replayControl.calls[0]?.entries.find((entry) => entry.id === 'anchor')).toMatchObject({ disabled: true });
    expect(replayControl.calls[0]?.entries.find((entry) => entry.id === 'dependent')).toMatchObject({
      id: 'dependent',
      insertAfterLayerId: 'anchor',
    });
    expect(replayControl.calls[0]?.entries.find((entry) => entry.id === 'dependent')?.disabled).not.toBe(true);
    expect(dispatchedTypes()).toEqual(['SET_DURABLE_STATUS']);
    expect(dispatchedActions()[0]?.payload?.status).toBe('unavailable');
    expect(dispatchedActions()[0]?.payload?.diagnostics?.[0]).toMatchObject({
      historyId: 'dependent',
      actionName: NEW_LAYER_ACTION,
      severity: 'error',
      code: 'conversion-failed',
      message: 'Cannot insert a layer after missing layer "anchor"',
    });
    expect(consoleError).toHaveBeenCalledWith(
      'History replay is unavailable',
      expect.objectContaining({ message: 'Cannot insert a layer after missing layer "anchor"' })
    );
    expect(rendererControl.drawCalls).toEqual([]);
    expect(state.history).toBe(previousHistory);
    expect(state.layers).toBe(previousLayers);
    expect(state.activeLayerId).toBe(previousActiveLayerId);
    expect(state.historyIndex).toBe(previousCursor);
    expect(state.branchRevision).toBe(previousBranchRevision);
  });

  it('selects a surviving layer when redoing deletion', () => {
    const history = createHistory('layerSource');
    history.push({ ...history[0], id: 'second', layerId: 'second' });
    history.push({ id: 'delete', layerId: 'second', actionName: REMOVE_ACTION });
    const { state } = setup(history);
    useHistory().resetHistoryTo(2);
    state.activeLayerId = 'second';
    useHistory().redo();
    expect(state.layers.second).toBeUndefined();
    expect(state.activeLayerId).toBe('layer-1');
  });

  it('restores a cleared selection when undoing the tool-switch history entry', () => {
    const selection = {
      id: 'selection-1',
      isActive: true,
      points: [],
      pos: { x: 2, y: 3, width: 12, height: 8 },
    };
    const history: HistoryItem[] = [
      {
        id: 'base',
        layerId: 'layer-1',
        actionName: RENAME_LAYER_ACTION,
        args: { name: 'Base' },
      },
      {
        id: 'selection-clear',
        layerId: 'selection',
        actionName: 'selection',
        args: {
          previousSelectionState: { selections: [selection], activeSelectionId: 'selection-1' },
          nextSelectionState: { selections: [], activeSelectionId: null },
        },
      },
    ];
    resetStoreState(history);
    storeStateMock.historyIndex = 1;
    storeStateMock.selections = [];
    storeStateMock.activeSelectionId = null;
    const dispatch = createDispatch();
    dispatchMock.mockImplementation(dispatch);

    useHistory().undo();

    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'APPLY_HISTORY_REPLAY',
        payload: expect.objectContaining({
          updates: expect.objectContaining({
            selections: [selection],
            activeSelectionId: 'selection-1',
          }),
        }),
      })
    );
    expect(storeStateMock.selections).toEqual([selection]);
    expect(storeStateMock.activeSelectionId).toBe('selection-1');
  });

  it('ignores invalid history targets', () => {
    setup();
    const historyApi = useHistory();
    for (const index of [-1, 2, 0.5, NaN]) historyApi.resetHistoryTo(index);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('resolves stable history targets against the live timeline and rejects stale document identity or revision', async () => {
    resetStoreState(createHistory('layerSource'));
    dispatchMock.mockImplementation(createDispatch());
    const historyApi = useHistory();

    await historyApi.resetHistoryTo({ historyId: 'h-2', documentId: 'document-1', documentRevision: 0 });

    expect(dispatchedActions()).toContainEqual(
      expect.objectContaining({
        type: 'APPLY_HISTORY_REPLAY',
        payload: expect.objectContaining({ timeline: expect.objectContaining({ cursor: 1 }) }),
      })
    );

    dispatchMock.mockClear();
    await historyApi.resetHistoryTo({ historyId: 'h-2', documentId: 'replacement-document', documentRevision: 0 });
    await historyApi.resetHistoryTo({ historyId: 'h-2', documentId: 'document-1', documentRevision: 1 });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('bounds development undo/redo timing samples', () => {
    setup();
    clearUndoRedoTimings();
    const historyApi = useHistory();

    try {
      for (let index = 0; index < 600; index += 1) historyApi.resetHistoryTo(-1);
      expect(getUndoRedoTimingStats().count).toBe(512);
    } finally {
      clearUndoRedoTimings();
    }
  });

  it('refuses navigation to a disabled opening row instead of publishing an empty state', () => {
    const disabledOpening: HistoryItem = {
      id: 'disabled-opening',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: 'layer-1',
      documentSource: {
        layers: {},
        size: { width: 128, height: 64 },
        frame: { x: 0, y: 0, width: 128, height: 64 },
      },
      disabled: true,
    };
    setup([disabledOpening]);

    useHistory().resetHistoryTo(0);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(replayControl.replayCount).toBe(0);
  });

  it('does not disable an enabled opening row through the history eye control', () => {
    const opening: HistoryItem = {
      id: 'opening',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: 'layer-1',
      documentSource: {
        layers: {},
        size: { width: 128, height: 64 },
        frame: { x: 0, y: 0, width: 128, height: 64 },
      },
    };
    setup([opening]);

    useHistory().toggleDisabled('opening');

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(storeStateMock.history[0]?.disabled).toBeUndefined();
  });

  it('allows a persisted disabled opening row to be re-enabled', () => {
    const disabledOpening: HistoryItem = {
      id: 'opening',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: 'layer-1',
      documentSource: {
        layers: {},
        size: { width: 128, height: 64 },
        frame: { x: 0, y: 0, width: 128, height: 64 },
      },
      disabled: true,
    };
    setup([disabledOpening]);

    useHistory().toggleDisabled('opening');

    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'APPLY_HISTORY_REPLAY' }));
    expect(storeStateMock.history[0]?.disabled).toBe(false);
  });

  it('publishes navigation without mutating the old deleted-layer record', () => {
    const { state } = setup();
    const deletedLayers = state.deletedLayers;
    useHistory().undo();
    expect(state.deletedLayers).not.toBe(deletedLayers);
    expect(deletedLayers).toEqual({});
  });

  it('preserves PSD baseline metadata through tool edits and removal undo/redo', async () => {
    const bitmap = { width: 40, height: 20 } as ImageBitmap;
    const layers: LayersRecord = {
      top: {
        id: 'top',
        name: 'PSD artwork',
        bitmap,
        tmpCanvas: null,
        isBedrock: false,
        visible: true,
        opacity: 0.35,
        locked: true,
        blendMode: 'multiply',
        order: 7,
        pos: { x: -8, y: 13, width: 40, height: 20 },
        presentationBounds: null,
        operations: [],
      },
      bottom: {
        id: 'bottom',
        name: 'Hidden background',
        bitmap,
        tmpCanvas: null,
        isBedrock: false,
        visible: false,
        opacity: 0.8,
        locked: false,
        blendMode: 'screen',
        order: 2,
        pos: { x: 4, y: -2, width: 40, height: 20 },
        presentationBounds: null,
        operations: [],
      },
    };
    const size = { width: 300, height: 200 };
    const original = Object.fromEntries(
      Object.entries(layers).map(([id, layer]) => [id, { ...layer, pos: { ...layer.pos } }])
    );
    const canvas = new OffscreenCanvas(40, 20);
    const processor = vi
      .spyOn(toolProcessors.shape, 'imageProcessor')
      .mockReturnValue(() => [canvas, { x: 22, y: 31, width: 40, height: 20 }]);
    const { state } = setup([
      {
        id: 'psd',
        layerId: 'top',
        actionName: OPEN_DOCUMENT_ACTION,
        documentSource: { layers, size },
      },
      {
        id: 'edit',
        layerId: 'top',
        actionName: TOOL_ACTION,
        args: { toolName: 'shape' },
      },
      { id: 'remove', layerId: 'top', actionName: REMOVE_ACTION },
    ]);
    useHistory().resetHistoryTo(0);
    expect(state.layers).toEqual(original);
    expect(state.totalSize).toEqual(size);
    expect(state.totalSize).not.toBe(size);
    expect(state.canvasRef.current).toMatchObject(size);
    expect(state.activeLayerId).toBe('top');
    expect(state.layers.top).not.toBe(layers.top);
    expect(state.layers.top.pos).not.toBe(layers.top.pos);

    useHistory().redo();
    expect(processor).toHaveBeenCalledWith({
      bitmap,
      size: { width: original.top.pos.width, height: original.top.pos.height },
      layerOrigin: { x: original.top.pos.x, y: original.top.pos.y },
      layerExtent: { width: original.top.pos.width, height: original.top.pos.height },
    });
    expect(state.layers.top).toMatchObject({
      ...original.top,
      tmpCanvas: canvas,
      pos: { ...original.top.pos, x: 22, y: 31 },
    });
    expect(state.layers.top.tmpCanvas).toBe(canvas);
    expect(state.layers.bottom).toEqual(original.bottom);
    useHistory().undo();
    expect(state.layers).toEqual(original);
    expect(state.layers.top.bitmap).toBe(bitmap);

    useHistory().redo();
    useHistory().redo();
    expect(state.layers.top).toBeUndefined();
    expect(state.activeLayerId).toBe('bottom');
    useHistory().undo();
    expect(state.layers.top).toMatchObject({
      ...original.top,
      tmpCanvas: canvas,
      pos: { ...original.top.pos, x: 22, y: 31 },
    });
    await Promise.resolve();
    useHistory().redo();
    expect(state.layers).toEqual({ bottom: original.bottom });
    expect(state.historyIndex).toBe(2);
    expect(state.totalSize).toEqual(size);
    expect(layers).toEqual(original);
    expect(layers.top.bitmap).toBe(bitmap);
    expect(size).toEqual({ width: 300, height: 200 });
  });

  describe('replay presentation publication', () => {
    it('fails closed and reports an unavailable durable status when the staged presentation cannot be published', () => {
      const { state } = setup();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const currentFrame = { x: 8, y: 12, width: 128, height: 64 };
      state.documentFrame = currentFrame;
      rendererControl.result = false;

      useHistory().undo();

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY', 'SET_DURABLE_STATUS']);
      expect(dispatchMock).toHaveBeenCalledWith({
        type: 'SET_DURABLE_STATUS',
        payload: {
          status: 'unavailable',
          diagnostics: [
            {
              historyId: 'h-1',
              actionName: NEW_LAYER_ACTION,
              severity: 'error',
              code: 'conversion-failed',
              message: 'Unable to publish replayed history presentation',
            },
          ],
        },
      });
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', expect.any(Error));
      expect(consoleError.mock.calls[0][1]).toMatchObject({
        message: 'Unable to publish replayed history presentation',
      });
      expect(state.layers['layer-1']).toBeUndefined();
      expect(state.history).toHaveLength(2);
      expect(state.historyIndex).toBe(1);
      expect(state.hasUnsavedChanges).toBe(false);
      expect(state.activeLayerId).toBeNull();
      expect(state.totalSize).toEqual({ width: 128, height: 64 });
      expect(state.documentFrame).toEqual(currentFrame);
    });

    it('fails closed on redo as well when the staged presentation cannot be published', () => {
      const { state } = setup();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      rendererControl.result = false;
      state.historyIndex = 0;

      useHistory().redo();

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY', 'SET_DURABLE_STATUS']);
      expect(dispatchedActions()[2].payload?.diagnostics?.[0]).toMatchObject({
        historyId: 'h-2',
        actionName: RENAME_LAYER_ACTION,
        code: 'conversion-failed',
      });
      expect(state.layers['layer-1']).toBeUndefined();
      expect(state.historyIndex).toBe(0);
    });

    it('compensates when the final renderer throws after replay dispatch', async () => {
      const { state } = setup();
      const previousHistory = [...state.history];
      const failure = new Error('staging allocation failed');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      rendererControl.failure = failure;
      const { result } = renderHook(() => useHistory());

      await act(async () => {
        await result.current.undo();
      });

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY', 'SET_DURABLE_STATUS']);
      expect(state.history).toEqual(previousHistory);
      expect(state.historyIndex).toBe(previousHistory.length - 1);
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', failure);
      expect(historyPresentationEvents).toEqual([
        'replay-dispatch',
        'begin',
        'draw',
        'replay-dispatch',
        'status-dispatch',
        'finalize',
      ]);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledWith({
        attemptId: 1,
        documentId: 'document-1',
        documentRevision: 0,
        branchRevision: 0,
        historyIndex: previousHistory.length - 1,
      });
    });

    it('finalizes cache retirement after drawing and clearing the preview', async () => {
      const { state } = setup();

      await useHistory().undo();

      expect(historyPresentationEvents).toEqual(['replay-dispatch', 'begin', 'draw', 'preview-clear', 'finalize']);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledWith({
        attemptId: 1,
        documentId: 'document-1',
        documentRevision: 0,
        branchRevision: 0,
        historyIndex: 0,
      });
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY']);
      expect(dispatchMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'SET_DURABLE_STATUS' }));
      expect(state.layers['layer-1']).toMatchObject({ id: 'layer-1', visible: true });
      expect(state.historyIndex).toBe(0);
    });

    it('does not overwrite a newer status when navigation publication is stale', async () => {
      const { state } = setup();
      clearUndoRedoTimings();
      storeStateMock.publishDurableNavigationPresentation = vi.fn(async () => ({
        status: 'stale' as const,
        reason: 'stale' as const,
        cursor: 0,
      }));
      const { result } = renderHook(() => useHistory());

      await act(async () => {
        await result.current.undo();
      });

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY']);
      expect(state.historyIndex).toBe(0);
      expect(getUndoRedoTimingStats().count).toBe(1);
      clearUndoRedoTimings();
    });

    it('does not draw or clear previews from a replay after a typed source replacement commits', async () => {
      const { state } = setup();
      const publication = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      state.publishDurableNavigationPresentation = vi.fn(() => publication.promise);
      const { result } = renderHook(() => useHistory());
      let navigation!: Promise<void>;

      act(() => {
        navigation = result.current.resetHistoryTo(0);
      });
      expect(state.historyIndex).toBe(0);
      expect(historyReplayAttemptState.pending).toBe(true);

      const replayLayer = state.layers['layer-1'];
      if (!replayLayer) throw new Error('the pending replay did not publish its layer');
      const replacementSource = {
        kind: 'tool' as const,
        args: { toolName: 'text', text: 'Updated' } as never,
        pos: replayLayer.pos,
        isBedrock: false as const,
      };
      const replacementLayer: Layer = {
        ...replayLayer,
        source: replacementSource,
        bitmap: null,
        tmpCanvas: new OffscreenCanvas(40, 20),
      };
      act(() => {
        dispatchMock({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: { ...state.layers, 'layer-1': replacementLayer } },
            historyItem: {
              id: 'text-source-replacement',
              layerId: 'layer-1',
              actionName: REPLACE_LAYER_SOURCE_ACTION,
              args: { source: replacementSource },
            },
          },
        });
      });
      expect(state.history.map((item) => item.id)).toEqual(['h-1', 'text-source-replacement']);
      expect(state.historyIndex).toBe(1);
      expect(state.layers['layer-1']?.tmpCanvas).toBe(replacementLayer.tmpCanvas);

      await act(async () => {
        publication.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await navigation;
      });

      expect(rendererControl.drawCalls).toHaveLength(0);
      expect(storeStateMock.clearPreviewLayers).not.toHaveBeenCalled();
      expect(storeStateMock.cancelHistoryReplayPresentation).toHaveBeenCalledOnce();
      expect(storeStateMock.finalizeHistoryReplayPresentation).not.toHaveBeenCalled();
      expect(state.historyIndex).toBe(1);
      expect(state.layers['layer-1']?.tmpCanvas).toBe(replacementLayer.tmpCanvas);
      expect(historyPresentationEvents).toEqual(['replay-dispatch', 'begin', 'edit-dispatch']);
    });

    it('does not roll back a typed source replacement when replay publication rejects', async () => {
      const { state } = setup();
      const publication = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      state.publishDurableNavigationPresentation = vi.fn(() => publication.promise);
      const { result } = renderHook(() => useHistory());
      let navigation!: Promise<void>;

      act(() => {
        navigation = result.current.resetHistoryTo(0);
      });
      expect(state.historyIndex).toBe(0);
      expect(historyReplayAttemptState.pending).toBe(true);

      const replayLayer = state.layers['layer-1'];
      if (!replayLayer) throw new Error('the pending replay did not publish its layer');
      const replacementSource = {
        kind: 'tool' as const,
        args: { toolName: 'text', text: 'Committed while publication failed' } as never,
        pos: replayLayer.pos,
        isBedrock: false as const,
      };
      const replacementLayer: Layer = {
        ...replayLayer,
        source: replacementSource,
        bitmap: null,
        tmpCanvas: new OffscreenCanvas(40, 20),
      };
      act(() => {
        dispatchMock({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: { ...state.layers, 'layer-1': replacementLayer } },
            historyItem: {
              id: 'text-source-replacement-after-rejected-replay',
              layerId: 'layer-1',
              actionName: REPLACE_LAYER_SOURCE_ACTION,
              args: { source: replacementSource },
            },
          },
        });
      });
      expect(state.history.map((item) => item.id)).toEqual(['h-1', 'text-source-replacement-after-rejected-replay']);
      expect(state.historyIndex).toBe(1);
      expect(state.layers['layer-1']?.source).toEqual(replacementSource);
      expect(state.layers['layer-1']?.tmpCanvas).toBe(replacementLayer.tmpCanvas);

      await act(async () => {
        publication.reject(new Error('durable publication rejected'));
        await navigation;
      });

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'COMMIT_DOCUMENT_EDIT']);
      expect(rendererControl.drawCalls).toHaveLength(0);
      expect(storeStateMock.clearPreviewLayers).not.toHaveBeenCalled();
      expect(storeStateMock.cancelHistoryReplayPresentation).toHaveBeenCalledOnce();
      expect(storeStateMock.finalizeHistoryReplayPresentation).not.toHaveBeenCalled();
      expect(state.historyIndex).toBe(1);
      expect(state.history.at(-1)?.id).toBe('text-source-replacement-after-rejected-replay');
      expect(state.layers['layer-1']?.source).toEqual(replacementSource);
      expect(state.layers['layer-1']?.tmpCanvas).toBe(replacementLayer.tmpCanvas);
      expect(historyPresentationEvents).toEqual(['replay-dispatch', 'begin', 'edit-dispatch']);
    });

    it('without a rollback anchor, does not supersede a pending replay when a later replay fails before dispatch', async () => {
      const { state } = setup();
      const publication = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      storeStateMock.publishDurableNavigationPresentation = vi.fn(() => publication.promise);
      const { result } = renderHook(() => useHistory());

      act(() => {
        void result.current.resetHistoryTo(0);
      });
      expect(storeStateMock.beginHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(historyReplayAttemptState.pending).toBe(true);

      const failure = new Error('second replay conversion failed');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      replayControl.failure = failure;
      await act(async () => {
        await result.current.resetHistoryTo(0);
      });

      expect(storeStateMock.beginHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(storeStateMock.isHistoryReplayPresentationCurrent(1)).toBe(true);
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY']);
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', failure);

      replayControl.failure = null;
      await act(async () => {
        publication.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(historyPresentationEvents).toEqual(['replay-dispatch', 'begin', 'draw', 'preview-clear', 'finalize']);
      expect(rendererControl.drawCalls).toHaveLength(1);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledWith({
        attemptId: 1,
        documentId: 'document-1',
        documentRevision: 0,
        branchRevision: 0,
        historyIndex: 0,
      });
      expect(state.historyIndex).toBe(0);
    });

    it('does not let another document pending replay suppress a failure before dispatch', async () => {
      const { state } = setup();
      const publication = deferred<{ status: 'stale'; reason: 'stale'; cursor: number }>();
      storeStateMock.publishDurableNavigationPresentation = vi.fn(() => publication.promise);
      const { result, rerender } = renderHook(() => useHistory());

      act(() => {
        void result.current.resetHistoryTo(0);
      });
      expect(storeStateMock.hasPendingHistoryReplayPresentation('document-1', 0)).toBe(true);

      act(() => {
        state.documentId = 'document-2';
        state.documentRevision = 1;
      });
      rerender();

      const failure = new Error('new document replay conversion failed');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      replayControl.failure = failure;
      await act(async () => {
        await result.current.resetHistoryTo(0);
      });

      expect(storeStateMock.beginHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(storeStateMock.hasPendingHistoryReplayPresentation).toHaveBeenLastCalledWith('document-2', 1);
      expect(historyReplayAttemptState.pendingDocumentId).toBe('document-1');
      expect(historyReplayAttemptState.pendingDocumentRevision).toBe(0);
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'SET_DURABLE_STATUS']);
      expect(dispatchedActions()[1].payload).toMatchObject({
        status: 'unavailable',
        diagnostics: [expect.objectContaining({ code: 'conversion-failed', message: failure.message })],
      });
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', failure);

      replayControl.failure = null;
      await act(async () => {
        publication.resolve({ status: 'stale', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(historyReplayAttemptState.pending).toBe(false);
      expect(state.historyIndex).toBe(0);
    });

    it('does not let an older revision pending replay suppress a replacement with the same document ID', async () => {
      const { state } = setup();
      const publication = deferred<{ status: 'stale'; reason: 'stale'; cursor: number }>();
      storeStateMock.publishDurableNavigationPresentation = vi.fn(() => publication.promise);
      const { result, rerender } = renderHook(() => useHistory());

      act(() => {
        void result.current.resetHistoryTo(0);
      });
      expect(storeStateMock.hasPendingHistoryReplayPresentation('document-1', 0)).toBe(true);

      // REPLACE_DOCUMENT may reuse the ID, but always advances the revision.
      act(() => {
        state.documentRevision = 1;
      });
      rerender();

      const failure = new Error('replacement replay conversion failed');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      replayControl.failure = failure;
      await act(async () => {
        await result.current.resetHistoryTo(0);
      });

      expect(storeStateMock.beginHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(storeStateMock.hasPendingHistoryReplayPresentation).toHaveBeenLastCalledWith('document-1', 1);
      expect(historyReplayAttemptState.pendingDocumentId).toBe('document-1');
      expect(historyReplayAttemptState.pendingDocumentRevision).toBe(0);
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'SET_DURABLE_STATUS']);
      expect(dispatchedActions()[1].payload).toMatchObject({
        status: 'unavailable',
        diagnostics: [expect.objectContaining({ code: 'conversion-failed', message: failure.message })],
      });
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', failure);

      replayControl.failure = null;
      await act(async () => {
        publication.resolve({ status: 'stale', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(historyReplayAttemptState.pending).toBe(false);
      expect(state.documentRevision).toBe(1);
    });

    it('ignores an older document replay while a replacement replay is still pending', async () => {
      const { state } = setup();
      const older = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      const newer = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      storeStateMock.publishDurableNavigationPresentation = vi.fn((attemptId) =>
        attemptId === 1 ? older.promise : newer.promise
      );
      const { result, rerender } = renderHook(() => useHistory());

      act(() => {
        void result.current.resetHistoryTo(0);
      });
      act(() => {
        state.documentId = 'document-2';
        state.documentRevision = 1;
      });
      rerender();
      act(() => {
        void result.current.resetHistoryTo(0);
      });

      expect(storeStateMock.beginHistoryReplayPresentation).toHaveBeenCalledTimes(2);
      expect(historyReplayAttemptState.pendingDocumentId).toBe('document-2');
      expect(historyReplayAttemptState.pendingDocumentRevision).toBe(1);

      await act(async () => {
        older.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      // The old result cannot draw into the new document, clear its preview,
      // finalize its replay, roll back its state, or publish an old failure.
      expect(rendererControl.drawCalls).toHaveLength(0);
      expect(storeStateMock.clearPreviewLayers).not.toHaveBeenCalled();
      expect(storeStateMock.finalizeHistoryReplayPresentation).not.toHaveBeenCalled();
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY']);
      expect(dispatchedTypes()).not.toContain('SET_DURABLE_STATUS');
      expect(historyReplayAttemptState.pending).toBe(true);
      expect(historyReplayAttemptState.pendingDocumentId).toBe('document-2');
      expect(historyReplayAttemptState.pendingDocumentRevision).toBe(1);

      await act(async () => {
        newer.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(rendererControl.drawCalls).toHaveLength(1);
      expect(storeStateMock.clearPreviewLayers).toHaveBeenCalledTimes(1);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledWith({
        attemptId: 2,
        documentId: 'document-2',
        documentRevision: 1,
        branchRevision: 0,
        historyIndex: 0,
      });
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY']);
      expect(historyReplayAttemptState.pending).toBe(false);
    });

    it('ignores an older same-cursor publication that completes after its replacement', async () => {
      const { state } = setup();
      const older = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      const newer = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      storeStateMock.publishDurableNavigationPresentation = vi.fn((attemptId) =>
        attemptId === 1 ? older.promise : newer.promise
      );
      const { result } = renderHook(() => useHistory());

      act(() => {
        void result.current.resetHistoryTo(0);
      });
      act(() => {
        void result.current.resetHistoryTo(0);
      });

      expect(storeStateMock.beginHistoryReplayPresentation).toHaveBeenCalledTimes(2);
      expect(state.historyIndex).toBe(0);
      await act(async () => {
        newer.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      const afterNewer = [...historyPresentationEvents];
      expect(afterNewer).toEqual([
        'replay-dispatch',
        'begin',
        'replay-dispatch',
        'begin',
        'draw',
        'preview-clear',
        'finalize',
      ]);
      await act(async () => {
        older.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(historyPresentationEvents).toEqual(afterNewer);
      expect(rendererControl.drawCalls).toHaveLength(1);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledWith({
        attemptId: 2,
        documentId: 'document-1',
        documentRevision: 0,
        branchRevision: 0,
        historyIndex: 0,
      });
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY']);
      expect(state.historyIndex).toBe(0);
    });

    it('does not roll back or mark history unavailable when an older same-cursor publication rejects', async () => {
      const { state } = setup();
      const older = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      const newer = deferred<{ status: 'legacy-fallback'; reason: 'stale'; cursor: number }>();
      storeStateMock.publishDurableNavigationPresentation = vi.fn((attemptId) =>
        attemptId === 1 ? older.promise : newer.promise
      );
      const { result } = renderHook(() => useHistory());
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      act(() => {
        void result.current.resetHistoryTo(0);
      });
      act(() => {
        void result.current.resetHistoryTo(0);
      });
      await act(async () => {
        newer.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: 0 });
        await Promise.resolve();
        await Promise.resolve();
      });
      const afterNewer = [...historyPresentationEvents];

      await act(async () => {
        older.reject(new Error('older composition refused'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(historyPresentationEvents).toEqual(afterNewer);
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY']);
      expect(storeStateMock.finalizeHistoryReplayPresentation).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalledWith('History replay is unavailable', expect.anything());
      expect(state.historyIndex).toBe(0);
    });

    it('treats a missing mounted canvas as nothing to publish and still applies the replay', () => {
      resetStoreState(createHistory('layerSource'));
      storeStateMock.canvasRef = { current: null };
      dispatchMock.mockImplementation(createDispatch());

      const { result } = renderHook(() => useHistory());

      expect(() => result.current.undo()).not.toThrow();
      expect(rendererControl.drawCalls).toEqual([]);
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY']);
      expect(storeStateMock.layers['layer-1']).toBeDefined();
      expect(storeStateMock.historyIndex).toBe(0);
    });

    it('publishes the mounted canvas with the sorted replayed layers and the replayed document frame', () => {
      const bitmap = { width: 40, height: 20 } as ImageBitmap;
      const layers: LayersRecord = {
        top: makeReplayLayer('top', 7, bitmap),
        bottom: makeReplayLayer('bottom', 2, bitmap),
      };
      const { state } = setup([
        {
          id: 'psd',
          layerId: 'top',
          actionName: OPEN_DOCUMENT_ACTION,
          documentSource: { layers, size: { width: 300, height: 200 } },
        },
      ]);

      useHistory().resetHistoryTo(0);

      expect(rendererControl.drawCalls).toHaveLength(1);
      const [call] = rendererControl.drawCalls;
      expect(call.canvas).toBe(state.canvasRef.current);
      expect(call.frame).toEqual({ x: 0, y: 0, width: 300, height: 200 });
      expect(call.layers).toEqual(getSortedLayersArray(state.layers));
      expect(call.requireVisibleLayerBitmaps).toBe(true);
      expect(call.layers.map((layer) => layer.id)).toEqual(['bottom', 'top']);
      expect(Object.keys(state.layers)).toEqual(['top', 'bottom']);
    });

    it('keeps failing closed with the same structured diagnostic when replay itself throws', () => {
      const { state } = setup();
      const failure = new Error('replay conversion failed');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      replayControl.failure = failure;

      useHistory().undo();

      expect(dispatchedTypes()).toEqual(['SET_DURABLE_STATUS']);
      expect(rendererControl.drawCalls).toEqual([]);
      expect(dispatchMock).toHaveBeenCalledWith({
        type: 'SET_DURABLE_STATUS',
        payload: {
          status: 'unavailable',
          diagnostics: [
            {
              historyId: 'h-1',
              actionName: NEW_LAYER_ACTION,
              severity: 'error',
              code: 'conversion-failed',
              message: 'replay conversion failed',
            },
          ],
        },
      });
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', failure);
      expect(state.layers).toEqual({});
      expect(state.historyIndex).toBe(1);
    });

    it('stringifies a non-Error replay failure into the diagnostic message', () => {
      setup();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      replayControl.failure = 'unsupported source kind';

      useHistory().undo();

      expect(dispatchedActions()[0].payload?.diagnostics?.[0]).toStrictEqual({
        historyId: 'h-1',
        actionName: NEW_LAYER_ACTION,
        severity: 'error',
        code: 'conversion-failed',
        message: 'unsupported source kind',
      });
    });

    it('keeps the diagnostic identity keys present but undefined when the target index has no item', () => {
      const sparse = createHistory('layerSource');
      sparse.length = 3;
      setup(sparse);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      rendererControl.result = false;

      useHistory().resetHistoryTo(2);

      // A hole in the timeline is the only way to reach a target without an item:
      // Array#find does not skip holes, so replay fails closed before publication
      // and the identity keys are still emitted as explicit undefined values.
      const diagnostic = dispatchedActions()[0].payload?.diagnostics?.[0];
      expect(dispatchMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'APPLY_HISTORY_REPLAY' }));
      expect(Object.keys(diagnostic ?? {})).toEqual(['historyId', 'actionName', 'severity', 'code', 'message']);
      expect(diagnostic).toStrictEqual({
        historyId: undefined,
        actionName: undefined,
        severity: 'error',
        code: 'conversion-failed',
        message: expect.any(String),
      });
      expect(String(diagnostic?.message)).toContain('actionName');
      expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', expect.any(TypeError));
    });
  });

  describe('navigation is a cursor move on an existing document', () => {
    /**
     * Three entries over two layers: enough that a cursor is reachable by two
     * different routes, and every entry after the first one carries something a
     * conversion must be able to see past the cursor.
     */
    function navigationHistory(): HistoryItem[] {
      return [
        ...createHistory('layerSource'),
        {
          id: 'h-3',
          layerId: 'layer-2',
          actionName: NEW_LAYER_ACTION,
          layerSource: { ...createLayerSource(), isBedrock: false },
        },
      ] as HistoryItem[];
    }

    /**
     * The document identity fields a navigation could carry if it were anything
     * other than a cursor move. A cursor move must not restate or restamp them.
     */
    const DOCUMENT_IDENTITY_KEYS = [
      'documentId',
      'documentRevision',
      'durableDocument',
      'durableEntry',
      'durableStatus',
      'durableDiagnostics',
    ];

    /**
     * Every key the hook itself constructs: the payload, plus the two objects it
     * puts in it. A key deeper than that belongs to store-owned data the hook
     * only forwards.
     */
    function hookConstructedKeys(action: DispatchedAction): string[] {
      return [
        ...Object.keys(action.payload ?? {}),
        ...Object.keys(action.payload?.updates ?? {}),
        ...Object.keys(action.payload?.timeline ?? {}),
      ];
    }

    it('moves the cursor on an undo, over the same entries, carrying no document identity of its own', () => {
      const { state } = setup(navigationHistory());
      const entries = state.history;
      const from = state.historyIndex;

      useHistory().undo();

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY']);
      const [action] = dispatchedActions();
      expect(action.payload?.timeline).toEqual({ entries, cursor: from - 1, branchRevision: state.branchRevision });
      // The same array, not a copy: a navigation advances a cursor over the
      // timeline the store already holds.
      expect(action.payload?.timeline?.entries).toBe(entries);
      // The durable cursor is the store's, and this payload gives it exactly one
      // thing to move. Where the durable cursor lands BY ID is asserted at the
      // store level against a real provider, not here: this mock has no durable
      // projection (see the exclusions above).
      expect(Object.keys(action.payload ?? {})).toEqual(['updates', 'timeline']);
      expect(hookConstructedKeys(action).filter((key) => DOCUMENT_IDENTITY_KEYS.includes(key))).toEqual([]);
      // The conversion is asked for the whole timeline at the new cursor.
      expect(replayControl.calls).toEqual([{ entries, targetIndex: from - 1 }]);
    });

    it('rebuilds at the target cursor from the whole timeline, so the state at a cursor does not depend on the route', () => {
      const history = navigationHistory();

      // Route A: two steps back from the end.
      setup(history);
      useHistory().undo();
      useHistory().undo();
      const stepped = dispatchedActions().at(-1)?.payload?.updates;

      // Route B: one jump to the same cursor, from an identical store state.
      dispatchMock.mockClear();
      replayControl.calls = [];
      setup(history);
      useHistory().resetHistoryTo(0);
      const jumped = dispatchedActions().at(-1)?.payload?.updates;

      // There is no fast path here and no cursor-indexed derivation to drift: a
      // navigation is the whole-timeline conversion evaluated at the new cursor,
      // so two routes to one cursor publish the same document. This is the pin
      // that keeps a future shortcut honest — it fails the moment a shortcut
      // starts from where the cursor was rather than from the timeline.
      expect(stepped).toBeDefined();
      expect(jumped).toEqual(stepped);
      expect(replayControl.calls).toEqual([{ entries: history, targetIndex: 0 }]);
      expect(replayControl.calls[0].entries.map((entry) => entry.id)).toEqual(['h-1', 'h-2', 'h-3']);

      // Sensitivity: the comparison above is not an accident of comparing two
      // identical objects. One cursor further and the published state differs.
      dispatchMock.mockClear();
      useHistory().resetHistoryTo(1);
      expect(dispatchedActions().at(-1)?.payload?.updates).not.toEqual(stepped);
    });

    it('rebuilds a disable-toggle at the cursor it was asked about, over the toggled entries', () => {
      const history = navigationHistory();
      const { state } = setup(history);
      // A cursor with entries behind it and ahead of it: a toggle is a rebuild at
      // this cursor, not a navigation to another one.
      state.historyIndex = 1;
      const branchRevision = state.branchRevision;

      useHistory().toggleDisabled('h-3');

      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY']);
      const [action] = dispatchedActions();
      const timeline = action.payload?.timeline;
      expect(timeline?.cursor).toBe(1);
      expect(timeline?.branchRevision).not.toBe(branchRevision);
      expect(timeline?.entries).not.toBe(state.history);
      expect(timeline?.entries.map((entry) => entry.id)).toEqual(['h-1', 'h-2', 'h-3']);
      // The enabled set that converts is the toggled one: the conversion is fed
      // the new timeline, which is what makes the baseline at this cursor
      // reflect the toggle.
      expect(replayControl.calls).toEqual([{ entries: timeline?.entries ?? [], targetIndex: 1 }]);
      expect(replayControl.calls[0].entries.find((entry) => entry.id === 'h-3')).toMatchObject({ disabled: true });
    });

    it('hands the store a disabled asset-bearing entry intact at every cursor', () => {
      const bitmap = { width: 40, height: 20 } as ImageBitmap;
      // Typed rather than cast: `kind` widens to `string` in a bare object literal,
      // which overlaps no variant of `LayerSource`, and a non-bedrock source
      // carries `pos` rather than `size` (`tool-types.ts:111-115`).
      const imageSource: LayerSource = {
        kind: 'image',
        bitmap,
        pos: { x: 0, y: 0, width: 40, height: 20 },
      };
      const history = navigationHistory();
      history[2] = { ...history[2], layerSource: imageSource };
      const { state } = setup(history);

      useHistory().toggleDisabled('h-3');
      expect(state.history[2]).toMatchObject({ disabled: true });

      /**
       * Navigation neither drops a disabled entry nor rewrites its source, which
       * is the half of the retention contract this hook owns: the store's
       * collector ignores both the cursor and `enabled` on purpose so undo can
       * still redo, and that collector is `collectDurableAssetIds` in
       * `history-model.ts`, pinned in `history-model.reachability.test.ts`. What
       * is asserted here is only that the entry reaches the conversion.
       */
      function assertDisabledEntryReachedTheConversion() {
        const converted = replayControl.calls.at(-1)?.entries ?? [];
        const disabled = converted.find((entry) => entry.id === 'h-3') as
          (HistoryItem & { layerSource?: { kind: string; bitmap?: unknown } }) | undefined;
        expect(disabled).toBeDefined();
        expect(disabled).toMatchObject({ disabled: true });
        expect(disabled?.layerSource).toEqual(imageSource);
      }

      // A fresh `useHistory()` per cursor, as a render would produce: the hook
      // reads the store when it is called, so a navigation issued after the
      // toggle must see the toggled timeline rather than the one captured before
      // it. Every cursor of this three-entry timeline is covered.
      replayControl.calls = [];
      useHistory().resetHistoryTo(0);
      assertDisabledEntryReachedTheConversion();

      replayControl.calls = [];
      useHistory().resetHistoryTo(1);
      assertDisabledEntryReachedTheConversion();

      replayControl.calls = [];
      useHistory().resetHistoryTo(2);
      assertDisabledEntryReachedTheConversion();
    });
  });

  describe('preview clearing on navigation', () => {
    const clearPreviewLayers = () => storeStateMock.clearPreviewLayers;

    it('drops the preview exactly once per undo and once per redo', () => {
      setup();

      useHistory().undo();
      expect(clearPreviewLayers()).toHaveBeenCalledTimes(1);

      useHistory().redo();
      expect(clearPreviewLayers()).toHaveBeenCalledTimes(2);
    });

    it('drops the preview only once the replay has been published and dispatched', () => {
      setup();
      // The ORDER is the contract, so it is read at the moment of the clear rather than
      // inferred from the counts above: a clear ahead of the dispatch could strand an
      // in-progress draft in front of a replay that then refused to publish.
      const dispatchedAtClear: string[][] = [];
      clearPreviewLayers().mockImplementationOnce(() => {
        dispatchedAtClear.push(dispatchedTypes());
      });

      useHistory().undo();

      expect(dispatchedAtClear).toEqual([['APPLY_HISTORY_REPLAY']]);
      expect(clearPreviewLayers()).toHaveBeenCalledTimes(1);
      // Canvas publication is the other precondition, and it is unchanged: one staged
      // draw, the same call the successful path always made.
      expect(rendererControl.drawCalls).toHaveLength(1);
    });

    it('keeps the in-progress preview when the replay itself throws', () => {
      setup();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      replayControl.failure = new Error('replay refused');

      useHistory().undo();

      // The refusal moves neither the store nor the canvas, so it must not cost the user
      // the stroke they are still dragging. `SET_DURABLE_STATUS` is the whole dispatch.
      expect(dispatchedTypes()).toEqual(['SET_DURABLE_STATUS']);
      expect(rendererControl.drawCalls).toHaveLength(0);
      expect(clearPreviewLayers()).not.toHaveBeenCalled();
    });

    it('keeps the in-progress preview when the replayed canvas cannot be published', () => {
      setup();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      rendererControl.result = false;

      useHistory().undo();

      // Same reasoning one step later: the renderer was asked, and declined, so the
      // document on screen is still the one the preview was drawn over.
      expect(dispatchedTypes()).toEqual(['APPLY_HISTORY_REPLAY', 'APPLY_HISTORY_REPLAY', 'SET_DURABLE_STATUS']);
      expect(rendererControl.drawCalls).toHaveLength(1);
      expect(clearPreviewLayers()).not.toHaveBeenCalled();
    });

    it('does not drop the preview for a navigation it refuses', () => {
      setup();
      const historyApi = useHistory();

      for (const index of [-1, 2, 0.5, NaN]) historyApi.resetHistoryTo(index);

      expect(clearPreviewLayers()).not.toHaveBeenCalled();
    });
  });
});
