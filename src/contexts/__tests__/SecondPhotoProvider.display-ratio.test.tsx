/**
 * Add Photo at a display ratio other than 1, and the staged canvases between publication and the screen. The admission
 * module, the ledger, the provider and the document surfaces are the real ones; only the two decode steps are faked.
 *
 * With the evidence reviewed at ratio 2 the three display canvases are staged at twice the photo's size in each
 * direction, so the transient term of the profile is 4 x 12 = 48 bytes per photo pixel instead of 12.
 */
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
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
import { publishDocumentSurfaces } from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import {
  installSecondPhotoDecodeEvidence,
  type SecondPhotoDecodeEvidence,
  type SecondPhotoDecodeProfile,
} from '../second-photo-open-admission.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus } from '../outgoing-photo-census.ts';
import { releaseWorkspaceCharge, workspaceChargeFor } from '../workspace-memory-charge.ts';

const SMALL = makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' });
const PHOTO_B = makeSyntheticPng({ width: 24, height: 18, pattern: 'noise', seed: 7 });
let photoASequence = 0;
let photoAId = 'photo-a-0';
/** The size of B after a quarter turn. */
const TALL = makeSyntheticPng({ width: 18, height: 24, pattern: 'noise', seed: 7 });
const PIXELS = PHOTO_B.width * PHOTO_B.height;
const RETAINED = 4 * PIXELS;
/** Four canvases at ratio 2, for each decoded pixel. */
const SURFACE_BYTES = 16 * 4;
const PEAK = (4 + SURFACE_BYTES) * PIXELS;

const RUNTIME: QualificationRuntime = {
  browserName: 'chromium',
  browserVersion: '131.0.0.0',
  build: 'ph-test-build-1',
  backend: 'webgl2',
  decoderPath: 'blob-url-image',
};
const PHASES = ['decode', 'surface-stage', 'document-publication', 'retained-workspace'];
const PROFILE: SecondPhotoDecodeProfile = {
  devicePixelRatio: 2,
  format: 'png',
  qualification: 'measured',
  measurementRef: 'run-0001',
  phases: PHASES,
  terms: [
    { name: 'bitmap', kind: 'retained', perPixel: 4, perEncodedByte: 0, fixed: 0, fromPhase: 0, toPhase: 3 },
    {
      name: 'surfaces',
      kind: 'transient',
      perPixel: SURFACE_BYTES,
      perEncodedByte: 0,
      fixed: 0,
      fromPhase: 1,
      toPhase: 2,
    },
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

/** Evidence reviewed at a display ratio of 2, with an envelope as large as the measured fixtures allow. */
function reviewedEvidence(fixtures: SyntheticPng[] = [SMALL, PHOTO_B]) {
  const receipts = fixtures.map(receipt);
  const encoded = fixtures.map((fixture) => fixture.encodedBytes);
  return {
    profile: PROFILE,
    receipts,
    qualification: {
      schema: QUALIFICATION_SCHEMA,
      profileDigest: profileDigest(PROFILE),
      measurementRef: 'run-0001',
      receiptDigests: receipts.map(receiptDigest),
      runtime: RUNTIME,
      envelope: {
        format: 'png',
        maxWidth: Math.max(...fixtures.map((fixture) => fixture.width)),
        maxHeight: Math.max(...fixtures.map((fixture) => fixture.height)),
        minPixels: SMALL.width * SMALL.height,
        maxPixels: PIXELS,
        minEncodedBytes: Math.min(...encoded),
        maxEncodedBytes: Math.max(...encoded),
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
let openDocumentIds: () => readonly string[] = () => [];
let outgoingAtPick = { photoBytes: 0, workspaceBytes: 0, totalBytes: 0 };
let budgetAtPick = PEAK;
/** Whether the Editor puts the staged canvases on screen; a layout effect that never runs is simulated by turning it off. */
let publishSurfaces = true;

/** The part of Main that owns the display canvases: the same surfaces, published from the same effect. */
function Editor() {
  const [current, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const secondPhoto = useSecondPhotoOpen();
  const { canvasRef, toolOverlayRef, rectOverlayRef, documentId } = current;
  const [surfacesMounted, setSurfacesMounted] = useState(true);
  useLayoutEffect(() => {
    store = current;
  });
  useLayoutEffect(() => {
    openDocumentIds = () => owner.workspace.getSnapshot().sessions.map((session) => session.data.documentId);
  });
  useLayoutEffect(() => {
    beforeSurfaces(documentId);
    if (publishSurfaces) publishDocumentSurfaces(canvasRef, documentId);
  }, [canvasRef, documentId]);
  return (
    <>
      {surfacesMounted && (
        <>
          <DocumentSurface surfaceRef={canvasRef} data-testid="canvas" />
          <DocumentSurface surfaceRef={toolOverlayRef} data-testid="tool-overlay" />
          <DocumentSurface surfaceRef={rectOverlayRef} data-testid="rect-overlay" />
        </>
      )}
      <button onClick={() => setSurfacesMounted(false)}>Remove surfaces</button>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: photoA() })}>Seed A</button>
      <button onClick={() => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true })}>Mark A dirty</button>
      <button onClick={secondPhoto.openPicker}>Add Photo</button>
      <WorkspaceCarousel />
    </>
  );
}

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Add Photo reviewed at a display ratio of 2', () => {
  let ledger: WorkspaceMemoryLedger;
  let observed: unknown;
  let bitmapClose: ReturnType<typeof vi.fn>;

  const setRatio = (ratio: unknown) =>
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: ratio });
  const free = () => ledger.snapshot().availableBytes;
  const bitmapB = () =>
    ({ width: PHOTO_B.width, height: PHOTO_B.height, close: bitmapClose }) as unknown as ImageBitmap;
  const turnedB = () => ({ width: TALL.width, height: TALL.height, close: bitmapClose }) as unknown as ImageBitmap;
  const decodedB = () => ({ fileName: 'photo.png', image: document.createElement('img') });

  function install(budget: number) {
    ledger = new WorkspaceMemoryLedger(budget);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  }

  function censusOpenPhoto() {
    const census = takeOutgoingPhotoCensus({ store, registry: getAssetRegistry(), openDocumentIds });
    if (!census.ok) throw new Error(`The test photo could not be counted: ${census.reason} ${census.detail}`);
    const sum = (bytes: Readonly<Record<string, number>>) =>
      Object.values(bytes).reduce((total, size) => total + size, 0);
    const photoBytes = sum(census.totals.photo);
    const workspaceBytes = sum(census.totals.workspace);
    return { photoBytes, workspaceBytes, totalBytes: photoBytes + workspaceBytes + census.displayBytes };
  }

  function availableAfterPublishedPhoto() {
    const displayBytes = workspaceChargeFor({ store }, ledger).displayBytes;
    return budgetAtPick - outgoingAtPick.photoBytes - outgoingAtPick.workspaceBytes - RETAINED - displayBytes;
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
  function start() {
    render(
      <StoreProvider>
        <WorkspaceProvider>
          <SecondPhotoProvider>
            <Editor />
          </SecondPhotoProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark A dirty' }));
    const live = store.getCurrentState();
    before = { history: live.history, layers: live.layers, canvas: store.canvasRef.current };
    outgoingAtPick = censusOpenPhoto();
    budgetAtPick = outgoingAtPick.totalBytes + PEAK;
    install(budgetAtPick);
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
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
    setRatio(2);
    publishSurfaces = true;
    observed = { ...RUNTIME };
    beforeSurfaces = () => undefined;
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
    cleanup();
    const registry = getAssetRegistry();
    const documents = new Set(openDocumentIds());
    if (store) documents.add(store.getCurrentState().documentId);
    for (const documentId of documents) registry.disposeDocument(documentId);
    if (store) releaseWorkspaceCharge({ store });
    openDocumentIds = () => [];
    setExportMemoryPolicy(null);
    vi.restoreAllMocks();
    installSecondPhotoDecodeEvidence(null);
    setRatio(1);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('admits the photo, stages the canvases at the reviewed ratio, and charges the reviewed peak while decoding', async () => {
    const decode = held<ReturnType<typeof decodedB>>();
    vi.mocked(loadDocumentFile).mockReturnValueOnce(decode.promise);
    start();
    pick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    expect(free()).toBe(0);

    await act(async () => decode.resolve(decodedB()));
    await screen.findByRole('tab', { name: 'b.png' });
    expect(free()).toBe(availableAfterPublishedPhoto());
    // The three display canvases hold two backing pixels each way per photo pixel: what the 48 bytes of the profile are.
    for (const canvas of [store.canvasRef.current, store.toolOverlayRef.current, store.rectOverlayRef.current]) {
      expect(canvas).toMatchObject({ width: 2 * PHOTO_B.width, height: 2 * PHOTO_B.height });
    }
  });

  it('refuses the same photo on a display of ratio 1 or 3 before decoding, and keeps A', async () => {
    for (const ratio of [1, 3]) {
      setRatio(ratio);
      start();
      pick();
      await expectRefusedBeforeDecode();
      cleanup();
      vi.mocked(loadDocumentFile).mockClear();
    }
  });

  it.each<[string, () => object]>([
    ['beside the profile', () => ({ ...reviewedEvidence(), devicePixelRatio: 1 })],
    [
      'inside the profile',
      () => {
        const evidence = reviewedEvidence();
        return { ...evidence, profile: { ...evidence.profile, devicePixelRatio: 1 } };
      },
    ],
  ])('refuses the ratio 2 measurement relabelled %s as ratio 1 on a ratio 1 display', async (_where, relabelled) => {
    installSecondPhotoDecodeEvidence(relabelled() as SecondPhotoDecodeEvidence, () => observed as QualificationRuntime);
    setRatio(1);
    start();
    pick();
    await expectRefusedBeforeDecode();
  });

  it('refuses a photo that decodes turned out of the reviewed envelope before staging it, and admits a retry', async () => {
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(turnedB());
    start();
    const create = vi.spyOn(document, 'createElement');
    pick();
    expect(await screen.findByRole('status')).toHaveTextContent('turned');
    expect(create.mock.calls.filter(([tag]) => tag === 'canvas')).toEqual([]);
    expectAUntouched();
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    expect(free()).toBe(budgetAtPick);

    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(free()).toBe(availableAfterPublishedPhoto());
  });

  it('admits a photo that decodes turned but stays inside the reviewed envelope', async () => {
    installSecondPhotoDecodeEvidence(reviewedEvidence([SMALL, PHOTO_B, TALL]), () => observed as QualificationRuntime);
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce(turnedB());
    start();
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(store.canvasRef.current).toMatchObject({ width: 2 * TALL.width, height: 2 * TALL.height });
    expect(free()).toBe(availableAfterPublishedPhoto());
  });

  it('publishes the canvases it staged even when the ratio changes before the layout effect, and keeps the charge it made', async () => {
    start();
    beforeSurfaces = () => setRatio(3);
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    // Nothing is resized to the new ratio here, so nothing is charged beyond what was reserved.
    expect(store.canvasRef.current).toMatchObject({ width: 2 * PHOTO_B.width, height: 2 * PHOTO_B.height });
    expect(free()).toBe(availableAfterPublishedPhoto());
  });

  it('keeps the scratch charged while the staged canvases are not on screen, and frees it when their owners are removed', async () => {
    start();
    publishSurfaces = false;
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    // The photo is published but its canvases never were: the transient charge is still held.
    expect(free()).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove surfaces' }));
    await waitFor(() => expect(free()).toBe(availableAfterPublishedPhoto()));
  });

  it('frees the scratch and the staged canvases at once when the workspace refuses the photo, and admits a retry', async () => {
    const decode = held<ReturnType<typeof decodedB>>();
    vi.mocked(loadDocumentFile).mockReturnValueOnce(decode.promise);
    start();
    pick();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalled());
    // An edit opens while the photo decodes: the workspace refuses to add one after the canvases were staged.
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    await act(async () => decode.resolve(decodedB()));
    await screen.findByRole('status');
    expect(screen.getByRole('status')).toHaveTextContent('Finish the current edit');
    expectAUntouched();
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    expect(free()).toBe(budgetAtPick);

    resetDocumentGestures();
    pick();
    await screen.findByRole('tab', { name: 'b.png' });
    expect(free()).toBe(availableAfterPublishedPhoto());
    expect(store.canvasRef.current).toMatchObject({ width: 2 * PHOTO_B.width, height: 2 * PHOTO_B.height });
  });
});
