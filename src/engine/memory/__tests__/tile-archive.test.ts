import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINEAR_SRGB_WORKING } from '../../contracts/color';
import { contentIdOf, serializeContent, type ContentId, type TileContentMeta } from '../../raster/content';
import { WorkspaceMemoryLedger } from '../architecture-workspace-memory-ledger';
import { assessStorageWrite } from '../storage-admission';
import { TileArchive } from '../tile-archive';

const META = {
  semantic: 'color',
  format: 'rgba8-unorm',
  color: LINEAR_SRGB_WORKING,
  width: 1,
  height: 1,
} satisfies TileContentMeta;
const PIXELS = new Uint8Array([10, 20, 30, 255]);
const ENCODED = serializeContent(META, PIXELS);
const ID = contentIdOf(META, PIXELS);
const SCRATCH = 2 * ENCODED.byteLength;

beforeEach(() => vi.stubGlobal('Blob', NodeBlob));
afterEach(() => vi.unstubAllGlobals());

function controlledTransaction(readValue?: unknown) {
  const request = {
    result: readValue,
    error: null as DOMException | null,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
  };
  const store = { get: vi.fn(() => request), put: vi.fn((_blob: Blob, _id: ContentId) => request) };
  const tx = {
    error: null as DOMException | null,
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    objectStore: vi.fn(() => store),
    abort: vi.fn(),
  };
  const transaction = vi.fn(() => tx);
  return { db: { transaction } as unknown as IDBDatabase, transaction, tx, store, request };
}

const ready = (db: ReturnType<typeof controlledTransaction>) => {
  db.request.onsuccess?.();
  db.tx.oncomplete?.();
};

function open(ledgerBytes: number, stored?: unknown) {
  const db = controlledTransaction(stored);
  const ledger = new WorkspaceMemoryLedger(ledgerBytes);
  return { ...db, archive: new TileArchive(db.db, 'tiles', ledger), ledger };
}

const expectDrained = (ledger: WorkspaceMemoryLedger) =>
  expect(ledger.snapshot()).toMatchObject({
    liveBytes: 0,
    unmaterializedBytes: 0,
    headroomBytes: 0,
    openReservations: 0,
  });

function tileBlob(encoded = ENCODED) {
  return new Blob([new Uint8Array(encoded)]);
}

describe('storage estimate', () => {
  it('distinguishes exact fit, a one-byte shortfall and unknown capacity', () => {
    expect(assessStorageWrite(20, { quota: 100, usage: 80 })).toEqual({ status: 'fits', availableBytes: 20 });
    expect(assessStorageWrite(21, { quota: 100, usage: 80 })).toEqual({ status: 'short', availableBytes: 20 });
    expect(assessStorageWrite(0, { quota: 100, usage: 100 })).toEqual({ status: 'fits', availableBytes: 0 });
    expect(assessStorageWrite(1)).toEqual({ status: 'unknown' });
    expect(assessStorageWrite(1, { quota: 100, usage: 101 })).toEqual({ status: 'unknown' });
    expect(assessStorageWrite(1, { quota: Infinity, usage: 0 })).toEqual({ status: 'unknown' });
    expect(() => assessStorageWrite(-1)).toThrow();
  });
});

describe('bounded tile archive', () => {
  it('snapshots bytes before yielding and holds the reservation until completion', async () => {
    const db = open(SCRATCH);
    const payload = PIXELS.slice();
    const committed = vi.fn();
    const result = db.archive.put(META, payload).then(committed);
    payload[0] = 77;
    db.request.onsuccess?.();
    await Promise.resolve();
    expect(committed).not.toHaveBeenCalled();
    expect(db.ledger.snapshot().headroomBytes).toBe(SCRATCH);
    const [[blob, key]] = db.store.put.mock.calls;
    expect(key).toBe(ID);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(ENCODED);
    db.tx.oncomplete?.();
    await result;
    expect(committed).toHaveBeenCalledExactlyOnceWith(ID);
    expectDrained(db.ledger);
  });

  it('refuses before starting a transaction for one extra payload byte or a one-byte budget shortfall', async () => {
    const db = open(SCRATCH - 1);
    await expect(db.archive.put(META, new Uint8Array(5))).rejects.toMatchObject({ code: 'length' });
    await expect(db.archive.put(META, PIXELS)).rejects.toMatchObject({ code: 'over-budget', needed: SCRATCH });
    await expect(db.archive.get(ID, META)).rejects.toMatchObject({ code: 'over-budget' });
    await expect(db.archive.get('bad-id' as ContentId, META)).rejects.toMatchObject({ code: 'invalid-meta' });
    expect(db.transaction).not.toHaveBeenCalled();
    expectDrained(db.ledger);
  });

  it('refuses shared bytes before entering IndexedDB', async () => {
    const db = open(SCRATCH);
    const shared = new Uint8Array(new SharedArrayBuffer(PIXELS.length));
    await expect(db.archive.put(META, shared)).rejects.toMatchObject({ code: 'shared-buffer' });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('rejects request success followed by abort and returns temporary charge', async () => {
    const db = open(SCRATCH);
    const result = db.archive.put(META, PIXELS);
    db.request.onsuccess?.();
    db.tx.onabort?.();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expectDrained(db.ledger);
  });

  it('keeps the original quota error and charge until the aborted transaction ends', async () => {
    const db = open(SCRATCH);
    const quota = new DOMException('storage is full', 'QuotaExceededError');
    db.store.put.mockImplementationOnce(() => {
      throw quota;
    });
    const result = db.archive.put(META, PIXELS);
    expect(db.tx.abort).toHaveBeenCalledOnce();
    expect(db.ledger.snapshot().headroomBytes).toBe(SCRATCH);
    db.tx.onabort?.();
    await expect(result).rejects.toBe(quota);
    expectDrained(db.ledger);
  });

  it('preserves the request error when IndexedDB aborts a failed write', async () => {
    const db = open(SCRATCH);
    const result = db.archive.put(META, PIXELS);
    const quota = new DOMException('storage is full', 'QuotaExceededError');
    db.request.error = quota;
    db.request.onerror?.();
    expect(db.ledger.snapshot().headroomBytes).toBe(SCRATCH);
    db.tx.onabort?.();
    await expect(result).rejects.toBe(quota);
    expectDrained(db.ledger);
  });

  it('refuses an oversized Blob before reading bytes, even though its key is valid', async () => {
    const oversized = new Blob([new Uint8Array(ENCODED.length + 1)]);
    const read = vi.spyOn(oversized, 'arrayBuffer');
    const db = open(SCRATCH + PIXELS.length, oversized);
    const result = db.archive.get(ID, META);
    ready(db);
    await expect(result).rejects.toMatchObject({ code: 'length' });
    expect(read).not.toHaveBeenCalled();
    expectDrained(db.ledger);
  });

  it('rejects valid content under the wrong key and validates expected semantics', async () => {
    const db = open(SCRATCH + PIXELS.length, tileBlob());
    const wrongKey = contentIdOf(META, new Uint8Array([11, 20, 30, 255]));
    const keyRead = db.archive.get(wrongKey, META);
    ready(db);
    await expect(keyRead).rejects.toMatchObject({ code: 'mismatch', message: expect.stringContaining('requested ID') });
    const metaRead = db.archive.get(ID, { ...META, semantic: 'mask' });
    ready(db);
    await expect(metaRead).rejects.toMatchObject({ code: 'mismatch', message: expect.stringContaining('semantic') });
    expectDrained(db.ledger);
  });

  it('releases read charge when the content checksum is corrupt', async () => {
    const corrupt = ENCODED.slice();
    corrupt[corrupt.length - 1] ^= 1;
    const db = open(SCRATCH + PIXELS.length, tileBlob(corrupt));
    const result = db.archive.get(ID, META);
    ready(db);
    await expect(result).rejects.toMatchObject({ code: 'checksum' });
    expectDrained(db.ledger);
  });

  it('charges temporary work across handles, then retains only the decoded payload lease', async () => {
    const db = open(SCRATCH + PIXELS.length, tileBlob());
    const other = new TileArchive(db.db, 'tiles', db.ledger);
    const result = db.archive.get(ID, META);
    await expect(other.put(META, PIXELS)).rejects.toMatchObject({ code: 'over-budget' });
    expect(db.transaction).toHaveBeenCalledOnce();
    ready(db);
    const decoded = await result;
    expect(decoded.payload).toEqual(PIXELS);
    expect(db.ledger.snapshot()).toMatchObject({ liveBytes: PIXELS.length, headroomBytes: 0, openReservations: 0 });
    decoded.lease.release();
    decoded.lease.release();
    expectDrained(db.ledger);
  });

  it('returns the grant if the caller has closed the database', async () => {
    const db = open(SCRATCH + PIXELS.length);
    const closed = new DOMException('connection is closed', 'InvalidStateError');
    db.transaction.mockImplementation(() => {
      throw closed;
    });
    await expect(db.archive.get(ID, META)).rejects.toBe(closed);
    await expect(db.archive.put(META, PIXELS)).rejects.toBe(closed);
    expectDrained(db.ledger);
  });
});
