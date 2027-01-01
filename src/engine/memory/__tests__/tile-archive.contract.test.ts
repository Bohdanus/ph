/**
 * Contract of the tile archive, one behaviour per test, over the same IndexedDB, Blob and ledger doubles as the sweep:
 * what is refused before a charge or a transaction, what each call reserves (exact bytes, exact edges), which
 * transaction it opens, how every failure path hands its charge back, what a lease holds, and the storage estimate.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RasterStoreError } from '../../raster/content';
import { LedgerError } from '../architecture-workspace-memory-ledger';
import { assessStorageWrite } from '../storage-admission';
import { TileArchive } from '../tile-archive';
import {
  CountingLedger,
  FakeBlob,
  FakeIdb,
  FaultyBlob,
  dom,
  refEncode,
  refEncodedLength,
  refId,
  refPayloadLength,
  type LedgerFault,
  type RefMeta,
  type TxFault,
} from './tile-archive-idb.harness';

const LINEAR = {
  version: 1,
  primaries: 'srgb',
  transfer: 'linear',
  premultiplied: false,
  zeroAlpha: 'preserve-rgb',
} as const;
const PIXEL: RefMeta = { semantic: 'color', format: 'rgba8-unorm', color: LINEAR, width: 1, height: 1 };
const WIDE: RefMeta = { semantic: 'color', format: 'rgba16-unorm', color: LINEAR, width: 4, height: 4 };
const FLOAT: RefMeta = { semantic: 'color', format: 'rgba32f', color: LINEAR, width: 1, height: 1 };

const bytesOf = (meta: RefMeta, seed = 1) =>
  Uint8Array.from({ length: refPayloadLength(meta) }, (_, at) => (at * 7 + seed) & 255);
const encoded = (meta: RefMeta, payload: Uint8Array) => refEncode(meta, payload);
const putNeed = (meta: RefMeta) => 2 * refEncodedLength(meta);
const getFinal = (meta: RefMeta) => refPayloadLength(meta);
const getNeed = (meta: RefMeta) => getFinal(meta) + 2 * refEncodedLength(meta);
const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

beforeEach(() => {
  vi.stubGlobal('Blob', FakeBlob);
  FakeBlob.reads = 0;
});
afterEach(() => vi.unstubAllGlobals());

function open(
  budget: number,
  options: { store?: string; tx?: (ordinal: number) => TxFault; ledger?: (ordinal: number) => LedgerFault } = {}
) {
  const store = options.store ?? 'tiles';
  const idb = new FakeIdb(store, options.tx);
  const ledger = new CountingLedger(budget, options.ledger);
  return { idb, ledger, archive: new TileArchive(idb.db, store, ledger) };
}
type Session = ReturnType<typeof open>;

/** Runs every step the double has, in order, until it is idle. */
async function run({ idb }: Session) {
  await turn();
  for (let guard = 0; idb.runnable() > 0 && guard < 100; guard++) {
    idb.step(0);
    await turn();
  }
}

/** Settles a call after running the double and reports how it ended. */
async function outcome(session: Session, call: Promise<unknown>) {
  const result: { ok?: unknown; error?: unknown; done: boolean } = { done: false };
  void call.then(
    (ok) => Object.assign(result, { ok, done: true }),
    (error: unknown) => Object.assign(result, { error, done: true })
  );
  await run(session);
  return result;
}

/** Runs a call that must be refused to its end on the double, so that a call wrongly let through fails fast. */
async function refused(session: Session, call: Promise<unknown>) {
  const done = await outcome(session, call);
  expect(done.error, 'the call should have been refused').toBeDefined();
  return expect(done.error);
}

const drained = (session: Session) => {
  session.ledger.inner.assertConsistent();
  expect(session.ledger.inner.snapshot()).toMatchObject({
    liveBytes: 0,
    unmaterializedBytes: 0,
    headroomBytes: 0,
    openReservations: 0,
    cancelledBytes: 0,
  });
  for (const log of session.ledger.reservations) {
    // Settled once: given back by `fail`, or turned into the lease's holder by a materialization that took effect.
    expect(log.fail + (log.inner.state === 'materialized' ? 1 : 0)).toBe(1);
    expect(['failed', 'materialized']).toContain(log.inner.state);
    expect(log.cancel + log.drain).toBe(0);
  }
};

const seed = (session: Session, meta: RefMeta, payload = bytesOf(meta)) => {
  const bytes = encoded(meta, payload);
  const id = refId(bytes);
  session.idb.data.set(id, new FakeBlob([bytes]));
  return { id, bytes, payload };
};

describe('what is refused before a charge or a transaction', () => {
  const MALFORMED_IDS: [string, unknown][] = [
    ['empty', ''],
    ['no digest', 'sha256:'],
    ['upper case hex', 'sha256:' + 'A'.repeat(64)],
    ['63 digits', 'sha256:' + 'a'.repeat(63)],
    ['65 digits', 'sha256:' + 'a'.repeat(65)],
    ['trailing character', 'sha256:' + 'a'.repeat(64) + 'x'],
    ['trailing line break', 'sha256:' + 'a'.repeat(64) + '\n'],
    ['leading space', ' sha256:' + 'a'.repeat(64)],
    ['non hex digit', 'sha256:' + 'g'.repeat(64)],
    ['other algorithm', 'sha1:' + 'a'.repeat(64)],
    ['upper case prefix', 'SHA256:' + 'a'.repeat(64)],
    ['a number', 7],
    ['null', null],
    ['undefined', undefined],
    ['a String object that prints as a valid ID', new String('sha256:' + 'a'.repeat(64))],
    ['an array that prints as a valid ID', ['sha256:' + 'a'.repeat(64)]],
  ];
  it.each(MALFORMED_IDS)('get refuses %s as invalid-meta and opens nothing', async (_name, id) => {
    const session = open(1_000_000);
    (await refused(session, session.archive.get(id as never, PIXEL))).toMatchObject({ code: 'invalid-meta' });
    expect(session.idb.txs).toHaveLength(0);
    expect(session.ledger.tryReserveCalls).toBe(0);
  });

  const BAD_META: [string, unknown][] = [
    ['width 0', { ...PIXEL, width: 0 }],
    ['width 257', { ...PIXEL, width: 257 }],
    ['height 1.5', { ...PIXEL, height: 1.5 }],
    ['height NaN', { ...PIXEL, height: Number.NaN }],
    ['width as text', { ...PIXEL, width: '1' }],
    ['unknown format', { ...PIXEL, format: 'rgba8' }],
    ['unknown semantic', { ...PIXEL, semantic: 'depth' }],
    ['no colour descriptor', { ...PIXEL, color: undefined }],
    ['colour descriptor version 2', { ...PIXEL, color: { ...LINEAR, version: 2 } }],
    ['null', null],
    ['a number', 5],
  ];
  it.each(BAD_META)('put and get refuse %s as invalid-meta and charge nothing', async (_name, meta) => {
    const session = open(1_000_000);
    const id = refId(encoded(PIXEL, bytesOf(PIXEL)));
    (await refused(session, session.archive.put(meta as never, bytesOf(PIXEL)))).toMatchObject({
      code: 'invalid-meta',
    });
    (await refused(session, session.archive.get(id as never, meta as never))).toMatchObject({ code: 'invalid-meta' });
    expect(session.idb.txs).toHaveLength(0);
    expect(session.ledger.tryReserveCalls).toBe(0);
  });

  it('refuses a payload of the wrong type or length, or one on a shared buffer, before any charge', async () => {
    const session = open(1_000_000);
    const good = bytesOf(PIXEL);
    for (const payload of [good.slice(1), new Uint8Array(5), good.buffer.slice(0), new Uint16Array(2), [1, 2, 3, 4]]) {
      (await refused(session, session.archive.put(PIXEL, payload as never))).toMatchObject({ code: 'length' });
    }
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    (await refused(session, session.archive.put(PIXEL, shared))).toMatchObject({ code: 'shared-buffer' });
    expect(session.idb.txs).toHaveLength(0);
    expect(session.ledger.tryReserveCalls).toBe(0);
  });
});

describe('what a call reserves', () => {
  it('put holds exactly twice the canonical length and nothing that stays', async () => {
    const session = open(putNeed(WIDE));
    const call = session.archive.put(WIDE, bytesOf(WIDE));
    expect(session.ledger.reservations).toHaveLength(1);
    expect(session.ledger.reservations[0]).toMatchObject({ finalBytes: 0, peakExtraBytes: putNeed(WIDE) });
    expect(session.ledger.inner.snapshot()).toMatchObject({ headroomBytes: putNeed(WIDE), availableBytes: 0 });
    expect((await outcome(session, call)).ok).toBe(refId(encoded(WIDE, bytesOf(WIDE))));
    drained(session);
  });

  it('put refuses one byte short, naming what it needed and what was left, and opens no transaction', async () => {
    const session = open(putNeed(WIDE) - 1);
    (await refused(session, session.archive.put(WIDE, bytesOf(WIDE)))).toMatchObject({
      name: 'LedgerError',
      code: 'over-budget',
      needed: putNeed(WIDE),
      available: putNeed(WIDE) - 1,
    });
    expect(session.idb.txs).toHaveLength(0);
    drained(session);
  });

  it('get holds the decoded bytes and twice the canonical length, and refuses one byte short with the numbers', async () => {
    const exact = open(getNeed(WIDE));
    const { id } = seed(exact, WIDE);
    const call = exact.archive.get(id as never, WIDE);
    expect(exact.ledger.reservations[0]).toMatchObject({
      finalBytes: getFinal(WIDE),
      peakExtraBytes: 2 * refEncodedLength(WIDE),
    });
    const got = await outcome(exact, call);
    expect(got.error).toBeUndefined();
    (got.ok as { lease: { release(): void } }).lease.release();
    drained(exact);

    const short = open(getNeed(WIDE) - 1);
    const stored = seed(short, WIDE);
    (await refused(short, short.archive.get(stored.id as never, WIDE))).toMatchObject({
      name: 'LedgerError',
      code: 'over-budget',
      needed: getNeed(WIDE),
      available: getNeed(WIDE) - 1,
    });
    expect(short.idb.txs).toHaveLength(0);
    drained(short);
  });

  it('put reserves before it validates samples or serializes: an invalid float tile on a spent budget is over-budget', async () => {
    const bad = new Uint8Array(refPayloadLength(FLOAT));
    new DataView(bad.buffer).setFloat32(0, Number.NaN, true);
    const spent = open(0);
    (await refused(spent, spent.archive.put(FLOAT, bad))).toMatchObject({ code: 'over-budget' });
    const enough = open(putNeed(FLOAT));
    (await refused(enough, enough.archive.put(FLOAT, bad))).toMatchObject({ code: 'non-finite' });
    expect(enough.ledger.reservations).toHaveLength(1);
    expect(enough.idb.txs).toHaveLength(0);
    drained(enough);
    const alpha = new Uint8Array(refPayloadLength(FLOAT));
    new DataView(alpha.buffer).setFloat32(12, 2, true);
    (await refused(enough, enough.archive.put(FLOAT, alpha))).toMatchObject({ code: 'alpha-range' });
    drained(enough);
  });

  it('hands over a ledger refusal unchanged, whatever its code, and a ledger defect as the very error', async () => {
    for (const code of ['metadata-limit', 'invalid-size', 'overflow'] as const) {
      const session = open(1_000_000, { ledger: () => ({ kind: 'refuse', code, message: `refused ${code}` }) });
      const { id } = seed(session, PIXEL);
      (await refused(session, session.archive.put(PIXEL, bytesOf(PIXEL)))).toSatisfy(
        (error: unknown) => error instanceof LedgerError && error.code === code && error.message === `refused ${code}`
      );
      (await refused(session, session.archive.get(id as never, PIXEL))).toSatisfy(
        (error: unknown) => error instanceof LedgerError && error.code === code && error.message === `refused ${code}`
      );
      expect(session.idb.txs).toHaveLength(0);
    }
    const defect = new Error('ledger defect');
    const broken = open(1_000_000, { ledger: () => ({ kind: 'throws', error: defect }) });
    const { id } = seed(broken, PIXEL);
    (await refused(broken, broken.archive.put(PIXEL, bytesOf(PIXEL)))).toBe(defect);
    (await refused(broken, broken.archive.get(id as never, PIXEL))).toBe(defect);
    expect(broken.idb.txs).toHaveLength(0);
  });

  it('gives the reservation back when the grant cannot be materialized', async () => {
    const declined = open(1_000_000, { ledger: () => ({ kind: 'materialize-refuses', code: 'metadata-limit' }) });
    const { id } = seed(declined, PIXEL);
    const first = await outcome(declined, declined.archive.get(id as never, PIXEL));
    expect(first.error).toMatchObject({ name: 'LedgerError', code: 'metadata-limit' });
    drained(declined);
    expect(declined.ledger.reservations[0]).toMatchObject({ materialize: 1, fail: 1 });

    const defect = new Error('materialize defect');
    const broken = open(1_000_000, { ledger: () => ({ kind: 'materialize-throws', error: defect }) });
    const stored = seed(broken, PIXEL);
    const second = await outcome(broken, broken.archive.get(stored.id as never, PIXEL));
    expect(second.error).toBe(defect);
    drained(broken);
  });
});

describe('the largest tile', () => {
  const HUGE: RefMeta = { semantic: 'color', format: 'rgba32f', color: LINEAR, width: 256, height: 256 };
  it('is admitted at exactly its need, refused one byte below it, and read back at exactly its need', async () => {
    const payload = new Uint8Array(refPayloadLength(HUGE)); // zero samples are valid floats
    const canonical = 21 + 256 * 256 * 16 + 32;
    expect(putNeed(HUGE)).toBe(2 * canonical);
    expect(getNeed(HUGE)).toBe(256 * 256 * 16 + 2 * canonical);
    const short = open(putNeed(HUGE) - 1);
    (await refused(short, short.archive.put(HUGE, payload))).toMatchObject({
      code: 'over-budget',
      needed: putNeed(HUGE),
      available: putNeed(HUGE) - 1,
    });
    const exact = open(putNeed(HUGE));
    const written = await outcome(exact, exact.archive.put(HUGE, payload));
    expect(written.ok).toBe(refId(encoded(HUGE, payload)));
    drained(exact);
    const read = open(getNeed(HUGE));
    const { id } = seed(read, HUGE, payload);
    const got = await outcome(read, read.archive.get(id as never, HUGE));
    expect(got.error).toBeUndefined();
    expect((got.ok as { payload: Uint8Array }).payload).toHaveLength(256 * 256 * 16);
    (got.ok as { lease: { release(): void } }).lease.release();
    drained(read);
  });
});

describe('which transaction a call opens', () => {
  it('reads in a read-only and writes in a read-write transaction on the named store, and a repeated put succeeds', async () => {
    const session = open(1_000_000, { store: 'archive-tiles' });
    const payload = bytesOf(PIXEL);
    const first = await outcome(session, session.archive.put(PIXEL, payload));
    const again = await outcome(session, session.archive.put(PIXEL, payload));
    expect(first.error ?? again.error).toBeUndefined();
    expect(again.ok).toBe(first.ok);
    const read = await outcome(session, session.archive.get(first.ok as never, PIXEL));
    expect(read.error).toBeUndefined();
    expect(session.idb.txs.map((tx) => [tx.mode, tx.storeName, tx.method])).toEqual([
      ['readwrite', 'archive-tiles', 'put'],
      ['readwrite', 'archive-tiles', 'put'],
      ['readonly', 'archive-tiles', 'get'],
    ]);
    (read.ok as { lease: { release(): void } }).lease.release();
    drained(session);
  });

  it('opens a transaction as the call is made: a get made before a put misses it, one made after sees it', async () => {
    const session = open(1_000_000);
    const payload = bytesOf(PIXEL);
    const id = refId(encoded(PIXEL, payload));
    const before = session.archive.get(id as never, PIXEL);
    const write = session.archive.put(PIXEL, payload);
    const after = session.archive.get(id as never, PIXEL);
    expect(session.idb.txs.map((tx) => tx.method)).toEqual(['get', 'put', 'get']);
    const [missed, wrote, seen] = await Promise.all([
      outcome(session, before),
      outcome(session, write),
      outcome(session, after),
    ]);
    expect(missed.error).toMatchObject({ code: 'unavailable' });
    expect(wrote.ok).toBe(id);
    expect((seen.ok as { payload: Uint8Array }).payload).toEqual(payload);
    (seen.ok as { lease: { release(): void } }).lease.release();
    drained(session);
  });

  it('snapshots the bytes and the meta before it yields', async () => {
    const session = open(1_000_000);
    const payload = bytesOf(PIXEL);
    const meta = { ...PIXEL };
    const call = session.archive.put(meta, payload);
    const original = encoded(PIXEL, bytesOf(PIXEL));
    payload.fill(0xaa);
    meta.width = 99;
    meta.semantic = 'mask';
    const done = await outcome(session, call);
    expect(done.ok).toBe(refId(original));
    const stored = session.idb.data.get(refId(original)) as FakeBlob;
    expect(stored.contents()).toEqual(original);
    drained(session);
  });

  it('resolves a put only after its transaction completed', async () => {
    const session = open(1_000_000);
    const settled = vi.fn();
    void session.archive.put(PIXEL, bytesOf(PIXEL)).then(settled, settled);
    await turn();
    session.idb.step(0); // the request succeeds
    await turn();
    expect(settled).not.toHaveBeenCalled();
    expect(session.ledger.inner.snapshot().headroomBytes).toBe(putNeed(PIXEL));
    session.idb.step(0); // the commit starts
    await turn();
    expect(settled).not.toHaveBeenCalled();
    session.idb.step(0); // complete
    await turn();
    expect(settled).toHaveBeenCalledExactlyOnceWith(refId(encoded(PIXEL, bytesOf(PIXEL))));
    drained(session);
  });
});

describe('how every failure path ends', () => {
  const quota = dom('QuotaExceededError', 'storage is full');
  const faults: [string, TxFault, (error: unknown) => void][] = [
    ['a transaction that throws', { kind: 'transaction-throws', error: quota }, (error) => expect(error).toBe(quota)],
    [
      'an object store that throws',
      { kind: 'object-store-throws', error: quota },
      (error) => expect(error).toBe(quota),
    ],
    [
      'a request that throws and an abort that throws too',
      { kind: 'request-throws', error: quota, abortThrows: true },
      (error) => expect(error).toBe(quota),
    ],
    [
      'a request that throws',
      { kind: 'request-throws', error: quota, abortThrows: false },
      (error) => expect(error).toBe(quota),
    ],
    [
      'a request error',
      { kind: 'request-error', error: quota, prevented: false },
      (error) => expect(error).toBe(quota),
    ],
    [
      'a request error that a database handler cancels, so that the transaction completes',
      { kind: 'request-error', error: quota, prevented: true },
      (error) => expect(error).toBe(quota),
    ],
    [
      'a request error with no error object',
      { kind: 'request-error', error: null, prevented: false },
      (error) => expect(error).toMatchObject({ message: 'Tile request failed' }),
    ],
    [
      'a success followed by an explicit abort',
      { kind: 'abort-after-success' },
      (error) => expect(error).toMatchObject({ name: 'AbortError', message: 'Tile transaction aborted' }),
    ],
    ['a commit that fails', { kind: 'commit-error', error: quota }, (error) => expect(error).toBe(quota)],
  ];
  it.each(faults)(
    'a put with %s rejects with that error, stores nothing and returns its charge',
    async (_name, fault, check) => {
      const session = open(1_000_000, { tx: () => fault });
      const done = await outcome(session, session.archive.put(PIXEL, bytesOf(PIXEL)));
      expect(done.done).toBe(true);
      check(done.error);
      expect(session.idb.data.size).toBe(0);
      // A failure that leaves the transaction open must still end it by an abort: nothing is committed on the way out.
      if (fault.kind === 'object-store-throws' || (fault.kind === 'request-throws' && !fault.abortThrows)) {
        expect(session.idb.txs[0].outcome).toBe('abort');
      }
      drained(session);
    }
  );
  it.each(faults)('a get with %s rejects with that error and returns its charge', async (_name, fault, check) => {
    const session = open(1_000_000, { tx: () => fault });
    const { id } = seed(session, PIXEL);
    const done = await outcome(session, session.archive.get(id as never, PIXEL));
    expect(done.done).toBe(true);
    check(done.error);
    drained(session);
  });

  it('keeps the first terminal event: a late abort after complete and a late complete after an abort change nothing', async () => {
    const completed = open(1_000_000, { tx: () => ({ kind: 'none', late: true }) });
    const done = await outcome(completed, completed.archive.put(PIXEL, bytesOf(PIXEL)));
    expect(done.ok).toBe(refId(encoded(PIXEL, bytesOf(PIXEL))));
    drained(completed);
    const aborted = open(1_000_000, { tx: () => ({ kind: 'commit-error', error: quota, late: true }) });
    const failed = await outcome(aborted, aborted.archive.put(PIXEL, bytesOf(PIXEL)));
    expect(failed.error).toBe(quota);
    drained(aborted);
  });

  it('a read that the browser cannot serve returns its charge and says why', async () => {
    const session = open(1_000_000);
    const stored = bytesOf(PIXEL);
    const id = refId(encoded(PIXEL, stored));
    const gone = dom('NotReadableError', 'the file is gone');
    session.idb.data.set(id, new FaultyBlob(refEncodedLength(PIXEL), { reject: gone }));
    expect((await outcome(session, session.archive.get(id as never, PIXEL))).error).toBe(gone);
    const good = encoded(PIXEL, stored);
    for (const returns of [
      good.slice(0, good.length - 1),
      new Uint8Array([...good, 0]),
      good.slice(0, 5),
      new Uint8Array(0),
    ]) {
      session.idb.data.set(id, new FaultyBlob(refEncodedLength(PIXEL), { returns }));
      expect((await outcome(session, session.archive.get(id as never, PIXEL))).error).toMatchObject({ code: 'length' });
    }
    drained(session);
  });
});

describe('what a stored value must be before it is read', () => {
  const tile = () => {
    const bytes = encoded(PIXEL, bytesOf(PIXEL));
    return { bytes, id: refId(bytes) };
  };
  const short = () => tile().bytes.slice(1);
  const long = () => new Uint8Array([...tile().bytes, 0]);
  const VALUES: [string, () => unknown][] = [
    ['one byte too many', () => new FakeBlob([long()])],
    ['one byte too few', () => new FakeBlob([short()])],
    ['an empty Blob', () => new FakeBlob([])],
    ['a Blob of a much larger size', () => new FakeBlob([new Uint8Array(100_000)])],
    ['null', () => null],
    ['a number', () => 7],
    ['text', () => 'sha'],
    ['a Uint8Array with the right bytes', () => tile().bytes],
    ['an ArrayBuffer with the right bytes', () => tile().bytes.slice().buffer],
    ['a plain object that claims the right size', () => ({ size: tile().bytes.length })],
  ];
  it.each(VALUES)('refuses %s as length and never reads it', async (_name, make) => {
    const session = open(1_000_000);
    const { id } = tile();
    session.idb.data.set(id, make());
    const done = await outcome(session, session.archive.get(id as never, PIXEL));
    expect(done.error).toBeInstanceOf(RasterStoreError);
    expect(done.error).toMatchObject({ code: 'length' });
    expect(FakeBlob.reads).toBe(0);
    drained(session);
  });

  it('says unavailable for a missing key, mismatch for another tile under the key and checksum for flipped bytes', async () => {
    const session = open(1_000_000);
    const { id, bytes } = tile();
    expect((await outcome(session, session.archive.get(id as never, PIXEL))).error).toMatchObject({
      code: 'unavailable',
    });
    const other = encoded(PIXEL, bytesOf(PIXEL, 9));
    session.idb.data.set(id, new FakeBlob([other]));
    expect((await outcome(session, session.archive.get(id as never, PIXEL))).error).toMatchObject({ code: 'mismatch' });
    const flipped = bytes.slice();
    flipped[bytes.length - 1] ^= 1;
    session.idb.data.set(id, new FakeBlob([flipped]));
    expect((await outcome(session, session.archive.get(id as never, PIXEL))).error).toMatchObject({ code: 'checksum' });
    const meaning = { ...PIXEL, semantic: 'mask' } as const;
    session.idb.data.set(id, new FakeBlob([bytes]));
    expect((await outcome(session, session.archive.get(id as never, meaning))).error).toMatchObject({
      code: 'mismatch',
    });
    drained(session);
  });
});

describe('what a lease holds', () => {
  it('gives each read its own charge and buffer, so two reads of one tile cost twice and release one at a time', async () => {
    const session = open(1_000_000);
    const { id, payload } = seed(session, PIXEL);
    const first = session.archive.get(id as never, PIXEL);
    const second = session.archive.get(id as never, PIXEL);
    await run(session);
    const [a, b] = await Promise.all([first, second]);
    expect(a.payload).toEqual(payload);
    expect(b.payload).toEqual(payload);
    expect(a.payload.buffer).not.toBe(b.payload.buffer);
    expect(a.lease.bytes).toBe(payload.length);
    expect(session.ledger.inner.snapshot()).toMatchObject({
      liveBytes: 2 * payload.length,
      liveAllocations: 2,
      headroomBytes: 0,
    });
    a.lease.release();
    a.lease.release();
    expect(session.ledger.inner.snapshot().liveBytes).toBe(payload.length);
    b.lease.release();
    drained(session);
  });

  it('returns the decoded tile with its meta, ID and a lease, and nothing else', async () => {
    const session = open(1_000_000);
    const { id, payload } = seed(session, WIDE);
    const done = await outcome(session, session.archive.get(id as never, WIDE));
    const tile = done.ok as {
      meta: RefMeta;
      payload: Uint8Array;
      id: string;
      lease: { bytes: number; release(): void };
    };
    expect(Object.keys(tile).sort()).toEqual(['id', 'lease', 'meta', 'payload']);
    expect(tile.id).toBe(id);
    expect(tile.payload).toEqual(payload);
    expect(tile.meta).toMatchObject({ semantic: 'color', format: 'rgba16-unorm', width: 4, height: 4 });
    expect(tile.lease.bytes).toBe(payload.length);
    tile.lease.release();
    drained(session);
  });
});

describe('storage estimate boundaries', () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  it.each([
    ['exact fit', 20, { quota: 100, usage: 80 }, { status: 'fits', availableBytes: 20 }],
    ['one byte short', 21, { quota: 100, usage: 80 }, { status: 'short', availableBytes: 20 }],
    ['nothing left, nothing asked', 0, { quota: 100, usage: 100 }, { status: 'fits', availableBytes: 0 }],
    ['nothing left, one byte asked', 1, { quota: 100, usage: 100 }, { status: 'short', availableBytes: 0 }],
    ['an empty quota', 0, { quota: 0, usage: 0 }, { status: 'fits', availableBytes: 0 }],
    ['an empty quota, one byte asked', 1, { quota: 0, usage: 0 }, { status: 'short', availableBytes: 0 }],
    ['no usage', 5, { quota: 100, usage: 0 }, { status: 'fits', availableBytes: 100 }],
    ['the largest exact figures', MAX, { quota: MAX, usage: 0 }, { status: 'fits', availableBytes: MAX }],
    ['the largest figures, one short', MAX, { quota: MAX, usage: 1 }, { status: 'short', availableBytes: MAX - 1 }],
    ['usage above quota', 1, { quota: 100, usage: 101 }, { status: 'unknown' }],
    ['a negative quota', 1, { quota: -1, usage: 0 }, { status: 'unknown' }],
    ['a negative usage', 1, { quota: 100, usage: -1 }, { status: 'unknown' }],
    ['a fractional usage', 1, { quota: 100, usage: 1.5 }, { status: 'unknown' }],
    ['a fractional quota', 1, { quota: 100.5, usage: 1 }, { status: 'unknown' }],
    ['an unsafe quota', 1, { quota: 2 ** 53, usage: 0 }, { status: 'unknown' }],
    ['an unsafe usage', 1, { quota: MAX, usage: 2 ** 53 }, { status: 'unknown' }],
    ['a NaN usage', 1, { quota: 100, usage: Number.NaN }, { status: 'unknown' }],
    ['an infinite quota', 1, { quota: Infinity, usage: 0 }, { status: 'unknown' }],
    ['no quota', 1, { usage: 0 }, { status: 'unknown' }],
    ['no usage figure', 1, { quota: 100 }, { status: 'unknown' }],
    ['no estimate', 1, undefined, { status: 'unknown' }],
    ['a null estimate', 1, null, { status: 'unknown' }],
  ] as const)('%s', (_name, bytes, estimate, expected) => {
    expect(assessStorageWrite(bytes, estimate as never)).toEqual(expected);
  });

  it.each([-1, 1.5, Number.NaN, Infinity, 2 ** 53, '5', null, undefined])(
    'refuses %s as a byte count, even with no estimate',
    (bytes) => {
      expect(() => assessStorageWrite(bytes as never)).toThrowError(expect.objectContaining({ code: 'invalid-size' }));
      expect(() => assessStorageWrite(bytes as never, { quota: 100, usage: 0 })).toThrowError(
        expect.objectContaining({ code: 'invalid-size' })
      );
    }
  );
});
