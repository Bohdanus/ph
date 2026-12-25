import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { createLayerSource } from '../layer-utils.ts';
import * as historyUtils from '../history-utils.ts';
import * as historyAppend from '../history-append.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { ImageLayerSource, Layer, LayerOperation } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// A synthetic ceiling for exact-fit and one-over cases; the product value is restored per test.
const budget = vi.hoisted(() => ({ cap: null as number | null }));
vi.mock('../../util/raster-limits.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/raster-limits.ts')>();
  return {
    ...actual,
    get MAX_CREATABLE_DOCUMENT_PIXELS() {
      return budget.cap ?? actual.MAX_CREATABLE_DOCUMENT_PIXELS;
    },
  };
});

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
const retainedIdentity: LayerOperation = {
  id: 'identity',
  kind: 'affine-transform',
  enabled: true,
  transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
};
type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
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
  const source = { kind: 'image', bitmap: original, name: 'Background', isBedrock: true, size } as const;
  const background = { ...createLayerSource({ layerId: 'background', layers: {}, source }), operations };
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
            documentSource: { layers: { [background.id]: background }, size: activeSize, frame: activeFrame },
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
/** Records every canvas constructed from here on, at the size it was asked for. */
function countCanvases() {
  const constructed: string[] = [];
  vi.stubGlobal(
    'OffscreenCanvas',
    new Proxy(globalThis.OffscreenCanvas, {
      construct(target, args: [number, number]) {
        constructed.push(args.join('x'));
        return Reflect.construct(target, args);
      },
    })
  );
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string, options?: ElementCreationOptions) => {
    if (tag === 'canvas') constructed.push('dom');
    return createElement(tag, options);
  });
  return constructed;
}

afterEach(() => {
  budget.cap = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('layer materialization peak and ownership', () => {
  it.each([
    ['second', 1, 0],
    ['first', 0, 1],
  ] as const)('rebases two valid concurrent appends when the %s settles first', async (order, early, late) => {
    const id = 'pe1249-concurrent-appends-' + order;
    const { result, unmount, pending, setHold, create } = setup(id);
    const red = surface('#ff0000');
    const blue = surface('#0000ff');
    const redPixels = pixels(red);
    const bluePixels = pixels(blue);
    try {
      setHold((source) => source === red || source === blue);
      let first!: Promise<boolean>;
      let second!: Promise<boolean>;
      act(() => {
        first = result.current.layers.createLayerFromBitmap({
          bitmap: red,
          name: 'Red',
          pos: { x: 0, y: 0, width: 2, height: 2 },
        });
        second = result.current.layers.createLayerFromBitmap({
          bitmap: blue,
          name: 'Blue',
          pos: { x: 2, y: 2, width: 2, height: 2 },
        });
      });
      expect(pending).toHaveLength(2);
      expect(pending.map((item) => item.source)).toEqual([red, blue]);
      expect(pending.reduce((sum, item) => sum + item.bitmap.width * item.bitmap.height * 4, 0)).toBe(32);
      const requests = [first, second];
      const layerIds: string[] = [];
      for (const index of [early, late]) {
        await act(async () => {
          pending[index]!.release();
          expect(await requests[index]).toBe(true);
        });
        layerIds[index] = result.current.store.activeLayerId!;
      }
      const [redId, blueId] = layerIds as [string, string];
      expect(redId).not.toBe(blueId);
      expect(Object.keys(result.current.store.layers)).toHaveLength(3);
      expect(result.current.store.history).toHaveLength(3);
      expect(result.current.store.history.slice(1).map((entry) => entry.layerId)).toEqual([
        layerIds[early],
        layerIds[late],
      ]);
      for (const [layerId, item, expected] of [
        [redId, pending[0]!, redPixels],
        [blueId, pending[1]!, bluePixels],
      ] as const) {
        const layer = result.current.store.layers[layerId]!;
        expect(layer.bitmap).toBe(item.bitmap);
        expect((layer.source as ImageLayerSource).bitmap).toBe(item.bitmap);
        expect(pixels(layer.bitmap)).toEqual(expected);
        expect(item.bitmap.close).not.toHaveBeenCalled();
      }
      expect(create.mock.calls.filter(([source]) => source === red || source === blue)).toHaveLength(2);
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.layers[layerIds[late]!]).toBeUndefined();
      expect(pixels(result.current.store.layers[layerIds[early]!]!.bitmap)).toEqual([redPixels, bluePixels][early]);
      await act(async () => {
        await result.current.history.redo();
      });
      expect(pixels(result.current.store.layers[layerIds[late]!]!.bitmap)).toEqual([redPixels, bluePixels][late]);
      unmount();
      expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
      expect(pending[1]!.bitmap.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('closes a stale materialization once and leaves a rejected borrowed bitmap to its caller', async () => {
    const id = 'pe1249-stale-append';
    const { result, unmount, pending, setHold } = setup(id);
    const canvas = surface('#abcdef');
    const borrowed = snapshot(canvas);
    try {
      setHold((source) => source === canvas);
      let request!: Promise<boolean>;
      act(() => {
        request = result.current.layers.createLayerFromBitmap({
          bitmap: canvas,
          pos: { x: 0, y: 0, width: 2, height: 2 },
        });
      });
      expect(pending).toHaveLength(1);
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
        pending[0]!.release();
        expect(await request).toBe(false);
      });
      expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
      await act(async () => {
        expect(
          await result.current.layers.createLayerFromBitmap(
            { bitmap: borrowed, pos: { x: 0, y: 0, width: 2, height: 2 } },
            false,
            () => false
          )
        ).toBe(false);
      });
      expect(borrowed.close).not.toHaveBeenCalled();
      expect(result.current.store.layers).toEqual({});
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
      getAssetRegistry().disposeDocument(id + '-new');
    }
  });

  it('transfers the new document bitmap when outgoing disposal throws after replacement', async () => {
    const id = 'pe1249-replace-disposal';
    const { result, unmount, pending, setHold } = setup(id);
    const mutable = surface('#123456');
    const failure = new Error('injected outgoing disposal failure');
    const outgoing = {
      width: 1,
      height: 1,
      close: vi.fn(() => {
        throw failure;
      }),
    } as unknown as ImageBitmap;
    let newId = '';
    try {
      getAssetRegistry().registerBaseline(id, outgoing);
      setHold((source) => source === mutable);
      let request!: Promise<boolean>;
      act(() => {
        request = result.current.layers.createLayerFromBitmap(
          { bitmap: mutable, pos: { x: 0, y: 0, width: 2, height: 2 } },
          true
        );
      });
      expect(pending).toHaveLength(1);
      await act(async () => {
        pending[0]!.release();
        await expect(request).rejects.toBe(failure);
      });
      newId = result.current.store.documentId;
      expect(newId).not.toBe(id);
      expect(outgoing.close).toHaveBeenCalledOnce();
      const bitmap = pending[0]!.bitmap;
      expect(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap).toBe(bitmap);
      expect(pixels(bitmap)).toEqual(pixels(mutable));
      expect(bitmap.close).not.toHaveBeenCalled();
      unmount();
      expect(bitmap.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
      if (newId) getAssetRegistry().disposeDocument(newId);
    }
  });

  it('leaves a borrowed bitmap with its caller when history preparation fails', async () => {
    const id = 'pe1249-borrowed-failure';
    const { result, unmount } = setup(id);
    const borrowed = snapshot(surface('#123456'));
    const failure = new Error('injected history preparation failure');
    try {
      vi.spyOn(historyUtils, 'createHistoryItem').mockImplementationOnce(() => {
        throw failure;
      });
      const before = result.current.store.history;
      await act(async () => {
        await expect(
          result.current.layers.createLayerFromBitmap({ bitmap: borrowed, pos: { x: 0, y: 0, width: 2, height: 2 } })
        ).rejects.toBe(failure);
      });
      expect(result.current.store.history).toBe(before);
      expect(borrowed.close).not.toHaveBeenCalled();
      unmount();
      expect(borrowed.close).not.toHaveBeenCalled();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('releases the owned copy if the current-request callback throws', async () => {
    const id = 'pe1249-request-callback';
    const { result, unmount, pending, setHold } = setup(id);
    const mutable = surface('#123456');
    const failure = new Error('injected request check failure');
    try {
      setHold((source) => source === mutable);
      let request!: Promise<boolean>;
      act(() => {
        request = result.current.layers.createLayerFromBitmap(
          { bitmap: mutable, pos: { x: 0, y: 0, width: 2, height: 2 } },
          false,
          () => {
            throw failure;
          }
        );
      });
      expect(pending).toHaveLength(1);
      const before = result.current.store.history;
      await act(async () => {
        pending[0]!.release();
        await expect(request).rejects.toBe(failure);
      });
      expect(result.current.store.history).toBe(before);
      expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('closes a stale conversion scratch and copy after document replacement', async () => {
    const id = 'pe1249-stale-conversion';
    const { result, unmount, pending, setHold } = setup(id, [retainedIdentity]);
    try {
      setHold((source) => source instanceof OffscreenCanvas);
      let request!: Promise<Layer | null>;
      act(() => {
        request = result.current.layers.convertBedrockLayer('background');
      });
      expect(pending).toHaveLength(1);
      const scratch = pending[0]!.source as OffscreenCanvas;
      expect([scratch.width, scratch.height]).toEqual([4, 4]);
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
        pending[0]!.release();
        expect(await request).toBeNull();
      });
      expect([scratch.width, scratch.height]).toEqual([0, 0]);
      expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
      expect(result.current.store.layers).toEqual({});
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
      getAssetRegistry().disposeDocument(id + '-new');
    }
  });

  it.each(['append', 'convert'] as const)(
    'keeps a published %s bitmap owned when retirement throws after dispatch',
    async (command) => {
      const id = 'pe1249-post-publication-' + command;
      const mutable = surface('#123456', 4, 4);
      const { result, unmount, pending, setHold } = setup(id, command === 'convert' ? [retainedIdentity] : []);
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
        setHold((source) => (command === 'convert' ? source instanceof OffscreenCanvas : source === mutable));
        let request!: Promise<boolean | Layer | null>;
        act(() => {
          request =
            command === 'append'
              ? result.current.layers.createLayerFromBitmap({
                  bitmap: mutable,
                  name: 'Imported',
                  pos: { x: 0, y: 0, width: 4, height: 4 },
                })
              : result.current.layers.convertBedrockLayer('background');
        });
        expect(pending).toHaveLength(1);
        // The store's whole-timeline fallback can throw while retiring resources
        // after it has already published the new layer; the store reports it and the command succeeds.
        const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(historyAppend, 'decideDurableAppend').mockReturnValueOnce({
          outcome: 'preconditions',
          reason: 'injected fallback',
        });
        await act(async () => {
          pending[0]!.release();
          await expect(request).resolves.toBeTruthy();
        });
        const bitmap = pending[0]!.bitmap;
        expect(orphan.close).toHaveBeenCalledOnce();
        expect(reported).toHaveBeenCalledWith(expect.any(String), failure);
        const published = Object.values(result.current.store.layers).find((layer) => layer.bitmap === bitmap);
        expect(published).toBeDefined();
        expect(pixels(bitmap)).toEqual(pixels(mutable));
        expect(bitmap.close).not.toHaveBeenCalled();
        unmount();
        expect(bitmap.close).toHaveBeenCalledOnce();
      } finally {
        unmount();
        getAssetRegistry().disposeDocument(id);
      }
    }
  );

  it.each(['append', 'convert'] as const)(
    'releases an unpublished owned %s bitmap when history preparation throws',
    async (command) => {
      const id = 'pe1249-pre-publication-' + command;
      const mutable = surface('#123456', 4, 4);
      const { result, unmount, pending, setHold } = setup(id, command === 'convert' ? [retainedIdentity] : []);
      try {
        setHold((source) => (command === 'convert' ? source instanceof OffscreenCanvas : source === mutable));
        let request!: Promise<boolean | Layer | null>;
        act(() => {
          request =
            command === 'append'
              ? result.current.layers.createLayerFromBitmap({
                  bitmap: mutable,
                  name: 'Imported',
                  pos: { x: 0, y: 0, width: 4, height: 4 },
                })
              : result.current.layers.convertBedrockLayer('background');
        });
        expect(pending).toHaveLength(1);
        const failure = new Error('injected history preparation failure');
        vi.spyOn(historyUtils, 'createHistoryItem').mockImplementationOnce(() => {
          throw failure;
        });
        const before = result.current.store.history;
        await act(async () => {
          pending[0]!.release();
          await expect(request).rejects.toBe(failure);
        });
        expect(result.current.store.history).toBe(before);
        expect(result.current.store.layers.background?.isBedrock).toBe(true);
        expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
      } finally {
        unmount();
        getAssetRegistry().disposeDocument(id);
      }
    }
  );

  it('freezes the full transformed Background and frame union before releasing its scratch surface', async () => {
    const id = 'pe1249-conversion-union';
    const operation: LayerOperation = {
      id: 'translated',
      kind: 'affine-transform',
      enabled: true,
      transform: { a: 1, b: 0, c: 0, d: 1, e: -2, f: 0 },
    };
    const { result, unmount, pending, setHold, original } = setup(id, [operation], true);
    try {
      setHold((source) => source instanceof OffscreenCanvas);
      let conversion!: Promise<Layer | null>;
      act(() => {
        conversion = result.current.layers.convertBedrockLayer('background');
      });
      expect(pending).toHaveLength(1);
      const scratch = pending[0]!.source as OffscreenCanvas;
      expect([scratch.width, scratch.height]).toEqual([5, 4]);
      expect([pending[0]!.bitmap.width, pending[0]!.bitmap.height]).toEqual([5, 4]);
      // The source, union scratch and materialized result coexist until the
      // copy settles. This counts RGBA8 surfaces, excluding browser overhead.
      const surfaces = new Set<{ width: number; height: number }>([original, scratch, pending[0]!.bitmap]);
      expect(surfaces.size).toBe(3);
      expect([...surfaces].reduce((sum, item) => sum + item.width * item.height * 4, 0)).toBe(224);
      const row = [18, 52, 86, 255, 18, 52, 86, 255, 18, 52, 86, 255, 18, 52, 86, 255, 0, 0, 0, 0];
      expect(pixels(pending[0]!.bitmap)).toEqual([...row, ...row, ...row, ...row]);
      await act(async () => {
        pending[0]!.release();
        expect(await conversion).not.toBeNull();
      });
      expect([scratch.width, scratch.height]).toEqual([0, 0]);
      const layer = result.current.store.layers.background!;
      expect(layer.pos).toEqual({ x: -2, y: 0, width: 5, height: 4 });
      expect(layer.bitmap).toBe(pending[0]!.bitmap);
      expect(layer.isBedrock).toBe(false);
      expect(pending[0]!.bitmap.close).not.toHaveBeenCalled();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('releases the conversion claim after a rejected native copy and permits retry', async () => {
    const id = 'pe1249-conversion-retry';
    const mutable = surface('#123456', 4, 4);
    const { result, unmount, create } = setup(id, [retainedIdentity]);
    try {
      const failure = new Error('injected native allocation failure');
      create.mockRejectedValueOnce(failure);
      const before = result.current.store.history;
      await act(async () => {
        await expect(result.current.layers.convertBedrockLayer('background')).rejects.toBe(failure);
      });
      expect(result.current.store.history).toBe(before);
      expect(result.current.store.layers.background?.isBedrock).toBe(true);
      await act(async () => {
        expect(await result.current.layers.convertBedrockLayer('background')).not.toBeNull();
      });
      expect(result.current.store.layers.background?.isBedrock).toBe(false);
      expect(pixels(result.current.store.layers.background!.bitmap)).toEqual(pixels(mutable));
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('refuses oversized conversion geometry before allocating a presentation or bitmap', async () => {
    const id = 'pe1249-conversion-budget';
    const operation: LayerOperation = {
      id: 'distant',
      kind: 'affine-transform',
      enabled: true,
      transform: { a: 1, b: 0, c: 0, d: 1, e: -10000, f: -10000 },
    };
    const { result, unmount, create } = setup(id, [operation]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const offscreen = globalThis.OffscreenCanvas;
    const construct = vi.fn();
    vi.stubGlobal(
      'OffscreenCanvas',
      new Proxy(offscreen, {
        construct(target, args) {
          construct(...args);
          return Reflect.construct(target, args);
        },
      })
    );
    try {
      const before = result.current.store.history;
      await act(async () => {
        expect(await result.current.layers.convertBedrockLayer('background')).toBeNull();
      });
      expect(construct).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(result.current.store.history).toBe(before);
      expect(result.current.store.layers.background?.isBedrock).toBe(true);
      expect(error).toHaveBeenCalled();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('admits only one conversion per revision and keeps the accepted raster through replay', async () => {
    const id = 'pe1249-conversion-claim';
    const mutable = surface('#123456', 4, 4);
    const { result, unmount, pending, setHold, create } = setup(id, [retainedIdentity]);
    try {
      setHold((source) => source instanceof OffscreenCanvas);
      let first!: Promise<Layer | null>;
      let second!: Promise<Layer | null>;
      act(() => {
        first = result.current.layers.convertBedrockLayer('background');
        second = result.current.layers.convertBedrockLayer('background');
      });
      expect(pending).toHaveLength(1);
      expect(create).toHaveBeenCalledTimes(1);
      await expect(second).resolves.toBeNull();
      await act(async () => {
        pending[0]!.release();
        expect(await first).not.toBeNull();
      });
      const converted = result.current.store.layers.background!;
      expect(converted.isBedrock).toBe(false);
      expect(converted.bitmap).toBe(pending[0]!.bitmap);
      expect((converted.source as ImageLayerSource).bitmap).toBe(pending[0]!.bitmap);
      expect(pixels(converted.bitmap)).toEqual(pixels(mutable));
      expect(pending[0]!.bitmap.close).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.layers.background?.isBedrock).toBe(true);
      await act(async () => {
        await result.current.history.redo();
      });
      expect(result.current.store.layers.background?.isBedrock).toBe(false);
      expect(pixels(result.current.store.layers.background!.bitmap)).toEqual(pixels(mutable));
      unmount();
      expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  // Current behaviour, not a budget: an append has no capacity admission of its own, so every
  // outstanding request holds its source and its copy until it settles.
  it('allocates and accepts an append without a capacity check, one copy per outstanding request', async () => {
    const id = 'pe1249-append-unadmitted';
    const { result, unmount, pending, setHold, create } = setup(id);
    const sources = ['#ff0000', '#00ff00', '#0000ff'].map((color) => surface(color));
    try {
      budget.cap = 1;
      setHold((source) => sources.includes(source as OffscreenCanvas));
      const constructed = countCanvases();
      let requests!: Promise<boolean>[];
      act(() => {
        requests = sources.map((bitmap) =>
          result.current.layers.createLayerFromBitmap({ bitmap, pos: { x: 0, y: 0, width: 2, height: 2 } })
        );
      });
      expect(create).toHaveBeenCalledTimes(3);
      expect(pending).toHaveLength(3);
      expect(constructed).toEqual([]);
      await act(async () => {
        pending.forEach((item) => item.release());
        expect(await Promise.all(requests)).toEqual([true, true, true]);
      });
      expect(constructed).toEqual([]);
      expect(create).toHaveBeenCalledTimes(3);
      expect(pending.map((item) => item.bitmap.close.mock.calls.length)).toEqual([0, 0, 0]);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('keeps every accepted raster through undo and branch and closes each exactly once on drain', async () => {
    const id = 'pe1249-branch-drain';
    const { result, unmount, pending, setHold } = setup(id);
    const closes = () => pending.map((item) => item.bitmap.close.mock.calls.length);
    try {
      setHold(() => true);
      const append = async (color: string) => {
        let request!: Promise<boolean>;
        act(() => {
          request = result.current.layers.createLayerFromBitmap({
            bitmap: surface(color),
            pos: { x: 0, y: 0, width: 2, height: 2 },
          });
        });
        await act(async () => {
          pending.at(-1)!.release();
          expect(await request).toBe(true);
        });
      };
      await append('#ff0000');
      await append('#00ff00');
      await act(async () => {
        await result.current.history.undo();
      });
      await act(async () => {
        await result.current.history.undo();
      });
      // Undone appends stay retained for redo until a new edit discards that branch.
      expect(closes()).toEqual([0, 0]);
      await append('#0000ff');
      expect(closes()).toEqual([1, 1, 0]);
      await append('#ffffff');
      expect(closes()).toEqual([1, 1, 0, 0]);
      expect(result.current.store.history).toHaveLength(3);
      unmount();
      expect(closes()).toEqual([1, 1, 1, 1]);
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it.each([
    [20, true],
    [19, false],
  ])('admits a 5x4 conversion union under a %i pixel ceiling: %s', async (cap, admitted) => {
    const id = 'pe1249-conversion-ceiling-' + cap;
    const operation: LayerOperation = {
      id: 'translated',
      kind: 'affine-transform',
      enabled: true,
      transform: { a: 1, b: 0, c: 0, d: 1, e: -2, f: 0 },
    };
    const { result, unmount, create } = setup(id, [operation], true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      budget.cap = cap;
      const before = result.current.store.history;
      const background = result.current.store.layers.background;
      const constructed = countCanvases();
      await act(async () => {
        expect((await result.current.layers.convertBedrockLayer('background')) !== null).toBe(admitted);
      });
      // One union surface and one immutable copy on top of the retained original; nothing on refusal.
      expect(constructed).toEqual(admitted ? ['5x4'] : []);
      expect(create).toHaveBeenCalledTimes(admitted ? 1 : 0);
      if (!admitted) {
        expect(result.current.store.history).toBe(before);
        expect(result.current.store.layers.background).toBe(background);
      }
    } finally {
      unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});
