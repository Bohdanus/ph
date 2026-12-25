import { act, renderHook } from '@testing-library/react';
import { readPsd } from 'ag-psd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../useHistory.ts';
import { durableEntryTitle } from '../history-provenance.ts';
import { savePsd } from '../psd-utils.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { MAX_PSD_PIXELS } from '../../util/raster-limits.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { LayersRecord } from '../layer-types.ts';

/** `Image > Canvas Size` through the real store: it moves the document frame and nothing else. */
const DOC = { width: 40, height: 30 };
const FRAME = { x: 0, y: 0, ...DOC };

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

function setup() {
  const view = renderHook(useHarness, { wrapper: StoreProvider });
  const { result } = view;
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, size: { ...DOC }, isBedrock: true }, true);
  });
  act(() => {
    result.current.layers.createLayerFromTool({
      args: {
        ...defaultSettings.shape,
        toolName: 'shape',
        figure: 'rectangle',
        color: '#000000',
        backgroundColor: null,
        rect: { x1: 2, y1: 3, x2: 12, y2: 13 },
      } as unknown as ToolArgs,
    });
  });
  return result;
}

type Harness = ReturnType<typeof setup>;

function resize(result: Harness, ...args: Parameters<Harness['current']['layers']['applyCanvasSize']>): boolean {
  let accepted = false;
  act(() => {
    accepted = result.current.layers.applyCanvasSize(...args);
  });
  return accepted;
}

/** Every layer is unchanged and still holds the very same raster and source, not a redrawn copy. */
function expectSameLayers(actual: LayersRecord, before: LayersRecord) {
  expect(Object.keys(actual)).toEqual(Object.keys(before));
  for (const [id, layer] of Object.entries(before)) {
    expect(actual[id], id).toEqual(layer);
    expect(actual[id]!.source, id).toBe(layer.source);
    expect(actual[id]!.tmpCanvas ?? actual[id]!.bitmap, id).toBe(layer.tmpCanvas ?? layer.bitmap);
  }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('applyCanvasSize', () => {
  it('changes only the frame, in one entry named canvas size, and touches no layer', () => {
    const result = setup();
    const layers = result.current.store.layers;
    const activeLayerId = result.current.store.activeLayerId;
    const historyLength = result.current.store.history.length;

    expect(resize(result, { width: 51, height: 40 }, 'center')).toBe(true);

    const { store } = result.current;
    expect(store.documentFrame).toEqual({ x: -5, y: -5, width: 51, height: 40 });
    expect(store.totalSize).toEqual({ width: 51, height: 40 });
    // The same records: nothing was resampled, filled, trimmed or moved, the Background included.
    expectSameLayers(store.layers, layers);
    expect(store.activeLayerId).toBe(activeLayerId);
    expect(store.history).toHaveLength(historyLength + 1);
    expect(getHistoryItemTitle(store.history.at(-1)!)).toBe('canvas size');
    expect(store.durableStatus).toBe('current');
    const durable = store.durableDocument!.history.at(-1)!;
    expect(durable.operation).toEqual({
      kind: 'set-document-frame',
      previous: FRAME,
      next: { x: -5, y: -5, width: 51, height: 40 },
    });
    expect(durableEntryTitle(durable.provenance!, durable.operation)).toBe('canvas size');
  });

  it('still names a crop a crop', () => {
    const result = setup();
    act(() => {
      result.current.layers.applyDocumentCrop({ x1: 0, y1: 0, x2: 20, y2: 20 });
    });
    const { store } = result.current;
    expect(getHistoryItemTitle(store.history.at(-1)!)).toBe('crop');
    expect(durableEntryTitle(store.durableDocument!.history.at(-1)!.provenance!)).toBe('crop');
  });

  it('keeps the pixels a shrink puts off the frame: growing back restores the exact frame and layers', () => {
    const result = setup();
    const layers = result.current.store.layers;

    expect(resize(result, { width: 5, height: 5 }, 'bottom-right')).toBe(true);
    expect(result.current.store.documentFrame).toEqual({ x: 35, y: 25, width: 5, height: 5 });
    expect(resize(result, DOC, 'bottom-right')).toBe(true);

    expect(result.current.store.documentFrame).toEqual(FRAME);
    expectSameLayers(result.current.store.layers, layers);
  });

  it('undoes and redoes as one step', async () => {
    const result = setup();
    resize(result, { width: 60, height: 20 }, 'right');
    const next = { x: -20, y: 5, width: 60, height: 20 };
    expect(result.current.store.documentFrame).toEqual(next);

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.documentFrame).toEqual(FRAME);
    expect(result.current.store.totalSize).toEqual(DOC);

    await act(async () => {
      await result.current.history.redo();
    });
    expect(result.current.store.documentFrame).toEqual(next);
    expect(result.current.store.totalSize).toEqual({ width: 60, height: 20 });
  });

  it('writes the same size, content position and transparent new area to a PSD, the autosave format', async () => {
    stubPixelOffscreenCanvas();
    installPixelCanvasElement();
    const result = setup();
    resize(result, { width: 51, height: 41 }, 'center');
    const { layers, totalSize, documentFrame } = result.current.store;

    const psd = readPsd(await savePsd(layers, totalSize, documentFrame), { useImageData: true });

    expect([psd.width, psd.height]).toEqual([51, 41]);
    expect(psd.children![0]).toMatchObject({ left: 5, top: 5, right: 45, bottom: 35 });
    const rgba = (x: number, y: number) => {
      const at = (y * 51 + x) * 4;
      return [...psd.imageData!.data.slice(at, at + 4)];
    };
    // The Background is white where it was, and nothing was painted around it.
    expect(rgba(5, 5)).toEqual([255, 255, 255, 255]);
    expect(rgba(44, 34)).toEqual([255, 255, 255, 255]);
    expect(rgba(4, 5)[3]).toBe(0);
    expect(rgba(45, 34)[3]).toBe(0);
    expect(rgba(44, 35)[3]).toBe(0);
  });

  it('accepts an unchanged size without a history entry', () => {
    const result = setup();
    const history = result.current.store.history;
    expect(resize(result, DOC, 'top-left')).toBe(true);
    expect(result.current.store.history).toBe(history);
  });

  it.each([
    ['zero', { width: 0, height: 30 }],
    ['a fraction', { width: 40.5, height: 30 }],
    ['too many pixels', { width: 8193, height: MAX_PSD_PIXELS / 8192 }],
  ])('refuses %s before it commits pending tool work or writes history', (_label, size) => {
    const result = setup();
    const { history } = result.current.store;
    const preview = { layer: Object.values(result.current.store.layers)[0]! };
    result.current.store.previewLayers.current = { pending: preview } as never;

    expect(resize(result, size, 'center')).toBe(false);

    expect(result.current.store.documentFrame).toEqual(FRAME);
    expect(result.current.store.history).toBe(history);
    expect(result.current.store.previewLayers.current).toEqual({ pending: preview });
  });

  it("commits another tool's finished edit first, as its own entry", () => {
    const result = setup();
    const before = result.current.store.history.length;
    act(() => {
      result.current.store.currentArgs.current = {
        ...defaultSettings.levels,
        toolName: 'levels',
        brightness: 120,
      } as unknown as ToolArgs;
      result.current.layers.tempUpdateLayer({
        id: result.current.store.activeLayerId!,
        toolArgs: { ...defaultSettings.levels, toolName: 'levels', brightness: 120 } as unknown as ToolArgs,
      });
    });
    expect(Object.keys(result.current.store.previewLayers.current)).toHaveLength(1);

    expect(resize(result, { width: 50, height: 50 }, 'top-left')).toBe(true);

    const { store } = result.current;
    expect(store.previewLayers.current).toEqual({});
    expect(store.history.slice(before).map(getHistoryItemTitle)).toEqual(['levels', 'canvas size']);
    expect(store.documentFrame).toEqual({ x: 0, y: 0, width: 50, height: 50 });
  });

  it('refuses while a pointer gesture is open', () => {
    const result = setup();
    expect(claimDocumentGesture('shape-draw', 1)).toBe(true);
    expect(resize(result, { width: 50, height: 50 }, 'center')).toBe(false);
    expect(result.current.store.documentFrame).toEqual(FRAME);
  });

  it('refuses while a crop box is drawn, because the box is placed relative to the frame', () => {
    const result = setup();
    result.current.store.currentArgs.current = {
      ...defaultSettings.crop,
      toolName: 'crop',
      rect: { x1: 1, y1: 1, x2: 9, y2: 9 },
    } as unknown as ToolArgs;
    expect(resize(result, { width: 50, height: 50 }, 'center')).toBe(false);
    expect(result.current.store.documentFrame).toEqual(FRAME);
  });
});
