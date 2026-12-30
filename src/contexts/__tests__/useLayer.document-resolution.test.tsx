import { act, renderHook } from '@testing-library/react';
import { readPsd } from 'ag-psd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getHistoryItemTitle, useHistory } from '../useHistory.ts';
import { useApp } from '../../hooks/useApp.ts';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { captureDocumentSlice } from '../document-slice.ts';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { loadPsd, savePsd } from '../psd-utils.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { defaultSettings } from '../../tools/settings.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../tool-types.ts';

/** The document's pixels per inch through the real store: PEWORK-1315. */
const DOC = { width: 12, height: 6 };

function useHarness() {
  const [store, dispatch] = useStore();
  const app = useApp();
  return {
    store,
    dispatch,
    app,
    owner: useEditorWorkspace(),
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
  };
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <StoreProvider>
    <UnsavedChangesProvider>
      <CurrentToolProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </CurrentToolProvider>
    </UnsavedChangesProvider>
  </StoreProvider>
);

async function setup(resolution?: number) {
  const { result } = renderHook(useHarness, { wrapper });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  const data = new Uint8ClampedArray(12 * 6 * 4).map((_, index) => (index % 4 === 3 ? 255 : index % 251));
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom({ data, ...DOC, colorSpace: 'srgb' } as unknown as ImageData),
        name: 'photo',
        size: { ...DOC },
        isBedrock: true,
      },
      true,
      undefined,
      undefined,
      undefined,
      resolution
    );
  });
  return result;
}
type Harness = Awaited<ReturnType<typeof setup>>;

async function imageSize(result: Harness, ...args: Parameters<Harness['current']['layers']['applyImageSize']>) {
  let refusal: string | null = 'not run';
  await act(async () => {
    refusal = result.current.layers.applyImageSize(...args);
  });
  return refusal;
}
const undo = (result: Harness) => act(async () => void (await result.current.history.undo()));
const redo = (result: Harness) => act(async () => void (await result.current.history.redo()));
const ppi = (result: Harness) => result.current.store.documentResolution;

/** The stored durable document and one rebuilt from the history both say what the store says. */
const expectDurableParity = (result: Harness) => {
  const { durableDocument, durableStatus, history, historyIndex, documentFrame, documentResolution } =
    result.current.store;
  expect(durableStatus).toBe('current');
  const rebuilt = legacyHistoryToDurable(history, {
    documentId: 'rebuilt',
    registry: new AssetRegistry(),
    initialResolution: documentResolution,
  });
  for (const replayed of [
    replayDurableDocument(durableDocument!),
    replayDurableDocument(rebuilt.document, rebuilt.legacyCursorToDurableCursor[historyIndex]),
  ]) {
    expect(replayed.resolution ?? null).toBe(documentResolution);
    expect(replayed.frame).toEqual(documentFrame);
  }
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('document resolution', () => {
  it('is unknown for a document that names none, and is what a replacement names', async () => {
    expect(ppi(await setup())).toBeNull();
    expect(ppi(await setup(300))).toBe(300);
  });

  it('changes alone in one entry, with the same layers and no allocation', async () => {
    const result = await setup(300);
    act(() => result.current.selection.selectAll());
    const before = result.current.store;
    const bitmaps = vi.fn();
    const surfaces = vi.fn();
    vi.stubGlobal('createImageBitmap', bitmaps);
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          surfaces();
        }
      }
    );
    const elements = vi.spyOn(document, 'createElement');

    expect(await imageSize(result, DOC, null, 150)).toBeNull();

    const after = result.current.store;
    expect(after.documentResolution).toBe(150);
    expect(after.layers).toBe(before.layers);
    expect(after.documentFrame).toBe(before.documentFrame);
    expect(after.selections).toBe(before.selections);
    expect(after.history).toHaveLength(before.history.length + 1);
    expect(getHistoryItemTitle(after.history.at(-1)!)).toBe('set document resolution');
    expect(after.durableDocument!.history.at(-1)!.operation).toEqual({
      kind: 'set-document-resolution',
      resolution: { previous: 300, next: 150 },
    });
    expect(bitmaps).not.toHaveBeenCalled();
    expect(surfaces).not.toHaveBeenCalled();
    expect(elements.mock.calls.filter(([tag]) => tag === 'canvas')).toEqual([]);
    expectDurableParity(result);
  });

  it('undoes to unknown and redoes', async () => {
    const result = await setup();
    await imageSize(result, DOC, 'smooth', 300);
    await imageSize(result, DOC, null, 150);
    await undo(result);
    expect(ppi(result)).toBe(300);
    await undo(result);
    expect(ppi(result)).toBeNull();
    expectDurableParity(result);
    await redo(result);
    await redo(result);
    expect(ppi(result)).toBe(150);
    expectDurableParity(result);
  });

  it('changes with the pixels in one entry, and undo restores both', async () => {
    const result = await setup(300);
    const entries = result.current.store.history.length;
    expect(await imageSize(result, { width: 6, height: 3 }, 'nearest', 150)).toBeNull();
    expect(result.current.store.history).toHaveLength(entries + 1);
    expect(result.current.store).toMatchObject({ documentResolution: 150, totalSize: { width: 6, height: 3 } });
    expectDurableParity(result);
    await undo(result);
    expect(result.current.store).toMatchObject({ documentResolution: 300, totalSize: DOC });
    await redo(result);
    expect(result.current.store).toMatchObject({ documentResolution: 150, totalSize: { width: 6, height: 3 } });
  });

  it('is kept by a resize that says nothing about it', async () => {
    const result = await setup(300);
    await imageSize(result, { width: 6, height: 3 }, 'nearest');
    expect(ppi(result)).toBe(300);
    expect(result.current.store.history.at(-1)!.args).not.toHaveProperty('resolution');
  });

  it('follows the entries that are switched on', async () => {
    const result = await setup();
    await imageSize(result, DOC, null, 300);
    await imageSize(result, { width: 6, height: 3 }, 'nearest');
    await act(async () => {
      await result.current.history.toggleDisabled(result.current.store.history.at(-2)!.id);
    });
    expect(result.current.store).toMatchObject({ documentResolution: null, totalSize: { width: 6, height: 3 } });
    expectDurableParity(result);
  });

  it('changes for a document with a shape layer, whose pixels cannot be resampled', async () => {
    const result = await setup();
    await act(async () => {
      result.current.layers.createLayerFromTool({
        args: {
          ...defaultSettings.shape,
          toolName: 'shape',
          figure: 'rectangle',
          color: '#000000',
          backgroundColor: null,
          rect: { x1: 1, y1: 1, x2: 4, y2: 4 },
        } as unknown as ToolArgs,
      });
    });
    expect(await imageSize(result, { width: 6, height: 3 }, 'nearest', 300)).toMatch(/"shape \d+"/);
    expect(ppi(result)).toBeNull();
    expect(await imageSize(result, DOC, null, 300)).toBeNull();
    expect(ppi(result)).toBe(300);
  });

  it('adds nothing for the value it has, and refuses a value or a size it cannot take', async () => {
    const result = await setup(300);
    const { history } = result.current.store;
    expect(await imageSize(result, DOC, null, 300)).toBeNull();
    for (const bad of [0, -1, NaN, Infinity, 40000]) {
      expect(await imageSize(result, DOC, null, bad)).toMatch(/not usable/);
    }
    expect(await imageSize(result, { width: 6, height: 3 }, null, 150)).toMatch(/Resample/);
    expect(result.current.store.history).toBe(history);
    expect(ppi(result)).toBe(300);
  });

  it('does not pass to the next document, and comes back with its own', async () => {
    const result = await setup(300);
    await imageSize(result, DOC, null, 150);
    const first = captureDocumentSlice(result.current.store.getCurrentState());
    const firstId = result.current.owner.workspace.getSnapshot().activeId!;
    const { layers } = first;
    const layerId = Object.keys(layers)[0]!;
    act(() =>
      expect(
        result.current.owner.addPhoto({
          label: 'Second',
          payload: {
            documentId: 'second',
            history: [
              {
                id: 'opened',
                actionName: OPEN_DOCUMENT_ACTION,
                layerId,
                documentSource: { layers, size: DOC, frame: first.documentFrame },
              },
            ],
            historyIndex: 0,
            updates: { layers, totalSize: DOC, documentFrame: first.documentFrame, hasImage: true },
          },
        })
      ).toMatchObject({ ok: true })
    );
    expect(ppi(result)).toBeNull();
    const secondId = result.current.owner.workspace.getSnapshot().activeId!;
    await act(async () => expect(await result.current.owner.workspace.switchTo(firstId)).toMatchObject({ ok: true }));
    expect(ppi(result)).toBe(150);
    await act(async () => expect(await result.current.owner.workspace.switchTo(secondId)).toMatchObject({ ok: true }));
    expect(ppi(result)).toBeNull();
  });

  it('is taken from New, and never reaches the layer', async () => {
    const result = await setup();
    await act(async () => {
      result.current.app.setBlankImage({
        color: '#ffffff',
        opacity: 1,
        size: { ...DOC },
        isBedrock: true,
        resolution: 300,
      } as never);
    });
    expect(ppi(result)).toBe(300);
    expect(Object.values(result.current.store.layers)[0]!.source).not.toHaveProperty('resolution');
  });

  it('is saved in the PSD and opened from it, and is not invented for a document without one', async () => {
    const result = await setup(299.5);
    const { layers, totalSize, documentFrame, documentResolution } = result.current.store;
    const file = await savePsd(layers, totalSize, documentFrame, undefined, documentResolution);
    const reopened = await loadPsd(file);
    // The canvases belong to components this harness does not mount.
    result.current.store.canvasRef.current = null;
    result.current.store.toolOverlayRef.current = null;
    expect(reopened.resolution).toBe(299.5);
    await act(async () => {
      await result.current.app.setImageFromUpload({ fileName: 'again.psd', document: reopened });
    });
    expect(ppi(result)).toBe(299.5);

    const plain = await savePsd(layers, totalSize, documentFrame);
    expect(readPsd(plain, { useImageData: true }).imageResources?.resolutionInfo).toBeUndefined();
    const legacy = await loadPsd(plain);
    expect(legacy).not.toHaveProperty('resolution');
    await act(async () => {
      await result.current.app.setImageFromUpload({ fileName: 'legacy.psd', document: legacy });
    });
    expect(ppi(result)).toBeNull();
  });

  it.each([
    { previous: null, next: 0 },
    { previous: null, next: NaN },
    { previous: -1, next: 300 },
    'three hundred',
    undefined,
  ])('refuses to replay a malformed entry: %s', async (resolution) => {
    const result = await setup();
    await imageSize(result, DOC, null, 300);
    await imageSize(result, DOC, null, 150);
    const { historyIndex } = result.current.store;
    const entry = result.current.store.history.at(-2)!;
    const broken = result.current.store.history.map((item) =>
      item === entry ? { ...item, args: { resolution } } : item
    );
    act(() => {
      result.current.store.getCurrentState().history.splice(0, broken.length, ...(broken as never[]));
    });
    await act(async () => {
      await Promise.resolve(result.current.history.undo()).catch(() => undefined);
    });
    expect(ppi(result)).toBe(150);
    expect(result.current.store.historyIndex).toBe(historyIndex);
  });
});
