/**
 * The durable materialization of a layer must land where the live layer is, however edits that GROW it (a
 * selected-pixel move, a Smudge that carries pixels past an edge) are ordered with edits that PLACE it (a whole-layer
 * move or resize, Image Size, Delete Cropped Pixels, a canvas rotation), and with any History entry switched off
 * (PEWORK-1308). Growth depends on pixels, which the durable reducer never reads, so it keeps the later changes of
 * place beside the layer's operations (`DurablePlacement` in `durable-replay.ts`) and materialization walks both.
 * "Sample All Layers" composites read that materialized place.
 *
 * "Live" is the real store after the real commands and legacy replay; "durable" is that same history converted by
 * the adapter, replayed and materialized. The canvas is a small software one that copies pixels nearest-neighbour and
 * ignores transforms, so a rotated layer is compared by its bounds only. A rotation is not part of the random
 * timelines: legacy replay of one drops the pixels of an earlier raster edit, which is a separate matter.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { AssetRegistry, getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource, Selection } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { processorPresentationBounds } from '../presentation-evaluator.ts';
import { materializeLayer } from '../materialization.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  transferToImageBitmap() {
    return { width: this.width, height: this.height, pixels: this.data.slice(), close() {} };
  }
  getContext() {
    const canvas = { data: this.data, width: this.width, height: this.height };
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      fillStyle: '',
      filter: '',
      imageSmoothingEnabled: false,
      fillRect() {
        canvas.data.fill(255);
      },
      drawImage(source: SoftCanvas, ...at: number[]) {
        const sd = source.data ?? (source as unknown as { pixels: Uint8ClampedArray }).pixels;
        // The 3, 5 and 9 argument forms; a part of the source is drawn by Delete Cropped Pixels.
        const [sx, sy, sw, sh, x, y, width, height] =
          at.length === 8
            ? at
            : [0, 0, source.width, source.height, at[0]!, at[1]!, at[2] ?? source.width, at[3] ?? source.height];
        for (let dy = 0; dy < height; dy++)
          for (let dx = 0; dx < width; dx++) {
            const tx = Math.round(x) + dx;
            const ty = Math.round(y) + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const column = sx + Math.floor((dx * sw) / width);
            const row = sy + Math.floor((dy * sh) / height);
            if (column < 0 || row < 0 || column >= source.width || row >= source.height) continue;
            const from = (row * source.width + column) * 4;
            // Opaque-or-clear model: a clear source pixel leaves the destination alone (source-over).
            if (sd[from + 3] === 0) continue;
            canvas.data.set(sd.subarray(from, from + 4), (ty * canvas.width + tx) * 4);
          }
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData(x: number, y: number, width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
}
const asBitmap = (canvas: SoftCanvas) => canvas as unknown as BitmapSource;
const bytesOf = (source: unknown) => {
  const carrier = source as { data?: Uint8ClampedArray; pixels?: Uint8ClampedArray };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return Array.from(bytes);
};

const DOC = { width: 40, height: 40 };
const frame = documentFrameFromSize(DOC);

// ---------------------------------------------------------------- store harness
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

/** `lw` is the logical width when it is not the pixel width: 7.5 units drawn on 8 pixels. */
type Model = { x: number; y: number; w: number; h: number; px: number[]; lw?: number };

function mount(documentId: string, base: Model) {
  const source = new SoftCanvas(base.w, base.h);
  source.data.set(base.px);
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: asBitmap(source),
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: base.x, y: base.y, width: base.lw ?? base.w, height: base.h },
    presentationBounds: null,
    operations: [],
  };
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'raster',
            documentSource: { layers, size: DOC, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: DOC, documentFrame: frame, activeLayerId: 'raster', hasImage: true },
      },
    });
  });
  return hook;
}
type Hook = ReturnType<typeof mount>;

const readState = (hook: Hook) => {
  const layer = hook.result.current.store.layers.raster!;
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  // Where the layer is shown: its own place, or that of its presentation while a rotation is retained on it.
  const shown = processorPresentationBounds(layer);
  return {
    x: shown.x,
    y: shown.y,
    lw: shown.width,
    lh: shown.height,
    w: raster.width,
    h: raster.height,
    px: bytesOf(raster),
    retained: layer.operations.length > 0,
  };
};

async function durableState(hook: Hook, documentId: string) {
  const store = hook.result.current.store;
  const registry = new AssetRegistry();
  try {
    const converted = legacyHistoryToDurable(store.history.slice(0, store.historyIndex + 1), { registry, documentId });
    const doc = converted.document;
    const replay = replayDurableDocument(doc);
    const layer = replay.layers.raster;
    if (!layer) return { error: 'no layer' } as const;
    const m = await materializeLayer(layer, {
      documentId,
      baselineAssetGeneration: registry.getDocumentGeneration(documentId),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    const out = {
      x: m.bounds.x,
      y: m.bounds.y,
      w: m.bitmap.width,
      h: m.bitmap.height,
      lw: m.bounds.width,
      lh: m.bounds.height,
      px: bytesOf(m.bitmap),
    };
    m.lease.release();
    registry.shutdown();
    return out;
  } catch (error) {
    return { error: String((error as Error)?.message ?? error) } as const;
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: source.data.slice(),
    close() {},
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Point = { x: number; y: number };

async function byTool(hook: Hook, toolArgs: unknown) {
  await act(async () => {
    expect(await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: toolArgs as ToolArgs })).toBe(
      true
    );
  });
}

const move = (hook: Hook, to: Point) => byTool(hook, { toolName: 'reposition', move: to });
const resize = (hook: Hook, to: Point & { width: number; height: number }) =>
  byTool(hook, { toolName: 'reposition', resize: to });

/** Select a document rectangle and move the pixels under it, as the Move tool does: the growth of this card. */
async function movePixels(hook: Hook, rect: { x1: number; y1: number; x2: number; y2: number }, delta: Point) {
  const id = `s${hook.result.current.store.history.length}`;
  const committed = createCommittedRectangleSelection({ id, rect, imageSize: hook.result.current.store.totalSize });
  if (!committed) return false;
  act(() =>
    hook.result.current.selection.commitSelection(
      { ...committed, metadata: { featherRadius: 0 } } as Selection,
      'create'
    )
  );
  const sel = hook.result.current.store.selections.find((s) => s.id === id);
  if (!sel) return false;
  // As the gesture records it: the bounds the layer is shown at.
  const layerBounds = processorPresentationBounds(hook.result.current.store.layers.raster!);
  await byTool(hook, {
    toolName: 'reposition',
    selectionMove: {
      selectionId: id,
      selection: getSelectionProcessorSnapshot(sel, layerBounds),
      delta,
      layerBounds,
      outlineOrigin: { x: sel.pos.x + delta.x, y: sel.pos.y + delta.y },
    },
  });
  return true;
}

/** A Smudge stroke in layer pixels; carried past an edge, it grows the layer too. */
function smudge(hook: Hook, from: Point, to: Point) {
  const { layers, documentFrame } = hook.result.current.store;
  return byTool(hook, {
    toolName: 'smudge',
    algorithm: 2,
    size: 3,
    hardness: 100,
    strength: 100,
    mode: 'normal',
    points: [from, to],
    layerBounds: processorPresentationBounds(layers.raster!),
    documentBounds: { ...documentFrame! },
    clipToDocument: true,
  });
}

const imageSize = (hook: Hook, width: number, height: number) =>
  act(() => {
    expect(hook.result.current.layers.applyImageSize({ width, height }, 'nearest')).toBeNull();
  });

/** Crop to a rectangle of the current canvas, optionally turning it by `angle` or deleting what falls outside. */
const crop = (hook: Hook, rect: { x1: number; y1: number; x2: number; y2: number }, angle = 0, deleteCropped = false) =>
  act(() => {
    expect(
      hook.result.current.layers.applyDocumentCrop(rect, angle, deleteCropped ? { deleteCropped: true } : {})
    ).toBe(true);
  });

const entryIds = (hook: Hook) =>
  hook.result.current.store.history.filter((e) => e.actionName !== OPEN_DOCUMENT_ACTION).map((e) => e.id);

const toggle = (hook: Hook, id: string) =>
  act(async () => {
    await hook.result.current.history.toggleDisabled(id);
  });

/**
 * The pixels a raster shows over its layer's logical size. A resized layer keeps its live raster and is stretched when
 * drawn, while materialization renders it at the logical size.
 */
const presented = ({ px, w, h, lw, lh }: { px: number[]; w: number; h: number; lw: number; lh: number }) =>
  Array.from({ length: lw * lh }, (_, i) => {
    const from = (Math.floor((Math.floor(i / lw) * h) / lh) * w + Math.floor(((i % lw) * w) / lw)) * 4;
    return px.slice(from, from + 4).join();
  });

/** What differs between the live layer and the durable materialization, or `null`. */
async function difference(hook: Hook, documentId: string) {
  const { retained, ...live } = readState(hook);
  const durable = await durableState(hook, documentId);
  if ('error' in durable) return { error: durable.error };
  const differing: string[] = (['x', 'y', 'lw', 'lh'] as const).filter((field) => live[field] !== durable[field]);
  // A retained rotation leaves the live raster unturned while the materialized one is baked: compare bounds only.
  if (!retained && differing.length === 0 && JSON.stringify(presented(live)) !== JSON.stringify(presented(durable))) {
    differing.push('pixels');
  }
  return differing.length === 0 ? null : { differing, live: [live.x, live.y, live.lw, live.lh], durable };
}

const SOURCE = Array.from({ length: 12 }, (_, i) => [10 + i, 20, 30, 255]).flat();

/** A 4 x 3 layer at (5, 2), run through `edits`, then released. */
async function onLayer<T>(name: string, edits: (hook: Hook, documentId: string) => Promise<T>): Promise<T> {
  const documentId = `grown-${name}`;
  const hook = mount(documentId, { x: 5, y: 2, w: 4, h: 3, px: SOURCE });
  try {
    return await edits(hook, documentId);
  } finally {
    hook.unmount();
    getAssetRegistry().disposeDocument(documentId);
  }
}

/** The left column of the layer goes two pixels left, so the layer grows to (3, 2), 6 x 3. */
const growLeft = (hook: Hook) => movePixels(hook, { x1: 5, y1: 2, x2: 6, y2: 5 }, { x: -2, y: 0 });

const bounds = (hook: Hook) => {
  const { x, y, lw, lh } = readState(hook);
  return [x, y, lw, lh];
};

describe('a grown layer: live against durable materialization', () => {
  it('agrees on a growth with no later edit', () =>
    onLayer('control', async (hook, id) => {
      await growLeft(hook);
      expect(bounds(hook)).toEqual([3, 2, 6, 3]);
      expect(await difference(hook, id)).toBeNull();
    }));

  it('puts the durable layer where a later whole-layer move put it, and follows each switched-off entry', () =>
    onLayer('later-move', async (hook, id) => {
      await growLeft(hook);
      await move(hook, { x: 10, y: 20 });
      expect(bounds(hook)).toEqual([10, 20, 6, 3]);
      expect(await difference(hook, id)).toBeNull();
      for (const entry of entryIds(hook)) {
        await toggle(hook, entry);
        expect(await difference(hook, id)).toBeNull();
        await toggle(hook, entry);
      }
    }));

  it('grows again from where the layer was moved to', () =>
    onLayer('grow-move-grow', async (hook, id) => {
      await growLeft(hook);
      await move(hook, { x: 20, y: 20 });
      await movePixels(hook, { x1: 20, y1: 20, x2: 26, y2: 21 }, { x: 0, y: -3 });
      expect(bounds(hook)).toEqual([20, 17, 6, 6]);
      expect(await difference(hook, id)).toBeNull();
    }));

  it('keeps the size a later whole-layer resize set', () =>
    onLayer('later-resize', async (hook, id) => {
      await growLeft(hook);
      await resize(hook, { x: 8, y: 9, width: 12, height: 6 });
      expect(bounds(hook)).toEqual([8, 9, 12, 6]);
      expect(await difference(hook, id)).toBeNull();
    }));

  it('does the same for a Smudge that grew the layer before it was moved', () =>
    onLayer('smudge', async (hook, id) => {
      await smudge(hook, { x: 1, y: 1 }, { x: -3, y: 1 });
      expect(readState(hook).x).toBeLessThan(5);
      await move(hook, { x: 10, y: 20 });
      expect(bounds(hook).slice(0, 2)).toEqual([10, 20]);
      expect(await difference(hook, id)).toBeNull();
    }));

  it('scales the grown place and size at Image Size, and follows a move made after it', () =>
    onLayer('image-size', async (hook, id) => {
      await growLeft(hook);
      await imageSize(hook, 80, 80);
      expect(bounds(hook)).toEqual([6, 4, 12, 6]);
      expect(await difference(hook, id)).toBeNull();
      await move(hook, { x: 1, y: 1 });
      expect(await difference(hook, id)).toBeNull();
    }));

  it('trims a layer that reaches outside only because it grew', () =>
    onLayer('delete-cropped', async (hook, id) => {
      await growLeft(hook);
      // The new canvas starts at x = 4: the recorded layer (5..9) is inside it, the grown one (3..9) is not.
      await crop(hook, { x1: 4, y1: 0, x2: 30, y2: 30 }, 0, true);
      expect(readState(hook).px.slice(0, 4)).toEqual([0, 0, 0, 0]);
      expect(await difference(hook, id)).toBeNull();
      await move(hook, { x: 10, y: 20 });
      expect(await difference(hook, id)).toBeNull();
    }));

  it('turns the canvas about the place the grown layer has', () =>
    onLayer('rotate', async (hook, id) => {
      await growLeft(hook);
      await crop(hook, { x1: 0, y1: 0, x2: 40, y2: 40 }, 90);
      expect(await difference(hook, id)).toBeNull();
      await move(hook, { x: 10, y: 20 });
      expect(await difference(hook, id)).toBeNull();
    }));

  // The trim happens to a layer nothing has grown, so its own place stands; the later edit must not restore the
  // place it had when it was trimmed.
  it('keeps a later move of a layer that was trimmed before any raster edit', () =>
    onLayer('trim-move-edit', async (hook, documentId) => {
      await crop(hook, { x1: 6, y1: 0, x2: 40, y2: 40 }, 0, true);
      await move(hook, { x: 20, y: 25 });
      await movePixels(hook, { x1: 14, y1: 25, x2: 15, y2: 26 }, { x: 1, y: 0 });
      expect(bounds(hook).slice(0, 2)).toEqual([20, 25]);
      expect(await difference(hook, documentId)).toBeNull();
    }));
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One random edit of the layer, chosen among those that grow it and those that place it. */
async function randomEdit(hook: Hook, r: () => number): Promise<string> {
  const between = (low: number, high: number) => low + Math.floor(r() * (high - low + 1));
  const { layers, documentFrame, totalSize } = hook.result.current.store;
  const layer = layers.raster!;
  const { pos } = layer;
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  // Rectangles are given to the commands in canvas coordinates, which start at the frame's origin.
  const x = pos.x - documentFrame!.x;
  const y = pos.y - documentFrame!.y;
  const roll = r();
  if (roll < 0.3) {
    const x1 = x + between(0, Math.max(0, pos.width - 1));
    const y1 = y + between(0, Math.max(0, pos.height - 1));
    const rect = { x1, y1, x2: x1 + between(1, 4), y2: y1 + between(1, 4) };
    return (await movePixels(hook, rect, { x: between(-4, 4), y: between(-4, 4) })) ? 'pixels' : 'skipped';
  }
  if (roll < 0.45) {
    const from = { x: between(0, raster.width - 1), y: between(0, raster.height - 1) };
    await smudge(hook, from, { x: from.x + between(-5, 5), y: from.y + between(-5, 5) });
    return 'smudge';
  }
  if (roll < 0.68) {
    await move(hook, { x: between(1, 25), y: between(1, 25) });
    return 'move';
  }
  if (roll < 0.76) {
    await resize(hook, { x: between(1, 25), y: between(1, 25), width: between(2, 10), height: between(2, 10) });
    return 'resize';
  }
  const { width, height } = totalSize;
  if (roll < 0.84) {
    const factor = width > 40 ? 0.5 : 2;
    let refusal: string | null = null;
    act(() => {
      refusal = hook.result.current.layers.applyImageSize(
        { width: width * factor, height: height * factor },
        'nearest'
      );
    });
    return refusal === null ? 'image-size' : 'skipped';
  }
  const rect = { x1: between(0, 4), y1: between(0, 4), x2: width - between(1, 4), y2: height - between(1, 4) };
  let applied = false;
  act(() => {
    applied = hook.result.current.layers.applyDocumentCrop(rect, 0, { deleteCropped: true });
  });
  return applied ? 'delete-cropped' : 'skipped';
}

describe('a Smudge replayed once the Smudge that grew the layer is switched off (PEWORK-1575)', () => {
  const W = 8;
  const H = 6;
  /** The layer sits half off the left edge of the canvas: layer columns 0 to 3 are hidden layer data. */
  const HIDDEN = 4;
  const SOURCE_PIXELS = Array.from({ length: W * H }, (_, i) => [40 + i * 4, 250 - i * 5, i * 3, 255]).flat();
  const hiddenColumns = (px: number[]) =>
    Array.from({ length: H }, (_, row) => px.slice(row * W * 4, (row * W + HIDDEN) * 4)).flat();
  const undoRedo = async (hook: Hook) => {
    await act(async () => {
      await hook.result.current.history.undo();
    });
    await act(async () => {
      await hook.result.current.history.redo();
    });
  };

  it('writes no hidden column, live or durable, and follows switching off and on, undo and redo', async () => {
    const documentId = 'grown-smudge-size';
    const hook = mount(documentId, { x: -4, y: 10, w: W, h: H, px: SOURCE_PIXELS });
    try {
      // Out of the layer across its right side: the layer grows there and keeps its origin.
      await smudge(hook, { x: 4, y: 3 }, { x: W + 3, y: 3 });
      const growerId = entryIds(hook).at(-1)!;
      expect(readState(hook).lw).toBeGreaterThan(W);
      // Toward, and into, the hidden columns.
      await smudge(hook, { x: 6, y: 3 }, { x: 1, y: 3 });
      const grown = readState(hook);
      expect(await difference(hook, documentId)).toBeNull();

      await toggle(hook, growerId);
      const off = readState(hook);
      expect([off.w, off.h]).toEqual([W, H]);
      expect(hiddenColumns(off.px)).toEqual(hiddenColumns(SOURCE_PIXELS));
      // The later stroke still paints what is visible.
      expect(off.px).not.toEqual(SOURCE_PIXELS);
      expect(await difference(hook, documentId)).toBeNull();
      const durable = await durableState(hook, documentId);
      if ('error' in durable) throw new Error(durable.error);
      expect(hiddenColumns(durable.px)).toEqual(hiddenColumns(SOURCE_PIXELS));

      await undoRedo(hook);
      expect(readState(hook)).toEqual(off);

      await toggle(hook, growerId);
      expect(readState(hook)).toEqual(grown);
      expect(await difference(hook, documentId)).toBeNull();
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(documentId);
    }
  });

  it('replays at a fractional logical extent, live and durable alike', async () => {
    const documentId = 'grown-smudge-fraction';
    // 7.5 units across on 8 pixels, half past the right edge of the 40 unit canvas: the pixel the edge cuts is a
    // fraction of one and still visible, the three after it are hidden. A resize to 8 units is made before the stroke.
    const hook = mount(documentId, { x: 36, y: 10, w: W, h: H, lw: 7.5, px: SOURCE_PIXELS });
    const at = (px: number[], column: number) => px.slice((3 * W + column) * 4, (3 * W + column) * 4 + 4);
    try {
      await resize(hook, { x: 36, y: 10, width: W, height: H });
      const resizeId = entryIds(hook).at(-1)!;
      await smudge(hook, { x: 1, y: 3 }, { x: 5, y: 3 });
      const resized = readState(hook);
      // On 8 units the pixel after the third is wholly outside the canvas.
      expect(at(resized.px, 4)).toEqual(at(SOURCE_PIXELS, 4));
      expect(await difference(hook, documentId)).toBeNull();

      await toggle(hook, resizeId);
      const off = readState(hook);
      expect([off.w, off.h, off.lw]).toEqual([W, H, 7.5]);
      // On 7.5 units it is the pixel the edge cuts: visible in part, so the stroke paints it, and nothing past it.
      expect(at(off.px, 4)).not.toEqual(at(SOURCE_PIXELS, 4));
      for (const column of [5, 6, 7]) expect(at(off.px, column)).toEqual(at(SOURCE_PIXELS, column));
      expect(await difference(hook, documentId)).toBeNull();

      await toggle(hook, resizeId);
      expect(readState(hook)).toEqual(resized);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(documentId);
    }
  });
});

describe('random timelines of growing and placing edits', () => {
  it('lands the durable layer where the live one is, live, under every switched-off entry, and at every undo', async () => {
    const failures: unknown[] = [];
    const counts: Record<string, number> = {};
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed);
      const w = 3 + Math.floor(r() * 3);
      const h = 3 + Math.floor(r() * 3);
      const px: number[] = [];
      for (let i = 0; i < w * h; i++) px.push(...(r() < 0.75 ? [10 + i, 20 * seed, 30, 255] : [0, 0, 0, 0]));
      const documentId = `grown-random-${seed}`;
      const hook = mount(documentId, { x: 8 + Math.floor(r() * 8), y: 8 + Math.floor(r() * 8), w, h, px });
      const kinds: string[] = [];
      const compare = async (phase: string) => {
        counts.compared = (counts.compared ?? 0) + 1;
        const differs = await difference(hook, documentId);
        if (differs && failures.length < 3) failures.push({ seed, phase, kinds: [...kinds], differs });
      };
      try {
        // Every timeline starts from a growth, so what follows it always has a grown layer to place.
        const { pos } = hook.result.current.store.layers.raster!;
        await movePixels(hook, { x1: 0, y1: 0, x2: pos.x + 2, y2: DOC.height }, { x: -3, y: -2 });
        for (let step = 0; step < 4; step++) {
          kinds.push(await randomEdit(hook, r));
          counts[kinds.at(-1)!] = (counts[kinds.at(-1)!] ?? 0) + 1;
          await compare(`step ${step}`);
        }
        const ids = entryIds(hook);
        for (const [index, entry] of ids.entries()) {
          await toggle(hook, entry);
          await compare(`without entry ${index}`);
          // A second entry off at the same time.
          const other = ids[Math.floor(r() * ids.length)]!;
          if (other !== entry) {
            await toggle(hook, other);
            await compare(`without entries ${index} and ${ids.indexOf(other)}`);
            await toggle(hook, other);
          }
          await toggle(hook, entry);
        }
        for (let back = 0; back < ids.length; back++) {
          await act(async () => {
            await hook.result.current.history.undo();
          });
          await compare(`undo ${back + 1}`);
        }
        await act(async () => {
          await hook.result.current.history.redo();
        });
        await compare('redo');
      } finally {
        hook.unmount();
        getAssetRegistry().disposeDocument(documentId);
      }
    }
    expect(failures).toEqual([]);
    // The run must have exercised what it claims to.
    for (const kind of ['pixels', 'smudge', 'move', 'resize', 'image-size', 'delete-cropped'])
      expect(counts[kind] ?? 0, kind).toBeGreaterThan(1);
    expect(counts.compared).toBeGreaterThan(200);
  }, 300_000);
});
