import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { deriveRemoveLayerEntry, deriveSetLayerPropertiesEntry } from '../history-adapter.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { replayHistory } from '../history-replay.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { createLayerSource } from '../layer-utils.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { DurableHistoryEntry } from '../history-model.ts';
import type { HistoryItem } from '../history-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REORDER_ACTION,
  REMOVE_ACTION,
  RENAME_LAYER_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_OPACITY_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SHOW_LAYER_ACTION,
  TOOL_ACTION,
  UNLOCK_LAYER_ACTION,
} from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;

const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

/**
 * The append boundary is the only thing that can turn a layer-property update
 * into a durable entry, so the writer's routing is observed by counting the
 * plans it asks for and reading the entry each plan produced. The spy delegates
 * to the real boundary so every durable assertion below is about production
 * behaviour, not about a stubbed return value.
 */
const planHistoryAppend = vi.hoisted(() => vi.fn());

vi.mock('../history-append.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-append.ts')>();
  return { ...actual, planHistoryAppend };
});

let realPlanHistoryAppend: typeof import('../history-append.ts').planHistoryAppend;

const layer: Layer = {
  id: 'layer-1',
  name: 'Image',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { width: 40, height: 20 } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 40, height: 20 },
  presentationBounds: null,
  operations: [],
};

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function setup(layers: LayersRecord = { [layer.id]: layer }) {
  const { result } = renderHook(useLayerHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers,
        activeLayerId: Object.keys(layers)[0] ?? null,
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
      },
    });
  });
  return result;
}

function makeLayer(id: string, order: number): Layer {
  return { ...layer, id, name: id, order };
}

const documentSize = { width: 800, height: 600 };

/** A layer the durable model can convert, so an append is decided against a real shadow. */
function documentLayer(id: string, order: number, isBedrock = true): Layer {
  return {
    ...createMockLayer({
      id,
      name: id,
      order,
      isBedrock,
      pos: { x: 0, y: 0, width: 800, height: 600 },
    }),
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock,
      ...(isBedrock ? { size: { width: 800, height: 600 } } : { pos: { x: 0, y: 0, width: 800, height: 600 } }),
    },
  } as Layer;
}

/**
 * An open document with a baseline entry, which is the only state where the
 * append gate has a durable document it could extend: an empty timeline is
 * never at its tip, so nothing published from one.
 */
function setupWithDocument(layers: LayersRecord = { [documentLayer('layer-1', 0).id]: documentLayer('layer-1', 0) }) {
  const result = setup(layers);
  const documentFrame = documentFrameFromSize(documentSize);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-layer-props',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: Object.keys(layers)[0]!,
            documentSource: { layers, size: documentSize, frame: documentFrame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: documentSize, documentFrame, hasImage: true },
      },
    });
  });
  return result;
}

function setupWithEditableLayer() {
  const editableLayer = documentLayer('editable', 0, false);
  return setupWithDocument({ [editableLayer.id]: editableLayer });
}

beforeAll(async () => {
  ({ planHistoryAppend: realPlanHistoryAppend } =
    await vi.importActual<typeof import('../history-append.ts')>('../history-append.ts'));
});

beforeEach(() => {
  resetDocumentGestures();
  drawLayersToCanvas.mockClear();
  planHistoryAppend.mockClear();
  planHistoryAppend.mockImplementation(realPlanHistoryAppend);
});

afterEach(() => {
  resetDocumentGestures();
  drawLayersToCanvas.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useLayers retained history commits', () => {
  it('rebases same-render keyboard nudges and keeps legacy and durable replay aligned', async () => {
    const result = setupWithEditableLayer();
    const id = result.current.store.activeLayerId!;
    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' });
    });
    const nudgeFromThisRender = result.current.layers.nudgeLayerByKeyboard;

    act(() => {
      expect(nudgeFromThisRender({ id, deltaX: 1, deltaY: 0, distance: 1 })).toBe(true);
      expect(nudgeFromThisRender({ id, deltaX: 1, deltaY: 0, distance: 1 })).toBe(true);
    });

    const store = result.current.store;
    expect(store.layers[id]?.pos.x).toBe(2);
    expect(store.history).toHaveLength(3);
    expect(store.history.slice(1).map((entry) => entry.args)).toEqual([
      { toolName: 'reposition', move: { x: 1, y: 0 } },
      { toolName: 'reposition', move: { x: 2, y: 0 } },
    ]);
    const replay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    expect(replay.layers[id]?.pos.x).toBe(2);
    expect(replayDurableDocument(store.durableDocument!).layers[id]?.snapshot.pos.x).toBe(2);
    expect(store.durableStatus).toBe('current');

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.layers[id]?.pos.x).toBe(1);
    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.layers[id]?.pos.x).toBe(2);

    const shiftNudgeFromThisRender = result.current.layers.nudgeLayerByKeyboard;
    act(() => {
      expect(shiftNudgeFromThisRender({ id, deltaX: 1, deltaY: 0, distance: 10 })).toBe(true);
      expect(shiftNudgeFromThisRender({ id, deltaX: 1, deltaY: 0, distance: 10 })).toBe(true);
    });
    expect(result.current.store.layers[id]?.pos.x).toBe(22);
    expect(result.current.store.history.slice(-2).map((entry) => entry.args)).toEqual([
      { toolName: 'reposition', move: { x: 12, y: 0 } },
      { toolName: 'reposition', move: { x: 22, y: 0 } },
    ]);
    expect(replayDurableDocument(result.current.store.durableDocument!).layers[id]?.snapshot.pos.x).toBe(22);
  });

  it('keeps baked presentation caches and moves their bounds with a keyboard nudge', () => {
    const bitmap = { width: 800, height: 600 } as ImageBitmap;
    const tmpCanvas = document.createElement('canvas');
    const originalBounds = { x: 4, y: 6, width: 800, height: 600 };
    const editableLayer = {
      ...documentLayer('editable', 0, false),
      bitmap,
      tmpCanvas,
      presentationBounds: originalBounds,
    };
    const result = setupWithDocument({ [editableLayer.id]: editableLayer });
    const id = editableLayer.id;
    act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' }));
    const nudgeFromThisRender = result.current.layers.nudgeLayerByKeyboard;

    act(() => {
      expect(nudgeFromThisRender({ id, deltaX: 1, deltaY: -1, distance: 2 })).toBe(true);
    });

    expect(result.current.store.layers[id]?.bitmap).toBe(bitmap);
    expect(result.current.store.layers[id]?.tmpCanvas).toBe(tmpCanvas);
    expect(result.current.store.layers[id]?.presentationBounds).toEqual({ x: 6, y: 4, width: 800, height: 600 });
  });

  it('clears only an identity Move preview before applying a keyboard nudge', () => {
    const result = setupWithEditableLayer();
    const id = result.current.store.activeLayerId!;
    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'reposition' });
    });
    act(() => {
      expect(
        result.current.layers.tempUpdateLayer({ id, toolArgs: { toolName: 'reposition', move: { x: 0, y: 0 } } })
      ).toBe(true);
    });
    expect(result.current.store.previewLayers.current[id]).toBeDefined();

    const nudgeFromThisRender = result.current.layers.nudgeLayerByKeyboard;
    act(() => {
      expect(nudgeFromThisRender({ id, deltaX: 1, deltaY: 0, distance: 1 })).toBe(true);
    });

    expect(result.current.store.previewLayers.current[id]).toBeUndefined();
    expect(result.current.store.layers[id]?.pos.x).toBe(1);
    expect(result.current.store.history).toHaveLength(2);
    expect(result.current.store.history[1]).toMatchObject({
      actionName: TOOL_ACTION,
      layerId: id,
      args: { toolName: 'reposition', move: { x: 1, y: 0 } },
    });
  });

  it('commits a previewed blur as one retained operation and one history entry', () => {
    const result = setup();
    act(() => {
      result.current.layers.tempUpdateLayer({
        id: layer.id,
        toolArgs: { toolName: 'blur', radius: 12 },
      });
      result.current.layers.commitDirtyTool();
    });

    expect(result.current.store.layers[layer.id].bitmap).toBe(layer.bitmap);
    expect(result.current.store.layers[layer.id].operations).toEqual([
      { id: expect.any(String), args: { toolName: 'blur', radius: 12 }, enabled: true },
    ]);
    expect(result.current.store.history).toMatchObject([
      { actionName: TOOL_ACTION, layerId: layer.id, args: { toolName: 'blur', radius: 12 } },
    ]);
  });

  it('flushes a preview over same-turn properties and plans against the live timeline', () => {
    const initialLayers = {
      base: documentLayer('base', 0),
      editable: documentLayer('editable', 1, false),
      top: documentLayer('top', 2, false),
    };
    const result = setupWithDocument(initialLayers);
    act(() => result.current.layers.setActiveLayer('editable'));
    const id = 'editable';
    const tempUpdateLayer = result.current.layers.tempUpdateLayer;
    const toggleVisibility = result.current.layers.toggleVisibility;
    const updateLayer = result.current.layers.updateLayer;
    const moveLayerAfter = result.current.layers.moveLayerAfter;
    const commitDirtyTool = result.current.layers.commitDirtyTool;

    act(() => {
      expect(tempUpdateLayer({ id, toolArgs: { toolName: 'blur', radius: 12 } })).toBe(true);
      toggleVisibility(id);
      updateLayer(id, { name: 'Renamed during Blur' }, RENAME_LAYER_ACTION);
      updateLayer(id, { opacity: 0.42 }, SET_LAYER_OPACITY_ACTION);
      updateLayer(id, { fillOpacity: 0.6 }, SET_LAYER_FILL_OPACITY_ACTION);
      updateLayer(id, { blendMode: 'multiply' }, SET_LAYER_BLEND_MODE_ACTION);
      moveLayerAfter(id, 'top');
      commitDirtyTool();
    });

    const store = result.current.store;
    expect(store.layers[id]).toMatchObject({
      name: 'Renamed during Blur',
      visible: false,
      opacity: 0.42,
      fillOpacity: 0.6,
      blendMode: 'multiply',
    });
    expect(store.layers[id]!.order).toBeGreaterThan(store.layers.top!.order);
    expect(store.history.slice(1).map((entry) => entry.actionName)).toEqual([
      HIDE_LAYER_ACTION,
      RENAME_LAYER_ACTION,
      SET_LAYER_OPACITY_ACTION,
      SET_LAYER_FILL_OPACITY_ACTION,
      SET_LAYER_BLEND_MODE_ACTION,
      REORDER_ACTION,
      TOOL_ACTION,
    ]);
    expect(planHistoryAppend.mock.calls.at(-1)?.[0]).toMatchObject({
      item: { layerId: id, actionName: TOOL_ACTION },
      timeline: { cursor: 6, branchRevision: 6 },
    });

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    const expectedProperties = {
      name: store.layers[id]!.name,
      visible: store.layers[id]!.visible,
      opacity: store.layers[id]!.opacity,
      fillOpacity: store.layers[id]!.fillOpacity,
      blendMode: store.layers[id]!.blendMode,
      order: store.layers[id]!.order,
    };
    expect(legacyReplay.layers[id]).toMatchObject(expectedProperties);
    expect(durableReplay.layers[id]?.snapshot).toMatchObject(expectedProperties);
    expect(store.durableStatus).toBe('current');
  });

  it('drops a staged preview if the layer becomes locked before it is flushed', () => {
    const result = setupWithEditableLayer();
    const id = result.current.store.activeLayerId!;
    const tempUpdateLayer = result.current.layers.tempUpdateLayer;
    const updateLayer = result.current.layers.updateLayer;
    const commitDirtyTool = result.current.layers.commitDirtyTool;

    act(() => {
      expect(tempUpdateLayer({ id, toolArgs: { toolName: 'blur', radius: 12 } })).toBe(true);
      updateLayer(id, { locked: true }, LOCK_LAYER_ACTION);
      commitDirtyTool();
    });

    const store = result.current.store;
    expect(store.layers[id]?.locked).toBe(true);
    expect(store.history.map((entry) => entry.actionName)).toEqual([OPEN_DOCUMENT_ACTION, LOCK_LAYER_ACTION]);
    expect(store.previewLayers.current[id]).toBeUndefined();
    expect(replayDurableDocument(store.durableDocument!).layers[id]?.snapshot.locked).toBe(true);
  });

  it('records nothing for a commit with no preview to promote', () => {
    const result = setup();

    act(() => {
      result.current.layers.commitDirtyTool();
    });

    expect(result.current.store.history).toEqual([]);
    expect(result.current.store.layers[layer.id].operations).toEqual([]);
  });

  it('records one entry per previewed layer in a single commit transaction', () => {
    const layers = { a: makeLayer('a', 0), b: makeLayer('b', 1) };
    const result = setup(layers);

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'a', toolArgs: { toolName: 'blur', radius: 1 } });
      result.current.layers.tempUpdateLayer({ id: 'b', toolArgs: { toolName: 'blur', radius: 2 } });
      result.current.layers.commitDirtyTool();
    });

    const store = result.current.store;
    expect(store.history).toMatchObject([
      { actionName: TOOL_ACTION, layerId: 'a', args: { toolName: 'blur', radius: 1 } },
      { actionName: TOOL_ACTION, layerId: 'b', args: { toolName: 'blur', radius: 2 } },
    ]);
    expect(store.layers.a.operations).toHaveLength(1);
    expect(store.layers.b.operations).toHaveLength(1);
    expect(store.previewLayers.current).toEqual({});
  });

  it('records a reorder as its own history entry through the store-owned action', () => {
    const result = setup({ bottom: makeLayer('bottom', 0), top: makeLayer('top', 1) });
    const before = result.current.store.layers;

    act(() => {
      result.current.layers.moveLayerAfter('bottom', 'top');
    });

    const store = result.current.store;
    expect(store.layers).not.toBe(before);
    expect(store.layers.bottom.order).toBe(2);
    expect(store.layers.top.order).toBe(1);
    expect(store.history).toMatchObject([
      {
        actionName: REORDER_ACTION,
        layerId: 'bottom',
        args: { layerToMoveId: 'bottom', afterWhichLayerId: 'top' },
      },
    ]);
  });

  it('rebases repeated retained relative arrangements against the live order', () => {
    const initialLayers = {
      base: documentLayer('base', 0),
      a: documentLayer('a', 1, false),
      b: documentLayer('b', 2, false),
      c: documentLayer('c', 3, false),
    };
    const result = setupWithDocument(initialLayers);
    act(() => result.current.layers.setActiveLayer('a'));
    const arrangeFromThisRender = result.current.layers.arrangeLayer;

    act(() => {
      arrangeFromThisRender('bring-forward');
      arrangeFromThisRender('bring-forward');
    });

    const store = result.current.store;
    const order = (layers: LayersRecord) =>
      Object.values(layers)
        .sort((left, right) => left.order - right.order)
        .map((item) => item.id);
    expect(order(store.layers)).toEqual(['base', 'b', 'c', 'a']);
    expect(store.history.slice(1)).toMatchObject([
      { actionName: REORDER_ACTION, args: { layerToMoveId: 'a', afterWhichLayerId: 'b' } },
      { actionName: REORDER_ACTION, args: { layerToMoveId: 'a', afterWhichLayerId: 'c' } },
    ]);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(order(legacyReplay.layers)).toEqual(order(store.layers));
    expect(
      Object.entries(durableReplay.layers)
        .sort(([, left], [, right]) => left.snapshot.order - right.snapshot.order)
        .map(([id]) => id)
    ).toEqual(order(store.layers));
    expect(store.durableStatus).toBe('current');
  });

  it('refuses a retained reorder when the live layer becomes locked in the same turn', () => {
    const initialLayers = {
      base: documentLayer('base', 0),
      target: documentLayer('target', 1, false),
      top: documentLayer('top', 2, false),
    };
    const result = setupWithDocument(initialLayers);
    const updateFromThisRender = result.current.layers.updateLayer;
    const moveFromThisRender = result.current.layers.moveLayerAfter;

    act(() => {
      updateFromThisRender('target', { locked: true }, LOCK_LAYER_ACTION);
      moveFromThisRender('target', 'top');
    });

    const store = result.current.store;
    const order = (layers: LayersRecord) =>
      Object.values(layers)
        .sort((left, right) => left.order - right.order)
        .map((item) => item.id);
    expect(store.layers.target?.locked).toBe(true);
    expect(order(store.layers)).toEqual(['base', 'target', 'top']);
    expect(store.history.map((entry) => entry.actionName)).toEqual([OPEN_DOCUMENT_ACTION, LOCK_LAYER_ACTION]);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(order(legacyReplay.layers)).toEqual(order(store.layers));
    expect(
      Object.entries(durableReplay.layers)
        .sort(([, left], [, right]) => left.snapshot.order - right.snapshot.order)
        .map(([id]) => id)
    ).toEqual(order(store.layers));
    expect(store.durableStatus).toBe('current');
  });

  it('does not append a reorder after the moved layer is removed in the same turn', () => {
    const initialLayers = {
      base: documentLayer('base', 0),
      target: documentLayer('target', 1, false),
      top: documentLayer('top', 2, false),
    };
    const result = setupWithDocument(initialLayers);
    const removeFromThisRender = result.current.layers.removeLayer;
    const moveFromThisRender = result.current.layers.moveLayerAfter;

    act(() => {
      removeFromThisRender('target');
      moveFromThisRender('target', 'top');
    });

    const store = result.current.store;
    expect(store.layers.target).toBeUndefined();
    expect(store.history.map((entry) => entry.actionName)).toEqual([OPEN_DOCUMENT_ACTION, REMOVE_ACTION]);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(legacyReplay.layers).sort()).toEqual(Object.keys(store.layers).sort());
    expect(Object.keys(durableReplay.layers).sort()).toEqual(Object.keys(store.layers).sort());
    expect(store.durableStatus).toBe('current');
  });

  it('records a removal and leaves the deleted record without bitmaps', () => {
    const result = setup({ bottom: makeLayer('bottom', 0), top: makeLayer('top', 1) });

    act(() => {
      result.current.layers.removeLayer('top');
    });

    const store = result.current.store;
    expect(Object.keys(store.layers)).toEqual(['bottom']);
    expect(store.deletedLayers.top).toMatchObject({ id: 'top', bitmap: null, tmpCanvas: null });
    expect(store.history).toMatchObject([{ actionName: REMOVE_ACTION, layerId: 'top', args: {} }]);
  });

  it('records a new-layer entry whose recorded source round-trips through replay', () => {
    const raster = new OffscreenCanvas(40, 20);
    const processor = vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [raster]);
    const result = setup({});

    act(() => {
      result.current.layers.createLayerFromTool({
        args: {
          toolName: 'shape',
          figure: 'rectangle',
          alpha: 1,
          color: '#000000',
          backgroundColor: null,
          lineWidth: 2,
          rect: { x1: 0, y1: 0, x2: 40, y2: 20 },
        } as unknown as ToolArgs,
      });
    });

    const store = result.current.store;
    const created = store.layers[store.activeLayerId!]!;
    expect(store.history).toMatchObject([
      { actionName: NEW_LAYER_ACTION, layerId: created.id, layerSource: { kind: 'tool' } },
    ]);
    expect((store.history[0]!.layerSource as { args: { rect: unknown } }).args.rect).toEqual({
      x1: 0,
      y1: 0,
      x2: 40,
      y2: 20,
    });
    processor.mockRestore();
  });
});

describe('useLayers removeLayer', () => {
  it('routes a removal through the append boundary exactly once, against the live timeline', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;
    expect(planHistoryAppend).not.toHaveBeenCalled();

    act(() => {
      result.current.layers.removeLayer(id);
    });

    // The removal's durable operation is a function of the history item alone, so
    // the hook boundary can derive it without the store's live layer record — which
    // is why this writer asks here at all, unlike a reorder.
    expect(planHistoryAppend).toHaveBeenCalledTimes(1);
    expect(planHistoryAppend.mock.calls[0]![0]).toMatchObject({
      item: { layerId: id, actionName: REMOVE_ACTION, args: {} },
      timeline: { cursor: 0, branchRevision: 0 },
    });
  });

  it('publishes the removal the boundary derived, under the legacy entry id', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.removeLayer(id);
    });

    const store = result.current.store;
    expect(store.layers[id]).toBeUndefined();
    expect(store.deletedLayers[id]).toMatchObject({ id, bitmap: null, tmpCanvas: null });
    expect(store.history).toHaveLength(2);
    const entry = store.history[1]!;
    expect(entry).toMatchObject({ actionName: REMOVE_ACTION, layerId: id, args: {} });

    // A publication, not a reconversion: the shadow grew by exactly the one entry
    // the boundary derived from the same legacy entry, under the same id.
    expect(store.durableStatus).toBe('current');
    expect(store.durableDiagnostics).toEqual([]);
    expect(store.durableDocument!.history).toHaveLength(1);
    expect(store.durableDocument!.history[0]).toEqual(deriveRemoveLayerEntry(entry));
    expect(store.durableDocument!.history[0]!.id).toBe(entry.id);
    expect(store.durableDocument!.cursor).toBe(0);
  });

  it('hands the store the entry it planned, so the store publishes instead of reconverting', () => {
    // A clean removal's published document and its reconverted document are
    // byte-identical by design — that identity is the invariant the append
    // boundary exists to hold. So no assertion on the resulting document can tell
    // the two paths apart, and a writer that planned the entry and then dropped it
    // on the floor would leave the whole feature inert with every other assertion
    // still green.
    //
    // The discriminator is the registry: publication opens exactly one append
    // transaction, while reconversion opens its own conversion transaction. This
    // test is the one that fails if the writer stops passing `durableEntry`.
    const beginTransaction = vi.spyOn(getAssetRegistry(), 'beginDocumentAssetTransaction');
    try {
      const result = setupWithDocument();
      // `setupWithDocument` replaces the document, which itself reconverts; only the
      // removal is under test here.
      beginTransaction.mockClear();
      const id = Object.keys(result.current.store.layers)[0]!;

      act(() => {
        result.current.layers.removeLayer(id);
      });

      expect(beginTransaction).toHaveBeenCalledTimes(1);
      expect(result.current.store.durableStatus).toBe('current');
    } finally {
      beginTransaction.mockRestore();
    }
  });

  it('still removes the layer when the boundary itself throws', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A shadow projection that throws must not reject a valid removal, exactly as
    // the selection writers' `catch` re-dispatch says. Nothing has been appended
    // and no layer has left the record when the plan runs, so the catch path is
    // the whole edit rather than a repair of it.
    planHistoryAppend.mockImplementationOnce(() => {
      throw new Error('the durable projection failed');
    });

    act(() => {
      result.current.layers.removeLayer(id);
    });

    const store = result.current.store;
    expect(store.layers[id]).toBeUndefined();
    expect(store.deletedLayers[id]).toMatchObject({ id });
    expect(store.history).toHaveLength(2);
    expect(store.history[1]).toMatchObject({ actionName: REMOVE_ACTION, layerId: id, args: {} });
    // The fallback carries no plan, so the store reconverts and the removal is
    // still in the shadow — the legacy timeline is the authority either way.
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument!.history.map((entry) => entry.operation.kind)).toEqual(['remove-layer']);
    expect(consoleError).toHaveBeenCalledWith(
      'Unable to plan durable history for a layer removal',
      expect.objectContaining({ message: 'the durable projection failed' })
    );
  });

  it('removes a layer the record does not hold without asking the boundary at all', () => {
    const result = setupWithDocument();
    // The baseline entry `setupWithDocument` seeds, captured rather than counted:
    // this asserts the removal added nothing, not that history is empty.
    const before = result.current.store.history;

    act(() => {
      result.current.layers.removeLayer('ghost');
    });

    expect(planHistoryAppend).not.toHaveBeenCalled();
    expect(result.current.store.history).toBe(before);
  });

  it('rebases a retained removal callback after a same-turn append', () => {
    const initialLayers = {
      base: documentLayer('base', 0),
      target: documentLayer('target', 1, false),
    };
    const result = setupWithDocument(initialLayers);
    const createBlankFromThisRender = result.current.layers.createBlankLayer;
    const removeFromThisRender = result.current.layers.removeLayer;

    act(() => {
      createBlankFromThisRender({
        color: '#ff0000',
        opacity: 0.75,
        isBedrock: false,
        pos: { x: 16, y: 12, width: 20, height: 20 },
      });
      removeFromThisRender('target');
    });

    const store = result.current.store;
    const appendedLayerId = store.history[1]?.layerId;
    expect(store.history).toHaveLength(3);
    expect(store.history[2]).toMatchObject({ actionName: REMOVE_ACTION, layerId: 'target' });
    expect(store.layers.target).toBeUndefined();
    expect(typeof appendedLayerId).toBe('string');
    if (typeof appendedLayerId !== 'string') throw new Error('Expected appended layer ID to be a string');
    expect(appendedLayerId.length).toBeGreaterThan(0);
    expect(store.layers[appendedLayerId]).toBeDefined();

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(legacyReplay.layers).sort());
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(durableReplay.layers).sort());
    expect(store.durableStatus).toBe('current');
  });

  it('resolves a removed insertion anchor against the live active layer', async () => {
    const initialLayers = {
      a: documentLayer('a', 0, false),
      b: documentLayer('b', 1, false),
      c: documentLayer('c', 2, false),
    };
    const result = setupWithDocument(initialLayers);
    const createBlankFromThisRender = result.current.layers.createBlankLayer;
    const removeFromThisRender = result.current.layers.removeLayer;

    await act(async () => {
      removeFromThisRender('b');
      createBlankFromThisRender(
        {
          color: '#ff0000',
          opacity: 1,
          isBedrock: false,
          pos: { x: 16, y: 12, width: 20, height: 20 },
        },
        false,
        'b'
      );
      await Promise.resolve();
    });

    const store = result.current.store;
    const createdId = store.history.at(-1)?.layerId;
    expect(store.history.slice(1)).toMatchObject([
      { actionName: REMOVE_ACTION, layerId: 'b' },
      { actionName: NEW_LAYER_ACTION, insertAfterLayerId: 'a' },
    ]);
    expect(typeof createdId).toBe('string');
    if (typeof createdId !== 'string') throw new Error('Expected created layer ID to be a string');
    expect(createdId.length).toBeGreaterThan(0);
    expect(store.layers.b).toBeUndefined();
    expect(
      Object.values(store.layers)
        .sort((left, right) => left.order - right.order)
        .map((item) => item.id)
    ).toEqual(['a', createdId, 'c']);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(
      Object.values(legacyReplay.layers)
        .sort((left, right) => left.order - right.order)
        .map((item) => item.id)
    ).toEqual(['a', createdId, 'c']);
    expect(
      Object.entries(durableReplay.layers)
        .sort(([, left], [, right]) => left.snapshot.order - right.snapshot.order)
        .map(([id]) => id)
    ).toEqual(['a', createdId, 'c']);
  });

  it('refuses retained source replacement and rotated crop callbacks after a same-turn removal', () => {
    const initialLayers = {
      a: documentLayer('a', 0, false),
      b: documentLayer('b', 1, false),
    };
    const result = setupWithDocument(initialLayers);
    const removeFromThisRender = result.current.layers.removeLayer;
    const replaceFromThisRender = result.current.layers.replaceLayerSource;
    const cropFromThisRender = result.current.layers.applyDocumentCrop;
    let replaced: Layer | null | undefined;
    let cropped: boolean | undefined;

    act(() => {
      removeFromThisRender('a');
      replaced = replaceFromThisRender('a', {
        kind: 'tool',
        args: { toolName: 'text', text: 'Replacement' } as ToolArgs,
        pos: { x: 0, y: 0, width: 40, height: 20 },
      });
      cropped = cropFromThisRender({ x1: 0, y1: 0, x2: 400, y2: 300 }, 15);
    });

    const store = result.current.store;
    expect(replaced).toBeNull();
    expect(cropped).toBe(false);
    expect(store.layers.a).toBeUndefined();
    expect(store.layers.b).toBeDefined();
    expect(store.history).toHaveLength(2);
    expect(store.history[1]).toMatchObject({ actionName: REMOVE_ACTION, layerId: 'a' });

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(legacyReplay.layers)).toEqual(['b']);
    expect(Object.keys(durableReplay.layers)).toEqual(['b']);
    expect(store.durableStatus).toBe('current');
  });

  it('keeps a removal and rename from retained same-render callbacks consistent', () => {
    const initialLayers = {
      a: documentLayer('a', 0, false),
      b: documentLayer('b', 1, false),
    };
    const result = setupWithDocument(initialLayers);
    const removeFromThisRender = result.current.layers.removeLayer;
    const updateFromThisRender = result.current.layers.updateLayer;

    act(() => {
      removeFromThisRender('a');
      updateFromThisRender('b', { name: 'Renamed B' }, RENAME_LAYER_ACTION);
    });

    const store = result.current.store;
    expect(store.layers).toMatchObject({ b: { id: 'b', name: 'Renamed B' } });
    expect(store.layers.a).toBeUndefined();
    expect(store.deletedLayers.a).toMatchObject({ id: 'a', bitmap: null, tmpCanvas: null });
    expect(store.history).toHaveLength(3);
    expect(store.history.slice(1)).toMatchObject([
      { actionName: REMOVE_ACTION, layerId: 'a' },
      { actionName: RENAME_LAYER_ACTION, layerId: 'b', args: { name: 'Renamed B' } },
    ]);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(legacyReplay.layers).sort());
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(durableReplay.layers).sort());
    expect(legacyReplay.layers.b?.name).toBe('Renamed B');
    expect(durableReplay.layers.b?.snapshot.name).toBe('Renamed B');
    expect(store.durableStatus).toBe('current');
  });

  it('refuses a retained removal callback after the document is replaced', () => {
    const result = setupWithDocument({
      base: documentLayer('base', 0),
      target: documentLayer('target', 1, false),
    });
    const removeFromOutgoingDocument = result.current.layers.removeLayer;
    const replacementLayers = { target: documentLayer('target', 0, false) };
    const replacementFrame = documentFrameFromSize(documentSize);

    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'replacement-document',
          history: [
            {
              id: 'replacement-baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'target',
              documentSource: { layers: replacementLayers, size: documentSize, frame: replacementFrame },
            },
          ],
          historyIndex: 0,
          updates: {
            layers: replacementLayers,
            totalSize: documentSize,
            documentFrame: replacementFrame,
            hasImage: true,
          },
        },
      });
    });
    const replacementHistory = result.current.store.history;

    act(() => {
      removeFromOutgoingDocument('target');
    });

    expect(result.current.store.documentId).toBe('replacement-document');
    expect(result.current.store.layers.target).toBeDefined();
    expect(result.current.store.history).toBe(replacementHistory);
  });
});

describe('useLayers layer-property writers', () => {
  it('refuses mismatched, structural and invalid property patches before planning or drawing', () => {
    const result = setupWithEditableLayer();
    const before = result.current.store;
    const id = Object.keys(before.layers)[0]!;
    const draws = drawLayersToCanvas.mock.calls.length;
    act(() => {
      result.current.layers.updateLayer(id, { opacity: 0.5, id: 'other' }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.updateLayer(id, { name: 'wrong' }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.updateLayer(id, { opacity: NaN }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.updateLayer(id, { opacity: 2 }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.updateLayer(id, { visible: true }, HIDE_LAYER_ACTION);
      result.current.layers.updateLayer(id, { locked: false }, LOCK_LAYER_ACTION);
      result.current.layers.updateLayer('constructor', { name: 'wrong' }, RENAME_LAYER_ACTION);
      result.current.layers.updateLayer(id, { name: 'wrong' }, NEW_LAYER_ACTION);
    });
    expect(result.current.store.layers).toBe(before.layers);
    expect(result.current.store.history).toBe(before.history);
    expect(result.current.store.documentRevision).toBe(before.documentRevision);
    expect(result.current.store.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(planHistoryAppend).not.toHaveBeenCalled();
    expect(drawLayersToCanvas).toHaveBeenCalledTimes(draws);
  });

  it('keeps valid property fallback replayable when planning throws', async () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    planHistoryAppend.mockImplementationOnce(() => {
      throw new Error('planner unavailable');
    });
    act(() => result.current.layers.updateLayer(id, { name: 'Renamed' }, RENAME_LAYER_ACTION));
    expect(result.current.store.layers[id]?.name).toBe('Renamed');
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: RENAME_LAYER_ACTION,
      args: { name: 'Renamed' },
    });
    expect(error).toHaveBeenCalled();
    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.layers[id]?.name).toBe('editable');
    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.layers[id]?.name).toBe('Renamed');
  });

  it('publishes the descriptor value of a proxy whose get trap disagrees, never the second read', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;
    const proxy = new Proxy({ opacity: 0.5 }, { get: () => 2 }) as Partial<Layer>;
    act(() => result.current.layers.updateLayer(id, proxy, SET_LAYER_OPACITY_ACTION));
    const store = result.current.store;
    expect(store.layers[id]?.opacity).toBe(0.5);
    expect(store.history.at(-1)).toMatchObject({ actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.5 } });
    expect(replayDurableDocument(store.durableDocument!).layers[id]?.snapshot.opacity).toBe(0.5);
  });

  it('keeps the descriptor value on the fallback path when the planner returns nothing', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;
    planHistoryAppend.mockImplementationOnce(() => undefined as never);
    const proxy = new Proxy({ opacity: 0.5 }, { get: () => 2 }) as Partial<Layer>;
    act(() => result.current.layers.updateLayer(id, proxy, SET_LAYER_OPACITY_ACTION));
    const store = result.current.store;
    expect(store.layers[id]?.opacity).toBe(0.5);
    expect(store.history.at(-1)).toMatchObject({ actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.5 } });
  });

  it('refuses a revoked proxy patch without throwing or changing anything', () => {
    const result = setupWithEditableLayer();
    const before = result.current.store;
    const id = Object.keys(before.layers)[0]!;
    const { proxy, revoke } = Proxy.revocable({ opacity: 0.5 }, {});
    revoke();
    expect(() =>
      act(() => result.current.layers.updateLayer(id, proxy as Partial<Layer>, SET_LAYER_OPACITY_ACTION))
    ).not.toThrow();
    expect(result.current.store.layers).toBe(before.layers);
    expect(result.current.store.history).toBe(before.history);
    expect(result.current.store.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(result.current.store.documentRevision).toBe(before.documentRevision);
  });

  it('refuses an out-of-range opacity with no history entry, dirty flag or redraw', () => {
    const result = setupWithEditableLayer();
    const before = result.current.store;
    const id = Object.keys(before.layers)[0]!;
    const draws = drawLayersToCanvas.mock.calls.length;
    act(() => result.current.layers.updateLayer(id, { opacity: 1.5 }, SET_LAYER_OPACITY_ACTION));
    expect(result.current.store.layers).toBe(before.layers);
    expect(result.current.store.history).toBe(before.history);
    expect(result.current.store.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(result.current.store.documentRevision).toBe(before.documentRevision);
    expect(drawLayersToCanvas).toHaveBeenCalledTimes(draws);
  });

  it('refuses a non-primitive layer id instead of coercing it', () => {
    const result = setupWithEditableLayer();
    const before = result.current.store;
    const id = Object.keys(before.layers)[0]!;
    act(() =>
      result.current.layers.updateLayer(new String(id) as unknown as string, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION)
    );
    expect(result.current.store.layers).toBe(before.layers);
    expect(result.current.store.history).toBe(before.history);
  });

  it('routes opacity through the append boundary and publishes one canonical entry', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.updateLayer(id, { opacity: 0.42 }, SET_LAYER_OPACITY_ACTION);
    });

    expect(planHistoryAppend).toHaveBeenCalledTimes(1);
    expect(planHistoryAppend.mock.calls[0]![0]).toMatchObject({
      item: { layerId: id, actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.42 } },
      timeline: { cursor: 0, branchRevision: 0 },
    });

    const store = result.current.store;
    expect(store.layers[id].opacity).toBe(0.42);
    expect(store.history).toHaveLength(2);
    expect(store.history[1]).toMatchObject({
      actionName: SET_LAYER_OPACITY_ACTION,
      layerId: id,
      args: { opacity: 0.42 },
    });
    expect(store.durableStatus).toBe('current');
    expect(store.durableDiagnostics).toEqual([]);
    expect(store.durableDocument!.history).toHaveLength(1);
    expect(store.durableDocument!.history[0]).toMatchObject({
      id: store.history[1]!.id,
      operation: { kind: 'set-layer-properties', layerId: id, patch: { opacity: 0.42 } },
    });
    expect(store.durableDocument!.cursor).toBe(0);
  });

  it('rebases a retained property callback after a same-turn append', () => {
    const initialLayers = {
      base: documentLayer('base', 0),
      target: documentLayer('target', 1, false),
    };
    const result = setupWithDocument(initialLayers);
    const createBlankFromThisRender = result.current.layers.createBlankLayer;
    const updateFromThisRender = result.current.layers.updateLayer;

    act(() => {
      createBlankFromThisRender({
        color: '#ff0000',
        opacity: 0.75,
        isBedrock: false,
        pos: { x: 16, y: 12, width: 20, height: 20 },
      });
      updateFromThisRender('target', { opacity: 0.42 }, SET_LAYER_OPACITY_ACTION);
    });

    const store = result.current.store;
    const appendedLayerId = store.history[1]?.layerId;
    expect(store.history).toHaveLength(3);
    expect(store.history[2]).toMatchObject({
      actionName: SET_LAYER_OPACITY_ACTION,
      layerId: 'target',
      args: { opacity: 0.42 },
    });
    expect(store.layers.target?.opacity).toBe(0.42);
    expect(typeof appendedLayerId).toBe('string');
    if (typeof appendedLayerId !== 'string') throw new Error('Expected appended layer ID to be a string');
    expect(appendedLayerId.length).toBeGreaterThan(0);
    expect(store.layers[appendedLayerId]).toBeDefined();

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (currentLayer) => currentLayer,
      },
      store.documentFrame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(legacyReplay.layers).sort());
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(durableReplay.layers).sort());
    expect(store.durableStatus).toBe('current');
  });

  it('refuses layer-property writes while a document gesture owns the document', () => {
    const editableLayer = documentLayer('editable', 0, false);
    const result = setupWithDocument({ [editableLayer.id]: editableLayer });
    const history = result.current.store.history;
    expect(claimDocumentGesture('patch-tool', 77)).toBe(true);

    act(() => {
      result.current.layers.updateLayer('editable', { opacity: 0.42 }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.removeLayer('editable');
    });

    expect(result.current.store.layers.editable?.opacity).toBe(1);
    expect(result.current.store.layers.editable).toBeDefined();
    expect(result.current.store.history).toBe(history);
  });

  it('routes a blend-mode edit through the append boundary and durable property operation', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.updateLayer(id, { blendMode: 'multiply' }, SET_LAYER_BLEND_MODE_ACTION);
    });

    expect(result.current.store.layers[id].blendMode).toBe('multiply');
    expect(result.current.store.history.at(-1)).toMatchObject({
      actionName: SET_LAYER_BLEND_MODE_ACTION,
      layerId: id,
      args: { blendMode: 'multiply' },
    });
    expect(result.current.store.durableStatus).toBe('current');
    expect(result.current.store.durableDocument!.history.at(-1)?.operation).toEqual({
      kind: 'set-layer-properties',
      layerId: id,
      patch: { blendMode: 'multiply' },
    });
  });

  it('records full lock and unlock as separate durable property actions', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => result.current.layers.updateLayer(id, { locked: true }, LOCK_LAYER_ACTION));
    act(() => result.current.layers.updateLayer(id, { locked: false }, UNLOCK_LAYER_ACTION));

    expect(result.current.store.layers[id].locked).toBe(false);
    expect(result.current.store.history.slice(-2)).toMatchObject([
      { actionName: LOCK_LAYER_ACTION, layerId: id, args: { locked: true } },
      { actionName: UNLOCK_LAYER_ACTION, layerId: id, args: { locked: false } },
    ]);
    expect(result.current.store.durableStatus).toBe('current');
    expect(result.current.store.durableDocument!.history.slice(-2).map((entry) => entry.operation)).toEqual([
      { kind: 'set-layer-properties', layerId: id, patch: { locked: true } },
      { kind: 'set-layer-properties', layerId: id, patch: { locked: false } },
    ]);
  });

  it('refuses invalid blend modes and opacity/blend edits on a full-locked layer', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;
    const before = result.current.store.history;

    act(() => {
      result.current.layers.updateLayer(id, { blendMode: 'destination-in' }, SET_LAYER_BLEND_MODE_ACTION);
    });
    expect(result.current.store.history).toBe(before);

    act(() => {
      result.current.layers.updateLayer(id, { locked: true }, LOCK_LAYER_ACTION);
    });
    const lockedHistory = result.current.store.history;
    act(() => {
      result.current.layers.updateLayer(id, { opacity: 0.25 }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.updateLayer(id, { blendMode: 'screen' }, SET_LAYER_BLEND_MODE_ACTION);
    });
    expect(result.current.store.history).toBe(lockedHistory);
  });

  it('refuses opacity, blend-mode, and lock edits on a background layer', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;
    const history = result.current.store.history;

    act(() => {
      result.current.layers.updateLayer(id, { opacity: 0.25 }, SET_LAYER_OPACITY_ACTION);
      result.current.layers.updateLayer(id, { blendMode: 'multiply' }, SET_LAYER_BLEND_MODE_ACTION);
      result.current.layers.updateLayer(id, { locked: true }, LOCK_LAYER_ACTION);
    });

    expect(result.current.store.history).toBe(history);
    expect(result.current.store.layers[id]).toMatchObject({ opacity: 1, blendMode: 'source-over', locked: false });
  });

  it('commits a rotated crop and all layer transforms as one document history entry', () => {
    const result = setupWithEditableLayer();
    const id = Object.keys(result.current.store.layers)[0]!;
    let committed = false;

    act(() => {
      committed = result.current.layers.applyDocumentCrop({ x1: 30, y1: 40, x2: 300, y2: 250 }, 17);
    });

    expect(committed).toBe(true);
    const entry = result.current.store.history.at(-1)!;
    const durableEntry = result.current.store.durableDocument!.history.at(-1)!;
    expect(entry).toMatchObject({
      actionName: SET_DOCUMENT_FRAME_ACTION,
      layerId: 'document',
      args: {
        previousFrame: { x: 0, y: 0, width: 800, height: 600 },
        nextFrame: { x: 30, y: 40, width: 270, height: 210 },
        transform: expect.objectContaining({ a: expect.any(Number), b: expect.any(Number) }),
      },
    });
    expect(durableEntry.operation).toMatchObject({
      kind: 'transform-document',
      previous: { x: 0, y: 0, width: 800, height: 600 },
      next: { x: 30, y: 40, width: 270, height: 210 },
    });
    expect(result.current.store.layers[id].operations).toHaveLength(1);
    expect(result.current.store.layers[id].operations[0]?.kind).toBe('affine-transform');
  });

  it('keeps the unpromoted blank raster through a live rotated crop', () => {
    const id = 'blank-layer';
    const raster = document.createElement('canvas');
    const blankLayer: Layer = {
      ...documentLayer(id, 0, false),
      tmpCanvas: raster,
      bitmap: null,
      presentationBounds: null,
    };
    const result = setupWithDocument({ [id]: blankLayer });
    let committed = false;

    act(() => {
      committed = result.current.layers.applyDocumentCrop({ x1: 30, y1: 40, x2: 300, y2: 250 }, 17);
    });

    expect(committed).toBe(true);
    expect(result.current.store.layers[id]).toMatchObject({
      tmpCanvas: raster,
      bitmap: null,
      presentationBounds: null,
    });
    expect(result.current.store.layers[id].operations).toHaveLength(1);
  });

  it('keeps an unrotated crop as the existing frame-only history operation', () => {
    const result = setupWithEditableLayer();
    let committed = false;

    act(() => {
      committed = result.current.layers.applyDocumentCrop({ x1: 30, y1: 40, x2: 300, y2: 250 });
    });

    expect(committed).toBe(true);
    expect(result.current.store.durableDocument!.history.at(-1)?.operation).toMatchObject({
      kind: 'set-document-frame',
      next: { x: 30, y: 40, width: 270, height: 210 },
    });
    const id = Object.keys(result.current.store.layers)[0]!;
    expect(result.current.store.layers[id].operations).toEqual([]);
  });

  it('routes a rename through the append boundary and publishes one entry under the legacy id', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.updateLayer(id, { name: 'Renamed' }, RENAME_LAYER_ACTION);
    });

    expect(planHistoryAppend).toHaveBeenCalledTimes(1);
    expect(planHistoryAppend.mock.calls[0]![0]).toMatchObject({
      item: { layerId: id, actionName: RENAME_LAYER_ACTION, args: { name: 'Renamed' } },
      timeline: { cursor: 0, branchRevision: 0 },
    });

    const store = result.current.store;
    expect(store.layers[id].name).toBe('Renamed');
    expect(store.history).toHaveLength(2);
    expect(store.history[1]).toMatchObject({ actionName: RENAME_LAYER_ACTION, layerId: id, args: { name: 'Renamed' } });
    expect(store.durableStatus).toBe('current');
    expect(store.durableDiagnostics).toEqual([]);
    // One append mints one id: the durable entry is the one the boundary derived
    // from the same legacy entry, not a second id the store invented.
    expect(store.durableDocument!.history).toHaveLength(1);
    expect(store.durableDocument!.history[0]).toMatchObject({
      id: store.history[1]!.id,
      operation: { kind: 'set-layer-properties', layerId: id, patch: { name: 'Renamed' } },
    });
    expect(store.durableDocument!.cursor).toBe(0);
  });

  it('toggles visibility through the boundary and flips the canonical patch both ways', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.toggleVisibility(id);
    });

    expect(planHistoryAppend).toHaveBeenCalledTimes(1);
    expect(planHistoryAppend.mock.calls[0]![0]).toMatchObject({
      item: { layerId: id, actionName: HIDE_LAYER_ACTION, args: { visible: false } },
    });
    let store = result.current.store;
    expect(store.layers[id].visible).toBe(false);
    expect(store.history[1]).toMatchObject({ actionName: HIDE_LAYER_ACTION, layerId: id, args: { visible: false } });
    expect(store.durableDocument!.history[0]).toMatchObject({
      id: store.history[1]!.id,
      operation: { kind: 'set-layer-properties', layerId: id, patch: { visible: false } },
    });

    act(() => {
      result.current.layers.toggleVisibility(id);
    });

    expect(planHistoryAppend).toHaveBeenCalledTimes(2);
    expect(planHistoryAppend.mock.calls[1]![0]).toMatchObject({
      item: { layerId: id, actionName: SHOW_LAYER_ACTION, args: { visible: true } },
    });
    store = result.current.store;
    expect(store.layers[id].visible).toBe(true);
    // The second append published onto the first, so both survive and the
    // durable cursor tracks the legacy one.
    expect(store.durableStatus).toBe('current');
    expect(store.durableDiagnostics).toEqual([]);
    expect(store.durableDocument!.history.map((entry) => entry.id)).toEqual([
      result.current.store.history[1]!.id,
      result.current.store.history[2]!.id,
    ]);
    expect(store.durableDocument!.history[1]).toMatchObject({
      operation: { kind: 'set-layer-properties', layerId: id, patch: { visible: true } },
    });
    expect(store.durableDocument!.cursor).toBe(1);
    // The document baseline is not a durable entry, so the cursor lags the
    // legacy one and must never lead it.
    expect(store.durableDocument!.cursor).toBeLessThan(store.historyIndex);
  });

  it('rebases repeated retained visibility toggles against the live layer state', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;
    const toggleFromThisRender = result.current.layers.toggleVisibility;

    act(() => {
      toggleFromThisRender(id);
      toggleFromThisRender(id);
    });

    const store = result.current.store;
    expect(store.layers[id]?.visible).toBe(true);
    expect(store.history.slice(1).map((entry) => entry.actionName)).toEqual([HIDE_LAYER_ACTION, SHOW_LAYER_ACTION]);
    expect(store.history.slice(1).map((entry) => entry.args)).toEqual([{ visible: false }, { visible: true }]);
    expect(
      replayHistory(
        store.history,
        store.historyIndex,
        store.totalSize,
        {
          createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
            createLayerSource({ layerId, layers, source, insertAfterLayerId }),
          applyRasterTool: (layer) => layer,
        },
        store.documentFrame
      ).layers[id]?.visible
    ).toBe(true);
    expect(replayDurableDocument(store.durableDocument!).layers[id]?.snapshot.visible).toBe(true);
  });

  it('applies only the derived property to the runtime layer, not every field the caller passed', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.updateLayer(
        id,
        { name: 'Renamed', visible: false, opacity: 0.5 } as Partial<Layer>,
        RENAME_LAYER_ACTION
      );
    });

    const store = result.current.store;
    // A rename's durable operation is the name and nothing else, so the runtime
    // record is patched with the derived property rather than the caller's
    // `Partial<Layer>`. Otherwise an unrelated field in the patch would reach
    // the layer with no durable entry to replay it from.
    expect(store.layers[id].name).toBe('Renamed');
    expect(store.layers[id].visible).toBe(true);
    expect(store.layers[id].opacity).toBe(1);
    // The legacy record keeps the caller's arguments verbatim: the timeline stays
    // the replay authority, and only the runtime layer and the shadow are
    // narrowed to the derived property.
    expect(store.history[1]!.args).toEqual({ name: 'Renamed', visible: false, opacity: 0.5 });
    expect(store.durableDocument!.history[0]).toMatchObject({
      operation: { kind: 'set-layer-properties', layerId: id, patch: { name: 'Renamed' } },
    });
  });

  it('keeps the caller patch and drops the durable branch when the rename value is unreadable', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;

    act(() => {
      result.current.layers.updateLayer(id, { name: 42 as unknown as string }, RENAME_LAYER_ACTION);
    });

    const store = result.current.store;
    // A boundary that cannot read the value plans no entry, so the writer keeps
    // the caller's patch: refusing the durable branch never rejects the edit.
    expect(store.layers[id].name).toBe(42);
    expect(store.history).toHaveLength(2);
    expect(store.history[1]).toMatchObject({ actionName: RENAME_LAYER_ACTION, layerId: id, args: { name: 42 } });
    // Nothing is manufactured to satisfy the cursor: the shadow stays on the
    // baseline while the legacy timeline keeps the entry.
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument!.history).toHaveLength(0);
    expect(store.durableDocument!.cursor).toBe(-1);
  });

  it('publishes the boundary plan instead of letting the store reconvert it', () => {
    const result = setupWithDocument();
    const id = Object.keys(result.current.store.layers)[0]!;

    // A publication carries the store's current diagnostics forward and a
    // whole-timeline reconversion replaces the list, so a diagnostic that
    // survives the next commit is a direct read of which path that commit took.
    const planted: HistoryItem = {
      id: 'planted-mismatch',
      actionName: RENAME_LAYER_ACTION,
      layerId: id,
      args: { name: 'Renamed' },
    };
    act(() => {
      result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [id]: { ...result.current.store.layers[id], name: 'Renamed' } } },
          historyItem: planted,
          durableEntry: {
            ...(deriveSetLayerPropertiesEntry(planted) as DurableHistoryEntry),
            operation: { kind: 'set-layer-properties', layerId: id, patch: { name: 'Somewhere else' } },
          },
        },
      });
    });
    expect(result.current.store.durableDiagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      'durable-append-mismatch',
    ]);

    act(() => {
      result.current.layers.updateLayer(id, { name: 'Renamed twice' }, RENAME_LAYER_ACTION);
    });

    const store = result.current.store;
    // The writer handed the boundary's entry to the store and the store
    // published it onto its own document, so the shadow grew by exactly one
    // entry and the previous diagnostic was carried rather than recomputed.
    expect(store.durableStatus).toBe('current');
    expect(store.durableDiagnostics.map((diagnostic) => diagnostic.code)).toEqual(['durable-append-mismatch']);
    expect(store.durableDocument!.history.map((entry) => entry.id)).toEqual([planted.id, store.history[2]!.id]);
    expect(store.durableDocument!.cursor).toBe(1);
  });

  it('publishes a reorder through the store and carries the diagnostics a publication carries', () => {
    const bottom = documentLayer('bottom', 0, true);
    const top = documentLayer('top', 1, false);
    const result = setupWithDocument({ bottom, top });
    expect(planHistoryAppend).not.toHaveBeenCalled();

    // A commit whose plan disagrees with its own legacy entry reports a
    // mismatch, and a publication carries that diagnostic into the next append.
    // Whether the next append publishes or reconverts is therefore readable off
    // the list: a publication preserves it, a reconversion replaces it.
    const rename: HistoryItem = {
      id: 'rename-1',
      actionName: RENAME_LAYER_ACTION,
      layerId: 'bottom',
      args: { name: 'Renamed' },
    };
    act(() => {
      result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { bottom: { ...bottom, name: 'Renamed' }, top } },
          historyItem: rename,
          durableEntry: {
            ...(deriveSetLayerPropertiesEntry(rename) as DurableHistoryEntry),
            operation: { kind: 'set-layer-properties', layerId: 'bottom', patch: { name: 'Somewhere else' } },
          },
        },
      });
    });
    expect(result.current.store.durableDiagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      'durable-append-mismatch',
    ]);

    act(() => {
      result.current.layers.moveLayerAfter('top', 'bottom');
    });

    // The writer still asks the hook boundary for nothing, because a reorder's
    // durable operation names the order of every layer and only the store can see
    // the record it must describe. The store plans it from that record instead.
    expect(planHistoryAppend).not.toHaveBeenCalled();
    const store = result.current.store;
    expect(store.history.at(-1)).toMatchObject({
      actionName: REORDER_ACTION,
      layerId: 'top',
      args: { layerToMoveId: 'top', afterWhichLayerId: 'bottom' },
    });
    // The carried diagnostic is the proof the append published rather than
    // reconverting: a reconversion would have replaced the list with its own.
    expect(store.durableDiagnostics.map((diagnostic) => diagnostic.code)).toEqual(['durable-append-mismatch']);
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument!.history.map((entry) => entry.operation.kind)).toEqual([
      'set-layer-properties',
      'reorder-layers',
    ]);
    expect(store.durableDocument!.cursor).toBe(1);
  });

  describe('durable projection publication identity', () => {
    it('selects the durable projection when its publication identity matches the live document', () => {
      const result = setupWithDocument();
      const id = Object.keys(result.current.store.layers)[0]!;

      // Establish a durable document with cursor at 0 (baseline + one entry)
      act(() => {
        result.current.layers.updateLayer(id, { name: 'First' }, RENAME_LAYER_ACTION);
      });
      const afterFirst = result.current.store;
      expect(afterFirst.durableDocument!.cursor).toBe(0);
      expect(afterFirst.historyIndex).toBe(1);
      expect(afterFirst.durableDocument!.cursor).toBeLessThan(afterFirst.historyIndex);

      // Capture the durable document's publication identity
      const durableDoc = afterFirst.durableDocument!;
      const matchingHistoryItem: HistoryItem = {
        id: 'rename-second',
        actionName: RENAME_LAYER_ACTION,
        layerId: id,
        args: { name: 'Second' },
      };
      const matchingPayload = {
        updates: { layers: { [id]: { ...afterFirst.layers[id], name: 'Second' } } },
        historyItem: matchingHistoryItem,
        durableEntry: {
          id: 'rename-second',
          schemaVersion: 1,
          enabled: true,
          operation: { kind: 'set-layer-properties', layerId: id, patch: { name: 'Second' } },
        } as DurableHistoryEntry,
        durableDocument: durableDoc,
        durableStatus: 'current' as const,
        durableDiagnostics: [],
      };

      // Dispatch with matching publication identity - the projection should be selected
      act(() => {
        result.current.dispatch({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: matchingPayload,
        });
      });

      const store = result.current.store;
      // The durable projection was published: cursor advanced, history grew by one
      expect(store.durableStatus).toBe('current');
      expect(store.durableDocument!.cursor).toBe(1);
      expect(store.durableDocument!.history).toHaveLength(2);
      expect(store.durableDocument!.history[1]!.id).toBe('rename-second');
      // The legacy timeline also advanced
      expect(store.historyIndex).toBe(2);
    });

    it('falls back to legacy reconversion when the durable projection identity mismatches', () => {
      const result = setupWithDocument();
      const id = Object.keys(result.current.store.layers)[0]!;

      // Establish a durable document
      act(() => {
        result.current.layers.updateLayer(id, { name: 'First' }, RENAME_LAYER_ACTION);
      });
      const afterFirst = result.current.store;
      const durableDoc = afterFirst.durableDocument!;

      // Create a mismatched projection: different documentId
      const mismatchedHistoryItem: HistoryItem = {
        id: 'rename-mismatch',
        actionName: RENAME_LAYER_ACTION,
        layerId: id,
        args: { name: 'Mismatched' },
      };
      const mismatchedPayload = {
        updates: { layers: { [id]: { ...afterFirst.layers[id], name: 'Mismatched' } } },
        historyItem: mismatchedHistoryItem,
        durableEntry: {
          id: 'rename-second',
          schemaVersion: 1,
          enabled: true,
          operation: { kind: 'set-layer-properties' as const, layerId: id, patch: { name: 'Second' } },
        } as DurableHistoryEntry,
        durableDocument: {
          ...durableDoc,
          documentId: 'different-document-id',
        },
        durableStatus: 'current' as const,
        durableDiagnostics: [],
      };

      // Dispatch with mismatched publication identity - should fall back to legacy
      act(() => {
        result.current.dispatch({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: mismatchedPayload,
        });
      });

      const store = result.current.store;
      // The fallback reconversion produces a new durable document (not the mismatched one)
      expect(store.durableStatus).toBe('current');
      // The mismatched projection was rejected, so the durable document was rebuilt from legacy
      expect(store.durableDocument!.documentId).toBe(afterFirst.documentId);
      expect(store.durableDocument!.history.map((e) => e.id)).toContain('rename-mismatch');
    });

    it('falls back to legacy when the durable cursor would lead the legacy cursor', () => {
      const result = setupWithDocument();
      const id = Object.keys(result.current.store.layers)[0]!;

      // Establish a durable document with cursor at 0
      act(() => {
        result.current.layers.updateLayer(id, { name: 'First' }, RENAME_LAYER_ACTION);
      });
      const afterFirst = result.current.store;
      const durableDoc = afterFirst.durableDocument!;

      // Manually advance the durable cursor beyond what the legacy timeline allows
      // by creating a projection with cursor at tip of durable history but legacy cursor lagging
      const advancedDurableDoc = {
        ...durableDoc,
        cursor: durableDoc.history.length, // cursor at tip (would be 1), but legacy is at 1
        history: [
          ...durableDoc.history,
          {
            id: 'phantom',
            schemaVersion: 1,
            enabled: true,
            operation: { kind: 'set-layer-properties' as const, layerId: id, patch: { name: 'Phantom' } },
          },
        ],
      };

      const mismatchedHistoryItem: HistoryItem = {
        id: 'rename-second',
        actionName: RENAME_LAYER_ACTION,
        layerId: id,
        args: { name: 'Second' },
      };
      const mismatchedPayload = {
        updates: { layers: { [id]: { ...afterFirst.layers[id], name: 'Second' } } },
        historyItem: mismatchedHistoryItem,
        durableEntry: {
          id: 'rename-second',
          schemaVersion: 1,
          enabled: true,
          operation: { kind: 'set-layer-properties', layerId: id, patch: { name: 'Second' } },
        } as DurableHistoryEntry,
        durableDocument: advancedDurableDoc,
        durableStatus: 'current' as const,
        durableDiagnostics: [],
      };

      // Dispatch with a projection whose durable cursor would lead legacy
      act(() => {
        result.current.dispatch({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: mismatchedPayload,
        });
      });

      const store = result.current.store;
      // The projection was rejected (precondition: durable cursor would lead legacy)
      // Fallback reconversion produces a current document with the new entry
      expect(store.durableStatus).toBe('current');
      expect(store.durableDocument!.cursor).toBeLessThanOrEqual(store.historyIndex);
      expect(store.durableDocument!.history.map((e) => e.id)).toContain('rename-second');
    });
  });
});
