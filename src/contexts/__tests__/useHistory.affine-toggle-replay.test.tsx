/**
 * PEWORK-1199: a retained affine is validated against the layer size at commit time, and again
 * against the size replay rebuilds. Switching off an earlier resize makes the two differ. A
 * transform the limits refuse at the rebuilt size must refuse the navigation and keep the last
 * accepted state, not publish the document without the transform. The same holds for the rotation a
 * rotated Crop records for the whole document.
 *
 * Everything here goes through the real provider: Move-tool resize, Transform, rotated Crop, undo,
 * redo and the History row toggle.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getLayerPresentationBounds } from '../affine-transform.ts';
import { stageProcessorInput } from '../presentation-evaluator.ts';
import { retireCanvas } from '../retire-canvas.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../tool-types.ts';

// Exercise the real bounds check and provider refusal on small allocations.
vi.mock('../../util/raster-limits.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/raster-limits.ts')>()),
  MAX_AFFINE_PIXELS: 300,
}));

function pattern(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([index, 255 - index, index * 3, 255], index * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

/** A photo, shrunk to a square with the Move tool. */
async function shrunkPhoto(width: number, height: number, shrunk: number) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: pattern(width, height), name: 'photo', pos: { x: 0, y: 0, width, height }, isBedrock: false },
      true
    );
  });
  const id = result.current.store.activeLayerId!;
  const commit = (toolArgs: ToolArgs) =>
    act(async () => {
      expect(result.current.layers.tempUpdateLayer({ id, toolArgs })).toBe(true);
      result.current.layers.commitDirtyTool();
    });
  await commit({ toolName: 'reposition', resize: { x: 0, y: 0, width: shrunk, height: shrunk } } as ToolArgs);
  return { result, id, commit };
}

/** A square photo, shrunk with the Move tool and then enlarged 300% with Transform. */
async function setup(side: number, shrunk: number) {
  const { result, id, commit } = await shrunkPhoto(side, side, shrunk);
  await commit({
    toolName: 'transform',
    rotate: 0,
    skewX: 0,
    skewY: 0,
    trapezoid: 0,
    resizeX: 300,
    resizeY: 300,
  } as ToolArgs);
  expect(result.current.store.history).toHaveLength(3);
  return { result, id };
}

/** A shrunk photo under a document rotated 45 degrees by Crop. */
async function setupRotated(width: number, height: number, shrunk: number) {
  const { result, id } = await shrunkPhoto(width, height, shrunk);
  await act(async () => {
    expect(result.current.layers.applyDocumentCrop({ x1: 0, y1: 0, x2: 16, y2: 16 }, 45)).toBe(true);
  });
  expect(result.current.store.history).toHaveLength(3);
  return { result, id };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** Everything a user can tell about the document: cursor, row switches, geometry, operations and pixels. */
function accepted({ result, id }: Harness) {
  const { documentId, history, historyIndex, layers, totalSize, documentFrame, hasUnsavedChanges } =
    result.current.store;
  const layer = layers[id]!;
  const pixels = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return {
    documentId,
    historyIndex,
    rows: history.map((entry) => entry.id),
    disabled: history.map((entry) => Boolean(entry.disabled)),
    totalSize,
    documentFrame,
    hasUnsavedChanges,
    pos: layer.pos,
    presented: getLayerPresentationBounds(layer),
    operations: layer.operations.map((operation) => ({ ...operation, id: undefined })),
    pixels: { width: pixels.width, height: pixels.height, data: Array.from(pixels.data) },
  };
}

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const toggle = ({ result }: Harness, index: number) =>
  run(() => result.current.history.toggleDisabled(result.current.store.history[index]!.id));

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a retained transform replayed after an earlier resize is switched off', () => {
  it('control: undo, redo and switching the resize off and on keep the transform while the limits allow it', async () => {
    const harness = await setup(5, 4);
    const { result } = harness;
    const committed = accepted(harness);
    expect(committed.presented).toEqual({ x: -4, y: -4, width: 12, height: 12 });

    await run(() => result.current.history.undo());
    expect(accepted(harness).operations).toEqual([]);
    await run(() => result.current.history.redo());
    expect(accepted(harness)).toEqual(committed);

    await toggle(harness, 1);
    const off = accepted(harness);
    expect(off.disabled).toEqual([false, true, false]);
    expect(off.pos).toEqual({ x: 0, y: 0, width: 5, height: 5 });
    // The retained matrix is layer-local and keeps the pivot it was committed with.
    expect(off.operations).toEqual(committed.operations);

    await toggle(harness, 1);
    expect(accepted(harness)).toEqual(committed);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('presents the independently expected pixels and bounds only while the affine row is enabled', async () => {
    const harness = await setup(8, 4);
    const render = () => {
      const layer = harness.result.current.store.layers[harness.id]!;
      const bitmap = layer.tmpCanvas ?? layer.bitmap;
      if (!bitmap) throw new Error('Expected the replayed raster to have a bitmap');
      const staged = stageProcessorInput(layer, bitmap);
      try {
        return { bounds: staged.bounds, pixels: readPixelSource(staged.bitmap)!.data };
      } finally {
        if (staged.bitmap !== bitmap && 'getContext' in staged.bitmap) retireCanvas(staged.bitmap);
      }
    };
    const transformed = render();
    expect(transformed.bounds).toEqual({ x: -4, y: -4, width: 12, height: 12 });

    await toggle(harness, 2);
    const plain = render();
    expect(plain.bounds).toEqual({ x: 0, y: 0, width: 4, height: 4 });
    expect(accepted(harness).operations).toEqual([]);

    // The retained transform samples the original 8×8 backing at the 12×12 output pixel centres.
    const expected = new Uint8ClampedArray(12 * 12 * 4);
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        const row = Math.floor(((y + 0.5) * 8) / 12);
        const column = Math.floor(((x + 0.5) * 8) / 12);
        const pixel = row * 8 + column;
        expected.set([pixel, 255 - pixel, pixel * 3, 255], (y * 12 + x) * 4);
      }
    }
    expect(transformed.pixels).toEqual(expected);
    await toggle(harness, 2);
    expect(render()).toEqual(transformed);
    expect(consoleError).not.toHaveBeenCalled();
  });

  // 8×8 at 300% needs 576 pixels; the admitted 4×4 resize needs 144.
  it('refuses switching the resize off when the rebuilt layer is too large for the transform', async () => {
    const harness = await setup(8, 4);
    const before = accepted(harness);

    await toggle(harness, 1);

    expect(accepted(harness)).toEqual(before);
    expect(harness.result.current.store.durableStatus).toBe('unavailable');
    expect(harness.result.current.store.durableDiagnostics).toEqual([
      expect.objectContaining({
        historyId: harness.result.current.store.history[2]!.id,
        message: 'Affine transform exceeds raster bounds',
      }),
    ]);
    expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', expect.any(Error));
  });

  it('keeps the cursor when redo reaches the transform with the resize already off', async () => {
    const harness = await setup(8, 4);
    const { result } = harness;
    await run(() => result.current.history.undo());
    await toggle(harness, 1);
    const behind = accepted(harness);
    expect(behind.disabled).toEqual([false, true, false]);

    await run(() => result.current.history.redo());

    expect(accepted(harness)).toEqual(behind);
    expect(result.current.store.durableStatus).toBe('unavailable');
    expect(result.current.store.history).toHaveLength(3);

    // Switching the resize back on makes the redo valid again.
    await toggle(harness, 1);
    await run(() => result.current.history.redo());
    expect(accepted(harness).presented).toEqual({ x: -4, y: -4, width: 12, height: 12 });
    expect(result.current.store.durableStatus).toBe('current');
  });
});

describe('a rotated crop replayed after an earlier resize is switched off', () => {
  it('control: undo, redo and switching the resize off and on keep the rotation while the limits allow it', async () => {
    const harness = await setupRotated(8, 8, 4);
    const { result } = harness;
    const committed = accepted(harness);
    expect(committed.operations).toHaveLength(1);
    expect(committed.totalSize).toEqual({ width: 16, height: 16 });

    await run(() => result.current.history.undo());
    expect(accepted(harness).operations).toEqual([]);
    await run(() => result.current.history.redo());
    expect(accepted(harness)).toEqual(committed);

    await toggle(harness, 1);
    const off = accepted(harness);
    expect(off.disabled).toEqual([false, true, false]);
    expect(off.pos).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    expect(off.operations).toEqual(committed.operations);
    expect(off.documentFrame).toEqual(committed.documentFrame);

    await toggle(harness, 1);
    expect(accepted(harness)).toEqual(committed);
    expect(consoleError).not.toHaveBeenCalled();
  });

  // A 30×1 strip rotated 45 degrees exceeds 300 pixels; a 4×4 resize fits.
  it('refuses switching the resize off when the rebuilt layer is too large for the rotation', async () => {
    const harness = await setupRotated(30, 1, 4);
    const before = accepted(harness);

    await toggle(harness, 1);

    expect(accepted(harness)).toEqual(before);
    expect(harness.result.current.store.durableStatus).toBe('unavailable');
    expect(harness.result.current.store.durableDiagnostics).toEqual([
      expect.objectContaining({
        historyId: harness.result.current.store.history[2]!.id,
        message: 'Affine transform exceeds raster bounds',
      }),
    ]);
    expect(consoleError).toHaveBeenCalledWith('History replay is unavailable', expect.any(Error));
  });

  it('keeps the cursor when redo reaches the rotation with the resize already off', async () => {
    const harness = await setupRotated(30, 1, 4);
    const { result } = harness;
    await run(() => result.current.history.undo());
    await toggle(harness, 1);
    const behind = accepted(harness);
    expect(behind.disabled).toEqual([false, true, false]);

    await run(() => result.current.history.redo());

    expect(accepted(harness)).toEqual(behind);
    expect(result.current.store.durableStatus).toBe('unavailable');
    expect(result.current.store.history).toHaveLength(3);

    await toggle(harness, 1);
    await run(() => result.current.history.redo());
    expect(accepted(harness).totalSize).toEqual({ width: 16, height: 16 });
    expect(result.current.store.durableStatus).toBe('current');
  });
});
