import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { BitmapSource, SelectionClipboard } from '../general-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * Two in-app pastes into one document, both started before either publishes (PEWORK-618).
 *
 * `pasteSelectionClipboard` picks the "Layer N" source name from the layer list it sees BEFORE it
 * awaits `createLayerFromBitmap`, and `createLayerFromBitmap` awaits the raster materialisation and
 * only then rebases the append against the live layers. So two overlapping pastes hand the factory
 * the SAME source name. What a layer is finally called is decided later, by
 * `deriveLayerNameAndOrder` against the live layer set inside the append, which appends the order
 * and bumps it until the label is unused.
 *
 * The real store, the real `useLayers` and the real clipboard caller run here; only the
 * materialisation (`createImageBitmap`) is a deferred fixture the test resolves explicitly.
 * Nothing uses a timer.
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
        return Promise.resolve({
          width: source.width,
          height: source.height,
          close: vi.fn(),
        } as unknown as ImageBitmap);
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

describe('overlapping in-app pastes into one document (PEWORK-618)', () => {
  const baseIds = ['base'];
  const ordinary = () => ({ base: baseLayer('base', 'Layer 1', 0) });

  it('materialises each paste from its own clipboard pixels, and both are in flight together', async () => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);

    expect(deferreds.map((entry) => entry.startedWith)).toEqual([RED, BLUE]);
    expect(addedLayers(result, baseIds)).toEqual([]);

    await settle(0);
    await settle(1);
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
  });

  it.each([
    ['B settles before A', [1, 0]],
    ['A settles before B (control order)', [0, 1]],
  ])('%s: both appends are accepted, no append is lost, and the labels stay distinct', async (_label, order) => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);
    const deferredRasterRequests = deferreds.length;
    expect(deferredRasterRequests).toBe(2);

    for (const index of order) await settle(index);
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);

    const added = addedLayers(result, baseIds);
    // No lost append: the base layer plus both pastes remain.
    expect(Object.keys(result.current.store.layers)).toHaveLength(3);
    expect(added).toHaveLength(2);
    expect(result.current.store.layers.base).toBeDefined();
    // Both accepted layers have distinct identities, labels and orders.
    expect(new Set(added.map((layer) => layer.id)).size).toBe(2);
    expect(new Set(added.map((layer) => layer.name)).size).toBe(2);
    expect(new Set(added.map((layer) => layer.order)).size).toBe(2);
    // Two history rows, each naming its own layer, in append order.
    const rows = newLayerRows(result);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.layerId)).toEqual(added.map((layer) => layer.id));
    // Each paste kept its own pixels, whichever settled first.
    const redLayer = added.find((layer) => layer.bitmap === deferreds[0]!.bitmap)!;
    const blueLayer = added.find((layer) => layer.bitmap === deferreds[1]!.bitmap)!;
    expect(firstPixel(redLayer)).toEqual(RED);
    expect(firstPixel(blueLayer)).toEqual(BLUE);
    // The layer that settled first is appended first.
    expect(added[0]!.bitmap).toBe(deferreds[order[0]!]!.bitmap);
    expect(deferreds.every((entry) => entry.bitmap.close.mock.calls.length === 0)).toBe(true);
  });

  it('documents: both pastes hand the factory the same source name, but the final labels are made unique at append', async () => {
    const result = setup(ordinary());
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);
    await settle(1);
    await settle(0);
    await Promise.all([a, b]);

    const added = addedLayers(result, baseIds);
    // Observed: the name computed BEFORE the await is identical for A and B ("Layer 2": max + 1 over
    // the one existing "Layer 1")...
    expect(added.map(sourceName)).toEqual(['Layer 2', 'Layer 2']);
    // ...but the persisted label is derived from the LIVE layer set at append time, so the later append
    // sees the earlier one and the labels differ. Label is not identity: the ids are what the history rows hold.
    expect(added.map((layer) => layer.name)).toEqual(['Layer 2 1', 'Layer 2 2']);
    expect(new Set(added.map((layer) => layer.name)).size).toBe(2);
  });

  it('control: sequential pastes produce the same final labels as the overlapping pair', async () => {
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

  it('preserves manual duplicate labels and never reuses one for an overlapping paste', async () => {
    const layers = {
      base: baseLayer('base', 'Layer 1', 0),
      dupe: baseLayer('dupe', 'Layer 1', 1),
      taken: baseLayer('taken', 'Layer 2 3', 2),
    };
    const result = setup(layers);
    const a = startPaste(result, RED);
    const b = startPaste(result, BLUE);
    await settle(1);
    await settle(0);
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);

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

    await settle(0);
    // Refused, not lost: the stale paste returns false and releases the raster it materialised.
    await expect(a).resolves.toBe(false);
    expect(deferreds[0]!.bitmap.close).toHaveBeenCalledOnce();
    expect(Object.keys(result.current.store.layers)).toEqual(['fresh']);

    await settle(1);
    await expect(b).resolves.toBe(true);
    const live = result.current.store.layers;
    expect(Object.keys(live)).toHaveLength(2);
    expect(live.fresh).toBeDefined();
    expect(newLayerRows(result)).toHaveLength(1);
    const added = addedLayers(result, ['fresh']);
    expect(firstPixel(added[0]!)).toEqual(BLUE);
    expect(result.current.store.documentId).toBe('doc-replacement');
  });
});
