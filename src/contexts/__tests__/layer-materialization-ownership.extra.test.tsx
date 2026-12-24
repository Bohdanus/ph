import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { createLayerSource } from '../layer-utils.ts';
import * as historyUtils from '../history-utils.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { LayerOperation } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
type Bitmap = ImageBitmap & {
  pixels: Uint8ClampedArray;
  close: ReturnType<typeof vi.fn>;
};
type Pending = { source: unknown; bitmap: Bitmap; release: () => void };

function snapshot(source: unknown): Bitmap {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected pixel-bearing source');
  const bytes = new Uint8ClampedArray(image.data);
  return {
    width: image.width,
    height: image.height,
    pixels: bytes,
    close: vi.fn(() => bytes.fill(0)),
  } as unknown as Bitmap;
}
function pixels(source: unknown) {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected pixel-bearing source');
  return Array.from(image.data);
}
function surface(color: string, width = 2, height = 2) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return canvas;
}
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
function setup(id: string, operations: readonly LayerOperation[] = [], cropped = false) {
  const activeFrame = cropped ? { x: 1, y: 1, width: 2, height: 2 } : frame;
  const activeSize = { width: activeFrame.width, height: activeFrame.height };
  const original = snapshot(surface('#123456', 4, 4));
  const source = {
    kind: 'image',
    bitmap: original,
    name: 'Background',
    isBedrock: true,
    size,
  } as const;
  const background = {
    ...createLayerSource({ layerId: 'background', layers: {}, source }),
    operations,
  };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: id,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: background.id,
            documentSource: {
              layers: { [background.id]: background },
              size: activeSize,
              frame: activeFrame,
            },
          },
        ],
        historyIndex: 0,
        updates: {
          layers: { [background.id]: background },
          activeLayerId: background.id,
          totalSize: activeSize,
          documentFrame: activeFrame,
          hasImage: true,
        },
      },
    });
  });
  const pending: Pending[] = [];
  let hold: (source: unknown) => boolean = () => false;
  const create = vi.fn(async (input: unknown) => {
    const bitmap = snapshot(input);
    if (hold(input)) {
      return await new Promise<Bitmap>((resolve) => {
        pending.push({ source: input, bitmap, release: () => resolve(bitmap) });
      });
    }
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', create);
  return {
    ...hook,
    original,
    pending,
    create,
    setHold: (predicate: (source: unknown) => boolean) => {
      hold = predicate;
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
// src/contexts/__tests__/layer-materialization-ownership.extra.test.tsx (the harness above is copied from
// layer-materialization-peak.test.tsx; if merged into that file drop the duplicated header).
// Kills mutant G2-25 (convert closes a caller-owned Background bitmap on a pre-publication failure). G2-34 (ownership
// default true) is equivalent: `ownsBitmap` is always reassigned before it can be read.
describe('convert ownership of an existing Background bitmap', () => {
  it('never closes the live Background bitmap when history preparation fails before publication', async () => {
    const id = 'pe1249-borrowed-background';
    // No retained operation: the conversion copies nothing and reuses the Background's own ImageBitmap.
    const { result, unmount, original } = setup(id);
    try {
      const failure = new Error('injected history preparation failure');
      vi.spyOn(historyUtils, 'createHistoryItem').mockImplementationOnce(() => {
        throw failure;
      });
      const before = result.current.store.history;
      await act(async () => {
        await expect(result.current.layers.convertBedrockLayer('background')).rejects.toBe(failure);
      });
      expect(result.current.store.history).toBe(before);
      expect(result.current.store.layers.background?.isBedrock).toBe(true);
      expect(result.current.store.layers.background?.bitmap).toBe(original);
      expect(original.close).not.toHaveBeenCalled();
      expect(pixels(original)).toEqual(pixels(result.current.store.layers.background!.bitmap));
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('converts a Background without retained operations and keeps its bitmap through undo and redo', async () => {
    const id = 'pe1249-borrowed-background-success';
    const { result, unmount, original } = setup(id);
    try {
      await act(async () => {
        expect(await result.current.layers.convertBedrockLayer('background')).not.toBeNull();
      });
      const converted = result.current.store.layers.background!;
      expect(converted.isBedrock).toBe(false);
      expect(original.close).not.toHaveBeenCalled();
      expect(pixels(converted.bitmap)).toEqual(pixels(original));
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.layers.background?.isBedrock).toBe(true);
      await act(async () => {
        await result.current.history.redo();
      });
      expect(result.current.store.layers.background?.isBedrock).toBe(false);
      expect(pixels(result.current.store.layers.background!.bitmap)).toEqual(pixels(original));
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});
