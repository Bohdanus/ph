import { pageView } from '../open-physical-scope.ts';
/**
 * PEWORK-1797: what a raster export physically holds, and what it gives back, when it settles. Test only.
 *
 * WHAT IS REAL: `FileProvider`, `useFile`, the Save dialog, the export memory gate and its ledger. MOCKED: the store,
 * the durable replay and compositor (the fixture of durable-export-adapter-parity), `renderExportCanvas` (it hands out a
 * canvas the test keeps) and the encoder (`saveImageToDisk`, settled by hand). No browser and no native memory claim.
 * The object-URL side of a download is pinned in image-load-save-utils.encode.test.ts and is not repeated here.
 *
 * CONTROLS hold today and should keep holding. TRIPWIRES (`it.fails`) state the required end state and pass only while
 * the behaviour is missing; drop `.fails` when a repair lands. The composite release failure is injected: none has been
 * observed, and with no qualified policy the gate is dormant, so only the canvas tripwires describe behaviour that is
 * live today. A failing lease release itself is PEWORK-1241 (export-memory-gate.lease-settlement.open-defect.test.ts).
 *
 * A release that throws says nothing about the bytes. Only a composite seen to be gone may be credited back; otherwise
 * the charge stays, and only work that does not fit beside it is refused. There is no way yet to drain such a charge
 * later, so the retry after a drain is not pinned here.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type FileContextType, FileProvider, useFile } from '../useFile.tsx';
import { saveImageToDisk } from '../image-load-save-utils.ts';
import { composeDurableDocument, type DurableComposite } from '../durable-compositor.ts';
import { replayDurableAtCursor, type DurableReplayResult } from '../durable-replay.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import type { DurableDocument } from '../history-model.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { StoreData } from '../StoreContext.tsx';
import { type Reservation, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';

const durableStore = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../StoreContext.tsx', () => ({
  useOptionalStore: () => durableStore.current,
  getForceLegacyMode: () => false,
}));

vi.mock('../asset-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../asset-registry.ts')>();
  return { ...actual, getAssetRegistry: () => ({ getDocumentGeneration: () => 1 }) };
});

vi.mock('../durable-compositor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../durable-compositor.ts')>();
  return { ...actual, composeDurableDocument: vi.fn() };
});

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

function durableFixture() {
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
    pos: { x: 9, y: 10, width: 20, height: 16 },
    source: { kind: 'blank' as const, color: '#ffffff', opacity: 1, size: { width: 20, height: 16 } },
  };
  const durableDocument: DurableDocument = {
    documentId: 'durable-export-document',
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
    documentId: durableDocument.documentId,
    documentRevision: durableDocument.documentRevision,
    branchRevision: durableDocument.branchRevision,
    durableRevision: durableDocument.durableRevision,
    cursor: durableDocument.cursor,
    frame,
    totalSize: size,
    layers: { [snapshot.id]: { snapshot, operations: [] } },
    selections: { selections: [], activeSelectionId: null },
    activeLayerId: snapshot.id,
  };
  const bitmap = document.createElement('canvas');
  const bounds = { ...snapshot.pos };
  const release = vi.fn();
  const composite = {
    bitmap,
    frame,
    layers: {
      [snapshot.id]: {
        layerId: snapshot.id,
        bitmap,
        bounds,
        visible: true,
        opacity: 1,
        blendMode: 'source-over',
        lease: { key: snapshot.id, bitmap, byteSize: 1, metadata: bounds, release: vi.fn() },
      },
    },
    takeLayers: () => ({ layers: {}, release: vi.fn() }),
    release,
  } as unknown as DurableComposite;
  const legacyLayers: LayersRecord = {
    [snapshot.id]: {
      id: snapshot.id,
      name: snapshot.name,
      isBedrock: snapshot.isBedrock,
      bitmap: null,
      tmpCanvas: null,
      visible: snapshot.visible,
      opacity: snapshot.opacity,
      locked: snapshot.locked,
      blendMode: snapshot.blendMode,
      order: snapshot.order,
      pos: { ...snapshot.pos },
      presentationBounds: null,
      operations: [],
    } as Layer,
  };
  const store = {
    durableStatus: 'current',
    durableDocument,
    // The opening-document history row is legacy index 0, but it maps to the
    // durable baseline cursor -1. Export must preserve that provenance instead
    // of comparing these two cursor domains directly.
    historyIndex: 0,
    documentId: durableDocument.documentId,
    documentRevision: durableDocument.documentRevision,
    branchRevision: durableDocument.branchRevision,
    layers: legacyLayers,
    totalSize: size,
    documentFrame: frame,
    durablePresentation: { status: 'durable', cursor: durableDocument.cursor, reason: null },
    renderSelector: {
      source: 'durable',
      documentId: durableDocument.documentId,
      documentRevision: durableDocument.documentRevision,
      branchRevision: durableDocument.branchRevision,
      historyCursor: 0,
      frame,
    },
    durableRenderProjection: {
      documentId: durableDocument.documentId,
      documentRevision: durableDocument.documentRevision,
      branchRevision: durableDocument.branchRevision,
      durableRevision: durableDocument.durableRevision,
      historyCursor: durableDocument.cursor,
      frame,
      status: 'durable',
      layers: legacyLayers,
    },
  } as unknown as StoreData;

  return { composite, legacyLayers, release, replay, store };
}

/** Room for one export of this frame (three 32,000 byte copies), not for two. */
const BUDGET = 150_000;

type Encode = { canvas: HTMLCanvasElement; succeed: () => void; refuse: (error: Error) => void };

/** Every reservation a test's export was granted, so that a leaked one cannot block the next test's policy. */
const granted: Reservation[] = [];
const restoreRetirements: (() => void)[] = [];

function setUp() {
  const { composite, release, replay, store } = durableFixture();
  restoreRetirements.push(() =>
    release.mockImplementation(() => {
      (composite.bitmap as HTMLCanvasElement).width = 0;
      (composite.bitmap as HTMLCanvasElement).height = 0;
    })
  );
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
  vi.mocked(composeDurableDocument).mockResolvedValue(composite);
  vi.mocked(renderExportCanvas).mockImplementation(() => {
    const canvas = document.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    return canvas;
  });
  vi.mocked(saveImageToDisk).mockImplementation(
    (canvas) =>
      new Promise<void>((resolve, reject) => {
        encodes.push({ canvas, succeed: resolve, refuse: reject });
      })
  );
  const exposed = { ...store, getCurrentState: () => exposed } as StoreData & { getCurrentState: () => StoreData };
  durableStore.current = [exposed, vi.fn()];
  render(
    <FileProvider>
      <Consumer />
    </FileProvider>
  );

  /** What each opened dialog's caller was told. */
  const outcomes: Array<Promise<unknown>> = [];
  /** Opens the dialog when it is closed, then presses Save. */
  const pressSave = () => {
    if (!screen.queryByRole('dialog')) {
      act(() => {
        const outcome = filesRef.current!.openSaveImageDialog({
          fileName: 'drawing.png',
          layers: exposed.layers,
          size,
          documentFrame: frame,
        });
        outcomes.push(outcome);
      });
    }
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'image/png' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  };
  const startEncode = async () => {
    const before = encodes.length;
    pressSave();
    await waitFor(() => expect(encodes).toHaveLength(before + 1));
    return encodes[before]!;
  };
  return { composite, ledger, release, encodes, outcomes, pressSave, startEncode };
}

const nextTask = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
const settle = (finish: () => void) =>
  act(async () => {
    finish();
    await nextTask();
  });
const failingRelease = () => {
  throw new Error('composite release failed');
};
/** Gives the composite's pixels back and only then fails: what is left is a late diagnostic, not a held raster. */
const releaseThenFail = (composite: DurableComposite) => () => {
  const pixels = composite.bitmap as HTMLCanvasElement;
  pixels.width = 0;
  pixels.height = 0;
  failingRelease();
};

beforeEach(() => {
  // The Save dialog logs every export failure; these tests cause them on purpose.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const restore of restoreRetirements.splice(0)) restore();
  expect(pageView().retryUnsettledMemory()).toBe(false);
  for (const reservation of granted.splice(0)) {
    if (reservation.state === 'pending') reservation.fail();
  }
  setExportMemoryPolicy(null);
  durableStore.current = null;
  filesRef.current = null;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('export custody: controls', () => {
  it('holds the lease, composite and canvas while encoding, then releases once and admits the next export', async () => {
    const { ledger, release, startEncode } = setUp();

    const first = await startEncode();
    expect([first.canvas.width, first.canvas.height]).toEqual([100, 80]);
    expect(ledger.snapshot().openReservations).toBe(1);
    expect(release).not.toHaveBeenCalled();

    await settle(first.succeed);
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: BUDGET });
    expect(release).toHaveBeenCalledTimes(1);

    const second = await startEncode();
    await settle(second.succeed);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('shows the encoder error, releases both and keeps the dialog when cleanup is sound', async () => {
    const { ledger, release, startEncode } = setUp();
    const encode = await startEncode();

    await settle(() => encode.refuse(new Error('encoder refused')));

    expect(screen.getByRole('alert')).toHaveTextContent('Unable to save the file: encoder refused');
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe('export custody: controls on the failing paths', () => {
  it('releases both when the canvas cannot be rendered, without starting an encode', async () => {
    const { ledger, release, encodes, pressSave } = setUp();
    vi.mocked(renderExportCanvas).mockImplementation(() => {
      throw new Error('Unable to render the document for export');
    });

    pressSave();

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Unable to render the document'));
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(encodes).toHaveLength(0);
  });

  it('still tells the caller an accepted export was saved when the composite release throws', async () => {
    const { release, outcomes, startEncode } = setUp();
    release.mockImplementation(failingRelease);

    await settle((await startEncode()).succeed);

    await expect(outcomes[0]).resolves.toMatchObject({ fileName: 'drawing (copy)', format: 'image/png' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('export custody: a release that cannot be confirmed', () => {
  it('keeps the charge and refuses an export that does not fit beside it', async () => {
    const { ledger, release, encodes, pressSave, startEncode } = setUp();
    release.mockImplementation(failingRelease);
    await settle((await startEncode()).succeed);

    pressSave();

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('unsettled physical memory'));
    expect(ledger.snapshot().openReservations).toBe(1);
    expect(encodes).toHaveLength(1);
  });
});

describe('export custody: tripwires', () => {
  it('gives the lease back when a release that did give the pixels back throws', async () => {
    const { composite, ledger, release, startEncode } = setUp();
    release.mockImplementation(releaseThenFail(composite));
    const encode = await startEncode();

    await settle(encode.succeed);

    expect(composite.bitmap.width).toBe(0);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('admits the next export after such a late failure', async () => {
    const { composite, release, encodes, pressSave, startEncode } = setUp();
    release.mockImplementationOnce(releaseThenFail(composite));
    await settle((await startEncode()).succeed);

    pressSave();

    await waitFor(() => expect(encodes).toHaveLength(2));
    await settle(encodes[1]!.succeed);
  });

  it('keeps the encoder error when the composite release throws as well', async () => {
    const { release, startEncode } = setUp();
    release.mockImplementation(failingRelease);
    const encode = await startEncode();

    await settle(() => encode.refuse(new Error('encoder refused')));

    expect(screen.getByRole('alert')).toHaveTextContent('encoder refused');
  });

  it.each(['succeeds', 'refuses'])('empties its private canvas once the encoder %s', async (outcome) => {
    const { startEncode } = setUp();
    const encode = await startEncode();

    await settle(outcome === 'succeeds' ? encode.succeed : () => encode.refuse(new Error('encoder refused')));

    expect([encode.canvas.width, encode.canvas.height]).toEqual([0, 0]);
  });
});
