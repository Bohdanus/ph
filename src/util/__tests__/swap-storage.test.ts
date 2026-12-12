import { describe, expect, it } from 'vitest';
import {
  ARENA_MAX_FILE_BYTES,
  ARENA_MAX_STEP_BYTES,
  ARENA_MIN_STEP_BYTES,
  EMERGENCY_HEADROOM_BYTES,
  KIB,
  MAX_SWEEP_ATTEMPTS,
  MIB,
  NOT_FOUND,
  NO_MODIFICATION_ALLOWED,
  OPFS_SOFT_CAP,
  PAGE_BYTES,
  RAM_COMPRESSED_BUDGET_BYTES,
  RATIOS,
  SPEC_ARENA_BYTES,
  arenaFileCount,
  arenaStepBytes,
  chargedQuotaBytes,
  firstEditQuotaBytes,
  floorPow2,
  freeQuota,
  mayGrow,
  pagesForTile,
  ramCapacityTiles,
  ramPlan,
  rawCapacityBytes,
  runToEnd,
  sessionStartSteps,
  storageDriver,
  sweepSteps,
  type Deferred,
  type SessionEnv,
  type StartOrder,
  type SweepEnv,
  type SweepResult,
} from '../swap-storage.ts';
import { TILE_BYTES } from '../tile-codec.ts';

const GIB = 1024 * MIB;

const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe('sizes', () => {
  it('has the constants the spec and the measurements give', () => {
    expect(KIB).toBe(1024);
    expect(MIB).toBe(1024 * 1024);
    expect(PAGE_BYTES).toBe(16384);
    expect(SPEC_ARENA_BYTES).toBe(256 * MIB);
    expect(SPEC_ARENA_BYTES / PAGE_BYTES).toBe(16384);
    expect(ARENA_MAX_FILE_BYTES).toBe(SPEC_ARENA_BYTES);
    expect(ARENA_MIN_STEP_BYTES).toBe(4 * MIB);
    expect(ARENA_MAX_STEP_BYTES).toBe(16 * MIB);
    expect(EMERGENCY_HEADROOM_BYTES).toBe(64 * MIB);
    expect(OPFS_SOFT_CAP).toBe(0.75);
    expect(TILE_BYTES).toBe(512 * KIB);
    expect(RAM_COMPRESSED_BUDGET_BYTES).toBe(256 * MIB);
    expect(MAX_SWEEP_ATTEMPTS).toBe(2);
    expect(NO_MODIFICATION_ALLOWED).toBe('NoModificationAllowedError');
    expect(NOT_FOUND).toBe('NotFoundError');
  });

  it('rounds down to a power of two', () => {
    expect([0, 0.5, 1, 1.9, 2, 3, 4, 1000, 1024, 1025].map(floorPow2)).toEqual([0, 0, 1, 1, 2, 2, 4, 512, 1024, 1024]);
    expect(floorPow2(-5)).toBe(0);
    expect(floorPow2(2 ** 40 + 1)).toBe(2 ** 40);
  });

  it('counts the free quota, never below zero', () => {
    expect(freeQuota({ quota: 100, usage: 30 })).toBe(70);
    expect(freeQuota({ quota: 100, usage: 130 })).toBe(0);
  });
});

describe('arena growth step', () => {
  const step = (quota: number, usage = 0): number => arenaStepBytes({ quota, usage });

  it('is a sixty-fourth of what is free, a power of two, between 4 and 16 MiB', () => {
    expect(step(10.5 * GIB)).toBe(16 * MIB);
    expect(step(2 * GIB)).toBe(16 * MIB);
    expect(step(1 * GIB)).toBe(16 * MIB);
    expect(step(1 * GIB - 1)).toBe(8 * MIB);
    expect(step(512 * MIB)).toBe(8 * MIB);
    expect(step(511 * MIB)).toBe(4 * MIB);
    expect(step(256 * MIB)).toBe(4 * MIB);
    expect(step(100 * MIB)).toBe(4 * MIB);
    expect(step(1 * GIB, 512 * MIB)).toBe(8 * MIB);
    expect(step(1 * GIB, 513 * MIB)).toBe(4 * MIB);
  });

  it('leaves no step when less than two minimum steps are free', () => {
    expect(step(8 * MIB)).toBe(4 * MIB);
    expect(step(8 * MIB - 1)).toBe(0);
    expect(step(1 * GIB, 1 * GIB)).toBe(0);
    expect(step(1 * GIB, 2 * GIB)).toBe(0);
    expect(step(0)).toBe(0);
  });

  it('is always a power of two, at most half of what is free and never the spec arena', () => {
    const random = mulberry32(5);
    for (let n = 0; n < 500; n++) {
      const quota = Math.floor(random() * 12 * GIB);
      const usage = Math.floor(random() * quota * 1.1);
      const s = step(quota, usage);
      if (s === 0) {
        expect(freeQuota({ quota, usage })).toBeLessThan(8 * MIB);
        continue;
      }
      expect(floorPow2(s)).toBe(s);
      expect(s).toBeGreaterThanOrEqual(4 * MIB);
      expect(s).toBeLessThanOrEqual(16 * MIB);
      expect(s * 2).toBeLessThanOrEqual(freeQuota({ quota, usage }));
      expect(s).toBeLessThan(SPEC_ARENA_BYTES);
    }
  });
});

describe('choosing the driver', () => {
  it('uses OPFS on a normal quota', () => {
    expect(storageDriver({ quota: 10.5 * GIB, usage: 0 })).toEqual({ driver: 'opfs', step: 16 * MIB });
    expect(storageDriver({ quota: 1 * GIB, usage: 100 * MIB })).toEqual({ driver: 'opfs', step: 8 * MIB });
  });

  it('keeps the emergency headroom out of the step', () => {
    expect(storageDriver({ quota: 200 * MIB, usage: 0 })).toEqual({ driver: 'opfs', step: 4 * MIB });
    expect(storageDriver({ quota: 72 * MIB, usage: 0 })).toEqual({ driver: 'opfs', step: 4 * MIB });
    expect(storageDriver({ quota: 72 * MIB - 1, usage: 0 })).toEqual({ driver: 'ram', step: 0 });
    expect(storageDriver({ quota: 72 * MIB, usage: 1 })).toEqual({ driver: 'ram', step: 0 });
    expect(storageDriver({ quota: 100 * MIB, usage: 0 }, 0).step).toBe(4 * MIB);
    expect(storageDriver({ quota: 100 * MIB, usage: 0 }, 100 * MIB)).toEqual({ driver: 'ram', step: 0 });
  });

  it('puts a private window of 50 MB on the RAM driver', () => {
    expect(storageDriver({ quota: 50 * 1000 * 1000, usage: 0 })).toEqual({ driver: 'ram', step: 0 });
    expect(storageDriver({ quota: 50 * MIB, usage: 40 * MIB })).toEqual({ driver: 'ram', step: 0 });
  });

  it('uses RAM when the quota is used up', () => {
    expect(storageDriver({ quota: 10 * GIB, usage: 10 * GIB }).driver).toBe('ram');
  });
});

describe('what a first edit costs in quota', () => {
  const step = 16 * MIB;

  it('rounds a stored size up to whole steps', () => {
    expect(chargedQuotaBytes(0, step)).toBe(0);
    expect(chargedQuotaBytes(-3, step)).toBe(0);
    expect(chargedQuotaBytes(1, step)).toBe(step);
    expect(chargedQuotaBytes(1024, step)).toBe(step);
    expect(chargedQuotaBytes(1025, step)).toBe(2 * step);
    expect(chargedQuotaBytes(2048, step)).toBe(2 * step);
    expect(chargedQuotaBytes(1025, 4 * MIB)).toBe(5 * 4 * MIB);
    expect(chargedQuotaBytes(5, 0)).toBe(0);
    expect(firstEditQuotaBytes(3, 1000, 0)).toBe(0);
    expect(arenaFileCount(chargedQuotaBytes(5, 0))).toBe(0);
  });

  it('is within one step of what is stored', () => {
    const random = mulberry32(11);
    for (let n = 0; n < 400; n++) {
      const pages = 1 + Math.floor(random() * 40000);
      const s = [4, 8, 16][Math.floor(random() * 3)]! * MIB;
      const charged = chargedQuotaBytes(pages, s);
      expect(charged).toBeGreaterThanOrEqual(pages * PAGE_BYTES);
      expect(charged).toBeLessThan(pages * PAGE_BYTES + s);
      expect(charged % s).toBe(0);
    }
  });

  it('takes a tile as whole pages', () => {
    expect(pagesForTile(1)).toBe(1);
    expect(pagesForTile(0)).toBe(1);
    expect(pagesForTile(PAGE_BYTES)).toBe(1);
    expect(pagesForTile(PAGE_BYTES + 1)).toBe(2);
    expect(pagesForTile(TILE_BYTES)).toBe(32);
    expect(pagesForTile(Math.ceil(TILE_BYTES / RATIOS.measured8BitOrigin))).toBe(16);
  });

  it('charges a brush stroke on a 50 MP document one step, sixteen times less than the spec arena', () => {
    const compressed = Math.ceil(TILE_BYTES / RATIOS.measured8BitOrigin);
    const charged = firstEditQuotaBytes(4, compressed, step);
    expect(charged).toBe(step);
    expect(SPEC_ARENA_BYTES / charged).toBe(16);
    expect(firstEditQuotaBytes(4, compressed, 4 * MIB)).toBe(4 * MIB);
  });

  it('charges a whole 50 MP layer within one step of what it stores', () => {
    const compressed = Math.ceil(TILE_BYTES / RATIOS.measured8BitOrigin);
    const stored = 782 * pagesForTile(compressed) * PAGE_BYTES;
    const charged = firstEditQuotaBytes(782, compressed, step);
    expect(stored / MIB).toBeCloseTo(195.5, 1);
    expect(charged).toBe(13 * step);
    expect(charged - stored).toBeLessThan(step);
    expect(arenaFileCount(charged)).toBe(1);
  });

  it('splits a store over files of at most 256 MiB', () => {
    expect(arenaFileCount(0)).toBe(0);
    expect(arenaFileCount(1)).toBe(1);
    expect(arenaFileCount(256 * MIB)).toBe(1);
    expect(arenaFileCount(256 * MIB + 1)).toBe(2);
    expect(arenaFileCount(1 * GIB)).toBe(4);
    expect(arenaFileCount(1 * GIB, 128 * MIB)).toBe(8);
  });
});

describe('quota shared by every tab', () => {
  const quota = 1 * GIB;

  it('lets a lone tab grow until the soft cap, or until the headroom is the limit', () => {
    expect(mayGrow({ quota, usage: 0 }, 1, 8 * MIB)).toBe(true);
    expect(mayGrow({ quota, usage: 760 * MIB }, 1, 8 * MIB)).toBe(true);
    expect(mayGrow({ quota, usage: 760 * MIB + 1 }, 1, 8 * MIB)).toBe(false);
    expect(mayGrow({ quota, usage: 768 * MIB }, 1, 8 * MIB)).toBe(false);
    expect(mayGrow({ quota: 100 * MIB, usage: 0 }, 1, 8 * MIB, 1)).toBe(true);
    expect(mayGrow({ quota: 100 * MIB, usage: 28 * MIB }, 1, 8 * MIB, 1)).toBe(true);
    expect(mayGrow({ quota: 100 * MIB, usage: 28 * MIB + 1 }, 1, 8 * MIB, 1)).toBe(false);
  });

  it('assumes every other tab grows at the same moment', () => {
    const state = { quota, usage: 740 * MIB };
    expect(mayGrow(state, 1, 8 * MIB)).toBe(true);
    expect(mayGrow(state, 3, 8 * MIB)).toBe(true);
    expect(mayGrow(state, 4, 8 * MIB)).toBe(false);
    const naiveTotal = state.usage + 4 * 8 * MIB;
    expect(naiveTotal).toBeGreaterThan(OPFS_SOFT_CAP * quota);
  });

  it('refuses a step of nothing and no tabs', () => {
    expect(mayGrow({ quota, usage: 0 }, 1, 0)).toBe(false);
    expect(mayGrow({ quota, usage: 0 }, 0, 8 * MIB)).toBe(false);
  });

  it('keeps the cap and the headroom even if every tab grows at once', () => {
    const random = mulberry32(99);
    let allowed = 0;
    for (let n = 0; n < 2000; n++) {
      const q = Math.floor((0.2 + random() * 12) * GIB);
      const state = { quota: q, usage: Math.floor(random() * q * 0.9) };
      const tabs = 1 + Math.floor(random() * 8);
      const s = (1 + Math.floor(random() * 4)) * 4 * MIB;
      const cap = 0.5 + random() * 0.5;
      const headroom = Math.floor(random() * 200) * MIB;
      if (!mayGrow(state, tabs, s, cap, headroom)) continue;
      allowed++;
      const after = state.usage + tabs * s;
      expect(after).toBeLessThanOrEqual(cap * q);
      expect(q - after).toBeGreaterThanOrEqual(headroom);
      expect(mayGrow(state, Math.max(1, tabs - 1), s, cap, headroom)).toBe(true);
    }
    expect(allowed).toBeGreaterThan(300);
  });

  it('uses the soft cap and the headroom by default', () => {
    expect(mayGrow({ quota: 1000 * MIB, usage: 700 * MIB }, 1, 50 * MIB)).toBe(true);
    expect(mayGrow({ quota: 1000 * MIB, usage: 700 * MIB }, 1, 51 * MIB)).toBe(false);
    expect(mayGrow({ quota: 1000 * MIB, usage: 700 * MIB }, 1, 50 * MIB, 0.75, 251 * MIB)).toBe(false);
    expect(mayGrow({ quota: 1000 * MIB, usage: 700 * MIB }, 1, 50 * MIB, 0.75, 250 * MIB)).toBe(true);
    expect(mayGrow({ quota: 1000 * MIB, usage: 700 * MIB }, 1, 50 * MIB, 0.9, 250 * MIB)).toBe(true);
  });
});

describe('RAM fallback', () => {
  it('holds the tiles the ratios give, not the 800 MB of the spec', () => {
    expect(rawCapacityBytes(RAM_COMPRESSED_BUDGET_BYTES, RATIOS.spec) / MIB).toBeCloseTo(793.6, 1);
    expect(rawCapacityBytes(RAM_COMPRESSED_BUDGET_BYTES, RATIOS.referenceHigh) / MIB).toBeCloseTo(599.04, 2);
    expect(rawCapacityBytes(RAM_COMPRESSED_BUDGET_BYTES, RATIOS.referenceLow) / MIB).toBeCloseTo(499.2, 2);
    expect(rawCapacityBytes(RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measured8BitOrigin) / MIB).toBeCloseTo(540.16, 2);
    expect(rawCapacityBytes(RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyHigh) / MIB).toBeCloseTo(476.16, 2);
    expect(rawCapacityBytes(RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyLow) / MIB).toBeCloseTo(468.48, 2);
    expect(
      [
        RATIOS.spec,
        RATIOS.referenceHigh,
        RATIOS.referenceLow,
        RATIOS.measured8BitOrigin,
        RATIOS.measuredNoisyHigh,
        RATIOS.measuredNoisyLow,
      ].map((ratio) => ramCapacityTiles(RAM_COMPRESSED_BUDGET_BYTES, ratio))
    ).toEqual([1587, 1198, 998, 1080, 952, 936]);
  });

  it('holds one fully materialized 50 MP layer but not two', () => {
    const layer = 782;
    expect(layer * TILE_BYTES).toBe(391 * MIB);
    expect(ramPlan(layer, layer)).toEqual({ mode: 'full', neededTiles: layer, capacityTiles: 842 });
    expect(ramPlan(layer, 10)).toEqual({ mode: 'full', neededTiles: layer, capacityTiles: 842 });
    expect(ramPlan(2 * layer, 0).mode).toBe('lazy');
    expect(ramPlan(10 * layer, 0).mode).toBe('lazy');
  });

  it('keeps only edited tiles when the rest can be decoded again, and refuses edits beyond that', () => {
    expect(ramPlan(7820, 100)).toEqual({ mode: 'lazy', neededTiles: 100, capacityTiles: 842 });
    expect(ramPlan(7820, 842).mode).toBe('lazy');
    expect(ramPlan(7820, 843)).toEqual({ mode: 'read-mostly', neededTiles: 843, capacityTiles: 842 });
    expect(ramPlan(842, 842).mode).toBe('full');
    expect(ramPlan(843, 842).mode).toBe('lazy');
  });

  it('follows the ratio, the budget and the fill', () => {
    expect(ramPlan(1000, 1000, RAM_COMPRESSED_BUDGET_BYTES, RATIOS.spec).mode).toBe('full');
    expect(ramPlan(1000, 1000, RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyLow).mode).toBe('read-mostly');
    expect(ramPlan(1000, 1000, 2 * RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyLow).mode).toBe('full');
    expect(ramPlan(1000, 1000, RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyLow, 1).mode).toBe('read-mostly');
    expect(ramPlan(936, 936, RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyLow, 1).mode).toBe('full');
    expect(ramPlan(937, 937, RAM_COMPRESSED_BUDGET_BYTES, RATIOS.measuredNoisyLow, 1).mode).toBe('read-mostly');
  });
});

describe('lease and sweeper', () => {
  type World = {
    dirs: Map<string, { handles: number }>;
    leases: Set<string>;
    lost: string[];
  };

  const newWorld = (): World => ({ dirs: new Map(), leases: new Set(), lost: [] });

  const refusal = (name: string): Error => Object.assign(new Error(name), { name });

  const sessionEnv = (w: World): SessionEnv => ({
    grantLease: (id) => {
      w.leases.add(id);
    },
    createDirectory: (id) => {
      w.dirs.set(id, { handles: 0 });
    },
    openHandle: (id) => {
      const dir = w.dirs.get(id);
      if (!dir) w.lost.push(id);
      else dir.handles++;
    },
  });

  const sweepEnv = (w: World): SweepEnv => ({
    listDirectories: () => [...w.dirs.keys()],
    leaseHeld: (id) => w.leases.has(id),
    removeDirectory: (id) => {
      const dir = w.dirs.get(id);
      if (!dir) throw refusal(NOT_FOUND);
      if (dir.handles > 0) throw refusal(NO_MODIFICATION_ALLOWED);
      w.dirs.delete(id);
    },
  });

  /** A sweeper without the protocol: no lease check at the end, nothing caught. */
  function* naiveSweep(env: SweepEnv): Generator<void, void> {
    yield;
    const ids = env.listDirectories();
    for (const id of ids) {
      yield;
      if (env.leaseHeld(id)) continue;
      yield;
      env.removeDirectory(id);
    }
  }

  type Agent = (w: World) => Generator<void, unknown>;
  type Outcome = { world: World; results: unknown[]; crashed: string[] };

  const replay = (
    setup: (w: World) => void,
    agents: Agent[],
    schedule: number[]
  ): { outcome: Outcome; open: number[] } => {
    const world = newWorld();
    setup(world);
    const generators = agents.map((make) => make(world));
    const done = agents.map(() => false);
    const results: unknown[] = agents.map(() => undefined);
    const crashed: string[] = [];
    for (const who of schedule) {
      try {
        const next = generators[who]!.next();
        if (next.done) {
          done[who] = true;
          results[who] = next.value;
        }
      } catch (error) {
        done[who] = true;
        crashed.push(`${who}: ${(error as Error).name}`);
      }
    }
    return {
      outcome: { world, results, crashed },
      open: done.flatMap((d, i) => (d ? [] : [i])),
    };
  };

  /** Run every interleaving of the agents and visit the final state of each. */
  const everyInterleaving = (setup: (w: World) => void, agents: Agent[], visit: (o: Outcome) => void): number => {
    let leaves = 0;
    const walk = (schedule: number[]): void => {
      const { outcome, open } = replay(setup, agents, schedule);
      if (open.length === 0) {
        leaves++;
        visit(outcome);
        return;
      }
      for (const who of open) walk([...schedule, who]);
    };
    walk([]);
    return leaves;
  };

  const starting =
    (id: string, order: StartOrder): Agent =>
    (w) =>
      sessionStartSteps(sessionEnv(w), id, order);
  const sweeping =
    (previous: readonly Deferred[] = []): Agent =>
    (w) =>
      sweepSteps(sweepEnv(w), previous);

  const deadSession =
    (id: string, handles = 0) =>
    (w: World) => {
      w.dirs.set(id, { handles });
    };
  const liveSession =
    (id: string, handles = 1) =>
    (w: World) => {
      w.dirs.set(id, { handles });
      w.leases.add(id);
    };

  it('starts a session in the order of the steps, one atomic call at a time', () => {
    const w = newWorld();
    const log: string[] = [];
    const env: SessionEnv = {
      grantLease: (id) => log.push(`grant ${id}`),
      createDirectory: (id) => log.push(`create ${id}`),
      openHandle: (id) => log.push(`open ${id}`),
    };
    const good = sessionStartSteps(env, 'B', 'grant-then-create');
    expect(log).toEqual([]);
    expect(good.next().done).toBe(false);
    expect(log).toEqual(['grant B']);
    expect(good.next().done).toBe(false);
    expect(log).toEqual(['grant B', 'create B']);
    expect(good.next().done).toBe(true);
    expect(log).toEqual(['grant B', 'create B', 'open B']);
    log.length = 0;
    runToEnd(sessionStartSteps(env, 'C', 'create-then-grant'));
    expect(log).toEqual(['create C', 'grant C', 'open C']);
    expect(w.dirs.size).toBe(0);
  });

  it('removes dead sessions and leaves live ones, in one sweep', () => {
    const w = newWorld();
    deadSession('A')(w);
    liveSession('B')(w);
    deadSession('C')(w);
    const result = runToEnd(sweepSteps(sweepEnv(w)));
    expect(result).toEqual({ removed: ['A', 'C'], live: ['B'], deferred: [], abandoned: [], failed: [] });
    expect([...w.dirs.keys()]).toEqual(['B']);
  });

  it('sweeps nothing from an empty origin', () => {
    expect(runToEnd(sweepSteps(sweepEnv(newWorld())))).toEqual({
      removed: [],
      live: [],
      deferred: [],
      abandoned: [],
      failed: [],
    });
  });

  it('defers a dead session whose handle is still open, and tries it once more', () => {
    const w = newWorld();
    deadSession('A', 1)(w);
    deadSession('X')(w);
    const first = runToEnd(sweepSteps(sweepEnv(w)));
    expect(first).toEqual({
      removed: ['X'],
      live: [],
      deferred: [{ id: 'A', attempts: 1 }],
      abandoned: [],
      failed: [],
    });
    expect(w.dirs.has('A')).toBe(true);
    w.dirs.get('A')!.handles = 0;
    const second = runToEnd(sweepSteps(sweepEnv(w), first.deferred));
    expect(second.removed).toEqual(['A']);
    expect(second.deferred).toEqual([]);
    expect(second.abandoned).toEqual([]);
  });

  it('gives up on a directory that is still refused on the retry', () => {
    const w = newWorld();
    deadSession('A', 1)(w);
    const first = runToEnd(sweepSteps(sweepEnv(w)));
    const second = runToEnd(sweepSteps(sweepEnv(w), first.deferred));
    expect(second).toEqual({ removed: [], live: [], deferred: [], abandoned: ['A'], failed: [] });
    const unrelated = runToEnd(sweepSteps(sweepEnv(w), [{ id: 'Z', attempts: 1 }]));
    expect(unrelated.deferred).toEqual([{ id: 'A', attempts: 1 }]);
  });

  it('counts a directory that is already gone as removed', () => {
    const env: SweepEnv = {
      listDirectories: () => ['A'],
      leaseHeld: () => false,
      removeDirectory: () => {
        throw refusal(NOT_FOUND);
      },
    };
    expect(runToEnd(sweepSteps(env)).removed).toEqual(['A']);
  });

  it('reports other errors and carries on with the next directory', () => {
    const removed: string[] = [];
    const env: SweepEnv = {
      listDirectories: () => ['A', 'B', 'C', 'D', 'E'],
      leaseHeld: () => false,
      removeDirectory: (id) => {
        if (id === 'A') throw refusal('QuotaExceededError');
        if (id === 'B') throw 'not an error';
        if (id === 'D') throw null;
        if (id === 'E') throw { code: 3 };
        removed.push(id);
      },
    };
    const result = runToEnd(sweepSteps(env));
    expect(result.failed).toEqual(['A: QuotaExceededError', 'B: unknown', 'D: unknown', 'E: unknown']);
    expect(result.removed).toEqual(['C']);
    expect(removed).toEqual(['C']);
  });

  it('leaves a directory alone when its lease cannot be read, and goes on', () => {
    const removed: string[] = [];
    const env: SweepEnv = {
      listDirectories: () => ['A', 'B', 'C'],
      leaseHeld: (id) => {
        if (id === 'A') throw refusal('InvalidStateError');
        if (id === 'C') throw 'odd';
        return false;
      },
      removeDirectory: (id) => void removed.push(id),
    };
    const result = runToEnd(sweepSteps(env));
    expect(removed).toEqual(['B']);
    expect(result).toEqual({
      removed: ['B'],
      live: [],
      deferred: [],
      abandoned: [],
      failed: ['A: lease InvalidStateError', 'C: lease unknown'],
    });
  });

  it('leaves a directory alone when the lease cannot be read after a refusal', () => {
    let reads = 0;
    const env: SweepEnv = {
      listDirectories: () => ['A'],
      leaseHeld: () => {
        if (++reads === 2) throw refusal('InvalidStateError');
        return false;
      },
      removeDirectory: () => {
        throw refusal(NO_MODIFICATION_ALLOWED);
      },
    };
    expect(runToEnd(sweepSteps(env))).toEqual({
      removed: [],
      live: [],
      deferred: [],
      abandoned: [],
      failed: ['A: lease InvalidStateError'],
    });
  });

  it('ends the sweep, without throwing, when the directories cannot be listed', () => {
    const env: SweepEnv = {
      listDirectories: () => {
        throw refusal('InvalidStateError');
      },
      leaseHeld: () => false,
      removeDirectory: () => {
        throw new Error('must not be called');
      },
    };
    expect(runToEnd(sweepSteps(env))).toEqual({
      removed: [],
      live: [],
      deferred: [],
      abandoned: [],
      failed: ['list: InvalidStateError'],
    });
    const odd: SweepEnv = {
      ...env,
      listDirectories: () => {
        throw null;
      },
    };
    expect(runToEnd(sweepSteps(odd)).failed).toEqual(['list: unknown']);
  });

  it('treats a refusal by a directory whose lease is held after all as live', () => {
    let held = false;
    const env: SweepEnv = {
      listDirectories: () => ['B'],
      leaseHeld: () => held,
      removeDirectory: () => {
        held = true;
        throw refusal(NO_MODIFICATION_ALLOWED);
      },
    };
    const result = runToEnd(sweepSteps(env));
    expect(result).toEqual({ removed: [], live: ['B'], deferred: [], abandoned: [], failed: [] });
  });

  it('makes exactly one storage call between two steps', () => {
    const calls: string[] = [];
    let held = false;
    const spy: SweepEnv & SessionEnv = {
      grantLease: () => void calls.push('grant'),
      createDirectory: () => void calls.push('create'),
      openHandle: () => void calls.push('open'),
      listDirectories: () => {
        calls.push('list');
        return ['A', 'B', 'C'];
      },
      leaseHeld: (id) => {
        calls.push(`lease ${id}`);
        return held && id === 'C';
      },
      removeDirectory: (id) => {
        calls.push(`remove ${id}`);
        if (id === 'B') throw refusal(NO_MODIFICATION_ALLOWED);
        if (id === 'C') held = false;
      },
    };
    const perStep = (steps: Generator<void, unknown>): number[] => {
      const counts: number[] = [];
      for (;;) {
        const before = calls.length;
        const next = steps.next();
        counts.push(calls.length - before);
        if (next.done) return counts;
      }
    };
    expect(perStep(sessionStartSteps(spy, 'B', 'grant-then-create'))).toEqual([1, 1, 1]);
    expect(perStep(sessionStartSteps(spy, 'B', 'create-then-grant'))).toEqual([1, 1, 1]);
    calls.length = 0;
    const counts = perStep(sweepSteps(spy));
    expect(calls).toEqual(['list', 'lease A', 'remove A', 'lease B', 'remove B', 'lease B', 'lease C', 'remove C']);
    expect(counts.filter((n) => n > 1)).toEqual([]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(calls.length);
    expect(counts.filter((n) => n === 1).length).toBe(calls.length);
  });

  describe('every interleaving of a starting session and a sweeper', () => {
    it('with the lease granted first, the live directory is never removed and nothing is thrown', () => {
      const leaves = everyInterleaving(
        deadSession('A'),
        [starting('B', 'grant-then-create'), sweeping()],
        ({ world, results, crashed }) => {
          expect(crashed).toEqual([]);
          expect(world.lost).toEqual([]);
          expect(world.dirs.has('B')).toBe(true);
          expect(world.dirs.get('B')!.handles).toBe(1);
          expect(world.dirs.has('A')).toBe(false);
          const sweep = results[1] as SweepResult;
          expect(sweep.failed).toEqual([]);
          expect(sweep.removed).toContain('A');
          expect(sweep.removed).not.toContain('B');
        }
      );
      expect(leaves).toBe(38);
    });

    it('with the directory created first, a schedule removes the live directory', () => {
      let lostDirectory = 0;
      let removedLive = 0;
      const leaves = everyInterleaving(
        deadSession('A'),
        [starting('B', 'create-then-grant'), sweeping()],
        ({ world, results }) => {
          if (world.lost.length > 0) lostDirectory++;
          if ((results[1] as SweepResult).removed.includes('B')) removedLive++;
        }
      );
      expect(leaves).toBe(50);
      expect(lostDirectory).toBe(4);
      expect(removedLive).toBe(4);
    });

    it('a sweeper that does not catch the refusal fails the boot when the directory comes first', () => {
      let thrown = 0;
      everyInterleaving(
        deadSession('A'),
        [starting('B', 'create-then-grant'), (w) => naiveSweep(sweepEnv(w))],
        ({ crashed }) => {
          if (crashed.some((c) => c.endsWith(NO_MODIFICATION_ALLOWED))) thrown++;
        }
      );
      expect(thrown).toBeGreaterThan(0);
    });

    it('the sweeper that does catch it never throws, in either order', () => {
      for (const order of ['grant-then-create', 'create-then-grant'] as const) {
        everyInterleaving(deadSession('A', 1), [starting('B', order), sweeping()], ({ crashed, results }) => {
          expect(crashed).toEqual([]);
          expect((results[1] as SweepResult).failed).toEqual([]);
        });
      }
    });

    it('with the lease granted first, even a naive sweeper cannot reach the live directory', () => {
      everyInterleaving(
        deadSession('A'),
        [starting('B', 'grant-then-create'), (w) => naiveSweep(sweepEnv(w))],
        ({ world, crashed }) => {
          expect(crashed).toEqual([]);
          expect(world.dirs.has('B')).toBe(true);
          expect(world.lost).toEqual([]);
        }
      );
    });

    it('a dead session with an open handle is deferred in every interleaving, and the live one is untouched', () => {
      everyInterleaving(deadSession('A', 1), [starting('B', 'grant-then-create'), sweeping()], ({ world, results }) => {
        const sweep = results[1] as SweepResult;
        expect(world.dirs.has('A')).toBe(true);
        expect(sweep.deferred).toEqual([{ id: 'A', attempts: 1 }]);
        expect(world.dirs.has('B')).toBe(true);
        expect(world.lost).toEqual([]);
      });
    });
  });

  describe('gate 3: three sessions, A killed, B untouched, C cleans', () => {
    it('removes A, keeps B, whatever B is doing meanwhile', () => {
      const setup = (w: World): void => {
        liveSession('B')(w);
        deadSession('A')(w);
      };
      const leaves = everyInterleaving(
        setup,
        [sweeping(), starting('C', 'grant-then-create')],
        ({ world, results }) => {
          const sweep = results[0] as SweepResult;
          expect(world.dirs.has('A')).toBe(false);
          expect(world.dirs.has('B')).toBe(true);
          expect(world.dirs.get('B')!.handles).toBe(1);
          expect(world.dirs.has('C')).toBe(true);
          expect(sweep.removed).toEqual(['A']);
          expect(sweep.live).toContain('B');
          expect(sweep.failed).toEqual([]);
        }
      );
      expect(leaves).toBeGreaterThan(20);
    });

    it('and when B is mid-creation (lease granted, directory not yet there)', () => {
      const setup = (w: World): void => {
        deadSession('A')(w);
      };
      everyInterleaving(
        setup,
        [sweeping(), starting('B', 'grant-then-create'), starting('C', 'grant-then-create')],
        ({ world, results }) => {
          expect(world.lost).toEqual([]);
          expect(world.dirs.has('A')).toBe(false);
          expect(world.dirs.has('B')).toBe(true);
          expect(world.dirs.has('C')).toBe(true);
          expect((results[0] as SweepResult).failed).toEqual([]);
        }
      );
    });

    it('two sweepers at once remove the dead directory once and report no failure', () => {
      let both = 0;
      everyInterleaving(deadSession('A'), [sweeping(), sweeping()], ({ world, results }) => {
        const [one, two] = results as SweepResult[];
        expect(world.dirs.has('A')).toBe(false);
        expect(one!.failed).toEqual([]);
        expect(two!.failed).toEqual([]);
        expect(one!.removed.length + two!.removed.length).toBeGreaterThanOrEqual(1);
        if (one!.removed.includes('A') && two!.removed.includes('A')) both++;
      });
      expect(both).toBeGreaterThan(0);
    });
  });
});
