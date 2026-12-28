import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { ownedBitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import * as compositor from '../durable-compositor.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { OpenReservation } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '../useFile.tsx';

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));

vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 4, height: 3 };
const frame = { x: 0, y: 0, ...size };
let serial = 0;

function blank(id: string, color: string, order: number): Layer {
  return {
    ...createMockLayer({ id, order, pos: frame }),
    source: { kind: 'blank', pos: frame, color, opacity: 1, isBedrock: false },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function bitmapFor(canvas: ImageBitmapSource) {
  const raster = readPixelSource(canvas);
  if (!raster) throw new Error('test bitmap source has no readable pixels');
  return ownedBitmapFrom({ ...raster, colorSpace: 'srgb' } as ImageData);
}

// The compositor/materializer are real. Hold the conversion port after it has
// received a synthetic canvas; resolving it produces an owned RGBA carrier.
function holdBitmap() {
  const entered = deferred<void>();
  const finish = deferred<void>();
  const results: ImageBitmap[] = [];
  const closes: ReturnType<typeof vi.spyOn>[] = [];
  const convert = vi.fn(async (canvas: ImageBitmapSource) => {
    entered.resolve();
    await finish.promise;
    const bitmap = bitmapFor(canvas);
    results.push(bitmap);
    closes.push(vi.spyOn(bitmap, 'close'));
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', convert);
  return {
    waitForStart: (producer: Promise<unknown>) =>
      Promise.race([
        entered.promise,
        producer.then(() => {
          throw new Error('composition settled before the controlled bitmap conversion');
        }),
      ]),
    finish: () => finish.resolve(),
    results,
    closes,
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <FileProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        {children}
      </StoreProvider>
    </FileProvider>
  );
}

function mountEditor(twoLayers = false) {
  const mounted = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, files: useFile() };
    },
    { wrapper: Wrapper }
  );
  const live = () => mounted.result.current.store.getCurrentState();
  const a = blank('a', '#ff0000', 0);
  const layers: LayersRecord = { a };
  if (twoLayers) layers.b = blank('b', '#00ff00', 1);

  function replace(nextLayers: LayersRecord) {
    const documentId = 'durable-foreground-' + ++serial;
    const baseline: HistoryItem = {
      id: documentId + '-baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: Object.keys(nextLayers)[0]!,
      documentSource: { layers: nextLayers, size, frame },
    };
    act(() =>
      mounted.result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          history: [baseline],
          historyIndex: 0,
          updates: {
            layers: nextLayers,
            activeLayerId: baseline.layerId,
            hasImage: true,
            hasUnsavedChanges: false,
            fileName: 'accepted.png',
            documentFrame: frame,
            totalSize: size,
          },
        },
      })
    );
  }

  function stageNavigation() {
    const state = live();
    act(() =>
      mounted.result.current.dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { layers: state.layers },
          timeline: { entries: state.history, cursor: state.historyIndex, branchRevision: state.branchRevision },
          preserveHasUnsavedChanges: true,
        },
      })
    );
    expect(live().durableStatus, JSON.stringify(live().durableDiagnostics)).toBe('current');
    expect(live().renderSelector.source).toBe('pending');
  }

  function append() {
    const order = Object.keys(live().layers).length;
    const layer = { ...blank('c', '#0000ff', order), name: 'Blank ' + order };
    act(() =>
      mounted.result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          historyItem: { id: 'create-c', actionName: NEW_LAYER_ACTION, layerId: layer.id, layerSource: layer.source },
          updates: { layers: { ...live().layers, c: layer }, activeLayerId: 'c' },
        },
      })
    );
  }

  function reorder() {
    act(() =>
      mounted.result.current.dispatch({
        type: 'REORDER_LAYERS',
        payload: { layerToMoveId: 'a', afterWhichLayerId: 'b' },
      })
    );
  }

  replace(layers);
  return { ...mounted, live, replace, stageNavigation, append, reorder };
}

type Editor = ReturnType<typeof mountEditor>;

function reserveOpen(editor: Editor): OpenReservation | null {
  let reservation: OpenReservation | null = null;
  act(() => {
    reservation = editor.result.current.files.reserveOpen();
  });
  return reservation;
}

function startOpen(editor: Editor) {
  const input = deferred<ImageUploadResponse>();
  const load = vi.mocked(loadDocumentFile);
  load.mockReturnValueOnce(input.promise);
  const calls = load.mock.calls.length;
  let opening!: ReturnType<Editor['result']['current']['files']['decodeForOpen']>;
  act(() => {
    opening = editor.result.current.files.decodeForOpen(new File(['A'], 'held-open.png'), () => true);
  });
  return {
    get starts() {
      return load.mock.calls.length - calls;
    },
    async release() {
      const image = document.createElement('img');
      await act(async () => {
        input.resolve({ fileName: 'held-open.png', image } as ImageUploadResponse);
        (await opening)?.release('refused');
      });
      // If the admission refused before decode the prepared mock was never consumed.
      if (load.mock.calls.length === calls) load.mockReset();
    },
  };
}

function navigate(editor: Editor, attemptId?: number) {
  return editor.result.current.store.publishDurableNavigationPresentation(attemptId);
}

function logicalState(state: StoreData) {
  return {
    documentId: state.documentId,
    documentRevision: state.documentRevision,
    branchRevision: state.branchRevision,
    history: state.history,
    cursor: state.historyIndex,
    activeLayerId: state.activeLayerId,
    activeSelectionId: state.activeSelectionId,
    selections: state.selections,
    dirty: state.hasUnsavedChanges,
    fileName: state.fileName,
  };
}

function pixel(source: unknown): number[] {
  return Array.from(readPixelSource(source)?.data.slice(0, 4) ?? []);
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: ImageBitmapSource) => bitmapFor(source))
  );
});

afterEach(() => {
  cleanup();
  vi.mocked(loadDocumentFile).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// PEWORK-1750: expected failures describe the lower-boundary defects. Promote
// them when PEWORK-1672 supplies the exact capability and heavy-operation guard.
describe('durable Store presentation and foreground ownership (PEWORK-1750)', () => {
  it('publishes the accepted projection at idle with and without a replay attempt', async () => {
    const editor = mountEditor();
    const compose = vi.spyOn(compositor, 'composeDurableDocument');
    for (const withAttempt of [false, true]) {
      editor.stageNavigation();
      const before = editor.live();
      const api = editor.result.current.store;
      const attempt = withAttempt
        ? api.beginHistoryReplayPresentation(before.documentId, before.documentRevision)
        : undefined;
      try {
        await act(async () => {
          expect((await navigate(editor, attempt)).status).toBe('durable');
        });
        expect(editor.live().renderSelector.source).toBe('durable');
        expect(pixel(editor.live().layers.a?.tmpCanvas)).toEqual([255, 0, 0, 255]);
        expect(logicalState(editor.live())).toEqual(logicalState(before));
      } finally {
        if (attempt !== undefined) api.cancelHistoryReplayPresentation(attempt);
      }
    }
    expect(compose).toHaveBeenCalledTimes(2);
  });

  it.fails.each(['reserved', 'decoding'] as const)(
    'refuses a directly invoked replay-attempt mutation while Open is %s',
    async (phase) => {
      const editor = mountEditor();
      const before = editor.live();
      const api = editor.result.current.store;
      const reservation = phase === 'reserved' ? reserveOpen(editor) : null;
      const opening = phase === 'decoding' ? startOpen(editor) : null;
      let attempt: number | undefined;
      let pending: boolean;
      let ownerHeld: boolean;
      try {
        ownerHeld = phase === 'reserved' ? Boolean(reservation?.isLive()) : opening?.starts === 1;
        attempt = api.beginHistoryReplayPresentation(before.documentId, before.documentRevision);
        pending = api.hasPendingHistoryReplayPresentation(before.documentId, before.documentRevision);
      } finally {
        if (attempt !== undefined) api.cancelHistoryReplayPresentation(attempt);
        act(() => reservation?.release());
        await opening?.release();
      }
      expect({ ownerHeld, pending }, 'reservation/decoder held, with no B replay-attempt mutation').toEqual({
        ownerHeld: true,
        pending: false,
      });
    }
  );

  it.fails.each([
    ['reserved', false],
    ['decoding', false],
    ['decoding', true],
  ] as const)('refuses direct navigation while Open is %s (direct attempt %s)', async (phase, withAttempt) => {
    const editor = mountEditor();
    editor.stageNavigation();
    const before = editor.live();
    const api = editor.result.current.store;
    const registry = getAssetRegistry();
    const generation = registry.getDocumentGeneration(before.documentId);
    const compose = vi.spyOn(compositor, 'composeDurableDocument');
    const reservation = phase === 'reserved' ? reserveOpen(editor) : null;
    const opening = phase === 'decoding' ? startOpen(editor) : null;
    let attempt: number | undefined;
    let status: string | undefined;
    let after: StoreData;
    let firstOwnerHeld: boolean;
    try {
      // If B supplies an attempt, it acquired that number directly after A
      // already held Open. A numeric attempt cannot delegate A's ownership.
      if (withAttempt) attempt = api.beginHistoryReplayPresentation(before.documentId, before.documentRevision);
      await act(async () => {
        status = (await navigate(editor, attempt)).status;
      });
      after = editor.live();
      firstOwnerHeld =
        phase === 'reserved'
          ? Boolean(reservation?.isLive())
          : [...openPhysicalScope().decoding.values()].includes('held-open.png');
    } finally {
      if (attempt !== undefined) api.cancelHistoryReplayPresentation(attempt);
      act(() => reservation?.release());
      await opening?.release();
    }

    expect({
      firstOwnerHeld,
      compositionStarts: compose.mock.calls.length,
      conversionStarts: vi.mocked(createImageBitmap).mock.calls.length,
      runtimeRecordUnchanged: after.layers === before.layers,
      projectionUnchanged:
        after.renderSelector === before.renderSelector &&
        after.durableRenderProjection === before.durableRenderProjection,
      registryUnchanged: registry.getDocumentGeneration(before.documentId) === generation,
      logicUnchanged: logicalState(after),
      refused: status !== 'durable',
    }).toEqual({
      firstOwnerHeld: true,
      compositionStarts: 0,
      conversionStarts: 0,
      runtimeRecordUnchanged: true,
      projectionUnchanged: true,
      registryUnchanged: true,
      logicUnchanged: logicalState(before),
      refused: true,
    });
  });

  it('refuses an ordinary Store write during the same mounted decode and accepts it after release', async () => {
    const editor = mountEditor();
    const open = startOpen(editor);
    const rename = () => act(() => editor.result.current.dispatch({ type: 'SET_FILE_NAME', payload: 'later.png' }));
    try {
      expect(open.starts).toBe(1);
      expect([...openPhysicalScope().decoding.values()]).toContain('held-open.png');
      rename();
      expect(editor.live().fileName).toBe('accepted.png');
    } finally {
      await open.release();
    }
    rename();
    expect(editor.live().fileName).toBe('later.png');
  });

  it.fails.each(['append', 'reorder'] as const)(
    'refuses an independent Open before decode while background %s composition owns a pending bitmap',
    async (kind) => {
      const port = holdBitmap();
      const editor = mountEditor(kind === 'reorder');
      const compose = vi.spyOn(compositor, 'composeDurableDocument');
      editor[kind]();
      let open: ReturnType<typeof startOpen> | undefined;
      let overlap: { starts: number; nativePending: boolean } | undefined;
      let accepted: ReturnType<typeof logicalState> | undefined;
      try {
        const composition = compose.mock.results[0]?.value;
        if (!composition) throw new Error('the accepted edit did not start background composition');
        await port.waitForStart(composition);
        accepted = logicalState(editor.live());
        open = startOpen(editor);
        overlap = { starts: open.starts, nativePending: port.results.length === 0 };
      } finally {
        try {
          await act(async () => {
            port.finish();
            await Promise.all(compose.mock.results.map(({ value }) => value));
          });
        } finally {
          await open?.release();
        }
      }
      const after = editor.live();
      const fresh = startOpen(editor);
      let freshStarts: number;
      try {
        freshStarts = fresh.starts;
      } finally {
        await fresh.release();
      }
      expect({
        ...overlap,
        freshStarts,
        acceptedEditPreserved: logicalState(after),
        acceptedHistoryLength: after.history.length,
        publication: after.renderSelector.source,
        diagnostic: after.durablePresentation.detail ?? after.durablePresentation.reason,
      }).toEqual({
        starts: 0,
        nativePending: true,
        freshStarts: 1,
        acceptedEditPreserved: accepted,
        acceptedHistoryLength: 2,
        publication: 'durable',
        diagnostic: null,
      });
    }
  );

  it.each(['cancel', 'replace'] as const)(
    'closes the late composite after %s and preserves accepted state',
    async (invalidation) => {
      const port = holdBitmap();
      const editor = mountEditor();
      editor.stageNavigation();
      const before = editor.live();
      const api = editor.result.current.store;
      const attempt = api.beginHistoryReplayPresentation(before.documentId, before.documentRevision);
      const publication = navigate(editor, attempt);
      let accepted: StoreData;
      try {
        await port.waitForStart(publication);
        if (invalidation === 'cancel') api.cancelHistoryReplayPresentation(attempt);
        else editor.replace({ b: blank('b', '#0000ff', 0) });
        accepted = editor.live();
      } finally {
        await act(async () => {
          port.finish();
          expect((await publication).status).toBe('stale');
          api.cancelHistoryReplayPresentation(attempt);
        });
      }
      expect(editor.live().layers).toBe(accepted.layers);
      expect(editor.live().durableRenderProjection).toBeNull();
      expect(editor.live().renderSelector).toBe(accepted.renderSelector);
      expect(logicalState(editor.live())).toEqual(logicalState(accepted));
      expect(port.closes.at(-1)).toHaveBeenCalledOnce();
      editor.stageNavigation();
      await act(async () => {
        expect((await navigate(editor)).status).toBe('durable');
      });
      const layer = invalidation === 'cancel' ? 'a' : 'b';
      const color = invalidation === 'cancel' ? [255, 0, 0, 255] : [0, 0, 255, 255];
      expect(pixel(editor.live().layers[layer]?.tmpCanvas)).toEqual(color);
    }
  );

  it('does not start optional composition from a legacy-gated frame prefix', async () => {
    const editor = mountEditor();
    const compose = vi.spyOn(compositor, 'composeDurableDocument');
    const before = editor.live();
    const next = { ...frame, width: frame.width + 1 };
    act(() =>
      editor.result.current.dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          timeline: {
            entries: [
              ...before.history,
              {
                id: 'frame',
                actionName: SET_DOCUMENT_FRAME_ACTION,
                layerId: 'document',
                args: { previousFrame: frame, nextFrame: next },
              },
            ],
            cursor: 1,
            branchRevision: before.branchRevision + 1,
          },
          updates: { documentFrame: next },
        },
      })
    );
    expect(editor.live().durableStatus).toBe('current');
    editor.append();
    expect(compose).not.toHaveBeenCalled();
    expect(editor.live().history).toHaveLength(3);
  });
});
