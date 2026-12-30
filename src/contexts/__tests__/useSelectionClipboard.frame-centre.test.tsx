import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import type { SelectionClipboard } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';
import { captureDocumentSlice } from '../document-slice.ts';
import { pageView } from '../open-physical-scope.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
type ReadImageFromClipboardParams = Parameters<typeof import('../../util/clipboard.ts').readImageFromClipboard>[0];
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  pixelHtmlCanvasContexts,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * A paste lands in the middle of what the user SEES, whatever the document frame's origin is
 * (PEWORK-1072).
 *
 * After a crop the visible frame is a window `(frame.x, frame.y, frame.width, frame.height)` onto
 * document space, and the renderer draws a layer at `layer.pos - frame.origin`
 * (`presentation-evaluator.ts`, the `document` draw target). So the centred CANVAS top-left of a
 * `w x h` paste is `(round((frame.width - w) / 2), round((frame.height - h) / 2))`, floored at 0,
 * and the layer's DOCUMENT position is that plus the frame origin, added exactly once.
 *
 * Every oracle below is that formula, worked by hand per case, not read back from the code:
 *
 * | frame (x, y, w, h)       | paste  | canvas top-left | document pos   |
 * | ------------------------ | ------ | --------------- | -------------- |
 * | (0, 0, 800, 600)         | 40x20  | (380, 290)      | (380, 290)     |
 * | (-120, -80, 620, 480)    | 40x20  | (290, 230)      | (170, 150)     |
 * | (30, 50, 500, 400)       | 40x20  | (230, 190)      | (260, 240)     |
 * | (-120, -80, 620, 480)    | 41x21  | (290, 230)      | (170, 150)     | (289.5 and 229.5 round up)
 * | (-120, -80, 620, 480)    | 700x500| (0, 0) floor    | (-120, -80)    |
 *
 * The real store, the real `useLayers` (`createLayerFromBitmap` -> `createLayerSource`), the real
 * `useHistory` and the real renderer run here; the workspace canvas is a pixel surface, so the
 * canvas-space claim is also measured as pixels. Only the system clipboard READ is a fixture.
 */

const readImageFromClipboardMock = vi.hoisted(() => vi.fn());
vi.mock('../../util/clipboard.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/clipboard.ts')>()),
  readImageFromClipboard: readImageFromClipboardMock,
}));

const DOC = { width: 800, height: 600 };
const GREEN: readonly [number, number, number, number] = [0, 200, 0, 255];

type Frame = { x: number; y: number; width: number; height: number };
type Crop = { x1: number; y1: number; x2: number; y2: number } | null;

const NEGATIVE: { crop: Crop; frame: Frame } = {
  crop: { x1: -120, y1: -80, x2: 500, y2: 400 },
  frame: { x: -120, y: -80, width: 620, height: 480 },
};
const POSITIVE: { crop: Crop; frame: Frame } = {
  crop: { x1: 30, y1: 50, x2: 530, y2: 450 },
  frame: { x: 30, y: 50, width: 500, height: 400 },
};
const ZERO: { crop: Crop; frame: Frame } = { crop: null, frame: { x: 0, y: 0, ...DOC } };

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), history: useHistory(), clip: useSelectionClipboard() };
}
type Harness = { current: ReturnType<typeof useHarness> };

/** An owned `ImageBitmap`-shaped carrier of one solid colour. */
function solidBitmap(width: number, height: number, rgba = GREEN) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < pixels.length; index += 4) pixels.set(rgba, index);
  return { width, height, pixels, close: vi.fn(() => pixels.fill(0)) };
}

const clipboardOf = (width: number, height: number): SelectionClipboard => ({
  // No `close`, like the internal clipboard's canvas, so `createLayerFromBitmap` materialises a copy.
  bitmap: { width, height, pixels: solidBitmap(width, height).pixels } as unknown as SelectionClipboard['bitmap'],
  copiedAt: 1,
  name: 'Selection copy',
  // A copied selection's DOCUMENT position. Paste ignores it on purpose: a paste is centred.
  pos: { x: 3, y: 4, width, height },
  sourceSelectionId: 'selection-1',
  sourceTool: 'rectangular-selection',
});

function setup(crop: Crop): { result: Harness; canvas: HTMLCanvasElement } {
  const canvas = document.createElement('canvas');
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = canvas;
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, size: { ...DOC }, isBedrock: true }, true);
  });
  if (crop) {
    act(() => {
      expect(result.current.layers.applyDocumentCrop(crop)).toBe(true);
    });
  }
  return { result, canvas };
}

const pastedLayers = (result: Harness): Layer[] =>
  Object.values(result.current.store.layers)
    .filter((layer) => !layer.isBedrock)
    .sort((left, right) => left.order - right.order);

const canvasTopLeft = (result: Harness, layer: Layer) => {
  const frame = result.current.store.documentFrame;
  return { x: layer.pos.x - frame.x, y: layer.pos.y - frame.y };
};

async function pasteInternal(result: Harness, width: number, height: number): Promise<boolean> {
  act(() => {
    result.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: clipboardOf(width, height) });
  });
  let outcome!: boolean;
  await act(async () => {
    outcome = await result.current.clip.pasteSelectionClipboard();
  });
  return outcome;
}

async function pasteSystem(result: Harness, width: number, height: number) {
  const bitmap = solidBitmap(width, height);
  readImageFromClipboardMock.mockResolvedValueOnce({ bitmap, mimeType: 'image/png' });
  let outcome!: boolean;
  await act(async () => {
    outcome = await result.current.clip.pasteSystemClipboardImage();
  });
  return { outcome, bitmap };
}

const paste = async (source: 'internal' | 'system', result: Harness, width: number, height: number) =>
  source === 'internal' ? pasteInternal(result, width, height) : (await pasteSystem(result, width, height)).outcome;

/** Renders the live layers onto the workspace pixel canvas and returns one canvas pixel. */
function renderAndRead(result: Harness, canvas: HTMLCanvasElement) {
  act(() => {
    result.current.layers.drawAllLayers();
  });
  const context = pixelHtmlCanvasContexts.get(canvas);
  if (!context) throw new Error('the workspace canvas has no pixel context');
  return (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.mocked(loadDocumentFile).mockReset();
  readImageFromClipboardMock.mockReset();
  readImageFromClipboardMock.mockResolvedValue(null);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn((source: { width: number; height: number; transferToImageBitmap?: () => ImageBitmap }) => {
      if (typeof source.transferToImageBitmap === 'function') {
        const snapshot = source.transferToImageBitmap() as unknown as { pixels: Uint8ClampedArray };
        return Promise.resolve({ ...snapshot, close: vi.fn() } as unknown as ImageBitmap);
      }
      const raster = readPixelSource(source);
      return Promise.resolve(
        (raster
          ? { width: raster.width, height: raster.height, pixels: raster.data, close: vi.fn() }
          : { width: source.width, height: source.height, close: vi.fn() }) as unknown as ImageBitmap
      );
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(['internal', 'system'] as const)(
  '%s paste is centred in the live visible frame (PEWORK-1072)',
  (source) => {
    it.each([
      ['zero origin', ZERO, { x: 380, y: 290 }, { x: 380, y: 290 }],
      ['negative origin', NEGATIVE, { x: 290, y: 230 }, { x: 170, y: 150 }],
      ['positive origin', POSITIVE, { x: 230, y: 190 }, { x: 260, y: 240 }],
    ])(
      '%s: the layer stores document pos, and shows at the canvas centre',
      async (_label, fixture, canvasAt, documentAt) => {
        const { result } = setup(fixture.crop);
        expect(result.current.store.documentFrame).toEqual(fixture.frame);
        expect(result.current.store.totalSize).toEqual({ width: fixture.frame.width, height: fixture.frame.height });

        await expect(paste(source, result, 40, 20)).resolves.toBe(true);

        const [layer] = pastedLayers(result);
        expect(pastedLayers(result)).toHaveLength(1);
        expect(layer!.pos).toEqual({ ...documentAt, width: 40, height: 20 });
        expect(canvasTopLeft(result, layer!)).toEqual(canvasAt);
      }
    );

    it('negative origin: the rendered canvas pixels are exactly the 40x20 block at canvas (290, 230)', async () => {
      const { result, canvas } = setup(NEGATIVE.crop);
      await expect(paste(source, result, 40, 20)).resolves.toBe(true);

      const pixel = renderAndRead(result, canvas);
      expect(canvas.width).toBe(620);
      expect(canvas.height).toBe(480);
      // Every corner of the block, and its centre, is the pasted colour.
      for (const [x, y] of [
        [290, 230],
        [329, 230],
        [290, 249],
        [329, 249],
        [310, 240],
      ] as const) {
        expect(pixel(x, y), `inside (${x}, ${y})`).toEqual([...GREEN]);
      }
      // One pixel outside each edge is the white bedrock, not the paste.
      for (const [x, y] of [
        [289, 240],
        [330, 240],
        [310, 229],
        [310, 250],
      ] as const) {
        expect(pixel(x, y), `outside (${x}, ${y})`).toEqual([255, 255, 255, 255]);
      }
      // Where the defect put it (document (290, 230) -> canvas (410, 310)) there is no paste.
      expect(pixel(410, 310)).toEqual([255, 255, 255, 255]);
      // The area the crop grew past the old top-left is transparent: the frame origin is real.
      expect(pixel(10, 10)).toEqual([0, 0, 0, 0]);
    });

    it('rounds an odd remainder the way the zero-origin centre does: 41x21 in 620x480 -> canvas (290, 230)', async () => {
      const { result } = setup(NEGATIVE.crop);
      await expect(paste(source, result, 41, 21)).resolves.toBe(true);
      const [layer] = pastedLayers(result);
      expect(layer!.pos).toEqual({ x: 170, y: 150, width: 41, height: 21 });
      expect(canvasTopLeft(result, layer!)).toEqual({ x: 290, y: 230 });
    });

    it.each([
      ['negative origin', NEGATIVE, { x: -120, y: -80 }],
      ['positive origin', POSITIVE, { x: 30, y: 50 }],
      ['zero origin', ZERO, { x: 0, y: 0 }],
    ])('%s: a paste larger than the frame is pinned at the VISIBLE top-left, unscaled', async (_label, fixture, at) => {
      const { result } = setup(fixture.crop);
      await expect(paste(source, result, 900, 700)).resolves.toBe(true);
      const [layer] = pastedLayers(result);
      expect(layer!.pos).toEqual({ ...at, width: 900, height: 700 });
      expect(canvasTopLeft(result, layer!)).toEqual({ x: 0, y: 0 });
    });

    it('only one axis oversize: that axis floors at the visible edge, the other still centres', async () => {
      const { result } = setup(NEGATIVE.crop);
      await expect(paste(source, result, 700, 20)).resolves.toBe(true);
      const [layer] = pastedLayers(result);
      expect(canvasTopLeft(result, layer!)).toEqual({ x: 0, y: 230 });
      expect(layer!.pos).toEqual({ x: -120, y: 150, width: 700, height: 20 });
    });

    it('negative origin: one Undo removes the paste and one Redo restores it at the same canvas place', async () => {
      const { result, canvas } = setup(NEGATIVE.crop);
      await expect(paste(source, result, 40, 20)).resolves.toBe(true);
      const tip = result.current.store.historyIndex;
      expect(result.current.store.history[tip]?.actionName).toBe(NEW_LAYER_ACTION);

      await act(async () => {
        await result.current.history.undo();
      });
      expect(result.current.store.historyIndex).toBe(tip - 1);
      expect(pastedLayers(result)).toHaveLength(0);
      expect(result.current.store.documentFrame).toEqual(NEGATIVE.frame);
      expect(renderAndRead(result, canvas)(310, 240)).toEqual([255, 255, 255, 255]);

      await act(async () => {
        await result.current.history.redo();
      });
      expect(result.current.store.historyIndex).toBe(tip);
      expect(result.current.store.documentFrame).toEqual(NEGATIVE.frame);
      const [layer] = pastedLayers(result);
      expect(layer!.pos).toEqual({ x: 170, y: 150, width: 40, height: 20 });
      expect(canvasTopLeft(result, layer!)).toEqual({ x: 290, y: 230 });
      const pixel = renderAndRead(result, canvas);
      expect(pixel(290, 230)).toEqual([...GREEN]);
      expect(pixel(329, 249)).toEqual([...GREEN]);
      expect(pixel(289, 230)).toEqual([255, 255, 255, 255]);
      expect(pixel(330, 249)).toEqual([255, 255, 255, 255]);
    });
  }
);

describe('a stale paste is refused, not re-centred into another document (PEWORK-1072)', () => {
  const replaceDocument = (result: Harness) => {
    const layer = Object.values(result.current.store.layers)[0]!;
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'doc-replacement',
          history: [
            {
              id: 'baseline-2',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: layer.id,
              documentSource: { layers: { [layer.id]: layer }, size: DOC, frame: { x: 0, y: 0, ...DOC } },
            },
          ],
          historyIndex: 0,
          updates: {
            layers: { [layer.id]: layer },
            totalSize: DOC,
            documentFrame: { x: 0, y: 0, ...DOC },
            hasImage: true,
          },
        },
      });
    });
  };

  it('system: a native clipboard decode that resolves after injected document replacement closes its exact bitmap and adds nothing', async () => {
    const { result } = setup(NEGATIVE.crop);
    const deferred = await startDeferredNativePaste(result);
    try {
      replaceDocument(result);
      expect(result.current.store.documentId).toBe('doc-replacement');
      expect(pageView().heavyHeld()).toBe(true);
      expect(deferred.bitmap.close).not.toHaveBeenCalled();
    } finally {
      await expect(deferred.resolve()).resolves.toBe(false);
    }
    expect(deferred.bitmap.close).toHaveBeenCalledOnce();
    expect(pastedLayers(result)).toHaveLength(0);
    expect(result.current.store.documentId).toBe('doc-replacement');
    expect(result.current.store.history.some((row) => row.actionName === NEW_LAYER_ACTION)).toBe(false);
  });

  it('system: a clipboard permission read that resolves after replacement never fetches or decodes bytes', async () => {
    const { result } = setup(NEGATIVE.crop);
    const actual = await vi.importActual<typeof import('../../util/clipboard.ts')>('../../util/clipboard.ts');
    const getType = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    let answer!: (items: ClipboardItem[]) => void;
    const read = vi.fn(
      () =>
        new Promise<ClipboardItem[]>((resolve) => {
          answer = resolve;
        })
    );
    readImageFromClipboardMock.mockImplementationOnce((params: ReadImageFromClipboardParams) =>
      actual.readImageFromClipboard({ ...params, clipboard: { read } })
    );
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.clip.pasteSystemClipboardImage();
    });
    try {
      expect(read).toHaveBeenCalledOnce();
      expect(pageView().heavyHeld()).toBe(true);
      replaceDocument(result);
    } finally {
      await act(async () => {
        answer([{ types: ['image/png'], getType } as unknown as ClipboardItem]);
        await expect(pending).resolves.toBe(false);
      });
    }
    expect(getType).not.toHaveBeenCalled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(pastedLayers(result)).toHaveLength(0);
    expect(result.current.store.documentId).toBe('doc-replacement');
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('internal: a paste whose raster materialises after the document was replaced is refused', async () => {
    const { result } = setup(NEGATIVE.crop);
    let release!: () => void;
    const original = globalThis.createImageBitmap;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn((input: unknown) => {
        if (!new Error().stack?.includes('immutableRaster')) return original(input as ImageBitmapSource);
        return new Promise<ImageBitmap>((resolve) => {
          release = () => resolve(original(input as ImageBitmapSource) as unknown as ImageBitmap);
        }).then((value) => value);
      })
    );
    act(() => {
      result.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: clipboardOf(40, 20) });
    });
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.clip.pasteSelectionClipboard();
    });
    replaceDocument(result);
    await act(async () => {
      release();
      await pending;
    });
    await expect(pending).resolves.toBe(false);
    expect(pastedLayers(result)).toHaveLength(0);
    expect(result.current.store.documentId).toBe('doc-replacement');
    expect(result.current.store.history.some((row) => row.actionName === NEW_LAYER_ACTION)).toBe(false);
  });
});

/** Starts a system paste whose clipboard read stays pending until `resolve()`. */
function startDeferredSystemPaste(result: Harness, width = 40, height = 20) {
  const bitmap = solidBitmap(width, height);
  let resolveRead!: (value: unknown) => void;
  readImageFromClipboardMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRead = resolve;
      })
  );
  let pending!: Promise<boolean>;
  act(() => {
    pending = result.current.clip.pasteSystemClipboardImage();
  });
  const resolve = async () => {
    await act(async () => {
      resolveRead({ bitmap, mimeType: 'image/png' });
      await pending;
    });
    return pending;
  };
  return { bitmap, resolve };
}

/** Real clipboard item/decoder adapter; only native decode result is held. */
async function startDeferredNativePaste(result: Harness, width = 40, height = 20) {
  const bitmap = solidBitmap(width, height);
  const image = Object.assign(document.createElement('img'), { width, height });
  vi.mocked(loadDocumentFile).mockResolvedValueOnce({ fileName: 'clipboard.png', image });
  const getType = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
  const read = vi.fn(async () => [{ types: ['image/png'], getType } as unknown as ClipboardItem]);
  const actual = await vi.importActual<typeof import('../../util/clipboard.ts')>('../../util/clipboard.ts');
  readImageFromClipboardMock.mockImplementationOnce((params: ReadImageFromClipboardParams) =>
    actual.readImageFromClipboard({ ...params, clipboard: { read } })
  );
  let release!: () => void;
  const original = globalThis.createImageBitmap;
  const decode = vi.fn((source: ImageBitmapSource) => {
    if (source !== image) return original(source);
    return new Promise<ImageBitmap>((resolve) => {
      release = () => resolve(bitmap as unknown as ImageBitmap);
    });
  });
  vi.stubGlobal('createImageBitmap', decode);
  let pending!: Promise<boolean>;
  act(() => {
    pending = result.current.clip.pasteSystemClipboardImage();
  });
  await waitFor(() => expect(decode.mock.calls.filter(([source]) => source === image)).toHaveLength(1));
  expect(read).toHaveBeenCalledOnce();
  expect(getType).toHaveBeenCalledExactlyOnceWith('image/png');
  expect(pageView().heavyHeld()).toBe(true);
  const resolve = async () => {
    await act(async () => {
      release();
      await pending;
    });
    await waitFor(() => {
      expect(pageView().heavyHeld()).toBe(false);
      expect(pageView().hasUnsettledMemory()).toBe(false);
    });
    return pending;
  };
  return { bitmap, resolve };
}

describe('the system paste reads the frame AFTER the clipboard await (PEWORK-1072 review)', () => {
  it('a crop committed while the read is pending: the paste centres in the NEW frame', async () => {
    const { result } = setup(ZERO.crop);
    const deferred = startDeferredSystemPaste(result);
    // Same document and revision: a crop does not bump `documentRevision`, so the paste is not refused.
    act(() => {
      expect(result.current.layers.applyDocumentCrop(NEGATIVE.crop!)).toBe(true);
    });
    expect(result.current.store.documentFrame).toEqual(NEGATIVE.frame);

    await expect(deferred.resolve()).resolves.toBe(true);

    const [layer] = pastedLayers(result);
    // The pre-crop frame would give document (380, 290); the live one gives canvas (290, 230) = document (170, 150).
    expect(layer!.pos).toEqual({ x: 170, y: 150, width: 40, height: 20 });
    expect(canvasTopLeft(result, layer!)).toEqual({ x: 290, y: 230 });
    expect(deferred.bitmap.close).not.toHaveBeenCalled();
  });
});

describe('each half of the document guard refuses a stale system paste on its own (PEWORK-1072 review)', () => {
  const open = (result: Harness, documentId: string, retainOutgoing = false) => {
    const bedrock = Object.values(result.current.store.layers).find((layer) => layer.isBedrock)!;
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          retainOutgoing,
          history: [
            {
              id: `baseline-${documentId}-${result.current.store.documentRevision}`,
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: bedrock.id,
              documentSource: { layers: { [bedrock.id]: bedrock }, size: DOC, frame: { x: 0, y: 0, ...DOC } },
            },
          ],
          historyIndex: 0,
          updates: {
            layers: { [bedrock.id]: bedrock },
            totalSize: DOC,
            documentFrame: { x: 0, y: 0, ...DOC },
            hasImage: true,
          },
        },
      });
    });
  };
  const live = (result: Harness) => result.current.store.getCurrentState();
  const expectRefused = async (result: Harness, deferred: Awaited<ReturnType<typeof startDeferredNativePaste>>) => {
    await expect(deferred.resolve()).resolves.toBe(false);
    expect(deferred.bitmap.close).toHaveBeenCalledOnce();
    expect(pastedLayers(result)).toHaveLength(0);
    expect(live(result).history.some((row) => row.actionName === NEW_LAYER_ACTION)).toBe(false);
  };

  it('same document id, new revision (the document is re-opened under its own id): refused', async () => {
    const { result } = setup(ZERO.crop);
    open(result, 'doc-same');
    const before = { id: live(result).documentId, revision: live(result).documentRevision };
    const deferred = await startDeferredNativePaste(result);

    try {
      open(result, 'doc-same');
      expect(live(result).documentId).toBe(before.id);
      expect(live(result).documentRevision).toBe(before.revision + 1);
    } finally {
      await expectRefused(result, deferred);
    }
  });

  it('same revision, different document id: held paste refuses protected Switch; a stale scope cannot read after fresh Switch', async () => {
    const { result } = setup(ZERO.crop);
    open(result, 'photo-a');
    const a = captureDocumentSlice(live(result));
    open(result, 'photo-b', true);
    const b = captureDocumentSlice(live(result));
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: a } });
    });
    open(result, 'photo-c', true);
    expect(live(result).documentRevision).toBe(b.documentRevision);
    const scope = { documentId: live(result).documentId, documentRevision: live(result).documentRevision };
    const deferred = await startDeferredNativePaste(result);
    try {
      const history = live(result).history;
      act(() => {
        result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
      });
      expect(live(result).documentId).toBe('photo-c');
      expect(live(result).documentRevision).toBe(scope.documentRevision);
      expect(live(result).history).toBe(history);
    } finally {
      await expect(deferred.resolve()).resolves.toBe(true);
    }
    expect(pastedLayers(result)).toHaveLength(1);
    expect(deferred.bitmap.close).not.toHaveBeenCalled();
    act(() => {
      result.current.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: b } });
    });
    expect(live(result).documentId).toBe('photo-b');
    expect(live(result).documentRevision).toBe(scope.documentRevision);
    const reads = readImageFromClipboardMock.mock.calls.length;
    await act(async () => {
      expect(await result.current.clip.pasteSystemClipboardImage(scope)).toBe(false);
    });
    expect(readImageFromClipboardMock).toHaveBeenCalledTimes(reads);
    expect(pastedLayers(result)).toHaveLength(0);
    expect(live(result).history.some((row) => row.actionName === NEW_LAYER_ACTION)).toBe(false);
  });
});
