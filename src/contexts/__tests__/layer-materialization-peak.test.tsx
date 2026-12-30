import { act, renderHook, screen } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { createLayerSource } from '../layer-utils.ts';
import * as historyUtils from '../history-utils.ts';
import * as historyAppend from '../history-append.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { captureDocumentSlice, type DocumentSlice } from '../document-slice.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { pageView } from '../open-physical-scope.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { useFilterGallery } from '../../hooks/useFilterGallery.ts';
import { commandStatusScope, reportCommandRefusal } from '../../hooks/command-status-store.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import Footer from '../../components/Footer/Footer.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { ImageLayerSource, Layer, LayerOperation } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { releaseParked } from '../../__tests__/fixtures/parked-release.ts';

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

// Makes the append's own dispatch throw, before or after the real store has taken it.
const dispatchFault = vi.hoisted(() => ({ when: null as 'before' | 'after' | null, error: new Error('dispatch') }));
vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: (() => {
      const [store, dispatch] = actual.useStore();
      const faulting: typeof dispatch = (action) => {
        const when = action.type === 'COMMIT_DOCUMENT_EDIT' ? dispatchFault.when : null;
        if (when === 'before') throw dispatchFault.error;
        dispatch(action);
        if (when === 'after') throw dispatchFault.error;
      };
      return [store, faulting] as unknown as ReturnType<typeof actual.useStore>;
    }) as typeof actual.useStore,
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
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
function setup(id: string, operations: readonly LayerOperation[] = [], cropped = false, wrapper = StoreProvider) {
  const activeFrame = cropped ? { x: 1, y: 1, width: 2, height: 2 } : frame;
  const activeSize = { width: activeFrame.width, height: activeFrame.height };
  const original = snapshot(surface('#123456', 4, 4));
  const source = { kind: 'image', bitmap: original, name: 'Background', isBedrock: true, size } as const;
  const background = { ...createLayerSource({ layerId: 'background', layers: {}, source }), operations };
  const hook = renderHook(useHarness, { wrapper });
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

// A competing call must settle while the admitted copy is still held by the test.
async function expectImmediateRefusals(...requests: Promise<boolean>[]) {
  let results: PromiseSettledResult<boolean>[] | undefined;
  await act(async () => {
    void Promise.allSettled(requests).then((settled) => {
      results = settled;
    });
  });
  expect(results).toEqual(requests.map(() => ({ status: 'fulfilled', value: false })));
}

describe('layer materialization peak and ownership', () => {
  it.each([
    ['red', 0, 1],
    ['blue', 1, 0],
  ] as const)('refuses a concurrent append with %s held, then accepts a fresh retry', async (order, early, late) => {
    const id = 'pe1249-concurrent-appends-' + order;
    const { result, unmount, pending, setHold, create } = setup(id);
    const red = surface('#ff0000');
    const blue = surface('#0000ff');
    const redPixels = pixels(red);
    const bluePixels = pixels(blue);
    const sources = [red, blue];
    const requests: Promise<boolean>[] = [];
    const start = (index: number) => {
      let request!: Promise<boolean>;
      act(() => {
        request = result.current.layers.createLayerFromBitmap({
          bitmap: sources[index]!,
          name: index === 0 ? 'Red' : 'Blue',
          pos: { x: index * 2, y: index * 2, width: 2, height: 2 },
        });
      });
      requests.push(request);
      return request;
    };
    try {
      setHold((source) => source === red || source === blue);
      const before = result.current.store.getCurrentState();
      const first = start(early);
      const refused = start(late);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.source).toBe(sources[early]);
      expect(result.current.store.getCurrentState().history).toBe(before.history);
      expect(result.current.store.getCurrentState().layers).toBe(before.layers);
      await expectImmediateRefusals(refused);
      await act(async () => {
        pending[0]!.release();
        expect(await first).toBe(true);
      });
      const layerIds: string[] = [];
      layerIds[early] = result.current.store.activeLayerId!;
      const retry = start(late);
      expect(pending).toHaveLength(2);
      expect(pending[1]!.source).toBe(sources[late]);
      await act(async () => {
        pending[1]!.release();
        expect(await retry).toBe(true);
      });
      layerIds[late] = result.current.store.activeLayerId!;
      const [redId, blueId] = layerIds as [string, string];
      expect(redId).not.toBe(blueId);
      expect(Object.keys(result.current.store.layers)).toHaveLength(3);
      expect(result.current.store.history).toHaveLength(3);
      expect(result.current.store.history.slice(1).map((entry) => entry.layerId)).toEqual([
        layerIds[early],
        layerIds[late],
      ]);
      for (const [layerId, item, expected] of [
        [layerIds[early]!, pending[0]!, [redPixels, bluePixels][early]!],
        [layerIds[late]!, pending[1]!, [redPixels, bluePixels][late]!],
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
      setHold(() => false);
      await act(async () => {
        pending.forEach((item) => item.release());
        await Promise.allSettled(requests);
      });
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
        vi.mocked(orphan.close).mockImplementation(() => undefined);
        unmount();
        getAssetRegistry().disposeDocument(id);
        expect(pageView().retryUnsettledMemory()).toBe(false);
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

  // No numerical ledger still requires one common physical owner, not one reservation per request.
  it('allocates only the first append without a numerical capacity check, then accepts fresh sequential appends', async () => {
    const id = 'pe1249-append-unadmitted';
    const { result, unmount, pending, setHold, create } = setup(id);
    const sources = ['#ff0000', '#00ff00', '#0000ff'].map((color) => surface(color));
    const requests: Promise<boolean>[] = [];
    const start = (bitmap: OffscreenCanvas) => {
      let request!: Promise<boolean>;
      act(() => {
        request = result.current.layers.createLayerFromBitmap({ bitmap, pos: { x: 0, y: 0, width: 2, height: 2 } });
      });
      requests.push(request);
      return request;
    };
    try {
      budget.cap = 1;
      setHold((source) => sources.includes(source as OffscreenCanvas));
      const constructed = countCanvases();
      const first = start(sources[0]!);
      const refused = sources.slice(1).map(start);
      expect(create).toHaveBeenCalledTimes(1);
      expect(pending).toHaveLength(1);
      await expectImmediateRefusals(...refused);
      for (let index = 0; index < sources.length; index++) {
        const request = index === 0 ? first : start(sources[index]!);
        expect(pending).toHaveLength(index + 1);
        await act(async () => {
          pending[index]!.release();
          expect(await request).toBe(true);
        });
      }
      expect(constructed).toEqual([]);
      expect(create).toHaveBeenCalledTimes(3);
      expect(pending.map((item) => item.bitmap.close.mock.calls.length)).toEqual([0, 0, 0]);
    } finally {
      setHold(() => false);
      await act(async () => {
        pending.forEach((item) => item.release());
        await Promise.allSettled(requests);
      });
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

describe('append admission on the shared ledger (PEWORK-1443)', () => {
  // A 2x2 copy is 16 bytes; while it is being made its 2x2 source stands beside it.
  const COPY = 16;
  const PEAK = 2 * COPY;
  const box = { x: 0, y: 0, width: 2, height: 2 };

  function installLedger(budgetBytes: number) {
    const ledger = new WorkspaceMemoryLedger(budgetBytes);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    return ledger;
  }
  const charged = (ledger: WorkspaceMemoryLedger) => {
    ledger.assertConsistent();
    const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
    return { live: liveBytes, pending: unmaterializedBytes + headroomBytes };
  };
  const nothing = { live: 0, pending: 0 };
  const withFooter = ({ children }: { children: ReactNode }) => (
    <StoreProvider>
      {children}
      <Footer />
    </StoreProvider>
  );
  const footerCode = () => screen.queryByTestId('footer-command-status')?.getAttribute('data-code') ?? null;
  type Harness = ReturnType<typeof setup>;
  const append = (harness: Harness, bitmap: unknown, name = 'Appended', onAccepted?: () => void) => {
    let request!: Promise<boolean>;
    act(() => {
      request = harness.result.current.layers.createLayerFromBitmap(
        { bitmap: bitmap as ImageBitmap, name, pos: box },
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        onAccepted
      );
    });
    return request;
  };
  /** Appends and waits, and returns the published copy. */
  const appendCopy = async (harness: Harness, onAccepted?: () => void) => {
    const request = append(harness, surface('#ff0000'), 'Appended', onAccepted);
    await act(async () => {
      expect(await request).toBe(true);
    });
    return harness.create.mock.results.at(-1)!.value as Promise<Bitmap>;
  };
  const settle = async (harness: Harness, index: number, request: Promise<boolean>, outcome = true) => {
    await act(async () => {
      harness.pending[index]!.release();
      expect(await request).toBe(outcome);
    });
  };
  const done = (harness: Harness, ...ids: string[]) => {
    harness.unmount();
    for (const id of ids) getAssetRegistry().disposeDocument(id);
  };
  const untouched = (harness: Harness) => {
    const { layers, history, historyIndex, hasUnsavedChanges, previewLayers } = harness.result.current.store;
    return { layers, history, historyIndex, hasUnsavedChanges, previews: Object.keys(previewLayers.current) };
  };
  const stagePreview = (harness: Harness) => {
    vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => [
      surface('#00ff00', 4, 4),
    ]) as never);
    act(() => {
      harness.result.current.layers.tempUpdateLayer({
        id: 'background',
        toolArgs: { toolName: 'brush', lineWidth: 1 } as ToolArgs,
      });
    });
    expect(Object.keys(harness.result.current.store.previewLayers.current)).toEqual(['background']);
  };

  afterEach(() => {
    dispatchFault.when = null;
    setExportMemoryPolicy(null);
  });

  it.each([
    ['blue', 1, 0],
    ['red', 0, 1],
  ] as const)(
    'refuses a second append with %s held even when both fit, then admits fresh retry',
    async (order, early, late) => {
      const id = 'pe1443-order-' + order;
      const ledger = installLedger(2 * PEAK);
      const harness = setup(id);
      const { result, pending, setHold } = harness;
      const sources = [surface('#ff0000'), surface('#0000ff')];
      const requests: Promise<boolean>[] = [];
      try {
        setHold((source) => sources.includes(source as OffscreenCanvas));
        const first = append(harness, sources[early]!, 'Layer ' + early);
        const refused = append(harness, sources[late]!, 'Layer ' + late);
        requests.push(first, refused);
        expect(pending).toHaveLength(1);
        expect(pending[0]!.source).toBe(sources[early]);
        expect(charged(ledger)).toEqual({ live: 0, pending: PEAK });
        await expectImmediateRefusals(refused);
        await settle(harness, 0, first);
        expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
        const retry = append(harness, sources[late]!, 'Layer ' + late);
        requests.push(retry);
        expect(pending).toHaveLength(2);
        expect(pending[1]!.source).toBe(sources[late]);
        expect(charged(ledger)).toEqual({ live: COPY, pending: PEAK });
        await settle(harness, 1, retry);
        expect(charged(ledger)).toEqual({ live: 2 * COPY, pending: 0 });
        const names = () =>
          result.current.store.history.slice(1).map((entry) => result.current.store.layers[entry.layerId]);
        const published = names();
        expect(published.map((layer) => layer!.name)).toEqual(
          [early, late].map((index) => expect.stringContaining('Layer ' + index))
        );
        expect(Object.keys(result.current.store.layers)).toHaveLength(3);
        expect(published.map((layer) => pixels(layer!.bitmap))).toEqual([
          pixels(sources[early]),
          pixels(sources[late]),
        ]);
        expect(result.current.store.hasUnsavedChanges).toBe(true);
        await act(async () => {
          await result.current.history.undo();
        });
        expect(Object.keys(result.current.store.layers)).toHaveLength(2);
        await act(async () => {
          await result.current.history.redo();
        });
        expect(Object.keys(result.current.store.layers)).toHaveLength(3);
        expect(pixels(names()[1]!.bitmap)).toEqual(pixels(sources[late]));
        expect(pending.map((item) => item.bitmap.close.mock.calls.length)).toEqual([0, 0]);
        expect(charged(ledger)).toEqual({ live: 2 * COPY, pending: 0 });
        harness.unmount();
        expect(pending.map((item) => item.bitmap.close.mock.calls.length)).toEqual([1, 1]);
        expect(charged(ledger)).toEqual(nothing);
      } finally {
        setHold(() => false);
        await act(async () => {
          pending.forEach((item) => item.release());
          await Promise.allSettled(requests);
        });
        done(harness, id);
      }
    }
  );

  it('refuses a second append before it allocates or flushes, and admits it once the first has drained', async () => {
    const id = 'pe1443-refused';
    const ledger = installLedger(PEAK + COPY);
    const harness = setup(id, [], false, withFooter);
    const { result, setHold, create } = harness;
    const red = surface('#ff0000');
    const blue = surface('#0000ff');
    const bluePixels = pixels(blue);
    try {
      setHold((source) => source === red);
      const first = append(harness, red, 'Red');
      stagePreview(harness);
      const before = untouched(harness);
      const held = ledger.snapshot();
      const calls = create.mock.calls.length;

      const second = append(harness, blue, 'Blue');
      await act(async () => {
        expect(await second).toBe(false);
      });
      expect(create.mock.calls).toHaveLength(calls);
      expect(ledger.snapshot()).toEqual(held);
      expect(untouched(harness)).toEqual(before);
      expect(pixels(blue)).toEqual(bluePixels);
      expect(footerCode()).toBe('over-memory-budget');

      // The message outlives the history step the first append takes right after the refusal.
      await settle(harness, 0, first);
      expect(footerCode()).toBe('over-memory-budget');
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });

      setHold(() => false);
      const retry = append(harness, blue, 'Blue');
      await act(async () => {
        expect(await retry).toBe(true);
      });
      expect(footerCode()).toBeNull();
      expect(result.current.store.previewLayers.current).toEqual({});
      expect(result.current.store.history.slice(1).map((entry) => entry.layerId)).toHaveLength(3);
      expect(pixels(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap)).toEqual(bluePixels);
      expect(charged(ledger)).toEqual({ live: 2 * COPY, pending: 0 });
    } finally {
      done(harness, id);
    }
  });

  it.each([
    [PEAK, true],
    [PEAK - 1, false],
  ])('admits an append on a %i byte budget: %s', async (budgetBytes, admitted) => {
    const id = 'pe1443-fit-' + budgetBytes;
    const ledger = installLedger(budgetBytes);
    const harness = setup(id, [], false, withFooter);
    const { result, create } = harness;
    try {
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        expect(await request).toBe(admitted);
      });
      expect(create).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(result.current.store.history).toHaveLength(admitted ? 2 : 1);
      expect(charged(ledger)).toEqual({ live: admitted ? COPY : 0, pending: 0 });
      expect(footerCode()).toBe(admitted ? null : 'over-memory-budget');
      act(() => {
        result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: { documentId: id + '-new', history: [], historyIndex: -1, updates: { hasImage: true } },
        });
      });
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id, id + '-new');
    }
  });

  it.each(['replaced', 'parked'])('does not bring a refusal back to a document that was %s', async (how) => {
    const id = 'pe1443-return-' + how;
    installLedger(0);
    const harness = setup(id, [], false, withFooter);
    try {
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        expect(await request).toBe(false);
      });
      expect(footerCode()).toBe('over-memory-budget');
      const incoming = captureDocumentSlice(harness.result.current.store.getCurrentState());
      act(() => {
        if (how === 'parked') harness.result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
        else replaceWith(harness, id + '-other', true);
      });
      expect(footerCode()).toBeNull();
      act(() => {
        harness.result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
      });
      expect(harness.result.current.store.getCurrentState().documentId).toBe(id);
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id, id + '-other');
    }
  });

  const refusedAppend = async (harness: Harness) => {
    const request = append(harness, surface('#0000ff'), 'Refused');
    await act(async () => {
      expect(await request).toBe(false);
    });
    expect(footerCode()).toBe('over-memory-budget');
  };
  const editAgain = (harness: Harness) => {
    stagePreview(harness);
    act(() => {
      harness.result.current.layers.commitDirtyTool();
    });
  };

  it('drops a refusal at the next edit when nothing was in flight', async () => {
    const id = 'pe1443-next-edit';
    installLedger(0);
    const harness = setup(id, [], false, withFooter);
    try {
      await refusedAppend(harness);
      editAgain(harness);
      expect(footerCode()).toBeNull();
      await act(async () => {
        await harness.result.current.history.undo();
      });
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id);
    }
  });

  it('retires a refusal as soon as a later append is admitted', async () => {
    const id = 'pe1443-admitted';
    installLedger(PEAK - 1);
    const harness = setup(id, [], false, withFooter);
    const { setHold } = harness;
    const red = surface('#ff0000');
    try {
      await refusedAppend(harness);
      setExportMemoryPolicy(null);
      installLedger(PEAK);
      setHold((source) => source === red);
      const retry = append(harness, red);
      expect(footerCode()).toBeNull();
      await settle(harness, 0, retry);
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id);
    }
  });

  it('keeps a refusal over the admitted append, then clears on the next edit', async () => {
    const id = 'pe1443-behind';
    installLedger(2 * PEAK);
    const harness = setup(id, [], false, withFooter);
    const { pending, setHold } = harness;
    const sources = [surface('#ff0000'), surface('#00ff00')];
    const requests: Promise<boolean>[] = [];
    try {
      setHold((source) => sources.includes(source as OffscreenCanvas));
      const first = append(harness, sources[0]!);
      requests.push(first);
      expect(pending).toHaveLength(1);
      const refused = append(harness, sources[1]!);
      requests.push(refused);
      expect(pending).toHaveLength(1);
      await expectImmediateRefusals(refused);
      expect(footerCode()).toBe('over-memory-budget');
      await settle(harness, 0, first);
      expect(footerCode()).toBe('over-memory-budget');
      editAgain(harness);
      expect(footerCode()).toBeNull();
    } finally {
      setHold(() => false);
      await act(async () => {
        pending.forEach((item) => item.release());
        await Promise.allSettled(requests);
      });
      done(harness, id);
    }
  });

  it('carries only an append refusal over an append in flight', async () => {
    const id = 'pe1443-other-reason';
    installLedger(PEAK);
    const harness = setup(id, [], false, withFooter);
    const { result, setHold } = harness;
    const red = surface('#ff0000');
    try {
      setHold((source) => source === red);
      const first = append(harness, red);
      act(() => {
        reportCommandRefusal(
          { code: 'locked', message: 'Another command was refused.' },
          commandStatusScope(result.current.store.getCurrentState())
        );
      });
      expect(footerCode()).toBe('locked');
      await settle(harness, 0, first);
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id);
    }
  });

  it("leaves another command's reason alone when an append starts", async () => {
    const id = 'pe1443-start-other-reason';
    const harness = setup(id, [], false, withFooter);
    const { result, setHold } = harness;
    const red = surface('#ff0000');
    try {
      setHold((source) => source === red);
      act(() => {
        reportCommandRefusal(
          { code: 'locked', message: 'Another command was refused.' },
          commandStatusScope(result.current.store.getCurrentState())
        );
      });
      const first = append(harness, red);
      expect(footerCode()).toBe('locked');
      await settle(harness, 0, first);
    } finally {
      done(harness, id);
    }
  });

  it('does not carry a refusal into the document that replaces its own', async () => {
    const id = 'pe1443-carry-replacement';
    installLedger(0);
    const harness = setup(id, [], false, withFooter);
    const { result, setHold } = harness;
    const opened = surface('#ff0000');
    let openedId = id;
    try {
      setHold((source) => source === opened);
      let replacement!: Promise<boolean>;
      act(() => {
        replacement = result.current.layers.createLayerFromBitmap(
          { bitmap: opened as unknown as ImageBitmap, name: 'Opened', size, isBedrock: true },
          true
        );
      });
      await refusedAppend(harness);
      await settle(harness, 0, replacement);
      openedId = result.current.store.documentId;
      expect(openedId).not.toBe(id);
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id, openedId);
    }
  });

  it('shows a refusal made before the footer has rendered the edit ahead of it', async () => {
    const id = 'pe1443-unrendered';
    installLedger(0);
    const harness = setup(id, [], false, withFooter);
    const { result } = harness;
    try {
      stagePreview(harness);
      let request!: Promise<boolean>;
      act(() => {
        const { layers } = result.current;
        layers.commitDirtyTool();
        request = layers.createLayerFromBitmap({
          bitmap: surface('#0000ff') as unknown as ImageBitmap,
          name: 'Refused',
          pos: box,
        });
      });
      await act(async () => {
        expect(await request).toBe(false);
      });
      expect(result.current.store.history).toHaveLength(2);
      expect(footerCode()).toBe('over-memory-budget');
    } finally {
      done(harness, id);
    }
  });

  it('neither gates nor charges a replacement, and leaves the new document its raster', async () => {
    const id = 'pe1443-replacement';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const { result, create } = harness;
    let openedId = id;
    try {
      let replacement!: Promise<boolean>;
      act(() => {
        replacement = result.current.layers.createLayerFromBitmap(
          { bitmap: surface('#ff0000') as unknown as ImageBitmap, name: 'Opened', size, isBedrock: true },
          true
        );
      });
      await act(async () => {
        expect(await replacement).toBe(true);
      });
      openedId = result.current.store.documentId;
      const copy = (await create.mock.results.at(-1)!.value) as Bitmap;
      expect(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap).toBe(copy);
      expect(copy.close).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      done(harness, id, openedId);
    }
  });

  it('refuses Layer via Copy before it discards a filter draft, and copies once there is room', async () => {
    const id = 'pe1443-via-copy';
    const short = installLedger(PEAK - 1);
    const probes = {} as {
      gallery: ReturnType<typeof useFilterGallery>;
      clipboard: ReturnType<typeof useSelectionClipboard>;
    };
    const Probe = () => {
      const gallery = useFilterGallery({ gpuAvailable: () => true, gpuMaxSide: () => 4096 });
      const clipboard = useSelectionClipboard();
      useLayoutEffect(() => {
        Object.assign(probes, { gallery, clipboard });
      });
      return null;
    };
    const harness = setup(id, [], false, ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        {children}
        <Probe />
        <Footer />
      </StoreProvider>
    ));
    const { result, create } = harness;
    vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation((() => () => [
      surface('#00ff00', 4, 4),
    ]) as never);
    try {
      act(() => {
        const composite = document.createElement('canvas');
        composite.width = 2;
        composite.height = 2;
        result.current.store.canvasRef.current = composite;
        result.current.dispatch({
          type: 'COMMIT_SELECTION',
          payload: createCommittedRectangleSelection({
            id: 'selection',
            rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
            imageSize: size,
          })!,
        });
      });
      act(() => {
        expect(
          probes.gallery.previewStack({ version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] })
        ).toEqual({ ok: true });
      });
      const draft = result.current.store.previewLayers.current['background'];
      expect(draft).toBeDefined();
      const calls = create.mock.calls.length;

      await act(async () => {
        expect(await probes.clipboard.layerViaCopy()).toBe(false);
      });
      expect(result.current.store.previewLayers.current['background']).toBe(draft);
      expect(create.mock.calls).toHaveLength(calls);
      expect(charged(short)).toEqual(nothing);
      expect(footerCode()).toBe('over-memory-budget');

      setExportMemoryPolicy(null);
      const roomy = installLedger(PEAK);
      await act(async () => {
        expect(await probes.clipboard.layerViaCopy()).toBe(true);
      });
      expect(result.current.store.previewLayers.current).toEqual({});
      expect(Object.keys(result.current.store.layers)).toHaveLength(2);
      expect(charged(roomy)).toEqual({ live: COPY, pending: 0 });
      expect(footerCode()).toBeNull();
    } finally {
      done(harness, id);
    }
  });

  it('neither copies, charges nor closes a caller-decoded ImageBitmap', async () => {
    const id = 'pe1443-borrowed';
    const ledger = installLedger(0);
    const harness = setup(id);
    const { result, create } = harness;
    const decoded = snapshot(surface('#abcdef'));
    try {
      const request = append(harness, decoded);
      await act(async () => {
        expect(await request).toBe(true);
      });
      expect(create).not.toHaveBeenCalled();
      expect(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap).toBe(decoded);
      expect(decoded.close).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      done(harness, id);
    }
  });

  it.each([
    ['zero width', { width: 0, height: 2 }],
    ['no size', {}],
    ['overflowing', { width: 2 ** 30, height: 2 ** 30 }],
  ])('refuses a source of %s before allocating', async (name, source) => {
    const id = 'pe1443-size-' + name;
    const ledger = installLedger(Number.MAX_SAFE_INTEGER);
    const harness = setup(id, [], false, withFooter);
    try {
      const request = append(harness, source);
      await act(async () => {
        expect(await request).toBe(false);
      });
      expect(harness.create).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual(nothing);
      expect(footerCode()).toBe('over-memory-budget');
      expect(screen.getByTestId('footer-command-status').textContent).toContain(
        'image size or available memory cannot be admitted'
      );
    } finally {
      done(harness, id);
    }
  });

  it('sizes an image element by its natural size, not its layout size', async () => {
    const id = 'pe1443-natural';
    installLedger(PEAK);
    const harness = setup(id);
    const image = new Image(1, 1);
    Object.defineProperties(image, { naturalWidth: { value: 4 }, naturalHeight: { value: 4 } });
    try {
      const request = append(harness, image);
      await act(async () => {
        expect(await request).toBe(false);
      });
      expect(harness.create).not.toHaveBeenCalled();
    } finally {
      done(harness, id);
    }
  });

  const replaceWith = (harness: Harness, documentId: string, retainOutgoing = false) =>
    harness.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: { documentId, history: [], historyIndex: -1, retainOutgoing, updates: { hasImage: true } },
    });

  it.each([
    ['replaced', (harness: Harness, id: string) => replaceWith(harness, id + '-new')],
    ['switched away from', (harness: Harness, id: string) => replaceWith(harness, id + '-new', true)],
    [
      'parked into the workspace shell',
      (harness: Harness) => harness.result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' }),
    ],
    ['closed', (harness: Harness) => harness.result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' })],
    ['unmounted', (harness: Harness) => harness.unmount()],
  ])('holds the charge until the copy drains when the document is %s', async (name, leave) => {
    const id = 'pe1443-left-' + name;
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const red = surface('#ff0000');
    let request: Promise<boolean> | undefined;
    try {
      harness.setHold((source) => source === red);
      request = append(harness, red);
      act(() => {
        leave(harness, id);
      });
      expect(charged(ledger)).toEqual({ live: 0, pending: PEAK });
      if (name !== 'replaced' && name !== 'unmounted') {
        // Independent topology commands refuse while the append owns the page.
        expect(harness.result.current.store.getCurrentState().documentId).toBe(id);
        await settle(harness, 0, request, true);
        expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
        act(() => leave(harness, id));
        expect(harness.result.current.store.getCurrentState().documentId).not.toBe(id);
        if (name !== 'closed') {
          expect(harness.pending[0]!.bitmap.close).not.toHaveBeenCalled();
          expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
          act(() => harness.result.current.dispatch(releaseParked(id)));
        }
      } else {
        if (name !== 'unmounted') expect(harness.result.current.store.getCurrentState().documentId).not.toBe(id);
        await settle(harness, 0, request, false);
      }
      expect(harness.pending[0]!.bitmap.close).toHaveBeenCalledOnce();
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      await act(async () => {
        harness.pending.forEach((item) => item.release());
        if (request) await Promise.allSettled([request]);
      });
      done(harness, id, id + '-new');
    }
  });

  it('refuses in the workspace shell before reserving or allocating', async () => {
    const id = 'pe1443-shell';
    const ledger = installLedger(PEAK);
    const reserve = vi.spyOn(ledger, 'tryReserve');
    const harness = setup(id);
    try {
      act(() => {
        harness.result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
      });
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        expect(await request).toBe(false);
      });
      expect(reserve).not.toHaveBeenCalled();
      expect(harness.create).not.toHaveBeenCalled();
    } finally {
      done(harness, id);
    }
  });

  it.each([
    [
      'parked and then released',
      (harness: Harness, id: string, ledger: WorkspaceMemoryLedger) => {
        act(() => replaceWith(harness, id + '-new', true));
        expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
        act(() => harness.result.current.dispatch(releaseParked(id)));
      },
    ],
    ['replaced', (harness: Harness, id: string) => act(() => replaceWith(harness, id + '-new'))],
    ['closed', (harness: Harness) => act(() => harness.result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' }))],
    ['unmounted', (harness: Harness) => harness.unmount()],
    [
      'reset under the same id',
      (harness: Harness, id: string) =>
        act(() =>
          harness.result.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: id,
              history: [],
              historyIndex: -1,
              updates: { layers: {}, activeLayerId: null, hasImage: true },
            },
          })
        ),
    ],
  ])('closes the copy and returns its charge only when its document is %s', async (name, leave) => {
    const id = 'pe1443-retained-' + name;
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    try {
      const copy = await appendCopy(harness);
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
      expect(copy.close).not.toHaveBeenCalled();
      leave(harness, id, ledger);
      expect(copy.close).toHaveBeenCalledOnce();
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      done(harness, id, id + '-new');
    }
  });

  it('keeps the charge while the append can be redone, and returns it when a new edit discards it', async () => {
    const id = 'pe1443-truncated';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const { result } = harness;
    try {
      const copy = await appendCopy(harness);
      const layerId = result.current.store.activeLayerId!;
      const refused = append(harness, surface('#0000ff'));
      await act(async () => {
        expect(await refused).toBe(false);
      });
      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.layers[layerId]).toBeUndefined();
      expect(copy.close).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
      await act(async () => {
        await result.current.history.redo();
      });
      expect(pixels(result.current.store.layers[layerId]!.bitmap)).toEqual(pixels(surface('#ff0000')));
      await act(async () => {
        await result.current.history.undo();
      });
      stagePreview(harness);
      act(() => {
        result.current.layers.commitDirtyTool();
      });
      expect(copy.close).toHaveBeenCalledOnce();
      expect(charged(ledger)).toEqual(nothing);
      await appendCopy(harness);
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
    } finally {
      done(harness, id);
    }
  });

  it.each(['deleted', 'merged'] as const)('keeps the charge of a %s layer that history can bring back', async (how) => {
    const id = 'pe1443-' + how;
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const { result } = harness;
    try {
      result.current.store.canvasRef.current = document.createElement('canvas');
      const copy = await appendCopy(harness);
      const layerId = result.current.store.activeLayerId!;
      await act(async () => {
        if (how === 'deleted') result.current.layers.removeLayer(layerId);
        else expect(await result.current.layers.mergeAllLayers()).not.toBeNull();
      });
      expect(result.current.store.layers[layerId]).toBeUndefined();
      expect(copy.close).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
      await act(async () => {
        await result.current.history.undo();
      });
      expect(pixels(result.current.store.layers[layerId]!.bitmap)).toEqual(pixels(surface('#ff0000')));
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
    } finally {
      done(harness, id);
    }
  });

  it('refuses reentrant parking during adoption, then preserves the accepted copy through fresh parking and return', async () => {
    const id = 'pe1443-shell-adopt';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const { result } = harness;
    let incoming!: DocumentSlice;
    try {
      const copy = await appendCopy(harness, () => {
        incoming = captureDocumentSlice(result.current.store.getCurrentState());
        result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
        expect(result.current.store.getCurrentState().documentId).toBe(id);
      });
      expect(result.current.store.getCurrentState().documentId).toBe(id);
      act(() => result.current.dispatch({ type: 'PARK_LIVE_DOCUMENT' }));
      expect(result.current.store.getCurrentState().documentId).not.toBe(id);
      expect(copy.close).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
      act(() => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } });
      });
      expect(result.current.store.getCurrentState().documentId).toBe(id);
      expect(copy.close).not.toHaveBeenCalled();
      expect(pixels(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap)).toEqual(
        pixels(surface('#ff0000'))
      );
      act(() => {
        replaceWith(harness, id + '-new');
      });
      expect(copy.close).toHaveBeenCalledOnce();
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      done(harness, id, id + '-new');
    }
  });

  it.each([
    ['during the disposal of the live document', true],
    ['for a document that is already gone', false],
  ])('does not drop a leased adoption made %s', (_name, duringDisposal) => {
    const id = 'pe1443-adopt-' + duringDisposal;
    const harness = setup(id);
    const bitmap = { width: 2, height: 2, close: vi.fn() } as unknown as ImageBitmap;
    const release = vi.fn();
    const adopt = () => harness.result.current.store.adoptLayerBitmaps([bitmap], { documentId: id, release });
    try {
      if (duringDisposal) getAssetRegistry().attachDocumentRelease(id, adopt);
      act(() => {
        replaceWith(harness, id + '-new');
      });
      if (!duringDisposal) act(adopt);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      done(harness, id, id + '-new');
    }
  });

  it('hands the copy over even when the acceptance callback throws', async () => {
    const id = 'pe1443-callback';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const failure = new Error('injected acceptance failure');
    try {
      const request = append(harness, surface('#ff0000'), 'Appended', () => {
        throw failure;
      });
      await act(async () => {
        await expect(request).rejects.toBe(failure);
      });
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
      act(() => {
        replaceWith(harness, id + '-new');
      });
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      done(harness, id, id + '-new');
    }
  });

  it('keeps the charge and reports when closing the copy throws', async () => {
    const id = 'pe1443-close-throws';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const failure = new Error('injected close failure');
    let copy: Bitmap | undefined;
    try {
      copy = await appendCopy(harness);
      copy.close.mockImplementation(() => {
        throw failure;
      });
      const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
      act(() => {
        replaceWith(harness, id + '-new');
      });
      expect(reported).toHaveBeenCalledWith(expect.any(String), failure);
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
    } finally {
      // Settle the precise fixture-injected failure through the real physical receipt before policy removal.
      if (copy)
        copy.close.mockImplementation(() => {
          copy!.pixels.fill(0);
        });
      done(harness, id, id + '-new');
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(charged(ledger)).toEqual(nothing);
    }
  });

  it('runs a lease when the presentation scope is disposed, or already was', () => {
    const scope = new DocumentPresentationScope();
    const bitmap = () => ({ width: 1, height: 1, close: vi.fn() }) as unknown as ImageBitmap;
    const held = bitmap();
    const release = vi.fn();
    const late = vi.fn();
    scope.trackPublishedLease('one', held, release);
    expect(release).not.toHaveBeenCalled();
    scope.dispose();
    scope.trackPublishedLease('two', bitmap(), late);
    expect(release).toHaveBeenCalledOnce();
    expect(late).toHaveBeenCalledOnce();
    expect(held.close).not.toHaveBeenCalled();
  });

  it('returns the charge when the copy cannot be allocated, and a retry succeeds', async () => {
    const id = 'pe1443-allocation';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    const failure = new Error('injected allocation failure');
    try {
      harness.create.mockRejectedValueOnce(failure);
      const before = untouched(harness);
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        await expect(request).rejects.toBe(failure);
      });
      expect(untouched(harness)).toEqual(before);
      expect(charged(ledger)).toEqual(nothing);
      const retry = append(harness, surface('#ff0000'));
      await act(async () => {
        expect(await retry).toBe(true);
      });
    } finally {
      done(harness, id);
    }
  });

  it('returns the charge when the dirty tool flush throws', async () => {
    const id = 'pe1443-flush';
    const ledger = installLedger(PEAK);
    const harness = setup(id);
    try {
      stagePreview(harness);
      dispatchFault.when = 'before';
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        await expect(request).rejects.toBe(dispatchFault.error);
      });
      expect(harness.create).not.toHaveBeenCalled();
      expect(charged(ledger)).toEqual(nothing);
    } finally {
      done(harness, id);
    }
  });

  it.each(['before', 'after'] as const)(
    'settles the charge when dispatch throws %s the store accepts',
    async (when) => {
      const id = 'pe1443-dispatch-' + when;
      const ledger = installLedger(PEAK);
      const harness = setup(id);
      const { result, pending, setHold } = harness;
      const red = surface('#ff0000');
      try {
        setHold((source) => source === red);
        const request = append(harness, red);
        const history = result.current.store.history;
        dispatchFault.when = when;
        await act(async () => {
          pending[0]!.release();
          await expect(request).rejects.toBe(dispatchFault.error);
        });
        const accepted = when === 'after';
        expect(result.current.store.history === history).toBe(!accepted);
        expect(pending[0]!.bitmap.close).toHaveBeenCalledTimes(accepted ? 0 : 1);
        expect(charged(ledger)).toEqual({ live: accepted ? COPY : 0, pending: 0 });
        if (accepted)
          expect(pixels(result.current.store.layers[result.current.store.activeLayerId!]!.bitmap)).toEqual(pixels(red));
        harness.unmount();
        expect(pending[0]!.bitmap.close).toHaveBeenCalledOnce();
        expect(charged(ledger)).toEqual(nothing);
      } finally {
        done(harness, id);
      }
    }
  );

  it('shares one budget between documents in separate providers', async () => {
    const ledger = installLedger(PEAK + COPY);
    const one = setup('pe1443-shared-one');
    const two = setup('pe1443-shared-two');
    const red = surface('#ff0000');
    try {
      // The later setup's stub serves both providers.
      two.setHold((source) => source === red);
      const first = append(one, red);
      const second = append(two, surface('#0000ff'));
      await act(async () => {
        expect(await second).toBe(false);
      });
      expect(two.create).toHaveBeenCalledTimes(1);
      await act(async () => {
        two.pending[0]!.release();
        expect(await first).toBe(true);
      });
      expect(charged(ledger)).toEqual({ live: COPY, pending: 0 });
    } finally {
      done(one, 'pe1443-shared-one');
      done(two, 'pe1443-shared-two');
    }
  });
});
