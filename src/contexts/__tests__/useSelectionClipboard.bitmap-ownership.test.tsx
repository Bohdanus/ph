import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  pixelHtmlCanvasContexts,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const readImageFromClipboardMock = vi.hoisted(() => vi.fn());
vi.mock('../../util/clipboard.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/clipboard.ts')>()),
  readImageFromClipboard: readImageFromClipboardMock,
}));

const SIZE = { width: 8, height: 8 };
const GREEN: readonly [number, number, number, number] = [0, 200, 0, 255];

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), clipboard: useSelectionClipboard() };
}

type Harness = { current: ReturnType<typeof useHarness> };
type TestBitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };

function bitmap(width = 2, height = 2): TestBitmap {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) pixels.set(GREEN, offset);
  return { width, height, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as TestBitmap;
}

function setup() {
  const canvas = document.createElement('canvas');
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = canvas;
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, size: SIZE, isBedrock: true }, true);
  });
  return { result, canvas, unmount };
}

function startDeferredPaste(result: Harness) {
  const decoded = bitmap();
  let resolveRead!: (value: { bitmap: TestBitmap; mimeType: string }) => void;
  readImageFromClipboardMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRead = resolve;
      })
  );
  let pending!: Promise<boolean>;
  act(() => {
    pending = result.current.clipboard.pasteSystemClipboardImage();
  });
  return {
    decoded,
    pending,
    resolve: () => resolveRead({ bitmap: decoded, mimeType: 'image/png' }),
  };
}

function replaceDocument(result: Harness) {
  const layer = Object.values(result.current.store.getCurrentState().layers)[0]!;
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'replacement-document',
        history: [
          {
            id: 'replacement-baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: layer.id,
            documentSource: {
              layers: { [layer.id]: layer },
              size: SIZE,
              frame: { x: 0, y: 0, ...SIZE },
            },
          },
        ],
        historyIndex: 0,
        updates: {
          layers: { [layer.id]: layer },
          totalSize: SIZE,
          documentFrame: { x: 0, y: 0, ...SIZE },
          hasImage: true,
        },
      },
    });
  });
}

function snapshotDocument(result: Harness) {
  const state = result.current.store.getCurrentState();
  return {
    documentId: state.documentId,
    documentRevision: state.documentRevision,
    logicalLayers: Object.fromEntries(
      Object.entries(state.layers).map(([id, layer]) => [
        id,
        {
          id: layer.id,
          name: layer.name,
          isBedrock: layer.isBedrock,
          order: layer.order,
          pos: layer.pos,
          source: layer.source,
        },
      ])
    ),
    activeLayerId: state.activeLayerId,
    history: state.history,
    historyIndex: state.historyIndex,
  };
}

function drawPixel(result: Harness, canvas: HTMLCanvasElement, x: number, y: number) {
  act(() => {
    result.current.layers.drawAllLayers();
  });
  const context = pixelHtmlCanvasContexts.get(canvas);
  if (!context) throw new Error('the workspace canvas has no pixel context');
  return Array.from(context.getImageData(x, y, 1, 1).data);
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  readImageFromClipboardMock.mockReset();
  readImageFromClipboardMock.mockResolvedValue(null);
});

afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('system clipboard bitmap ownership through the real store (PEWORK-1120)', () => {
  it('closes a decoded bitmap once when document A is replaced by B while the read is pending', async () => {
    const { result, unmount } = setup();
    const deferred = startDeferredPaste(result);

    replaceDocument(result);
    const replacement = snapshotDocument(result);
    await act(async () => {
      deferred.resolve();
      await deferred.pending;
    });

    await expect(deferred.pending).resolves.toBe(false);
    expect(deferred.decoded.close).toHaveBeenCalledOnce();
    const current = snapshotDocument(result);
    expect(current.documentId).toBe('replacement-document');
    expect(current.documentRevision).toBe(replacement.documentRevision);
    expect(current.logicalLayers).toEqual(replacement.logicalLayers);
    expect(current.activeLayerId).toBe(replacement.activeLayerId);
    expect(current.history).toBe(replacement.history);
    expect(current.historyIndex).toBe(replacement.historyIndex);
    unmount();
    expect(deferred.decoded.close).toHaveBeenCalledOnce();
  });

  it('closes a decoded bitmap once when a same-document gesture refuses insertion', async () => {
    const { result, unmount } = setup();
    const deferred = startDeferredPaste(result);
    const before = snapshotDocument(result);
    let gestureClaimed = false;

    await act(async () => {
      deferred.resolve();
      // The clipboard continuation enters createLayerFromBitmap first. Its
      // immutableRaster await then gives this claim a turn before the writer's
      // post-await freshness/gesture guard.
      queueMicrotask(() => {
        gestureClaimed = claimDocumentGesture('paint-stroke', 23);
      });
      await deferred.pending;
    });

    expect(gestureClaimed).toBe(true);
    await expect(deferred.pending).resolves.toBe(false);
    expect(deferred.decoded.close).toHaveBeenCalledOnce();
    const current = snapshotDocument(result);
    expect(current.documentId).toBe(before.documentId);
    expect(current.documentRevision).toBe(before.documentRevision);
    expect(current.logicalLayers).toEqual(before.logicalLayers);
    expect(current.activeLayerId).toBe(before.activeLayerId);
    expect(current.history).toBe(before.history);
    expect(current.historyIndex).toBe(before.historyIndex);
    unmount();
    expect(deferred.decoded.close).toHaveBeenCalledOnce();
  });

  it('keeps the adopted identity usable through Undo/Redo and closes it once after document disposal', async () => {
    const { result, canvas, unmount } = setup();
    const decoded = bitmap();
    readImageFromClipboardMock.mockResolvedValueOnce({ bitmap: decoded, mimeType: 'image/png' });

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(true);
    });

    const state = result.current.store.getCurrentState();
    const layer = state.layers[state.activeLayerId!]!;
    const pasteIndex = state.historyIndex;
    expect(state.history[pasteIndex]?.actionName).toBe(NEW_LAYER_ACTION);
    expect(layer.bitmap).toBe(decoded);
    expect(layer.source?.kind).toBe('image');
    expect(layer.source?.kind === 'image' ? layer.source.bitmap : null).toBe(decoded);
    expect(decoded.close).not.toHaveBeenCalled();
    expect(drawPixel(result, canvas, 3, 3)).toEqual([...GREEN]);

    await act(async () => {
      await result.current.history.undo();
    });
    expect(result.current.store.getCurrentState().historyIndex).toBe(pasteIndex - 1);
    expect(decoded.close).not.toHaveBeenCalled();
    expect(drawPixel(result, canvas, 3, 3)).toEqual([255, 255, 255, 255]);

    await act(async () => {
      await result.current.history.redo();
    });
    const redone = result.current.store.getCurrentState();
    expect(redone.historyIndex).toBe(pasteIndex);
    const redoneLayer = Object.values(redone.layers).find((candidate) => !candidate.isBedrock)!;
    expect(redoneLayer.source?.kind).toBe('image');
    expect(redoneLayer.source?.kind === 'image' ? redoneLayer.source.bitmap : null).toBe(decoded);
    expect(decoded.close).not.toHaveBeenCalled();
    expect(drawPixel(result, canvas, 3, 3)).toEqual([...GREEN]);

    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    expect(decoded.close).toHaveBeenCalledOnce();
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });
});
