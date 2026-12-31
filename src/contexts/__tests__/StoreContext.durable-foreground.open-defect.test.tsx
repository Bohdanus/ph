import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  ownedBitmapFrom,
  pixelCanvases,
  readPixelSource,
  stubPixelOffscreenCanvas,
  type PixelCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { getWorkspaceLedger, reserveFileOpen } from '../open-admission-gate.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import * as compositor from '../durable-compositor.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { discardUnpublished, type OpenReservation } from '../open-decode-lane.ts';
import { openPhysicalScope, pageView } from '../open-physical-scope.ts';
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

  it.each(['reserved', 'decoding'] as const)(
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

  it.each([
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
          : openPhysicalScope().observe().decoding.includes('held-open.png');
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

  it('a navigation whose heavy hold is refused says stale and still resolves its pending selector to the legacy one', async () => {
    const editor = mountEditor();
    editor.stageNavigation();
    const compose = vi.spyOn(compositor, 'composeDurableDocument');
    // Another heavy operation holds the page, with no file reserved: navigation is admitted and reaches its own heavy hold, which is
    // refused. (With a reservation it would be refused earlier, at the foreground gate, and never reach it.)
    const other = pageView().holdHeavy('another heavy operation');
    expect(other).not.toBeNull();
    let refused: string | undefined;
    try {
      await act(async () => {
        refused = (await navigate(editor)).status;
      });
    } finally {
      other?.();
    }
    const during = editor.live();
    expect({
      refused,
      compositionStarts: compose.mock.calls.length,
      // The pending selector is what holds Merge Layers and the lasso off; only a record resolves it.
      selector: during.renderSelector.source,
      record: during.durablePresentation.status,
    }).toEqual({ refused: 'stale', compositionStarts: 0, selector: 'legacy', record: 'legacy-fallback' });
  });

  it('an accepted append whose heavy hold is refused publishes no fallback record over its own presentation', async () => {
    const editor = mountEditor();
    const scope = openPhysicalScope();
    // Physical debt the page has not settled makes every heavy hold refuse, while an edit is still admitted.
    let mayDetach = false;
    discardUnpublished(
      {
        fileName: 'left-behind.png',
        image: {
          removeAttribute: () => {
            if (!mayDetach) throw new Error('injected detach refusal');
          },
        },
      } as unknown as ImageUploadResponse,
      scope
    );
    expect(scope.hasUnsettledMemory()).toBe(true);
    const compose = vi.spyOn(compositor, 'composeDurableDocument');
    try {
      editor.append();
      await act(async () => {
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      const after = editor.live();
      expect(Object.keys(after.layers)).toContain('c');
      expect(compose).not.toHaveBeenCalled();
      // A fallback would replace what the accepted edit itself published with an older, legacy record.
      expect(after.durablePresentation.status).not.toBe('legacy-fallback');
    } finally {
      mayDetach = true;
      expect(scope.retryUnsettledMemory()).toBe(false);
    }
  });

  it('refuses an ordinary Store write during the same mounted decode and accepts it after release', async () => {
    const editor = mountEditor();
    const open = startOpen(editor);
    const rename = () => act(() => editor.result.current.dispatch({ type: 'SET_FILE_NAME', payload: 'later.png' }));
    try {
      expect(open.starts).toBe(1);
      expect(openPhysicalScope().observe().decoding).toContain('held-open.png');
      rename();
      expect(editor.live().fileName).toBe('accepted.png');
    } finally {
      await open.release();
    }
    rename();
    expect(editor.live().fileName).toBe('later.png');
  });

  it.each(['append', 'reorder'] as const)(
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
        // The composition starts once the release of the accepted edit has ended, not on the stack of the dispatch (PEWORK-1672).
        await vi.waitFor(() => expect(compose.mock.results.length).toBeGreaterThan(0));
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
            await Promise.allSettled(compose.mock.results.map(({ value }) => value));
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

function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13);
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  out[24] = 8;
  out[25] = 6;
  let crc = 0xffffffff;
  for (let i = 12; i < 29; i += 1) {
    crc ^= out[i];
    for (let b = 0; b < 8; b += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(29, (crc ^ 0xffffffff) >>> 0);
  return out;
}

function pngHeaderFile(width: number, height: number) {
  return new File([pngHeader(width, height)], 'budget-probe.png', { type: 'image/png' });
}
describe('PEWORK-1924: failed composition retirement', () => {
  it.each(['before-reset', 'after-reset', 'no-fault'] as const)(
    'only admits a fresh Open once failed composition scratch is retired (%s)',
    async (fault) => {
      const editor = mountEditor();
      editor.stageNavigation();
      const before = logicalState(editor.live());
      const initialCanvasCount = pixelCanvases.length;
      const ledger = new WorkspaceMemoryLedger(1024);
      setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
      expect(getWorkspaceLedger()).toBe(ledger);
      let atPort: ReturnType<WorkspaceMemoryLedger['snapshot']> | undefined;
      const primary = new Error('injected final composition conversion refusal');
      const cleanupError = new Error('injected composition scratch reset fault');
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});
      const resetAttempts: string[] = [];
      let scratch: PixelCanvas | undefined;
      let restore: (() => void) | undefined;
      const convert = vi.fn(async (source: ImageBitmapSource) => {
        // composeDurableDocument constructs its frame scratch before materializing
        // any layer; only fault the conversion of that exact private canvas.
        if (source !== (pixelCanvases[initialCanvasCount] as unknown as ImageBitmapSource)) return bitmapFor(source);
        atPort = ledger.snapshot();
        scratch = pixelCanvases[initialCanvasCount];
        const target = scratch;
        const values = { width: target.width, height: target.height };
        for (const key of ['width', 'height'] as const) {
          Object.defineProperty(target, key, {
            configurable: true,
            get: () => values[key],
            set: (value: number) => {
              resetAttempts.push(key);
              if (fault === 'before-reset') throw cleanupError;
              values[key] = value;
              if (fault === 'after-reset') throw cleanupError;
            },
          });
        }
        restore = () => {
          for (const key of ['width', 'height'] as const) {
            Object.defineProperty(target, key, { configurable: true, writable: true, value: values[key] });
          }
        };
        throw primary;
      });
      vi.stubGlobal('createImageBitmap', convert);
      let outcome: Awaited<ReturnType<typeof navigate>> | undefined;
      let opening: ReturnType<typeof startOpen> | undefined;
      let observation: unknown;
      try {
        await act(async () => {
          outcome = await navigate(editor);
        });
        expect(scratch, 'actual final composition reached the native conversion port').toBeDefined();
        expect(resetAttempts).toEqual(['width', 'height']);
        expect(outcome).toMatchObject({ status: 'legacy-fallback', reason: 'materialization-refused' });
        expect(editor.live().durablePresentation.detail).toBe(primary.message);
        expect(logicalState(editor.live())).toEqual(before);
        const scope = openPhysicalScope();
        const registry = getAssetRegistry().censusHoldings();
        const presentation = editor.result.current.store.censusPresentationHoldings();
        const scopeDebt = scope.memoryUnconfirmed();
        if (scopeDebt) {
          const allocations = pixelCanvases.length;
          const nativeStarts = convert.mock.calls.length;
          editor.stageNavigation();
          await act(async () => {
            expect((await navigate(editor)).status).not.toBe('durable');
          });
          expect(pixelCanvases).toHaveLength(allocations);
          expect(convert.mock.calls).toHaveLength(nativeStarts);
        }
        opening = startOpen(editor);
        ledger.assertConsistent();
        const afterFailure = ledger.snapshot();
        // Exercise the real lower file-header reservation boundary. This is NOT a
        // full Open route and does not prove a native decode of the synthetic header.
        const probe = await reserveFileOpen(pngHeaderFile(256, 1), ledger);
        if (probe.ok) probe.pending.fail();
        ledger.assertConsistent();
        observation = {
          atPortAvailable: atPort?.availableBytes,
          afterFailureAvailable: afterFailure.availableBytes,
          afterFailureLive: afterFailure.liveBytes,
          afterFailurePending: afterFailure.unmaterializedBytes + afterFailure.headroomBytes,
          fullBudgetGrant: probe.ok,
          dimensions: [scratch!.width, scratch!.height],
          stillHasOriginalPixels: pixel(scratch).join(',') === '255,0,0,255',
          cleanupReported: report.mock.calls.some(([message]) =>
            String(message).includes('Durable composition: cleanup failed after the composition failed')
          ),
          scopeDebt,
          openStarts: opening.starts,
          registryHasScratch: [...registry.assets, ...registry.cache].some(
            ({ bitmap }) => (bitmap as unknown) === scratch
          ),
          presentationHasScratch: presentation.some(({ bitmap }) => (bitmap as unknown) === scratch),
        };
      } finally {
        await opening?.release();
        restore?.();
        expect(openPhysicalScope().memoryUnconfirmed()).toBe(false);
        expect(ledger.snapshot().availableBytes).toBe(1024);
        setExportMemoryPolicy(null);
      }
      const fresh = startOpen(editor);
      try {
        expect(fresh.starts).toBe(1);
      } finally {
        await fresh.release();
      }
      if (fault === 'before-reset')
        expect(observation).toMatchObject({ fullBudgetGrant: false, afterFailureAvailable: 976, afterFailureLive: 48 });
      expect(observation).toMatchObject({
        atPortAvailable: 928,
        dimensions: fault === 'before-reset' ? [4, 3] : [0, 0],
        cleanupReported: fault !== 'no-fault',
        scopeDebt: fault === 'before-reset',
        openStarts: fault === 'before-reset' ? 0 : 1,
      });
    }
  );
});

describe('PEWORK-1924: already-converted bitmap when composition refuses', () => {
  it.each(['close-refused', 'close-confirmed'] as const)(
    'tracks a converted private bitmap through cleanup after reset throws (%s)',
    async (fault) => {
      const editor = mountEditor();
      editor.stageNavigation();
      const before = logicalState(editor.live());
      const initialCanvasCount = pixelCanvases.length;
      const ledger = new WorkspaceMemoryLedger(1024);
      setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
      expect(getWorkspaceLedger()).toBe(ledger);
      let atPort: ReturnType<WorkspaceMemoryLedger['snapshot']> | undefined;
      const resetError = new Error('injected reset diagnostic after dimension changes');
      const closeError = new Error('injected bitmap close refusal');
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});
      let scratch: PixelCanvas | undefined;
      let output: ImageBitmap | undefined;
      let realClose: (() => void) | undefined;
      let closeAttempts = 0;
      let restore: (() => void) | undefined;
      const convert = vi.fn(async (source: ImageBitmapSource) => {
        if (source !== (pixelCanvases[initialCanvasCount] as unknown as ImageBitmapSource)) return bitmapFor(source);
        atPort = ledger.snapshot();
        scratch = pixelCanvases[initialCanvasCount];
        const target = scratch;
        const values = { width: target.width, height: target.height };
        for (const key of ['width', 'height'] as const) {
          Object.defineProperty(target, key, {
            configurable: true,
            get: () => values[key],
            set: (value: number) => {
              values[key] = value;
              throw resetError;
            },
          });
        }
        restore = () => {
          for (const key of ['width', 'height'] as const) {
            Object.defineProperty(target, key, { configurable: true, writable: true, value: values[key] });
          }
        };
        output = bitmapFor(source);
        realClose = output.close.bind(output);
        vi.spyOn(output, 'close').mockImplementation(() => {
          closeAttempts++;
          if (fault === 'close-refused') throw closeError;
          realClose!();
        });
        return output;
      });
      vi.stubGlobal('createImageBitmap', convert);
      let opening: ReturnType<typeof startOpen> | undefined;
      let observation: unknown;
      try {
        await act(async () => {
          expect((await navigate(editor)).status).toBe('legacy-fallback');
        });
        expect(output).toBeDefined();
        expect(scratch).toBeDefined();
        expect(closeAttempts).toBe(1);
        expect(editor.live().durablePresentation.detail).toBe('Multiple resource disposals failed');
        expect(logicalState(editor.live())).toEqual(before);
        const scope = openPhysicalScope();
        const registry = getAssetRegistry().censusHoldings();
        const presentation = editor.result.current.store.censusPresentationHoldings();
        const scopeDebt = scope.memoryUnconfirmed();
        if (scopeDebt) {
          const allocations = pixelCanvases.length;
          const nativeStarts = convert.mock.calls.length;
          editor.stageNavigation();
          await act(async () => {
            expect((await navigate(editor)).status).not.toBe('durable');
          });
          expect(pixelCanvases).toHaveLength(allocations);
          expect(convert.mock.calls).toHaveLength(nativeStarts);
        }
        opening = startOpen(editor);
        ledger.assertConsistent();
        const afterFailure = ledger.snapshot();
        // Exercise the real lower file-header reservation boundary. This is NOT a
        // full Open route and does not prove a native decode of the synthetic header.
        const probe = await reserveFileOpen(pngHeaderFile(256, 1), ledger);
        if (probe.ok) probe.pending.fail();
        ledger.assertConsistent();
        observation = {
          atPortAvailable: atPort?.availableBytes,
          afterFailureAvailable: afterFailure.availableBytes,
          afterFailureLive: afterFailure.liveBytes,
          afterFailurePending: afterFailure.unmaterializedBytes + afterFailure.headroomBytes,
          fullBudgetGrant: probe.ok,
          scratchDimensions: [scratch!.width, scratch!.height],
          outputPixel: pixel(output),
          closeAttempts,
          scopeDebt,
          openStarts: opening.starts,
          registryHasBitmap: [...registry.assets, ...registry.cache].some(({ bitmap }) => bitmap === output),
          presentationHasBitmap: presentation.some(({ bitmap }) => bitmap === output),
          cleanupReported: report.mock.calls.some(([message]) =>
            String(message).includes('Durable composition: cleanup failed after the composition failed')
          ),
        };
      } finally {
        await opening?.release();
        restore?.();
        if (fault === 'close-refused' && output && realClose) vi.mocked(output.close).mockImplementation(realClose);
        expect(openPhysicalScope().memoryUnconfirmed()).toBe(false);
        expect(ledger.snapshot().availableBytes).toBe(1024);
        setExportMemoryPolicy(null);
      }
      const fresh = startOpen(editor);
      try {
        expect(fresh.starts).toBe(1);
      } finally {
        await fresh.release();
      }
      if (fault === 'close-refused')
        expect(observation).toMatchObject({ fullBudgetGrant: false, afterFailureAvailable: 976, afterFailureLive: 48 });
      expect(observation).toMatchObject({
        atPortAvailable: 928,
        scratchDimensions: [0, 0],
        outputPixel: fault === 'close-refused' ? [255, 0, 0, 255] : [0, 0, 0, 0],
        closeAttempts: fault === 'close-refused' ? expect.any(Number) : 1,
        scopeDebt: fault === 'close-refused',
        openStarts: fault === 'close-refused' ? 0 : 1,
        cleanupReported: fault === 'close-refused',
      });
    }
  );
});

describe('PEDEC-50: idle composition must honor qualified ledger capacity', () => {
  it.each([0, 48, 92, 1024])('checks capacity before allocation (available %s)', async (available) => {
    const editor = mountEditor();
    editor.stageNavigation();
    const before = logicalState(editor.live());
    const initialCanvasCount = pixelCanvases.length;
    const ledger = new WorkspaceMemoryLedger(1024);
    // Legitimately acquired byte capacity, not a held foreground/heavy owner.
    const backing =
      available < 1024
        ? ownedBitmapFrom({
            width: (1024 - available) / 4,
            height: 1,
            data: new Uint8ClampedArray(1024 - available).fill(127),
            colorSpace: 'srgb',
          } as ImageData)
        : undefined;
    const retained = backing ? ledger.adopt(backing, 1024 - available) : undefined;
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    const native = vi.mocked(createImageBitmap);
    const calls = native.mock.calls.length;
    const atPort: ReturnType<WorkspaceMemoryLedger['snapshot']>[] = [];
    native.mockImplementation(async (source) => {
      atPort.push(ledger.snapshot());
      return bitmapFor(source);
    });
    let outcome: Awaited<ReturnType<typeof navigate>> | undefined;
    let observed: unknown;
    try {
      expect(getWorkspaceLedger()).toBe(ledger);
      expect(ledger.snapshot().availableBytes).toBe(available);
      await act(async () => {
        outcome = await navigate(editor);
      });
      ledger.assertConsistent();
      expect(logicalState(editor.live())).toEqual(before);
      observed = {
        allocations: pixelCanvases.length - initialCanvasCount,
        nativeStarts: native.mock.calls.length - calls,
        availableAtNative: atPort.map((s) => s.availableBytes),
        liveAtNative: atPort.map((s) => s.liveBytes),
        pendingAtNative: atPort.map((s) => s.unmaterializedBytes + s.headroomBytes),
        outcome: outcome?.status,
        availableAfter: ledger.snapshot().availableBytes,
      };
    } finally {
      backing?.close();
      retained?.release();
      setExportMemoryPolicy(null);
    }
    if (available < 96) {
      expect(observed).toMatchObject({ allocations: 0, nativeStarts: 0, availableAfter: available });
      expect(outcome?.status).not.toBe('durable');
    } else {
      expect(outcome?.status).toBe('durable');
      expect(pixel(editor.live().layers.a?.tmpCanvas)).toEqual([255, 0, 0, 255]);
    }
  });
});

describe('PEDEC-50: accepted append may not start optional composition over budget', () => {
  it.each([0, 1024])('preserves accepted append at qualified headroom %s', async (available) => {
    const editor = mountEditor();
    const before = editor.live();
    const initialCanvasCount = pixelCanvases.length;
    const ledger = new WorkspaceMemoryLedger(1024);
    const backing =
      available === 0
        ? ownedBitmapFrom({
            width: 256,
            height: 1,
            data: new Uint8ClampedArray(1024).fill(127),
            colorSpace: 'srgb',
          } as ImageData)
        : undefined;
    const retained = backing ? ledger.adopt(backing, 1024) : undefined;
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    const native = vi.mocked(createImageBitmap);
    const calls = native.mock.calls.length;
    const atPort: ReturnType<WorkspaceMemoryLedger['snapshot']>[] = [];
    native.mockImplementation(async (source) => {
      atPort.push(ledger.snapshot());
      return bitmapFor(source);
    });
    const compose = vi.spyOn(compositor, 'composeDurableDocument');
    let observed: unknown;
    try {
      expect(getWorkspaceLedger()).toBe(ledger);
      expect(ledger.snapshot().availableBytes).toBe(available);
      editor.append();
      // With room the composition starts once the release of the accepted edit has ended (PEWORK-1672); wait for it, then for it to settle.
      if (available > 0) await vi.waitFor(() => expect(compose).toHaveBeenCalled());
      await act(async () => {
        await Promise.allSettled(compose.mock.results.map(({ value }) => value));
      });
      ledger.assertConsistent();
      expect(editor.live().history).toHaveLength(before.history.length + 1);
      expect(editor.live().layers.c).toBeDefined();
      observed = {
        allocations: pixelCanvases.length - initialCanvasCount,
        nativeStarts: native.mock.calls.length - calls,
        availableAtNative: atPort.map((s) => s.availableBytes),
        liveAtNative: atPort.map((s) => s.liveBytes),
        pendingAtNative: atPort.map((s) => s.unmaterializedBytes + s.headroomBytes),
        selector: editor.live().renderSelector.source,
        availableAfter: ledger.snapshot().availableBytes,
      };
    } finally {
      backing?.close();
      retained?.release();
      setExportMemoryPolicy(null);
    }
    if (available === 0) {
      expect(observed).toMatchObject({ allocations: 0, nativeStarts: 0, selector: 'legacy' });
    } else {
      expect(editor.live().renderSelector.source).toBe('durable');
      expect(pixel(editor.live().layers.c?.tmpCanvas)).toEqual([0, 0, 255, 255]);
    }
  });
});

it('refuses the whole History presentation when physical debt starts during native conversion', async () => {
  const editor = mountEditor();
  editor.stageNavigation();
  const before = editor.live();
  const port = holdBitmap();
  const navigation = navigate(editor);
  const scope = openPhysicalScope();
  let mayDetach = false;
  try {
    await port.waitForStart(navigation);
    discardUnpublished(
      {
        fileName: 'refused-pending-raster.png',
        image: {
          removeAttribute: () => {
            if (!mayDetach) throw new Error('injected detach refusal');
          },
        },
      } as unknown as ImageUploadResponse,
      scope
    );
    expect(scope.hasUnsettledMemory()).toBe(true);
    await act(async () => {
      port.finish();
      expect((await navigation).status).toBe('stale');
    });
    expect(editor.live().layers).toBe(before.layers);
    expect(editor.live().durableRenderProjection).toBeNull();
    expect(logicalState(editor.live())).toEqual(logicalState(before));
  } finally {
    mayDetach = true;
    port.finish();
    await navigation;
    expect(scope.retryUnsettledMemory()).toBe(false);
  }
});

describe('PEDEC-50: qualified policy lifetime during durable composition', () => {
  it.each([false, true])(
    'does not replace the accounting authority while native conversion is pending (separate explicit reservation: %s)',
    async (chargedControl) => {
      const editor = mountEditor();
      editor.stageNavigation();
      const before = logicalState(editor.live());
      const ledger = new WorkspaceMemoryLedger(1024);
      const replacement = new WorkspaceMemoryLedger(1024);
      const policy = { ledger, canvasCopies: 1, encoderCopies: 0, qualified: true };
      const next = { ...policy, ledger: replacement };
      setExportMemoryPolicy(policy);
      const explicit = chargedControl ? ledger.reserve(48) : undefined;
      const port = holdBitmap();
      const navigation = navigate(editor);
      let observed: unknown;
      try {
        await port.waitForStart(navigation);
        expect(port.results).toHaveLength(0);
        ledger.assertConsistent();
        const duringNative = ledger.snapshot();
        let swapThrew = false;
        try {
          setExportMemoryPolicy(next);
        } catch {
          swapThrew = true;
        }
        observed = {
          oldLive: duringNative.liveBytes,
          oldPending: duringNative.unmaterializedBytes + duringNative.headroomBytes,
          swapThrew,
          currentIsOld: getWorkspaceLedger() === ledger,
          currentIsNew: getWorkspaceLedger() === replacement,
          stillPending: port.results.length === 0,
        };
      } finally {
        await act(async () => {
          port.finish();
          expect((await navigation).status).toBe('durable');
        });
        explicit?.fail();
        // Restore/remove only after native settlement in the scratch fixture.
        // No claim that current production startup dynamically swaps a policy.
        setExportMemoryPolicy(null);
      }
      expect(logicalState(editor.live())).toEqual(before);
      expect(pixel(editor.live().layers.a?.tmpCanvas)).toEqual([255, 0, 0, 255]);
      expect(observed).toMatchObject({ swapThrew: true, currentIsOld: true, stillPending: true });
    }
  );
});

it('preserves accepted durable publication when its final private bitmap refuses retirement', async () => {
  const editor = mountEditor();
  editor.stageNavigation();
  const before = logicalState(editor.live());
  const ledger = new WorkspaceMemoryLedger(1024);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const canvasIndex = pixelCanvases.length;
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  let output: ImageBitmap | undefined;
  let realClose: (() => void) | undefined;
  vi.stubGlobal('createImageBitmap', async (source: ImageBitmapSource) => {
    const bitmap = bitmapFor(source);
    if (source === (pixelCanvases[canvasIndex] as unknown as ImageBitmapSource)) {
      output = bitmap;
      realClose = bitmap.close.bind(bitmap);
      vi.spyOn(bitmap, 'close').mockImplementation(() => {
        throw new Error('injected final private bitmap retirement failure');
      });
    }
    return bitmap;
  });
  let opening: ReturnType<typeof startOpen> | undefined;
  try {
    await act(async () => {
      expect((await navigate(editor)).status).toBe('durable');
    });
    expect(logicalState(editor.live())).toEqual(before);
    expect(pixel(editor.live().layers.a?.tmpCanvas)).toEqual([255, 0, 0, 255]);
    expect(pixel(output)).toEqual([255, 0, 0, 255]);
    expect(report).toHaveBeenCalledWith(
      'Unable to retire durable composition backing',
      expect.objectContaining({ message: 'injected final private bitmap retirement failure' })
    );
    expect(openPhysicalScope().heavyHeld()).toBe(false);
    expect(openPhysicalScope().memoryUnconfirmed()).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 48, availableBytes: 976 });
    opening = startOpen(editor);
    expect(opening.starts).toBe(0);
    expect(() => setExportMemoryPolicy(null)).toThrow('still in use');
  } finally {
    await opening?.release();
    if (output && realClose) vi.mocked(output.close).mockImplementation(realClose);
    expect(openPhysicalScope().memoryUnconfirmed()).toBe(false);
    expect(ledger.snapshot().availableBytes).toBe(1024);
    setExportMemoryPolicy(null);
  }
  expect(pixel(output)).toEqual([0, 0, 0, 0]);
  const fresh = startOpen(editor);
  try {
    expect(fresh.starts).toBe(1);
  } finally {
    await fresh.release();
  }
});
