import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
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

const appendFault = vi.hoisted(() => ({ next: null as Error | null }));
vi.mock('../history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-timeline.ts')>();
  return {
    ...actual,
    // The dispatcher's first step of an append, before anything is published.
    updateHistoryTimeline: (...args: Parameters<typeof actual.updateHistoryTimeline>) => {
      const fault = appendFault.next;
      appendFault.next = null;
      if (fault) throw fault;
      return actual.updateHistoryTimeline(...args);
    },
  };
});

const SIZE = { width: 8, height: 8 };
const GREEN: readonly [number, number, number, number] = [0, 200, 0, 255];

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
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
    result.current.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, size: SIZE, isBedrock: true },
      true,
      undefined,
      { hasUnsavedChanges: false }
    );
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
    hasUnsavedChanges: state.hasUnsavedChanges,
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

/** The accepted layer survives Undo/Redo with an open bitmap, which closes once when the document goes. */
async function expectAcceptedPaste(result: Harness, canvas: HTMLCanvasElement, decoded: TestBitmap) {
  const state = result.current.store.getCurrentState();
  expect(state.layers[state.activeLayerId!]?.bitmap).toBe(decoded);
  expect(state.history[state.historyIndex]?.actionName).toBe(NEW_LAYER_ACTION);
  expect(state.history).toHaveLength(2);
  expect(state.hasUnsavedChanges).toBe(true);
  expect(decoded.close).not.toHaveBeenCalled();

  await act(async () => {
    await result.current.history.undo();
  });
  expect(decoded.close).not.toHaveBeenCalled();
  await act(async () => {
    await result.current.history.redo();
  });
  expect(decoded.close).not.toHaveBeenCalled();
  expect(drawPixel(result, canvas, 3, 3)).toEqual([...GREEN]);

  act(() => {
    result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
  });
  expect(decoded.close).toHaveBeenCalledOnce();
}

beforeEach(() => {
  appendFault.next = null;
  stubPixelOffscreenCanvas();
  // Layer presentation caches are promoted through `createImageBitmap`; keep their pixels so the bedrock stays visible.
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: OffscreenCanvas) => ({ ...source.transferToImageBitmap(), close: vi.fn() }))
  );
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

  it('closes the bitmap once and changes nothing when the append throws before publication', async () => {
    const { result, canvas, unmount } = setup();
    const before = snapshotDocument(result);
    const decoded = bitmap();
    readImageFromClipboardMock.mockResolvedValueOnce({ bitmap: decoded, mimeType: 'image/png' });
    const failure = new Error('append failed before publication');
    appendFault.next = failure;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const pixelBefore = drawPixel(result, canvas, 3, 3);

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(false);
    });

    expect(errors).toHaveBeenCalledExactlyOnceWith('Unable to paste system clipboard image', failure);
    expect(decoded.close).toHaveBeenCalledOnce();
    expect(snapshotDocument(result)).toEqual(before);
    expect(pixelBefore).toEqual([255, 255, 255, 255]);
    expect(drawPixel(result, canvas, 3, 3)).toEqual(pixelBefore);
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });

  it('keeps the accepted bitmap when the retirement walk fails after publication', async () => {
    const { result, canvas, unmount } = setup();
    const decoded = bitmap();
    readImageFromClipboardMock.mockResolvedValueOnce({ bitmap: decoded, mimeType: 'image/png' });
    const walk = vi.spyOn(DocumentPresentationScope.prototype, 'retireUnreferenced').mockImplementationOnce(() => {
      throw new Error('retirement failed');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(true);
    });

    expect(walk).toHaveBeenCalled();
    expect(errors).toHaveBeenCalled();
    await expectAcceptedPaste(result, canvas, decoded);
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });

  // Neither throw happens on a healthy store: both are forced, to hold the paste hook to the
  // ownership that had already moved when the error reached it.
  it.each([
    [
      'the dispatcher throws while reporting a finalization failure',
      () => {
        vi.spyOn(DocumentPresentationScope.prototype, 'retireUnreferenced').mockImplementationOnce(() => {
          throw new Error('retirement failed');
        });
        vi.spyOn(console, 'error').mockImplementation((message) => {
          if (/^Unable to (retire|finalize)/.test(String(message))) throw new Error('reporting failed');
        });
      },
    ],
    [
      'adoption throws after registering the raster',
      () => {
        const track = DocumentPresentationScope.prototype.trackPublished;
        vi.spyOn(DocumentPresentationScope.prototype, 'trackPublished').mockImplementationOnce(function (
          this: DocumentPresentationScope,
          ...args
        ) {
          track.apply(this, args);
          throw new Error('adoption failed');
        });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
      },
    ],
  ])('leaves the accepted bitmap open when %s', async (_label, injectFault) => {
    const { result, canvas, unmount } = setup();
    const decoded = bitmap();
    readImageFromClipboardMock.mockResolvedValueOnce({ bitmap: decoded, mimeType: 'image/png' });
    injectFault();

    let pasted: boolean | undefined;
    await act(async () => {
      pasted = await result.current.clipboard.pasteSystemClipboardImage();
    });

    expect(console.error).toHaveBeenCalledWith('Unable to paste system clipboard image', expect.any(Error));
    await expectAcceptedPaste(result, canvas, decoded);
    expect(pasted).toBe(true);
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['first then second', [0, 1]],
    ['second then first', [1, 0]],
  ])('appends both same-document pastes when they resolve %s', async (_label, order) => {
    const { result, unmount } = setup();
    const pastes = [startDeferredPaste(result), startDeferredPaste(result)];

    for (const index of order) {
      await act(async () => {
        pastes[index]!.resolve();
        await expect(pastes[index]!.pending).resolves.toBe(true);
      });
    }

    const state = result.current.store.getCurrentState();
    const added = Object.values(state.layers)
      .filter((layer) => !layer.isBedrock)
      .sort((left, right) => left.order - right.order);
    expect(added.map((layer) => layer.bitmap)).toEqual(order.map((index) => pastes[index]!.decoded));
    expect(state.history.slice(1).map((entry) => entry.layerId)).toEqual(added.map((layer) => layer.id));
    for (const { decoded } of pastes) expect(decoded.close).not.toHaveBeenCalled();
    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    for (const { decoded } of pastes) expect(decoded.close).toHaveBeenCalledOnce();
    unmount();
  });
});
