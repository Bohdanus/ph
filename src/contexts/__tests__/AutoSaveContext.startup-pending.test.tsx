import { act, cleanup, render } from '@testing-library/react';
import { StrictMode, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider, RECOVERY_UNRESOLVED_NOTICE, useAutoSave } from '../AutoSaveContext.tsx';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import type { LayersRecord } from '../layer-types.ts';

// PEWORK-1569: the startup read of the recovery slot may never settle (an open queued behind a blocked delete fires
// no event). The visible check then ends after 10 s, the recovery hold stays, and the same read's late answer is
// handled as usual. The cases below drive the real provider with a storage double whose reads are settled by hand,
// and a seeded sweep checks a small state machine of the same contract:
//   visible check: true until the first answer of the live read or 10 s, whichever comes first;
//   hold: on from mount, off after an empty answer, after a copy answer that finds no unsaved work, after Dismiss
//         of the offered copy, and after a Recover that opened it; while on, nothing is written or deleted;
//   retry: a failed read is read again after 500 ms, doubling, capped at 30 s, never earlier and never more often.
// The sweep runs 150 sequences of 40 events by default; AUTOSAVE_STARTUP_SWEEP_SEEDS raises the count.

interface PendingRead {
  settled: boolean;
  at: number;
  mount: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const double = vi.hoisted(() => ({
  store: {
    hasImage: false,
    hasUnsavedChanges: false,
    fileName: 'none.psd',
    totalSize: { width: 800, height: 600 },
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    documentResolution: 300,
    documentId: 'doc-0',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 0,
    toolName: 'reposition',
    color: '#000000',
    backgroundColor: '#ffffff',
    layers: {} as Record<string, unknown>,
  },
  slot: null as null | { metadata: Record<string, unknown>; buffer: ArrayBuffer },
  reads: [] as PendingRead[],
  mount: 0,
  userRead: false,
  userClear: false,
  loads: 0,
  writes: [] as Array<{ key: string; at: number }>,
  clears: [] as Array<{ at: number; user: boolean }>,
  documents: 0,
  recovered: [] as string[],
  askReplacement: vi.fn(),
}));

function encode(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function decode(buffer: ArrayBuffer | undefined): string {
  return buffer ? new TextDecoder().decode(buffer) : '';
}

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [{ ...double.store, getCurrentState: () => double.store, isWorkspaceShell: () => false }, vi.fn()],
}));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: () => ({}),
    getLayersForAutosave: () => ({
      [`k:${double.store.documentId}:${double.store.historyIndex}:${double.store.branchRevision}`]: {},
    }),
  }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({
    confirmDiscard: async () => true,
    isDocumentDirty: () => false,
    requestReplacement: (reason: string) => double.askReplacement(reason),
  }),
}));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'reposition' }, getToolArgsForCommit: () => undefined }),
}));
vi.mock('../../hooks/useApp.ts', () => ({
  useApp: () => ({
    setImageFromUpload: async (
      data: { fileName: string },
      options?: { hasUnsavedChanges?: boolean; onPublished?: (value: { documentId: string }) => void }
    ) => {
      double.documents += 1;
      double.recovered.push(data.fileName);
      Object.assign(double.store, {
        documentId: `recovered-${double.documents}`,
        hasImage: true,
        hasUnsavedChanges: options?.hasUnsavedChanges ?? false,
        historyIndex: 0,
        branchRevision: 0,
        fileName: data.fileName,
      });
      options?.onPublished?.({ documentId: double.store.documentId });
      return true;
    },
  }),
  documentImportRevision: () => 0,
}));
vi.mock('../psd-utils.ts', () => ({
  savePsd: async (layers: LayersRecord) => encode(Object.keys(layers)[0] ?? 'none'),
  loadPsd: async () => ({ size: { width: 800, height: 600 }, layers: {}, warnings: [] }),
}));
vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  // A read the provider's own startup check makes waits for the test; a read the user's Dismiss or Recover makes
  // answers at once from the slot.
  loadAutosave: vi.fn(() => {
    double.loads += 1;
    if (double.userRead) {
      return Promise.resolve(
        double.slot ? { metadata: double.slot.metadata, buffer: double.slot.buffer.slice(0) } : null
      );
    }
    return new Promise((resolve, reject) => {
      double.reads.push({ settled: false, at: Date.now(), mount: double.mount, resolve, reject });
    });
  }),
  saveAutosave: vi.fn(async (record: { metadata: Record<string, unknown>; buffer: ArrayBuffer }) => {
    double.writes.push({ key: decode(record.buffer), at: Date.now() });
    double.slot = { metadata: record.metadata, buffer: record.buffer.slice(0) };
  }),
  clearAutosave: vi.fn(async () => {
    double.clears.push({ at: Date.now(), user: double.userClear });
    double.slot = null;
  }),
  clearAutosaveIfCurrent: vi.fn(async (accepts: (record: { metadata: unknown; buffer: ArrayBuffer }) => boolean) => {
    const current = double.slot;
    if (!current) return { status: 'missing' };
    if (!accepts({ metadata: current.metadata, buffer: current.buffer.slice(0) })) {
      return { status: 'other-copy', current: current.metadata };
    }
    double.clears.push({ at: Date.now(), user: double.userClear });
    double.slot = null;
    return { status: 'deleted', deleted: current.metadata };
  }),
}));
vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({
  default: ({ metadata }: { metadata: AutosaveMetadata }) =>
    createElement('div', { 'data-testid': 'mock-banner', 'data-file': metadata.fileName }),
}));

const T0 = Date.UTC(2026, 11, 26, 10, 0, 0);
const WAIT_MS = 10_000;

function copyMetadata(name: string): Record<string, unknown> {
  return {
    fileName: name,
    documentId: `crashed-${name}`,
    documentRevision: 3,
    branchRevision: 0,
    historyIndex: 2,
    toolName: 'draw',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { width: 800, height: 600 },
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    savedAt: 1000,
  };
}

function storedCopy(name: string, bytes: string) {
  return { metadata: copyMetadata(name), buffer: encode(bytes) };
}

type Api = ReturnType<typeof useAutoSave>;
const api = {} as Api;
let view: ReturnType<typeof render> | null = null;
let strictMode = false;

const Probe = ({ onReady }: { onReady: (value: Api) => void }) => {
  onReady(useAutoSave());
  return null;
};
const publish = (value: Api) => {
  Object.assign(api, value);
};
const tree = () => {
  const provider = createElement(AutoSaveProvider, null, createElement(Probe, { onReady: publish }));
  return strictMode ? createElement(StrictMode, null, provider) : provider;
};

async function mount(strict = false) {
  strictMode = strict;
  double.mount += 1;
  await act(async () => {
    view = render(tree());
  });
}

async function unmount() {
  await act(async () => {
    view?.unmount();
  });
  view = null;
}

async function rerender() {
  await act(async () => {
    view?.rerender(tree());
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The newest read the provider made that nobody has answered yet. */
function liveRead(): PendingRead {
  const read = [...double.reads].reverse().find((candidate) => !candidate.settled);
  if (!read) throw new Error('no pending startup read');
  return read;
}

async function answer(read: PendingRead, how: 'slot' | 'empty' | 'fail') {
  await act(async () => {
    read.settled = true;
    if (how === 'fail') read.reject(new Error('storage failed'));
    else if (how === 'empty') read.resolve(null);
    else read.resolve(double.slot ? { metadata: double.slot.metadata, buffer: double.slot.buffer.slice(0) } : null);
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  });
}

async function asUser<T>(action: () => Promise<T>): Promise<T> {
  double.userRead = true;
  double.userClear = true;
  try {
    return await action();
  } finally {
    double.userRead = false;
    double.userClear = false;
  }
}

async function openPhoto(dirty: boolean) {
  double.documents += 1;
  Object.assign(double.store, {
    hasImage: true,
    hasUnsavedChanges: dirty,
    documentId: `open-${double.documents}`,
    historyIndex: 0,
    branchRevision: 0,
    fileName: `open-${double.documents}.psd`,
  });
  await rerender();
}

async function editPhoto() {
  if (!double.store.hasImage) await openPhoto(true);
  double.store.hasUnsavedChanges = true;
  double.store.historyIndex += 1;
  if (double.store.historyIndex % 3 === 0) double.store.branchRevision += 1;
  await rerender();
}

async function savePhoto() {
  double.store.hasUnsavedChanges = false;
  await rerender();
}

async function closePhoto() {
  double.store.hasImage = false;
  double.store.hasUnsavedChanges = false;
  await rerender();
}

async function newDocument() {
  double.documents += 1;
  Object.assign(double.store, {
    hasImage: true,
    hasUnsavedChanges: true,
    documentId: `new-${double.documents}`,
    historyIndex: 0,
    branchRevision: 0,
    fileName: `new-${double.documents}.psd`,
  });
  await rerender();
}

const currentKey = () => `k:${double.store.documentId}:${double.store.historyIndex}:${double.store.branchRevision}`;

function resetDouble(withCopy: boolean) {
  Object.assign(double.store, {
    hasImage: false,
    hasUnsavedChanges: false,
    fileName: 'none.psd',
    documentId: 'doc-0',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 0,
  });
  double.slot = withCopy ? storedCopy('a.psd', 'copy-A') : null;
  double.reads.length = 0;
  double.writes.length = 0;
  double.clears.length = 0;
  double.recovered.length = 0;
  double.mount = 0;
  double.loads = 0;
  double.documents = 0;
  double.userRead = false;
  double.userClear = false;
  double.askReplacement.mockReset();
  double.askReplacement.mockImplementation(async () => ({ isCurrent: () => true, renew: async () => true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetDouble(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AutoSaveProvider: a startup read that does not settle (PEWORK-1569)', () => {
  it('ends the visible check at exactly 10 s, asks storage once and arms nothing else', async () => {
    await mount();
    expect(api.isCheckingAutosave).toBe(true);
    // The visible wait and the notice that says saving is paused (PEWORK-1604).
    expect(vi.getTimerCount()).toBe(2);

    await advance(WAIT_MS - 1);
    expect(api.isCheckingAutosave).toBe(true);
    await advance(1);
    expect(api.isCheckingAutosave).toBe(false);

    // The read is still pending: no second read, no retry timer, no wait timer left over.
    expect(double.loads).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    await advance(10 * 60_000);
    expect(double.loads).toBe(1);
    expect(double.writes).toEqual([]);
    expect(api.isCheckingAutosave).toBe(false);
  });

  it('leaves no wait timer behind when the read answers first', async () => {
    await mount();
    await advance(1_000);
    await answer(liveRead(), 'empty');
    expect(api.isCheckingAutosave).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await unmount();

    await mount();
    await advance(1_000);
    await answer(liveRead(), 'slot');
    expect(api.autosaveMetadata?.fileName).toBe('a.psd');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves only the retry timer after a failure, and no wait timer while the retry read is pending', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    await advance(1_000);
    await answer(liveRead(), 'fail');
    expect(api.isCheckingAutosave).toBe(false);
    // The retry and the notice (PEWORK-1604).
    expect(vi.getTimerCount()).toBe(2);

    await advance(500);
    expect(double.loads).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    // The retry is a read like any other: if it never settles the editor is already up, and nothing is armed.
    await advance(60_000);
    expect(double.loads).toBe(2);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it.each([5_000, 12_000])(
    'an unmount at %i ms clears the timers, and a late answer to the abandoned read does nothing',
    async (unmountAt) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await mount();
      await advance(unmountAt);
      const abandoned = liveRead();
      await unmount();
      expect(vi.getTimerCount()).toBe(0);

      await answer(abandoned, 'fail');
      await advance(5 * 60_000);
      expect(error).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(double.loads).toBe(1);
      expect(double.writes).toEqual([]);
      expect(double.clears).toEqual([]);
    }
  );

  it('a remount asks again with a fresh 10 s, and the abandoned read cannot answer for it', async () => {
    await mount();
    await advance(12_000);
    const abandoned = liveRead();
    await unmount();

    await mount();
    expect(api.isCheckingAutosave).toBe(true);
    expect(double.loads).toBe(2);
    await answer(abandoned, 'slot');
    expect(api.autosaveMetadata).toBeNull();
    expect(api.isCheckingAutosave).toBe(true);

    await advance(WAIT_MS - 1);
    expect(api.isCheckingAutosave).toBe(true);
    await advance(1);
    expect(api.isCheckingAutosave).toBe(false);
    await answer(liveRead(), 'slot');
    expect(api.autosaveMetadata?.fileName).toBe('a.psd');
  });

  it('in StrictMode only the live read decides: an abandoned first read neither lifts the hold nor retries', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount(true);
    expect(double.reads).toHaveLength(2);
    const [abandoned, live] = double.reads as [PendingRead, PendingRead];
    await advance(WAIT_MS);
    await openPhoto(true);
    await editPhoto();

    await answer(abandoned, 'empty');
    await advance(60_000);
    expect(double.writes).toEqual([]);

    await answer(live, 'empty');
    await advance(1_000);
    expect(double.writes.map((write) => write.key)).toEqual([currentKey()]);
    await unmount();

    resetDouble(true);
    await mount(true);
    const [orphan] = double.reads as [PendingRead, PendingRead];
    await answer(orphan, 'fail');
    await advance(5 * 60_000);
    expect(double.loads).toBe(2);
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps autosave off through edits, Save and a new document past 10 s, then saves only the latest state', async () => {
    await mount();
    await advance(WAIT_MS);

    await openPhoto(true);
    await editPhoto();
    await advance(60_000);
    await savePhoto();
    await advance(60_000);
    await newDocument();
    await editPhoto();
    await editPhoto();
    await advance(5 * 60_000);
    expect(double.writes).toEqual([]);
    expect(double.clears).toEqual([]);
    expect(decode(double.slot?.buffer)).toBe('copy-A');

    await answer(liveRead(), 'empty');
    await advance(999);
    expect(double.writes).toEqual([]);
    await advance(1);
    expect(double.writes.map((write) => write.key)).toEqual([currentKey()]);
    expect(double.clears).toEqual([]);
  });

  it('a late failure is read again after 500 ms, doubling to a 30 s cap, and is logged once', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    await advance(WAIT_MS);

    const delays = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000];
    for (const [index, delay] of delays.entries()) {
      await answer(liveRead(), 'fail');
      await advance(delay - 1);
      expect(double.loads, `retry ${index + 1} came early`).toBe(index + 1);
      await advance(1);
      expect(double.loads, `retry ${index + 1} did not come`).toBe(index + 2);
    }
    expect(error).toHaveBeenCalledTimes(1);

    await answer(liveRead(), 'slot');
    await advance(5 * 60_000);
    expect(api.autosaveMetadata?.fileName).toBe('a.psd');
    expect(double.loads).toBe(delays.length + 1);
  });

  describe('the late answer is a copy', () => {
    it('offers it, keeps the hold while work is unsaved, and saves that work only after Dismiss', async () => {
      await mount();
      await advance(WAIT_MS);
      await openPhoto(true);
      await editPhoto();

      await answer(liveRead(), 'slot');
      expect(api.autosaveMetadata?.fileName).toBe('a.psd');
      await advance(5 * 60_000);
      expect(double.writes).toEqual([]);
      expect(double.clears).toEqual([]);
      expect(decode(double.slot?.buffer)).toBe('copy-A');

      // Save and a further edit during the hold still neither write nor delete.
      await savePhoto();
      await editPhoto();
      await advance(5 * 60_000);
      expect(double.writes).toEqual([]);
      expect(double.clears).toEqual([]);

      await asUser(() =>
        act(async () => {
          await api.dismissAutosave();
        })
      );
      expect(api.autosaveMetadata).toBeNull();
      expect(double.clears).toEqual([{ at: Date.now(), user: true }]);
      await advance(1_000);
      expect(double.writes.map((write) => write.key)).toEqual([currentKey()]);
    });

    it('Recover asks before it replaces unsaved work, then opens the stored copy and leaves its bytes', async () => {
      await mount();
      await advance(WAIT_MS);
      await openPhoto(true);
      await editPhoto();
      await answer(liveRead(), 'slot');

      await asUser(() =>
        act(async () => {
          await api.recoverFromAutosave();
        })
      );
      expect(double.askReplacement).toHaveBeenCalledTimes(1);
      expect(double.recovered).toEqual(['a.psd']);
      expect(double.clears).toEqual([]);
      expect(decode(double.slot?.buffer)).toBe('copy-A');
    });

    it('releases the hold when it finds no unsaved work, and the next edit takes the offer down and replaces it', async () => {
      await mount();
      await advance(WAIT_MS);
      await openPhoto(false);
      await answer(liveRead(), 'slot');
      expect(api.autosaveMetadata?.fileName).toBe('a.psd');
      await advance(5 * 60_000);
      expect(double.writes).toEqual([]);

      await editPhoto();
      expect(api.autosaveMetadata).toBeNull();
      await advance(1_000);
      expect(double.writes.map((write) => write.key)).toEqual([currentKey()]);
      expect(decode(double.slot?.buffer)).toBe(currentKey());
    });
  });
});

// ----------------------------------------------------------------------------------------------------------------
// Seeded sweep of the same contract
// ----------------------------------------------------------------------------------------------------------------

type SweepEvent =
  | { kind: 'tick'; ms: number }
  | { kind: 'settle'; how: 'slot' | 'empty' | 'fail'; target: 'live' | 'abandoned' }
  | { kind: 'open'; dirty: boolean }
  | { kind: 'edit' }
  | { kind: 'save' }
  | { kind: 'close' }
  | { kind: 'new' }
  | { kind: 'dismiss' }
  | { kind: 'recover' }
  | { kind: 'wipe' }
  | { kind: 'external' }
  | { kind: 'reload' }
  | { kind: 'unmount' };

const TICKS = [1, 250, 999, 1000, 1001, 2000, 5000, 9999, 10_000, 10_001, 15_000, 30_000, 60_000];
const SWEEP_SEEDS = Math.max(1, Number(process.env.AUTOSAVE_STARTUP_SWEEP_SEEDS ?? 150));
const SWEEP_EVENTS = 40;

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Sequences come in three flavours: free, the first read answers before 10 s, the first read answers after it. */
function generate(seed: number): { strict: boolean; copy: boolean; events: SweepEvent[] } {
  const flavour = (['free', 'early', 'late'] as const)[seed % 3]!;
  const random = mulberry32(seed * 7919 + 13);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const strict = random() < 0.35;
  const copy = random() < 0.8;
  const answerAt = flavour === 'free' ? -1 : Math.floor(random() * 8);
  const answers = ['slot', 'slot', 'fail', 'empty'] as const;
  const events: SweepEvent[] = [];
  let elapsed = 0;
  let answered = false;
  for (let index = 0; index < SWEEP_EVENTS; index += 1) {
    if (index === answerAt) {
      if (flavour === 'late') {
        const ms = Math.max(WAIT_MS - elapsed, 1) + pick([0, 0, 1, 500, 5000]);
        events.push({ kind: 'tick', ms });
        elapsed += ms;
      }
      events.push({ kind: 'settle', how: pick(answers), target: 'live' });
      answered = true;
      continue;
    }
    const roll = random();
    const restricted = flavour !== 'free' && !answered;
    let event: SweepEvent;
    if (roll < 0.3) {
      let ms = pick(TICKS);
      if (restricted) {
        ms = Math.max(1, Math.min(ms, 9500 - elapsed));
        elapsed += ms;
      }
      event = { kind: 'tick', ms };
    } else if (roll < 0.46) {
      event = { kind: 'settle', how: pick(answers), target: random() < 0.88 ? 'live' : 'abandoned' };
      if (restricted) event = { kind: 'edit' };
    } else if (roll < 0.54) event = { kind: 'open', dirty: random() < 0.6 };
    else if (roll < 0.7) event = { kind: 'edit' };
    else if (roll < 0.75) event = { kind: 'save' };
    else if (roll < 0.77) event = { kind: 'close' };
    else if (roll < 0.8) event = { kind: 'new' };
    else if (roll < 0.85) event = { kind: 'dismiss' };
    else if (roll < 0.89) event = { kind: 'recover' };
    else if (roll < 0.92) event = { kind: 'wipe' };
    else if (roll < 0.95) event = { kind: 'external' };
    else if (roll < 0.98) event = { kind: 'reload' };
    else event = { kind: 'unmount' };
    const needsFree = event.kind === 'reload' || event.kind === 'unmount';
    const needsOffer = event.kind === 'dismiss' || event.kind === 'recover';
    if (flavour !== 'free' && (needsFree || (!answered && needsOffer))) event = { kind: 'edit' };
    events.push(event);
  }
  return { strict, copy, events };
}

async function runSequence(seed: number): Promise<string[]> {
  const { strict, copy, events } = generate(seed);
  const broken: string[] = [];
  const note = (index: number, text: string) => broken.push(`event ${index}: ${text}`);
  cleanup();
  vi.clearAllTimers();
  vi.setSystemTime(T0);
  resetDouble(copy);
  const errors: string[] = [];
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(String(args[0]));
  });

  // The oracle.
  const oracle = {
    alive: false,
    hold: true,
    answered: false,
    mountedAt: 0,
    rejects: 0,
    retryAt: null as number | null,
    retriesSeen: 0,
    liveRead: null as PendingRead | null,
    reloads: 0,
  };
  const start = async () => {
    await mount(strict);
    oracle.alive = true;
    oracle.hold = true;
    oracle.answered = false;
    oracle.mountedAt = Date.now();
    oracle.rejects = 0;
    oracle.retryAt = null;
    oracle.retriesSeen = 0;
    const mine = double.reads.filter((read) => read.mount === double.mount);
    oracle.liveRead = mine[mine.length - 1] ?? null;
  };
  await start();

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const holdBefore = oracle.hold;
    const wasAlive = oracle.alive;
    const writesBefore = double.writes.length;
    const clearsBefore = double.clears.length;
    switch (event.kind) {
      case 'tick':
        await advance(event.ms);
        break;
      case 'settle': {
        const open = double.reads.filter((read) => !read.settled);
        const live = open.find((read) => read === oracle.liveRead && read.mount === double.mount);
        const target = event.target === 'live' ? live : open.find((read) => read !== live);
        if (!target) break;
        const decides = target === live && oracle.alive;
        await answer(target, event.how);
        if (!decides) break;
        oracle.answered = true;
        if (event.how === 'fail') {
          oracle.retryAt = Date.now() + Math.min(500 * 2 ** oracle.rejects, 30_000);
          oracle.rejects += 1;
        } else if (event.how === 'empty' || !double.slot) {
          oracle.hold = false;
        } else {
          if (!double.store.hasUnsavedChanges) oracle.hold = false;
          if (api.autosaveMetadata?.fileName !== (double.slot.metadata.fileName as string)) {
            note(index, `the copy ${String(double.slot.metadata.fileName)} is not on offer`);
          }
        }
        break;
      }
      case 'open':
        if (oracle.alive) await openPhoto(event.dirty);
        break;
      case 'new':
        if (oracle.alive) await newDocument();
        break;
      case 'edit':
        if (oracle.alive) await editPhoto();
        break;
      case 'save':
        if (oracle.alive && double.store.hasImage) await savePhoto();
        break;
      case 'close':
        if (oracle.alive) await closePhoto();
        break;
      case 'dismiss': {
        if (!oracle.alive || !api.autosaveMetadata) break;
        const shown = api.autosaveMetadata.fileName;
        const inSlot = double.slot ? (double.slot.metadata.fileName as string) : null;
        await asUser(() =>
          act(async () => {
            await api.dismissAutosave();
          })
        );
        if (inSlot === shown || inSlot === null) oracle.hold = false;
        break;
      }
      case 'recover': {
        if (!oracle.alive || !api.autosaveMetadata) break;
        await asUser(() =>
          act(async () => {
            await api.recoverFromAutosave();
            for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
          })
        );
        await rerender();
        await act(async () => {
          for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
        });
        // Either way the hold ends: the copy is opened, or the completed read found none to protect (PEWORK-2050).
        oracle.hold = false;
        break;
      }
      case 'wipe':
        double.slot = null;
        break;
      case 'external':
        double.slot = storedCopy('b.psd', 'copy-B');
        break;
      case 'reload':
        await unmount();
        oracle.alive = false;
        await start();
        oracle.reloads += 1;
        break;
      case 'unmount':
        await unmount();
        oracle.alive = false;
        await Promise.resolve();
        if (vi.getTimerCount() !== 0) note(index, `${vi.getTimerCount()} timers left after unmount`);
        break;
    }

    // Nothing is written or deleted by the provider while the hold was on when the event began.
    const userClears = event.kind === 'dismiss' || event.kind === 'recover';
    if (double.writes.length > writesBefore && holdBefore) note(index, 'a write while the recovery hold was on');
    if (double.clears.length > clearsBefore && holdBefore && !userClears) {
      note(index, 'a delete while the recovery hold was on');
    }
    if (!wasAlive && (double.writes.length > writesBefore || double.clears.length > clearsBefore)) {
      note(index, 'storage touched while unmounted');
    }

    if (oracle.alive) {
      const waited = Date.now() - oracle.mountedAt;
      const expected = !oracle.answered && waited < WAIT_MS;
      if (api.isCheckingAutosave !== expected) {
        note(index, `visible check is ${api.isCheckingAutosave} after ${waited} ms, expected ${expected}`);
      }
      // A retry exists exactly when its time has come, and not before.
      const mine = double.reads.filter((read) => read.mount === double.mount);
      const expectedReads = (strict ? 2 : 1) + oracle.retriesSeen;
      if (oracle.retryAt !== null && Date.now() >= oracle.retryAt) {
        const retry = mine[expectedReads];
        if (!retry || retry.at !== oracle.retryAt) {
          note(index, `retry due at ${oracle.retryAt - oracle.mountedAt} not made at that time`);
        } else {
          oracle.liveRead = retry;
          oracle.retryAt = null;
          oracle.retriesSeen += 1;
        }
      } else if (mine.length !== expectedReads) {
        note(index, `${mine.length} startup reads, expected ${expectedReads}`);
      }
    }
  }

  if (oracle.alive) {
    await advance(120_000);
    const key = currentKey();
    const last = double.writes[double.writes.length - 1];
    if (!oracle.hold && double.store.hasImage && double.store.hasUnsavedChanges && last?.key !== key) {
      note(events.length, `hold is off and ${key} is unsaved, the last write was ${last?.key ?? 'none'}`);
    }
    if (errors.filter((message) => message.includes('Failed to check')).length > oracle.reloads + 1) {
      note(events.length, 'the startup failure was logged more than once per mount');
    }
    await unmount();
  }
  // Answers that arrive after the provider is gone change nothing.
  const writes = double.writes.length;
  const clears = double.clears.length;
  const loads = double.loads;
  await act(async () => {
    for (const read of double.reads.filter((candidate) => !candidate.settled)) {
      read.settled = true;
      read.resolve(double.slot ? { metadata: double.slot.metadata, buffer: double.slot.buffer.slice(0) } : null);
    }
    await vi.advanceTimersByTimeAsync(200_000);
  });
  if (double.writes.length !== writes || double.clears.length !== clears || double.loads !== loads) {
    note(events.length, 'storage activity after the provider was gone');
  }
  if (vi.getTimerCount() !== 0) note(events.length, `${vi.getTimerCount()} timers at the end`);
  errorSpy.mockRestore();
  return broken;
}

describe('AutoSaveProvider: telling the user that saving is paused (PEWORK-1604)', () => {
  const notices = () => view?.queryAllByText(RECOVERY_UNRESOLVED_NOTICE) ?? [];

  it.each(['empty', 'slot'] as const)('says so from 10 s until the late read answers with %s', async (how) => {
    await mount();
    await advance(WAIT_MS - 1);
    expect(notices()).toHaveLength(0);
    await advance(1);
    expect(notices()).toHaveLength(1);
    await advance(10 * 60_000);
    expect(notices()).toHaveLength(1);
    expect(double.writes).toEqual([]);
    expect(double.clears).toEqual([]);

    await answer(liveRead(), how);
    expect(notices()).toHaveLength(0);
    expect(double.loads).toBe(1);
  });

  it('stays quiet when storage answers, or fails once and answers the retry', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    await answer(liveRead(), 'fail');
    await advance(500);
    await answer(liveRead(), 'empty');
    await advance(5 * 60_000);

    expect(notices()).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('says it once while reads keep failing, and stops when one succeeds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount();
    for (let delay = 500; delay <= 16_000; delay *= 2) {
      await answer(liveRead(), 'fail');
      await advance(delay);
    }
    expect(notices()).toHaveLength(1);

    await answer(liveRead(), 'empty');
    expect(notices()).toHaveLength(0);
  });

  it('does not carry the notice into a new provider', async () => {
    await mount();
    await advance(WAIT_MS);
    const abandoned = liveRead();
    await unmount();

    await mount();
    await answer(abandoned, 'empty');
    await advance(WAIT_MS - 1);
    expect(notices()).toHaveLength(0);
  });
});

describe('AutoSaveProvider: startup read state machine, seeded sweep (PEWORK-1569)', () => {
  it(`keeps the contract over ${SWEEP_SEEDS} sequences of ${SWEEP_EVENTS} events`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SWEEP_SEEDS; seed += 1) {
      const broken = await runSequence(seed);
      if (broken.length > 0) failures.push(`seed ${seed}: ${broken[0]}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
