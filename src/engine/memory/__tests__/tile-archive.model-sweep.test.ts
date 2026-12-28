/**
 * A seeded, model-based sweep of the tile archive over an IndexedDB double with a fault plan per transaction, a Blob
 * double and a counting facade over the real workspace ledger. The oracle is written from the contract (the card, the
 * brief and the byte layout of the canonical tile), not from the module: a byte-level reference codec with the Node
 * SHA-256 predicts every decode outcome, and a plain model of the store and the ledger predicts every admission.
 *
 * Per sequence: 4 to 9 operations (put, get, release a lease) started with a few scheduler steps between them, so that
 * puts to one key overlap, a get starts while a put is open and a read sees the store as the earlier transactions left it.
 * Faults: a transaction or object store that throws, a request that throws (with an abort that also throws), a request
 * error (cancelled or not by a database level handler), a request success followed by an explicit abort, a commit that
 * fails, an extra terminal event after the first one, a ledger that refuses or throws at one reservation, a grant whose
 * materialization refuses or throws, and a store holding a missing, wrong-size, non-Blob, corrupt, wrong-key, unreadable
 * or lying value.
 *
 * Checked after every step: the ledger is internally consistent; headroom is exactly the peak of the calls still in
 * flight, unmaterialized is exactly the decoded bytes of the reads still in flight, live is exactly the unreleased
 * leases (so a refused read leaks no lease and a lease is never given back twice). Checked per call: it settles; a
 * success settles only after the transaction completed; a rejection whose error only the end of the transaction decides
 * (an abort, a failed commit, a thrown request) settles only after that event; the error is the one the model names
 * (a RasterStoreError code, a LedgerError code with its numbers, or the very object the double threw); no Blob is read unless its size matched; every reservation is settled exactly once
 * and never cancelled or drained. At the end the store holds exactly what the committed puts left, byte for byte.
 *
 * `TILE_ARCHIVE_SWEEP_SEEDS=3000` widens the sweep; the default is small and cheap.
 * A connection force-closed so that only an error event arrives is not here: see the open-defect file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RasterStoreError } from '../../raster/content';
import { LedgerError, type LedgerErrorCode } from '../architecture-workspace-memory-ledger';
import type { HolderLease } from '../workspace-holder-lease';
import { TileArchive } from '../tile-archive';
import {
  CountingLedger,
  FakeBlob,
  FakeIdb,
  FaultyBlob,
  dom,
  refDecode,
  refEncode,
  refEncodedLength,
  refId,
  refPayloadLength,
  type LedgerFault,
  type RefColor,
  type RefMeta,
  type TxFault,
} from './tile-archive-idb.harness';

const SEEDS = Number(process.env.TILE_ARCHIVE_SWEEP_SEEDS ?? 300);
/** Counts of every verdict the sweep reached: a sweep that never reaches a verdict proves nothing about it. */
const reached = new Map<string, number>();
const MUST_REACH = [
  'put ok',
  'get ok',
  'put ledger over-budget',
  'get ledger over-budget',
  'put ledger metadata-limit',
  'get ledger invalid-size',
  'put store length',
  'put store shared-buffer',
  'put store invalid-meta',
  'put store non-finite',
  'put store alpha-range',
  'get store invalid-meta',
  'get store unavailable',
  'get store length',
  'get store checksum',
  'get store mismatch',
  'get store non-finite',
  'put identity transaction-throws',
  'put identity object-store-throws',
  'put identity request-throws',
  'put identity request-error',
  'put identity commit-error',
  'put abort-error',
  'get abort-error',
  'put generic-error',
  'get identity request-error',
  'get identity none',
  'get identity ledger',
];

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const int = (r: Rng, n: number) => Math.floor(r() * n);
const pick = <T>(r: Rng, items: readonly T[]): T => items[int(r, items.length)];

const LINEAR: RefColor = {
  version: 1,
  primaries: 'srgb',
  transfer: 'linear',
  premultiplied: false,
  zeroAlpha: 'preserve-rgb',
};
const AP1: RefColor = {
  version: 1,
  primaries: 'ap1',
  transfer: 'srgb-encoded',
  premultiplied: true,
  zeroAlpha: 'clear-rgb',
};
const METAS: RefMeta[] = [
  { semantic: 'color', format: 'rgba8-unorm', color: LINEAR, width: 1, height: 1 },
  { semantic: 'mask', format: 'rgba8-unorm', color: LINEAR, width: 1, height: 1 },
  { semantic: 'color', format: 'rgba8-unorm', color: LINEAR, width: 2, height: 1 },
  { semantic: 'color', format: 'rgba8-unorm', color: LINEAR, width: 1, height: 2 },
  { semantic: 'color', format: 'rgba16-unorm', color: AP1, width: 2, height: 2 },
  { semantic: 'color', format: 'rgba32f', color: LINEAR, width: 1, height: 2 },
  { semantic: 'color', format: 'rgba8-unorm', color: AP1, width: 1, height: 1 },
];
const FLOAT_META = METAS[5];

type Tile = { meta: RefMeta; payload: Uint8Array; encoded: Uint8Array; id: string };

function makeTiles(r: Rng): Tile[] {
  const tiles: Tile[] = [];
  for (const meta of METAS) {
    for (let copy = 0; copy < 2; copy++) {
      const payload = new Uint8Array(refPayloadLength(meta));
      if (meta.format === 'rgba32f') {
        const view = new DataView(payload.buffer);
        for (let at = 0; at < payload.length / 4; at++) {
          view.setFloat32(at * 4, (at & 3) === 3 ? r() : (r() - 0.5) * 100, true);
        }
      } else {
        for (let at = 0; at < payload.length; at++) payload[at] = int(r, 256);
      }
      const encoded = refEncode(meta, payload);
      tiles.push({ meta, payload, encoded, id: refId(encoded) });
    }
  }
  return tiles;
}

const putNeed = (meta: RefMeta) => 2 * refEncodedLength(meta);
const getFinal = (meta: RefMeta) => refPayloadLength(meta);
const getNeed = (meta: RefMeta) => getFinal(meta) + 2 * refEncodedLength(meta);

/** What the model believes one key holds: a seeded value, or the tile a committed put wrote. */
type Entry = { value?: unknown; tile?: Tile; committed?: boolean };

/** Valid digest, invalid samples: the 1x2 float tile with a NaN or an alpha of 2. */
function craftedFloat(r: Rng) {
  const payload = new Uint8Array(refPayloadLength(FLOAT_META));
  const nan = r() < 0.5;
  new DataView(payload.buffer).setFloat32(nan ? 0 : 12, nan ? Number.NaN : 2, true);
  return new FakeBlob([refEncode(FLOAT_META, payload)]);
}

function seedEntry(r: Rng, tile: Tile, tiles: Tile[]): Entry | undefined {
  const bytes = tile.encoded;
  if (tile.meta.format === 'rgba32f' && r() < 0.2) return { value: craftedFloat(r) };
  switch (int(r, 18)) {
    case 13:
    case 14:
    case 15:
    case 16:
    case 17:
    case 0:
    case 1:
    case 2:
    case 3:
      return { value: new FakeBlob([bytes]), tile };
    case 4: {
      const flipped = bytes.slice();
      flipped[int(r, flipped.length)] ^= 1 << int(r, 8);
      return { value: new FakeBlob([flipped]) };
    }
    case 5:
      return { value: new FakeBlob([bytes, new Uint8Array(1 + int(r, 3))]) };
    case 6:
      return { value: new FakeBlob([bytes.subarray(0, int(r, bytes.length))]) };
    case 7: {
      const same = tiles.filter((other) => other !== tile && other.encoded.length === bytes.length);
      const other = pick(r, same.length > 0 ? same : tiles);
      return { value: new FakeBlob([other.encoded]), tile: other };
    }
    case 8:
      return { value: pick(r, [null, 7, 'tile', bytes.slice(), bytes.slice().buffer, { size: bytes.length }]) };
    case 9:
      return { value: new FaultyBlob(bytes.length, { reject: dom('NotReadableError', 'the file is gone') }) };
    case 10:
      return { value: new FaultyBlob(bytes.length, { returns: bytes.subarray(0, bytes.length - 1 - int(r, 3)) }) };
    case 11:
      return { value: new FaultyBlob(bytes.length, { returns: new Uint8Array(bytes.length + 1 + int(r, 3)) }) };
    case 12:
      return { value: craftedFloat(r) };
    default:
      return undefined;
  }
}

const REFUSALS: LedgerErrorCode[] = ['metadata-limit', 'invalid-size', 'overflow'];
const BAD_KEYS = [
  '',
  'bad-id',
  'sha256:',
  'SHA256:' + '0'.repeat(64),
  'sha256:' + 'A'.repeat(64),
  'sha256:' + 'f'.repeat(63),
  'sha256:' + 'f'.repeat(65),
  'sha256:' + 'f'.repeat(64) + '\n',
  ' sha256:' + 'f'.repeat(64),
];
const BAD_KEY_VALUES: unknown[] = [null, undefined, 7, {}, ['x']];

type Verdict =
  | { kind: 'ok' }
  | { kind: 'store'; code: string }
  | { kind: 'ledger'; code: LedgerErrorCode; needed?: number; available?: number }
  | { kind: 'identity'; error: unknown }
  | { kind: 'abort-error' }
  | { kind: 'generic-error'; message: string };

function txVerdict(fault: TxFault): Verdict {
  switch (fault.kind) {
    case 'none':
      return { kind: 'ok' };
    case 'transaction-throws':
    case 'object-store-throws':
    case 'request-throws':
    case 'commit-error':
      return { kind: 'identity', error: fault.error };
    case 'request-error':
      return fault.error
        ? { kind: 'identity', error: fault.error }
        : { kind: 'generic-error', message: 'Tile request failed' };
    case 'abort-after-success':
      return { kind: 'abort-error' };
    case 'force-closed':
      throw new Error('a force-closed connection has no verdict: it never settles');
  }
}

/** True when the double lets the call settle without a terminal event of its transaction. */
const settlesWithoutEvent = (fault: TxFault) =>
  fault.kind === 'transaction-throws' ||
  // The cause is known at the error event itself, so a call may reject there, before the transaction ends.
  fault.kind === 'request-error' ||
  (fault.kind === 'request-throws' && fault.abortThrows);

function randomTxFault(r: Rng): TxFault {
  const roll = r();
  if (roll < 0.52) return { kind: 'none', late: r() < 0.15 };
  const error = pick(r, [
    dom('QuotaExceededError', 'storage is full'),
    dom('DataCloneError', 'cannot clone'),
    dom('UnknownError', 'disk'),
    dom('InvalidStateError', 'closed'),
  ]);
  if (roll < 0.58) return { kind: 'transaction-throws', error };
  if (roll < 0.63) return { kind: 'object-store-throws', error };
  if (roll < 0.72) return { kind: 'request-throws', error, abortThrows: r() < 0.4 };
  if (roll < 0.82) return { kind: 'request-error', error: r() < 0.9 ? error : null, prevented: r() < 0.4 };
  if (roll < 0.9) return { kind: 'abort-after-success' };
  return { kind: 'commit-error', error, late: r() < 0.3 };
}

function randomLedgerFault(r: Rng): LedgerFault {
  const roll = r();
  if (roll < 0.9) return { kind: 'ok' };
  if (roll < 0.94) return { kind: 'refuse', code: pick(r, REFUSALS), message: 'refused by the double' };
  if (roll < 0.95) return { kind: 'throws', error: new Error('ledger defect') };
  if (roll < 0.99) return { kind: 'materialize-refuses', code: pick(r, REFUSALS) };
  return { kind: 'materialize-throws', error: new Error('materialize defect') };
}

type Call = {
  index: number;
  kind: 'put' | 'get';
  verdict: Verdict;
  tile: Tile;
  expected: RefMeta;
  key: string;
  label: string;
  need: number;
  final: number;
  reservation: number;
  txOrdinal: number;
  reads: boolean;
  source?: Tile;
  settled: boolean;
  checked: boolean;
  value?: unknown;
  error?: unknown;
  at: { complete: boolean; abort: boolean };
};
/** How a call is made and what the model says about it before any transaction: a refusal, or one after the reservation. */
type Plan = { run: () => Promise<unknown>; pre?: Verdict; late?: Verdict; mutate?: () => void };
type Held = { lease: HolderLease; bytes: number; released: boolean; buffer: ArrayBufferLike };

const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/** The Node level rejection hook, reached through globalThis because the app tsconfig ships without Node types. */
type RejectionHook = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
};
const rejectionHook = (globalThis as Record<string, unknown>).process as RejectionHook;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

beforeEach(() => {
  vi.stubGlobal('Blob', FakeBlob);
  FakeBlob.reads = 0;
  unhandled.length = 0;
  rejectionHook.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  rejectionHook.off('unhandledRejection', onUnhandled);
  vi.unstubAllGlobals();
});

function sameVerdict(error: unknown, verdict: Verdict): string | undefined {
  switch (verdict.kind) {
    case 'ok':
      return 'rejected where the model expects success';
    case 'store':
      return error instanceof RasterStoreError && error.code === verdict.code
        ? undefined
        : `not RasterStoreError ${verdict.code}`;
    case 'ledger':
      if (!(error instanceof LedgerError) || error.code !== verdict.code) return `not LedgerError ${verdict.code}`;
      if (error.needed !== verdict.needed || error.available !== verdict.available) {
        return `LedgerError numbers ${error.needed}/${error.available}, wanted ${verdict.needed}/${verdict.available}`;
      }
      return undefined;
    case 'identity':
      return error === verdict.error ? undefined : 'not the very error the double threw';
    case 'abort-error':
      return error instanceof DOMException && error.name === 'AbortError' ? undefined : 'not an AbortError';
    case 'generic-error':
      return error instanceof Error && !(error instanceof DOMException) && error.message === verdict.message
        ? undefined
        : `not Error(${verdict.message})`;
  }
}

async function runSequence(seed: number): Promise<string[]> {
  const problems: string[] = [];
  FakeBlob.reads = 0;
  unhandled.length = 0;
  const r = rng(seed);
  const note = (message: string) => void problems.push(`seed ${seed}: ${message}`);
  const tiles = makeTiles(r);

  // The budget: a sum of up to three operation needs, moved by -1, 0 or +1 so that the edges are reached.
  const needs = tiles.flatMap((tile) => [putNeed(tile.meta), getNeed(tile.meta)]);
  let budget = 0;
  for (let part = 1 + int(r, 5); part > 0; part--) budget += pick(r, needs);
  budget = Math.max(0, budget + int(r, 3) - 1 + (r() < 0.3 ? 1_000_000 : 0));

  const txFaults = Array.from({ length: 40 }, () => randomTxFault(r));
  const ledgerFaults = Array.from({ length: 40 }, () => randomLedgerFault(r));
  const storeName = pick(r, ['tiles', 'tile-archive-v1', 'x']);
  const idb = new FakeIdb(storeName, (ordinal) => txFaults[ordinal] ?? { kind: 'none' });
  const ledger = new CountingLedger(budget, (ordinal) => ledgerFaults[ordinal] ?? { kind: 'ok' });
  const archive = new TileArchive(idb.db, storeName, ledger);

  const model = new Map<string, Entry>();
  for (const tile of tiles) {
    const entry = r() < 0.6 ? seedEntry(r, tile, tiles) : undefined;
    if (entry) {
      idb.data.set(tile.id, entry.value);
      model.set(tile.id, entry);
    }
  }

  const calls: Call[] = [];
  const held: Held[] = [];
  const seenBuffers = new Set<ArrayBufferLike>();
  const inFlight = () => calls.filter((call) => call.reservation >= 0 && !call.settled);
  const unreleased = () => held.filter((entry) => !entry.released);
  const committed = () =>
    inFlight().reduce((sum, call) => sum + call.need, 0) + unreleased().reduce((sum, entry) => sum + entry.bytes, 0);

  /** The verdict of the admission steps (a ledger fault, then the real budget), or undefined when they pass. */
  const admission = (ordinal: number, need: number): Verdict | undefined => {
    const fault = ledgerFaults[ordinal] ?? { kind: 'ok' };
    if (fault.kind === 'refuse') return { kind: 'ledger', code: fault.code };
    if (fault.kind === 'throws') return { kind: 'identity', error: fault.error };
    const available = budget - committed();
    return need > available ? { kind: 'ledger', code: 'over-budget', needed: need, available } : undefined;
  };

  /** The verdict of a read that got `entry` from the store. */
  const readVerdict = (entry: Entry | undefined, call: Call, ledgerFault: LedgerFault): Verdict => {
    if (!entry || (!entry.committed && entry.value === undefined)) return { kind: 'store', code: 'unavailable' };
    const value = entry.committed ? new FakeBlob([(entry.tile as Tile).encoded]) : entry.value;
    if (!(value instanceof FakeBlob) || value.size !== refEncodedLength(call.expected))
      return { kind: 'store', code: 'length' };
    call.reads = true;
    let stored: Uint8Array;
    if (value instanceof FaultyBlob) {
      if ('reject' in value.behaviour) return { kind: 'identity', error: value.behaviour.reject };
      stored = value.behaviour.returns;
    } else stored = value.contents();
    const code = refDecode(stored, call.expected, call.key);
    if (code !== 'ok') return { kind: 'store', code };
    if (!entry.tile) {
      note(`call ${call.index}: the model decoded a value that holds no tile`);
      return { kind: 'ok' };
    }
    call.source = entry.tile;
    if (ledgerFault.kind === 'materialize-refuses') return { kind: 'ledger', code: ledgerFault.code };
    if (ledgerFault.kind === 'materialize-throws') return { kind: 'identity', error: ledgerFault.error };
    return { kind: 'ok' };
  };

  const startPut = (call: Call): Plan => {
    const { tile } = call;
    const variant = pick(r, [
      ...Array<string>(12).fill('ok'),
      'short',
      'long',
      'not-u8',
      'shared',
      'bad-meta',
      'bad-float',
      'bad-float',
    ]);
    call.label = variant;
    call.need = putNeed(tile.meta);
    call.final = 0;
    let payload: unknown = tile.payload.slice();
    let meta: Record<string, unknown> = { ...tile.meta };
    let pre: Verdict | undefined;
    let late: Verdict | undefined;
    if (variant === 'short') payload = tile.payload.slice(1);
    else if (variant === 'long') payload = new Uint8Array(tile.payload.length + 1);
    else if (variant === 'not-u8') payload = tile.payload.slice().buffer;
    else if (variant === 'shared') payload = new Uint8Array(new SharedArrayBuffer(tile.payload.length));
    else if (variant === 'bad-meta') meta = { ...meta, width: pick(r, [0, 257, 1.5, Number.NaN]) };
    else if (variant === 'bad-float' && tile.meta.format === 'rgba32f') {
      const bad = tile.payload.slice();
      const nan = r() < 0.5;
      new DataView(bad.buffer).setFloat32(nan ? 0 : 12, nan ? Number.NaN : 2, true);
      payload = bad;
      late = { kind: 'store', code: nan ? 'non-finite' : 'alpha-range' };
    }
    if (variant === 'bad-meta') pre = { kind: 'store', code: 'invalid-meta' };
    else if (variant === 'short' || variant === 'long' || variant === 'not-u8') pre = { kind: 'store', code: 'length' };
    else if (variant === 'shared') pre = { kind: 'store', code: 'shared-buffer' };
    const edit = variant === 'ok' && r() < 0.5;
    return {
      pre,
      late,
      run: () => archive.put(meta as unknown as Parameters<TileArchive['put']>[0], payload as Uint8Array),
      mutate: edit
        ? () => {
            (payload as Uint8Array).fill(0xaa);
            meta.width = 99;
            meta.semantic = 'mask';
          }
        : undefined,
    };
  };

  const startGet = (call: Call): Plan => {
    const { tile } = call;
    const keyKind = pick(r, [...Array<string>(12).fill('tile'), 'other', 'other', 'bad-format', 'bad-type']);
    const metaKind = pick(r, [...Array<string>(12).fill('tile'), 'other', 'other', 'bad']);
    let key: unknown = tile.id;
    if (keyKind === 'other') key = pick(r, tiles).id;
    else if (keyKind === 'bad-format') key = pick(r, BAD_KEYS);
    else if (keyKind === 'bad-type') key = r() < 0.3 ? new String(tile.id) : pick(r, BAD_KEY_VALUES);
    let expected: unknown = tile.meta;
    if (metaKind === 'other') {
      call.expected = pick(r, METAS);
      expected = call.expected;
    } else if (metaKind === 'bad') expected = { ...tile.meta, height: pick(r, [0, 300, -1, 2.5]) };
    call.key = typeof key === 'string' ? key : '';
    call.label = `${keyKind}/${metaKind}`;
    call.final = getFinal(call.expected);
    call.need = getNeed(call.expected);
    const keyOk = typeof key === 'string' && /^sha256:[0-9a-f]{64}$/.test(key);
    return {
      pre: !keyOk || metaKind === 'bad' ? { kind: 'store', code: 'invalid-meta' } : undefined,
      run: () => archive.get(key as Parameters<TileArchive['get']>[0], expected as Parameters<TileArchive['get']>[1]),
    };
  };

  const start = (index: number) => {
    const tile = pick(r, tiles);
    const call: Call = {
      index,
      kind: r() < 0.5 ? 'put' : 'get',
      verdict: { kind: 'ok' },
      tile,
      expected: tile.meta,
      key: tile.id,
      label: '',
      need: 0,
      final: 0,
      reservation: -1,
      txOrdinal: -1,
      reads: false,
      settled: false,
      checked: false,
      at: { complete: false, abort: false },
    };
    const plan = call.kind === 'put' ? startPut(call) : startGet(call);
    const txBefore = idb.txs.length;
    const reservationsBefore = ledger.reservations.length;
    const ordinal = ledger.tryReserveCalls;

    // Predicted path, from the model alone.
    let verdict: Verdict | undefined = plan.pre;
    let reserved = false;
    if (!verdict) {
      verdict = admission(ordinal, call.need);
      reserved = verdict === undefined;
    }
    const { late } = plan;
    if (reserved && late) verdict = late;
    const wantTx = reserved && !late;

    const promise = plan.run();
    plan.mutate?.();

    const where = `call ${index} (${call.kind} ${call.label})`;
    const granted = ledger.reservations.length - reservationsBefore;
    if (granted !== (reserved ? 1 : 0)) note(`${where}: ${granted} reservations granted, wanted ${reserved ? 1 : 0}`);
    if (granted > 0) call.reservation = ledger.reservations.length - 1;
    const created = idb.txs.length - txBefore;
    if (created !== (wantTx ? 1 : 0)) note(`${where}: ${created} transactions created, wanted ${wantTx ? 1 : 0}`);
    if (wantTx && created === 1) {
      call.txOrdinal = txBefore;
      const rec = idb.txs[txBefore];
      const mode = call.kind === 'put' ? 'readwrite' : 'readonly';
      if (rec.mode !== mode || rec.storeName !== storeName)
        note(`${where}: a ${rec.mode} transaction on ${rec.storeName}`);
      verdict = txVerdict(rec.fault);
      if (call.kind === 'put' && rec.fault.kind === 'none') model.set(tile.id, { tile, committed: true });
      if (call.kind === 'get' && verdict.kind === 'ok') {
        verdict = readVerdict(model.get(call.key), call, ledgerFaults[ordinal] ?? { kind: 'ok' });
      }
    }
    call.verdict = verdict ?? { kind: 'ok' };

    const done = (error: unknown, value?: unknown) => {
      const rec = call.txOrdinal >= 0 ? idb.txs[call.txOrdinal] : undefined;
      call.settled = true;
      call.value = value;
      call.error = error;
      call.at = { complete: rec?.completeFired ?? false, abort: rec?.abortFired ?? false };
    };
    void promise.then(
      (value) => done(undefined, value),
      (error: unknown) => done(error ?? new Error('rejected with nothing'))
    );
    calls.push(call);
  };

  const verify = (call: Call) => {
    call.checked = true;
    const { verdict } = call;
    const tag =
      'code' in verdict
        ? verdict.code
        : verdict.kind === 'identity'
          ? call.txOrdinal >= 0
            ? idb.txs[call.txOrdinal].fault.kind
            : 'ledger'
          : '';
    const name = `${call.kind} ${verdict.kind} ${tag}`.trim();
    reached.set(name, (reached.get(name) ?? 0) + 1);
    const where = `call ${call.index} (${call.kind} ${call.label})`;
    const rec = call.txOrdinal >= 0 ? idb.txs[call.txOrdinal] : undefined;
    const accepted = call.error === undefined;
    if (rec && !settlesWithoutEvent(rec.fault) && !call.at.complete && !call.at.abort) {
      note(`${where}: settled before the transaction ended`);
    }
    if (accepted && rec && !call.at.complete) note(`${where}: resolved before the transaction completed`);
    if (!accepted) {
      const problem = sameVerdict(call.error, call.verdict);
      if (problem) note(`${where}: ${problem} (got ${String(call.error)})`);
      return;
    }
    if (call.verdict.kind !== 'ok') {
      note(`${where}: resolved, the model expects ${call.verdict.kind}`);
    }
    if (call.kind === 'put') {
      if (call.value !== call.tile.id) note(`${where}: resolved ${String(call.value)}, wanted ${call.tile.id}`);
      return;
    }
    const tile = call.value as { meta: RefMeta; payload: Uint8Array; id: string; lease: HolderLease } | undefined;
    if (!tile || !call.source) return void note(`${where}: no tile or no model source`);
    const keys = Object.keys(tile).sort().join(',');
    if (keys !== 'id,lease,meta,payload') note(`${where}: result keys ${keys}`);
    if (tile.id !== call.key) note(`${where}: id ${tile.id}`);
    if (
      tile.payload.length !== call.source.payload.length ||
      tile.payload.some((byte, at) => byte !== call.source?.payload[at])
    ) {
      note(`${where}: payload differs from the stored tile`);
    }
    const { meta } = tile;
    if (
      meta.semantic !== call.expected.semantic ||
      meta.format !== call.expected.format ||
      meta.width !== call.expected.width
    ) {
      note(`${where}: meta ${JSON.stringify(meta)}`);
    }
    if (tile.lease.bytes !== call.final) note(`${where}: lease of ${tile.lease.bytes} bytes, wanted ${call.final}`);
    if (seenBuffers.has(tile.payload.buffer)) note(`${where}: payload buffer shared with an earlier read`);
    seenBuffers.add(tile.payload.buffer);
    held.push({ lease: tile.lease, bytes: call.final, released: false, buffer: tile.payload.buffer });
  };

  const observe = (where: string) => {
    for (const call of calls) if (call.settled && !call.checked) verify(call);
    try {
      ledger.inner.assertConsistent();
    } catch (error) {
      note(`${where}: ledger inconsistent: ${String(error)}`);
    }
    const snapshot = ledger.inner.snapshot();
    const flying = inFlight();
    const peak = flying.reduce((sum, call) => sum + (call.need - call.final), 0);
    const final = flying.reduce((sum, call) => sum + call.final, 0);
    const live = unreleased().reduce((sum, entry) => sum + entry.bytes, 0);
    if (snapshot.headroomBytes !== peak) note(`${where}: headroom ${snapshot.headroomBytes}, in-flight peak ${peak}`);
    if (snapshot.unmaterializedBytes !== final)
      note(`${where}: unmaterialized ${snapshot.unmaterializedBytes}, in flight ${final}`);
    if (snapshot.liveBytes !== live) note(`${where}: live ${snapshot.liveBytes}, unreleased leases ${live}`);
    if (snapshot.cancelledBytes !== 0) note(`${where}: a reservation was cancelled`);
    if (unhandled.length > 0) note(`${where}: unhandled rejection ${String(unhandled[0])}`);
  };

  const release = () => {
    const open = unreleased();
    if (open.length === 0) return;
    const entry = pick(r, open);
    entry.lease.release();
    entry.released = true;
    if (r() < 0.3) entry.lease.release();
  };

  const total = 4 + int(r, 6);
  for (let index = 0; index < total; index++) {
    if (r() < 0.25 && unreleased().length > 0) release();
    else start(index);
    await turn();
    observe(`after start ${index}`);
    for (let steps = int(r, 4); steps > 0 && idb.runnable() > 0; steps--) {
      idb.step(int(r, 8));
      await turn();
      observe(`after step ${index}`);
    }
  }
  for (let guard = 0; idb.runnable() > 0 && guard < 500; guard++) {
    idb.step(int(r, 8));
    await turn();
    observe('draining');
  }
  for (const call of calls) if (!call.settled) note(`call ${call.index} (${call.kind} ${call.label}) never settled`);
  while (unreleased().length > 0) {
    release();
    await turn();
    observe('releasing');
  }

  // Every reservation settled exactly once, by the right call, and never cancelled or drained.
  for (const call of calls) {
    if (call.reservation < 0) continue;
    const log = ledger.reservations[call.reservation];
    const state = log.inner.state;
    const materialized = call.kind === 'get' && call.verdict.kind === 'ok';
    if (log.cancel + log.drain !== 0) note(`call ${call.index}: reservation cancelled or drained`);
    if (materialized && !(log.materialize === 1 && log.fail === 0 && state === 'materialized')) {
      note(`call ${call.index}: a successful read must materialize once (${log.materialize}/${log.fail}/${state})`);
    }
    if (!materialized && !(log.fail === 1 && log.inner.state === 'failed')) {
      note(
        `call ${call.index}: a refused call must fail its reservation once (${log.materialize}/${log.fail}/${state})`
      );
    }
  }
  const finalSnapshot = ledger.inner.snapshot();
  if (
    finalSnapshot.liveBytes + finalSnapshot.unmaterializedBytes + finalSnapshot.headroomBytes !== 0 ||
    finalSnapshot.openReservations !== 0
  ) {
    note(`ledger not drained: ${JSON.stringify(finalSnapshot)}`);
  }
  const reads = calls.filter((call) => call.reads).length;
  if (FakeBlob.reads !== reads) note(`${FakeBlob.reads} Blob reads, the model expects ${reads}`);

  // The store holds what the committed puts left, byte for byte, and every seeded value that nothing overwrote.
  if (idb.data.size !== model.size) note(`store holds ${idb.data.size} keys, the model ${model.size}`);
  for (const [key, entry] of model) {
    const actual = idb.data.get(key);
    if (entry.committed) {
      const bytes = (entry.tile as Tile).encoded;
      const stored = actual instanceof FakeBlob ? actual.contents() : undefined;
      if (!stored || stored.length !== bytes.length || stored.some((byte, at) => byte !== bytes[at])) {
        note(`key ${key.slice(0, 15)}: stored bytes differ from the committed tile`);
      }
    } else if (actual !== entry.value) note(`key ${key.slice(0, 15)}: a seeded value was replaced`);
  }
  return problems;
}

describe('tile archive model sweep', () => {
  it(`keeps the contract over ${SEEDS} seeded sequences`, async () => {
    const problems: string[] = [];
    for (let seed = 1; seed <= SEEDS && problems.length < 20; seed++) problems.push(...(await runSequence(seed)));
    expect(problems.slice(0, 20)).toEqual([]);
    if (SEEDS >= 300) expect(MUST_REACH.filter((name) => !reached.get(name))).toEqual([]);
  });
});

/** The estimate against an independent restatement: advisory, exact integers only, no floor and no fraction. */
describe('storage estimate sweep', () => {
  it('classifies every seeded estimate like the restatement', async () => {
    const { assessStorageWrite } = await import('../storage-admission');
    const r = rng(77);
    const numbers = [0, 1, 2, 19, 20, 21, 99, 100, 101, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1];
    const odd: unknown[] = [undefined, -1, -0, 1.5, Number.NaN, Infinity, 2 ** 53, '5', null];
    const problems: string[] = [];
    for (let at = 0; at < 3000; at++) {
      const bytes = r() < 0.9 ? pick(r, numbers) : pick(r, odd);
      const quota = r() < 0.8 ? pick(r, numbers) : pick(r, odd);
      const usage = r() < 0.8 ? pick(r, numbers) : pick(r, odd);
      const estimate = r() < 0.05 ? undefined : ({ quota, usage } as { quota?: number; usage?: number });
      const bytesOk = typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0;
      let expected: unknown;
      if (!bytesOk) expected = 'throws';
      else if (
        !estimate ||
        !Number.isSafeInteger(estimate.quota) ||
        !Number.isSafeInteger(estimate.usage) ||
        (estimate.quota as number) < 0 ||
        (estimate.usage as number) < 0 ||
        (estimate.usage as number) > (estimate.quota as number)
      ) {
        expected = { status: 'unknown' };
      } else {
        const availableBytes = (estimate.quota as number) - (estimate.usage as number);
        expected = { status: (bytes as number) <= availableBytes ? 'fits' : 'short', availableBytes };
      }
      let actual: unknown;
      try {
        actual = assessStorageWrite(bytes as number, estimate);
      } catch (error) {
        actual = error instanceof LedgerError && error.code === 'invalid-size' ? 'throws' : error;
      }
      // Compare through JSON so that a -0 reads as 0: the browser never reports one.
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        problems.push(
          `${String(bytes)} / ${JSON.stringify(estimate)}: ${JSON.stringify(actual)}, wanted ${JSON.stringify(expected)}`
        );
      }
    }
    expect(problems.slice(0, 10)).toEqual([]);
  });
});
