/**
 * PEWORK-1955 (one part): can a save that is waiting for the database open store a record the provider has since withdrawn?
 *
 * `saveAutosave` awaits the open and only then creates its transaction; the provider's last check is made before the call.
 * Through the provider that wait is never a pending open: nothing is saved until a start-up read of the slot has succeeded
 * (the recovery hold), a read needs the open, and the module keeps that connection. Only after the browser closes it does
 * a save wait on an open again: the slot lock is held over that wait, and a state it overtakes is saved next. The real
 * provider, slot ownership and storage modules run
 * here over an `indexedDB` double whose open and commits can be held. The last group calls the storage module directly:
 * what it shows there is NOT something the provider can make happen.
 */
import { act, cleanup, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTOSAVE_SLOT_LOCK_NAME } from '../autosave-slot-ownership.ts';
import type { AutosaveRecord } from '../autosave-storage.ts';
import { StrictWebLocks, installWebLocks } from './fake-web-locks.ts';

const double = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  provisional: false,
  encodes: 0,
  /** What has run since the provider last asked "is this state provisional?". */
  sinceCheck: null as null | { microtask: boolean; task: boolean },
}));

vi.mock('../autosave-slot-ownership.ts', async (importOriginal) => await importOriginal());
vi.mock('../StoreContext.tsx', () => ({ useStore: () => [{ ...double.store }, vi.fn()] }));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    getLayersForAutosave: () => ({ [`${double.store.documentId}:${double.store.historyIndex}`]: {} }),
  }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({ useUnsavedChanges: () => ({ requestReplacement: vi.fn() }) }));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'reposition' }, getToolArgsForCommit: () => undefined }),
}));
vi.mock('../../hooks/useApp.ts', () => ({
  useApp: () => ({ setImageFromUpload: vi.fn() }),
  documentImportRevision: () => 0,
}));
vi.mock('../psd-utils.ts', () => ({
  savePsd: async (layers: Record<string, unknown>) => {
    double.encodes += 1;
    return new TextEncoder().encode(Object.keys(layers)[0]).buffer;
  },
  loadPsd: vi.fn(),
}));
vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({ default: () => null }));

type Handler = (() => void) | null;
type Stored = AutosaveRecord & { key: string };

const tagOf = (record: AutosaveRecord | undefined) => (record ? new TextDecoder().decode(record.buffer) : null);
/** Only the fields these tests can observe. */
const record = (tag: string): AutosaveRecord => ({
  metadata: { documentId: tag, savedAt: 1 } as AutosaveRecord['metadata'],
  buffer: new TextEncoder().encode(tag).buffer as ArrayBuffer,
});

/** One slot behind an open request that is answered only by `release()`. Commits run in a microtask unless held. */
function makeIndexedDb() {
  const request = { result: undefined as unknown, error: null, onsuccess: null as Handler, onerror: null as Handler };
  const idb = {
    opens: 0,
    modes: [] as string[],
    /** `sinceCheck` as each readwrite transaction was created. */
    writes: [] as Array<typeof double.sinceCheck>,
    puts: [] as Array<string | null>,
    stored: undefined as Stored | undefined,
    closed: false,
    holdCommits: false,
    commits: [] as Array<() => void>,
    request,
    release: () => {
      request.result = idb.connection;
      request.onsuccess?.();
    },
    factory: {
      open: () => {
        idb.opens += 1;
        return request;
      },
    },
    connection: {
      onclose: null as Handler,
      onversionchange: null as Handler,
      transaction: (_name: string, mode: string) => {
        if (idb.closed) throw new DOMException('The database connection is closing.', 'InvalidStateError');
        idb.modes.push(mode);
        if (mode === 'readwrite') idb.writes.push(double.sinceCheck && { ...double.sinceCheck });
        const steps: Array<() => void> = [];
        const step = (run: () => unknown) => {
          const req = { result: undefined as unknown, error: null, onsuccess: null as Handler };
          steps.push(() => {
            req.result = run();
            req.onsuccess?.();
          });
          return req;
        };
        const tx = {
          oncomplete: null as Handler,
          objectStore: () => ({
            get: () => step(() => idb.stored),
            put: (value: Stored) =>
              step(() => {
                idb.stored = value;
                idb.puts.push(tagOf(value));
              }),
          }),
        };
        const commit = () => {
          steps.forEach((run) => run());
          tx.oncomplete?.();
        };
        if (idb.holdCommits && mode === 'readwrite') idb.commits.push(commit);
        else queueMicrotask(commit);
        return tx;
      },
    },
  };
  return idb;
}

let idb: ReturnType<typeof makeIndexedDb>;
let locks: StrictWebLocks;
let restoreLocks: () => void;

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
async function release() {
  await act(async () => idb.release());
  await advance(0);
}

/** One tab: the real provider, imported after the double is in place so this test's module opens its own database. */
async function openEditor() {
  const { AutoSaveProvider } = await import('../AutoSaveContext.tsx');
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(createElement(AutoSaveProvider, null));
  });
  return {
    work: async (historyIndex: number) => {
      Object.assign(double.store, { hasImage: true, hasUnsavedChanges: true, historyIndex });
      await act(async () => view.rerender(createElement(AutoSaveProvider, null)));
    },
    close: async () => {
      await act(async () => view.unmount());
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  idb = makeIndexedDb();
  vi.stubGlobal('indexedDB', idb.factory);
  locks = new StrictWebLocks();
  restoreLocks = installWebLocks(locks);
  Object.assign(double, { provisional: false, encodes: 0, sinceCheck: null });
  Object.assign(double.store, {
    hasImage: false,
    hasUnsavedChanges: false,
    documentId: 'doc-1',
    documentRevision: 1,
    historyIndex: 0,
    toolName: 'reposition',
    layers: {},
    isWorkspaceShell: () => false,
    hasPendingHistoryReplayPresentation: () => {
      const since = { microtask: false, task: false };
      double.sinceCheck = since;
      queueMicrotask(() => {
        since.microtask = true;
      });
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        since.task = true;
        port1.close();
      };
      port2.postMessage(null);
      return double.provisional;
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  restoreLocks();
  vi.unstubAllGlobals();
});

describe('AutoSaveProvider: when a save can be waiting for the database open', () => {
  it('as it is today: (a) an edit and an Undo made while the open is pending are never captured', async () => {
    const editor = await openEditor();
    for (const historyIndex of [1, 2, 1]) {
      await editor.work(historyIndex);
      await advance(30_000);
    }
    expect({ opens: idb.opens, encodes: double.encodes, modes: idb.modes }).toEqual({
      opens: 1,
      encodes: 0,
      modes: [],
    });

    await release();
    await advance(2_000);
    expect(idb.puts).toEqual(['doc-1:1']);
  });

  it('as it is today: (b) a state still provisional when the open succeeds is not written until it settles', async () => {
    const editor = await openEditor();
    await editor.work(1);
    await advance(30_000);
    double.provisional = true;
    await editor.work(2);
    await advance(30_000);
    await release();
    await advance(30_000);
    expect({ encodes: double.encodes, puts: idb.puts }).toEqual({ encodes: 0, puts: [] });

    double.provisional = false;
    await advance(11_000);
    expect(idb.puts).toEqual(['doc-1:2']);
  });

  it('as it is today: (c) a provider unmounted while the open is pending writes nothing afterwards', async () => {
    const editor = await openEditor();
    await editor.work(1);
    await advance(30_000);
    await editor.close();
    idb.stored = { key: 'current', ...record('other tab') };

    await release();
    await advance(30_000);
    expect({ puts: idb.puts, stored: tagOf(idb.stored), locked: locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME) }).toEqual({
      puts: [],
      stored: 'other tab',
      locked: false,
    });
  });

  it('as it is today: (c) the slot lock is kept until a write already started has committed', async () => {
    const editor = await openEditor();
    await release();
    await editor.work(1);
    idb.holdCommits = true;
    await advance(2_000);
    await editor.close();
    await advance(0);
    // No other tab can own the slot while this write is outstanding.
    expect({ held: idb.commits.length, locked: locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME) }).toEqual({
      held: 1,
      locked: true,
    });

    await act(async () => idb.commits[0]());
    await advance(0);
    expect({ stored: tagOf(idb.stored), locked: locks.isHeld(AUTOSAVE_SLOT_LOCK_NAME) }).toEqual({
      stored: 'doc-1:1',
      locked: false,
    });
  });

  /** A provider with one state stored, whose connection the browser has then closed. */
  async function storedThenClosed() {
    const editor = await openEditor();
    await release();
    await editor.work(1);
    await advance(2_000);
    expect(idb.puts).toEqual(['doc-1:1']);
    // From here the handle refuses every transaction, and says why.
    idb.closed = true;
    await act(async () => idb.connection.onclose?.());
    return editor;
  }

  it('a connection the browser closed is opened again by the next save', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const editor = await storedThenClosed();

    await editor.work(2);
    await advance(30_000);
    expect(idb.opens).toBe(2);
    idb.closed = false;
    await release();
    await advance(30_000);

    expect(idb.puts).toEqual(['doc-1:1', 'doc-1:2']);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('a reopen that is refused later is also tried again, and a clear meanwhile reports it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const editor = await storedThenClosed();
    const { clearAutosave } = await import('../autosave-storage.ts');

    const cleared = expect(clearAutosave()).rejects.toThrow();
    await act(async () => idb.request.onerror?.());
    await cleared;

    idb.closed = false;
    await editor.work(2);
    await advance(30_000);
    await release();
    await advance(30_000);
    expect(idb.puts).toEqual(['doc-1:1', 'doc-1:2']);
    expect(idb.opens).toBe(3);
    error.mockRestore();
  });

  it('a reopen that fails is tried again by the next save', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const editor = await storedThenClosed();
    const open = idb.factory.open;
    idb.factory.open = () => {
      idb.opens += 1;
      throw new Error('Connection to Indexed Database server lost');
    };

    await editor.work(2);
    await advance(30_000);
    expect(idb.puts).toEqual(['doc-1:1']);
    expect(error).toHaveBeenCalled();

    idb.factory.open = open;
    idb.closed = false;
    await editor.work(3);
    await advance(30_000);
    await release();
    await advance(30_000);
    expect(idb.puts).toEqual(['doc-1:1', 'doc-1:3']);
    error.mockRestore();
  });

  it('as it is today: with the database open, a microtask but no task runs between the last check and the transaction', async () => {
    const editor = await openEditor();
    await release();
    await editor.work(1);
    await advance(2_000);
    expect(idb.writes).toEqual([{ microtask: true, task: false }]);
  });
});

describe('saveAutosave at the storage boundary only (the provider cannot make this happen)', () => {
  it('as it is today: (a)(b) a record handed over before the open is stored after it, and a later save replaces it', async () => {
    const storage = await import('../autosave-storage.ts');
    const withdrawn = storage.saveAutosave(record('withdrawn'));
    const current = storage.saveAutosave(record('current'));
    expect(idb.modes).toEqual([]);

    idb.release();
    await Promise.all([withdrawn, current]);
    expect({ puts: idb.puts, stored: tagOf(idb.stored) }).toEqual({
      puts: ['withdrawn', 'current'],
      stored: 'current',
    });
  });

  it('as it is today: (c) a delayed save replaces a copy stored by someone else meanwhile', async () => {
    const storage = await import('../autosave-storage.ts');
    const delayed = storage.saveAutosave(record('stale'));
    idb.stored = { key: 'current', ...record('other tab') };

    idb.release();
    await delayed;
    expect(tagOf(idb.stored)).toBe('stale');
  });
});
