/**
 * PEWORK-266 (FLT-14, audit-A slice A9): the undo raster checkpoint cache, pure core.
 *
 * WHAT IT IS FOR. Undo today replays every earlier raster step from index 0 (ADR 0005, "The checkpoint cache, as
 * measured"). A checkpoint is the raster ONE layer had right after ONE history entry; replay of that layer can start
 * there instead of at the origin. This module only stores and accounts checkpoints. It renders nothing, replays
 * nothing and owns no history: the integration slice (useHistory.ts / history-replay.ts / materialization.ts, PH-01
 * handoff, see docs/briefs/raster-checkpoint-cache.md) decides what to put, get and retire.
 *
 * KEY: CONTENT-ADDRESSED. `(documentId, documentRevision, layerId, scaleKey, entryId, prefixIdentity)`.
 * `prefixIdentity` is `prefixIdentities(...)[index]` from raster-checkpoint-plan.ts: a hash of the replay baseline and
 * of `(entryId, disabled)` for every entry up to and including this one. A checkpoint is therefore only ever found
 * for the exact timeline prefix (and baseline) that produced it, whatever revision counters say: a stale checkpoint
 * cannot be served by construction (up to a 128-bit hash collision, see the plan module). `documentRevision` stays in
 * the key because a replaced document can reuse its id; `scaleKey` names the backing scale (device pixel ratio) the
 * raster was made at, because the same prefix replayed at another scale gives another raster.
 *
 * RETIREMENT IS HOUSEKEEPING, NOT CORRECTNESS. `retireBranch` / `retireEntry` / `dropDocument` free memory held for
 * timelines that no longer exist. Forgetting to call them wastes memory until LRU eviction; it never serves wrong pixels.
 *
 * BUDGET. A byte budget (default 512 MiB, ADR 0005 / ADR 0011) and an entry-count bound (default 1024). The bytes of
 * every value the cache owns, retired-but-pinned ones included, never exceed the budget. A `put` that does not fit
 * evicts least-recently-used unpinned entries (the most recent one therefore goes last); if that cannot make room the
 * put is refused and NOTHING changes.
 *
 * ANY REFUSED PUT CHANGES NOTHING except its refusal counter: no bytes, no order, no ledger hold, no disposal.
 *
 * LEDGER. Each stored checkpoint holds one `HolderLease` from `acquireHolder` (workspace-holder-lease.ts) on a fresh
 * identity. The lease is acquired before anything is evicted (a ledger refusal changes nothing) and released exactly
 * once, after the value's `dispose`, when the entry finally leaves.
 *
 * OWNERSHIP OF VALUES. On a successful `put` the cache owns the value and calls `dispose(value, reason)` exactly once
 * when it leaves; on a refused `put` the caller still owns it. A pinned entry that is retired leaves the index at once
 * (never served again) but is disposed only when its last pin is released.
 *
 * FAILURE IS A VALUE. Nothing here throws on hostile input (revoked proxies included). Caller objects are read once. A
 * throwing `dispose` or `release` is caught and counted in `stats()`. Callbacks run only after the cache's state is
 * final and never inside a mutation: a pin released from inside the ledger's `adopt` queues its disposal until the
 * mutation ends. A mutation or a new pin from inside `adopt` is refused (`reentrant`).
 */
import { acquireHolder, type HolderLease, type HolderLedger } from '../memory/workspace-holder-lease.ts';

export const MIB = 1024 * 1024;
/** ADR 0005 / ADR 0011: 512 MiB holds 8 checkpoints at 16 MP. */
export const DEFAULT_CHECKPOINT_BUDGET_BYTES = 512 * MIB;
export const DEFAULT_MAX_CHECKPOINT_ENTRIES = 1024;
export const MAX_CHECKPOINT_ENTRIES_LIMIT = 4096;
/** Longest accepted document, layer or entry id. */
export const MAX_CHECKPOINT_ID_LENGTH = 512;
/** Longest accepted `scaleKey` and `prefixIdentity`. */
export const MAX_CHECKPOINT_TAG_LENGTH = 128;
/** Longest timeline or identity list scanned in one call. */
export const MAX_CHECKPOINT_LIST_LENGTH = 1_000_000;

export type CheckpointKey = Readonly<{
  documentId: string;
  documentRevision: number;
  layerId: string;
  /** The backing scale the raster was made at, for example `dpr=2`. */
  scaleKey: string;
  entryId: string;
  /** `prefixIdentities(...)[index]` of this entry. */
  prefixIdentity: string;
}>;

export type RetireReason =
  'evicted' | 'trimmed' | 'retired-entry' | 'retired-branch' | 'dropped-document' | 'dropped-all';

export type CheckpointRefusalCode =
  | 'invalid-options'
  | 'invalid-key'
  | 'invalid-bytes'
  | 'invalid-list'
  | 'oversized'
  | 'no-room'
  | 'duplicate'
  | 'absent'
  | 'ledger-refused'
  | 'ledger-fault'
  | 'reentrant';

export type CheckpointRefusal = Readonly<{
  ok: false;
  code: CheckpointRefusalCode;
  message: string;
  /** For `oversized`, `no-room` and `ledger-refused`: the bytes asked for and the most that could be made available. */
  needed?: number;
  available?: number;
  /** For `ledger-refused`: the ledger's own code. */
  ledgerCode?: string;
}>;

export type CheckpointCacheOptions<T> = Readonly<{
  ledger: HolderLedger;
  budgetBytes?: number;
  maxEntries?: number;
  /** Frees a value that leaves the cache (closes an `ImageBitmap`, drops a canvas). Called exactly once per value. */
  dispose?: (value: T, reason: RetireReason) => void;
}>;

export type PutResult = Readonly<{ ok: true; evicted: number }> | CheckpointRefusal;
export type GetResult<T> =
  Readonly<{ hit: true; value: T; bytes: number }> | Readonly<{ hit: false; reason: 'invalid-key' | 'absent' }>;
export type PinHandle = Readonly<{ release(): void; readonly released: boolean }>;
/** A pin hands out the value it protects; use it only until `release()`. */
export type PinResult<T> = Readonly<{ ok: true; value: T; bytes: number; pin: PinHandle }> | CheckpointRefusal;
export type RetireReport = Readonly<{ ok: true; retired: number; deferred: number; kept: number }>;
export type NearestResult =
  | Readonly<{ ok: true; start: 'checkpoint'; index: number; replaySteps: number; key: CheckpointKey }>
  | Readonly<{ ok: true; start: 'origin'; replaySteps: number }>
  | CheckpointRefusal;

export type CheckpointStats = Readonly<{
  budgetBytes: number;
  maxEntries: number;
  /** Bytes of every value the cache still owns (live plus retired-but-pinned). Never above `budgetBytes`. */
  bytes: number;
  liveEntries: number;
  /** Retired entries kept alive only by a pin. */
  deferredEntries: number;
  pinnedEntries: number;
  hits: number;
  misses: number;
  evictions: number;
  disposeFailures: number;
  releaseFailures: number;
  refusals: Readonly<Partial<Record<CheckpointRefusalCode, number>>>;
}>;

export type CheckpointSnapshotEntry = Readonly<{ key: CheckpointKey; bytes: number; pins: number }>;

export type RasterCheckpointCache<T> = Readonly<{
  put(input: Readonly<{ key: CheckpointKey; value: T; bytes: number }>): PutResult;
  get(key: CheckpointKey): GetResult<T>;
  /** Holds an entry against eviction and disposal while a replay reads it. `release()` is idempotent. */
  pin(key: CheckpointKey): PinResult<T>;
  /** Retires the checkpoints of one entry id in one document, every layer, scale and prefix. */
  retireEntry(documentId: string, entryId: string): RetireReport | CheckpointRefusal;
  /**
   * Keeps only the document's checkpoints at `documentRevision` whose prefix identity is in `livePrefixIdentities`
   * (the identities of the live timeline); retires the rest of that document.
   */
  retireBranch(
    input: Readonly<{ documentId: string; documentRevision: number; livePrefixIdentities: readonly string[] }>
  ): RetireReport | CheckpointRefusal;
  /** Document closed or released: retire everything of it. */
  dropDocument(documentId: string): RetireReport | CheckpointRefusal;
  /** Device or context loss: retire everything. */
  dropAll(): RetireReport | CheckpointRefusal;
  /** Memory pressure: evict unpinned entries, least recent first, until `bytes <= targetBytes`. */
  trim(targetBytes: number): RetireReport | CheckpointRefusal;
  /**
   * The newest live checkpoint of one layer at or before `targetIndex`, matched by entry id AND prefix identity per
   * index. Does not touch recency.
   */
  nearestCheckpoint(
    query: Readonly<{
      documentId: string;
      documentRevision: number;
      layerId: string;
      scaleKey: string;
      timelineEntryIds: readonly string[];
      prefixIdentities: readonly string[];
      targetIndex: number;
    }>
  ): NearestResult;
  /**
   * Every index up to `targetIndex` (default: the whole timeline) with a live checkpoint of one layer and scale,
   * ascending: the per-layer input `resolveReplayStarts` needs for barriers. Does not touch recency.
   */
  cachedIndices(
    query: Readonly<{
      documentId: string;
      documentRevision: number;
      layerId: string;
      scaleKey: string;
      timelineEntryIds: readonly string[];
      prefixIdentities: readonly string[];
      targetIndex?: number;
    }>
  ): Readonly<{ ok: true; indices: readonly number[] }> | CheckpointRefusal;
  stats(): CheckpointStats;
  /** Live entries, least recently used first. */
  snapshot(): readonly CheckpointSnapshotEntry[];
}>;

type Entry<T> = {
  id: string;
  key: CheckpointKey;
  value: T;
  bytes: number;
  lease: HolderLease;
  pins: number;
  /** Set when the entry leaves the index; a pinned entry is disposed with this reason when its last pin goes. */
  retiredFor: RetireReason | null;
};

type Disposal<T> = Readonly<{ entry: Entry<T>; reason: RetireReason }>;

const refusal = (
  code: CheckpointRefusalCode,
  message: string,
  extra: Readonly<{ needed?: number; available?: number; ledgerCode?: string }> = {}
): CheckpointRefusal => Object.freeze({ ok: false, code, message, ...extra });

const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_CHECKPOINT_ID_LENGTH;
const isTag = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_CHECKPOINT_TAG_LENGTH;

/** An unambiguous composite id: every part is length-prefixed. */
const compositeId = (
  documentId: string,
  documentRevision: number,
  layerId: string,
  scaleKey: string,
  entryId: string,
  prefixIdentity: string
): string =>
  `${documentId.length}:${documentId}|${documentRevision}|${layerId.length}:${layerId}|${scaleKey.length}:${scaleKey}|` +
  `${entryId.length}:${entryId}|${prefixIdentity}`;

const idOf = (k: CheckpointKey): string =>
  compositeId(k.documentId, k.documentRevision, k.layerId, k.scaleKey, k.entryId, k.prefixIdentity);

/** Read a key once into a frozen copy, or `null`. */
function readKey(input: unknown): CheckpointKey | null {
  try {
    if (input === null || typeof input !== 'object') return null;
    const o = input as Record<string, unknown>;
    const documentId = o.documentId;
    const documentRevision = o.documentRevision;
    const layerId = o.layerId;
    const scaleKey = o.scaleKey;
    const entryId = o.entryId;
    const prefixIdentity = o.prefixIdentity;
    if (!isId(documentId) || !isId(layerId) || !isId(entryId)) return null;
    if (!isTag(scaleKey) || !isTag(prefixIdentity) || !isRevision(documentRevision)) return null;
    return Object.freeze({ documentId, documentRevision, layerId, scaleKey, entryId, prefixIdentity });
  } catch {
    return null;
  }
}

/** Read an array of strings once; `null` unless it is an array of valid strings within the bound. */
function readList(input: unknown, valid: (value: unknown) => value is string): string[] | null {
  try {
    if (!Array.isArray(input)) return null;
    const length: unknown = input.length;
    if (!isRevision(length) || length > MAX_CHECKPOINT_LIST_LENGTH) return null;
    const out: string[] = [];
    for (let i = 0; i < length; i += 1) {
      const value: unknown = input[i];
      if (!valid(value)) return null;
      out.push(value);
    }
    return out;
  } catch {
    return null;
  }
}

export function createRasterCheckpointCache<T>(
  options: CheckpointCacheOptions<T>
): Readonly<{ ok: true; cache: RasterCheckpointCache<T> }> | CheckpointRefusal {
  let budget: unknown;
  let maxEntriesOption: unknown;
  let disposeOption: unknown;
  let adopt: unknown;
  let release: unknown;
  let ledger: unknown;
  try {
    if (options === null || typeof options !== 'object') return refusal('invalid-options', 'options must be an object');
    ledger = options.ledger;
    budget = options.budgetBytes;
    maxEntriesOption = options.maxEntries;
    disposeOption = options.dispose;
    if (ledger !== null && typeof ledger === 'object') {
      adopt = (ledger as HolderLedger).adopt;
      release = (ledger as HolderLedger).release;
    }
  } catch {
    return refusal('invalid-options', 'options could not be read');
  }
  const budgetBytes = budget === undefined ? DEFAULT_CHECKPOINT_BUDGET_BYTES : budget;
  const maxEntries = maxEntriesOption === undefined ? DEFAULT_MAX_CHECKPOINT_ENTRIES : maxEntriesOption;
  if (typeof budgetBytes !== 'number' || !Number.isSafeInteger(budgetBytes) || budgetBytes < 1) {
    return refusal('invalid-options', 'budgetBytes must be a positive safe integer');
  }
  if (
    typeof maxEntries !== 'number' ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > MAX_CHECKPOINT_ENTRIES_LIMIT
  ) {
    return refusal('invalid-options', `maxEntries must be an integer in 1..${MAX_CHECKPOINT_ENTRIES_LIMIT}`);
  }
  if (disposeOption !== undefined && typeof disposeOption !== 'function') {
    return refusal('invalid-options', 'dispose must be a function');
  }
  if (typeof adopt !== 'function' || typeof release !== 'function') {
    return refusal('invalid-options', 'ledger must have adopt and release functions');
  }
  const holderLedger = ledger as HolderLedger;
  const dispose = disposeOption as ((value: T, reason: RetireReason) => void) | undefined;

  /** Live entries in recency order: the first is the least recently used, the last the most. */
  const live = new Map<string, Entry<T>>();
  /** Retired entries a pin still holds. */
  const deferred = new Set<Entry<T>>();
  /** Finishes requested (by a pin release) while a mutation ran; run when it ends. */
  const pendingFinish: Disposal<T>[] = [];
  let bytes = 0;
  let mutating = false;
  let serial = 0;
  const counts = { hits: 0, misses: 0, evictions: 0, disposeFailures: 0, releaseFailures: 0 };
  const refusals: Partial<Record<CheckpointRefusalCode, number>> = {};

  const refused = (r: CheckpointRefusal): CheckpointRefusal => {
    refusals[r.code] = (refusals[r.code] ?? 0) + 1;
    return r;
  };

  /**
   * Free one entry for good: the value first, then the ledger hold. Never throws. The caller has already taken the
   * entry's bytes out of `bytes`, at the moment it left the cache's ownership.
   */
  const finish = (entry: Entry<T>, reason: RetireReason): void => {
    if (dispose) {
      try {
        dispose(entry.value, reason);
      } catch {
        counts.disposeFailures += 1;
      }
    }
    try {
      entry.lease.release();
    } catch {
      counts.releaseFailures += 1;
    }
  };

  /** Take a live entry out of the index. Unpinned: queue it for disposal. Pinned: keep it deferred. */
  const retireLive = (entry: Entry<T>, reason: RetireReason, out: Disposal<T>[]): 'retired' | 'deferred' => {
    live.delete(entry.id);
    entry.retiredFor = reason;
    if (entry.pins > 0) {
      deferred.add(entry);
      return 'deferred';
    }
    bytes -= entry.bytes;
    out.push({ entry, reason });
    return 'retired';
  };

  const retireWhere = (predicate: (entry: Entry<T>) => boolean, reason: RetireReason, out: Disposal<T>[]) => {
    let retired = 0;
    let delayed = 0;
    let kept = 0;
    // Deleting the visited entry while iterating a Map is safe.
    for (const entry of live.values()) {
      if (!predicate(entry)) {
        kept += 1;
        continue;
      }
      if (retireLive(entry, reason, out) === 'retired') retired += 1;
      else delayed += 1;
    }
    return { retired, delayed, kept };
  };

  /** Run a mutation under the re-entrancy guard, then its disposals (and any queued ones) outside it. */
  const mutate = <R>(body: (out: Disposal<T>[]) => R): R | CheckpointRefusal => {
    if (mutating) return refused(refusal('reentrant', 'the cache is already inside a mutation'));
    mutating = true;
    const out: Disposal<T>[] = [];
    let result: R;
    try {
      result = body(out);
    } finally {
      mutating = false;
    }
    out.push(...pendingFinish.splice(0));
    for (const { entry, reason } of out) finish(entry, reason);
    return result;
  };

  const report = (retired: number, delayed: number, kept: number): RetireReport =>
    Object.freeze({ ok: true, retired, deferred: delayed, kept });

  const touch = (entry: Entry<T>): void => {
    live.delete(entry.id);
    live.set(entry.id, entry);
  };

  const put: RasterCheckpointCache<T>['put'] = (input) => {
    let rawKey: unknown;
    let value: unknown;
    let rawBytes: unknown;
    try {
      if (input === null || typeof input !== 'object') throw new TypeError('not an object');
      rawKey = input.key;
      value = input.value;
      rawBytes = input.bytes;
    } catch {
      return refused(refusal('invalid-key', 'put input could not be read'));
    }
    const key = readKey(rawKey);
    if (!key)
      return refused(refusal('invalid-key', 'key fields must be bounded non-empty strings and a revision >= 0'));
    if (typeof rawBytes !== 'number' || !Number.isSafeInteger(rawBytes) || rawBytes < 1) {
      return refused(refusal('invalid-bytes', 'bytes must be a positive safe integer'));
    }
    const size = rawBytes;
    if (size > budgetBytes) {
      return refused(
        refusal('oversized', `a ${size}-byte checkpoint exceeds the ${budgetBytes}-byte budget`, {
          needed: size,
          available: budgetBytes,
        })
      );
    }
    return mutate((out): PutResult => {
      const id = idOf(key);
      if (live.has(id)) return refused(refusal('duplicate', 'a checkpoint with this key is already stored'));
      // Plan the room first, least recent first; change nothing unless the whole put can succeed.
      let freeBytes = budgetBytes - bytes;
      let freeSlots = maxEntries - (live.size + deferred.size);
      const victims: Entry<T>[] = [];
      for (const entry of live.values()) {
        if (freeBytes >= size && freeSlots >= 1) break;
        if (entry.pins > 0) continue;
        victims.push(entry);
        freeBytes += entry.bytes;
        freeSlots += 1;
      }
      if (freeBytes < size || freeSlots < 1) {
        return refused(refusal('no-room', 'pinned checkpoints leave no room', { needed: size, available: freeBytes }));
      }
      serial += 1;
      const identity = Object.freeze({ kind: 'raster-checkpoint', serial });
      let acquired: ReturnType<typeof acquireHolder>;
      try {
        acquired = acquireHolder(holderLedger, identity, size);
      } catch {
        return refused(refusal('ledger-fault', 'the ledger threw a non-ledger error'));
      }
      if (!acquired.ok) {
        return refused(
          refusal('ledger-refused', `the workspace ledger refused: ${acquired.code}`, {
            ledgerCode: acquired.code,
            ...(acquired.needed !== undefined ? { needed: acquired.needed } : {}),
            ...(acquired.available !== undefined ? { available: acquired.available } : {}),
          })
        );
      }
      for (const victim of victims) {
        retireLive(victim, 'evicted', out);
        counts.evictions += 1;
      }
      live.set(id, { id, key, value: value as T, bytes: size, lease: acquired.lease, pins: 0, retiredFor: null });
      bytes += size;
      return Object.freeze({ ok: true, evicted: victims.length });
    });
  };

  const get: RasterCheckpointCache<T>['get'] = (rawKey) => {
    const key = readKey(rawKey);
    if (!key) {
      counts.misses += 1;
      return Object.freeze({ hit: false, reason: 'invalid-key' });
    }
    const entry = live.get(idOf(key));
    if (!entry) {
      counts.misses += 1;
      return Object.freeze({ hit: false, reason: 'absent' });
    }
    touch(entry);
    counts.hits += 1;
    return Object.freeze({ hit: true, value: entry.value, bytes: entry.bytes });
  };

  const pin: RasterCheckpointCache<T>['pin'] = (rawKey) => {
    const key = readKey(rawKey);
    if (!key)
      return refused(refusal('invalid-key', 'key fields must be bounded non-empty strings and a revision >= 0'));
    if (mutating) return refused(refusal('reentrant', 'the cache is already inside a mutation'));
    const entry = live.get(idOf(key));
    if (!entry) return refused(refusal('absent', 'no live checkpoint has this key'));
    entry.pins += 1;
    touch(entry);
    let released = false;
    const handle: PinHandle = Object.freeze({
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        entry.pins -= 1;
        if (entry.pins === 0 && entry.retiredFor !== null && deferred.delete(entry)) {
          bytes -= entry.bytes;
          if (mutating) pendingFinish.push({ entry, reason: entry.retiredFor });
          else finish(entry, entry.retiredFor);
        }
      },
    });
    return Object.freeze({ ok: true, value: entry.value, bytes: entry.bytes, pin: handle });
  };

  const retireEntry: RasterCheckpointCache<T>['retireEntry'] = (documentId, entryId) => {
    if (!isId(documentId) || !isId(entryId))
      return refused(refusal('invalid-key', 'documentId and entryId must be ids'));
    return mutate((out) => {
      const r = retireWhere((e) => e.key.documentId === documentId && e.key.entryId === entryId, 'retired-entry', out);
      return report(r.retired, r.delayed, r.kept);
    });
  };

  const retireBranch: RasterCheckpointCache<T>['retireBranch'] = (input) => {
    let documentId: unknown;
    let documentRevision: unknown;
    let rawLive: unknown;
    try {
      if (input === null || typeof input !== 'object') throw new TypeError('not an object');
      documentId = input.documentId;
      documentRevision = input.documentRevision;
      rawLive = input.livePrefixIdentities;
    } catch {
      return refused(refusal('invalid-key', 'retireBranch input could not be read'));
    }
    if (!isId(documentId) || !isRevision(documentRevision)) {
      return refused(refusal('invalid-key', 'documentId must be an id and documentRevision >= 0'));
    }
    const liveIdentities = readList(rawLive, isTag);
    if (!liveIdentities) return refused(refusal('invalid-list', 'livePrefixIdentities must be an array of identities'));
    const keep = new Set(liveIdentities);
    return mutate((out) => {
      const r = retireWhere(
        (e) =>
          e.key.documentId === documentId &&
          (e.key.documentRevision !== documentRevision || !keep.has(e.key.prefixIdentity)),
        'retired-branch',
        out
      );
      return report(r.retired, r.delayed, r.kept);
    });
  };

  const dropDocument: RasterCheckpointCache<T>['dropDocument'] = (documentId) => {
    if (!isId(documentId)) return refused(refusal('invalid-key', 'documentId must be an id'));
    return mutate((out) => {
      const r = retireWhere((e) => e.key.documentId === documentId, 'dropped-document', out);
      return report(r.retired, r.delayed, r.kept);
    });
  };

  const dropAll: RasterCheckpointCache<T>['dropAll'] = () =>
    mutate((out) => {
      const r = retireWhere(() => true, 'dropped-all', out);
      return report(r.retired, r.delayed, r.kept);
    });

  const trim: RasterCheckpointCache<T>['trim'] = (targetBytes) => {
    if (typeof targetBytes !== 'number' || !Number.isSafeInteger(targetBytes) || targetBytes < 0) {
      return refused(refusal('invalid-bytes', 'targetBytes must be a non-negative safe integer'));
    }
    return mutate((out) => {
      let retired = 0;
      for (const entry of live.values()) {
        if (bytes <= targetBytes) break;
        if (entry.pins > 0) continue;
        retireLive(entry, 'trimmed', out);
        retired += 1;
        counts.evictions += 1;
      }
      return report(retired, 0, live.size);
    });
  };

  type TimelineQuery = {
    documentId: string;
    documentRevision: number;
    layerId: string;
    scaleKey: string;
    entries: string[];
    identities: string[];
    targetIndex: number;
  };

  /** Read a timeline query once; `targetIndex` defaults to the last index when `allowNoTarget`. */
  const readTimelineQuery = (query: unknown, allowNoTarget: boolean): TimelineQuery | CheckpointRefusal => {
    let documentId: unknown;
    let documentRevision: unknown;
    let layerId: unknown;
    let scaleKey: unknown;
    let rawEntries: unknown;
    let rawIdentities: unknown;
    let targetIndex: unknown;
    try {
      if (query === null || typeof query !== 'object') throw new TypeError('not an object');
      const o = query as Record<string, unknown>;
      documentId = o.documentId;
      documentRevision = o.documentRevision;
      layerId = o.layerId;
      scaleKey = o.scaleKey;
      rawEntries = o.timelineEntryIds;
      rawIdentities = o.prefixIdentities;
      targetIndex = o.targetIndex;
    } catch {
      return refused(refusal('invalid-key', 'query could not be read'));
    }
    if (!isId(documentId) || !isId(layerId) || !isTag(scaleKey) || !isRevision(documentRevision)) {
      return refused(refusal('invalid-key', 'query ids, scale or revision are invalid'));
    }
    const entries = readList(rawEntries, isId);
    const identities = readList(rawIdentities, isTag);
    if (!entries || !identities || entries.length !== identities.length) {
      return refused(refusal('invalid-list', 'timelineEntryIds and prefixIdentities must be equal-length id arrays'));
    }
    if (allowNoTarget && targetIndex === undefined) targetIndex = entries.length - 1;
    if (!isRevision(targetIndex) || targetIndex >= entries.length) {
      if (!(allowNoTarget && entries.length === 0 && targetIndex === -1)) {
        return refused(refusal('invalid-key', 'targetIndex must index the timeline'));
      }
    }
    return {
      documentId,
      documentRevision,
      layerId,
      scaleKey,
      entries,
      identities,
      targetIndex: targetIndex as number,
    };
  };

  const liveAt = (q: TimelineQuery, i: number): Entry<T> | undefined =>
    live.get(compositeId(q.documentId, q.documentRevision, q.layerId, q.scaleKey, q.entries[i], q.identities[i]));

  const nearestCheckpoint: RasterCheckpointCache<T>['nearestCheckpoint'] = (query) => {
    const q = readTimelineQuery(query, false);
    if ('ok' in q) return q;
    for (let i = q.targetIndex; i >= 0; i -= 1) {
      const entry = liveAt(q, i);
      if (entry) {
        return Object.freeze({
          ok: true,
          start: 'checkpoint',
          index: i,
          replaySteps: q.targetIndex - i,
          key: entry.key,
        });
      }
    }
    return Object.freeze({ ok: true, start: 'origin', replaySteps: q.targetIndex + 1 });
  };

  const cachedIndices: RasterCheckpointCache<T>['cachedIndices'] = (query) => {
    const q = readTimelineQuery(query, true);
    if ('ok' in q) return q;
    const indices: number[] = [];
    for (let i = 0; i <= q.targetIndex; i += 1) if (liveAt(q, i)) indices.push(i);
    return Object.freeze({ ok: true, indices: Object.freeze(indices) });
  };

  const stats: RasterCheckpointCache<T>['stats'] = () => {
    let pinnedEntries = deferred.size;
    for (const entry of live.values()) if (entry.pins > 0) pinnedEntries += 1;
    return Object.freeze({
      budgetBytes,
      maxEntries,
      bytes,
      liveEntries: live.size,
      deferredEntries: deferred.size,
      pinnedEntries,
      ...counts,
      refusals: Object.freeze({ ...refusals }),
    });
  };

  const snapshot: RasterCheckpointCache<T>['snapshot'] = () =>
    Object.freeze(Array.from(live.values(), (e) => Object.freeze({ key: e.key, bytes: e.bytes, pins: e.pins })));

  const cache: RasterCheckpointCache<T> = Object.freeze({
    put,
    get,
    pin,
    retireEntry,
    retireBranch,
    dropDocument,
    dropAll,
    trim,
    nearestCheckpoint,
    cachedIndices,
    stats,
    snapshot,
  });
  return Object.freeze({ ok: true, cache });
}
