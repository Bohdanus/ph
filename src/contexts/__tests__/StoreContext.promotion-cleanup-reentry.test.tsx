import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap, createMockOffscreenCanvas } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import type { BitmapSource } from '../general-types.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerId, LayersRecord } from '../layer-types.ts';
import {
  StoreProvider,
  useStore,
  wasDocumentEditAccepted,
  type PublicAction,
  type StoreData,
} from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const layerId: LayerId = 'layer-1';
const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };

function canvas(width = 100, height = 80): BitmapSource {
  return createMockOffscreenCanvas(width, height) as unknown as BitmapSource;
}

function layerWithCanvas(id: LayerId, staged: BitmapSource): Layer {
  return { ...createMockLayer({ id, pos: { x: 0, y: 0, width: 100, height: 80 } }), tmpCanvas: staged };
}

function baseline(layers: LayersRecord, id: string): HistoryItem {
  return {
    id,
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers, size, frame },
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function replaceDocument(dispatch: ReturnType<typeof useStore>[1], documentId: string, layers: LayersRecord) {
  dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [baseline(layers, `${documentId}-baseline`)],
      historyIndex: 0,
      updates: { layers, totalSize: size, documentFrame: frame },
    },
  });
}

function setup() {
  return renderHook(useHarness, { wrapper: StoreProvider });
}

async function promote(
  harness: ReturnType<typeof setup>,
  requests: Parameters<StoreData['promoteLayerPresentation']>[0]
) {
  await act(async () => {
    harness.result.current.store.promoteLayerPresentation(requests);
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// PEWORK-1664: the releases of an accepted promotion refuse every other document edit until they have finished.
describe('promotion cleanup reentry', () => {
  it.each(['stale-first', 'current-first'] as const)(
    'refuses a document replacement during stale cleanup and accepts it afterwards when the batch is %s',
    async (order) => {
      const staleCanvas = canvas(11, 12);
      const currentCanvas = canvas();
      const replacementCanvas = canvas(23, 19);
      const staleBitmap = createMockImageBitmap(11, 12);
      const currentBitmap = createMockImageBitmap(100, 80);
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async (source: unknown) => (source === staleCanvas ? staleBitmap : currentBitmap))
      );

      const harness = setup();
      act(() =>
        replaceDocument(harness.result.current.dispatch, 'doc-a', {
          [layerId]: layerWithCanvas(layerId, currentCanvas),
        })
      );
      let documentAtClose: string | undefined;
      vi.mocked(staleBitmap.close).mockImplementation(() => {
        replaceDocument(harness.result.current.dispatch, 'doc-b', {
          [layerId]: layerWithCanvas(layerId, replacementCanvas),
        });
        documentAtClose = harness.result.current.store.getCurrentState().documentId;
      });

      const staleRequest = { layerId, canvas: staleCanvas };
      const currentRequest = { layerId, canvas: currentCanvas };
      await promote(harness, order === 'stale-first' ? [staleRequest, currentRequest] : [currentRequest, staleRequest]);

      expect(staleBitmap.close).toHaveBeenCalledTimes(1);
      expect(documentAtClose).toBe('doc-a');
      expect(harness.result.current.store.documentId).toBe('doc-a');
      expect(harness.result.current.store.layers[layerId]?.bitmap).toBe(currentBitmap);
      expect(currentBitmap.close).not.toHaveBeenCalled();

      act(() =>
        replaceDocument(harness.result.current.dispatch, 'doc-b', {
          [layerId]: layerWithCanvas(layerId, replacementCanvas),
        })
      );
      const rendered = harness.result.current.store;
      const synchronous = rendered.getCurrentState();
      expect(currentBitmap.close).toHaveBeenCalledTimes(1);
      expect(rendered.documentId).toBe('doc-b');
      expect(rendered.history[0]?.id).toBe('doc-b-baseline');
      expect(rendered.layers[layerId]?.tmpCanvas).toBe(replacementCanvas);
      expect(rendered.layers[layerId]?.bitmap).toBeNull();
      expect(synchronous.documentId).toBe('doc-b');
      expect(synchronous.history[0]?.id).toBe('doc-b-baseline');
      expect(synchronous.layers[layerId]?.tmpCanvas).toBe(replacementCanvas);
      expect(synchronous.layers[layerId]?.bitmap).toBeNull();
    }
  );

  it('refuses a direct COMMIT_DOCUMENT_EDIT during stale cleanup and accepts it afterwards', async () => {
    const staleCanvas = canvas(11, 12);
    const currentCanvas = canvas();
    const staleBitmap = createMockImageBitmap(11, 12);
    const currentBitmap = createMockImageBitmap(100, 80);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: unknown) => (source === staleCanvas ? staleBitmap : currentBitmap))
    );

    const harness = setup();
    const initialLayer = layerWithCanvas(layerId, currentCanvas);
    act(() => replaceDocument(harness.result.current.dispatch, 'doc-a', { [layerId]: initialLayer }));

    const commitOpacity = () => {
      const current = harness.result.current.store.getCurrentState();
      const action: PublicAction = {
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { [layerId]: { ...current.layers[layerId]!, opacity: 0.25 } } },
          historyItem: {
            id: 'edit-reentry',
            actionName: SET_LAYER_OPACITY_ACTION,
            layerId,
            args: { opacity: 0.25 },
          },
        },
      };
      harness.result.current.dispatch(action);
      return wasDocumentEditAccepted(action);
    };
    let acceptedAtClose: boolean | undefined;
    vi.mocked(staleBitmap.close).mockImplementation(() => {
      acceptedAtClose = commitOpacity();
    });

    await promote(harness, [
      { layerId, canvas: staleCanvas },
      { layerId, canvas: currentCanvas },
    ]);

    expect(staleBitmap.close).toHaveBeenCalledTimes(1);
    expect(acceptedAtClose).toBe(false);
    expect(harness.result.current.store.history.map(({ id }) => id)).toEqual(['doc-a-baseline']);
    expect(harness.result.current.store.layers[layerId]?.bitmap).toBe(currentBitmap);

    act(() => expect(commitOpacity()).toBe(true));
    const rendered = harness.result.current.store;
    const synchronous = rendered.getCurrentState();
    expect(currentBitmap.close).not.toHaveBeenCalled();
    expect(rendered.layers[layerId]?.opacity).toBe(0.25);
    expect(rendered.history.at(-1)?.id).toBe('edit-reentry');
    expect(rendered.layers[layerId]?.bitmap).toBe(currentBitmap);
    expect(synchronous.layers[layerId]?.opacity).toBe(0.25);
    expect(synchronous.history.at(-1)?.id).toBe('edit-reentry');
    expect(synchronous.layers[layerId]?.bitmap).toBe(currentBitmap);
    expect(synchronous.layers[layerId]?.bitmap).not.toBe(staleBitmap);
  });

  it.each(['stale-first', 'current-first'] as const)(
    'does not close a bitmap identity also accepted by the batch when it is %s',
    async (order) => {
      const staleCanvas = canvas(11, 12);
      const currentCanvas = canvas();
      const sharedBitmap = createMockImageBitmap();
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => sharedBitmap)
      );

      const harness = setup();
      act(() =>
        replaceDocument(harness.result.current.dispatch, 'doc-a', {
          [layerId]: layerWithCanvas(layerId, currentCanvas),
        })
      );

      const staleRequest = { layerId, canvas: staleCanvas };
      const currentRequest = { layerId, canvas: currentCanvas };
      await promote(harness, order === 'stale-first' ? [staleRequest, currentRequest] : [currentRequest, staleRequest]);

      const rendered = harness.result.current.store;
      const synchronous = rendered.getCurrentState();
      expect(sharedBitmap.close).not.toHaveBeenCalled();
      expect(rendered.layers[layerId]?.bitmap).toBe(sharedBitmap);
      expect(synchronous.layers[layerId]?.bitmap).toBe(sharedBitmap);
    }
  );

  it('refuses an edit through multiple failing stale closes, then keeps one through autosave and the next layer command', async () => {
    const staleCanvasA = canvas(11, 12);
    const currentCanvas = canvas();
    const staleCanvasB = canvas(13, 14);
    const staleBitmapA = createMockImageBitmap(11, 12);
    const currentBitmap = createMockImageBitmap(100, 80);
    const staleBitmapB = createMockImageBitmap(13, 14);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: unknown) => {
        if (source === staleCanvasA) return staleBitmapA;
        if (source === staleCanvasB) return staleBitmapB;
        return currentBitmap;
      })
    );

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = setup();
    act(() =>
      replaceDocument(harness.result.current.dispatch, 'doc-a', { [layerId]: layerWithCanvas(layerId, currentCanvas) })
    );
    let historyLengthAtClose = 0;
    vi.mocked(staleBitmapA.close).mockImplementation(() => {
      harness.result.current.layers.updateLayer(layerId, { opacity: 0.25 }, SET_LAYER_OPACITY_ACTION);
      historyLengthAtClose = harness.result.current.store.getCurrentState().history.length;
      throw new Error('first stale close failed after the edit');
    });
    vi.mocked(staleBitmapB.close).mockImplementation(() => {
      throw new Error('second stale close failed');
    });

    await promote(harness, [
      { layerId, canvas: staleCanvasA },
      { layerId, canvas: currentCanvas },
      { layerId, canvas: staleCanvasB },
    ]);

    expect(staleBitmapA.close).toHaveBeenCalledTimes(1);
    expect(staleBitmapB.close).toHaveBeenCalledTimes(1);
    expect(historyLengthAtClose).toBe(1);
    expect(harness.result.current.store.history).toHaveLength(1);
    expect(harness.result.current.store.layers[layerId]?.opacity).not.toBe(0.25);

    act(() => harness.result.current.layers.updateLayer(layerId, { opacity: 0.25 }, SET_LAYER_OPACITY_ACTION));
    const rendered = harness.result.current.store;
    const synchronous = rendered.getCurrentState();
    expect(currentBitmap.close).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(2);
    expect(rendered.layers[layerId]?.bitmap).not.toBe(staleBitmapA);
    expect(rendered.layers[layerId]?.bitmap).not.toBe(staleBitmapB);
    expect(rendered.layers[layerId]?.opacity).toBe(0.25);
    expect(rendered.history).toHaveLength(2);
    expect(rendered.history.at(-1)).toMatchObject({
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 0.25 },
    });
    expect(synchronous.layers[layerId]?.bitmap).not.toBe(staleBitmapA);
    expect(synchronous.layers[layerId]?.bitmap).not.toBe(staleBitmapB);
    expect(synchronous.layers[layerId]?.opacity).toBe(0.25);
    expect(synchronous.history).toHaveLength(2);
    expect(synchronous.history.at(-1)).toMatchObject({
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 0.25 },
    });
    expect(synchronous.layers[layerId]?.bitmap).toBe(currentBitmap);

    let autosaveOpacity = Number.NaN;
    act(() => {
      const autosaveLayers = harness.result.current.layers.getLayersForAutosave();
      autosaveOpacity = autosaveLayers?.[layerId]?.opacity ?? Number.NaN;
    });
    expect(autosaveOpacity).toBe(0.25);

    act(() => {
      harness.result.current.layers.updateLayer(layerId, { name: 'Renamed' }, RENAME_LAYER_ACTION);
    });
    expect(harness.result.current.store.layers[layerId]?.name).toBe('Renamed');
    expect(harness.result.current.store.layers[layerId]?.opacity).toBe(0.25);
    expect(harness.result.current.store.getCurrentState().layers[layerId]?.opacity).toBe(0.25);
    expect(harness.result.current.store.getCurrentState().history).toHaveLength(3);
  });
});
