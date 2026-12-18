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
 * NOT COVERED (each needs something this harness lacks): a real IndexedDB transaction and reload (browser test);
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
  storeState,
  savePsdMock,
  loadPsdMock,
  saveAutosaveMock,
  loadAutosaveMock,
  clearAutosaveMock,
  clearAutosaveIfCurrentMock,
  layersMock,
} = vi.hoisted(() => ({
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
  const { rerender } = render(element());
  await flush();
  expect(api.isCheckingAutosave).toBe(false);
  return {
    api,
    /** The store now shows `tag` (an accepted state, a provisional one, or a rollback; the provider cannot tell). */
    show: async (next: Tag, patch: Partial<typeof storeState> = {}) => {
      world.shown = next;
      Object.assign(storeState, { historyIndex: INDEX[next], ...patch });
      await act(async () => {
        rerender(element());
      });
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

  it('BASELINE: the slot takes B (never accepted) when its transaction commits, and the next save replaces it with A', async () => {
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

  it.fails('DESIRED: the slot never holds a state the store withdrew', async () => {
    const { writeB } = await withdrawnAfterTransactionStart();
    writeB.release();
    await flush();
    expect(slotState()).toEqual(['A', 1]);
  });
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
