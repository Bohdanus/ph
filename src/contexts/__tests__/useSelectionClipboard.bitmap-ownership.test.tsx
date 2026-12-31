import { act, renderHook, waitFor } from '@testing-library/react';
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
import * as gestures from '../../hooks/document-gesture.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { pageView } from '../open-physical-scope.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  pixelHtmlCanvasContexts,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const readClipboard = vi.fn();
const conversions = new Map<unknown, () => Promise<TestBitmap>>();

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

/** Real clipboard transport calls the genuine decode callback; only browser file and bitmap decoding are controlled. */
function pngBlob() {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, 2);
  view.setUint32(20, 2);
  bytes.set([8, 6, 0, 0, 0], 24);
  view.setUint32(29, crc32(bytes, 12, 29));
  return new Blob([bytes], { type: 'image/png' });
}

function preparePaste(decoded = bitmap(), holdNative = false, permission?: Promise<void>) {
  const item = { types: ['image/png'], getType: vi.fn(async () => pngBlob()) };
  readClipboard.mockImplementationOnce(async () => {
    await permission;
    return [item];
  });
  const image = new Image(decoded.width, decoded.height);
  vi.mocked(loadDocumentFile).mockResolvedValueOnce({ image, fileName: 'clipboard-image' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const native = vi.fn(async () => {
    if (holdNative) await gate;
    return decoded;
  });
  conversions.set(image, native);
  return { decoded, native, item, release };
}

function startPaste(result: Harness) {
  let pending!: Promise<boolean>;
  act(() => {
    pending = result.current.clipboard.pasteSystemClipboardImage();
  });
  return pending;
}

async function finishPaste(paste: ReturnType<typeof preparePaste>, pending: Promise<boolean>) {
  await act(async () => {
    paste.release();
    await pending;
  });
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
  expect(pageView().heavyHeld()).toBe(false);
  expect(drawPixel(result, canvas, 3, 3)).toEqual([...GREEN]);

  await act(async () => {
    await result.current.history.undo();
  });
  expect(result.current.store.getCurrentState().historyIndex).toBe(state.historyIndex - 1);
  expect(decoded.close).not.toHaveBeenCalled();
  expect(drawPixel(result, canvas, 3, 3)).toEqual([255, 255, 255, 255]);
  await act(async () => {
    await result.current.history.redo();
  });
  expect(result.current.store.getCurrentState().historyIndex).toBe(state.historyIndex);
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
    vi.fn(async (source: unknown) => {
      const convert = conversions.get(source);
      if (convert) return convert();
      return { ...(source as OffscreenCanvas).transferToImageBitmap(), close: vi.fn() };
    })
  );
  installPixelCanvasElement();
  conversions.clear();
  readClipboard.mockReset();
  readClipboard.mockResolvedValue([]);
  vi.mocked(loadDocumentFile).mockReset();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { read: readClipboard } });
});

afterEach(() => {
  gestures.resetDocumentGestures();
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  conversions.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('system clipboard bitmap ownership through the real store (PEWORK-1120)', () => {
  it('starts no decode if the document changes while clipboard permission is pending', async () => {
    const { result, unmount } = setup();
    let releasePermission!: () => void;
    const permission = new Promise<void>((resolve) => {
      releasePermission = resolve;
    });
    const paste = preparePaste(bitmap(), false, permission);
    const pending = startPaste(result);
    try {
      expect(readClipboard).toHaveBeenCalledOnce();
      // Explicit Store replacement fixture, not an ordinary independent Open during held Paste.
      replaceDocument(result);
      expect(snapshotDocument(result).documentId).toBe('replacement-document');
    } finally {
      releasePermission();
      await finishPaste(paste, pending);
    }
    await expect(pending).resolves.toBe(false);
    expect(paste.item.getType).not.toHaveBeenCalled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(paste.native).not.toHaveBeenCalled();
    expect(paste.decoded.close).not.toHaveBeenCalled();
    unmount();
  });

  it('closes a genuine late native bitmap once when a fixture replacement invalidates the paste', async () => {
    const { result, unmount } = setup();
    const paste = preparePaste(bitmap(), true);
    const pending = startPaste(result);
    let replacement: ReturnType<typeof snapshotDocument> | undefined;
    try {
      await waitFor(() => expect(paste.native).toHaveBeenCalledOnce());
      // Fault injection through the internal Store fixture, not an authorized competing Open.
      replaceDocument(result);
      replacement = snapshotDocument(result);
      expect(replacement.documentId).toBe('replacement-document');
      expect(paste.decoded.close).not.toHaveBeenCalled();
    } finally {
      await finishPaste(paste, pending);
    }
    await expect(pending).resolves.toBe(false);
    expect(paste.decoded.close).toHaveBeenCalledOnce();
    expect(snapshotDocument(result)).toEqual(replacement);
    expect(snapshotDocument(result).history).toBe(replacement!.history);
    unmount();
    expect(paste.decoded.close).toHaveBeenCalledOnce();
  });

  it('closes a genuinely decoded bitmap once when an injected same-document gesture refuses insertion', async () => {
    const { result, unmount } = setup();
    const before = snapshotDocument(result);
    const paste = preparePaste(bitmap(), true);
    const pending = startPaste(result);
    try {
      await waitFor(() => expect(paste.native).toHaveBeenCalledOnce());
      // Deliberately inject the late gesture condition at the writer; this does not assert competing user gesture admission.
      vi.spyOn(gestures, 'isDocumentGestureOpen').mockReturnValue(true);
    } finally {
      await finishPaste(paste, pending);
    }
    await expect(pending).resolves.toBe(false);
    expect(paste.decoded.close).toHaveBeenCalledOnce();
    expect(snapshotDocument(result)).toEqual(before);
    expect(snapshotDocument(result).history).toBe(before.history);
    unmount();
    expect(paste.decoded.close).toHaveBeenCalledOnce();
  });

  it('keeps the adopted identity usable through Undo/Redo and closes it once after document disposal', async () => {
    const { result, canvas, unmount } = setup();
    const decoded = bitmap();
    const paste = preparePaste(decoded);

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(true);
    });

    expect(paste.native).toHaveBeenCalledOnce();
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
    const paste = preparePaste(decoded);
    const failure = new Error('append failed before publication');
    appendFault.next = failure;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const pixelBefore = drawPixel(result, canvas, 3, 3);

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(false);
    });

    expect(paste.native).toHaveBeenCalledOnce();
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
    const paste = preparePaste(decoded);
    const walk = vi.spyOn(DocumentPresentationScope.prototype, 'retireUnreferenced').mockImplementationOnce(() => {
      throw new Error('retirement failed');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(true);
    });

    expect(paste.native).toHaveBeenCalledOnce();
    expect(walk).toHaveBeenCalled();
    expect(errors).toHaveBeenCalled();
    await expectAcceptedPaste(result, canvas, decoded);
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });

  it('keeps the accepted bitmap when reporting a presentation finalization fault throws', async () => {
    const { result, canvas, unmount } = setup();
    const decoded = bitmap();
    const paste = preparePaste(decoded);
    const retirementError = new Error('retirement failed');
    const reportingError = new Error('reporting failed');
    const walk = vi.spyOn(DocumentPresentationScope.prototype, 'retireUnreferenced').mockImplementationOnce(() => {
      throw retirementError;
    });
    const errors = vi.spyOn(console, 'error').mockImplementation((message) => {
      if (/^Unable to (retire|finalize)/.test(String(message))) throw reportingError;
    });
    await act(async () => expect(await result.current.clipboard.pasteSystemClipboardImage()).toBe(true));
    expect(paste.native).toHaveBeenCalledOnce();
    expect(walk).toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith('Unable to request a layer presentation promotion', reportingError);
    await expectAcceptedPaste(result, canvas, decoded);
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });

  it('keeps the accepted bitmap when registering a separate presentation cache throws after registration', async () => {
    const { result, canvas, unmount } = setup();
    const decoded = bitmap();
    const paste = preparePaste(decoded);
    const cacheFault = new Error('cache registration failed');
    const track = DocumentPresentationScope.prototype.trackPublished;
    let injected = false;
    vi.spyOn(DocumentPresentationScope.prototype, 'trackPublished').mockImplementation(function (
      this: DocumentPresentationScope,
      ...args
    ) {
      track.apply(this, args);
      if (args[1] !== decoded && !injected) {
        injected = true;
        throw cacheFault;
      }
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await act(async () => expect(await result.current.clipboard.pasteSystemClipboardImage()).toBe(true));
    expect(paste.native).toHaveBeenCalledOnce();
    expect(injected).toBe(true);
    expect(errors).toHaveBeenCalledWith('Unable to request a layer presentation promotion', cacheFault);
    await expectAcceptedPaste(result, canvas, decoded);
    unmount();
    expect(decoded.close).toHaveBeenCalledOnce();
  });

  it('refuses a second paste before reading it, then appends distinct rasters on a fresh request after settlement', async () => {
    const { result, canvas, unmount } = setup();
    const before = snapshotDocument(result);
    const first = preparePaste(bitmap(), true);
    const pending = startPaste(result);
    try {
      await waitFor(() => expect(first.native).toHaveBeenCalledOnce());
      await act(async () => {
        expect(await result.current.clipboard.pasteSystemClipboardImage()).toBe(false);
      });
      expect(readClipboard).toHaveBeenCalledOnce();
      expect(loadDocumentFile).toHaveBeenCalledOnce();
      expect(snapshotDocument(result)).toEqual(before);
    } finally {
      await finishPaste(first, pending);
    }
    await expect(pending).resolves.toBe(true);
    expect(result.current.store.getCurrentState().history).toHaveLength(2);
    expect(first.decoded.close).not.toHaveBeenCalled();
    expect(drawPixel(result, canvas, 3, 3)).toEqual([...GREEN]);

    const second = preparePaste(bitmap());
    await act(async () => expect(await result.current.clipboard.pasteSystemClipboardImage()).toBe(true));
    expect(second.native).toHaveBeenCalledOnce();
    expect(readClipboard).toHaveBeenCalledTimes(2);
    const state = result.current.store.getCurrentState();
    const added = Object.values(state.layers)
      .filter((layer) => !layer.isBedrock)
      .sort((left, right) => left.order - right.order);
    expect(added.map((layer) => layer.bitmap)).toEqual([first.decoded, second.decoded]);
    expect(added[0]!.bitmap).toBe(first.decoded);
    expect(added[1]!.bitmap).toBe(second.decoded);
    expect(state.history.slice(1).map((entry) => entry.layerId)).toEqual(added.map((layer) => layer.id));
    for (const { decoded } of [first, second]) expect(decoded.close).not.toHaveBeenCalled();
    act(() => {
      result.current.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    for (const { decoded } of [first, second]) expect(decoded.close).toHaveBeenCalledOnce();
    unmount();
  });
});
