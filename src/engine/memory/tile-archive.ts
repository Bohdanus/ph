/**
 * Experimental asynchronous backing for the existing PH tile format.
 *
 * This deliberately does not implement ContentBacking: that interface has synchronous save().
 * A future eviction coordinator must await put() before marking a tile backed, then recheck
 * its identity, pins and revision before releasing the resident copy. Storage may be evicted
 * by the browser. The caller must retain a recoverable copy or explicitly accept that risk.
 */
import {
  CONTENT_HEADER_BYTES,
  DIGEST_BYTES,
  deserializeContent,
  serializeContent,
  type ContentId,
  type ExpectedContent,
  type TileContentMeta,
} from '../raster/content';

import { admitStorageWrite, type StorageAdmissionOptions } from './storage-admission.ts';

const DB_NAME = 'ph-experimental-tile-archive-v1';
const STORE = 'tiles';
// 256 × 256 pixels, at most 16 bytes per pixel, plus the canonical header and digest.
const MAX_TILE_BYTES = 256 * 256 * 16 + CONTENT_HEADER_BYTES + DIGEST_BYTES;

export class TileArchiveError extends Error {
  constructor(readonly code: 'invalid' | 'busy' | 'missing' | 'mismatch' | 'closed', message: string) {
    super(message);
    this.name = 'TileArchiveError';
  }
}

function checkId(id: string): asserts id is ContentId {
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new TileArchiveError('invalid', 'Invalid tile content ID');
}

function openTiles(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(DB_NAME, 1);
    let abandoned = false;
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onblocked = () => {
      abandoned = true;
      reject(new TileArchiveError('busy', 'Tile database upgrade is blocked'));
    };
    req.onerror = () => reject(req.error ?? new Error('Cannot open tile archive'));
    req.onsuccess = () => {
      if (abandoned) { req.result.close(); return; }
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
  });
}

/** Request success is provisional until the transaction completes. */
function tileTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  request: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let value: T;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error ?? new Error('Tile transaction aborted'));
    try {
      const req = request(tx.objectStore(STORE));
      req.onsuccess = () => { value = req.result; };
    } catch (error) {
      try { tx.abort(); } catch { /* transaction may already have ended */ }
      reject(error);
    }
  });
}

/**
 * One operation per instance bounds transient codec copies. The caller must reserve the
 * serialization/read/validation peak on the workspace ledger before calling. The archive
 * owns no resident raster and does not report disk bytes as available RAM.
 */
export class TileArchive {
  private busy = false;
  private closed = false;
  private constructor(private readonly db: IDBDatabase, private readonly storage: StorageAdmissionOptions) {}

  static async open(factory: IDBFactory = indexedDB, storage: StorageAdmissionOptions = {}): Promise<TileArchive> {
    return new TileArchive(await openTiles(factory), storage);
  }

  close(): void {
    this.closed = true;
    this.db.close();
  }

  private enter(): void {
    if (this.closed) throw new TileArchiveError('closed', 'Tile archive is closed');
    if (this.busy) throw new TileArchiveError('busy', 'Another tile operation is in progress');
    this.busy = true;
  }

  /**
   * Validate and snapshot synchronously before the first await. Repeated writes to the
   * same content ID are safe because the canonical bytes include meaning and dimensions.
   * Resolves only after commit. A quota or transaction failure leaves the caller's copy intact.
   */
  async put(meta: TileContentMeta, payload: Uint8Array): Promise<ContentId> {
    this.enter();
    try {
      if (!(payload instanceof Uint8Array) ||
          (typeof SharedArrayBuffer !== 'undefined' && payload.buffer instanceof SharedArrayBuffer)) {
        throw new TileArchiveError('invalid', 'Tile payload must be an unshared byte array');
      }
      if (payload.byteLength + CONTENT_HEADER_BYTES + DIGEST_BYTES > MAX_TILE_BYTES) {
        throw new TileArchiveError('invalid', 'Tile exceeds maximum encoded size');
      }
      const encoded = serializeContent(meta, payload);
      const { id } = deserializeContent(encoded);
      await admitStorageWrite(encoded.byteLength, this.storage);
      await tileTransaction(this.db, 'readwrite', (store) => store.put(encoded, id));
      return id;
    } finally {
      this.busy = false;
    }
  }

  /** Verify both the internal checksum and the requested content identity before returning pixels. */
  async get(id: ContentId, expected: ExpectedContent = {}): Promise<ReturnType<typeof deserializeContent>> {
    checkId(id);
    this.enter();
    try {
      const stored: unknown = await tileTransaction(this.db, 'readonly', (store) => store.get(id));
      if (stored === undefined) throw new TileArchiveError('missing', 'Tile is missing from storage');
      if (!(stored instanceof Uint8Array) || stored.byteLength > MAX_TILE_BYTES ||
          stored.byteLength < CONTENT_HEADER_BYTES + DIGEST_BYTES) {
        throw new TileArchiveError('invalid', 'Invalid stored tile size or type');
      }
      const decoded = deserializeContent(stored, expected);
      if (decoded.id !== id) throw new TileArchiveError('mismatch', 'Stored tile has a different content ID');
      return decoded;
    } finally {
      this.busy = false;
    }
  }
}
