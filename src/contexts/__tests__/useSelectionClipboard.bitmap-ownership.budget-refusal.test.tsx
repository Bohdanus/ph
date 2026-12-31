import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { pageView } from '../open-physical-scope.ts';
import { FreshBacking } from '../physical-backing-custody.ts';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../raster-utils.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

const read = vi.hoisted(() => vi.fn<Clipboard['read']>());
vi.mock('../../util/clipboard.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/clipboard.ts')>();
  return {
    ...actual,
    readImageFromClipboard: (params: Parameters<typeof actual.readImageFromClipboard>[0]) =>
      actual.readImageFromClipboard({ ...params, clipboard: { read } }),
  };
});
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

const SIZE = { width: 8, height: 8 };

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers(), clipboard: useSelectionClipboard() };
}

/** A decoded clipboard bitmap whose declared size is what the pixel budget reads; it carries no pixels. */
function declaredBitmap(width: number, height: number) {
  return { width, height, close: vi.fn() } as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  read.mockReset();
  vi.mocked(loadDocumentFile).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('owned clipboard decoder output rejected before layer creation (PEWORK-1159)', () => {
  it.each([
    ['over the document pixel budget', MAX_CREATABLE_DOCUMENT_PIXELS + 1, 1],
    ['invalid at backing confirmation', 0, 4],
  ])('is closed exactly once, and the document is untouched, when it is %s', async (_label, width, height) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const canvas = document.createElement('canvas');
    const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
    act(() => {
      result.current.store.canvasRef.current = canvas;
      result.current.store.toolOverlayRef.current = document.createElement('canvas');
      result.current.store.previewLayers.current = {};
      result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, size: SIZE, isBedrock: true }, true);
    });
    await waitFor(() => expect(pageView().heavyHeld()).toBe(false));
    const before = result.current.store.getCurrentState();
    const refused = declaredBitmap(width, height);
    const source = Object.assign(document.createElement('img'), SIZE);
    const getType = vi.fn(async () => new Blob(['fixture image'], { type: 'image/png' }));
    read.mockResolvedValueOnce([{ types: ['image/png'], getType, presentationStyle: 'unspecified' }]);
    vi.mocked(loadDocumentFile).mockResolvedValueOnce({ fileName: 'clipboard.png', image: source });
    const nativeDecode = vi.fn(async (_image: ImageBitmapSource) => refused);
    vi.stubGlobal('createImageBitmap', nativeDecode);
    const confirmBacking = vi.spyOn(FreshBacking.prototype, 'confirm');

    await act(async () => {
      await expect(result.current.clipboard.pasteSystemClipboardImage()).resolves.toBe(false);
    });

    expect(getType).toHaveBeenCalledExactlyOnceWith('image/png');
    expect(nativeDecode).toHaveBeenCalledOnce();
    expect(nativeDecode.mock.calls[0]?.[0]).toBe(source);
    expect(refused.close).toHaveBeenCalledOnce();
    expect(confirmBacking).toHaveBeenCalledOnce();
    if (width === 0) {
      expect(confirmBacking.mock.results[0]).toMatchObject({
        type: 'throw',
        value: { code: 'invalid-size', message: expect.stringContaining('width must be a positive safe integer') },
      });
    } else {
      expect(confirmBacking).toHaveReturnedTimes(1);
      expect(consoleError).toHaveBeenCalledExactlyOnceWith(
        'Unable to paste system clipboard image',
        expect.objectContaining({ message: expect.stringContaining('Clipboard image is too large') })
      );
    }
    const after = result.current.store.getCurrentState();
    expect(after.layers).toBe(before.layers);
    expect(after.history).toBe(before.history);
    expect(after).toMatchObject({
      historyIndex: before.historyIndex,
      documentId: before.documentId,
      documentRevision: before.documentRevision,
      branchRevision: before.branchRevision,
      activeLayerId: before.activeLayerId,
      hasUnsavedChanges: before.hasUnsavedChanges,
    });
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    unmount();
    expect(refused.close).toHaveBeenCalledOnce();
  });
});
