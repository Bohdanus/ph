/**
 * PLACE IN: src/contexts/__tests__/useLayer.delete-cropped.reference.test.tsx (no registration needed under src/).
 *
 * Crop with Delete Cropped Pixels against an INDEPENDENT per-pixel model. The model never calls
 * delete-cropped.ts: it works in integer quarter-pixel arithmetic and decides for each raster pixel
 * whether the document area it covers has a positive overlap with the (rounded) frame. The real
 * providers (store, layers, history) are mounted; every state the model predicts is compared with
 * what the store holds: after the crop, after Undo and Redo, at every History row, with a crop row
 * or an earlier row switched off, on a second crop, and after a larger Canvas Size.
 *
 * Seeded and deterministic. DELETE_CROPPED_SEEDS=300 runs the long sweep; the default is small.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { materializeLayer } from '../materialization.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { LOCK_LAYER_ACTION, SET_LAYER_BLEND_MODE_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { defaultSettings } from '../../tools/settings.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';

// ---------------------------------------------------------------------------------------------
// seeded random
// ---------------------------------------------------------------------------------------------
function rng(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  return { next, int, pick: <T,>(items: readonly T[]): T => items[int(0, items.length - 1)]! };
}

// ---------------------------------------------------------------------------------------------
// the model: quarter pixels, integers only
// ---------------------------------------------------------------------------------------------
type Frame = { x: number; y: number; width: number; height: number };
type ModelLayer = {
  id: string;
  /** Quarter pixels. */
  q: { x: number; y: number; width: number; height: number };
  rw: number;
  rh: number;
  /** Straight RGBA with fully transparent pixels stored as zeros. */
  data: number[];
};

const quarter = (value: number) => Math.round(value * 4);
const halfUp = (value: number) => Math.floor(value + 0.5);

/** Does raster column/row `i` of `count` over [start, start + extent) have positive overlap with [from, from + span)? */
function overlaps(start: number, extent: number, count: number, i: number, from: number, span: number) {
  // Everything multiplied by `count` so that no division is needed.
  const left = start * count + i * extent;
  const right = start * count + (i + 1) * extent;
  return Math.min(right, (from + span) * count) - Math.max(left, from * count) > 0;
}

function modelTrim(layer: ModelLayer, frame: Frame): ModelLayer {
  const data = new Array<number>(layer.data.length).fill(0);
  for (let j = 0; j < layer.rh; j += 1) {
    for (let i = 0; i < layer.rw; i += 1) {
      if (
        overlaps(layer.q.x, layer.q.width, layer.rw, i, frame.x * 4, frame.width * 4) &&
        overlaps(layer.q.y, layer.q.height, layer.rh, j, frame.y * 4, frame.height * 4)
      ) {
        const at = (j * layer.rw + i) * 4;
        for (let c = 0; c < 4; c += 1) data[at + c] = layer.data[at + c]!;
      }
    }
  }
  return { ...layer, data };
}

/** Which of the model's layers reach past the frame (their whole box is not inside it). */
const reaches = (layer: ModelLayer, frame: Frame) =>
  layer.q.x < frame.x * 4 ||
  layer.q.y < frame.y * 4 ||
  layer.q.x + layer.q.width > (frame.x + frame.width) * 4 ||
  layer.q.y + layer.q.height > (frame.y + frame.height) * 4;

const sameData = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** The frame a rect commits to: edges sorted, each rounded half up, extent from the rounded edges. */
function frameOf(rect: { x1: number; y1: number; x2: number; y2: number }, origin: Frame): Frame {
  const left = halfUp(Math.min(rect.x1, rect.x2));
  const right = halfUp(Math.max(rect.x1, rect.x2));
  const top = halfUp(Math.min(rect.y1, rect.y2));
  const bottom = halfUp(Math.max(rect.y1, rect.y2));
  return { x: origin.x + left, y: origin.y + top, width: right - left, height: bottom - top };
}

// ---------------------------------------------------------------------------------------------
// the real store
// ---------------------------------------------------------------------------------------------
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
type Harness = Awaited<ReturnType<typeof mount>>;

async function mount() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  return result;
}

function pixels(width: number, height: number, random: ReturnType<typeof rng>) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    // Opaque, half transparent and fully transparent pixels, every one different.
    const kind = random.int(0, 9);
    const alpha = kind < 6 ? 255 : kind < 8 ? 100 + (index % 100) : 0;
    data.set([1 + (index % 250), 1 + ((index * 7) % 250), 1 + ((index * 13) % 250), alpha], index * 4);
  }
  return data;
}

const rasterRead = (layer: Layer) => readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
const normalised = (data: ArrayLike<number>) => Array.from(data, (v, i) => (data[i - (i % 4) + 3] === 0 ? 0 : v));

type Snapshot = Record<
  string,
  {
    name: string;
    order: number;
    visible: boolean;
    locked: boolean;
    opacity: number;
    fillOpacity: number | undefined;
    blendMode: string;
    isBedrock: boolean;
    pos: Frame;
    rw: number;
    rh: number;
    data: number[];
  }
>;

function snapshotOf(layers: LayersRecord): Snapshot {
  const out: Snapshot = {};
  for (const layer of Object.values(layers)) {
    const raster = rasterRead(layer);
    out[layer.id] = {
      name: layer.name,
      order: layer.order,
      visible: layer.visible,
      locked: layer.locked,
      opacity: layer.opacity,
      fillOpacity: layer.fillOpacity,
      blendMode: layer.blendMode,
      isBedrock: layer.isBedrock,
      pos: { ...layer.pos },
      rw: raster.width,
      rh: raster.height,
      data: normalised(raster.data),
    };
  }
  return out;
}

/** Everything but the pixels, to say what a crop must not touch. */
const attributesOf = (snapshot: Snapshot) =>
  Object.fromEntries(Object.entries(snapshot).map(([id, { data: _data, ...rest }]) => [id, rest]));

async function createLayer(
  result: Harness,
  name: string,
  pos: Frame,
  raster: { width: number; height: number },
  random: ReturnType<typeof rng>,
  isBedrock = false
) {
  const before = new Set(Object.keys(result.current.store.layers));
  const data = pixels(raster.width, raster.height, random);
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom({
          data,
          width: raster.width,
          height: raster.height,
          colorSpace: 'srgb',
        } as unknown as ImageData),
        name,
        pos: { ...pos },
        isBedrock,
        ...(isBedrock ? { size: { width: pos.width, height: pos.height } } : {}),
      } as never,
      isBedrock
    );
  });
  const id = Object.keys(result.current.store.layers).find((key) => !before.has(key))!;
  const model: ModelLayer = {
    id,
    q: { x: quarter(pos.x), y: quarter(pos.y), width: quarter(pos.width), height: quarter(pos.height) },
    rw: raster.width,
    rh: raster.height,
    data: normalised(data),
  };
  return model;
}

type Doc = { width: number; height: number };

/** A random document and its layers, in the model and in the store. */
async function buildDocument(result: Harness, random: ReturnType<typeof rng>) {
  const doc: Doc = { width: random.int(8, 40), height: random.int(8, 40) };
  const models: ModelLayer[] = [];
  models.push(
    await createLayer(
      result,
      'Background',
      { x: 0, y: 0, ...doc },
      { width: doc.width, height: doc.height },
      random,
      true
    )
  );
  const count = random.int(2, 5);
  for (let index = 0; index < count; index += 1) {
    const width = random.int(3, 30);
    const height = random.int(3, 30);
    // Offsets negative, zero or positive; a quarter of them fractional.
    const fraction = () => (random.int(0, 3) === 0 ? random.int(1, 3) / 4 : 0);
    const x = random.int(-12, doc.width + 4) + fraction();
    const y = random.int(-12, doc.height + 4) + fraction();
    // Raster density 1, 2, 1/2 (a raster smaller than its box), or something in between.
    const density = random.pick([1, 1, 2, 0.5, 1.5, 0.75]);
    const rasterWidth = Math.max(1, Math.round(width * density));
    const rasterHeight = Math.max(1, Math.round(height * density));
    models.push(
      await createLayer(
        result,
        `L${index}`,
        { x, y, width, height },
        { width: rasterWidth, height: rasterHeight },
        random
      )
    );
  }
  return { doc, models };
}

async function setPresentation(result: Harness, random: ReturnType<typeof rng>, models: ModelLayer[]) {
  const ids = models.slice(1).map(({ id }) => id);
  for (const id of ids) {
    if (random.int(0, 2) === 0) await act(async () => result.current.layers.toggleVisibility(id));
  }
  const [first, second] = ids;
  if (first) {
    await act(async () => result.current.layers.updateLayer(first, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION));
    await act(async () =>
      result.current.layers.updateLayer(first, { blendMode: 'multiply' }, SET_LAYER_BLEND_MODE_ACTION)
    );
  }
  if (second) await act(async () => result.current.layers.updateLayer(second, { locked: true }, LOCK_LAYER_ACTION));
}

async function crop(result: Harness, rect: { x1: number; y1: number; x2: number; y2: number }, deleteCropped: boolean) {
  const onRefused = vi.fn<(reason: string) => void>();
  let applied = false;
  await act(async () => {
    applied = deleteCropped
      ? result.current.layers.applyDocumentCrop(rect, 0, { deleteCropped: true, onRefused })
      : result.current.layers.applyDocumentCrop(rect, 0);
  });
  return { applied, reason: onRefused.mock.lastCall?.[0] ?? null };
}

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const frameNow = (result: Harness): Frame => ({ ...result.current.store.documentFrame! });

function randomRect(random: ReturnType<typeof rng>, frame: Frame) {
  const fraction = () => random.pick([0, 0, 0.25, 0.5, 0.75]);
  const edge = (limit: number) => random.int(-6, limit + 6) + fraction();
  if (random.int(0, 2) === 0) {
    // A big box: its edges lie near the document's own, inside and outside.
    const near = (limit: number, side: 0 | 1) =>
      (side === 0 ? random.int(-3, 3) : limit + random.int(-3, 3)) + fraction();
    return { x1: near(frame.width, 0), y1: near(frame.height, 0), x2: near(frame.width, 1), y2: near(frame.height, 1) };
  }
  return { x1: edge(frame.width), y1: edge(frame.height), x2: edge(frame.width), y2: edge(frame.height) };
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What the store must hold, as the model sees it. */
function expectModel(result: Harness, models: readonly ModelLayer[], why: string) {
  const held = snapshotOf(result.current.store.layers);
  expect(Object.keys(held).sort(), `${why}: layer ids`).toEqual(models.map(({ id }) => id).sort());
  for (const model of models) {
    const layer = held[model.id]!;
    expect({ w: layer.rw, h: layer.rh }, `${why}: raster size of ${layer.name}`).toEqual({ w: model.rw, h: model.rh });
    expect(sameData(layer.data, model.data), `${why}: pixels of ${layer.name}`).toBe(true);
    expect(
      { x: quarter(layer.pos.x), y: quarter(layer.pos.y), w: quarter(layer.pos.width), h: quarter(layer.pos.height) },
      `${why}: pos of ${layer.name}`
    ).toEqual({ x: model.q.x, y: model.q.y, w: model.q.width, h: model.q.height });
  }
}

/**
 * The durable shadow of the same history, rebuilt from scratch, must describe the same document: same frame, same
 * places, and, for a layer whose raster is one pixel per document pixel at a whole offset (the only kind the durable
 * materializer draws at the same size), the same pixels as the model.
 */
async function expectDurable(result: Harness, models: readonly ModelLayer[], why: string) {
  const { durableStatus, history, historyIndex, documentFrame } = result.current.store;
  expect(durableStatus, `${why}: durable status`).toBe('current');
  // The live shadow took every entry as written: a refused shape would be reported here, and rebuilt silently.
  expect(result.current.store.durableDiagnostics ?? [], `${why}: durable diagnostics`).toEqual([]);
  const registry = new AssetRegistry();
  const rebuilt = replayDurableDocument(
    legacyHistoryToDurable(history, { documentId: 'rebuilt', registry }).document,
    historyIndex
  );
  expect(rebuilt.frame, `${why}: durable frame`).toEqual(documentFrame);
  for (const model of models) {
    const durable = rebuilt.layers[model.id]!;
    expect(
      {
        x: quarter(durable.snapshot.pos.x),
        y: quarter(durable.snapshot.pos.y),
        w: quarter(durable.snapshot.pos.width),
        h: quarter(durable.snapshot.pos.height),
      },
      `${why}: durable pos`
    ).toEqual({ x: model.q.x, y: model.q.y, w: model.q.width, h: model.q.height });
    const whole = [model.q.x, model.q.y, model.q.width, model.q.height].every((value) => value % 4 === 0);
    if (!whole || model.rw !== model.q.width / 4 || model.rh !== model.q.height / 4) continue;
    const materialized = await materializeLayer(durable, {
      documentId: 'rebuilt',
      baselineAssetGeneration: registry.getDocumentGeneration('rebuilt'),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    const read = readPixelSource(materialized.bitmap)!;
    materialized.lease.release();
    expect({ w: read.width, h: read.height }, `${why}: durable raster size`).toEqual({ w: model.rw, h: model.rh });
    expect(sameData(normalised(read.data), model.data), `${why}: durable pixels`).toBe(true);
  }
}

const SEEDS = Number(process.env.DELETE_CROPPED_SEEDS ?? 12);

describe('crop with Delete Cropped Pixels against an independent per-pixel model', () => {
  it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))(
    'seed %i: crop, undo, redo, every row, a second crop, a larger canvas',
    async (seed) => {
      const random = rng(seed * 7919);
      const result = await mount();
      const { doc, models: initial } = await buildDocument(result, random);
      await setPresentation(result, random, initial);
      expectModel(result, initial, 'document built');
      const start = snapshotOf(result.current.store.layers);
      const startIndex = result.current.store.historyIndex;
      const startRows = result.current.store.history.length;
      // Model of every history index reached, for the jumps at the end.
      const atIndex = new Map<number, { models: ModelLayer[]; frame: Frame }>();
      atIndex.set(startIndex, { models: initial, frame: frameNow(result) });

      // ---- first crop, delete on ---------------------------------------------------------------------
      const origin = frameNow(result);
      expect(origin).toEqual({ x: 0, y: 0, ...doc });
      let rect = randomRect(random, origin);
      let next = frameOf(rect, origin);
      // A degenerate rect is refused by every crop; draw again.
      for (let tries = 0; (next.width <= 0 || next.height <= 0) && tries < 20; tries += 1) {
        rect = randomRect(random, origin);
        next = frameOf(rect, origin);
      }
      const trimmed = initial.map((layer) => (reaches(layer, next) ? modelTrim(layer, next) : layer));
      const losesSomething = trimmed.some((layer, index) => !sameData(layer.data, initial[index]!.data));
      const frameChanges =
        next.x !== origin.x || next.y !== origin.y || next.width !== doc.width || next.height !== doc.height;
      const outcome = await crop(result, rect, true);
      expect(outcome.reason, 'nothing refuses this small document').toBeNull();
      expect(outcome.applied, `rect ${JSON.stringify(rect)} frame ${JSON.stringify(next)}`).toBe(
        frameChanges || losesSomething
      );
      if (!outcome.applied) {
        expect(result.current.store.history).toHaveLength(startRows);
        expectModel(result, initial, 'a crop that changes nothing');
        return;
      }
      expect(frameNow(result)).toEqual(next);
      expectModel(result, trimmed, 'after the crop');
      await expectDurable(result, trimmed, 'after the crop');
      const after = snapshotOf(result.current.store.layers);
      // Opacity, fill, blend, lock, visibility, order and name are untouched.
      expect(attributesOf(after)).toEqual(attributesOf(start));
      expect(result.current.store.history).toHaveLength(startRows + 1);
      const cropIndex = result.current.store.historyIndex;
      atIndex.set(cropIndex, { models: trimmed, frame: next });

      // ---- undo is pixel-exact, redo agrees ----------------------------------------------------------
      await run(() => result.current.history.undo());
      expect(frameNow(result)).toEqual(origin);
      expect(snapshotOf(result.current.store.layers)).toEqual(start);
      await run(() => result.current.history.redo());
      expect(frameNow(result)).toEqual(next);
      expect(snapshotOf(result.current.store.layers)).toEqual(after);

      // ---- a larger canvas never brings the trimmed pixels back --------------------------------------
      const grown = { width: next.width + random.int(1, 6), height: next.height + random.int(1, 6) };
      const anchor = random.pick(['top-left', 'center', 'bottom-right', 'top', 'left'] as const);
      let sized = false;
      await act(async () => {
        sized = result.current.layers.applyCanvasSize(grown, anchor);
      });
      expect(sized).toBe(true);
      expectModel(result, trimmed, 'after a larger Canvas Size');
      const grownFrame = frameNow(result);
      atIndex.set(result.current.store.historyIndex, { models: trimmed, frame: grownFrame });

      // ---- edits after the crop: a layer shown, hidden and moved keeps its trim ------------------------
      let current = trimmed;
      const mover = current[random.int(1, current.length - 1)]!;
      await act(async () => result.current.layers.toggleVisibility(mover.id));
      atIndex.set(result.current.store.historyIndex, { models: current, frame: grownFrame });
      await act(async () => result.current.layers.toggleVisibility(mover.id));
      atIndex.set(result.current.store.historyIndex, { models: current, frame: grownFrame });
      const move = { x: random.int(-2, 2), y: random.int(-2, 2) };
      const moveArgs = { toolName: 'reposition', move } as unknown as ToolArgs;
      await act(async () => {
        result.current.store.currentArgs.current = moveArgs;
        result.current.layers.tempUpdateLayer({ id: mover.id, toolArgs: moveArgs });
        result.current.layers.commitDirtyTool();
      });
      // Where a move puts the layer is the Move tool's business; that it leaves the pixels and the raster size alone is this test's.
      const { pos: moved } = result.current.store.layers[mover.id]!;
      current = current.map((layer) =>
        layer.id === mover.id
          ? {
              ...layer,
              q: {
                x: quarter(moved.x),
                y: quarter(moved.y),
                width: quarter(moved.width),
                height: quarter(moved.height),
              },
            }
          : layer
      );
      atIndex.set(result.current.store.historyIndex, { models: current, frame: grownFrame });
      expectModel(result, current, 'after a layer was shown, hidden and moved');
      await expectDurable(result, current, 'after a layer was shown, hidden and moved');

      // ---- a second crop, delete on, on what is there ------------------------------------------------
      const second = randomRect(random, grownFrame);
      const secondFrame = frameOf(second, grownFrame);
      if (secondFrame.width > 0 && secondFrame.height > 0) {
        const again = current.map((layer) => (reaches(layer, secondFrame) ? modelTrim(layer, secondFrame) : layer));
        const secondLoses = again.some((layer, index) => !sameData(layer.data, current[index]!.data));
        const secondMoves =
          secondFrame.x !== grownFrame.x ||
          secondFrame.y !== grownFrame.y ||
          secondFrame.width !== grownFrame.width ||
          secondFrame.height !== grownFrame.height;
        const secondOutcome = await crop(result, second, true);
        expect(secondOutcome.applied).toBe(secondMoves || secondLoses);
        if (secondOutcome.applied) {
          expectModel(result, again, 'after a second crop');
          atIndex.set(result.current.store.historyIndex, { models: again, frame: secondFrame });
        }
      }

      // ---- every History row, in a shuffled order ----------------------------------------------------
      const indices = [...atIndex.keys()];
      for (let i = indices.length - 1; i > 0; i -= 1) {
        const j = random.int(0, i);
        [indices[i], indices[j]] = [indices[j]!, indices[i]!];
      }
      for (const index of indices) {
        const expected = atIndex.get(index)!;
        await run(() => result.current.history.resetHistoryTo(index));
        expect(result.current.store.historyIndex).toBe(index);
        expect(frameNow(result), `frame at row ${index}`).toEqual(expected.frame);
        expectModel(result, expected.models, `row ${index}`);
        await expectDurable(result, expected.models, `row ${index}`);
      }
    }
  );
});

// ---------------------------------------------------------------------------------------------
// a row switched off or on: what is then there is what the enabled rows build, in order
// ---------------------------------------------------------------------------------------------
type Row = { id: string; kind: 'crop-delete' | 'crop-keep' | 'canvas'; next: Frame };

/** The model of the document after exactly these rows, each replayed on what the earlier ones left. */
function fold(initial: readonly ModelLayer[], first: Frame, rows: readonly Row[]) {
  let layers = [...initial];
  let frame = first;
  for (const row of rows) {
    frame = row.next;
    if (row.kind === 'crop-delete')
      layers = layers.map((layer) => (reaches(layer, frame) ? modelTrim(layer, frame) : layer));
  }
  return { layers, frame };
}

async function switchRow(result: Harness, id: string) {
  await act(async () => {
    await Promise.resolve(result.current.history.toggleDisabled(id)).catch(() => undefined);
  });
}

describe('rows switched off and on', () => {
  it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))(
    'seed %i: an earlier row, or the crop itself, off and on again',
    async (seed) => {
      const random = rng(seed * 104729);
      const result = await mount();
      const { doc, models: initial } = await buildDocument(result, random);
      const first = frameNow(result);
      expect(first).toEqual({ x: 0, y: 0, ...doc });
      const rows: Row[] = [];
      // A few frame commands in a row; at least one deletes.
      const wanted = random.int(3, 5);
      for (let step = 0; rows.length < wanted && step < wanted * 6; step += 1) {
        const frame = frameNow(result);
        const kind = rows.some(({ kind: seen }) => seen === 'crop-delete')
          ? random.pick(['crop-delete', 'crop-keep', 'canvas'] as const)
          : 'crop-delete';
        if (kind === 'canvas') {
          const size = {
            width: Math.max(2, frame.width + random.int(-4, 6)),
            height: Math.max(2, frame.height + random.int(-4, 6)),
          };
          let applied = false;
          await act(async () => {
            applied = result.current.layers.applyCanvasSize(
              size,
              random.pick(['center', 'top-left', 'bottom-right'] as const)
            );
          });
          if (!applied || result.current.store.history.length === rows.length + 0) continue;
        } else {
          const rect = randomRect(random, frame);
          if (frameOf(rect, frame).width <= 0 || frameOf(rect, frame).height <= 0) continue;
          await crop(result, rect, kind === 'crop-delete');
        }
        const entry = result.current.store.history.at(-1)!;
        const next = frameNow(result);
        if (rows.at(-1)?.id === entry.id) continue; // nothing was recorded
        rows.push({ id: entry.id, kind, next });
      }
      if (rows.length < 2) return;
      const last = rows.at(-1)!;
      expect(frameNow(result)).toEqual(last.next);
      const everything = fold(initial, first, rows);
      expectModel(result, everything.layers, 'all rows on');
      expect(frameNow(result)).toEqual(everything.frame);

      for (const target of rows) {
        await switchRow(result, target.id);
        if (!result.current.store.history.find(({ id }) => id === target.id)!.disabled) continue;
        const without = fold(
          initial,
          first,
          rows.filter(({ id }) => id !== target.id)
        );
        expect(frameNow(result), `frame with ${target.kind} off`).toEqual(without.frame);
        expectModel(result, without.layers, `with ${target.kind} row off`);
        await expectDurable(result, without.layers, `with ${target.kind} row off`);
        await switchRow(result, target.id);
        expect(frameNow(result), 'frame with the row back on').toEqual(everything.frame);
        expectModel(result, everything.layers, 'with the row back on');
        await expectDurable(result, everything.layers, 'with the row back on');
      }
    }
  );
});

// ---------------------------------------------------------------------------------------------
// an earlier Image Size switched off: the crop replays on the unresized layers, and that is what
// the same crop does live on them
// ---------------------------------------------------------------------------------------------
describe('an earlier Image Size switched off', () => {
  it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))('seed %i', async (seed) => {
    const resized = await mount();
    const random = rng(seed * 15485863);
    const { doc } = await buildDocument(resized, random);
    const factor = random.pick([2, 0.5, 1.5, 3]);
    let reason: string | null = 'not run';
    await act(async () => {
      reason = resized.current.layers.applyImageSize(
        { width: Math.max(2, Math.round(doc.width * factor)), height: Math.max(2, Math.round(doc.height * factor)) },
        'nearest'
      );
    });
    expect(reason).toBeNull();
    const resizeRow = resized.current.store.history.at(-1)!;
    const big = frameNow(resized);
    let rect = randomRect(random, big);
    for (let tries = 0; tries < 20 && (frameOf(rect, big).width <= 0 || frameOf(rect, big).height <= 0); tries += 1) {
      rect = randomRect(random, big);
    }
    const target = frameOf(rect, big);
    const outcome = await crop(resized, rect, true);
    expect(outcome.reason).toBeNull();
    expect(outcome.applied).toBe(true);
    const both = snapshotOf(resized.current.store.layers);

    // The same layers, never resized, cropped live to the same frame.
    const plain = await mount();
    const again = rng(seed * 15485863);
    const rebuilt = await buildDocument(plain, again);
    expect(rebuilt.doc).toEqual(doc);
    const origin = frameNow(plain);
    const live = await crop(
      plain,
      {
        x1: target.x - origin.x,
        y1: target.y - origin.y,
        x2: target.x - origin.x + target.width,
        y2: target.y - origin.y + target.height,
      },
      true
    );
    expect(live.reason).toBeNull();
    // Anchored on the model, so that two commands which both do nothing cannot agree.
    expectModel(
      plain,
      rebuilt.models.map((layer) => (reaches(layer, target) ? modelTrim(layer, target) : layer)),
      'the unresized crop'
    );
    const expected = snapshotOf(plain.current.store.layers);
    const expectedByName = Object.fromEntries(Object.values(expected).map((layer) => [layer.name, layer]));

    await switchRow(resized, resizeRow.id);
    expect(resized.current.store.history.find(({ id }) => id === resizeRow.id)!.disabled).toBe(true);
    expect(frameNow(resized)).toEqual(target);
    const replayed = snapshotOf(resized.current.store.layers);
    expect(
      Object.values(replayed)
        .map(({ name }) => name)
        .sort()
    ).toEqual(Object.keys(expectedByName).sort());
    for (const layer of Object.values(replayed)) {
      const want = expectedByName[layer.name]!;
      expect({ ...layer, data: undefined, order: undefined }, layer.name).toEqual({
        ...want,
        data: undefined,
        order: undefined,
      });
      expect(sameData(layer.data, want.data), `pixels of ${layer.name}`).toBe(true);
    }
    // And back on: the resized crop as it was.
    await switchRow(resized, resizeRow.id);
    expect(snapshotOf(resized.current.store.layers)).toEqual(both);
  });
});

// ---------------------------------------------------------------------------------------------
// the option off: a crop is only a frame, whatever else happens
// ---------------------------------------------------------------------------------------------
describe('the option off keeps every pixel', () => {
  it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))('seed %i', async (seed) => {
    const random = rng(seed * 6700417);
    const result = await mount();
    const { models: initial } = await buildDocument(result, random);
    await setPresentation(result, random, initial);
    const start = snapshotOf(result.current.store.layers);
    const origin = frameNow(result);
    let rect = randomRect(random, origin);
    for (
      let tries = 0;
      tries < 20 && (frameOf(rect, origin).width <= 0 || frameOf(rect, origin).height <= 0);
      tries += 1
    ) {
      rect = randomRect(random, origin);
    }
    const next = frameOf(rect, origin);
    const outcome = await crop(result, rect, false);
    const moved =
      next.x !== origin.x || next.y !== origin.y || next.width !== origin.width || next.height !== origin.height;
    expect(outcome.applied).toBe(moved);
    if (!moved) return;
    expect(frameNow(result)).toEqual(next);
    expect(snapshotOf(result.current.store.layers)).toEqual(start);
    const entry = result.current.store.history.at(-1)!;
    // The entry is what it was before the option existed: two frames, nothing else.
    expect(Object.keys(entry.args as object).sort()).toEqual(['nextFrame', 'previousFrame']);
    expect(Object.keys(result.current.store.durableDocument!.history.at(-1)!.operation).sort()).toEqual([
      'kind',
      'next',
      'previous',
    ]);
    // A larger canvas shows them again: the pixels were never touched.
    let sized = false;
    await act(async () => {
      sized = result.current.layers.applyCanvasSize({ width: next.width + 5, height: next.height + 5 }, 'center');
    });
    expect(sized).toBe(true);
    expect(snapshotOf(result.current.store.layers)).toEqual(start);
    await run(() => result.current.history.undo());
    await run(() => result.current.history.undo());
    expect(frameNow(result)).toEqual(origin);
    expect(snapshotOf(result.current.store.layers)).toEqual(start);
  });
});

// ---------------------------------------------------------------------------------------------
// which layers are pixels: paint layers are trimmed, text and shape layers keep their source, and a
// shape that a raster edit turned into pixels is trimmed again by a second crop
// ---------------------------------------------------------------------------------------------
describe('paint, shape and rasterized layers', () => {
  async function documentWithPaintAndShape() {
    const result = await mount();
    const random = rng(4242);
    await createLayer(
      result,
      'Background',
      { x: 0, y: 0, width: 20, height: 16 },
      { width: 20, height: 16 },
      random,
      true
    );
    let paint: Layer | null = null;
    let shape: Layer | null = null;
    await act(async () => {
      paint = result.current.layers.createLayerFromTool({
        args: {
          ...defaultSettings.draw,
          toolName: 'draw',
          color: '#ff0000',
          lineWidth: 4,
          points: [
            { x: 2, y: 2 },
            { x: 16, y: 12 },
          ],
        } as unknown as ToolArgs,
        pos: { x: 0, y: 0, width: 18, height: 14 },
      });
    });
    await act(async () => {
      shape = result.current.layers.createLayerFromTool({
        args: {
          ...defaultSettings.shape,
          toolName: 'shape',
          figure: 'rectangle',
          color: '#000000',
          backgroundColor: null,
          rect: { x1: 0, y1: 0, x2: 20, y2: 16 },
        } as unknown as ToolArgs,
      });
    });
    return { result, paint: paint!, shape: shape! };
  }

  const durableOf = (result: Harness, id: string) =>
    replayDurableDocument(
      legacyHistoryToDurable(result.current.store.history, { documentId: 'kinds', registry: new AssetRegistry() })
        .document,
      result.current.store.historyIndex
    ).layers[id]!;

  it('trims a paint layer, leaves a shape layer as it is, and says so in the durable shadow', async () => {
    const { result, paint, shape } = await documentWithPaintAndShape();
    // The live record: the rendered one may be a step behind it.
    const live = () => result.current.store.getCurrentState().layers;
    const shapeBefore = live()[shape.id]!;
    expect(paint.source?.kind).toBe('tool');
    expect((await crop(result, { x1: 6, y1: 4, x2: 14, y2: 10 }, true)).applied).toBe(true);
    const layers = live();
    expect(layers[paint.id]!.source).toBeUndefined();
    expect(layers[shape.id]).toBe(shapeBefore);
    expect(layers[shape.id]!.source?.kind).toBe('tool');
    expect(durableOf(result, paint.id).clippedFrom?.frame).toEqual({ x: 6, y: 4, width: 8, height: 6 });
    expect(durableOf(result, shape.id).clippedFrom).toBeUndefined();
    expect(result.current.store.durableStatus).toBe('current');
  });

  it('trims what a raster edit made of a shape again on a second crop, from the layer as the first crop left it', async () => {
    const { result, shape } = await documentWithPaintAndShape();
    const args = { ...defaultSettings.invert, toolName: 'invert' } as unknown as ToolArgs;
    await act(async () => {
      result.current.store.currentArgs.current = args;
      result.current.layers.tempUpdateLayer({ id: shape.id, toolArgs: args });
      result.current.layers.commitDirtyTool();
    });
    expect(result.current.store.layers[shape.id]!.source).toBeUndefined();
    const first = { x: 4, y: 3, width: 12, height: 10 };
    const second = { x: 6, y: 5, width: 6, height: 4 };
    expect((await crop(result, { x1: 4, y1: 3, x2: 16, y2: 13 }, true)).applied).toBe(true);
    expect((await crop(result, { x1: 2, y1: 2, x2: 8, y2: 6 }, true)).applied).toBe(true);
    expect(frameNow(result)).toEqual(second);
    const durable = durableOf(result, shape.id);
    // One trim on top of another, and no operation left at either level to be applied twice.
    expect(durable.clippedFrom?.frame).toEqual(second);
    expect(durable.clippedFrom?.layer.clippedFrom?.frame).toEqual(first);
    expect(durable.operations).toEqual([]);
    expect(durable.clippedFrom?.layer.operations).toEqual([]);
    expect(durable.clippedFrom?.layer.clippedFrom?.layer.operations.length).toBeGreaterThan(0);
  });
});
