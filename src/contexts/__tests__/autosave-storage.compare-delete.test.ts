/**
 * PEWORK-317: `clearAutosaveIfCurrent`, a compare-and-delete that reads the stored autosave record and deletes it in the
 * SAME readwrite transaction, reporting only when that transaction has finished.
 *
 * The fake below models the parts of IndexedDB that matter here, as tasks (setTimeout) so request, abort and completion
 * ordering is distinct from promise callbacks: readwrite transactions on one database run one at a time in creation
 * order; writes go to a working copy that is applied only on commit; an abort discards it; a request success handler may
 * issue more requests (a transaction commits only when no request is left); a thrown handler aborts the transaction.
 * Two `connection()`s hand out one shared database whose readwrite transactions queue serially, which is what ordering a second tab's write before or after ours needs (the model has one handle, not two real connections). Fault switches inject a
 * failed get, a failed delete, an abort after a successful delete request, a throwing `transaction()`, and duplicate
 * terminal events. This is a model, not the browser: it checks this module's contract, not Chrome's IndexedDB.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AutosaveMetadata, AutosaveRecord } from '../autosave-storage.ts';

type Storage = typeof import('../autosave-storage.ts');

const meta = (savedAt: number, extra: Partial<AutosaveMetadata> = {}): AutosaveMetadata => ({
  fileName: 'a.psd',
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 0,
  toolName: 'reposition',
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: { width: 8, height: 8 },
  documentFrame: { x: 0, y: 0, width: 8, height: 8 },
  savedAt,
  ...extra,
});
const record = (savedAt: number, bytes = 8): AutosaveRecord => ({
  metadata: meta(savedAt),
  buffer: new ArrayBuffer(bytes),
});
const sameSavedAt = (savedAt: number) => (r: AutosaveRecord) => r.metadata.savedAt === savedAt;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Faults = {
  getError?: Error;
  deleteError?: Error;
  abortAfterDelete?: Error;
  abortAtCommit?: Error;
  transactionThrows?: Error;
  duplicateTerminal?: boolean;
  deleteThrows?: Error;
  getErrorButCommit?: Error;
  getThrows?: Error;
};

function makeDatabase(initial?: AutosaveRecord) {
  const state = {
    data: new Map<string, any>(initial ? [['current', { key: 'current', ...initial }]] : []),
    faults: {} as Faults,
    tail: Promise.resolve() as Promise<void>,
    events: [] as string[],
    transactions: 0,
  };
  // Tests wait on the fake's own state (an event logged, a transaction created), never on wall-clock time: a sleep
  // races against a chain of dependent timer tasks and loses when the event loop stalls.
  const waiters: Array<{ predicate: () => boolean; resolve: () => void }> = [];
  const settleWaiters = () => {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate()) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  const log = (event: string) => {
    state.events.push(event);
    settleWaiters();
  };
  const until = (predicate: () => boolean) =>
    new Promise<void>((resolve) => {
      waiters.push({ predicate, resolve });
      settleWaiters();
    });
  const task = (fn: () => void) => {
    setTimeout(fn, 0);
  };
  const db: any = {
    createObjectStore: () => undefined,
    transaction(_name: string, mode: string) {
      if (state.faults.transactionThrows) throw state.faults.transactionThrows;
      const id = ++state.transactions;
      settleWaiters();
      const tx: any = { error: null, oncomplete: null, onerror: null, onabort: null };
      let working: Map<string, any>;
      let pending = 0;
      let finished = false;
      let started = false;
      // A transaction accepts requests only while it is active: from its creation until control leaves the creating
      // task, and inside its own callbacks. A request issued later (a timer, a non-IDB promise) throws.
      let active = true;
      task(() => {
        active = false;
      });
      const dispatch = (handler: ((event: unknown) => void) | null | undefined, event: unknown) => {
        const before = active;
        active = true;
        try {
          handler?.(event);
        } finally {
          active = before;
        }
      };
      const requireActive = () => {
        if (!active) throw Object.assign(new Error('TransactionInactiveError'), { name: 'TransactionInactiveError' });
      };
      const queue: Array<() => void> = [];
      const finish = (kind: 'complete' | 'abort', error?: Error) => {
        if (finished) return;
        finished = true;
        log(`${kind}#${id}`);
        if (kind === 'complete') {
          state.data = working;
          tx.oncomplete?.({});
          if (state.faults.duplicateTerminal) tx.oncomplete?.({});
        } else {
          tx.error = error ?? tx.error;
          tx.onabort?.({});
          if (state.faults.duplicateTerminal) tx.onabort?.({});
        }
        release();
      };
      const maybeCommit = () => {
        task(() => {
          if (finished || pending > 0 || queue.length > 0) return;
          if (state.faults.abortAtCommit) finish('abort', state.faults.abortAtCommit);
          else finish('complete');
        });
      };
      const run = () => {
        started = true;
        working = new Map(state.data);
        const step = () => {
          const next = queue.shift();
          if (next) next();
          else maybeCommit();
        };
        task(step);
        tx.__step = step;
      };
      const request = (execute: (req: any) => void): any => {
        const req: any = { result: undefined, error: null };
        pending++;
        queue.push(() => {
          if (finished) return;
          execute(req);
        });
        if (started) task(tx.__step);
        return req;
      };
      const settleRequest = (req: any, ok: boolean) => {
        pending--;
        if (finished) return;
        if (ok) {
          try {
            dispatch(req.onsuccess, { target: req });
          } catch {
            // A throwing handler aborts the transaction with an AbortError (and the page gets an uncaught-exception report).
            finish('abort', Object.assign(new Error('Uncaught exception in event handler'), { name: 'AbortError' }));
            return;
          }
        } else {
          // The request error bubbles to the transaction while `tx.error` is still null; the abort sets it later.
          dispatch(req.onerror, { target: req });
          dispatch(tx.onerror, { target: req });
          task(() => finish('abort', req.error));
          return;
        }
        task(tx.__step);
      };
      tx.abort = () => {
        log(`explicit-abort#${id}`);
        task(() => finish('abort', tx.error ?? new Error('aborted')));
      };
      tx.objectStore = () => ({
        get: (key: string) => {
          requireActive();
          if (state.faults.getThrows) throw state.faults.getThrows;
          return request((req) => {
            log(`get#${id}`);
            if (state.faults.getError) {
              req.error = state.faults.getError;
              settleRequest(req, false);
              return;
            }
            if (state.faults.getErrorButCommit) {
              // A request error whose default (abort) was prevented: the transaction commits anyway.
              req.error = state.faults.getErrorButCommit;
              pending--;
              dispatch(req.onerror, { target: req });
              dispatch(tx.onerror, { target: req });
              task(tx.__step);
              return;
            }
            const stored = working.get(key);
            req.result = stored ? structuredClone(stored) : undefined;
            settleRequest(req, true);
          });
        },
        put: (value: any) => {
          if (mode === 'readonly') throw new Error('ReadOnlyError');
          requireActive();
          return request((req) => {
            log(`put#${id}`);
            working.set(value.key, value);
            settleRequest(req, true);
          });
        },
        delete: (key: string) => {
          if (mode === 'readonly') throw new Error('ReadOnlyError');
          requireActive();
          if (state.faults.deleteThrows) throw state.faults.deleteThrows;
          return request((req) => {
            log(`delete#${id}`);
            if (state.faults.deleteError) {
              req.error = state.faults.deleteError;
              settleRequest(req, false);
              return;
            }
            working.delete(key);
            settleRequest(req, true);
            if (state.faults.abortAfterDelete) {
              const error = state.faults.abortAfterDelete;
              task(() => finish('abort', error));
            }
          });
        },
      });
      // Readwrite transactions run one at a time, in creation order.
      let release!: () => void;
      const mine = new Promise<void>((resolve) => {
        release = resolve;
      });
      const previous = state.tail;
      if (mode === 'readwrite') state.tail = previous.then(() => mine);
      else release();
      void previous.then(() => run());
      return tx;
    },
  };
  const connection = () => ({
    open: () => {
      const req: any = { result: db, error: null };
      setTimeout(() => {
        req.onupgradeneeded?.({});
        req.onsuccess?.({});
      }, 0);
      return req;
    },
  });
  return { state, connection, until };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

type TxLike = { objectStore: () => { put: (value: unknown) => unknown } };

async function load(initial?: AutosaveRecord) {
  const database = makeDatabase(initial);
  vi.stubGlobal('indexedDB', database.connection());
  vi.resetModules();
  const storage: Storage = await import('../autosave-storage.ts');
  return { ...database, storage };
}

beforeEach(() => vi.useRealTimers());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('outcomes when nothing goes wrong', () => {
  it('deletes the record its predicate accepts, and reports it only after the transaction committed', async () => {
    const f = await load(record(100));
    const result = await f.storage.clearAutosaveIfCurrent(sameSavedAt(100));
    expect(result).toEqual({ status: 'deleted', deleted: meta(100) });
    expect(f.state.data.has('current')).toBe(false);
    expect(f.state.events).toEqual(['get#1', 'delete#1', 'complete#1']);
  });

  it('reports missing for an empty slot and issues no delete', async () => {
    const f = await load();
    expect(await f.storage.clearAutosaveIfCurrent(() => true)).toEqual({ status: 'missing' });
    expect(f.state.events).toEqual(['get#1', 'complete#1']);
  });

  it('keeps a record the predicate refuses, and says which one it saw', async () => {
    const f = await load(record(200));
    const result = await f.storage.clearAutosaveIfCurrent(sameSavedAt(100));
    expect(result).toEqual({ status: 'other-copy', current: meta(200) });
    expect(f.state.data.get('current').metadata.savedAt).toBe(200);
    expect(f.state.events).not.toContain('delete#1');
  });

  it('the predicate receives the stored record: metadata and the exact bytes', async () => {
    const f = await load(record(100, 24));
    let seen: AutosaveRecord | undefined;
    await f.storage.clearAutosaveIfCurrent((r) => {
      seen = r;
      return false;
    });
    expect(seen?.metadata).toEqual(meta(100));
    expect(seen?.buffer.byteLength).toBe(24);
  });

  it('a predicate that answers anything but true does not delete', async () => {
    const f = await load(record(100));
    const result = await f.storage.clearAutosaveIfCurrent((() => 'yes') as unknown as (r: AutosaveRecord) => boolean);
    expect(result.status).toBe('other-copy');
    expect(f.state.data.has('current')).toBe(true);
  });
});

describe('a failing predicate or a failing database never deletes and never rejects', () => {
  it('a throwing predicate aborts the transaction explicitly and reports an error with the cause; the record survives', async () => {
    const f = await load(record(100));
    const boom = new Error('comparator exploded');
    const result = await f.storage.clearAutosaveIfCurrent(() => {
      throw boom;
    });
    expect(result).toEqual({ status: 'error', cause: boom });
    expect(f.state.data.has('current')).toBe(true);
    expect(f.state.events).toContain('explicit-abort#1');
    expect(f.state.events).not.toContain('delete#1');
  });

  it('a failed read is an error, with no delete', async () => {
    const f = await load(record(100));
    f.state.faults.getError = new Error('get failed');
    const result = await f.storage.clearAutosaveIfCurrent(() => true);
    expect(result).toMatchObject({ status: 'error', cause: f.state.faults.getError });
    expect(f.state.data.has('current')).toBe(true);
  });

  it('defensive: a read request error that somehow does not abort the transaction (this code never calls preventDefault) is still an error', async () => {
    const f = await load(record(100));
    f.state.faults.getErrorButCommit = new Error('get failed, commit anyway');
    const result = await f.storage.clearAutosaveIfCurrent(() => true);
    expect(result).toMatchObject({ status: 'error', cause: f.state.faults.getErrorButCommit });
    expect(f.state.data.has('current')).toBe(true);
  });

  it('a failed delete request is an error and the record survives', async () => {
    const f = await load(record(100));
    f.state.faults.deleteError = new Error('delete failed');
    const result = await f.storage.clearAutosaveIfCurrent(() => true);
    expect(result).toMatchObject({ status: 'error', cause: f.state.faults.deleteError }); // the real cause, not a generic one
    expect(f.state.data.has('current')).toBe(true);
  });

  it('a delete that throws synchronously aborts and reports an error', async () => {
    const f = await load(record(100));
    f.state.faults.deleteThrows = new Error('read-only');
    const result = await f.storage.clearAutosaveIfCurrent(() => true);
    expect(result).toMatchObject({ status: 'error', cause: f.state.faults.deleteThrows });
    expect(f.state.data.has('current')).toBe(true);
    expect(f.state.events).toContain('explicit-abort#1'); // aborted by us, not by the browser's AbortError
  });

  it('a delete request that succeeded inside a transaction that then aborted is an error: the slot is preserved', async () => {
    const f = await load(record(100));
    f.state.faults.abortAfterDelete = new Error('quota');
    const result = await f.storage.clearAutosaveIfCurrent(() => true);
    expect(result).toMatchObject({ status: 'error', cause: f.state.faults.abortAfterDelete });
    expect(f.state.data.has('current')).toBe(true);
    expect(f.state.events).toContain('delete#1'); // the request did succeed; the outcome must still not be "deleted"
  });

  it('an abort at commit time (after every request succeeded) is an error, not deleted', async () => {
    const f = await load(record(100));
    f.state.faults.abortAtCommit = new Error('commit aborted');
    const result = await f.storage.clearAutosaveIfCurrent(() => true);
    expect(result.status).toBe('error');
    expect(f.state.data.has('current')).toBe(true);
  });

  it('a transaction that cannot even be created is an error (a clear that "succeeded" silently would be wrong)', async () => {
    const f = await load(record(100));
    f.state.faults.transactionThrows = new Error('InvalidStateError');
    expect(await f.storage.clearAutosaveIfCurrent(() => true)).toMatchObject({ status: 'error' });
  });

  it('a store.get that throws synchronously is an error, never a rejection', async () => {
    const f = await load(record(100));
    f.state.faults.getThrows = new Error('get threw');
    expect(await f.storage.clearAutosaveIfCurrent(() => true)).toMatchObject({ status: 'error' });
    expect(f.state.data.has('current')).toBe(true);
  });

  it('a predicate that throws a non-error (undefined) still ends as an error with a cause, record preserved', async () => {
    const f = await load(record(100));
    const result = await f.storage.clearAutosaveIfCurrent(() => {
      throw undefined;
    });
    expect(result.status).toBe('error');
    expect((result as { cause: unknown }).cause).toBeInstanceOf(Error);
    expect(f.state.data.has('current')).toBe(true);
  });

  it('a predicate that mutates its argument cannot change what is reported or what is stored', async () => {
    const f = await load(record(100));
    const result = await f.storage.clearAutosaveIfCurrent((r) => {
      r.metadata.savedAt = 999;
      r.metadata.fileName = 'MUTATED';
      return false;
    });
    expect(result).toEqual({ status: 'other-copy', current: meta(100) });
    expect(f.state.data.get('current').metadata.savedAt).toBe(100);
  });

  it('an unavailable database is an error, unlike clearAutosave which returns silently', async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('indexedDB', undefined);
    vi.resetModules();
    const storage: Storage = await import('../autosave-storage.ts');
    expect(await storage.clearAutosaveIfCurrent(() => true)).toMatchObject({ status: 'error' });
    await expect(storage.clearAutosave()).resolves.toBeUndefined();
  });

  it('duplicate terminal events settle exactly once with the first outcome', async () => {
    const f = await load(record(100));
    f.state.faults.duplicateTerminal = true;
    const results: unknown[] = [];
    const run = f.storage.clearAutosaveIfCurrent(sameSavedAt(100)).then((r) => results.push(r));
    await run;
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(results).toEqual([{ status: 'deleted', deleted: meta(100) }]);
  });
});

describe('a second connection writing at the same time', () => {
  it('a put queued BEFORE the compare-delete is what the compare sees: the newer copy survives', async () => {
    const f = await load(record(100));
    const b = f.connection().open().result as { transaction: (n: string, m: string) => TxLike };
    const tx = b.transaction('documents', 'readwrite');
    tx.objectStore().put({ key: 'current', ...record(200) });
    const result = await f.storage.clearAutosaveIfCurrent(sameSavedAt(100));
    expect(result).toEqual({ status: 'other-copy', current: meta(200) });
    expect(f.state.data.get('current').metadata.savedAt).toBe(200);
  });

  it('a put queued AFTER the compare-delete is not erased by it: the serial order is delete then put', async () => {
    const f = await load(record(100));
    const pendingResult = f.storage.clearAutosaveIfCurrent(sameSavedAt(100));
    await f.until(() => f.state.transactions === 1); // the compare-delete transaction exists; ours is created after it
    const b = f.connection().open().result as { transaction: (n: string, m: string) => TxLike };
    const tx = b.transaction('documents', 'readwrite');
    tx.objectStore().put({ key: 'current', ...record(300) });
    expect(await pendingResult).toEqual({ status: 'deleted', deleted: meta(100) });
    await f.until(() => f.state.events.includes('complete#2')); // the later put has committed: no sleep to lose a race
    // Every readwrite transaction created so far has settled, including one the clear started while the queue drained: a
    // trailing unconditional delete issued at completion would be a third transaction in this queue. A transaction scheduled
    // for a later task is out of its reach; the scheduler-controlled tests below drain the whole queue for that.
    await f.state.tail;
    expect(f.state.events).toEqual(['get#1', 'delete#1', 'complete#1', 'put#2', 'complete#2']);
    expect(f.state.data.get('current')?.metadata.savedAt).toBe(300);
  });
});

describe('with the scheduler under the test’s control', () => {
  // The fake runs on setTimeout tasks. Here the test decides when each one runs, so "nothing was reported yet" is observed with
  // the scheduler paused and "nothing happens afterwards" is observed by draining every remaining task: no wall-clock wait.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settleMicrotasks = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  it('a put queued AFTER the compare-delete: nothing is reported while paused, and the newer copy survives a full drain', async () => {
    const f = await load(record(100));
    let reported: unknown;
    const pending = f.storage.clearAutosaveIfCurrent(sameSavedAt(100)).then((result) => {
      reported = result;
    });
    for (let step = 0; step < 50 && f.state.transactions < 1; step += 1) await vi.advanceTimersToNextTimerAsync();
    expect(f.state.transactions).toBe(1);
    const b = f.connection().open().result as { transaction: (n: string, m: string) => TxLike };
    b.transaction('documents', 'readwrite')
      .objectStore()
      .put({ key: 'current', ...record(300) });

    await settleMicrotasks();
    // Paused: no task has run since both transactions exist, so nothing can have been reported, stored or erased.
    expect(reported).toBeUndefined();
    expect(f.state.data.get('current')?.metadata.savedAt).toBe(100);

    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
    await pending;
    expect(reported).toEqual({ status: 'deleted', deleted: meta(100) });
    expect(f.state.events).toEqual(['get#1', 'delete#1', 'complete#1', 'put#2', 'complete#2']);
    expect(f.state.data.get('current')?.metadata.savedAt).toBe(300);
  });

  it('a put queued BEFORE the compare-delete: nothing is reported while paused, the compare sees the newer copy, and a full drain leaves it', async () => {
    const f = await load(record(100));
    const b = f.connection().open().result as { transaction: (n: string, m: string) => TxLike };
    b.transaction('documents', 'readwrite')
      .objectStore()
      .put({ key: 'current', ...record(200) });
    let reported: unknown;
    const pending = f.storage.clearAutosaveIfCurrent(sameSavedAt(100)).then((result) => {
      reported = result;
    });

    // Paused right after the compare's read: it has seen the newer copy, but its transaction has not committed, so nothing may
    // have been reported yet (a result announced at detection, before the commit, would show here).
    for (let step = 0; step < 50 && !f.state.events.includes('get#2'); step += 1)
      await vi.advanceTimersToNextTimerAsync();
    expect(f.state.events).toContain('get#2');
    await settleMicrotasks();
    expect(reported).toBeUndefined();
    expect(f.state.data.get('current')?.metadata.savedAt).toBe(200);

    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
    await pending;
    expect(reported).toEqual({ status: 'other-copy', current: meta(200) });
    expect(f.state.data.get('current')?.metadata.savedAt).toBe(200);
  });
});

describe('identity is the predicate’s decision, on the record read inside the transaction', () => {
  it('records with the same five metadata fields but different bytes are told apart only by what the predicate checks', async () => {
    const f = await load({ metadata: meta(100), buffer: new Uint8Array([9, 9, 9, 9]).buffer });
    const offeredBytes = new Uint8Array([1, 2, 3, 4]);
    const sameMetadataOnly = await f.storage.clearAutosaveIfCurrent((r) => r.metadata.savedAt === 100);
    expect(sameMetadataOnly.status).toBe('deleted'); // a metadata-only predicate cannot see the difference
    const g = await load({ metadata: meta(100), buffer: new Uint8Array([9, 9, 9, 9]).buffer });
    const withBytes = await g.storage.clearAutosaveIfCurrent(
      (r) => r.metadata.savedAt === 100 && new Uint8Array(r.buffer).every((byte, i) => byte === offeredBytes[i])
    );
    expect(withBytes.status).toBe('other-copy');
    expect(g.state.data.has('current')).toBe(true);
  });

  it('the existing unconditional clearAutosave is unchanged: it still deletes whatever is there', async () => {
    const f = await load(record(100));
    await f.storage.clearAutosave();
    expect(f.state.data.has('current')).toBe(false);
  });
});
