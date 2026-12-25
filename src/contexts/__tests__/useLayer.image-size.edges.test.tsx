// Goes to: src/contexts/__tests__/useLayer.image-size.edges.test.tsx (a new file under src/, no registration needed).
//
// `Image > Image Size` through the real store, for what the first suite leaves out: a drafted Filter Gallery
// stack, an unfinished selection, the layers' presentation caches, a new selection after the old one was
// cleared, and the whole timeline against an independent model. The model knows the rule from the
// documentation of `resizeOrigin` and exact rational rounding, not the code that applies them: every seeded
// timeline is built, then replayed with a seeded subset of its entries switched off, and the frame and the
// place of every layer must be what the model says.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { CANVAS_ANCHORS, type CanvasAnchor } from '../canvas-size.ts';
import type { Layer } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';

const DOC = { width: 7, height: 5 };
type Frame = { x: number; y: number; width: number; height: number };

function pattern(width: number, height: number, seed: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([seed + index, 255 - index, index * 3, index % 3 === 0 ? 128 : 255], index * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

/** A 7x5 photo Background and a 5x4 layer that hangs 3 pixels off the left edge of the frame. */
const unmounts = new WeakMap<object, () => void>();

async function setup() {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  unmounts.set(result, unmount);
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: pattern(7, 5, 1), name: 'photo', size: { ...DOC }, isBedrock: true },
      true
    );
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({
      bitmap: pattern(5, 4, 100),
      name: 'offset',
      pos: { x: -3, y: 2, width: 5, height: 4 },
      isBedrock: false,
    });
  });
  return result;
}
type Harness = Awaited<ReturnType<typeof setup>>;

const imageSize = async (result: Harness, width: number, height: number, method: 'nearest' | 'smooth' = 'nearest') => {
  let refusal: string | null = 'not run';
  await act(async () => {
    refusal = result.current.layers.applyImageSize({ width, height }, method);
  });
  return refusal as string | null;
};
const canvasSize = (result: Harness, width: number, height: number, anchor: CanvasAnchor) =>
  act(async () => {
    result.current.layers.applyCanvasSize({ width, height }, anchor);
  });
const crop = (result: Harness, x1: number, y1: number, x2: number, y2: number) =>
  act(async () => {
    result.current.layers.applyDocumentCrop({ x1, y1, x2, y2 });
  });
const move = (result: Harness, x: number, y: number) =>
  act(async () => {
    const toolArgs = { toolName: 'reposition', move: { x, y } } as unknown as ToolArgs;
    result.current.store.currentArgs.current = toolArgs;
    result.current.layers.tempUpdateLayer({ id: result.current.store.activeLayerId!, toolArgs });
    result.current.layers.commitDirtyTool();
  });
const toggle = (result: Harness, id: string) =>
  act(async () => {
    await Promise.resolve(result.current.history.toggleDisabled(id)).catch(() => undefined);
  });
const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('applyImageSize edges', () => {
  it('discards a Filter Gallery draft instead of counting it as an edit that blocks the resize', async () => {
    const result = await setup();
    const layerId = result.current.store.activeLayerId!;
    const base = result.current.store.layers[layerId]!;
    // The draft's preview holds an editable operation, which would refuse Image Size if it counted as staged.
    const draft = {
      layer: { ...base, operations: [{ kind: 'filter', args: { toolName: 'filter' } }] } as unknown as Layer,
      baseLayer: base,
      toolArgs: { toolName: 'filter' } as unknown as ToolArgs,
    };
    act(() => {
      result.current.store.previewLayers.current[layerId] = draft;
    });
    const discard = vi.fn(() => {
      delete result.current.store.previewLayers.current[layerId];
    });
    const unregister = registerFilterGalleryDraftOwner({ preview: () => draft, discard });
    try {
      expect(await imageSize(result, 14, 10)).toBeNull();
    } finally {
      unregister();
    }
    expect(discard).toHaveBeenCalledOnce();
    expect(result.current.store.totalSize).toEqual({ width: 14, height: 10 });
    expect(Object.values(result.current.store.layers).every((layer) => layer.operations.length === 0)).toBe(true);
    expect(Object.keys(result.current.store.previewLayers.current)).toEqual([]);
  });

  it.each([
    [10, 8],
    [4, 3],
    [13, 9],
    [2, 2],
    [21, 5],
    [7, 11],
  ])('gives every layer, pixel for pixel, the nearest source pixel at 7 x 5 to %i x %i', async (width, height) => {
    const result = await setup();
    expect(await imageSize(result, width, height, 'nearest')).toBeNull();
    const sources: Record<string, { w: number; h: number; seed: number }> = {
      photo: { w: 7, h: 5, seed: 1 },
      offset: { w: 5, h: 4, seed: 100 },
    };
    for (const layer of Object.values(result.current.store.layers)) {
      const source = sources[layer.name.split(' ')[0]!]!;
      const original = readPixelSource(pattern(source.w, source.h, source.seed))!;
      const made = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
      expect([made.width, made.height], layer.name).toEqual([layer.pos.width, layer.pos.height]);
      for (let y = 0; y < made.height; y += 1) {
        for (let x = 0; x < made.width; x += 1) {
          // The centre of each new pixel, mapped back onto the old raster and floored, in exact integers.
          const sx = Math.floor(((2 * x + 1) * source.w) / (2 * made.width));
          const sy = Math.floor(((2 * y + 1) * source.h) / (2 * made.height));
          const at = (y * made.width + x) * 4;
          const from = (sy * original.width + sx) * 4;
          expect(Array.from(made.data.slice(at, at + 4)), `${layer.name} ${x},${y}`).toEqual(
            Array.from(original.data.slice(from, from + 4))
          );
        }
      }
    }
  });

  it('refuses, and throws nothing, once the store it belongs to is gone', async () => {
    const result = await setup();
    const frame = result.current.store.documentFrame;
    unmounts.get(result)!();
    expect(await imageSize(result, 14, 10)).toMatch(/could not be resized now/);
    expect(result.current.store.documentFrame).toBe(frame);
  });

  it('drops an unfinished selection with the resize, since its points were in the old coordinates', async () => {
    const result = await setup();
    act(() => {
      result.current.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'polygonal-lasso' } });
    });
    expect(result.current.store.selectionDraft.status).toBe('draft');
    expect(await imageSize(result, 14, 10)).toBeNull();
    expect(result.current.store.selectionDraft).toEqual({ status: 'idle' });
  });

  it('hands every resized layer to the presentation scope, which replaces the raster both fields shared with its own cache', async () => {
    const result = await setup();
    expect(await imageSize(result, 14, 10)).toBeNull();
    await settle();
    const promoted = Object.values(result.current.store.layers);
    expect(promoted).toHaveLength(2);
    for (const layer of promoted) {
      expect(layer.bitmap, layer.name).not.toBe(layer.tmpCanvas);
      const pixels = readPixelSource(layer.bitmap)!;
      expect([pixels.width, pixels.height]).toEqual([layer.pos.width, layer.pos.height]);
    }
  });

  it('keeps the durable history and the legacy one in step over a selection made after the old one was cleared', async () => {
    const result = await setup();
    act(() => result.current.selection.selectAll());
    expect(result.current.store.selections).toHaveLength(1);
    expect(await imageSize(result, 14, 10)).toBeNull();
    expect(result.current.store.selections).toHaveLength(0);
    act(() => result.current.selection.selectAll());
    const { store } = result.current;
    expect(store.selections).toHaveLength(1);
    const live = replayDurableDocument(store.durableDocument!).selections.selections;
    const rebuilt = replayDurableDocument(
      legacyHistoryToDurable(store.history, { documentId: 'rebuilt', registry: new AssetRegistry() }).document
    ).selections.selections;
    expect(live).toHaveLength(1);
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt.map(({ id }) => id)).toEqual(live.map(({ id }) => id));
    // Undo walks back over the new selection and the resize in turn, and ends where the first selection stood.
    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.selections).toHaveLength(0);
    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.selections).toHaveLength(1);
    expect(result.current.store.totalSize).toEqual(DOC);
  });
});

/* ---------------------------------------------------------------------------------------------------------
 * The independent model. The rule, from the documentation of `resizeOrigin`: an Image Size entry scales the
 * layers from the frame it recorded, unless that frame is where an earlier Image Size that is switched off
 * would have ended; the pixels were then never scaled to it, so the frame that switched-off resize started
 * from counts instead. A switched-off Crop changes no pixels, so a frame it recorded still holds. The note of
 * a switched-off resize is forgotten at the next frame change that is switched on.
 * ------------------------------------------------------------------------------------------------------- */
const roundHalfUp = (numerator: bigint, denominator: bigint): bigint => {
  const doubled = 2n * numerator + denominator;
  const twice = 2n * denominator;
  let quotient = doubled / twice;
  if (doubled % twice !== 0n && doubled < 0n !== twice < 0n) quotient -= 1n;
  return quotient;
};
const span = (start: number, length: number, origin: number, from: number, to: number): [number, number] => {
  const first = roundHalfUp(BigInt(start - origin) * BigInt(to), BigInt(from));
  const last = roundHalfUp(BigInt(start + length - origin) * BigInt(to), BigInt(from));
  return [origin + Number(first), Math.max(1, Number(last - first))];
};
type Entry = {
  kind: 'frame' | 'image' | 'move';
  off: boolean;
  previous?: Frame;
  next?: Frame;
  move?: { x: number; y: number };
};
const sameFrame = (a: Frame, b: Frame) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function modelOrigin(entries: Entry[], index: number, previous: Frame): Frame {
  for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
    const entry = entries[earlier]!;
    if ((entry.kind === 'frame' || entry.kind === 'image') && entry.next && sameFrame(entry.next, previous)) {
      return entry.kind === 'image' && entry.off ? modelOrigin(entries, earlier, entry.previous!) : previous;
    }
  }
  return previous;
}

function model(entries: Entry[]) {
  let frame: Frame = { x: 0, y: 0, ...DOC };
  const layers: Frame[] = [
    { x: 0, y: 0, ...DOC },
    { x: -3, y: 2, width: 5, height: 4 },
  ];
  entries.forEach((entry, index) => {
    if (entry.off) return;
    if (entry.kind === 'move') {
      layers[1]!.x = entry.move!.x;
      layers[1]!.y = entry.move!.y;
      return;
    }
    if (entry.kind === 'image') {
      const origin = modelOrigin(entries, index, entry.previous!);
      for (const layer of layers) {
        [layer.x, layer.width] = span(layer.x, layer.width, origin.x, origin.width, entry.next!.width);
        [layer.y, layer.height] = span(layer.y, layer.height, origin.y, origin.height, entry.next!.height);
      }
    }
    frame = { ...entry.next! };
  });
  return { frame, layers };
}

function entriesOf(result: Harness): Entry[] {
  const entries: Entry[] = [];
  for (const item of result.current.store.history) {
    const args = item.args as
      | {
          previousFrame?: Frame;
          nextFrame?: Frame;
          resample?: string;
          move?: { x: number; y: number };
          toolName?: string;
        }
      | undefined;
    if (item.actionName === 'set document frame' && args?.nextFrame) {
      entries.push({
        kind: args.resample ? 'image' : 'frame',
        off: Boolean(item.disabled),
        previous: args.previousFrame,
        next: args.nextFrame,
      });
    } else if (args?.toolName === 'reposition' && args.move) {
      entries.push({ kind: 'move', off: Boolean(item.disabled), move: args.move });
    }
  }
  return entries;
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (random: () => number, low: number, high: number) => low + Math.floor(random() * (high - low + 1));

type Op =
  | ['crop', number, number, number, number]
  | ['canvas', number, number, CanvasAnchor]
  | ['image', number, number]
  | ['move', number, number];

function timeline(seed: number): Op[] {
  const random = seeded(seed);
  const ops: Op[] = [];
  const count = between(random, 4, 7);
  while (ops.length < count) {
    const pick = random();
    if (pick < 0.25)
      ops.push(['canvas', between(random, 2, 18), between(random, 2, 14), CANVAS_ANCHORS[between(random, 0, 8)]!]);
    else if (pick < 0.6) ops.push(['image', between(random, 2, 28), between(random, 2, 22)]);
    else if (pick < 0.85) {
      const x = between(random, -2, 6);
      const y = between(random, -2, 5);
      ops.push(['crop', x, y, x + between(random, 2, 10), y + between(random, 2, 8)]);
    } else ops.push(['move', between(random, -3, 3), between(random, -3, 3)]);
  }
  return ops;
}

async function build(ops: Op[]) {
  const result = await setup();
  const ids: string[] = [];
  for (const op of ops) {
    const before = result.current.store.history.length;
    if (op[0] === 'crop') await crop(result, op[1], op[2], op[3], op[4]);
    else if (op[0] === 'canvas') await canvasSize(result, op[1], op[2], op[3]);
    else if (op[0] === 'image') await imageSize(result, op[1], op[2]);
    else await move(result, op[1], op[2]);
    if (result.current.store.history.length > before) ids.push(result.current.store.history.at(-1)!.id);
  }
  return { result, ids };
}

const placesOf = (result: Harness) =>
  Object.values(result.current.store.layers).map(({ pos }) => ({
    x: pos.x,
    y: pos.y,
    width: pos.width,
    height: pos.height,
  }));

/** The durable replays of the store: the live shadow and one rebuilt from the legacy rows. They hold no layer ids in common with another run. */
function durableViews(result: Harness) {
  const { durableDocument, history } = result.current.store;
  if (!durableDocument) return [];
  const replayed = [
    replayDurableDocument(durableDocument),
    replayDurableDocument(
      legacyHistoryToDurable(history, { documentId: 'rebuilt', registry: new AssetRegistry() }).document
    ),
  ];
  return replayed.map((durable) => ({
    frame: { ...durable.frame },
    places: Object.values(durable.layers).map(({ snapshot: { pos } }) => ({
      x: pos.x,
      y: pos.y,
      width: pos.width,
      height: pos.height,
    })),
  }));
}
function expectDurableAgrees(result: Harness, label: string) {
  for (const durable of durableViews(result)) {
    expect(durable.frame, label).toEqual(result.current.store.documentFrame);
    expect(durable.places, label).toEqual(placesOf(result));
  }
}

describe('Image Size in a timeline, against an independent model', () => {
  it('replays the hand-made case where a crop that is on ends the note of a resize that is off', async () => {
    // Image Size A (off), Crop K1 (on), Crop K2 back to A's frame (off), then Image Size B from that frame.
    const result = await setup();
    await imageSize(result, 14, 10);
    await crop(result, 2, 1, 12, 8);
    await crop(result, -2, -1, 12, 9);
    await imageSize(result, 21, 15);
    const entries = entriesOf(result);
    expect(entries.map(({ kind }) => kind)).toEqual(['image', 'frame', 'frame', 'image']);
    // K2 ends exactly where A did, and B starts from there: the case the note of A could wrongly claim.
    expect(entries[2]!.next).toEqual(entries[0]!.next);
    expect(entries[3]!.previous).toEqual(entries[0]!.next);
    const ids = result.current.store.history.slice(-4).map(({ id }) => id);
    await toggle(result, ids[0]!);
    await toggle(result, ids[2]!);
    expect(result.current.store.history.slice(-4).map(({ disabled }) => Boolean(disabled))).toEqual([
      true,
      false,
      true,
      false,
    ]);
    const wanted = model(entriesOf(result));
    expect(result.current.store.documentFrame).toEqual(wanted.frame);
    expect(placesOf(result)).toEqual(wanted.layers);
    expect(durableViews(result)).toHaveLength(2);
    expectDurableAgrees(result, 'hand-made case');
  });

  it.each(Array.from({ length: 40 }, (_, index) => 5000 + index))(
    'seed %i: every sampled subset of switched-off entries gives the model its frame and its places',
    async (seed) => {
      const ops = timeline(seed);
      const probe = await build(ops);
      const total = probe.ids.length;
      const random = seeded(seed * 13);
      const masks = new Set<number>([0, (1 << total) - 1]);
      while (masks.size < Math.min(1 << total, 8)) masks.add(between(random, 0, (1 << total) - 1));
      for (const mask of masks) {
        const { result, ids } = await build(ops);
        for (const id of ids.filter((_, index) => (mask >> index) & 1)) await toggle(result, id);
        const wanted = model(entriesOf(result));
        const label = `mask ${mask.toString(2).padStart(total, '0')} of ${JSON.stringify(ops)}`;
        expect(result.current.store.documentFrame, label).toEqual(wanted.frame);
        expect(placesOf(result), label).toEqual(wanted.layers);
        expectDurableAgrees(result, label);
      }
    },
    120_000
  );
});
