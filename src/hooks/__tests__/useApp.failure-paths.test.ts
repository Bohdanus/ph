import { publishDocumentSurfaces, registerDocumentSurface } from '../../util/document-surfaces.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApp, type DocumentImportOptions, type UseAppType } from '../useApp.ts';
import { createMockImageBitmap } from '@/__tests__/fixtures/canvas.ts';
import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import type { Selection } from '../../contexts/general-types.ts';
import { openPhysicalScope } from '../../contexts/open-physical-scope.ts';
import { rememberSaveFreshness } from '../../contexts/save-freshness.ts';
import { issueSaveReceipt } from '../../contexts/save-receipt.ts';
import type { ImageLayerSource, Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import type { ToolName } from '../../contexts/tool-types.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  isDocumentOperationHeld,
  releaseDocumentOperation,
  resetDocumentGestures,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
} from '../document-gesture.ts';

/**
 * Failure paths and rejection surface of `useApp`: the paths where an async
 * import or a tool switch can fail, and whether a failure that the caller
 * ignores escapes as an unhandled rejection instead of being swallowed.
 */
const harness = vi.hoisted(() => ({
  state: {
    documentId: 'uninitialized',
    canvasRef: { current: null as HTMLCanvasElement | null },
    toolOverlayRef: { current: null as HTMLCanvasElement | null },
    rectOverlayRef: { current: null as HTMLCanvasElement | null },
    currentArgs: { current: {} as Record<string, unknown> },
    toolName: 'reposition' as ToolName,
    activeSelectionId: null as string | null,
    selections: [] as Selection[],
    selectionCleared: null as { status: string; version: number } | null,
    clearPreviewLayers: vi.fn(),
  },
  dispatch: vi.fn(),
  adoptLayerBitmaps: vi.fn(),
  layerMocks: {
    createBlankLayer: vi.fn(),
    createLayerFromBitmap: vi.fn(),
    commitDirtyTool: vi.fn(),
  },
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      ...harness.state,
      getCurrentState: () => harness.state,
      adoptLayerBitmaps: harness.adoptLayerBitmaps,
      isStoreMounted: () => true,
      isWorkspaceShell: () => false,
      hasPendingHistoryReplayPresentation: () => false,
    },
    harness.dispatch,
  ],
}));

vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => harness.layerMocks }));

function createImage(width: number, height: number): HTMLImageElement {
  const image = document.createElement('img');
  image.width = width;
  image.height = height;
  return image;
}

/** A PSD whose only layer carries a mutable (closable) raster source. */
function createMutablePsdDocument(): PsdDocument {
  const canvas = document.createElement('canvas');
  canvas.width = 20;
  canvas.height = 30;
  const source: ImageLayerSource = {
    kind: 'image',
    bitmap: canvas,
    isBedrock: true,
    size: { width: 20, height: 30 },
  };
  const layer: Layer = createMockLayer({
    id: 'top',
    order: 1,
    pos: { x: 0, y: 0, width: 20, height: 30 },
    bitmap: canvas,
    source,
  });

  return { size: { width: 20, height: 30 }, warnings: [], layers: { top: layer } };
}

/** A PSD whose only layer already owns a closable (immutable) raster source. */
function createPsdDocument(): PsdDocument {
  const layer = createMockLayer({
    id: 'top',
    order: 1,
    pos: { x: 0, y: 0, width: 20, height: 30 },
    bitmap: createMockImageBitmap(20, 30),
  });

  return { size: { width: 20, height: 30 }, warnings: [], layers: { top: layer } };
}

function useUploadPsd(options?: DocumentImportOptions): Promise<boolean> {
  return useApp().setImageFromUpload({ fileName: 'design.psd', document: createMutablePsdDocument() }, options);
}

describe('useApp failure paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.state.canvasRef.current = null;
    harness.state.toolOverlayRef.current = null;
    harness.state.rectOverlayRef.current = null;
    harness.state.currentArgs.current = {};
    harness.state.documentId = 'uninitialized';
    harness.state.clearPreviewLayers.mockReset();
    for (const ref of [harness.state.canvasRef, harness.state.toolOverlayRef, harness.state.rectOverlayRef]) {
      registerDocumentSurface(ref, {
        current: () => ref.current,
        replace: (next) => {
          ref.current = next;
        },
      });
    }
    harness.dispatch.mockReset();
    harness.dispatch.mockImplementation((action) => {
      if (action.type === 'REPLACE_DOCUMENT') {
        harness.state.documentId = action.payload.documentId;
        publishDocumentSurfaces(harness.state.canvasRef, action.payload.documentId);
      }
      // A tool switch answers with the tool the Store then holds.
      if (action.type === 'SET_TOOL_NAME') harness.state.toolName = action.payload;
    });
    harness.adoptLayerBitmaps.mockReset();
    harness.state.toolName = 'reposition';
    harness.state.activeSelectionId = null;
    harness.state.selections = [];
    harness.state.selectionCleared = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates a blank layer even when there is no canvas to resize', () => {
    const params: Parameters<UseAppType['setBlankImage']>[0] = {
      color: '#ff0000',
      opacity: 1,
      size: { width: 10, height: 20 },
      isBedrock: true,
    };

    useApp().setBlankImage(params);

    expect(harness.layerMocks.createBlankLayer).toHaveBeenCalledExactlyOnceWith({ ...params }, true);
  });

  it('rejects an oversized blank document before resizing or creating its layer', () => {
    const params: Parameters<UseAppType['setBlankImage']>[0] = {
      color: '#ff0000',
      opacity: 1,
      size: { width: 10_001, height: 10_000 },
      isBedrock: true,
    };

    expect(() => useApp().setBlankImage(params)).toThrow('Document is too large');
    expect(harness.layerMocks.createBlankLayer).not.toHaveBeenCalled();
  });

  it('publishes prepared owned canvases and clears the departing tool state after replacement', async () => {
    const canvas = document.createElement('canvas');
    const toolOverlay = document.createElement('canvas');
    const rectOverlay = document.createElement('canvas');
    harness.state.canvasRef.current = canvas;
    harness.state.toolOverlayRef.current = toolOverlay;
    harness.state.rectOverlayRef.current = rectOverlay;
    harness.state.currentArgs.current = { toolName: 'leftover' };

    await useApp().setImageFromUpload({ fileName: 'design.psd', document: createPsdDocument() });

    expect([harness.state.canvasRef.current!.width, harness.state.canvasRef.current!.height]).toEqual([20, 30]);
    expect(harness.state.canvasRef.current).not.toBe(canvas);
    expect([harness.state.toolOverlayRef.current!.width, harness.state.toolOverlayRef.current!.height]).toEqual([
      20, 30,
    ]);
    expect(harness.state.toolOverlayRef.current).not.toBe(toolOverlay);
    expect([harness.state.rectOverlayRef.current!.width, harness.state.rectOverlayRef.current!.height]).toEqual([
      20, 30,
    ]);
    expect(harness.state.rectOverlayRef.current).not.toBe(rectOverlay);
    expect(harness.state.currentArgs.current).toEqual({});
    expect(harness.state.clearPreviewLayers).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'REPLACE_DOCUMENT',
        payload: expect.objectContaining({
          updates: expect.objectContaining({
            fileName: 'design.psd',
            hasImage: true,
            hasUnsavedChanges: false,
            toolName: 'reposition',
            selections: [],
          }),
        }),
      })
    );
    // The rasters the import built are adopted AFTER the replacement that names them: the
    // presentation scope is keyed by the owning document, so a registration published before
    // the replacement would be filed under the outgoing document id and closed by its release.
    expect(harness.dispatch.mock.calls.map((call) => call[0].type)).toEqual(['REPLACE_DOCUMENT']);
    expect(harness.adoptLayerBitmaps).toHaveBeenCalledOnce();
    expect(harness.dispatch.mock.invocationCallOrder[0]).toBeLessThan(
      harness.adoptLayerBitmaps.mock.invocationCallOrder[0]
    );
  });

  it('hands the Store the receipt the Save writer issued, and says whether the document is unchanged since', () => {
    const receipt = issueSaveReceipt({
      documentId: 'doc-1',
      fileName: 'out.png',
      cursor: { documentRevision: 3, branchRevision: 1, historyIndex: 4 },
    });
    const saved = rememberSaveFreshness({ fileName: 'out.png', format: 'image/png' }, () => undefined, receipt);
    useApp().handleImageSave(saved);

    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'APPLY_SAVE_RECEIPT',
      payload: { receipt, markSaved: true },
    });
  });

  it('does not mark the document saved when the document was edited while the file was written', () => {
    const receipt = issueSaveReceipt({
      documentId: 'doc-1',
      fileName: 'out.png',
      cursor: { documentRevision: 3, branchRevision: 1, historyIndex: 4 },
    });
    useApp().handleImageSave(
      rememberSaveFreshness(
        { fileName: 'out.png', format: 'image/png', documentSinceSave: 'edited' },
        () => 'edited',
        receipt
      )
    );

    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'APPLY_SAVE_RECEIPT',
      payload: { receipt, markSaved: false },
    });
  });

  it('drops a result no writer issued a receipt for, and one for a document that is no longer live', () => {
    Object.assign(harness.state, { documentId: 'doc-1' });
    // Nothing infers the live document for a result that names none.
    useApp().handleImageSave({ fileName: 'out.png', format: 'image/png' });
    const receipt = issueSaveReceipt({
      documentId: 'doc-1',
      fileName: 'out.png',
      cursor: { documentRevision: 3, branchRevision: 1, historyIndex: 4 },
    });
    useApp().handleImageSave(
      rememberSaveFreshness({ fileName: 'out.png', format: 'image/png' }, () => 'replaced', receipt)
    );
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it('preserves the active selection when a dirty tool is committed on the way to another tool', () => {
    harness.state.toolName = 'draw';
    harness.state.activeSelectionId = 'sel-1';
    harness.state.selections = [
      {
        id: 'sel-1',
        isActive: true,
        lifecycle: 'committed',
        geometry: 'rectangle',
        sourceTool: 'rectangular-selection',
        points: [],
        pos: { x: 0, y: 0, width: 5, height: 5 },
      } as Selection,
    ];

    useApp().goToTool('paint-bucket');

    expect(harness.layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(harness.state.selections).toHaveLength(1);
    expect(harness.state.activeSelectionId).toBe('sel-1');
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'SET_TOOL_NAME', payload: 'paint-bucket' });
  });

  describe('a pending asynchronous edit (PH-03)', () => {
    const holdPendingEdit = () => {
      claimDocumentGesture('paint-stroke', 1);
      let ticket: symbol | null = null;
      const abort = vi.fn(() => releaseDocumentOperation(ticket!));
      ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort });
      return abort;
    };

    afterEach(() => resetDocumentGestures());

    it('refuses a switch to another tool, said and with nothing committed, discarded or cancelled (PEWORK-1633)', () => {
      harness.state.toolName = 'draw';
      const abort = holdPendingEdit();
      const said = vi.fn();
      const off = subscribeHeldOperationRefusal(said);

      expect(useApp().goToTool('paint-bucket')).toBe(false);
      off();

      expect(abort).not.toHaveBeenCalled();
      expect(isDocumentOperationHeld()).toBe(true);
      expect(said).toHaveBeenCalledTimes(1);
      expect(harness.layerMocks.commitDirtyTool).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
    });

    it('switches again, as a fresh deliberate choice, once the edit has settled', () => {
      harness.state.toolName = 'draw';
      claimDocumentGesture('paint-stroke', 1);
      const ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort: vi.fn() });
      expect(useApp().goToTool('paint-bucket')).toBe(false);

      releaseDocumentOperation(ticket!);
      expect(useApp().goToTool('paint-bucket')).not.toBe(false);
      expect(harness.layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
      expect(harness.dispatch).toHaveBeenCalledWith({ type: 'SET_TOOL_NAME', payload: 'paint-bucket' });
    });

    it('says nothing about a pointer gesture that has not become an operation, which its owner still owns', () => {
      harness.state.toolName = 'draw';
      claimDocumentGesture('paint-stroke', 1);
      const said = vi.fn();
      const off = subscribeHeldOperationRefusal(said);

      useApp().goToTool('paint-bucket');
      off();

      expect(said).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(true);
    });

    it('is left alone when the tool chosen is the one already active', () => {
      harness.state.toolName = 'draw';
      const abort = holdPendingEdit();

      useApp().goToTool('draw');

      expect(abort).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(true);
    });
  });

  describe('while a file decodes (PEWORK-1749)', () => {
    const decodeToken = Symbol('held-decode');
    const holdDecode = () => {
      openPhysicalScope().hold(decodeToken);
      openPhysicalScope().startDecoding(decodeToken, 'held.png');
    };
    const endDecode = () => openPhysicalScope().release(decodeToken);
    beforeEach(holdDecode);
    afterEach(endDecode);

    it('refuses a switch to another tool before it commits, discards or cancels anything', () => {
      harness.state.toolName = 'draw';
      // A stroke that began before the decode held the page (a decode cannot start over one, so the order is the stroke first).
      endDecode();
      expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
      holdDecode();
      expect(useApp().goToTool('paint-bucket')).toBe(false);
      // Not even the stroke's pending edit is cancelled: a refused switch leaves the tool and what it holds as they were.
      expect(isDocumentGestureOpen()).toBe(true);
      expect(harness.layerMocks.commitDirtyTool).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
      resetDocumentGestures();
    });

    it('answers the tool that is already active with no work at all, so a draft the tool holds is kept', () => {
      harness.state.toolName = 'text';
      expect(useApp().goToTool('text')).toBe(true);
      expect(harness.layerMocks.commitDirtyTool).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
    });

    it('works as before once the decode has ended', () => {
      harness.state.toolName = 'draw';
      endDecode();
      expect(useApp().goToTool('paint-bucket')).toBe(true);
      expect(harness.layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
      expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'SET_TOOL_NAME', payload: 'paint-bucket' });
    });
  });

  it('does not clear the selection when the target tool is already active', () => {
    harness.state.toolName = 'reposition';
    harness.state.activeSelectionId = 'sel-1';

    useApp().goToTool('reposition');

    expect(harness.layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'SET_TOOL_NAME',
      payload: 'reposition',
    });
  });

  it('does not change the cleared version while switching to a selection-aware tool', () => {
    harness.state.toolName = 'draw';
    harness.state.activeSelectionId = 'sel-1';
    harness.state.selectionCleared = { status: 'cleared', version: 4 };

    useApp().goToTool('paint-bucket');

    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'SET_TOOL_NAME', payload: 'paint-bucket' });
  });

  describe('createImageBitmap global stub', () => {
    beforeEach(() => {
      vi.stubGlobal('createImageBitmap', undefined);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('rejects a PSD import whose mutable raster cannot be made immutable', async () => {
      await expect(useUploadPsd()).rejects.toThrow('createImageBitmap is required to import a mutable raster source');

      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.state.currentArgs.current).toEqual({});
    });

    it('rejects a PSD import when rasterising a mutable source fails, without replacing the document', async () => {
      const failure = new Error('decode failed');
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(() => Promise.reject(failure))
      );

      await expect(useUploadPsd()).rejects.toBe(failure);

      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it('rejects a failed layer upload without renaming the document', async () => {
    const failure = new Error('bitmap upload failed');
    harness.layerMocks.createLayerFromBitmap.mockRejectedValue(failure);
    const upload: ImageUploadResponse = { fileName: 'photo.png', image: createImage(8, 4) };

    const pending = useApp().setImageFromUpload(upload);
    // Handled on the next macrotask, not immediately: the failure has to
    // survive a turn of the event loop before the caller sees it.
    const observed = expect(pending).rejects.toBe(failure);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await observed;

    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(harness.state.clearPreviewLayers).not.toHaveBeenCalled();
  });

  describe('cleanup after the document is published (PEWORK-631)', () => {
    /** A PSD import whose rasters are made by a createImageBitmap stub we can watch close. */
    function stubRasters() {
      const made: { close: ReturnType<typeof vi.fn> }[] = [];
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => {
          const bitmap = { width: 20, height: 30, close: vi.fn() };
          made.push(bitmap);
          return bitmap;
        })
      );
      return made;
    }
    /** Publishing is observable the way the real store shows it: the live document id changes. */
    function publishOnReplace() {
      harness.dispatch.mockImplementation((action: { type: string; payload: { documentId: string } }) => {
        if (action.type === 'REPLACE_DOCUMENT') harness.state.documentId = action.payload.documentId;
      });
    }

    it('keeps the rasters open and does not reject when adoption fails AFTER the document was published', async () => {
      const made = stubRasters();
      publishOnReplace();
      harness.adoptLayerBitmaps.mockImplementation(() => {
        throw new Error('adoption failed');
      });
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(useUploadPsd()).resolves.toBe(true);

      expect(made).toHaveLength(1);
      expect(made[0]!.close).not.toHaveBeenCalled();
      expect(harness.state.documentId).not.toBe('uninitialized');
      expect(log).toHaveBeenCalled();
      // adopted once by the import, once by the retry
      expect(harness.adoptLayerBitmaps).toHaveBeenCalledTimes(2);
    });

    it('retries adoption so a post-commit dispatch failure does not leak the rasters', async () => {
      const made = stubRasters();
      harness.dispatch.mockImplementation((action: { type: string; payload: { documentId: string } }) => {
        harness.state.documentId = action.payload.documentId;
        throw new Error('post-commit failure');
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(useUploadPsd()).resolves.toBe(true);

      expect(harness.adoptLayerBitmaps).toHaveBeenCalledOnce();
      expect(harness.adoptLayerBitmaps.mock.calls[0]![0]).toEqual(made);
    });

    it('keeps the rasters open when the dispatch itself throws after it committed', async () => {
      const made = stubRasters();
      harness.dispatch.mockImplementation((action: { type: string; payload: { documentId: string } }) => {
        harness.state.documentId = action.payload.documentId;
        throw new Error('post-commit failure');
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(useUploadPsd()).resolves.toBe(true);

      expect(made[0]!.close).not.toHaveBeenCalled();
    });

    it('does not adopt refused rasters and cancels staging so the next accepted import can open', async () => {
      const made = stubRasters();
      harness.state.canvasRef.current = document.createElement('canvas');
      const old = harness.state.canvasRef.current;
      const dimensions = [old.width, old.height];
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      harness.dispatch.mockImplementationOnce(() => undefined);
      await expect(useUploadPsd()).rejects.toThrow('Document replacement was refused');
      expect(harness.state.documentId).toBe('uninitialized');
      expect(harness.state.canvasRef.current).toBe(old);
      expect([old.width, old.height]).toEqual(dimensions);
      expect(made[0]!.close).toHaveBeenCalledOnce();
      expect(harness.adoptLayerBitmaps).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      await expect(useUploadPsd()).resolves.toBe(true);
      expect(harness.state.canvasRef.current).not.toBe(old);
      expect(made[1]!.close).not.toHaveBeenCalled();
      expect(harness.adoptLayerBitmaps).toHaveBeenCalledOnce();
    });

    it('closes the rasters and rejects when the dispatch throws BEFORE anything was published', async () => {
      const made = stubRasters();
      harness.state.documentId = 'previous-doc';
      const failure = new Error('rejected before commit');
      harness.dispatch.mockImplementation(() => {
        throw failure;
      });

      await expect(useUploadPsd()).rejects.toBe(failure);

      expect(made[0]!.close).toHaveBeenCalledOnce();
      expect(harness.adoptLayerBitmaps).not.toHaveBeenCalled();
    });

    it('keeps published rasters alive and retries preview teardown after a teardown error', async () => {
      const made = stubRasters();
      harness.state.canvasRef.current = document.createElement('canvas');
      harness.state.clearPreviewLayers.mockImplementationOnce(() => {
        throw new Error('preview teardown failed');
      });

      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(useUploadPsd()).resolves.toBe(true);
      expect(made[0]!.close).not.toHaveBeenCalled();
      expect(harness.dispatch).toHaveBeenCalledOnce();
      expect(harness.state.clearPreviewLayers).toHaveBeenCalledTimes(2);
      expect(harness.adoptLayerBitmaps).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalled();
    });

    it('a normal import closes nothing and adopts the rasters once', async () => {
      const made = stubRasters();
      publishOnReplace();

      await expect(useUploadPsd()).resolves.toBe(true);

      expect(made[0]!.close).not.toHaveBeenCalled();
      expect(harness.adoptLayerBitmaps).toHaveBeenCalledOnce();
    });

    it.each([
      ['a normal import', () => publishOnReplace()],
      [
        'a dispatch that throws after it committed',
        () =>
          harness.dispatch.mockImplementation((action: { type: string; payload: { documentId: string } }) => {
            harness.state.documentId = action.payload.documentId;
            throw new Error('post-commit failure');
          }),
      ],
      [
        'an adoption that throws after publication',
        () => {
          publishOnReplace();
          harness.adoptLayerBitmaps.mockImplementationOnce(() => {
            throw new Error('adoption failed');
          });
        },
      ],
    ])('gives one receipt naming the published document for %s (PEWORK-1425)', async (_name, arrange) => {
      stubRasters();
      arrange();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const onPublished = vi.fn();
      await expect(useUploadPsd({ onPublished })).resolves.toBe(true);
      expect(onPublished.mock.calls).toEqual([[{ documentId: harness.state.documentId }]]);
      expect(harness.state.documentId).not.toBe('uninitialized');
    });

    it('gives no receipt when the store refused the document, and survives a receipt handler that throws (PEWORK-1425)', async () => {
      const made = stubRasters();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const onPublished = vi.fn(() => {
        throw new Error('handler failed');
      });
      harness.dispatch.mockImplementation(() => undefined);
      await expect(useUploadPsd({ onPublished })).rejects.toThrow('Document replacement was refused');
      expect(onPublished).not.toHaveBeenCalled();

      publishOnReplace();
      await expect(useUploadPsd({ onPublished })).resolves.toBe(true);
      expect(onPublished).toHaveBeenCalledOnce();
      expect(made[1]!.close).not.toHaveBeenCalled();
      expect(harness.adoptLayerBitmaps).toHaveBeenCalledOnce();
    });
  });
});
