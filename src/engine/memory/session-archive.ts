/**
 * Experimental immutable snapshot archive. This is separate from autosave and the tile store's
 * synchronous ContentBacking interface. No editor resources are released by this class.
 *
 * Each write stages bounded chunks under a fresh generation. A single IDB transaction publishes
 * the manifest and compares the previous head. Old generations remain readable. Crash-orphan
 * collection and explicit deletion require a separate cross-tab lease protocol.
 */
import { admitStorageWrite, type StorageAdmissionOptions } from './storage-admission.ts';

const CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS = 4096;
const DB_NAME = 'ph-experimental-session-archive-v1';
const STORES = ['chunks', 'manifests', 'heads'] as const;

export type ArchiveRef = Readonly<{
  sessionId: string;
  generation: string;
  bytes: number;
  chunks: number;
  chunkBytes: number;
}>;

type Chunk = { data: Blob; sha256: string };
export class ArchiveError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'missing' | 'corrupt' | 'cancelled' | 'busy' | 'closed', message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}

function checkRef(value: unknown): ArchiveRef {
  if (!value || typeof value !== 'object') throw new ArchiveError('corrupt', 'Invalid archive manifest');
  const r = value as ArchiveRef;
  if (!validId(r.sessionId) || !validId(r.generation) || !Number.isSafeInteger(r.bytes) ||
      r.bytes < 0 || r.chunkBytes !== CHUNK_BYTES || !Number.isSafeInteger(r.chunks) ||
      r.chunks < 0 || r.chunks > MAX_CHUNKS || r.chunks !== Math.ceil(r.bytes / CHUNK_BYTES)) {
    throw new ArchiveError('corrupt', 'Invalid archive manifest');
  }
  return Object.freeze({ sessionId: r.sessionId, generation: r.generation, bytes: r.bytes,
    chunks: r.chunks, chunkBytes: r.chunkBytes });
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ArchiveError('cancelled', 'Archive operation cancelled');
}

async function digest(blob: Blob, cryptoApi: Crypto): Promise<string> {
  const hash = await cryptoApi.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Resolve only on transaction completion. A successful request alone is insufficient. */
function transaction<T>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction, set: (value: T) => void, guard: (fn: () => void) => void) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(stores, mode);
    } catch (error) {
      reject(error);
      return;
    }
    let result: T;
    let failure: unknown;
    const guard = (fn: () => void) => {
      try { fn(); } catch (error) {
        failure = error;
        try { tx.abort(); } catch { reject(error); }
      }
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Archive transaction aborted'));
    // Request errors abort the transaction by default. Preserve the final abort error.
    guard(() => body(tx, (value) => { result = value; }, guard));
  });
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    let abandoned = false;
    request.onupgradeneeded = () => {
      for (const name of STORES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
      }
    };
    request.onblocked = () => {
      abandoned = true;
      reject(new ArchiveError('busy', 'Archive upgrade blocked by another tab'));
    };
    request.onerror = () => reject(request.error ?? new Error('Cannot open archive'));
    request.onsuccess = () => {
      if (abandoned) { request.result.close(); return; }
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
  });
}

/**
 * One instance allows one writer and one reader at a time. This bounds concurrent chunk buffers
 * per instance. The caller must also reserve serialization, digest, IDB clone and hydration peaks
 * on the workspace ledger. Browser-internal copies and quota cannot be inferred here.
 */
export class SessionArchive {
  private writing = false;
  private reading = false;
  private closed = false;
  private constructor(private readonly db: IDBDatabase, private readonly cryptoApi: Crypto, private readonly storage: StorageAdmissionOptions) {}

  static async open(
    factory: IDBFactory = indexedDB,
    cryptoApi: Crypto = crypto,
    storage: StorageAdmissionOptions = {}
  ): Promise<SessionArchive> {
    return new SessionArchive(await openDatabase(factory), cryptoApi, storage);
  }

  close(): void {
    this.closed = true;
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new ArchiveError('closed', 'Archive is closed');
  }

  async head(sessionId: string): Promise<ArchiveRef | null> {
    this.assertOpen();
    if (!validId(sessionId)) throw new ArchiveError('invalid', 'Invalid session ID');
    const value = await transaction<unknown>(this.db, ['heads'], 'readonly', (tx, set, guard) => {
      const req = tx.objectStore('heads').get(sessionId);
      req.onsuccess = () => guard(() => set(req.result));
    });
    if (value === undefined) return null;
    const ref = checkRef(value);
    if (ref.sessionId !== sessionId) throw new ArchiveError('corrupt', 'Head belongs to another session');
    return ref;
  }

  /**
   * expectedGeneration must be the head observed by the caller, or null for a new session.
   * Cancellation is checked before publication begins. Once the final transaction commits,
   * success is returned even if the signal was subsequently aborted.
   */
  async write(sessionId: string, expectedGeneration: string | null, data: Blob, signal?: AbortSignal): Promise<ArchiveRef> {
    this.assertOpen();
    if (!validId(sessionId) || (expectedGeneration !== null && !validId(expectedGeneration)) ||
        !(data instanceof Blob) || !Number.isSafeInteger(data.size) || data.size < 0 ||
        Math.ceil(data.size / CHUNK_BYTES) > MAX_CHUNKS) {
      throw new ArchiveError('invalid', 'Invalid snapshot or generation');
    }
    if (this.writing) throw new ArchiveError('busy', 'An archive write is already running');
    this.writing = true;
    let staged = 0;
    let ref: ArchiveRef | undefined;
    try {
      checkAbort(signal);
      await admitStorageWrite(data.size, this.storage);
      checkAbort(signal);
      ref = Object.freeze({ sessionId, generation: this.cryptoApi.randomUUID(), bytes: data.size,
        chunks: Math.ceil(data.size / CHUNK_BYTES), chunkBytes: CHUNK_BYTES });
      for (let i = 0; i < ref.chunks; i++) {
        checkAbort(signal);
        const part = data.slice(i * CHUNK_BYTES, Math.min(data.size, (i + 1) * CHUNK_BYTES));
        const sha256 = await digest(part, this.cryptoApi);
        checkAbort(signal);
        const key: IDBValidKey = [sessionId, ref.generation, i];
        await transaction<void>(this.db, ['chunks'], 'readwrite', (tx) => {
          tx.objectStore('chunks').add({ data: part, sha256 } satisfies Chunk, key);
        });
        staged++;
      }
      checkAbort(signal);
      const next = ref;
      await transaction<void>(this.db, ['heads', 'manifests'], 'readwrite', (tx, _set, guard) => {
        const heads = tx.objectStore('heads');
        const req = heads.get(sessionId);
        req.onsuccess = () => guard(() => {
          checkAbort(signal);
          const current = req.result === undefined ? null : checkRef(req.result);
          if (current && current.sessionId !== sessionId) throw new ArchiveError('corrupt', 'Invalid head');
          if ((current?.generation ?? null) !== expectedGeneration) {
            throw new ArchiveError('conflict', 'Another writer published this session');
          }
          tx.objectStore('manifests').add(next, [sessionId, next.generation]);
          heads.put(next, sessionId);
        });
      });
      return ref;
    } catch (error) {
      if (ref && staged > 0) {
        try {
          // Only this unpublished generation is removed. Bounded by MAX_CHUNKS.
          const generation = ref.generation;
          await transaction<void>(this.db, ['chunks'], 'readwrite', (tx) => {
            const chunks = tx.objectStore('chunks');
            for (let i = 0; i < staged; i++) chunks.delete([sessionId, generation, i]);
          });
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Archive write failed; orphan cleanup also failed');
        }
      }
      throw error;
    } finally {
      this.writing = false;
    }
  }

  /**
   * Read a committed generation one verified chunk at a time. Consumers must bound their own
   * retained chunks and reserve hydration memory before consuming. A missing chunk or checksum
   * mismatch fails the read. No partial result is published as an editable session.
   */
  async *read(ref: ArchiveRef, signal?: AbortSignal): AsyncGenerator<Blob, void, void> {
    this.assertOpen();
    const requested = checkRef(ref);
    if (this.reading) throw new ArchiveError('busy', 'An archive read is already running');
    this.reading = true;
    try {
      checkAbort(signal);
      const manifest = await transaction<unknown>(this.db, ['manifests'], 'readonly', (tx, set, guard) => {
        const req = tx.objectStore('manifests').get([requested.sessionId, requested.generation]);
        req.onsuccess = () => guard(() => set(req.result));
      });
      if (manifest === undefined) throw new ArchiveError('missing', 'Snapshot manifest is missing');
      const actual = checkRef(manifest);
      if (actual.sessionId !== requested.sessionId || actual.generation !== requested.generation ||
          actual.bytes !== requested.bytes) throw new ArchiveError('corrupt', 'Snapshot manifest mismatch');
      for (let i = 0; i < actual.chunks; i++) {
        checkAbort(signal);
        const raw = await transaction<unknown>(this.db, ['chunks'], 'readonly', (tx, set, guard) => {
          const req = tx.objectStore('chunks').get([actual.sessionId, actual.generation, i]);
          req.onsuccess = () => guard(() => set(req.result));
        });
        if (!raw || typeof raw !== 'object') throw new ArchiveError('missing', 'Snapshot chunk is missing');
        const chunk = raw as Chunk;
        const expected = Math.min(CHUNK_BYTES, actual.bytes - i * CHUNK_BYTES);
        if (!(chunk.data instanceof Blob) || chunk.data.size !== expected || typeof chunk.sha256 !== 'string' ||
            await digest(chunk.data, this.cryptoApi) !== chunk.sha256) {
          throw new ArchiveError('corrupt', 'Snapshot chunk failed integrity verification');
        }
        checkAbort(signal);
        yield chunk.data;
      }
    } finally {
      this.reading = false;
    }
  }
}
