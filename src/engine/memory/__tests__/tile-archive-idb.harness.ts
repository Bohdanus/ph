/**
 * Test doubles and an independent reference codec for the tile archive: an IndexedDB double with a fault plan per
 * transaction, a Blob double, a counting ledger and a byte-level reference of the canonical tile format.
 *
 * IndexedDB double. Every request execution, request event, commit, complete event and abort event is one step; a
 * seeded scheduler picks the next step among the transactions that may run, so a run is the same on every machine.
 * Transactions that touch the same store run in creation order and a read-write transaction waits for every earlier one
 * (two read-only transactions overlap). Writes go to a working copy that is applied only when the transaction completes;
 * an abort throws the copy away. A request error that nothing cancels aborts the transaction with that error. What it
 * cannot show: real storage, structured-clone cost, quota arithmetic, browser quirks beyond the fault plans below.
 *
 * The reference codec restates the byte layout documented at the top of the raster content module, with the Node
 * SHA-256 and no import of that module, so a disagreement between it and the archive is a finding about one of them.
 */
import { createHash } from 'node:crypto';

import {
  LedgerError,
  WorkspaceMemoryLedger,
  type HolderCapability,
  type LedgerErrorCode,
  type Reservation,
  type TryReserveResult,
} from '../architecture-workspace-memory-ledger';
import type { ReservingLedger } from '../workspace-holder-lease';

// ---------- Blob double

export class FakeBlob {
  /** Reads of any Blob double since the last reset. */
  static reads = 0;
  readonly #bytes: Uint8Array;
  constructor(parts: readonly (Uint8Array | ArrayBuffer)[] = []) {
    const copies = parts.map((part) => (part instanceof Uint8Array ? part.slice() : new Uint8Array(part.slice(0))));
    this.#bytes = new Uint8Array(copies.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of copies) {
      this.#bytes.set(part, at);
      at += part.length;
    }
  }
  get size(): number {
    return this.#bytes.length;
  }
  contents(): Uint8Array {
    return this.#bytes.slice();
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    FakeBlob.reads += 1;
    return Promise.resolve(this.#bytes.slice().buffer);
  }
}

/** A Blob that claims `declared` bytes and then either rejects when read or hands back other bytes. */
export class FaultyBlob extends FakeBlob {
  readonly declared: number;
  readonly behaviour: { reject: unknown } | { returns: Uint8Array };
  constructor(declared: number, behaviour: { reject: unknown } | { returns: Uint8Array }) {
    super([]);
    this.declared = declared;
    this.behaviour = behaviour;
  }
  override get size(): number {
    return this.declared;
  }
  override arrayBuffer(): Promise<ArrayBuffer> {
    FakeBlob.reads += 1;
    const { behaviour } = this;
    return 'reject' in behaviour ? Promise.reject(behaviour.reject) : Promise.resolve(behaviour.returns.slice().buffer);
  }
}

// ---------- IndexedDB double

export type TxFault =
  | { kind: 'none'; late?: boolean }
  | { kind: 'transaction-throws'; error: DOMException }
  | { kind: 'object-store-throws'; error: DOMException }
  | { kind: 'request-throws'; error: DOMException; abortThrows: boolean }
  /** `prevented`: a database level handler cancels the event, so the transaction goes on and completes. */
  | { kind: 'request-error'; error: DOMException | null; prevented: boolean }
  | { kind: 'abort-after-success' }
  | { kind: 'commit-error'; error: DOMException; late?: boolean }
  /** The request error event and nothing after it: neither abort nor complete (a connection the browser closes). */
  | { kind: 'force-closed'; error: DOMException };

export type TxRecord = {
  ordinal: number;
  mode: IDBTransactionMode;
  storeName: string;
  fault: TxFault;
  method: 'put' | 'get' | 'add' | null;
  key: unknown;
  value: unknown;
  /** What a get request delivered. */
  returned: unknown;
  outcome: 'open' | 'complete' | 'abort' | 'hung';
  completeFired: boolean;
  abortFired: boolean;
};

type FakeRequest = {
  method: 'put' | 'get' | 'add';
  key: unknown;
  value: unknown;
  result: unknown;
  error: DOMException | null;
  onsuccess: null | ((event: FakeEvent) => void);
  onerror: null | ((event: FakeEvent) => void);
};
type FakeEvent = { type: string; defaultPrevented: boolean; preventDefault: () => void };
type FakeTx = {
  error: DOMException | null;
  oncomplete: null | (() => void);
  onabort: null | (() => void);
  onerror: null | ((event: FakeEvent) => void);
  objectStore: (name: string) => unknown;
  abort: () => void;
};
type Internal = {
  rec: TxRecord;
  tx: FakeTx;
  pending: FakeRequest[];
  working: Map<string, unknown>;
  started: boolean;
  finished: boolean;
  committing: boolean;
  aborting: boolean;
  next: null | (() => void);
};

export const dom = (name: string, message = name) => new DOMException(message, name);

const event = (type: string): FakeEvent => ({
  type,
  defaultPrevented: false,
  preventDefault() {
    this.defaultPrevented = true;
  },
});

export class FakeIdb {
  readonly storeName: string;
  readonly data = new Map<string, unknown>();
  readonly txs: TxRecord[] = [];
  readonly db: IDBDatabase;
  closed = false;
  readonly #plan: (ordinal: number, mode: IDBTransactionMode) => TxFault;
  readonly #internals: (Internal | null)[] = [];

  constructor(
    storeName = 'tiles',
    plan: (ordinal: number, mode: IDBTransactionMode) => TxFault = () => ({ kind: 'none' })
  ) {
    this.storeName = storeName;
    this.#plan = plan;
    this.db = {
      transaction: (name: string, mode: IDBTransactionMode = 'readonly') => this.#create(name, mode),
      close: () => {
        this.closed = true;
      },
    } as unknown as IDBDatabase;
  }

  #create(name: string, mode: IDBTransactionMode): FakeTx {
    const ordinal = this.txs.length;
    const fault = this.#plan(ordinal, mode);
    const rec: TxRecord = {
      ordinal,
      mode,
      storeName: name,
      fault,
      method: null,
      key: undefined,
      value: undefined,
      returned: undefined,
      outcome: 'open',
      completeFired: false,
      abortFired: false,
    };
    this.txs.push(rec);
    this.#internals.push(null);
    if (this.closed) throw dom('InvalidStateError', 'The database connection is closing');
    if (fault.kind === 'transaction-throws') throw fault.error;
    if (name !== this.storeName) throw dom('NotFoundError', 'No such object store');
    const internal: Internal = {
      rec,
      tx: undefined as unknown as FakeTx,
      pending: [],
      working: new Map(),
      started: false,
      finished: false,
      committing: false,
      aborting: false,
      next: null,
    };
    const request = (method: 'put' | 'get' | 'add', key: unknown, value: unknown) => {
      if (fault.kind === 'request-throws') throw fault.error;
      if (typeof key !== 'string') throw dom('DataError', 'The key is not a valid key');
      if (method !== 'get' && mode === 'readonly') throw dom('ReadOnlyError', 'The transaction is read-only');
      const made: FakeRequest = {
        method,
        key,
        value,
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null,
      };
      rec.method = method;
      rec.key = key;
      rec.value = value;
      internal.pending.push(made);
      return made;
    };
    internal.tx = {
      error: null,
      oncomplete: null,
      onabort: null,
      onerror: null,
      objectStore: (storeName: string) => {
        if (fault.kind === 'object-store-throws') throw fault.error;
        if (storeName !== this.storeName) throw dom('NotFoundError', 'No such object store');
        return {
          put: (value: unknown, key: unknown) => request('put', key, value),
          add: (value: unknown, key: unknown) => request('add', key, value),
          get: (key: unknown) => request('get', key, undefined),
        };
      },
      abort: () => {
        if (fault.kind === 'request-throws' && fault.abortThrows) throw dom('InvalidStateError', 'Already finishing');
        if (internal.finished || internal.committing || internal.aborting) {
          throw dom('InvalidStateError', 'The transaction has finished');
        }
        this.#abort(internal, null);
      },
    };
    this.#internals[ordinal] = internal;
    this.#startEligible();
    return internal.tx;
  }

  #startEligible() {
    this.#internals.forEach((internal, index) => {
      if (!internal || internal.started || internal.finished) return;
      const blocked = this.#internals
        .slice(0, index)
        .some(
          (earlier) =>
            earlier && !earlier.finished && (earlier.rec.mode === 'readwrite' || internal.rec.mode === 'readwrite')
        );
      if (blocked) return;
      internal.started = true;
      internal.working = new Map(this.data);
      this.#advance(internal);
    });
  }

  #advance(internal: Internal) {
    internal.next = () => (internal.pending.length > 0 ? this.#run(internal) : this.#commit(internal));
  }

  #run(internal: Internal) {
    const request = internal.pending.shift() as FakeRequest;
    const { fault } = internal.rec;
    if (fault.kind === 'force-closed') {
      request.error = fault.error;
      const failed = event('error');
      request.onerror?.(failed);
      internal.tx.onerror?.(failed);
      internal.rec.outcome = 'hung';
      internal.next = null;
      return;
    }
    if (fault.kind === 'request-error') {
      request.error = fault.error;
      const failed = event('error');
      request.onerror?.(failed);
      internal.tx.onerror?.(failed);
      if (fault.prevented) failed.preventDefault();
      if (failed.defaultPrevented) this.#advance(internal);
      else this.#abort(internal, fault.error);
      return;
    }
    if (request.method === 'get') {
      request.result = internal.working.get(request.key as string);
      internal.rec.returned = request.result;
    } else if (request.method === 'add' && internal.working.has(request.key as string)) {
      request.error = dom('ConstraintError', 'Key already exists');
      const failed = event('error');
      request.onerror?.(failed);
      internal.tx.onerror?.(failed);
      this.#abort(internal, request.error);
      return;
    } else {
      internal.working.set(request.key as string, request.value);
      request.result = request.key;
    }
    request.onsuccess?.(event('success'));
    if (fault.kind === 'abort-after-success') this.#abort(internal, null);
    else this.#advance(internal);
  }

  #commit(internal: Internal) {
    internal.committing = true;
    const { fault } = internal.rec;
    if (fault.kind === 'commit-error') {
      internal.committing = false;
      this.#abort(internal, fault.error);
      return;
    }
    internal.next = () => {
      internal.finished = true;
      internal.next = null;
      internal.rec.outcome = 'complete';
      internal.rec.completeFired = true;
      if (internal.rec.mode === 'readwrite') {
        this.data.clear();
        for (const [key, value] of internal.working) this.data.set(key, value);
      }
      internal.tx.oncomplete?.();
      if (fault.kind === 'none' && fault.late) {
        internal.rec.abortFired = true;
        internal.tx.onabort?.();
      }
      this.#startEligible();
    };
  }

  #abort(internal: Internal, error: DOMException | null) {
    internal.aborting = true;
    internal.pending.length = 0;
    internal.next = () => {
      internal.finished = true;
      internal.next = null;
      internal.rec.outcome = 'abort';
      internal.rec.abortFired = true;
      internal.tx.error = error;
      internal.tx.onabort?.();
      const { fault } = internal.rec;
      if (fault.kind === 'commit-error' && fault.late) {
        internal.rec.completeFired = true;
        internal.tx.oncomplete?.();
      }
      this.#startEligible();
    };
  }

  /** Steps that may run now, in creation order. */
  runnable(): number {
    return this.#internals.filter((internal) => internal?.next).length;
  }

  /** Runs the `pick`-th runnable step (0 based). */
  step(pick: number) {
    const ready = this.#internals.filter((internal): internal is Internal => Boolean(internal?.next));
    const chosen = ready[pick % ready.length];
    const run = chosen.next as () => void;
    run();
    this.#startEligible();
  }
}

// ---------- ledger double

export type LedgerFault =
  | { kind: 'ok' }
  | { kind: 'refuse'; code: LedgerErrorCode; message: string }
  | { kind: 'throws'; error: Error }
  | { kind: 'materialize-refuses'; code: LedgerErrorCode }
  | { kind: 'materialize-throws'; error: Error };

export type ReservationLog = {
  ordinal: number;
  finalBytes: number;
  peakExtraBytes: number;
  materialize: number;
  fail: number;
  cancel: number;
  drain: number;
  inner: Reservation;
};

/** The real ledger behind a facade that counts every grant and every settlement call. */
export class CountingLedger implements ReservingLedger {
  readonly inner: WorkspaceMemoryLedger;
  readonly reservations: ReservationLog[] = [];
  #calls = 0;
  readonly #plan: (ordinal: number) => LedgerFault;

  constructor(budget: number, plan: (ordinal: number) => LedgerFault = () => ({ kind: 'ok' })) {
    this.inner = new WorkspaceMemoryLedger(budget);
    this.#plan = plan;
  }

  get tryReserveCalls(): number {
    return this.#calls;
  }

  adopt(identity: string | object, bytes: number): HolderCapability {
    return this.inner.adopt(identity, bytes);
  }

  tryReserve(finalBytes: number, peakExtraBytes = 0): TryReserveResult {
    const ordinal = this.#calls++;
    const fault = this.#plan(ordinal);
    if (fault.kind === 'refuse') return { ok: false, code: fault.code, message: fault.message };
    if (fault.kind === 'throws') throw fault.error;
    const granted = this.inner.tryReserve(finalBytes, peakExtraBytes);
    if (!granted.ok) return granted;
    const real = granted.reservation;
    const log: ReservationLog = {
      ordinal,
      finalBytes,
      peakExtraBytes,
      materialize: 0,
      fail: 0,
      cancel: 0,
      drain: 0,
      inner: real,
    };
    this.reservations.push(log);
    const facade = {
      get state() {
        return real.state;
      },
      finalBytes: real.finalBytes,
      peakExtraBytes: real.peakExtraBytes,
      materialize: (identity: string | object) => {
        log.materialize += 1;
        if (fault.kind === 'materialize-refuses') throw new LedgerError(fault.code, 'materialize refused');
        if (fault.kind === 'materialize-throws') throw fault.error;
        return real.materialize(identity);
      },
      fail: () => {
        log.fail += 1;
        real.fail();
      },
      cancel: () => {
        log.cancel += 1;
        real.cancel();
      },
      drain: () => {
        log.drain += 1;
        real.drain();
      },
    };
    return { ok: true, reservation: facade as unknown as Reservation };
  }
}

// ---------- reference codec

export type RefColor = {
  version: 1;
  primaries: 'srgb' | 'ap1';
  transfer: 'srgb-encoded' | 'linear';
  premultiplied: boolean;
  zeroAlpha: 'preserve-rgb' | 'clear-rgb';
};
export type RefMeta = {
  semantic: 'color' | 'mask';
  format: 'rgba8-unorm' | 'rgba16-unorm' | 'rgba16f' | 'rgba32f';
  color: RefColor;
  width: number;
  height: number;
};

export const HEADER = 21;
export const DIGEST = 32;
const FORMATS = ['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'] as const;
const BYTES_PER_PIXEL: Record<RefMeta['format'], number> = {
  'rgba8-unorm': 4,
  'rgba16-unorm': 8,
  rgba16f: 8,
  rgba32f: 16,
};

export const refPayloadLength = (meta: RefMeta) => meta.width * meta.height * BYTES_PER_PIXEL[meta.format];
export const refEncodedLength = (meta: RefMeta) => HEADER + refPayloadLength(meta) + DIGEST;
const sha256 = (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest());
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export function refEncode(meta: RefMeta, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + payload.length + DIGEST);
  const view = new DataView(out.buffer);
  out.set([0x50, 0x48, 0x54, 0x43], 0);
  view.setUint16(4, 1, true);
  out[6] = meta.semantic === 'color' ? 0 : 1;
  out[7] = FORMATS.indexOf(meta.format);
  view.setUint16(8, meta.width, true);
  view.setUint16(10, meta.height, true);
  out[12] = 1;
  out[13] = meta.color.primaries === 'srgb' ? 0 : 1;
  out[14] = meta.color.transfer === 'srgb-encoded' ? 0 : 1;
  out[15] = meta.color.premultiplied ? 1 : 0;
  out[16] = meta.color.zeroAlpha === 'preserve-rgb' ? 0 : 1;
  view.setUint32(17, payload.length, true);
  out.set(payload, HEADER);
  out.set(sha256(out.subarray(0, HEADER + payload.length)), HEADER + payload.length);
  return out;
}

export const refId = (encoded: Uint8Array) => `sha256:${hex(encoded.subarray(encoded.length - DIGEST))}`;

/**
 * What the archive must say about stored `bytes` read for `expected` under `key`: 'ok' or the error code. Order: header
 * (invalid-meta, then the declared length), total length, digest, expected meaning, float samples, then the key.
 */
export function refDecode(bytes: Uint8Array, expected: RefMeta, key: string): string {
  if (bytes.length < HEADER) return 'length';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = [0x50, 0x48, 0x54, 0x43].every((byte, at) => bytes[at] === byte);
  const width = view.getUint16(8, true);
  const height = view.getUint16(10, true);
  const inSide = (side: number) => side >= 1 && side <= 256;
  if (
    !magic ||
    view.getUint16(4, true) !== 1 ||
    bytes[6] > 1 ||
    bytes[7] > 3 ||
    !inSide(width) ||
    !inSide(height) ||
    bytes[12] !== 1 ||
    bytes[13] > 1 ||
    bytes[14] > 1 ||
    bytes[15] > 1 ||
    bytes[16] > 1
  ) {
    return 'invalid-meta';
  }
  const format = FORMATS[bytes[7]];
  const declared = view.getUint32(17, true);
  if (declared !== width * height * BYTES_PER_PIXEL[format]) return 'length';
  if (bytes.length !== HEADER + declared + DIGEST) return 'length';
  const digest = sha256(bytes.subarray(0, HEADER + declared));
  if (hex(digest) !== hex(bytes.subarray(HEADER + declared))) return 'checksum';
  const same =
    (bytes[6] === 0 ? 'color' : 'mask') === expected.semantic &&
    format === expected.format &&
    width === expected.width &&
    height === expected.height &&
    (bytes[13] === 0 ? 'srgb' : 'ap1') === expected.color.primaries &&
    (bytes[14] === 0 ? 'srgb-encoded' : 'linear') === expected.color.transfer &&
    (bytes[15] === 1) === expected.color.premultiplied &&
    (bytes[16] === 0 ? 'preserve-rgb' : 'clear-rgb') === expected.color.zeroAlpha;
  if (!same) return 'mismatch';
  if (format === 'rgba32f') {
    const samples = new DataView(bytes.buffer, bytes.byteOffset + HEADER, declared);
    for (let at = 0; at < declared / 4; at++) {
      const value = samples.getFloat32(at * 4, true);
      if (!Number.isFinite(value)) return 'non-finite';
      if ((at & 3) === 3 && (value < 0 || value > 1)) return 'alpha-range';
    }
  }
  return `sha256:${hex(digest)}` === key ? 'ok' : 'mismatch';
}
