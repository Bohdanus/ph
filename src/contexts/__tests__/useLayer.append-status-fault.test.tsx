import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearCommandStatus, useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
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
  observer.beginSubscription();
  try {
    return { store, dispatch, layers, status: useCommandStatus() };
  } finally {
    observer.endSubscription();
  }
}

function setup() {
  const ledger = new WorkspaceMemoryLedger(peakBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [],
        historyIndex: -1,
        updates: { hasImage: true, totalSize: size, documentFrame: documentFrameFromSize(size) },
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
  it.fails('releases the mutable append reservation if retiring a previous refusal throws', async () => {
    const { ledger, append, result } = setup();
    const reserve = vi.spyOn(ledger, 'reserve');
    const converted = { ...pos, close: vi.fn() } as unknown as ImageBitmap;
    const convert = vi.fn().mockResolvedValue(converted);
    vi.stubGlobal('createImageBitmap', convert);
    await act(async () => expect(await append(new OffscreenCanvas(3, 3))).toBe(false));
    expect(result.current.status?.append).toBe(true);
    const fault = vi.fn(() => {
      throw new Error('retire status observer');
    });
    observer.notify = fault;
    await act(async () => {
      await append(new OffscreenCanvas(2, 2)).catch(() => undefined);
    });
    observer.notify = null;
    try {
      expect(fault).toHaveBeenCalledOnce();
      expect(pendingBytes(ledger)).toBe(0);
      await act(async () => expect(await append(new OffscreenCanvas(2, 2))).toBe(true));
    } finally {
      // Drain the fixture's stranded reservation after recording the regression.
      for (const outcome of reserve.mock.results) {
        if (outcome.type === 'return' && outcome.value.state === 'pending') outcome.value.fail();
      }
    }
  });

  for (const faulting of [false, true]) {
    const test = faulting ? it.fails : it;
    test(`hands over an accepted append while carrying refusal (observer fault: ${faulting})`, async () => {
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
      const fault = vi.fn(() => {
        if (faulting) throw new Error('carry status observer');
      });
      observer.notify = fault;
      await act(async () => {
        resolveConversion(converted);
        await request.catch(() => undefined);
      });
      observer.notify = null;
      expect(fault).toHaveBeenCalledOnce();
      expect(result.current.status?.scope).not.toBe(previousScope);
      const live = result.current.store.getCurrentState();
      expect(Object.values(live.layers).some((layer) => layer.bitmap === converted)).toBe(true);
      try {
        expect(accepted).toHaveBeenCalledOnce();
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
