/**
 * TRIPWIRE for an open defect in how a rolled-back admission leaves the display entry (PEWORK-577). The `it.fails` below
 * passes while the defect is open and starts failing when it is fixed: then remove the `.fails` and keep the test as the
 * regression test.
 *
 * REAL: the store, the asset registry, the census, the second-photo admission and a `WorkspaceMemoryLedger`. `ImageBitmap`
 * is stood in for, because jsdom has none.
 *
 * The display entry is a high watermark over the open photos: it shrinks once a photo that held it up is disposed. A rolled-back
 * admission takes the release it tied to the outgoing photo off that photo, but it leaves the size it noted for the photo
 * in the workspace's holder when the workspace is still charging (an earlier admission was committed). With no other
 * watcher on the photo, its disposal then no longer lets the entry shrink, and the entry stays at that photo's canvas size
 * until the whole workspace is released. Before the release was taken off, the photo's disposal removed the size.
 *
 * Nothing in production passes an outgoing photo yet, and the route is off by default.
 *
 * Fails (as an expected failure) if: after the photo that was admitted and rolled back is disposed and the canvases are
 * empty, the ledger still holds the display entry of that photo's canvases.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

/** The profile judgement has its own suite; here it only has to grant B a known charge. */
vi.mock('../../engine/memory/decode-profile-qualification.ts', () => ({
  qualifyDecodePlan: () => ({
    kind: 'qualified',
    plan: {
      finalBytes: 24,
      rgba8FloorBytes: 24,
      peakExtraBytes: 100,
      phases: [{ phase: 'surface-stage', bytes: 124 }],
    },
  }),
}));

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { QualificationRuntime } from '../../engine/memory/decode-profile-qualification.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, type ActionType } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { captureDocumentSlice, type DocumentSlice } from '../document-slice.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import type { BitmapSource } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';
import type { OutgoingPhoto } from '../outgoing-photo-admission.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import {
  installSecondPhotoDecodeEvidence,
  reserveSecondPhotoOpen,
  type SecondPhotoDecodeEvidence,
} from '../second-photo-open-admission.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { rechargeWorkspaceDisplay, releaseWorkspaceCharge } from '../workspace-memory-charge.ts';

/**
 * Directed checks of the workspace's display entry and the cleanup around it, on the real store, asset registry, census
 * and ledger. The identities charged are the objects the photo retains. `ImageBitmap` is stood in for, because jsdom has
 * none.
 */
class FakeImageBitmap {
  readonly close = vi.fn();
  private readonly w: number;
  private readonly h: number;
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
  }
  get width() {
    return this.w;
  }
  get height() {
    return this.h;
  }
}

/** B: its 24 byte raster and 100 bytes of scratch. */
const B_BYTES = 124;
const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
let sequence = 0;
const openedIds: string[] = [];

const bitmap = (width: number, height: number) => new FakeImageBitmap(width, height) as unknown as ImageBitmap;

function imageLayer(id: string, source: BitmapSource): Layer {
  return {
    ...createMockLayer({ id, name: id, pos: { x: 0, y: 0, ...size } }),
    bitmap: source,
    source: { kind: 'image', bitmap: source, pos: { x: 0, y: 0, ...size } },
  } as Layer;
}

/** A dirty photo A: a live raster, a deleted one, one only redo history names, a clipboard and four display canvases. */
function openA() {
  const documentId = `outgoing-${++sequence}`;
  openedIds.push(documentId);
  const rasters = { base: bitmap(10, 10), deleted: bitmap(3, 3), redo: bitmap(5, 5), clip: bitmap(9, 9) };
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return [store, withFixtureTopology(store.getCurrentState, dispatch)] as ReturnType<typeof useStore>;
    },
    { wrapper: StoreProvider }
  );
  const layers = { base: imageLayer('base', rasters.base) };
  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `open-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
          {
            id: `redo-${documentId}`,
            actionName: NEW_LAYER_ACTION as ActionType,
            layerId: 'gone',
            layerSource: { kind: 'image' as const, bitmap: rasters.redo, pos: { x: 0, y: 0, ...size } },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          deletedLayers: { gone: imageLayer('gone', rasters.deleted) },
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
        },
      },
    });
    result.current[1]({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: {
        bitmap: rasters.clip,
        copiedAt: 1,
        name: 'clip',
        pos: { x: 0, y: 0, ...size },
        sourceSelectionId: 's',
      },
    });
  });
  const canvases = [0, 1, 2, 3].map(() => Object.assign(document.createElement('canvas'), { width: 30, height: 20 }));
  const [canvas, tool, rect, ants] = canvases as [
    HTMLCanvasElement,
    HTMLCanvasElement,
    HTMLCanvasElement,
    HTMLCanvasElement,
  ];
  const store = () => result.current[0];
  store().canvasRef.current = canvas;
  store().toolOverlayRef.current = tool;
  store().rectOverlayRef.current = rect;
  store().selectionAntsOverlayRef.current = ants;
  const open = [documentId];
  const registry = getAssetRegistry();
  const sources: PhotoCensusSources = {
    get store() {
      return store();
    },
    registry,
    openDocumentIds: () => open,
  };
  const picked = (): OutgoingPhoto => ({
    sources,
    documentId,
    generation: registry.getDocumentGeneration(documentId),
    documentRevision: store().getCurrentState().documentRevision,
  });
  return { documentId, rasters, canvases, sources, picked, open, dispatch: result.current[1], store };
}

/** What charging A alone should cost: the census, which its own suites check, is the oracle for the total. */
function costOfA(sources: PhotoCensusSources) {
  const census = takeOutgoingPhotoCensus(sources);
  if (!census.ok) throw new Error(`${census.reason}: ${census.detail}`);
  const sum = (classes: Readonly<Record<string, number>>) => Object.values(classes).reduce((a, b) => a + b, 0);
  const photo = sum(census.totals.photo);
  const workspace = sum(census.totals.workspace) + census.displayBytes;
  return { photo, workspace, total: photo + workspace };
}

const PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0, 157, 116, 102,
  26,
]);

/** B's file. `hold` keeps the header read pending until `release` is called. */
function fileB(hold = false) {
  let release = () => undefined as void;
  const gate = hold
    ? new Promise<void>((resolve) => {
        release = () => resolve();
      })
    : Promise.resolve();
  const slice = vi.fn(() => ({ arrayBuffer: () => gate.then(() => PNG.slice().buffer) }));
  const arrayBuffer = vi.fn();
  const file = { name: 'b.png', size: PNG.length, slice, arrayBuffer } as unknown as File;
  return { file, slice, arrayBuffer, release: () => release() };
}

/** What a test took and may still hold, given back after it so that the next one starts from an empty ledger. */
const cleanups: (() => void)[] = [];
/** The document id `publishB` last gave B. */
let incomingId = 'incoming-unpublished';

function reserve(file: File, photo?: OutgoingPhoto) {
  return reserveSecondPhotoOpen(file, photo).then((result) => {
    if (result.ok) {
      cleanups.push(() => {
        // The workspace goes first: with nothing left to charge its canvases, the scratch always comes back.
        if (photo) releaseWorkspaceCharge(photo.sources);
        if (result.pending.state === 'pending') result.pending.fail();
        result.scratch?.drained();
        if (result.outgoing && !result.outgoing.rollback()) result.outgoing.commit(incomingId);
      });
    }
    return result;
  });
}

let ledger: WorkspaceMemoryLedger;
function giveEverythingBack() {
  for (const documentId of openedIds.splice(0)) getAssetRegistry().disposeDocument(documentId);
  for (const cleanup of cleanups.splice(0)) cleanup();
}

/** A new ledger for the same open photo: whatever the last one held is released first. */
function install(budget: number) {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setExportMemoryPolicy(null);
  ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}

const empty = () => ({
  liveBytes: 0,
  unmaterializedBytes: 0,
  headroomBytes: 0,
  liveAllocations: 0,
  openReservations: 0,
});

async function admit(photo: OutgoingPhoto, file = fileB().file) {
  const result = await reserve(file, photo);
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return { ...result, outgoing: result.outgoing! };
}

type Grant = Awaited<ReturnType<typeof admit>>;

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
  installSecondPhotoDecodeEvidence(
    {
      profile: { devicePixelRatio: window.devicePixelRatio },
      qualification: {
        claimsUpperBound: true,
        requiredPhases: ['surface-stage', 'document-publication', 'retained-workspace'],
      },
      receipts: [],
    } as unknown as SecondPhotoDecodeEvidence,
    () => ({}) as QualificationRuntime
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  giveEverythingBack();
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/* ---------------------------------------------------------------- after the second photo is on screen */

type Photo = ReturnType<typeof openA>;

const displayOf = (width: number, height: number) => 4 * width * height * 4;

/** Stands for what publication and the layout after it do: every display canvas takes the live photo's size. */
function showCanvases(a: Photo, width: number, height: number) {
  for (const canvas of a.canvases) Object.assign(canvas, { width, height });
}

/** What the workspace keeps of each photo it parks, to switch back to it. */
const parked = new Map<string, DocumentSlice>();
const park = (a: Photo) => {
  const slice = captureDocumentSlice(a.store().getCurrentState());
  parked.set(slice.documentId, slice);
};

function onScreen(a: Photo, documentId: string) {
  expect(a.store().getCurrentState().documentId).toBe(documentId);
  a.open.splice(0, a.open.length, documentId);
}

/** A new document on screen, the outgoing one kept parked unless an ordinary Open is meant. */
function showDocument(a: Photo, documentId: string, layers: Record<string, Layer>, retainOutgoing = true) {
  park(a);
  act(() =>
    a.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        // The workspace's `addPhoto` keeps the outgoing photo open; `File > Open` does not.
        retainOutgoing,
        history: [
          {
            id: `open-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: documentId,
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: documentId,
          deletedLayers: {},
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
        },
      },
    })
  );
  onScreen(a, documentId);
}

/** Adopts B's bitmap, makes B the live document and ties its raster to B's disposal, as the provider does. */
function publishB(a: Photo, grant: Grant) {
  const documentId = `incoming-${++sequence}`;
  incomingId = documentId;
  openedIds.push(documentId);
  const raster = bitmap(3, 2);
  const adopted = grant.pending.acquire(raster);
  if (!adopted.ok) throw new Error(adopted.message);
  getAssetRegistry().attachDocumentRelease(documentId, adopted.lease.release);
  showDocument(a, documentId, { [documentId]: imageLayer(documentId, raster) });
  return documentId;
}

/** A admitted with exactly `spare` bytes beyond A and B, then B published at `width` x `height` and committed. */
async function published(width: number, height: number, spare = 1_000_000) {
  const a = openA();
  const cost = costOfA(a.sources);
  install(cost.total + B_BYTES + spare);
  const grant = await admit(a.picked());
  const documentId = publishB(a, grant);
  showCanvases(a, width, height);
  expect(grant.outgoing.commit(incomingId)).toBe(true);
  return { a, cost, grant, documentId, budget: cost.total + B_BYTES + spare };
}

const photoOf = (a: Photo, documentId: string): OutgoingPhoto => ({
  sources: a.sources,
  documentId,
  generation: getAssetRegistry().getDocumentGeneration(documentId),
  documentRevision: a.store().getCurrentState().documentRevision,
});

describe('a rolled-back admission of a photo that nothing else watches (open defect)', () => {
  it.fails('lets the display entry shrink when that photo is disposed', async () => {
    const { a, grant, documentId } = await published(40, 30);
    grant.outgoing.drain();
    // B and A are closed, and an ordinary Open puts a new photo on screen. The workspace has published an admission before.
    getAssetRegistry().disposeDocument(documentId);
    getAssetRegistry().disposeDocument(a.documentId);
    const opened = `opened-${++sequence}`;
    openedIds.push(opened);
    showDocument(a, opened, { [opened]: imageLayer(opened, bitmap(2, 2)) }, false);
    showCanvases(a, 60, 40);

    const second = await admit(photoOf(a, opened));
    const held = ledger.snapshot().liveBytes;
    second.pending.fail();
    second.scratch!.drained();
    expect(second.outgoing.rollback()).toBe(true);

    getAssetRegistry().disposeDocument(opened);
    showCanvases(a, 0, 0);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });

    // The 60 x 40 entry is not needed by any open photo any more.
    expect(held - ledger.snapshot().liveBytes).toBeGreaterThanOrEqual(displayOf(60, 40));
    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot()).toMatchObject(empty());
  });
});
