import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockCanvas, createMockImageBitmap } from '@/__tests__/fixtures/canvas.ts';
import { stubPixelOffscreenCanvas } from '@/__tests__/fixtures/pixelCanvas.ts';
import type { Selection, SelectionClipboard } from '../general-types.ts';
import type { Action } from '../StoreContext.tsx';
import type { DocumentFrame } from '../document-frame.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { deriveLayerNameAndOrder } from '../layer-utils.ts';

const dispatchMock = vi.hoisted(() => vi.fn());
const createLayerFromBitmapMock = vi.hoisted(() => vi.fn());
const readImageFromClipboardMock = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(
  (): {
    activeSelectionId: string | null;
    documentId: string;
    documentRevision: number;
    documentFrame: DocumentFrame | undefined;
    layers: Record<string, { name: string }> | undefined;
    selectionClipboard: SelectionClipboard | null;
    selections: Selection[];
    totalSize: { width: number; height: number };
    isStoreMounted: boolean;
  } => ({
    activeSelectionId: null,
    documentId: 'document-1',
    documentRevision: 0,
    documentFrame: undefined,
    layers: undefined,
    selectionClipboard: null,
    selections: [],
    totalSize: { width: 100, height: 100 },
    isStoreMounted: true,
  })
);

const sourceCanvas = createMockCanvas({ width: 100, height: 100 });

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [
    {
      activeSelectionId: storeState.activeSelectionId,
      canvasRef: { current: sourceCanvas },
      getCurrentState: () => storeState,
      isStoreMounted: () => storeState.isStoreMounted,
      isWorkspaceShell: () => false,
      documentId: storeState.documentId,
      documentRevision: storeState.documentRevision,
      documentFrame: storeState.documentFrame,
      layers: storeState.layers,
      selectionClipboard: storeState.selectionClipboard,
      selections: storeState.selections,
      totalSize: storeState.totalSize,
    },
    dispatchMock,
  ],
}));

vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    createLayerFromBitmap: createLayerFromBitmapMock,
  }),
}));

vi.mock('../../util/clipboard.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/clipboard.ts')>()),
  readImageFromClipboard: readImageFromClipboardMock,
}));

let lastPaste: Promise<boolean> | null = null;

const ClipboardProbe = () => {
  const { copyActiveSelection, pasteSelectionClipboard, pasteSystemClipboardImage } = useSelectionClipboard();

  return (
    <div>
      <button onClick={() => copyActiveSelection()}>Copy</button>
      <button
        onClick={() => {
          lastPaste = pasteSelectionClipboard();
        }}
      >
        Paste
      </button>
      <button
        onClick={() => {
          lastPaste = pasteSystemClipboardImage();
        }}
      >
        Paste System Image
      </button>
    </div>
  );
};

function createLassoSelection(): Selection {
  return {
    geometry: 'polygon',
    id: 'selection-1',
    isActive: true,
    lifecycle: 'committed',
    points: [
      [
        { x: 0, y: 0 },
        { x: 30, y: 0 },
        { x: 30, y: 40 },
        { x: 0, y: 40 },
      ],
    ],
    pos: { x: 10, y: 20, width: 30, height: 40 },
    sourceTool: 'freehand-lasso',
  };
}

function createClipboard(overrides: Partial<SelectionClipboard> = {}): SelectionClipboard {
  return {
    bitmap: createMockImageBitmap(30, 40),
    copiedAt: 123,
    name: 'Selection copy',
    pos: { x: 10, y: 20, width: 30, height: 40 },
    sourceSelectionId: 'selection-1',
    sourceTool: 'freehand-lasso',
    ...overrides,
  };
}

function createOversizedBmpBlob(): Blob {
  const bytes = new Uint8Array(54);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x4d42, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, 10_001, true);
  view.setInt32(22, 10_000, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  return new Blob([bytes], { type: 'image/bmp' });
}

function createPhotoshopSignatureBlob(): Blob {
  return new Blob([new Uint8Array([0x38, 0x42, 0x50, 0x53])], { type: 'image/png' });
}

function createRle8BmpBlob(): Blob {
  const pixelOffset = 14 + 40 + 256 * 4;
  const bytes = new Uint8Array(pixelOffset + 2);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x4d42, true);
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, pixelOffset, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, 2, true);
  view.setInt32(22, 2, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 8, true);
  view.setUint32(30, 1, true);
  view.setUint32(34, 2, true);
  view.setUint32(46, 256, true);
  bytes.set([0, 1], pixelOffset);
  return new Blob([bytes], { type: 'image/bmp' });
}

function createBmpWithOversizedEmbeddedPng(): Blob {
  const pixelOffset = 14 + 40;
  const bytes = new Uint8Array(pixelOffset + 33);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x4d42, true);
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, pixelOffset, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, 2, true);
  view.setInt32(22, 2, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 0, true);
  view.setUint32(30, 5, true);
  view.setUint32(34, 33, true);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pixelOffset);
  view.setUint32(pixelOffset + 16, 100_000, false);
  view.setUint32(pixelOffset + 20, 100_000, false);
  return new Blob([bytes], { type: 'image/bmp' });
}

type ClipboardDecodeOptions = Readonly<{ decodeImage: (blob: Blob, mimeType: string) => Promise<ImageBitmap> }>;

function provideDecodedClipboardImage(bitmap: ImageBitmap) {
  const nativeDecode = vi.fn(() => Promise.resolve(bitmap));
  vi.stubGlobal('createImageBitmap', nativeDecode);
  readImageFromClipboardMock.mockImplementation(async ({ decodeImage }: ClipboardDecodeOptions) => ({
    bitmap: await decodeImage(createRle8BmpBlob(), 'image/bmp'),
    mimeType: 'image/bmp',
  }));
  return nativeDecode;
}

const paste = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Paste' }));
  return lastPaste;
};

// These dispatch-only tests have no mounted reducer. Opt in to the two Copy writes, preserving
// exact accepted clipboard identity; merely recording a dispatch is not Store acceptance.
const acceptedCopyCanvases = new Set<OffscreenCanvas>();
function acceptCopyWrites() {
  dispatchMock.mockImplementation((action: Action) => {
    if (action.type === 'SET_SELECTION_CLIPBOARD' && action.payload) {
      storeState.selectionClipboard = action.payload;
      if (action.payload.bitmap instanceof OffscreenCanvas) acceptedCopyCanvases.add(action.payload.bitmap);
    } else if (action.type === 'MARK_SELECTION_COPIED') {
      storeState.selections = storeState.selections.map((selection) =>
        selection.id === action.payload.id
          ? {
              ...selection,
              metadata: { ...selection.metadata, copiedAtVersion: (selection.metadata?.copiedAtVersion ?? 0) + 1 },
            }
          : selection
      );
    }
  });
}

function resetAcceptedFixtureCopies() {
  // The fake Store (not the Copy producer) owns only accepted fixture canvases.
  // The pixel stub resets dimensions to zero; this does not prove native/GPU backing release.
  for (const canvas of acceptedCopyCanvases) {
    canvas.width = 0;
    canvas.height = 0;
  }
  acceptedCopyCanvases.clear();
  storeState.selectionClipboard = null;
}

const resetStoreState = () => {
  dispatchMock.mockReset();
  createLayerFromBitmapMock.mockReset();
  createLayerFromBitmapMock.mockResolvedValue(true);
  readImageFromClipboardMock.mockReset();
  readImageFromClipboardMock.mockResolvedValue(null);
  lastPaste = null;
  storeState.activeSelectionId = 'selection-1';
  storeState.documentId = 'document-1';
  storeState.documentRevision = 0;
  storeState.documentFrame = undefined;
  storeState.layers = undefined;
  storeState.selectionClipboard = null;
  storeState.selections = [createLassoSelection()];
  storeState.totalSize = { width: 100, height: 100 };
  storeState.isStoreMounted = true;
};

describe('useSelectionClipboard', () => {
  beforeEach(() => {
    resetStoreState();
  });

  afterEach(() => {
    resetAcceptedFixtureCopies();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('copies the active lasso selection from the merged visible canvas into the in-app clipboard', () => {
    stubPixelOffscreenCanvas();
    acceptCopyWrites();
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    expect(dispatchMock).toHaveBeenCalledWith({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: expect.objectContaining({
        name: 'Selection copy',
        pos: { x: 9, y: 19, width: 32, height: 42 },
        sourceSelectionId: 'selection-1',
        sourceTool: 'freehand-lasso',
      }),
    });
    expect(dispatchMock).toHaveBeenNthCalledWith(2, { type: 'MARK_SELECTION_COPIED', payload: { id: 'selection-1' } });
    expect(dispatchMock).toHaveBeenCalledTimes(2);
    expect(storeState.selectionClipboard).toBe(dispatchMock.mock.calls[0]![0].payload);
    expect(storeState.selectionClipboard!.bitmap).toMatchObject({ width: 32, height: 42 });
    expect(storeState.selections[0]?.metadata?.copiedAtVersion).toBe(1);
  });

  it('retires the private snapshot and does not mark Copy if the Store did not accept the write', () => {
    stubPixelOffscreenCanvas();
    const previous = createClipboard();
    storeState.selectionClipboard = previous;
    const { result } = renderHook(() => useSelectionClipboard());
    // Default recording-only dispatch deliberately refuses to publish a new clipboard.
    expect(result.current.copyActiveSelection()).toBe(false);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const action = dispatchMock.mock.calls[0]![0];
    expect(action.type).toBe('SET_SELECTION_CLIPBOARD');
    expect(action.payload.bitmap).not.toBe(previous.bitmap);
    expect(action.payload.bitmap).toMatchObject({ width: 0, height: 0 });
    expect(storeState.selectionClipboard).toBe(previous);
    expect(storeState.selections[0]?.metadata?.copiedAtVersion).toBeUndefined();
  });

  it('rejects an oversized clipboard image before cloning or creating a layer', async () => {
    const OriginalOffscreenCanvas = globalThis.OffscreenCanvas;
    const allocations = vi.fn();
    class RecordingOffscreenCanvas extends OriginalOffscreenCanvas {
      constructor(width: number, height: number) {
        allocations(width, height);
        super(width, height);
      }
    }
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas);
    storeState.selectionClipboard = createClipboard({
      bitmap: createMockImageBitmap(10_001, 10_000),
      pos: { x: 0, y: 0, width: 10_001, height: 10_000 },
    });
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);
    expect(allocations).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('pastes the in-app clipboard bitmap as an independent new layer at the copied selection position', () => {
    const clipboardBitmap = createMockImageBitmap(30, 40);
    storeState.selectionClipboard = {
      bitmap: clipboardBitmap,
      copiedAt: 123,
      name: 'Selection copy',
      pos: { x: 10, y: 20, width: 30, height: 40 },
      sourceSelectionId: 'selection-1',
      sourceTool: 'freehand-lasso',
    };

    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste' }));

    expect(createLayerFromBitmapMock).toHaveBeenCalledWith(
      {
        bitmap: expect.any(OffscreenCanvas),
        name: 'Layer 1',
        pos: { x: 35, y: 30, width: 30, height: 40 },
      },
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
    expect(createLayerFromBitmapMock.mock.calls[0][0].bitmap).not.toBe(clipboardBitmap);
  });

  it('pastes a system clipboard image as a centered new layer', async () => {
    const bitmap = createMockImageBitmap(20, 10);
    provideDecodedClipboardImage(bitmap);
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(true);
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      {
        bitmap,
        name: 'Layer 1',
        pos: { x: 40, y: 45, width: 20, height: 10 },
      },
      false,
      expect.any(Function),
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      // The charge of the operation that decoded it, which the append must find still confirming exactly this bitmap.
      expect.objectContaining({ keep: expect.any(Function), transfer: expect.any(Function) })
    );
    expect(bitmap.close).not.toHaveBeenCalled();
  });

  it('centres a system image in the frame that is live AFTER the clipboard read resolves', async () => {
    storeState.documentFrame = { x: 0, y: 0, width: 100, height: 100 };
    const bitmap = createMockImageBitmap(20, 10);
    let resolveRead!: (value: { bitmap: ImageBitmap; mimeType: string } | null) => void;
    readImageFromClipboardMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    // The same document and revision, but the frame moved while the read was pending.
    storeState.documentFrame = { x: -30, y: 15, width: 80, height: 60 };
    storeState.totalSize = { width: 80, height: 60 };
    resolveRead({ bitmap, mimeType: 'image/png' });

    await expect(lastPaste).resolves.toBe(true);
    // Canvas (30, 25) in the live 80x60 frame, plus the live origin (-30, 15).
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      {
        bitmap,
        name: 'Layer 1',
        pos: { x: 0, y: 40, width: 20, height: 10 },
      },
      false,
      expect.any(Function),
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      // This reader hands over a bitmap without running the decode callback, so no operation charged it: nothing to carry.
      undefined
    );
  });

  it('closes a clipboard image decoded for a document that was replaced during native decode', async () => {
    const bitmap = createMockImageBitmap(20, 10);
    let resolveNative!: (value: ImageBitmap) => void;
    const nativeDecode = vi.fn(
      () =>
        new Promise<ImageBitmap>((resolve) => {
          resolveNative = resolve;
        })
    );
    vi.stubGlobal('createImageBitmap', nativeDecode);
    readImageFromClipboardMock.mockImplementation(async ({ decodeImage }: ClipboardDecodeOptions) => ({
      bitmap: await decodeImage(createRle8BmpBlob(), 'image/bmp'),
      mimeType: 'image/bmp',
    }));
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await waitFor(() => expect(nativeDecode).toHaveBeenCalledOnce());
    storeState.documentId = 'incoming-document';
    storeState.documentRevision += 1;

    await act(async () => {
      resolveNative(bitmap);
      await lastPaste;
    });

    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('refuses a selection paste dispatched after replacement but before React renders it', async () => {
    stubPixelOffscreenCanvas();
    storeState.selectionClipboard = createClipboard();
    render(<ClipboardProbe />);

    storeState.documentId = 'incoming-document';
    storeState.documentRevision += 1;
    storeState.selectionClipboard = createClipboard({ name: 'Incoming selection' });

    await expect(paste()).resolves.toBe(false);
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('does not begin a system clipboard read after the owning StoreProvider unmounts', async () => {
    const api = renderHook(() => useSelectionClipboard()).result.current;
    storeState.isStoreMounted = false;

    await expect(api.pasteSystemClipboardImage()).resolves.toBe(false);
    expect(readImageFromClipboardMock).not.toHaveBeenCalled();
  });

  it('keeps native BMP compression support after bounded clipboard preflight', async () => {
    const source = createRle8BmpBlob();
    const bitmap = createMockImageBitmap(2, 2);
    const createBitmap = vi.fn<(source: Blob | ImageBitmapSource) => Promise<ImageBitmap>>().mockResolvedValue(bitmap);
    vi.stubGlobal('createImageBitmap', createBitmap);
    readImageFromClipboardMock.mockImplementationOnce(
      async (options: { decodeImage: (blob: Blob, mimeType: string) => Promise<ImageBitmap> }) => ({
        bitmap: await options.decodeImage(source, 'image/bmp'),
        mimeType: 'image/bmp',
      })
    );
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(true);

    expect(createBitmap).toHaveBeenCalledTimes(1);
    expect(createBitmap.mock.calls[0][0]).toBeInstanceOf(Blob);
    expect(createBitmap.mock.calls[0][0]).toHaveProperty('size', source.size);
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bitmap, pos: { x: 49, y: 49, width: 2, height: 2 } }),
      false,
      expect.any(Function),
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      // The charge of the operation that decoded it, which the append must find still confirming exactly this bitmap.
      expect.objectContaining({ keep: expect.any(Function), transfer: expect.any(Function) })
    );
  });

  it('rejects BMPs with embedded images before native decoding', async () => {
    const source = createBmpWithOversizedEmbeddedPng();
    const createBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createBitmap);
    readImageFromClipboardMock.mockImplementationOnce(
      async (options: { decodeImage: (blob: Blob, mimeType: string) => Promise<ImageBitmap> }) => {
        try {
          const bitmap = await options.decodeImage(source, 'image/bmp');
          return { bitmap, mimeType: 'image/bmp' };
        } catch {
          return null;
        }
      }
    );
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(createBitmap).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('closes a system clipboard bitmap when layer creation rejects', async () => {
    const bitmap = createMockImageBitmap(20, 10);
    const failure = new Error('layer creation failed');
    provideDecodedClipboardImage(bitmap);
    createLayerFromBitmapMock.mockRejectedValueOnce(failure);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(bitmap.close).toHaveBeenCalledExactlyOnceWith();
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith('Unable to paste system clipboard image', failure);
    consoleErrorSpy.mockRestore();
  });

  it('closes and reports failure when layer creation is refused', async () => {
    const bitmap = createMockImageBitmap(20, 10);
    provideDecodedClipboardImage(bitmap);
    createLayerFromBitmapMock.mockResolvedValueOnce(false);
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(createLayerFromBitmapMock).toHaveBeenCalledTimes(1);
    expect(bitmap.close).toHaveBeenCalledExactlyOnceWith();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('closes an oversized system clipboard bitmap before creating a layer', async () => {
    const bitmap = createMockImageBitmap(10_001, 10_000);
    provideDecodedClipboardImage(bitmap);
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(bitmap.close).toHaveBeenCalledExactlyOnceWith();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('preflights an oversized system clipboard image before browser bitmap decoding', async () => {
    const createImageBitmapSpy = vi.spyOn(globalThis, 'createImageBitmap');
    readImageFromClipboardMock.mockImplementation(async ({ decodeImage }) => {
      expect(decodeImage).toBeTypeOf('function');
      try {
        const bitmap = await decodeImage(createOversizedBmpBlob(), 'image/bmp');
        return { bitmap, mimeType: 'image/bmp' };
      } catch {
        return null;
      }
    });
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(createImageBitmapSpy).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('rejects a Photoshop document disguised as a clipboard raster before browser decoding', async () => {
    const createImageBitmapSpy = vi.spyOn(globalThis, 'createImageBitmap');
    readImageFromClipboardMock.mockImplementation(async ({ decodeImage }) => {
      expect(decodeImage).toBeTypeOf('function');
      try {
        const bitmap = await decodeImage(createPhotoshopSignatureBlob(), 'image/png');
        return { bitmap, mimeType: 'image/png' };
      } catch {
        return null;
      }
    });
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(createImageBitmapSpy).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('rejects clipboard image types without a bounded preflight path', async () => {
    const createImageBitmapSpy = vi.spyOn(globalThis, 'createImageBitmap');
    readImageFromClipboardMock.mockImplementation(async ({ decodeImage }) => {
      expect(decodeImage).toBeTypeOf('function');
      try {
        const bitmap = await decodeImage(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/avif' }), 'image/avif');
        return { bitmap, mimeType: 'image/avif' };
      } catch {
        return null;
      }
    });
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(createImageBitmapSpy).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });

  it('refuses a system clipboard image when no image item is available', async () => {
    render(<ClipboardProbe />);

    fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
    await expect(lastPaste).resolves.toBe(false);
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
  });
});

describe('pasteSelectionClipboard', () => {
  const clonedCanvases: RecordingOffscreenCanvas[] = [];

  class RecordingOffscreenCanvas {
    width = 0;
    height = 0;
    drawImage = vi.fn();

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      clonedCanvases.push(this);
    }

    getContext() {
      return { drawImage: this.drawImage };
    }
  }

  beforeEach(() => {
    resetStoreState();
    clonedCanvases.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reports failure and creates no layer when the clipboard is empty', async () => {
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);

    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('reports failure when layer creation refuses a selection clipboard paste', async () => {
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas);
    storeState.selectionClipboard = createClipboard();
    createLayerFromBitmapMock.mockResolvedValueOnce(false);
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);
    expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
  });

  it('clones the clipboard bitmap and centers the new layer in the visible frame', async () => {
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas);
    storeState.documentFrame = { x: 12, y: 7, width: 100, height: 100 };
    const clipboardBitmap = createMockImageBitmap(30, 40);
    storeState.selectionClipboard = createClipboard({ bitmap: clipboardBitmap });
    const appendedSizes: [number, number][] = [];
    createLayerFromBitmapMock.mockImplementationOnce(async ({ bitmap }) => {
      appendedSizes.push([bitmap.width, bitmap.height]);
      return true;
    });
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    expect(clonedCanvases).toHaveLength(1);
    expect(clonedCanvases[0].drawImage).toHaveBeenCalledExactlyOnceWith(clipboardBitmap, 0, 0);
    expect(appendedSizes).toEqual([[30, 40]]);
    // The paste's own surface is given back once the append has settled.
    expect([clonedCanvases[0].width, clonedCanvases[0].height]).toEqual([0, 0]);
    // Canvas centre (35, 30) in the 100x100 visible frame, plus the frame origin (12, 7) once:
    // `createLayerSource` copies this DOCUMENT `pos` onto the layer verbatim, and the renderer
    // draws it at `pos - origin`, back at the canvas centre (PEWORK-1072).
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      {
        bitmap: clonedCanvases[0],
        name: 'Layer 1',
        pos: { x: 47, y: 37, width: 30, height: 40 },
      },
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('clamps a clipboard larger than the visible frame to the frame origin', async () => {
    storeState.documentFrame = { x: 12, y: 7, width: 100, height: 100 };
    storeState.selectionClipboard = createClipboard({
      bitmap: createMockImageBitmap(300, 400),
      pos: { x: 0, y: 0, width: 300, height: 400 },
    });
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    // The floor is the VISIBLE top-left, canvas (0, 0), which is document (12, 7).
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pos: { x: 12, y: 7, width: 300, height: 400 },
      }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('prefers the clipboard position size over the bitmap size', async () => {
    storeState.documentFrame = { x: 40, y: 25, width: 100, height: 100 };
    storeState.selectionClipboard = createClipboard({
      bitmap: createMockImageBitmap(99, 99),
      pos: { x: 10, y: 20, width: 30, height: 40 },
    });
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    // Canvas (35, 30) plus origin (40, 25). The 99x99 bitmap would centre at canvas (1, 1),
    // document (41, 26), so the size preference cannot pass by accident.
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pos: { x: 75, y: 55, width: 30, height: 40 },
      }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('shifts the pasted layer by exactly the document frame origin, once', async () => {
    storeState.documentFrame = { x: 12, y: 7, width: 100, height: 100 };
    storeState.selectionClipboard = createClipboard();
    const { rerender } = render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);
    const withFrameOrigin = createLayerFromBitmapMock.mock.calls[0][0].pos;

    createLayerFromBitmapMock.mockReset();
    createLayerFromBitmapMock.mockResolvedValue(true);
    storeState.documentFrame = undefined;
    rerender(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);
    const withoutFrameOrigin = createLayerFromBitmapMock.mock.calls[0][0].pos;

    expect(withoutFrameOrigin).toEqual({ x: 35, y: 30, width: 30, height: 40 });
    expect(withFrameOrigin).toEqual({ x: 35 + 12, y: 30 + 7, width: 30, height: 40 });
  });

  it('centres against the LIVE frame, not the frame of the last render', async () => {
    storeState.documentFrame = { x: 0, y: 0, width: 100, height: 100 };
    storeState.selectionClipboard = createClipboard();
    render(<ClipboardProbe />);
    // A crop published after the last render: the hook's render-time frame is stale.
    storeState.documentFrame = { x: -20, y: -10, width: 60, height: 50 };
    storeState.totalSize = { width: 60, height: 50 };

    await expect(paste()).resolves.toBe(true);

    // Canvas (15, 5) in the live 60x50 frame, plus the live origin (-20, -10).
    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pos: { x: -5, y: -5, width: 30, height: 40 } }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('falls back to the bitmap size when the clipboard position size is zero on both axes', async () => {
    storeState.selectionClipboard = createClipboard({
      bitmap: createMockImageBitmap(30, 40),
      pos: { x: 10, y: 20, width: 0, height: 0 },
    });
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pos: { x: 35, y: 30, width: 30, height: 40 },
      }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('falls back per axis so a zero width is taken from the bitmap', async () => {
    storeState.selectionClipboard = createClipboard({
      bitmap: createMockImageBitmap(60, 40),
      pos: { x: 10, y: 20, width: 0, height: 40 },
    });
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pos: { x: 20, y: 30, width: 60, height: 40 },
      }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('reports failure without creating a layer when the clipboard position cannot be read', async () => {
    const failure = new Error('clipboard pos is unreadable');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    storeState.selectionClipboard = {
      bitmap: createMockImageBitmap(30, 40),
      copiedAt: 123,
      name: 'Selection copy',
      sourceSelectionId: 'selection-1',
      sourceTool: 'freehand-lasso',
      get pos(): Selection['pos'] {
        throw failure;
      },
    } as unknown as SelectionClipboard;
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);

    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith('Unable to paste selection clipboard', failure);
  });

  it('reports failure without creating a layer when the bitmap size fallback cannot be read', async () => {
    const failure = new Error('clipboard bitmap is unreadable');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    storeState.selectionClipboard = {
      copiedAt: 123,
      name: 'Selection copy',
      pos: { x: 10, y: 20, width: 0, height: 0 },
      sourceSelectionId: 'selection-1',
      sourceTool: 'freehand-lasso',
      get bitmap(): ImageBitmap {
        throw failure;
      },
    } as unknown as SelectionClipboard;
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);

    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith('Unable to paste selection clipboard', failure);
  });

  it('reports failure without creating a layer when cloning the clipboard bitmap throws', async () => {
    const failure = new Error('clipboard bitmap is unreadable');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    storeState.selectionClipboard = {
      copiedAt: 123,
      name: 'Selection copy',
      pos: { x: 10, y: 20, width: 30, height: 40 },
      sourceSelectionId: 'selection-1',
      sourceTool: 'freehand-lasso',
      get bitmap(): ImageBitmap {
        throw failure;
      },
    } as unknown as SelectionClipboard;
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);

    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith('Unable to paste selection clipboard', failure);
  });

  it('reports failure and creates no layer when the layer creation rejects', async () => {
    const failure = new Error('layer creation failed');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    storeState.selectionClipboard = createClipboard();
    createLayerFromBitmapMock.mockRejectedValueOnce(failure);
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(false);

    expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith('Unable to paste selection clipboard', failure);
  });

  it('pastes into an empty layer record when the store has no layers yet', async () => {
    storeState.layers = undefined;
    storeState.selectionClipboard = createClipboard();
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Layer 1' }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('numbers the pasted layer from the layer names, not the layer record keys', async () => {
    storeState.layers = {
      'Layer 1': { name: 'Background' },
      'Layer 9': { name: 'Layer 4' },
    };
    storeState.selectionClipboard = createClipboard();
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Layer 5' }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  it('starts the pasted layer numbering after the highest existing layer number', async () => {
    storeState.layers = {
      background: { name: 'Background' },
      first: { name: 'Layer 7' },
      second: { name: 'Layer 2' },
    };
    storeState.selectionClipboard = createClipboard();
    render(<ClipboardProbe />);

    await expect(paste()).resolves.toBe(true);

    expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Layer 8' }),
      false,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  describe('automatic layer numbers after extreme user renames (PEWORK-565)', () => {
    const pasteWithLayerNames = async (names: string[]) => {
      storeState.layers = Object.fromEntries(names.map((name, index) => [`id${index}`, { name }]));
      storeState.selectionClipboard = createClipboard();
      render(<ClipboardProbe />);
      await expect(paste()).resolves.toBe(true);
      const call = createLayerFromBitmapMock.mock.calls[0]![0] as { name: string };
      return call.name;
    };

    it('numbers after a multi-digit ordinary maximum and ignores names that only contain a label', async () => {
      // Kills: regex \d+ -> \d, and the dropped ^ anchor ("My Layer 40" must not count).
      await expect(pasteWithLayerNames(['Layer 3', 'Layer 12', 'My Layer 40', 'Layer 40 copy'])).resolves.toBe(
        'Layer 13'
      );
    });

    it('keeps max + 1 for a large label that is still a safe integer', async () => {
      // Kills: a cap on the accepted magnitude (value < 1e15). 1e15 + 1 is exactly representable.
      await expect(pasteWithLayerNames(['Layer 2', 'Layer 1000000000000000'])).resolves.toBe('Layer 1000000000000001');
    });

    it('keeps the current leading-zero behaviour when the zero-padded label is the maximum', async () => {
      // Number('0012') is 12, so the next number is 13 (the existing case only has a padded label below the maximum).
      await expect(pasteWithLayerNames(['Layer 2', 'Layer 0012'])).resolves.toBe('Layer 13');
    });

    it('never generates an unsafe number, even when that label is unused', async () => {
      // Kills: dropping Number.isSafeInteger(next) (the label "Layer 9007199254740992" would be unused here).
      await expect(pasteWithLayerNames(['Layer 9007199254740991'])).resolves.toBe('Layer 1');
    });

    it('finds the smallest unused number past a long run of used ones, with no silent cap', async () => {
      // Kills: a bounded fallback loop (candidate < 100 would return the existing "Layer 100").
      const run = Array.from({ length: 150 }, (_, index) => `Layer ${index + 1}`);
      await expect(pasteWithLayerNames([...run, 'Layer 9007199254740991'])).resolves.toBe('Layer 151');
    });

    it('treats a safe-maximum label as the high-water mark rather than numbering after a smaller label', async () => {
      // Pins the documented rule: a safe maximum whose successor is unsafe falls back to the smallest unused number.
      // Kills: strict `value < MAX_SAFE_INTEGER` in the maximum scan.
      await expect(pasteWithLayerNames(['Layer 5', 'Layer 9007199254740991'])).resolves.toBe('Layer 1');
    });

    it('does only linear work with thousands of layers', async () => {
      const many = Array.from({ length: 5000 }, (_, index) => `Layer ${index + 1}`);
      await expect(pasteWithLayerNames([...many, 'Layer 9007199254740991', `Layer ${'9'.repeat(309)}`])).resolves.toBe(
        'Layer 5001'
      );
    });

    it('does not generate an existing label when a layer is named 2^53', async () => {
      await expect(pasteWithLayerNames(['Layer 2', 'Layer 9007199254740992'])).resolves.toBe('Layer 3');
    });

    it('does not generate "Layer Infinity" for a 309-digit label', async () => {
      await expect(pasteWithLayerNames(['Layer 4', `Layer ${'9'.repeat(309)}`])).resolves.toBe('Layer 5');
    });

    it('falls back to the smallest unused number when the safe maximum is already used', async () => {
      await expect(
        pasteWithLayerNames(['Layer 1', 'Layer 2', 'Layer 9007199254740991', 'Layer 9007199254740992'])
      ).resolves.toBe('Layer 3');
    });

    it('numbers two successive pastes from the updated layer record, never repeating a label', async () => {
      storeState.layers = { a: { name: 'Layer 9007199254740991' }, b: { name: 'Layer 9007199254740992' } };
      storeState.selectionClipboard = createClipboard();
      render(<ClipboardProbe />);

      await expect(paste()).resolves.toBe(true);
      const first = (createLayerFromBitmapMock.mock.calls[0]![0] as { name: string }).name;
      storeState.layers = { ...storeState.layers, c: { name: first } };
      await expect(paste()).resolves.toBe(true);
      const second = (createLayerFromBitmapMock.mock.calls[1]![0] as { name: string }).name;

      expect([first, second]).toEqual(['Layer 1', 'Layer 2']);
    });

    it('applies the same numbering to the system clipboard image paste', async () => {
      storeState.layers = { a: { name: 'Layer 5' }, b: { name: `Layer ${'9'.repeat(309)}` } };
      provideDecodedClipboardImage(createMockImageBitmap(20, 10));
      render(<ClipboardProbe />);

      fireEvent.click(screen.getByRole('button', { name: 'Paste System Image' }));
      await expect(lastPaste).resolves.toBe(true);

      expect(createLayerFromBitmapMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: 'Layer 6' }),
        false,
        expect.any(Function),
        expect.any(Function),
        undefined,
        undefined,
        expect.any(Function),
        undefined,
        undefined,
        expect.any(Function),
        expect.objectContaining({ keep: expect.any(Function), transfer: expect.any(Function) })
      );
    });

    describe('the persisted label, through the real name derivation', () => {
      // `createLayerFromBitmap` hands the pasted name to the factory as an image SOURCE name, and
      // `deriveLayerNameAndOrder` then appends " <order>" (and bumps it until the label is unused). So the
      // helper's "Layer N" is a base, not the final label. These tests capture what a layer is actually
      // called, and that no final label repeats an existing one (PEWORK-565 review, PEMSG-2571).
      const finalLabelAfterPaste = async (layers: Array<{ name: string; order: number }>) => {
        storeState.layers = Object.fromEntries(layers.map((layer, index) => [`id${index}`, layer]));
        storeState.selectionClipboard = createClipboard();
        render(<ClipboardProbe />);
        await expect(paste()).resolves.toBe(true);
        const { name } = createLayerFromBitmapMock.mock.calls[0]![0] as { name: string };
        const source = { kind: 'image', name } as unknown as Parameters<typeof deriveLayerNameAndOrder>[1];
        return {
          sourceName: name,
          finalName: deriveLayerNameAndOrder(Object.fromEntries(layers.map((l, i) => [`id${i}`, l])), source).name,
        };
      };

      it('names an ordinary third paste "Layer 4 3": the helper number, then the order', async () => {
        const result = await finalLabelAfterPaste([
          { name: 'Layer 1', order: 0 },
          { name: 'Layer 2', order: 1 },
          { name: 'Layer 3', order: 2 },
        ]);
        expect(result).toEqual({ sourceName: 'Layer 4', finalName: 'Layer 4 3' });
      });

      it('appends the order even when the source name already equals an existing label', async () => {
        const result = await finalLabelAfterPaste([
          { name: 'Layer 1', order: 0 },
          { name: 'Layer 2', order: 1 },
          { name: 'Layer 3', order: 2 },
          { name: 'Layer 4', order: 3 },
        ]);
        expect(result).toEqual({ sourceName: 'Layer 5', finalName: 'Layer 5 4' });
      });

      it('never produces a final label that an existing layer already holds, after an extreme rename', async () => {
        const layers = [
          { name: 'Layer 2', order: 0 },
          { name: 'Layer 9007199254740992', order: 1 },
          { name: 'Layer 3 2', order: 2 },
        ];
        const { finalName } = await finalLabelAfterPaste(layers);
        expect(layers.map((layer) => layer.name)).not.toContain(finalName);
        expect(finalName).toBe('Layer 3 3');
      });
    });

    it('leaves the layer record untouched when the layer creation is refused', async () => {
      const layers = { a: { name: 'Layer 9007199254740992' } };
      storeState.layers = layers;
      storeState.selectionClipboard = createClipboard();
      createLayerFromBitmapMock.mockResolvedValue(false);
      render(<ClipboardProbe />);

      await expect(paste()).resolves.toBe(false);

      expect(storeState.layers).toBe(layers);
      expect(layers).toEqual({ a: { name: 'Layer 9007199254740992' } });
    });

    it('keeps max + 1 for ordinary and zero-padded labels and ignores non-matching names', async () => {
      await expect(pasteWithLayerNames(['Layer 9', 'Layer 007', 'layer 40', 'Layer 3 copy'])).resolves.toBe('Layer 10');
    });
  });
});

// The toolbar's Copy button does not go through the keyboard's gate, so the command refuses for itself.
describe('copying while a file is decoding (PEWORK-1538)', () => {
  const held = Symbol('held');
  beforeEach(() => {
    resetStoreState();
  });
  afterEach(() => {
    openPhysicalScope().release(held);
    resetAcceptedFixtureCopies();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('allocates and records nothing, keeps the clipboard, and works once the decode has ended', async () => {
    stubPixelOffscreenCanvas();
    const Canvas = globalThis.OffscreenCanvas;
    const allocations = vi.fn();
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Canvas {
        constructor(width: number, height: number) {
          allocations(width, height);
          super(width, height);
        }
      }
    );
    const previous = createClipboard();
    storeState.selectionClipboard = previous;
    acceptCopyWrites();
    const { result } = renderHook(() => useSelectionClipboard());
    const commands = async () => {
      let outcomes: boolean[] = [];
      await act(async () => {
        outcomes = [result.current.copyActiveSelection(), await result.current.layerViaCopy()];
      });
      return outcomes;
    };

    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'held.png')).toBe(true);

    expect(await commands()).toEqual([false, false]);
    expect(allocations).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(createLayerFromBitmapMock).not.toHaveBeenCalled();
    expect(storeState.selectionClipboard).toBe(previous);
    expect(storeState.selections[0]?.metadata?.copiedAtVersion).toBeUndefined();

    openPhysicalScope().release(held);

    expect(await commands()).toEqual([true, true]);
    expect(dispatchMock).toHaveBeenCalledTimes(2);
    expect(dispatchMock).toHaveBeenNthCalledWith(2, { type: 'MARK_SELECTION_COPIED', payload: { id: 'selection-1' } });
    expect(storeState.selectionClipboard).not.toBe(previous);
    expect(storeState.selectionClipboard).toBe(dispatchMock.mock.calls[0]![0].payload);
    expect(storeState.selectionClipboard!.bitmap).toMatchObject({ width: 32, height: 42 });
    expect(storeState.selections[0]?.metadata?.copiedAtVersion).toBe(1);
    expect(createLayerFromBitmapMock).toHaveBeenCalledOnce();
  });
});
