/**
 * PEWORK-281 (ARCH-12-H04): what `AutoSaveProvider` stores when the store's state changes while an earlier
 * save is still on its way to the recovery slot.
 *
 * WHY THIS MATTERS. Navigation (`useHistory`) moves the logical cursor and the layers into the store BEFORE the
 * new pixels are painted and accepted, and can roll back afterwards (PEWORK-277). Autosave keys on the store's
 * `historyIndex`, so a provisional state B between accepted A and accepted C is a state autosave can encode and
 * write. This file asks, at each of the four places a save can be overtaken, what ends up in the slot:
 *   1. snapshot capture (`getLayersForAutosave`), 2. asynchronous encode (`savePsd`), 3. the queued storage
 *   operation waiting behind an earlier one, 4. the storage transaction itself (`saveAutosave`).
 *
 * HARNESS. `AutoSaveContext.tsx` is real. The store, tool, layer, PSD and storage modules are mocked, as in
 * `AutoSaveContext.test.tsx` (reused by shape, not imported: that file keeps its harness private). Storage is an
 * in-memory SLOT with explicit gates, so each checkpoint is held open and observed; a state is identified by
 * the tag the fake encoder writes into the buffer ('A', 'B', 'C'), and by `historyIndex` 1, 2, 3 in the metadata.
 * This is NOT IndexedDB: transaction ordering, quota and reload are not exercised (`autosave-storage.test.ts`
 * and a browser test are the places for those).
 *
 * Groups, the shape of `architecture-history-overlap.test.tsx` (PEWORK-277):
 *   - CONTROL: ordinary serial autosave, and proof that every held checkpoint is really reached.
 *   - CONTRACT: what the guards already guarantee today (a withdrawn state is not written at checkpoints 2 and 3,
 *     an accepted state is eventually stored with no further input, a replacement document is not overwritten
 *     by the old one, and an unresolved recovery offer is untouched).
 *   - BASELINE: behaviour that is real but is not what the ticket wants, asserted exactly.
 *   - DESIRED: `it.fails`, red today, so it turns green the day the behaviour arrives.
 *
 * PEWORK-302 (H-I5) CHANGED THE PICTURE. The provider now asks the store whether a History navigation of the current
 * document is still pending (`hasPendingHistoryReplayPresentation`: the cursor moved, the pixels are not accepted)
 * and treats that state as provisional. Such a state is not captured, not encoded, not queued and not written, and
 * autosave asks again every 500 ms until the navigation has ended (its end flips a store ref and renders nothing).
 * The harness stands for that with `pendingFlag`. `AutoSaveContext.real-store-navigation.test.tsx` shows the real
 * store reporting it. Checkpoint 4 below therefore splits: a state withdrawn BEFORE its paint was accepted never
 * reaches a transaction (a normal assertion now); an ACCEPTED B whose transaction has started is committed even if
 * the store then moves on, and is healed by the next save (BASELINE, intended: it was an accepted state).
 *
 * FINDINGS (for the autosave owner; nothing here picks a fix):
 *   - Checkpoint 4. Once the transaction for B has started, nothing can stop B reaching the slot. The post-write
 *     checks only decide what to do next: the slot holds B (never accepted, or another document) until a later
 *     write replaces it. A crash in that window offers the withdrawn state. The slot IS repaired by the next save
 *     (asserted below), so it is a window, not a loss. For ANOTHER document (the old one, after a replacement)
 *     there is no window since PEWORK-1067: its committed copy is retired by compare-delete right behind it.
 *   - A failed write is not retried. After `saveAutosave` rejects for an accepted B nothing re-runs the save until
 *     the next edit changes the dirty key, so the slot keeps A while the user sits on B (BASELINE below). This
 *     may be intended (no hot loop); it is recorded, not judged.
 *
 * GUARD COVERAGE (mutation run on `AutoSaveContext.tsx`, 12 Dec 2026). Each of these was removed in turn and a test
 * here (or in `AutoSaveContext.test.tsx`) failed: the key check in the queued write, the heal after a successful
 * write, the saveAgain flag, the generation guard on the stored-version mark, the acknowledgement guard, and the
 * generation and key terms of the write guards taken from both places they appear. Each term of the QUEUED write
 * guard (checkpoint 3) has its own killer, because the two terms are not interchangeable there: the key term is
 * killed by the 'withdrawn to a still-dirty A' case (the generation is unchanged, only the key moved), the
 * generation term by the 'second Save, even when its dirty key returns' case (B's dirty key is back, so only the
 * bumped generation drops the write; without that term the writes are A, B, Bx). The 'replaced by a clean
 * document' case pins none of the terms: the replacement bumps the generation, changes the key and is clean, so
 * each of those drops the write by itself (it still passes with the generation and key terms both removed). Not
 * killable, and why: the post-encode copy of a guard alone (the queued copy repeats it), the `hasUnsavedWork` term
 * (the dirty key already encodes the unsaved flag and the text draft, so it adds nothing observable), and the hold
 * check inside `performAutosave` (the hold is only ever set at mount, and while it is set the effect schedules
 * nothing).
 *
 * FALSE ACKNOWLEDGEMENT (PEWORK-302, 24 Dec 2026). The outer continuation of `performAutosave` used to book the
 * snapshot as saved (`lastSavedVersion`, `lastSaveTime`) whenever the dirty key still matched, whether or not the
 * queued operation had written anything. The key can be B at queue entry (the queued write is skipped) and B again
 * by the time the continuation checks, so a skipped write was booked as a save. The 'A, B, A before the outer
 * continuation' sweep restores the key after 0..15 microtasks: 3 of the 16 land in that window (4, 5 and 6 in this
 * harness) and fail without the `writeSucceeded` term, 13 do not and pass either way, so the sweep does not depend
 * on how many microtasks the queue takes. What the false booking costs, as far as this harness can show: the 10 s
 * minimum interval restarts, so the accepted state after it waits 10 s for nothing. It did NOT lose the state itself:
 * the sweep with no further edit stores B exactly once with or without the term (an armed debounce timer or the
 * saveAgain flag re-asks). The harness flushes a render's passive effects at the end of the synchronous `act`, which
 * a browser does later, so the stricter reading (the scheduling effect of the restored key finding its key already
 * booked and arming nothing) is not shown here; a mounted browser schedule would be needed for it.
 *
 * CHECKPOINT MAP (which group or title answers which place a save can be overtaken or fail):
 *   capture      'checkpoint 1' titles; the throwing capture in 'a failed save of B'.
 *   encode       'checkpoint 2' titles; 'begins while B is being encoded'; the rejected encode.
 *   queue        'checkpoint 3' titles; 'begins while B waits behind a clear'; 'a write that was skipped'.
 *   transaction  the 'checkpoint 4' groups; 'a failed write'; the aborted transaction.
 *   booked as saved (time and dirty key)  'a failed save of B', 'a write that was skipped', 'a write refused'.
 * Real IndexedDB and reload: `e2e/autosave-accepted-state.spec.ts` (accepted Undo) and
 * `e2e/autosave-storage-native-abort.spec.ts` (aborted put keeps the earlier record).
 *
 * Negative controls (25 Dec 2026, on `AutoSaveContext.tsx`): capturing before the provisional check fails the
 * 'not captured' test alone; booking a failed save in either catch block fails all six 'a failed save of B' tests;
 * a provisional check that always says no fails 16 tests.
 *
 * NOT COVERED (each needs something this harness lacks):a real IndexedDB transaction and reload (browser test);
 * a real PSD encode (`psd-utils.test.ts`); the real store's provisional-state sequence (this file drives
 * `historyIndex` directly; the sequence itself is `architecture-history-overlap.test.tsx`); decline/retry and
 * multi-photo recovery policy, which are not decided here.
 */
import { act, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import type { AutosaveMetadata, AutosaveRecord } from '../autosave-storage.ts';
import type { LayersRecord } from '../layer-types.ts';
import type { Size } from '../general-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { ToolName } from '../tool-types.ts';

const TOTAL_SIZE: Size = { width: 800, height: 600 };
const DOCUMENT_FRAME: DocumentFrame = { x: 0, y: 0, width: 800, height: 600 };

const {
  pendingFlag,
  storeState,
  savePsdMock,
  loadPsdMock,
  saveAutosaveMock,
  loadAutosaveMock,
  clearAutosaveMock,
  clearAutosaveIfCurrentMock,
  layersMock,
} = vi.hoisted(() => ({
  // The store's `hasPendingHistoryReplayPresentation`: true from the moment a navigation moved the cursor until its
  // pixels were accepted (finalize) or the attempt was withdrawn (cancel or rollback). It is a ref read in the real
  // store, so changing it re-renders nothing.
  pendingFlag: { value: false, documentId: 'doc-1', documentRevision: 1, asked: 0 },
  storeState: {
    hasImage: true,
    hasUnsavedChanges: false,
    fileName: 'test.psd',
    totalSize: { width: 800, height: 600 } as Size,
    documentFrame: { x: 0, y: 0, width: 800, height: 600 } as DocumentFrame,
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 1,
    toolName: 'reposition' as ToolName,
    color: '#000000',
    backgroundColor: '#ffffff',
    layers: {} as LayersRecord,
    hasPendingHistoryReplayPresentation: (documentId: string, documentRevision: number) => {
      pendingFlag.asked += 1;
      return (
        pendingFlag.value && pendingFlag.documentId === documentId && pendingFlag.documentRevision === documentRevision
      );
    },
  },
  savePsdMock: vi.fn(),
  loadPsdMock: vi.fn(),
  saveAutosaveMock: vi.fn(),
  loadAutosaveMock: vi.fn(),
  clearAutosaveMock: vi.fn(),
  clearAutosaveIfCurrentMock: vi.fn(),
  layersMock: vi.fn(),
}));

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [{ ...storeState }, vi.fn()],
}));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({ commitDirtyTool: vi.fn(), getLayersForAutosave: layersMock }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({ confirmDiscard: vi.fn().mockResolvedValue(true), isDocumentDirty: () => false }),
}));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'reposition' },
    getToolArgsForCommit: () => ({ toolName: 'reposition' }),
  }),
}));
vi.mock('../../hooks/useApp.ts', () => ({
  useApp: () => ({ setImageFromUpload: vi.fn().mockResolvedValue(true) }),
  documentImportRevision: () => 0,
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: savePsdMock, loadPsd: loadPsdMock }));
vi.mock('../autosave-storage.ts', () => ({
  loadAutosave: loadAutosaveMock,
  saveAutosave: saveAutosaveMock,
  clearAutosave: clearAutosaveMock,
  clearAutosaveIfCurrent: clearAutosaveIfCurrentMock,
  isAutosaveAvailable: () => true,
}));
vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({ default: () => null }));

type Tag = 'A' | 'B' | 'Bx' | 'C' | 'X' | 'OLD';
// `Bx` is B plus a change that does not move the history cursor, so it shares B's dirty key.
const INDEX: Record<Tag, number> = { A: 1, B: 2, Bx: 2, C: 3, X: 1, OLD: 0 };

interface Gate {
  release: () => void;
  fail: (error: Error) => void;
  promise: Promise<void>;
}
function gate(): Gate {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { release, fail, promise };
}

/** The recovery slot and the gates that hold each checkpoint open, in the order the calls arrive. */
const world = {
  slot: null as AutosaveRecord | null,
  writes: [] as string[],
  shown: 'A' as Tag,
  encodeGates: [] as Gate[],
  writeGates: [] as Gate[],
  clearGates: [] as Gate[],
};

const tagOf = (record: AutosaveRecord | null) =>
  record ? new TextDecoder().decode(new Uint8Array(record.buffer)) : null;
const bufferOf = (tag: string) => new TextEncoder().encode(tag).buffer as ArrayBuffer;

const baseMetadata: AutosaveMetadata = {
  fileName: 'test.psd',
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 0,
  toolName: 'reposition' as ToolName,
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: TOTAL_SIZE,
  documentFrame: DOCUMENT_FRAME,
  savedAt: 1_000,
};

function resetWorld() {
  world.slot = null;
  world.writes = [];
  world.shown = 'A';
  world.encodeGates = [];
  world.writeGates = [];
  world.clearGates = [];
  pendingFlag.value = false;
  pendingFlag.asked = 0;
  pendingFlag.documentId = 'doc-1';
  pendingFlag.documentRevision = 1;
  Object.assign(storeState, {
    hasImage: true,
    hasUnsavedChanges: false,
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 1,
  });
  layersMock.mockReset().mockImplementation(() => ({ tag: world.shown }));
  savePsdMock.mockReset().mockImplementation(async (layers: { tag: Tag }) => {
    const held = world.encodeGates.shift();
    if (held) await held.promise;
    return bufferOf(layers.tag);
  });
  saveAutosaveMock.mockReset().mockImplementation(async (record: AutosaveRecord) => {
    const held = world.writeGates.shift();
    if (held) await held.promise;
    world.slot = record;
    world.writes.push(tagOf(record) ?? '?');
  });
  clearAutosaveMock.mockReset().mockImplementation(async () => {
    const held = world.clearGates.shift();
    if (held) await held.promise;
    world.slot = null;
  });
  // PEWORK-1067: a replaced document's copy is retired by compare-delete; it decides on what the slot holds now.
  clearAutosaveIfCurrentMock.mockReset().mockImplementation(async (accepts: (record: AutosaveRecord) => boolean) => {
    const current = world.slot;
    if (!current) return { status: 'missing' };
    if (!accepts(current)) return { status: 'other-copy', current: current.metadata };
    world.slot = null;
    return { status: 'deleted', deleted: current.metadata };
  });
  loadAutosaveMock.mockReset().mockImplementation(async () => world.slot);
  loadPsdMock.mockReset().mockResolvedValue({ size: TOTAL_SIZE, layers: {}, warnings: [] });
}

type Api = ReturnType<typeof useAutoSave>;
const Probe = ({ onReady }: { onReady: (api: Api) => void }) => {
  onReady(useAutoSave());
  return null;
};

async function flush() {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}

async function mountDirty(tag: Tag = 'A') {
  world.shown = tag;
  storeState.historyIndex = INDEX[tag];
  storeState.hasUnsavedChanges = true;
  const api = {} as Api;
  const element = () =>
    createElement(
      AutoSaveProvider,
      null,
      createElement(Probe, {
        onReady: (value: Api) => {
          Object.assign(api, value);
        },
      })
    );
  const { rerender, unmount } = render(element());
  await flush();
  expect(api.isCheckingAutosave).toBe(false);
  return {
    api,
    unmount,
    /** The store now shows `tag` (an accepted state, a provisional one, or a rollback; the provider cannot tell). */
    show: async (next: Tag, patch: Partial<typeof storeState> = {}) => {
      world.shown = next;
      Object.assign(storeState, { historyIndex: INDEX[next], ...patch });
      await act(async () => {
        rerender(element());
      });
    },
    /** As `show`, but synchronous: for a store change that must land between two microtasks of the provider. */
    showNow: (next: Tag, patch: Partial<typeof storeState> = {}) => {
      world.shown = next;
      Object.assign(storeState, { historyIndex: INDEX[next], ...patch });
      rerender(element());
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetWorld();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Store A, then show B with the debounce and the 10 s minimum interval both past, ready to start encoding B. */
async function storedAThenB() {
  const p = await mountDirty('A');
  await advance(1000);
  expect(world.writes).toEqual(['A']);
  return p;
}
const slotState = () => [tagOf(world.slot), world.slot?.metadata.historyIndex ?? null] as const;

describe('control', () => {
  it('serial autosave: A is stored after the debounce, a later accepted C replaces it', async () => {
    const p = await storedAThenB();
    expect(slotState()).toEqual(['A', 1]);
    await p.show('C');
    await advance(11_000);
    expect(world.writes).toEqual(['A', 'C']);
    expect(slotState()).toEqual(['C', 3]);
  });

  it('the encode and write gates really hold: encode pending means no write; write pending means no slot change', async () => {
    const p = await storedAThenB();
    const encode = gate();
    world.encodeGates.push(encode);
    await p.show('B');
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1); // checkpoint 2: encode of B pending, nothing written yet
    const write = gate();
    world.writeGates.push(write);
    encode.release();
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2); // checkpoint 4: the transaction for B has started
    expect(slotState()).toEqual(['A', 1]); // ...and has not committed
    write.release();
    await flush();
    expect(slotState()).toEqual(['B', 2]);
  });
});

describe('PEWORK-1640: autosave while accepted edits keep advancing', () => {
  // The encoder is ready throughout. This gap is before capture, independent
  // of the separate schedule below that overtakes an already running encode.
  async function editThroughDebounce() {
    storeState.branchRevision = 1;
    const p = await storedAThenB();
    const original = world.slot;
    await advance(10_000);
    const start = Date.now();
    for (let cursor = 2; cursor <= 142; cursor++) {
      if (cursor > 2) await advance(500);
      await p.show(cursor === 142 ? 'X' : cursor % 2 === 0 ? 'B' : 'C', {
        branchRevision: cursor,
        historyIndex: cursor,
      });
    }
    expect(Date.now() - start).toBe(70_000);
    await advance(999);
    expect(layersMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(world.slot).toBe(original);
    expect(slotState()).toEqual(['A', 1]);
    return { p, original };
  }

  it('baseline: edits every 500 ms postpone even capture until a full second of quiet', async () => {
    const { original } = await editThroughDebounce();
    const write = gate();
    world.writeGates.push(write);
    await advance(1);
    expect(layersMock).toHaveBeenCalledTimes(2);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
    expect(world.slot).toBe(original);
    write.release();
    await flush();
    await advance(22_000);
    expect(world.writes).toEqual(['A', 'X']);
    expect(world.slot?.metadata).toMatchObject({
      documentId: 'doc-1',
      documentRevision: 1,
      historyIndex: 142,
      branchRevision: 142,
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
  });

  it('baseline: remounting during the debounce gap offers only the original checkpoint', async () => {
    const { p, original } = await editThroughDebounce();
    p.unmount();
    await advance(11_000);
    expect(world.writes).toEqual(['A']);
    storeState.documentId = 'new-session';
    storeState.branchRevision = 0;
    const restarted = await mountDirty('B');
    expect(restarted.api.autosaveMetadata).toEqual(original?.metadata);
    expect(restarted.api.autosaveMetadata).toMatchObject({ documentId: 'doc-1', historyIndex: 1, branchRevision: 1 });
    await advance(22_000);
    expect(world.slot).toBe(original);
    expect(slotState()).toEqual(['A', 1]);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('baseline: repeated edits before encode completion preserve only the original checkpoint until edits pause', async () => {
    storeState.branchRevision = 1;
    const p = await storedAThenB();
    const original = world.slot;
    const startedAt = Date.now();
    const edits = ['B', 'C', 'B', 'C', 'B', 'C', 'X'] as const;
    const encodes = edits.map(() => gate());
    world.encodeGates.push(...encodes);

    await p.show(edits[0], { branchRevision: 2, historyIndex: 2 });
    await advance(11_000);
    for (const [index, edit] of edits.entries()) {
      expect(layersMock).toHaveBeenCalledTimes(index + 2);
      expect(savePsdMock).toHaveBeenCalledTimes(index + 2);
      expect(savePsdMock.mock.calls[index + 1]?.[0]).toEqual({ tag: edit });

      const next = edits[index + 1];
      if (next === undefined) break;
      const nextCursor = index + 3;
      await p.show(next, { branchRevision: nextCursor, historyIndex: nextCursor });
      await advance(11_000);
      expect(layersMock).toHaveBeenCalledTimes(index + 2);
      expect(savePsdMock).toHaveBeenCalledTimes(index + 2);
      encodes[index]!.release();
      await flush();
      expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
      expect(world.slot).toBe(original);
    }

    expect(Date.now() - startedAt).toBe(edits.length * 11_000);
    expect(world.writes).toEqual(['A']);
    const latestWrite = gate();
    world.writeGates.push(latestWrite);
    encodes.at(-1)!.release();
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
    const latest = saveAutosaveMock.mock.lastCall?.[0] as AutosaveRecord;
    expect(latest.metadata).toMatchObject({
      documentId: 'doc-1',
      documentRevision: 1,
      branchRevision: 8,
      historyIndex: 8,
    });
    expect(tagOf(latest)).toBe('X');
    expect(world.slot).toBe(original);

    latestWrite.release();
    await flush();
    await advance(22_000);
    expect(world.slot).toBe(latest);
    expect(world.writes).toEqual(['A', 'X']);
    expect(savePsdMock).toHaveBeenCalledTimes(8);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
  });

  it('refuses a provisional navigation after an overtaken encode and resumes on rollback to the accepted edit', async () => {
    storeState.branchRevision = 1;
    const p = await storedAThenB();
    const encode = gate();
    world.encodeGates.push(encode);
    await p.show('B', { branchRevision: 2 });
    await advance(11_000);
    await p.show('C', { branchRevision: 3 });
    await advance(11_000);

    const unexpectedEncode = gate();
    world.encodeGates.push(unexpectedEncode);
    pendingFlag.value = true;
    await p.show('OLD');
    encode.release();
    await flush();
    await advance(22_000);
    expect(layersMock).toHaveBeenCalledTimes(2);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(slotState()).toEqual(['A', 1]);

    unexpectedEncode.release();
    pendingFlag.value = false;
    await p.show('C');
    await advance(11_000);
    expect(layersMock).toHaveBeenCalledTimes(3);
    expect(savePsdMock).toHaveBeenCalledTimes(3);
    expect(world.writes).toEqual(['A', 'C']);
    expect(slotState()).toEqual(['C', 3]);
    expect(world.slot?.metadata).toMatchObject({ documentRevision: 1, branchRevision: 3 });
  });
});

describe('contract: a withdrawn state is not written before its transaction starts', () => {
  it('checkpoint 2: B withdrawn while it is being encoded is never written; the slot keeps A', async () => {
    const p = await storedAThenB();
    const encode = gate();
    world.encodeGates.push(encode);
    await p.show('B');
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    await p.show('A'); // rollback
    encode.release();
    await flush();
    await advance(30_000);
    expect(world.writes).toEqual(['A']);
    expect(slotState()).toEqual(['A', 1]);
  });

  it('checkpoint 3: B withdrawn while its write waits behind a clear is not written; the end state is no record', async () => {
    const p = await storedAThenB();
    // The user Saves (clean): the slot is retired, and that clear is still running.
    const clear = gate();
    world.clearGates.push(clear);
    await p.show('A', { hasUnsavedChanges: false });
    expect(clearAutosaveMock).toHaveBeenCalledTimes(1);
    // Undo to B: dirty again, B is encoded, its write queues behind the running clear.
    await p.show('B', { hasUnsavedChanges: true });
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    // B is withdrawn back to the saved state, then the clear finishes.
    await p.show('A', { hasUnsavedChanges: false });
    clear.release();
    await flush();
    await advance(30_000);
    expect(world.writes).toEqual(['A']);
    expect(world.slot).toBeNull();
  });

  it('checkpoint 3: B withdrawn to a still-dirty A while its write waits is not written; accepting B again stores it', async () => {
    const p = await storedAThenB();
    const clear = gate();
    world.clearGates.push(clear);
    await p.show('A', { hasUnsavedChanges: false }); // Save: the slot is being retired
    await p.show('B', { hasUnsavedChanges: true });
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2); // B encoded; its write is queued behind the clear
    await p.show('A', { hasUnsavedChanges: true }); // withdrawn, but the document is still dirty
    clear.release();
    await flush();
    expect(world.writes).toEqual(['A']); // B was not written
    await advance(11_000);
    expect(slotState()).toEqual(['A', 1]); // the dirty A is saved in its own right
    // The skipped B left no "already saved" mark behind: accepting it later still stores it.
    await p.show('B');
    await advance(11_000);
    expect(slotState()).toEqual(['B', 2]);
    expect(world.writes).toEqual(['A', 'A', 'B']);
  });

  it('checkpoint 2: a snapshot taken before a Save is not written after it, even when the same dirty key returns (generation guard)', async () => {
    const p = await storedAThenB();
    const encode = gate();
    world.encodeGates.push(encode);
    await p.show('B');
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2); // the snapshot of B is taken; its encode is pending
    await p.show('B', { hasUnsavedChanges: false }); // Save: the slot is retired
    await p.show('Bx', { hasUnsavedChanges: true }); // an edit that does not move the cursor: B's dirty key again
    await advance(11_000);
    encode.release();
    await flush();
    await advance(11_000);
    expect(world.writes).toEqual(['A', 'Bx']); // the stale B snapshot never reached the slot
    expect(slotState()).toEqual(['Bx', 2]);
  });

  it('checkpoint 3: a snapshot queued behind a clear is dropped after a second Save, even when its dirty key returns (generation guard)', async () => {
    const p = await storedAThenB();
    const clear = gate();
    world.clearGates.push(clear);
    await p.show('A', { hasUnsavedChanges: false }); // Save: the slot is being retired, the clear is held
    await p.show('B', { hasUnsavedChanges: true });
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2); // B is encoded; its write is queued behind the held clear
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    await p.show('B', { hasUnsavedChanges: false }); // Save again: a new generation, a second clear queued behind B's write
    await p.show('Bx', { hasUnsavedChanges: true }); // an edit that does not move the cursor: B's dirty key again
    clear.release();
    await flush();
    await advance(30_000);
    // The key term alone cannot tell the queued B snapshot from Bx; only the generation can.
    expect(world.writes).toEqual(['A', 'Bx']);
    expect(slotState()).toEqual(['Bx', 2]);
  });

  it('checkpoint 3: B queued behind a clear is dropped when the document is replaced by a clean one (generation and key guards both drop it)', async () => {
    const p = await storedAThenB();
    const clear = gate();
    world.clearGates.push(clear);
    await p.show('A', { hasUnsavedChanges: false });
    await p.show('B', { hasUnsavedChanges: true });
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    await p.show('X', { documentId: 'doc-2', hasUnsavedChanges: false });
    clear.release();
    await flush();
    await advance(30_000);
    expect(world.writes).toEqual(['A']);
    expect(world.slot).toBeNull();
  });

  it('checkpoint 2: a replacement document is not overwritten by the old document: only its own state is stored', async () => {
    const p = await storedAThenB();
    const encode = gate();
    world.encodeGates.push(encode);
    await p.show('B');
    await advance(11_000);
    await p.show('X', { documentId: 'doc-2' });
    encode.release();
    await flush();
    await advance(30_000);
    expect(world.writes).toEqual(['A', 'X']);
    expect(slotState()).toEqual(['X', 1]);
    expect(world.slot?.metadata.documentId).toBe('doc-2');
  });
});

describe('contract: an accepted state is stored with no further input', () => {
  it('B accepted two seconds after A was stored is written once the 10 s interval has passed, and then nothing more', async () => {
    const p = await storedAThenB();
    await advance(2000);
    await p.show('B');
    await advance(9000);
    expect(world.writes).toEqual(['A', 'B']);
    await advance(60_000);
    expect(world.writes).toEqual(['A', 'B']);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('B accepted two seconds after A was stored is not written before the 10 s interval has passed (the write of A restarted it)', async () => {
    const p = await storedAThenB();
    await advance(2000);
    await p.show('B');
    await advance(5000); // far beyond the 1 s debounce, well inside the interval
    expect(world.writes).toEqual(['A']);
    await advance(4000);
    expect(world.writes).toEqual(['A', 'B']);
  });

  it('B accepted while the write of A is still in flight is written when A completes, without another edit', async () => {
    const write = gate();
    world.writeGates.push(write);
    const p = await mountDirty('A');
    await advance(1000);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1); // A's transaction is open
    await p.show('B');
    await advance(1000); // B's debounce fires while A is still saving
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    write.release();
    await flush();
    await advance(11_000);
    expect(world.writes).toEqual(['A', 'B']);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('coalesces multiple dirty ticks during an immutable write without recapturing or encoding', async () => {
    const write = gate();
    world.writeGates.push(write);
    const p = await mountDirty('A');
    await advance(1000);
    expect(layersMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(world.writes).toEqual([]);

    await p.show('B');
    await advance(1000);
    await p.show('C');
    await advance(1000);
    expect(layersMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(world.writes).toEqual([]);

    write.release();
    await flush();
    await advance(11_000);
    expect(layersMock).toHaveBeenCalledTimes(2);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(world.writes).toEqual(['A', 'C']);
    expect(slotState()).toEqual(['C', 3]);
    await advance(30_000);
    expect(layersMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
  });

  it('does not start a coalesced snapshot or encoder on an unmounted provider after a held encode drains', async () => {
    const encode = gate();
    world.encodeGates.push(encode);
    const p = await mountDirty('A');
    await advance(1000);
    expect(layersMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock).not.toHaveBeenCalled();

    await p.show('B');
    await advance(1000);
    expect(layersMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    p.unmount();
    encode.release();
    await flush();
    await advance(30_000);

    expect({
      captures: layersMock.mock.calls.length,
      encodes: savePsdMock.mock.calls.length,
      writes: saveAutosaveMock.mock.calls.length,
      slot: slotState(),
    }).toEqual({ captures: 1, encodes: 1, writes: 0, slot: [null, null] });
  });

  it('retains the previous checkpoint if an unchanged accepted edit is encoding when its provider unmounts', async () => {
    const p = await storedAThenB();
    const original = world.slot;
    const encode = gate();
    world.encodeGates.push(encode);
    try {
      await p.show('B');
      await advance(11_000);
      expect(savePsdMock).toHaveBeenCalledTimes(2);
      expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
      p.unmount();
    } finally {
      encode.release();
      await flush();
    }
    await advance(30_000);
    expect(world.slot).toBe(original);
    expect(world.writes).toEqual(['A']);
    expect(layersMock).toHaveBeenCalledTimes(2);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('does not start an accepted write queued behind an already started clear after unmount', async () => {
    const p = await storedAThenB();
    const clear = gate();
    world.clearGates.push(clear);
    try {
      await p.show('A', { hasUnsavedChanges: false });
      expect(clearAutosaveMock).toHaveBeenCalledTimes(1);
      await p.show('B', { hasUnsavedChanges: true });
      await advance(11_000);
      expect(savePsdMock).toHaveBeenCalledTimes(2);
      expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
      expect(slotState()).toEqual(['A', 1]);
      p.unmount();
    } finally {
      clear.release();
      await flush();
    }
    await advance(30_000);
    expect(world.writes).toEqual(['A']);
    expect(world.slot).toBeNull();
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    storeState.documentId = 'new-provider';
    await mountDirty('C');
    await advance(1000);
    expect(world.writes).toEqual(['A', 'C']);
    expect(world.slot?.metadata.documentId).toBe('new-provider');
  });

  it('lets an already started accepted transaction settle after unmount without a new capture', async () => {
    const p = await storedAThenB();
    const write = gate();
    world.writeGates.push(write);
    try {
      await p.show('B');
      await advance(11_000);
      expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
      expect(slotState()).toEqual(['A', 1]);
      p.unmount();
    } finally {
      write.release();
      await flush();
    }
    await advance(30_000);
    expect(world.writes).toEqual(['A', 'B']);
    expect(slotState()).toEqual(['B', 2]);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
  });

  it('B accepted while the write of A is in flight, and A then FAILS: B is still stored without another edit', async () => {
    const write = gate();
    world.writeGates.push(write);
    const p = await mountDirty('A');
    await advance(1000);
    await p.show('B');
    await advance(1000);
    write.fail(new Error('quota'));
    await flush();
    await advance(11_000);
    expect(slotState()).toEqual(['B', 2]);
  });
});

describe('checkpoint 4: the transaction for a withdrawn state has started', () => {
  /** B reaches its transaction (held), the store withdraws B back to A, and the heal write of A is also held. */
  async function withdrawnAfterTransactionStart() {
    const p = await storedAThenB();
    const writeB = gate();
    const heal = gate();
    world.writeGates.push(writeB, heal);
    await p.show('B');
    await advance(11_000);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2); // B's transaction is open
    await p.show('A'); // withdrawn
    return { p, writeB, heal };
  }

  it('BASELINE: an ACCEPTED B whose transaction has started is committed even if the store then moves back to A, and the next save replaces it with A', async () => {
    const { writeB, heal } = await withdrawnAfterTransactionStart();
    writeB.release();
    await flush();
    // The window: the store says A, the slot says B.
    expect(slotState()).toEqual(['B', 2]);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(3); // the repair write of A has started
    heal.release();
    await flush();
    expect(slotState()).toEqual(['A', 1]);
    expect(world.writes).toEqual(['A', 'B', 'A']);
  });

  it('a state the store withdrew before its paint was accepted never reaches a transaction, so the slot never holds it (PEWORK-302)', async () => {
    const p = await storedAThenB();
    const writeB = gate();
    world.writeGates.push(writeB);
    pendingFlag.value = true; // B is provisional: its navigation is still being painted
    await p.show('B');
    await advance(30_000);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1); // only A: no transaction for B was ever opened
    pendingFlag.value = false;
    await p.show('A'); // the paint was refused and the store rolled back
    writeB.release();
    await flush();
    await advance(30_000);
    expect(slotState()).toEqual(['A', 1]);
    expect(world.writes).toEqual(['A']);
  });
});

describe('PEWORK-302: a provisional state is never captured, encoded, queued or written', () => {
  /** The store moved to `tag` and a navigation to it is still being painted: provisional, not accepted. */
  async function provisional(p: Awaited<ReturnType<typeof mountDirty>>, tag: Tag) {
    pendingFlag.value = true;
    await p.show(tag);
  }
  /** The navigation ended with no store change at all (accepted paint finalized, or an attempt cancelled). */
  async function settle() {
    pendingFlag.value = false;
    await advance(0);
  }

  it('C accepted and stored, B provisional, the paint fails and C returns: B is never encoded and the slot keeps C', async () => {
    const p = await mountDirty('C');
    await advance(1000);
    expect(world.writes).toEqual(['C']);
    await provisional(p, 'B');
    const encodesBefore = savePsdMock.mock.calls.length;
    await advance(30_000);
    expect(savePsdMock.mock.calls.length).toBe(encodesBefore); // not even captured for encoding
    expect(world.writes).toEqual(['C']);
    pendingFlag.value = false;
    await p.show('C'); // the rollback
    await advance(30_000);
    expect(world.writes).toEqual(['C']);
    expect(slotState()).toEqual(['C', 3]);
  });

  it('checkpoint 1: a provisional B is not captured: the layers are not even read', async () => {
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(30_000);
    expect(layersMock).toHaveBeenCalledTimes(1); // only A's capture
    await settle();
    await advance(2_000);
    expect(layersMock).toHaveBeenCalledTimes(2); // B's, once it is accepted
  });

  it('A stored, B provisional through the whole debounce and interval, then withdrawn to A: the slot never held B', async () => {
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(30_000);
    expect(world.writes).toEqual(['A']);
    pendingFlag.value = false;
    await p.show('A');
    await advance(30_000);
    expect(world.writes).toEqual(['A']);
    expect(slotState()).toEqual(['A', 1]);
  });

  it('B provisional then accepted with NO store change: it is stored without another edit', async () => {
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(11_000);
    expect(world.writes).toEqual(['A']); // still provisional: nothing
    await settle(); // finalize flips a ref; no render, the dirty key is unchanged
    await advance(2_000);
    expect(slotState()).toEqual(['B', 2]);
    expect(world.writes).toEqual(['A', 'B']);
  });

  it('keeps asking while the navigation lasts, one timer at a time, and stops once it settles', async () => {
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(60_000);
    expect(world.writes).toEqual(['A']);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    await settle();
    await advance(2_000);
    expect(world.writes).toEqual(['A', 'B']);
    await advance(60_000);
    expect(world.writes).toEqual(['A', 'B']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a navigation that begins while B is being encoded: the encoded B is not queued, and B is stored after it settles', async () => {
    const encode = gate();
    const p = await storedAThenB();
    world.encodeGates.push(encode);
    await p.show('B');
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2); // B is being encoded (accepted at capture)
    pendingFlag.value = true; // a replay attempt for this document begins; the dirty key does not change
    encode.release();
    await flush();
    expect(world.writes).toEqual(['A']); // admission refused
    await settle();
    await advance(2_000);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('a navigation that begins while B waits behind a clear: the queued B is not written until it settles', async () => {
    const p = await storedAThenB();
    const clear = gate();
    world.clearGates.push(clear);
    await p.show('A', { hasUnsavedChanges: false }); // a Save: the slot is retired, the clear is still running
    await p.show('B', { hasUnsavedChanges: true }); // Undo to B: dirty again, encoded, its write queues behind the clear
    await advance(11_000);
    expect(savePsdMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    pendingFlag.value = true; // a navigation begins while B is queued; the dirty key does not change
    clear.release();
    await flush();
    await advance(2_000);
    expect(world.writes).toEqual(['A']); // admission refused at the last point before the transaction
    await settle();
    await advance(2_000);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('a pending navigation that belongs to another document revision does not hold this one back', async () => {
    const p = await storedAThenB();
    pendingFlag.value = true;
    pendingFlag.documentRevision = 7; // not the document the provider is showing
    await p.show('B');
    await advance(11_000);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('a write refused at the last point is not booked as a save: the accepted state after it is not held back by the 10 s interval', async () => {
    const p = await storedAThenB();
    const clear = gate();
    world.clearGates.push(clear);
    await p.show('A', { hasUnsavedChanges: false });
    await p.show('B', { hasUnsavedChanges: true });
    await advance(11_000); // B is encoded and queued behind the clear
    pendingFlag.value = true;
    clear.release();
    await flush(); // the queued B is refused: nothing was written
    expect(world.writes).toEqual(['A']);
    await p.show('C'); // the render arrives with a newer state, still provisional
    await settle();
    await advance(2_000);
    expect(slotState()).toEqual(['C', 3]); // within the debounce, not after a restarted 10 s interval
  });

  it('a navigation that never settles: autosave says so once after a minute and asks less often; the last accepted state stays stored', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(30_000);
    expect(warn).not.toHaveBeenCalled();
    const askedInFirstHalf = pendingFlag.asked;
    await advance(60_000); // past a minute on this revision (the first ask came after the 10 s interval)
    expect(warn).toHaveBeenCalledTimes(1);
    const askedBefore = pendingFlag.asked;
    await advance(60_000);
    expect(warn).toHaveBeenCalledTimes(1); // once, not on every ask
    // 500 ms asks would be 120 in this minute; the slow interval is 12.
    expect(pendingFlag.asked - askedBefore).toBeGreaterThan(5);
    expect(pendingFlag.asked - askedBefore).toBeLessThan(20);
    expect(askedInFirstHalf).toBeGreaterThan(40); // and before the advisory it did ask every 500 ms
    expect(vi.getTimerCount()).toBe(1);
    expect(world.writes).toEqual(['A']);
    expect(slotState()).toEqual(['A', 1]);
  });

  it('after the advisory, a navigation that settles is still picked up, within the slow interval and with no edit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(90_000);
    expect(world.writes).toEqual(['A']);
    await settle();
    await advance(6_000);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('after the advisory, a later genuinely accepted revision is stored while the old navigation is still pending', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await storedAThenB();
    await provisional(p, 'B'); // revision 1 stays pending for good
    await advance(90_000);
    await p.show('C', { documentRevision: 2 });
    await advance(2_000);
    expect(slotState()).toEqual(['C', 3]);
  });

  it('CONTRACT: a pending navigation holds back every state of its document revision, newer edits included (an edit does not change the revision)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await storedAThenB();
    await provisional(p, 'B'); // an attempt that never ends: the provider cannot tell it from a live navigation
    await p.show('C'); // a later edit on the same revision
    await advance(120_000);
    expect(world.writes).toEqual(['A']);
    expect(slotState()).toEqual(['A', 1]);
    await settle(); // only the end of the navigation (or a replaced document) releases it
    await advance(6_000);
    expect(slotState()).toEqual(['C', 3]);
  });

  it('the wait is counted per document revision: a new pending navigation starts a new minute, with no advisory yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(50_000);
    pendingFlag.documentRevision = 2;
    await p.show('C', { documentRevision: 2 });
    await advance(50_000); // 100 s since the first wait began, 50 s on this revision
    expect(warn).not.toHaveBeenCalled();
  });

  it('the wait ends with the navigation: a second navigation on the same revision starts a new minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = await storedAThenB();
    await provisional(p, 'B');
    await advance(50_000);
    await settle();
    await advance(12_000);
    expect(slotState()).toEqual(['B', 2]); // the first navigation ended and B was stored
    await provisional(p, 'C');
    await advance(50_000); // 112 s after the first wait began, 50 s into this one
    expect(warn).not.toHaveBeenCalled();
    expect(slotState()).toEqual(['B', 2]);
  });

  it('an unmounted provider stops asking: no timer is left running while a navigation stays pending', async () => {
    const encode = gate();
    const p = await storedAThenB();
    world.encodeGates.push(encode);
    await p.show('B');
    await advance(11_000); // B is being encoded
    pendingFlag.value = true;
    p.unmount();
    encode.release();
    await flush();
    await advance(30_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(world.writes).toEqual(['A']);
  });

  it('an accepted B whose transaction is open is not disturbed by a later provisional C: the slot ends with B, never C', async () => {
    const p = await storedAThenB();
    const writeB = gate();
    world.writeGates.push(writeB);
    await p.show('B');
    await advance(11_000);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2); // B is accepted and its transaction is open
    await provisional(p, 'C');
    writeB.release();
    await flush();
    await advance(30_000);
    expect(slotState()).toEqual(['B', 2]);
    expect(world.writes).toEqual(['A', 'B']);
    pendingFlag.value = false;
    await p.show('B'); // C failed and B returns
    await advance(30_000);
    expect(slotState()).toEqual(['B', 2]);
  });

  it('a provisional state on a document that is then replaced: the replacement is stored, the provisional state never is', async () => {
    const p = await storedAThenB();
    await provisional(p, 'B');
    pendingFlag.value = false;
    await p.show('X', { documentId: 'doc-2', documentRevision: 1 });
    await advance(30_000);
    expect(world.writes).not.toContain('B');
    expect(world.writes.at(-1)).toBe('X');
  });
});

describe('PEWORK-302: a write that was skipped is never acknowledged as saved (A, B, A before the outer continuation)', () => {
  /**
   * B is encoded and its write waits behind a held clear. The store then shows A (withdrawn, still dirty), the clear
   * finishes, and the queued write of B is decided at queue entry: it sees A, so it writes nothing. The store goes
   * back to B after `hops` microtasks. For some `hops` that lands before the queued operation starts (it then sees B
   * and writes), for some after the provider has finished with it; for those in between, B is back by the time the
   * outer continuation checks "is this still the snapshot's state?", although nothing was written. The sweep does not
   * depend on how many microtasks the queue takes: it covers the whole range.
   *
   * Observable consequence of a false acknowledgement: it restarts the 10 s minimum interval, so the accepted C
   * after it is held back for 10 s although nothing was written for 10 s.
   */
  const HOPS = Array.from({ length: 16 }, (_, hops) => hops);

  it.each(HOPS)(
    'B restored after %i microtasks: the slot ends with B, and a following C is not held back by a false save',
    async (hops) => {
      const p = await storedAThenB();
      const clear = gate();
      world.clearGates.push(clear);
      await p.show('A', { hasUnsavedChanges: false }); // Save: the slot is being retired, the clear is held
      await p.show('B', { hasUnsavedChanges: true });
      await advance(11_000); // B is encoded; its write is queued behind the held clear
      expect(savePsdMock).toHaveBeenCalledTimes(2);
      expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
      await p.show('A', { hasUnsavedChanges: true }); // withdrawn, still dirty: B is not the current state any more
      clear.release();
      let chain = Promise.resolve();
      for (let i = 0; i < hops; i += 1) chain = chain.then(() => undefined);
      await chain.then(() => p.showNow('B')); // B is the current state again, `hops` microtasks after the release
      await flush();
      const wroteB = world.writes.includes('B');
      // Nothing is acknowledged that was not written: C, accepted right now, waits only for its own debounce
      // when B was skipped. (When B was written the interval legitimately restarted, so C is not asserted.)
      if (!wroteB) {
        await p.show('C');
        await advance(1_100);
        expect(slotState()).toEqual(['C', 3]);
      }
      await advance(30_000);
      expect(slotState()[0]).toBe(wroteB ? 'B' : 'C');
      expect(world.writes.filter((tag) => tag === 'C').length).toBeLessThanOrEqual(1);
    }
  );

  it.each(HOPS)(
    'B restored after %i microtasks and no further edit: B is stored exactly once, never twice and never left out',
    async (hops) => {
      const p = await storedAThenB();
      const clear = gate();
      world.clearGates.push(clear);
      await p.show('A', { hasUnsavedChanges: false });
      await p.show('B', { hasUnsavedChanges: true });
      await advance(11_000);
      await p.show('A', { hasUnsavedChanges: true });
      clear.release();
      let chain = Promise.resolve();
      for (let i = 0; i < hops; i += 1) chain = chain.then(() => undefined);
      await chain.then(() => p.showNow('B'));
      await flush();
      await advance(60_000);
      expect(slotState()).toEqual(['B', 2]);
      expect(world.writes.filter((tag) => tag === 'B')).toHaveLength(1);
    }
  );
});

describe('checkpoint 4: the old document while a replacement is dirty', () => {
  // PEWORK-1067 rewrote this BASELINE: the old document's copy no longer stays in the slot until the replacement's
  // first write lands; it is retired right after its in-flight transaction commits.
  it('the old document’s write lands, is retired at once (never offered), and the replacement is stored right after', async () => {
    const p = await storedAThenB();
    const writeB = gate();
    const heal = gate();
    world.writeGates.push(writeB, heal);
    await p.show('B');
    await advance(11_000);
    await p.show('X', { documentId: 'doc-2' });
    writeB.release();
    await flush();
    expect(world.writes).toEqual(['A', 'B']); // the old document's write did commit...
    expect(world.slot).toBeNull(); // ...and was retired behind it: no window in which a reload offers it
    heal.release();
    await flush();
    expect(world.slot?.metadata.documentId).toBe('doc-2');
    expect(slotState()).toEqual(['X', 1]);
  });

  it('a clean replacement retires the record the old document is still writing: the end state is no record', async () => {
    const p = await storedAThenB();
    const writeB = gate();
    world.writeGates.push(writeB);
    await p.show('B');
    await advance(11_000);
    await p.show('X', { documentId: 'doc-2', hasUnsavedChanges: false });
    writeB.release();
    await flush();
    await advance(30_000);
    expect(world.slot).toBeNull();
  });
});

describe('a failed write', () => {
  it('BASELINE: a rejected write of an accepted B leaves A in the slot and is not retried until the next edit', async () => {
    const p = await storedAThenB();
    const writeB = gate();
    world.writeGates.push(writeB);
    await p.show('B');
    await advance(11_000);
    writeB.fail(new Error('quota'));
    await flush();
    await advance(120_000);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2); // no retry
    expect(slotState()).toEqual(['A', 1]);
    expect(p.api.pendingAutosave).toBe(false);
    // The next edit is saved normally: the failure did not wedge the provider.
    await p.show('C');
    await advance(11_000);
    expect(slotState()).toEqual(['C', 3]);
  });

  it.fails('DESIRED: a rejected write of an accepted B is retried without another edit', async () => {
    const p = await storedAThenB();
    const writeB = gate();
    world.writeGates.push(writeB);
    await p.show('B');
    await advance(11_000);
    writeB.fail(new Error('quota'));
    await flush();
    await advance(120_000);
    expect(slotState()).toEqual(['B', 2]);
  });
});

describe('a failed save of B, at each checkpoint, is not booked as a save', () => {
  /** Arms one failure for the next save and names the message the provider logs when it happens. */
  const FAILURES: [string, () => string][] = [
    [
      'checkpoint 1: the capture throws',
      () => {
        layersMock.mockImplementationOnce(() => {
          throw new Error('capture');
        });
        return 'AutoSave: Failed to prepare document layers';
      },
    ],
    [
      'checkpoint 2: the encode rejects',
      () => {
        savePsdMock.mockRejectedValueOnce(new Error('encode'));
        return 'AutoSave: Failed to serialize or store document';
      },
    ],
    [
      'checkpoint 4: the transaction aborts',
      () => {
        saveAutosaveMock.mockRejectedValueOnce(new Error('abort'));
        return 'AutoSave: Failed to serialize or store document';
      },
    ],
  ];

  async function failedB(arm: () => string) {
    const p = await storedAThenB();
    const message = arm();
    await p.show('B');
    await advance(11_000);
    // The injected failure really happened, once, and A is still what is stored.
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(message, expect.any(Error));
    expect(world.writes).toEqual(['A']);
    expect(slotState()).toEqual(['A', 1]);
    return p;
  }

  it.each(FAILURES)('%s: the next state waits only for its debounce, not for the 10 s interval', async (_name, arm) => {
    const p = await failedB(arm);
    await p.show('C');
    await advance(1_100);
    expect(slotState()).toEqual(['C', 3]);
  });

  it.each(FAILURES)('%s: B is not marked saved, so returning to it writes it', async (_name, arm) => {
    const p = await failedB(arm);
    await p.show('A');
    await advance(11_000); // nothing is left armed for the stored A
    await p.show('B');
    await advance(11_000);
    expect(slotState()).toEqual(['B', 2]);
    expect(world.writes).toEqual(['A', 'B']);
  });
});

describe('an unresolved recovery offer', () => {
  it('is kept, unwritten and unchanged, across a provisional B and its rollback; Dismiss then stores A, never B', async () => {
    world.slot = { metadata: { ...baseMetadata }, buffer: bufferOf('OLD') };
    const offered = world.slot;
    const p = await mountDirty('A'); // the copy is found while this document already has unsaved work: the hold stays
    expect(p.api.autosaveMetadata).toEqual(baseMetadata);
    await p.show('B');
    await advance(12_000);
    await p.show('A');
    await advance(30_000);
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(world.slot).toBe(offered);
    expect(p.api.autosaveMetadata).toEqual(baseMetadata);
    await act(async () => {
      await p.api.dismissAutosave();
    });
    await advance(1000);
    await flush();
    expect(world.writes).toEqual(['A']);
    expect(slotState()).toEqual(['A', 1]);
  });
});
