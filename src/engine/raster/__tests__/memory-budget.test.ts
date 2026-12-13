import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ACTIVE_WRITE_SCRATCH_BYTES,
  DOWNLOAD_RING_BYTES,
  MOBILE_GATE_BYTES,
  MOBILE_PAGE_TABLE_ALLOWANCE_BYTES,
  mobileBudgetTable,
  planAtlasBanks,
} from '../../backends/webgpu/atlas-budget';
import {
  ALLOCATION_CLASSES,
  ATLAS_BUDGET_FIGURES,
  BUDGET_PROFILES,
  BudgetError,
  CLASS_DOMAIN,
  type AllocationClass,
  type BudgetConfig,
  type BudgetErrorCode,
  MemoryBudget,
  createBudget,
  getBudgetProfile,
  validateBudgetConfig,
} from '../memory-budget';

const caps = (over: Partial<Record<AllocationClass, number>> = {}): Record<AllocationClass, number> => ({
  'gpu-atlas': 500,
  'gpu-scratch': 300,
  'gpu-staging': 100,
  'cpu-tile-store': 400,
  'cpu-recovery-copy': 200,
  'transferred-buffer': 100,
  'codec-scratch': 100,
  display: 100,
  'solver-model': 100,
  ...over,
});

const config = (over: Partial<BudgetConfig> = {}): BudgetConfig => ({
  totalBytes: 1000,
  headroomBytes: 0,
  classCaps: caps(),
  ...over,
});

const make = (over: Partial<BudgetConfig> = {}) => new MemoryBudget(config(over));

const req = (
  bytes: Partial<Record<AllocationClass, number>>,
  extra: Partial<{ owner: string; revision: string; documentId: string | null; pooled: boolean }> = {}
) => ({ bytes, owner: 'test', revision: 'doc@r1', ...extra });

const codeOf = (fn: () => unknown): BudgetErrorCode | 'no-error' => {
  try {
    fn();
  } catch (error) {
    if (error instanceof BudgetError) return error.code;
    throw error;
  }
  return 'no-error';
};

const zeroUsage = (budget: MemoryBudget) => {
  const snapshot = budget.snapshot();
  expect(snapshot.usedBytes).toBe(0);
  expect(snapshot.liveReservations).toBe(0);
  expect(snapshot.byRevision).toEqual([]);
  for (const name of ALLOCATION_CLASSES) expect(snapshot.byClass[name].usedBytes).toBe(0);
  expect(budget.audit()).toEqual([]);
};

describe('configuration', () => {
  it('accepts class caps that sum past the total, and keeps a frozen copy', () => {
    const sumOfCaps = Object.values(caps()).reduce((a, b) => a + b, 0);
    expect(sumOfCaps).toBeGreaterThan(1000);
    const validated = validateBudgetConfig(config());
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.classCaps)).toBe(true);
    expect(make().capacityBytes).toBe(1000);
  });

  it.each([
    ['a zero total', config({ totalBytes: 0 })],
    ['a negative total', config({ totalBytes: -1 })],
    ['a fractional total', config({ totalBytes: 10.5 })],
    ['an infinite total', config({ totalBytes: Infinity })],
    ['a NaN total', config({ totalBytes: NaN })],
    ['an unsafe total', config({ totalBytes: 2 ** 53 })],
    ['a negative headroom', config({ headroomBytes: -1 })],
    ['a fractional headroom', config({ headroomBytes: 0.5 })],
    ['a headroom equal to the total', config({ headroomBytes: 1000 })],
    ['a headroom above the total', config({ headroomBytes: 1001 })],
    ['a zero class cap', config({ classCaps: caps({ display: 0 }) })],
    ['a negative class cap', config({ classCaps: caps({ display: -5 }) })],
    ['a fractional class cap', config({ classCaps: caps({ display: 1.5 }) })],
    ['a class cap above the total', config({ classCaps: caps({ 'gpu-atlas': 1001 }) })],
    ['a missing class', config({ classCaps: { ...caps(), 'gpu-atlas': undefined as unknown as number } })],
    ['an unknown class', config({ classCaps: { ...caps(), bogus: 5 } as unknown as BudgetConfig['classCaps'] })],
  ])('rejects %s', (_name, bad) => {
    expect(codeOf(() => new MemoryBudget(bad))).toBe('invalid-config');
  });

  it('accepts a class cap exactly equal to the total and a zero headroom', () => {
    expect(codeOf(() => make({ classCaps: caps({ 'gpu-atlas': 1000 }) }))).toBe('no-error');
  });

  it('rejects a non-object configuration', () => {
    expect(codeOf(() => new MemoryBudget(null as unknown as BudgetConfig))).toBe('invalid-config');
    expect(
      codeOf(() => new MemoryBudget({ ...config(), classCaps: null as unknown as BudgetConfig['classCaps'] }))
    ).toBe('invalid-config');
  });
});

describe('atomic reservations', () => {
  it('takes every class of a request, or nothing, and names the first limit it would exceed', () => {
    const budget = make();
    // gpu-atlas fits, gpu-scratch fits, display (a later class) does not: nothing may be taken.
    const result = budget.reserve(req({ 'gpu-atlas': 100, 'gpu-scratch': 100, display: 101 }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toEqual({
      code: 'class-cap',
      limit: 'display',
      requestedBytes: 101,
      availableBytes: 100,
      capBytes: 100,
      usedBytes: 0,
    });
    expect(budget.snapshot().usedBytes).toBe(0);
    expect(budget.snapshot().counters).toMatchObject({ created: 0, refused: 1 });
    zeroUsage(budget);
  });

  it('checks classes in canonical order, so the first exceeded class is the one named', () => {
    const budget = make();
    const result = budget.reserve(req({ display: 500, 'gpu-scratch': 301, 'cpu-tile-store': 401 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.limit).toBe('gpu-scratch');
  });

  it('names the total when every class fits but the sum does not', () => {
    const budget = make({ totalBytes: 600 });
    const result = budget.reserve(req({ 'gpu-atlas': 300, 'gpu-scratch': 200, 'cpu-tile-store': 200 }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toMatchObject({
      code: 'total-cap',
      limit: 'total',
      requestedBytes: 700,
      availableBytes: 600,
    });
    zeroUsage(budget);
  });

  it('prefers a class refusal over the total when both are exceeded', () => {
    const budget = make({ totalBytes: 600 });
    const result = budget.reserve(req({ 'gpu-atlas': 501, 'cpu-tile-store': 300 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.limit).toBe('gpu-atlas');
  });

  it('admits exactly the cap and refuses one byte more, per class and in total', () => {
    const budget = make({ totalBytes: 700 });
    const atCap = budget.reserve(req({ 'gpu-atlas': 500 }));
    expect(atCap.ok).toBe(true);
    const over = budget.reserve(req({ 'gpu-atlas': 1 }));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.refusal).toMatchObject({ limit: 'gpu-atlas', requestedBytes: 1, availableBytes: 0 });
    expect(budget.reserve(req({ 'cpu-tile-store': 200 })).ok).toBe(true);
    const totalOver = budget.reserve(req({ 'cpu-recovery-copy': 1 }));
    expect(totalOver.ok).toBe(false);
    if (!totalOver.ok)
      expect(totalOver.refusal).toMatchObject({ limit: 'total', requestedBytes: 1, availableBytes: 0 });
  });

  it('reserveAll is one transaction over a list of requests: all or nothing, aggregated', () => {
    const budget = make();
    // Each request alone fits gpu-atlas (500); together they need 600.
    const refused = budget.reserveAll([req({ 'gpu-atlas': 300 }), req({ 'gpu-atlas': 300 })]);
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect(refused.refusal).toMatchObject({ limit: 'gpu-atlas', requestedBytes: 600, availableBytes: 500 });
    expect(budget.snapshot().usedBytes).toBe(0);
    const accepted = budget.reserveAll([req({ 'gpu-atlas': 250 }), req({ 'gpu-atlas': 250 }), req({ display: 10 })]);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.reservations).toHaveLength(3);
    expect(budget.snapshot().usedBytes).toBe(510);
  });

  it('counts headroom out of the usable capacity and never hands it out', () => {
    const budget = make({ totalBytes: 1000, headroomBytes: 300 });
    expect(budget.capacityBytes).toBe(700);
    expect(budget.snapshot()).toMatchObject({
      totalBytes: 1000,
      headroomBytes: 300,
      capacityBytes: 700,
      remainingBytes: 700,
    });
    expect(budget.reserve(req({ 'gpu-atlas': 400, 'cpu-tile-store': 300 })).ok).toBe(true);
    const over = budget.reserve(req({ display: 1 }));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.refusal).toMatchObject({ code: 'total-cap', capBytes: 700, usedBytes: 700 });
    expect(budget.snapshot().remainingBytes).toBe(0);
  });

  it('check() answers with the arithmetic reserve uses, assumes freed bytes, and changes nothing', () => {
    const budget = make();
    expect(budget.reserve(req({ 'gpu-atlas': 450 })).ok).toBe(true);
    const before = budget.snapshot();
    const wants = [req({ 'gpu-atlas': 100 })];
    expect(budget.check(wants)).toMatchObject({ limit: 'gpu-atlas', requestedBytes: 100, availableBytes: 50 });
    expect(budget.check(wants, { 'gpu-atlas': 50 })).toBeNull();
    expect(budget.check(wants, { 'gpu-atlas': 49 })).not.toBeNull();
    // Freed bytes of one class do not help another class.
    expect(budget.check(wants, { display: 1000 })).not.toBeNull();
    expect(budget.snapshot()).toEqual(before);
    expect(budget.snapshot().counters.refused).toBe(0);
  });

  it('check() applies freed bytes to the total cap too, not only to the class cap', () => {
    // Class caps allow the request; only the 600 byte total can refuse it.
    const budget = make({ totalBytes: 600 });
    expect(budget.reserve(req({ 'gpu-atlas': 400, 'cpu-tile-store': 100 })).ok).toBe(true);
    const wants = [req({ 'gpu-atlas': 100, display: 100 })];
    expect(budget.check(wants)).toMatchObject({
      code: 'total-cap',
      limit: 'total',
      requestedBytes: 200,
      availableBytes: 100,
    });
    expect(budget.check(wants, { 'gpu-atlas': 99 })).toMatchObject({ code: 'total-cap', availableBytes: 199 });
    expect(budget.check(wants, { 'gpu-atlas': 100 })).toBeNull();
    expect(budget.check(wants, { 'cpu-tile-store': 100 })).toBeNull();
    // And reserveAll applies exactly the same arithmetic.
    expect(budget.reserveAll(wants)).toMatchObject({ ok: false, refusal: { limit: 'total' } });
  });

  it('exceedsRetainedCaps() counts only pooled bytes: releasable use never makes a request permanent', () => {
    const budget = make({ totalBytes: 600 });
    const releasable = budget.reserve(req({ 'gpu-atlas': 200 })); // releasable: ignored
    if (!releasable.ok) throw new Error('refused');
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 500 })).toBeNull();
    const pool = budget.reserve(req({ 'gpu-atlas': 300 }, { pooled: true }));
    if (!pool.ok) throw new Error('pool refused');
    // Class cap: 500 - 300 retained = 200 left for the atlas.
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 200 })).toBeNull();
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 201 })).toMatchObject({
      code: 'class-cap',
      limit: 'gpu-atlas',
      requestedBytes: 201,
      availableBytes: 200,
      usedBytes: 300,
    });
    // Total cap counts the pool too: 600 - 300 = 300 left, so 200 atlas + 200 tile store (400) is permanent.
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 100, 'cpu-tile-store': 200 })).toBeNull();
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 150, 'cpu-tile-store': 200 })).toMatchObject({
      code: 'total-cap',
      availableBytes: 300,
      usedBytes: 300,
    });
    expect(releasable.reservation.release()).toBe(true);
    // A pool in another class eats the shared total, not this class.
    const other = budget.reserve(req({ 'cpu-tile-store': 200 }, { pooled: true }));
    if (!other.ok) throw new Error('pool refused');
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 100 })).toBeNull();
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 101 })).toMatchObject({ code: 'total-cap', availableBytes: 100 });
    // Releasing a pool makes the same request admissible again.
    expect(pool.reservation.release()).toBe(true);
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 101 })).toBeNull();
    expect(codeOf(() => budget.exceedsRetainedCaps({ display: -1 }))).toBe('invalid-request');
  });

  it('exceedsRetainedCaps() counts a COMMITTED pool, which is how warm pools normally live', () => {
    const budget = make();
    const pool = budget.reserve(req({ 'gpu-atlas': 300 }, { pooled: true }));
    if (!pool.ok) throw new Error('pool refused');
    expect(pool.reservation.commit()).toBe(true);
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 201 })).toMatchObject({ code: 'class-cap', availableBytes: 200 });
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 200 })).toBeNull();
  });

  it('exceedsRetainedCaps() respects headroom and ignores a pool that a device loss zeroed', () => {
    const budget = make({ totalBytes: 1000, headroomBytes: 400 }); // capacity 600
    const pool = budget.reserve(req({ 'gpu-atlas': 300, 'cpu-tile-store': 100 }, { pooled: true }));
    if (!pool.ok) throw new Error('pool refused');
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 200 })).toBeNull();
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 201 })).toMatchObject({ code: 'class-cap' });
    expect(budget.exceedsRetainedCaps({ 'cpu-tile-store': 250 })).toMatchObject({
      code: 'total-cap',
      availableBytes: 200,
    });
    budget.dropDomains(['gpu']);
    // The GPU part of the pool is zeroed (the handle is still live and empty); the CPU part stays retained.
    expect(budget.exceedsRetainedCaps({ 'gpu-atlas': 500 })).toBeNull();
    expect(budget.exceedsRetainedCaps({ 'cpu-tile-store': 301 })).toMatchObject({ code: 'class-cap' });
  });

  it('exceedsCaps() ignores current use: a permanent refusal only', () => {
    const budget = make({ totalBytes: 600 });
    expect(budget.reserve(req({ 'gpu-atlas': 500 })).ok).toBe(true);
    expect(budget.exceedsCaps({ 'gpu-atlas': 500 })).toBeNull();
    expect(budget.exceedsCaps({ 'gpu-atlas': 501 })).toMatchObject({ limit: 'gpu-atlas', availableBytes: 500 });
    expect(budget.exceedsCaps({ 'gpu-atlas': 400, 'cpu-tile-store': 300 })).toMatchObject({ limit: 'total' });
    expect(codeOf(() => budget.exceedsCaps({ display: -1 }))).toBe('invalid-request');
  });

  it.each([
    ['no bytes at all', req({})],
    ['all-zero bytes', req({ 'gpu-atlas': 0 })],
    ['a negative amount', req({ 'gpu-atlas': -1 })],
    ['a fractional amount', req({ 'gpu-atlas': 1.5 })],
    ['a NaN amount', req({ 'gpu-atlas': NaN })],
    ['an infinite amount', req({ 'gpu-atlas': Infinity })],
    ['an unknown class', req({ nonsense: 5 } as unknown as Partial<Record<AllocationClass, number>>)],
    ['an empty owner', req({ 'gpu-atlas': 1 }, { owner: '' })],
    ['an empty revision label', req({ 'gpu-atlas': 1 }, { revision: '' })],
    ['an empty document id', req({ 'gpu-atlas': 1 }, { documentId: '' })],
  ])('throws on a malformed request: %s', (_name, bad) => {
    const budget = make();
    expect(codeOf(() => budget.reserve(bad))).toBe('invalid-request');
    expect(budget.snapshot().usedBytes).toBe(0);
    expect(budget.snapshot().counters.refused).toBe(0);
  });

  it('refuses nothing and reserves nothing when one request of a list is malformed', () => {
    const budget = make();
    expect(codeOf(() => budget.reserveAll([req({ 'gpu-atlas': 10 }), req({})]))).toBe('invalid-request');
    zeroUsage(budget);
  });
});

describe('commit and release', () => {
  it('commit is idempotent and moves bytes from reserved to committed without changing use', () => {
    const budget = make();
    const result = budget.reserve(req({ 'gpu-atlas': 100, display: 20 }));
    if (!result.ok) throw new Error('refused');
    const handle = result.reservation;
    expect(handle.state).toBe('reserved');
    expect(budget.snapshot()).toMatchObject({ usedBytes: 120, reservedBytes: 120, committedBytes: 0 });
    expect(handle.commit()).toBe(true);
    expect(handle.state).toBe('committed');
    expect(handle.commit()).toBe(false);
    expect(budget.snapshot()).toMatchObject({ usedBytes: 120, reservedBytes: 0, committedBytes: 120 });
    expect(budget.snapshot().byClass['gpu-atlas']).toMatchObject({
      reservedBytes: 0,
      committedBytes: 100,
      usedBytes: 100,
    });
    expect(budget.snapshot().counters).toMatchObject({ committed: 1, redundantCommits: 1 });
  });

  it('release is idempotent: the second call returns false and cannot over-release', () => {
    const budget = make();
    const a = budget.reserve(req({ 'gpu-atlas': 100 }));
    const b = budget.reserve(req({ 'gpu-atlas': 100 }));
    if (!a.ok || !b.ok) throw new Error('refused');
    expect(a.reservation.release()).toBe(true);
    expect(a.reservation.state).toBe('released');
    expect(a.reservation.release()).toBe(false);
    expect(a.reservation.release()).toBe(false);
    // b's bytes are untouched by a's repeated releases.
    expect(budget.snapshot().usedBytes).toBe(100);
    expect(budget.snapshot().byClass['gpu-atlas'].usedBytes).toBe(100);
    expect(budget.snapshot().counters).toMatchObject({ released: 1, redundantReleases: 2 });
    expect(budget.audit()).toEqual([]);
    expect(b.reservation.release()).toBe(true);
    zeroUsage(budget);
  });

  it('a released reservation cannot be committed or relabelled and holds nothing', () => {
    const budget = make();
    const result = budget.reserve(req({ display: 40 }));
    if (!result.ok) throw new Error('refused');
    const handle = result.reservation;
    handle.release();
    expect(handle.commit()).toBe(false);
    expect(handle.relabel('doc@r9')).toBe(false);
    expect(handle.heldTotal()).toBe(0);
    expect(handle.held()).toEqual({});
  });

  it('a committed reservation can be released and frees its bytes for reuse', () => {
    const budget = make();
    const first = budget.reserve(req({ 'gpu-atlas': 500 }));
    if (!first.ok) throw new Error('refused');
    first.reservation.commit();
    expect(budget.reserve(req({ 'gpu-atlas': 1 })).ok).toBe(false);
    expect(first.reservation.release()).toBe(true);
    expect(budget.reserve(req({ 'gpu-atlas': 500 })).ok).toBe(true);
  });

  it('exposes what a handle holds', () => {
    const budget = make();
    const result = budget.reserve(
      req({ 'gpu-scratch': 30, 'cpu-tile-store': 70 }, { owner: 'job-1', documentId: 'd1' })
    );
    if (!result.ok) throw new Error('refused');
    const handle = result.reservation;
    expect(handle.held()).toEqual({ 'gpu-scratch': 30, 'cpu-tile-store': 70 });
    expect(handle.heldTotal()).toBe(100);
    expect(handle.owner).toBe('job-1');
    expect(handle.documentId).toBe('d1');
    expect(handle.pooled).toBe(false);
  });
});

describe('diagnostics by class and by revision', () => {
  it('reports every class and groups live reservations by revision label, sorted', () => {
    const budget = make();
    const keep = [
      budget.reserve(req({ 'gpu-atlas': 100, display: 10 }, { revision: 'doc@r2' })),
      budget.reserve(req({ 'gpu-atlas': 50 }, { revision: 'doc@r1' })),
      budget.reserve(req({ 'cpu-tile-store': 70 }, { revision: 'doc@r2' })),
    ];
    for (const result of keep) if (!result.ok) throw new Error('refused');
    const snapshot = budget.snapshot();
    expect(snapshot.kind).toBe('configured');
    expect(Object.keys(snapshot.byClass)).toEqual([...ALLOCATION_CLASSES]);
    expect(snapshot.byRevision).toEqual([
      { revision: 'doc@r1', reservations: 1, totalBytes: 50, byClass: { 'gpu-atlas': 50 } },
      {
        revision: 'doc@r2',
        reservations: 2,
        totalBytes: 180,
        byClass: { 'gpu-atlas': 100, 'cpu-tile-store': 70, display: 10 },
      },
    ]);
    expect(snapshot.byClass['gpu-atlas']).toMatchObject({ capBytes: 500, usedBytes: 150, remainingBytes: 350 });
    expect(snapshot.liveReservations).toBe(3);
  });

  it('keeps the class sums, the revision sums and the total equal', () => {
    const budget = make();
    for (let i = 0; i < 6; i++)
      budget.reserve(req({ 'gpu-atlas': 20 + i, 'gpu-staging': 5 }, { revision: `doc@r${i % 3}` }));
    const snapshot = budget.snapshot();
    const byClassTotal = ALLOCATION_CLASSES.reduce((total, name) => total + snapshot.byClass[name].usedBytes, 0);
    const byRevisionTotal = snapshot.byRevision.reduce((total, entry) => total + entry.totalBytes, 0);
    expect(byClassTotal).toBe(snapshot.usedBytes);
    expect(byRevisionTotal).toBe(snapshot.usedBytes);
    expect(snapshot.reservedBytes + snapshot.committedBytes).toBe(snapshot.usedBytes);
    expect(snapshot.remainingBytes).toBe(snapshot.capacityBytes - snapshot.usedBytes);
  });

  it('relabel moves a live reservation to another revision and keeps the bytes', () => {
    const budget = make();
    const result = budget.reserve(req({ 'gpu-atlas': 64 }, { revision: 'doc@r1' }));
    if (!result.ok) throw new Error('refused');
    expect(result.reservation.relabel('doc@r2')).toBe(true);
    expect(result.reservation.revision).toBe('doc@r2');
    expect(budget.snapshot().byRevision).toEqual([
      { revision: 'doc@r2', reservations: 1, totalBytes: 64, byClass: { 'gpu-atlas': 64 } },
    ]);
    expect(codeOf(() => result.reservation.relabel(''))).toBe('invalid-request');
  });

  it('has no field that claims to know free device memory', () => {
    const text = JSON.stringify(make().snapshot()).toLowerCase();
    for (const word of ['vram', 'free', 'device', 'adapter']) expect(text).not.toContain(word);
  });

  it('a hundred reserve, relabel, commit and release cycles return every counter to baseline', () => {
    const budget = make();
    for (let cycle = 0; cycle < 100; cycle++) {
      const label = `doc@r${cycle % 2}`;
      const result = budget.reserve(
        req({ 'gpu-atlas': 120, 'gpu-scratch': 60, 'cpu-recovery-copy': 30 }, { revision: label })
      );
      if (!result.ok) throw new Error(`cycle ${cycle} refused`);
      result.reservation.commit();
      result.reservation.relabel(`doc@r${(cycle + 1) % 2}`);
      expect(budget.snapshot().byRevision).toHaveLength(1);
      expect(result.reservation.release()).toBe(true);
      expect(budget.audit()).toEqual([]);
    }
    zeroUsage(budget);
    expect(budget.snapshot().counters).toMatchObject({
      created: 100,
      committed: 100,
      released: 100,
      redundantReleases: 0,
    });
  });
});

describe('pools, documents and domains', () => {
  const pools = (budget: MemoryBudget) => {
    const pool = budget.reserve(req({ 'codec-scratch': 40 }, { owner: 'pool:codec', revision: 'pool', pooled: true }));
    const docPool = budget.reserve(
      req({ 'gpu-scratch': 60 }, { owner: 'pool:scratch', revision: 'pool', documentId: 'd1', pooled: true })
    );
    if (!pool.ok || !docPool.ok) throw new Error('refused');
    pool.reservation.commit();
    docPool.reservation.commit();
    return [pool.reservation, docPool.reservation] as const;
  };

  it('reports pooled allocations separately and counts them against the caps', () => {
    const budget = make();
    pools(budget);
    const snapshot = budget.snapshot();
    expect(snapshot.pooledBytes).toBe(100);
    expect(snapshot.byClass['codec-scratch']).toMatchObject({ pooledBytes: 40, usedBytes: 40 });
    expect(snapshot.pools).toEqual([
      { owner: 'pool:codec', revision: 'pool', documentId: null, bytes: { 'codec-scratch': 40 } },
      { owner: 'pool:scratch', revision: 'pool', documentId: 'd1', bytes: { 'gpu-scratch': 60 } },
    ]);
    expect(budget.reserve(req({ 'codec-scratch': 61 })).ok).toBe(false);
  });

  it('releaseDocument releases exactly the non-pooled reservations of that document', () => {
    const budget = make();
    pools(budget);
    const mine = [
      budget.reserve(req({ 'gpu-atlas': 100 }, { documentId: 'd1' })),
      budget.reserve(req({ 'gpu-staging': 10, display: 5 }, { documentId: 'd1', revision: 'doc@r4' })),
    ];
    const other = budget.reserve(req({ 'gpu-atlas': 70 }, { documentId: 'd2' }));
    const untagged = budget.reserve(req({ 'gpu-atlas': 30 }));
    if (!other.ok || !untagged.ok || mine.some((entry) => !entry.ok)) throw new Error('refused');
    const report = budget.releaseDocument('d1');
    expect(report).toEqual({ released: 2, bytes: { 'gpu-atlas': 100, 'gpu-staging': 10, display: 5 } });
    expect(budget.snapshot().usedBytes).toBe(100 + 70 + 30);
    expect(budget.snapshot().pooledBytes).toBe(100);
    expect(budget.snapshot().pools).toHaveLength(2);
    expect(budget.releaseDocument('d1')).toEqual({ released: 0, bytes: {} });
    expect(budget.audit()).toEqual([]);
    // The released holders' own release is a harmless no-op, not an over-release.
    for (const entry of mine) if (entry.ok) expect(entry.reservation.release()).toBe(false);
    expect(budget.snapshot().usedBytes).toBe(200);
  });

  it('a pool is released by its owner, and only then leaves the report', () => {
    const budget = make();
    const [pool, docPool] = pools(budget);
    expect(budget.releaseDocument('d1').released).toBe(0);
    expect(docPool.release()).toBe(true);
    expect(budget.snapshot().pools).toHaveLength(1);
    expect(pool.release()).toBe(true);
    zeroUsage(budget);
  });

  it('assigns every class to a domain', () => {
    expect(Object.keys(CLASS_DOMAIN).sort()).toEqual([...ALLOCATION_CLASSES].sort());
    expect(CLASS_DOMAIN['gpu-atlas']).toBe('gpu');
    expect(CLASS_DOMAIN['cpu-tile-store']).toBe('document');
    expect(CLASS_DOMAIN['codec-scratch']).toBe('worker');
  });

  it('dropDomains(gpu) zeroes GPU-class bytes, pools included, and leaves other domains', () => {
    const budget = make();
    pools(budget);
    const mixed = budget.reserve(
      req({ 'gpu-atlas': 100, 'cpu-tile-store': 50, 'codec-scratch': 10 }, { owner: 'job-1' })
    );
    if (!mixed.ok) throw new Error('refused');
    mixed.reservation.commit();
    const report = budget.dropDomains(['gpu']);
    expect(report.droppedBytes).toEqual({ 'gpu-atlas': 100, 'gpu-scratch': 60 });
    expect(report.affectedReservations).toBe(2);
    expect(report.droppedPools).toEqual([
      { owner: 'pool:scratch', revision: 'pool', documentId: 'd1', bytes: { 'gpu-scratch': 60 } },
    ]);
    const snapshot = budget.snapshot();
    expect(snapshot.byClass['gpu-atlas'].usedBytes).toBe(0);
    expect(snapshot.byClass['gpu-scratch'].usedBytes).toBe(0);
    expect(snapshot.byClass['cpu-tile-store'].usedBytes).toBe(50);
    expect(snapshot.byClass['codec-scratch'].usedBytes).toBe(50);
    expect(mixed.reservation.held()).toEqual({ 'cpu-tile-store': 50, 'codec-scratch': 10 });
    expect(budget.audit()).toEqual([]);
    // Dropping again changes nothing.
    expect(budget.dropDomains(['gpu']).droppedBytes).toEqual({});
  });

  it('after a drop each holder releases once and gets true, freeing only what is left', () => {
    const budget = make();
    const result = budget.reserve(req({ 'gpu-atlas': 100, 'cpu-tile-store': 50 }));
    if (!result.ok) throw new Error('refused');
    budget.dropDomains(['gpu']);
    expect(budget.snapshot().liveReservations).toBe(1);
    expect(result.reservation.release()).toBe(true);
    expect(result.reservation.release()).toBe(false);
    zeroUsage(budget);
  });

  it('dropDomains(gpu, worker) is a worker restart and spares the document domain', () => {
    const budget = make();
    const result = budget.reserve(
      req({
        'gpu-atlas': 10,
        'codec-scratch': 20,
        'transferred-buffer': 30,
        'solver-model': 5,
        'cpu-recovery-copy': 40,
      })
    );
    if (!result.ok) throw new Error('refused');
    const report = budget.dropDomains(['gpu', 'worker']);
    expect(report.droppedBytes).toEqual({
      'gpu-atlas': 10,
      'transferred-buffer': 30,
      'codec-scratch': 20,
      'solver-model': 5,
    });
    expect(result.reservation.held()).toEqual({ 'cpu-recovery-copy': 40 });
  });

  it('freed capacity can be reserved again after a drop', () => {
    const budget = make();
    expect(budget.reserve(req({ 'gpu-atlas': 500 })).ok).toBe(true);
    expect(budget.reserve(req({ 'gpu-atlas': 1 })).ok).toBe(false);
    budget.dropDomains(['gpu']);
    expect(budget.reserve(req({ 'gpu-atlas': 500 })).ok).toBe(true);
  });
});

describe('profiles are configured budgets', () => {
  it('has the two named profiles, each valid, frozen and with a stated provenance for every class', () => {
    expect(Object.keys(BUDGET_PROFILES).sort()).toEqual(['desktop-default', 'mobile-conservative']);
    for (const profile of Object.values(BUDGET_PROFILES)) {
      expect(codeOf(() => validateBudgetConfig(profile.config))).toBe('no-error');
      expect(Object.isFrozen(profile)).toBe(true);
      expect(profile.provenance.length).toBeGreaterThan(20);
      expect(Object.keys(profile.capProvenance).sort()).toEqual([...ALLOCATION_CLASSES].sort());
      expect(createBudget(profile.name).capacityBytes).toBe(profile.config.totalBytes - profile.config.headroomBytes);
    }
  });

  it('mobile-conservative: the GPU classes are the atlas-budget table, figure for figure', () => {
    const profile = getBudgetProfile('mobile-conservative');
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 2048 });
    const table = mobileBudgetTable(plan.allocatedBytes);
    const entry = (name: string) => table.entries.find((candidate) => candidate.name === name)!.bytes;
    expect(profile.config.classCaps['gpu-atlas']).toBe(entry('atlas'));
    expect(profile.config.classCaps['gpu-staging']).toBe(entry('downloadRing'));
    expect(profile.config.classCaps['gpu-scratch']).toBe(entry('activeWriteScratch') + entry('scratchPool'));
    const gpu =
      profile.config.classCaps['gpu-atlas'] +
      profile.config.classCaps['gpu-scratch'] +
      profile.config.classCaps['gpu-staging'];
    expect(gpu).toBe(table.trackedBytes);
    expect(gpu + MOBILE_PAGE_TABLE_ALLOWANCE_BYTES).toBe(MOBILE_GATE_BYTES);
    expect(table.withinGate).toBe(true);
    for (const name of ['gpu-atlas', 'gpu-scratch', 'gpu-staging'] as const) {
      expect(profile.capProvenance[name]).toBe('atlas-budget');
    }
    expect(profile.capProvenance['cpu-tile-store']).toBe('chosen');
    expect(profile.config.headroomBytes).toBeGreaterThanOrEqual(MOBILE_PAGE_TABLE_ALLOWANCE_BYTES);
  });

  it('restates the atlas-budget constants and a test notices if the source moves', () => {
    expect(ATLAS_BUDGET_FIGURES.mobileGateBytes).toBe(MOBILE_GATE_BYTES);
    expect(ATLAS_BUDGET_FIGURES.activeWriteScratchBytes).toBe(ACTIVE_WRITE_SCRATCH_BYTES);
    expect(ATLAS_BUDGET_FIGURES.downloadRingBytes).toBe(DOWNLOAD_RING_BYTES);
    expect(ATLAS_BUDGET_FIGURES.pageTableAllowanceBytes).toBe(MOBILE_PAGE_TABLE_ALLOWANCE_BYTES);
    expect(ATLAS_BUDGET_FIGURES.atlasBytes).toBe(
      planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 2048 }).allocatedBytes
    );
    const table = mobileBudgetTable(ATLAS_BUDGET_FIGURES.atlasBytes);
    expect(ATLAS_BUDGET_FIGURES.scratchPoolBytes).toBe(
      table.entries.find((entry) => entry.name === 'scratchPool')!.bytes
    );
    expect(ATLAS_BUDGET_FIGURES.atlasBytes).toBe(192 * 512 * 1024);
  });

  it('the profile tables in the budget-profiles document are the numbers the code configures', () => {
    const MIB = 1024 * 1024;
    const doc = readFileSync(
      resolve(import.meta.dirname, '..', '..', '..', '..', 'docs', 'implementation', 'ph-budget-profiles.md'),
      'utf8'
    );
    const cells = (line: string) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
    const lines = doc.split('\n');
    const start = lines.findIndex((line) => line.startsWith('| Class') && line.includes('mobile-conservative'));
    expect(start).toBeGreaterThan(0);
    const rows: string[] = [];
    for (let at = start + 2; at < lines.length && lines[at]!.startsWith('|'); at++) rows.push(lines[at]!);
    expect(rows).toHaveLength(ALLOCATION_CLASSES.length + 1);
    const mib = (text: string) => Number(text.replace(' MiB', '')) * MIB;
    const mobile = getBudgetProfile('mobile-conservative');
    const desktop = getBudgetProfile('desktop-default');
    for (const row of rows) {
      const [label, mobileCell, mobileSource, desktopCell, desktopSource] = cells(row);
      if (label!.startsWith('total')) {
        const split = (cell: string) => cell.replace(' MiB', '').split(' / ').map(Number);
        expect(split(mobileCell!).map((n) => n * MIB)).toEqual([mobile.config.totalBytes, mobile.config.headroomBytes]);
        expect(split(desktopCell!).map((n) => n * MIB)).toEqual([
          desktop.config.totalBytes,
          desktop.config.headroomBytes,
        ]);
        continue;
      }
      const name = label!.replaceAll('`', '') as AllocationClass;
      expect(ALLOCATION_CLASSES).toContain(name);
      expect(mib(mobileCell!), `mobile ${name}`).toBe(mobile.config.classCaps[name]);
      expect(mib(desktopCell!), `desktop ${name}`).toBe(desktop.config.classCaps[name]);
      expect(mobileSource, `mobile ${name} provenance`).toBe(mobile.capProvenance[name]);
      expect(desktopSource, `desktop ${name} provenance`).toBe(desktop.capProvenance[name]);
    }
  });

  it('desktop-default states that every number is chosen', () => {
    const profile = getBudgetProfile('desktop-default');
    expect(Object.values(profile.capProvenance).every((source) => source === 'chosen')).toBe(true);
    expect(profile.provenance.toLowerCase()).toContain('nothing was measured');
  });

  it('a named budget enforces its own caps', () => {
    const budget = createBudget('mobile-conservative');
    const atlas = budget.config.classCaps['gpu-atlas'];
    expect(budget.reserve(req({ 'gpu-atlas': atlas })).ok).toBe(true);
    expect(budget.reserve(req({ 'gpu-atlas': 1 })).ok).toBe(false);
    expect(budget.snapshot().kind).toBe('configured');
  });

  it('refuses an unknown profile name, including inherited object keys', () => {
    expect(codeOf(() => getBudgetProfile('desktop'))).toBe('unknown-profile');
    expect(codeOf(() => getBudgetProfile('toString'))).toBe('unknown-profile');
  });
});
