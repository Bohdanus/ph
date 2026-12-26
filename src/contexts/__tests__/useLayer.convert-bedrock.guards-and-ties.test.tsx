// Goes next to useLayer.convert-bedrock.test.tsx (src/contexts/__tests__/). PEWORK-1345 review additions.
//
// The commit removed the "exactly one layer" checks from the three conversion guards, so what now stops a
// conversion from publishing over a document that changed while the raster was copied is the timeline guard
// and the layers guard alone. Each one is checked here on a change only it can see. The tie case pins the
// record position the conversion keeps when float midpoints have run out and several layers share an order.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { replayHistory } from '../history-replay.ts';
import { createHistoryItem } from '../history-utils.ts';
import type { Layer } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { SELECTION_ACTION } from '../../util/constants.ts';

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

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
type Harness = ReturnType<typeof mount>;

function mount() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers: {}, activeLayerId: null, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  return result;
}

/** Bottom-first ids; equal orders are read in record order, as the compositor reads them. */
function stack(layers: Readonly<Record<string, { order: number }>>): string[] {
  return Object.entries(layers)
    .map(([id, layer], position) => ({ id, order: layer.order, position }))
    .sort((left, right) => left.order - right.order || left.position - right.position)
    .map(({ id }) => id);
}

async function openBackground(result: Harness) {
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: new OffscreenCanvas(size.width, size.height), name: 'Background', isBedrock: true, size },
      true
    );
  });
  return Object.keys(result.current.store.layers)[0]!;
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

/** Starts a conversion whose raster copy stays pending until `release` is called. */
function startPendingConversion(result: Harness, id: string) {
  let release!: (bitmap: ImageBitmap) => void;
  const pending = new Promise<ImageBitmap>((resolve) => {
    release = resolve;
  });
  const copy = { ...size, close: vi.fn() } as ImageBitmap;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(() => Promise.resolve({ ...size, close: vi.fn() } as ImageBitmap)).mockImplementationOnce(() => pending)
  );
  let request!: Promise<Layer | null>;
  act(() => {
    request = result.current.layers.convertBedrockLayer(id);
  });
  const finish = async () => {
    await act(async () => {
      release(copy);
      await request;
    });
    return request;
  };
  return { finish, copy };
}

function legacyLayers(result: Harness) {
  const { history, historyIndex, totalSize, documentFrame } = result.current.store;
  return replayHistory(
    history,
    historyIndex,
    totalSize,
    { createLayer: createLayerSource, applyRasterTool: (layer) => layer },
    documentFrame
  ).layers;
}

function durableLayers(result: Harness) {
  const { history, historyIndex, documentId, totalSize, documentFrame } = result.current.store;
  const converted = legacyHistoryToDurable(history.slice(0, historyIndex + 1), {
    documentId,
    initialSize: totalSize,
    initialFrame: documentFrame,
  });
  return Object.fromEntries(
    Object.values(replayDurableDocument(converted.document).layers).map((layer) => [layer.snapshot.id, layer.snapshot])
  );
}

describe('Layer from Background: what a change during the raster copy does, and equal orders', () => {
  beforeEach(() => {
    mockDrawLayersToCanvas.mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('refuses when another layer changes without a history entry while the raster is copied', async () => {
    const result = mount();
    const background = await openBackground(result);
    const upper = addBlank(result);
    const { finish, copy } = startPendingConversion(result, background);
    const history = result.current.store.history;

    act(() => {
      const layers = result.current.store.layers;
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...layers, [upper]: { ...layers[upper]!, opacity: 0.5 } } },
      });
    });
    expect(result.current.store.history).toBe(history);

    await expect(finish()).resolves.toBeNull();
    expect(result.current.store.layers[background]!.isBedrock).toBe(true);
    expect(result.current.store.history).toBe(history);
    expect(copy.close).toHaveBeenCalledOnce();
  });

  it('refuses when only the timeline moves while the raster is copied', async () => {
    const result = mount();
    const background = await openBackground(result);
    addBlank(result);
    const { finish, copy } = startPendingConversion(result, background);
    const layers = result.current.store.layers;

    act(() => {
      result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {},
          historyItem: createHistoryItem({
            layerId: background,
            actionName: SELECTION_ACTION,
            args: { nextSelectionState: { selections: [], activeSelectionId: null } },
          }),
        },
      });
    });
    const history = result.current.store.history;
    expect(result.current.store.layers).toBe(layers);

    await expect(finish()).resolves.toBeNull();
    expect(result.current.store.layers[background]!.isBedrock).toBe(true);
    expect(result.current.store.history).toBe(history);
    expect(copy.close).toHaveBeenCalledOnce();
  });

  it('keeps the stack when 60 layers inserted above the Background have run the order midpoints out', async () => {
    const result = mount();
    const background = await openBackground(result);
    addBlank(result);
    for (let index = 0; index < 60; index += 1) addBlank(result, background);
    const orders = Object.values(result.current.store.layers).map((layer) => layer.order);
    // Precondition of the case: some layers really do share an order, so only the record position separates them.
    expect(new Set(orders).size).toBeLessThan(orders.length);
    const before = stack(result.current.store.layers);
    expect(before[0]).toBe(background);

    await act(async () => result.current.layers.convertBedrockLayer(background));

    expect(stack(result.current.store.layers)).toEqual(before);
    expect(Object.keys(result.current.store.layers)).toHaveLength(62);
    expect(stack(legacyLayers(result))).toEqual(before);
    expect(stack(durableLayers(result))).toEqual(before);
    await act(async () => result.current.history.undo());
    expect(stack(result.current.store.layers)).toEqual(before);
    await act(async () => result.current.history.redo());
    expect(stack(result.current.store.layers)).toEqual(before);
    expect(stack(durableLayers(result))).toEqual(before);
  });
});
