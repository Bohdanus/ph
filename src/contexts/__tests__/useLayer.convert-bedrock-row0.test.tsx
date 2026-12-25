// Goes next to useLayer.convert-bedrock.test.tsx (src/contexts/__tests__/). PEWORK-1345 review additions.
//
// A JPEG or PNG import writes its first history row as an ordinary bedrock "new layer", and that row can be switched off
// in the History panel. Layer from Background then names a layer the replay no longer has: its source says it came from
// the Background, so it still goes under the layers that were above it. A PSD open starts with an "open document" row,
// which cannot be switched off.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createHistoryItem } from '../history-utils.ts';
import { createLayerSource } from '../layer-utils.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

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

function stack(layers: Readonly<Record<string, { order: number }>>): string[] {
  return Object.entries(layers)
    .map(([id, layer], position) => ({ id, order: layer.order, position }))
    .sort((left, right) => left.order - right.order || left.position - right.position)
    .map(({ id }) => id);
}

function addBlank(result: Harness) {
  const before = new Set(Object.keys(result.current.store.layers));
  act(() => {
    result.current.layers.createBlankLayer({
      color: '#ffffff',
      opacity: 0,
      pos: { x: 0, y: 0, width: 10, height: 10 },
      isBedrock: false,
    });
  });
  return Object.keys(result.current.store.layers).find((id) => !before.has(id))!;
}

describe('Layer from Background after the opening row is switched off', () => {
  beforeEach(() => {
    mockDrawLayersToCanvas.mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function importedImageWithLayers() {
    const result = mount();
    await act(async () => {
      await result.current.layers.createLayerFromBitmap(
        { bitmap: new OffscreenCanvas(size.width, size.height), name: 'Background', isBedrock: true, size },
        true
      );
    });
    const background = Object.keys(result.current.store.layers)[0]!;
    const lower = addBlank(result);
    await act(async () => result.current.layers.convertBedrockLayer(background));
    const upper = addBlank(result);
    expect(stack(result.current.store.layers)).toEqual([background, lower, upper]);
    return { result, background, lower, upper };
  }

  it('switching the opening row back on restores the stack', async () => {
    const { result, background, lower, upper } = await importedImageWithLayers();
    const opening = result.current.store.history[0]!;
    expect(opening.documentSource).toBeUndefined();

    await act(async () => result.current.history.toggleDisabled(opening.id));
    expect(result.current.store.history[0]!.disabled).toBe(true);
    await act(async () => result.current.history.toggleDisabled(opening.id));

    expect(stack(result.current.store.layers)).toEqual([background, lower, upper]);
  });

  it('keeps the converted image under the layers that were above the Background', async () => {
    const { result, background, lower, upper } = await importedImageWithLayers();

    await act(async () => result.current.history.toggleDisabled(result.current.store.history[0]!.id));

    expect(stack(result.current.store.layers)).toEqual([background, lower, upper]);
  });

  it('keeps it underneath in the durable document too', async () => {
    const { result, background, lower, upper } = await importedImageWithLayers();
    const [opening, ...rest] = result.current.store.history;
    const registry = new AssetRegistry();

    const converted = legacyHistoryToDurable([{ ...opening!, disabled: true }, ...rest], {
      documentId: 'imported-document',
      registry,
      initialFrame: frame,
    });
    const replayed = replayDurableDocument(converted.document);

    expect(converted.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    const orders = Object.entries(replayed.layers).map(([id, layer]) => [id, layer.snapshot]);
    expect(stack(Object.fromEntries(orders))).toEqual([background, lower, upper]);
    registry.shutdown();
  });

  it('an opened document row cannot be switched off, so a PSD open is not affected', async () => {
    const result = mount();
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
          documentId: 'opened-document',
          history: [
            createHistoryItem({
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'background',
              documentSource: { layers: { background }, size, frame },
            }),
          ],
          updates: {
            layers: { background },
            activeLayerId: 'background',
            totalSize: size,
            documentFrame: frame,
            hasImage: true,
          },
        },
      });
    });
    const lower = addBlank(result);
    await act(async () => result.current.layers.convertBedrockLayer('background'));
    const upper = addBlank(result);
    const history = result.current.store.history;

    await act(async () => result.current.history.toggleDisabled(history[0]!.id));

    expect(result.current.store.history).toBe(history);
    expect(stack(result.current.store.layers)).toEqual(['background', lower, upper]);
  });
});
