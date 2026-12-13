/**
 * Swap storage rules (PEWORK-256): arena sizing against the quota, the session lease and sweeper protocol, the
 * RAM fallback sizing and the cross-tab headroom rule, as pure functions and small state machines a real
 * implementation is checked against. Nothing imports it yet and it touches no browser API; the OPFS and Web
 * Locks calls are described by the `SweepEnv` and `SessionEnv` interfaces. See docs/briefs/swap-storage.md.
 *
 * QUOTA. Truncating a sync access handle to N bytes charges N bytes of quota at once, with nothing written
 * (measured in Chromium: a 256 MiB arena claimed 256 MiB). So an arena is not preallocated: its file grows by a
 * step chosen from what the quota leaves, and the first edit costs one step, not one arena.
 *
 * LEASE. A session directory exists only while its session holds the lease: the lock is granted first, and the
 * directory is created inside the grant. The sweeper removes a directory only after it finds the lease free, and
 * treats a failure to remove as a deferral, never as a failed boot.
 */
import { TILE_BYTES } from './tile-codec.ts';

export const KIB = 1024;
export const MIB = 1024 * KIB;

/** The page the allocator hands out. */
export const PAGE_BYTES = 16 * KIB;
/** The arena file size of the spec, which a first edit must not claim. */
export const SPEC_ARENA_BYTES = 256 * MIB;
/** The largest arena file; a bigger store is several files. */
export const ARENA_MAX_FILE_BYTES = 256 * MIB;
/** Bounds of one growth step of an arena file. */
export const ARENA_MIN_STEP_BYTES = 4 * MIB;
export const ARENA_MAX_STEP_BYTES = 16 * MIB;
/** A growth step is at most this fraction of the quota that is free. */
export const ARENA_STEP_FREE_FRACTION = 1 / 64;
/** Quota kept free of the store for everything else on the origin. */
export const EMERGENCY_HEADROOM_BYTES = 64 * MIB;
/** The share of the quota that all usage of the origin, over all tabs together, may reach. */
export const OPFS_SOFT_CAP = 0.75;

export type QuotaState = Readonly<{ quota: number; usage: number }>;

export const freeQuota = (q: QuotaState): number => Math.max(0, q.quota - q.usage);

/** The largest power of two not above `n`; 0 for anything below 1. */
export const floorPow2 = (n: number): number => (n >= 1 ? 2 ** Math.floor(Math.log2(n)) : 0);

/**
 * The size of one growth step of an arena file: the free quota over 64, rounded down to a power of two and held
 * between 4 and 16 MiB. Free quota under 8 MiB leaves room for no step: 0.
 */
export function arenaStepBytes(q: QuotaState): number {
  const free = freeQuota(q);
  if (free < 2 * ARENA_MIN_STEP_BYTES) return 0;
  const step = floorPow2(free * ARENA_STEP_FREE_FRACTION);
  return Math.min(ARENA_MAX_STEP_BYTES, Math.max(ARENA_MIN_STEP_BYTES, step));
}

export type StorageDriver = Readonly<{ driver: 'opfs' | 'ram'; step: number }>;

/**
 * OPFS when the quota leaves room for at least two steps above the emergency headroom, otherwise the RAM driver.
 * Private browsing windows report quotas of 50 to 200 MB, so they mostly land on RAM.
 */
export function storageDriver(q: QuotaState, headroom = EMERGENCY_HEADROOM_BYTES): StorageDriver {
  const usable: QuotaState = { quota: q.quota - headroom, usage: q.usage };
  const step = arenaStepBytes(usable);
  return { driver: step > 0 ? 'opfs' : 'ram', step };
}

/** Pages one stored tile of `compressedBytes` takes. */
export const pagesForTile = (compressedBytes: number): number => Math.max(1, Math.ceil(compressedBytes / PAGE_BYTES));

/**
 * Quota a store of `pages` pages is charged when its files grow by `step` bytes: whole steps. A step of 0 is the
 * RAM driver, which charges no quota.
 */
export const chargedQuotaBytes = (pages: number, step: number): number =>
  step > 0 ? Math.ceil((Math.max(0, pages) * PAGE_BYTES) / step) * step : 0;

/** Quota a first edit that stores `tiles` tiles of `compressedBytes` each is charged. */
export const firstEditQuotaBytes = (tiles: number, compressedBytes: number, step: number): number =>
  chargedQuotaBytes(tiles * pagesForTile(compressedBytes), step);

/** Files a store charged `bytes` is split into. */
export const arenaFileCount = (bytes: number, maxFile = ARENA_MAX_FILE_BYTES): number => Math.ceil(bytes / maxFile);

// ---------------------------------------------------------------------------------------------
// Cross-tab headroom

/**
 * Whether a tab may grow its store by `step` when `tabs` tabs of the origin hold a session lease. Quota is shared
 * by all of them, so the check assumes every tab grows at once from the same reading: all must fit under the soft
 * cap and leave the headroom.
 */
export function mayGrow(
  q: QuotaState,
  tabs: number,
  step: number,
  softCap = OPFS_SOFT_CAP,
  headroom = EMERGENCY_HEADROOM_BYTES
): boolean {
  if (step <= 0 || tabs < 1) return false;
  const after = q.usage + tabs * step;
  return after <= softCap * q.quota && q.quota - after >= headroom;
}

// ---------------------------------------------------------------------------------------------
// RAM fallback

/** Compressed slab budget of the RAM driver in the spec. */
export const RAM_COMPRESSED_BUDGET_BYTES = 256 * MIB;

/** Compression ratios (raw over compressed) the spec and the measurements give. */
export const RATIOS = Object.freeze({
  spec: 3.1,
  referenceHigh: 2.34,
  referenceLow: 1.95,
  measured8BitOrigin: 2.11,
  measuredNoisyHigh: 1.86,
  measuredNoisyLow: 1.83,
});

/** Raw tile bytes a compressed budget holds at a ratio. */
export const rawCapacityBytes = (compressedBudget: number, ratio: number): number => compressedBudget * ratio;

/** Whole tiles a compressed budget holds at a ratio. */
export const ramCapacityTiles = (compressedBudget: number, ratio: number): number =>
  Math.floor(rawCapacityBytes(compressedBudget, ratio) / TILE_BYTES);

/** `neededTiles` is what the mode has to hold; in `read-mostly` it is more than `capacityTiles`. */
export type RamPlan = Readonly<{ mode: 'full' | 'lazy' | 'read-mostly'; neededTiles: number; capacityTiles: number }>;

/**
 * How a document is held in RAM. `full`: every tile of every layer fits. `lazy`: only the tiles that were edited
 * are held and the others are decoded again from the original file when needed. `read-mostly`: even the edited
 * tiles do not fit, so the document opens for viewing and the next edit is refused with a message. `fill` keeps
 * some of the budget free.
 */
export function ramPlan(
  documentTiles: number,
  editedTiles: number,
  compressedBudget = RAM_COMPRESSED_BUDGET_BYTES,
  ratio: number = RATIOS.measuredNoisyLow,
  fill = 0.9
): RamPlan {
  const capacityTiles = Math.floor(ramCapacityTiles(compressedBudget, ratio) * fill);
  if (documentTiles <= capacityTiles) return { mode: 'full', neededTiles: documentTiles, capacityTiles };
  if (editedTiles <= capacityTiles) return { mode: 'lazy', neededTiles: editedTiles, capacityTiles };
  return { mode: 'read-mostly', neededTiles: editedTiles, capacityTiles };
}

// ---------------------------------------------------------------------------------------------
// Lease and sweeper protocol

export const NO_MODIFICATION_ALLOWED = 'NoModificationAllowedError';
export const NOT_FOUND = 'NotFoundError';

/** What a session does to storage while it starts. Each call is one atomic step of the protocol. */
export interface SessionEnv {
  /** Resolves once the lock for the session lease is granted (the callback of `navigator.locks.request`). */
  grantLease(id: string): void;
  createDirectory(id: string): void;
  /** The first sync access handle in the directory; fails if the directory is gone. */
  openHandle(id: string): void;
}

export type StartOrder = 'grant-then-create' | 'create-then-grant';

/**
 * The start of a session as steps, yielding between them so that other agents can run. The right order grants the
 * lease first and creates the directory afterwards; the order of the spec's snippet requests the lock, does not wait
 * for the grant and creates the directory, so a sweeper can find a directory whose lease is not held yet.
 */
export function* sessionStartSteps(env: SessionEnv, id: string, order: StartOrder): Generator<void, void> {
  if (order === 'grant-then-create') {
    env.grantLease(id);
    yield;
    env.createDirectory(id);
    yield;
    env.openHandle(id);
    return;
  }
  env.createDirectory(id);
  yield;
  env.grantLease(id);
  yield;
  env.openHandle(id);
}

/** What the sweeper sees of storage. */
export interface SweepEnv {
  listDirectories(): string[];
  /** Whether the lease of the session is held (`navigator.locks.query`). */
  leaseHeld(id: string): boolean;
  /** `removeEntry(dir, { recursive: true })`; throws an error whose `name` is the DOMException name. */
  removeDirectory(id: string): void;
}

export type Deferred = Readonly<{ id: string; attempts: number }>;

export type SweepResult = Readonly<{
  removed: readonly string[];
  /** Directories left alone because their session holds the lease. */
  live: readonly string[];
  /** Directories that could not be removed now and are tried once more later. */
  deferred: readonly Deferred[];
  /** Directories given up after the retry. */
  abandoned: readonly string[];
  /** Errors that were neither a directory already gone nor a refusal; the boot goes on. */
  failed: readonly string[];
}>;

/** Attempts a directory gets in all: the first sweep and one retry. */
export const MAX_SWEEP_ATTEMPTS = 2;

const errorName = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : '';

/** Whether the lease is held, or null (reported in `failed`) when that cannot be found out: such a directory is left alone. */
function leaseHeldOrNull(env: SweepEnv, id: string, failed: string[]): boolean | null {
  try {
    return env.leaseHeld(id);
  } catch (error) {
    failed.push(`${id}: lease ${errorName(error) || 'unknown'}`);
    return null;
  }
}

/**
 * Sweep dead sessions. For each directory: skip it if its lease is held; otherwise remove it. A directory that is
 * already gone counts as removed; a refusal (an open sync access handle) is re-checked against the lease, and if
 * the lease is still free it is deferred. Nothing is thrown: a lease that cannot be read leaves the directory alone,
 * a listing that fails ends the sweep, and both are reported in `failed`. Yields before every call into storage.
 */
export function* sweepSteps(env: SweepEnv, previous: readonly Deferred[] = []): Generator<void, SweepResult> {
  const removed: string[] = [];
  const live: string[] = [];
  const deferred: Deferred[] = [];
  const abandoned: string[] = [];
  const failed: string[] = [];
  const attemptsBefore = new Map(previous.map((d) => [d.id, d.attempts]));
  yield;
  let directories: string[];
  try {
    directories = env.listDirectories();
  } catch (error) {
    failed.push(`list: ${errorName(error) || 'unknown'}`);
    return { removed, live, deferred, abandoned, failed };
  }
  for (const id of directories) {
    yield;
    const held = leaseHeldOrNull(env, id, failed);
    if (held === null) continue;
    if (held) {
      live.push(id);
      continue;
    }
    yield;
    try {
      env.removeDirectory(id);
      removed.push(id);
    } catch (error) {
      const name = errorName(error);
      if (name === NOT_FOUND) {
        removed.push(id);
      } else if (name === NO_MODIFICATION_ALLOWED) {
        yield;
        const heldNow = leaseHeldOrNull(env, id, failed);
        if (heldNow === null) continue;
        if (heldNow) {
          live.push(id);
        } else {
          const attempts = (attemptsBefore.get(id) ?? 0) + 1;
          if (attempts >= MAX_SWEEP_ATTEMPTS) abandoned.push(id);
          else deferred.push({ id, attempts });
        }
      } else {
        failed.push(`${id}: ${name || 'unknown'}`);
      }
    }
  }
  return { removed, live, deferred, abandoned, failed };
}

/** Run a step generator to its result with nothing else interleaved. */
export function runToEnd<T>(steps: Generator<void, T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}
