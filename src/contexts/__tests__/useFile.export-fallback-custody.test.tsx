/**
 * PEWORK-1905: what Save does when it drops a durable composite for the legacy layers and that composite will not give
 * its pixels back. Test only.
 *
 * WHAT IS REAL: `FileProvider`, the Save dialog, the export memory gate and its ledger, the durable compositor,
 * materialization, the asset registry, the backing receipts and the page scope. MOCKED: the store, the durable replay,
 * `renderExportCanvas` and the encoder (settled by hand). The failing close and reset are injected: no browser has been
 * seen to do either, and nothing here is a native memory claim.
 *
 * The composite is dropped because the document's durable revision moves while it is being composed. The legacy layers
 * are unchanged, so Save may still export them, but not beside a composite that may still be held.
 *
 * NOT covered: a layer raster's lease. The materialized layers are leases on the asset registry's cache, so their pixels
 * are the cache's and are no part of what the export is charged for.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type FileContextType, FileProvider, useFile } from '../useFile.tsx';
import { saveImageToDisk } from '../image-load-save-utils.ts';
import { replayDurableAtCursor, type DurableReplayResult } from '../durable-replay.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import type { DurableDocument } from '../history-model.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { StoreData } from '../StoreContext.tsx';
import { pageView } from '../open-physical-scope.ts';
import { type Reservation, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';

const durableStore = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../StoreContext.tsx', () => ({
  useOptionalStore: () => durableStore.current,
  getForceLegacyMode: () => false,
}));
vi.mock('../durable-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../durable-replay.ts')>();
  return { ...actual, replayDurableAtCursor: vi.fn() };
});
vi.mock('../export-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../export-canvas.ts')>();
  return { ...actual, renderExportCanvas: vi.fn() };
});
vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));

const filesRef = { current: null as FileContextType | null };

function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

const frame = { x: 4, y: 5, width: 100, height: 80 };
const size = { width: 100, height: 80 };
const layerSize = { width: 20, height: 16 };
/** Room for one export of this frame, not for two. */
const BUDGET = 150_000;

type Backing = 'image bitmap' | 'canvas';
/** How the composite refuses to be given back: before anything happens, or after the pixels are already gone. */
type Fault = 'none' | 'before effect' | 'after effect';

/** The injected behaviour of the document-sized composite, whichever kind it is. */
const composite = { fault: 'none' as Fault, releases: 0, built: 0 };
/** Called once, as soon as the first composite exists. */
let whileComposing: (() => void) | null = null;

function giveBack(effect: () => void) {
  composite.releases += 1;
  if (composite.fault === 'before effect') throw new Error('composite will not be given back');
  effect();
  if (composite.fault === 'after effect') throw new Error('composite will not be given back');
}

const isFrame = (width: number, height: number) => width === frame.width && height === frame.height;

/** The composite has just been built, so whatever this changes, it changes under a composition already in hand. */
function compositeBuilt() {
  composite.built += 1;
  const moved = whileComposing;
  whileComposing = null;
  moved?.();
}

function installBacking(backing: Backing) {
  const Canvas = globalThis.OffscreenCanvas;
  if (backing === 'canvas') {
    // Without `createImageBitmap` the compositor's own canvas is the composite, and retiring it resets its size.
    vi.stubGlobal('createImageBitmap', undefined);
    vi.stubGlobal('OffscreenCanvas', function (width: number, height: number) {
      const canvas = new Canvas(width, height);
      if (!isFrame(width, height)) return canvas;
      compositeBuilt();
      let held = canvas.width;
      Object.defineProperty(canvas, 'width', {
        configurable: true,
        get: () => held,
        set: (next: number) => {
          if (next !== 0) held = next;
          else
            giveBack(() => {
              held = 0;
            });
        },
      });
      return canvas;
    });
    return;
  }
  vi.stubGlobal('createImageBitmap', async (source: { width: number; height: number }) => {
    const { width, height } = source;
    if (!isFrame(width, height)) {
      return { width, height, close: () => {} };
    }
    compositeBuilt();
    const bitmap = {
      width,
      height,
      close: () =>
        giveBack(() => {
          bitmap.width = 0;
          bitmap.height = 0;
        }),
    };
    return bitmap;
  });
}

function durableFixture(documentId: string) {
  const snapshot = {
    id: 'durable-layer',
    name: 'Durable layer',
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over' as const,
    order: 0,
    pos: { x: 9, y: 10, ...layerSize },
    source: { kind: 'blank' as const, color: '#ffffff', opacity: 1, size: layerSize },
  };
  const durableDocument: DurableDocument = {
    documentId,
    documentRevision: 3,
    branchRevision: 2,
    durableRevision: 7,
    baseline: {
      frame,
      layers: [snapshot],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: snapshot.id,
    },
    history: [],
    cursor: -1,
  };
  const replay: DurableReplayResult = {
    documentId,
    documentRevision: 3,
    branchRevision: 2,
    durableRevision: 7,
    cursor: -1,
    frame,
    totalSize: size,
    layers: { [snapshot.id]: { snapshot, operations: [] } },
    selections: { selections: [], activeSelectionId: null },
    activeLayerId: snapshot.id,
  };
  const legacyLayers: LayersRecord = {
    [snapshot.id]: {
      id: snapshot.id,
      name: snapshot.name,
      isBedrock: snapshot.isBedrock,
      bitmap: null,
      tmpCanvas: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { ...snapshot.pos },
      presentationBounds: null,
      operations: [],
    } as Layer,
  };
  const store = {
    durableStatus: 'current',
    durableDocument,
    historyIndex: 0,
    documentId,
    documentRevision: 3,
    branchRevision: 2,
    layers: legacyLayers,
    totalSize: size,
    documentFrame: frame,
    durablePresentation: { status: 'durable', cursor: -1, reason: null },
    renderSelector: {
      source: 'durable',
      documentId,
      documentRevision: 3,
      branchRevision: 2,
      historyCursor: 0,
      frame,
    },
    durableRenderProjection: {
      documentId,
      documentRevision: 3,
      branchRevision: 2,
      durableRevision: 7,
      historyCursor: -1,
      frame,
      status: 'durable',
      layers: legacyLayers,
    },
  } as unknown as StoreData;
  return { legacyLayers, replay, store };
}

const granted: Reservation[] = [];
let documents = 0;

type Encode = { succeed: () => void };

function setUp(backing: Backing) {
  installBacking(backing);
  const { legacyLayers, replay, store } = durableFixture(`export-fallback-${++documents}`);
  const ledger = new WorkspaceMemoryLedger(BUDGET);
  const tryReserve = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((finalBytes, peakExtraBytes) => {
    const result = tryReserve(finalBytes, peakExtraBytes);
    if (result.ok) granted.push(result.reservation);
    return result;
  });
  setExportMemoryPolicy({ ledger, canvasCopies: 2, encoderCopies: 1, qualified: true });
  const encodes: Encode[] = [];
  vi.mocked(replayDurableAtCursor).mockReturnValue(replay);
  vi.mocked(renderExportCanvas).mockImplementation(() => {
    const canvas = document.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    return canvas;
  });
  vi.mocked(saveImageToDisk).mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        encodes.push({ succeed: resolve });
      })
  );
  const exposed = { ...store, getCurrentState: () => exposed } as StoreData & { getCurrentState: () => StoreData };
  durableStore.current = [exposed, vi.fn()];
  // A newer durable revision with the same layers: the composite is stale, the layers are still the ones Save opened on.
  whileComposing = () => {
    exposed.durableDocument = { ...exposed.durableDocument!, durableRevision: 8 };
  };
  render(
    <FileProvider>
      <Consumer />
    </FileProvider>
  );
  const pressSave = () => {
    if (!screen.queryByRole('dialog')) {
      act(() => {
        void filesRef.current!.openSaveImageDialog({
          fileName: 'drawing.png',
          layers: exposed.layers,
          size,
          documentFrame: frame,
        });
      });
    }
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'image/png' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  };
  return { ledger, legacyLayers, encodes, pressSave };
}

const finish = (encode: Encode) =>
  act(async () => {
    encode.succeed();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

beforeEach(() => {
  composite.fault = 'none';
  composite.releases = 0;
  composite.built = 0;
  // The Save dialog logs every export failure; these tests cause them on purpose.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  // Read before the fault is lifted: a test that ends with something still held must not be able to drain it here unseen.
  const leftHeld = pageView().hasUnsettledMemory();
  composite.fault = 'none';
  whileComposing = null;
  pageView().retryUnsettledMemory();
  for (const reservation of granted.splice(0)) {
    if (reservation.state === 'pending') reservation.fail();
  }
  setExportMemoryPolicy(null);
  durableStore.current = null;
  filesRef.current = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  expect(leftHeld).toBe(false);
});

describe.each<Backing>(['image bitmap', 'canvas'])('a stale durable composite held as an %s', (backing) => {
  it('is given back, and the legacy layers are saved', async () => {
    const { ledger, legacyLayers, encodes, pressSave } = setUp(backing);

    pressSave();
    await waitFor(() => expect(encodes).toHaveLength(1));

    expect([composite.built, composite.releases]).toEqual([1, 1]);
    expect(vi.mocked(renderExportCanvas).mock.calls[0]![0]).toBe(legacyLayers);
    await finish(encodes[0]!);
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
  });

  it('stops Save, keeping its charge, while it cannot be given back; a later Save succeeds', async () => {
    const { ledger, encodes, pressSave } = setUp(backing);
    composite.fault = 'before effect';

    pressSave();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('durable composition retirement is unsettled')
    );

    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(encodes).toHaveLength(0);
    expect(ledger.snapshot().openReservations).toBe(1);
    expect(ledger.snapshot().availableBytes).toBeLessThan(BUDGET);

    pressSave();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('unsettled physical memory'));
    expect(composite.built).toBe(1);
    expect(renderExportCanvas).not.toHaveBeenCalled();

    composite.fault = 'none';
    pressSave();
    await waitFor(() => expect(encodes).toHaveLength(1));
    await finish(encodes[0]!);
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
  });
});

describe('a failure reported after the pixels were given back', () => {
  it('is only a diagnostic for a canvas, whose size can be read: the legacy layers are saved', async () => {
    const { ledger, legacyLayers, encodes, pressSave } = setUp('canvas');
    composite.fault = 'after effect';

    pressSave();
    await waitFor(() => expect(encodes).toHaveLength(1));

    expect(vi.mocked(renderExportCanvas).mock.calls[0]![0]).toBe(legacyLayers);
    await finish(encodes[0]!);
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
  });

  it('is not trusted for an image bitmap: Save stops until a close returns normally', async () => {
    const { ledger, encodes, pressSave } = setUp('image bitmap');
    composite.fault = 'after effect';

    pressSave();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('durable composition retirement is unsettled')
    );
    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(ledger.snapshot().openReservations).toBe(1);

    composite.fault = 'none';
    pressSave();
    await waitFor(() => expect(encodes).toHaveLength(1));
    await finish(encodes[0]!);
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
  });
});
