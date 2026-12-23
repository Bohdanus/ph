import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

const planHistoryAppend = vi.hoisted(() => vi.fn());
vi.mock('../history-append.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../history-append.ts')>()),
  planHistoryAppend,
}));
let realPlan: typeof import('../history-append.ts').planHistoryAppend;

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);
const original = [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255];
const inverted = [245, 235, 225, 255, 215, 205, 195, 255, 185, 175, 165, 255, 155, 145, 135, 255];
const other = [7, 8, 9, 255, 7, 8, 9, 255, 7, 8, 9, 255, 7, 8, 9, 255];

function raster(id: string, order: number, x: number, bytes: number[]): Layer {
  const pos = { x, y: 0, width: 2, height: 2 };
  const bitmap = {
    width: 2,
    height: 2,
    pixels: new Uint8ClampedArray(bytes),
    close() {},
  } as unknown as ImageBitmap;
  return {
    id,
    name: id,
    order,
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
    source: { kind: 'image', bitmap, name: id + '.png', isBedrock: false, pos },
  };
}

function pixels(source: unknown) {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected a pixel-bearing raster');
  return Array.from(image.data);
}
function layerPixels(layer: Layer | undefined) {
  if (!layer) throw new Error('Missing layer');
  return pixels(layer.tmpCanvas ?? layer.bitmap);
}
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

beforeAll(async () => {
  ({ planHistoryAppend: realPlan } =
    await vi.importActual<typeof import('../history-append.ts')>('../history-append.ts'));
});
beforeEach(() => {
  stubPixelOffscreenCanvas();
  // The default test polyfill carries dimensions only; promotion must retain pixels.
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const image = readPixelSource(source);
    if (!image) throw new Error('Cannot copy a non-pixel source');
    return { width: image.width, height: image.height, pixels: image.data, close() {} };
  });
  installPixelCanvasElement();
  planHistoryAppend.mockReset().mockImplementation(realPlan);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('raster commit when durable append planning throws', () => {
  it.each([false, true])('preserves pixels, navigation and durable projection (failure=%s)', async (failure) => {
    const documentId = 'pe1222-plan-failure-' + String(failure);
    const layers = { target: raster('target', 0, 0, original), other: raster('other', 1, 2, other) };
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
        result.current.store.toolOverlayRef.current = document.createElement('canvas');
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId,
            history: [
              {
                id: 'baseline',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId: 'target',
                documentSource: { layers, size, frame },
              },
            ],
            historyIndex: 0,
            updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'target', hasImage: true },
          },
        });
      });
      const initialBranch = result.current.store.branchRevision;
      const thrown = new Error('injected raster append planning failure');
      if (failure) {
        planHistoryAppend.mockImplementationOnce(() => {
          throw thrown;
        });
      }
      let accepted = false;
      await act(async () => {
        accepted = await result.current.layers.updateLayerByTool({ id: 'target', toolArgs: { toolName: 'invert' } });
      });
      const store = result.current.store;
      expect(accepted).toBe(true);
      expect(planHistoryAppend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          item: expect.objectContaining({ actionName: TOOL_ACTION, layerId: 'target', args: { toolName: 'invert' } }),
        })
      );
      expect(store.history).toHaveLength(2);
      expect(store.history[1]).toMatchObject({
        actionName: TOOL_ACTION,
        layerId: 'target',
        args: { toolName: 'invert' },
      });
      expect(store.historyIndex).toBe(1);
      expect(store.branchRevision).toBe(initialBranch + 1);
      expect(store.hasUnsavedChanges).toBe(true);
      expect(store.previewLayers.current.target).toBeUndefined();
      expect(layerPixels(store.layers.target)).toEqual(inverted);
      expect(layerPixels(store.layers.other)).toEqual(other);
      if (failure) {
        expect(error).toHaveBeenCalledExactlyOnceWith('Unable to plan durable history for a tool commit', thrown);
      } else {
        expect(error).not.toHaveBeenCalled();
      }

      // Rebuilt durable state must actually materialize the same pixels.
      expect(store.durableStatus).toBe('current');
      if (!store.durableDocument) throw new Error('Missing durable document');
      const durable = store.durableDocument;
      expect(durable.history).toHaveLength(1);
      expect(durable.history[0]?.operation).toMatchObject({
        kind: 'apply-raster-processor',
        layerId: 'target',
        processorId: 'invert',
      });
      const registry = getAssetRegistry();
      const composite = await composeDurableDocument(replayDurableDocument(durable), {
        documentId,
        assetRegistry: registry,
        baselineAssetGeneration: registry.getDocumentGeneration(documentId),
        operationSetRevision: durable.durableRevision,
      });
      try {
        expect(pixels(composite.layers.target?.bitmap)).toEqual(inverted);
        expect(pixels(composite.layers.other?.bitmap)).toEqual(other);
      } finally {
        composite.release();
      }

      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.historyIndex).toBe(0);
      expect(layerPixels(result.current.store.layers.target)).toEqual(original);
      expect(layerPixels(result.current.store.layers.other)).toEqual(other);
      await act(async () => {
        await result.current.history.redo();
      });
      expect(result.current.store.historyIndex).toBe(1);
      expect(layerPixels(result.current.store.layers.target)).toEqual(inverted);
      expect(layerPixels(result.current.store.layers.other)).toEqual(other);

      await act(async () => {
        accepted = await result.current.layers.updateLayerByTool({ id: 'target', toolArgs: { toolName: 'invert' } });
      });
      expect(accepted).toBe(true);
      expect(result.current.store.history).toHaveLength(3);
      expect(layerPixels(result.current.store.layers.target)).toEqual(original);
      expect(layerPixels(result.current.store.layers.other)).toEqual(other);
      expect(planHistoryAppend).toHaveBeenCalledTimes(2);
      expect(error.mock.calls).toEqual(failure ? [['Unable to plan durable history for a tool commit', thrown]] : []);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(documentId);
    }
  });
});
