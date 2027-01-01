import { act, renderHook, waitFor } from '@testing-library/react';
import { startTransition } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { pageView } from '../open-physical-scope.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { replayHistory } from '../history-replay.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { createLayerSource } from '../layer-utils.ts';
import type { Layer, LayerSource, LayersRecord } from '../layer-types.ts';
import type { BlankImageParams, ToolArgs } from '../tool-types.ts';
import { toolProcessors, type ToolResult } from '../../tools/toolProcessors.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { createMockCanvasContext } from '../../__tests__/fixtures/canvas.ts';
import { NEW_LAYER_ACTION, TOOL_ACTION } from '../../util/constants.ts';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;

const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));
const devicePixelRatio = vi.hoisted(() => ({ value: 1 }));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

vi.mock('../../hooks/useDevicePixelRatio.ts', () => ({
  useDevicePixelRatio: () => devicePixelRatio.value,
}));

// The affine boundary is the only way to reach the defensive guards in
// `tempUpdateLayer`; both wrappers delegate to the real implementation unless a
// test arms a failure, so ordinary behaviour stays authentic.
const affineControl = vi.hoisted(() => ({
  trapezoidCheckFailure: null as Error | null,
  transformResult: undefined as unknown,
}));

vi.mock('../affine-transform.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../affine-transform.ts')>();
  return {
    ...actual,
    isTrapezoidOnlyTransform: (...args: Parameters<typeof actual.isTrapezoidOnlyTransform>) => {
      if (affineControl.trapezoidCheckFailure) throw affineControl.trapezoidCheckFailure;
      return actual.isTrapezoidOnlyTransform(...args);
    },
    transformToolArgsToAffine: (...args: Parameters<typeof actual.transformToolArgsToAffine>) => {
      if (affineControl.transformResult !== undefined) return affineControl.transformResult as null;
      return actual.transformToolArgsToAffine(...args);
    },
  };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function makeLayer(id: string, order: number, overrides: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 40, height: 20 } as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function useLayerHistoryHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function useLayerPairHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, firstLayers: useLayers(), secondLayers: useLayers() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function settlePage() {
  await waitFor(() => {
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
}

function setup({
  layers = {},
  activeLayerId = null,
  canvas = document.createElement('canvas'),
  totalSize = size,
  documentFrame = frame,
}: {
  layers?: LayersRecord;
  activeLayerId?: string | null;
  canvas?: HTMLCanvasElement | null;
  totalSize?: { width: number; height: number };
  documentFrame?: DocumentFrame;
} = {}) {
  const hook = renderHook(useLayerHarness, { wrapper: StoreProvider });
  const { result } = hook;

  act(() => {
    result.current.store.canvasRef.current = canvas;
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers,
        activeLayerId,
        totalSize: { ...totalSize },
        documentFrame,
        hasImage: true,
      },
    });
  });

  return { result, unmount: hook.unmount };
}

function shapeArgs(overrides: Partial<ToolArgs> = {}): ToolArgs {
  return {
    toolName: 'shape',
    figure: 'rectangle',
    alpha: 1,
    color: '#000000',
    backgroundColor: null,
    lineWidth: 2,
    ...overrides,
  } as ToolArgs;
}

beforeEach(() => {
  resetDocumentGestures();
  drawLayersToCanvas.mockClear();
  devicePixelRatio.value = 1;
  affineControl.trapezoidCheckFailure = null;
  affineControl.transformResult = undefined;
});

afterEach(() => {
  resetDocumentGestures();
  drawLayersToCanvas.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useLayers createBlankLayer', () => {
  const blankParams: BlankImageParams = {
    color: '#ff0000',
    opacity: 1,
    isBedrock: true,
    size: { width: 32, height: 16 },
  };

  it('appends a blank layer to the existing document and records one new-layer entry', async () => {
    const { result } = setup({ layers: { existing: makeLayer('existing', 0) }, activeLayerId: 'existing' });

    act(() => {
      result.current.layers.createBlankLayer(blankParams);
    });
    // The bitmap materialisation is asynchronous, so drain the microtask queue
    // before asserting the published layer.
    await act(async () => {
      await Promise.resolve();
    });

    const store = result.current.store;
    const created = store.layers[store.activeLayerId!]!;
    expect([...Object.keys(store.layers)].sort()).toEqual(['existing', created.id].sort());
    expect(store.activeLayerId).toBe(created.id);
    expect(created.name).toBe('Blank 1');
    expect(created.pos).toEqual({ x: 0, y: 0, width: 32, height: 16 });
    expect(store.history).toHaveLength(1);
    expect(store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: created.id });
    // The document identity is unchanged: a blank layer is an edit, not a new document.
    expect(store.documentId).toBe('uninitialized');
    expect(store.hasUnsavedChanges).toBe(true);
  });

  it('keeps sequential blank-layer appends started by the same render', async () => {
    const { result } = setup();
    const createFromSameRender = result.current.layers.createBlankLayer;
    const firstParams: BlankImageParams = {
      color: '#ff0000',
      opacity: 1,
      isBedrock: false,
      pos: { x: 8, y: 12, width: 24, height: 24 },
    };
    const secondParams: BlankImageParams = {
      color: '#00ff00',
      opacity: 1,
      isBedrock: false,
      pos: { x: 40, y: 12, width: 24, height: 24 },
    };

    act(() => {
      createFromSameRender(firstParams);
      createFromSameRender(secondParams);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const store = result.current.store;
    const createdIds = store.history.map(({ layerId }) => layerId).filter((id): id is string => !!id);
    expect(store.history.map(({ actionName }) => actionName)).toEqual([NEW_LAYER_ACTION, NEW_LAYER_ACTION]);
    expect(createdIds).toHaveLength(2);
    expect(new Set(createdIds).size).toBe(2);
    expect(Object.keys(store.layers).sort()).toEqual([...createdIds].sort());
    expect(store.activeLayerId).toBe(createdIds[1]);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      },
      store.documentFrame ?? frame
    );
    expect(Object.keys(legacyReplay.layers).sort()).toEqual([...createdIds].sort());
  });

  it('creates a new layer directly above the selected layer in one history entry', async () => {
    const layers = {
      bottom: makeLayer('bottom', 0),
      selected: makeLayer('selected', 1),
      top: makeLayer('top', 2),
    };
    const { result } = setup({ layers, activeLayerId: 'selected' });

    act(() => {
      result.current.layers.createBlankLayer(
        { color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, width: 32, height: 16 } },
        false,
        'selected'
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const store = result.current.store;
    const created = store.layers[store.activeLayerId!]!;
    expect(created.order).toBeGreaterThan(1);
    expect(created.order).toBeLessThan(2);
    expect(
      Object.values(store.layers)
        .sort((a, b) => a.order - b.order)
        .map((layer) => layer.id)
    ).toEqual(['bottom', 'selected', created.id, 'top']);
    expect(store.history).toHaveLength(1);
    expect(store.history[0]).toMatchObject({
      actionName: NEW_LAYER_ACTION,
      layerId: created.id,
      insertAfterLayerId: 'selected',
    });
  });

  it('replaces the whole document and records an unsaved change for a new blank image', async () => {
    const { result } = setup({ layers: { stale: makeLayer('stale', 0) }, activeLayerId: 'stale' });

    act(() => {
      result.current.store.previewLayers.current = { stale: { layer: makeLayer('stale', 0) } };
    });

    act(() => {
      result.current.layers.createBlankLayer(blankParams, true, 'stale');
    });
    await act(async () => {
      await Promise.resolve();
    });

    const store = result.current.store;
    expect(store.documentId).not.toBe('uninitialized');
    expect(store.documentRevision).toBe(1);
    expect(Object.keys(store.layers)).toHaveLength(1);
    expect(store.activeLayerId).toBe(Object.keys(store.layers)[0]);
    expect(store.totalSize).toEqual({ width: 32, height: 16 });
    expect(store.documentFrame).toEqual({ x: 0, y: 0, width: 32, height: 16 });
    // A replacement document is a fresh baseline, so stale drafts are dropped.
    expect(store.previewLayers.current).toEqual({});
    expect(store.hasUnsavedChanges).toBe(true);
    expect(store.history).toHaveLength(1);
    expect(store.history[0]).not.toHaveProperty('documentSource');
    expect(store.durableDocument?.baseline.layers).toEqual([]);
    expect(store.durableDocument?.cursor).toBe(0);
  });

  it('opens a single image from its source-only history and replays one bedrock layer', async () => {
    const bitmap = { width: 24, height: 12, close: vi.fn() } as unknown as ImageBitmap;
    const { result } = setup({ layers: { stale: makeLayer('stale', 0) }, activeLayerId: 'stale' });
    const previousDocumentId = result.current.store.documentId;
    let created: boolean | undefined;

    await act(async () => {
      created = await result.current.layers.createLayerFromBitmap(
        { bitmap, name: 'Opened.png', isBedrock: true, size: { width: 24, height: 12 } },
        true
      );
    });

    const store = result.current.store;
    const layer = store.layers[store.activeLayerId!]!;
    expect(created).toBe(true);
    expect(store.documentId).not.toBe(previousDocumentId);
    expect(store.history[0]).not.toHaveProperty('documentSource');
    expect(store.durableDocument?.baseline.layers).toEqual([]);
    expect(store.durableDocument?.cursor).toBe(0);
    expect(store.durableDocument?.history[0]?.operation).toMatchObject({
      kind: 'create-layer',
      layer: { id: layer.id, isBedrock: true },
    });
  });

  it('does not paint a fully transparent blank layer', async () => {
    const { result } = setup();

    act(() => {
      result.current.layers.createBlankLayer({
        color: '#ff0000',
        opacity: 0,
        isBedrock: true,
        size: { width: 8, height: 8 },
      });
    });
    await act(async () => {
      await Promise.resolve();
    });

    const store = result.current.store;
    const created = store.layers[store.activeLayerId!]!;
    expect(created.pos).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    // A zero-opacity source still produces a canvas and a bitmap, but the fill
    // is skipped, so the rasterised layer is transparent rather than coloured.
    expect(created.bitmap).not.toBeNull();
    expect(created.tmpCanvas).toBeNull();
  });

  it('rejects a blank source with a zero extent instead of creating a degenerate layer', () => {
    const { result } = setup();

    expect(() => {
      act(() => {
        result.current.layers.createBlankLayer({
          color: '#ff0000',
          opacity: 1,
          isBedrock: true,
          size: { width: 0, height: 16 },
        });
      });
    }).toThrow('Layer width and height must be greater than 0');

    expect(Object.keys(result.current.store.layers)).toEqual([]);
    expect(result.current.store.history).toEqual([]);
  });

  it('refuses blank-layer creation while a document gesture owns its preview', () => {
    const existing = makeLayer('existing', 0);
    const preview = makeLayer('existing', 0, {
      tmpCanvas: new OffscreenCanvas(40, 20) as unknown as Layer['tmpCanvas'],
    });
    const { result } = setup({ layers: { existing }, activeLayerId: 'existing' });

    act(() => {
      result.current.store.previewLayers.current = { existing: { layer: preview, toolArgs: shapeArgs() } };
      expect(claimDocumentGesture('patch-tool', 41)).toBe(true);
      result.current.layers.createBlankLayer(blankParams);
    });

    expect(result.current.store.layers).toEqual({ existing });
    expect(result.current.store.activeLayerId).toBe('existing');
    expect(result.current.store.history).toEqual([]);
    expect(result.current.store.previewLayers.current.existing?.layer).toBe(preview);
  });
});

describe('useLayers concurrent bitmap append', () => {
  it('refuses an append without committing a live gesture preview', async () => {
    const existing = makeLayer('existing', 0);
    const draftCanvas = new OffscreenCanvas(40, 20);
    const preview = makeLayer('existing', 0, { tmpCanvas: draftCanvas as unknown as Layer['tmpCanvas'] });
    const createImageBitmapSpy = vi.fn();
    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
    const { result } = setup({ layers: { existing }, activeLayerId: 'existing' });

    act(() => {
      result.current.store.previewLayers.current = {
        existing: { layer: preview, toolArgs: shapeArgs() },
      };
      expect(claimDocumentGesture('paint-stroke', 17)).toBe(true);
    });

    let append!: Promise<boolean>;
    act(() => {
      append = result.current.layers.createLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Pasted image',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });

    await expect(append).resolves.toBe(false);
    expect(createImageBitmapSpy).not.toHaveBeenCalled();
    expect(result.current.store.layers.existing).toBe(existing);
    expect(result.current.store.history).toEqual([]);
    expect(result.current.store.previewLayers.current.existing?.layer).toBe(preview);
  });

  it('discards a raster that resolves while a document gesture is active', async () => {
    const materialized = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const materialization = deferred<ImageBitmap>();
    const createImageBitmapSpy = vi.fn().mockImplementationOnce(() => materialization.promise);
    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
    const { result } = setup();

    let append!: Promise<boolean>;
    act(() => {
      append = result.current.layers.createLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Pasted image',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });
    expect(createImageBitmapSpy).toHaveBeenCalledOnce();
    expect(claimDocumentGesture('paint-stroke', 23)).toBe(true);

    await act(async () => {
      materialization.resolve(materialized);
      await expect(append).resolves.toBe(false);
    });

    expect(result.current.store.layers).toEqual({});
    expect(result.current.store.history).toEqual([]);
    expect(materialized.close).toHaveBeenCalledOnce();
  });

  it('refuses a concurrent raster before native start and replays the fresh append in accepted order', async () => {
    const firstRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const secondRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const firstMaterialization = deferred<ImageBitmap>();
    const secondMaterialization = deferred<ImageBitmap>();
    const firstSource = new OffscreenCanvas(12, 8);
    const secondSource = new OffscreenCanvas(12, 8);
    const make = globalThis.createImageBitmap;
    const copiedFrom = new Map<ImageBitmap, ImageBitmapSource>();
    const createImageBitmapSpy = vi.fn(async (source: ImageBitmapSource) => {
      if (source === firstSource) return firstMaterialization.promise;
      if (source === secondSource) return secondMaterialization.promise;
      const dimensions = source as { width?: number; height?: number };
      const copy =
        typeof dimensions.width === 'number' && typeof dimensions.height === 'number'
          ? ({ width: dimensions.width, height: dimensions.height, close: vi.fn() } as unknown as ImageBitmap)
          : await make(source);
      if (source instanceof OffscreenCanvas || source instanceof HTMLCanvasElement) {
        const draw = source.getContext('2d')?.drawImage;
        if (vi.isMockFunction(draw) && draw.mock.calls.length === 1) {
          copiedFrom.set(copy, draw.mock.calls[0]![0] as ImageBitmapSource);
        } else {
          copiedFrom.set(copy, source);
        }
      } else {
        copiedFrom.set(copy, source);
      }
      return copy;
    });
    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);

    const { result } = renderHook(useLayerPairHarness, { wrapper: StoreProvider });
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { totalSize: size, documentFrame: frame, hasImage: true },
      });
    });

    let firstCreate: Promise<boolean> | undefined;
    const secondArgs = {
      bitmap: secondSource as unknown as ImageBitmap,
      name: 'Second pasted image',
      pos: { x: 12, y: 0, width: 12, height: 8 },
    };
    let secondCreate: Promise<boolean> | undefined;
    const observed: { result: 'pending' | 'refused' | 'accepted' | 'rejected' } = { result: 'pending' };
    let refusalVerified = false;
    try {
      act(() => {
        firstCreate = result.current.firstLayers.createLayerFromBitmap({
          bitmap: firstSource as unknown as ImageBitmap,
          name: 'First pasted image',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        });
        void firstCreate.catch(() => undefined);
      });
      expect(createImageBitmapSpy).toHaveBeenCalledOnce();
      const before = result.current.store.getCurrentState();
      await act(async () => {
        secondCreate = result.current.secondLayers.createLayerFromBitmap(secondArgs);
        void secondCreate.then(
          (accepted) => {
            observed.result = accepted ? 'accepted' : 'refused';
          },
          () => {
            observed.result = 'rejected';
          }
        );
      });
      // Do not await a potentially queued competitor while its prerequisite is held.
      expect(observed.result, 'competing append must refuse before releasing the first').toBe('refused');
      expect(createImageBitmapSpy.mock.calls.filter(([source]) => source === secondSource)).toHaveLength(0);
      expect(result.current.store.getCurrentState().history).toBe(before.history);
      expect(result.current.store.getCurrentState().layers).toBe(before.layers);
      refusalVerified = true;
    } finally {
      await act(async () => {
        // On failed assertions, release both test-owned raster callbacks before
        // draining all started requests. Do not mask the original assertion.
        if (!refusalVerified) secondMaterialization.resolve(secondRaster);
        firstMaterialization.resolve(firstRaster);
        await Promise.allSettled([...(firstCreate ? [firstCreate] : []), ...(secondCreate ? [secondCreate] : [])]);
      });
    }
    await expect(firstCreate).resolves.toBe(true);
    await settlePage();
    await act(async () => {
      const fresh = result.current.secondLayers.createLayerFromBitmap(secondArgs);
      try {
        expect(createImageBitmapSpy.mock.calls.filter(([source]) => source === secondSource)).toHaveLength(1);
      } finally {
        secondMaterialization.resolve(secondRaster);
        await Promise.allSettled([fresh]);
      }
      await expect(fresh).resolves.toBe(true);
    });
    await settlePage();

    const store = result.current.store;
    const layers = Object.values(store.layers).sort((a, b) => a.order - b.order);
    expect(layers.map(({ name, order }) => ({ name, order }))).toEqual([
      { name: 'First pasted image 1', order: 1 },
      { name: 'Second pasted image 2', order: 2 },
    ]);
    const originalByLayer = new Map([
      [layers[0]!.id, firstRaster],
      [layers[1]!.id, secondRaster],
    ]);
    // A settled presentation may be promoted to a new immutable cache before the next edit.
    // The logical source must still be the accepted raster, not an unrelated same-size copy.
    for (const layer of layers) {
      const original = originalByLayer.get(layer.id);
      let root = layer.bitmap as ImageBitmapSource;
      const seen = new Set<ImageBitmapSource>();
      while (copiedFrom.has(root as ImageBitmap)) {
        expect(seen.has(root), 'raster copy provenance contains a cycle').toBe(false);
        seen.add(root);
        root = copiedFrom.get(root as ImageBitmap)!;
      }
      expect(root).toBe(original);
      expect(layer.bitmap).toMatchObject({ width: 12, height: 8 });
    }
    expect(store.history).toHaveLength(2);
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument).not.toBeNull();
    expect(store.durableDocument?.history.map(({ id }) => id)).toEqual(store.history.map(({ id }) => id));
    expect(store.durableDocument?.cursor).toBe(store.historyIndex);
    const replayed = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers: previousLayers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers: previousLayers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      },
      store.documentFrame ?? frame
    );
    expect(Object.keys(replayed.layers).sort()).toEqual(Object.keys(store.layers).sort());
    expect(
      Object.values(replayed.layers)
        .sort((a, b) => a.order - b.order)
        .map(({ id, name, order }) => ({ id, name, order }))
    ).toEqual(layers.map(({ id, name, order }) => ({ id, name, order })));
    for (const layer of layers) {
      expect(replayed.layers[layer.id]?.bitmap).toBe(originalByLayer.get(layer.id));
      expect(replayed.layers[layer.id]?.pos).toEqual(layer.pos);
    }
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(durableReplay.layers).sort()).toEqual(Object.keys(store.layers).sort());
    expect(
      Object.values(durableReplay.layers)
        .sort((left, right) => left.snapshot.order - right.snapshot.order)
        .map(({ snapshot }) => ({ id: snapshot.id, name: snapshot.name, order: snapshot.order, pos: snapshot.pos }))
    ).toEqual(layers.map(({ id, name, order, pos }) => ({ id, name, order, pos })));
    for (const layer of layers) {
      const durableSource = durableReplay.layers[layer.id]?.snapshot.source;
      expect(durableSource?.kind).toBe('raster');
      if (durableSource?.kind !== 'raster') continue;

      const lease = await getAssetRegistry().resolve(durableSource.assetId);
      try {
        // Matching IDs, order, and bounds can still hide a cross-wired shadow.
        // Resolve its asset reference and prove each durable layer points to
        // the bitmap paired with that layer by authoritative legacy replay.
        expect(lease.bitmap).toBe(originalByLayer.get(layer.id));
      } finally {
        lease.release();
      }
    }
    expect(firstRaster.close).not.toHaveBeenCalled();
    expect(secondRaster.close).not.toHaveBeenCalled();
  });

  it('keeps the synchronous dispatcher snapshot when a higher-priority render commits', () => {
    const { result } = renderHook(useLayerHarness, { wrapper: StoreProvider });
    const transitionedLayer = makeLayer('transitioned-layer', 1);

    act(() => {
      startTransition(() => {
        result.current.dispatch({
          type: 'BATCH_UPDATES',
          payload: { layers: { [transitionedLayer.id]: transitionedLayer }, activeLayerId: transitionedLayer.id },
        });
      });
      flushSync(() => {
        result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'brush' });
      });

      // The urgent render may omit the transition update. The dispatcher's ref
      // must still include it so a later async append rebases on the full state.
      expect(result.current.store.getCurrentState().layers[transitionedLayer.id]).toBe(transitionedLayer);
    });
  });

  it('undoes against the latest appended history row before React rerenders', async () => {
    const { result } = renderHook(useLayerHistoryHarness, { wrapper: StoreProvider });
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { totalSize: size, documentFrame: frame, hasImage: true },
      });
    });

    const firstRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const secondRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    await act(async () => {
      await expect(
        result.current.layers.createLayerFromBitmap({
          bitmap: firstRaster,
          name: 'First pasted image',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
      await settlePage();
      await expect(
        result.current.layers.createLayerFromBitmap({
          bitmap: secondRaster,
          name: 'Second pasted image',
          pos: { x: 12, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
    });
    expect(result.current.store.history).toHaveLength(2);
    expect(result.current.store.historyIndex).toBe(1);
    await settlePage();
    const undoFromBeforeThird = result.current.history.undo;

    const materialized = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const materialization = deferred<ImageBitmap>();
    const appendCanvas = new OffscreenCanvas(12, 8) as unknown as ImageBitmap;
    const make = globalThis.createImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn((source: ImageBitmapSource) => (source === appendCanvas ? materialization.promise : make(source)))
    );
    let append!: Promise<boolean>;

    await act(async () => {
      append = result.current.layers.createLayerFromBitmap({
        bitmap: appendCanvas,
        name: 'Third pasted image',
        pos: { x: 24, y: 0, width: 12, height: 8 },
      });
      materialization.resolve(materialized);
      await expect(append).resolves.toBe(true);
      await settlePage();
      await undoFromBeforeThird();
    });

    expect(result.current.store.history).toHaveLength(3);
    expect(result.current.store.historyIndex).toBe(1);
    expect(result.current.store.durableStatus).toBe('current');
    expect(result.current.store.durableDocument?.history.map(({ id }) => id)).toEqual(
      result.current.store.history.map(({ id }) => id)
    );
    expect(result.current.store.durableDocument?.cursor).toBe(1);
    expect(Object.values(result.current.store.layers).map(({ name }) => name)).toEqual([
      'First pasted image 1',
      'Second pasted image 2',
    ]);
    expect(result.current.history.canRedo()).toBe(true);

    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.history).toHaveLength(3);
    expect(result.current.store.historyIndex).toBe(2);
    expect(result.current.store.durableDocument?.history.map(({ id }) => id)).toEqual(
      result.current.store.history.map(({ id }) => id)
    );
    expect(result.current.store.durableDocument?.cursor).toBe(2);
    expect(Object.values(result.current.store.layers).map(({ name }) => name)).toEqual([
      'First pasted image 1',
      'Second pasted image 2',
      'Third pasted image 3',
    ]);
  });

  it('keeps sequential clean appends started by the same render', async () => {
    const firstRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const secondRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const { result } = setup();
    const appendFromSameRender = result.current.layers.createLayerFromBitmap;

    await act(async () => {
      await expect(
        appendFromSameRender({
          bitmap: firstRaster,
          name: 'First pasted image',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
      await settlePage();
      await expect(
        appendFromSameRender({
          bitmap: secondRaster,
          name: 'Second pasted image',
          pos: { x: 12, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
    });

    const layers = Object.values(result.current.store.layers).sort((a, b) => a.order - b.order);
    expect(layers.map(({ name, order, bitmap }) => ({ name, order, bitmap }))).toEqual([
      { name: 'First pasted image 1', order: 1, bitmap: firstRaster },
      { name: 'Second pasted image 2', order: 2, bitmap: secondRaster },
    ]);
    expect(result.current.store.history).toHaveLength(2);
  });

  it('rebases a retained blank-layer callback after a bitmap append', async () => {
    const raster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const { result } = setup();
    const createBlankLayerFromOldRender = result.current.layers.createBlankLayer;

    await act(async () => {
      await expect(
        result.current.layers.createLayerFromBitmap({
          bitmap: raster,
          name: 'Pasted image',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
    });
    const appendedLayerId = result.current.store.activeLayerId!;

    const blankParams: BlankImageParams = {
      color: '#ff0000',
      opacity: 1,
      isBedrock: true,
      size: { width: 32, height: 16 },
    };
    act(() => {
      createBlankLayerFromOldRender(blankParams);
    });

    const store = result.current.store;
    expect(store.layers[appendedLayerId]?.bitmap).toBe(raster);
    expect(Object.keys(store.layers)).toHaveLength(2);
    expect(store.history).toHaveLength(2);
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument?.history.map(({ id }) => id)).toEqual(store.history.map(({ id }) => id));
    expect(store.durableDocument?.cursor).toBe(store.historyIndex);

    const legacyReplay = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      },
      store.documentFrame ?? frame
    );
    const durableReplay = replayDurableDocument(store.durableDocument!);
    expect(Object.keys(legacyReplay.layers).sort()).toEqual(Object.keys(store.layers).sort());
    expect(Object.keys(durableReplay.layers).sort()).toEqual(Object.keys(store.layers).sort());
    expect(legacyReplay.layers[appendedLayerId]?.bitmap).toBe(raster);
  });

  it('keeps sequential clean appends from one render while Text is selected without a draft', async () => {
    const firstRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const secondRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const { result } = setup();
    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
      result.current.store.currentArgs.current = { toolName: 'text' } as ToolArgs;
    });
    const appendFromSameRender = result.current.layers.createLayerFromBitmap;

    await act(async () => {
      await expect(
        appendFromSameRender({
          bitmap: firstRaster,
          name: 'First pasted image',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
      await settlePage();
      await expect(
        appendFromSameRender({
          bitmap: secondRaster,
          name: 'Second pasted image',
          pos: { x: 12, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
    });

    expect(Object.values(result.current.store.layers).map(({ name }) => name)).toEqual([
      'First pasted image 1',
      'Second pasted image 2',
    ]);
    expect(result.current.store.history).toHaveLength(2);
  });

  it('rebases a text no-draft append onto the current presentation cache', () => {
    const blankParams: BlankImageParams = {
      color: '#ff0000',
      opacity: 1,
      isBedrock: true,
      size: { width: 32, height: 16 },
    };
    const sourceBitmap = new OffscreenCanvas(40, 20);
    const presentationCanvas = new OffscreenCanvas(40, 20);
    const promotedBitmap = new OffscreenCanvas(40, 20);
    const { result } = setup({
      layers: {
        existing: makeLayer('existing', 0, {
          bitmap: sourceBitmap as unknown as ImageBitmap,
          tmpCanvas: presentationCanvas,
        }),
      },
      activeLayerId: 'existing',
    });

    act(() => {
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
      result.current.store.currentArgs.current = { toolName: 'text' } as ToolArgs;
    });
    const createBlankLayerFromTextRender = result.current.layers.createBlankLayer;

    act(() => {
      result.current.dispatch({
        type: 'PROMOTE_LAYER_PRESENTATIONS',
        payload: {
          promotions: [{ layerId: 'existing', canvas: presentationCanvas, bitmap: promotedBitmap }],
        },
      });
    });

    act(() => {
      createBlankLayerFromTextRender(blankParams);
    });

    expect(result.current.store.layers.existing?.bitmap).toBe(promotedBitmap);
    expect(result.current.store.layers.existing?.tmpCanvas).toBeNull();
    expect(result.current.store.history).toHaveLength(1);
  });

  it('keeps sequential appends when the first dirty flush only publishes an existing raster cache', async () => {
    const cachedRaster = { width: 40, height: 20, close: vi.fn() } as unknown as ImageBitmap;
    const cachedLayer = makeLayer('cached', 0, { tmpCanvas: new OffscreenCanvas(40, 20) });
    const firstRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const secondRaster = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(cachedRaster));
    const { result } = setup({ layers: { cached: cachedLayer }, activeLayerId: 'cached' });
    const appendFromSameRender = result.current.layers.createLayerFromBitmap;

    await act(async () => {
      await expect(
        appendFromSameRender({
          bitmap: firstRaster,
          name: 'First pasted image',
          pos: { x: 0, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
      await settlePage();
      await expect(
        appendFromSameRender({
          bitmap: secondRaster,
          name: 'Second pasted image',
          pos: { x: 12, y: 0, width: 12, height: 8 },
        })
      ).resolves.toBe(true);
    });

    const layers = Object.values(result.current.store.layers).sort((a, b) => a.order - b.order);
    expect(layers.map(({ name }) => name)).toEqual(['cached', 'First pasted image 1', 'Second pasted image 2']);
    expect(result.current.store.history).toHaveLength(2);
  });

  it('keeps a synchronous layer create that lands while a raster is materializing', async () => {
    const materialized = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const materialization = deferred<ImageBitmap>();
    vi.stubGlobal(
      'createImageBitmap',
      vi
        .fn()
        .mockResolvedValue(materialized)
        .mockImplementationOnce(() => materialization.promise)
    );
    const { result } = setup();

    let importPromise!: Promise<boolean>;
    act(() => {
      importPromise = result.current.layers.createLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Imported.png',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });
    act(() => {
      result.current.layers.createBlankLayer({
        color: '#ffffff',
        opacity: 1,
        isBedrock: false,
        pos: { x: 16, y: 0, width: 8, height: 8 },
      });
    });

    await act(async () => {
      materialization.resolve(materialized);
      await importPromise;
    });

    const store = result.current.store;
    const replayed = replayHistory(
      store.history,
      store.historyIndex,
      store.totalSize,
      {
        createLayer: ({ layerId, layers: previousLayers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers: previousLayers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      },
      store.documentFrame ?? frame
    );
    expect(store.history).toHaveLength(2);
    expect(Object.keys(store.layers).sort()).toEqual(Object.keys(replayed.layers).sort());
    expect(
      Object.values(store.layers)
        .sort((a, b) => a.order - b.order)
        .map(({ name, order }) => ({ name, order }))
    ).toEqual([
      { name: 'Blank 1', order: 1 },
      { name: 'Imported.png 2', order: 2 },
    ]);
  });

  it('refuses a dirty commit from a stale render after a synchronous layer edit', async () => {
    const existing = makeLayer('existing', 0);
    const { result } = setup({ layers: { existing }, activeLayerId: 'existing' });
    const staleCreateLayerFromBitmap = result.current.layers.createLayerFromBitmap;
    const createImageBitmapSpy = vi.fn().mockResolvedValue({ width: 8, height: 8, close: vi.fn() });
    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
    let importPromise!: Promise<boolean>;
    let presentationCallCount = 0;

    act(() => {
      result.current.layers.createBlankLayer({
        color: '#ffffff',
        opacity: 1,
        isBedrock: false,
        pos: { x: 16, y: 0, width: 8, height: 8 },
      });
      presentationCallCount = createImageBitmapSpy.mock.calls.length;
      const current = result.current.store.getCurrentState();
      result.current.store.previewLayers.current = {
        existing: {
          layer: { ...current.layers.existing!, name: 'Dirty preview' },
          toolArgs: { toolName: 'color', grayscale: 50, sepia: 0, saturation: 0 },
        },
      };
      importPromise = staleCreateLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Stale.png',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });

    await expect(importPromise).resolves.toBe(false);
    expect(result.current.store.layers).toHaveProperty(result.current.store.activeLayerId!);
    expect(Object.values(result.current.store.layers).map(({ name }) => name)).toEqual(['existing', 'Blank 1']);
    expect(result.current.store.history).toHaveLength(1);
    expect(createImageBitmapSpy).toHaveBeenCalledTimes(presentationCallCount);
  });

  it('refuses a callback from the outgoing document before React renders its replacement', async () => {
    const { result } = setup({ layers: { outgoing: makeLayer('outgoing', 0) } });
    const staleCreateLayerFromBitmap = result.current.layers.createLayerFromBitmap;
    const createImageBitmapSpy = vi.fn();
    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
    let importPromise!: Promise<boolean>;

    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'incoming-document',
          history: [],
          historyIndex: -1,
          updates: {
            layers: {},
            totalSize: size,
            documentFrame: frame,
            hasImage: true,
          },
        },
      });
      importPromise = staleCreateLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Outgoing.png',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });

    await expect(importPromise).resolves.toBe(false);
    expect(result.current.store.documentId).toBe('incoming-document');
    expect(result.current.store.layers).toEqual({});
    expect(result.current.store.history).toEqual([]);
    expect(createImageBitmapSpy).not.toHaveBeenCalled();
  });

  it.each([
    { incomingDocumentId: 'incoming-document', replacement: 'a different id' },
    { incomingDocumentId: 'uninitialized', replacement: 'the same id with a new revision' },
  ])('discards a raster that resolves after replacement using $replacement', async ({ incomingDocumentId }) => {
    const materialized = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const materialization = deferred<ImageBitmap>();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockImplementationOnce(() => materialization.promise)
    );
    const { result } = setup();
    const previousRevision = result.current.store.documentRevision;

    let importPromise!: Promise<boolean>;
    act(() => {
      importPromise = result.current.layers.createLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Stale.png',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: incomingDocumentId,
          history: [],
          historyIndex: -1,
          updates: {
            layers: {},
            totalSize: size,
            documentFrame: frame,
            hasImage: true,
          },
        },
      });
    });

    await act(async () => {
      materialization.resolve(materialized);
      await importPromise;
    });

    expect(result.current.store.documentId).toBe(incomingDocumentId);
    expect(result.current.store.documentRevision).toBe(previousRevision + 1);
    expect(result.current.store.layers).toEqual({});
    expect(result.current.store.history).toEqual([]);
    expect(materialized.close).toHaveBeenCalledOnce();
  });

  it('closes a materialized raster if the StoreProvider unmounts while it is pending', async () => {
    const materialized = { width: 12, height: 8, close: vi.fn() } as unknown as ImageBitmap;
    const materialization = deferred<ImageBitmap>();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockImplementationOnce(() => materialization.promise)
    );
    const { result, unmount } = setup();

    let importPromise!: Promise<boolean>;
    act(() => {
      importPromise = result.current.layers.createLayerFromBitmap({
        bitmap: new OffscreenCanvas(12, 8) as unknown as ImageBitmap,
        name: 'Pending.png',
        pos: { x: 0, y: 0, width: 12, height: 8 },
      });
    });
    unmount();

    await act(async () => {
      materialization.resolve(materialized);
      await expect(importPromise).resolves.toBe(false);
    });

    expect(materialized.close).toHaveBeenCalledOnce();
  });
});

describe('useLayers createLayerFromTool geometry', () => {
  it('serializes the Shape Tool source before the typed durable create remains ownership-gated', () => {
    const raster = new OffscreenCanvas(20, 10);
    const processor = vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [raster]);
    devicePixelRatio.value = 2;
    const { result } = setup();
    const openingSource: LayerSource = {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock: false,
      pos: frame,
    };
    const openingLayer = makeLayer('opening', 0, {
      bitmap: null,
      pos: frame,
      source: openingSource,
    });

    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'shape-history-producer',
          history: [
            {
              id: 'opening',
              actionName: NEW_LAYER_ACTION,
              layerId: openingLayer.id,
              layerSource: openingSource,
              disabled: true,
            },
          ],
          historyIndex: 0,
          updates: {
            layers: { [openingLayer.id]: openingLayer },
            activeLayerId: openingLayer.id,
            totalSize: size,
            documentFrame: frame,
          },
        },
      });
    });

    const inputArgs = shapeArgs({ rect: { x1: 5, y1: 6, x2: 25, y2: 16 } });
    const normalizedArgs = {
      toolName: 'shape',
      figure: 'rectangle',
      alpha: 1,
      color: '#000000',
      backgroundColor: null,
      lineWidth: 2,
      rect: { x1: 0, y1: 0, x2: 20, y2: 10 },
    } as ToolArgs;
    const pos = { x: 5, y: 6, width: 20, height: 10 };
    let created: Layer | null = null;
    act(() => {
      created = result.current.layers.createLayerFromTool({ args: inputArgs });
    });

    const layer = created as Layer | null;
    expect(layer).not.toBeNull();
    expect(layer!.pos).toEqual(pos);
    const { store } = result.current;
    const historyItem = store.history.at(-1);
    expect(historyItem).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: layer!.id });
    const serializedSource = historyItem?.layerSource;
    expect(serializedSource).toMatchObject({ kind: 'tool', args: normalizedArgs, pos, backingScale: 2 });
    expect(processor).toHaveBeenCalledWith({ size: pos, backingScale: 2 });
    expect(serializedSource).not.toBe(layer!.source);
    if (serializedSource?.kind !== 'tool' || layer!.source?.kind !== 'tool') {
      throw new Error('Expected the Shape Tool source in both the layer and its history item');
    }
    expect(serializedSource.args).toEqual(layer!.source.args);
    expect(serializedSource.args).not.toBe(inputArgs);
    expect(serializedSource.args).not.toBe(layer!.source.args);

    expect(store.durableStatus).toBe('current');
    const durableEntry = store.durableDocument?.history.find((entry) => entry.id === historyItem?.id);
    expect(durableEntry?.operation.kind).toBe('create-layer');
    if (durableEntry?.operation.kind !== 'create-layer') {
      throw new Error('Expected the serialized Shape Tool create to map to a durable create');
    }
    expect(durableEntry.operation.layer).toMatchObject({
      id: layer!.id,
      source: { kind: 'vector', toolName: 'shape', args: normalizedArgs, sourcePos: pos },
    });
    expect(durableEntry.operation.layer.source).not.toHaveProperty('backingScale');
    expect(store.durablePresentation.status).toBe('unpublished');
    expect(store.renderSelector.source).toBe('legacy');
    processor.mockRestore();
  });

  it('keeps an explicit document position and clears the full tool overlay backing store', () => {
    const raster = new OffscreenCanvas(20, 10);
    const processor = vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [raster]);
    const { result } = setup({
      layers: { existing: makeLayer('existing', 0) },
      activeLayerId: 'existing',
      documentFrame: { x: 30, y: 40, width: 200, height: 100 },
      totalSize: { width: 200, height: 100 },
    });

    // The global canvas stub mints a fresh context per getContext() call, so pin
    // one to the overlay to observe the clear the hook performs.
    const overlay = document.createElement('canvas');
    const overlayContext = createMockCanvasContext({ canvas: overlay });
    vi.spyOn(overlay, 'getContext').mockReturnValue(overlayContext as unknown as CanvasRenderingContext2D);
    act(() => {
      result.current.store.toolOverlayRef.current = overlay;
    });

    let created: Layer | null = null;
    act(() => {
      created = result.current.layers.createLayerFromTool({
        args: shapeArgs(),
        pos: { x: 5, y: 6, width: 20, height: 10 },
      });
    });

    expect(overlayContext.clearRect).toHaveBeenCalledWith(0, 0, overlay.width, overlay.height);

    const newLayer = created as Layer | null;
    expect(newLayer).not.toBeNull();
    expect(newLayer!.pos).toEqual({ x: 5, y: 6, width: 20, height: 10 });
    expect(newLayer!.tmpCanvas).toBe(raster);
    const store = result.current.store;
    expect(store.layers[newLayer!.id]).toBeDefined();
    expect(store.activeLayerId).toBe(newLayer!.id);
    expect(store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: newLayer!.id });
    expect(processor).toHaveBeenCalledWith({ size: { x: 5, y: 6, width: 20, height: 10 }, backingScale: 1 });
    processor.mockRestore();
  });

  it('derives a document position from a sorted rect and keeps the stored rect canvas relative', () => {
    const raster = new OffscreenCanvas(30, 40);
    const processor = vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [raster]);
    const { result } = setup({
      documentFrame: { x: 30, y: 40, width: 200, height: 100 },
      totalSize: { width: 200, height: 100 },
    });

    const rect = { x1: 30, y1: 50, x2: 60, y2: 90 };
    let created: Layer | null = null;
    act(() => {
      created = result.current.layers.createLayerFromTool({ args: shapeArgs({ rect }) });
    });

    const newLayer = created as Layer | null;
    // The position is the rect's top-left, expressed in document space.
    expect(newLayer!.pos).toEqual({ x: 60, y: 90, width: 30, height: 40 });
    // The recorded rect is reduced against the document-space position, so it
    // becomes layer-local and starts at the origin.
    expect((newLayer!.source as { args: { rect: unknown } }).args.rect).toEqual({
      x1: 0,
      y1: 0,
      x2: 30,
      y2: 40,
    });
    expect(processor).toHaveBeenCalledWith({ size: { x: 60, y: 90, width: 30, height: 40 }, backingScale: 1 });
    processor.mockRestore();
  });

  it('normalises an inverted rect instead of creating a layer with a negative extent', () => {
    // The producer sorts the tool rect before deriving the document position and
    // the layer-local replay rect (`useLayer.ts:349-360`).
    const raster = new OffscreenCanvas(30, 40);
    const processor = vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [raster]);
    const { result } = setup({ documentFrame: { x: 0, y: 0, width: 200, height: 100 } });

    let created: Layer | null = null;
    act(() => {
      created = result.current.layers.createLayerFromTool({
        args: shapeArgs({ rect: { x1: 60, y1: 90, x2: 30, y2: 50 } }),
      });
    });

    expect((created as Layer | null)!.pos).toEqual({ x: 30, y: 50, width: 30, height: 40 });
    processor.mockRestore();
  });

  it('throws a named error when neither a position nor a rect is supplied', () => {
    const { result } = setup();

    expect(() => {
      act(() => {
        result.current.layers.createLayerFromTool({ args: shapeArgs() });
      });
    }).toThrow('Missing rect in args');

    expect(result.current.store.history).toEqual([]);
    expect(Object.keys(result.current.store.layers)).toEqual([]);
  });

  it('throws a named error when the supplied rect is explicitly null', () => {
    const { result } = setup();

    expect(() => {
      act(() => {
        result.current.layers.createLayerFromTool({ args: shapeArgs({ rect: null }) });
      });
    }).toThrow('Missing rect in args');
  });
});

describe('useLayers tempUpdateLayer defensive affine guards', () => {
  it('contains a throw from the trapezoid-only classifier instead of writing a preview', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    affineControl.trapezoidCheckFailure = new Error('malformed trapezoid args');
    const { result } = setup({ layers: { edited: makeLayer('edited', 0) }, activeLayerId: 'edited' });

    act(() => {
      result.current.layers.tempUpdateLayer({
        id: 'edited',
        toolArgs: { toolName: 'transform', trapezoid: 40 } as ToolArgs,
      });
    });

    expect(result.current.store.previewLayers.current).toEqual({});
    expect(consoleError).toHaveBeenCalledWith(affineControl.trapezoidCheckFailure);
  });

  it('ignores a retained transform that yields no affine matrix instead of writing a preview', () => {
    affineControl.transformResult = null;
    const { result } = setup({ layers: { edited: makeLayer('edited', 0) }, activeLayerId: 'edited' });

    act(() => {
      result.current.layers.tempUpdateLayer({
        id: 'edited',
        toolArgs: { toolName: 'transform', trapezoid: 0, rotate: 30 } as ToolArgs,
      });
    });

    expect(result.current.store.previewLayers.current).toEqual({});
  });

  it('contains a throw from the imageProcessor call a trapezoid-only transform reaches', () => {
    // `transform` is `commit: 'affine-operation'`, so a trapezoid-only transform is
    // neither a `layer-operation` nor a `geometry` commit and falls past both early
    // returns to the `imageProcessor` call -- the one every live pointer move takes.
    // `|trapezoid| >= 100` is `src/tools/transform.ts:97`'s own refusal, reached with no
    // mocking of the processor at all.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup({ layers: { edited: makeLayer('edited', 0) }, activeLayerId: 'edited' });

    act(() => {
      result.current.layers.tempUpdateLayer({
        id: 'edited',
        toolArgs: {
          toolName: 'transform',
          trapezoid: 150,
          rotate: 0,
          mirrorH: false,
          mirrorV: false,
          skewX: 0,
          skewY: 0,
          resizeX: 100,
          resizeY: 100,
        } as ToolArgs,
      });
    });

    // The throw is contained, so no preview is written and it never reaches a React
    // event handler — the `imageProcessor` call is guarded, which is where every live
    // pointer move actually goes.
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('100') }));
  });
});

describe('useLayers updateLayerByTool transform retention', () => {
  it('uses the promoted layer cache from a callback retained by an older render', () => {
    const previousBitmap = { width: 40, height: 20 } as ImageBitmap;
    const promotionCanvas = new OffscreenCanvas(40, 20);
    const promotedBitmap = { width: 40, height: 20 } as ImageBitmap;
    const { result } = setup({
      layers: {
        edited: makeLayer('edited', 0, {
          bitmap: previousBitmap,
          tmpCanvas: promotionCanvas as unknown as Layer['tmpCanvas'],
        }),
      },
      activeLayerId: 'edited',
    });
    const staleTempUpdateLayer = result.current.layers.tempUpdateLayer;

    act(() => {
      result.current.dispatch({
        type: 'PROMOTE_LAYER_PRESENTATIONS',
        payload: {
          promotions: [{ layerId: 'edited', canvas: promotionCanvas, bitmap: promotedBitmap }],
        },
      });
    });

    act(() => {
      expect(
        staleTempUpdateLayer({
          id: 'edited',
          toolArgs: { toolName: 'reposition', move: { x: 4, y: 3 } } as ToolArgs,
        })
      ).toBe(true);
    });

    expect(result.current.store.previewLayers.current.edited?.layer.bitmap).toBe(promotedBitmap);
    expect(result.current.store.layers.edited?.bitmap).toBe(promotedBitmap);
  });

  it('clears an owned preview when a newer logical snapshot refuses the tool commit', async () => {
    const processor = vi
      .spyOn(toolProcessors.transform, 'imageProcessor')
      .mockReturnValue((() => [new OffscreenCanvas(40, 20)]) as unknown as (args: ToolArgs) => ToolResult);
    const { result } = setup({ layers: { edited: makeLayer('edited', 0) }, activeLayerId: 'edited' });
    const staleCommit = result.current.layers.updateLayerByTool;
    const args = { toolName: 'transform', trapezoid: 40 } as ToolArgs;

    act(() => {
      expect(result.current.layers.tempUpdateLayer({ id: 'edited', toolArgs: args })).toBe(true);
    });
    expect(result.current.store.previewLayers.current.edited).toBeDefined();
    act(() => {
      result.current.dispatch({ type: 'SET_ACTIVE_LAYER', payload: null });
    });

    let committed = true;
    await act(async () => {
      committed = await staleCommit({ id: 'edited', toolArgs: args });
    });

    expect(committed).toBe(false);
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(result.current.store.history).toEqual([]);
    processor.mockRestore();
  });

  it('accepts a tool commit after the store promotes the same layer presentation', async () => {
    const sourceCanvas = new OffscreenCanvas(40, 20);
    const promotedCanvas = new OffscreenCanvas(40, 20);
    const { result } = setup({
      layers: {
        edited: makeLayer('edited', 0, {
          bitmap: sourceCanvas as unknown as ImageBitmap,
          tmpCanvas: sourceCanvas as unknown as Layer['tmpCanvas'],
        }),
      },
      activeLayerId: 'edited',
    });

    act(() => {
      result.current.dispatch({
        type: 'PROMOTE_LAYER_PRESENTATIONS',
        payload: {
          promotions: [
            {
              layerId: 'edited',
              canvas: sourceCanvas,
              bitmap: promotedCanvas as unknown as ImageBitmap,
            },
          ],
        },
      });
    });
    expect(result.current.store.layers.edited?.bitmap).toBe(promotedCanvas);
    expect(result.current.store.layers.edited?.tmpCanvas).toBeNull();

    let committed = false;
    const args = {
      toolName: 'transform',
      trapezoid: 0,
      rotate: 30,
      mirrorH: false,
      mirrorV: false,
      skewX: 0,
      skewY: 0,
      resizeX: 100,
      resizeY: 100,
    } as ToolArgs;
    await act(async () => {
      committed = await result.current.layers.updateLayerByTool({
        id: 'edited',
        toolArgs: args,
      });
    });

    expect(committed).toBe(true);
    expect(result.current.store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'edited' });
    expect(result.current.store.layers.edited?.bitmap).toBe(promotedCanvas);
    expect(result.current.store.layers.edited?.operations).toHaveLength(1);
  });

  it('records a trapezoid-only raster preview as a raw tool entry because no affine matrix can be retained', async () => {
    const raster = new OffscreenCanvas(40, 20);
    const processor = vi
      .spyOn(toolProcessors.transform, 'imageProcessor')
      .mockReturnValue((() => [raster]) as unknown as (args: ToolArgs) => ToolResult);
    const { result } = setup({ layers: { edited: makeLayer('edited', 0) }, activeLayerId: 'edited' });

    const toolArgs = { toolName: 'transform', trapezoid: 40 } as ToolArgs;
    await act(async () => {
      await result.current.layers.updateLayerByTool({ id: 'edited', toolArgs });
    });

    const store = result.current.store;
    // A trapezoid cannot be expressed as an affine matrix, so the raw tool args
    // are the only replayable record of the edit.
    expect(store.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'edited', args: toolArgs });
    expect(store.previewLayers.current).toEqual({});
    expect(processor).toHaveBeenCalled();
    processor.mockRestore();
  });
});
