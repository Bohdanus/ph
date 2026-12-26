import type { AutosaveRecord } from './autosave-storage.ts';

/** A durable address for one opening, not a filename or editor document ID. */
export type RecoveryAuthority = Readonly<{ key: string; lifecycle: string }>;
export type RecoverySnapshot =
  { kind: 'reserved'; generation: 0 } | { kind: 'committed'; generation: number; record: AutosaveRecord };

type Row = RecoveryAuthority & { format: 1 } & RecoverySnapshot;
type Refusal = 'invalid-input' | 'unknown-creation' | 'missing' | 'foreign' | 'stale-generation' | 'invalid-record';
export type RecoveryResult<T> =
  | { status: 'ok'; value: T }
  // `generation` comes with a row whose payload does not read: the one a discard of it has to name.
  | { status: 'refused'; reason: Refusal; generation?: number }
  | { status: 'storage-error'; cause: unknown; quota: boolean };

const ok = <T>(value: T): RecoveryResult<T> => ({ status: 'ok', value });
const refuse = (reason: Refusal): RecoveryResult<never> => ({ status: 'refused', reason });
function storageError(cause: unknown): RecoveryResult<never> {
  return {
    status: 'storage-error',
    cause,
    quota: cause instanceof DOMException && cause.name === 'QuotaExceededError',
  };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validAuthority(authority: RecoveryAuthority): boolean {
  return (
    !!authority &&
    typeof authority.key === 'string' &&
    authority.key.startsWith('recovery:') &&
    uuid.test(authority.key.slice('recovery:'.length)) &&
    typeof authority.lifecycle === 'string' &&
    uuid.test(authority.lifecycle)
  );
}
const validGeneration = (generation: number) => Number.isSafeInteger(generation) && generation >= 0;
function validRecord(record: AutosaveRecord): boolean {
  return (
    !!record &&
    record.buffer instanceof ArrayBuffer &&
    record.buffer.byteLength > 0 &&
    !!record.metadata &&
    typeof record.metadata.fileName === 'string' &&
    typeof record.metadata.documentId === 'string' &&
    validGeneration(record.metadata.documentRevision) &&
    validGeneration(record.metadata.branchRevision)
  );
}
/** Whose row it is, in which format and at which generation: all that removing it has to know. */
function decodeEnvelope(value: unknown, authority: RecoveryAuthority): RecoveryResult<Row> {
  if (value === undefined) return refuse('missing');
  if (!value || typeof value !== 'object') return refuse('invalid-record');
  const row = value as Row;
  if (row.key !== authority.key || row.lifecycle !== authority.lifecycle) return refuse('foreign');
  // An unknown format or generation is kept for an explicit recovery of its own, never removed by guess.
  if (row.format !== 1 || !validGeneration(row.generation)) return refuse('invalid-record');
  return ok(row);
}
function decodeRow(value: unknown, authority: RecoveryAuthority): RecoveryResult<Row> {
  const envelope = decodeEnvelope(value, authority);
  if (envelope.status !== 'ok') return envelope;
  const row = envelope.value;
  if (row.kind === 'reserved' && row.generation === 0) return ok(row);
  if (row.kind === 'committed' && row.generation > 0 && validRecord(row.record)) return ok(row);
  return { status: 'refused', reason: 'invalid-record', generation: row.generation };
}

type TransactionWork<T> = (
  store: IDBObjectStore,
  finish: (result: RecoveryResult<T>) => void,
  abort: (cause: unknown) => void
) => void;

/**
 * Request success is provisional. Return the intended result only on complete;
 * an abort, even after a successful put/delete, is a storage error.
 */
function run<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  work: TransactionWork<T>
): Promise<RecoveryResult<T>> {
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeName, mode);
    } catch (cause) {
      resolve(storageError(cause));
      return;
    }
    let intended: RecoveryResult<T> | undefined;
    let failure: unknown;
    const abort = (cause: unknown) => {
      failure ??= cause ?? new Error('Recovery transaction failed');
      try {
        tx.abort();
      } catch {
        // Already aborting/finished: terminal transaction handlers settle.
      }
    };
    tx.oncomplete = () =>
      resolve(
        failure === undefined
          ? (intended ?? storageError(new Error('Recovery transaction did not decide')))
          : storageError(failure)
      );
    tx.onerror = (event) => {
      failure ??= tx.error ?? (event.target as IDBRequest | null)?.error ?? new Error('Recovery request failed');
      // Settle here too: a connection the browser force-closes can fire this and never `abort`. Nothing
      // calls preventDefault, so the transaction cannot commit after it.
      resolve(storageError(failure));
    };
    tx.onabort = () => resolve(storageError(failure ?? tx.error ?? new Error('Recovery transaction aborted')));
    try {
      work(
        tx.objectStore(storeName),
        (result) => {
          intended = result;
        },
        abort
      );
    } catch (cause) {
      abort(cause);
    }
  });
}

/**
 * Dormant storage adapter for the existing keyPath:'key' documents store.
 * No migration, legacy current mutation, provider activation or retry.
 *
 * issue/begin: one-shot in-memory capability, consumed even on failed add.
 * The caller must await successful begin before encoding. A close racing begin
 * must revoke local authority immediately, await begin, then discard the exact row.
 * This is not a security boundary against arbitrary same-origin database access.
 *
 * write borrows the producer's buffer until settlement; do not mutate/detach it.
 * Metadata is captured before opening the transaction; no codec work inside IDB.
 * A storage error does not imply the old committed snapshot is absent. Await a
 * write before discarding: a discard of the older generation is refused and the
 * newer row stays. No quota retry or deletion is automatic. Logical commit is not power-loss durability.
 */
export function createKeyedRecoveryStorage(db: IDBDatabase, storeName = 'documents') {
  const issued = new WeakSet<RecoveryAuthority>();

  function issue(): RecoveryAuthority {
    const authority = Object.freeze({ key: 'recovery:' + crypto.randomUUID(), lifecycle: crypto.randomUUID() });
    issued.add(authority);
    return authority;
  }

  function begin(authority: RecoveryAuthority): Promise<RecoveryResult<RecoverySnapshot>> {
    if (!validAuthority(authority) || !issued.delete(authority)) return Promise.resolve(refuse('unknown-creation'));
    const snapshot: RecoverySnapshot = { kind: 'reserved', generation: 0 };
    return run(db, storeName, 'readwrite', (store, finish) => {
      store.add({ ...authority, format: 1, ...snapshot } satisfies Row);
      finish(ok(snapshot));
    });
  }

  function compare<T>(
    authority: RecoveryAuthority,
    mode: IDBTransactionMode,
    expected: number | undefined,
    action: (store: IDBObjectStore, row: Row) => RecoveryResult<T>,
    decode = decodeRow
  ): Promise<RecoveryResult<T>> {
    if (!validAuthority(authority) || (expected !== undefined && !validGeneration(expected))) {
      return Promise.resolve(refuse('invalid-input'));
    }
    const address = { key: authority.key, lifecycle: authority.lifecycle };
    return run(db, storeName, mode, (store, finish, abort) => {
      const request = store.get(address.key);
      request.onsuccess = () => {
        try {
          const result = decode(request.result, address);
          if (result.status !== 'ok') {
            finish(result);
            return;
          }
          if (expected !== undefined && result.value.generation !== expected) {
            finish(refuse('stale-generation'));
            return;
          }
          // Synchronous action: the transaction is active only in this callback.
          finish(action(store, result.value));
        } catch (cause) {
          abort(cause);
        }
      };
    });
  }

  function read(authority: RecoveryAuthority): Promise<RecoveryResult<RecoverySnapshot>> {
    return compare<RecoverySnapshot>(authority, 'readonly', undefined, (_, row) =>
      ok(
        row.kind === 'reserved'
          ? { kind: 'reserved', generation: 0 }
          : { kind: 'committed', generation: row.generation, record: row.record }
      )
    );
  }

  function write(
    authority: RecoveryAuthority,
    expected: number,
    next: number,
    record: AutosaveRecord
  ): Promise<RecoveryResult<number>> {
    if (
      !validAuthority(authority) ||
      !validGeneration(expected) ||
      !validGeneration(next) ||
      next <= expected ||
      !validRecord(record)
    )
      return Promise.resolve(refuse('invalid-input'));
    let captured: AutosaveRecord;
    try {
      captured = { metadata: structuredClone(record.metadata), buffer: record.buffer };
    } catch (cause) {
      return Promise.resolve(storageError(cause));
    }
    return compare(authority, 'readwrite', expected, (store, row) => {
      if (!validRecord(captured)) return refuse('invalid-record');
      store.put({
        key: row.key,
        lifecycle: row.lifecycle,
        format: 1,
        kind: 'committed',
        generation: next,
        record: captured,
      } satisfies Row);
      return ok(next);
    });
  }

  function discard(authority: RecoveryAuthority, expected: number): Promise<RecoveryResult<number>> {
    if (!validGeneration(expected)) return Promise.resolve(refuse('invalid-input'));
    // The envelope alone, so a row whose payload no longer reads cannot hold its quota for good.
    return compare(
      authority,
      'readwrite',
      expected,
      (store, row) => {
        store.delete(row.key);
        return ok(row.generation);
      },
      decodeEnvelope
    );
  }

  return { issue, begin, read, write, discard };
}
