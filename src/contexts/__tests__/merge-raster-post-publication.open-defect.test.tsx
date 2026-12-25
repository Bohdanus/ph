import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { ImageLayerSource, Layer } from '../layer-types.ts';
import { MERGE_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import * as historyAppend from '../history-append.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);
const left = [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255];
const right = [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 11, 12, 13, 255];
const composite = [...left.slice(0, 8), ...right.slice(0, 8), ...left.slice(8), ...right.slice(8)];

type Carrier = ImageBitmap & {
  pixels: Uint8ClampedArray;
  close: ReturnType<typeof vi.fn>;
};
type Held = { bitmap: Carrier; release: () => void };

function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return {
    width,
    height,
    pixels: bytes,
    close: vi.fn(() => bytes.fill(0)),
  } as unknown as Carrier;
}

function raster(id: string, order: number, x: number, bytes: number[]) {
  const pos = { x, y: 0, width: 2, height: 2 };
  const bitmap = makeBitmap(2, 2, bytes);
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
  } satisfies Layer;
}

function pixels(source: unknown) {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected pixel-bearing source');
  return Array.from(image.data);
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function setup(documentId: string) {
  const layers = {
    left: raster('left', 0, 0, left),
    right: raster('right', 1, 2, right),
  };
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const held: Held[] = [];
  let hold = false;
  const copy = vi.fn(async (source: unknown) => {
    const image = readPixelSource(source);
    if (!image) throw new Error('Cannot copy non-pixel source');
    const bitmap = makeBitmap(image.width, image.height, image.data);
    if (hold && source === canvas) {
      return await new Promise<Carrier>((resolve) => {
        held.push({ bitmap, release: () => resolve(bitmap) });
      });
    }
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', copy);
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = canvas;
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'left',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          totalSize: size,
          documentFrame: frame,
          activeLayerId: 'left',
          hasImage: true,
        },
      },
    });
  });
  expect(drawLayersToCanvas(canvas, Object.values(layers), frame)).toBe(true);
  expect(pixels(canvas)).toEqual(composite);
  return {
    ...hook,
    canvas,
    held,
    setHold: (value: boolean) => {
      hold = value;
    },
  };
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// mergeLayers() marks its raster published only after `dispatch(COMMIT_DOCUMENT_EDIT)` returns, so a dispatch that
// published the merge and then threw closed the bitmap that was live in layer.bitmap and the history args. The store
// now contains retirement failures after publication (PEWORK-1290), which this pins through the real merge path.
describe('merge raster ownership when retirement throws after dispatch', () => {
  it('keeps the published merge bitmap open and owned when retirement throws after publishing', async () => {
    const id = 'pe1248-merge-post-publication';
    const { result, unmount } = setup(id);
    const failure = new Error('injected retirement failure');
    const orphan = {
      width: 1,
      height: 1,
      close: vi.fn(() => {
        throw failure;
      }),
    } as unknown as ImageBitmap;
    try {
      act(() => {
        result.current.store.adoptLayerBitmaps([orphan]);
      });
      vi.spyOn(historyAppend, 'decideDurableAppend').mockReturnValueOnce({
        outcome: 'preconditions',
        reason: 'injected fallback',
      });
      const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
      const before = result.current.store.getCurrentState();
      await act(async () => {
        await expect(result.current.layers.mergeAllLayers()).resolves.toMatchObject({
          name: expect.stringMatching(/^Merged Layer/),
        });
      });
      expect(orphan.close).toHaveBeenCalledOnce();
      expect(reported).toHaveBeenCalledWith(expect.any(String), failure);
      const after = result.current.store.getCurrentState();
      expect(result.current.store.layers).toBe(after.layers);
      expect(Object.keys(after.layers)).toHaveLength(1);
      expect(after.history).toHaveLength(before.history.length + 1);
      expect(after.historyIndex).toBe(before.historyIndex + 1);
      const entry = result.current.store.history.at(-1);
      expect(entry?.actionName).toBe(MERGE_ACTION);
      const bitmap = (entry?.args as ImageLayerSource).bitmap as Carrier;
      expect(Object.values(result.current.store.layers).map((layer) => layer.bitmap)).toContain(bitmap);
      // The accepted merge raster is live; closing it now is a use-after-close.
      expect(bitmap.close).not.toHaveBeenCalled();
      expect(pixels(bitmap)).toEqual(composite);
      unmount();
      expect(bitmap.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});
