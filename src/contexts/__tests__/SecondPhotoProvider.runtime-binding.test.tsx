import { pageView } from '../open-physical-scope.ts';
/**
 * PEWORK-1456: Add Photo through the real admission module, qualification, provider, ledger and document surfaces. Only
 * the two decode steps are held or faked. The reviewed evidence was measured at device pixel ratio 1.
 *
 * The profile keeps 4 bytes per pixel (the bitmap) and peaks at 16: the bitmap and three display canvases at ratio 1.
 */
import { Component, useLayoutEffect, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});

import { WorkspaceMemoryLedger, type Reservation } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  QUALIFICATION_SCHEMA,
  profileDigest,
  receiptDigest,
  type QualificationRuntime,
} from '../../engine/memory/decode-profile-qualification.ts';
import { RECEIPT_SCHEMA } from '../../engine/memory/decoder-measurement-receipt.ts';
import { makeSyntheticPng, type SyntheticPng } from '../../engine/memory/decoder-qualification-fixture.ts';
import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import WorkspaceCarousel from '../../components/PhotoCarousel/WorkspaceCarousel.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus } from '../outgoing-photo-census.ts';
import { releaseWorkspaceCharge, workspaceChargeFor } from '../workspace-memory-charge.ts';
import { publishDocumentSurfaces } from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { installSecondPhotoDecodeEvidence, type SecondPhotoDecodeProfile } from '../second-photo-open-admission.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

const SMALL = makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' });
const PHOTO_B = makeSyntheticPng({ width: 24, height: 18, pattern: 'noise', seed: 7 });
let photoASequence = 0;
let photoAId = 'photo-a-0';
const PIXELS = PHOTO_B.width * PHOTO_B.height;
const RETAINED = 4 * PIXELS;
/** The bitmap and four canvases at ratio 1. */
const PEAK = 20 * PIXELS;

const RUNTIME: QualificationRuntime = {
  browserName: 'chromium',
  browserVersion: '131.0.0.0',
  build: 'ph-test-build-1',
  backend: 'webgl2',
  decoderPath: 'blob-url-image',
};
const PHASES = ['decode', 'surface-stage', 'document-publication', 'retained-workspace'];
const PROFILE: SecondPhotoDecodeProfile = {
  devicePixelRatio: 1,
  format: 'png',
  qualification: 'measured',
  measurementRef: 'run-0001',
  phases: PHASES,
  terms: [
    { name: 'bitmap', kind: 'retained', perPixel: 4, perEncodedByte: 0, fixed: 0, fromPhase: 0, toPhase: 3 },
    { name: 'surfaces', kind: 'transient', perPixel: 16, perEncodedByte: 0, fixed: 0, fromPhase: 1, toPhase: 2 },
  ],
};

const receipt = (fixture: SyntheticPng) => ({
  schema: RECEIPT_SCHEMA,
  kind: 'browser-measurement',
  fixture: {
    fixtureId: fixture.fixtureId,
    format: 'png',
    width: fixture.width,
    height: fixture.height,
    encodedBytes: fixture.encodedBytes,
    rgba8FloorBytes: fixture.rgba8FloorBytes,
    fingerprint: fixture.fingerprint,
  },
  environment: {
    browser: { name: RUNTIME.browserName, version: RUNTIME.browserVersion },
    build: RUNTIME.build,
    backend: RUNTIME.backend,
    decoderPath: RUNTIME.decoderPath,
  },
  phases: PHASES.map((name, i) => ({ name, startMarker: `mark-${i}`, endMarker: `mark-${i + 1}` })),
  metrics: [{ name: 'resident', scope: 'process', unit: 'bytes', source: 'test' }],
  repetitions: 2,
  runs: [1, 2].map((run) => ({
    run,
    observations: PHASES.map((phase) => ({ phase, metric: 'resident', value: 1000 * run })),
  })),
  unobserved: [{ allocation: 'GPU upload copy', reason: 'no GPU counter available' }],
  claims: { browserPeak: true },
  provenance: { tool: 'test', runId: 'run-0001', collectedAt: '2026-12-13T09:30:00.000Z' },
});

/** Evidence that also declares a matching runtime, as an installer could: that declaration must never count. */
function reviewedEvidence() {
  const receipts = [receipt(SMALL), receipt(PHOTO_B)];
  return {
    profile: PROFILE,
    receipts,
    runtime: RUNTIME,
    qualification: {
      schema: QUALIFICATION_SCHEMA,
      profileDigest: profileDigest(PROFILE),
      measurementRef: 'run-0001',
      receiptDigests: receipts.map(receiptDigest),
      runtime: RUNTIME,
      envelope: {
        format: 'png',
        maxWidth: PHOTO_B.width,
        maxHeight: PHOTO_B.height,
        minPixels: SMALL.width * SMALL.height,
        maxPixels: PIXELS,
        minEncodedBytes: Math.min(SMALL.encodedBytes, PHOTO_B.encodedBytes),
        maxEncodedBytes: Math.max(SMALL.encodedBytes, PHOTO_B.encodedBytes),
        animated: false,
      },
      requiredPhases: PHASES,
      requiredMetrics: [{ name: 'resident', scope: 'process' }],
      minRepetitions: 2,
      minDistinctFixtures: 2,
      claimsUpperBound: true,
      review: { reviewer: 'reviewer@example.test', reviewedAt: '2026-12-13T10:00:00.000Z' },
    },
  } as const;
}

const SIZE_A = { width: 4, height: 3 };
function photoA() {
  const frame = { x: 0, y: 0, ...SIZE_A };
  const layer = createMockLayer({ id: 'a-base', name: 'a.png', order: 0, isBedrock: true, pos: frame });
  const layers = { [layer.id]: layer };
  return {
    documentId: photoAId,
    history: [
      {
        id: 'a-open',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: SIZE_A, frame },
      },
    ],
    updates: {
      fileName: 'a.png',
      totalSize: SIZE_A,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  } satisfies Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
}

let store: ReturnType<typeof useStore>[0];
let beforeSurfaces: (documentId: string) => void;
let seededClipboard: HTMLCanvasElement | null = null;
let openDocumentIds: () => readonly string[] = () => [];

/** The part of Main that owns the display canvases: the same surfaces, published from the same effect. */
function Editor() {
  const [current, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const secondPhoto = useSecondPhotoOpen();
  const { canvasRef, toolOverlayRef, rectOverlayRef, documentId } = current;
  useLayoutEffect(() => {
    store = current;
  });
  useLayoutEffect(() => {
    openDocumentIds = () => owner.workspace.getSnapshot().sessions.map((session) => session.data.documentId);
  });
  useLayoutEffect(() => {
    beforeSurfaces(documentId);
    publishDocumentSurfaces(canvasRef, documentId);
  }, [canvasRef, documentId]);
  return (
    <>
      <DocumentSurface surfaceRef={canvasRef} data-testid="canvas" />
      <DocumentSurface surfaceRef={toolOverlayRef} data-testid="tool-overlay" />
      <DocumentSurface surfaceRef={rectOverlayRef} data-testid="rect-overlay" />
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() })}>Seed A</button>
      <button onClick={() => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true })}>Mark A dirty</button>
      <button
        onClick={() => {
          const bitmap = document.createElement('canvas');
          bitmap.width = 3;
          bitmap.height = 2;
          seededClipboard = bitmap;
          dispatch({
            type: 'SET_SELECTION_CLIPBOARD',
            payload: {
              bitmap,
              copiedAt: 123,
              name: 'workspace copy',
              sourceSelectionId: 'selection-copy',
              pos: { x: 0, y: 0, width: 3, height: 2 },
            },
          });
        }}
      >
        Seed clipboard
      </button>
      <button onClick={() => dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: null })}>Clear clipboard</button>
      <button onClick={secondPhoto.openPicker}>Add Photo</button>
      <WorkspaceCarousel />
    </>
  );
}

/** Unmounts the editor when it throws, and leaves the providers alone. */
class CrashScreen extends Component<{ children: ReactNode }> {
  state = { crashed: false };
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  render() {
    return this.state.crashed ? 'Editor crashed' : this.props.children;
  }
}

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Add Photo bound to the live runtime', () => {
  let ledger: WorkspaceMemoryLedger;
  let observed: unknown;
  let bitmapClose: ReturnType<typeof vi.fn>;

  const setRatio = (ratio: unknown) =>
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: ratio });
  const free = () => ledger.snapshot().availableBytes;
  const bitmapB = () =>
    ({ width: PHOTO_B.width, height: PHOTO_B.height, close: bitmapClose }) as unknown as ImageBitmap;
  const decodedB = () => ({ fileName: 'photo.png', image: document.createElement('img') });

  let reservations: Reservation[];
  function install(budget: number) {
    ledger = new WorkspaceMemoryLedger(budget);
    const reserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...args) => {
      const result = reserve(...args);
      if (result.ok) reservations.push(result.reservation);
      return result;
    });
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  }

  function outgoingCharge() {
    const census = takeOutgoingPhotoCensus({ store, registry: getAssetRegistry(), openDocumentIds });
    if (!census.ok) throw new Error(`The test photo could not be counted: ${census.reason} ${census.detail}`);
    const sum = (value: Record<string, number>) => Object.values(value).reduce((total, bytes) => total + bytes, 0);
    const photoBytes = sum(census.totals.photo);
    const workspaceBytes = sum(census.totals.workspace);
    return {
      photoBytes,
      workspaceBytes,
      totalBytes: photoBytes + workspaceBytes + census.displayBytes,
    };
  }

  function expectBothPhotoCharges(outgoing: { photoBytes: number }) {
    const displayBytes = workspaceChargeFor({ store }, ledger).displayBytes;
    expect(ledger.snapshot().liveBytes).toBeGreaterThanOrEqual(outgoing.photoBytes + RETAINED + displayBytes);
  }

  function fileB(header?: Promise<void>) {
    const file = new File([new Uint8Array(PHOTO_B.bytes)], 'b.png', { type: 'image/png' });
    if (header) {
      const slice = file.slice.bind(file);
      file.slice = (...range) => {
        const part = slice(...range);
        const read = part.arrayBuffer.bind(part);
        part.arrayBuffer = () => header.then(read);
        return part;
      };
    }
    return file;
  }

  function pick(file = fileB()) {
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    fireEvent.change(screen.getByTestId('second-photo-file-input'), { target: { files: [file] } });
  }

  let before: { history: unknown; layers: unknown; canvas: HTMLCanvasElement | null };
  function start(withClipboard = false) {
    const view = render(
      <StoreProvider>
        <WorkspaceProvider>
          <SecondPhotoProvider>
            <CrashScreen>
              <Editor />
            </CrashScreen>
          </SecondPhotoProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark A dirty' }));
    if (withClipboard) fireEvent.click(screen.getByRole('button', { name: 'Seed clipboard' }));
    const live = store.getCurrentState();
    before = { history: live.history, layers: live.layers, canvas: store.canvasRef.current };
    const outgoing = outgoingCharge();
    expect(outgoing.photoBytes).toBeGreaterThan(0);
    install(outgoing.totalBytes + PEAK);
    return { outgoing, budget: outgoing.totalBytes + PEAK, view };
  }

  function expectAUntouched() {
    const live = store.getCurrentState();
    expect(live.documentId).toBe(photoAId);
    expect(live.hasUnsavedChanges).toBe(true);
    expect(live.history).toBe(before.history);
    expect(live.layers).toBe(before.layers);
    expect(store.canvasRef.current).toBe(before.canvas);
    expect(screen.queryByRole('tab', { name: 'b.png' })).toBeNull();
  }

  async function expectRefusedBeforeDecode() {
    await screen.findByRole('status');
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({ availableBytes: ledger.snapshot().budgetBytes, openReservations: 0 });
    expectAUntouched();
  }

  beforeEach(() => {
    photoAId = `photo-a-${++photoASequence}`;
    seededClipboard = null;
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
    setRatio(1);
    observed = { ...RUNTIME };
    beforeSurfaces = () => undefined;
    openDocumentIds = () => [];
    reservations = [];
    install(PEAK);
    installSecondPhotoDecodeEvidence(reviewedEvidence(), () => observed as QualificationRuntime);
    bitmapClose = vi.fn();
    vi.mocked(loadDocumentFile).mockReset();
    vi.mocked(loadDocumentFile).mockImplementation(async () => decodedB());
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmapB())
    );
  });

  afterEach(() => {
    // A test may end with a charge kept on purpose; the next policy needs an idle ledger.
    for (const reservation of reservations) if (reservation.state === 'pending') reservation.fail();
    const registry = getAssetRegistry();
    const documents = new Set(openDocumentIds());
    if (store) documents.add(store.getCurrentState().documentId);
    for (const documentId of documents) registry.disposeDocument(documentId);
    if (store) releaseWorkspaceCharge({ store });
    setExportMemoryPolicy(null);
    openDocumentIds = () => [];
    vi.restoreAllMocks();
    installSecondPhotoDecodeEvidence(null);
    setRatio(1);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('charges A plus the reviewed peak while decoding, then retains both photos after publication', async () => {
    const decode = held<ReturnType<typeof decodedB>>();
    vi.mocked(loadDocumentFile).mockReturnValueOnce(decode.promise);
    const { outgoing, budget } = start();
    pick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    expect(free()).toBe(0);

    await act(async () => decode.resolve(decodedB()));
    await screen.findByRole('tab', { name: 'b.png' });
    expect(ledger.snapshot().openReservations).toBe(0);
    expectBothPhotoCharges(outgoing);
    expect(free()).toBeLessThan(budget - RETAINED);
    expect(store.canvasRef.current).toMatchObject({ width: PHOTO_B.width, height: PHOTO_B.height });
  });

  /** A and B are both held, then the whole editor goes away. Nothing releases anything on the test's behalf. */
  async function unmountWithBothPhotos(withClipboard: boolean) {
    const { outgoing, budget, view } = start(withClipboard);
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expectBothPhotoCharges(outgoing);
    expect(ledger.snapshot().openReservations).toBe(0);
    if (withClipboard) {
      expect(outgoing.workspaceBytes).toBeGreaterThan(0);
      fireEvent.click(screen.getByRole('button', { name: 'Clear clipboard' }));
      expect(store.getCurrentState().selectionClipboard).toBeNull();
      // The fixture owns this canvas (no document or cache shares it), so emptying it is its physical release.
      seededClipboard!.width = 0;
      seededClipboard!.height = 0;
    }
    view.unmount();
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    // Asked, not retried: a retry here could itself settle the debt whose absence the ledger is about to show.
    expect(pageView().hasUnsettledMemory()).toBe(false);
    ledger.assertConsistent();
    return { outgoing, budget };
  }

  const nothingHeld = (budget: number) => ({
    availableBytes: budget,
    liveBytes: 0,
    liveAllocations: 0,
    openReservations: 0,
    headroomBytes: 0,
  });

  it('returns every charge when the editor unmounts with nothing on the clipboard', async () => {
    const { budget } = await unmountWithBothPhotos(false);
    expect(ledger.snapshot()).toMatchObject(nothingHeld(budget));
  });

  // PEWORK-2023: production never calls releaseWorkspaceCharge, so the workspace's holder outlives the editor.
  it('PEWORK-2023, as it is today: a cleared clipboard stays charged after unmount until the dead Store is released', async () => {
    const { outgoing, budget } = await unmountWithBothPhotos(true);
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: outgoing.workspaceBytes,
      liveAllocations: 2,
      openReservations: 0,
      headroomBytes: 0,
    });
    releaseWorkspaceCharge({ store });
    expect(ledger.snapshot()).toMatchObject(nothingHeld(budget));
  });

  // Turns red when the leak is fixed: then make this an ordinary test and delete the one above.
  it.fails('PEWORK-2023: a cleared clipboard is not charged once the editor has unmounted', async () => {
    const { budget } = await unmountWithBothPhotos(true);
    expect(ledger.snapshot()).toMatchObject(nothingHeld(budget));
  });

  it('refuses a photo one byte over the budget before decoding it', async () => {
    start();
    install(outgoingCharge().totalBytes + PEAK - 1);
    pick();
    await expectRefusedBeforeDecode();
    expect(screen.getByRole('status')).toHaveTextContent('not enough memory');
  });

  it.each(['browserName', 'browserVersion', 'build', 'backend', 'decoderPath'] as const)(
    'refuses before decoding when the live %s is not the reviewed one',
    async (field) => {
      observed = { ...RUNTIME, [field]: `${RUNTIME[field]}-other` };
      start();
      pick();
      await expectRefusedBeforeDecode();
      expect(screen.getByRole('status')).toHaveTextContent(field);
    }
  );

  it.each<[string, () => void]>([
    ['no observer is installed', () => installSecondPhotoDecodeEvidence(reviewedEvidence())],
    ['the observer knows nothing', () => (observed = null)],
    ['a field is unknown', () => (observed = { ...RUNTIME, build: 'unknown' })],
    [
      'the observer throws',
      () =>
        installSecondPhotoDecodeEvidence(reviewedEvidence(), () => {
          throw new Error('no runtime');
        }),
    ],
    ['the pixel ratio is not a number', () => setRatio(Number.NaN)],
    ['the pixel ratio is absent', () => setRatio(undefined)],
  ])('refuses before decoding when %s, whatever the evidence declares', async (_when, arrange) => {
    arrange();
    start();
    pick();
    await expectRefusedBeforeDecode();
  });

  it('refuses a profile reviewed at ratio 1 on a ratio 2 display', async () => {
    setRatio(2);
    start();
    pick();
    await expectRefusedBeforeDecode();
    expect(screen.getByRole('status')).toHaveTextContent('pixel ratio');
  });

  it.each<[string, () => void]>([
    ['pixel ratio', () => setRatio(2)],
    ['backend', () => (observed = { ...RUNTIME, backend: 'software' })],
  ])('refuses when the %s changes while the header is read', async (_what, change) => {
    const header = held<void>();
    start();
    pick(fileB(header.promise));
    change();
    await act(async () => header.resolve());
    await expectRefusedBeforeDecode();
  });

  it.each(['file decode', 'bitmap'])(
    'keeps A when the ratio changes during the %s, and admits a retry after the drain',
    async (step) => {
      const decode = held<ReturnType<typeof decodedB>>();
      const bitmap = held<ImageBitmap>();
      vi.mocked(loadDocumentFile).mockReturnValueOnce(decode.promise);
      if (step === 'bitmap') vi.mocked(globalThis.createImageBitmap).mockReturnValueOnce(bitmap.promise);
      const { outgoing, budget } = start();
      const stage = vi.spyOn(document, 'createElement');
      pick();
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
      if (step === 'file decode') setRatio(2);
      const image = decodedB();
      stage.mockClear();
      await act(async () => decode.resolve(image));
      if (step === 'bitmap') {
        await waitFor(() => expect(globalThis.createImageBitmap).toHaveBeenCalled());
        setRatio(2);
        // Refusing is not draining: the decoder is still at work.
        expect(ledger.snapshot().unmaterializedBytes + ledger.snapshot().headroomBytes).toBe(PEAK);
        await act(async () => bitmap.resolve(bitmapB()));
      }

      await screen.findByRole('status');
      expect(stage.mock.calls.filter(([tag]) => tag === 'canvas')).toEqual([]);
      expect(globalThis.createImageBitmap).toHaveBeenCalledTimes(step === 'bitmap' ? 1 : 0);
      expect(bitmapClose).toHaveBeenCalledTimes(step === 'bitmap' ? 1 : 0);
      expectAUntouched();
      expect(free()).toBe(budget);

      // The budget fits one photo exactly, so a retry proves that nothing of the first try is still charged.
      setRatio(1);
      pick();
      await screen.findByRole('tab', { name: 'b.png' });
      expectBothPhotoCharges(outgoing);
    }
  );

  it('keeps the peak charged until the staged canvases are on screen', async () => {
    const freeBeforeSurfaces: number[] = [];
    const scratchBeforeSurfaces: number[] = [];
    const { outgoing, budget } = start();
    beforeSurfaces = () => {
      freeBeforeSurfaces.push(free());
      scratchBeforeSurfaces.push(ledger.snapshot().headroomBytes);
    };
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(freeBeforeSurfaces).toHaveLength(1);
    expect(scratchBeforeSurfaces).toEqual([PEAK - RETAINED]);
    expect(ledger.snapshot().headroomBytes).toBe(0);
    expectBothPhotoCharges(outgoing);
    expect(free()).toBeLessThan(budget - RETAINED);
  });

  /** Fail only retirement writes, and restore the actual setter for the settlement control. */
  function refuseRelease(canvas: HTMLCanvasElement) {
    const nativeWidth = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: () => nativeWidth.get!.call(canvas),
      set: (value: number) => {
        if (value === 0) throw new Error('release refused');
        nativeWidth.set!.call(canvas, value);
      },
    });
    return () => Reflect.deleteProperty(canvas, 'width');
  }

  it('frees the outgoing canvases and refuses a third photo before decoding it', async () => {
    const { outgoing, budget } = start();
    const outgoingCanvases = [store.canvasRef.current!, store.toolOverlayRef.current!, store.rectOverlayRef.current!];
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(outgoingCanvases.map(({ width, height }) => [width, height])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expectBothPhotoCharges(outgoing);
    pick();
    await screen.findByRole('status');
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(store.getCurrentState().documentId).not.toBe(photoAId);
    expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    expect(free()).toBeLessThan(budget);
  });

  it('keeps the scratch charged when an outgoing canvas cannot be freed, and shows the photo', async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { budget } = start();
    const restore = refuseRelease(store.toolOverlayRef.current!);
    try {
      pick();
      await screen.findByRole('tab', { name: 'b.png' });
      expect(ledger.snapshot().headroomBytes).toBe(PEAK - RETAINED);
      expect(reported).toHaveBeenCalled();
    } finally {
      restore();
    }
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(ledger.snapshot().headroomBytes).toBe(0);
    expect(free()).toBeLessThan(budget);
  });

  it('keeps the scratch charged when staging fails and a staged canvas cannot be freed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { budget } = start();
    const create = document.createElement.bind(document);
    let canvases = 0;
    const restores: (() => boolean)[] = [];
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const element = create(tag);
      if (tag !== 'canvas') return element;
      canvases += 1;
      if (canvases === 2) throw new Error('no second canvas');
      element.setAttribute('width', String(PHOTO_B.width));
      restores.push(refuseRelease(element as HTMLCanvasElement));
      return element;
    });
    pick();
    expect(await screen.findByRole('status')).toHaveTextContent('no second canvas');
    expectAUntouched();
    // The bitmap was closed and its charge returned; the canvases are the rest of the peak.
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    expect(free()).toBeLessThan(budget);
    for (const restore of restores) restore();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(free()).toBe(budget);
  });

  it('gives the scratch back when the editor goes away before the staged canvases are shown', async () => {
    const { outgoing, budget } = start();
    const freeBeforeSurfaces: number[] = [];
    const scratchBeforeSurfaces: number[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The first layout effect of the commit that would show them takes the editor down instead.
    beforeSurfaces = () => {
      freeBeforeSurfaces.push(free());
      scratchBeforeSurfaces.push(ledger.snapshot().headroomBytes);
      throw new Error('editor crashed');
    };
    pick();
    await screen.findByText('Editor crashed');
    expect(freeBeforeSurfaces).toHaveLength(1);
    expect(scratchBeforeSurfaces).toEqual([PEAK - RETAINED]);
    await waitFor(() => expect(reservations.map(({ state }) => state)).not.toContain('pending'));
    expectBothPhotoCharges(outgoing);
    expect(free()).toBeLessThan(budget - RETAINED);
  });

  it('gives the scratch back once when the ratio changes between staging and the layout effect', async () => {
    const { outgoing, budget } = start();
    const freeBeforeSurfaces: number[] = [];
    const scratchBeforeSurfaces: number[] = [];
    beforeSurfaces = () => {
      freeBeforeSurfaces.push(free());
      scratchBeforeSurfaces.push(ledger.snapshot().headroomBytes);
      setRatio(2);
    };
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(freeBeforeSurfaces).toHaveLength(1);
    expect(scratchBeforeSurfaces).toEqual([PEAK - RETAINED]);
    expectBothPhotoCharges(outgoing);
    expect(free()).toBeLessThan(budget - RETAINED);
  });
});
