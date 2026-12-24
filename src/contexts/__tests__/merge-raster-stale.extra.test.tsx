import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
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

// PROPOSED (reviewer batch R, must pass at HEAD 5c32082cd). Place as
// src/contexts/__tests__/merge-raster-stale.extra.test.tsx (harness copied from merge-raster-peak.test.tsx).
// The merge staleness guards after `await createImageBitmap(canvas)` are individually masked in the existing
// concurrent-request tests (a published merge changes the timeline AND the layers, so any one guard refuses). These
// scenarios change exactly one input so a single guard is the only defence.
// Kills mutant Q-04 (canvas identity check dropped). The second test (document replaced) is a regression pin for the
// refusal and the close, but Q-02 (revision check) and Q-03 (document id check) survive it because each masks the other
// (a replacement changes both); only dropping both would be visible. Q-01/Q-05/Q-11..Q-15 survive all tests run.
describe('merge refuses a stale request that only one guard can detect', () => {
  it('closes the copy and publishes nothing when the canvas element is swapped while the copy is pending', async () => {
    const id = 'pe1248-merge-canvas-swap';
    const { result, unmount, held, setHold } = setup(id);
    try {
      setHold(true);
      const before = result.current.store.history;
      let pending!: Promise<Layer | null>;
      act(() => {
        pending = result.current.layers.mergeAllLayers();
      });
      expect(held).toHaveLength(1);
      act(() => {
        result.current.store.canvasRef.current = document.createElement('canvas');
      });
      held[0]!.release();
      let merged: Layer | null | undefined;
      await act(async () => {
        merged = await pending;
      });
      expect(merged).toBeNull();
      expect(result.current.store.history).toBe(before);
      expect(Object.keys(result.current.store.layers).sort()).toEqual(['left', 'right']);
      expect(held[0]!.bitmap.close).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('closes the copy and publishes nothing when the document is replaced under the same timeline', async () => {
    const id = 'pe1248-merge-document-replaced';
    const { result, unmount, held, setHold } = setup(id);
    try {
      setHold(true);
      const state = result.current.store;
      let pending!: Promise<Layer | null>;
      act(() => {
        pending = result.current.layers.mergeAllLayers();
      });
      expect(held).toHaveLength(1);
      // Same layers, same history array and cursor: only the document identity/revision differs.
      act(() => {
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: id + '-replacement',
            history: state.history,
            historyIndex: state.historyIndex,
            updates: {
              layers: state.layers,
              totalSize: state.totalSize,
              documentFrame: state.documentFrame,
              activeLayerId: state.activeLayerId,
              hasImage: true,
            },
          },
        });
      });
      held[0]!.release();
      let merged: Layer | null | undefined;
      await act(async () => {
        merged = await pending;
      });
      expect(merged).toBeNull();
      expect(Object.keys(result.current.store.layers).sort()).toEqual(['left', 'right']);
      expect(held[0]!.bitmap.close).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
      getAssetRegistry().disposeDocument(id + '-replacement');
    }
  });
});
