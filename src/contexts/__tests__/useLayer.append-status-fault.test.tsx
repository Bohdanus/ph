import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearCommandStatus, useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createLayerSource } from '../layer-utils.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

const publication = vi.hoisted(() => ({ beforeAppend: null as (() => void) | null }));
vi.mock('../history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-timeline.ts')>();
  return {
    ...actual,
    updateHistoryTimeline: (...args: Parameters<typeof actual.updateHistoryTimeline>) => {
      if (args[1].type === 'append') {
        const run = publication.beforeAppend;
        publication.beforeAppend = null;
        run?.();
      }
      return actual.updateHistoryTimeline(...args);
    },
  };
});

const observer = vi.hoisted(() => {
  let subscribe = false;
  return {
    notify: null as (() => void) | null,
    isSubscribing: () => subscribe,
    beginSubscription: () => {
      subscribe = true;
    },
    endSubscription: () => {
      subscribe = false;
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  return {
    ...react,
    useSyncExternalStore: ((subscribe, getSnapshot, getServerSnapshot) => {
      if (!observer.isSubscribing()) return react.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      return react.useSyncExternalStore(
        (listener) => {
          const unsubscribe = subscribe(listener);
          const unsubscribeFault = subscribe(() => observer.notify?.());
          return () => {
            unsubscribeFault();
            unsubscribe();
          };
        },
        getSnapshot,
        getServerSnapshot
      );
    }) as typeof react.useSyncExternalStore,
  };
});

const documentId = 'append-status-fault';
const size = { width: 4, height: 4 };
const pos = { x: 0, y: 0, width: 2, height: 2 };
const peakBytes = 32;

function useHarness() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const clipboard = useSelectionClipboard();
  observer.beginSubscription();
  try {
    return { store, dispatch, layers, history, clipboard, status: useCommandStatus() };
  } finally {
    observer.endSubscription();
  }
}

function setup() {
  const ledger = new WorkspaceMemoryLedger(peakBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  const frame = documentFrameFromSize(size);
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: { kind: 'image', bitmap: new OffscreenCanvas(size.width, size.height), isBedrock: true, size },
  });
  const layers = { [background.id]: background };
  act(() => {
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: background.id,
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: background.id, hasImage: true, totalSize: size, documentFrame: frame },
      },
    });
  });
  const append = (bitmap: OffscreenCanvas, accepted = vi.fn()) =>
    hook.result.current.layers.createLayerFromBitmap(
      { bitmap: bitmap as unknown as ImageBitmap, name: 'Append', pos },
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      accepted
    );
  return { ledger, result: hook.result, append };
}

function pendingBytes(ledger: WorkspaceMemoryLedger) {
  ledger.assertConsistent();
  const { unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return unmaterializedBytes + headroomBytes;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});

afterEach(() => {
  observer.notify = null;
  publication.beforeAppend = null;
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.mocked(loadDocumentFile).mockReset();
  cleanup();
  getAssetRegistry().disposeDocument(documentId);
  clearCommandStatus();
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('append custody when a command status observer fails', () => {
  it('reproduces a stranded reservation when retiring a previous refusal throws', async () => {
    const { ledger, append, result } = setup();
    const reserve = vi.spyOn(ledger, 'reserve');
    const converted = { ...pos, close: vi.fn() } as unknown as ImageBitmap;
    const convert = vi.fn().mockResolvedValue(converted);
    vi.stubGlobal('createImageBitmap', convert);
    await act(async () => expect(await append(new OffscreenCanvas(3, 3))).toBe(false));
    expect(result.current.status?.append).toBe(true);
    const before = result.current.store.getCurrentState();
    const error = new Error('retire status observer');
    const fault = vi.fn(() => {
      throw error;
    });
    observer.notify = fault;
    try {
      await act(async () => {
        await expect(append(new OffscreenCanvas(2, 2))).rejects.toBe(error);
      });
      expect(fault).toHaveBeenCalledOnce();
      expect(convert).not.toHaveBeenCalled();
      expect(result.current.store.getCurrentState().history).toBe(before.history);
      // The production fix should return this reservation to the ledger.
      expect(pendingBytes(ledger)).toBe(peakBytes);
    } finally {
      observer.notify = null;
      for (const outcome of reserve.mock.results) {
        if (outcome.type === 'return' && outcome.value.state === 'pending') outcome.value.fail();
      }
    }
    await act(async () => expect(await append(new OffscreenCanvas(2, 2))).toBe(true));
  });

  for (const faulting of [false, true]) {
    it(`tracks append custody through replay when carrying refusal (observer fault: ${faulting})`, async () => {
      const { ledger, append, result } = setup();
      const accepted = vi.fn();
      const close = vi.fn();
      const converted = { ...pos, close } as unknown as ImageBitmap;
      let resolveConversion!: (bitmap: ImageBitmap) => void;
      const conversion = new Promise<ImageBitmap>((resolve) => {
        resolveConversion = resolve;
      });
      const convert = vi.fn().mockReturnValue(conversion);
      vi.stubGlobal('createImageBitmap', convert);
      let request!: Promise<boolean>;
      act(() => {
        request = append(new OffscreenCanvas(2, 2), accepted);
      });
      expect(convert).toHaveBeenCalledOnce();
      await act(async () => expect(await append(new OffscreenCanvas(2, 2))).toBe(false));
      const previousScope = result.current.status?.scope;
      expect(previousScope).toBeDefined();
      const error = new Error('carry status observer');
      const fault = vi.fn(() => {
        if (faulting) throw error;
      });
      observer.notify = fault;
      await act(async () => {
        resolveConversion(converted);
        if (faulting) await expect(request).rejects.toBe(error);
        else expect(await request).toBe(true);
      });
      observer.notify = null;
      expect(fault).toHaveBeenCalledOnce();
      expect(result.current.status?.scope).not.toBe(previousScope);
      const live = result.current.store.getCurrentState();
      const layerId = live.activeLayerId!;
      try {
        expect(live.layers[layerId]?.bitmap).toBe(converted);
        await act(async () => {
          await result.current.history.undo();
        });
        expect(result.current.store.getCurrentState().layers[layerId]).toBeUndefined();
        expect(close).not.toHaveBeenCalled();
        expect(ledger.snapshot().liveBytes).toBe(16);
        await act(async () => {
          await result.current.history.redo();
        });
        expect(result.current.store.getCurrentState().layers[layerId]?.bitmap).toBe(converted);
        // Once the production path isolates observer failure, both cases should hand off once.
        expect(accepted).toHaveBeenCalledTimes(faulting ? 0 : 1);
        expect(close).not.toHaveBeenCalled();
        expect(pendingBytes(ledger)).toBe(0);
        expect(ledger.snapshot().liveBytes).toBe(16);
      } finally {
        cleanup();
        getAssetRegistry().disposeDocument(documentId);
        // The fixture is the only holder when custody was never handed to the document.
        if (ledger.snapshot().liveAllocations > 0) {
          converted.close();
          ledger.release(converted);
        }
      }
    });
  }
});

function installPngClipboard() {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, 2);
  view.setUint32(20, 2);
  bytes.set([8, 6, 0, 0, 0], 24);
  view.setUint32(29, crc32(bytes, 12, 29));
  const png = new Blob([bytes], { type: 'image/png' });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { read: async () => [{ types: ['image/png'], getType: async () => png }] },
  });
  const image = new Image(2, 2);
  vi.mocked(loadDocumentFile).mockResolvedValue({ image, fileName: 'clipboard-image' });
}

describe('immutable system PNG paste during an append notification', () => {
  it.each(['control', 'observer', 'before publication'] as const)(
    'tracks the paste raster and ledger: %s',
    async (fault) => {
      installPngClipboard();
      const { ledger, append, result } = setup();
      const closed = vi.fn();
      const bitmap = { ...pos, close: closed } as unknown as ImageBitmap;
      const convert = vi.fn().mockResolvedValue(bitmap);
      vi.stubGlobal('createImageBitmap', convert);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const error = new Error(fault);
      const before = result.current.store.getCurrentState();
      let competingAppend: Promise<boolean> | undefined;
      const notify = vi.fn(() => {
        if (fault === 'observer') throw error;
      });

      publication.beforeAppend = () => {
        if (fault === 'before publication') throw error;
        // The decoded PNG is still charged for its two surfaces. A concurrent
        // mutable append reports a refusal before the PNG publishes its layer.
        competingAppend = append(new OffscreenCanvas(2, 2));
        observer.notify = notify;
      };
      let pasted: boolean | undefined;
      await act(async () => {
        pasted = await result.current.clipboard.pasteSystemClipboardImage();
      });
      observer.notify = null;

      expect(loadDocumentFile).toHaveBeenCalledOnce();
      expect(convert).toHaveBeenCalledOnce();
      expect(pendingBytes(ledger)).toBe(0);
      const live = result.current.store.getCurrentState();
      if (fault === 'before publication') {
        expect(competingAppend).toBeUndefined();
        expect(pasted).toBe(false);
        expect(log).toHaveBeenCalledWith('Unable to paste system clipboard image', error);
        expect(live.history).toBe(before.history);
        expect(closed).toHaveBeenCalledOnce();
        expect(ledger.snapshot().liveBytes).toBe(0);
        return;
      }

      expect(await competingAppend).toBe(false);
      expect(notify).toHaveBeenCalledOnce();
      expect(live.history).toHaveLength(before.history.length + 1);
      expect(live.layers[live.activeLayerId!]?.bitmap).toBe(bitmap);
      if (fault === 'observer') {
        // The clipboard caller closes a live raster when acceptance did not run.
        expect(pasted).toBe(false);
        expect(log).toHaveBeenCalledWith('Unable to paste system clipboard image', error);
        expect(closed).toHaveBeenCalledOnce();
        expect(ledger.snapshot().liveBytes).toBe(0);
      } else {
        expect(pasted).toBe(true);
        expect(log).not.toHaveBeenCalled();
        expect(closed).not.toHaveBeenCalled();
        expect(ledger.snapshot().liveBytes).toBe(16);
      }
    }
  );
});
