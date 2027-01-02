import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { replayHistory } from '../history-replay.ts';
import { createHistoryItem } from '../history-utils.ts';
import type { Layer, LayersRecord, LayerOperation } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { NEW_LAYER_ACTION } from '../../util/constants.ts';
import type { ToolProcessorDefinition } from '../../tools/toolProcessors.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';

const mockStoreAdoptLayerBitmaps = vi.hoisted(() => vi.fn());
const mockDrawLayersToCanvas = vi.hoisted(() => vi.fn());

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: mockDrawLayersToCanvas };
});

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      return [{ ...store, adoptLayerBitmaps: mockStoreAdoptLayerBitmaps }, dispatch];
    },
  };
});

function makeLayer(id: string, overrides: Partial<Omit<Layer, 'source'>> = {}): Layer {
  return {
    id,
    name: 'Background',
    isBedrock: true,
    bitmap: new OffscreenCanvas(800, 600),
    tmpCanvas: null,
    pos: { x: 0, y: 0, width: 800, height: 600 },
    source: {
      kind: 'image',
      bitmap: new OffscreenCanvas(800, 600),
      name: 'Background',
      isBedrock: true,
      size: { width: 800, height: 600 },
    },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

function makeNonBedrockLayer(id: string, overrides: Partial<Omit<Layer, 'source'>> = {}): Layer {
  return {
    id,
    name: 'Layer 1',
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    pos: { x: 0, y: 0, width: 100, height: 100 },
    source: {
      kind: 'tool',
      args: { toolName: 'draw', alpha: 1, color: '#000000', penType: 'pen', lineWidth: 1 },
      pos: { x: 0, y: 0, width: 100, height: 100 },
    },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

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
  const { result } = renderHook(useLayerHarness, { wrapper: StoreProvider });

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

  return result;
}

describe('useLayers convertBedrockLayer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDrawLayersToCanvas.mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('returns null when no active layer and no id provided', async () => {
    const result = setup({ layers: {}, activeLayerId: null });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());
    expect(converted).toBeNull();
  });

  it('returns null when active layer is not a bedrock layer', async () => {
    const result = setup({
      layers: { 'regular-layer': makeNonBedrockLayer('regular-layer') },
      activeLayerId: 'regular-layer',
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());
    expect(converted).toBeNull();
  });

  it('returns null when bedrock layer has no bitmap or tmpCanvas', async () => {
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer', { bitmap: null, tmpCanvas: null }) },
      activeLayerId: 'bedrock-layer',
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());
    expect(converted).toBeNull();
  });

  it('copies no pixels while a file is being opened', async () => {
    const result = setup({ layers: { 'bedrock-layer': makeLayer('bedrock-layer') }, activeLayerId: 'bedrock-layer' });
    const copy = vi.fn();
    vi.stubGlobal('createImageBitmap', copy);
    const held = Symbol('held');
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'held.png')).toBe(true);

    try {
      const converted = await act(async () => result.current.layers.convertBedrockLayer());

      expect(converted).toBeNull();
      expect(copy).not.toHaveBeenCalled();
      expect(mockDrawLayersToCanvas).not.toHaveBeenCalled();
    } finally {
      openPhysicalScope().release(held);
    }
  });

  it('publishes nothing when a file starts opening while its pixels are being copied', async () => {
    const result = setup({ layers: { 'bedrock-layer': makeLayer('bedrock-layer') }, activeLayerId: 'bedrock-layer' });
    const copy = { ...size, close: vi.fn() } as unknown as ImageBitmap;
    let finishCopy!: (bitmap: ImageBitmap) => void;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(
        () =>
          new Promise<ImageBitmap>((resolve) => {
            finishCopy = resolve;
          })
      )
    );
    let conversion!: Promise<Layer | null>;
    act(() => {
      conversion = result.current.layers.convertBedrockLayer();
    });
    const held = Symbol('held');
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'held.png')).toBe(true);

    try {
      await act(async () => {
        finishCopy(copy);
        await expect(conversion).resolves.toBeNull();
      });

      expect(mockStoreAdoptLayerBitmaps).not.toHaveBeenCalled();
      expect(copy.close).toHaveBeenCalledTimes(1);
      expect(result.current.store.layers['bedrock-layer']?.isBedrock).toBe(true);
    } finally {
      openPhysicalScope().release(held);
    }
  });

  it('uses the temporary canvas when the bedrock bitmap is absent', async () => {
    const result = setup({
      layers: {
        'bedrock-layer': makeLayer('bedrock-layer', {
          bitmap: null,
          tmpCanvas: new OffscreenCanvas(800, 600),
        }),
      },
      activeLayerId: 'bedrock-layer',
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());

    expect(converted).not.toBeNull();
    expect(converted!.source?.kind).toBe('image');
  });

  it('converts bedrock layer to image layer on success', async () => {
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer') },
      activeLayerId: 'bedrock-layer',
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());

    expect(converted).not.toBeNull();
    expect(converted!.isBedrock).toBe(false);
    expect(converted!.name).toBe('Background 1');
    expect(converted!.source?.kind).toBe('image');
    expect(converted!.source).toBeDefined();

    expect(mockStoreAdoptLayerBitmaps).toHaveBeenCalledTimes(1);
    // The redraw belongs to whoever watches the layer records, which this harness does not mount.
    expect(mockDrawLayersToCanvas).not.toHaveBeenCalled();
  });

  it('lets a same-id replacement convert while the outgoing Background raster is pending', async () => {
    const result = setup();
    const documentId = 'same-id-background-replacement';
    const oldSource = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Old Background',
      isBedrock: true,
      size,
    } as const;
    const oldBackground = createLayerSource({ layerId: 'background', layers: {}, source: oldSource });
    const replaceWithBackground = (source: typeof oldSource, layer: Layer) =>
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          history: [createHistoryItem({ layerId: layer.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
          updates: { layers: { [layer.id]: layer }, activeLayerId: layer.id },
        },
      });

    act(() => replaceWithBackground(oldSource, oldBackground));
    const previousRevision = result.current.store.documentRevision;
    let resolveOld!: (bitmap: ImageBitmap) => void;
    let resolveCurrent!: (bitmap: ImageBitmap) => void;
    const oldMaterialization = new Promise<ImageBitmap>((resolve) => {
      resolveOld = resolve;
    });
    const currentMaterialization = new Promise<ImageBitmap>((resolve) => {
      resolveCurrent = resolve;
    });
    const oldBitmap = { ...size, close: vi.fn() } as ImageBitmap;
    const currentBitmap = { ...size, close: vi.fn() } as ImageBitmap;
    const createImageBitmap = vi
      .fn()
      .mockImplementationOnce(() => oldMaterialization)
      .mockImplementationOnce(() => currentMaterialization);
    vi.stubGlobal('createImageBitmap', createImageBitmap);

    let outgoingConversion!: Promise<Layer | null>;
    act(() => {
      outgoingConversion = result.current.layers.convertBedrockLayer(oldBackground.id);
    });
    expect(createImageBitmap).toHaveBeenCalledTimes(1);

    const currentSource = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Old Background',
      isBedrock: true,
      size,
    } as const;
    const currentBackground = createLayerSource({ layerId: oldBackground.id, layers: {}, source: currentSource });
    act(() => replaceWithBackground(currentSource, currentBackground));
    expect(result.current.store.documentRevision).toBe(previousRevision + 1);

    let currentConversion!: Promise<Layer | null>;
    act(() => {
      currentConversion = result.current.layers.convertBedrockLayer(currentBackground.id);
    });
    expect(createImageBitmap).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveCurrent(currentBitmap);
      await expect(currentConversion).resolves.toMatchObject({ id: currentBackground.id, isBedrock: false });
    });
    const acceptedHistory = result.current.store.history;

    await act(async () => {
      resolveOld(oldBitmap);
      await expect(outgoingConversion).resolves.toBeNull();
    });

    expect(result.current.store.history).toBe(acceptedHistory);
    expect(result.current.store.layers[currentBackground.id]?.isBedrock).toBe(false);
    expect(result.current.store.layers[currentBackground.id]?.source).toMatchObject({ bitmap: currentBitmap });
    expect(mockStoreAdoptLayerBitmaps).toHaveBeenCalledTimes(1);
    expect(mockStoreAdoptLayerBitmaps).toHaveBeenCalledWith([currentBitmap]);
    expect(oldBitmap.close).toHaveBeenCalledOnce();
    expect(currentBitmap.close).not.toHaveBeenCalled();
  });

  it('preserves a layer appended while the backing raster is materializing', async () => {
    const result = setup();
    const source = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Background',
      isBedrock: true,
      size,
    } as const;
    const background = createLayerSource({ layerId: 'background', layers: {}, source });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'background-conversion-concurrent-append',
          history: [createHistoryItem({ layerId: background.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
          updates: { layers: { [background.id]: background }, activeLayerId: background.id },
        },
      });
    });

    const close = vi.fn();
    const materialized = { ...size, close } as ImageBitmap;
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const deferredBitmap = new Promise<ImageBitmap>((resolve) => {
      resolveBitmap = resolve;
    });
    const createImageBitmap = vi.fn(globalThis.createImageBitmap).mockImplementationOnce(() => deferredBitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmap);

    let conversion!: Promise<Layer | null>;
    act(() => {
      conversion = result.current.layers.convertBedrockLayer(background.id);
    });
    expect(createImageBitmap).toHaveBeenCalledExactlyOnceWith(source.bitmap);

    const blankSource = {
      kind: 'blank',
      color: '#ffffff',
      opacity: 0,
      pos: { x: 16, y: 0, width: 8, height: 8 },
    } as const;
    const appendedLayer = createLayerSource({
      layers: result.current.store.layers,
      source: blankSource,
    });
    act(() => {
      result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            layers: { ...result.current.store.layers, [appendedLayer.id]: appendedLayer },
            activeLayerId: appendedLayer.id,
          },
          historyItem: createHistoryItem({
            layerId: appendedLayer.id,
            actionName: NEW_LAYER_ACTION,
            layerSource: blankSource,
          }),
        },
      });
    });
    const appendedId = appendedLayer.id;
    expect(appendedId).not.toBe(background.id);
    expect(result.current.store.layers[appendedId]).toBeDefined();
    const historyAfterAppend = result.current.store.history;

    await act(async () => {
      resolveBitmap(materialized);
      await conversion;
    });

    const { layers, history, historyIndex, totalSize, documentFrame } = result.current.store;
    const replayed = replayHistory(
      history,
      historyIndex,
      totalSize,
      { createLayer: createLayerSource, applyRasterTool: (layer) => layer },
      documentFrame
    );
    expect(Object.keys(layers).sort()).toEqual(Object.keys(replayed.layers).sort());
    expect(layers[appendedId]).toBeDefined();
    expect(layers[background.id]?.isBedrock).toBe(true);
    expect(history).toEqual(historyAfterAppend);
    await expect(conversion).resolves.toBeNull();
    expect(mockStoreAdoptLayerBitmaps).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('refuses a pending Merge after a layer append and releases its raster', async () => {
    const result = setup();
    const source = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Background',
      isBedrock: true,
      size,
    } as const;
    const background = createLayerSource({ layerId: 'merge-race-background', layers: {}, source });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'merge-concurrent-append',
          history: [createHistoryItem({ layerId: background.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
          updates: { layers: { [background.id]: background }, activeLayerId: background.id },
        },
      });
    });

    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const mergedBitmap = { ...size, close: vi.fn() } as ImageBitmap;
    const deferredBitmap = new Promise<ImageBitmap>((resolve) => {
      resolveBitmap = resolve;
    });
    const layerPresentationBitmap = { ...size, close: vi.fn() } as ImageBitmap;
    const createImageBitmap = vi
      .fn(() => Promise.resolve(layerPresentationBitmap))
      .mockImplementationOnce(() => deferredBitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmap);

    let merge!: Promise<Layer | null>;
    act(() => {
      merge = result.current.layers.mergeAllLayers();
    });
    expect(createImageBitmap).toHaveBeenCalledExactlyOnceWith(result.current.store.canvasRef.current);

    act(() => {
      result.current.layers.createBlankLayer({
        color: '#ffffff',
        opacity: 0,
        pos: { x: 16, y: 0, width: 8, height: 8 },
      });
    });
    expect(createImageBitmap).toHaveBeenCalledTimes(2);
    expect(createImageBitmap.mock.results[0]?.value).toBe(deferredBitmap);
    await expect(createImageBitmap.mock.results[1]?.value).resolves.toBe(layerPresentationBitmap);
    const appendedId = result.current.store.activeLayerId!;
    const historyAfterAppend = result.current.store.history;

    await act(async () => {
      resolveBitmap(mergedBitmap);
      await merge;
    });

    await expect(merge).resolves.toBeNull();
    expect(Object.keys(result.current.store.layers).sort()).toEqual([background.id, appendedId].sort());
    expect(result.current.store.history).toEqual(historyAfterAppend);
    expect(mergedBitmap.close).toHaveBeenCalledOnce();
    expect(mockStoreAdoptLayerBitmaps).not.toHaveBeenCalled();
  });

  it('refuses a retained Merge after a same-turn append before canvas capture', async () => {
    const result = setup();
    const source = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Background',
      isBedrock: true,
      size,
    } as const;
    const background = createLayerSource({ layerId: 'merge-same-turn-background', layers: {}, source });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'merge-same-turn-append',
          history: [createHistoryItem({ layerId: background.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
          updates: { layers: { [background.id]: background }, activeLayerId: background.id },
        },
      });
    });

    const mergeFromThisRender = result.current.layers.mergeAllLayers;
    const appendedSource = {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      pos: { x: 16, y: 0, width: 8, height: 8 },
    } as const;
    const appendedLayer = createLayerSource({
      layers: result.current.store.layers,
      source: appendedSource,
    });
    const createImageBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createImageBitmap);

    let merge!: Promise<Layer | null>;
    act(() => {
      result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {
            layers: { ...result.current.store.layers, [appendedLayer.id]: appendedLayer },
            activeLayerId: appendedLayer.id,
          },
          historyItem: createHistoryItem({
            layerId: appendedLayer.id,
            actionName: NEW_LAYER_ACTION,
            layerSource: appendedSource,
          }),
        },
      });
      merge = mergeFromThisRender();
    });
    await act(async () => {
      await merge;
    });

    expect(await merge).toBeNull();
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(result.current.store.layers[appendedLayer.id]).toBeDefined();
    expect(result.current.store.history.at(-1)?.layerId).toBe(appendedLayer.id);
  });

  it('refuses a pending Merge after document replacement and releases its raster', async () => {
    const result = setup();
    const source = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Background',
      isBedrock: true,
      size,
    } as const;
    const background = createLayerSource({ layerId: 'merge-replaced-background', layers: {}, source });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'merge-before-replacement',
          history: [createHistoryItem({ layerId: background.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
          updates: { layers: { [background.id]: background }, activeLayerId: background.id },
        },
      });
    });

    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const mergedBitmap = { ...size, close: vi.fn() } as ImageBitmap;
    const deferredBitmap = new Promise<ImageBitmap>((resolve) => {
      resolveBitmap = resolve;
    });
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => deferredBitmap)
    );

    let merge!: Promise<Layer | null>;
    act(() => {
      merge = result.current.layers.mergeAllLayers();
    });

    const replacementSource = {
      kind: 'image',
      bitmap: new OffscreenCanvas(size.width, size.height),
      name: 'Replacement',
      isBedrock: true,
      size,
    } as const;
    const replacement = createLayerSource({ layerId: 'replacement-background', layers: {}, source: replacementSource });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'merge-after-replacement',
          history: [
            createHistoryItem({
              layerId: replacement.id,
              actionName: NEW_LAYER_ACTION,
              layerSource: replacementSource,
            }),
          ],
          updates: { layers: { [replacement.id]: replacement }, activeLayerId: replacement.id },
        },
      });
    });

    await act(async () => {
      resolveBitmap(mergedBitmap);
      await merge;
    });

    await expect(merge).resolves.toBeNull();
    expect(Object.keys(result.current.store.layers)).toEqual([replacement.id]);
    expect(result.current.store.documentId).toBe('merge-after-replacement');
    expect(mergedBitmap.close).toHaveBeenCalledOnce();
    expect(mockStoreAdoptLayerBitmaps).not.toHaveBeenCalled();
  });

  it('converts the latest raster-tool pixels while their presentation promotion is pending', async () => {
    const result = setup();
    const editedCanvas = new OffscreenCanvas(size.width, size.height);
    const redEyeProcessor: ToolProcessorDefinition = {
      commit: 'raster',
      replay: { kind: 'raster-processor', deterministic: true, version: 1, requiresRaster: true },
      imageProcessor: () => () => [editedCanvas],
    };
    const processorModule = await import('../../tools/toolProcessors.ts');
    const findProcessor = vi.spyOn(processorModule, 'findToolProcessor').mockReturnValue(redEyeProcessor);
    const sourceBitmap = new OffscreenCanvas(size.width, size.height);
    const source = {
      kind: 'image',
      bitmap: sourceBitmap,
      name: 'Background',
      isBedrock: true,
      size,
    } as const;
    const background = createLayerSource({ layerId: 'background', layers: {}, source });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'background-conversion-raster-edit',
          history: [createHistoryItem({ layerId: background.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
          updates: { layers: { [background.id]: background }, activeLayerId: background.id },
        },
      });
    });

    try {
      act(() => {
        expect(
          result.current.layers.tempUpdateLayer({
            id: background.id,
            toolArgs: {
              toolName: 'red-eye',
              point: { x: 2, y: 2 },
              pupilSize: 50,
              darkenAmount: 100,
            },
          })
        ).toBe(true);
      });
      const currentPreview = result.current.store.previewLayers.current[background.id]?.layer.tmpCanvas;
      expect(currentPreview).toBe(editedCanvas);
      expect(currentPreview).not.toBe(sourceBitmap);

      let resolvePromotion!: (bitmap: ImageBitmap) => void;
      const promotion = new Promise<ImageBitmap>((resolve) => {
        resolvePromotion = resolve;
      });
      const presentationBitmap = { ...size, close: vi.fn() } as ImageBitmap;
      const convertedBitmap = { ...size, close: vi.fn() } as ImageBitmap;
      const createImageBitmap = vi
        .fn(globalThis.createImageBitmap)
        .mockImplementationOnce(() => promotion)
        .mockResolvedValueOnce(convertedBitmap);
      vi.stubGlobal('createImageBitmap', createImageBitmap);

      const conversion = result.current.layers.convertBedrockLayer(background.id);
      expect(createImageBitmap).toHaveBeenNthCalledWith(1, editedCanvas);
      expect(createImageBitmap).toHaveBeenNthCalledWith(2, editedCanvas);
      await act(async () => {
        await conversion;
      });

      const converted = result.current.store.layers[background.id];
      expect(converted?.isBedrock).toBe(false);
      expect(converted?.source?.kind).toBe('image');
      expect(converted?.source?.kind === 'image' ? converted.source.bitmap : null).toBe(convertedBitmap);

      resolvePromotion(presentationBitmap);
      await act(async () => {
        await promotion;
      });
      expect(presentationBitmap.close).toHaveBeenCalledOnce();
    } finally {
      findProcessor.mockRestore();
    }
  });

  it('refuses Background conversion while Blur could expose pixels outside the current frame', async () => {
    const fullSize = { width: 800, height: 600 };
    const croppedSize = { width: 120, height: 90 };
    const croppedFrame = { x: 240, y: 160, ...croppedSize };
    const sourceBitmap = new OffscreenCanvas(fullSize.width, fullSize.height);
    const source = {
      kind: 'image',
      bitmap: sourceBitmap,
      name: 'Background',
      isBedrock: true,
      size: fullSize,
    } as const;
    const background = createLayerSource({ layerId: 'cropped-background', layers: {}, source });
    const blurOperation: LayerOperation = {
      id: 'retained-blur',
      kind: 'filter',
      args: { toolName: 'blur', radius: 8 },
      enabled: true,
    };
    const croppedBackground = { ...background, operations: [blurOperation] };
    const result = setup({
      layers: { [background.id]: croppedBackground },
      activeLayerId: background.id,
      totalSize: croppedSize,
      documentFrame: croppedFrame,
    });
    const historyEntry = createHistoryItem({
      layerId: background.id,
      actionName: NEW_LAYER_ACTION,
      layerSource: source,
    });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'filtered-background-cropped-frame',
          history: [historyEntry],
          updates: {
            layers: { [background.id]: croppedBackground },
            activeLayerId: background.id,
            totalSize: croppedSize,
            documentFrame: croppedFrame,
            hasImage: true,
          },
        },
      });
    });

    const createImageBitmap = vi.fn(globalThis.createImageBitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    const historyBefore = result.current.store.history;
    const converted = await act(async () => result.current.layers.convertBedrockLayer(background.id));

    expect(converted).toBeNull();
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(result.current.store.layers[background.id]).toEqual(croppedBackground);
    expect(result.current.store.history).toEqual(historyBefore);
  });

  it('uses the provided id when no active layer is selected', async () => {
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer') },
      activeLayerId: null,
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer('bedrock-layer'));

    expect(converted).not.toBeNull();
    expect(converted!.id).toBe('bedrock-layer');
  });

  it('preserves bedrock layer name and position in converted layer', async () => {
    const customPos = { x: 100, y: 50, width: 400, height: 300 };
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer', { name: 'Custom Background', pos: customPos }) },
      activeLayerId: 'bedrock-layer',
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());

    expect(converted!.name).toBe('Custom Background 1');
    expect(converted!.pos).toEqual(customPos);
  });

  it('sets isBedrock to false on the converted layer source', async () => {
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer') },
      activeLayerId: 'bedrock-layer',
    });

    const converted = await act(async () => result.current.layers.convertBedrockLayer());

    expect(converted!.source?.kind).toBe('image');
    expect(converted!.source).toMatchObject({ isBedrock: false });
  });

  it('registers the new layer bitmap with adoptLayerBitmaps', async () => {
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer') },
      activeLayerId: 'bedrock-layer',
    });

    await act(async () => result.current.layers.convertBedrockLayer());

    expect(mockStoreAdoptLayerBitmaps).toHaveBeenCalledTimes(1);
  });

  it('dispatches history entry with new layer action', async () => {
    const result = setup({
      layers: { 'bedrock-layer': makeLayer('bedrock-layer') },
      activeLayerId: 'bedrock-layer',
    });

    await act(async () => result.current.layers.convertBedrockLayer());

    const historyEntry = result.current.store.history.find((h) => h.actionName === 'new layer');
    expect(historyEntry).toBeDefined();
    expect(historyEntry!.layerSource?.kind).toBe('image');
    expect(historyEntry!.layerId).toBeDefined();
  });
});

type Harness = ReturnType<typeof setup>;

/** Bottom-first ids, the order the panel and the compositor read. */
function stack(layers: Readonly<Record<string, { order: number }>>): string[] {
  return Object.entries(layers)
    .sort(([, left], [, right]) => left.order - right.order)
    .map(([id]) => id);
}

/** A document opened and grown through the real commands, so every layer has a history entry to replay. */
async function openStack(upperLayers = 2) {
  const result = setup();
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: new OffscreenCanvas(size.width, size.height), name: 'Background', isBedrock: true, size },
      true
    );
  });
  for (let index = 0; index < upperLayers; index += 1) addBlank(result);
  const background = stack(result.current.store.layers)[0]!;
  act(() => result.current.layers.setActiveLayer(background));
  return { result, background };
}

function addBlank(result: Harness, insertAfterLayerId?: string) {
  const before = new Set(Object.keys(result.current.store.layers));
  act(() => {
    result.current.layers.createBlankLayer(
      { color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false },
      false,
      insertAfterLayerId
    );
  });
  return Object.keys(result.current.store.layers).find((id) => !before.has(id))!;
}

async function convert(result: Harness, id: string) {
  return act(async () => result.current.layers.convertBedrockLayer(id));
}

function replayFromScratch(result: Harness) {
  const { history, historyIndex, totalSize, documentFrame } = result.current.store;
  return replayHistory(
    history,
    historyIndex,
    totalSize,
    { createLayer: createLayerSource, applyRasterTool: (layer) => layer },
    documentFrame
  );
}

function durableReplay(result: Harness) {
  const { history, historyIndex, documentId, totalSize, documentFrame } = result.current.store;
  const converted = legacyHistoryToDurable(history.slice(0, historyIndex + 1), {
    documentId,
    initialSize: totalSize,
    initialFrame: documentFrame,
  });
  expect(converted.diagnostics).toEqual([]);
  const replayed = replayDurableDocument(converted.document);
  return Object.fromEntries(Object.entries(replayed.layers).map(([id, layer]) => [id, layer.snapshot]));
}

describe('Layer from Background keeps the stacking position', () => {
  beforeEach(() => {
    mockDrawLayersToCanvas.mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('converts under two layers as one history entry, leaving the upper layers untouched', async () => {
    const { result, background } = await openStack(2);
    const before = result.current.store.layers;
    const orderBefore = stack(before);
    const entriesBefore = result.current.store.history.length;

    await expect(convert(result, background)).resolves.not.toBeNull();

    const { layers, history, activeLayerId } = result.current.store;
    expect(stack(layers)).toEqual(orderBefore);
    expect(Object.keys(layers)).toEqual(Object.keys(before));
    expect(layers[background]).toMatchObject({ isBedrock: false, locked: false, visible: true });
    expect(layers[background]!.order).toBe(before[background]!.order);
    expect(layers[background]!.pos).toEqual(before[background]!.pos);
    for (const id of orderBefore.slice(1)) expect(layers[id]!.order).toBe(before[id]!.order);
    expect(activeLayerId).toBe(background);
    expect(history).toHaveLength(entriesBefore + 1);
    expect(history.at(-1)).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: background });
  });

  it('keeps the order through undo, redo, replay from scratch and the durable replay', async () => {
    const { result, background } = await openStack(2);
    const orderBefore = stack(result.current.store.layers);
    await convert(result, background);

    await act(async () => result.current.history.undo());
    expect(stack(result.current.store.layers)).toEqual(orderBefore);
    expect(result.current.store.layers[background]!.isBedrock).toBe(true);

    await act(async () => result.current.history.redo());
    expect(stack(result.current.store.layers)).toEqual(orderBefore);
    expect(result.current.store.layers[background]!.isBedrock).toBe(false);

    const replayed = replayFromScratch(result).layers;
    expect(stack(replayed)).toEqual(orderBefore);
    expect(replayed[background]!.isBedrock).toBe(false);

    const durable = durableReplay(result);
    expect(stack(durable)).toEqual(orderBefore);
    expect(durable[background]!.isBedrock).toBe(false);
  });

  it('keeps the position under a layer inserted between it and the top, and under later layers', async () => {
    const { result, background } = await openStack(1);
    const between = addBlank(result, background);
    const orderBefore = stack(result.current.store.layers);
    expect(orderBefore[1]).toBe(between);

    await convert(result, background);
    expect(stack(result.current.store.layers)).toEqual(orderBefore);
    const top = addBlank(result);
    const expected = [...orderBefore, top];
    expect(stack(result.current.store.layers)).toEqual(expected);
    expect(stack(replayFromScratch(result).layers)).toEqual(expected);
    expect(stack(durableReplay(result))).toEqual(expected);

    // It is an ordinary layer now: another may be moved below it.
    act(() => result.current.layers.setActiveLayer(between));
    act(() => result.current.layers.arrangeLayer('send-to-back'));
    const moved = [between, ...expected.filter((id) => id !== between)];
    expect(stack(result.current.store.layers)).toEqual(moved);
    expect(stack(replayFromScratch(result).layers)).toEqual(moved);
    expect(stack(durableReplay(result))).toEqual(moved);
  });

  it('still refuses a hidden Background under other layers', async () => {
    const { result, background } = await openStack(1);
    act(() => result.current.layers.toggleVisibility(background));
    const { history } = result.current.store;

    await expect(convert(result, background)).resolves.toBeNull();
    expect(result.current.store.layers[background]).toMatchObject({ isBedrock: true, visible: false });
    expect(result.current.store.history).toBe(history);
  });

  it('still refuses an ordinary layer above the Background', async () => {
    const { result } = await openStack(1);
    const { history } = result.current.store;
    const top = stack(result.current.store.layers)[1]!;

    await expect(convert(result, top)).resolves.toBeNull();
    expect(result.current.store.history).toBe(history);
  });

  it('refuses when a layer is added while the raster materialises', async () => {
    const { result, background } = await openStack(1);
    let release!: (bitmap: ImageBitmap) => void;
    const pending = new Promise<ImageBitmap>((resolve) => {
      release = resolve;
    });
    const converted = { ...size, close: vi.fn() } as ImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve({ ...size, close: vi.fn() } as ImageBitmap)).mockImplementationOnce(() => pending)
    );

    let request!: Promise<Layer | null>;
    act(() => {
      request = result.current.layers.convertBedrockLayer(background);
    });
    const added = addBlank(result);
    expect(added).toBeDefined();
    await act(async () => {
      release(converted);
      await request;
    });

    await expect(request).resolves.toBeNull();
    expect(result.current.store.layers[background]!.isBedrock).toBe(true);
    expect(result.current.store.history.filter((entry) => entry.layerId === background)).toHaveLength(1);
    expect(converted.close).toHaveBeenCalledOnce();
  });
});

describe('useLayers convertBedrockLayer with an edit of the pixels', () => {
  beforeEach(() => vi.clearAllMocks());

  const edited = () => new OffscreenCanvas(size.width, size.height);

  it('records one state holding the edited raster and the tool that made it', async () => {
    const { result, background } = await openStack(0);
    const before = result.current.store.history.length;

    await act(async () => {
      await result.current.layers.convertBedrockLayer(background, () => ({
        canvas: edited(),
        args: { toolName: 'magic-eraser', tolerance: 0, contiguous: true, alpha: 1 } as never,
      }));
    });

    const { history, layers } = result.current.store;
    expect(history).toHaveLength(before + 1);
    expect(history.at(-1)).toMatchObject({ actionName: NEW_LAYER_ACTION, args: { toolName: 'magic-eraser' } });
    expect(layers[background]!.isBedrock).toBe(false);
  });

  it('paints no frame from the render that still holds the Background', async () => {
    const { result, background } = await openStack(0);
    mockDrawLayersToCanvas.mockReturnValue(true);
    mockDrawLayersToCanvas.mockClear();

    await act(async () => {
      await result.current.layers.convertBedrockLayer(background, () => ({
        canvas: edited(),
        args: { toolName: 'magic-eraser', tolerance: 0, contiguous: true, alpha: 1 } as never,
      }));
    });

    // Publication releases the Background's raster, so a draw of that record would skip the layer and log an error.
    const drawn = mockDrawLayersToCanvas.mock.calls.map(([, layers]) => layers as Layer[]);
    expect(drawn.filter((layers) => layers.some((layer) => layer.isBedrock))).toEqual([]);
  });

  it.each([
    ['abandons the conversion', () => null],
    [
      'throws',
      () => {
        throw new Error('no memory');
      },
    ],
  ])('leaves the Background and the history alone when the edit %s', async (_name, edit) => {
    const { result, background } = await openStack(0);
    const { history, layers } = result.current.store;

    await act(async () => {
      await result.current.layers.convertBedrockLayer(background, edit).catch(() => null);
    });

    expect(result.current.store.history).toBe(history);
    expect(result.current.store.layers).toBe(layers);
    expect(layers[background]!.isBedrock).toBe(true);
  });
});
