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
import { admitNeighborActivation, neighborActivationBytes } from '../activation-admission.ts';
import { applyDisplayBacking, chargedDisplayBytes, disposeDisplayBacking } from '../display-backing.ts';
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
import { rechargeWorkspaceDisplay, releaseWorkspaceCharge, WorkspaceCharge } from '../workspace-memory-charge.ts';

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
const opened: string[] = [];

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
  opened.push(documentId);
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
  for (const documentId of opened.splice(0)) getAssetRegistry().disposeDocument(documentId);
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
function abandon(grant: Grant) {
  grant.pending.fail();
  grant.scratch!.drained();
  expect(grant.outgoing.rollback()).toBe(true);
}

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
/** The four canvases of `openA` are 30 x 20. */
const A_DISPLAY = 4 * 30 * 20 * 4;
const B_RASTER = 24;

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

/** The workspace's switch to a parked photo, as a close of the live one also does. The canvases are the caller's to size. */
function switchTo(a: Photo, documentId: string, changes: Partial<DocumentSlice> = {}) {
  const incoming = Object.freeze({ ...parked.get(documentId)!, ...changes });
  park(a);
  act(() => a.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming } }));
  onScreen(a, documentId);
}

/** Adopts B's bitmap, makes B the live document and ties its raster to B's disposal, as the provider does. */
function publishB(a: Photo, grant: Grant) {
  const documentId = `incoming-${++sequence}`;
  incomingId = documentId;
  opened.push(documentId);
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

/** What the ledger holds with A and B open: the display entry is never smaller than the canvases of either. */
const liveWithB = (cost: { total: number }, width: number, height: number) =>
  cost.total - A_DISPLAY + Math.max(A_DISPLAY, displayOf(width, height)) + B_RASTER;

/** What the ledger holds for nothing but the display entry, to tell a zero byte entry from none. */
const allocations = () => ledger.snapshot().liveAllocations;

/** A in a workspace whose second photo B is larger, drained and left parked while A is on screen again. */
async function parkedLargerB() {
  const photos = await published(40, 30);
  photos.grant.outgoing.drain();
  switchTo(photos.a, photos.a.documentId);
  showCanvases(photos.a, 30, 20);
  return photos;
}

describe('the display entry as a high watermark over the open photos', () => {
  it('follows the largest open photo: A small, B large, back to A, B closed, A closed', async () => {
    const { a, cost, grant, documentId } = await published(40, 30);
    grant.outgoing.drain();
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    // A is on screen at its own size, and the larger B is parked: the entry still covers B.
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));

    getAssetRegistry().disposeDocument(documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.total);

    getAssetRegistry().disposeDocument(a.documentId);
    ledger.assertConsistent();
    // A's own part is gone; the workspace's holdings and the entry stay until the canvases are recharged.
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace);
    showCanvases(a, 0, 0);
    const before = allocations();
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace - A_DISPLAY);
    // The entry is gone, not replaced by an entry of no bytes.
    expect(allocations()).toBe(before - 1);

    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('stays high when the larger photo is closed while it is on screen, until the canvases are recharged', async () => {
    const { a, cost, grant, documentId } = await published(40, 30);
    grant.outgoing.drain();
    const high = cost.workspace - A_DISPLAY + displayOf(40, 30);

    // B is closed on screen: its canvases have not been resized yet, so what they hold is still counted.
    getAssetRegistry().disposeDocument(documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.photo + high);

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(cost.total);

    // An overcount for a while, and not a leak: everything goes back with the workspace.
    getAssetRegistry().disposeDocument(a.documentId);
    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('keeps the entry at the watermark when a later admission of the photo on screen sees smaller canvases', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + 3 * B_BYTES + 1_000_000);
    const first = await admit(a.picked());
    showCanvases(a, 40, 30);
    const second = await admit(a.picked());
    const high = cost.total - A_DISPLAY + displayOf(40, 30);
    expect(ledger.snapshot().liveBytes).toBe(high);

    showCanvases(a, 10, 10);
    const third = await admit(a.picked());

    // A was seen at the larger size, so a switch back to it would need that: the entry is not lowered to the canvases.
    expect(ledger.snapshot().liveBytes).toBe(high);
    for (const grant of [third, second, first]) abandon(grant);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('never lowers the size noted for a photo, when it is on screen with smaller canvases later', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES + 1_000_000);
    const grant = await admit(a.picked());
    grant.pending.fail();
    showCanvases(a, 10, 10);

    expect(grant.outgoing.drain()).toEqual({ ok: true });

    // A was admitted at the size of its canvases and is still the photo on screen: the entry does not follow them down.
    expect(ledger.snapshot().liveBytes).toBe(cost.total);
    expect(grant.outgoing.rollback()).toBe(true);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('shrinks only: closing A before the drain does not charge the canvases that the scratch still covers', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES + 1_000_000);
    const grant = await admit(a.picked());
    showCanvases(a, 40, 30);

    getAssetRegistry().disposeDocument(a.documentId);

    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace);
    abandon(grant);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('touches the ledger not at all when the canvases still need the entry it has', async () => {
    const { a, grant } = await published(10, 10);
    grant.outgoing.drain();
    const adopt = vi.spyOn(ledger, 'adopt');
    const reservations = vi.spyOn(ledger, 'tryReserve');
    const before = ledger.snapshot();

    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });

    expect(adopt).not.toHaveBeenCalled();
    expect(reservations).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toEqual(before);
  });

  it('does not lower an entry it cannot measure the canvases for, and says why', async () => {
    const { a, cost, grant } = await published(40, 30);
    const before = ledger.snapshot();
    const real = a.store().rectOverlayRef.current;
    a.store().rectOverlayRef.current = {} as HTMLCanvasElement;

    expect(rechargeWorkspaceDisplay(a.sources)).toMatchObject({ ok: false, reason: 'display-unknown' });
    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'display-unknown' });

    // The scratch stays, and the entry stays: a size that cannot be read is not taken to be none.
    expect(grant.scratch!.held).toBe(true);
    expect(ledger.snapshot()).toEqual(before);
    a.store().rectOverlayRef.current = real;
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));
  });

  it('starts again from nothing when the workspace charge is released and the photo is admitted anew', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES + 1_000_000);
    abandon(await admit(a.picked()));
    releaseWorkspaceCharge(a.sources);

    const next = await admit(a.picked());
    expect(ledger.snapshot().liveBytes).toBe(cost.total);
    abandon(next);

    // A holder that was released must not be reused: its display entry would never be given back.
    expect(ledger.snapshot()).toMatchObject(empty());
  });
});

describe('a registry that throws while the photo part is tied, with other charges already held', () => {
  function attachThrows(when: 'before' | 'after') {
    const registry = getAssetRegistry();
    const attach = registry.attachDocumentRelease.bind(registry);
    return vi.spyOn(registry, 'attachDocumentRelease').mockImplementation((id, release, generation) => {
      if (when === 'after') attach(id, release, generation);
      throw new Error('attach broke');
    });
  }

  it.each(['before', 'after'] as const)(
    'gives back only its own part when it throws %s recording, beside an open admission of the same photo',
    async (when) => {
      const a = openA();
      const cost = costOfA(a.sources);
      install(cost.total + 3 * B_BYTES);
      const first = await admit(a.picked());
      const held = ledger.snapshot();
      const spy = attachThrows(when);

      await expect(reserve(fileB().file, a.picked())).rejects.toThrow('attach broke');

      ledger.assertConsistent();
      expect(ledger.snapshot()).toEqual(held);
      spy.mockRestore();
      const next = await admit(a.picked());
      expect(ledger.snapshot().liveBytes).toBe(held.liveBytes);
      abandon(next);
      abandon(first);
      expect(ledger.snapshot()).toMatchObject(empty());
    }
  );

  it.each(['before', 'after'] as const)(
    'gives back only its own part when it throws %s recording, beside a committed second photo',
    async (when) => {
      const { a, cost, grant, documentId } = await published(40, 30);
      grant.outgoing.drain();
      getAssetRegistry().disposeDocument(documentId);
      switchTo(a, a.documentId);
      showCanvases(a, 30, 20);
      expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
      const held = ledger.snapshot();
      expect(held.liveBytes).toBe(cost.total);
      const spy = attachThrows(when);

      await expect(reserve(fileB().file, a.picked())).rejects.toThrow('attach broke');

      ledger.assertConsistent();
      expect(ledger.snapshot()).toEqual(held);
      spy.mockRestore();
    }
  );

  it('reports nothing it cannot repair: no error is logged when the cleanup works', async () => {
    const a = openA();
    install(costOfA(a.sources).total + B_BYTES);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    attachThrows('before');

    await expect(reserve(fileB().file, a.picked())).rejects.toThrow('attach broke');

    expect(log).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject(empty());
    log.mockRestore();
  });
});

describe('rollback after a commit', () => {
  it('is refused and reported as a refusal between the commit and the drain, with every byte kept', async () => {
    const { grant } = await published(40, 30);
    const before = ledger.snapshot();

    expect(grant.outgoing.rollback()).toBe(false);
    expect(ledger.snapshot()).toEqual(before);
    expect(grant.scratch!.held).toBe(true);

    expect(grant.outgoing.drain()).toEqual({ ok: true });
    const drained = ledger.snapshot();
    expect(grant.outgoing.rollback()).toBe(false);
    expect(ledger.snapshot()).toEqual(drained);
    ledger.assertConsistent();
  });

  it('is allowed while the bitmap is adopted and the second photo is not yet the one on screen', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const grant = await admit(a.picked());
    const adopted = grant.pending.acquire(bitmap(3, 2));
    if (!adopted.ok) throw new Error(adopted.message);
    expect(grant.pending.state).toBe('materialized');

    // The publication did not happen: A is still the photo on screen, and the bitmap goes back with its lease.
    adopted.lease.release();
    expect(grant.outgoing.drain()).toEqual({ ok: true });

    expect(grant.outgoing.rollback()).toBe(true);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('is refused for a committed second photo even when the first photo is on screen again', async () => {
    const { a, grant } = await parkedLargerB();
    const before = ledger.snapshot();

    expect(grant.outgoing.rollback()).toBe(false);
    expect(grant.outgoing.commit(incomingId)).toBe(true);

    expect(ledger.snapshot()).toEqual(before);
    expect(a.store().getCurrentState().documentId).toBe(a.documentId);
  });

  it('stays refused when the commit threw after it was recorded, because a release inside it failed', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + 3 * B_BYTES + 1_000_000);
    // The ledger lets go, and then the call reports a fault: the bytes are back, and the caller is told.
    let failing = false;
    const adopt = ledger.adopt.bind(ledger);
    vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
      const capability = adopt(identity, bytes);
      if (typeof identity !== 'string' || !identity.startsWith('outgoing-workspace:')) return capability;
      return {
        release: () => {
          capability.release();
          if (failing) throw new Error('release broke');
        },
      } as typeof capability;
    });
    const first = await admit(a.picked());
    const second = await admit(a.picked());
    publishB(a, first);
    expect(first.outgoing.commit(incomingId)).toBe(true);
    publishB(a, second);

    // The second admission replaces the first one's holdings, and releasing them fails.
    failing = true;
    expect(() => second.outgoing.commit(incomingId)).toThrow('release broke');
    failing = false;
    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    expect(second.outgoing.drain()).toEqual({ ok: true });
    const held = ledger.snapshot();

    // With A on screen again nothing but the commit says that the second photo is in the workspace.
    expect(second.outgoing.rollback()).toBe(false);

    expect(ledger.snapshot()).toEqual(held);
    expect(second.outgoing.commit(incomingId)).toBe(true);
    ledger.assertConsistent();
  });
});

describe('a hundred second photos that are admitted and given back', () => {
  it('leaves the ledger as it was after every one, whatever size the canvases are', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    // Room for the largest canvases of the run, so that no admission is refused.
    install(cost.total + B_BYTES + displayOf(40, 30));
    const sizes = [
      [30, 20],
      [40, 30],
      [10, 10],
      [30, 20],
    ] as const;
    for (let cycle = 0; cycle < 100; cycle += 1) {
      const [width, height] = sizes[cycle % sizes.length]!;
      showCanvases(a, width, height);
      const grant = await admit(a.picked());
      expect(ledger.snapshot().liveBytes).toBeGreaterThanOrEqual(cost.total - A_DISPLAY + displayOf(10, 10));
      grant.pending.fail();
      expect(grant.outgoing.drain()).toEqual({ ok: true });
      expect(grant.outgoing.rollback()).toBe(true);
      expect(ledger.snapshot()).toMatchObject(empty());
    }
    ledger.assertConsistent();
    expect(ledger.snapshot().availableBytes).toBe(cost.total + B_BYTES + displayOf(40, 30));
  });

  it('ties one release to the photo for each admission, and disposing the photo ends them all', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const registry = getAssetRegistry();
    const attach = vi.spyOn(registry, 'attachDocumentRelease');
    for (let cycle = 0; cycle < 100; cycle += 1) abandon(await admit(a.picked()));

    expect(attach).toHaveBeenCalledTimes(100);
    registry.disposeDocument(a.documentId);
    expect(ledger.snapshot()).toMatchObject(empty());
    ledger.assertConsistent();
  });
});

describe('Switch after outgoing display accounting (PEWORK-1962)', () => {
  const backingBytes = 4 * 4 * 4;
  const fourDisplays = 4 * backingBytes;
  const threeOverlays = 3 * backingBytes;
  const undiscountedPeak = 6 * backingBytes;
  const newSnapshotAndStage = 2 * backingBytes;
  const peakWithoutChargedOverlays = undiscountedPeak - threeOverlays;

  it.each([
    ['uncharged display at exact fit', false, 0, undiscountedPeak, undiscountedPeak, true],
    ['aggregate current display charge only', false, fourDisplays, newSnapshotAndStage, undiscountedPeak, false],
    ['aggregate high-water mark above live geometry', false, 400, newSnapshotAndStage, undiscountedPeak, false],
    [
      'overlapping aggregate and overlay entries',
      true,
      fourDisplays,
      newSnapshotAndStage,
      peakWithoutChargedOverlays,
      false,
    ],
    ['matching overlay charges at exact fit', true, 0, peakWithoutChargedOverlays, peakWithoutChargedOverlays, true],
    [
      'matching overlay charges one byte short',
      true,
      0,
      peakWithoutChargedOverlays - 1,
      peakWithoutChargedOverlays,
      false,
    ],
  ] as const)(
    'characterizes the current reservation with %s',
    (_label, overlays, workspaceBytes, available, needed, ok) => {
      // At 2x, both documents use a 4x4 backing. Two more are required for
      // the snapshot and staging. No layer rematerializes in this fixture.
      vi.stubGlobal('devicePixelRatio', 2);
      const logicalSize = { width: 2, height: 2 };
      const photo = { totalSize: logicalSize, documentFrame: documentFrameFromSize(logicalSize), layers: {} };
      const unrelatedBytes = 64;
      const overlayBytes = overlays ? threeOverlays : 0;
      const displayLedger = install(unrelatedBytes + overlayBytes + workspaceBytes + available);
      const unrelated = displayLedger.adopt({}, unrelatedBytes);
      const workspace = new WorkspaceCharge(displayLedger);
      const canvases = [0, 1, 2, 3].map(() => Object.assign(document.createElement('canvas'), { width: 4, height: 4 }));
      const overlayRefs = canvases.slice(1).map((current) => ({ current }));
      let admission: ReturnType<typeof admitNeighborActivation> | undefined;
      try {
        if (overlays) {
          applyDisplayBacking(overlayRefs, 2, 2, 1);
          applyDisplayBacking(overlayRefs, 2, 2, 2);
        }
        if (workspaceBytes) {
          const measured = canvases.reduce((bytes, canvas) => bytes + canvas.width * canvas.height * 4, 0);
          expect(measured).toBe(fourDisplays);
          workspace.track('parked-image', workspaceBytes);
          expect(workspace.setDisplay(workspace.sizeFor(measured))).toBeNull();
        }
        expect(chargedDisplayBytes()).toBe(overlayBytes);
        expect(neighborActivationBytes(photo, photo, 2)).toBe(undiscountedPeak);
        const before = displayLedger.snapshot();
        expect(before).toMatchObject({
          liveBytes: unrelatedBytes + overlayBytes + workspaceBytes,
          availableBytes: available,
        });
        const reserveHeadroom = vi.spyOn(displayLedger, 'tryReserve');
        admission = admitNeighborActivation(photo, photo);
        expect(reserveHeadroom).toHaveBeenCalledExactlyOnceWith(0, needed);
        expect(admission.ok).toBe(ok);
        if (admission.ok) {
          expect(displayLedger.snapshot()).toMatchObject({
            liveBytes: before.liveBytes,
            headroomBytes: needed,
            openReservations: 1,
          });
          admission.release();
          admission.release();
        }
        expect(displayLedger.snapshot()).toEqual(before);
        expect(canvases.map(({ width, height }) => [width, height])).toEqual(Array.from({ length: 4 }, () => [4, 4]));
        displayLedger.assertConsistent();
      } finally {
        if (admission?.ok) admission.release();
        disposeDisplayBacking();
        workspace.close();
        unrelated.release();
      }
      expect(displayLedger.snapshot()).toMatchObject(empty());
    }
  );
});
