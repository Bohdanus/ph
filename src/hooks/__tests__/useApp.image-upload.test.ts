import { act, render, screen } from '@testing-library/react';
import { createElement, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentImportRevision, useApp } from '../useApp.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';

// Surface staging is covered by document-surfaces and the real-browser PSD matrix.
vi.mock('../../util/document-surfaces.ts', () => ({ prepareDocumentSurfaces: () => ({ cancel: vi.fn() }) }));
const harness = vi.hoisted(() => {
  const events: string[] = [];
  const listeners = new Set<() => void>();
  const fileName = { current: '' };
  const canvasSize = { width: 640, height: 480 };
  const canvas = {
    get width() {
      return canvasSize.width;
    },
    set width(value: number) {
      canvasSize.width = value;
      events.push(`resizeCanvas:${value}x${canvasSize.height}`);
    },
    get height() {
      return canvasSize.height;
    },
    set height(value: number) {
      canvasSize.height = value;
      events.push(`resizeCanvas:${canvasSize.width}x${value}`);
    },
  };

  return {
    documentId: 'old-document',
    totalSize: { width: 640, height: 480 },
    canvas,
    canvasSize,
    currentArgs: { current: {} as Record<string, unknown> },
    dispatch: vi.fn(),
    adoptLayerBitmaps: vi.fn(),
    events,
    fileName,
    listeners,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

const layerMocks = vi.hoisted(() => ({
  createBlankLayer: vi.fn(),
  commitDirtyTool: vi.fn(),
  createLayerFromBitmap: vi.fn(),
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      getCurrentState: () => ({ documentId: harness.documentId, totalSize: harness.totalSize }),
      canvasRef: { current: harness.canvas },
      clearPreviewLayers: vi.fn(),
      currentArgs: harness.currentArgs,
      activeSelectionId: null,
      rectOverlayRef: { current: null },
      selectionCleared: null,
      selections: [],
      toolName: 'draw',
      toolOverlayRef: { current: null },
      adoptLayerBitmaps: harness.adoptLayerBitmaps,
      isStoreMounted: () => true,
      isWorkspaceShell: () => false,
      hasPendingHistoryReplayPresentation: () => false,
    },
    harness.dispatch,
  ],
}));

vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => layerMocks }));

const FileNameProbe = () => {
  const fileName = useSyncExternalStore(
    harness.subscribe,
    () => harness.fileName.current,
    () => harness.fileName.current
  );

  return createElement('div', { 'data-testid': 'document-name' }, fileName);
};

const renderFileNameProbe = () => render(createElement(FileNameProbe));

const createImage = (width: number, height: number) =>
  ({
    complete: true,
    height,
    naturalHeight: height,
    naturalWidth: width,
    src: '',
    width,
  }) as HTMLImageElement;

const createPsdDocument = (warnings: string[]): PsdDocument => {
  const layer = {
    id: 'top',
    name: 'Imported top',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 20, height: 30, close: vi.fn() } as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'normal' as const,
    order: 1,
    pos: { x: 0, y: 0, width: 20, height: 30 },
    operations: [],
  } as unknown as Layer;

  return {
    size: { width: 320, height: 180 },
    warnings,
    layers: { top: layer },
  };
};

describe('useApp setImageFromUpload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.events.length = 0;
    harness.listeners.clear();
    harness.canvasSize.width = 640;
    harness.canvasSize.height = 480;
    harness.currentArgs.current = {};
    harness.fileName.current = 'untitled.png';
    // The layer command publishes an accepted blank document, which is what lets a New resize and overtake.
    layerMocks.createBlankLayer.mockImplementation((params: { size: { width: number; height: number } }) => {
      harness.documentId = `blank-after-${harness.documentId}`;
      harness.totalSize = params.size;
    });
    harness.dispatch.mockImplementation((action: { type: string; payload?: unknown }) => {
      harness.events.push(action.type);
      if (action.type === 'REPLACE_DOCUMENT') {
        harness.documentId = (action.payload as { documentId: string }).documentId;
      }
      if (action.type === 'SET_FILE_NAME' && typeof action.payload === 'string') {
        harness.fileName.current = action.payload;
        for (const listener of [...harness.listeners]) listener();
      }
    });
    harness.adoptLayerBitmaps.mockImplementation(() => {
      harness.events.push('ADOPT_LAYER_BITMAPS');
    });
    layerMocks.createLayerFromBitmap.mockImplementation(async () => {
      harness.events.push('createLayerFromBitmap');
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates the bedrock layer, sizes the canvas, and renames the document afterwards', async () => {
    const image = createImage(80, 40);

    await useApp().setImageFromUpload({ fileName: 'photo.png', image });

    expect(harness.events).toEqual([
      'createLayerFromBitmap',
      'resizeCanvas:80x480',
      'resizeCanvas:80x40',
      'SET_FILE_NAME',
    ]);
    expect(layerMocks.createLayerFromBitmap).toHaveBeenCalledExactlyOnceWith(
      {
        bitmap: image,
        name: 'photo.png',
        size: { width: 80, height: 40 },
        isBedrock: true,
      },
      true,
      expect.any(Function),
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      // The import was given no custody to publish under.
      undefined,
      // ...and so no receipt of a decoded result.
      undefined
    );
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'SET_FILE_NAME', payload: 'photo.png' });
    expect(harness.canvasSize).toEqual({ width: 80, height: 40 });
  });

  it('passes the raster file resolution to the layer that replaces the document', async () => {
    const image = createImage(80, 40);

    await useApp().setImageFromUpload({ fileName: 'photo.png', image, resolution: 300 });

    expect(layerMocks.createLayerFromBitmap).toHaveBeenCalledExactlyOnceWith(
      {
        bitmap: image,
        name: 'photo.png',
        size: { width: 80, height: 40 },
        isBedrock: true,
      },
      true,
      expect.any(Function),
      undefined,
      undefined,
      300,
      expect.any(Function),
      // The import was given no custody to publish under.
      undefined,
      // ...and so no receipt of a decoded result.
      undefined
    );
  });

  it('keeps the current canvas size until the new layer has been created', async () => {
    layerMocks.createLayerFromBitmap.mockImplementation(async () => {
      harness.events.push(`createLayerFromBitmap(canvas=${harness.canvasSize.width}x${harness.canvasSize.height})`);
      return true;
    });

    await useApp().setImageFromUpload({ fileName: 'sized.png', image: createImage(120, 90) });

    expect(harness.events).toEqual([
      'createLayerFromBitmap(canvas=640x480)',
      'resizeCanvas:120x480',
      'resizeCanvas:120x90',
      'SET_FILE_NAME',
    ]);
  });

  it('discards an upload that was pending when a blank document was created', async () => {
    const app = useApp();
    let resolveRasterMaterialization!: (materialized: boolean) => void;
    const rasterMaterialization = new Promise<boolean>((resolve) => {
      resolveRasterMaterialization = resolve;
    });
    layerMocks.createLayerFromBitmap.mockImplementation(async (_params, _replaceDocument, isCurrentRequest) => {
      const materialized = await rasterMaterialization;
      return materialized && (isCurrentRequest?.() ?? true);
    });

    const staleRasterUpload = app.setImageFromUpload({ fileName: 'stale.png', image: createImage(80, 40) });
    app.setBlankImage({ color: '#ffffff', opacity: 1, size: { width: 100, height: 50 }, isBedrock: true });

    expect(layerMocks.createLayerFromBitmap.mock.calls[0][2]?.()).toBe(false);
    expect(layerMocks.createBlankLayer).toHaveBeenCalledExactlyOnceWith(
      { color: '#ffffff', opacity: 1, size: { width: 100, height: 50 }, isBedrock: true },
      true
    );
    resolveRasterMaterialization(true);
    await staleRasterUpload;

    expect(harness.canvasSize).toEqual({ width: 100, height: 50 });
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  describe('the caller authority of a raster upload (callerIsLive)', () => {
    it('is part of whether the materialising request is still current, with the revision unchanged', async () => {
      const live = { value: true };
      let finish!: (materialized: boolean) => void;
      layerMocks.createLayerFromBitmap.mockImplementation(
        async (_params, _replaceDocument, isCurrentRequest) =>
          (await new Promise<boolean>((resolve) => {
            finish = resolve;
          })) &&
          (isCurrentRequest?.() ?? true)
      );

      const upload = useApp().setImageFromUpload(
        { fileName: 'caller.png', image: createImage(80, 40) },
        { callerIsLive: () => live.value }
      );
      const isCurrentRequest = layerMocks.createLayerFromBitmap.mock.calls[0][2] as () => boolean;
      expect(isCurrentRequest()).toBe(true);

      // The caller's authority ends while the raster is materialising; no document replacement has begun.
      live.value = false;
      expect(isCurrentRequest()).toBe(false);
      finish(true);

      await expect(upload).resolves.toBe(false);
      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.canvasSize).toEqual({ width: 640, height: 480 });
    });

    it('asks the layer nothing for a caller that has already ended', async () => {
      await expect(
        useApp().setImageFromUpload(
          { fileName: 'ended.png', image: createImage(80, 40) },
          { callerIsLive: () => false }
        )
      ).resolves.toBe(false);

      expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
      expect(harness.canvasSize).toEqual({ width: 640, height: 480 });
    });

    it('keeps an accepted document when the caller ends after the layer was accepted', async () => {
      const live = { value: true };
      layerMocks.createLayerFromBitmap.mockImplementation(async (_params, _replaceDocument, isCurrentRequest) => {
        const accepted = isCurrentRequest?.() ?? true;
        live.value = false;
        return accepted;
      });

      await expect(
        useApp().setImageFromUpload(
          { fileName: 'accepted.png', image: createImage(120, 90) },
          { callerIsLive: () => live.value }
        )
      ).resolves.toBe(true);

      expect(harness.canvasSize).toEqual({ width: 120, height: 90 });
    });

    it('is the same request as before when no caller authority is given', async () => {
      layerMocks.createLayerFromBitmap.mockResolvedValue(true);

      await expect(useApp().setImageFromUpload({ fileName: 'plain.png', image: createImage(80, 40) })).resolves.toBe(
        true
      );

      expect((layerMocks.createLayerFromBitmap.mock.calls[0][2] as () => boolean)()).toBe(true);
    });
  });

  it('opens nothing from a raster upload whose caller began before a newer document replacement (PEWORK-600)', async () => {
    const app = useApp();
    const startedAtRevision = documentImportRevision();
    app.setBlankImage({ color: '#ffffff', opacity: 1, size: { width: 100, height: 50 }, isBedrock: true });
    layerMocks.createLayerFromBitmap.mockClear();
    harness.dispatch.mockClear();

    await expect(
      app.setImageFromUpload({ fileName: 'late.png', image: createImage(80, 40) }, { startedAtRevision })
    ).resolves.toBe(false);

    expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(harness.canvasSize).toEqual({ width: 100, height: 50 });
  });

  describe('two overlapping File > Open requests, each carrying the revision observed when it started', () => {
    // Every File > Open caller takes `documentImportRevision()` before the picker and the decode, then hands it to
    // `setImageFromUpload` once its decode settles. These tests drive the real guard with exactly that call shape.
    const startOpen = () => documentImportRevision();
    const finishOpen = (
      app: ReturnType<typeof useApp>,
      name: string,
      size: { width: number; height: number },
      startedAtRevision: number
    ) => app.setImageFromUpload({ fileName: name, image: createImage(size.width, size.height) }, { startedAtRevision });

    it('drops the slow first Open when a fast second Open already opened its document', async () => {
      const app = useApp();
      const firstStartedAt = startOpen();
      const secondStartedAt = startOpen();
      // Both started before either decode finished, so they share a revision.
      expect(secondStartedAt).toBe(firstStartedAt);

      await expect(finishOpen(app, 'f2.png', { width: 40, height: 20 }, secondStartedAt)).resolves.toBe(true);
      layerMocks.createLayerFromBitmap.mockClear();
      harness.dispatch.mockClear();
      harness.events.length = 0;

      // The big file finally decodes: its token is older than the replacement F2 began, so it opens nothing.
      await expect(finishOpen(app, 'f1.png', { width: 80, height: 40 }, firstStartedAt)).resolves.toBe(false);

      expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.events).toEqual([]);
      expect(harness.canvasSize).toEqual({ width: 40, height: 20 });
    });

    it('opens the first Open to finish and drops the other, whichever of them started first', async () => {
      const app = useApp();
      const firstStartedAt = startOpen();
      const secondStartedAt = startOpen();

      // The earlier-started request is the quicker decode here: it opens, and the slower later one is overtaken. The
      // guard has no notion of start order, only of which replacement began first.
      await expect(finishOpen(app, 'f1.png', { width: 80, height: 40 }, firstStartedAt)).resolves.toBe(true);
      layerMocks.createLayerFromBitmap.mockClear();
      harness.dispatch.mockClear();

      await expect(finishOpen(app, 'f2.png', { width: 40, height: 20 }, secondStartedAt)).resolves.toBe(false);

      expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.canvasSize).toEqual({ width: 80, height: 40 });
    });

    it('opens a request that started after the previous one finished, so the latest request still opens', async () => {
      const app = useApp();
      await expect(finishOpen(app, 'f1.png', { width: 80, height: 40 }, startOpen())).resolves.toBe(true);

      // F1 committed before this request started, so the token it observes is already F1's.
      const laterStartedAt = startOpen();
      await expect(finishOpen(app, 'f2.png', { width: 40, height: 20 }, laterStartedAt)).resolves.toBe(true);

      expect(harness.canvasSize).toEqual({ width: 40, height: 20 });
      expect(layerMocks.createLayerFromBitmap).toHaveBeenCalledTimes(2);
    });

    it('opens a single Open whose token is still current, and a cancelled one leaves the revision alone', async () => {
      const app = useApp();
      const before = startOpen();
      // A cancelled or empty pick never reaches `setImageFromUpload`; taking the token is a read only.
      expect(startOpen()).toBe(before);
      expect(documentImportRevision()).toBe(before);

      await expect(finishOpen(app, 'only.png', { width: 80, height: 40 }, before)).resolves.toBe(true);

      expect(layerMocks.createLayerFromBitmap).toHaveBeenCalledOnce();
      expect(harness.canvasSize).toEqual({ width: 80, height: 40 });
      expect(documentImportRevision()).toBe(before + 1);
    });
  });

  it('reports false and leaves the canvas, the layer stack and the name alone when the raster was overtaken while it materialised', async () => {
    // `createLayerFromBitmap` answers false when its own request predicate went stale. The import must pass that on:
    // callers such as the start-page chooser close themselves on a `true`.
    renderFileNameProbe();
    layerMocks.createLayerFromBitmap.mockResolvedValue(false);

    await expect(useApp().setImageFromUpload({ fileName: 'late.png', image: createImage(80, 40) })).resolves.toBe(
      false
    );

    expect(harness.canvasSize).toEqual({ width: 640, height: 480 });
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(screen.getByTestId('document-name')).toHaveTextContent('untitled.png');
  });

  it('never closes bitmaps the PSD already owns when the import is overtaken while its rasters are made', async () => {
    // The loader contract: a closeable bitmap belongs to its document, so only rasters this import materialised itself
    // (from mutable canvases) may be closed on the stale path. Closing an adopted bitmap would leave a published layer dead.
    const app = useApp();
    const psd = createPsdDocument([]);
    const top = psd.layers.top as unknown as { bitmap: { close: ReturnType<typeof vi.fn> }; source?: unknown };
    // An image-kind layer is what makes the import materialise a raster for it; its bitmap is already closeable.
    top.source = {
      kind: 'image',
      bitmap: top.bitmap,
      name: 'Imported top',
      isBedrock: false,
      size: { width: 20, height: 30 },
    };
    const owned = top.bitmap;

    const stale = app.setImageFromUpload({ fileName: 'late.psd', document: psd });
    app.setBlankImage({ color: '#ffffff', opacity: 1, size: { width: 100, height: 50 }, isBedrock: true });

    await expect(stale).resolves.toBe(false);
    expect(owned.close).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it('renames the rendered document once the image layer exists', async () => {
    renderFileNameProbe();
    expect(screen.getByTestId('document-name')).toHaveTextContent('untitled.png');

    await act(async () => {
      await useApp().setImageFromUpload({ fileName: 'renamed.png', image: createImage(64, 32) });
    });

    expect(screen.getByTestId('document-name')).toHaveTextContent('renamed.png');
  });

  it('propagates a layer creation failure to the caller without renaming the document', async () => {
    const failure = new Error('bitmap upload failed');
    layerMocks.createLayerFromBitmap.mockImplementation(async () => {
      harness.events.push('createLayerFromBitmap');
      throw failure;
    });
    renderFileNameProbe();

    const upload = useApp().setImageFromUpload({ fileName: 'broken.png', image: createImage(80, 40) });
    await act(async () => {
      await expect(upload).rejects.toBe(failure);
    });

    expect(harness.events).toEqual(['createLayerFromBitmap']);
    expect(layerMocks.createLayerFromBitmap).toHaveBeenCalledOnce();
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(screen.getByTestId('document-name')).toHaveTextContent('untitled.png');
  });

  it('returns before resizing, creating a layer, or renaming when PSD warnings are declined', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    await useApp().setImageFromUpload({
      fileName: 'design.psd',
      document: createPsdDocument(['Masks are unsupported']),
    });

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Masks are unsupported'));
    expect(harness.events).toEqual([]);
    expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(harness.canvasSize).toEqual({ width: 640, height: 480 });
  });

  it('carries an accepted PSD file name in the replacement payload instead of a separate rename', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    await useApp().setImageFromUpload({
      fileName: 'design.psd',
      document: createPsdDocument(['Text is rasterized']),
    });

    // The adoption lands after the replacement: the presentation scope is keyed by the owning
    // document, so a registration published first would be filed under the outgoing one.
    expect(harness.events).toEqual(['REPLACE_DOCUMENT', 'ADOPT_LAYER_BITMAPS']);
    expect(harness.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'REPLACE_DOCUMENT',
        payload: expect.objectContaining({
          updates: expect.objectContaining({ fileName: 'design.psd' }),
        }),
      })
    );
    expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
  });

  it('never renames the document or creates a layer for a payload without an image or a document', async () => {
    const upload = useApp().setImageFromUpload({ fileName: 'empty.png' } as unknown as ImageUploadResponse);

    await expect(upload).rejects.toThrow(TypeError);

    expect(harness.events).toEqual([]);
    expect(layerMocks.createLayerFromBitmap).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(harness.canvasSize).toEqual({ width: 640, height: 480 });
  });
});
