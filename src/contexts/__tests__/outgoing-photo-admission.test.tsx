import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { beginAutosaveActivity } from '../autosave-activity.ts';
import { documentFrameFromSize } from '../document-frame.ts';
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
  const { result } = renderHook(() => useStore(), { wrapper: StoreProvider });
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
        if (result.pending.state === 'pending') result.pending.fail();
        result.scratch?.drained();
        result.outgoing?.releaseWorkspace();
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
function isHeld(identity: object, bytes: number) {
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
    grant.scratch!.drained();
    expect(ledger.snapshot().liveBytes).toBe(cost.total + 24);

    getAssetRegistry().disposeDocument(a.documentId);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveBytes).toBe(cost.workspace + 24);
    // The clipboard is not the photo's to give back.
    expect(isHeld(a.rasters.clip, 324)).toBe(true);

    grant.outgoing.releaseWorkspace();
    grant.outgoing.releaseWorkspace();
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
