// Goes to: src/contexts/__tests__/useLayer.canvas-size.edges.test.tsx (a new file under src/, no registration needed).
//
// `Image > Canvas Size` through the real store, for the cases the first suite leaves out: a change on one axis
// only, a command from a render that is no longer current, a pending edit committed first with the durable
// history agreeing, selections, hidden layers, off-frame layers through a PSD, and every subset of switched-off
// entries replaying the same in the legacy and the durable path.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../useHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { loadPsd, savePsd } from '../psd-utils.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { defaultSettings } from '../../tools/settings.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import type { CanvasAnchor } from '../canvas-size.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';

const DOC = { width: 7, height: 5 };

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

const canvasSize = async (result: Harness, width: number, height: number, anchor: CanvasAnchor) => {
  let accepted = false;
  await act(async () => {
    accepted = result.current.layers.applyCanvasSize({ width, height }, anchor);
  });
  return accepted;
};
const undo = (result: Harness) =>
  act(async () => {
    await result.current.history.undo();
  });
const redo = (result: Harness) =>
  act(async () => {
    await result.current.history.redo();
  });
const toggle = (result: Harness, id: string) =>
  act(async () => {
    await Promise.resolve(result.current.history.toggleDisabled(id)).catch(() => undefined);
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

const places = (layers: LayersRecord) => Object.values(layers).map(({ name, pos }) => ({ name, pos: { ...pos } }));
const rasters = (layers: LayersRecord) =>
  Object.values(layers).map((layer) => {
    const pixels = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
    return [layer.name, pixels.width, pixels.height, ...pixels.data];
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

describe('applyCanvasSize edges', () => {
  it.each([
    ['grows the height alone', 7, 8, { x: 0, y: 0, width: 7, height: 8 }],
    ['grows the width alone', 10, 5, { x: 0, y: 0, width: 10, height: 5 }],
    ['shrinks the height alone', 7, 2, { x: 0, y: 0, width: 7, height: 2 }],
    ['shrinks the width alone', 4, 5, { x: 0, y: 0, width: 4, height: 5 }],
    ['grows one axis while the other shrinks', 10, 2, { x: 0, y: 0, width: 10, height: 2 }],
  ])('%s', async (_label, width, height, frame) => {
    const result = await setup();
    const before = result.current.store.history.length;
    expect(await canvasSize(result, width, height, 'top-left')).toBe(true);
    expect(result.current.store.documentFrame).toEqual(frame);
    expect(result.current.store.totalSize).toEqual({ width, height });
    expect(result.current.store.history).toHaveLength(before + 1);
    expect(getHistoryItemTitle(result.current.store.history.at(-1)!)).toBe('canvas size');
  });

  it('refuses, and throws nothing, once the store it belongs to is gone', async () => {
    const result = await setup();
    const frame = result.current.store.documentFrame;
    unmounts.get(result)!();
    let accepted = true;
    await act(async () => {
      accepted = result.current.layers.applyCanvasSize({ width: 9, height: 7 }, 'center');
    });
    expect(accepted).toBe(false);
    expect(result.current.store.documentFrame).toBe(frame);
  });

  it('refuses a command taken from a render that is no longer current, and changes nothing', async () => {
    const result = await setup();
    const stale = result.current.layers.applyCanvasSize;
    await act(async () => {
      await result.current.layers.createLayerFromBitmap({
        bitmap: pattern(2, 2, 9),
        name: 'later',
        pos: { x: 0, y: 0, width: 2, height: 2 },
        isBedrock: false,
      });
    });
    const { history, documentFrame } = result.current.store;
    let accepted = true;
    act(() => {
      accepted = stale({ width: 9, height: 9 }, 'center');
    });
    expect(accepted).toBe(false);
    expect(result.current.store.history).toBe(history);
    expect(result.current.store.documentFrame).toEqual(documentFrame);
  });

  it("commits another tool's finished edit first and the durable history records both, in order", async () => {
    const result = await setup();
    const frameBefore = result.current.store.documentFrame!;
    const entries = result.current.store.history.length;
    const levels = { ...defaultSettings.levels, toolName: 'levels', brightness: 120 } as unknown as ToolArgs;
    act(() => {
      result.current.store.currentArgs.current = levels;
      result.current.layers.tempUpdateLayer({ id: result.current.store.activeLayerId!, toolArgs: levels });
    });

    expect(await canvasSize(result, 12, 9, 'bottom-right')).toBe(true);

    const { store } = result.current;
    expect(store.history.slice(entries).map(getHistoryItemTitle)).toEqual(['levels', 'canvas size']);
    expect(store.durableStatus).toBe('current');
    expect(store.durableDocument!.history).toHaveLength(store.history.length);
    expect(store.durableDocument!.history.at(-1)!.operation).toEqual({
      kind: 'set-document-frame',
      previous: { ...frameBefore },
      next: { x: -5, y: -4, width: 12, height: 9 },
    });
  });

  it('discards a Filter Gallery draft instead of recording it, and records only the canvas size', async () => {
    const result = await setup();
    const layerId = result.current.store.activeLayerId!;
    const base = result.current.store.layers[layerId]!;
    const entries = result.current.store.history.length;
    const draft = {
      layer: { ...base, tmpCanvas: new OffscreenCanvas(7, 5) as unknown as Layer['tmpCanvas'] },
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
      expect(await canvasSize(result, 9, 7, 'center')).toBe(true);
    } finally {
      unregister();
    }
    expect(discard).toHaveBeenCalledOnce();
    expect(result.current.store.history.slice(entries).map(getHistoryItemTitle)).toEqual(['canvas size']);
    expect(result.current.store.layers[layerId]).toBe(base);
  });

  it('keeps hidden layers hidden and every layer record, raster and selection exactly as they were', async () => {
    const result = await setup();
    act(() => result.current.layers.toggleVisibility(result.current.store.activeLayerId!));
    act(() => result.current.selection.selectAll());
    const { layers, selections, activeSelectionId } = result.current.store;
    expect(Object.values(layers).filter((layer) => !layer.visible)).toHaveLength(1);
    const frozen = rasters(layers);

    expect(await canvasSize(result, 12, 9, 'center')).toBe(true);

    const { store } = result.current;
    expect(store.layers).toEqual(layers);
    expect(rasters(store.layers)).toEqual(frozen);
    // Selections are in document space, as Crop leaves them: they stay on the pixels they selected.
    expect(store.selections).toEqual(selections);
    expect(store.activeSelectionId).toBe(activeSelectionId);
    expect(replayDurableDocument(store.durableDocument!).selections.selections).toHaveLength(selections.length);

    await undo(result);
    expect(result.current.store.selections).toEqual(selections);
    await redo(result);
    expect(result.current.store.selections).toEqual(selections);
    expect(result.current.store.layers).toEqual(layers);
  });

  it('keeps a layer a shrink put wholly off the canvas, and brings the same pixels back on growth', async () => {
    const result = await setup();
    const before = rasters(result.current.store.layers);
    expect(await canvasSize(result, 2, 1, 'bottom-right')).toBe(true);
    // The 5x4 layer lies at x -3..2, y 2..6; the canvas is now x 5..7, y 4..5, so it is wholly off it.
    expect(result.current.store.documentFrame).toEqual({ x: 5, y: 4, width: 2, height: 1 });
    expect(rasters(result.current.store.layers)).toEqual(before);
    expect(await canvasSize(result, 7, 5, 'bottom-right')).toBe(true);
    expect(result.current.store.documentFrame).toEqual({ x: 0, y: 0, width: 7, height: 5 });
    expect(rasters(result.current.store.layers)).toEqual(before);
  });
});

describe('a canvas size through a PSD, the autosave format', () => {
  it.each<[string, number, number, CanvasAnchor]>([
    ['a shrink at the bottom right', 3, 2, 'bottom-right'],
    ['a shrink at the top left', 4, 3, 'top-left'],
    ['an odd centred shrink', 4, 2, 'center'],
    ['a centred growth', 12, 9, 'center'],
  ])('keeps every layer place, size and pixel after %s', async (_label, width, height, anchor) => {
    const result = await setup();
    await canvasSize(result, width, height, anchor);
    const { layers, totalSize, documentFrame } = result.current.store;
    const frame = documentFrame!;

    const loaded = await loadPsd(await savePsd(layers, totalSize, documentFrame));

    expect(loaded.size).toEqual(totalSize);
    // A recovered document starts its own frame at the origin, so a place is the old one less the frame's.
    expect(places(loaded.layers)).toEqual(
      places(layers).map(({ name, pos }) => ({ name, pos: { ...pos, x: pos.x - frame.x, y: pos.y - frame.y } }))
    );
    expect(rasters(loaded.layers)).toEqual(rasters(layers));
  });
});

describe('every subset of switched-off entries after a canvas size', () => {
  /** The same timeline each time: a crop, a canvas size, another canvas size and a move. */
  async function build() {
    const result = await setup();
    const ids: string[] = [];
    const step = async (run: () => Promise<unknown> | unknown) => {
      const before = result.current.store.history.length;
      await run();
      if (result.current.store.history.length > before) ids.push(result.current.store.history.at(-1)!.id);
    };
    await step(() => crop(result, 1, 1, 6, 4));
    await step(() => canvasSize(result, 9, 9, 'left'));
    await step(() => canvasSize(result, 4, 5, 'bottom-right'));
    await step(() => move(result, 2, 1));
    return { result, ids };
  }

  const durable = (result: Harness) => {
    const { durableDocument, history } = result.current.store;
    const replay = (document: Parameters<typeof replayDurableDocument>[0]) => {
      const replayed = replayDurableDocument(document);
      return {
        frame: { ...replayed.frame },
        places: Object.values(replayed.layers).map(({ snapshot }) => ({ ...snapshot.pos })),
      };
    };
    return {
      live: replay(durableDocument!),
      rebuilt: replay(
        legacyHistoryToDurable(history, { documentId: 'rebuilt', registry: new AssetRegistry() }).document
      ),
    };
  };

  it('replays to the same frame and places in the legacy and both durable paths, and no layer depends on a canvas size', async () => {
    const probe = await build();
    expect(probe.ids).toHaveLength(4);
    const canvasBits = (1 << 1) | (1 << 2);
    const seen = new Map<number, ReturnType<typeof places>>();
    const frames = new Set<string>();

    for (let mask = 0; mask < 1 << probe.ids.length; mask += 1) {
      const { result, ids } = await build();
      for (const id of ids.filter((_, index) => (mask >> index) & 1)) await toggle(result, id);
      const { store } = result.current;
      expect(
        store.history.map(({ disabled }) => Boolean(disabled)),
        `mask ${mask}`
      ).toEqual(store.history.map(({ id }) => ids.includes(id) && ((mask >> ids.indexOf(id)) & 1) === 1));

      const replayed = durable(result);
      expect(replayed.live.frame, `mask ${mask}`).toEqual(store.documentFrame);
      expect(replayed.live.places, `mask ${mask}`).toEqual(Object.values(store.layers).map(({ pos }) => pos));
      expect(replayed.rebuilt, `mask ${mask}`).toEqual(replayed.live);

      // The frame is the last frame entry still switched on, or the first document's.
      const switchedOn = store.history.filter((entry) => entry.actionName === 'set document frame' && !entry.disabled);
      const expected = switchedOn.length
        ? (switchedOn.at(-1)!.args as { nextFrame: unknown }).nextFrame
        : { x: 0, y: 0, ...DOC };
      expect(store.documentFrame, `mask ${mask}`).toEqual(expected);
      frames.add(JSON.stringify(store.documentFrame));

      // A canvas size never moves or rewrites a layer: the places only follow the crop and the move.
      seen.set(mask, places(store.layers));
      const without = seen.get(mask & ~canvasBits);
      if (without) expect(places(store.layers), `mask ${mask}`).toEqual(without);
    }
    expect(frames.size).toBeGreaterThan(2);
  });
});
