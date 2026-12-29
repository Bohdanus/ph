import {
  CONTENT_HEADER_BYTES,
  DIGEST_BYTES,
  RasterStoreError,
  deserializeContent,
  parseContentMeta,
  payloadLength,
  serializeContent,
  type ContentId,
  type TileContentMeta,
} from '../raster/content';
import { toHex } from '../../util/sha256';
import { LedgerError } from './architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type HolderLease, type ReservingLedger } from './workspace-holder-lease.ts';

export type ArchivedTile = Readonly<ReturnType<typeof deserializeContent> & { lease: HolderLease }>;

function transactionResult<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  issue: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    let value: T;
    let failure: { cause: unknown } | undefined;
    tx.oncomplete = () => (failure ? reject(failure.cause) : resolve(value));
    tx.onabort = () =>
      reject(failure ? failure.cause : (tx.error ?? new DOMException('Tile transaction aborted', 'AbortError')));
    // A connection the browser force-closes can fire this and never `abort`. Nothing calls preventDefault, so the
    // transaction cannot commit after it.
    tx.onerror = (event) =>
      reject(
        failure
          ? failure.cause
          : (tx.error ??
              (event.target as IDBRequest | null)?.error ??
              new DOMException('Tile transaction failed', 'AbortError'))
      );
    try {
      const request = issue(tx.objectStore(storeName));
      request.onsuccess = () => {
        value = request.result;
      };
      request.onerror = () => {
        failure = { cause: request.error ?? new Error('Tile request failed') };
      };
    } catch (cause) {
      failure = { cause };
      try {
        tx.abort();
      } catch {
        reject(cause);
      }
    }
  });
}

const encodedLength = (bytes: number) => CONTENT_HEADER_BYTES + bytes + DIGEST_BYTES;

/**
 * One canonical tile per key in a caller-owned, Blob-only object store with out-of-line keys.
 * The caller owns the database connection, its resident source and its content-store pins.
 * Handles using the same workspace must share its ledger.
 */
export class TileArchive {
  private readonly db: IDBDatabase;
  private readonly storeName: string;
  private readonly ledger: ReservingLedger;

  constructor(db: IDBDatabase, storeName: string, ledger: ReservingLedger) {
    this.db = db;
    this.storeName = storeName;
    this.ledger = ledger;
  }

  /** Snapshot before yielding and resolve after commit. A failed operation leaves the source in the caller's hands. */
  async put(metaInput: TileContentMeta, payload: Uint8Array): Promise<ContentId> {
    const meta = parseContentMeta(metaInput);
    const bytes = payloadLength(meta);
    if (!(payload instanceof Uint8Array) || payload.byteLength !== bytes) {
      throw new RasterStoreError('length', `Tile payload must be a ${bytes}-byte Uint8Array`);
    }
    if (typeof SharedArrayBuffer !== 'undefined' && payload.buffer instanceof SharedArrayBuffer) {
      throw new RasterStoreError('shared-buffer', 'Tile payload must have an unshared buffer');
    }

    const grant = this.ledger.tryReserve(0, 2 * encodedLength(bytes));
    if (!grant.ok) throw new LedgerError(grant.code, grant.message, grant);
    try {
      const encoded = serializeContent(meta, payload);
      const id = `sha256:${toHex(encoded.subarray(encoded.length - DIGEST_BYTES))}` as ContentId;
      // serializeContent allocates an ArrayBuffer. The Blob takes its own immutable snapshot.
      const blob = new Blob([encoded as Uint8Array<ArrayBuffer>]);
      await transactionResult(this.db, this.storeName, 'readwrite', (store) => store.put(blob, id));
      return id;
    } finally {
      grant.reservation.fail();
    }
  }

  /** The returned lease holds the decoded payload's charge until the caller is done using it. */
  async get(id: ContentId, expected: TileContentMeta): Promise<ArchivedTile> {
    if (typeof id !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(id)) {
      throw new RasterStoreError('invalid-meta', 'Invalid tile content ID');
    }
    const meta = parseContentMeta(expected);
    const bytes = payloadLength(meta);
    const length = encodedLength(bytes);
    // Cover the Blob representation and its ArrayBuffer separately, plus the returned payload.
    const grant = reserveForHolder(this.ledger, bytes, 2 * length);
    if (!grant.ok) throw new LedgerError(grant.code, grant.message, grant);
    try {
      const tile = await this.readTile(id, meta, length);
      const result = grant.pending.acquire(tile.payload.buffer);
      if (!result.ok) throw new LedgerError(result.code, result.message, result);
      return { ...tile, lease: result.lease };
    } finally {
      if (grant.pending.state === 'pending') grant.pending.fail();
    }
  }

  private async readTile(id: ContentId, meta: TileContentMeta, length: number) {
    const stored: unknown = await transactionResult(this.db, this.storeName, 'readonly', (store) => store.get(id));
    if (stored === undefined) throw new RasterStoreError('unavailable', 'Tile is missing from the archive');
    if (!(stored instanceof Blob) || stored.size !== length) {
      throw new RasterStoreError('length', `Archived tile must be a ${length}-byte Blob`);
    }
    const tile = deserializeContent(new Uint8Array(await stored.arrayBuffer()), meta);
    if (tile.id !== id) throw new RasterStoreError('mismatch', 'Archived tile does not match the requested ID');
    return tile;
  }
}
