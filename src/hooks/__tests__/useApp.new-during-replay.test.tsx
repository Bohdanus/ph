import { useLayoutEffect } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createStoreWorkspace } from '../../__tests__/fixtures/standaloneStoreWorkspace.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { getAssetRegistry } from '../../contexts/asset-registry.ts';
import { publishDocumentSurfaces, registerDocumentSurface } from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentImportRevision, useApp } from '../useApp.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { v4 } from 'uuid';

vi.mock('uuid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('uuid')>();
  return { ...actual, v4: vi.fn(actual.v4) };
});

/**
 * PEWORK-1650: the size and the name of a single-image import belong to the document that import published, and a replacement
 * the store refused is not reported as opened.
 *
 * PEWORK-1660: a new document is refused, with nothing touched, while a History replay of the live document has not painted
 * its pixels. The real StoreProvider owns the replay state; the replay is begun the way `useHistory` begins one and is not
 * settled until the test says so.
 */

const SEEN = { width: 800, height: 600 };
const NEW_SIZE = { width: 1200, height: 1800 };
const DOCUMENT_ID = 'accepted-document';
const NEW_DOCUMENT = { color: '#ffffff', opacity: 1, size: NEW_SIZE, isBedrock: true } as const;

function layer(id: string): Layer {
  const pos = { x: 0, y: 0, width: SEEN.width, height: SEEN.height };
  return {
    id,
    name: id,
    isBedrock: true,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, pos, isBedrock: true },
  } as unknown as Layer;
}

function useHarness() {
  const [store, dispatch] = useStore();
  useLayoutEffect(() => {
    publishDocumentSurfaces(store.canvasRef, store.documentId);
  }, [store.canvasRef, store.documentId]);
  return { store, dispatch, app: useApp(), layers: useLayers() };
}

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  for (const name of ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const) {
    const ref = result.current.store[name];
    registerDocumentSurface(ref, {
      current: () => ref.current,
      replace: (next) => {
        ref.current = next;
      },
    });
  }
  act(() => {
    for (const name of ['canvasRef', 'toolOverlayRef', 'rectOverlayRef'] as const) {
      const canvas = document.createElement('canvas');
      canvas.width = SEEN.width;
      canvas.height = SEEN.height;
      result.current.store[name].current = canvas;
    }
  });
  const accepted = layer('accepted-layer');
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: DOCUMENT_ID,
        history: [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: accepted.id,
            documentSource: {
              layers: { [accepted.id]: accepted },
              size: { ...SEEN },
              frame: documentFrameFromSize(SEEN),
            },
          }),
        ],
        updates: {
          layers: { [accepted.id]: accepted },
          activeLayerId: accepted.id,
          deletedLayers: {},
          totalSize: { ...SEEN },
          documentFrame: documentFrameFromSize(SEEN),
          hasImage: true,
          hasUnsavedChanges: false,
          fileName: 'accepted.png',
        },
      },
    });
  });
  return result;
}

type Result = ReturnType<typeof setup>;

const canvasSize = (result: Result) => {
  const canvas = result.current.store.canvasRef.current!;
  return { width: canvas.width, height: canvas.height };
};

function beginReplay(result: Result) {
  const live = result.current.store.getCurrentState();
  let attempt = 0;
  act(() => {
    attempt = result.current.store.beginHistoryReplayPresentation(live.documentId, live.documentRevision);
  });
  return attempt;
}

afterEach(() => {
  vi.unstubAllGlobals();
  getAssetRegistry().disposeDocument(DOCUMENT_ID);
  getAssetRegistry().disposeDocument('second-document');
  vi.mocked(v4).mockReset();
  vi.restoreAllMocks();
});

describe('a new document while a History replay has not painted its pixels', () => {
  it('is refused before anything is resized, overtaken, replaced or kept as a preview', () => {
    const result = setup();
    const before = result.current.store.getCurrentState();
    // A preview of the accepted document, whose identity must survive the refused New.
    result.current.store.previewLayers.current = { 'preview-layer': { layer: layer('preview-layer') } } as never;
    const previews = result.current.store.previewLayers.current;
    const importRevision = documentImportRevision();
    beginReplay(result);

    act(() => result.current.app.setBlankImage(NEW_DOCUMENT));
    act(() => result.current.app.setBlankImage(NEW_DOCUMENT, { hasUnsavedChanges: false }));
    act(() => result.current.app.setBlankImage({ ...NEW_DOCUMENT, resolution: 300 }));

    expect(canvasSize(result)).toEqual(SEEN);
    expect(documentImportRevision()).toBe(importRevision);
    expect(result.current.store.previewLayers.current).toBe(previews);
    const live = result.current.store.getCurrentState();
    expect(live.documentId).toBe(DOCUMENT_ID);
    expect(live.documentRevision).toBe(before.documentRevision);
    expect(live.history).toBe(before.history);
    expect(live.historyIndex).toBe(before.historyIndex);
    expect(live.layers).toBe(before.layers);
    expect(live.totalSize).toEqual(SEEN);
  });

  it('applies exactly once when the replay has settled, and a refusal before it leaves nothing to undo', () => {
    const result = setup();
    const before = result.current.store.getCurrentState();
    const attempt = beginReplay(result);
    act(() => result.current.app.setBlankImage(NEW_DOCUMENT));
    expect(result.current.store.getCurrentState().documentId).toBe(DOCUMENT_ID);

    act(() => result.current.store.cancelHistoryReplayPresentation(attempt));
    const importRevision = documentImportRevision();
    act(() => result.current.app.setBlankImage(NEW_DOCUMENT));

    const live = result.current.store.getCurrentState();
    expect(live.documentId).not.toBe(DOCUMENT_ID);
    expect(live.totalSize).toEqual(NEW_SIZE);
    expect(canvasSize(result)).toEqual(NEW_SIZE);
    expect(documentImportRevision()).toBe(importRevision + 1);
    expect(live.layers).not.toBe(before.layers);
    expect(live.documentRevision).toBeGreaterThan(before.documentRevision);
  });

  it('does not stop an ordinary New with no replay outstanding', () => {
    const result = setup();
    act(() => result.current.app.setBlankImage(NEW_DOCUMENT));
    expect(result.current.store.getCurrentState().totalSize).toEqual(NEW_SIZE);
    expect(canvasSize(result)).toEqual(NEW_SIZE);
  });

  it('is refused by the layer command too, for a caller that does not come through the app', () => {
    const result = setup();
    const before = result.current.store.getCurrentState();
    const importRevision = documentImportRevision();
    beginReplay(result);

    act(() => {
      result.current.layers.createBlankLayer(NEW_DOCUMENT, true);
    });

    const live = result.current.store.getCurrentState();
    expect(live.documentId).toBe(DOCUMENT_ID);
    expect(live.history).toBe(before.history);
    expect(documentImportRevision()).toBe(importRevision);
  });

  it('keeps the previews of the live document when the store refuses the replacement after approval', () => {
    const result = setup();
    // The first document is parked, so a replacement that takes its id is refused by the store itself, after approval.
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action) => result.current.dispatch(action),
    });
    act(() => {
      expect(binding.adoptLive('original.png')).not.toBeNull();
      expect(
        binding.addPhoto({
          label: 'second-document.png',
          payload: {
            documentId: 'second-document',
            history: result.current.store.getCurrentState().history,
            updates: { ...result.current.store.getCurrentState(), hasImage: true },
          },
        }).ok
      ).toBe(true);
    });
    const before = result.current.store.getCurrentState();
    expect(before.documentId).toBe('second-document');
    const preview = { layer: layer('preview-layer') };
    result.current.store.previewLayers.current = { 'preview-layer': preview } as never;
    const previews = result.current.store.previewLayers.current;
    vi.mocked(v4).mockReturnValue(DOCUMENT_ID as never);

    act(() => {
      result.current.layers.createBlankLayer(NEW_DOCUMENT, true);
    });

    const live = result.current.store.getCurrentState();
    expect(live.documentId).toBe('second-document');
    expect(live.history).toBe(before.history);
    expect(result.current.store.previewLayers.current).toBe(previews);
  });
});

describe('a single-image import whose document is replaced or refused around its publication', () => {
  const IMPORT_SIZE = { width: 11, height: 22 };
  const OTHER_SIZE = { width: 77, height: 88 };

  const image = (size: { width: number; height: number }) =>
    ({
      ...size,
      naturalWidth: size.width,
      naturalHeight: size.height,
      complete: true,
      src: '',
    }) as unknown as HTMLImageElement;

  /** `createImageBitmap` as a browser has it: every call is a new raster the caller must close or hand over. */
  function stubRasterCopies() {
    const copies: { width: number; height: number; close: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: { width: number; height: number }) => {
        const copy = { width: source.width, height: source.height, close: vi.fn() };
        copies.push(copy);
        return copy;
      })
    );
    return copies;
  }

  /** Another document replaces the live one, the way an Open or New that was already on its way would. */
  function replaceLiveDocument(result: Result, documentId: string, fileName: string) {
    const other = layer('other-layer');
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          history: [
            createHistoryItem({
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: other.id,
              documentSource: {
                layers: { [other.id]: other },
                size: { ...OTHER_SIZE },
                frame: documentFrameFromSize(OTHER_SIZE),
              },
            }),
          ],
          updates: {
            layers: { [other.id]: other },
            activeLayerId: other.id,
            deletedLayers: {},
            totalSize: { ...OTHER_SIZE },
            documentFrame: documentFrameFromSize(OTHER_SIZE),
            hasImage: true,
            hasUnsavedChanges: false,
            fileName,
          },
        },
      });
    });
  }

  it('sizes and names the document it published when nothing intervenes', async () => {
    stubRasterCopies();
    const result = setup();
    let opened: boolean | undefined;
    await act(async () => {
      opened = await result.current.app.setImageFromUpload({ fileName: 'A.png', image: image(IMPORT_SIZE) });
    });

    const live = result.current.store.getCurrentState();
    expect(opened).toBe(true);
    expect(live.documentId).not.toBe(DOCUMENT_ID);
    expect(live.fileName).toBe('A.png');
    expect(canvasSize(result)).toEqual(IMPORT_SIZE);
  });

  it('leaves the size and the name of a document that replaced it before the import settled, and still reports it opened', async () => {
    stubRasterCopies();
    const realV4 = (await vi.importActual<typeof import('uuid')>('uuid')).v4;
    const result = setup();
    let scheduled = false;
    // The replacement is queued while the import publishes, so it runs before the import's own continuation does.
    vi.mocked(v4).mockImplementation((() => {
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(() => replaceLiveDocument(result, 'second-document', 'B.png'));
      }
      return realV4();
    }) as never);

    let opened: boolean | undefined;
    await act(async () => {
      opened = await result.current.app.setImageFromUpload({ fileName: 'A.png', image: image(IMPORT_SIZE) });
    });

    const live = result.current.store.getCurrentState();
    expect(scheduled).toBe(true);
    expect(opened).toBe(true);
    expect(live.documentId).toBe('second-document');
    expect(live.fileName).toBe('B.png');
    expect(live.totalSize).toEqual(OTHER_SIZE);
    expect(canvasSize(result)).toEqual(SEEN);
  });

  it('reports a replacement the store refused as not opened, and changes neither the canvas, the name nor the previews', async () => {
    const copies = stubRasterCopies();
    const result = setup();
    // The first document is parked, so a replacement that takes its id is refused by the store itself, after approval.
    replaceLiveDocument(result, 'second-document', 'second.png');
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action) => result.current.dispatch(action),
    });
    act(() => {
      expect(binding.adoptLive('original.png')).not.toBeNull();
      expect(
        binding.addPhoto({
          label: 'third-document.png',
          payload: {
            documentId: 'third-document',
            history: result.current.store.getCurrentState().history,
            updates: { ...result.current.store.getCurrentState(), hasImage: true },
          },
        }).ok
      ).toBe(true);
    });
    const before = result.current.store.getCurrentState();
    const parkedId = 'second-document';
    expect(before.documentId).toBe('third-document');
    result.current.store.previewLayers.current = { 'preview-layer': { layer: layer('preview-layer') } } as never;
    const previews = result.current.store.previewLayers.current;
    const canvasBefore = canvasSize(result);
    vi.mocked(v4).mockReturnValue(parkedId as never);

    let opened: boolean | undefined;
    await act(async () => {
      opened = await result.current.app.setImageFromUpload({ fileName: 'A.png', image: image(IMPORT_SIZE) });
    });

    const live = result.current.store.getCurrentState();
    expect(opened).toBe(false);
    expect(live.documentId).toBe('third-document');
    expect(live.fileName).toBe(before.fileName);
    expect(live.history).toBe(before.history);
    expect(canvasSize(result)).toEqual(canvasBefore);
    expect(result.current.store.previewLayers.current).toBe(previews);
    // The copy made for the refused replacement is closed, once; nothing else was made.
    expect(copies).toHaveLength(1);
    expect(copies[0].close).toHaveBeenCalledTimes(1);
  });
});

// Bind legitimate retaining Add to the real Store lifetime in this isolated hook fixture.
vi.mock('../../contexts/editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/editor-authority.ts')>();
  const { observeStoreAuthorityFactory } = await import('../../__tests__/fixtures/storeAuthorityProbe.ts');
  return observeStoreAuthorityFactory(actual);
});
