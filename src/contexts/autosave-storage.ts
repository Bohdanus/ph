import type { DocumentFrame } from './document-frame.ts';
import type { ToolName } from './tool-types.ts';
import type { Size } from './general-types.ts';
import type { PsdBackgroundMarker } from './psd-background.ts';

const DB_NAME = 'lightshop-autosave';
const DB_VERSION = 1;
const STORE_NAME = 'documents';
const KEY_CURRENT = 'current';

export interface AutosaveMetadata {
  fileName: string;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
  toolName: ToolName;
  color: string;
  backgroundColor: string;
  totalSize: Size;
  documentFrame: DocumentFrame;
  savedAt: number;
  /**
   * Which layer of the record's PSD is the document's Background (PEWORK-259), which the PSD
   * itself cannot carry. Absent when the document has no Background, and in records written
   * before it existed: both recover without one. Versioned inside; see `psd-background.ts`.
   */
  background?: PsdBackgroundMarker;
}

export interface AutosaveRecord {
  metadata: AutosaveMetadata;
  buffer: ArrayBuffer;
}

type DbState =
  | { status: 'unavailable' }
  | { status: 'opening'; ready: Promise<IDBDatabase>; reopening: boolean }
  | { status: 'ready'; db: IDBDatabase }
  /** The browser closed the connection under the page and it is not open again. `lost` tells one close from the next. */
  | { status: 'closed'; lost: symbol }
  | { status: 'error'; error: Error };

let dbState: DbState = { status: 'unavailable' };

function getIndexedDb(): IDBFactory | undefined {
  try {
    return typeof indexedDB === 'undefined' ? undefined : indexedDB;
  } catch (error) {
    if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'SecurityError') {
      return undefined;
    }
    throw error;
  }
}

const indexedDb = getIndexedDb();

const REOPEN_AFTER_CLOSE_MS = [0, 250, 2_000] as const;

/** What a reopen failed with, kept per attempt: by the time a caller sees it, another attempt may be under way. */
const reopenFailures = new WeakSet<Error>();

/**
 * A first open that fails stays failed, so the caller learns it once. A failed reopen is tried again by the next use:
 * the page has already had a working database, and giving up would stop autosave until a reload.
 */
function openDatabase(factory: IDBFactory, reopening: boolean): Promise<IDBDatabase> | undefined {
  // A failed attempt leaves the same close still to be recovered from.
  const lost = dbState.status === 'closed' ? dbState.lost : Symbol('lost connection');
  const failed = (error: Error): DbState => {
    if (!reopening) return { status: 'error', error };
    reopenFailures.add(error);
    return { status: 'closed', lost };
  };
  let request: IDBOpenDBRequest | undefined;
  let refused = new Error('IndexedDB open failed without a request');
  try {
    request = factory.open(DB_NAME, DB_VERSION);
  } catch (cause) {
    refused = cause instanceof Error ? cause : new Error('IndexedDB open failed', { cause });
  }

  if (!request) {
    dbState = failed(refused);
    if (reopening) throw refused;
    return undefined;
  }

  const opening = request;
  const ready = new Promise<IDBDatabase>((resolve, reject) => {
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore(STORE_NAME, { keyPath: 'key' });
    };
    opening.onsuccess = () => {
      const db = opening.result;
      // Clearing site data, or a storage backend that drops the connection, leaves this handle unusable for good.
      db.onclose = () => {
        const closed = Symbol('lost connection');
        dbState = { status: 'closed', lost: closed };
        reopenAfterClose(factory, REOPEN_AFTER_CLOSE_MS, closed);
      };
      dbState = { status: 'ready', db };
      resolve(db);
    };
    opening.onerror = () => {
      const error = new Error(opening.error?.message ?? 'IndexedDB open failed');
      dbState = failed(error);
      reject(error);
    };
  });
  // Opening can fail before a caller requests the database. Mark the shared promise observed;
  // callers still receive the same rejection through getDb().
  void ready.catch(() => undefined);
  dbState = { status: 'opening', ready, reopening };
  return ready;
}

/**
 * Opens again after the browser closed the connection, so that it is normally ready before the next write. Never from
 * inside the close event: Chrome aborts an open issued there while site data is being cleared. The later delays cover a
 * backend that is not back yet; after them, the next use tries again and reports the failure.
 */
function reopenAfterClose(factory: IDBFactory, delays: readonly number[], lost: symbol): void {
  const [delay, ...later] = delays;
  if (delay === undefined) return;
  setTimeout(() => {
    // A later close has attempts of its own, and a use may have started one.
    if (dbState.status !== 'closed' || dbState.lost !== lost) return;
    try {
      void openDatabase(factory, true)?.catch(() => reopenAfterClose(factory, later, lost));
    } catch {
      reopenAfterClose(factory, later, lost);
    }
  }, delay);
}

if (indexedDb) openDatabase(indexedDb, false);

/**
 * A save never waits for a reopen (PEWORK-1955): what its caller checked just before the call (the slot grant, the
 * recovery hold, that no newer state has taken its place) may not hold once the wait ends. It fails instead, with
 * nothing written. Nothing tries it again, so that state is stored only by a later save (PEWORK-281).
 */
function refuseWhileReopening(): void {
  if (dbState.status === 'closed' && indexedDb) openDatabase(indexedDb, true);
  if (dbState.status !== 'opening' || !dbState.reopening) return;
  throw new Error('The autosave database is being reopened; nothing was written');
}

async function getDb(): Promise<IDBDatabase> {
  if (dbState.status === 'closed' && indexedDb) openDatabase(indexedDb, true);
  if (dbState.status === 'ready') return dbState.db;
  if (dbState.status === 'error') throw dbState.error;
  if (dbState.status === 'opening') return dbState.ready;
  throw new Error('IndexedDB is not available');
}

export async function saveAutosave(record: AutosaveRecord): Promise<void> {
  refuseWhileReopening();
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    let settled = false;
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const store = transaction.objectStore(STORE_NAME);
    store.put({ key: KEY_CURRENT, ...record });
    transaction.oncomplete = resolveOnce;
    transaction.onerror = () => rejectOnce(transaction.error ?? new Error('Autosave save transaction failed'));
    transaction.onabort = () => rejectOnce(transaction.error ?? new Error('Autosave save transaction aborted'));
  });
}

export async function loadAutosave(): Promise<AutosaveRecord | null> {
  const db = await getDb();
  return new Promise<AutosaveRecord | null>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    let settled = false;
    const resolveOnce = (record: AutosaveRecord | null) => {
      if (settled) return;
      settled = true;
      resolve(record);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    let record: AutosaveRecord | null = null;
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(KEY_CURRENT);
    request.onsuccess = () => {
      const result = request.result;
      if (!result) {
        return;
      }
      record = { metadata: result.metadata as AutosaveMetadata, buffer: result.buffer as ArrayBuffer };
    };
    request.onerror = () => {
      rejectOnce(transaction.error ?? request.error ?? new Error('Autosave read request failed'));
    };
    transaction.oncomplete = () => resolveOnce(record);
    transaction.onerror = () => rejectOnce(transaction.error ?? new Error('Autosave load transaction failed'));
    transaction.onabort = () => rejectOnce(transaction.error ?? new Error('Autosave load transaction aborted'));
  });
}

export async function clearAutosave(): Promise<void> {
  let db: IDBDatabase;
  try {
    db = await getDb();
  } catch (error) {
    // A reopen that failed leaves a copy that may well be there, so the caller hears of it.
    if (error instanceof Error && reopenFailures.has(error)) throw error;
    // An unavailable database has no clearable record; transaction failures below still propagate.
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    let settled = false;
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const store = transaction.objectStore(STORE_NAME);
    store.delete(KEY_CURRENT);
    transaction.oncomplete = resolveOnce;
    transaction.onerror = () => rejectOnce(transaction.error ?? new Error('Autosave clear transaction failed'));
    transaction.onabort = () => rejectOnce(transaction.error ?? new Error('Autosave clear transaction aborted'));
  });
}

/**
 * How a compare-and-delete ended. Reported only once the transaction has finished:
 *  - `deleted`: the stored record satisfied the predicate, its delete committed.
 *  - `missing`: there was no record; nothing was deleted.
 *  - `other-copy`: a record is stored but the predicate did not accept it; nothing was deleted. `current` is what
 *    the same transaction read, an observation only (it may be replaced the moment the transaction ends).
 *  - `error`: nothing is known to have been deleted. A delete request that succeeded inside a transaction that then
 *    aborted is an `error`: the slot is preserved. `cause` carries the underlying failure.
 */
export type AutosaveCompareDeleteResult =
  | { status: 'deleted'; deleted: AutosaveMetadata }
  | { status: 'missing' }
  | { status: 'other-copy'; current: AutosaveMetadata }
  | { status: 'error'; cause: unknown };

/**
 * Deletes the stored autosave record only if `accepts(record)` says it is the one the caller means, deciding on the
 * record this same readwrite transaction read, never on an earlier read.
 *
 * `accepts` runs inside the IndexedDB request-success handler, so it must be synchronous and cheap: no hashing, no
 * decode, no await. The delete is issued synchronously from that handler: a transaction goes inactive once control
 * leaves its callbacks (a macrotask or non-IDB promise), and a delete issued then throws `TransactionInactiveError`,
 * which this reports as an `error` with nothing deleted. The predicate must not mutate what it is given. A predicate that
 * throws is treated as "do not delete": the transaction is aborted explicitly and the result is `error`. Whether a
 * legacy record is "the same copy" is the predicate's call; this function adds no identity definition of its own.
 *
 * Unlike `clearAutosave`, an unavailable database is an `error`, not a silent success: nothing was compared or
 * deleted. This function never rejects.
 */
export async function clearAutosaveIfCurrent(
  accepts: (record: AutosaveRecord) => boolean
): Promise<AutosaveCompareDeleteResult> {
  let db: IDBDatabase;
  try {
    db = await getDb();
  } catch (cause) {
    return { status: 'error', cause };
  }
  return new Promise<AutosaveCompareDeleteResult>((resolve) => {
    let settled = false;
    const finish = (result: AutosaveCompareDeleteResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(STORE_NAME, 'readwrite');
    } catch (cause) {
      finish({ status: 'error', cause });
      return;
    }
    // What the transaction will mean IF it commits. Nothing is reported before that.
    let intended: AutosaveCompareDeleteResult = {
      status: 'error',
      cause: new Error('Autosave compare-delete did not run'),
    };
    let failure: unknown;
    const abort = (cause: unknown) => {
      failure ??= cause ?? new Error('Autosave compare-delete aborted by a non-error throw');
      try {
        transaction.abort();
      } catch {
        // Already finished or aborting: the abort/complete handlers below still settle it.
      }
    };
    try {
      const store = transaction.objectStore(STORE_NAME);
      const request = store.get(KEY_CURRENT);
      request.onsuccess = () => {
        const result = request.result as (AutosaveRecord & { key?: string }) | undefined;
        if (!result) {
          intended = { status: 'missing' };
          return;
        }
        // What the result reports is copied BEFORE the predicate runs, so a predicate that mutates its argument cannot
        // change the reported observation (the store itself is never affected: `request.result` is a clone).
        const observed = structuredClone(result.metadata as AutosaveMetadata);
        const record: AutosaveRecord = {
          metadata: result.metadata as AutosaveMetadata,
          buffer: result.buffer as ArrayBuffer,
        };
        let accepted: boolean;
        try {
          accepted = accepts(record) === true;
        } catch (cause) {
          abort(cause);
          return;
        }
        if (!accepted) {
          intended = { status: 'other-copy', current: observed };
          return;
        }
        intended = { status: 'deleted', deleted: observed };
        try {
          store.delete(KEY_CURRENT);
        } catch (cause) {
          abort(cause);
        }
      };
      request.onerror = () => {
        failure ??= request.error ?? new Error('Autosave compare-delete read failed');
      };
    } catch (cause) {
      abort(cause);
    }
    transaction.oncomplete = () => finish(failure === undefined ? intended : { status: 'error', cause: failure });
    transaction.onerror = (event) => {
      // `transaction.error` is still null while a request error bubbles here: the cause is on the failing request.
      const requestError = (event?.target as IDBRequest | null | undefined)?.error;
      failure ??= requestError ?? transaction.error ?? new Error('Autosave compare-delete transaction failed');
    };
    transaction.onabort = () =>
      finish({
        status: 'error',
        cause: failure ?? transaction.error ?? new Error('Autosave compare-delete transaction aborted'),
      });
  });
}

export async function hasAutosave(): Promise<boolean> {
  try {
    const db = await getDb();
    return await new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly');
      let settled = false;
      const resolveOnce = (exists: boolean) => {
        if (settled) return;
        settled = true;
        resolve(exists);
      };
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const store = transaction.objectStore(STORE_NAME);
      const request = store.count(KEY_CURRENT);
      let exists = false;
      request.onsuccess = () => {
        exists = request.result > 0;
      };
      transaction.oncomplete = () => resolveOnce(exists);
      request.onerror = () =>
        rejectOnce(transaction.error ?? request.error ?? new Error('Autosave count request failed'));
      transaction.onerror = () => rejectOnce(transaction.error ?? new Error('Autosave count transaction failed'));
      transaction.onabort = () => rejectOnce(transaction.error ?? new Error('Autosave count transaction aborted'));
    });
  } catch {
    return false;
  }
}

export function isAutosaveAvailable(): boolean {
  return getIndexedDb() !== undefined;
}
