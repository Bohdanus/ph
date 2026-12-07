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
import { NEW_LAYER_ACTION } from '../../util/constants.ts';
import type { ToolProcessorDefinition } from '../../tools/toolProcessors.ts';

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

  it('returns null when there is more than one layer (stack > 1)', async () => {
    const result = setup({
      layers: {
        'bedrock-layer': makeLayer('bedrock-layer'),
        'layer-2': makeNonBedrockLayer('layer-2'),
      },
      activeLayerId: 'bedrock-layer',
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
    expect(mockDrawLayersToCanvas).toHaveBeenCalledTimes(1);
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
