import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearCommandStatus, useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createLayerSource } from '../layer-utils.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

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
  observer.beginSubscription();
  try {
    return { store, dispatch, layers, history, status: useCommandStatus() };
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
