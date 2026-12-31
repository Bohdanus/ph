import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { markPaintedDocument } from '../painted-document.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { ImageLayerSource, Layer } from '../layer-types.ts';
import { MERGE_ACTION, OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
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

type Carrier = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
type Held = { bitmap: Carrier; release: () => void };

function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return { width, height, pixels: bytes, close: vi.fn(() => bytes.fill(0)) } as unknown as Carrier;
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
  const layers = { left: raster('left', 0, 0, left), right: raster('right', 1, 2, right) };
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
        updates: { layers, totalSize: size, documentFrame: frame, activeLayerId: 'left', hasImage: true },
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

describe('merge raster ownership and overlap qualification', () => {
  it('refuses another photo’s paint before capture and accepts the live repaint', async () => {
    const id = 'live-b';
    const { result, unmount, canvas } = setup(id);
    try {
      const { history, layers } = result.current.store;
      expect(drawLayersToCanvas(canvas, [raster('foreign', 0, 0, right)], frame)).toBe(true);
      expect(pixels(canvas)).not.toEqual(composite);
      markPaintedDocument(canvas, 'departed-a');
      const capture = vi.mocked(globalThis.createImageBitmap);
      capture.mockClear();
      await act(async () => {
        expect(await result.current.layers.mergeAllLayers()).toBeNull();
      });
      expect(capture).not.toHaveBeenCalled();
      expect(result.current.store.history).toBe(history);
      expect(result.current.store.layers).toBe(layers);

      expect(drawLayersToCanvas(canvas, Object.values(layers), frame)).toBe(true);
      markPaintedDocument(canvas, id);
      await act(async () => {
        const merged = await result.current.layers.mergeAllLayers();
        expect(pixels(merged?.bitmap)).toEqual(composite);
      });
      expect(result.current.store.history).toHaveLength(history.length + 1);
    } finally {
      unmount();
    }
  });

  it('checks the paint on both sides of Gallery discard', async () => {
    const { result, unmount, canvas } = setup('live');
    const discard = vi.fn(() => markPaintedDocument(canvas, 'other'));
    const unregister = registerFilterGalleryDraftOwner({ discard, preview: () => null });
    try {
      const capture = vi.mocked(globalThis.createImageBitmap);
      capture.mockClear();
      markPaintedDocument(canvas, 'other');
      expect(await result.current.layers.mergeAllLayers()).toBeNull();
      expect(discard).not.toHaveBeenCalled();
      markPaintedDocument(canvas, 'live');
      expect(await result.current.layers.mergeAllLayers()).toBeNull();
      expect(discard).toHaveBeenCalledTimes(1);
      expect(capture).not.toHaveBeenCalled();
    } finally {
      unregister();
      unmount();
    }
  });

  it('retains the single merged raster through undo, redo and a new branch', async () => {
    const id = 'pe1248-merge-history';
    const { result, unmount, canvas } = setup(id);
    try {
      const originals = Object.values(result.current.store.layers).map((layer) => layer.bitmap);
      let merged: Layer | null = null;
      await act(async () => {
        merged = await result.current.layers.mergeAllLayers();
      });
      const layer = merged as Layer | null;
      if (!layer) throw new Error('Merge refused');
      const bitmap = layer.bitmap as Carrier;
      expect(Object.keys(result.current.store.layers)).toEqual([layer.id]);
      expect(pixels(bitmap)).toEqual(composite);
      expect((layer.source as ImageLayerSource).bitmap).toBe(bitmap);
      const entry = result.current.store.history.at(-1);
      expect(entry?.actionName).toBe(MERGE_ACTION);
      expect((entry?.args as ImageLayerSource).bitmap).toBe(bitmap);
      // Three references name one 4x2 RGBA raster. The two originals remain
      // reachable via the opening history entry for undo.
      expect(
        new Set([
          ...originals,
          layer.bitmap,
          (layer.source as ImageLayerSource).bitmap,
          (entry?.args as ImageLayerSource).bitmap,
        ]).size
      ).toBe(3);
      expect(bitmap.width * bitmap.height * 4).toBe(32);

      await act(async () => {
        await result.current.history.undo();
      });
      expect(Object.keys(result.current.store.layers)).toEqual(['left', 'right']);
      expect(pixels(result.current.store.layers.left?.bitmap)).toEqual(left);
      expect(pixels(result.current.store.layers.right?.bitmap)).toEqual(right);
      expect(bitmap.close).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.history.redo();
      });
      expect(Object.keys(result.current.store.layers)).toEqual([layer.id]);
      expect(pixels(result.current.store.layers[layer.id]?.bitmap)).toEqual(composite);
      expect(bitmap.close).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.history.undo();
      });
      expect(drawLayersToCanvas(canvas, Object.values(result.current.store.layers), frame)).toBe(true);
      let second: Layer | null = null;
      await act(async () => {
        second = await result.current.layers.mergeAllLayers();
      });
      const branchLayer = second as Layer | null;
      if (!branchLayer) throw new Error('Branch merge refused');
      expect(branchLayer.id).not.toBe(layer.id);
      expect(pixels(branchLayer.bitmap)).toEqual(composite);
      expect(result.current.store.history).toHaveLength(2);
      expect(result.current.store.historyIndex).toBe(1);
      expect(new Set([...originals, bitmap, branchLayer.bitmap]).size).toBe(4);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('accounts for physical backing and retains earlier merges in the timeline', async () => {
    const id = 'pe1248-merge-backing';
    const { result, unmount, canvas } = setup(id);
    try {
      // Model a physical 2x backing store independently of the canvas
      // transform shim. Merge captures the canvas's backing dimensions.
      const backing = document.createElement('canvas');
      backing.width = 8;
      backing.height = 4;
      backing.getContext('2d')!.drawImage(canvas, 0, 0, 8, 4);
      act(() => {
        result.current.store.canvasRef.current = backing;
      });
      const expectedBacking = pixels(backing);
      expect(expectedBacking).toHaveLength(128);
      let first: Layer | null = null;
      await act(async () => {
        first = await result.current.layers.mergeAllLayers();
      });
      const firstLayer = first as Layer | null;
      if (!firstLayer) throw new Error('First merge refused');
      const firstBitmap = firstLayer.bitmap as Carrier;
      expect([firstBitmap.width, firstBitmap.height]).toEqual([8, 4]);
      expect(firstLayer.pos).toEqual({ x: 0, y: 0, ...size });
      expect(firstBitmap.width * firstBitmap.height * 4).toBe(128);
      expect(pixels(firstBitmap)).toEqual(expectedBacking);
      let second: Layer | null = null;
      await act(async () => {
        second = await result.current.layers.mergeAllLayers();
      });
      const secondLayer = second as Layer | null;
      if (!secondLayer) throw new Error('Second merge refused');
      const secondBitmap = secondLayer.bitmap as Carrier;
      const mergeEntries = result.current.store.history.filter((entry) => entry.actionName === MERGE_ACTION);
      expect(mergeEntries).toHaveLength(2);
      expect((mergeEntries[0]!.args as ImageLayerSource).bitmap).toBe(firstBitmap);
      expect((mergeEntries[1]!.args as ImageLayerSource).bitmap).toBe(secondBitmap);
      expect(new Set([firstBitmap, secondBitmap]).size).toBe(2);
      expect(pixels(secondBitmap)).toEqual(pixels(firstBitmap));
      expect(firstBitmap.width * firstBitmap.height * 4 + secondBitmap.width * secondBitmap.height * 4).toBe(256);
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.layers[firstLayer.id]?.bitmap).toBe(firstBitmap);
      expect(firstBitmap.close).not.toHaveBeenCalled();
      expect(secondBitmap.close).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.history.redo();
      });
      expect(result.current.store.layers[secondLayer.id]?.bitmap).toBe(secondBitmap);
      expect(secondBitmap.close).not.toHaveBeenCalled();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it.each([0, 1])('closes the stale concurrent result when request %i resolves first', async (winner) => {
    const id = 'pe1248-merge-concurrent-' + winner;
    const { result, unmount, held, setHold } = setup(id);
    try {
      setHold(true);
      let first!: Promise<Layer | null>;
      let second!: Promise<Layer | null>;
      act(() => {
        first = result.current.layers.mergeAllLayers();
        second = result.current.layers.mergeAllLayers();
      });
      // Both requests allocate before the first settles. This is the
      // admission gap under qualification, measured without large canvases.
      expect(held).toHaveLength(2);
      const pending = held.map((request) => request.bitmap);
      expect(new Set(pending).size).toBe(2);
      expect(pending.reduce((sum, bitmap) => sum + bitmap.width * bitmap.height * 4, 0)).toBe(64);
      const requests = [first, second];
      const loser = 1 - winner;
      await act(async () => {
        held[winner]!.release();
        expect(await requests[winner]).not.toBeNull();
      });
      await act(async () => {
        held[loser]!.release();
        expect(await requests[loser]).toBeNull();
      });
      expect(pending[winner]!.close).not.toHaveBeenCalled();
      expect(pending[loser]!.close).toHaveBeenCalledOnce();
      expect(result.current.store.history.filter((entry) => entry.actionName === MERGE_ACTION)).toHaveLength(1);
      expect(pixels(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap)).toEqual(composite);
      unmount();
      expect(pending[winner]!.close).toHaveBeenCalledOnce();
      expect(pending[loser]!.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  // PEWORK-1841, open: wanted behaviour. A second merge arriving while the first copy is pending should not copy the
  // canvas too. Today both do, as the stale-result test above records.
  it.fails('copies the canvas once when a second merge arrives while the first copy is pending', async () => {
    const id = 'pe1841-second-capture';
    const { result, unmount, held, setHold } = setup(id);
    try {
      setHold(true);
      let first!: Promise<Layer | null>;
      let second!: Promise<Layer | null>;
      act(() => {
        first = result.current.layers.mergeAllLayers();
        second = result.current.layers.mergeAllLayers();
      });
      const copies = held.length;
      // Settle whatever started before judging, so nothing stays pending.
      await act(async () => {
        held.forEach((request) => request.release());
        await Promise.allSettled([first, second]);
      });
      expect(copies).toBe(1);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  // PEWORK-1841: whatever comes to refuse an overlapping merge must let go when the copy fails.
  it('merges again after a copy of the canvas has failed', async () => {
    const id = 'pe1841-after-rejection';
    const { result, unmount } = setup(id);
    try {
      const error = new Error('injected bitmap allocation failure');
      vi.mocked(globalThis.createImageBitmap).mockRejectedValueOnce(error);
      await act(async () => {
        await expect(result.current.layers.mergeAllLayers()).rejects.toBe(error);
      });
      let merged: Layer | null = null;
      await act(async () => {
        merged = await result.current.layers.mergeAllLayers();
      });
      const layer = merged as Layer | null;
      if (!layer) throw new Error('Merge refused after a failed copy');
      expect(pixels(layer.bitmap)).toEqual(composite);
      expect(Object.keys(result.current.store.layers)).toEqual([layer.id]);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('leaves the timeline unchanged when native bitmap creation rejects', async () => {
    const id = 'pe1248-merge-rejected';
    const { result, unmount } = setup(id);
    try {
      const error = new Error('injected bitmap allocation failure');
      vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(error));
      const before = result.current.store.history;
      await act(async () => {
        await expect(result.current.layers.mergeAllLayers()).rejects.toBe(error);
      });
      expect(result.current.store.history).toBe(before);
      expect(Object.keys(result.current.store.layers)).toEqual(['left', 'right']);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('discards the pending raster when a layer edit changes the timeline', async () => {
    const id = 'pe1248-merge-edited';
    const { result, unmount, held, setHold } = setup(id);
    try {
      setHold(true);
      let request!: Promise<Layer | null>;
      act(() => {
        request = result.current.layers.mergeAllLayers();
      });
      expect(held).toHaveLength(1);
      act(() => {
        result.current.layers.updateLayer('left', { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION);
      });
      expect(result.current.store.layers.left?.opacity).toBe(0.5);
      await act(async () => {
        held[0]!.release();
        expect(await request).toBeNull();
      });
      expect(held[0]!.bitmap.close).toHaveBeenCalledOnce();
      expect(result.current.store.history.filter((entry) => entry.actionName === MERGE_ACTION)).toHaveLength(0);
      expect(Object.keys(result.current.store.layers)).toEqual(['left', 'right']);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('closes a pending merge after document replacement without publishing it', async () => {
    const id = 'pe1248-merge-replaced';
    const { result, unmount, held, setHold } = setup(id);
    try {
      setHold(true);
      let request!: Promise<Layer | null>;
      act(() => {
        request = result.current.layers.mergeAllLayers();
      });
      expect(held).toHaveLength(1);
      act(() => {
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: id + '-new',
            history: [],
            historyIndex: -1,
            updates: { layers: {}, activeLayerId: null, hasImage: false },
          },
        });
      });
      await act(async () => {
        held[0]!.release();
        expect(await request).toBeNull();
      });
      expect(held[0]!.bitmap.close).toHaveBeenCalledOnce();
      expect(result.current.store.documentId).toBe(id + '-new');
      expect(result.current.store.layers).toEqual({});
      expect(result.current.store.history).toEqual([]);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
      getAssetRegistry().disposeDocument(id + '-new');
    }
  });
});

describe('representative merge raster accounting', () => {
  it.each([
    { width: 4000, height: 3000, expectedBytes: 48_000_000 },
    { width: 6000, height: 4000, expectedBytes: 96_000_000 },
  ])(
    'tracks distinct RGBA8 identities at $width x $height without allocating pixel buffers',
    async ({ width, height, expectedBytes }) => {
      const id = 'pe1248-virtual-' + width;
      // Fail before allocating if a future path tries to materialize these
      // virtual dimensions through the pixel fixture.
      const offscreen = globalThis.OffscreenCanvas;
      vi.stubGlobal(
        'OffscreenCanvas',
        new Proxy(offscreen, {
          construct(target, args: [number, number]) {
            if (args[0] * args[1] > 1_000_000) throw new Error('Unexpected large offscreen allocation');
            return Reflect.construct(target, args);
          },
        })
      );
      const getContext = HTMLCanvasElement.prototype.getContext;
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
        this: HTMLCanvasElement,
        ...args
      ) {
        if (this.width * this.height > 1_000_000) throw new Error('Unexpected large canvas allocation');
        return getContext.apply(this, args);
      });
      const dimensions = { width, height };
      const documentFrame = documentFrameFromSize(dimensions);
      const makeVirtual = () => ({ width, height, close: vi.fn() }) as unknown as ImageBitmap;
      const makeLayer = (name: string, order: number): Layer => {
        const bitmap = makeVirtual();
        const pos = { x: 0, y: 0, ...dimensions };
        return {
          id: name,
          name,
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
          source: { kind: 'image', bitmap, name: name + '.png', isBedrock: false, pos },
        };
      };
      const layers = { bottom: makeLayer('bottom', 0), top: makeLayer('top', 1) };
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const allocations: ImageBitmap[] = [];
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async (source: unknown) => {
          if (source !== canvas) throw new Error('Unexpected virtual raster allocation');
          const bitmap = makeVirtual();
          allocations.push(bitmap);
          return bitmap;
        })
      );
      const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
      try {
        act(() => {
          result.current.store.canvasRef.current = canvas;
          result.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: id,
              history: [
                {
                  id: 'baseline',
                  actionName: OPEN_DOCUMENT_ACTION,
                  layerId: 'bottom',
                  documentSource: { layers, size: dimensions, frame: documentFrame },
                },
              ],
              historyIndex: 0,
              updates: { layers, totalSize: dimensions, documentFrame, activeLayerId: 'top', hasImage: true },
            },
          });
        });
        await act(async () => {
          expect(await result.current.layers.mergeAllLayers()).not.toBeNull();
        });
        await act(async () => {
          expect(await result.current.layers.mergeAllLayers()).not.toBeNull();
        });
        const entries = result.current.store.history.filter((entry) => entry.actionName === MERGE_ACTION);
        expect(entries).toHaveLength(2);
        expect((entries[0]!.args as ImageLayerSource).bitmap).toBe(allocations[0]);
        expect((entries[1]!.args as ImageLayerSource).bitmap).toBe(allocations[1]);
        const opening = result.current.store.history[0]?.documentSource?.layers;
        if (!opening) throw new Error('Missing opening history source');
        const retained = new Set([
          opening.bottom!.bitmap,
          opening.top!.bitmap,
          ...entries.map((entry) => (entry.args as ImageLayerSource).bitmap),
        ]);
        expect(retained.has(layers.bottom.bitmap)).toBe(true);
        expect(retained.has(layers.top.bitmap)).toBe(true);
        expect(retained.size).toBe(4);
        expect(
          [...retained].reduce((sum, bitmap) => {
            if (!bitmap) throw new Error('Missing retained bitmap');
            return sum + bitmap.width * bitmap.height * 4;
          }, 0)
        ).toBe(expectedBytes * 4);
        // Estimate a fifth surface for the composited canvas in this
        // hypothetical workload. No physical pixels are allocated here.
        // Browser and scratch storage are excluded.
        expect(expectedBytes * (retained.size + 1)).toBe(width * height * 4 * 5);
        // Skip canvas presentation during navigation to keep this a metadata-only
        // test. Pixel replay is covered by the small real-pixel test above.
        act(() => {
          result.current.store.canvasRef.current = null;
        });
        await act(async () => {
          await result.current.history.undo();
        });
        expect(result.current.store.historyIndex).toBe(1);
        expect(result.current.store.history).toHaveLength(3);
        act(() => {
          result.current.store.canvasRef.current = canvas;
        });
        await act(async () => {
          expect(await result.current.layers.mergeAllLayers()).not.toBeNull();
        });
        expect(result.current.store.history).toHaveLength(3);
        expect(result.current.store.historyIndex).toBe(2);
        expect(allocations).toHaveLength(3);
        expect((result.current.store.history[2]!.args as ImageLayerSource).bitmap).toBe(allocations[2]);
        expect(
          result.current.store.history.some(
            (entry) => (entry.args as ImageLayerSource | undefined)?.bitmap === allocations[1]
          )
        ).toBe(false);
      } finally {
        unmount();
        getAssetRegistry().disposeDocument(id);
      }
    }
  );
});

/**
 * PEWORK-1841 (PEMSG-11018): the Store refuses an edit while another file's Open decodes, by returning normally. Merge
 * does not ask whether its edit was accepted, so it reports the merged layer and keeps the copy it made.
 */
describe('a merge whose edit the Store refuses', () => {
  const token = Symbol('another open');
  /** Another file takes the page, as an Open does before it decodes. */
  function beginOtherOpen() {
    expect(openPhysicalScope().hold(token)).toBe(true);
    expect(openPhysicalScope().startDecoding(token, 'B.png')).toBe(true);
  }
  afterEach(() => {
    openPhysicalScope().release(token);
    resetOpenPhysicalScopeForTests();
  });

  /** Starts a merge, lets the other Open begin while the canvas copy is pending, then delivers the copy. */
  async function mergeAcrossAnOpen(id: string) {
    const harness = setup(id);
    const before = harness.result.current.store.history;
    harness.setHold(true);
    let request!: Promise<Layer | null>;
    act(() => {
      request = harness.result.current.layers.mergeAllLayers();
    });
    expect(harness.held).toHaveLength(1);
    let merged: Layer | null = null;
    await act(async () => {
      beginOtherOpen();
      harness.held[0]!.release();
      merged = await request;
    });
    return { ...harness, before, merged: merged as Layer | null, copy: harness.held[0]!.bitmap };
  }

  it('as it is today: reports a merged layer although nothing changed, and keeps the copy', async () => {
    const id = 'pe1841-plain-refusal';
    const { result, unmount, before, merged, copy } = await mergeAcrossAnOpen(id);
    try {
      expect(merged).not.toBeNull();
      expect(result.current.store.history).toBe(before);
      expect(Object.keys(result.current.store.layers)).toEqual(['left', 'right']);
      expect(copy.close).not.toHaveBeenCalled();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it.fails('answers null and closes the copy once', async () => {
    const id = 'pe1841-plain-refusal-wanted';
    const { unmount, merged, copy } = await mergeAcrossAnOpen(id);
    try {
      expect(merged).toBeNull();
      expect(copy.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it.fails('does not copy the canvas while the other file is already decoding', async () => {
    const id = 'pe1841-already-decoding';
    const { result, unmount } = setup(id);
    try {
      act(beginOtherOpen);
      await act(async () => {
        await result.current.layers.mergeAllLayers();
      });
      expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});
