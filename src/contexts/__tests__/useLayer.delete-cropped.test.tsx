import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../useHistory.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { materializeLayer } from '../materialization.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { defaultSettings } from '../../tools/settings.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { LOCK_LAYER_ACTION, OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { Pos } from '../general-types.ts';

/** Crop with Delete Cropped Pixels on, through the real store: one entry trims every raster layer, or nothing changes. */
const DOC = { width: 8, height: 6 };
/** The crop rectangle every test draws, and the frame it commits. */
const RECT = { x1: 2, y1: 1, x2: 7, y2: 5 };
const FRAME = { x: 2, y: 1, width: 5, height: 4 };

function pattern(width: number, height: number, seed: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([(seed + index) % 256, 255 - (index % 256), (index * 3) % 256, index % 3 === 0 ? 128 : 255], index * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
}

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    owner: useEditorWorkspace(),
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
  };
}

/** Name, place and raster size. `double` holds two raster pixels per document pixel; `fraction` sits between them. */
const PLACED: readonly [string, Pos, { width: number; height: number }?][] = [
  ['offset', { x: -3, y: 2, width: 7, height: 4 }],
  ['double', { x: 5, y: -1, width: 4, height: 4 }, { width: 8, height: 8 }],
  ['fraction', { x: 1.5, y: 3.25, width: 4, height: 4 }],
  ['hidden', { x: 5, y: 3, width: 4, height: 4 }],
  ['locked', { x: 0, y: 0, width: 4, height: 3 }],
  ['inside', { x: 3, y: 2, width: 2, height: 2 }],
  ['outside', { x: 20, y: 20, width: 3, height: 3 }],
];

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <StoreProvider>
    <WorkspaceProvider>{children}</WorkspaceProvider>
  </StoreProvider>
);

async function setup() {
  const { result } = renderHook(useHarness, { wrapper });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: pattern(DOC.width, DOC.height, 1), name: 'Background', size: { ...DOC }, isBedrock: true },
      true
    );
  });
  for (const [index, [name, pos, size = pos]] of PLACED.entries()) {
    await act(async () => {
      await result.current.layers.createLayerFromBitmap({
        bitmap: pattern(size.width, size.height, 20 * (index + 1)),
        name,
        pos: { ...pos },
        isBedrock: false,
      });
    });
  }
  await act(async () => {
    result.current.layers.toggleVisibility(named(result, 'hidden').id);
  });
  await act(async () => {
    result.current.layers.updateLayer(named(result, 'locked').id, { locked: true }, LOCK_LAYER_ACTION);
  });
  return result;
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** The store appends a number to the name it is given. */
const named = (result: Harness, name: string): Layer =>
  Object.values(result.current.store.layers).find((layer) => layer.name.startsWith(`${name} `))!;

const rasterOf = (layer: Layer) => readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;

/** A canvas stores no colour for a fully transparent pixel; the fixture does, so it is dropped before comparing. */
function painted(data: ArrayLike<number>): number[] {
  return Array.from(data, (value, index) => (data[index - (index % 4) + 3] === 0 ? 0 : value));
}

/** Everything a user can tell about the layers: records without caches, and the pixels themselves. */
function visibleState(layers: LayersRecord) {
  return Object.values(layers).map((layer) => {
    const { id, name, order, visible, opacity, fillOpacity, blendMode, locked, isBedrock, pos } = layer;
    const pixels = rasterOf(layer);
    return {
      ...{ id, name, order, visible, opacity, fillOpacity, blendMode, locked, isBedrock, pos },
      raster: [pixels.width, pixels.height, ...painted(pixels.data)],
    };
  });
}

/**
 * The raster a layer must hold after a trim to `frame`, worked out per pixel rather than with the
 * code under test: a raster pixel stays exactly when the document area it covers touches the frame.
 */
function trimmed(layer: Layer, frame: Pos): number[] {
  const { width, height, ...pixels } = rasterOf(layer);
  const data = painted(pixels.data);
  const sx = width / layer.pos.width;
  const sy = height / layer.pos.height;
  const out = new Array<number>(data.length).fill(0);
  for (let j = 0; j < height; j += 1) {
    for (let i = 0; i < width; i += 1) {
      const inX = layer.pos.x + (i + 1) / sx > frame.x && layer.pos.x + i / sx < frame.x + frame.width;
      const inY = layer.pos.y + (j + 1) / sy > frame.y && layer.pos.y + j / sy < frame.y + frame.height;
      const at = (j * width + i) * 4;
      if (inX && inY) for (let channel = 0; channel < 4; channel += 1) out[at + channel] = data[at + channel]!;
    }
  }
  return [width, height, ...out];
}

const pixelsOf = (layers: LayersRecord) => visibleState(layers).map(({ raster }) => raster);

async function crop(
  result: Harness,
  rect = RECT,
  { deleteCropped = true, angle = 0 }: { deleteCropped?: boolean; angle?: number } = {}
) {
  const onRefused = vi.fn<(reason: string) => void>();
  let applied = false;
  await act(async () => {
    applied = deleteCropped
      ? result.current.layers.applyDocumentCrop(rect, angle, { deleteCropped: true, onRefused })
      : result.current.layers.applyDocumentCrop(rect, angle);
  });
  return { applied, reason: onRefused.mock.lastCall?.[0] ?? null };
}

/** A crop back over the whole original document, in the canvas coordinates of the cropped one. */
const expand = (result: Harness) => {
  const { x, y } = result.current.store.documentFrame!;
  return crop(result, { x1: -x, y1: -y, x2: DOC.width - x, y2: DOC.height - y }, { deleteCropped: false });
};

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });
const undo = (result: Harness) => run(() => result.current.history.undo());
const redo = (result: Harness) => run(() => result.current.history.redo());
const toggle = (result: Harness, id: string) =>
  act(async () => {
    await Promise.resolve(result.current.history.toggleDisabled(id)).catch(() => undefined);
  });

const edit = (result: Harness, id: string, toolArgs: unknown) =>
  act(async () => {
    const args = toolArgs as ToolArgs;
    result.current.store.currentArgs.current = args;
    result.current.layers.tempUpdateLayer({ id, toolArgs: args });
    result.current.layers.commitDirtyTool();
  });
const LEVELS = { ...defaultSettings.levels, toolName: 'levels', brightness: 120 };

const addShape = (result: Harness) =>
  act(async () => {
    result.current.layers.createLayerFromTool({
      args: {
        ...defaultSettings.shape,
        toolName: 'shape',
        figure: 'rectangle',
        color: '#000000',
        backgroundColor: null,
        rect: { x1: 0, y1: 0, x2: 8, y2: 6 },
      } as unknown as ToolArgs,
    });
  });
const shapeLayer = (result: Harness) =>
  Object.values(result.current.store.layers).find((layer) => layer.source?.kind === 'tool')!;

/** Legacy replay, the live durable shadow and a conversion from scratch must describe one document. */
async function expectDurableParity(result: Harness) {
  const { durableStatus, durableDocument, layers, documentFrame, history, historyIndex } = result.current.store;
  expect(durableStatus).toBe('current');
  expect(replayDurableDocument(durableDocument!).frame).toEqual(documentFrame);
  const registry = new AssetRegistry();
  const rebuilt = replayDurableDocument(
    legacyHistoryToDurable(history, { documentId: 'rebuilt', registry }).document,
    historyIndex
  );
  expect(rebuilt.frame).toEqual(documentFrame);
  expect(Object.values(rebuilt.layers).map(({ snapshot }) => snapshot.pos)).toEqual(
    Object.values(layers).map(({ pos }) => pos)
  );
  for (const layer of Object.values(layers)) {
    // Durable materialization draws an image raster at the layer's own size, with or without a crop
    // and also before an Image Size, so the denser layer has no pixel counterpart there. A text or
    // shape layer is not rasterized here.
    if (layer.source?.kind === 'tool' || layer.name.startsWith('double ')) continue;
    const materialized = await materializeLayer(rebuilt.layers[layer.id]!, {
      documentId: 'rebuilt',
      baselineAssetGeneration: registry.getDocumentGeneration('rebuilt'),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    expect([...readPixelSource(materialized.bitmap)!.data], layer.name).toEqual([...rasterOf(layer).data]);
    materialized.lease.release();
  }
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
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('crop with Delete Cropped Pixels on', () => {
  it('trims every raster layer in one entry, hidden, locked and Background included', async () => {
    const result = await setup();
    const { layers: before, history } = result.current.store;
    const expected = Object.values(before).map((layer) => trimmed(layer, FRAME));

    expect(await crop(result)).toEqual({ applied: true, reason: null });

    const { store } = result.current;
    expect(store.documentFrame).toEqual(FRAME);
    expect(store.history).toHaveLength(history.length + 1);
    expect(store.history.at(-1)!.args).toEqual({
      previousFrame: { x: 0, y: 0, ...DOC },
      nextFrame: FRAME,
      deleteCropped: true,
    });
    expect(getHistoryItemTitle(store.history.at(-1)!)).toBe('crop');
    expect(pixelsOf(store.layers)).toEqual(expected);
    // Both raster fields are replaced: a move or a filter draws `bitmap` after dropping `tmpCanvas`.
    for (const name of ['Background', 'offset', 'double', 'fraction', 'hidden', 'locked', 'outside']) {
      const layer = named(result, name);
      expect(layer.source, name).toBeUndefined();
      expect([...readPixelSource(layer.bitmap)!.data], name).toEqual([...rasterOf(layer).data]);
      expect(layer.pos, name).toEqual(before[layer.id]!.pos);
    }
    expect(named(result, 'hidden').visible).toBe(false);
    expect(named(result, 'locked').locked).toBe(true);
    expect(named(result, 'inside')).toBe(
      Object.values(before).find((layer) => layer.id === named(result, 'inside').id)
    );
    expect(rasterOf(named(result, 'outside')).data.every((value) => value === 0)).toBe(true);
    // The case is not vacuous: something was kept and something was lost on the 2x and fractional layers.
    for (const name of ['double', 'fraction']) {
      const alpha = rasterOf(named(result, name)).data.filter((_, index) => index % 4 === 3);
      expect(
        alpha.some((value) => value > 0),
        name
      ).toBe(true);
      expect(
        alpha.some((value) => value === 0),
        name
      ).toBe(true);
    }
  });

  it('keeps the trimmed pixels when the canvas is expanded again', async () => {
    const result = await setup();
    await crop(result);
    const after = pixelsOf(result.current.store.layers);
    const layers = result.current.store.layers;

    expect((await expand(result)).applied).toBe(true);

    expect(result.current.store.documentFrame).toEqual({ x: 0, y: 0, ...DOC });
    expect(result.current.store.layers).toBe(layers);
    expect(pixelsOf(result.current.store.layers)).toEqual(after);
  });

  it('is one step: undo restores exact pixels and frame, and redo and a jump agree', async () => {
    const result = await setup();
    const before = visibleState(result.current.store.layers);
    const start = result.current.store.historyIndex;
    await crop(result);
    const after = visibleState(result.current.store.layers);

    await undo(result);
    expect(result.current.store.historyIndex).toBe(start);
    expect(result.current.store.documentFrame).toEqual({ x: 0, y: 0, ...DOC });
    expect(visibleState(result.current.store.layers)).toEqual(before);

    await redo(result);
    expect(result.current.store.documentFrame).toEqual(FRAME);
    expect(visibleState(result.current.store.layers)).toEqual(after);

    await expand(result);
    await run(() => result.current.history.resetHistoryTo(start));
    expect(visibleState(result.current.store.layers)).toEqual(before);
    await run(() => result.current.history.resetHistoryTo(start + 1));
    expect(visibleState(result.current.store.layers)).toEqual(after);
    await run(() => result.current.history.resetHistoryTo(start + 2));
    expect(visibleState(result.current.store.layers)).toEqual(after.map((layer) => ({ ...layer })));
  });

  it('keeps a text or shape layer as the same source and, live, the same object', async () => {
    const result = await setup();
    await addShape(result);
    const shape = shapeLayer(result);

    // The live record, which the rendered one may be a step behind.
    const live = () => result.current.store.getCurrentState().layers[shape.id];
    const before = live();

    await crop(result);
    expect(live()).toBe(before);

    await undo(result);
    await redo(result);
    expect(result.current.store.layers[shape.id]!.source).toMatchObject(shape.source!);
  });

  it('trims a shape layer that a raster edit turned into pixels', async () => {
    const result = await setup();
    await addShape(result);
    const shape = shapeLayer(result);
    await edit(result, shape.id, { ...defaultSettings.invert, toolName: 'invert' });
    expect(result.current.store.layers[shape.id]!.source).toBeUndefined();
    const raster = result.current.store.layers[shape.id]!;
    const expected = trimmed(raster, FRAME);

    expect((await crop(result)).applied).toBe(true);

    expect(result.current.store.layers[shape.id]!.bitmap).not.toBe(raster.bitmap);
    expect(visibleState(result.current.store.layers).at(-1)!.raster).toEqual(expected);
    const replayed = replayDurableDocument(result.current.store.durableDocument!);
    expect(replayed.layers[shape.id]!.clippedFrom).toBeDefined();
  });

  it('deletes what an earlier crop hid when the frame does not change', async () => {
    const result = await setup();
    await crop(result, RECT, { deleteCropped: false });
    const layers = result.current.store.layers;
    const entries = result.current.store.history.length;
    const expected = Object.values(layers).map((layer) => trimmed(layer, FRAME));
    const same = { x1: 0, y1: 0, x2: FRAME.width, y2: FRAME.height };

    expect((await crop(result, same, { deleteCropped: false })).applied).toBe(false);
    expect(await crop(result, same)).toEqual({ applied: true, reason: null });

    expect(result.current.store.history).toHaveLength(entries + 1);
    expect(result.current.store.documentFrame).toEqual(FRAME);
    expect(pixelsOf(result.current.store.layers)).toEqual(expected);
    await expectDurableParity(result);
    // The layers still reach past the frame but hold nothing there: no empty step, so Redo survives.
    expect((await crop(result, same)).applied).toBe(false);
    expect(result.current.store.history).toHaveLength(entries + 1);
    await undo(result);
    expect(pixelsOf(result.current.store.layers)).toEqual(pixelsOf(layers));
  });

  it('records nothing for the same frame when no raster layer reaches outside', async () => {
    const result = await setup();
    const { history } = result.current.store;
    for (const layer of Object.values(result.current.store.layers)) {
      if (layer.name !== 'Background') await run(() => result.current.layers.removeLayer(layer.id));
    }
    const entries = result.current.store.history.length;
    expect(entries).toBeGreaterThan(history.length);

    expect(await crop(result, { x1: 0, y1: 0, x2: DOC.width, y2: DOC.height })).toEqual({
      applied: false,
      reason: null,
    });
    expect(result.current.store.history).toHaveLength(entries);
  });

  it('leaves the pixel selection as a plain crop does', async () => {
    const result = await setup();
    act(() => result.current.selection.selectAll());
    const { selections, activeSelectionId } = result.current.store;

    await crop(result);

    expect(result.current.store.selections).toBe(selections);
    expect(result.current.store.activeSelectionId).toBe(activeSelectionId);
  });

  it('agrees between legacy and durable replay when this entry or an earlier resize is switched off', async () => {
    const result = await setup();
    const original = visibleState(result.current.store.layers);
    await act(async () => {
      expect(result.current.layers.applyImageSize({ width: 16, height: 12 }, 'nearest')).toBeNull();
    });
    const resize = result.current.store.history.at(-1)!;
    const resized = visibleState(result.current.store.layers);
    await crop(result, { x1: 4, y1: 2, x2: 14, y2: 10 });
    const cropEntry = result.current.store.history.at(-1)!;
    const both = visibleState(result.current.store.layers);
    await expectDurableParity(result);

    await toggle(result, cropEntry.id);
    expect(visibleState(result.current.store.layers)).toEqual(resized);
    await expectDurableParity(result);
    await toggle(result, cropEntry.id);
    expect(visibleState(result.current.store.layers)).toEqual(both);

    await toggle(result, resize.id);
    expect(result.current.store.documentFrame).toEqual({ x: 4, y: 2, width: 10, height: 8 });
    // Trimmed again at the original scale: not the resized pixels, and not the untrimmed ones.
    expect(visibleState(result.current.store.layers)).not.toEqual(original);
    expect(visibleState(result.current.store.layers).map(({ pos }) => pos)).toEqual(original.map(({ pos }) => pos));
    await expectDurableParity(result);

    await toggle(result, resize.id);
    expect(visibleState(result.current.store.layers)).toEqual(both);
    await expectDurableParity(result);
  });

  it('keeps the last state when a switched-on entry brings back a layer it cannot trim', async () => {
    const result = await setup();
    await edit(result, named(result, 'offset').id, LEVELS);
    const levels = result.current.store.history.at(-1)!;
    await toggle(result, levels.id);
    expect((await crop(result)).applied).toBe(true);
    const after = visibleState(result.current.store.layers);
    const { historyIndex } = result.current.store;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await toggle(result, levels.id);

    expect(result.current.store.history.find(({ id }) => id === levels.id)!.disabled).toBe(true);
    expect(result.current.store.historyIndex).toBe(historyIndex);
    expect(visibleState(result.current.store.layers)).toEqual(after);
  });

  it('undoes after a switch to another document and back', async () => {
    const result = await setup();
    const before = visibleState(result.current.store.layers);
    await crop(result);
    const after = visibleState(result.current.store.layers);
    const first = result.current.owner.workspace.getSnapshot().activeId!;

    const size = { width: 3, height: 3 };
    act(() => {
      expect(
        result.current.owner.addPhoto({
          label: 'Second',
          payload: {
            documentId: 'delete-cropped-second-document',
            history: [
              {
                id: 'second-baseline',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId: 'none',
                documentSource: { layers: {}, size, frame: { x: 0, y: 0, ...size } },
              },
            ],
            historyIndex: 0,
            updates: { layers: {}, totalSize: size, documentFrame: { x: 0, y: 0, ...size }, hasImage: true },
          },
        })
      ).toMatchObject({ ok: true });
    });
    expect(result.current.store.layers).toEqual({});
    await act(async () => expect(await result.current.owner.workspace.switchTo(first)).toMatchObject({ ok: true }));
    expect(visibleState(result.current.store.layers)).toEqual(after);

    await undo(result);
    expect(visibleState(result.current.store.layers)).toEqual(before);
    await redo(result);
    expect(visibleState(result.current.store.layers)).toEqual(after);
  });

  it('never serves a trimmed layer the cached pixels of the layer it was cut from', async () => {
    const result = await setup();
    const { id } = named(result, 'offset');
    await crop(result);
    const registry = new AssetRegistry();
    const { history, historyIndex } = result.current.store;
    const { document } = legacyHistoryToDurable(history, { documentId: 'keys', registry });
    const pixelsAt = async (index: number) => {
      const materialized = await materializeLayer(replayDurableDocument(document, index).layers[id]!, {
        documentId: 'keys',
        baselineAssetGeneration: registry.getDocumentGeneration('keys'),
        operationSetRevision: 0,
        assetRegistry: registry,
      });
      const data = [...readPixelSource(materialized.bitmap)!.data];
      materialized.lease.release();
      return data;
    };

    const whole = await pixelsAt(historyIndex - 1);
    expect(await pixelsAt(historyIndex)).not.toEqual(whole);
  });

  it('keeps the trim before the browser has made the layer bitmap', async () => {
    const result = await setup();
    vi.stubGlobal('createImageBitmap', () => new Promise(() => {}));
    await crop(result);
    const layer = named(result, 'offset');
    const expected = [...rasterOf(layer).data];

    await edit(result, layer.id, { toolName: 'reposition', move: { x: 1, y: 1 } });

    expect([...rasterOf(result.current.store.layers[layer.id]!).data]).toEqual(expected);
  });
});

describe('crop with Delete Cropped Pixels off', () => {
  it('records the same arguments as before, touches no layer, and expanding recovers', async () => {
    const result = await setup();
    const { layers } = result.current.store;

    expect((await crop(result, RECT, { deleteCropped: false })).applied).toBe(true);

    const entry = result.current.store.history.at(-1)!;
    expect(entry.actionName).toBe(SET_DOCUMENT_FRAME_ACTION);
    expect(Object.keys(entry.args as object).sort()).toEqual(['nextFrame', 'previousFrame']);
    expect(Object.keys(result.current.store.durableDocument!.history.at(-1)!.operation).sort()).toEqual([
      'kind',
      'next',
      'previous',
    ]);
    expect(result.current.store.layers).toBe(layers);
    await expand(result);
    expect(result.current.store.layers).toBe(layers);
  });
});

describe('a refused deletion', () => {
  async function expectRefused(result: Harness, reason: RegExp, options: { angle?: number } = {}) {
    const { layers, history, documentFrame, historyIndex } = result.current.store;
    const outcome = await crop(result, RECT, options);
    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toMatch(reason);
    expect(result.current.store.layers).toBe(layers);
    expect(result.current.store.history).toBe(history);
    expect(result.current.store.historyIndex).toBe(historyIndex);
    expect(result.current.store.documentFrame).toBe(documentFrame);
  }

  it('for a rotated crop, which the same crop without the option accepts', async () => {
    const result = await setup();
    await expectRefused(result, /rotated crop/, { angle: 10 });
    expect((await crop(result, RECT, { deleteCropped: false, angle: 10 })).applied).toBe(true);
  });

  it('accepts a full turn as no turn', async () => {
    const result = await setup();
    expect((await crop(result, RECT, { angle: 360 })).applied).toBe(true);
    expect(result.current.store.history.at(-1)!.args).not.toHaveProperty('transform');
  });

  it('for a layer with an editable operation, naming it', async () => {
    const result = await setup();
    await edit(result, named(result, 'inside').id, LEVELS);
    await expectRefused(result, /"inside \d+" has an editable levels/);
  });

  it('for a shape layer with an editable operation', async () => {
    const result = await setup();
    await addShape(result);
    await edit(result, shapeLayer(result).id, LEVELS);
    await expectRefused(result, /editable levels/);
  });

  it('for an edit that is still being previewed, without committing it', async () => {
    const result = await setup();
    act(() => {
      const toolArgs = LEVELS as unknown as ToolArgs;
      result.current.store.currentArgs.current = toolArgs;
      result.current.layers.tempUpdateLayer({ id: named(result, 'offset').id, toolArgs });
    });
    const preview = result.current.store.previewLayers.current;
    expect(Object.keys(preview)).toHaveLength(1);
    await expectRefused(result, /current edit/);
    expect(result.current.store.previewLayers.current).toBe(preview);
  });

  it('for an open gesture', async () => {
    const result = await setup();
    expect(claimDocumentGesture('shape-draw', 1)).toBe(true);
    await expectRefused(result, /current edit/);
  });

  it('for layers past the memory budget, before any canvas is made', async () => {
    const result = await setup();
    // Sizes are all the check reads, so one raster only has to claim to be huge.
    Object.assign(named(result, 'offset').bitmap!, { width: 10_000, height: 10_000 });
    const made = vi.fn();
    const Working = OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Working {
        constructor(width: number, height: number) {
          super(width, height);
          made();
        }
      }
    );
    await expectRefused(result, /too much memory/);
    expect(made).not.toHaveBeenCalled();
  });

  it('when the second layer cannot be allocated, publishing nothing and releasing the first', async () => {
    const result = await setup();
    const made: OffscreenCanvas[] = [];
    const Working = OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Working {
        constructor(width: number, height: number) {
          super(width, height);
          if (made.length === 1) throw new Error('out of memory');
          made.push(this);
        }
      }
    );
    await expectRefused(result, /could not be deleted/);
    expect(made).toHaveLength(1);
    expect(made[0]!.width).toBe(0);
  });
});
