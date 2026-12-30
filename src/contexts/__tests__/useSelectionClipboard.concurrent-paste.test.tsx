import { act, renderHook, waitFor } from '@testing-library/react';
import { pageView } from '../open-physical-scope.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { BitmapSource, SelectionClipboard } from '../general-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { ownedBitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * First-wins admission for clipboard producers (PEDEC-50). A held in-app
 * paste must refuse an independent second paste before materializing pixels;
 * when the actual accepted paste and its presentation settle, a fresh retry
 * uses the next source and preserves distinct layers, labels and history.
 * The real Store/useLayers/clipboard path is used; only native conversion
 * is controlled by a deferred fixture.
 */

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 200, height: 100 };
const frame = documentFrameFromSize(size);

type PixelCarrier = { width: number; height: number; pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };

type Deferred = {
  /** The first pixel (R, G, B, A) the clone carried when materialisation started. */
  startedWith: number[];
  resolve: () => void;
  bitmap: PixelCarrier;
};

const deferreds: Deferred[] = [];

const pixelBitmap = (rgba: [number, number, number, number], width = 6, height = 4): BitmapSource => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < pixels.length; index += 4) pixels.set(rgba, index);
  return { width, height, pixels } as unknown as BitmapSource;
};

const clipboardOf = (bitmap: BitmapSource): SelectionClipboard => ({
  bitmap,
  copiedAt: 1,
  name: 'Selection copy',
  pos: { x: 0, y: 0, width: 6, height: 4 },
  sourceSelectionId: 'selection-1',
  sourceTool: 'freehand-lasso',
});

const baseLayer = (id: string, name: string, order: number): Layer =>
  ({
    id,
    name,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 40, height: 20 } as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
  }) as unknown as Layer;

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, clip: useSelectionClipboard() };
}

const documentSourceOf = (layers: LayersRecord) => ({ layers, size, frame });

function setup(layers: LayersRecord) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-concurrent-paste',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: Object.keys(layers)[0]!,
            documentSource: documentSourceOf(layers),
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  return result;
}

type Harness = ReturnType<typeof setup>;

/** Copy `pixels` to the in-app clipboard, then start a paste. The paste stays in flight. */
function startPaste(result: Harness, pixels: number[]): Promise<boolean> {
  let pending!: Promise<boolean>;
  act(() => {
    result.current.dispatch({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: clipboardOf(pixelBitmap(pixels as [number, number, number, number])),
    });
  });
  act(() => {
    pending = result.current.clip.pasteSelectionClipboard();
  });
  return pending;
}

/** Resolve one deferred materialisation. With `until`, also wait for that paste to finish inside `act`. */
const settle = async (index: number, until?: Promise<boolean>) => {
  await act(async () => {
    deferreds[index]!.resolve();
    if (until) await until;
    else await Promise.resolve();
  });
  if (until) await waitFor(() => expect(pageView().heavyHeld()).toBe(false));
};

const newLayerRows = (result: Harness) =>
  result.current.store.history.filter((entry) => entry.actionName === NEW_LAYER_ACTION);

const addedLayers = (result: Harness, baseIds: string[]) =>
  Object.values(result.current.store.layers)
    .filter((layer) => !baseIds.includes(layer.id))
    .sort((left, right) => left.order - right.order);

const firstPixel = (layer: Layer) => Array.from(readPixelSource(layer.bitmap)!.data.slice(0, 4));

const sourceName = (layer: Layer) => (layer.source as { name?: string }).name;

beforeEach(() => {
  deferreds.length = 0;
  stubPixelOffscreenCanvas();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn((source: { width: number; height: number; transferToImageBitmap?: () => PixelCarrier }) => {
      // The store's own post-publication materialisation also calls `createImageBitmap`; only the
      // paste's `immutableRaster` request is the deferred race point. The rest resolve at once. The stack-text
      // discriminator depends on that function keeping the name `immutableRaster`; renaming it makes every call resolve
      // at once and the race this file exercises is no longer set up.
      if (!new Error().stack?.includes('immutableRaster')) {
        // Waiting for accepted presentation means the renderer's conversion
        // must model real pixels too, rather than a dimension-only object.
        const pixels = readPixelSource(source);
        return Promise.resolve(
          pixels
            ? ownedBitmapFrom({ ...pixels, data: new Uint8ClampedArray(pixels.data) } as ImageData)
            : ({ width: source.width, height: source.height, close: vi.fn() } as unknown as ImageBitmap)
        );
      }
      // Snapshot the clone now, so the materialised raster carries the pixels this paste started with.
      const snapshot = source.transferToImageBitmap!();
      const bitmap: PixelCarrier = { ...snapshot, close: vi.fn() };
      return new Promise<ImageBitmap>((resolve) => {
        deferreds.push({
          startedWith: Array.from(snapshot.pixels.slice(0, 4)),
          bitmap,
          resolve: () => resolve(bitmap as unknown as ImageBitmap),
        });
      });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('first-wins in-app paste and fresh retry (PEDEC-50 / PEWORK-618)', () => {
  const baseIds = ['base'];
  const ordinary = () => ({ base: baseLayer('base', 'Layer 1', 0) });

  it('first admitted paste keeps its own pixels while an independent overlapping paste is refused', async () => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);
    expect(deferreds.map((entry) => entry.startedWith)).toEqual([RED]);
    expect(addedLayers(result, baseIds)).toEqual([]);
    await expect(b).resolves.toBe(false);
    await settle(0, a);
    await expect(a).resolves.toBe(true);
    const retry = startPaste(result, BLUE);
    expect(deferreds.map((entry) => entry.startedWith)).toEqual([RED, BLUE]);
    await settle(1, retry);
    await expect(retry).resolves.toBe(true);
  });

  it.each([
    ['red first', RED, BLUE],
    ['blue first', BLUE, RED],
  ])(
    '%s: refused overlap and fresh retry preserve both exact accepted layers and history',
    async (_label, first, second) => {
      const result = setup(ordinary());
      const a = startPaste(result, first);
      const b = startPaste(result, second);
      expect(deferreds).toHaveLength(1);
      await expect(b).resolves.toBe(false);
      await settle(0, a);
      await expect(a).resolves.toBe(true);
      const retry = startPaste(result, second);
      await settle(1, retry);
      await expect(retry).resolves.toBe(true);
      const added = addedLayers(result, baseIds);
      expect(Object.keys(result.current.store.layers)).toHaveLength(3);
      expect(added).toHaveLength(2);
      expect(result.current.store.layers.base).toBeDefined();
      expect(new Set(added.map((layer) => layer.id)).size).toBe(2);
      expect(new Set(added.map((layer) => layer.name)).size).toBe(2);
      expect(new Set(added.map((layer) => layer.order)).size).toBe(2);
      const rows = newLayerRows(result);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.layerId)).toEqual(added.map((layer) => layer.id));
      expect((added[0]!.source as { bitmap: unknown }).bitmap).toBe(deferreds[0]!.bitmap);
      expect((added[1]!.source as { bitmap: unknown }).bitmap).toBe(deferreds[1]!.bitmap);
      expect(firstPixel(added[0]!)).toEqual(first);
      expect(firstPixel(added[1]!)).toEqual(second);
      expect(deferreds.every((entry) => entry.bitmap.close.mock.calls.length === 0)).toBe(true);
    }
  );

  it('fresh retry after refusal preserves generated-label uniqueness', async () => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);
    await expect(b).resolves.toBe(false);
    await settle(0, a);
    await expect(a).resolves.toBe(true);
    const retry = startPaste(result, BLUE);
    await settle(1, retry);
    await expect(retry).resolves.toBe(true);
    const added = addedLayers(result, baseIds);
    expect(added.map(sourceName)).toEqual(['Layer 2', 'Layer 2']);
    expect(added.map((layer) => layer.name)).toEqual(['Layer 2 1', 'Layer 2 2']);
    expect(new Set(added.map((layer) => layer.name)).size).toBe(2);
  });

  it('control: sequential pastes produce the same final labels without an overlapping pair', async () => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);
    await settle(0, a);
    await expect(a).resolves.toBe(true);
    const b = startPaste(result, BLUE);
    await settle(1, b);
    await expect(b).resolves.toBe(true);

    const added = addedLayers(result, baseIds);
    expect(added.map((layer) => layer.name)).toEqual(['Layer 2 1', 'Layer 2 2']);
    expect(added.map(sourceName)).toEqual(['Layer 2', 'Layer 2']);
    expect(newLayerRows(result)).toHaveLength(2);
    expect(firstPixel(added[0]!)).toEqual(RED);
    expect(firstPixel(added[1]!)).toEqual(BLUE);
  });

  it('preserves manual duplicate labels and never reuses one for a fresh retry', async () => {
    const layers = {
      base: baseLayer('base', 'Layer 1', 0),
      dupe: baseLayer('dupe', 'Layer 1', 1),
      taken: baseLayer('taken', 'Layer 2 3', 2),
    };
    const result = setup(layers);
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);
    await expect(b).resolves.toBe(false);
    await settle(0, a);
    await expect(a).resolves.toBe(true);
    const retry = startPaste(result, BLUE);
    await settle(1, retry);
    await expect(retry).resolves.toBe(true);

    const live = result.current.store.layers;
    // The two user-made "Layer 1" layers are untouched, as is the pre-existing "Layer 2 3".
    expect(live.base!.name).toBe('Layer 1');
    expect(live.dupe!.name).toBe('Layer 1');
    expect(live.taken!.name).toBe('Layer 2 3');
    const added = addedLayers(result, ['base', 'dupe', 'taken']);
    expect(added).toHaveLength(2);
    const labels = Object.values(live).map((layer) => layer.name);
    // Duplicates that existed before the pastes are the only repeated label.
    expect(labels.filter((name) => name === 'Layer 1')).toHaveLength(2);
    expect(added.map((layer) => layer.name)).toEqual(['Layer 2 4', 'Layer 2 5']);
    expect(new Set(Object.keys(live)).size).toBe(5);
  });

  it('control: a paste whose document was replaced while materialising is refused, and the new document is unaffected', async () => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);

    const replacement = { fresh: baseLayer('fresh', 'Layer 1', 0) };
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'doc-replacement',
          history: [
            {
              id: 'baseline-2',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'fresh',
              documentSource: documentSourceOf(replacement),
            },
          ],
          historyIndex: 0,
          updates: { layers: replacement, totalSize: size, documentFrame: frame, hasImage: true },
        },
      });
    });
    const b = startPaste(result, BLUE);
    await expect(b).resolves.toBe(false);
    expect(deferreds).toHaveLength(1);
    await settle(0, a);
    // Refused, not lost: the stale paste returns false and releases the raster it materialised.
    await expect(a).resolves.toBe(false);
    expect(deferreds[0]!.bitmap.close).toHaveBeenCalledOnce();
    expect(Object.keys(result.current.store.layers)).toEqual(['fresh']);

    const fresh = startPaste(result, BLUE);
    await settle(1, fresh);
    await expect(fresh).resolves.toBe(true);
    const live = result.current.store.layers;
    expect(Object.keys(live)).toHaveLength(2);
    expect(live.fresh).toBeDefined();
    expect(newLayerRows(result)).toHaveLength(1);
    const added = addedLayers(result, ['fresh']);
    expect(firstPixel(added[0]!)).toEqual(BLUE);
    expect(result.current.store.documentId).toBe('doc-replacement');
  });
});
