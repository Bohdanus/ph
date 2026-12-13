/**
 * Tile residency (PH-09, PEWORK-90, slice 1). Pure bookkeeping over a `MemoryBudget`: which tiles
 * are in memory, who pins them, which may be evicted, and what a loss costs. No GPU objects, no
 * timers, no `Date.now`: ordering uses a logical clock that advances once per touch.
 *
 * ONE TABLE MANAGES ONE ALLOCATION CLASS (`residentClass`, 'gpu-atlas' for the GPU atlas). Every
 * tracked tile owns one budget reservation of its bytes in that class: `reserved` while the tile is
 * loading (allocated, not yet usable), `committed` once it is resident, released when it leaves.
 * Residency is therefore never counted twice and never counted by a second book.
 *
 * STATES. A tile is `absent` (not tracked), `loading`, `resident-clean`, `resident-dirty` or
 * `evicting`. Only the two resident states are renderable: `isRenderable` is false for a tile that
 * is allocated but not yet filled, so a loading tile is never drawn as if it held content. A
 * loading tile is loading either to READ (a page-in from a backing owner) or to be WRITTEN (an
 * output slot a job will fill).
 *
 * REVISIONS AND ACKNOWLEDGEMENT. A tile carries the revision of the content it holds and the last
 * revision a BACKING OWNER acknowledged (`ackedRevision`). A clean tile always has them equal. A
 * write makes it dirty at its revision, and only `acknowledgeBacked(key, revision)` from the
 * backing owner makes it clean again; an acknowledgement for any other revision is ignored. A
 * dirty tile whose revision equals `ackedRevision` (a revision republished, for example by an undo
 * that restores acknowledged content) is still dirty: the table cannot see the bytes, so it takes
 * a fresh acknowledgement rather than trusting an old one. Queuing a readback, starting a copy, or finishing a job acknowledges NOTHING. The
 * adapters at the bottom (`acknowledgeFromBacking`, `transferAndAcknowledge`) show the intended
 * source: the PH-06 CPU store (`ContentBacking.has`, `ContentStore.refsOf`) saying it holds the
 * bytes. A failed transfer or a failed acknowledgement calls `reportBackingFailure`: the tile
 * stays dirty, stays non-evictable, and the failure is a typed value in the diagnostics. When a
 * newer revision supersedes a dirty one that was never acknowledged, that is counted
 * (`supersededUnbacked`) and listed on the tile; the table cannot know whether history can rebuild
 * it, so it says so instead of staying silent.
 *
 * EVICTION. A tile is a candidate only when it is resident-clean, acknowledged, unpinned, not in
 * flight and not claimed by a writer. Candidates are ordered least recently used first by the
 * logical clock; ties cannot occur because every touch takes a fresh tick. `evict` refuses
 * anything else with a typed `ResidencyError` and changes nothing. `ensureResident` PLANS first:
 * it computes the shortest LRU prefix of candidates whose release would let the whole request fit,
 * and refuses without touching anything when no prefix does; only then does it evict and reserve.
 * The planning uses `MemoryBudget.check`, the arithmetic `reserveAll` itself applies.
 *
 * PINS are per owner: `pin(key, owner)` is a set, so one owner pins a tile at most once, and
 * `unpinOwner(owner)` drops exactly that owner's pins. IN-FLIGHT is a separate counter for work
 * the GPU may still be doing on a tile after its logical owner let go: a tile with in-flight work
 * is not evictable even when unpinned.
 *
 * WRITERS. A job that will write a tile claims it (`pendingWrite`); a second claimant is refused
 * with a transient `tile-busy`. The claim is released by `finishWrite` or `abortWrite`. A tile
 * produced by a failed or cancelled job is never published: the executor contract is that outputs
 * become visible only through `finishWrite`, which the scheduler calls on executor success.
 *
 * RECONCILIATION. `dropResident` models device loss and worker restart for tables whose class is
 * in a domain that the cause destroys (`CLASS_DOMAIN`): every tile is dropped, its bytes returned,
 * and the report lists exactly which dirty tiles were LOST (newest revision gone, with the last
 * acknowledged revision, if any, still recoverable from the backing) and which clean tiles are
 * recoverable. A dirty tile is never reported clean. The table's `epoch` advances so a load that
 * completes after the loss is ignored. `closeDocument` drops a document's tiles; dirty
 * unacknowledged tiles are retained unless the caller says `discardDirty`, and busy tiles are
 * retained and reported.
 *
 * NOT HERE: the GPU atlas itself, slot assignment, the page table, page-in bandwidth, and ordering
 * of one job's read against another job's write of the same tile (callers need a dependency graph;
 * this table only refuses two concurrent writers).
 */
import type { ContentId } from './content';
import type { ContentBacking, ContentStore } from './content-store';
import {
  type AllocationClass,
  type BudgetRefusal,
  CLASS_DOMAIN,
  type ClassBytes,
  type MemoryBudget,
  type Reservation,
  type ReservationRequest,
} from './memory-budget';
import { type TileCoord, tileKey } from './tile-address';

export type TileState = 'absent' | 'loading' | 'resident-clean' | 'resident-dirty' | 'evicting';

export type ResidencyErrorCode =
  | 'invalid-argument'
  | 'unknown-tile'
  | 'loading'
  | 'evicting'
  | 'pinned'
  | 'in-flight'
  | 'dirty-unacknowledged'
  | 'not-resident'
  | 'revision'
  | 'state'
  | 'internal';

/** A refused operation with a stable `code`. Nothing was changed when one is thrown. */
export class ResidencyError extends Error {
  readonly code: ResidencyErrorCode;
  constructor(code: ResidencyErrorCode, message: string) {
    super(message);
    this.name = 'ResidencyError';
    this.code = code;
  }
}

/** The residency key of a tile of a layer. Opaque to the table; unique per (layer, coordinate). */
export const residencyKey = (layerId: string, coord: TileCoord): string => `${layerId}/${tileKey(coord)}`;

export type TileFailure = Readonly<{
  code: 'backing-failed';
  key: string;
  revision: number;
  message: string;
}>;

export type TileInfo = Readonly<{
  key: string;
  state: TileState;
  bytes: number;
  documentId: string;
  /** The revision held (or, for a tile loading to be written, the revision it will hold). */
  revision: number;
  /** The last revision a backing owner acknowledged; null if none ever was. */
  ackedRevision: number | null;
  loadingFor: 'read' | 'write' | null;
  pins: readonly string[];
  inFlight: number;
  writer: string | null;
  lastUse: number;
  failure: TileFailure | null;
  /** Dirty revisions replaced before any acknowledgement. */
  supersededUnbacked: readonly number[];
}>;

type Tile = {
  readonly key: string;
  readonly bytes: number;
  readonly documentId: string;
  readonly epoch: number;
  readonly handle: Reservation;
  state: Exclude<TileState, 'absent'>;
  purpose: 'read' | 'write' | null;
  revision: number;
  ackedRevision: number | null;
  pendingWrite: { owner: string; revision: number } | null;
  readonly pins: Set<string>;
  inFlight: number;
  lastUse: number;
  failure: TileFailure | null;
  readonly superseded: number[];
};

/** What a job wants of one tile. At least one revision is required. */
export type TileWant = Readonly<{
  key: string;
  /** The tile's bytes in the table's class. */
  bytes: number;
  /** The revision the job reads. Absent tiles are paged in at this revision. */
  readRevision?: number;
  /** The revision the job will produce. Absent tiles are allocated to be written. */
  writeRevision?: number;
}>;

export type EnsureRequest = Readonly<{
  /** Pin owner: normally the job id. */
  owner: string;
  documentId: string;
  /** Accounting label for the extra reservation. */
  revision: string;
  wants: readonly TileWant[];
  /** Scratch and other non-tile bytes, taken in the same atomic transaction. */
  extra?: ClassBytes;
}>;

export type EnsureRefusalCode =
  /** Larger than the caps even once every releasable reservation drained, with only retained pools left: waiting cannot help. */
  | 'unsatisfiable'
  /** Would fit if pinned, dirty or in-flight tiles went away: waiting can help. */
  | 'blocked'
  /** A tile is being evicted or has another writer: waiting can help. */
  | 'tile-busy'
  /** A tile is at another revision than the job expects: the job is stale. */
  | 'stale-revision';

export type EnsureOutcome =
  | Readonly<{
      ok: true;
      /** The table epoch the request ran in; later completions must quote it. */
      epoch: number;
      /** Keys this request began loading: the caller must run their page-ins. */
      started: readonly string[];
      /** Keys of the request whose read content is not resident yet (started plus joined). */
      waiting: readonly string[];
      /** Keys evicted to make room, in eviction order. */
      evicted: readonly string[];
      /** The reservation for `extra`, or null when none was asked for. */
      extra: Reservation | null;
    }>
  | Readonly<{
      ok: false;
      code: EnsureRefusalCode;
      key: string | null;
      budget: BudgetRefusal | null;
      /** Bytes of tiles that could have been evicted and still were not enough. */
      evictableBytes: number;
      detail: string;
    }>;

export type AckResult = 'acknowledged' | 'already-acknowledged' | 'stale' | 'unknown-tile' | 'not-resident';

export type LossCause = 'device-loss' | 'worker-restart';

export type TileLoss = Readonly<{
  key: string;
  documentId: string;
  bytes: number;
  /** The state the tile was in when it was lost. */
  state: TileState;
  revision: number;
  /** The last acknowledged revision, still held by the backing; null if there is none. */
  recoverableRevision: number | null;
}>;

export type LossReport = Readonly<{
  cause: LossCause;
  /** False when this table's class survives the cause: nothing was changed. */
  applies: boolean;
  epoch: number;
  droppedTiles: number;
  droppedBytes: number;
  pinsDropped: number;
  /** Dirty tiles whose newest revision is gone. NEVER reported clean. */
  lost: readonly TileLoss[];
  /** Clean tiles: backed, can be paged in again. */
  recoverable: readonly TileLoss[];
  /** Tiles that were loading or evicting: their in-flight work is void. */
  interrupted: readonly TileLoss[];
}>;

export type CloseReport = Readonly<{
  released: number;
  releasedBytes: number;
  /** Dirty tiles dropped because the caller said `discardDirty`: an explicit loss. */
  discarded: readonly TileLoss[];
  /** Dirty tiles kept because they hold the only copy. */
  retainedDirty: readonly TileLoss[];
  /** Pinned, in-flight, loading, evicting or claimed tiles, kept until they settle. */
  busy: readonly TileLoss[];
}>;

export type ResidencyCounters = Readonly<{
  pinsTaken: number;
  pinsReleased: number;
  /** Pins that vanished with their tile (loss, failed load) instead of being released. */
  pinsDropped: number;
  /** `unpin` calls that found nothing to release. */
  redundantUnpins: number;
  evictions: number;
  loadsStarted: number;
  loadsCompleted: number;
  loadsFailed: number;
  loadsAborted: number;
  supersededUnbacked: number;
  backingFailures: number;
}>;

export type ResidencyDiagnostics = Readonly<{
  residentClass: AllocationClass;
  epoch: number;
  tiles: number;
  byState: Readonly<Record<Exclude<TileState, 'absent'>, Readonly<{ tiles: number; bytes: number }>>>;
  byRevision: readonly Readonly<{ revision: string; tiles: number; bytes: number }>[];
  pins: number;
  pinOwners: readonly Readonly<{ owner: string; pins: number }>[];
  inFlightTiles: number;
  writers: number;
  evictable: Readonly<{ tiles: number; bytes: number }>;
  dirtyUnacknowledged: Readonly<{ tiles: number; bytes: number }>;
  failures: readonly TileFailure[];
  counters: ResidencyCounters;
}>;

export type ResidencyOptions = Readonly<{
  budget: MemoryBudget;
  /** The class this table manages and charges every tile to. */
  residentClass: AllocationClass;
  /** Builds the budget revision label of a tile. Default `${documentId}@r${revision}`. */
  labelOf?: (documentId: string, revision: number) => string;
}>;

const defaultLabel = (documentId: string, revision: number): string => `${documentId}@r${revision}`;

const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

function invalid(message: string): never {
  throw new ResidencyError('invalid-argument', message);
}

/** Throws `ResidencyError('invalid-argument')` for a malformed list of wants. */
export function assertWants(wants: readonly TileWant[]): void {
  const keys = new Set<string>();
  for (const want of wants) {
    if (!nonEmpty(want.key)) invalid('a want needs a key');
    if (keys.has(want.key)) invalid(`tile ${want.key} is wanted twice in one request`);
    keys.add(want.key);
    if (!isIndex(want.bytes) || want.bytes < 1) invalid(`${want.key}: bytes must be a positive integer`);
    if (want.readRevision === undefined && want.writeRevision === undefined) {
      invalid(`${want.key}: a want needs a readRevision or a writeRevision`);
    }
    if (want.readRevision !== undefined && !isIndex(want.readRevision)) invalid(`${want.key}: bad readRevision`);
    if (want.writeRevision !== undefined && !isIndex(want.writeRevision)) invalid(`${want.key}: bad writeRevision`);
  }
}

export class ResidencyTable {
  readonly residentClass: AllocationClass;
  readonly #budget: MemoryBudget;
  readonly #labelOf: (documentId: string, revision: number) => string;
  readonly #tiles = new Map<string, Tile>();
  readonly #ownerPins = new Map<string, Set<string>>();
  #epoch = 0;
  #clock = 0;
  #counters = {
    pinsTaken: 0,
    pinsReleased: 0,
    pinsDropped: 0,
    redundantUnpins: 0,
    evictions: 0,
    loadsStarted: 0,
    loadsCompleted: 0,
    loadsFailed: 0,
    loadsAborted: 0,
    supersededUnbacked: 0,
    backingFailures: 0,
  };

  constructor(options: ResidencyOptions) {
    this.#budget = options.budget;
    this.residentClass = options.residentClass;
    this.#labelOf = options.labelOf ?? defaultLabel;
  }

  get epoch(): number {
    return this.#epoch;
  }

  stateOf(key: string): TileState {
    return this.#tiles.get(key)?.state ?? 'absent';
  }

  /** True only for a tile whose content is in memory. A tile allocated but not filled is not. */
  isRenderable(key: string): boolean {
    const state = this.#tiles.get(key)?.state;
    return state === 'resident-clean' || state === 'resident-dirty';
  }

  describe(key: string): TileInfo | null {
    const tile = this.#tiles.get(key);
    return tile ? this.#info(tile) : null;
  }

  /** Every tracked tile, sorted by key. */
  tiles(): readonly TileInfo[] {
    return [...this.#tiles.values()].sort(byKey).map((tile) => this.#info(tile));
  }

  /** Tiles whose newest revision no backing owner holds, sorted by key. */
  dirtyTiles(): readonly TileInfo[] {
    return this.tiles().filter((tile) => tile.state === 'resident-dirty');
  }

  /** Keys that could be evicted now, least recently used first. */
  evictCandidates(): readonly string[] {
    return this.#candidates().map((tile) => tile.key);
  }

  /** Marks a tile as used now (the LRU clock). False when it is not tracked. */
  touch(key: string): boolean {
    const tile = this.#tiles.get(key);
    if (!tile) return false;
    tile.lastUse = ++this.#clock;
    return true;
  }

  // ---- pins and in-flight ------------------------------------------------------------------

  /** Pins a loading or resident tile for `owner`. False when it was already pinned by that owner. */
  pin(key: string, owner: string): boolean {
    if (!nonEmpty(owner)) invalid('a pin needs an owner');
    const tile = this.#need(key);
    if (tile.state === 'evicting') throw new ResidencyError('evicting', `${key} is being evicted`);
    return this.#pin(tile, owner);
  }

  /** Releases one owner's pin on one tile. False when there was none. */
  unpin(key: string, owner: string): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || !tile.pins.delete(owner)) {
      this.#counters.redundantUnpins++;
      return false;
    }
    this.#ownerPins.get(owner)?.delete(key);
    if (this.#ownerPins.get(owner)?.size === 0) this.#ownerPins.delete(owner);
    this.#counters.pinsReleased++;
    return true;
  }

  /** Releases every pin `owner` holds and returns how many. Pins of other owners are untouched. */
  unpinOwner(owner: string): number {
    const keys = [...(this.#ownerPins.get(owner) ?? [])];
    for (const key of keys) {
      const tile = this.#tiles.get(key);
      if (tile?.pins.delete(owner)) this.#counters.pinsReleased++;
    }
    this.#ownerPins.delete(owner);
    return keys.length;
  }

  pinsOf(key: string): readonly string[] {
    return [...(this.#tiles.get(key)?.pins ?? [])].sort();
  }

  /** Marks work in flight on a tile: it cannot be evicted until `clearInFlight` balances it. */
  markInFlight(key: string): void {
    this.#need(key).inFlight++;
  }

  /** Balances one `markInFlight`. False when the tile is gone or nothing was in flight. */
  clearInFlight(key: string): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || tile.inFlight === 0) return false;
    tile.inFlight--;
    return true;
  }

  // ---- ensure ------------------------------------------------------------------------------

  /**
   * Makes a whole request resident and pinned, or refuses without changing anything. Tiles that
   * are not tracked get a reservation in `residentClass` (loading to read or to be written);
   * `extra` is reserved in the same atomic transaction; every tile of the request is pinned for
   * `owner`. If the request does not fit, the least recently used evictable tiles NOT in the
   * request are evicted, but only when evicting some prefix of them makes the request fit.
   */
  ensureResident(request: EnsureRequest): EnsureOutcome {
    if (!nonEmpty(request.owner) || !nonEmpty(request.documentId) || !nonEmpty(request.revision)) {
      invalid('a request needs an owner, a document and a revision label');
    }
    assertWants(request.wants);
    const keys = new Set(request.wants.map((want) => want.key));

    // Classify every want. Nothing is changed until the whole request is known to fit.
    const fresh: TileWant[] = [];
    for (const want of request.wants) {
      const tile = this.#tiles.get(want.key);
      if (!tile) {
        fresh.push(want);
        continue;
      }
      if (tile.bytes !== want.bytes) invalid(`${want.key}: tracked at ${tile.bytes} bytes, wanted at ${want.bytes}`);
      if (tile.state === 'evicting') return refusal('tile-busy', want.key, `${want.key} is being evicted`);
      if (want.writeRevision !== undefined) {
        if (tile.pendingWrite && tile.pendingWrite.owner !== request.owner) {
          return refusal('tile-busy', want.key, `${want.key} is claimed by writer ${tile.pendingWrite.owner}`);
        }
        if (tile.state !== 'loading' && want.writeRevision === tile.revision) {
          return refusal('stale-revision', want.key, `${want.key} already holds revision ${tile.revision}`);
        }
      }
      if (want.readRevision !== undefined) {
        if (tile.state === 'loading' && tile.purpose === 'write') {
          return refusal('tile-busy', want.key, `${want.key} is still being produced`);
        }
        if (tile.revision !== want.readRevision) {
          return refusal(
            'stale-revision',
            want.key,
            `${want.key} holds revision ${tile.revision}, the job reads ${want.readRevision}`
          );
        }
      }
    }

    const footprint: Partial<Record<AllocationClass, number>> = {};
    let wantBytes = 0;
    for (const want of request.wants) wantBytes += want.bytes;
    footprint[this.residentClass] = wantBytes;
    for (const [name, bytes] of Object.entries(request.extra ?? {})) {
      footprint[name as AllocationClass] = (footprint[name as AllocationClass] ?? 0) + (bytes as number);
    }
    const permanent = this.#budget.exceedsRetainedCaps(footprint);
    if (permanent) {
      return {
        ok: false,
        code: 'unsatisfiable',
        key: null,
        budget: permanent,
        evictableBytes: 0,
        detail: `${permanent.limit} cannot hold ${permanent.requestedBytes} bytes (${permanent.usedBytes} retained by pools)`,
      };
    }

    const transaction: ReservationRequest[] = fresh.map((want) => ({
      bytes: { [this.residentClass]: want.bytes },
      owner: `tile:${want.key}`,
      revision: this.#labelOf(request.documentId, (want.readRevision ?? want.writeRevision)!),
      documentId: request.documentId,
    }));
    const hasExtra = Object.values(request.extra ?? {}).some((bytes) => (bytes ?? 0) > 0);
    if (hasExtra) {
      transaction.push({
        bytes: request.extra!,
        owner: request.owner,
        revision: request.revision,
        documentId: request.documentId,
      });
    }

    // Plan: the shortest LRU prefix of evictable tiles outside the request that makes it fit.
    const plan: Tile[] = [];
    let blocked = this.#budget.check(transaction);
    if (blocked) {
      const candidates = this.#candidates().filter((tile) => !keys.has(tile.key));
      const evictableBytes = candidates.reduce((total, tile) => total + tile.bytes, 0);
      let freed = 0;
      for (const candidate of candidates) {
        plan.push(candidate);
        freed += candidate.bytes;
        blocked = this.#budget.check(transaction, { [this.residentClass]: freed });
        if (!blocked) break;
      }
      if (blocked) {
        return {
          ok: false,
          code: 'blocked',
          key: null,
          budget: blocked,
          evictableBytes,
          detail: `${blocked.limit} needs ${blocked.requestedBytes} bytes, ${blocked.availableBytes} available with every evictable tile gone`,
        };
      }
    }

    // Apply. Every eviction in the plan is a clean, acknowledged drop, so even an unexpected
    // failure below could not lose content.
    for (const tile of plan) this.#remove(tile, true);
    const reserved = this.#budget.reserveAll(transaction);
    if (!reserved.ok)
      throw new ResidencyError('internal', `a planned transaction was refused: ${reserved.refusal.limit}`);

    const started: string[] = [];
    fresh.forEach((want, index) => {
      const reading = want.readRevision !== undefined;
      const tile: Tile = {
        key: want.key,
        bytes: want.bytes,
        documentId: request.documentId,
        epoch: this.#epoch,
        handle: reserved.reservations[index]!,
        state: 'loading',
        purpose: reading ? 'read' : 'write',
        revision: (want.readRevision ?? want.writeRevision)!,
        ackedRevision: null,
        pendingWrite: null,
        pins: new Set(),
        inFlight: 0,
        lastUse: ++this.#clock,
        failure: null,
        superseded: [],
      };
      this.#tiles.set(tile.key, tile);
      if (reading) {
        started.push(tile.key);
        this.#counters.loadsStarted++;
      }
    });
    const waiting: string[] = [];
    for (const want of request.wants) {
      const tile = this.#tiles.get(want.key)!;
      this.#pin(tile, request.owner);
      tile.lastUse = ++this.#clock;
      if (want.writeRevision !== undefined) tile.pendingWrite = { owner: request.owner, revision: want.writeRevision };
      if (tile.state === 'loading' && tile.purpose === 'read') waiting.push(tile.key);
    }
    return {
      ok: true,
      epoch: this.#epoch,
      started,
      waiting,
      evicted: plan.map((tile) => tile.key),
      extra: hasExtra ? reserved.reservations[reserved.reservations.length - 1]! : null,
    };
  }

  // ---- loading and writing -----------------------------------------------------------------

  /** A page-in finished: the tile is resident and clean at its read revision. False if void. */
  completeLoad(key: string, epoch: number): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || tile.epoch !== epoch || tile.state !== 'loading' || tile.purpose !== 'read') return false;
    tile.state = 'resident-clean';
    tile.purpose = null;
    tile.ackedRevision = tile.revision;
    tile.lastUse = ++this.#clock;
    tile.handle.commit();
    this.#counters.loadsCompleted++;
    return true;
  }

  /** A page-in failed: the tile is untracked again and its bytes returned. False if void. */
  failLoad(key: string, epoch: number): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || tile.epoch !== epoch || tile.state !== 'loading' || tile.purpose !== 'read') return false;
    this.#remove(tile, false);
    this.#counters.loadsFailed++;
    return true;
  }

  /** Nobody wants a page-in that has not started: the tile is untracked and its bytes returned. */
  abortLoad(key: string, epoch: number): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || tile.epoch !== epoch || tile.state !== 'loading' || tile.purpose !== 'read') return false;
    this.#remove(tile, false);
    this.#counters.loadsAborted++;
    return true;
  }

  /**
   * The owner's job produced its output: the tile becomes resident-dirty at the claimed revision.
   * Never clean: only `acknowledgeBacked` does that. False when the claim or epoch is void.
   */
  finishWrite(key: string, owner: string, epoch: number): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || tile.epoch !== epoch || tile.pendingWrite?.owner !== owner) return false;
    if (tile.state === 'loading' && tile.purpose === 'read') return false;
    if (tile.state === 'evicting') return false;
    if (tile.state === 'resident-dirty' && tile.ackedRevision !== tile.revision) this.#supersede(tile);
    tile.revision = tile.pendingWrite.revision;
    tile.pendingWrite = null;
    tile.state = 'resident-dirty';
    tile.purpose = null;
    tile.failure = null;
    tile.lastUse = ++this.#clock;
    if (tile.handle.state === 'reserved') tile.handle.commit();
    tile.handle.relabel(this.#labelOf(tile.documentId, tile.revision));
    return true;
  }

  /**
   * The owner's claim is void (cancelled or failed job). A tile that was only allocated for the
   * write is untracked again and its bytes returned; a resident tile is left exactly as it was.
   */
  abortWrite(key: string, owner: string): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || tile.pendingWrite?.owner !== owner) return false;
    tile.pendingWrite = null;
    if (tile.state === 'loading' && tile.purpose === 'write') this.#remove(tile, false);
    return true;
  }

  /** Aborts every write claim `owner` holds and returns how many. */
  abortWritesOf(owner: string): number {
    let aborted = 0;
    for (const tile of [...this.#tiles.values()]) {
      if (tile.pendingWrite?.owner === owner) {
        this.abortWrite(tile.key, owner);
        aborted++;
      }
    }
    return aborted;
  }

  /** An edit outside any job: a resident tile now holds `revision`, which no backing owner holds. */
  markDirty(key: string, revision: number): void {
    if (!isIndex(revision)) invalid('revision must be a non-negative integer');
    const tile = this.#need(key);
    if (tile.state !== 'resident-clean' && tile.state !== 'resident-dirty') {
      throw new ResidencyError('not-resident', `${key} is ${tile.state}, not resident`);
    }
    if (tile.revision === revision) throw new ResidencyError('revision', `${key} already holds revision ${revision}`);
    if (tile.state === 'resident-dirty' && tile.ackedRevision !== tile.revision) this.#supersede(tile);
    tile.revision = revision;
    tile.state = 'resident-dirty';
    tile.failure = null;
    tile.lastUse = ++this.#clock;
    tile.handle.relabel(this.#labelOf(tile.documentId, revision));
  }

  // ---- acknowledgement ---------------------------------------------------------------------

  /**
   * The BACKING OWNER holds `revision` of this tile. Only a call for the tile's current revision
   * makes a dirty tile clean; a stale revision is ignored and changes nothing.
   */
  acknowledgeBacked(key: string, revision: number): AckResult {
    const tile = this.#tiles.get(key);
    if (!tile) return 'unknown-tile';
    if (tile.state === 'loading' || tile.state === 'evicting') return 'not-resident';
    if (tile.revision !== revision) return 'stale';
    if (tile.state === 'resident-clean') return 'already-acknowledged';
    tile.state = 'resident-clean';
    tile.ackedRevision = revision;
    tile.failure = null;
    return 'acknowledged';
  }

  /**
   * A transfer or acknowledgement for `revision` failed. The tile stays dirty and non-evictable and
   * the failure is returned (and listed in the diagnostics). Null when the failure is stale: it
   * concerns a revision the tile no longer holds, or a tile that is not dirty.
   */
  reportBackingFailure(key: string, revision: number, error: unknown): TileFailure | null {
    const tile = this.#tiles.get(key);
    if (!tile || tile.state !== 'resident-dirty' || tile.revision !== revision) return null;
    tile.failure = {
      code: 'backing-failed',
      key,
      revision,
      message: error instanceof Error ? error.message : String(error),
    };
    this.#counters.backingFailures++;
    return tile.failure;
  }

  // ---- eviction ----------------------------------------------------------------------------

  /** Starts evicting: the tile stops being renderable and pinnable; its bytes stay counted. */
  beginEvict(key: string): void {
    const tile = this.#need(key);
    this.#assertEvictable(tile);
    tile.state = 'evicting';
  }

  /** Finishes an eviction begun with `beginEvict`: the bytes are returned. */
  completeEvict(key: string): void {
    const tile = this.#need(key);
    if (tile.state !== 'evicting') throw new ResidencyError('state', `${key} is ${tile.state}, not evicting`);
    this.#remove(tile, true);
  }

  /** Evicts one tile, or throws a typed `ResidencyError` and changes nothing. */
  evict(key: string): void {
    this.beginEvict(key);
    this.completeEvict(key);
  }

  // ---- reconciliation ----------------------------------------------------------------------

  /**
   * Device loss or worker restart. Applies when this table's class is in a domain the cause
   * destroys; otherwise reports `applies: false` and changes nothing.
   */
  dropResident(cause: LossCause): LossReport {
    const domain = CLASS_DOMAIN[this.residentClass];
    const applies = cause === 'device-loss' ? domain === 'gpu' : domain === 'gpu' || domain === 'worker';
    const lost: TileLoss[] = [];
    const recoverable: TileLoss[] = [];
    const interrupted: TileLoss[] = [];
    let droppedBytes = 0;
    let pinsDropped = 0;
    let droppedTiles = 0;
    if (applies) {
      for (const tile of [...this.#tiles.values()].sort(byKey)) {
        const loss = this.#loss(tile);
        if (tile.state === 'resident-dirty') lost.push(loss);
        else if (tile.state === 'resident-clean') recoverable.push(loss);
        else interrupted.push(loss);
        pinsDropped += tile.pins.size;
        droppedBytes += tile.bytes;
        droppedTiles++;
        this.#remove(tile, false);
      }
      this.#epoch++;
    }
    return {
      cause,
      applies,
      epoch: this.#epoch,
      droppedTiles,
      droppedBytes,
      pinsDropped,
      lost,
      recoverable,
      interrupted,
    };
  }

  /**
   * A document is closing. Clean, idle tiles are dropped. Dirty unacknowledged tiles are KEPT
   * unless `discardDirty` is set, and then listed as discarded: the caller chose that loss. Tiles
   * that are pinned, in flight, loading, evicting or claimed are kept and listed as busy.
   */
  closeDocument(documentId: string, options: Readonly<{ discardDirty?: boolean }> = {}): CloseReport {
    const discarded: TileLoss[] = [];
    const retainedDirty: TileLoss[] = [];
    const busy: TileLoss[] = [];
    let released = 0;
    let releasedBytes = 0;
    for (const tile of [...this.#tiles.values()].sort(byKey)) {
      if (tile.documentId !== documentId) continue;
      const idle = tile.pins.size === 0 && tile.inFlight === 0 && tile.pendingWrite === null;
      const resident = tile.state === 'resident-clean' || tile.state === 'resident-dirty';
      if (!idle || !resident) {
        busy.push(this.#loss(tile));
      } else if (tile.state === 'resident-dirty' && !options.discardDirty) {
        retainedDirty.push(this.#loss(tile));
      } else {
        if (tile.state === 'resident-dirty') discarded.push(this.#loss(tile));
        released++;
        releasedBytes += tile.bytes;
        this.#remove(tile, false);
      }
    }
    return { released, releasedBytes, discarded, retainedDirty, busy };
  }

  // ---- diagnostics and audit ---------------------------------------------------------------

  diagnostics(): ResidencyDiagnostics {
    const byState = {
      loading: { tiles: 0, bytes: 0 },
      'resident-clean': { tiles: 0, bytes: 0 },
      'resident-dirty': { tiles: 0, bytes: 0 },
      evicting: { tiles: 0, bytes: 0 },
    };
    const revisions = new Map<string, { tiles: number; bytes: number }>();
    const failures: TileFailure[] = [];
    let pins = 0;
    let inFlightTiles = 0;
    let writers = 0;
    let dirty = { tiles: 0, bytes: 0 };
    for (const tile of [...this.#tiles.values()].sort(byKey)) {
      byState[tile.state].tiles++;
      byState[tile.state].bytes += tile.bytes;
      const label = this.#labelOf(tile.documentId, tile.revision);
      const revision = revisions.get(label) ?? { tiles: 0, bytes: 0 };
      revision.tiles++;
      revision.bytes += tile.bytes;
      revisions.set(label, revision);
      pins += tile.pins.size;
      if (tile.inFlight > 0) inFlightTiles++;
      if (tile.pendingWrite) writers++;
      if (tile.state === 'resident-dirty') dirty = { tiles: dirty.tiles + 1, bytes: dirty.bytes + tile.bytes };
      if (tile.failure && tile.state === 'resident-dirty' && tile.failure.revision === tile.revision)
        failures.push(tile.failure);
    }
    const candidates = this.#candidates();
    const pinOwners = [...this.#ownerPins.entries()]
      .map(([owner, keys]) => ({ owner, pins: keys.size }))
      .sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
    return Object.freeze({
      residentClass: this.residentClass,
      epoch: this.#epoch,
      tiles: this.#tiles.size,
      byState,
      byRevision: [...revisions.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([revision, value]) => ({ revision, ...value })),
      pins,
      pinOwners,
      inFlightTiles,
      writers,
      evictable: { tiles: candidates.length, bytes: candidates.reduce((total, tile) => total + tile.bytes, 0) },
      dirtyUnacknowledged: dirty,
      failures,
      counters: { ...this.#counters },
    });
  }

  /** Internal consistency problems; empty means the table's books balance with the budget. */
  audit(): string[] {
    const problems: string[] = [];
    let pinned = 0;
    for (const tile of this.#tiles.values()) {
      pinned += tile.pins.size;
      if (tile.handle.state === 'released') problems.push(`${tile.key} holds a released reservation`);
      if (tile.handle.heldTotal() !== tile.bytes) {
        problems.push(`${tile.key} is ${tile.bytes} bytes but its reservation holds ${tile.handle.heldTotal()}`);
      }
      const committed = tile.handle.state === 'committed';
      if (committed !== (tile.state !== 'loading'))
        problems.push(`${tile.key} is ${tile.state} with a ${tile.handle.state} reservation`);
      if (tile.state === 'resident-clean' && tile.ackedRevision !== tile.revision)
        problems.push(`${tile.key} is clean but not acknowledged`);
      for (const owner of tile.pins) {
        if (!this.#ownerPins.get(owner)?.has(tile.key))
          problems.push(`${tile.key} is pinned by ${owner} without an owner entry`);
      }
    }
    let ownerEntries = 0;
    for (const [owner, keys] of this.#ownerPins) {
      ownerEntries += keys.size;
      for (const key of keys)
        if (!this.#tiles.get(key)?.pins.has(owner)) problems.push(`${owner} lists ${key} but does not pin it`);
    }
    if (ownerEntries !== pinned) problems.push(`owners list ${ownerEntries} pins but tiles hold ${pinned}`);
    const { pinsTaken, pinsReleased, pinsDropped } = this.#counters;
    if (pinsTaken - pinsReleased - pinsDropped !== pinned) {
      problems.push(
        `pins taken ${pinsTaken} - released ${pinsReleased} - dropped ${pinsDropped} is not the ${pinned} held`
      );
    }
    return problems;
  }

  // ---- internals ---------------------------------------------------------------------------

  #need(key: string): Tile {
    const tile = this.#tiles.get(key);
    if (!tile) throw new ResidencyError('unknown-tile', `${key} is not tracked`);
    return tile;
  }

  #pin(tile: Tile, owner: string): boolean {
    if (tile.pins.has(owner)) return false;
    tile.pins.add(owner);
    let keys = this.#ownerPins.get(owner);
    if (!keys) {
      keys = new Set();
      this.#ownerPins.set(owner, keys);
    }
    keys.add(tile.key);
    tile.lastUse = ++this.#clock;
    this.#counters.pinsTaken++;
    return true;
  }

  #supersede(tile: Tile): void {
    tile.superseded.push(tile.revision);
    this.#counters.supersededUnbacked++;
  }

  #isCandidate(tile: Tile): boolean {
    return (
      tile.state === 'resident-clean' &&
      tile.ackedRevision === tile.revision &&
      tile.pins.size === 0 &&
      tile.inFlight === 0 &&
      tile.pendingWrite === null
    );
  }

  #candidates(): Tile[] {
    return [...this.#tiles.values()].filter((tile) => this.#isCandidate(tile)).sort((a, b) => a.lastUse - b.lastUse);
  }

  #assertEvictable(tile: Tile): void {
    const { key } = tile;
    if (tile.state === 'loading') throw new ResidencyError('loading', `${key} is loading`);
    if (tile.state === 'evicting') throw new ResidencyError('evicting', `${key} is already being evicted`);
    if (tile.state === 'resident-dirty' || tile.ackedRevision !== tile.revision) {
      throw new ResidencyError(
        'dirty-unacknowledged',
        `${key} holds revision ${tile.revision} that no backing owner holds`
      );
    }
    if (tile.pins.size > 0)
      throw new ResidencyError('pinned', `${key} is pinned by ${[...tile.pins].sort().join(', ')}`);
    if (tile.inFlight > 0 || tile.pendingWrite !== null) {
      throw new ResidencyError('in-flight', `${key} has work in flight`);
    }
  }

  /** Untracks a tile, returns its bytes, and clears its pins from the owner index. */
  #remove(tile: Tile, evicted: boolean): void {
    for (const owner of tile.pins) {
      const keys = this.#ownerPins.get(owner);
      keys?.delete(tile.key);
      if (keys?.size === 0) this.#ownerPins.delete(owner);
      this.#counters.pinsDropped++;
    }
    tile.pins.clear();
    tile.handle.release();
    this.#tiles.delete(tile.key);
    if (evicted) this.#counters.evictions++;
  }

  #loss(tile: Tile): TileLoss {
    return {
      key: tile.key,
      documentId: tile.documentId,
      bytes: tile.bytes,
      state: tile.state,
      revision: tile.revision,
      recoverableRevision: tile.ackedRevision,
    };
  }

  #info(tile: Tile): TileInfo {
    return {
      key: tile.key,
      state: tile.state,
      bytes: tile.bytes,
      documentId: tile.documentId,
      revision: tile.revision,
      ackedRevision: tile.ackedRevision,
      loadingFor: tile.state === 'loading' ? tile.purpose : null,
      pins: [...tile.pins].sort(),
      inFlight: tile.inFlight,
      writer: tile.pendingWrite?.owner ?? null,
      lastUse: tile.lastUse,
      failure: tile.failure,
      supersededUnbacked: [...tile.superseded],
    };
  }
}

const byKey = (a: { key: string }, b: { key: string }): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

function refusal(code: EnsureRefusalCode, key: string, detail: string): EnsureOutcome {
  return { ok: false, code, key, budget: null, evictableBytes: 0, detail };
}

// ---------------------------------------------------------------------------------------------
// Acknowledgement adapters for the PH-06 CPU store. The residency table never trusts a queued
// transfer: it needs a backing owner to say it holds the bytes.
// ---------------------------------------------------------------------------------------------

/** Anything that can say whether it holds content: `ContentBacking`, or `probeOfStore(store)`. */
export type BackingProbe = Readonly<{ has(id: ContentId): boolean }>;

export type BackingOutcome =
  Readonly<{ ok: true; ack: AckResult }> | Readonly<{ ok: false; message: string; failure: TileFailure | null }>;

/** A `BackingProbe` over the PH-06 `ContentStore`: it holds the content while a reference does. */
export const probeOfStore = (store: Pick<ContentStore, 'refsOf'>): BackingProbe => ({
  has: (id) => store.refsOf(id) > 0,
});

/**
 * Acknowledges `revision` of a tile only if the backing owner reports that it holds `id`. If it
 * does not (or the probe throws), the tile stays dirty and the failure is recorded.
 */
export function acknowledgeFromBacking(
  table: ResidencyTable,
  key: string,
  revision: number,
  id: ContentId,
  backing: BackingProbe
): BackingOutcome {
  let held: boolean;
  try {
    held = backing.has(id);
  } catch (error) {
    return fail(table, key, revision, error);
  }
  if (!held) return fail(table, key, revision, new Error(`the backing owner does not hold ${id}`));
  return { ok: true, ack: table.acknowledgeBacked(key, revision) };
}

/**
 * Hands `payload` to a `ContentBacking` and acknowledges only if the backing then reports that it
 * holds `id`. A throwing `save`, or a backing that still lacks the content, leaves the tile dirty
 * and non-evictable with the failure recorded; nothing is marked clean on the strength of an
 * attempt.
 */
export function transferAndAcknowledge(
  table: ResidencyTable,
  key: string,
  revision: number,
  id: ContentId,
  payload: Uint8Array,
  backing: Pick<ContentBacking, 'has' | 'save'>
): BackingOutcome {
  try {
    if (!backing.has(id)) backing.save(id, payload);
  } catch (error) {
    return fail(table, key, revision, error);
  }
  return acknowledgeFromBacking(table, key, revision, id, backing);
}

function fail(table: ResidencyTable, key: string, revision: number, error: unknown): BackingOutcome {
  const failure = table.reportBackingFailure(key, revision, error);
  return { ok: false, message: error instanceof Error ? error.message : String(error), failure };
}
