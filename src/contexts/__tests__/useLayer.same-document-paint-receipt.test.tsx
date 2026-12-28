import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  pixelCanvases,
  pixelHtmlCanvasContexts,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { HIDE_LAYER_ACTION, MERGE_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { paintedDocument } from '../painted-document.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);
const left = [31, 56, 71, 255, 36, 59, 77, 255, 38, 63, 81, 255, 44, 67, 87, 255];
const right = [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 11, 12, 13, 255];
const transparent = Array<number>(right.length).fill(0);

function bitmap(width: number, height: number, data: readonly number[] | Uint8ClampedArray) {
  return ownedBitmapFrom({ data: new Uint8ClampedArray(data), width, height, colorSpace: 'srgb' });
}

const capture = vi.fn(async (source: unknown) => {
  const pixels = readPixelSource(source);
  if (!pixels) throw new Error('Cannot capture a source without pixels');
  return bitmap(pixels.width, pixels.height, pixels.data);
});

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  capture.mockClear();
  vi.stubGlobal('createImageBitmap', capture);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function select(id: string, x1: number) {
  const selection = createCommittedRectangleSelection({
    id,
    rect: { x1, y1: 0, x2: x1 + 2, y2: 2 },
    imageSize: size,
  });
  if (!selection) throw new Error('Fixture rectangle could not be committed');
  return selection;
}

function sourceLayer(id: string, x: number, pixels: readonly number[]) {
  return createLayerSource({
    layerId: id,
    layers: {},
    source: {
      kind: 'image',
      bitmap: bitmap(2, 2, pixels),
      name: id,
      pos: { x, y: 0, width: 2, height: 2 },
      isBedrock: false,
    },
  });
}

function setup() {
  const canvas = document.createElement('canvas');
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), clipboard: useSelectionClipboard() };
    },
    { wrapper: StoreProvider }
  );
  const leftSelection = select('left-selection', 0);
  const rightSelection = select('right-selection', 2);
  const layers = { left: sourceLayer('left', 0, left), right: sourceLayer('right', 2, right) };
  act(() => {
    result.current.store.canvasRef.current = canvas;
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'same-document-paint',
        history: [
          {
            id: 'open',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'left',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'left',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          selections: [leftSelection, rightSelection],
          activeSelectionId: rightSelection.id,
        },
      },
    });
  });
  const retainedDraw = result.current.layers.drawAllLayers;
  act(() => expect(retainedDraw()).toBe('rendered'));
  const installedContext = pixelHtmlCanvasContexts.get(canvas);
  if (!installedContext) throw new Error('Visible fixture canvas has no pixel context');
  const context = installedContext;
  const readRight = () => Array.from(context.getImageData(2, 0, 2, 2).data);
  expect(readRight()).toEqual(right);
  expect(Array.from(context.getImageData(0, 0, 2, 2).data)).toEqual(left);
  const originalPaint = paintedDocument(canvas);
  expect(originalPaint?.documentId).toBe('same-document-paint');

  function hideRight() {
    act(() => result.current.layers.toggleVisibility('right'));
    const state = result.current.store.getCurrentState();
    expect(state.documentId).toBe(originalPaint?.documentId);
    expect(state.layers.right?.visible).toBe(false);
    expect(state.historyIndex).toBe(1);
    expect(state.history[1]?.actionName).toBe(HIDE_LAYER_ACTION);
    return state;
  }

  function failNextDraw() {
    const previousPaint = paintedDocument(canvas);
    expect(previousPaint?.documentId).toBe(originalPaint?.documentId);
    expect(readRight()).toEqual(right);
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const write = vi.spyOn(context, 'drawImage').mockImplementationOnce(() => {
      throw new Error('Final target blit refused');
    });
    try {
      act(() => expect(result.current.layers.drawAllLayers()).toBe('failed'));
      expect(write).toHaveBeenCalledTimes(2); // final target blit and restoration
      expect(report).toHaveBeenCalledWith(
        'Unable to publish runtime layer presentation',
        expect.objectContaining({ message: 'Final target blit refused' })
      );
    } finally {
      write.mockRestore();
      report.mockRestore();
    }
    expect(paintedDocument(canvas)).toBe(previousPaint);
    expect(readRight()).toEqual(right);
  }

  function drawCurrent() {
    const previousPaint = paintedDocument(canvas);
    act(() => expect(result.current.layers.drawAllLayers()).toBe('rendered'));
    expect(paintedDocument(canvas)).not.toBe(previousPaint);
    expect(readRight()).toEqual(transparent);
  }

  return { result, canvas, context, retainedDraw, readRight, hideRight, failNextDraw, drawCurrent, leftSelection };
}

describe('accepted same-document pixels for Merge All and Copy', () => {
  it('rolls back a faulty paint, then accepts both readers after a fresh committed paint', async () => {
    const { result, hideRight, failNextDraw, drawCurrent } = setup();
    hideRight();
    failNextDraw();
    drawCurrent();

    act(() => expect(result.current.clipboard.copyActiveSelection()).toBe(true));
    expect(Array.from(readPixelSource(result.current.store.selectionClipboard?.bitmap)!.data)).toEqual(transparent);
    await act(async () => {
      const merged = await result.current.layers.mergeAllLayers();
      expect(merged?.source?.kind).toBe('image');
      const raster = readPixelSource(merged?.bitmap)!;
      expect(Array.from(raster.data)).toEqual([
        ...left.slice(0, 8),
        ...transparent.slice(0, 8),
        ...left.slice(8),
        ...transparent.slice(8),
      ]);
    });
    expect(result.current.store.historyIndex).toBe(2);
    expect(result.current.store.history[2]?.actionName).toBe(MERGE_ACTION);
  });

  // Convert the expected failures together with the accepted-paint receipt enforcement on the integration branch.
  it.fails('refuses a retained draw callback before it touches the accepted current canvas', () => {
    const { canvas, context, retainedDraw, readRight, hideRight, drawCurrent } = setup();
    hideRight();
    drawCurrent();
    const acceptedPaint = paintedDocument(canvas);
    const writes = vi.spyOn(context, 'drawImage');
    act(() => expect(retainedDraw()).not.toBe('rendered'));
    expect(writes).not.toHaveBeenCalled();
    expect(paintedDocument(canvas)).toBe(acceptedPaint);
    expect(readRight()).toEqual(transparent);
  });

  it.fails('refuses Merge All before capturing pixels after a failed same-document repaint', async () => {
    const { result, canvas, hideRight, failNextDraw } = setup();
    const state = hideRight();
    failNextDraw();
    capture.mockClear();
    await act(async () => expect(await result.current.layers.mergeAllLayers()).toBeNull());
    expect(capture).not.toHaveBeenCalledWith(canvas);
    expect(result.current.store.getCurrentState().layers).toBe(state.layers);
    expect(result.current.store.history).toBe(state.history);
    expect(result.current.store.historyIndex).toBe(state.historyIndex);
  });

  it.fails('refuses Copy before allocation and keeps the prior clipboard after a failed repaint', () => {
    const { result, hideRight, failNextDraw, leftSelection } = setup();
    act(() => expect(result.current.clipboard.copyActiveSelection(leftSelection)).toBe(true));
    const prior = result.current.store.selectionClipboard;
    expect(Array.from(readPixelSource(prior?.bitmap)!.data)).toEqual(left);
    const state = hideRight();
    failNextDraw();
    const allocations = pixelCanvases.length;
    act(() => expect(result.current.clipboard.copyActiveSelection()).toBe(false));
    expect(pixelCanvases).toHaveLength(allocations);
    expect(result.current.store.selectionClipboard).toBe(prior);
    expect(Array.from(readPixelSource(prior?.bitmap)!.data)).toEqual(left);
    expect(result.current.store.selections).toBe(state.selections);
    expect(result.current.store.history).toBe(state.history);
  });
});
