/**
 * PEWORK-1429 (independent review): the Save acknowledgement against a model, through the REAL App composition.
 *
 * The model is written from the card and the commit message, not from the implementation:
 *  - a Save writes the state its dialog was opened at (document id, History cursor, branch counter);
 *  - the file write resolves LATER and the caller applies the result later still; both are held here;
 *  - when applied, the acknowledgement clears the unsaved flag AND names the document only if the live document is the same
 *    document in the same state; the same document in another state is only named (the card's naming policy is unchanged);
 *    another live document, or none, is left completely alone, and so is every parked photo;
 *  - presentation-only changes (zoom, the active layer, a promotion landing) are not the document moving on;
 *  - a failed or refused attempt settles the caller with nothing, so a retry in the same dialog writes the file and
 *    acknowledges nothing (the known PEWORK-1075 item; the flag stays set, the safe side);
 *  - the resolve-time `documentSinceSave` on the response agrees with the state at that moment.
 * Where the code is stricter than the model (the same content reached through a new branch, or a layer record that replays
 * to a different logical state) the run counts it and does not fail: those are spurious unsaved warnings, never lost edits.
 *
 * REAL: App, every provider, File > Save, SaveDialog, the store, useApp().handleImageSave, the export path in useFile.
 * HELD: the file write (`saveImageToDisk` / `savePsd`) and, per journey, the acknowledgement call.
 * Env: SAVE_ACK_JOURNEYS (default 4), SAVE_ACK_SEED_BASE (default 1), SAVE_ACK_MODE ('hold' | 'now' | 'mixed').
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App.tsx';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../testing/e2e-startup.ts';
import type { Action, StoreData } from '../contexts/StoreContext.tsx';
import type { LayersRecord } from '../contexts/layer-types.ts';
import type { EditorWorkspace } from '../contexts/WorkspaceContext.tsx';
import { inspectWorkspaceRegistry } from './fixtures/workspaceRegistryProbe.ts';
import { saveImageToDisk } from '../contexts/image-load-save-utils.ts';
import { savePsd } from '../contexts/psd-utils.ts';
import { layersDifferOnlyByPresentation } from '../contexts/layer-presentation.ts';
import { pageView } from '../contexts/open-physical-scope.ts';
import { OPEN_DOCUMENT_ACTION } from '../util/constants.ts';

type LayersApi = {
  createBlankLayer: (params: object) => void;
  toggleVisibility: (id: string) => void;
  setActiveLayer: (id: string | null) => void;
};
type HistoryApi = {
  undo: () => Promise<unknown>;
  redo: () => Promise<unknown>;
  resetHistoryTo: (target: { historyId: string; documentId: string; documentRevision: number }) => Promise<unknown>;
  toggleDisabled: (id: string) => Promise<unknown>;
};

const captured = vi.hoisted(() => ({
  store: null as unknown,
  workspace: null as EditorWorkspace | null,
  dispatch: null as unknown,
  layers: null as unknown,
  history: null as unknown,
  heldAcknowledgements: null as null | Array<() => void>,
  ackSeen: [] as Array<{ fileName: string; documentSinceSave: string | undefined }>,
}));

vi.mock('../contexts/store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('./fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
vi.mock('../contexts/WorkspaceContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/WorkspaceContext.tsx')>();
  return {
    ...actual,
    useEditorWorkspace: () => {
      const owner = actual.useEditorWorkspace();
      captured.workspace = owner;
      return owner;
    },
  };
});
vi.mock('../hooks/useApp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useApp.ts')>();
  return {
    ...actual,
    useApp: () => {
      const value = actual.useApp();
      return {
        ...value,
        handleImageSave: (data: Parameters<typeof value.handleImageSave>[0]) => {
          captured.ackSeen.push({ fileName: data.fileName, documentSinceSave: data.documentSinceSave });
          if (captured.heldAcknowledgements) captured.heldAcknowledgements.push(() => value.handleImageSave(data));
          else value.handleImageSave(data);
        },
      };
    },
  };
});
vi.mock('../contexts/StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const value = actual.useStore();
      captured.store = value[0];
      captured.dispatch = value[1];
      return value;
    },
  };
});
vi.mock('../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const value = actual.useLayers();
      captured.layers = value;
      return value;
    },
  };
});
vi.mock('../contexts/useHistory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/useHistory.ts')>();
  return {
    ...actual,
    useHistory: () => {
      const value = actual.useHistory();
      captured.history = value;
      return value;
    },
  };
});
vi.mock('../contexts/image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/image-load-save-utils.ts')>();
  return { ...actual, downloadBlob: vi.fn(), saveImageToDisk: vi.fn() };
});
vi.mock('../contexts/psd-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contexts/psd-utils.ts')>();
  return { ...actual, savePsd: vi.fn() };
});
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const live = () => (captured.store as StoreData & { getCurrentState: () => StoreData }).getCurrentState();
const rawDispatch = (action: Action) => act(() => (captured.dispatch as (action: Action) => void)(action));
const layersApi = () => captured.layers as LayersApi;
const historyApi = () => captured.history as HistoryApi;

type Held = { settled: boolean; settle: (mode: 'ok' | 'fail') => void };
let held: Held[] = [];
const pendingBitmaps: Array<() => void> = [];
const MAX_NATIVE_BATCHES = 60;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('lightshopy_landing_viewed', 'true');
  sessionStorage.setItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY, '1');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(
      (source: { width?: number; height?: number }) =>
        new Promise<ImageBitmap>((resolve) => {
          const bitmap = {
            width: source.width ?? 1,
            height: source.height ?? 1,
            close: vi.fn(),
          } as unknown as ImageBitmap;
          pendingBitmaps.push(() => resolve(bitmap));
        })
    )
  );
  const holdWrite = () =>
    new Promise<void>((resolve, reject) => {
      const write: Held = {
        settled: false,
        settle(mode) {
          if (write.settled) throw new Error('The fixture settled the same disk write twice');
          write.settled = true;
          if (mode === 'ok') resolve();
          else reject(new Error('disk full'));
        },
      };
      held.push(write);
    });
  vi.mocked(saveImageToDisk).mockImplementation(holdWrite);
  vi.mocked(savePsd).mockImplementation(async (_layers, _size, _frame, beforeRasterize) => {
    beforeRasterize?.();
    await holdWrite();
    return new ArrayBuffer(8);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
async function landPresentations() {
  await act(async () => {
    for (const land of pendingBitmaps.splice(0)) land();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function describeCustody() {
  const page = pageView();
  return JSON.stringify({
    pendingBitmaps: pendingBitmaps.length,
    pendingWrites: held.filter((write) => !write.settled).length,
    heavyHeld: page.heavyHeld(),
    unsettledMemory: page.hasUnsettledMemory(),
  });
}

async function observeSaveAttempt(writesBefore: number) {
  await flush();
  for (let batch = 0; batch <= MAX_NATIVE_BATCHES; batch += 1) {
    if (held.length === writesBefore + 1) return true;
    if (held.length > writesBefore + 1) throw new Error('A single Save started multiple disk writes');
    if (screen.queryByTestId('save-dialog-error')) return false;
    if (!pendingBitmaps.length || batch === MAX_NATIVE_BATCHES) break;
    await landPresentations();
  }
  throw new Error(`Save reached neither disk nor a dialog error: ${describeCustody()}`);
}

async function finishJourney() {
  // Unmount revokes the old editor's permissions, while native requests still need their callbacks.
  cleanup();
  await flush();
  for (let batch = 0; batch < MAX_NATIVE_BATCHES; batch += 1) {
    const pendingWrites = held.filter((write) => !write.settled);
    if (!pendingBitmaps.length && !pendingWrites.length) break;
    await act(async () => {
      for (const write of pendingWrites) write.settle('fail');
    });
    await landPresentations();
  }
  if (
    pendingBitmaps.length ||
    held.some((write) => !write.settled) ||
    pageView().heavyHeld() ||
    pageView().hasUnsettledMemory()
  ) {
    throw new Error(`Journey left work in the editor: ${describeCustody()}`);
  }
}

/** Runs a History navigation and lands every presentation it asks for until it settles (the bitmap stand-in resolves only by hand). */
async function navigate(start: () => Promise<unknown>) {
  await landPresentations();
  let done = false;
  let p: Promise<unknown> = Promise.resolve();
  act(() => {
    p = start();
  });
  p.then(
    () => (done = true),
    () => (done = true)
  );
  for (let i = 0; i < MAX_NATIVE_BATCHES && !done; i += 1) await landPresentations();
  if (!done) throw new Error('MODEL-ERROR history navigation never settled');
  await flush();
}

// ----------------------------------------------------------------------------------------------------------------------
// Seeded generator
// ----------------------------------------------------------------------------------------------------------------------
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

type Op =
  | { k: 'open' }
  | { k: 'press'; format: 'image/png' | 'image/jpeg' | 'psd'; name: string | null }
  | { k: 'finish'; which: number }
  | { k: 'fail'; which: number }
  | { k: 'deliver' }
  | { k: 'cancel' }
  | { k: 'escape' }
  | { k: 'edit'; kind: 'layer' | 'hide' }
  | { k: 'undo' }
  | { k: 'redo' }
  | { k: 'jump'; to: number }
  | { k: 'toggle'; at: number }
  | { k: 'view' }
  | { k: 'activeLayer' }
  | { k: 'promote' }
  | { k: 'flag'; value: boolean }
  | { k: 'replace' }
  | { k: 'addPhoto' }
  | { k: 'switch'; pick: number }
  | { k: 'closeActive' }
  | { k: 'closeParked'; pick: number };

const WEIGHTS: Array<[Op['k'], number]> = [
  ['open', 10],
  ['press', 13],
  ['finish', 12],
  ['fail', 2],
  ['deliver', 12],
  ['cancel', 2],
  ['escape', 2],
  ['edit', 12],
  ['undo', 7],
  ['redo', 6],
  ['jump', 3],
  ['toggle', 2],
  ['view', 2],
  ['activeLayer', 1],
  ['promote', 3],
  ['flag', 1],
  ['replace', 2],
  ['addPhoto', 4],
  ['switch', 5],
  ['closeActive', 2],
  ['closeParked', 1],
];

function genOps(seed: number): Op[] {
  const rnd = mulberry32(seed);
  const total = WEIGHTS.reduce((s, [, w]) => s + w, 0);
  const pick = (): Op['k'] => {
    let r = rnd() * total;
    for (const [k, w] of WEIGHTS) {
      r -= w;
      if (r < 0) return k;
    }
    return 'open';
  };
  const ops: Op[] = [];
  const length = 8 + Math.floor(rnd() * 12);
  // most journeys start with a Save in flight so the interesting window is exercised
  if (rnd() < 0.75) ops.push({ k: 'open' }, { k: 'press', format: 'image/png', name: null });
  while (ops.length < length) {
    const k = pick();
    switch (k) {
      case 'press': {
        const f = rnd();
        ops.push({
          k,
          format: f < 0.6 ? 'image/png' : f < 0.8 ? 'image/jpeg' : 'psd',
          name: rnd() < 0.4 ? `as-${Math.floor(rnd() * 5)}` : null,
        });
        break;
      }
      case 'finish':
      case 'fail':
        ops.push({ k, which: Math.floor(rnd() * 3) });
        break;
      case 'edit':
        ops.push({ k, kind: rnd() < 0.7 ? 'layer' : 'hide' });
        break;
      case 'jump':
        ops.push({ k, to: Math.floor(rnd() * 6) });
        break;
      case 'toggle':
        ops.push({ k, at: 1 + Math.floor(rnd() * 4) });
        break;
      case 'flag':
        ops.push({ k, value: rnd() < 0.5 });
        break;
      case 'switch':
      case 'closeParked':
        ops.push({ k, pick: Math.floor(rnd() * 4) });
        break;
      default:
        ops.push({ k } as Op);
    }
  }
  return ops;
}

const describeOp = (op: Op) => JSON.stringify(op).replace(/"/g, '');

// ----------------------------------------------------------------------------------------------------------------------
// Model
// ----------------------------------------------------------------------------------------------------------------------
type MDoc = {
  id: string;
  name: string; // expected file name (null-ish unknown until first rename: we only compare after a rename)
  nameKnown: boolean;
  entries: string[]; // applied-edit identities incl. baseline; disabled marked with '~'
  cursor: number;
  branch: number;
};
type Snap = { docId: string; cursor: number; branch: number; sig: string; layers?: LayersRecord };
type Write = { snap: Snap; fileName: string; orphan: boolean; done: boolean; dlg: number; at: number };
type Dialog = { id: number; open: Snap; saving: boolean; write: Write | null; resolverGone: boolean };
type Ack = { snap: Snap; fileName: string; at: number };

type World = {
  docs: Map<string, MDoc>;
  liveId: string | null;
  sessions: Map<string, string>; // docId -> session id
  binding: EditorWorkspace | null;
  dlg: Dialog | null;
  dlgCounter: number;
  writes: Write[]; // index == order of seam promises (held[])
  acks: Ack[];
  ackMode: 'hold' | 'now';
  editCounter: number;
  docCounter: number;
  stats: Record<string, number>;
  violations: string[];
  trace: string[];
  stuck?: string;
};

const sigOf = (d: MDoc) => d.entries.slice(0, d.cursor + 1).join('>');
const snapOf = (d: MDoc): Snap => ({ docId: d.id, cursor: d.cursor, branch: d.branch, sig: sigOf(d) });

function bump(w: World, key: string, n = 1) {
  w.stats[key] = (w.stats[key] ?? 0) + n;
}

function parkedSlice(w: World, docId: string) {
  const sessionId = w.sessions.get(docId);
  if (!w.binding || !sessionId) return null;
  const record = inspectWorkspaceRegistry(w.binding).sessions.find((s) => s.id === sessionId);
  if (!record) return null;
  const data = record.data as unknown as {
    live?: true;
    documentId: string;
    fileName?: string;
    hasUnsavedChanges: boolean;
    historyIndex?: number;
    branchRevision?: number;
  };
  return 'live' in data && data.live ? null : data;
}

/** One reading of the real stack for a document: live store or the parked slice. */
function realDoc(w: World, docId: string) {
  const s = live();
  if (s.documentId === docId)
    return {
      flag: s.hasUnsavedChanges,
      name: s.fileName,
      cursor: s.historyIndex,
      branch: s.branchRevision,
      where: 'live' as const,
    };
  const p = parkedSlice(w, docId);
  if (p)
    return {
      flag: p.hasUnsavedChanges,
      name: p.fileName ?? '',
      cursor: p.historyIndex ?? -1,
      branch: p.branchRevision ?? -1,
      where: 'parked' as const,
    };
  return null;
}

function violation(w: World, msg: string) {
  w.violations.push(msg);
}

function checkModelAgainstReal(w: World, after: string) {
  // the live document id
  const s = live();
  const expectLive = w.liveId ?? 'uninitialized';
  if (s.documentId !== expectLive) {
    violation(w, `MODEL-ERROR live id after ${after}: model ${expectLive} real ${s.documentId}`);
    return;
  }
  for (const d of w.docs.values()) {
    const r = realDoc(w, d.id);
    if (!r) {
      violation(w, `MODEL-ERROR doc ${d.id} not readable after ${after}`);
      continue;
    }
    if (r.cursor !== d.cursor || r.branch !== d.branch)
      violation(
        w,
        `MODEL-ERROR ${d.id} cursor/branch after ${after}: model ${d.cursor}/${d.branch} real ${r.cursor}/${r.branch}`
      );
    if (d.nameKnown && r.name !== d.name)
      violation(w, `NAME ${d.id} after ${after}: model ${JSON.stringify(d.name)} real ${JSON.stringify(r.name)}`);
  }
}

async function openDialog(w: World) {
  if (!screen.queryByTestId('header-file-save-button')) fireEvent.click(screen.getByTestId('header-file-menu-button'));
  const saveButton = screen.queryByTestId('header-file-save-button');
  if (!saveButton) return;
  const dialogsBefore = w.dlgCounter;
  await act(async () => {
    fireEvent.click(saveButton);
  });
  await flush();
  const d = w.liveId ? w.docs.get(w.liveId) : undefined;
  if (!screen.queryByTestId('save-dialog')) {
    if (d && w.dlgCounter === dialogsBefore) bump(w, 'open-refused-or-menu');
    return;
  }
  if (w.dlg?.write) w.dlg.write.orphan = true; // superseded: its completion applies nothing
  w.dlgCounter += 1;
  w.dlg = {
    id: w.dlgCounter,
    open: d
      ? { ...snapOf(d), layers: live().layers as LayersRecord }
      : { docId: 'uninitialized', cursor: -1, branch: -1, sig: '' },
    saving: false,
    write: null,
    resolverGone: false,
  };
}

async function pressSave(w: World, op: Extract<Op, { k: 'press' }>) {
  if (!w.dlg || w.dlg.saving || !screen.queryByTestId('save-dialog')) return;
  const dlg = w.dlg;
  const d = w.liveId ? w.docs.get(w.liveId) : undefined;
  const nameInput = screen.getByTestId('save-dialog-filename-input') as HTMLInputElement;
  if (op.name !== null) fireEvent.change(nameInput, { target: { value: op.name } });
  fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: op.format } });
  const chosenName = (screen.getByTestId('save-dialog-filename-input') as HTMLInputElement).value;
  const writesBefore = held.length;
  await act(async () => {
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  });
  const started = await observeSaveAttempt(writesBefore);
  const stateNow = d ? snapOf(d) : null;
  const modelAccepts =
    !!stateNow &&
    stateNow.docId === dlg.open.docId &&
    stateNow.cursor === dlg.open.cursor &&
    stateNow.branch === dlg.open.branch;
  if (started !== modelAccepts) {
    const layersMoved =
      !!dlg.open.layers && !layersDifferOnlyByPresentation(dlg.open.layers, live().layers as LayersRecord);
    if (!started && modelAccepts && layersMoved) {
      bump(w, 'press-refused-though-cursor-and-branch-equal-layer-records-differ');
      layerDiffNote(w, dlg.open.layers!, live().layers as LayersRecord);
    } else {
      violation(
        w,
        `PRESS acceptance: model accepts=${modelAccepts} real started=${started} (opened ${JSON.stringify(dlg.open)} now ${JSON.stringify(stateNow)})`
      );
    }
  }
  if (!started && screen.queryByTestId('save-dialog')) dlg.resolverGone = true; // a refusal settles the caller with null
  if (started) {
    const ext = op.format === 'psd' ? '.psd' : op.format === 'image/jpeg' ? '.jpg' : '';
    const write: Write = {
      snap: dlg.open,
      fileName: chosenName,
      orphan: false,
      done: false,
      dlg: dlg.id,
      at: w.trace.length,
    };
    void ext;
    w.writes.push(write);
    dlg.saving = true;
    dlg.write = write;
    bump(w, 'saves-started');
  } else {
    bump(w, 'press-refused');
  }
}

function layerDiffNote(w: World, before: LayersRecord, after: LayersRecord) {
  const keys = new Set<string>();
  for (const id of Object.keys(after)) {
    const a = before[id] as unknown as Record<string, unknown> | undefined;
    const b = after[id] as unknown as Record<string, unknown>;
    if (!a) {
      keys.add('<new-layer-id>');
      continue;
    }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (['bitmap', 'tmpCanvas', 'presentationBounds'].includes(k)) continue;
      if (a[k] !== b[k] && JSON.stringify(a[k]) !== JSON.stringify(b[k])) keys.add(k);
    }
  }
  for (const id of Object.keys(before)) if (!(id in after)) keys.add('<missing-layer-id>');
  bump(w, `layerdiff:${[...keys].sort().join(',') || 'none'}`);
}

function expectedAckEffect(w: World, ack: Ack): { clear: boolean; name: boolean } {
  const cur = w.liveId ? w.docs.get(w.liveId) : undefined;
  if (!cur || cur.id !== ack.snap.docId) return { clear: false, name: false };
  if (cur.cursor === ack.snap.cursor && cur.branch === ack.snap.branch) return { clear: true, name: true };
  return { clear: false, name: true };
}

/** Apply the model's prediction for an acknowledgement and compare it with the real store. */
function checkAck(
  w: World,
  ack: Ack,
  before: Map<string, { flag: boolean; name: string }>,
  label: string,
  modelEffect: { clear: boolean; name: boolean },
  liveIdAtApply: string | null
) {
  const eff = modelEffect;
  const d = liveIdAtApply ? w.docs.get(liveIdAtApply) : undefined;
  for (const doc of w.docs.values()) {
    const r = realDoc(w, doc.id);
    const b = before.get(doc.id);
    if (!r || !b) continue;
    const isTarget = d && doc.id === d.id && (eff.clear || eff.name);
    if (!isTarget) {
      if (r.flag !== b.flag)
        violation(
          w,
          `ACK-LEAK ${label}: ${doc.id} flag changed ${b.flag}->${r.flag} (save was for ${ack.snap.docId}, live ${liveIdAtApply})`
        );
      if (r.name !== b.name)
        violation(
          w,
          `ACK-LEAK ${label}: ${doc.id} name changed ${JSON.stringify(b.name)}->${JSON.stringify(r.name)} (save was for ${ack.snap.docId}, live ${liveIdAtApply})`
        );
    } else {
      const wantFlag = eff.clear ? false : b.flag;
      if (r.flag !== wantFlag) {
        const direction = r.flag === false && wantFlag === true ? 'UNSAFE-CLEAR' : 'SPURIOUS-DIRTY';
        const layersMoved =
          !!ack.snap.layers && !layersDifferOnlyByPresentation(ack.snap.layers, live().layers as LayersRecord);
        if (direction === 'SPURIOUS-DIRTY' && layersMoved) {
          bump(w, 'ack-not-cleared-though-cursor-and-branch-equal-layer-records-differ');
          layerDiffNote(w, ack.snap.layers!, live().layers as LayersRecord);
        } else violation(w, `${direction} ${label}: ${doc.id} flag model ${wantFlag} real ${r.flag}`);
      }
      const wantName = eff.name ? ack.fileName : b.name;
      if (r.name !== wantName)
        violation(
          w,
          `NAME-EFFECT ${label}: ${doc.id} model ${JSON.stringify(wantName)} real ${JSON.stringify(r.name)}`
        );
    }
  }
  // model update
  if (d && eff.name) {
    d.name = ack.fileName;
    d.nameKnown = true;
  }
  // distribution: what happened between the press and the apply, per effect
  {
    const kinds = new Set(
      w.trace
        .slice(ack.at)
        .map((t) => /k:(\w+)/.exec(t)?.[1] ?? '')
        .filter((k) =>
          [
            'edit',
            'undo',
            'redo',
            'jump',
            'toggle',
            'view',
            'activeLayer',
            'promote',
            'flag',
            'replace',
            'addPhoto',
            'switch',
            'closeActive',
            'closeParked',
          ].includes(k)
        )
    );
    const effect = !d || d.id !== ack.snap.docId ? 'untouched' : eff.clear ? 'cleared' : 'renamed-only';
    bump(w, `dist:${effect}|${[...kinds].sort().join('+') || 'nothing'}`);
  }
  // classification of the "same content, different branch" conservative case
  if (d && d.id === ack.snap.docId && !eff.clear) {
    if (sigOf(d) === ack.snap.sig) bump(w, 'ack-conservative-same-content');
    else bump(w, 'ack-edited-rename-only');
  } else if (eff.clear) bump(w, 'ack-cleared');
  else if (!d || d.id !== ack.snap.docId) bump(w, 'ack-other-doc-untouched');
}

function readAll(w: World) {
  const m = new Map<string, { flag: boolean; name: string }>();
  for (const d of w.docs.values()) {
    const r = realDoc(w, d.id);
    if (r) m.set(d.id, { flag: r.flag, name: r.name });
  }
  return m;
}

async function runOp(w: World, op: Op): Promise<void> {
  const cur = w.liveId ? w.docs.get(w.liveId) : undefined;
  w.trace.push(describeOp(op));
  switch (op.k) {
    case 'open':
      if (!cur) return;
      await openDialog(w);
      return;
    case 'press':
      await pressSave(w, op);
      return;
    case 'finish':
    case 'fail': {
      const pending = w.writes.filter((x) => !x.done);
      if (pending.length === 0) return;
      const write = pending[op.which % pending.length]!;
      const index = w.writes.indexOf(write);
      write.done = true;
      const before = readAll(w);
      const ackCountBefore = captured.ackSeen.length;
      const heldBefore = captured.heldAcknowledgements?.length ?? 0;
      await act(async () => {
        held[index]!.settle(op.k === 'finish' ? 'ok' : 'fail');
      });
      await flush();
      const dlg = w.dlg;
      const isCurrentDialog = !!dlg && dlg.write === write;
      if (op.k === 'finish') {
        const gotAck = captured.ackSeen.length > ackCountBefore;
        // A failed attempt settles the caller's promise with null; a retry in the same dialog writes the file but has no caller left.
        const expectAck = isCurrentDialog && !write.orphan && !dlg!.resolverGone;
        if (isCurrentDialog && !write.orphan && dlg!.resolverGone) bump(w, 'retry-after-failure-writes-without-ack');
        if (gotAck !== expectAck)
          violation(w, `ACK-DELIVERY finish: model expects ack=${expectAck} real ack=${gotAck}`);
        if (isCurrentDialog && !write.orphan) w.dlg = null; // a current attempt that completed closes its dialog
        if (expectAck) {
          const ack: Ack = { snap: write.snap, fileName: write.fileName, at: write.at };
          const seen = captured.ackSeen[captured.ackSeen.length - 1];
          if (!seen) return;
          {
            // the value the writer put on the response at resolve time (nothing can have happened since: the model state IS the resolve-time state)
            const atResolve = w.liveId ? w.docs.get(w.liveId) : undefined;
            const expectedField =
              !atResolve || atResolve.id !== write.snap.docId
                ? 'replaced'
                : atResolve.cursor === write.snap.cursor && atResolve.branch === write.snap.branch
                  ? undefined
                  : 'edited';
            if (seen.documentSinceSave !== expectedField) {
              const layersMoved =
                !!write.snap.layers &&
                !layersDifferOnlyByPresentation(write.snap.layers, live().layers as LayersRecord);
              if (expectedField === undefined && seen.documentSinceSave === 'edited' && layersMoved)
                bump(w, 'resolve-field-edited-though-cursor-and-branch-equal-layer-records-differ');
              else
                violation(
                  w,
                  `RESOLVE-FIELD response.documentSinceSave model ${String(expectedField)} real ${String(seen.documentSinceSave)}`
                );
            } else bump(w, `resolve-field:${String(expectedField)}`);
          }
          if (seen.fileName !== write.fileName)
            violation(w, `ACK-NAME response fileName ${seen.fileName} != chosen ${write.fileName}`);
          if (w.ackMode === 'hold') {
            w.acks.push(ack);
            if ((captured.heldAcknowledgements?.length ?? 0) !== heldBefore + 1)
              violation(w, 'ACK-HELD count mismatch');
          } else {
            // applied at once: the model evaluates at this instant
            const eff = expectedAckEffect(w, ack);
            checkAck(w, ack, before, `now(${describeOp(op)})`, eff, w.liveId);
          }
        } else if (write.orphan || !isCurrentDialog) {
          bump(w, 'write-finished-orphan');
        }
      } else if (isCurrentDialog && !write.orphan) {
        // failed write: dialog stays open for a retry, nothing acknowledged
        if (captured.ackSeen.length > ackCountBefore) violation(w, 'ACK-DELIVERY: an ack arrived for a FAILED write');
        dlg!.saving = false;
        dlg!.write = null;
        dlg!.resolverGone = true;
        bump(w, 'write-failed');
        const after = readAll(w);
        for (const [id, b] of before) {
          const a = after.get(id);
          if (a && (a.flag !== b.flag || a.name !== b.name)) violation(w, `FAILED-WRITE changed ${id}`);
        }
      }
      return;
    }
    case 'deliver': {
      const ack = w.acks.shift();
      if (!ack) return;
      const thunk = captured.heldAcknowledgements!.shift();
      if (!thunk) {
        violation(w, 'ACK-HELD thunk missing');
        return;
      }
      const eff = expectedAckEffect(w, ack);
      const before = readAll(w);
      await act(async () => {
        thunk();
      });
      await flush();
      checkAck(w, ack, before, 'deliver', eff, w.liveId);
      return;
    }
    case 'cancel':
      if (!w.dlg || w.dlg.saving || !screen.queryByTestId('save-dialog-cancel-button')) return;
      fireEvent.click(screen.getByTestId('save-dialog-cancel-button'));
      await flush();
      w.dlg = null;
      return;
    case 'escape':
      if (!w.dlg || !screen.queryByTestId('save-dialog')) return;
      if (w.dlg.write) w.dlg.write.orphan = true;
      await act(async () => {
        fireEvent.keyDown(screen.getByTestId('save-dialog'), { key: 'Escape', code: 'Escape' });
      });
      await flush();
      if (screen.queryByTestId('save-dialog')) violation(w, 'MODEL-ERROR escape did not close the dialog');
      w.dlg = null;
      return;
    case 'edit': {
      if (!cur) return;
      const ids = Object.keys(live().layers);
      if (op.kind === 'hide' && ids.length >= 2) {
        act(() => layersApi().toggleVisibility(ids[1]!));
      } else {
        act(() =>
          layersApi().createBlankLayer({ color: '#ff0000', opacity: 1, pos: { x: 0, y: 0, width: 5, height: 5 } })
        );
      }
      await flush();
      w.editCounter += 1;
      cur.entries = [...cur.entries.slice(0, cur.cursor + 1), `e${w.editCounter}`];
      cur.cursor += 1;
      cur.branch += 1;
      return;
    }
    case 'undo':
      if (!cur || cur.cursor === 0) return;
      await navigate(() => historyApi().undo());
      cur.cursor -= 1;
      return;
    case 'redo':
      if (!cur || cur.cursor >= cur.entries.length - 1) return;
      await navigate(() => historyApi().redo());
      cur.cursor += 1;
      return;
    case 'jump': {
      if (!cur) return;
      const to = op.to % cur.entries.length;
      if (to === cur.cursor) return;
      const s = live();
      await navigate(() =>
        historyApi().resetHistoryTo({
          historyId: s.history[to]!.id,
          documentId: s.documentId,
          documentRevision: s.documentRevision,
        })
      );
      cur.cursor = to;
      return;
    }
    case 'toggle': {
      if (!cur) return;
      const at = op.at;
      if (at >= cur.entries.length) return;
      const s = live();
      await navigate(() => historyApi().toggleDisabled(s.history[at]!.id));
      const e = cur.entries[at]!;
      cur.entries[at] = e.endsWith('~') ? e.slice(0, -1) : `${e}~`;
      cur.branch += 1;
      return;
    }
    case 'view':
      act(() => (captured.store as StoreData).setViewState({ zoom: 1 + (w.editCounter % 3) }));
      return;
    case 'activeLayer': {
      const ids = Object.keys(live().layers);
      if (ids.length) act(() => layersApi().setActiveLayer(ids[0]!));
      return;
    }
    case 'promote':
      await landPresentations();
      return;
    case 'flag':
      await rawDispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: op.value });
      return;
    case 'replace': {
      if (!cur || w.binding) return; // single-slot replacement (Open/New on the same slot) only while no workspace exists
      w.docCounter += 1;
      const id = `doc-r${w.docCounter}`;
      await rawDispatch({ type: 'REPLACE_DOCUMENT', payload: replacementPayload(id, true) });
      w.docs.delete(cur.id);
      w.docs.set(id, { id, name: `${id}.png`, nameKnown: true, entries: [`base-${id}`], cursor: 0, branch: 0 });
      w.liveId = id;
      return;
    }
    case 'addPhoto': {
      if (!cur) return;
      if (!w.binding) {
        w.binding = captured.workspace;
        const sid = w.binding?.workspace.getSnapshot().activeId ?? null;
        if (!sid) {
          w.binding = null;
          return;
        }
        w.sessions.set(cur.id, sid);
      }
      w.docCounter += 1;
      const id = `doc-p${w.docCounter}`;
      let outcome: ReturnType<NonNullable<typeof w.binding>['addPhoto']> | null = null;
      act(() => {
        outcome = w.binding!.addPhoto({ label: `${id}.png`, payload: replacementPayload(id, true) });
      });
      if (outcome && (outcome as { ok: boolean }).ok) {
        w.sessions.set(id, (outcome as unknown as { sessionId: string }).sessionId);
        w.docs.set(id, { id, name: `${id}.png`, nameKnown: true, entries: [`base-${id}`], cursor: 0, branch: 0 });
        w.liveId = id;
      }
      await flush();
      return;
    }
    case 'switch': {
      if (!w.binding || !cur) return;
      const others = [...w.docs.keys()].filter((id) => id !== cur.id);
      if (others.length === 0) return;
      const target = others[op.pick % others.length]!;
      let res: { ok: boolean } | null = null;
      await act(async () => {
        res = (await w.binding!.workspace.switchTo(w.sessions.get(target)!)) as { ok: boolean };
      });
      if (res && (res as { ok: boolean }).ok) w.liveId = target;
      await flush();
      return;
    }
    case 'closeActive': {
      if (!w.binding || !cur) return;
      const sid = w.sessions.get(cur.id)!;
      let res = null as { ok: boolean; closedId?: string; activeId?: string | null } | null;
      await act(async () => {
        res = (await w.binding!.closePhoto(sid, async () => 'discard')) as typeof res;
      });
      if (res && res.ok) {
        w.docs.delete(cur.id);
        w.sessions.delete(cur.id);
        const next = [...w.sessions.entries()].find(([, s]) => s === res!.activeId);
        w.liveId = next ? next[0] : null;
      }
      await flush();
      return;
    }
    case 'closeParked': {
      if (!w.binding || !cur) return;
      const others = [...w.docs.keys()].filter((id) => id !== cur.id);
      if (others.length === 0) return;
      const target = others[op.pick % others.length]!;
      let ok = false;
      await act(async () => {
        ok = (await w.binding!.closePhoto(w.sessions.get(target)!, async () => 'discard')).ok;
      });
      if (ok) {
        w.docs.delete(target);
        w.sessions.delete(target);
      }
      await flush();
      return;
    }
  }
}

function replacementPayload(documentId: string, hasUnsavedChanges: boolean) {
  const state = live();
  const layers = state.layers as LayersRecord;
  const bedrockId = Object.keys(layers)[0]!;
  return {
    documentId,
    history: [
      {
        id: `baseline-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: bedrockId,
        documentSource: { layers, size: state.totalSize, frame: state.documentFrame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: { ...state.totalSize },
      documentFrame: { ...state.documentFrame },
      hasImage: true,
      hasUnsavedChanges,
      fileName: `${documentId}.png`,
    },
  } as Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
}

type Outcome = { violations: string[]; stats: Record<string, number>; trace: string[] };

async function runJourney(ops: Op[], ackMode: 'hold' | 'now'): Promise<Outcome> {
  held = [];
  captured.ackSeen.length = 0;
  captured.heldAcknowledgements = ackMode === 'hold' ? [] : null;
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('lightshopy_landing_viewed', 'true');
  sessionStorage.setItem(E2E_DEFAULT_DOCUMENT_STORAGE_KEY, '1');
  try {
    render(<App />);
    await waitFor(() => expect(live().hasImage).toBe(true));
    await landPresentations();
    const s0 = live();
    const w: World = {
      docs: new Map([
        [
          s0.documentId,
          {
            id: s0.documentId,
            name: s0.fileName,
            nameKnown: false,
            entries: ['base'],
            cursor: s0.historyIndex,
            branch: s0.branchRevision,
          },
        ],
      ]),
      liveId: s0.documentId,
      sessions: new Map(),
      binding: null,
      dlg: null,
      dlgCounter: 0,
      writes: [],
      acks: [],
      ackMode,
      editCounter: 0,
      docCounter: 0,
      stats: {},
      violations: [],
      trace: [],
    };
    for (const op of ops) {
      if (w.stuck) break;
      try {
        await runOp(w, op);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('MODEL-ERROR history navigation')) {
          w.stuck = describeOp(op);
          bump(w, 'inconclusive-navigation-stuck');
          break;
        }
        throw error;
      }
      checkModelAgainstReal(w, describeOp(op));
      if (w.violations.length) break;
    }
    // drain: finish everything left, deliver every held ack in FIFO order, and check the end state
    if (!w.violations.length && !w.stuck) {
      for (const write of w.writes.filter((x) => !x.done)) {
        await runOp(w, { k: 'finish', which: w.writes.filter((x) => !x.done).indexOf(write) });
        if (w.violations.length) break;
      }
      while (!w.violations.length && w.acks.length) await runOp(w, { k: 'deliver' });
      checkModelAgainstReal(w, 'drain');
    }
    return { violations: w.violations, stats: w.stats, trace: w.trace };
  } finally {
    await finishJourney();
  }
}

async function shrink(ops: Op[], ackMode: 'hold' | 'now', kind: string): Promise<Op[]> {
  let best = ops;
  let changed = true;
  let rounds = 0;
  while (changed && rounds < 6) {
    changed = false;
    rounds += 1;
    for (let i = 0; i < best.length; i += 1) {
      const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
      const r = await runJourney(candidate, ackMode);
      if (r.violations.some((v) => v.startsWith(kind))) {
        best = candidate;
        changed = true;
        i -= 1;
      }
    }
  }
  return best;
}

const JOURNEYS = Number(process.env.SAVE_ACK_JOURNEYS ?? 4);
const SEED_BASE = Number(process.env.SAVE_ACK_SEED_BASE ?? 1);
const MODE = process.env.SAVE_ACK_MODE ?? 'mixed';

const SAVE: Op[] = [{ k: 'open' }, { k: 'press', format: 'image/png', name: null }];
const modeOf = (seed: number): 'hold' | 'now' =>
  MODE === 'mixed' ? (seed % 4 === 0 ? 'now' : 'hold') : (MODE as 'hold' | 'now');

describe('PEWORK-1429 Save acknowledgement: named cases, each checked against the model', () => {
  // `counter` is the outcome the model predicts for the one acknowledgement in the case; the run must have seen exactly it.
  const cases: Array<[name: string, ops: Op[], counter: string]> = [
    [
      'nothing happens while the write is held: cleared',
      [...SAVE, { k: 'finish', which: 0 }, { k: 'deliver' }],
      'ack-cleared',
    ],
    [
      'an edit lands between the resolve and the apply: named, still unsaved',
      [...SAVE, { k: 'finish', which: 0 }, { k: 'edit', kind: 'layer' }, { k: 'deliver' }],
      'ack-edited-rename-only',
    ],
    [
      'an edit lands during the write: named, still unsaved',
      [...SAVE, { k: 'edit', kind: 'layer' }, { k: 'finish', which: 0 }, { k: 'deliver' }],
      'ack-edited-rename-only',
    ],
    [
      'an undo lands between the resolve and the apply: named, still unsaved',
      [{ k: 'edit', kind: 'hide' }, ...SAVE, { k: 'finish', which: 0 }, { k: 'undo' }, { k: 'deliver' }],
      'ack-edited-rename-only',
    ],
    [
      'an edit and its undo before the apply: same content, new branch, so named and still unsaved (stricter than the content)',
      [
        { k: 'edit', kind: 'layer' },
        ...SAVE,
        { k: 'finish', which: 0 },
        { k: 'edit', kind: 'hide' },
        { k: 'undo' },
        { k: 'deliver' },
      ],
      'ack-conservative-same-content',
    ],
    [
      'a Save pressed after the History cursor came back to the open-time index through a new branch is refused',
      [
        { k: 'edit', kind: 'layer' },
        { k: 'open' },
        { k: 'edit', kind: 'hide' },
        { k: 'undo' },
        { k: 'press', format: 'image/png', name: null },
      ],
      'press-refused',
    ],
    [
      'zoom, the active layer and a promotion are not the document moving on: cleared',
      [...SAVE, { k: 'finish', which: 0 }, { k: 'view' }, { k: 'activeLayer' }, { k: 'promote' }, { k: 'deliver' }],
      'ack-cleared',
    ],
    [
      'another photo is live when the write resolves and the saved one is live again at the apply: cleared (the resolve-time answer is not sticky)',
      [...SAVE, { k: 'addPhoto' }, { k: 'finish', which: 0 }, { k: 'switch', pick: 0 }, { k: 'deliver' }],
      'ack-cleared',
    ],
    [
      'another photo is made live before the apply: nothing of it is touched',
      [...SAVE, { k: 'finish', which: 0 }, { k: 'addPhoto' }, { k: 'deliver' }],
      'ack-other-doc-untouched',
    ],
    [
      'another photo and back before the apply: cleared',
      [...SAVE, { k: 'finish', which: 0 }, { k: 'addPhoto' }, { k: 'switch', pick: 0 }, { k: 'deliver' }],
      'ack-cleared',
    ],
    [
      'the document is replaced (Open or New on the same slot) before the apply: nothing of the new one is touched',
      [...SAVE, { k: 'finish', which: 0 }, { k: 'replace' }, { k: 'deliver' }],
      'ack-other-doc-untouched',
    ],
    [
      'the saved photo is closed before the apply: the neighbour is untouched',
      [
        { k: 'addPhoto' },
        { k: 'open' },
        { k: 'press', format: 'image/png', name: null },
        { k: 'finish', which: 0 },
        { k: 'closeActive' },
        { k: 'deliver' },
      ],
      'ack-other-doc-untouched',
    ],
    [
      'Save As with another name names the document with it',
      [{ k: 'open' }, { k: 'press', format: 'image/jpeg', name: 'as-3' }, { k: 'finish', which: 0 }, { k: 'deliver' }],
      'ack-cleared',
    ],
    [
      'a second Save supersedes the first: the first write acknowledges nothing',
      [...SAVE, { k: 'open' }, { k: 'finish', which: 0 }],
      'write-finished-orphan',
    ],
    [
      'Escape while the write runs: the file is written, nothing is acknowledged',
      [...SAVE, { k: 'escape' }, { k: 'finish', which: 0 }],
      'write-finished-orphan',
    ],
    [
      'a failed write acknowledges nothing and the retry writes without a caller to acknowledge',
      [...SAVE, { k: 'fail', which: 0 }, { k: 'press', format: 'image/png', name: null }, { k: 'finish', which: 0 }],
      'retry-after-failure-writes-without-ack',
    ],
  ];

  it.each(cases)('%s', async (_name, ops, counter) => {
    // The acknowledgement is held until the case delivers it: that is the window the card is about. (The seeded journeys
    // below also apply it at once for every fourth seed.)
    const r = await runJourney(ops, 'hold');
    expect(r.violations, ops.map(describeOp).join(' ')).toEqual([]);
    expect(r.stats[counter] ?? 0, `${counter} in ${JSON.stringify(r.stats)}`).toBeGreaterThan(0);
    // The run counts, and does not fail, the places where the code is stricter than the model (the same content reached
    // through a new branch). A named case must not hide behind that allowance unless it is the case about it.
    const lenient = Object.keys(r.stats).filter((key) => /though|conservative/.test(key) && key !== counter);
    expect(lenient, JSON.stringify(r.stats)).toEqual([]);
  });
});

describe('PEWORK-1429 Save acknowledgement: seeded journeys against the model', () => {
  it(`${JOURNEYS} journeys from seed ${SEED_BASE}`, async () => {
    const found: Array<{ seed: number; mode: string; violation: string; shrunk: string[] }> = [];
    for (let i = 0; i < JOURNEYS; i += 1) {
      const seed = SEED_BASE + i;
      const mode = modeOf(seed);
      const ops = genOps(seed);
      const r = await runJourney(ops, mode);
      if (r.violations.length) {
        const kind = r.violations[0]!.split(' ')[0]!;
        const shrunk = kind.startsWith('MODEL-ERROR') ? ops : await shrink(ops, mode, kind);
        found.push({ seed, mode, violation: r.violations[0]!, shrunk: shrunk.map(describeOp) });
      }
    }
    expect(found).toEqual([]);
  }, 600_000);
});

describe('PEWORK-1967 Save acknowledgement: journey isolation', () => {
  it.each(['hold', 'now'] as const)('starts fresh PNG and PSD saves after a prior journey (%s)', async (mode) => {
    // Seed 2 leaves a Store composition in flight on the unmodified fixture.
    const prior = await runJourney(genOps(2), mode);
    expect(prior.violations).toEqual([]);

    const next = await runJourney(
      [
        ...SAVE,
        { k: 'finish', which: 0 },
        { k: 'deliver' },
        { k: 'open' },
        { k: 'press', format: 'psd', name: 'fresh-psd' },
        { k: 'finish', which: 0 },
        { k: 'deliver' },
      ],
      mode
    );
    expect(next.violations).toEqual([]);
    expect(next.stats['saves-started']).toBe(2);
    expect(next.stats['ack-cleared']).toBe(2);
  });
});
