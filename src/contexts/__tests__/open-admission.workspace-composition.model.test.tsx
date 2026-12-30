// Reviewer sequence model for PEWORK-628 slice S2 as it stands at 5c32082cd (batch W).
// Goes at src/contexts/__tests__/open-admission.workspace-composition.model.test.tsx. Passes at HEAD.
//
// WHY IT EXISTS. No production code calls reserveFileOpen, createOpenTicket or addPhoto (grep: only tests do), so there is no
// route to drive. This model composes the landed parts the way a route would have to: a REAL StoreProvider, the REAL
// createStoreWorkspace binding (addPhoto / switchTo / closePhoto / cancelPendingOperations / canTransition), the REAL global
// AssetRegistry (RELEASE_PARKED_DOCUMENT and CLOSE_LIVE_DOCUMENT dispose documents through it) and the REAL ledger + ticket.
// Seeded random sequences of: open (reserve), adopt, adopt after the document was closed, adopt with a stale generation,
// size mismatch, fail, cancel then settle, switch, rapid double switch, close (discard or cancel, parked or active), pending
// close invalidated by owner cleanup, pending switch invalidated by owner cleanup, a busy gate, dirty edits. PEWORK-581 adds:
// an ordinary close denied for lack of memory (PEWORK-1449: and an ordinary switch), closing the active photo without a neighbour, and every operation above tried
// from the workspace shell that leaves, plus the activation that ends it. The ledger is the installed workspace ledger.
// ORACLE: its own arithmetic. After EVERY step: ledger liveBytes, reserved bytes and open reservation count equal the model;
// no value is negative or above the budget; the registry's sessions, active id and the live document agree with the model;
// a photo that is dirty in the model is still dirty in the store/session (no unsaved edit is lost without an explicit
// 'discard' close of that photo). At the end everything is settled and closed and the ledger must be back to zero.
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { createStoreWorkspace } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type PendingHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { createOpenTicket, type OpenTicket } from '../open-ticket.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One pixel, so that showing a photo costs about as much as the rasters the model opens.
const size = { width: 1, height: 1 };
const frame = documentFrameFromSize(size);
const BUDGET = 400;
/** Six surfaces of one RGBA8 pixel: four display canvases, the staging canvas and the copy of the canvas it replaces. */
const SHOW_BYTES = 24;

function photoLayers(tag: string): LayersRecord {
  const make = (id: string, order: number, isBedrock: boolean): Layer =>
    ({
      ...createMockLayer({ id, name: `${tag}-${id}`, order, isBedrock, pos: { x: 0, y: 0, ...size } }),
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock,
        ...(isBedrock ? { size } : { pos: { x: 0, y: 0, ...size } }),
      },
    }) as Layer;
  return { base: make('base', 0, true) };
}

function replacePayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = photoLayers(documentId);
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
    historyIndex: 0,
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

type Photo = { sessionId: string; docId: string; dirty: boolean; bytes: number };
type Open = {
  w: number;
  h: number;
  peak: number;
  ticket: OpenTicket;
  pending: PendingHolder;
  cancelled: boolean;
};

const fakeBitmap = (w: number, h: number): ImageBitmap =>
  ({ width: w, height: h, close: () => undefined }) as unknown as ImageBitmap;

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch };
}

type Step = { seed: number; n: number; op: string };

async function runSequence(seed: number, steps: number, stats: Record<string, number>): Promise<void> {
  const rng = mulberry32(seed);
  const pick = (n: number) => Math.floor(rng() * n);
  const registry = getAssetRegistry();
  const releaseFailuresBefore = registry.releaseFailures.length;
  const ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  let blocked = false;
  let busyLeft = 0;
  let gate: { promise: Promise<void>; open: () => void } | null = null;
  const ws = createStoreWorkspace({
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action: Action) => result.current.dispatch(action),
    canTransition: () => !blocked,
    prepare: async (target) => {
      if (gate) await gate.promise;
      return target.data;
    },
  });
  const live = () => result.current.store.getCurrentState();

  const photos: Photo[] = [];
  let activeDoc: string | null = null;
  const opens: Open[] = [];
  const closedDocs: string[] = [];
  let docCounter = 0;
  const trail: Step[] = [];
  const bump = (name: string) => {
    stats[name] = (stats[name] ?? 0) + 1;
  };

  const modelLive = () => photos.reduce((sum, p) => sum + p.bytes, 0);
  const modelReserved = () => opens.reduce((sum, o) => sum + o.w * o.h * 4 + o.peak, 0);

  function check(where: string) {
    const ctx = `${where} seed=${seed} trail=${trail
      .slice(-6)
      .map((s) => s.op)
      .join(',')}`;
    const snap = ledger.snapshot();
    expect(snap.liveBytes, `${ctx}: live bytes`).toBe(modelLive());
    expect(snap.openReservations, `${ctx}: open reservations`).toBe(opens.length);
    expect(snap.availableBytes, `${ctx}: available`).toBe(BUDGET - modelLive() - modelReserved());
    for (const value of [
      snap.liveBytes,
      snap.unmaterializedBytes,
      snap.headroomBytes,
      snap.availableBytes,
      snap.cancelledBytes,
    ]) {
      expect(value, `${ctx}: never negative`).toBeGreaterThanOrEqual(0);
    }
    expect(
      snap.liveBytes + snap.unmaterializedBytes + snap.headroomBytes,
      `${ctx}: never above budget`
    ).toBeLessThanOrEqual(BUDGET);

    const registrySnap = ws.workspace.getSnapshot();
    expect(
      registrySnap.sessions.map((s) => s.data.documentId),
      `${ctx}: sessions`
    ).toEqual(photos.map((p) => p.docId));
    const active = registrySnap.sessions.find((s) => s.id === registrySnap.activeId);
    expect(active?.data.documentId ?? null, `${ctx}: active`).toBe(activeDoc);
    if (activeDoc !== null) expect(live().documentId, `${ctx}: live is active`).toBe(activeDoc);
    else expect(live().hasImage, `${ctx}: empty workspace has no live image`).toBe(false);
    // Unsaved work is never dropped silently: a dirty photo is dirty in the live store (active) or in its session (parked).
    for (const photo of photos) {
      if (!photo.dirty) continue;
      if (photo.docId === activeDoc) expect(live().hasUnsavedChanges, `${ctx}: ${photo.docId} still dirty`).toBe(true);
      else {
        const session = registrySnap.sessions.find((s) => s.data.documentId === photo.docId);
        expect(session?.data.hasUnsavedChanges, `${ctx}: parked ${photo.docId} still dirty`).toBe(true);
      }
    }
    expect(registry.releaseFailures.length, `${ctx}: no release callback failed`).toBe(releaseFailuresBefore);
  }

  const newDoc = () => `m${seed}-d${docCounter++}`;

  /** Opens `docId` as a new live photo exactly as a route would: parks the active one, or adopts into an empty workspace. */
  function makeLive(docId: string): boolean {
    if (activeDoc === null && photos.length > 0) {
      // The workspace shell: neither route may leave a live photo beside the parked ones.
      act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(docId) }));
      expect(live().documentId, 'the shell publishes no document').toBe('uninitialized');
      expect(ws.adoptLive(`${docId}.png`)).toBeNull();
      expect(ws.addPhoto({ label: docId, payload: replacePayload(docId) }).ok).toBe(false);
      bump('shell:open-refused');
      return false;
    }
    if (activeDoc === null) {
      act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(docId) }));
      const sessionId = ws.adoptLive(`${docId}.png`);
      expect(sessionId).not.toBeNull();
      photos.push({ sessionId: sessionId!, docId, dirty: false, bytes: 0 });
      activeDoc = docId;
      return true;
    }
    let outcome!: ReturnType<typeof ws.addPhoto>;
    act(() => {
      outcome = ws.addPhoto({ label: `${docId}.png`, payload: replacePayload(docId) });
    });
    if (blocked) {
      expect(outcome).toEqual({ ok: false, reason: 'busy' });
      return false;
    }
    expect(outcome.ok, `addPhoto ${docId}`).toBe(true);
    if (!outcome.ok) return false;
    photos.push({ sessionId: outcome.sessionId, docId, dirty: false, bytes: 0 });
    activeDoc = docId;
    return true;
  }

  const settle = (open: Open) => {
    opens.splice(opens.indexOf(open), 1);
  };

  function opOpen() {
    const w = 2 + pick(4);
    const h = 2 + pick(3);
    const peak = pick(3) === 0 ? 8 : 0;
    const need = w * h * 4 + peak;
    const available = BUDGET - modelLive() - modelReserved();
    const reserved = reserveForHolder(ledger, w * h * 4, peak);
    if (need > available) {
      expect(reserved.ok, 'refused when it does not fit').toBe(false);
      bump('open:refused-over-budget');
      return;
    }
    expect(reserved.ok, 'granted when it fits (exact fit included)').toBe(true);
    if (!reserved.ok) return;
    opens.push({
      w,
      h,
      peak,
      ticket: createOpenTicket(reserved.pending, registry),
      pending: reserved.pending,
      cancelled: false,
    });
    bump(need === available ? 'open:exact-fit' : 'open:granted');
  }

  function opSettle() {
    if (opens.length === 0) return;
    const open = opens[pick(opens.length)]!;
    const bytes = open.w * open.h * 4;
    const choice = pick(10);
    if (open.cancelled) {
      // A cancelled open can never be adopted, and its bytes stay held until the producer settles.
      const refused = open.ticket.adopt(newDoc(), fakeBitmap(open.w, open.h), open.w, open.h);
      expect(refused).toMatchObject({ ok: false, code: 'cancelled' });
      open.ticket.decodeSettled();
      expect(open.ticket.state).toBe('drained');
      settle(open);
      bump('settle:cancelled-then-drained');
      return;
    }
    if (choice === 0) {
      open.ticket.fail();
      settle(open);
      bump('settle:fail');
    } else if (choice === 1) {
      open.ticket.cancel();
      open.cancelled = true;
      bump('settle:cancel-held');
    } else if (choice === 2) {
      const refused = open.ticket.adopt(newDoc(), fakeBitmap(open.w + 1, open.h), open.w, open.h);
      expect(refused).toMatchObject({ ok: false, code: 'size-mismatch' });
      open.ticket.fail();
      settle(open);
      bump('settle:size-mismatch');
    } else if (choice === 3 && closedDocs.length > 0) {
      const closed = closedDocs[pick(closedDocs.length)]!;
      expect(open.ticket.adopt(closed, fakeBitmap(open.w, open.h), open.w, open.h)).toEqual({ ok: true });
      expect(open.ticket.state).toBe('released');
      settle(open);
      bump('settle:late-adopt-after-dispose');
    } else {
      const docId = newDoc();
      if (!makeLive(docId)) {
        open.ticket.fail();
        settle(open);
        bump('settle:busy-refused-then-fail');
        return;
      }
      const stale = choice === 4;
      const generation = registry.getDocumentGeneration(docId) - (stale ? 1 : 0);
      expect(open.ticket.adopt(docId, fakeBitmap(open.w, open.h), open.w, open.h, generation)).toEqual({ ok: true });
      if (stale) {
        // F2 contract as coded: a generation read before a later baseline registration releases the charge at once.
        expect(open.ticket.state).toBe('released');
        bump('settle:adopt-stale-generation');
      } else {
        expect(open.ticket.state).toBe('adopted');
        photos[photos.length - 1]!.bytes = bytes;
        bump('settle:adopt');
      }
      settle(open);
    }
  }

  /** A switch that would show another photo asks for memory first (PEWORK-1449). */
  const lacksRoomToShow = () => !blocked && activeDoc !== null && BUDGET - modelLive() - modelReserved() < SHOW_BYTES;

  async function opSwitch(rapid: boolean) {
    if (photos.length < 2) return;
    const others = photos.filter((p) => p.docId !== activeDoc);
    const first = others[pick(others.length)]!;
    if (rapid) {
      const second = photos[pick(photos.length)]!;
      let a!: Awaited<ReturnType<typeof ws.workspace.switchTo>>;
      let b!: Awaited<ReturnType<typeof ws.workspace.switchTo>>;
      await act(async () => {
        const pa = ws.workspace.switchTo(first.sessionId);
        const pb = ws.workspace.switchTo(second.sessionId);
        [a, b] = await Promise.all([pa, pb]);
      });
      expect(a, 'the earlier of two rapid switches never publishes').toMatchObject({
        ok: false,
        reason: activeDoc === null ? 'no-active-session' : lacksRoomToShow() ? 'memory-denied' : 'superseded',
      });
      if (blocked || activeDoc === null) expect(b.ok).toBe(false);
      else if (second.docId === activeDoc) expect(b).toMatchObject({ ok: false, reason: 'already-active' });
      else if (lacksRoomToShow()) expect(b).toEqual({ ok: false, reason: 'memory-denied' });
      else {
        expect(b).toEqual({ ok: true });
        activeDoc = second.docId;
      }
      bump('switch:rapid-double');
      return;
    }
    let out!: Awaited<ReturnType<typeof ws.workspace.switchTo>>;
    await act(async () => {
      out = await ws.workspace.switchTo(first.sessionId);
    });
    if (blocked) {
      expect(out.ok, 'a busy store refuses the switch').toBe(false);
      bump('switch:busy-refused');
      return;
    }
    if (activeDoc === null) {
      expect(out, 'a plain switch cannot leave the shell').toEqual({ ok: false, reason: 'no-active-session' });
      bump('shell:switch-refused');
      return;
    }
    if (lacksRoomToShow()) {
      expect(out).toEqual({ ok: false, reason: 'memory-denied' });
      bump('switch:denied');
      return;
    }
    expect(out).toEqual({ ok: true });
    activeDoc = first.docId;
    expect(live().hasUnsavedChanges, 'the target comes back with its own dirty flag').toBe(first.dirty);
    bump('switch');
  }

  async function opClose(decision: 'discard' | 'cancel') {
    if (photos.length === 0) return;
    const target = photos[pick(photos.length)]!;
    let out!: Awaited<ReturnType<typeof ws.closePhoto>>;
    await act(async () => {
      out = await ws.closePhoto(target.sessionId, async () => decision);
    });
    if (blocked) {
      expect(out).toEqual({ ok: false, reason: 'busy' });
      bump('close:busy-refused');
      return;
    }
    if (decision === 'cancel') {
      expect(out).toEqual({ ok: false, reason: 'cancelled' });
      bump('close:cancel');
      return;
    }
    const index = photos.indexOf(target);
    const wasActive = target.docId === activeDoc;
    if (wasActive && photos.length > 1 && SHOW_BYTES > BUDGET - modelLive() - modelReserved()) {
      expect(out).toEqual({ ok: false, reason: 'neighbor-denied' });
      bump('close:neighbour-denied');
      return;
    }
    expect(out.ok, `close ${target.docId}`).toBe(true);
    if (wasActive && photos.length > 1) activeDoc = (photos[index + 1] ?? photos[index - 1])!.docId;
    else if (wasActive) activeDoc = null;
    photos.splice(index, 1);
    closedDocs.push(target.docId);
    bump(wasActive ? (photos.length === 0 ? 'close:last' : 'close:active-with-neighbour') : 'close:parked');
  }

  function opPressureClose() {
    const target = photos.find((p) => p.docId === activeDoc);
    if (!target) return;
    let out!: ReturnType<typeof ws.closeActiveWithoutNeighbor>;
    act(() => {
      out = ws.closeActiveWithoutNeighbor(target.sessionId);
    });
    if (blocked) {
      expect(out).toEqual({ ok: false, reason: 'busy' });
      return;
    }
    if (photos.length === 1) {
      expect(out).toEqual({ ok: false, reason: 'no-survivor' });
      bump('pressure:no-survivor');
      return;
    }
    expect(out).toEqual({ ok: true, closedId: target.sessionId });
    photos.splice(photos.indexOf(target), 1);
    closedDocs.push(target.docId);
    activeDoc = null;
    bump('pressure:closed');
  }

  async function opActivate() {
    const target = photos[pick(photos.length)]!;
    let out!: Awaited<ReturnType<typeof ws.activateFromShell>>;
    await act(async () => {
      out = await ws.activateFromShell(target.sessionId);
    });
    if (blocked) {
      expect(out).toEqual({ ok: false, reason: 'busy' });
      return;
    }
    if (SHOW_BYTES > BUDGET - modelLive() - modelReserved()) {
      expect(out).toEqual({ ok: false, reason: 'memory-denied' });
      bump('activate:denied');
      return;
    }
    expect(out).toEqual({ ok: true });
    activeDoc = target.docId;
    expect(live().hasUnsavedChanges, 'the photo comes back with its own dirty flag').toBe(target.dirty);
    bump('activate');
  }

  async function opCleanupDuringClose() {
    if (photos.length === 0) return;
    const target = photos[pick(photos.length)]!;
    let answer!: (value: 'discard') => void;
    let pendingClose!: ReturnType<typeof ws.closePhoto>;
    await act(async () => {
      pendingClose = ws.closePhoto(
        target.sessionId,
        () =>
          new Promise<'discard'>((resolve) => {
            answer = resolve;
          })
      );
      await Promise.resolve();
    });
    if (blocked) {
      await expect(pendingClose).resolves.toEqual({ ok: false, reason: 'busy' });
      return;
    }
    ws.cancelPendingOperations();
    answer('discard');
    await act(async () => {
      await expect(pendingClose).resolves.toEqual({ ok: false, reason: 'cancelled' });
    });
    bump('close:invalidated-by-cleanup');
  }

  async function opCleanupDuringSwitch() {
    if (photos.length < 2 || blocked || activeDoc === null) return;
    const others = photos.filter((p) => p.docId !== activeDoc);
    const target = others[pick(others.length)]!;
    let open!: () => void;
    gate = {
      promise: new Promise<void>((resolve) => {
        open = resolve;
      }),
      open: () => open(),
    };
    const denied = lacksRoomToShow();
    let pendingSwitch!: ReturnType<typeof ws.workspace.switchTo>;
    await act(async () => {
      pendingSwitch = ws.workspace.switchTo(target.sessionId);
      await Promise.resolve();
    });
    ws.cancelPendingOperations();
    gate.open();
    gate = null;
    await act(async () => {
      await expect(pendingSwitch).resolves.toMatchObject({
        ok: false,
        reason: denied ? 'memory-denied' : 'superseded',
      });
    });
    bump('switch:invalidated-by-cleanup');
  }

  function opDirty() {
    if (activeDoc === null || blocked) return;
    act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    photos.find((p) => p.docId === activeDoc)!.dirty = true;
    bump('dirty');
  }

  for (let n = 0; n < steps; n += 1) {
    // A busy window (an IME composition, an open gesture, a draft) covers the next two steps, then clears.
    blocked = busyLeft > 0;
    if (busyLeft > 0) busyLeft -= 1;
    const roll = pick(100);
    let op: string;
    if (activeDoc === null && photos.length > 0 && roll % 3 === 0) {
      op = 'activate';
      await opActivate();
    } else if (roll >= 98) {
      op = 'pressure-close';
      opPressureClose();
    } else if (roll < 20) {
      op = 'open';
      opOpen();
    } else if (roll < 44) {
      op = 'settle';
      opSettle();
    } else if (roll < 58) {
      op = 'switch';
      await opSwitch(false);
    } else if (roll < 66) {
      op = 'rapid';
      await opSwitch(true);
    } else if (roll < 72) {
      op = 'close-discard';
      await opClose('discard');
    } else if (roll < 76) {
      op = 'close-cancel';
      await opClose('cancel');
    } else if (roll < 80) {
      op = 'cleanup-close';
      await opCleanupDuringClose();
    } else if (roll < 85) {
      op = 'cleanup-switch';
      await opCleanupDuringSwitch();
    } else if (roll < 94) {
      op = 'dirty';
      opDirty();
    } else {
      op = 'busy-window';
      busyLeft = 2;
    }
    trail.push({ seed, n, op });
    check(`after ${op}`);
  }

  // ---- teardown: settle every open, close every photo, and the ledger must be exactly where it began.
  blocked = false;
  while (opens.length > 0) {
    const open = opens[0]!;
    if (open.cancelled) open.ticket.decodeSettled();
    else open.ticket.fail();
    settle(open);
  }
  check('teardown settled');
  while (photos.length > 0) await opClose('discard');
  check('teardown closed');
  expect(ledger.snapshot()).toMatchObject({
    liveBytes: 0,
    openReservations: 0,
    availableBytes: BUDGET,
    cancelledBytes: 0,
  });
  setExportMemoryPolicy(null);
  unmount();
}

describe('PEWORK-628 S2 composition model: real store + workspace binding + asset registry + ledger + ticket', () => {
  it('300 seeded sequences keep the ledger exact, release every charge once, lose no unsaved edit, and return to zero', async () => {
    const stats: Record<string, number> = {};
    for (let seed = 1; seed <= 300; seed += 1) await runSequence(seed, 40, stats);
    // Every branch the model exists to exercise must have been taken, or the run proves less than it says.
    for (const required of [
      'open:granted',
      'open:refused-over-budget',
      'settle:adopt',
      'settle:fail',
      'settle:cancel-held',
      'settle:cancelled-then-drained',
      'settle:size-mismatch',
      'settle:late-adopt-after-dispose',
      'settle:adopt-stale-generation',
      'switch',
      'switch:rapid-double',
      'switch:denied',
      'switch:invalidated-by-cleanup',
      'close:parked',
      'close:active-with-neighbour',
      'close:last',
      'close:cancel',
      'close:invalidated-by-cleanup',
      'close:busy-refused',
      'dirty',
      'close:neighbour-denied',
      'pressure:closed',
      'pressure:no-survivor',
      'activate',
      'activate:denied',
      'shell:open-refused',
      'shell:switch-refused',
    ]) {
      expect(stats[required] ?? 0, `branch ${required} was exercised`).toBeGreaterThan(0);
    }
  }, 240_000);
});
