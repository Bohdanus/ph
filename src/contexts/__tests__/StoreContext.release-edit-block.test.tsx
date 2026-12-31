/**
 * While the releases of an accepted transition run, the Store refuses every other document edit (PEWORK-1664).
 *
 * A release callback is synchronous, so an edit made from one is a reentrant dispatch: accepted there, it was followed by the
 * older transition's sweep. Every case runs through the mounted Store and the real registry; only the `close` of a raster is a
 * controlled callback.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap, createMockOffscreenCanvas } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { ownedBitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_OPACITY_ACTION,
} from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import type { BitmapSource } from '../general-types.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { StoreProvider, useStore, wasDocumentEditAccepted, type PublicAction } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

type Commit = Extract<PublicAction, { type: 'COMMIT_DOCUMENT_EDIT' }>;

const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };
const documentId = 'doc-release-block';

/** Every raster with a controlled close, so that the end of a case can settle what a failing one left owed. */
const controlled: ImageBitmap[] = [];

const closeOf = (bitmap: unknown) => vi.mocked((bitmap as ImageBitmap).close);

function blankLayer(id: string, order: number, tmpCanvas: BitmapSource | null = null): Layer {
  return {
    ...createMockLayer({ id, order, isBedrock: false, pos: frame }),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: frame },
    tmpCanvas,
  };
}

function openPayload(id: string, layers: LayersRecord): Extract<PublicAction, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  return {
    documentId: id,
    history: [
      { id: `${id}-open`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: 'a',
      hasImage: true,
      totalSize: size,
      documentFrame: frame,
      fileName: `${id}.png`,
    },
  };
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <WorkspaceProvider>{children}</WorkspaceProvider>
    </StoreProvider>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), owner: useEditorWorkspace() };
}

function open(staged: BitmapSource | null = null) {
  const { result } = renderHook(useHarness, { wrapper: Wrapper });
  const api = () => result.current;
  const live = () => api().store.getCurrentState();
  const layers = { a: blankLayer('a', 0, staged), b: blankLayer('b', 1) };
  act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: openPayload(documentId, layers) }));
  return { api, live, ids: () => live().history.map(({ id }) => id) };
}

type Editor = ReturnType<typeof open>;

/** A new raster layer, published and adopted the way `_addLayer` and `createLayerFromBitmap` do. */
function addRaster(editor: Editor, id: string) {
  const raster = createMockImageBitmap(100, 80);
  const pos = { x: 0, y: 0, width: 100, height: 80 };
  const source: ImageLayerSource = { kind: 'image', bitmap: raster, isBedrock: false, pos };
  const layer: Layer = { ...createMockLayer({ id, order: 5, pos }), bitmap: raster, source, tmpCanvas: null };
  const action: Commit = {
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { layers: { ...editor.live().layers, [id]: layer } },
      historyItem: { id: `add-${id}`, actionName: NEW_LAYER_ACTION, layerId: id, layerSource: source },
    },
  };
  editor.api().dispatch(action);
  const accepted = wasDocumentEditAccepted(action);
  if (accepted) editor.api().store.adoptLayerBitmaps([raster]);
  return { accepted, raster };
}

function crop(editor: Editor, planned = true): Commit {
  const historyItem: HistoryItem = {
    id: 'crop',
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  const action: Commit = {
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
      historyItem,
      ...(planned ? { durableEntry: deriveSetDocumentFrameEntry(historyItem, frame) } : {}),
    },
  };
  act(() => editor.api().dispatch(action));
  return action;
}

/** A raster the registry holds for the document and no durable history names: the next reconciliation closes it. */
function unreachableAsset(onClose: () => void) {
  const raster = createMockImageBitmap(10, 10);
  closeOf(raster).mockImplementation(onClose);
  controlled.push(raster);
  getAssetRegistry().registerBaseline(documentId, raster, { ownership: 'adopt' });
  return raster;
}

/** A raster the presentation scope holds for the live document and nothing names: the next sweep closes it. */
function unreachablePresentation(editor: Editor, onClose: () => void) {
  const raster = createMockImageBitmap(11, 11);
  closeOf(raster).mockImplementation(onClose);
  controlled.push(raster);
  editor.api().store.adoptLayerBitmaps([raster]);
  return raster;
}

function expectEditable(editor: Editor) {
  let added!: ReturnType<typeof addRaster>;
  act(() => {
    added = addRaster(editor, 'fresh');
  });
  expect(added.accepted).toBe(true);
  expect(editor.live().layers.fresh?.bitmap).toBe(added.raster);
  expect(editor.ids().at(-1)).toBe('add-fresh');
  expect(closeOf(added.raster)).not.toHaveBeenCalled();
}

const markUnavailable = (editor: Editor) =>
  act(() => editor.api().dispatch({ type: 'SET_DURABLE_STATUS', payload: { status: 'unavailable', diagnostics: [] } }));

const reorder = (editor: Editor) =>
  act(() => editor.api().dispatch({ type: 'REORDER_LAYERS', payload: { layerToMoveId: 'a', afterWhichLayerId: 'b' } }));

let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  // The page scope is shared by the file: a close that threw is retried here, so that no debt reaches the next case.
  for (const raster of controlled.splice(0)) closeOf(raster).mockImplementation(() => undefined);
  cleanup();
  openPhysicalScope().retryUnsettledMemory();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an edit made from a release of the fast durable append', () => {
  it('is refused, and its canvas is never closed by the older sweep', () => {
    const editor = open();
    let nested: ReturnType<typeof addRaster> | undefined;
    const asset = unreachableAsset(() => {
      nested = addRaster(editor, 'nested');
    });
    const outer = crop(editor);

    expect(closeOf(asset)).toHaveBeenCalledOnce();
    expect(closeOf(nested!.raster)).not.toHaveBeenCalled();
    expect(nested!.accepted).toBe(false);
    expect(wasDocumentEditAccepted(outer)).toBe(true);
    expect(editor.ids()).toEqual([`${documentId}-open`, 'crop']);
    expect(editor.live().layers.nested).toBeUndefined();
    expect(editor.api().store.history).toEqual(editor.live().history);
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('COMMIT_DOCUMENT_EDIT'));
    expectEditable(editor);
  });

  it('leaves the editor editable when the release throws', () => {
    const editor = open();
    let nested: ReturnType<typeof addRaster> | undefined;
    unreachableAsset(() => {
      nested = addRaster(editor, 'nested');
      throw new Error('close failed');
    });
    const outer = crop(editor);

    expect(nested!.accepted).toBe(false);
    expect(wasDocumentEditAccepted(outer)).toBe(true);
    expect(consoleError).toHaveBeenCalled();
    expectEditable(editor);
  });

  it('leaves the editor editable when a presentation close stays unsettled', () => {
    const editor = open();
    const raster = unreachablePresentation(editor, () => {
      throw new Error('close failed');
    });
    crop(editor);
    expect(closeOf(raster)).toHaveBeenCalled();
    expectEditable(editor);
  });

  it('cannot change the document either, so the sweep that is running stays with its own', () => {
    const editor = open();
    const incoming = createMockImageBitmap(100, 80);
    const next = openPayload('doc-next', { a: { ...blankLayer('a', 0), bitmap: incoming } });
    const live: string[] = [];
    let added: { ok: boolean } | undefined;
    const raster = unreachablePresentation(editor, () => {
      editor.api().dispatch({ type: 'REPLACE_DOCUMENT', payload: next });
      live.push(editor.live().documentId);
      added = editor.api().owner.addPhoto({ label: 'next.png', payload: next });
      live.push(editor.live().documentId);
    });
    crop(editor);
    expect(closeOf(raster)).toHaveBeenCalledOnce();
    expect(live).toEqual([documentId, documentId]);
    expect(added).toMatchObject({ ok: false });
    expect(closeOf(incoming)).not.toHaveBeenCalled();
    act(() => {
      expect(editor.api().owner.addPhoto({ label: 'next.png', payload: next })).toMatchObject({ ok: true });
    });
    expect(editor.live().documentId).toBe('doc-next');
    expect(closeOf(incoming)).not.toHaveBeenCalled();
    expectEditable(editor);
  });

  it('sweeps against the latest state when a release publishes a presentation, which is not an edit', () => {
    const staged = createMockOffscreenCanvas(400, 300) as unknown as BitmapSource;
    const editor = open(staged);
    const promoted = createMockImageBitmap(400, 300);
    unreachableAsset(() =>
      editor.api().dispatch({
        type: 'PROMOTE_LAYER_PRESENTATIONS',
        payload: { promotions: [{ layerId: 'a', canvas: staged, bitmap: promoted }] },
      })
    );
    crop(editor);
    expect(editor.live().layers.a?.bitmap).toBe(promoted);
    expect(closeOf(promoted)).not.toHaveBeenCalled();
  });

  it('keeps the preview of a hook edit it refuses, and moves no history', () => {
    const editor = open();
    const preview = { layer: blankLayer('b', 1) };
    editor.api().store.previewLayers.current.b = preview as never;
    const cursors: number[] = [];
    unreachableAsset(() => {
      editor.api().layers.removeLayer('b');
      expect(editor.api().layers.setActiveLayer('b')).toBe(false);
      void editor.api().history.undo();
      cursors.push(editor.live().historyIndex);
    });
    crop(editor);
    expect(cursors).toEqual([1]);
    expect(editor.live().historyIndex).toBe(1);
    expect(editor.live().activeLayerId).toBe('a');
    expect(editor.live().layers.b).toBeDefined();
    expect(editor.api().store.previewLayers.current.b).toBe(preview);
  });
});

describe('an edit made from a release of another transition', () => {
  const triggers: Array<[string, (editor: Editor) => void, prepare?: (editor: Editor) => void]> = [
    ['the append fallback', (editor) => void crop(editor, false), markUnavailable],
    ['a reorder', reorder],
    [
      'a promotion',
      (editor) =>
        act(() =>
          editor.api().dispatch({
            type: 'PROMOTE_LAYER_PRESENTATIONS',
            payload: {
              promotions: [
                { layerId: 'a', canvas: editor.live().layers.a!.tmpCanvas!, bitmap: createMockImageBitmap(400, 300) },
              ],
            },
          })
        ),
    ],
    [
      'a finalized replay',
      (editor) =>
        act(() => {
          const { documentRevision, branchRevision, historyIndex } = editor.live();
          const attemptId = editor.api().store.beginHistoryReplayPresentation(documentId, documentRevision);
          const token = { attemptId, documentId, documentRevision, branchRevision, historyIndex };
          expect(editor.api().store.finalizeHistoryReplayPresentation(token)).toBe(true);
        }),
    ],
    [
      'a replacement under the same id',
      (editor) =>
        act(() =>
          editor.api().dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: openPayload(documentId, { a: blankLayer('a', 0), b: blankLayer('b', 1) }),
          })
        ),
    ],
    [
      'the document a replacement left',
      (editor) =>
        act(() =>
          editor.api().dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: openPayload('doc-next', { a: blankLayer('a', 0), b: blankLayer('b', 1) }),
          })
        ),
    ],
  ];

  it.each(triggers)('is refused during %s, which then leaves the editor editable', (_name, trigger, prepare) => {
    const editor = open(createMockOffscreenCanvas(400, 300) as unknown as BitmapSource);
    prepare?.(editor);
    let nested: ReturnType<typeof addRaster> | undefined;
    const raster = unreachablePresentation(editor, () => {
      nested = addRaster(editor, 'nested');
      throw new Error('close failed');
    });
    trigger(editor);
    expect(closeOf(raster)).toHaveBeenCalled();
    expect(nested!.accepted).toBe(false);
    expect(closeOf(nested!.raster)).not.toHaveBeenCalled();
    expect(editor.live().layers.nested).toBeUndefined();
    expectEditable(editor);
  });

  it.each(['sweeps', 'is in flight'] as const)(
    'is judged by the release when a background composition %s',
    async (phase) => {
      stubPixelOffscreenCanvas();
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async (source: ImageBitmapSource) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
      );
      const editor = open();
      const addBlank = (id: string, order: number) => {
        const layer = { ...blankLayer(id, order), name: `Blank ${order}` };
        const action: Commit = {
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: { ...editor.live().layers, [id]: layer } },
            historyItem: { id: `add-${id}`, actionName: NEW_LAYER_ACTION, layerId: id, layerSource: layer.source },
          },
        };
        act(() => editor.api().dispatch(action));
        return wasDocumentEditAccepted(action);
      };
      const settled = () => act(() => vi.waitFor(() => expect(openPhysicalScope().heavyHeld()).toBe(false)));

      expect(addBlank('c', 2)).toBe(true);
      expect(openPhysicalScope().heavyHeld()).toBe(true);
      if (phase === 'is in flight') {
        // Heavy work of its own refuses no edit: only a release does.
        expect(addBlank('d', 3)).toBe(true);
        await settled();
        expect(editor.ids().slice(-2)).toEqual(['add-c', 'add-d']);
        return;
      }
      let nested: ReturnType<typeof addRaster> | undefined;
      const raster = unreachablePresentation(editor, () => {
        nested = addRaster(editor, 'nested');
      });
      expect(closeOf(raster)).not.toHaveBeenCalled();
      await settled();
      expect(editor.live().durablePresentation).toMatchObject({ status: 'durable' });
      expect(closeOf(raster)).toHaveBeenCalledOnce();
      expect(nested!.accepted).toBe(false);
      expect(editor.ids().at(-1)).toBe('add-c');
      expectEditable(editor);
    }
  );

  it('is refused while the live document takes the releases of a closed photo', async () => {
    const editor = open();
    let nested: ReturnType<typeof addRaster> | undefined;
    const raster = unreachablePresentation(editor, () => {
      nested = addRaster(editor, 'nested');
    });
    const { owner } = editor.api();
    const first = owner.workspace.getSnapshot().activeId!;
    act(() => {
      const payload = openPayload('doc-next', { a: blankLayer('a', 0), b: blankLayer('b', 1) });
      expect(owner.addPhoto({ label: 'next.png', payload })).toMatchObject({ ok: true });
    });
    await act(async () => {
      const closed = await editor.api().owner.closePhoto(first, async () => 'discard');
      expect(closed).toMatchObject({ ok: true, closedId: first });
    });
    expect(closeOf(raster)).toHaveBeenCalledOnce();
    expect(nested!.accepted).toBe(false);
    expect(editor.live().documentId).toBe('doc-next');
    expectEditable(editor);
  });

  // The conversion of these two reconciles assets before it publishes, and then installs a state projected from before it.
  it.each([
    ['a reorder', reorder],
    [
      'a replay',
      (editor: Editor) =>
        act(() => {
          const { history, historyIndex, branchRevision, layers } = editor.live();
          editor.api().dispatch({
            type: 'APPLY_HISTORY_REPLAY',
            payload: { updates: { layers }, timeline: { entries: history, cursor: historyIndex, branchRevision } },
          });
        }),
    ],
  ] as const)('is not accepted and then overwritten during the conversion of %s', (_name, trigger) => {
    const editor = open();
    markUnavailable(editor);
    let nested: ReturnType<typeof addRaster> | undefined;
    const asset = unreachableAsset(() => {
      nested = addRaster(editor, 'nested');
    });
    trigger(editor);
    expect(closeOf(asset)).toHaveBeenCalledOnce();
    expect(nested!.accepted).toBe(false);
    expect(editor.live().layers.nested).toBeUndefined();
    expectEditable(editor);
  });
});

it('admits an ordinary property edit while nothing is being released', () => {
  const editor = open();
  act(() => editor.api().layers.updateLayer('b', { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION));
  expect(editor.live().layers.b?.opacity).toBe(0.5);
  expect(consoleWarn).not.toHaveBeenCalled();
});
