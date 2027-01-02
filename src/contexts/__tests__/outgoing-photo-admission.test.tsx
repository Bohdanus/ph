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
import { DISPLAY_CANVAS_COUNT, DISPLAY_CANVAS_REFS } from '../display-canvases.ts';
import {
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
  resetUnfreedDocumentSurfacesForTests,
} from '../../util/document-surfaces.ts';
import { beginAutosaveActivity } from '../autosave-activity.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { captureDocumentSlice, type DocumentSlice } from '../document-slice.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import type { BitmapSource } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';
import { observeOutgoingPhoto, type OutgoingPhoto } from '../outgoing-photo-admission.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import {
  DisplayNotChargedError,
  installSecondPhotoDecodeEvidence,
  reserveSecondPhotoOpen,
  type SecondPhotoDecodeEvidence,
} from '../second-photo-open-admission.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { rechargeWorkspaceDisplay, releaseWorkspaceCharge } from '../workspace-memory-charge.ts';

/**
 * PEWORK-577 slice 2: the outgoing photo is charged in the same step that admits a second one. The store, asset
 * registry, presentation scope, census and ledger are the real ones, and the identities charged are the objects the
 * photo retains. `ImageBitmap` is stood in for, because jsdom has none.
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
/** The document id `publishB` last gave B. */
let incomingId = 'incoming-unpublished';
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

/** A holder the test takes itself, as an earlier admission of one raster would. */
function hold(identity: object, bytes: number) {
  const capability = ledger.adopt(identity, bytes);
  cleanups.push(() => capability.release());
  return capability;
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

async function refusalOf(photo: OutgoingPhoto, file = fileB().file) {
  const result = await reserve(file, photo);
  if (result.ok) throw new Error('expected a refusal');
  return result.reason;
}

/** Whether the ledger already holds this object at this size: sharing it then costs no byte. */
function isHeld(identity: object | string, bytes: number) {
  const before = ledger.snapshot();
  const capability = ledger.adopt(identity, bytes);
  const after = ledger.snapshot();
  capability.release();
  return after.liveBytes === before.liveBytes && after.liveAllocations === before.liveAllocations;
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
  giveEverythingBack();
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('admission that charges the outgoing photo', () => {
  it('admits an exact fit, holding each object A retains once', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);

    const grant = await admit(a.picked());

    expect(ledger.snapshot()).toMatchObject({
      liveBytes: cost.total,
      unmaterializedBytes: 24,
      headroomBytes: 100,
      availableBytes: 0,
    });
    expect(grant.outgoing.bytes).toEqual({ photo: cost.photo, workspace: cost.workspace });
    abandon(grant);
    // Room for the ledger to share: the objects themselves, at their RGBA8 sizes.
    install(cost.total + B_BYTES + 1000);
    const again = await admit(a.picked());
    expect(isHeld(a.rasters.base, 400)).toBe(true);
    expect(isHeld(a.rasters.deleted, 36)).toBe(true);
    expect(isHeld(a.rasters.redo, 100)).toBe(true);
    expect(isHeld(a.rasters.clip, 324)).toBe(true);
    // Four canvases of 30 x 20 are part of what the workspace holds.
    expect(again.outgoing.bytes.workspace).toBeGreaterThanOrEqual(324 + 4 * 2400);
    abandon(again);
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it.each([
    ['the second photo is one byte over', B_BYTES - 1],
    ['the outgoing photo alone is one byte over', -1],
  ])('refuses when %s and leaves A and the ledger as they were', async (_label, extra) => {
    const a = openA();
    const cost = costOfA(a.sources);
    const state = a.store().getCurrentState();
    install(cost.total + extra);
    const created = vi.spyOn(document, 'createElement');
    const bitmaps = vi.fn();
    const urls = vi.fn();
    vi.stubGlobal('createImageBitmap', bitmaps);
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: urls }));

    // Repeated denials must not accumulate anything.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const b = fileB();
      expect(await refusalOf(a.picked(), b.file)).toBe('over-budget');
      expect(b.slice.mock.calls).toEqual([[0, 33]]);
      expect(b.arrayBuffer).not.toHaveBeenCalled();
      ledger.assertConsistent();
      expect(ledger.snapshot()).toMatchObject({ ...empty(), availableBytes: cost.total + extra });
    }

    for (const spy of [created, bitmaps, urls]) expect(spy).not.toHaveBeenCalled();
    for (const raster of Object.values(a.rasters)) {
      expect((raster as unknown as FakeImageBitmap).close).not.toHaveBeenCalled();
    }
    expect(a.store().getCurrentState()).toBe(state);
    expect(costOfA(a.sources)).toEqual(cost);
    expect(a.canvases.map((canvas) => canvas.width)).toEqual([30, 30, 30, 30]);
    created.mockRestore();
  });

  it('does not charge an already admitted raster twice, and a refusal leaves its earlier holder', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const earlier = hold(a.rasters.base, 400);

    const grant = await admit(a.picked());
    expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total, availableBytes: 0 });
    abandon(grant);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 400, liveAllocations: 1 });

    earlier.release();
    install(cost.total + B_BYTES - 1);
    hold(a.rasters.base, 400);
    expect(await refusalOf(a.picked())).toBe('over-budget');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 400, liveAllocations: 1, openReservations: 0 });
  });

  it('refuses a raster the ledger records at another size, and rolls back what it had taken', async () => {
    const a = openA();
    install(1_000_000);
    hold(a.rasters.redo, 99);

    expect(await refusalOf(a.picked())).toBe('size-mismatch');

    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 99, liveAllocations: 1, openReservations: 0 });
  });

  it('gives back what it had taken when the ledger throws while charging A', async () => {
    const a = openA();
    install(1_000_000);
    const adopt = ledger.adopt.bind(ledger);
    let calls = 0;
    vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
      calls += 1;
      if (calls === 3) throw new Error('adopt broke');
      return adopt(identity, bytes);
    });

    await expect(reserve(fileB().file, a.picked())).rejects.toThrow('adopt broke');

    expect(calls).toBe(3);
    expect(ledger.snapshot()).toMatchObject(empty());
    ledger.assertConsistent();
  });

  it('gives back the whole charge for A when reserving the second photo throws', async () => {
    const a = openA();
    install(1_000_000);
    const reserving = vi.spyOn(ledger, 'tryReserve').mockImplementation(() => {
      // A is charged by now, so there is something to give back.
      expect(ledger.snapshot().liveBytes).toBeGreaterThan(0);
      throw new Error('reserve broke');
    });

    await expect(reserve(fileB().file, a.picked())).rejects.toThrow('reserve broke');

    expect(reserving).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot()).toMatchObject(empty());
    ledger.assertConsistent();
  });

  it.each([
    ['a second photo is parked', (a: ReturnType<typeof openA>) => void a.open.push('parked')],
    [
      'the arguments hold something unknown',
      (a: ReturnType<typeof openA>) => {
        a.store().currentArgs.current = { toolName: 'draw', planted: new WeakMap() } as never;
      },
    ],
    ['an autosave is running', () => void beginAutosaveActivity()],
  ])('refuses before reading the file when %s', async (label, spoil) => {
    const a = openA();
    install(1_000_000);
    const end = label === 'an autosave is running' ? beginAutosaveActivity() : undefined;
    if (!end) spoil(a);
    const b = fileB();

    expect(await refusalOf(a.picked(), b.file)).toBe('outgoing-unknown');

    expect(b.slice).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject(empty());
    end?.();
  });

  it.each([
    ['Select the Move tool and try again.', { type: 'SET_TOOL_NAME', payload: 'brush' }],
    ['Clear the selection and try again.', { type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'select' } }],
  ])('tells the person to "%s" when that is why the photo cannot be counted', async (remedy, action) => {
    const a = openA();
    install(1_000_000);
    act(() => a.dispatch(action as never));

    const result = await reserve(fileB().file, a.picked());

    expect(result).toMatchObject({ ok: false, reason: 'outgoing-unknown', message: expect.stringContaining(remedy) });
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it.each([
    ['revision', (photo: OutgoingPhoto) => ({ ...photo, documentRevision: photo.documentRevision + 1 })],
    ['generation', (photo: OutgoingPhoto) => ({ ...photo, generation: photo.generation + 1 })],
    ['document', (photo: OutgoingPhoto) => ({ ...photo, documentId: 'another' })],
  ])('refuses when the picked %s is not the live one', async (_label, stale) => {
    const a = openA();
    install(1_000_000);

    expect(await refusalOf(stale(a.picked()))).toBe('outgoing-changed');

    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it.each([
    ['a display canvas is resized', (a: ReturnType<typeof openA>) => void (a.canvases[3]!.width = 31)],
    [
      'a point is added in place',
      (a: ReturnType<typeof openA>) => {
        (a.store().currentArgs.current as unknown as { points: object[] }).points.push({ x: 1, y: 2 });
      },
    ],
    [
      'the clipboard is replaced',
      (a: ReturnType<typeof openA>) =>
        act(() => a.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: null as never })),
    ],
  ])('refuses when %s while the header is read', async (_label, change) => {
    const a = openA();
    a.store().currentArgs.current = { toolName: 'draw', points: [{ x: 0, y: 0 }] } as never;
    install(1_000_000);
    const b = fileB(true);
    const pending = refusalOf(a.picked(), b.file);
    change(a);
    b.release();

    await expect(pending).resolves.toBe('outgoing-changed');

    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('lets only one of two concurrent second photos have the last room, and keeps A charged for it', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const b = fileB(true);
    const c = fileB(true);
    const first = reserve(b.file, a.picked());
    const second = reserve(c.file, a.picked());
    b.release();
    c.release();

    const [won, lost] = await Promise.all([first, second]);

    expect([won.ok, lost.ok]).toEqual([true, false]);
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total, openReservations: 2, availableBytes: 0 });
  });

  it('charges A once for two admitted second photos, until the last of them gives it back', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + 2 * B_BYTES);

    const [b, c] = await Promise.all([admit(a.picked()), admit(a.picked())]);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total, availableBytes: 0 });

    abandon(b);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total, availableBytes: B_BYTES });
    abandon(c);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('rolls back only once a cancelled decode has drained and the scratch is returned', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const grant = await admit(a.picked());

    expect(grant.outgoing.rollback()).toBe(false);
    grant.pending.cancel();
    expect(grant.outgoing.rollback()).toBe(false);
    grant.pending.drain();
    expect(grant.outgoing.rollback()).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total, headroomBytes: 100 });

    grant.scratch!.drained();
    expect(grant.outgoing.rollback()).toBe(true);
    expect(grant.outgoing.rollback()).toBe(true);
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('returns the photo part when A is disposed, and the workspace part only when asked', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const grant = await admit(a.picked());
    const adopted = grant.pending.acquire(bitmap(3, 2));
    if (!adopted.ok) throw new Error(adopted.message);
    cleanups.push(() => adopted.lease.release());
    expect(grant.outgoing.commit(incomingId)).toBe(true);
    grant.scratch!.drained();
    expect(ledger.snapshot().liveBytes).toBe(cost.total + 24);

    getAssetRegistry().disposeDocument(a.documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace + 24);
    // The clipboard is not the photo's to give back.
    expect(isHeld(a.rasters.clip, 324)).toBe(true);

    releaseWorkspaceCharge(a.sources);
    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot().liveBytes).toBe(24);
  });

  it('keeps a raster the clipboard aliases charged after A is gone', async () => {
    const a = openA();
    act(() =>
      a.dispatch({
        type: 'SET_SELECTION_CLIPBOARD',
        payload: {
          bitmap: a.rasters.base,
          copiedAt: 1,
          name: 'clip',
          pos: { x: 0, y: 0, ...size },
          sourceSelectionId: 's',
        },
      })
    );
    install(1_000_000);
    await admit(a.picked());

    getAssetRegistry().disposeDocument(a.documentId);

    expect(isHeld(a.rasters.base, 400)).toBe(true);
    expect(isHeld(a.rasters.redo, 100)).toBe(false);
  });

  it('charges nothing for A when no outgoing photo is given', async () => {
    openA();
    install(B_BYTES);

    const result = await reserve(fileB().file);

    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty('outgoing');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, availableBytes: 0 });
  });
});

/* ------------------------------------------------------------------ slice 3: after the second photo is on screen */

type Photo = ReturnType<typeof openA>;
type Canvas = HTMLCanvasElement;
/** The four canvases of `openA` are 30 x 20. */
const A_DISPLAY = 4 * 30 * 20 * 4;
/** B's scratch in the reviewed plan. */
const SCRATCH = 100;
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

describe('charging the second photo canvases at the drain point', () => {
  it.each([
    ['larger than A', 40, 30],
    ['the size of A', 30, 20],
    ['smaller than A', 10, 10],
  ])('counts canvases %s before the scratch goes, and A canvases no longer', async (_label, width, height) => {
    const { cost, grant } = await published(width, height);
    const atReturn: number[] = [];
    const reservations = vi.spyOn(ledger, 'tryReserve');

    expect(grant.outgoing.drain()).toEqual({ ok: true });
    atReturn.push(ledger.snapshot().liveBytes);

    expect(atReturn).toEqual([liveWithB(cost, width, height)]);
    expect(ledger.snapshot()).toMatchObject({ headroomBytes: 0, unmaterializedBytes: 0 });
    // With room to spare the new charge is taken beside the scratch, which is never lent.
    expect(reservations).not.toHaveBeenCalled();
    expect(grant.scratch!.held).toBe(false);
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, width, height));
    ledger.assertConsistent();
  });

  it('takes the new charge before the scratch is returned', async () => {
    const { grant } = await published(40, 30);
    const seen: unknown[] = [];
    const adopt = ledger.adopt.bind(ledger);
    vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
      seen.push([bytes, ledger.snapshot().headroomBytes]);
      return adopt(identity, bytes);
    });

    grant.outgoing.drain();

    expect(seen).toEqual([[displayOf(40, 30), SCRATCH]]);
  });

  // 101 x 6 takes 9696 bytes and 607 x 1 takes 9712: A's 9600 and the scratch's 100 make 9700.
  it('hands the scratch room to the canvases when there is no other, up to the last byte', async () => {
    const fits = await published(101, 6, 0);
    expect(ledger.snapshot().availableBytes).toBe(0);
    expect(fits.grant.outgoing.drain()).toEqual({ ok: true });
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: liveWithB(fits.cost, 101, 6), headroomBytes: 0 });
  });

  it.each([
    ['exactly fits', 0, true],
    ['is one byte over', -1, false],
  ])('when the new canvases %s', async (_label, extra, fitted) => {
    // 40 x 30 needs 19200: A's 9600 and the scratch's 100 are free to it, the other 9500 must be spare.
    const spare = displayOf(40, 30) - A_DISPLAY - SCRATCH + extra;
    const { a, cost, grant } = await published(40, 30, spare);
    const before = ledger.snapshot();

    const result = grant.outgoing.drain();

    ledger.assertConsistent();
    if (fitted) {
      expect(result).toEqual({ ok: true });
      expect(ledger.snapshot()).toMatchObject({ liveBytes: liveWithB(cost, 40, 30), availableBytes: 0 });
      return;
    }
    expect(result).toMatchObject({ ok: false, reason: 'over-budget' });
    expect(ledger.snapshot()).toEqual(before);
    expect(grant.scratch!.held).toBe(true);
    expect(() => grant.scratch!.drained()).toThrow(DisplayNotChargedError);
    expect(ledger.snapshot()).toEqual(before);
    expect(grant.outgoing.rollback()).toBe(false);
    expect(ledger.snapshot()).toEqual(before);

    // Closing A returns its photo part, and the same call then succeeds.
    getAssetRegistry().disposeDocument(a.documentId);
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30) - cost.photo);
    ledger.assertConsistent();
  });

  it('charges the canvases through the scratch itself, so an unchanged caller cannot skip them', async () => {
    const { cost, grant } = await published(40, 30);
    grant.scratch!.drained();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: liveWithB(cost, 40, 30), headroomBytes: 0 });
  });

  it('requires the charge once B is live even if nothing was committed', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const grant = await admit(a.picked());
    publishB(a, grant);
    showCanvases(a, 40, 30);

    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'over-budget' });
    expect(grant.scratch!.held).toBe(true);
  });

  it('refuses while the replacement canvases are only staged, and charges them once on screen', async () => {
    const { a, cost, grant, documentId } = await published(30, 20);
    const refs = DISPLAY_CANVAS_REFS.map((key) => a.store()[key] as { current: Canvas | null });
    const unregister = refs.map((ref) =>
      registerDocumentSurface(ref, {
        replace: (canvas) => {
          ref.current = canvas;
        },
        current: () => ref.current,
      })
    );
    const staged = prepareDocumentSurfaces(refs, documentId, 40, 30, 1, { freeReplaced: true });
    const before = ledger.snapshot();

    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'surfaces-pending' });
    expect(ledger.snapshot()).toEqual(before);

    const results: unknown[] = [];
    staged.whenSettled(() => results.push(grant.outgoing.drain()));
    publishDocumentSurfaces(refs[0]!, documentId);

    expect(results).toEqual([{ ok: true }]);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: liveWithB(cost, 40, 30), headroomBytes: 0 });
    for (const off of unregister) off();
  });

  it('gives up no charge when a replaced canvas cannot be freed', async () => {
    const { a, grant, documentId } = await published(30, 20);
    const refs = DISPLAY_CANVAS_REFS.map((key) => a.store()[key] as { current: Canvas | null });
    const unregister = refs.map((ref) =>
      registerDocumentSurface(ref, {
        replace: (canvas) => {
          ref.current = canvas;
        },
        current: () => ref.current,
      })
    );
    Object.defineProperty(a.canvases[0]!, 'width', { configurable: true, get: () => 30, set: () => undefined });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const staged = prepareDocumentSurfaces(refs, documentId, 40, 30, 1, { freeReplaced: true });
    const drain = vi.fn();
    staged.whenSettled(drain);
    publishDocumentSurfaces(refs[0]!, documentId);
    const before = ledger.snapshot();

    expect(drain).not.toHaveBeenCalled();
    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'release-unconfirmed' });
    expect(ledger.snapshot()).toEqual(before);
    for (const off of unregister) off();
    error.mockRestore();
    resetUnfreedDocumentSurfacesForTests();
  });

  it.each([
    ['taking it beside the scratch', 1],
    ['taking it in the scratch room', 2],
  ])('keeps the ledger whole when the ledger throws while %s', async (_label, failing) => {
    const { cost, grant } = await published(101, 6, 0);
    const before = ledger.snapshot();
    const adopt = ledger.adopt.bind(ledger);
    let calls = 0;
    const spy = vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
      calls += 1;
      if (calls === failing) throw new Error('adopt broke');
      return adopt(identity, bytes);
    });

    expect(() => grant.outgoing.drain()).toThrow('adopt broke');

    ledger.assertConsistent();
    expect(ledger.snapshot()).toEqual(before);
    expect(grant.scratch!.held).toBe(true);
    spy.mockRestore();
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 101, 6));
  });

  it('never answers ok for a charge it did not take, even when the scratch cannot be reserved again', async () => {
    const { cost, grant } = await published(101, 6, 0);
    const adopt = ledger.adopt.bind(ledger);
    let calls = 0;
    const adopting = vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
      calls += 1;
      if (calls === 2) throw new Error('adopt broke');
      return adopt(identity, bytes);
    });
    const reserving = vi.spyOn(ledger, 'tryReserve').mockImplementation(() => {
      throw new Error('reserve broke');
    });

    expect(() => grant.outgoing.drain()).toThrow('reserve broke');

    ledger.assertConsistent();
    expect(grant.scratch!.held).toBe(true);
    expect(grant.outgoing.rollback()).toBe(false);
    adopting.mockRestore();
    reserving.mockRestore();
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 101, 6));
  });
});

describe('commit and rollback', () => {
  it('does not spend an exact incoming receipt for an arbitrary id while A is still active', async () => {
    const a = openA();
    install(1_000_000);
    // Deliberately do not use reserve(): its legacy teardown can commit an arbitrary id.
    const grant = await reserveSecondPhotoOpen(fileB().file, a.picked());
    if (!grant.ok || !grant.outgoing) throw new Error('expected an outgoing grant');
    const phantom = `foreign-${++sequence}`;
    opened.push(phantom);
    const raster = bitmap(3, 2);
    const adopted = grant.pending.acquire(raster);
    if (!adopted.ok) throw new Error(adopted.message);
    const before = ledger.snapshot();
    try {
      expect(a.store().getCurrentState().documentId).toBe(a.documentId);
      expect(grant.outgoing.commit(phantom)).toBe(false);
      expect(ledger.snapshot()).toEqual(before);
      ledger.assertConsistent();
    } finally {
      raster.close();
      adopted.lease.release();
      grant.outgoing.drain();
      grant.outgoing.rollback();
      releaseWorkspaceCharge(a.sources);
    }
  });

  it('does not treat an unrelated active document as the exact incoming publication', async () => {
    const a = openA();
    install(1_000_000);
    const grant = await reserveSecondPhotoOpen(fileB().file, a.picked());
    if (!grant.ok || !grant.outgoing) throw new Error('expected an outgoing grant');
    const raster = bitmap(3, 2);
    const adopted = grant.pending.acquire(raster);
    if (!adopted.ok) throw new Error(adopted.message);
    const foreign = `foreign-${++sequence}`;
    opened.push(foreign);
    try {
      showDocument(a, foreign, { [foreign]: imageLayer(foreign, bitmap(3, 2)) });
      expect(a.store().getCurrentState().documentId).toBe(foreign);
      expect(grant.outgoing.drain().ok).toBe(false);
      expect(grant.outgoing.rollback()).toBe(false);
      ledger.assertConsistent();
    } finally {
      raster.close();
      adopted.lease.release();
      // Restore A through the fixture's normal workspace transition before cleanup.
      if (a.store().getCurrentState().documentId === foreign) switchTo(a, a.documentId);
      grant.outgoing.drain();
      grant.outgoing.rollback();
      releaseWorkspaceCharge(a.sources);
    }
  });

  it('rolls back a second photo that was never published, once, after the drain', async () => {
    const a = openA();
    install(1_000_000);
    const grant = await admit(a.picked());
    expect(grant.outgoing.commit(incomingId)).toBe(false);
    expect(grant.outgoing.rollback()).toBe(false);
    grant.pending.fail();
    expect(grant.outgoing.rollback()).toBe(false);
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(grant.outgoing.rollback()).toBe(true);
    expect(ledger.snapshot()).toMatchObject(empty());
    const releases = vi.spyOn(ledger, 'adopt');

    expect(grant.outgoing.rollback()).toBe(true);
    expect(grant.outgoing.commit(incomingId)).toBe(false);
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(releases).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject(empty());
    ledger.assertConsistent();
  });

  it('refuses to roll back a published second photo, and keeps every byte', async () => {
    const { grant } = await published(40, 30);
    expect(grant.outgoing.rollback()).toBe(false);
    grant.outgoing.drain();
    const after = ledger.snapshot();

    expect(grant.outgoing.rollback()).toBe(false);
    expect(grant.outgoing.commit(incomingId)).toBe(true);
    expect(ledger.snapshot()).toEqual(after);
  });

  it('returns the scratch of a failed open whose own canvases grew meanwhile, and then everything', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const grant = await admit(a.picked());
    grant.pending.fail();
    showCanvases(a, 40, 30);

    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(grant.outgoing.rollback()).toBe(true);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('keeps what a published admission holds when another admission of the same photo rolls back', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + 2 * B_BYTES);
    const b = await admit(a.picked());
    const c = await admit(a.picked());
    publishB(a, b);
    expect(b.outgoing.commit(incomingId)).toBe(true);
    b.outgoing.drain();

    c.pending.fail();
    expect(c.outgoing.drain()).toEqual({ ok: true });
    expect(c.outgoing.rollback()).toBe(true);

    expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total + B_RASTER, headroomBytes: 0 });
    ledger.assertConsistent();
  });

  it.each([
    ['before the admission is committed', false],
    ['after it is committed', true],
  ])('leaves nothing behind when the workspace goes %s', async (_label, commit) => {
    const a = openA();
    install(1_000_000);
    const grant = await admit(a.picked());
    const documentId = publishB(a, grant);
    if (commit) grant.outgoing.commit(incomingId);
    releaseWorkspaceCharge(a.sources);
    if (!commit) expect(grant.outgoing.commit(incomingId)).toBe(true);
    showCanvases(a, 40, 30);

    expect(grant.outgoing.drain()).toEqual({ ok: true });
    getAssetRegistry().disposeDocument(a.documentId);
    getAssetRegistry().disposeDocument(documentId);

    expect(ledger.snapshot()).toMatchObject(empty());
    ledger.assertConsistent();
  });

  it('charges nothing for a resize in a workspace that charges nothing', () => {
    const a = openA();
    install(1_000_000);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot()).toMatchObject(empty());
  });
});

describe('closing and switching', () => {
  it.each([
    [40, 30],
    [10, 10],
  ])('stays exact when B (%i x %i) is closed first and then A', async (width, height) => {
    const { a, cost, grant, documentId } = await published(width, height);
    grant.outgoing.drain();

    getAssetRegistry().disposeDocument(documentId);
    showCanvases(a, 30, 20);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.total);

    getAssetRegistry().disposeDocument(a.documentId);
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace);
    showCanvases(a, 0, 0);
    rechargeWorkspaceDisplay(a.sources);
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace - A_DISPLAY);
    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it.each([
    [40, 30],
    [10, 10],
  ])('stays exact when A is closed first and then B (%i x %i)', async (width, height) => {
    const { a, cost, grant, documentId } = await published(width, height);
    grant.outgoing.drain();
    const held = cost.workspace - A_DISPLAY + displayOf(width, height);

    getAssetRegistry().disposeDocument(a.documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(held + B_RASTER);

    getAssetRegistry().disposeDocument(documentId);
    expect(ledger.snapshot().liveBytes).toBe(held);
    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('does not accumulate over repeated switches between sizes', async () => {
    const a = openA();
    install(10_000_000);
    let current = a.documentId;
    const settled: { liveBytes: number; liveAllocations: number; display: number }[] = [];
    for (const [width, height] of [
      [40, 30],
      [10, 10],
      [40, 30],
      [10, 10],
      [40, 30],
      [10, 10],
    ] as const) {
      const picked: OutgoingPhoto = {
        sources: a.sources,
        documentId: current,
        generation: getAssetRegistry().getDocumentGeneration(current),
        documentRevision: a.store().getCurrentState().documentRevision,
      };
      const grant = await admit(picked);
      const next = publishB(a, grant);
      showCanvases(a, width, height);
      grant.outgoing.commit(incomingId);
      expect(grant.outgoing.drain()).toEqual({ ok: true });
      getAssetRegistry().disposeDocument(current);
      current = next;
      ledger.assertConsistent();
      const { liveBytes, liveAllocations } = ledger.snapshot();
      settled.push({ liveBytes, liveAllocations, display: displayOf(width, height) });
    }
    // Everything but the display entry is the same after every switch.
    const rest = settled.map(({ liveBytes, display }) => liveBytes - display);
    expect(new Set(rest.slice(1)).size).toBe(1);
    expect(new Set(settled.slice(1).map((entry) => entry.liveAllocations)).size).toBe(1);
    expect(ledger.snapshot().openReservations).toBe(0);

    getAssetRegistry().disposeDocument(current);
    releaseWorkspaceCharge(a.sources);
    expect(ledger.snapshot()).toMatchObject(empty());
  });

  it('drops a replaced clipboard at the next published admission', async () => {
    const { a, grant, documentId } = await published(30, 20);
    grant.outgoing.drain();
    getAssetRegistry().disposeDocument(a.documentId);
    expect(isHeld(a.rasters.clip, 324)).toBe(true);
    act(() => a.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: null as never }));

    const next = await admit({
      sources: a.sources,
      documentId,
      generation: getAssetRegistry().getDocumentGeneration(documentId),
      documentRevision: a.store().getCurrentState().documentRevision,
    });
    // In flight, the published admission still holds it.
    expect(isHeld(a.rasters.clip, 324)).toBe(true);
    publishB(a, next);
    next.outgoing.commit(incomingId);
    next.outgoing.drain();

    expect(isHeld(a.rasters.clip, 324)).toBe(false);
  });
});

describe('a registry that throws while the photo part is tied to its document', () => {
  it.each(['before it records the release', 'after it records the release'])(
    'holds nothing when it throws %s, and admits the next open exactly',
    async (when) => {
      const a = openA();
      const cost = costOfA(a.sources);
      install(cost.total + B_BYTES);
      const registry = getAssetRegistry();
      const attach = registry.attachDocumentRelease.bind(registry);
      const spy = vi.spyOn(registry, 'attachDocumentRelease').mockImplementation((id, release, generation) => {
        if (when.startsWith('after')) attach(id, release, generation);
        throw new Error('attach broke');
      });

      await expect(reserve(fileB().file, a.picked())).rejects.toThrow('attach broke');

      ledger.assertConsistent();
      expect(ledger.snapshot()).toMatchObject({ ...empty(), availableBytes: cost.total + B_BYTES });
      spy.mockRestore();
      const grant = await admit(a.picked());
      expect(ledger.snapshot()).toMatchObject({ liveBytes: cost.total, availableBytes: 0 });
      // A release left behind by the throwing call is spent: disposing A returns only this admission's part.
      registry.disposeDocument(a.documentId);
      expect(ledger.snapshot().liveBytes).toBe(cost.workspace);
      abandon(grant);
    }
  );
});

describe('the display canvas list', () => {
  it('is what the census counts as display bytes, each canvas once at its own size', () => {
    const a = openA();
    expect(DISPLAY_CANVAS_COUNT).toBe(4);
    DISPLAY_CANVAS_REFS.forEach((key, index) => {
      Object.assign(a.store()[key].current!, { width: 10 ** index, height: 1 });
    });
    const census = takeOutgoingPhotoCensus(a.sources);
    expect(census).toMatchObject({ ok: true, displayBytes: 4 * (1 + 10 + 100 + 1000) });
  });
});

describe('a second photo that was never published, after another document replaced A', () => {
  it('returns its scratch and its whole charge whatever size the canvases are now', async () => {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES);
    const grant = await admit(a.picked());
    const other = `replacement-${++sequence}`;
    opened.push(other);
    showDocument(a, other, { [other]: imageLayer(other, bitmap(3, 3)) }, false);
    showCanvases(a, 40, 30);
    grant.pending.fail();

    expect(grant.outgoing.drain()).toEqual({ ok: true });
    expect(grant.outgoing.rollback()).toBe(true);

    expect(ledger.snapshot()).toMatchObject(empty());
  });
});

describe('publication that was not committed', () => {
  it('cannot be rolled back while the second photo is the live one', async () => {
    const a = openA();
    install(1_000_000);
    const grant = await admit(a.picked());
    publishB(a, grant);
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    const before = ledger.snapshot();

    expect(grant.outgoing.rollback()).toBe(false);

    expect(ledger.snapshot()).toEqual(before);
    expect(grant.outgoing.commit(incomingId)).toBe(true);
  });
});

describe('a commit that comes after the switch back to A', () => {
  /** B published and drained on screen at 40 x 30, then A shown again, with nothing committed yet. */
  async function backOnA() {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES + 1_000_000);
    const grant = await admit(a.picked());
    const documentId = publishB(a, grant);
    showCanvases(a, 40, 30);
    expect(grant.outgoing.drain()).toEqual({ ok: true });
    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    return { a, cost, grant, documentId };
  }

  it.each([
    ['straight away', false],
    ['after a recharge on A', true],
  ])('covers and watches B when it comes %s', async (_label, recharged) => {
    const { a, cost, grant, documentId } = await backOnA();
    if (recharged) expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    const watched = vi.spyOn(getAssetRegistry(), 'attachDocumentRelease');

    expect(grant.outgoing.commit(documentId)).toBe(true);

    expect(watched.mock.calls.map(([id]) => id)).toEqual([documentId]);
    watched.mockRestore();
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));

    getAssetRegistry().disposeDocument(documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.total);
  });

  it('does not take the outgoing photo for the second one', async () => {
    const { a, grant } = await backOnA();
    expect(grant.outgoing.commit(a.documentId)).toBe(false);
  });
});

describe('an admission that was rolled back', () => {
  it('leaves nothing for the disposal of A to run', async () => {
    const a = openA();
    install(1_000_000);
    const registry = getAssetRegistry();
    const attach = registry.attachDocumentRelease.bind(registry);
    const ran = vi.fn();
    const spy = vi.spyOn(registry, 'attachDocumentRelease').mockImplementation((id, release, generation) =>
      attach(
        id,
        () => {
          ran();
          release();
        },
        generation
      )
    );
    abandon(await admit(a.picked()));
    spy.mockRestore();

    registry.disposeDocument(a.documentId);

    expect(ran).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject(empty());
  });
});

describe('the display entry while both photos are open', () => {
  it('stays at the size of A when a smaller B is drained, and covers a switch back and forth with no recharge', async () => {
    const { a, cost, grant, documentId } = await published(10, 10);
    grant.outgoing.drain();
    const both = cost.total + B_RASTER;
    expect(ledger.snapshot().liveBytes).toBe(both);

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    expect(ledger.snapshot().liveBytes).toBe(both);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(both);

    switchTo(a, documentId);
    showCanvases(a, 10, 10);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(both);
  });

  it('covers a smaller B closed back to A with no recharge', async () => {
    const { a, cost, grant, documentId } = await published(10, 10);
    grant.outgoing.drain();

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    getAssetRegistry().disposeDocument(documentId);

    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.total);
  });

  it('keeps the size of a larger parked B through a recharge, and shrinks once B is closed', async () => {
    const { a, cost, grant, documentId } = await published(40, 30);
    grant.outgoing.drain();

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));

    getAssetRegistry().disposeDocument(documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.total);
  });

  it('shrinks to the smaller B once the larger A is closed, with no recharge', async () => {
    const { a, cost, grant } = await published(10, 10);
    grant.outgoing.drain();

    getAssetRegistry().disposeDocument(a.documentId);

    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace - A_DISPLAY + displayOf(10, 10) + B_RASTER);
  });
});

describe('rules that only a particular order of events shows', () => {
  it.each(['before', 'after'])(
    'still commits when the registry throws %s it watches the disposal of B',
    async (when) => {
      const a = openA();
      install(1_000_000);
      const grant = await admit(a.picked());
      const documentId = publishB(a, grant);
      const registry = getAssetRegistry();
      const attach = registry.attachDocumentRelease.bind(registry);
      const spy = vi.spyOn(registry, 'attachDocumentRelease').mockImplementation((id, release, generation) => {
        if (when === 'after') attach(id, release, generation);
        throw new Error('attach broke');
      });

      expect(grant.outgoing.commit(incomingId)).toBe(true);
      spy.mockRestore();
      expect(grant.outgoing.drain()).toEqual({ ok: true });
      releaseWorkspaceCharge(a.sources);
      registry.disposeDocument(a.documentId);
      registry.disposeDocument(documentId);

      ledger.assertConsistent();
      expect(ledger.snapshot()).toMatchObject(empty());
    }
  );

  /** B committed while the canvases still have A's size, as when the replacements are only staged. */
  async function committedBeforeItsCanvases(spare: number) {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES + spare);
    const grant = await admit(a.picked());
    publishB(a, grant);
    expect(grant.outgoing.commit(incomingId)).toBe(true);
    showCanvases(a, 40, 30);
    return { a, cost, grant };
  }

  it('remembers the size of B from the drain, for a later switch back to A', async () => {
    const { a, cost, grant } = await committedBeforeItsCanvases(1_000_000);
    expect(grant.outgoing.drain()).toEqual({ ok: true });

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });

    expect(ledger.snapshot().liveBytes).toBe(liveWithB(cost, 40, 30));
  });

  it('remembers the size of B from a refused drain too', async () => {
    const { a, grant } = await committedBeforeItsCanvases(0);
    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'over-budget' });

    switchTo(a, a.documentId);
    showCanvases(a, 30, 20);

    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'over-budget' });
    expect(grant.scratch!.held).toBe(true);
  });

  it('still requires the charge of a committed B after the user has switched back to A', async () => {
    const { a, grant } = await published(40, 30, 0);
    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'over-budget' });

    switchTo(a, a.documentId);

    expect(grant.outgoing.drain()).toMatchObject({ ok: false, reason: 'over-budget' });
    expect(grant.scratch!.held).toBe(true);
  });

  /** An admission in flight at 30 x 20, then a second one that sees 40 x 30 and is refused at B's reservation. */
  async function refusedBesideAnother() {
    const a = openA();
    const cost = costOfA(a.sources);
    install(cost.total + B_BYTES + A_DISPLAY);
    await admit(a.picked());
    showCanvases(a, 40, 30);
    return { a, before: ledger.snapshot() };
  }

  it('puts the display entry back when a refused admission had grown it', async () => {
    const { a, before } = await refusedBesideAnother();

    expect(await refusalOf(a.picked())).toBe('over-budget');

    ledger.assertConsistent();
    expect(ledger.snapshot()).toEqual(before);
    // Nor is the size the refused admission saw remembered for A.
    showCanvases(a, 30, 20);
    expect(rechargeWorkspaceDisplay(a.sources)).toEqual({ ok: true });
    expect(ledger.snapshot().liveBytes).toBe(before.liveBytes);
  });

  it('gives back what the refused admission took before it restores the display entry', async () => {
    const { a } = await refusedBesideAnother();
    const events: string[] = [];
    const adopt = ledger.adopt.bind(ledger);
    vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
      const kind = String(identity).startsWith('outgoing-display:') ? `display ${bytes}` : 'lease';
      events.push(`take ${kind}`);
      const capability = adopt(identity, bytes);
      return {
        ...capability,
        release: () => {
          events.push(`release ${kind}`);
          return capability.release();
        },
      };
    });

    expect(await refusalOf(a.picked())).toBe('over-budget');

    const restored = events.lastIndexOf(`take display ${A_DISPLAY}`);
    expect(restored).toBeGreaterThan(events.lastIndexOf('release lease'));
    expect(events.lastIndexOf('release lease')).toBeGreaterThan(-1);
  });

  it('replaces the photo part of an earlier published admission of the same photo', async () => {
    const a = openA();
    install(1_000_000);
    const stringsOfA = () => {
      const census = takeOutgoingPhotoCensus(a.sources);
      if (!census.ok) throw new Error(census.detail);
      const bytes = census.stringBytes.photo;
      const generation = getAssetRegistry().getDocumentGeneration(a.documentId);
      return { key: `outgoing-photo:${a.documentId}:${generation}:${bytes}`, bytes };
    };
    const earlier = stringsOfA();
    const first = await admit(a.picked());
    const b = publishB(a, first);
    first.outgoing.commit(incomingId);
    first.outgoing.drain();
    getAssetRegistry().disposeDocument(b);
    switchTo(a, a.documentId, { fileName: 'a file name long enough to change the size of the strings.png' });
    const later = stringsOfA();
    expect(later.key).not.toBe(earlier.key);

    const second = await admit(a.picked());
    expect(isHeld(earlier.key, earlier.bytes)).toBe(true);
    publishB(a, second);
    second.outgoing.commit(incomingId);
    second.outgoing.drain();

    expect(isHeld(earlier.key, earlier.bytes)).toBe(false);
    expect(isHeld(later.key, later.bytes)).toBe(true);
  });

  it('gives up the display entry on the old ledger when the workspace is charged on another', () => {
    const a = openA();
    const cost = costOfA(a.sources);
    const observed = observeOutgoingPhoto(a.picked());
    if (!observed.ok) throw new Error(observed.detail);
    const old = new WorkspaceMemoryLedger(1_000_000);
    const next = new WorkspaceMemoryLedger(1_000_000);
    const first = observed.charge(old);
    const second = observed.charge(next);
    if (!first.ok || !second.ok) throw new Error('refused');

    expect(old.snapshot().liveBytes).toBe(cost.total - A_DISPLAY);
    expect(next.snapshot().liveBytes).toBe(cost.total);

    first.rollback();
    second.rollback();
    expect(old.snapshot()).toMatchObject(empty());
    expect(next.snapshot()).toMatchObject(empty());
  });
});
