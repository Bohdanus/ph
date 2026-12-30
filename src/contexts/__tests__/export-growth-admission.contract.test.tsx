/**
 * PEWORK-409: the durable export's memory admission follows the size the export ACTUALLY has, not only the size it was
 * first admitted at (PEDEC-27 / PEWORK-290). `handleImageSave` reserves for `exportCanvasSize(size, documentFrame)` before
 * anything allocates, then reads the durable replay (`replay.frame`), composes the durable document and, before
 * `renderExportCanvas` creates any canvas, calls `exportLease.ensure(...)` for the size that export really has.
 * Deleting that block left every earlier test green, so nothing pinned it.
 *
 * HOW A GROWTH CAN OCCUR THROUGH THE REAL PROVIDER. Admission resolves the staged frame with `resolveDocumentFrame`, which
 * falls back to the UI size when the frame is not a valid document frame; the durable export reads `replay.frame`
 * as it is. A frame with a non-finite origin (`x: Infinity`) is invalid yet equals itself, so it passes the cursor check, the
 * selector and projection checks and `replayMatchesDurableExportSnapshot`: admission sees the 100 x 80 UI size while the
 * durable export is 200 x 160. The frame is not claimed to be reachable in a healthy document; it is the smallest honest input
 * that makes the admitted and the exported sizes differ without editing production code or faking the provider.
 *
 * WHAT IS REAL: `FileProvider`, `useFile`, the real `SaveDialog`, `WorkspaceMemoryLedger`, the export memory gate and
 * `durableExportRecords`. MOCKED (the seams the card names): the store context, `replayDurableAtCursor`,
 * `composeDurableDocument`, `renderExportCanvas`, `saveImageToDisk`, `savePsd`. Bytes and call order are asserted, never heap.
 * No browser, no real storage, no policy is activated outside each test (it is reset after every one).
 *
 * NOT CLAIMED: the profile qualification in a real browser, PSD coverage (PSD is not admitted by this gate), real GPU.
 * `lease.cancel` is not called by `useFile` today, so cancellation-while-draining is not exercised here. The provider only
 * reads the store during an export (it never dispatches), so no "store unchanged" or "selection unchanged" claim is made.
 * Where a test pins how much is held while the durable composition runs (the positive control, the literal "initial reservation
 * succeeds but growth does not" test and the charge-vector tests), it pins the FIRST admission, which also fixes that the grown
 * size is charged after the composition there. The other tests pin the grown charge only relative to the first canvas (before it).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type FileContextType, FileProvider, useFile } from '../useFile.tsx';
import { saveImageToDisk } from '../image-load-save-utils.ts';
import { composeDurableDocument, type DurableComposite } from '../durable-compositor.ts';
import { replayDurableAtCursor, type DurableReplayResult } from '../durable-replay.ts';
import { exportCanvasSize, renderExportCanvas } from '../export-canvas.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { Size } from '../general-types.ts';
import type { DurableDocument } from '../history-model.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { StoreData } from '../StoreContext.tsx';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy, type ExportMemoryPolicy } from '../export-memory-gate.ts';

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
  return {
    ...actual,
    renderExportCanvas: vi.fn((_: LayersRecord, size: Size, frame?: DocumentFrame) => {
      const canvas = document.createElement('canvas');
      const resolved = actual.exportCanvasSize(size, frame);
      canvas.width = resolved.width;
      canvas.height = resolved.height;
      return canvas;
    }),
  };
});

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));

const filesRef = { current: null as FileContextType | null };

function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

/** The size the UI hands to Save: 100 x 80 pixels is 32,000 bytes per document-sized RGBA8 copy. */
const UI_SIZE = { width: 100, height: 80 };
const COPY = 32_000;
/** An INVALID frame (non-finite origin) that equals itself: admission falls back to the UI size, the export is 200 x 160. */
const GROWN_FRAME: DocumentFrame = { x: Infinity, y: 0, width: 200, height: 160 };
const GROWN_COPY = 4 * COPY; // 200 x 160 = 128,000 bytes
/** A VALID frame larger than the UI size: admission must use it from the start. */
const VALID_LARGE_FRAME: DocumentFrame = { x: 4, y: 5, width: 200, height: 160 };

interface Fixture {
  composite: DurableComposite;
  release: ReturnType<typeof vi.fn>;
  replay: DurableReplayResult;
  store: StoreData;
  dispatch: ReturnType<typeof vi.fn>;
}

function durableFixture(frame: DocumentFrame, size: Size = UI_SIZE): Fixture {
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
    documentId: 'export-growth-document',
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
  return { composite, release, replay, store, dispatch: vi.fn() };
}

function mount(fixture: Fixture) {
  const exposed: StoreData & { getCurrentState: () => StoreData } = {
    ...fixture.store,
    getCurrentState: () => exposed,
  };
  durableStore.current = [exposed, fixture.dispatch];
  vi.mocked(replayDurableAtCursor).mockReturnValue(fixture.replay);
  vi.mocked(composeDurableDocument).mockResolvedValue(fixture.composite);
  return render(
    <FileProvider>
      <Consumer />
    </FileProvider>
  );
}

/** The real caller: opens the Save dialog for the staged document, picks the format and presses Save. */
function save(fixture: Fixture, format: string, fileName = 'drawing.png') {
  act(() => {
    void filesRef.current!.openSaveImageDialog({
      fileName,
      layers: fixture.store.layers,
      size: fixture.store.totalSize,
      documentFrame: fixture.store.documentFrame,
    });
  });
  fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: format } });
  fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
}

function policyFor(budget: number, extra: Partial<ExportMemoryPolicy> = {}) {
  const ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 2, encoderCopies: 1, qualified: true, ...extra });
  return ledger;
}

const held = (ledger: WorkspaceMemoryLedger, budget: number) => budget - ledger.snapshot().availableBytes;

/** Every reservation and every byte is back, whatever the export did. */
async function expectDrained(ledger: WorkspaceMemoryLedger, budget: number) {
  await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
  expect(ledger.snapshot().availableBytes).toBe(budget);
  // Encoder arguments alias the actual canvas. Read its final dimensions only after real retirement.
  for (const [canvas] of vi.mocked(saveImageToDisk).mock.calls) {
    expect(canvas).toMatchObject({ width: 0, height: 0 });
  }
}

/** Whatever the durable composition borrowed was handed back, whenever the refusal came. */
const expectComposedWasReleased = (fixture: Fixture) =>
  expect(fixture.release).toHaveBeenCalledTimes(vi.mocked(composeDurableDocument).mock.calls.length);

/** The export as the legacy path sees it: no durable store at all, so no durable attempt and no durable selection. */
function mountLegacy() {
  durableStore.current = null;
  return render(
    <FileProvider>
      <Consumer />
    </FileProvider>
  );
}

afterEach(() => {
  setExportMemoryPolicy(null);
  durableStore.current = null;
  filesRef.current = null;
  vi.clearAllMocks();
});

describe('the lease follows the size the durable export actually has', () => {
  it('positive control: with room for the grown export it admits the UI size, grows the lease before any canvas exists, and encodes the real frame', async () => {
    const budget = 3 * GROWN_COPY; // 2 canvases + 1 encoder at 200 x 160
    const fixture = durableFixture(GROWN_FRAME);
    const ledger = policyFor(budget);
    const seen: Record<string, number> = {};
    vi.mocked(renderExportCanvas).mockImplementationOnce((_layers, size, frame) => {
      seen.atRender = held(ledger, budget);
      const canvas = document.createElement('canvas');
      const resolved = exportCanvasSize(size, frame);
      canvas.width = resolved.width;
      canvas.height = resolved.height;
      return canvas;
    });
    vi.mocked(saveImageToDisk).mockImplementation(async (canvas) => {
      seen.atEncode = held(ledger, budget);
      seen.encodeWidth = canvas.width;
      seen.encodeHeight = canvas.height;
    });
    mount(fixture);
    vi.mocked(composeDurableDocument).mockImplementation(async () => {
      seen.atCompose = held(ledger, budget);
      return fixture.composite;
    });

    save(fixture, 'image/png');

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    // Admitted at the UI size: 3 copies of 100 x 80. Grown BEFORE the render creates its canvases.
    expect(seen.atCompose).toBe(3 * COPY);
    expect(seen.atRender).toBe(3 * GROWN_COPY);
    expect(seen.atEncode).toBe(3 * GROWN_COPY);
    expect(renderExportCanvas).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      { width: 200, height: 160 },
      GROWN_FRAME
    );
    expect(seen).toMatchObject({ encodeWidth: 200, encodeHeight: 160 });
    expect(vi.mocked(saveImageToDisk).mock.calls[0]![2]).toBe('image/png');
    expect(fixture.release).toHaveBeenCalledTimes(1);
    await expectDrained(ledger, budget);
  });

  it('initial reservation succeeds but the growth does not: refused before any canvas exists, nothing allocated, the dialog and format kept', async () => {
    const budget = 200_000; // fits the 96,000 of the UI size, not the 384,000 of the real frame
    const fixture = durableFixture(GROWN_FRAME);
    const ledger = policyFor(budget);
    const seen: Record<string, number> = {};
    mount(fixture);
    vi.mocked(composeDurableDocument).mockImplementation(async () => {
      seen.atCompose = held(ledger, budget);
      return fixture.composite;
    });

    save(fixture, 'image/jpeg');

    // The refusal names the size that did not fit, not the size that was admitted.
    expect(
      await screen.findByText(/This image \(200 x 160\) is too large to export on this device/i)
    ).toBeInTheDocument();
    expect(seen.atCompose).toBe(3 * COPY);
    expect(composeDurableDocument).toHaveBeenCalledTimes(1);
    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    // The composite was borrowed once and handed back once; the dialog stays open on the user's choice (png is the default
    // format, so a dialog that reset itself would show).
    expect(fixture.release).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    expect((screen.getByTestId('save-dialog-format-select') as HTMLSelectElement).value).toBe('image/jpeg');
    await expectDrained(ledger, budget);
  });

  it('is exact to the byte: the grown peak fits, one byte less is refused', async () => {
    const exact = 3 * GROWN_COPY;
    {
      const fixture = durableFixture(GROWN_FRAME);
      const ledger = policyFor(exact);
      vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
      const view = mount(fixture);
      save(fixture, 'image/png');
      await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
      await expectDrained(ledger, exact);
      view.unmount();
    }
    vi.clearAllMocks();
    {
      const fixture = durableFixture(GROWN_FRAME);
      const ledger = policyFor(exact - 1);
      mount(fixture);
      save(fixture, 'image/png');
      expect(
        await screen.findByText(/This image \(200 x 160\) is too large to export on this device/i)
      ).toBeInTheDocument();
      expect(renderExportCanvas).not.toHaveBeenCalled();
      await expectDrained(ledger, exact - 1);
    }
  });

  it('a measured format and the durable composition are charged at the grown size', async () => {
    // png is named with 2 canvases + 0 encoder copies; the composition holds 2 more. Peak = 4 copies of the real frame.
    const budget = 4 * GROWN_COPY;
    const fixture = durableFixture(GROWN_FRAME);
    const ledger = policyFor(budget, {
      formats: { 'image/png': { canvasCopies: 2, encoderCopies: 0 } },
      compositorCopies: 2,
    });
    const seen: Record<string, number> = {};
    vi.mocked(saveImageToDisk).mockImplementation(async (canvas) => {
      seen.atEncode = held(ledger, budget);
      seen.encodeWidth = canvas.width;
      seen.encodeHeight = canvas.height;
    });
    mount(fixture);
    vi.mocked(composeDurableDocument).mockImplementation(async () => {
      seen.atCompose = held(ledger, budget);
      return fixture.composite;
    });

    save(fixture, 'image/png');

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(seen.atCompose).toBe(4 * COPY);
    expect(seen.atEncode).toBe(4 * GROWN_COPY);
    expect(seen).toMatchObject({ encodeWidth: 200, encodeHeight: 160 });
    await expectDrained(ledger, budget);
  });

  it('a raster format the profile omits keeps charging only the composition, at the grown size', async () => {
    // jpeg is not named, so the gate admits only the 2 composition copies (compose-only), before and after the growth.
    const budget = 2 * GROWN_COPY;
    const fixture = durableFixture(GROWN_FRAME);
    const ledger = policyFor(budget, {
      formats: { 'image/png': { canvasCopies: 2, encoderCopies: 0 } },
      compositorCopies: 2,
    });
    const seen: Record<string, number> = {};
    vi.mocked(saveImageToDisk).mockImplementation(async (canvas) => {
      seen.atEncode = held(ledger, budget);
      seen.encodeWidth = canvas.width;
      seen.encodeHeight = canvas.height;
    });
    mount(fixture);
    vi.mocked(composeDurableDocument).mockImplementation(async () => {
      seen.atCompose = held(ledger, budget);
      return fixture.composite;
    });

    save(fixture, 'image/jpeg');

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(seen.atCompose).toBe(2 * COPY);
    expect(seen.atEncode).toBe(2 * GROWN_COPY);
    expect(seen).toMatchObject({ encodeWidth: 200, encodeHeight: 160 });
    expect(vi.mocked(saveImageToDisk).mock.calls[0]![2]).toBe('image/jpeg');
    await expectDrained(ledger, budget);
  });
});

describe('the first admission uses the frame, not the UI size', () => {
  it('refuses at the first reservation, before the durable composition allocates anything', async () => {
    const budget = 200_000; // fits 3 copies of the UI size (96,000), not 3 copies of the valid 200 x 160 frame (384,000)
    const fixture = durableFixture(VALID_LARGE_FRAME);
    const ledger = policyFor(budget);
    mount(fixture);

    save(fixture, 'image/png');

    expect(
      await screen.findByText(/This image \(200 x 160\) is too large to export on this device/i)
    ).toBeInTheDocument();
    expect(composeDurableDocument).not.toHaveBeenCalled();
    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    await expectDrained(ledger, budget);
  });
});

describe('the first admission sizes a fractional frame by its ceiling', () => {
  // A valid frame of 100.2 x 80.2 is a 101 x 81 canvas: 32,724 bytes a copy.
  const FRACTIONAL_FRAME: DocumentFrame = { x: 4, y: 5, width: 100.2, height: 80.2 };
  const FRACTIONAL_COPY = 4 * 101 * 81;

  it('admits exactly the ceiling: three copies of 101 x 81 fit to the byte', async () => {
    const budget = 3 * FRACTIONAL_COPY;
    const fixture = durableFixture(FRACTIONAL_FRAME);
    const ledger = policyFor(budget);
    const seen: Record<string, number> = {};
    vi.mocked(saveImageToDisk).mockImplementation(async (canvas) => {
      seen.atEncode = held(ledger, budget);
      seen.encodeWidth = canvas.width;
      seen.encodeHeight = canvas.height;
    });
    mount(fixture);

    save(fixture, 'image/png');

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(seen.atEncode).toBe(3 * FRACTIONAL_COPY);
    expect(seen).toMatchObject({ encodeWidth: 101, encodeHeight: 81 });
    await expectDrained(ledger, budget);
  });

  it('refuses one byte less, at the first reservation, before anything is composed', async () => {
    const budget = 3 * FRACTIONAL_COPY - 1;
    const fixture = durableFixture(FRACTIONAL_FRAME);
    const ledger = policyFor(budget);
    mount(fixture);

    save(fixture, 'image/png');

    expect(await screen.findByText(/is too large to export on this device/i)).toBeInTheDocument();
    expect(composeDurableDocument).not.toHaveBeenCalled();
    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    await expectDrained(ledger, budget);
  });
});

describe('a growth that cannot be sized is refused without a new allocation', () => {
  it.each([
    ['a non-finite width', { x: 0, y: 0, width: Infinity, height: 160 }, {}, /not a valid image size/i],
    // The gate checks that a size is a size before it compares it with any limit: an infinite side is invalid, not "too wide".
    [
      'a non-finite width under a canvas side limit',
      { x: 0, y: 0, width: Infinity, height: 160 },
      { maxCanvasDimension: 150 },
      /not a valid image size/i,
    ],
    [
      'a non-finite height under a canvas side limit',
      { x: 0, y: 0, width: 200, height: Infinity },
      { maxCanvasDimension: 150 },
      /not a valid image size/i,
    ],
    [
      'a size whose bytes overflow',
      { x: Infinity, y: 0, width: 2 ** 40, height: 2 ** 40 },
      {},
      /its size cannot be represented/i,
    ],
  ] as const)('%s', async (_label, frame, limit, message) => {
    const budget = 1_000_000;
    const fixture = durableFixture(frame);
    const ledger = policyFor(budget, limit);
    mount(fixture);

    save(fixture, 'image/png');

    expect(await screen.findByText(message)).toBeInTheDocument();
    // Nothing was drawn or encoded, whatever was composed was handed back, and every byte is back.
    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    expectComposedWasReleased(fixture);
    await expectDrained(ledger, budget);
  });
});

describe("the browser's canvas limits apply to the grown size as well", () => {
  it.each([
    ['side', { maxCanvasDimension: 150 }, /150 pixels on a side/i],
    ['area', { maxCanvasPixels: 20_000 }, /more pixels than this browser can export/i],
  ] as const)(
    'a growth past the limit on the canvas %s is refused although the budget is ample',
    async (_label, limit, message) => {
      const budget = 1_000_000;
      const fixture = durableFixture(GROWN_FRAME);
      const ledger = policyFor(budget, limit);
      mount(fixture);

      save(fixture, 'image/png');

      // The UI size (100 x 80) is within the limit and was admitted; the real frame (200 x 160) is not.
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(renderExportCanvas).not.toHaveBeenCalled();
      expect(saveImageToDisk).not.toHaveBeenCalled();
      expectComposedWasReleased(fixture);
      await expectDrained(ledger, budget);
    }
  );
});

describe('the lease is held through the encode and returned on every exit', () => {
  it('a second Save while the first still encodes is refused by the real provider; the first releases once; a retry then succeeds', async () => {
    const budget = 3 * GROWN_COPY; // room for exactly one grown export
    const fixture = durableFixture(GROWN_FRAME);
    const ledger = policyFor(budget);
    let finishFirst!: () => void;
    const firstEncode = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    vi.mocked(saveImageToDisk).mockImplementationOnce(() => firstEncode);
    vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
    mount(fixture);

    save(fixture, 'image/png', 'first.png');
    try {
      await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
      expect(held(ledger, budget)).toBe(3 * GROWN_COPY);
      const firstCanvas = vi.mocked(saveImageToDisk).mock.calls[0]![0];
      const firstReservations = ledger.snapshot().openReservations;
      expect(firstCanvas).toMatchObject({ width: 200, height: 160 });

      // The second request goes through the real dialog and is refused before a reservation or composition.
      save(fixture, 'image/png', 'second.png');
      expect(
        await screen.findByText(/Save refused: another operation or unsettled physical memory holds the editor/i)
      ).toBeInTheDocument();
      expect(saveImageToDisk).toHaveBeenCalledTimes(1);
      expect(renderExportCanvas).toHaveBeenCalledTimes(1);
      expect(composeDurableDocument).toHaveBeenCalledTimes(1);
      expect(ledger.snapshot().openReservations).toBe(firstReservations);
      expect(held(ledger, budget)).toBe(3 * GROWN_COPY);
      expect(fixture.release).not.toHaveBeenCalled();
      expect(firstCanvas).toMatchObject({ width: 200, height: 160 });
      expect((screen.getByTestId('save-dialog-format-select') as HTMLSelectElement).value).toBe('image/png');
    } finally {
      // A diagnostic or assertion must never strand the first native encode or its policy.
      await act(async () => finishFirst());
      await expectDrained(ledger, budget);
    }
    expect(fixture.release).toHaveBeenCalledTimes(1);

    // The retry in the dialog that stayed open now fits.
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(2));
    await expectDrained(ledger, budget);
    expect(fixture.release).toHaveBeenCalledTimes(2);
  });

  it.each([
    // [what throws, how to arm it, the message, how many times the encoder has been called once the retry has encoded]
    ['the encoder', () => vi.mocked(saveImageToDisk).mockRejectedValueOnce(new Error('disk full')), /disk full/i, 2],
    [
      'the canvas render',
      () =>
        vi.mocked(renderExportCanvas).mockImplementationOnce(() => {
          throw new Error('canvas exploded');
        }),
      /canvas exploded/i,
      1,
    ],
  ] as const)(
    'a throw from %s after a successful reserve returns every byte, and the retry fits',
    async (_label, arm, message, encodesAfterRetry) => {
      const budget = 3 * GROWN_COPY;
      const fixture = durableFixture(GROWN_FRAME);
      const ledger = policyFor(budget);
      vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
      arm();
      mount(fixture);

      save(fixture, 'image/png');

      expect(await screen.findByText(message)).toBeInTheDocument();
      await expectDrained(ledger, budget);
      expect(fixture.release).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('save-dialog')).toBeInTheDocument();

      // Room for exactly one grown export: this only fits if the failed attempt really gave everything back.
      fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
      await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(encodesAfterRetry));
      await expectDrained(ledger, budget);
      expect(fixture.release).toHaveBeenCalledTimes(2);
    }
  );
});

describe('no growth is charged when the export stays at the admitted size', () => {
  it('a durable composition that falls back to the legacy records encodes the admitted size under the first reservation', async () => {
    const budget = 3 * COPY; // exactly the first admission; any growth charge would be refused
    const fixture = durableFixture(GROWN_FRAME);
    const ledger = policyFor(budget);
    const seen: Record<string, number> = {};
    vi.mocked(saveImageToDisk).mockImplementation(async (canvas) => {
      seen.atEncode = held(ledger, budget);
      seen.encodeWidth = canvas.width;
      seen.encodeHeight = canvas.height;
    });
    mount(fixture);
    vi.mocked(composeDurableDocument).mockRejectedValue(new Error('compose failed'));

    save(fixture, 'image/png');

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(seen.atEncode).toBe(3 * COPY);
    expect(seen).toMatchObject({ encodeWidth: 100, encodeHeight: 80 });
    expect(renderExportCanvas).toHaveBeenCalledExactlyOnceWith(expect.any(Object), UI_SIZE, GROWN_FRAME);
    await expectDrained(ledger, budget);
  });

  it('a legacy export (no durable store) is never charged the durable composition, at the first reservation or when the lease is checked', async () => {
    const budget = 3 * COPY; // canvases + encoder at the UI size and not one composition copy more
    const fixture = durableFixture({ x: 0, y: 0, width: UI_SIZE.width, height: UI_SIZE.height });
    const ledger = policyFor(budget, { compositorCopies: 2 });
    const seen: Record<string, number> = {};
    vi.mocked(saveImageToDisk).mockImplementation(async (canvas) => {
      seen.atEncode = held(ledger, budget);
      seen.encodeWidth = canvas.width;
      seen.encodeHeight = canvas.height;
    });
    mountLegacy();

    save(fixture, 'image/png');

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(seen.atEncode).toBe(3 * COPY);
    expect(seen).toMatchObject({ encodeWidth: 100, encodeHeight: 80 });
    expect(composeDurableDocument).not.toHaveBeenCalled();
    await expectDrained(ledger, budget);
  });
});
