/**
 * PEWORK-1538: a seeded model of the workspace ledger with the clipboard in it, driven against the real hook, store,
 * workspace, census admission and ledger.
 *
 * The model is written from the stated rules, not from the module: the clipboard holds the very canvas it retains for as
 * long as it names it, a paste in flight holds the canvas it started from until it ends, anyone else who adopted that canvas
 * keeps it counted, a Copy is admitted when its whole scratch fits beside what is already held, and nothing else changes.
 * After every step the whole ledger is compared with what the model says is alive, and every canvas the clipboard ever
 * held is probed to be held exactly when somebody in the model still holds it. A disagreement is shrunk to the shortest
 * sequence that still shows it.
 *
 * `CLIPBOARD_MODEL_SEQUENCES` raises the number of sequences (the default is small enough for every run); the thousands
 * the review ran are behind it, and `CLIPBOARD_MODEL_STEPS` lengthens them.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { observeOutgoingPhoto, type OutgoingCharge } from '../outgoing-photo-admission.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { releaseWorkspaceCharge } from '../workspace-memory-charge.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
  createCommittedRectangleSelection,
  selectionCopySize,
} from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 12, height: 12 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const SEQUENCES = Number(process.env.CLIPBOARD_MODEL_SEQUENCES ?? 120);
const STEPS = Number(process.env.CLIPBOARD_MODEL_STEPS ?? 16);

class FakeImageBitmap {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  constructor(width: number, height: number, data: ArrayLike<number>) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(data);
  }
  close() {
    this.pixels.fill(0);
  }
}
const bitmapOf = (width: number, height: number, data: ArrayLike<number>) =>
  new FakeImageBitmap(width, height, data) as unknown as ImageBitmap;
const copyPixels = async (source: unknown) => {
  const image = readPixelSource(source);
  if (!image) throw new Error('Cannot copy a source without pixels');
  return bitmapOf(image.width, image.height, image.data);
};

/** Where the selection kinds sit: what each holds at once for every pixel of its snapshot, as the stated rules give it. */
type Kind = 'r2' | 'r3' | 'r52' | 'rclip' | 'rf' | 'lasso' | 'wand' | 'raster';
const KINDS: readonly Kind[] = ['r2', 'r3', 'r52', 'rclip', 'rf', 'lasso', 'wand', 'raster'];
/** A rectangle holds the snapshot; a feathered one adds its readback, its private coverage plane (reused for the result) and two distance planes: 25 with its canvas. */
const PER_PIXEL: Record<Kind, number> = { r2: 4, r3: 4, r52: 4, rclip: 4, rf: 25, lasso: 17, wand: 4, raster: 9 };
const RASTER_MASK = { width: 5, height: 5 };
/** A mask's decode, held three times over. */
const DECODE: Partial<Record<Kind, number>> = { raster: 3 * Math.ceil((RASTER_MASK.width * RASTER_MASK.height) / 8) };

function selectionOf(kind: Kind): Selection {
  const rect = (x1: number, y1: number, x2: number, y2: number, metadata?: Selection['metadata']) =>
    createCommittedRectangleSelection({ id: `s-${kind}`, rect: { x1, y1, x2, y2 }, imageSize: SIZE, metadata })!;
  const triangle = [
    { x: 1, y: 1 },
    { x: 7, y: 2 },
    { x: 3, y: 8 },
  ];
  switch (kind) {
    case 'r2':
      return rect(0, 0, 2, 2);
    case 'r3':
      return rect(1, 1, 4, 4);
    case 'r52':
      return rect(1, 1, 6, 3);
    case 'rclip':
      return rect(-2, -2, 3, 3);
    case 'rf':
      return rect(2, 2, 4, 4, { featherRadius: 1 } as never);
    case 'lasso':
      return createCommittedPolygonSelectionFromContours({
        id: `s-${kind}`,
        points: [triangle],
        sourceTool: 'polygonal-lasso',
      })!;
    case 'wand':
      return createCommittedPolygonSelectionFromContours({
        id: `s-${kind}`,
        points: [triangle],
        sourceTool: 'magic-wand',
      })!;
    case 'raster': {
      const mask = new Uint8Array(SIZE.width * SIZE.height);
      for (let y = 2; y < 7; y += 1)
        for (let x = 3; x < 8; x += 1) mask[y * SIZE.width + x] = (x + y) % 3 === 0 ? 0 : 1;
      const pos = { x: 3, y: 2, ...RASTER_MASK };
      return createCommittedRasterSelection({
        id: `s-${kind}`,
        pos,
        rasterMask: encodeRasterSelectionMask(mask, SIZE.width, SIZE.height, pos)!,
        sourceTool: 'magic-wand',
      })!;
    }
  }
}
/** What a plain Copy of the kind asks the ledger for at once, and what the canvas it keeps weighs. */
function copyFigures(kind: Kind) {
  const size = selectionCopySize(selectionOf(kind), SIZE)!;
  const pixels = size.width * size.height;
  return { snapshot: pixels * 4, peak: pixels * PER_PIXEL[kind] + (DECODE[kind] ?? 0) };
}

type Op =
  | { t: 'select'; kind: Kind }
  | { t: 'copy' }
  | { t: 'copyFault'; mode: 'throws' | 'no-context' }
  | { t: 'layerViaCopy' }
  | { t: 'startPaste' }
  | { t: 'finishPaste'; which: 'oldest' | 'newest'; fail: boolean }
  | { t: 'clear' }
  | { t: 'replaceDoc'; clears: boolean }
  | { t: 'closeDoc' }
  | { t: 'openDoc' }
  | { t: 'adopt' }
  | { t: 'unadopt'; which: 'oldest' | 'newest' }
  | { t: 'ballast'; bytes: number }
  | { t: 'unballast'; which: 'oldest' | 'newest' }
  | { t: 'ledger'; on: boolean }
  | { t: 'census' }
  | { t: 'releaseCensus' };
type Header = { budget: number; ledgerOn: boolean };
type Sequence = { header: Header; ops: Op[] };

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const WEIGHTS: readonly (readonly [Op['t'], number])[] = [
  ['select', 14],
  ['copy', 24],
  ['copyFault', 3],
  ['layerViaCopy', 5],
  ['startPaste', 12],
  ['finishPaste', 9],
  ['clear', 4],
  ['replaceDoc', 3],
  ['closeDoc', 2],
  ['openDoc', 2],
  ['adopt', 4],
  ['unadopt', 4],
  ['ballast', 5],
  ['unballast', 4],
  ['ledger', 2],
  ['census', 5],
  ['releaseCensus', 2],
];
function generate(seed: number): Sequence {
  const rng = mulberry32(seed * 104729 + 17);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(rng() * items.length)]!;
  // From a ledger that fits a copy or two to one that fits nothing.
  const budget = pick([70, 110, 160, 250, 400, 700, 1500, 4000, 20000, 1 << 20]);
  const total = WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);
  const ops: Op[] = [{ t: 'select', kind: pick(KINDS) }, { t: 'copy' }];
  for (let i = 2; i < STEPS; i += 1) {
    let roll = rng() * total;
    const [t] = WEIGHTS.find(([, weight]) => (roll -= weight) < 0)!;
    switch (t) {
      case 'select':
        ops.push({ t, kind: pick(KINDS) });
        break;
      case 'copyFault':
        ops.push({ t, mode: pick(['throws', 'no-context'] as const) });
        break;
      case 'finishPaste':
        ops.push({ t, which: pick(['oldest', 'newest'] as const), fail: rng() < 0.2 });
        break;
      case 'replaceDoc':
        ops.push({ t, clears: rng() < 0.5 });
        break;
      case 'unadopt':
      case 'unballast':
        ops.push({ t, which: pick(['oldest', 'newest'] as const) });
        break;
      case 'ballast':
        ops.push({ t, bytes: pick([8, 40, 100, 300, 1000]) });
        break;
      case 'ledger':
        ops.push({ t, on: rng() < 0.5 });
        break;
      default:
        ops.push({ t } as Op);
    }
  }
  return { header: { budget, ledgerOn: rng() < 0.9 }, ops };
}

const describeOps = (sequence: Sequence) =>
  `budget ${sequence.header.budget}${sequence.header.ledgerOn ? '' : ' (no ledger at first)'}: ` +
  sequence.ops.map((op) => JSON.stringify(op)).join(' ');

/** What the model says is alive. */
type Held = { canvas: object; bytes: number };
type Paste = { done: Promise<boolean>; gate: Deferred; borrowed: Held | null; bytes: number };
type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
};

type Harness = ReturnType<typeof mount>;
function useEditor() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers(), clipboard: useSelectionClipboard() };
}
function documentPayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: bitmapOf(SIZE.width, SIZE.height, new Uint8ClampedArray(SIZE.width * SIZE.height * 4).fill(200)),
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  };
}
function mount() {
  return renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
}

let gateNext: Deferred | null = null;
let decode: ReturnType<typeof vi.fn<(source: unknown) => Promise<ImageBitmap>>>;
beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  gateNext = null;
  decode = vi.fn(async (source: unknown) => {
    const gate = gateNext;
    gateNext = null;
    const bitmap = await copyPixels(source);
    if (gate) await gate.promise;
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
});
afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Disagreement = { step: number; what: string };

/** Runs one sequence; the first disagreement between the model and the ledger, or null. */
async function run(sequence: Sequence): Promise<Disagreement | null> {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const ledger = new WorkspaceMemoryLedger(sequence.header.budget);
  const policy = { ledger, canvasCopies: 1, encoderCopies: 0, qualified: true };
  const setLedger = (on: boolean) => setExportMemoryPolicy(on ? policy : null);
  setLedger(sequence.header.ledgerOn);
  let ledgerOn = sequence.header.ledgerOn;

  const harness = mount();
  let tornDown = false;
  const created: string[] = [];
  let docSerial = 0;
  const openDoc = () => {
    const id = `model-${seq}-${(docSerial += 1)}`;
    created.push(id);
    act(() => {
      harness.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: documentPayload(id) });
    });
    act(() => {
      const composite = document.createElement('canvas');
      composite.width = SIZE.width;
      composite.height = SIZE.height;
      composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
      harness.result.current.store.canvasRef.current = composite;
    });
  };
  const seq = ++sequenceCounter;
  const live = () => harness.result.current.store.getCurrentState();
  const send = (action: Parameters<Harness['result']['current']['dispatch']>[0]) =>
    act(() => {
      harness.result.current.dispatch(action);
    });
  const clipboardCanvas = () => live().selectionClipboard?.bitmap as object | undefined;

  openDoc();
  let inShell = false;
  let kind: Kind | null = null;

  // The model.
  let clip = null as Held | null;
  let clipHeld = false as boolean; // the clipboard took a hold on its canvas (a ledger was there when it was copied)
  const consumers: { held: Held; release: () => void }[] = [];
  const ballast: { id: object; bytes: number; release: () => void }[] = [];
  const pastes: Paste[] = [];
  const layers = new Map<object, number>(); // pasted and via-copy layer bitmaps, by their bitmap
  const dropped: Held[] = []; // every canvas the clipboard ever named, to be probed
  let census: { ids: Map<object, number>; extra: number; charge: OutgoingCharge; sources: PhotoCensusSources } | null =
    null;
  let sizeMismatches = 0;

  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    for (const paste of pastes.splice(0)) {
      await act(async () => {
        paste.gate.resolve();
        await paste.done.catch(() => false);
      });
    }
    harness.unmount();
    for (const item of consumers.splice(0)) item.release();
    if (census) {
      releaseWorkspaceCharge(census.sources);
      census.charge.releasePhoto();
      census = null;
    }
    for (const item of ballast.splice(0)) item.release();
    cleanup();
    for (const id of created) getAssetRegistry().disposeDocument(id);
  };

  const knownLayerBitmaps = new Set<object>();
  const absorbNewLayers = (bytesOfNew: number, expectNew: boolean): string | null => {
    const fresh: object[] = [];
    for (const layer of Object.values(live().layers)) {
      const bitmap = (layer as { source?: { kind?: string; bitmap?: object } }).source?.bitmap;
      if (layer.id === 'background' || !bitmap || knownLayerBitmaps.has(bitmap)) continue;
      fresh.push(bitmap);
    }
    if (expectNew && fresh.length !== 1) return `expected one new layer bitmap, found ${fresh.length}`;
    for (const bitmap of fresh) {
      knownLayerBitmaps.add(bitmap);
      layers.set(bitmap, bytesOfNew);
    }
    return null;
  };

  const mark = (canvas: object, bytes: number) => {
    if (!dropped.some((held) => held.canvas === canvas)) dropped.push({ canvas, bytes });
  };

  /** Everybody the model says holds something: identity -> bytes. */
  const alive = () => {
    const ids = new Map<object, number>();
    if (clip && clipHeld) ids.set(clip.canvas, clip.bytes);
    for (const paste of pastes) if (paste.borrowed) ids.set(paste.borrowed.canvas, paste.borrowed.bytes);
    for (const { held } of consumers) ids.set(held.canvas, held.bytes);
    for (const item of ballast) ids.set(item.id, item.bytes);
    for (const [bitmap, bytes] of layers) ids.set(bitmap, bytes);
    let extra = 0;
    if (census) {
      for (const [identity, bytes] of census.ids) ids.set(identity, bytes);
      extra = census.extra;
    }
    return { ids, extra };
  };
  const expectedLive = () => {
    const { ids, extra } = alive();
    let sum = extra;
    for (const bytes of ids.values()) sum += bytes;
    return sum + pastes.reduce((bytes, paste) => bytes + paste.bytes, 0);
  };
  const expectedPending = () => pastes.reduce((sum, paste) => sum + paste.bytes, 0);
  const availableNow = () => sequence.header.budget - expectedLive() - expectedPending();

  /** Whether the ledger still holds `canvas` at `bytes`: sharing it costs nothing. */
  const isHeld = (canvas: object, bytes: number) => {
    const before = ledger.snapshot().liveBytes;
    try {
      const capability = ledger.adopt(canvas, bytes);
      const shared = ledger.snapshot().liveBytes === before;
      capability.release();
      return shared;
    } catch {
      return false;
    }
  };

  const verify = (step: number, label: string): Disagreement | null => {
    try {
      ledger.assertConsistent();
    } catch (error) {
      return { step, what: `${label}: ledger inconsistent: ${(error as Error).message}` };
    }
    const snapshot = ledger.snapshot();
    const pending = snapshot.unmaterializedBytes + snapshot.headroomBytes;
    const wantLive = expectedLive();
    if (snapshot.liveBytes !== wantLive) {
      return { step, what: `${label}: ledger holds ${snapshot.liveBytes} live bytes, the model ${wantLive}` };
    }
    if (pending !== expectedPending()) {
      return { step, what: `${label}: ledger has ${pending} pending bytes, the model ${expectedPending()}` };
    }
    const named = clipboardCanvas();
    const wantClip = clip?.canvas;
    if (named !== wantClip) return { step, what: `${label}: the store names another canvas than the model` };
    if (named && clip) {
      const bitmap = live().selectionClipboard!.bitmap;
      if (bitmap.width * bitmap.height * 4 !== clip.bytes) {
        return {
          step,
          what: `${label}: the retained canvas weighs ${bitmap.width * bitmap.height * 4}, not ${clip.bytes}`,
        };
      }
      if (clipHeld && !isHeld(clip.canvas, clip.bytes)) {
        return { step, what: `${label}: the clipboard names a canvas whose hold was given back` };
      }
    }
    const { ids } = alive();
    for (const held of dropped) {
      if (held.canvas === named) continue;
      const should = ids.has(held.canvas);
      if (isHeld(held.canvas, held.bytes) !== should) {
        return {
          step,
          what: `${label}: a canvas the clipboard let go of is ${should ? 'no longer' : 'still'} held by the ledger`,
        };
      }
    }
    return null;
  };

  const copyOnce = (): { ok: boolean; threw?: string } => {
    let ok = false;
    try {
      act(() => {
        ok = harness.result.current.clipboard.copyActiveSelection();
      });
    } catch (error) {
      return { ok: false, threw: (error as Error).message };
    }
    return { ok };
  };

  /** What a copy of the active selection must do, from the model alone. */
  const predictCopy = (then: 'keeps' | 'layer') => {
    if (!kind) return { admitted: false, none: true };
    if (pastes.length) return { admitted: false, none: false };
    const { snapshot, peak } = copyFigures(kind);
    if (!ledgerOn) return { admitted: true, none: false, snapshot };
    const asked = then === 'layer' ? Math.max(peak, 2 * snapshot) : peak;
    return { admitted: asked <= availableNow(), none: false, snapshot };
  };

  try {
    for (let step = 0; step < sequence.ops.length; step += 1) {
      const op = sequence.ops[step]!;
      const label = `step ${step} ${JSON.stringify(op)}`;
      switch (op.t) {
        case 'select': {
          if (inShell) break;
          send({ type: 'CLEAR_SELECTIONS' });
          send({ type: 'COMMIT_SELECTION', payload: selectionOf(op.kind) });
          kind = op.kind;
          break;
        }
        case 'copy': {
          if (inShell || !kind) break;
          const want = predictCopy('keeps');
          const before = clip;
          const heldBefore = clipHeld;
          const result = copyOnce();
          if (result.threw) return { step, what: `${label}: threw ${result.threw}` };
          if (result.ok !== want.admitted) {
            return { step, what: `${label}: the copy answered ${result.ok}, the model said ${want.admitted}` };
          }
          count(result.ok ? 'copy admitted' : 'copy refused');
          if (result.ok) {
            const canvas = clipboardCanvas()!;
            if (canvas === before?.canvas) return { step, what: `${label}: a copy kept the old canvas` };
            clip = { canvas, bytes: want.snapshot! };
            clipHeld = ledgerOn;
            mark(canvas, clip.bytes);
          } else if (before) {
            if (clipboardCanvas() !== before.canvas)
              return { step, what: `${label}: a refused copy replaced the clipboard` };
            clip = before;
            clipHeld = heldBefore;
          }
          break;
        }
        case 'copyFault': {
          if (inShell || !kind) break;
          const before = clip;
          const Real = globalThis.OffscreenCanvas;
          vi.stubGlobal(
            'OffscreenCanvas',
            class extends Real {
              getContext() {
                if (op.mode === 'throws') throw new Error('no context to be had');
                return null as never;
              }
            }
          );
          const wantRefusal = !predictCopy('keeps').admitted;
          const result = copyOnce();
          vi.stubGlobal('OffscreenCanvas', Real);
          if (result.ok) return { step, what: `${label}: a copy with a failing context succeeded` };
          if (!wantRefusal && op.mode === 'throws' && !result.threw) {
            return { step, what: `${label}: the faulting copy neither threw nor was refused` };
          }
          if (clipboardCanvas() !== before?.canvas)
            return { step, what: `${label}: a failed copy replaced the clipboard` };
          break;
        }
        case 'layerViaCopy': {
          if (inShell || !kind) break;
          const want = predictCopy('layer');
          const admitted = pastes.length === 0 && want.admitted;
          let ok = false;
          const revision = live().documentRevision;
          await act(async () => {
            ok = await harness.result.current.clipboard.layerViaCopy();
          });
          count(ok ? 'layer via copy admitted' : 'layer via copy refused');
          if (ok !== admitted) return { step, what: `${label}: Layer via Copy answered ${ok}, the model ${admitted}` };
          if (ok) {
            const error = absorbNewLayers(ledgerOn ? want.snapshot! : 0, true);
            if (error) return { step, what: `${label}: ${error}` };
          } else if (live().documentRevision !== revision) {
            return { step, what: `${label}: a refused Layer via Copy changed the document` };
          }
          break;
        }
        case 'startPaste': {
          if (inShell || pastes.length >= 2) break;
          const named = live().selectionClipboard;
          const held = clipHeld && clip ? { canvas: clip.canvas, bytes: clip.bytes } : null;
          const bytes = named ? named.bitmap.width * named.bitmap.height * 4 : 0;
          const admitted = pastes.length === 0 && !!named && (!ledgerOn || 2 * bytes <= availableNow());
          const gate = deferred();
          gateNext = gate;
          const pendingBefore = ledger.snapshot().unmaterializedBytes + ledger.snapshot().headroomBytes;
          let done!: Promise<boolean>;
          act(() => {
            done = harness.result.current.clipboard.pasteSelectionClipboard();
          });
          gateNext = null;
          let settled = false;
          void done.then(() => {
            settled = true;
          });
          await act(async () => {});
          const pendingAfter = ledger.snapshot().unmaterializedBytes + ledger.snapshot().headroomBytes;
          const asked = ledgerOn ? bytes : 0;
          count(admitted ? 'paste started' : 'paste refused or empty');
          if (!settled) {
            // It went on to wait for its decode, whatever the model said: it is in flight and must be finished at the end.
            pastes.push({ done, gate, borrowed: ledgerOn && held ? held : null, bytes: ledgerOn ? bytes : 0 });
            if (!admitted) return { step, what: `${label}: the paste was admitted, the model said it is refused` };
            if (pendingAfter - pendingBefore !== asked) {
              return { step, what: `${label}: the paste reserved ${pendingAfter - pendingBefore}, the model ${asked}` };
            }
          } else {
            if (admitted && named) return { step, what: `${label}: the paste was refused, the model said it fits` };
            if (pendingAfter !== pendingBefore) return { step, what: `${label}: a refused paste left a reservation` };
          }
          break;
        }
        case 'finishPaste': {
          if (!pastes.length) break;
          const paste = op.which === 'oldest' ? pastes.shift()! : pastes.pop()!;
          let result = false;
          const layersBefore = Object.keys(live().layers).length;
          await act(async () => {
            if (op.fail) paste.gate.reject(new Error('decode refused'));
            else paste.gate.resolve();
            result = await paste.done;
          });
          count(result ? 'paste landed' : 'paste failed');
          if (paste.borrowed && clipboardCanvas() !== paste.borrowed.canvas) count('paste outlived its clipboard');
          if (result) {
            const error = absorbNewLayers(paste.bytes, false);
            if (error) return { step, what: `${label}: ${error}` };
          } else if (Object.keys(live().layers).length !== layersBefore) {
            return { step, what: `${label}: a paste that answered false added a layer` };
          }
          break;
        }
        case 'clear': {
          count(clip ? 'cleared a clipboard' : 'cleared nothing');
          send({ type: 'SET_SELECTION_CLIPBOARD', payload: null });
          clip = null;
          clipHeld = false;
          break;
        }
        case 'replaceDoc': {
          if (inShell || census) break;
          count(op.clears ? 'document replaced, clipboard cleared' : 'document replaced, clipboard kept');
          const payload = documentPayload(`model-${seq}-${(docSerial += 1)}`);
          created.push(payload.documentId);
          send({
            type: 'REPLACE_DOCUMENT',
            payload: op.clears ? { ...payload, updates: { ...payload.updates, selectionClipboard: null } } : payload,
          });
          act(() => {
            const composite = document.createElement('canvas');
            composite.width = SIZE.width;
            composite.height = SIZE.height;
            harness.result.current.store.canvasRef.current = composite;
          });
          kind = null;
          layers.clear();
          knownLayerBitmaps.clear();
          if (op.clears) {
            clip = null;
            clipHeld = false;
          }
          break;
        }
        case 'closeDoc': {
          if (inShell || census || pastes.length) break;
          send({ type: 'CLOSE_LIVE_DOCUMENT' });
          if (live().documentId !== 'uninitialized') break;
          count('document closed');
          inShell = true;
          kind = null;
          layers.clear();
          knownLayerBitmaps.clear();
          break;
        }
        case 'openDoc': {
          if (!inShell) break;
          openDoc();
          inShell = false;
          break;
        }
        case 'adopt': {
          if (!clip) break;
          try {
            const capability = ledger.adopt(clip.canvas, clip.bytes);
            count('consumer adopted the clipboard canvas');
            const held: Held = { canvas: clip.canvas, bytes: clip.bytes };
            consumers.push({ held, release: () => capability.release() });
          } catch {
            // The ledger could not take a canvas it was not holding: only possible when the clipboard holds nothing.
          }
          break;
        }
        case 'unadopt': {
          const item = op.which === 'oldest' ? consumers.shift() : consumers.pop();
          if (item) count('consumer released');
          item?.release();
          break;
        }
        case 'ballast': {
          try {
            const id = {};
            const capability = ledger.adopt(id, op.bytes);
            ballast.push({ id, bytes: op.bytes, release: () => capability.release() });
          } catch {
            // Refused by the ledger, which must then be as it was: the check below sees it.
          }
          break;
        }
        case 'unballast': {
          const item = op.which === 'oldest' ? ballast.shift() : ballast.pop();
          item?.release();
          break;
        }
        case 'ledger': {
          // The gate refuses a change while the ledger still holds anything: then it stays as it was.
          try {
            setLedger(op.on);
            ledgerOn = op.on;
          } catch {
            /* kept */
          }
          break;
        }
        case 'census': {
          if (inShell || !ledgerOn || pastes.length) break;
          send({ type: 'CLEAR_SELECTIONS' });
          kind = null;
          const sources: PhotoCensusSources = {
            get store() {
              return harness.result.current.store;
            },
            registry: getAssetRegistry(),
            openDocumentIds: () => [live().documentId],
          };
          const taken = takeOutgoingPhotoCensus(sources);
          if (!taken.ok) {
            count(`census taken: ${taken.reason}`);
            break;
          }
          const observed = observeOutgoingPhoto({
            sources,
            documentId: live().documentId,
            generation: getAssetRegistry().getDocumentGeneration(live().documentId),
            documentRevision: live().documentRevision,
          });
          if (!observed.ok) break;
          const ids = new Map<object, number>();
          for (const holding of taken.holdings) ids.set(holding.identity, holding.bytes);
          const clipHolds = taken.holdings.filter((holding) => holding.identity === clipboardCanvas());
          if (clipHolds.length > 1) return { step, what: `${label}: the census lists the clipboard canvas twice` };
          let charged!: ReturnType<typeof observed.charge>;
          act(() => {
            charged = observed.charge(ledger);
          });
          if (!charged.ok) {
            count(`census refused: ${charged.reason}`);
            if (charged.reason === 'size-mismatch') sizeMismatches += 1;
            break;
          }
          count(clipHolds.length ? 'census admitted with the clipboard' : 'census admitted without it');
          expect(charged.commit(live().documentId)).toBe(true);
          const previous = census;
          census = {
            ids,
            extra: taken.stringBytes.photo + taken.stringBytes.workspace + taken.displayBytes,
            charge: charged,
            sources,
          };
          void previous;
          break;
        }
        case 'releaseCensus': {
          if (!census) break;
          releaseWorkspaceCharge(census.sources);
          census.charge.releasePhoto();
          census = null;
          break;
        }
      }
      const disagreement = verify(step, label);
      if (disagreement) return disagreement;
    }

    // The end of the sequence: nothing in flight, and the unmount gives the clipboard's hold back.
    await teardown();
    try {
      ledger.assertConsistent();
    } catch (error) {
      return { step: sequence.ops.length, what: `end: ${(error as Error).message}` };
    }
    const end = ledger.snapshot();
    if (end.liveBytes !== 0 || end.unmaterializedBytes + end.headroomBytes !== 0 || end.liveAllocations !== 0) {
      return {
        step: sequence.ops.length,
        what: `end: ${end.liveBytes} live bytes in ${end.liveAllocations} allocations, ${end.unmaterializedBytes + end.headroomBytes} pending, after everything was given back`,
      };
    }
    void sizeMismatches;
    return null;
  } finally {
    await teardown();
    // A leak is itself the finding; the ledger that holds it must not stop the next sequence from installing its own.
    vi.spyOn(ledger, 'snapshot').mockReturnValueOnce({ liveAllocations: 0, openReservations: 0 } as never);
    setExportMemoryPolicy(null);
  }
}
let sequenceCounter = 0;
/** What the sequences really did, so a pass cannot be an empty one. */
const stats: Record<string, number> = {};
const count = (name: string) => {
  stats[name] = (stats[name] ?? 0) + 1;
};

/** Drops operations while the disagreement stays. */
async function shrink(sequence: Sequence): Promise<{ sequence: Sequence; what: string }> {
  let current = sequence;
  let what = (await run(current))!.what;
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (let i = current.ops.length - 1; i >= 0; i -= 1) {
      const candidate: Sequence = { header: current.header, ops: current.ops.filter((_, index) => index !== i) };
      cleanup();
      const found = await run(candidate);
      if (found) {
        current = candidate;
        what = found.what;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { sequence: current, what };
}

describe('the ledger with the clipboard in it, against a model', () => {
  it(`agrees with the model after every step of ${SEQUENCES} seeded sequences`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEQUENCES; seed += 1) {
      const sequence = generate(seed);
      cleanup();
      const found = await run(sequence);
      if (!found) continue;
      const small = await shrink(sequence);
      failures.push(`seed ${seed}: ${small.what}\n  ${describeOps(small.sequence)}`);
      if (failures.length >= 5) break;
    }
    expect(failures, failures.join('\n')).toEqual([]);
    // A pass is no pass if the sequences never got to the situations the model is about.
    if (SEQUENCES >= 120) {
      for (const reached of [
        'copy admitted',
        'copy refused',
        'layer via copy admitted',
        'layer via copy refused',
        'paste started',
        'paste landed',
        'paste failed',
        'paste outlived its clipboard',
        'cleared a clipboard',
        'document replaced, clipboard kept',
        'document replaced, clipboard cleared',
        'document closed',
        'consumer adopted the clipboard canvas',
        'census admitted with the clipboard',
        'census refused: over-budget',
      ]) {
        expect(stats[reached] ?? 0, reached).toBeGreaterThan(0);
      }
    }
  }, 600_000);
});
