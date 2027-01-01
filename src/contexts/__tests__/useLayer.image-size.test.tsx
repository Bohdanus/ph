import { act, renderHook } from '@testing-library/react';
import { readPsd } from 'ag-psd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../useHistory.ts';
import { durableEntryTitle } from '../history-provenance.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { savePsd } from '../psd-utils.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { defaultSettings } from '../../tools/settings.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { LayersRecord } from '../layer-types.ts';

/** `Image > Image Size` through the real store: every layer is resampled in one entry, or nothing changes. */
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

async function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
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

async function resize(result: Harness, width: number, height: number, method: 'nearest' | 'smooth' = 'nearest') {
  let refusal: string | null = 'not run';
  await act(async () => {
    refusal = result.current.layers.applyImageSize({ width, height }, method);
  });
  return refusal;
}

/** Everything a user can tell about the layers: records without caches, and the pixels themselves. */
function visibleState(layers: LayersRecord) {
  return Object.values(layers).map((layer) => {
    const { id, name, order, visible, opacity, fillOpacity, blendMode, locked, isBedrock, pos } = layer;
    const pixels = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
    return {
      ...{ id, name, order, visible, opacity, fillOpacity, blendMode, locked, isBedrock, pos },
      raster: [pixels.width, pixels.height, ...pixels.data],
    };
  });
}

const addShape = (result: Harness) =>
  act(async () => {
    result.current.layers.createLayerFromTool({
      args: {
        ...defaultSettings.shape,
        toolName: 'shape',
        figure: 'rectangle',
        color: '#000000',
        backgroundColor: null,
        rect: { x1: 1, y1: 1, x2: 4, y2: 4 },
      } as unknown as ToolArgs,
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
});

afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('applyImageSize', () => {
  it.each([
    [14, 10, { x: -6, y: 4, width: 10, height: 8 }],
    [3, 2, { x: -1, y: 1, width: 2, height: 1 }],
  ])('resamples both layers to %i x %i in one entry, and undo and redo are exact', async (width, height, offset) => {
    const result = await setup();
    const before = visibleState(result.current.store.layers);
    const activeLayerId = result.current.store.activeLayerId;
    const entries = result.current.store.history.length;

    expect(await resize(result, width, height)).toBeNull();

    const { store } = result.current;
    const after = visibleState(store.layers);
    expect(store.documentFrame).toEqual({ x: 0, y: 0, width, height });
    expect(store.totalSize).toEqual({ width, height });
    expect(after.map(({ pos }) => pos)).toEqual([{ x: 0, y: 0, width, height }, offset]);
    expect(after.map(({ raster }) => raster.slice(0, 2))).toEqual([
      [width, height],
      [offset.width, offset.height],
    ]);
    const identity = (state: typeof before) => state.map(({ pos: _p, raster: _r, ...rest }) => (void [_p, _r], rest));
    expect(identity(after)).toEqual(identity(before));
    expect(store.activeLayerId).toBe(activeLayerId);
    expect(store.history).toHaveLength(entries + 1);
    expect(getHistoryItemTitle(store.history.at(-1)!)).toBe('image size');

    await act(async () => {
      await result.current.history.undo();
    });
    expect(visibleState(result.current.store.layers)).toEqual(before);
    expect(result.current.store.totalSize).toEqual(DOC);

    await act(async () => {
      await result.current.history.redo();
    });
    expect(visibleState(result.current.store.layers)).toEqual(after);
    expect(result.current.store.totalSize).toEqual({ width, height });
  });

  it('records one durable operation that replays to the same geometry', async () => {
    const result = await setup();
    await resize(result, 14, 10, 'smooth');
    const { durableStatus, durableDocument, layers } = result.current.store;
    expect(durableStatus).toBe('current');
    const entry = durableDocument!.history.at(-1)!;
    expect(entry.operation).toEqual({
      kind: 'set-document-frame',
      previous: { x: 0, y: 0, ...DOC },
      next: { x: 0, y: 0, width: 14, height: 10 },
      resample: 'smooth',
    });
    expect(durableEntryTitle(entry.provenance!, entry.operation)).toBe('image size');
    const replayed = replayDurableDocument(durableDocument!);
    expect(Object.values(replayed.layers).map(({ snapshot }) => snapshot.pos)).toEqual(
      Object.values(layers).map(({ pos }) => pos)
    );
  });

  it('recomputes the resize when an earlier entry is switched off', async () => {
    const result = await setup();
    await resize(result, 14, 10);
    const [photo] = visibleState(result.current.store.layers);
    const offsetEntry = result.current.store.history.at(-2)!;
    await act(async () => {
      await result.current.history.toggleDisabled(offsetEntry.id);
    });
    expect(visibleState(result.current.store.layers)).toEqual([photo]);
    expect(result.current.store.totalSize).toEqual({ width: 14, height: 10 });
  });

  it('keeps the document as it was when a switched-on entry brings back a layer it cannot resize', async () => {
    const result = await setup();
    await addShape(result);
    const shapeEntry = result.current.store.history.at(-1)!;
    await act(async () => {
      await result.current.history.toggleDisabled(shapeEntry.id);
    });
    expect(await resize(result, 14, 10)).toBeNull();
    const before = visibleState(result.current.store.layers);

    await act(async () => {
      await Promise.resolve(result.current.history.toggleDisabled(shapeEntry.id)).catch(() => undefined);
    });
    expect(visibleState(result.current.store.layers)).toEqual(before);
    expect(result.current.store.history.find(({ id }) => id === shapeEntry.id)!.disabled).toBe(true);
  });

  it('resizes a document that was resized before', async () => {
    const result = await setup();
    await resize(result, 14, 10);
    await resize(result, 3, 2);
    expect(Object.values(result.current.store.layers).map(({ pos }) => pos)).toEqual([
      { x: 0, y: 0, width: 3, height: 2 },
      { x: -1, y: 1, width: 2, height: 1 },
    ]);
    const twice = visibleState(result.current.store.layers);
    await act(async () => {
      await result.current.history.undo();
    });
    await act(async () => {
      await result.current.history.redo();
    });
    expect(visibleState(result.current.store.layers)).toEqual(twice);
  });

  const opaque = (layer: LayersRecord[string]) => {
    const { data } = readPixelSource(layer.tmpCanvas ?? layer.bitmap) ?? { data: new Uint8ClampedArray() };
    return data.filter((value, index) => index % 4 === 3 && value > 0).length;
  };
  const edit = (result: Harness, toolArgs: unknown) =>
    act(async () => {
      const args = toolArgs as ToolArgs;
      result.current.store.currentArgs.current = args;
      result.current.layers.tempUpdateLayer({ id: result.current.store.activeLayerId!, toolArgs: args });
      result.current.layers.commitDirtyTool();
    });
  const EDITS = [
    ['move', { toolName: 'reposition', move: { x: 1, y: 1 } }],
    ['resize', { toolName: 'reposition', resize: { x: 0, y: 0, width: 5, height: 4 } }],
    ['transform', { ...defaultSettings.transform, toolName: 'transform', rotate: 90 }],
    ['levels', { ...defaultSettings.levels, toolName: 'levels', brightness: 120 }],
  ] as const;

  describe.each(EDITS)('a %s after a resize', (_label, toolArgs) => {
    const expectKept = async (result: Harness, pixels: number) => {
      await edit(result, toolArgs);
      const { layers, activeLayerId, totalSize, documentFrame, history } = result.current.store;
      expect(getHistoryItemTitle(history.at(-1)!)).not.toBe('image size');
      expect(opaque(layers[activeLayerId!]!)).toBe(pixels);
      if (toolArgs.toolName === 'levels') return;
      const psd = readPsd(await savePsd(layers, totalSize, documentFrame), { useImageData: true });
      expect(psd.children![1]!.imageData!.data.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
    };

    it('keeps the pixels after undo and redo', async () => {
      const result = await setup();
      await resize(result, 14, 10);
      const pixels = opaque(result.current.store.layers[result.current.store.activeLayerId!]!);
      expect(pixels).toBeGreaterThan(0);
      await act(async () => {
        await result.current.history.undo();
      });
      await act(async () => {
        await result.current.history.redo();
      });
      await expectKept(result, pixels);
    });

    it('keeps the pixels before the browser has made the layer bitmap', async () => {
      const result = await setup();
      vi.stubGlobal('createImageBitmap', () => new Promise(() => {}));
      await resize(result, 14, 10);
      await expectKept(result, opaque(result.current.store.layers[result.current.store.activeLayerId!]!));
    });
  });

  it('replays a rotated crop made after a resize', async () => {
    const result = await setup();
    await resize(result, 14, 10);
    await act(async () => {
      expect(result.current.layers.applyDocumentCrop({ x1: 0, y1: 0, x2: 14, y2: 10 }, 90)).toBe(true);
    });
    const { historyIndex, documentFrame } = result.current.store;
    act(() => result.current.layers.toggleVisibility(result.current.store.activeLayerId!));
    await act(async () => {
      await result.current.history.undo();
    });
    const { store } = result.current;
    expect(store.historyIndex).toBe(historyIndex);
    expect(store.documentFrame).toEqual(documentFrame);
    expect(store.durableStatus).toBe('current');
    for (const layer of Object.values(store.layers)) expect(opaque(layer)).toBeGreaterThan(0);
  });

  describe('with an earlier entry switched off', () => {
    const toggle = (result: Harness, index: number) =>
      act(async () => {
        await Promise.resolve(result.current.history.toggleDisabled(result.current.store.history.at(index)!.id)).catch(
          () => undefined
        );
      });
    const expectDurableParity = (result: Harness) => {
      const { durableDocument, layers, documentFrame, history } = result.current.store;
      const replayed = replayDurableDocument(durableDocument!);
      const rebuilt = replayDurableDocument(
        legacyHistoryToDurable(history, { documentId: 'rebuilt', registry: new AssetRegistry() }).document
      );
      for (const durable of [replayed, rebuilt]) {
        expect(durable.frame).toEqual(documentFrame);
        expect(Object.values(durable.layers).map(({ snapshot }) => snapshot.pos)).toEqual(
          Object.values(layers).map(({ pos }) => pos)
        );
      }
    };

    it('scales from the size the image really had when one or two resizes are off', async () => {
      const result = await setup();
      const before = visibleState(result.current.store.layers);
      await resize(result, 14, 10);
      await resize(result, 21, 15);
      await resize(result, 7, 5);
      await toggle(result, -3);
      expect(visibleState(result.current.store.layers).map(({ pos }) => pos)).toEqual(before.map(({ pos }) => pos));
      expectDurableParity(result);
      await toggle(result, -2);
      expect(visibleState(result.current.store.layers)).toEqual(before);
      expect(result.current.store.totalSize).toEqual(DOC);
      expectDurableParity(result);
    });

    it('keeps the same view when a crop before the resize is off', async () => {
      const result = await setup();
      await act(async () => {
        result.current.layers.applyDocumentCrop({ x1: 2, y1: 1, x2: 6, y2: 4 });
      });
      await resize(result, 8, 6);
      const cropped = visibleState(result.current.store.layers);
      await toggle(result, -2);
      expect(visibleState(result.current.store.layers)).toEqual(cropped);
      expect(result.current.store.documentFrame).toEqual({ x: 2, y: 1, width: 8, height: 6 });
      expectDurableParity(result);
    });

    it('refuses the switch when the resize would then pass the size limits', async () => {
      const result = await setup();
      // The layer is given its width at 700 px, so without that resize it grows 2,857 times, not 28.
      await resize(result, 700, 5);
      await edit(result, { toolName: 'reposition', resize: { x: 0, y: 0, width: 700, height: 1 } });
      expect(await resize(result, 20000, 5)).toBeNull();
      const { historyIndex } = result.current.store;
      const before = visibleState(result.current.store.layers).map(({ pos }) => pos);
      await toggle(result, -3);
      expect(result.current.store.history.some(({ disabled }) => disabled)).toBe(false);
      expect(result.current.store.historyIndex).toBe(historyIndex);
      expect(visibleState(result.current.store.layers).map(({ pos }) => pos)).toEqual(before);
    });
  });

  it('clears the selection in the same entry, and undo brings it back', async () => {
    const result = await setup();
    act(() => result.current.selection.selectAll());
    const { selections, activeSelectionId } = result.current.store;
    const entries = result.current.store.history.length;
    expect(selections).toHaveLength(1);

    await resize(result, 14, 10);
    expect(result.current.store.history).toHaveLength(entries + 1);
    expect(result.current.store.selections).toEqual([]);
    expect(result.current.store.activeSelectionId).toBeNull();
    expect(replayDurableDocument(result.current.store.durableDocument!).selections.selections).toEqual([]);

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.selections).toEqual(selections);
    expect(result.current.store.activeSelectionId).toBe(activeSelectionId);
    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.selections).toEqual([]);
  });

  it('writes the new size, bounds and pixels to a PSD, the autosave format', async () => {
    const result = await setup();
    await resize(result, 14, 10);
    const { layers, totalSize, documentFrame } = result.current.store;
    const psd = readPsd(await savePsd(layers, totalSize, documentFrame), { useImageData: true });
    expect([psd.width, psd.height]).toEqual([14, 10]);
    expect(psd.children).toHaveLength(2);
    expect(psd.children![1]).toMatchObject({ left: -6, top: 4, right: 4, bottom: 12 });
    const offset = Object.values(layers)[1]!;
    expect([...psd.children![1]!.imageData!.data]).toEqual([
      ...readPixelSource(offset.tmpCanvas ?? offset.bitmap)!.data,
    ]);
  });

  it('accepts an unchanged size without a history entry', async () => {
    const result = await setup();
    const { history } = result.current.store;
    expect(await resize(result, 7, 5)).toBeNull();
    expect(result.current.store.history).toBe(history);
  });

  it('refuses the whole command for one shape layer, naming it, and changes nothing', async () => {
    const result = await setup();
    await addShape(result);
    const { layers, history, documentFrame } = result.current.store;
    expect(await resize(result, 14, 10)).toMatch(/"shape \d+"/);
    expect(result.current.store.layers).toBe(layers);
    expect(result.current.store.history).toBe(history);
    expect(result.current.store.documentFrame).toBe(documentFrame);
  });

  it('refuses for a filter that is still being previewed, before it is committed', async () => {
    const result = await setup();
    const { history } = result.current.store;
    act(() => {
      const toolArgs = { ...defaultSettings.levels, toolName: 'levels', brightness: 120 } as unknown as ToolArgs;
      result.current.store.currentArgs.current = toolArgs;
      result.current.layers.tempUpdateLayer({ id: result.current.store.activeLayerId!, toolArgs });
    });
    const preview = result.current.store.previewLayers.current;
    expect(Object.keys(preview)).toHaveLength(1);
    expect(await resize(result, 14, 10)).toMatch(/levels/);
    expect(result.current.store.history).toBe(history);
    expect(result.current.store.previewLayers.current).toBe(preview);
  });

  it('publishes nothing when a layer fails midway', async () => {
    const result = await setup();
    const { layers, history, documentFrame } = result.current.store;
    const Working = OffscreenCanvas;
    let surfaces = 0;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Working {
        constructor(width: number, height: number) {
          super(width, height);
          surfaces += 1;
          if (surfaces === 2) throw new Error('out of memory');
        }
      }
    );
    expect(await resize(result, 14, 10)).toMatch(/could not be resized/);
    expect(surfaces).toBe(2);
    expect(result.current.store.layers).toBe(layers);
    expect(result.current.store.history).toBe(history);
    expect(result.current.store.documentFrame).toBe(documentFrame);
  });

  it('refuses a size past the limits, an open gesture, a drawn crop box and an open text box', async () => {
    const result = await setup();
    const { history } = result.current.store;
    expect(await resize(result, 30001, 5)).toMatch(/30,000/);

    expect(claimDocumentGesture('shape-draw', 1)).toBe(true);
    expect(await resize(result, 14, 10)).toMatch(/current edit/);
    resetDocumentGestures();

    const rect = { x1: 1, y1: 1, x2: 4, y2: 4 };
    for (const toolName of ['crop', 'text'] as const) {
      result.current.store.currentArgs.current = {
        ...defaultSettings[toolName],
        toolName,
        rect,
      } as unknown as ToolArgs;
      expect(await resize(result, 14, 10), toolName).toMatch(/current edit/);
    }
    expect(result.current.store.history).toBe(history);
  });
});

// PEWORK-1314: while a file is being decoded the Store refuses every write, so a resize must refuse before it reads or
// allocates anything, and must not report that it was done.
describe('Image Size and Canvas Size while a file is being opened', () => {
  const held = Symbol('held open');
  afterEach(() => openPhysicalScope().release(held));

  it('refuses both before any canvas is made, records nothing, and works once the decode has ended', async () => {
    const result = await setup();
    const entries = result.current.store.history.length;
    const Canvas = globalThis.OffscreenCanvas;
    let made = 0;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Canvas {
        constructor(width: number, height: number) {
          super(width, height);
          made++;
        }
      }
    );
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'held.png')).toBe(true);

    expect(await resize(result, 14, 10)).toMatch(/could not be resized now/);
    let canvasSize = true;
    await act(async () => {
      canvasSize = result.current.layers.applyCanvasSize({ width: 9, height: 7 }, 'center');
    });
    expect(canvasSize).toBe(false);
    expect(made).toBe(0);
    expect(result.current.store.history).toHaveLength(entries);
    expect(result.current.store.totalSize).toEqual(DOC);

    openPhysicalScope().release(held);
    expect(await resize(result, 14, 10)).toBeNull();
    expect(result.current.store.totalSize).toEqual({ width: 14, height: 10 });
    expect(result.current.store.history).toHaveLength(entries + 1);
  });
});
