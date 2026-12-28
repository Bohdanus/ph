/**
 * PEWORK-1535: seeded sequences over the park path (the pressure close of the photo on screen into the workspace shell), judged by a
 * model written from the stated behaviour. The real StoreProvider, workspace store, registry, memory ledger and asset registry run.
 *
 * The model:
 *  - the registry's active photo is the photo the store shows, and nothing is active while the store shows the shell;
 *  - a park the store never took (a dispatch that throws first, or a store that refuses) changes nothing and can be asked again;
 *  - once the store shows the shell the park stands, whatever the dispatch then does: the fault is reported, never thrown, and
 *    the closed photo is released like any other close; a release that fails leaves it parked and listed, and closable again;
 *  - a photo that is neither closed nor released keeps its edit, its history cursor and its ledger charge, and can be brought
 *    back from the shell or by a switch; a closed one returns its charge;
 *  - a shell activation holds one grant until its photo is painted and its staged canvases are gone; a photo that leaves before
 *    the display took them drops them, so the grant follows.
 * After every operation the registry, the live store, each photo's saved state, the dispatches made, the errors reported and the
 * ledger (reservations and bytes) are compared with the model. At the end everything that can finish does, every photo is closed,
 * and the ledger must be whole again.
 *
 * Faults are INJECTED: the park dispatch throws before it acts, after it acts, acts on another document, or refuses; a dispatch
 * that re-enters the park; a release that throws; a view reset that throws; a switch or an add that is refused or acts and throws.
 *
 * PARK_MODEL_SEEDS (default 30) sets how many seeded sequences run, PARK_MODEL_SEED_BASE (default 1) the first seed and
 * PARK_MODEL_LENGTH (default 16) the operations in each. A failing sequence is shrunk and printed with its seed; its operations
 * can be replayed alone with PARK_MODEL_OPS set to that JSON. The default run takes about a second; thousands of seeds are for a
 * deliberate check of a change to the park path (a few dozen milliseconds each).
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const overtaken = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/document-import-revision.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/document-import-revision.ts')>();
  return { ...actual, overtakeDocumentImports: overtaken };
});

type Size = { width: number; height: number };
const SIZES: readonly Size[] = [
  { width: 80, height: 60 },
  { width: 50, height: 40 },
  { width: 120, height: 90 },
  { width: 64, height: 48 },
  { width: 30, height: 30 },
];
/** Four display canvases and the compositor's two, at ratio 1, with no layer drawn again from its source. */
const grantOf = ({ width, height }: Size) => 24 * width * height;
/** What an open photo is charged: its raster. */
const chargeOf = ({ width, height }: Size) => 4 * width * height;
const UNINIT = 'uninitialized';
const BOOM = new Error('boom');
const EDITS = 3;

const SEEDS = Number(process.env.PARK_MODEL_SEEDS ?? 30);
const SEED_BASE = Number(process.env.PARK_MODEL_SEED_BASE ?? 1);
const LENGTH = Number(process.env.PARK_MODEL_LENGTH ?? 16);

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type ParkFault = 'none' | 'before' | 'after' | 'refuse' | 'reenter' | 'elsewhere';
type Gate = 'ok' | 'busy' | 'history';
type Op =
  | {
      k: 'park';
      target: 'active' | 'parked' | 'unknown' | 'closed';
      pick: number;
      fault: ParkFault;
      release: boolean;
      view: boolean;
      gate: Gate;
    }
  | { k: 'activate'; pick: number; fault: 'none' | 'refuse' | 'after'; hold: boolean; busy: boolean }
  | { k: 'release-prepare' }
  | { k: 'add'; size: number; fault: 'none' | 'before' | 'after' | 'refuse'; busy: boolean }
  | { k: 'edit'; dirty: boolean }
  | { k: 'close-parked'; pick: number; fails: boolean }
  | { k: 'close-last' }
  | { k: 'commit' }
  | { k: 'paint' }
  | { k: 'cancel' };

function generate(seed: number, length: number): Op[] {
  const next = rng(seed);
  const pickOf = (n: number) => Math.floor(next() * n);
  const chance = (p: number) => next() < p;
  const ops: Op[] = [];
  for (let index = 0; index < length; index += 1) {
    const roll = next();
    if (roll < 0.34) {
      const faultRoll = next();
      const targetRoll = next();
      ops.push({
        k: 'park',
        target: targetRoll < 0.78 ? 'active' : targetRoll < 0.88 ? 'parked' : targetRoll < 0.95 ? 'unknown' : 'closed',
        pick: pickOf(8),
        fault:
          faultRoll < 0.3
            ? 'none'
            : faultRoll < 0.52
              ? 'after'
              : faultRoll < 0.66
                ? 'before'
                : faultRoll < 0.78
                  ? 'refuse'
                  : faultRoll < 0.9
                    ? 'reenter'
                    : 'elsewhere',
        release: chance(0.18),
        view: chance(0.15),
        gate: chance(0.1) ? 'busy' : chance(0.08) ? 'history' : 'ok',
      });
    } else if (roll < 0.52) {
      ops.push({
        k: 'activate',
        pick: pickOf(8),
        fault: chance(0.15) ? 'refuse' : chance(0.15) ? 'after' : 'none',
        hold: chance(0.3),
        busy: chance(0.08),
      });
    } else if (roll < 0.58) ops.push({ k: 'release-prepare' });
    else if (roll < 0.68) {
      ops.push({
        k: 'add',
        size: pickOf(SIZES.length),
        fault: chance(0.2) ? 'before' : chance(0.2) ? 'after' : chance(0.1) ? 'refuse' : 'none',
        busy: chance(0.08),
      });
    } else if (roll < 0.76) ops.push({ k: 'edit', dirty: chance(0.6) });
    else if (roll < 0.84) ops.push({ k: 'close-parked', pick: pickOf(8), fails: chance(0.25) });
    else if (roll < 0.87) ops.push({ k: 'close-last' });
    else if (roll < 0.92) ops.push({ k: 'commit' });
    else if (roll < 0.97) ops.push({ k: 'paint' });
    else ops.push({ k: 'cancel' });
  }
  return ops;
}

type FakeStage = {
  state: 'pending' | 'displayed' | 'freed';
  cancel: () => void;
  whenSettled: (run: () => void) => void;
  settle: (to: 'displayed' | 'freed') => void;
};

function fakeStage(): FakeStage {
  const waiters: (() => void)[] = [];
  const stage: FakeStage = {
    state: 'pending',
    // The display took it, or it is freed. A cancel after the display took it does nothing.
    cancel: () => stage.settle('freed'),
    whenSettled: (callback) => {
      if (stage.state === 'pending') waiters.push(callback);
      else callback();
    },
    settle: (to) => {
      if (stage.state !== 'pending') return;
      stage.state = to;
      for (const waiter of waiters.splice(0)) waiter();
    },
  };
  return stage;
}

type Photo = {
  sid: string;
  doc: string;
  size: Size;
  removed: number;
  dirty: boolean;
  /** Its release failed part way: it stays parked, listed and closable. */
  failed: boolean;
  charge: { fail: () => void } | null;
};

type Attempt = {
  n: number;
  photo: Photo;
  grant: number;
  phase: 'inflight' | 'published' | 'ended';
  stage: FakeStage;
  paint: 'none' | 'awaiting-commit' | 'awaiting-paint' | 'painted';
};

function replacePayload(
  documentId: string,
  size: Size,
  removed = 0
): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = documentFrameFromSize(size);
  const make = (id: string, order: number, isBedrock: boolean) =>
    createMockLayer({ id, name: `${documentId}-${id}`, order, isBedrock, pos: { x: 0, y: 0, ...size } });
  const layers: LayersRecord = { base: make('base', 0, true) };
  for (let index = 1; index <= EDITS; index += 1) layers[`t${index}`] = make(`t${index}`, index, false);
  return {
    documentId,
    history: [
      {
        id: `baseline-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: removed,
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

const coverage: Record<string, number> = {};
const hit = (name: string) => {
  coverage[name] = (coverage[name] ?? 0) + 1;
};
let sequenceCount = 0;

/** One sequence against the real code. Returns the first disagreement, or null. */
async function run(ops: readonly Op[], seed: number): Promise<string | null> {
  const { result } = renderHook(
    () => {
      const [store, rawDispatch] = useStore();
      const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
      return { store, dispatch, layers: useLayers() };
    },
    { wrapper: StoreProvider }
  );
  const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const control = {
    park: 'none' as ParkFault,
    releaseFails: false,
    viewFails: false,
    busy: false,
    history: false,
    switchFault: 'none' as 'none' | 'refuse' | 'after',
    addFault: 'none' as 'none' | 'before' | 'after' | 'refuse',
    held: null as Promise<void> | null,
    reentered: null as unknown,
    parkTarget: '',
    resets: 0,
  };
  const calls: string[] = [];
  let awaitingCommit: (() => void)[] = [];
  let awaitingPaint: (() => void)[] = [];
  let committedId: string | null = UNINIT;
  let lastCommitted = UNINIT;
  let pendingStage: FakeStage | undefined;
  const stages: FakeStage[] = [];

  const bound: { current: ReturnType<typeof createStoreWorkspace> | null } = { current: null };
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => {
      calls.push(action.type);
      if (action.type === 'PARK_LIVE_DOCUMENT') {
        const fault = control.park;
        if (fault === 'before') throw BOOM;
        if (fault === 'refuse') return;
        if (fault === 'elsewhere') {
          // Not the park at all: some third document is published, and then the dispatch throws.
          result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(`third-${seed}`, SIZES[1]!) });
          throw BOOM;
        }
        if (fault === 'reenter') {
          control.reentered = bound.current!.closeActiveWithoutNeighbor(control.parkTarget);
        }
        result.current.dispatch(action);
        if (fault === 'after') throw BOOM;
        return;
      }
      if (action.type === 'RELEASE_PARKED_DOCUMENT' && control.releaseFails) throw BOOM;
      if (action.type === 'SWITCH_DOCUMENT') {
        if (control.switchFault === 'refuse') return;
        result.current.dispatch(action);
        if (control.switchFault === 'after') throw BOOM;
        return;
      }
      if (action.type === 'REPLACE_DOCUMENT') {
        if (control.addFault === 'before') throw BOOM;
        if (control.addFault === 'refuse') return;
        result.current.dispatch(action);
        if (control.addFault === 'after') throw BOOM;
        return;
      }
      result.current.dispatch(action);
    },
    canTransition: () => !control.busy,
    hasPendingHistory: () => control.history,
    prepare: async (target) => {
      await control.held;
      return target.data;
    },
    stageSurfaces: () => {
      const stage = fakeStage();
      stages.push(stage);
      pendingStage = stage;
      return stage;
    },
    capturePhotoView: () => () => undefined,
    resetPhotoView: () => {
      control.resets += 1;
      if (control.viewFails) throw BOOM;
    },
    afterPaint: (documentId) =>
      new Promise<void>((resolve) => {
        if (committedId === null || committedId === documentId) awaitingPaint.push(resolve);
        else awaitingCommit.push(() => awaitingPaint.push(resolve));
      }),
  };
  const binding = createStoreWorkspace(host);
  bound.current = binding;

  // The model's own state.
  const photos: Photo[] = [];
  let live: Photo | null = null;
  const closedSids = new Set<string>();
  const attempts: Attempt[] = [];
  let heldCall: {
    resolve: () => void;
    promise: Promise<unknown>;
    attempt: Attempt;
    fault: 'none' | 'refuse' | 'after';
  } | null = null;
  let callPending = false;
  let diverged = false;
  let photoCounter = 0;
  const docFor = () => `park-model-${seed}-${sequenceCount}-${(photoCounter += 1)}`;
  const liveState = () => result.current.store.getCurrentState();
  const snapshot = () => binding.workspace.getSnapshot();

  const cap =
    (4 + LENGTH) * chargeOf(SIZES[2]!) +
    Math.round(grantOf(SIZES[2]!) * [1, 1.2, 2, 2.5, 4][Math.floor(rng(seed ^ 0x9e3779b9)() * 5)]!);
  const ledger = new WorkspaceMemoryLedger(cap);
  const reservations: { fail: () => void }[] = [];
  const tryReserve = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((...request) => {
    const outcome = tryReserve(...request);
    if (outcome.ok) reservations.push(outcome.reservation);
    return outcome;
  });
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });

  /** A photo is charged for its raster until it is closed: the charge rides on the document, as an admitted open's does. */
  function charge(photo: Photo) {
    const granted = ledger.tryReserve(chargeOf(photo.size));
    if (!granted.ok) throw new Error('the fixture could not charge a photo');
    let returned = false;
    const release = () => {
      if (returned) return;
      returned = true;
      granted.reservation.fail();
    };
    photo.charge = { fail: release };
    getAssetRegistry().attachDocumentRelease(photo.doc, release);
  }

  // Setup: two to four photos, the last on screen.
  const initial = 2 + (seed % 3);
  for (let index = 0; index < initial; index += 1) {
    const size = SIZES[index % SIZES.length]!;
    const doc = docFor();
    const photo: Photo = { sid: '', doc, size, removed: 0, dirty: false, failed: false, charge: null };
    if (index === 0) {
      act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(doc, size) }));
      photo.sid = binding.adoptLive(`p${index}`)!;
    } else {
      act(() => {
        const added = binding.addPhoto({ label: `p${index}`, payload: replacePayload(doc, size) });
        if (added.ok) photo.sid = added.sessionId;
      });
    }
    if (!photo.sid) return `setup could not open photo ${index}`;
    photos.push(photo);
    charge(photo);
    live = photo;
  }
  overtaken.mockClear();
  reported.mockClear();
  calls.length = 0;

  const grantsHeld = () =>
    attempts.filter((a) => {
      if (a.phase === 'inflight') return true;
      if (a.phase === 'ended') return false;
      return !(a.paint === 'painted' && a.stage.state !== 'pending');
    });
  const used = () =>
    photos.filter((p) => p.charge).reduce((sum, p) => sum + chargeOf(p.size), 0) +
    grantsHeld().reduce((sum, a) => sum + a.grant, 0);

  const flush = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

  async function doCommit() {
    const liveId = liveState().documentId;
    await act(async () => {
      if (liveId !== lastCommitted) {
        lastCommitted = liveId;
        // The display takes the stage of the photo that is live now, and drops one made for another.
        if (pendingStage?.state === 'pending') {
          const stage = attempts.find((a) => a.stage === pendingStage)!;
          if (stage.photo.doc === liveId) {
            pendingStage.settle('displayed');
            hit('display took the stage');
          } else {
            pendingStage.settle('freed');
            hit('display discarded a stage of another photo');
          }
        }
      }
      committedId = liveId;
      const waiting = awaitingCommit;
      awaitingCommit = [];
      for (const resolve of waiting) resolve();
      for (const attempt of attempts) if (attempt.paint === 'awaiting-commit') attempt.paint = 'awaiting-paint';
      await Promise.resolve();
    });
  }

  async function doPaint() {
    await act(async () => {
      const waiting = awaitingPaint;
      awaitingPaint = [];
      for (const resolve of waiting) resolve();
      for (const attempt of attempts) if (attempt.paint === 'awaiting-paint') attempt.paint = 'painted';
      await flush();
    });
  }

  function conclude(attempt: Attempt, fault: 'none' | 'refuse' | 'after') {
    if (fault === 'refuse') {
      attempt.phase = 'ended';
      attempt.stage.settle('freed');
      hit('refused switch');
      return;
    }
    attempt.phase = 'published';
    live = attempt.photo;
    attempt.paint = committedId === attempt.photo.doc ? 'awaiting-paint' : 'awaiting-commit';
    hit('published');
  }

  /** The photo goes: its record, its charge, and every attempt that was waiting on its stage. */
  function leave(photo: Photo) {
    if (live === photo) live = null;
  }

  function dropPhoto(photo: Photo) {
    photos.splice(photos.indexOf(photo), 1);
    closedSids.add(photo.sid);
    // The charge is returned by the code under test, with the document; the ledger is what says so.
    photo.charge = null;
  }

  type Result = { thrown?: unknown; outcome?: unknown };

  async function step(op: Op): Promise<string | null> {
    control.busy = false;
    control.history = false;
    control.park = 'none';
    control.releaseFails = false;
    control.viewFails = false;
    control.switchFault = 'none';
    control.addFault = 'none';
    control.reentered = null;
    const reportsBefore = reported.mock.calls.length;
    const stageBefore = pendingStage?.state;
    // No photo is live any more: a stage the display never took is dropped, whichever photo it was made for.
    const stageDropped = () => {
      if (stageBefore !== 'pending') return null;
      hit('leave dropped a stage the display never took');
      return pendingStage?.state === 'freed'
        ? null
        : 'the staged canvases of a photo the display never showed were not dropped';
    };
    const stageUntouched = () =>
      pendingStage?.state === stageBefore ? null : 'a close that did not happen changed the staged canvases';
    calls.length = 0;
    overtaken.mockClear();
    const resetsBefore = control.resets;
    const sync = (work: () => unknown): Result => {
      const out: Result = {};
      act(() => {
        try {
          out.outcome = work();
        } catch (error) {
          out.thrown = error;
        }
      });
      return out;
    };
    const expectReports = (n: number) =>
      reported.mock.calls.length - reportsBefore === n
        ? null
        : `${reported.mock.calls.length - reportsBefore} error(s) reported, the model expects ${n}`;

    switch (op.k) {
      case 'park': {
        const parkedList = photos.filter((p) => p !== live);
        let id: string;
        if (op.target === 'active') {
          id = live ? live.sid : (parkedList[op.pick % Math.max(1, parkedList.length)]?.sid ?? 'none');
        } else if (op.target === 'parked') {
          id = parkedList[op.pick % Math.max(1, parkedList.length)]?.sid ?? 'none';
        } else if (op.target === 'closed') {
          id = [...closedSids][op.pick % Math.max(1, closedSids.size)] ?? 'never-opened';
        } else id = 'unknown-session';
        const known = photos.find((p) => p.sid === id);
        control.park = op.fault;
        control.parkTarget = id;
        control.releaseFails = op.release;
        control.viewFails = op.view;
        control.busy = op.gate === 'busy';
        control.history = op.gate === 'history';
        const registryBefore = snapshot();
        const out = sync(() => binding.closeActiveWithoutNeighbor(id));
        control.park = 'none';
        // A park that did not happen leaves the registry the very same object, and the staged canvases as they were.
        const nothingChanged = () =>
          stageUntouched() ??
          (snapshot() === registryBefore ? null : 'a park that did not happen changed the registry');
        // Expected, from the stated behaviour.
        const refusal = (reason: string) => {
          if (out.thrown !== undefined) return `refusal ${reason} expected, ${String(out.thrown)} thrown`;
          if (JSON.stringify(out.outcome) !== JSON.stringify({ ok: false, reason })) {
            return `refusal ${reason} expected, got ${JSON.stringify(out.outcome)}`;
          }
          if (calls.length) return `refusal ${reason} dispatched ${calls.join(',')}`;
          hit(`park refused: ${reason}`);
          return nothingChanged();
        };
        if (op.gate === 'busy') return refusal('busy');
        if (op.gate === 'history') return refusal('history-pending');
        if (!known) return refusal(closedSids.has(id) ? 'closed' : 'missing-target');
        if (known !== live) return refusal('not-active');
        const survivors = photos.filter((p) => p !== known && !p.failed);
        if (survivors.length === 0) return refusal('no-survivor');
        if (op.fault === 'before') {
          if (out.thrown !== BOOM)
            return `a park that failed before the store took it should throw its error, got ${JSON.stringify(out)}`;
          if (calls.join() !== 'PARK_LIVE_DOCUMENT') return `a failed park dispatched ${calls.join()}`;
          if (overtaken.mock.calls.length) return 'a park the store never took overtook imports';
          hit('park fault before');
          return nothingChanged();
        }
        if (op.fault === 'refuse') {
          if (
            JSON.stringify(out.outcome) !== JSON.stringify({ ok: false, reason: 'store-refused' }) ||
            out.thrown !== undefined
          ) {
            return `a refused park should answer store-refused, got ${JSON.stringify(out)}`;
          }
          if (overtaken.mock.calls.length) return 'a refused park overtook imports';
          hit('park refused by the store');
          return nothingChanged();
        }
        if (op.fault === 'elsewhere') {
          if (out.thrown !== BOOM) return `a park over another document should rethrow, got ${JSON.stringify(out)}`;
          if (overtaken.mock.calls.length) return 'a park that only published another document overtook imports';
          // The store shows a document no session opened: the registry still names the photo, which is the refusal, not a repair.
          hit('park fault over another document');
          // Asked again, the park finds a store showing another document and refuses before it dispatches anything.
          calls.length = 0;
          const again = sync(() => binding.closeActiveWithoutNeighbor(id));
          if (
            again.thrown !== undefined ||
            JSON.stringify(again.outcome) !== JSON.stringify({ ok: false, reason: 'live-mismatch' })
          ) {
            return `a park over a store showing another document should refuse live-mismatch, got ${JSON.stringify(again)}`;
          }
          if (calls.length) return `a refused park dispatched ${calls.join(',')}`;
          hit('park refused: live-mismatch');
          diverged = true;
          return nothingChanged();
        }
        // The store took it.
        if (out.thrown !== undefined) return `the park was taken by the store but ${String(out.thrown)} was thrown`;
        if (op.fault === 'reenter') {
          if (JSON.stringify(control.reentered) !== JSON.stringify({ ok: false, reason: 'not-active' })) {
            return `a park asked again inside the first one should find nothing active, got ${JSON.stringify(control.reentered)}`;
          }
          hit('park re-entered');
        }
        if (op.fault === 'after') hit('park fault after, taken by the store');
        if (calls[0] !== 'PARK_LIVE_DOCUMENT' || calls.filter((c) => c === 'PARK_LIVE_DOCUMENT').length !== 1) {
          return `the park should be dispatched once, first: ${calls.join()}`;
        }
        if (calls.filter((c) => c === 'RELEASE_PARKED_DOCUMENT').length !== 1)
          return `the release should be dispatched once: ${calls.join()}`;
        if (calls.length !== 2) return `unexpected dispatches ${calls.join()}`;
        if (overtaken.mock.calls.length !== 1)
          return `imports overtaken ${overtaken.mock.calls.length} times, expected 1`;
        if (control.resets - resetsBefore !== 1)
          return `the view was reset ${control.resets - resetsBefore} times, expected 1`;
        const extra = (op.fault === 'after' ? 1 : 0) + (op.view ? 1 : 0);
        const reports = expectReports(extra);
        if (reports) return reports;
        const dropped = stageDropped();
        if (dropped) return dropped;
        // The registry moved once, for the park: nothing active now, and one activation epoch more.
        if (snapshot().activationEpoch !== registryBefore.activationEpoch + 1) {
          return `the activation epoch went from ${registryBefore.activationEpoch} to ${snapshot().activationEpoch}, expected one more`;
        }
        leave(known);
        if (op.release) {
          known.failed = true;
          const answer = out.outcome as { ok: boolean; reason?: string; error?: unknown };
          if (answer.ok || answer.reason !== 'release-failed' || answer.error !== BOOM) {
            return `a failed release should answer release-failed, got ${JSON.stringify(out.outcome)}`;
          }
          hit('park then release failed');
        } else {
          if (JSON.stringify(out.outcome) !== JSON.stringify({ ok: true, closedId: known.sid })) {
            return `the close should complete, got ${JSON.stringify(out.outcome)}`;
          }
          dropPhoto(known);
          hit('park closed the photo');
        }
        return null;
      }
      case 'activate': {
        if (live || photos.length === 0) return null;
        const photo = photos[op.pick % photos.length]!;
        control.busy = op.busy;
        if (callPending || op.busy) {
          let busy: unknown;
          await act(async () => {
            busy = await binding.activateFromShell(photo.sid);
          });
          if (JSON.stringify(busy) !== JSON.stringify({ ok: false, reason: 'busy' }))
            return `busy expected, got ${JSON.stringify(busy)}`;
          hit('activation busy');
          return null;
        }
        if (photo.failed) {
          let answer: unknown;
          await act(async () => {
            answer = await binding.activateFromShell(photo.sid);
          });
          if (JSON.stringify(answer) !== JSON.stringify({ ok: false, reason: 'release-failed' })) {
            return `a photo whose release failed cannot be activated: ${JSON.stringify(answer)}`;
          }
          hit('activation of a failed photo refused');
          return null;
        }
        // The shell has been rendered by the time a user starts an activation.
        await doCommit();
        const grant = grantOf(photo.size);
        control.switchFault = op.fault;
        let release: () => void = () => undefined;
        control.held = op.hold
          ? new Promise<void>((resolve) => {
              release = resolve;
            })
          : null;
        const free = cap - used();
        let answer: { ok: boolean; reason?: string } | undefined;
        let promise!: Promise<unknown>;
        await act(async () => {
          promise = binding.activateFromShell(photo.sid).then((value) => {
            answer = value;
          });
          await Promise.resolve();
          await Promise.resolve();
        });
        if (free < grant) {
          await act(async () => {
            await promise;
          });
          if (!answer || answer.ok || answer.reason !== 'memory-denied') {
            return `memory-denied expected (free ${free}, needs ${grant}), got ${JSON.stringify(answer)}`;
          }
          hit('activation memory-denied');
          return null;
        }
        const attempt: Attempt = {
          n: stages.length,
          photo,
          grant,
          phase: 'inflight',
          stage: stages[stages.length - 1]!,
          paint: 'none',
        };
        attempts.push(attempt);
        callPending = true;
        if (op.hold) {
          heldCall = { resolve: release, promise, attempt, fault: op.fault };
          hit('activation in flight');
          return null;
        }
        await act(async () => {
          await promise;
        });
        callPending = false;
        conclude(attempt, op.fault);
        if (op.fault === 'refuse' ? !answer || answer.ok : !answer || !answer.ok) {
          return `activation answered ${JSON.stringify(answer)} with switch fault ${op.fault}`;
        }
        if (op.fault === 'after') {
          hit('activation: store acted then threw');
          return expectReports(1);
        }
        return null;
      }
      case 'release-prepare': {
        if (!heldCall) return null;
        const { resolve, promise, attempt, fault } = heldCall;
        heldCall = null;
        control.switchFault = fault;
        await act(async () => {
          resolve();
          await promise;
        });
        callPending = false;
        if (attempt.phase === 'inflight') conclude(attempt, fault);
        else hit('preparation ended after its attempt was cancelled');
        return null;
      }
      case 'add': {
        const size = SIZES[op.size]!;
        const doc = docFor();
        control.busy = op.busy;
        control.addFault = op.fault;
        const out = sync(() => binding.addPhoto({ label: 'added', payload: replacePayload(doc, size) }));
        control.addFault = 'none';
        if (op.busy) {
          if (JSON.stringify(out.outcome) !== JSON.stringify({ ok: false, reason: 'busy' }))
            return `busy expected, got ${JSON.stringify(out)}`;
          return null;
        }
        if (!live) {
          if (JSON.stringify(out.outcome) !== JSON.stringify({ ok: false, reason: 'no-active-photo' }))
            return `no-active-photo expected, got ${JSON.stringify(out)}`;
          return null;
        }
        if (op.fault === 'before') {
          if (out.thrown !== BOOM)
            return `an add that failed before the store took it should throw, got ${JSON.stringify(out)}`;
          hit('add fault before');
          return null;
        }
        if (op.fault === 'refuse') {
          if (JSON.stringify(out.outcome) !== JSON.stringify({ ok: false, reason: 'store-refused' }))
            return `store-refused expected, got ${JSON.stringify(out)}`;
          return null;
        }
        // An add the store took and then reported as failed keeps the photo, and the error still reaches the caller.
        const added = out.outcome as { ok: boolean; sessionId?: string } | undefined;
        const sid =
          op.fault === 'after'
            ? snapshot().sessions.find((s) => (s.data as { documentId?: string }).documentId === doc)?.id
            : added?.sessionId;
        if (op.fault === 'after' ? out.thrown !== BOOM : out.thrown !== undefined || !added?.ok) {
          return `the add should ${op.fault === 'after' ? 'surface the store error' : 'succeed'}, got ${JSON.stringify(out)}`;
        }
        if (!sid) return 'the add the store took was not registered';
        const photo: Photo = { sid, doc, size, removed: 0, dirty: false, failed: false, charge: null };
        photos.push(photo);
        charge(photo);
        live = photo;
        if (op.fault === 'after') hit('add: store acted then threw');
        return null;
      }
      case 'edit': {
        if (!live || live.removed >= EDITS) return null;
        const photo = live;
        const layer = `t${photo.removed + 1}`;
        act(() => {
          result.current.layers.removeLayer(layer);
        });
        photo.removed += 1;
        act(() => {
          result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: op.dirty });
        });
        photo.dirty = op.dirty;
        return null;
      }
      case 'close-parked': {
        const parkedList = photos.filter((p) => p !== live && !(callPending && heldCall?.attempt.photo === p));
        const photo = parkedList[op.pick % Math.max(1, parkedList.length)];
        if (!photo) return null;
        control.releaseFails = op.fails;
        let closed = false;
        const out = sync(() => {
          closed = binding.close(photo.sid);
          return closed;
        });
        control.releaseFails = false;
        if (op.fails) {
          if (out.thrown !== BOOM) return `a close whose release throws should rethrow, got ${JSON.stringify(out)}`;
          photo.failed = true;
          hit('close of a parked photo failed');
          return null;
        }
        if (out.thrown !== undefined || out.outcome !== true)
          return `closing a parked photo should succeed, got ${JSON.stringify(out)}`;
        dropPhoto(photo);
        hit(photo.failed ? 'closed a photo whose release had failed' : 'closed a parked photo');
        return null;
      }
      case 'close-last': {
        if (!live || photos.length !== 1) return null;
        const photo = live;
        let answer: { ok: boolean } | undefined;
        await act(async () => {
          answer = await binding.closePhoto(photo.sid, async () => 'discard');
        });
        if (!answer?.ok) return `closing the only photo was refused: ${JSON.stringify(answer)}`;
        const droppedLast = stageDropped();
        if (droppedLast) return droppedLast;
        leave(photo);
        dropPhoto(photo);
        hit('closed the only photo');
        return null;
      }
      case 'commit':
        await doCommit();
        return null;
      case 'paint':
        await doPaint();
        return null;
      case 'cancel': {
        const inflight = attempts.find((a) => a.phase === 'inflight');
        await act(async () => {
          binding.cancelPendingOperations();
          await Promise.resolve();
        });
        if (inflight) {
          inflight.phase = 'ended';
          inflight.stage.settle('freed');
          hit('cancelled an attempt under way');
        }
        return null;
      }
    }
  }

  function check(): string | null {
    const snap = snapshot();
    const wantIds = photos.map((p) => p.sid);
    const haveIds = snap.sessions.map((s) => s.id);
    if (JSON.stringify(wantIds) !== JSON.stringify(haveIds))
      return `the registry lists ${haveIds.join(',')}, the model ${wantIds.join(',')}`;
    if (diverged) return null;
    const liveNow = liveState();
    const wantActive = live ? live.sid : null;
    if (snap.activeId !== wantActive) {
      return `the registry names ${snap.activeId} active, the model ${wantActive}; the store shows ${liveNow.documentId}`;
    }
    if (liveNow.documentId !== (live ? live.doc : UNINIT)) {
      return `the store shows ${liveNow.documentId}, the model ${live ? live.doc : UNINIT}`;
    }
    const seen = new Set<string>();
    for (const photo of photos) {
      if (seen.has(photo.doc)) return `document ${photo.doc} is in two photos`;
      seen.add(photo.doc);
      const session = snap.sessions.find((s) => s.id === photo.sid)!;
      const data = session.data as Record<string, unknown>;
      if (photo === live) {
        if (data.live !== true || data.documentId !== photo.doc) return `the active photo's slot is not its live slot`;
        if (liveNow.history.length !== 1 + photo.removed || liveNow.historyIndex !== photo.removed) {
          return `the live photo has history ${liveNow.history.length}/${liveNow.historyIndex}, the model ${1 + photo.removed}/${photo.removed}`;
        }
        if (liveNow.hasUnsavedChanges !== photo.dirty)
          return `the live photo is ${liveNow.hasUnsavedChanges ? 'dirty' : 'clean'}, the model ${photo.dirty ? 'dirty' : 'clean'}`;
      } else {
        const history = data.history as unknown[] | undefined;
        if (data.live === true || data.documentId !== photo.doc || !Array.isArray(history))
          return `the parked photo ${photo.sid} does not hold its own slice`;
        if (history.length !== 1 + photo.removed || data.historyIndex !== photo.removed) {
          return `the parked photo ${photo.sid} holds history ${history.length}/${String(data.historyIndex)}, the model ${1 + photo.removed}/${photo.removed}`;
        }
        if (data.hasUnsavedChanges !== photo.dirty) return `the parked photo ${photo.sid} lost its dirty flag`;
      }
      if (binding.releaseFailed(photo.sid) !== photo.failed)
        return `photo ${photo.sid} ${photo.failed ? 'should' : 'should not'} be marked as failed to release`;
    }
    const snapLedger = ledger.snapshot();
    const expected = grantsHeld();
    const chargesOpen = photos.filter((p) => p.charge).length;
    if (snapLedger.openReservations !== chargesOpen + expected.length || snapLedger.availableBytes !== cap - used()) {
      return `ledger holds ${snapLedger.openReservations} reservation(s) with ${cap - snapLedger.availableBytes} bytes, model expects ${chargesOpen + expected.length} with ${used()} (${attempts.map((a) => `#${a.n}:${a.phase}/${a.stage.state}/${a.paint}`).join(' ')})`;
    }
    for (const attempt of attempts) {
      if (attempt.phase === 'inflight' && attempt.stage.state !== 'pending')
        return `stage ${attempt.n} of an attempt under way is ${attempt.stage.state}`;
    }
    return null;
  }

  let failure: string | null = null;
  try {
    for (let index = 0; index < ops.length && !failure; index += 1) {
      const op = ops[index]!;
      failure = (await step(op)) ?? (await flush(), check());
      if (failure) failure = `step ${index} ${JSON.stringify(op)}: ${failure}`;
      if (diverged) break;
    }
    if (!failure && !diverged) {
      // Everything that can finish does, then every photo is closed: nothing may be left charged.
      control.busy = false;
      control.history = false;
      control.park = 'none';
      control.switchFault = 'none';
      control.addFault = 'none';
      control.releaseFails = false;
      control.viewFails = false;
      const settleAll = async () => {
        await doCommit();
        await doPaint();
        await flush();
      };
      const leaveScreen = (): Promise<string | null> =>
        step(
          photos.length > 1
            ? { k: 'park', target: 'active', pick: 0, fault: 'none', release: false, view: false, gate: 'ok' }
            : { k: 'close-last' }
        );
      if (heldCall) failure = await step({ k: 'release-prepare' });
      await settleAll();
      failure ??= check();
      // A photo whose release failed is parked, listed and can be closed again.
      for (let stuck = photos.find((p) => p.failed); !failure && stuck; stuck = photos.find((p) => p.failed)) {
        failure = await step({
          k: 'close-parked',
          pick: photos.filter((p) => p !== live).indexOf(stuck),
          fails: false,
        });
        await settleAll();
        failure ??= check();
      }
      // The photo on screen goes back to the shell, and every photo left must be reachable from it with its own edit.
      if (!failure && live) {
        failure = await leaveScreen();
        await settleAll();
        failure ??= check();
      }
      while (!failure && photos.length > 0) {
        const photo = photos[0]!;
        control.switchFault = 'none';
        await doCommit();
        let answer: { ok: boolean; reason?: string } | undefined;
        await act(async () => {
          answer = await binding.activateFromShell(photo.sid);
        });
        if (!answer?.ok) {
          failure = `photo ${photo.sid} cannot be reached from the shell: ${JSON.stringify(answer)}`;
          break;
        }
        attempts.push({
          n: stages.length,
          photo,
          grant: grantOf(photo.size),
          phase: 'published',
          stage: stages[stages.length - 1]!,
          paint: 'awaiting-commit',
        });
        live = photo;
        await settleAll();
        failure = check();
        if (failure) break;
        failure = await leaveScreen();
        await settleAll();
        failure ??= check();
      }
      if (!failure) {
        await settleAll();
        const left = ledger.snapshot();
        if (left.openReservations !== 0 || left.availableBytes !== cap) {
          failure = `at the end the ledger holds ${left.openReservations} reservation(s) with ${cap - left.availableBytes} bytes`;
        }
      }
      if (failure) failure = `at the end: ${failure}`;
    }
  } finally {
    for (const resolve of awaitingPaint.splice(0)) resolve();
    for (const waiter of awaitingCommit.splice(0)) waiter();
    control.held = null;
    (heldCall as { resolve: () => void } | null)?.resolve();
    await flush();
    for (const reservation of reservations.splice(0)) {
      try {
        reservation.fail();
      } catch {
        /* already returned by the code under test */
      }
    }
    setExportMemoryPolicy(null);
    cleanup();
    reported.mockRestore();
    sequenceCount += 1;
  }
  return failure;
}

async function shrink(ops: readonly Op[], seed: number): Promise<Op[]> {
  let current = [...ops];
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const candidate = current.filter((_, i) => i !== index);
      if (await run(candidate, seed)) {
        current = candidate;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return current;
}

describe('the park path against a model of the registry, the store and the ledger', () => {
  it('agrees with the model on seeded sequences', async () => {
    const given = process.env.PARK_MODEL_OPS;
    if (given) {
      expect(await run(JSON.parse(given) as Op[], SEED_BASE)).toBeNull();
      return;
    }
    const failures: string[] = [];
    for (let seed = SEED_BASE; seed < SEED_BASE + SEEDS; seed += 1) {
      const ops = generate(seed, LENGTH);
      const failure = await run(ops, seed);
      if (failure) {
        const minimal = await shrink(ops, seed);
        failures.push(`seed ${seed}: ${(await run(minimal, seed)) ?? failure}\n  ${JSON.stringify(minimal)}`);
        if (failures.length >= 3) break;
      }
    }
    expect(failures).toEqual([]);
    if (SEEDS >= 30) {
      for (const name of [
        'park closed the photo',
        'park fault after, taken by the store',
        'park fault before',
        'park refused by the store',
        'park fault over another document',
        'park re-entered',
        'park then release failed',
        'park refused: not-active',
        'park refused: no-survivor',
        'park refused: live-mismatch',
        'activation in flight',
        'published',
        'leave dropped a stage the display never took',
        'closed the only photo',
        'closed a photo whose release had failed',
      ]) {
        expect(coverage[name] ?? 0, `the sequences never reached: ${name}`).toBeGreaterThan(0);
      }
    }
  }, 600_000);
});
