import { act, renderHook } from '@testing-library/react';
import * as commandStatus from '../../hooks/command-status-store.ts';
import { TURNED_TEXT_TOO_LARGE } from '../../hooks/raster-command-refusal.ts';
import { textRasterBox } from '../../util/rect.ts';
import type { ReactNode } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolArgs } from '../tool-types.ts';
import type { TextToolArgs } from '../../tools/text.ts';
import type { Layer } from '../layer-types.ts';
import * as durableCompositor from '../durable-compositor.ts';
import * as historyAdapter from '../history-adapter.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { textLayerEditTarget } from '../text-layer-edit.ts';
import {
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  RENAME_LAYER_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
} from '../../util/constants.ts';
import { createLayerSource } from '../layer-utils.ts';

// The cross-hook idempotency boundary is the DRAFT, not a hook-local guard: the
// text tool clears `text` and `rect` synchronously on Apply, and `commitDirtyTool`
// short-circuits on the cleared draft. The layer factory is stubbed so both commit
// paths can be counted without rasterising anything.
//
// The counter is hoisted so `beforeEach` can rewind it. A `let` inside the factory lives
// in a closure no mock API can reach — `clearAllMocks` clears call history, not a plain
// variable — so the ids grew monotonically for the whole file and every test's first layer
// was named after how many tests ran before it.
const mockLayerId = vi.hoisted(() => ({ counter: 0 }));
type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;
const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));

vi.mock('../layer-utils.ts', async (importActual) => {
  const actual = await importActual<typeof import('../layer-utils.ts')>();
  const mockCreateLayerSource = vi.fn((params: { source: unknown }): Layer => {
    const requestedLayerId = (params as { layerId?: string }).layerId;
    const sourcePos = (params.source as { pos?: Layer['pos'] } | null)?.pos;
    return {
      id: requestedLayerId ?? `mock-layer-${++mockLayerId.counter}`,
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: sourcePos ? { ...sourcePos } : { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    };
  });
  return { ...actual, createLayerSource: mockCreateLayerSource as typeof actual.createLayerSource };
});

vi.mock('../layer-renderer.ts', async (importActual) => {
  const actual = await importActual<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

const planHistoryAppend = vi.hoisted(() => vi.fn());

vi.mock('../history-append.ts', async (importActual) => {
  const actual = await importActual<typeof import('../history-append.ts')>();
  return { ...actual, planHistoryAppend };
});

let realPlanHistoryAppend: typeof import('../history-append.ts').planHistoryAppend;

beforeAll(async () => {
  ({ planHistoryAppend: realPlanHistoryAppend } =
    await vi.importActual<typeof import('../history-append.ts')>('../history-append.ts'));
});

beforeEach(() => {
  planHistoryAppend.mockReset();
  planHistoryAppend.mockImplementation(realPlanHistoryAppend);
});

function makeTextArgs(overrides: Partial<ToolArgs> = {}): ToolArgs {
  return {
    toolName: 'text',
    text: 'Hello',
    angle: 0,
    fontSize: 64,
    lineHeight: 1.1,
    rect: { x1: 0, y1: 0, x2: 100, y2: 50 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
    ...overrides,
  } as ToolArgs;
}

function editArgsForExistingLayer(
  layer: Layer,
  frame: DocumentFrame = documentFrameFromSize({ width: 800, height: 600 })
): TextToolArgs {
  const target = textLayerEditTarget(layer, frame);
  if (!target) throw new Error('existing layer could not be entered as text');
  return target.args;
}

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function useLayerHistoryHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function useLayerCommitScopesHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, publisher: useLayers(), committer: useLayers() };
}

function useSharedDraftHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), tool: useCurrentTool() };
}

function withCurrentTool({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

function setupTextTool() {
  const { result } = renderHook(useLayerHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
      },
    });
  });
  act(() => {
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  return result;
}

function setupTextToolWithHistory() {
  const { result } = renderHook(useLayerHistoryHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
      },
    });
  });
  act(() => {
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  return result;
}

function setupSharedDraft() {
  const { result } = renderHook(useSharedDraftHarness, { wrapper: withCurrentTool });
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
      },
    });
  });
  act(() => {
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  // Arm the draft the way `Text.tsx` types it, through the one setter that owns
  // the draft, so the commit below has a draft every reader can see.
  act(() => {
    result.current.tool.setToolArgs(makeTextArgs());
  });
  return result;
}

describe('useLayers text commit idempotency boundary', () => {
  beforeEach(() => {
    vi.mocked(createLayerSource).mockClear();
    // Rewind the id factory so the first layer of every test is `mock-layer-1`. A `let` inside the
    // factory lives in a closure no mock API can reach, so without this the ids grow monotonically
    // for the whole file and a test's ids are named after how many tests ran before it. The
    // exact-id assertion in the fourth test of this describe is what makes the rewind load-bearing.
    mockLayerId.counter = 0;
  });

  it('passes a typed commitDirtyTool replacement through StoreContext with the ownership gate closed', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const result = setupTextTool();
    const pos = { x: 0, y: 0, width: 100, height: 50 };
    const size = { width: 800, height: 600 };
    const frame = documentFrameFromSize(size);
    const originalRaster = new OffscreenCanvas(100, 50);
    const replacementRaster = new OffscreenCanvas(100, 50);
    const originalSource: Layer['source'] = {
      kind: 'tool',
      args: makeTextArgs() as TextToolArgs,
      pos,
      isBedrock: false,
    };
    const originalLayer: Layer = {
      id: 'typed-source-layer',
      name: 'Text',
      isBedrock: false,
      tmpCanvas: originalRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos,
      presentationBounds: null,
      operations: [],
      source: originalSource,
    };
    const layers = { [originalLayer.id]: originalLayer };
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'typed-text-producer-integration',
          history: [
            {
              id: 'typed-text-opening-baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: originalLayer.id,
              documentSource: { layers, size, frame },
            },
          ],
          historyIndex: 0,
          updates: { layers, totalSize: size, documentFrame: frame, hasImage: true },
        },
      });
    });
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));
    const durableDocumentBeforeEdit = result.current.store.durableDocument;
    if (!durableDocumentBeforeEdit) throw new Error('the opening text layer has no durable shadow document');
    const durableHistoryIdsBeforeEdit = durableDocumentBeforeEdit.history.map((entry) => entry.id);
    const legacyHistoryIdsBeforeEdit = result.current.store.history.map((entry) => entry.id);
    planHistoryAppend.mockClear();
    vi.mocked(createLayerSource).mockClear();
    const editingArgs = editArgsForExistingLayer(originalLayer, frame);
    const editedArgs = { ...editingArgs, text: 'Updated' };
    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      ...originalLayer,
      name: 'Text replacement',
      tmpCanvas: replacementRaster,
      source: params.source as Layer['source'],
    }));

    await act(async () => {
      result.current.store.currentArgs.current = editedArgs;
      result.current.layers.commitDirtyTool();
      await Promise.resolve();
      await Promise.resolve();
    });

    const store = result.current.store;
    const replacementItem = store.history.at(-1);
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledOnce();
    expect(planHistoryAppend).toHaveBeenCalledOnce();
    expect(planHistoryAppend).toHaveBeenCalledWith(
      expect.objectContaining({
        item: expect.objectContaining({
          actionName: REPLACE_LAYER_SOURCE_ACTION,
          layerId: originalLayer.id,
          args: {
            source: expect.objectContaining({
              kind: 'tool',
              args: expect.objectContaining({ toolName: 'text', text: 'Updated' }),
            }),
          },
        }),
      })
    );
    const replacementSource = (replacementItem?.args as { source?: Layer['source'] } | undefined)?.source;
    expect(replacementItem).toMatchObject({
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId: originalLayer.id,
    });
    expect(replacementSource).toMatchObject({
      kind: 'tool',
      args: { toolName: 'text', text: 'Updated', placeholderUntouched: false },
    });
    expect(replacementSource?.kind).toBe('tool');
    if (replacementSource?.kind !== 'tool') throw new Error('The producer did not append a typed source');
    expect(replacementSource.args).not.toHaveProperty('editingLayerId');
    expect(replacementItem?.args).not.toHaveProperty('tmpCanvas');
    expect(replacementItem?.args).not.toHaveProperty('bitmap');
    expect(store.historyIndex).toBe(1);
    expect(store.history.map((entry) => entry.id)).toEqual([...legacyHistoryIdsBeforeEdit, replacementItem?.id]);
    expect(store.durableDocument?.history.map((entry) => entry.id)).toEqual([replacementItem?.id]);
    expect(store.durableDocument?.history.at(-1)?.operation).toMatchObject({
      kind: 'replace-layer-source',
      source: { kind: 'text', args: { text: 'Updated' } },
    });
    expect(durableHistoryIdsBeforeEdit).toEqual([]);
    expect(store.durableDocument?.cursor).toBe(0);
    expect(store.durableStatus).toBe('current');
    expect(store.layers[originalLayer.id].source).toEqual(replacementSource);
    expect(store.layers[originalLayer.id].tmpCanvas).toBe(replacementRaster);
    expect(store.layers[originalLayer.id].tmpCanvas).not.toBe(originalRaster);
    expect(store.layers[originalLayer.id].bitmap).toBeNull();
    const appendedRuntimeLayer = store.layers[originalLayer.id];
    expect(store.renderSelector.source).toBe('legacy');
    expect(store.durablePresentation).toEqual({ status: 'unpublished', cursor: null, reason: null });
    expect(store.durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();

    act(() => {
      result.current.dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { layers: store.layers, deletedLayers: store.deletedLayers, activeLayerId: null },
          timeline: {
            entries: store.history,
            cursor: store.historyIndex,
            branchRevision: store.branchRevision,
          },
        },
      });
    });
    expect(result.current.store.renderSelector.source).toBe('pending');

    let outcome: Awaited<ReturnType<typeof store.publishDurableNavigationPresentation>> | undefined;
    await act(async () => {
      outcome = await result.current.store.publishDurableNavigationPresentation();
      await Promise.resolve();
    });
    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'ownership-unproven', cursor: 0 });
    expect(result.current.store.renderSelector.source).toBe('legacy');
    expect(result.current.store.durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'ownership-unproven',
      cursor: 0,
    });
    expect(result.current.store.layers[originalLayer.id].tmpCanvas).toBe(appendedRuntimeLayer.tmpCanvas);
    expect(result.current.store.layers[originalLayer.id].bitmap).toBe(appendedRuntimeLayer.bitmap);
    expect(result.current.store.durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();
  });

  it('discards only an untouched placeholder, not user text with the same words', () => {
    const result = setupTextTool();
    const placeholder = makeTextArgs({ text: 'Lorem ipsum', placeholderUntouched: true }) as TextToolArgs;
    act(() => {
      result.current.store.currentArgs.current = placeholder;
      result.current.layers.commitDirtyTool();
    });
    expect(vi.mocked(createLayerSource)).not.toHaveBeenCalled();

    act(() => {
      result.current.store.currentArgs.current = { ...placeholder, placeholderUntouched: false };
      result.current.layers.commitDirtyTool();
    });
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
  });

  it('keeps a new Small Caps draft in one transient layer raster until it is cleared', () => {
    const result = setupTextTool();
    const rect = { x1: 12.25, y1: 8.5, x2: 112.75, y2: 58.25 };
    const firstDraft = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;

    act(() => {
      expect(result.current.layers.publishSmallCapsTextDraftPreview(firstDraft, rect)).toBe('deferred');
    });

    const [[draftLayerId, firstPreview]] = Object.entries(result.current.store.previewLayers.current);
    if (!firstPreview) throw new Error('the Small Caps draft preview was not published');
    const previewCanvas = firstPreview.layer.tmpCanvas;
    if (!previewCanvas) throw new Error('the Small Caps draft canvas was not assigned');
    expect(previewCanvas).toBeInstanceOf(OffscreenCanvas);
    expect(firstPreview.layer.pos.width % 1).not.toBe(0);
    expect(firstPreview.layer.pos.height % 1).not.toBe(0);
    expect(previewCanvas.width).toBe(Math.ceil(firstPreview.layer.pos.width));
    expect(previewCanvas.height).toBe(Math.ceil(firstPreview.layer.pos.height));
    expect(firstPreview.layer.source).toMatchObject({ kind: 'tool', args: { toolName: 'text', text: 'Hello' } });
    expect(result.current.store.layers).not.toHaveProperty(draftLayerId);
    expect(vi.mocked(createLayerSource)).not.toHaveBeenCalled();

    const nextDraft = { ...firstDraft, text: 'Updated' };
    act(() => {
      expect(result.current.layers.publishSmallCapsTextDraftPreview(nextDraft, rect)).toBe('deferred');
    });

    expect(Object.keys(result.current.store.previewLayers.current)).toEqual([draftLayerId]);
    expect(result.current.store.previewLayers.current[draftLayerId]?.layer.tmpCanvas).toBe(previewCanvas);
    expect(result.current.store.previewLayers.current[draftLayerId]?.layer.source).toMatchObject({
      kind: 'tool',
      args: { text: 'Updated' },
    });

    act(() => {
      result.current.layers.clearSmallCapsTextDraftPreview();
    });
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(result.current.store.layers).not.toHaveProperty(draftLayerId);
  });

  it('recreates the Small Caps draft canvas after its 2D context is unavailable', () => {
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    const rect = editArgsForExistingLayer(layer).rect!;
    const editedArgs = { ...editArgsForExistingLayer(layer), text: 'Updated', smallCaps: true };
    const NativeOffscreenCanvas = OffscreenCanvas;
    const canvases: OffscreenCanvas[] = [];

    vi.stubGlobal('OffscreenCanvas', function RecoverableOffscreenCanvas(width: number, height: number) {
      const canvas = new NativeOffscreenCanvas(width, height);
      const failsContext = canvases.length === 0;
      const nativeGetContext = canvas.getContext.bind(canvas);
      Object.defineProperty(canvas, 'getContext', {
        configurable: true,
        value: (
          contextId: '2d',
          options?: CanvasRenderingContext2DSettings
        ): OffscreenCanvasRenderingContext2D | null => {
          if (failsContext) return null;
          return nativeGetContext(contextId, options);
        },
      });
      canvases.push(canvas);
      return canvas;
    });
    try {
      act(() => {
        result.current.layers.beginTextLayerEdit(layer.id);
        expect(result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, rect)).toBe('unavailable');
      });
      expect(result.current.store.previewLayers.current).not.toHaveProperty(layer.id);
      expect(canvases).toHaveLength(1);

      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, rect)).not.toBe('unavailable');
      });

      expect(canvases.length).toBeGreaterThanOrEqual(2);
      expect(canvases[1]).not.toBe(canvases[0]);
      expect(result.current.store.previewLayers.current[layer.id]?.layer.tmpCanvas).toBe(canvases[1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back after a first new-draft compositor refusal without retaining a duplicate preview', () => {
    const result = setupTextTool();
    const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
    const draft = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    drawLayersToCanvas.mockReset().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(draft, rect)).toBe('failed');
      });

      expect(result.current.store.previewLayers.current).toEqual({});
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
    }
  });

  it('keeps an updated new draft compositor-owned after a later draw refusal', () => {
    const result = setupTextTool();
    const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
    const firstDraft = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;
    const nextDraft = { ...firstDraft, text: 'Updated' };
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    drawLayersToCanvas.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();

    try {
      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(firstDraft, rect)).toBe('rendered');
      });
      const [[draftLayerId]] = Object.entries(result.current.store.previewLayers.current);

      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(nextDraft, rect)).toBe('deferred');
      });
      expect(result.current.store.previewLayers.current[draftLayerId]?.layer.source).toMatchObject({
        args: { text: 'Updated' },
      });
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(2);

      act(() => vi.advanceTimersByTime(250));
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(3);
      expect(result.current.store.previewLayers.current[draftLayerId]?.layer.source).toMatchObject({
        args: { text: 'Updated' },
      });
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('releases overlay ownership and recovers after retrying stale new-draft cleanup', () => {
    const result = setupTextTool();
    const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
    const firstDraft = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;
    const nextDraft = { ...firstDraft, text: 'Updated' };
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    drawLayersToCanvas.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();

    try {
      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(firstDraft, rect)).toBe('rendered');
      });
      const [[draftLayerId, preview]] = Object.entries(result.current.store.previewLayers.current);
      if (!preview?.layer.tmpCanvas) throw new Error('the Small Caps draft canvas was not retained');
      Object.defineProperty(preview.layer.tmpCanvas, 'getContext', {
        configurable: true,
        value: vi.fn(() => null),
      });

      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(nextDraft, rect)).toBe('overlay-deferred');
      });
      expect(result.current.store.previewLayers.current).not.toHaveProperty(draftLayerId);

      act(() => vi.advanceTimersByTime(250));
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(3);
      act(() => {
        expect(result.current.layers.publishSmallCapsTextDraftPreview(nextDraft, rect)).toBe('rendered');
      });
      expect(result.current.store.previewLayers.current[draftLayerId]?.layer.tmpCanvas).not.toBe(
        preview.layer.tmpCanvas
      );
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('shares last-painted Small Caps ownership across useLayers scopes', () => {
    const { result } = renderHook(useLayerCommitScopesHarness, { wrapper: StoreProvider });
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: {
          totalSize: { width: 800, height: 600 },
          documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
          hasImage: true,
        },
      });
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });

    const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
    const firstDraft = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;
    const nextDraft = { ...firstDraft, text: 'Updated' };
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = null;
    drawLayersToCanvas.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();

    try {
      act(() => {
        expect(result.current.publisher.publishSmallCapsTextDraftPreview(firstDraft, rect)).toBe('deferred');
      });
      result.current.store.canvasRef.current = canvas;
      act(() => expect(result.current.committer.drawAllLayers()).toBe('rendered'));

      act(() => {
        expect(result.current.publisher.publishSmallCapsTextDraftPreview(nextDraft, rect)).toBe('deferred');
      });
      const [[draftLayerId, preview]] = Object.entries(result.current.store.previewLayers.current);
      expect(preview?.layer.source).toMatchObject({ args: { text: 'Updated' } });

      act(() => vi.advanceTimersByTime(250));
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(3);
      expect(result.current.store.previewLayers.current[draftLayerId]?.layer.source).toMatchObject({
        args: { text: 'Updated' },
      });
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('clears a Small Caps draft when a different hook scope commits text', () => {
    const { result } = renderHook(useLayerCommitScopesHarness, { wrapper: StoreProvider });
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: {
          totalSize: { width: 800, height: 600 },
          documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
          hasImage: true,
        },
      });
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });

    const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
    const args = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;
    act(() => {
      result.current.store.currentArgs.current = args;
      expect(result.current.publisher.publishSmallCapsTextDraftPreview(args, rect)).toBe('deferred');
    });

    const [[draftLayerId, preview]] = Object.entries(result.current.store.previewLayers.current);
    if (!preview?.layer.tmpCanvas) throw new Error('the Small Caps preview canvas was not published');
    const draftCanvas = preview.layer.tmpCanvas;
    expect(preview.previewType).toBe('small-caps-text-draft');

    act(() => {
      result.current.committer.commitDirtyTool();
    });

    expect(result.current.store.layers).toHaveProperty('mock-layer-1');
    expect(result.current.store.previewLayers.current).not.toHaveProperty(draftLayerId);
    expect(draftCanvas.width).toBe(0);
    expect(draftCanvas.height).toBe(0);
  });

  it('renders existing Small Caps edits transiently and restores the source when cancelled', () => {
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    const rect = editArgsForExistingLayer(layer).rect!;
    const editedArgs = { ...editArgsForExistingLayer(layer), text: 'Updated', smallCaps: true };

    act(() => {
      result.current.layers.beginTextLayerEdit(layer.id);
      expect(result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, rect)).toBe('deferred');
    });

    expect(result.current.store.previewLayers.current[layer.id]?.layer).toMatchObject({
      visible: true,
      source: { kind: 'tool', args: { text: 'Updated' } },
    });
    expect(result.current.store.previewLayers.current[layer.id]?.layer.tmpCanvas).toBeInstanceOf(OffscreenCanvas);

    act(() => {
      result.current.layers.clearSmallCapsTextDraftPreview(layer.id);
    });
    expect(result.current.store.previewLayers.current[layer.id]?.layer).toMatchObject({
      visible: false,
      bitmap: null,
      tmpCanvas: null,
    });
    expect(result.current.store.layers[layer.id]?.source).toEqual(layer.source);

    act(() => {
      result.current.layers.cancelLayerPreview(layer.id);
    });
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(result.current.store.layers[layer.id]).toMatchObject({ visible: true, source: layer.source });
  });

  it('reports compositor refusal and restores the committed layer for an existing Small Caps edit', () => {
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    const rect = editArgsForExistingLayer(layer).rect!;
    const editedArgs = { ...editArgsForExistingLayer(layer), text: 'Updated', smallCaps: true };
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    drawLayersToCanvas.mockReset();
    drawLayersToCanvas.mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      act(() => {
        result.current.layers.beginTextLayerEdit(layer.id);
        const publication = result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, rect);
        expect(
          publication,
          JSON.stringify({
            args: {
              smallCaps: editedArgs.smallCaps,
              text: editedArgs.text,
              rect: editedArgs.rect,
              editingLayerId: editedArgs.editingLayerId,
            },
            layer: {
              locked: layer.locked,
              sourceKind: layer.source?.kind,
              sourceTool: layer.source?.kind === 'tool' ? layer.source.args.toolName : undefined,
            },
            drawCalls: drawLayersToCanvas.mock.calls.length,
          })
        ).toBe('failed');
      });
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(3);
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
    }

    expect(result.current.store.previewLayers.current).not.toHaveProperty(layer.id);
    expect(result.current.store.layers[layer.id]).toEqual(layer);
  });

  it('retries committed-source restoration after repeated compositor refusal', () => {
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    const rect = editArgsForExistingLayer(layer).rect!;
    const editedArgs = { ...editArgsForExistingLayer(layer), text: 'Updated', smallCaps: true };
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    drawLayersToCanvas.mockReset();
    drawLayersToCanvas
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();

    try {
      act(() => {
        result.current.layers.beginTextLayerEdit(layer.id);
        expect(result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, rect)).toBe('failed');
      });
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(3);
      expect(result.current.store.previewLayers.current).not.toHaveProperty(layer.id);

      act(() => vi.advanceTimersByTime(250));
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(4);

      act(() => vi.advanceTimersByTime(500));
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(5);
      expect(result.current.store.previewLayers.current).not.toHaveProperty(layer.id);
      expect(result.current.store.layers[layer.id]).toEqual(layer);
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('hides the committed source again when a refused Small Caps edit returns to DOM text', () => {
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    const rect = editArgsForExistingLayer(layer).rect!;
    const editedArgs = { ...editArgsForExistingLayer(layer), text: 'Updated', smallCaps: true };
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    drawLayersToCanvas.mockReset();
    drawLayersToCanvas
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();

    try {
      act(() => {
        result.current.layers.beginTextLayerEdit(layer.id);
        expect(result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, rect)).toBe('failed');
      });
      expect(result.current.store.previewLayers.current).not.toHaveProperty(layer.id);

      act(() => {
        result.current.layers.clearSmallCapsTextDraftPreview(layer.id, 'hide-committed');
      });
      expect(result.current.store.previewLayers.current[layer.id]?.layer).toMatchObject({
        visible: false,
        bitmap: null,
        tmpCanvas: null,
        source: layer.source,
      });
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(4);

      drawLayersToCanvas.mockReturnValueOnce(true);
      act(() => vi.advanceTimersByTime(250));
      expect(drawLayersToCanvas).toHaveBeenCalledTimes(5);
      expect(result.current.store.previewLayers.current[layer.id]?.layer.visible).toBe(false);
    } finally {
      consoleError.mockRestore();
      drawLayersToCanvas.mockReset();
      drawLayersToCanvas.mockReturnValue(true);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('restores an existing source on early refusal after a prior Small Caps draft', () => {
    const result = setupTextTool();
    const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
    const newDraft = makeTextArgs({ rect, smallCaps: true }) as TextToolArgs;
    act(() => {
      expect(result.current.layers.publishSmallCapsTextDraftPreview(newDraft, rect)).toBe('deferred');
      result.current.layers.clearSmallCapsTextDraftPreview();
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });

    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    const editedArgs = { ...editArgsForExistingLayer(layer), text: 'Updated', smallCaps: true };
    act(() => {
      result.current.layers.beginTextLayerEdit(layer.id);
      expect(
        result.current.layers.publishSmallCapsTextDraftPreview(editedArgs, {
          x1: Number.NaN,
          y1: 8,
          x2: 112,
          y2: 58,
        })
      ).toBe('unavailable');
    });

    expect(result.current.store.previewLayers.current).not.toHaveProperty(layer.id);
    expect(result.current.store.layers[layer.id]).toMatchObject({ visible: true, source: layer.source });
  });

  it('reports refusal when an uncommittable text edit blocks bitmap layer creation', async () => {
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs();
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1'];
    if (!layer) throw new Error('the committed text layer is missing');
    act(() => result.current.layers.beginTextLayerEdit(layer.id));

    result.current.store.currentArgs.current = {
      ...editArgsForExistingLayer(layer),
      text: 'Updated',
    };
    vi.mocked(createLayerSource).mockImplementationOnce(() => {
      throw new Error('render failed');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let created: boolean | undefined;
    try {
      await act(async () => {
        created = await result.current.layers.createLayerFromBitmap({
          bitmap: new OffscreenCanvas(20, 10),
          name: 'Clipboard image',
          pos: { x: 0, y: 0, width: 20, height: 10 },
        });
      });
    } finally {
      consoleError.mockRestore();
    }

    expect(created).toBe(false);
    expect(Object.keys(result.current.store.layers)).toEqual([layer.id]);
  });

  it('creates only one layer when Apply fires after commitDirtyTool on the same args', () => {
    const result = setupTextTool();
    const args = makeTextArgs();

    // Simulate dirty text args sitting in the shared ref (user typed text).
    act(() => {
      result.current.store.currentArgs.current = args;
    });

    // Path 2 (deferred commit, e.g. on tool switch / export) commits first and
    // clears only the imperative ref — React toolArgs stay stale.
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    expect((result.current.store.currentArgs.current as TextToolArgs).text).toBe('');

    // Path 1 (Apply button) would call createLayerFromTool, but the draft it
    // reads was cleared synchronously, so it short-circuits. Simulate the Apply
    // path by calling commitDirtyTool again — it sees the cleared draft.
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
    expect(Object.keys(result.current.store.layers)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
  });

  it('leaves the shared draft in the one cleared state the Apply button produces', () => {
    const result = setupTextTool();
    const args = makeTextArgs();

    act(() => {
      result.current.store.currentArgs.current = args;
    });

    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // `Text.tsx` clears `text` AND `rect` before it commits, and the Apply button's
    // disabled condition is `!text || !rect`: a draft that survives either field is
    // still an applicable draft to every reader of this state, so both commit paths
    // have to leave the same cleared shape behind.
    const draft = result.current.store.currentArgs.current as TextToolArgs;
    expect(draft.text).toBe('');
    expect(draft.rect).toBeNull();
  });

  it('keeps a committed layer angle through re-entry but clears the next draft angle', () => {
    const result = setupTextTool();
    const args = makeTextArgs({ angle: 37, fontSize: 48, tracking: 120, color: '#123456' });

    act(() => {
      result.current.store.currentArgs.current = args;
      result.current.layers.commitDirtyTool();
    });

    const layer = Object.values(result.current.store.layers)[0];
    expect(layer?.source).toMatchObject({ kind: 'tool', args: { angle: 37, fontSize: 48, tracking: 120 } });
    expect(result.current.store.currentArgs.current).toMatchObject({
      text: '',
      rect: null,
      angle: 0,
      fontSize: 48,
      tracking: 120,
      color: '#123456',
    });

    if (!layer) throw new Error('the committed text layer is missing');
    act(() => result.current.layers.beginTextLayerEdit(layer.id));
    const editingArgs = editArgsForExistingLayer(layer);
    expect(editingArgs.angle).toBe(37);

    act(() => {
      result.current.store.currentArgs.current = { ...editingArgs, text: 'Edited' };
      result.current.layers.commitDirtyTool();
    });

    const replacedLayer = Object.values(result.current.store.layers)[0];
    expect(replacedLayer?.source).toMatchObject({ kind: 'tool', args: { angle: 37, text: 'Edited' } });
    expect(result.current.store.currentArgs.current).toMatchObject({ text: '', rect: null, angle: 0 });
  });

  it('creates only one layer when commitDirtyTool fires after a direct Apply commit', () => {
    const result = setupTextTool();
    const args = makeTextArgs();

    act(() => {
      result.current.store.currentArgs.current = args;
    });

    // Path 1: Apply commits directly (and clears the ref via onChange).
    act(() => {
      result.current.layers.createLayerFromTool({ args });
    });
    // Simulate onChange clearing the ref (as applyText does in Text.tsx).
    act(() => {
      result.current.store.currentArgs.current = { ...args, text: '', rect: null } as ToolArgs;
    });

    // Path 2: a deferred commit runs afterwards — the draft is already cleared,
    // so it must short-circuit without creating a second layer.
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
    expect(Object.keys(result.current.store.layers)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
  });

  it('keeps the replacement raster in runtime state but out of the logical history row', () => {
    // The renderer can rebuild text from its typed source at draw time. PSD rasterization instead
    // uses `tmpCanvas ?? bitmap` as the source for each layer; with neither cache it emits a 1x1
    // layer. Keep the freshly rendered replacement cache on the runtime layer without putting that
    // mutable cache into the history item.
    const originalRaster = new OffscreenCanvas(100, 50);
    const replacementRaster = new OffscreenCanvas(100, 50);
    const result = setupTextTool();
    const args = makeTextArgs();

    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      id: 'mock-layer-1',
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: originalRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    }));
    act(() => {
      result.current.store.currentArgs.current = args;
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    expect(originalLayer?.tmpCanvas).toBe(originalRaster);

    // Armed AFTER the create arm, so the single call it replaces is the replace arm's.
    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      id: 'mock-layer-raster',
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: replacementRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    }));
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs({ text: 'World' });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    const layer = Object.values(result.current.store.layers)[0];
    expect(layer?.tmpCanvas, 'the replacement dropped the raster its creator had already rendered').toBe(
      replacementRaster
    );
    expect(layer?.tmpCanvas).not.toBe(originalLayer?.tmpCanvas);
    expect(layer?.bitmap, 'text source replacement must keep its rendered pixels in tmpCanvas').toBeNull();
    const replacementItem = result.current.store.history.find(
      (item) => item.actionName === REPLACE_LAYER_SOURCE_ACTION
    );
    expect(replacementItem?.layerId).toBe(originalLayer?.id);
    expect(replacementItem?.args).toEqual({ source: layer?.source });
    expect(replacementItem?.args).not.toHaveProperty('tmpCanvas');
    expect(replacementItem?.args).not.toHaveProperty('bitmap');
  });

  it('replaces the selected text layer for distinct text args', () => {
    const result = setupTextTool();
    const argsA = makeTextArgs();
    // As tall as one line of it measures (64 * 1.1 and the padding), as a draft in the editor is. A turned point box
    // keeps its centre when measured and is not held at the canvas edge (PEWORK-2212), so a shorter one would start
    // above the selected layer and be new text.
    const argsB = makeTextArgs({ text: 'World', angle: 29, rect: { x1: 0, y1: 0, x2: 200, y2: 80.4 } });

    act(() => {
      result.current.store.currentArgs.current = argsA;
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    act(() => {
      result.current.store.currentArgs.current = argsB;
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // TWICE, not once: the create arm renders the initial source and the replace arm renders the
    // updated source. The retained replacement cache is required by PSD rasterization even though
    // the canvas renderer can rebuild a text raster from its typed source.
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(2);
    expect(Object.keys(result.current.store.layers)).toHaveLength(1);
    expect(Object.values(result.current.store.layers).map((layer) => layer.id)).toEqual(['mock-layer-1']);
    // Turned, the layer holds the box as it is drawn, and the source keeps it unturned inside.
    const box = { ...(argsB as TextToolArgs).rect!, y2: 80.4 };
    const raster = textRasterBox(box, 29);
    expect(Object.values(result.current.store.layers)[0]?.source).toMatchObject({
      kind: 'tool',
      args: {
        ...argsB,
        rect: { x1: box.x1 - raster.x1, y1: box.y1 - raster.y1, x2: box.x2 - raster.x1, y2: box.y2 - raster.y1 },
      },
    });
    expect(result.current.store.currentArgs.current).toMatchObject({
      angle: 0,
      fontSize: (argsB as TextToolArgs).fontSize,
    });
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(1);
  });

  it('refuses a turned line too long to allocate, creating and replacing, and keeps the draft', () => {
    const result = setupTextTool();
    const report = vi.spyOn(commandStatus, 'reportCommandRefusal');
    // 14000 by 80 turned half a right angle covers some 9950 square: more than one materialization may ask for.
    const long = makeTextArgs({ angle: 45, rect: { x1: 0, y1: 0, x2: 14_000, y2: 80 } });
    const commit = (args: typeof long) => {
      let committed: unknown;
      act(() => {
        result.current.store.currentArgs.current = args;
      });
      act(() => {
        committed = result.current.layers.commitDirtyTool();
      });
      return committed;
    };

    expect(commit(long)).toBeNull();
    expect(createLayerSource).not.toHaveBeenCalled();
    expect(result.current.store.history).toHaveLength(0);
    expect(result.current.store.currentArgs.current).toBe(long);
    expect(report).toHaveBeenLastCalledWith(TURNED_TEXT_TOO_LARGE, expect.any(String));

    // The same line upright asks for its own box only.
    expect(commit(makeTextArgs({ rect: { x1: 0, y1: 0, x2: 14_000, y2: 80 } }))).not.toBeNull();
    const accepted = result.current.store.history.length;

    const turnedInPlace = { ...long, editingLayerId: 'mock-layer-1' };
    expect(commit(turnedInPlace)).toBeNull();
    expect(createLayerSource).toHaveBeenCalledTimes(1);
    expect(result.current.store.history).toHaveLength(accepted);
    expect(result.current.store.currentArgs.current).toBe(turnedInPlace);

    // Autosave keeps saving what is committed, without the draft and without a word about it.
    report.mockClear();
    for (const draft of [long, turnedInPlace]) {
      act(() => {
        result.current.store.currentArgs.current = draft;
      });
      expect(Object.keys(result.current.layers.getLayersForAutosave() ?? {})).toEqual(['mock-layer-1']);
    }
    expect(createLayerSource).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
    report.mockRestore();
  });

  it('holds a replacement to the scale History redraws it at', () => {
    vi.stubGlobal('devicePixelRatio', 2);
    const result = setupTextTool();
    const commit = (args: ReturnType<typeof makeTextArgs>) => {
      let committed: unknown;
      act(() => {
        result.current.store.currentArgs.current = args;
      });
      act(() => {
        committed = result.current.layers.commitDirtyTool();
      });
      return committed;
    };
    const line = { x1: 0, y1: 0, x2: 7000, y2: 80 };

    expect(commit(makeTextArgs({ rect: line }))).not.toBeNull();
    // Turned between the quarters it covers 25M pixels, 100M at the screen's scale.
    expect(commit(makeTextArgs({ rect: line, angle: 45, editingLayerId: 'mock-layer-1' }))).toBeNull();
    expect(createLayerSource).toHaveBeenCalledTimes(1);

    // A conversion keeps a large raster and shrinks the box in it. 80M pixels at the screen's scale: upright, it is not
    // held; turned, it is drawn afresh and refused, however large the layer it replaces.
    const replace = (angle: number) => {
      let replaced: unknown;
      act(() => {
        replaced = result.current.layers.replaceLayerSource('mock-layer-1', {
          kind: 'tool',
          args: { ...(makeTextArgs({ angle }) as TextToolArgs), rect: { x1: 0, y1: 0, x2: 100, y2: 50 } },
          pos: { x: 0, y: 0, width: 5000, height: 4000 },
        });
      });
      return replaced;
    };
    expect(replace(0)).not.toBeNull();
    expect(result.current.store.layers['mock-layer-1']?.pos).toMatchObject({ width: 5000, height: 4000 });
    const drawn = vi.mocked(createLayerSource).mock.calls.length;
    expect(replace(45)).toBeNull();
    expect(createLayerSource).toHaveBeenCalledTimes(drawn);
    vi.unstubAllGlobals();
  });

  it('keeps saving the committed layers while an emptied turned draft is too large to redraw', () => {
    vi.stubGlobal('devicePixelRatio', 1);
    const result = setupTextTool();
    act(() => {
      result.current.store.currentArgs.current = makeTextArgs({ angle: 45, rect: { x1: 0, y1: 0, x2: 7000, y2: 80 } });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });
    const layer = result.current.store.layers['mock-layer-1']!;
    // 25M pixels were admitted at scale 1; zoomed to 200% the same raster would take 100M.
    vi.stubGlobal('devicePixelRatio', 2);
    act(() => result.current.dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: null } }));
    act(() => result.current.dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: layer.id } }));
    act(() => {
      result.current.store.currentArgs.current = { ...editArgsForExistingLayer(layer), text: '' };
    });

    expect(Object.keys(result.current.layers.getLayersForAutosave() ?? {})).toEqual([layer.id]);
    expect(createLayerSource).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('replaces the selected text layer when the same text is applied again', () => {
    const result = setupTextTool();
    const args = makeTextArgs();

    act(() => {
      result.current.store.currentArgs.current = args;
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // The first commit selected the created layer. Re-arming the exact same args edits that
    // selected source instead of leaving a duplicate layer behind.
    act(() => {
      result.current.store.currentArgs.current = args;
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // Two renders for the reason the test above gives: one for the create, one for the replacement.
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(2);
    expect(Object.keys(result.current.store.layers)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(1);
  });

  it('commits an empty existing text edit through one replacement with its original geometry', () => {
    const result = setupTextTool();
    const originalArgs = makeTextArgs({ rect: { x1: 100, y1: 50, x2: 200, y2: 100 } });

    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));

    const editingArgs = editArgsForExistingLayer(originalLayer);
    const emptiedArgs = { ...editingArgs, text: '' };
    act(() => {
      result.current.store.currentArgs.current = emptiedArgs;
      result.current.layers.commitDirtyTool();
    });

    const committedLayer = result.current.store.layers[originalLayer.id];
    const originalSource = originalLayer.source;
    if (originalSource?.kind !== 'tool' || originalSource.args.toolName !== 'text') {
      throw new Error('created source was not a text layer');
    }
    const originalRect = originalSource.args.rect;
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(2);
    expect(Object.keys(result.current.store.layers)).toEqual([originalLayer.id]);
    expect(committedLayer?.source).toMatchObject({
      kind: 'tool',
      args: { text: '', rect: originalRect },
    });
    expect(committedLayer?.pos).toEqual(originalLayer.pos);
    expect(committedLayer?.pos.width).toBeGreaterThan(0);
    expect(committedLayer?.pos.height).toBeGreaterThan(0);
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(1);
    expect(result.current.store.currentArgs.current).toMatchObject({ text: '', rect: null });
    expect(result.current.store.currentArgs.current).not.toHaveProperty('editingLayerId');
    expect(result.current.store.previewLayers.current).not.toHaveProperty(originalLayer.id);

    act(() => result.current.layers.commitDirtyTool());
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(2);
    expect(result.current.store.layers[originalLayer.id]?.source).toMatchObject({
      kind: 'tool',
      args: { text: '' },
    });
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(1);
  });

  it('closes a new empty text draft without creating an empty layer', () => {
    const result = setupTextTool();
    const emptyDraft = makeTextArgs({ text: '' });

    act(() => {
      result.current.store.currentArgs.current = emptyDraft;
      result.current.layers.commitDirtyTool();
    });

    expect(vi.mocked(createLayerSource)).not.toHaveBeenCalled();
    expect(result.current.store.layers).toEqual({});
    expect(result.current.store.history).toEqual([]);
    expect(result.current.store.currentArgs.current).toMatchObject({ text: '', rect: null });
  });

  it('preserves an empty edit preview and draft when replacement rendering fails', () => {
    const result = setupTextTool();
    const originalArgs = makeTextArgs({ rect: { x1: 100, y1: 50, x2: 200, y2: 100 } });
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));

    const editingArgs = editArgsForExistingLayer(originalLayer);
    const emptiedArgs = { ...editingArgs, text: '' };
    result.current.store.currentArgs.current = emptiedArgs;
    vi.mocked(createLayerSource).mockImplementationOnce(() => {
      throw new Error('render failed');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    try {
      act(() => {
        committed = result.current.layers.commitDirtyTool();
      });
    } finally {
      error.mockRestore();
    }

    expect(committed).toBeNull();
    expect(result.current.store.currentArgs.current).toBe(emptiedArgs);
    expect(result.current.store.layers[originalLayer.id]?.source).toEqual(originalLayer.source);
    expect(result.current.store.previewLayers.current[originalLayer.id]?.layer.source).toEqual(originalLayer.source);
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(0);
  });

  it('refuses an empty replacement with invalid committed geometry and preserves the edit', () => {
    const result = setupTextTool();
    const originalArgs = makeTextArgs();
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    const originalSource = originalLayer.source;
    if (originalSource?.kind !== 'tool' || originalSource.args.toolName !== 'text') {
      throw new Error('created source was not a text layer');
    }
    const invalidRect = { x1: 0, y1: 0, x2: 0, y2: 50 };
    result.current.store.layers[originalLayer.id] = {
      ...originalLayer,
      source: { ...originalSource, args: { ...originalSource.args, rect: invalidRect } },
    };
    const emptiedArgs = makeTextArgs({ text: '', editingLayerId: originalLayer.id });
    result.current.store.currentArgs.current = emptiedArgs;

    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    act(() => {
      committed = result.current.layers.commitDirtyTool();
    });

    expect(committed).toBeNull();
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
    expect(result.current.store.currentArgs.current).toBe(emptiedArgs);
    expect(result.current.store.layers[originalLayer.id]?.source).toMatchObject({
      kind: 'tool',
      args: { text: 'Hello', rect: invalidRect },
    });
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(0);
  });

  it('preserves the active preview and refuses a duplicate when replacement rendering fails', () => {
    const result = setupTextTool();
    const originalArgs = makeTextArgs();
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));

    const editedArgs = makeTextArgs({ text: 'Updated', editingLayerId: originalLayer.id });
    result.current.store.currentArgs.current = editedArgs;
    vi.mocked(createLayerSource).mockImplementationOnce(() => {
      throw new Error('render failed');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    try {
      act(() => {
        committed = result.current.layers.commitDirtyTool();
      });
    } finally {
      error.mockRestore();
    }

    expect(committed).toBeNull();
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(2);
    expect(Object.keys(result.current.store.layers)).toEqual([originalLayer.id]);
    expect(result.current.store.layers[originalLayer.id]?.source).toEqual(originalLayer.source);
    expect(result.current.store.layers[originalLayer.id]?.tmpCanvas).toBe(originalLayer.tmpCanvas);
    expect(result.current.store.layers[originalLayer.id]?.bitmap).toBe(originalLayer.bitmap);
    expect(result.current.store.previewLayers.current[originalLayer.id]?.layer.source).toEqual(originalLayer.source);
    expect(result.current.store.currentArgs.current).toBe(editedArgs);
    expect(result.current.store.history.filter((item) => item.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
    expect(result.current.store.history.filter((item) => item.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(
      0
    );
  });

  it('commits a typed source replacement to legacy history when durable planning throws', async () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const result = setupTextTool();
    const originalRaster = new OffscreenCanvas(100, 50);
    const replacementRaster = new OffscreenCanvas(100, 50);
    const originalArgs = makeTextArgs();
    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      id: 'mock-layer-1',
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: originalRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    }));
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));
    const durableDocumentBeforeEdit = result.current.store.durableDocument;
    if (!durableDocumentBeforeEdit) throw new Error('the opening text layer has no durable shadow document');
    const durableHistoryIdsBeforeEdit = durableDocumentBeforeEdit.history.map((entry) => entry.id);
    const legacyHistoryIdsBeforeEdit = result.current.store.history.map((entry) => entry.id);

    const editedArgs = makeTextArgs({ text: 'Updated', editingLayerId: originalLayer.id });
    result.current.store.currentArgs.current = editedArgs;
    vi.mocked(createLayerSource).mockClear();
    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      id: 'mock-layer-raster',
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: replacementRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    }));
    planHistoryAppend.mockClear();
    const planningError = new Error('durable source plan failed');
    planHistoryAppend.mockImplementationOnce(() => {
      throw planningError;
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    let loggedCalls: readonly (readonly unknown[])[];
    try {
      act(() => {
        committed = result.current.layers.commitDirtyTool();
      });
      loggedCalls = log.mock.calls.map((call) => [...call]);
    } finally {
      log.mockRestore();
    }

    expect(loggedCalls).toEqual([['Unable to plan durable history for a layer source edit', planningError]]);
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledOnce();
    expect(planHistoryAppend).toHaveBeenCalledOnce();
    expect(planHistoryAppend).toHaveBeenCalledWith(
      expect.objectContaining({
        item: expect.objectContaining({
          actionName: REPLACE_LAYER_SOURCE_ACTION,
          layerId: originalLayer.id,
          args: {
            source: expect.objectContaining({
              kind: 'tool',
              args: expect.objectContaining({ toolName: 'text', text: 'Updated' }),
            }),
          },
        }),
      })
    );
    expect(committed).not.toBeNull();
    expect(Object.keys(result.current.store.layers)).toEqual([originalLayer.id]);
    const replacementLayer = result.current.store.layers[originalLayer.id];
    expect(replacementLayer?.source).toMatchObject({ kind: 'tool', args: { toolName: 'text', text: 'Updated' } });
    expect(replacementLayer?.tmpCanvas).toBe(replacementRaster);
    expect(replacementLayer?.tmpCanvas).not.toBe(originalLayer.tmpCanvas);
    expect(replacementLayer?.bitmap).toBeNull();
    const replacementItem = result.current.store.history.at(-1);
    expect(replacementItem).toMatchObject({
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId: originalLayer.id,
      args: { source: replacementLayer?.source },
    });
    if (!replacementItem) throw new Error('planning failure did not publish a legacy replacement entry');
    expect(result.current.store.history.map((entry) => entry.id)).toEqual([
      ...legacyHistoryIdsBeforeEdit,
      replacementItem.id,
    ]);
    expect(replacementItem.args).not.toHaveProperty('tmpCanvas');
    expect(replacementItem.args).not.toHaveProperty('bitmap');
    expect(result.current.store.durableStatus).toBe('current');
    const durableReplacement = result.current.store.durableDocument?.history.at(-1);
    expect(result.current.store.durableDocument?.history.map((entry) => entry.id)).toEqual([
      ...durableHistoryIdsBeforeEdit,
      replacementItem.id,
    ]);
    expect(durableReplacement?.operation).toMatchObject({
      kind: 'replace-layer-source',
      source: { kind: 'text', args: { text: 'Updated' } },
    });
    expect(result.current.store.durableDocument?.cursor).toBe(durableHistoryIdsBeforeEdit.length);
    expect(result.current.store.renderSelector.source).toBe('legacy');
    expect(result.current.store.durablePresentation).toEqual({ status: 'unpublished', cursor: null, reason: null });
    expect(result.current.store.durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();

    const appendedRuntimeLayer = result.current.store.layers[originalLayer.id];
    const appendedStore = result.current.store;
    const appendedCursor = appendedStore.historyIndex;
    expect(appendedCursor).toBe(1);
    act(() => {
      result.current.dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { layers: appendedStore.layers, deletedLayers: appendedStore.deletedLayers, activeLayerId: null },
          timeline: {
            entries: appendedStore.history,
            cursor: appendedStore.historyIndex,
            branchRevision: appendedStore.branchRevision,
          },
        },
      });
    });
    expect(result.current.store.renderSelector.source).toBe('pending');

    let outcome: Awaited<ReturnType<typeof appendedStore.publishDurableNavigationPresentation>> | undefined;
    await act(async () => {
      outcome = await result.current.store.publishDurableNavigationPresentation();
      await Promise.resolve();
    });
    expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'ownership-unproven', cursor: appendedCursor });
    expect(result.current.store.renderSelector.source).toBe('legacy');
    expect(result.current.store.durablePresentation).toMatchObject({
      status: 'legacy-fallback',
      reason: 'ownership-unproven',
      cursor: appendedCursor,
    });
    expect(result.current.store.layers[originalLayer.id]?.tmpCanvas).toBe(appendedRuntimeLayer.tmpCanvas);
    expect(result.current.store.layers[originalLayer.id]?.bitmap).toBe(appendedRuntimeLayer.bitmap);
    expect(result.current.store.durableRenderProjection).toBeNull();
    expect(compose).not.toHaveBeenCalled();
  });

  it('preserves a typed legacy append when source planning and shadow conversion both throw', () => {
    const compose = vi.spyOn(durableCompositor, 'composeDurableDocument');
    const result = setupTextTool();
    const originalRaster = new OffscreenCanvas(100, 50);
    const replacementRaster = new OffscreenCanvas(100, 50);
    const originalArgs = makeTextArgs();
    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      id: 'mock-layer-1',
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: originalRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    }));
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });

    const originalLayer = result.current.store.layers['mock-layer-1'];
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));
    const historyBeforeEdit = [...result.current.store.history];
    const editedArgs = makeTextArgs({ text: 'Updated', editingLayerId: originalLayer.id });
    result.current.store.currentArgs.current = editedArgs;
    vi.mocked(createLayerSource).mockClear();
    vi.mocked(createLayerSource).mockImplementationOnce((params: { source: unknown }): Layer => ({
      id: 'mock-layer-raster',
      name: 'Mock',
      isBedrock: false,
      tmpCanvas: replacementRaster,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 100, height: 50 },
      presentationBounds: null,
      operations: [],
      source: params.source as Layer['source'],
    }));

    const planningError = new Error('producer source plan failed');
    const deriveError = new Error('store source derivation failed');
    const conversionError = new Error('full shadow conversion failed');
    planHistoryAppend.mockImplementationOnce(() => {
      throw planningError;
    });
    const derive = vi.spyOn(historyAdapter, 'deriveReplaceLayerSourceEntry').mockImplementation(() => {
      throw deriveError;
    });
    const convert = vi.spyOn(historyAdapter, 'convertLegacyHistorySafely').mockImplementation(() => {
      throw conversionError;
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    let deriveCalls: number;
    let conversionCalls: number;
    try {
      act(() => {
        committed = result.current.layers.commitDirtyTool();
      });
      deriveCalls = derive.mock.calls.length;
      conversionCalls = convert.mock.calls.length;
    } finally {
      derive.mockRestore();
      convert.mockRestore();
      log.mockRestore();
    }

    expect(committed).not.toBeNull();
    expect(deriveCalls).toBe(1);
    expect(conversionCalls).toBe(1);
    const store = result.current.store;
    expect(store.history).toHaveLength(historyBeforeEdit.length + 1);
    expect(store.historyIndex).toBe(historyBeforeEdit.length);
    const replacement = store.history.at(-1);
    expect(replacement).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION, layerId: originalLayer.id });
    expect(replacement?.args).not.toHaveProperty('tmpCanvas');
    expect(replacement?.args).not.toHaveProperty('bitmap');
    expect(store.layers[originalLayer.id]?.tmpCanvas).toBe(replacementRaster);
    expect(store.layers[originalLayer.id]?.bitmap).toBeNull();
    expect(store.durableStatus).toBe('unavailable');
    expect(store.durableDocument).toBeNull();
    expect(store.durableDiagnostics).toContainEqual(
      expect.objectContaining({ severity: 'error', code: 'conversion-failed', message: conversionError.message })
    );
    expect(store.renderSelector.source).toBe('legacy');
    expect(compose).not.toHaveBeenCalled();
  });

  it('clears a stale explicit text edit target without creating a duplicate layer', () => {
    const result = setupTextTool();
    const originalArgs = makeTextArgs();
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const before = vi.mocked(createLayerSource).mock.calls.length;
    const editedArgs = makeTextArgs({ text: 'Updated', editingLayerId: 'missing-layer' });
    act(() => result.current.layers.beginTextLayerEdit('mock-layer-1'));
    const stalePreview = result.current.store.previewLayers.current['mock-layer-1'];
    if (!stalePreview) throw new Error('no preview for existing text layer');
    delete result.current.store.previewLayers.current['mock-layer-1'];
    result.current.store.previewLayers.current['missing-layer'] = stalePreview;
    result.current.store.currentArgs.current = editedArgs;
    expect(Object.keys(result.current.store.previewLayers.current)).toEqual(['missing-layer']);

    let committed: ReturnType<typeof result.current.layers.commitDirtyTool> = null;
    act(() => {
      committed = result.current.layers.commitDirtyTool();
    });

    expect(committed).toEqual(result.current.store.layers);
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(before);
    expect(Object.keys(result.current.store.layers)).toEqual(['mock-layer-1']);
    expect(result.current.store.currentArgs.current).toMatchObject({ text: '', rect: null });
    expect(result.current.store.currentArgs.current).not.toHaveProperty('editingLayerId');
    expect(result.current.store.previewLayers.current).not.toHaveProperty('missing-layer');
  });

  it('commits nothing while the draft rect is cleared even if the text survives', () => {
    const result = setupTextTool();

    act(() => {
      result.current.store.currentArgs.current = {
        ...makeTextArgs(),
        rect: null,
      } as ToolArgs;
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    expect(vi.mocked(createLayerSource)).not.toHaveBeenCalled();
    expect(Object.keys(result.current.store.layers)).toHaveLength(0);
    expect(result.current.store.history).toEqual([]);
  });

  it('leaves the text tool draft alone when the tool is not text', () => {
    const result = setupTextTool();
    const args = makeTextArgs();

    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'shape' });
    });
    act(() => {
      result.current.store.currentArgs.current = args;
    });

    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // The text branch is keyed on the active tool, so switching away leaves the
    // shared draft completely untouched.
    expect(vi.mocked(createLayerSource)).not.toHaveBeenCalled();
    expect(result.current.store.currentArgs.current).toBe(args);
    expect(result.current.store.history).toEqual([]);
  });
});

describe('Text draft preservation during history navigation', () => {
  beforeEach(() => {
    vi.mocked(createLayerSource).mockClear();
    mockLayerId.counter = 0;
  });

  function installTextDocument(result: ReturnType<typeof setupTextToolWithHistory>) {
    const pos = { x: 0, y: 0, width: 100, height: 50 };
    const size = { width: 800, height: 600 };
    const frame = documentFrameFromSize(size);
    const originalArgs = makeTextArgs({ placeholderUntouched: false }) as TextToolArgs;
    const layer: Layer = {
      id: 'history-text-layer',
      name: 'Original text',
      isBedrock: false,
      tmpCanvas: new OffscreenCanvas(100, 50),
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos,
      presentationBounds: null,
      operations: [],
      source: { kind: 'tool', args: originalArgs, pos, isBedrock: false },
    };
    const layers = { [layer.id]: layer };
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'text-history-navigation',
          history: [
            {
              id: 'text-history-opening',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: layer.id,
              documentSource: { layers, size, frame },
            },
            {
              id: 'text-history-rename',
              actionName: RENAME_LAYER_ACTION,
              layerId: layer.id,
              args: { name: 'Renamed' },
            },
          ],
          historyIndex: 1,
          updates: { layers, totalSize: size, documentFrame: frame, hasImage: true },
        },
      });
    });
    return { layer, frame };
  }

  it('commits a new Text draft before undo and leaves the new layer available to redo', async () => {
    const result = setupTextToolWithHistory();
    installTextDocument(result);
    const draft = makeTextArgs({
      text: 'New layer text',
      rect: { x1: 220, y1: 120, x2: 340, y2: 180 },
      placeholderUntouched: false,
    });
    act(() => {
      result.current.store.currentArgs.current = draft;
    });

    await act(async () => {
      await result.current.history.undo();
    });

    const createdEntry = result.current.store.history.at(-1);
    expect(createdEntry).toMatchObject({
      actionName: NEW_LAYER_ACTION,
      layerSource: { kind: 'tool', args: { text: 'New layer text' } },
    });
    expect(result.current.store.historyIndex).toBe(0);
    expect(Object.values(result.current.store.layers)).toHaveLength(1);

    if (!createdEntry) throw new Error('new Text layer was not recorded');
    await act(async () => {
      await result.current.history.resetHistoryTo({
        historyId: createdEntry.id,
        documentId: result.current.store.documentId,
        documentRevision: result.current.store.documentRevision,
      });
    });
    expect(result.current.store.layers[createdEntry.layerId]?.source).toMatchObject({
      kind: 'tool',
      args: { text: 'New layer text' },
    });
  });

  it('refuses history navigation when a Text-shaped draft belongs to another active tool', async () => {
    const result = setupTextToolWithHistory();
    const { layer } = installTextDocument(result);
    const draft = makeTextArgs({ text: 'Preserve this draft', editingLayerId: layer.id }) as TextToolArgs;
    act(() => {
      result.current.store.currentArgs.current = draft;
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'brush' });
    });
    const beforeHistory = [...result.current.store.history];

    await act(async () => {
      await result.current.history.undo();
    });

    expect(result.current.store.currentArgs.current).toBe(draft);
    expect(result.current.store.history).toEqual(beforeHistory);
    expect(result.current.store.historyIndex).toBe(1);
  });

  it('commits before undo, keeps the selected row by ID, and retains redo edits across branch pruning', async () => {
    const result = setupTextToolWithHistory();
    const { layer, frame } = installTextDocument(result);
    act(() => result.current.layers.beginTextLayerEdit(layer.id));
    const firstDraft = { ...editArgsForExistingLayer(layer, frame), text: 'Updated', editingLayerId: layer.id };
    act(() => {
      result.current.store.currentArgs.current = firstDraft;
    });

    await act(async () => {
      await result.current.history.undo();
    });

    const firstReplacement = result.current.store.history.at(-1);
    expect(firstReplacement).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION, layerId: layer.id });
    expect(firstReplacement?.args).toMatchObject({ source: { args: { text: 'Updated' } } });
    expect(result.current.store.historyIndex).toBe(0);
    expect(result.current.store.history[0]?.id).toBe('text-history-opening');

    if (!firstReplacement) throw new Error('history navigation did not persist the Text edit');
    await act(async () => {
      await result.current.history.resetHistoryTo({
        historyId: firstReplacement.id,
        documentId: result.current.store.documentId,
        documentRevision: result.current.store.documentRevision,
      });
    });
    expect(result.current.store.layers[layer.id]?.source).toMatchObject({
      kind: 'tool',
      args: { text: 'Updated' },
    });

    // At the opening row, redo points to the old rename entry. A new edit
    // commits on a fresh branch and prunes that row, so redo must not follow its
    // stale numeric index and replay the newly appended Text entry by accident.
    await act(async () => {
      await result.current.history.resetHistoryTo({
        historyId: 'text-history-opening',
        documentId: result.current.store.documentId,
        documentRevision: result.current.store.documentRevision,
      });
    });
    act(() => result.current.layers.beginTextLayerEdit(layer.id));
    const branchDraft = { ...editArgsForExistingLayer(layer, frame), text: 'Branched edit', editingLayerId: layer.id };
    act(() => {
      result.current.store.currentArgs.current = branchDraft;
    });
    await act(async () => {
      await result.current.history.redo();
    });

    expect(result.current.store.history).toHaveLength(2);
    expect(result.current.store.history[0]?.id).toBe('text-history-opening');
    expect(result.current.store.history[1]?.actionName).toBe(REPLACE_LAYER_SOURCE_ACTION);
    expect(result.current.store.historyIndex).toBe(1);
    expect(result.current.store.layers[layer.id]?.source).toMatchObject({
      kind: 'tool',
      args: { text: 'Branched edit' },
    });
  });

  it('preserves a draft when its edited layer is missing instead of letting commitDirtyTool clear it', async () => {
    const result = setupTextToolWithHistory();
    const { layer } = installTextDocument(result);
    const draft = makeTextArgs({ text: 'Keep this', editingLayerId: 'missing-text-layer' });
    act(() => {
      result.current.store.currentArgs.current = draft;
    });
    const beforeHistory = [...result.current.store.history];

    await act(async () => {
      await result.current.history.undo();
    });

    expect(result.current.store.currentArgs.current).toBe(draft);
    expect(result.current.store.history).toEqual(beforeHistory);
    expect(result.current.store.historyIndex).toBe(1);
    expect(result.current.store.layers[layer.id]?.source).toMatchObject({
      kind: 'tool',
      args: { text: 'Hello' },
    });
  });

  it('commits Text before toggling a history entry and replays the post-commit branch revision', async () => {
    const result = setupTextToolWithHistory();
    const { layer, frame } = installTextDocument(result);
    const initialBranchRevision = result.current.store.branchRevision;
    act(() => result.current.layers.beginTextLayerEdit(layer.id));
    act(() => {
      result.current.store.currentArgs.current = {
        ...editArgsForExistingLayer(layer, frame),
        text: 'Toggle branch edit',
        editingLayerId: layer.id,
      };
    });

    await act(async () => {
      await result.current.history.toggleDisabled('text-history-rename');
    });

    expect(result.current.store.history).toHaveLength(3);
    expect(result.current.store.history[1]).toMatchObject({ id: 'text-history-rename', disabled: true });
    expect(result.current.store.history[2]?.actionName).toBe(REPLACE_LAYER_SOURCE_ACTION);
    expect(result.current.store.historyIndex).toBe(2);
    expect(result.current.store.branchRevision).toBe(initialBranchRevision + 2);
    expect(result.current.store.layers[layer.id]?.source).toMatchObject({
      kind: 'tool',
      args: { text: 'Toggle branch edit' },
    });
  });

  it('commits an empty existing Text edit before navigating', async () => {
    const result = setupTextToolWithHistory();
    const { layer, frame } = installTextDocument(result);
    act(() => result.current.layers.beginTextLayerEdit(layer.id));
    act(() => {
      result.current.store.currentArgs.current = {
        ...editArgsForExistingLayer(layer, frame),
        text: '',
        editingLayerId: layer.id,
      };
    });

    await act(async () => {
      await result.current.history.undo();
    });

    const replacement = result.current.store.history.at(-1);
    expect(replacement).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION, layerId: layer.id });
    expect(replacement?.args).toMatchObject({ source: { args: { text: '' } } });
    expect(result.current.store.historyIndex).toBe(0);

    if (!replacement) throw new Error('empty Text replacement was not recorded');
    await act(async () => {
      await result.current.history.resetHistoryTo({
        historyId: replacement.id,
        documentId: result.current.store.documentId,
        documentRevision: result.current.store.documentRevision,
      });
    });
    expect(result.current.store.layers[layer.id]?.source).toMatchObject({ kind: 'tool', args: { text: '' } });
  });
});

/**
 * PEWORK-275: the Text pre-commit branch of `resetHistoryTo` and `toggleDisabled` when two legacy rows
 * share one `id`. `architecture-history-identity.test.tsx` pins the plain lookups; these pin the ones that
 * run AFTER a live Text draft has been committed, which need a Text session and so live in this harness
 * (only `createLayerSource` is stubbed, so no rasteriser is involved). The contract is the same one:
 * BASELINE is what the code does today, DESIRED is `it.fails` so it turns red the day the lookups stop
 * taking the first occurrence and whoever changes them removes the marker.
 */
describe('Text draft with duplicate history row IDs', () => {
  beforeEach(() => {
    vi.mocked(createLayerSource).mockClear();
    mockLayerId.counter = 0;
  });

  /** Rows 1 and 3 share the ID `dup`; row `i` renames the layer `R<i>`, so the layer name says which row it is at. */
  function installDuplicateIdDocument(result: ReturnType<typeof setupTextToolWithHistory>) {
    const pos = { x: 0, y: 0, width: 100, height: 50 };
    const size = { width: 800, height: 600 };
    const frame = documentFrameFromSize(size);
    const layer: Layer = {
      id: 'dup-text-layer',
      name: 'R4',
      isBedrock: false,
      tmpCanvas: new OffscreenCanvas(100, 50),
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos,
      presentationBounds: null,
      operations: [],
      source: {
        kind: 'tool',
        args: makeTextArgs({ placeholderUntouched: false }) as TextToolArgs,
        pos,
        isBedrock: false,
      },
    };
    const opening = { ...layer, name: 'R0' };
    const ids = ['text-dup-opening', 'dup', 'text-dup-x', 'dup', 'text-dup-y'];
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'text-history-duplicate-ids',
          history: ids.map((id, index) =>
            index === 0
              ? {
                  id,
                  actionName: OPEN_DOCUMENT_ACTION,
                  layerId: layer.id,
                  documentSource: { layers: { [layer.id]: opening }, size, frame },
                }
              : { id, actionName: RENAME_LAYER_ACTION, layerId: layer.id, args: { name: `R${index}` } }
          ),
          historyIndex: 4,
          updates: { layers: { [layer.id]: layer }, totalSize: size, documentFrame: frame, hasImage: true },
        },
      });
    });
    return layer;
  }

  /** A live Text draft that creates a new layer, so committing it appends a row at the tip. */
  const armDraft = (result: ReturnType<typeof setupTextToolWithHistory>) => {
    const draft = makeTextArgs({
      text: 'Draft over duplicate rows',
      rect: { x1: 220, y1: 120, x2: 340, y2: 180 },
      placeholderUntouched: false,
    });
    act(() => {
      result.current.store.currentArgs.current = draft;
    });
    return draft;
  };

  const rowIds = (result: ReturnType<typeof setupTextToolWithHistory>) => result.current.store.history.map((h) => h.id);

  function mounted() {
    const result = setupTextToolWithHistory();
    const layer = installDuplicateIdDocument(result);
    // The fixture really mounted these rows at this cursor; otherwise every case below is vacuous.
    expect(rowIds(result)).toEqual(['text-dup-opening', 'dup', 'text-dup-x', 'dup', 'text-dup-y']);
    expect(result.current.store.historyIndex).toBe(4);
    return { result, layer };
  }

  it('control: a live draft commits before Undo toward a UNIQUE row, and Undo lands on it', async () => {
    const { result, layer } = mounted();
    armDraft(result);

    await act(async () => {
      // Row 2 has a unique ID, so the post-commit lookup has only one row to find.
      await result.current.history.resetHistoryTo({
        historyId: 'text-dup-x',
        documentId: result.current.store.documentId,
        documentRevision: result.current.store.documentRevision,
      });
    });

    // The draft was committed (one appended row, none lost) and navigation then landed on row 2.
    expect(rowIds(result).slice(0, 5)).toEqual(['text-dup-opening', 'dup', 'text-dup-x', 'dup', 'text-dup-y']);
    expect(result.current.store.history).toHaveLength(6);
    expect(result.current.store.history[5]?.actionName).toBe(NEW_LAYER_ACTION);
    expect(result.current.store.historyIndex).toBe(2);
    expect(result.current.store.layers[layer.id]?.name).toBe('R2');
  });

  it('BASELINE: Undo toward a row whose ID repeats commits the draft, then lands on the FIRST occurrence', async () => {
    const { result, layer } = mounted();
    armDraft(result);

    // Row 3 (`dup`) is the adjacent row of a cursor at row 4. The re-resolution after the commit looks the
    // ID up again with the same first-match `findIndex`, so it ends on row 1, two rows from the one asked for.
    await act(async () => {
      await result.current.history.undo();
    });

    expect(result.current.store.history).toHaveLength(6);
    expect(result.current.store.history[5]?.actionName).toBe(NEW_LAYER_ACTION);
    expect(result.current.store.historyIndex).toBe(1);
    expect(result.current.store.layers[layer.id]?.name).toBe('R1');
  });

  it('BASELINE: toggleDisabled on a repeated ID commits the draft, then disables the FIRST occurrence', async () => {
    const { result } = mounted();
    armDraft(result);

    await act(async () => {
      await result.current.history.toggleDisabled('dup');
    });

    expect(result.current.store.history).toHaveLength(6);
    expect(result.current.store.history.map((h) => Boolean(h.disabled))).toEqual([
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it.fails(
    'DESIRED: Undo with a live draft moves to the adjacent row, not the first occurrence of its ID',
    async () => {
      const { result } = mounted();
      armDraft(result);

      await act(async () => {
        await result.current.history.undo();
      });

      expect(result.current.store.historyIndex).toBe(3);
    }
  );

  it.fails('DESIRED: an ID-only jump to an ambiguous ID is refused with the draft kept and no row added', async () => {
    const { result } = mounted();
    const draft = armDraft(result);
    const before = [...result.current.store.history];

    await act(async () => {
      await result.current.history.resetHistoryTo({
        historyId: 'dup',
        documentId: result.current.store.documentId,
        documentRevision: result.current.store.documentRevision,
      });
    });

    expect(result.current.store.currentArgs.current).toBe(draft);
    expect(result.current.store.history).toEqual(before);
    expect(result.current.store.historyIndex).toBe(4);
  });

  it.fails('DESIRED: toggleDisabled on an ambiguous ID is refused with the draft kept and no row added', async () => {
    const { result } = mounted();
    const draft = armDraft(result);
    const before = [...result.current.store.history];

    await act(async () => {
      await result.current.history.toggleDisabled('dup');
    });

    expect(result.current.store.currentArgs.current).toBe(draft);
    expect(result.current.store.history).toEqual(before);
  });
});

describe('useLayers text commit publishes the cleared draft', () => {
  beforeEach(() => {
    vi.mocked(createLayerSource).mockClear();
    // Same rewind as the suite above, for the same reason.
    mockLayerId.counter = 0;
  });

  it('clears the draft the Apply button reads when commitDirtyTool commits it', () => {
    const result = setupSharedDraft();

    expect(result.current.tool.getToolArgs('text')).toMatchObject({ text: 'Hello' });

    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // `Text.tsx:86` clears through `setToolArgs`, and its Apply button is disabled on
    // `!text || !rect` of the React args. A commit that only cleared the imperative ref
    // would leave those args armed with text that is already on the canvas.
    const draft = result.current.tool.getToolArgs('text');
    expect(draft).toMatchObject({ text: '', rect: null });
    expect(draft).toBe(result.current.store.currentArgs.current);
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
  });

  it('creates no second layer when the tool is switched away and back after a commit', () => {
    const result = setupSharedDraft();

    act(() => {
      result.current.layers.commitDirtyTool();
    });
    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'shape' });
    });
    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });
    act(() => {
      result.current.layers.commitDirtyTool();
    });

    // Coming back to the tool republishes its `toolState.args` (useCurrentTool.tsx:51).
    // A draft the commit left behind there is a second commit of the same text, not a
    // restored draft the user never asked for.
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
    expect(Object.keys(result.current.store.layers)).toHaveLength(1);
    expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
  });

  it('leaves nothing for Apply to commit after commitDirtyTool already committed it', () => {
    const result = setupSharedDraft();

    act(() => {
      result.current.layers.commitDirtyTool();
    });

    const draft = result.current.tool.getToolArgs('text')!;
    if (draft.text && draft.rect) {
      act(() => {
        result.current.layers.createLayerFromTool({ args: draft });
      });
    }

    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
    expect(Object.keys(result.current.store.layers)).toHaveLength(1);
  });
});

describe('useLayers text autosave snapshot', () => {
  beforeEach(() => {
    vi.mocked(createLayerSource).mockClear();
    mockLayerId.counter = 0;
  });

  it('includes a new text draft without mutating its editor state or history', () => {
    const result = setupSharedDraft();
    const draft = result.current.tool.getToolArgs('text');
    const history = result.current.store.history;

    const autosaveLayers = result.current.layers.getLayersForAutosave();

    expect(autosaveLayers?.['mock-layer-1']?.source).toMatchObject({
      kind: 'tool',
      args: expect.objectContaining({ toolName: 'text', text: 'Hello' }),
    });
    expect(result.current.store.layers).toEqual({});
    expect(result.current.store.history).toEqual(history);
    expect(result.current.store.currentArgs.current).toBe(draft);
    expect(result.current.tool.getToolArgs('text')).toBe(draft);
    expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(1);
  });

  it('keeps a transient font preview out of autosave and document commits', () => {
    const result = setupSharedDraft();
    const committedArgs = result.current.tool.getToolArgsForCommit('text');
    if (!committedArgs) throw new Error('the committed Text args are missing');
    const previewArgs = {
      ...committedArgs,
      fontFamily: 'Impact',
      rect: { ...committedArgs.rect!, x2: committedArgs.rect!.x2 + 20 },
    } as ToolArgs;

    act(() => result.current.tool.setToolArgs(previewArgs, { persistSettings: false, transientPreview: true }));

    expect(result.current.tool.getToolArgs('text')).toMatchObject({ fontFamily: 'Impact' });
    expect(result.current.tool.getToolArgsForCommit('text')).toMatchObject({ fontFamily: 'Arial' });
    expect(result.current.store.currentArgs.current).toMatchObject({ fontFamily: 'Impact' });
    expect(result.current.store.currentArgsForCommit.current).toMatchObject({ fontFamily: 'Arial' });

    const autosaveLayers = result.current.layers.getLayersForAutosave();
    const autosavedArgs = autosaveLayers?.['mock-layer-1']?.source;
    expect(autosavedArgs?.kind).toBe('tool');
    if (autosavedArgs?.kind !== 'tool') throw new Error('the Text draft was not serialized');
    expect(autosavedArgs.args).toMatchObject({ fontFamily: 'Arial', rect: committedArgs.rect });

    const layersBeforeCommit = new Set(Object.keys(result.current.store.layers));
    act(() => result.current.layers.commitDirtyTool());
    const committedLayer = Object.values(result.current.store.layers).find(
      (layer) => !layersBeforeCommit.has(layer.id) && layer.source?.kind === 'tool'
    );
    expect(committedLayer?.source?.kind).toBe('tool');
    if (committedLayer?.source?.kind !== 'tool') throw new Error('the Text layer was not committed');
    expect(committedLayer.source.args).toMatchObject({ fontFamily: 'Arial', rect: committedArgs.rect });
  });

  it('includes edited text in the autosave snapshot without replacing the live layer', () => {
    const result = setupSharedDraft();
    act(() => result.current.layers.commitDirtyTool());
    const originalLayer = result.current.store.layers['mock-layer-1'];
    if (!originalLayer) throw new Error('the committed text layer is missing');
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));
    const preview = result.current.store.previewLayers.current[originalLayer.id];
    if (!preview) throw new Error('the active text edit preview is missing');

    const editedArgs = { ...editArgsForExistingLayer(originalLayer), text: 'Updated' };
    act(() => result.current.tool.setToolArgs(editedArgs));
    const history = result.current.store.history;

    const autosaveLayers = result.current.layers.getLayersForAutosave();

    expect(autosaveLayers?.[originalLayer.id]?.source).toMatchObject({
      kind: 'tool',
      args: expect.objectContaining({ toolName: 'text', text: 'Updated' }),
    });
    expect(result.current.store.layers[originalLayer.id]?.source).toMatchObject({
      kind: 'tool',
      args: expect.objectContaining({ toolName: 'text', text: 'Hello' }),
    });
    expect(result.current.store.history).toEqual(history);
    expect(result.current.tool.getToolArgs('text')).toBe(editedArgs);
    expect(result.current.store.previewLayers.current[originalLayer.id]).toBe(preview);
  });
});

describe('useLayers text commit with a nonzero document frame', () => {
  /**
   * The frame shifts the document origin off the canvas top-left. These cases pin that text
   * layer replacement reduces measured rects through the frame (canvasRectToLocal) rather
   * than by the raw document-space layer pos, which was the defect.
   */
  const FRAME_CASES = [
    {
      name: 'negative',
      frame: { x: -100, y: -50, width: 800, height: 600 },
      expectedLayerPos: { x: -100, y: -50 },
    },
    {
      name: 'positive',
      frame: { x: 100, y: 50, width: 800, height: 600 },
      expectedLayerPos: { x: 100, y: 50 },
    },
  ] as const;

  beforeEach(() => {
    vi.mocked(createLayerSource).mockClear();
    mockLayerId.counter = 0;
  });

  it.each(FRAME_CASES)(
    'stores a layer-local rect for a non-empty replacement through a $name frame',
    ({ frame, expectedLayerPos }) => {
      const result = setupTextTool();
      act(() => {
        result.current.dispatch({
          type: 'BATCH_UPDATES',
          payload: { documentFrame: frame },
        });
      });

      const argsA = makeTextArgs();
      act(() => {
        result.current.store.currentArgs.current = argsA;
        result.current.layers.commitDirtyTool();
      });

      const originalLayer = result.current.store.layers['mock-layer-1'];
      if (originalLayer?.source?.kind !== 'tool' || originalLayer.source.args.toolName !== 'text') {
        throw new Error('created source was not a text layer');
      }
      expect(originalLayer.source.args.rect).toEqual({ x1: 0, y1: 0, x2: 100, y2: 50 });

      // A distinct edit on the same layer triggers the replacement path.
      const argsB = makeTextArgs({ text: 'World', rect: { x1: 0, y1: 0, x2: 200, y2: 60 } });
      act(() => {
        result.current.store.currentArgs.current = argsB;
        result.current.layers.commitDirtyTool();
      });

      const layer = result.current.store.layers['mock-layer-1'];
      expect(layer?.source).toMatchObject({
        kind: 'tool',
        args: expect.objectContaining({
          text: 'World',
          // Layer-local, not canvas-space. The buggy code reduced by the document-space pos
          // { x: -100, y: -50 } instead of the canvas-space pos { x: 0, y: 0 }, which would
          // have produced { x1: 100, y1: 50, x2: 300, y2: 130.4 }.
          rect: { x1: 0, y1: 0, x2: 200, y2: 80.4 },
          placeholderUntouched: false,
        }),
      });
      expect(layer?.pos).toEqual({ ...expectedLayerPos, width: 200, height: 80.4 });
      expect(vi.mocked(createLayerSource)).toHaveBeenCalledTimes(2);
      expect(result.current.store.history.filter((h) => h.actionName === NEW_LAYER_ACTION)).toHaveLength(1);
      expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(1);
    }
  );

  it('preserves the original layer-local rect for an empty edit through the frame', () => {
    const result = setupTextTool();
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { documentFrame: FRAME_CASES[0].frame },
      });
    });

    const originalArgs = makeTextArgs({ rect: { x1: 100, y1: 50, x2: 200, y2: 100 } });
    act(() => {
      result.current.store.currentArgs.current = originalArgs;
      result.current.layers.commitDirtyTool();
    });
    const originalLayer = result.current.store.layers['mock-layer-1'];
    act(() => result.current.layers.beginTextLayerEdit(originalLayer.id));

    const editingArgs = editArgsForExistingLayer(originalLayer, FRAME_CASES[0].frame);
    const emptiedArgs = { ...editingArgs, text: '' };
    act(() => {
      result.current.store.currentArgs.current = emptiedArgs;
      result.current.layers.commitDirtyTool();
    });

    const committedLayer = result.current.store.layers[originalLayer.id];
    const originalSource = originalLayer.source;
    if (originalSource?.kind !== 'tool' || originalSource.args.toolName !== 'text') {
      throw new Error('created source was not a text layer');
    }
    const originalRect = originalSource.args.rect;

    // The empty-edit path does NOT reduce through the frame — it preserves the original
    // layer-local rect verbatim. This is the exception that proves the rule: a second
    // reduction would corrupt an already-correct local rect.
    expect(committedLayer?.source).toMatchObject({
      kind: 'tool',
      args: { text: '', rect: originalRect },
    });
    expect(committedLayer?.pos).toEqual(originalLayer.pos);
    expect(result.current.store.history.filter((h) => h.actionName === REPLACE_LAYER_SOURCE_ACTION)).toHaveLength(1);
  });
});
