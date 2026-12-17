import { describe, expect, it } from 'vitest';

import { contentIdOf } from '../content';
import { type AllocationClass, type BudgetConfig, MemoryBudget } from '../memory-budget';
import { type TileWant, ResidencyError, ResidencyTable, transferAndAcknowledge } from '../residency';
import {
  type JobContext,
  type JobHandle,
  type JobSpec,
  type Priority,
  type SchedulerLimits,
  SchedulerError,
  type SubmitResult,
  type WorkPorts,
  WorkScheduler,
  DEFAULT_SCHEDULER_LIMITS,
  PRIORITY_RANK,
} from '../work-scheduler';
import { MemoryBacking, meta, randomPixels, rng } from './helpers';

const TILE = 100;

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

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

type LoadRequest = Readonly<{ key: string; bytes: number; revision: number; epoch: number }>;
type Call<T> = { request: T; d: Deferred; settled: boolean };

/** Lets every pending promise reaction run. There are no timers anywhere in this suite. */
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

type Limits = Partial<Omit<SchedulerLimits, 'queueCaps'>> & { queueCaps?: Partial<Record<Priority, number>> };

const harness = (limits: Limits = {}, atlasBytes = 500, residentClass: AllocationClass = 'gpu-atlas') => {
  const budget = new MemoryBudget(config({ classCaps: caps({ 'gpu-atlas': atlasBytes }) }));
  const table = new ResidencyTable({ budget, residentClass });
  const loads: Call<LoadRequest>[] = [];
  const executes: Call<JobContext>[] = [];
  const retires: Call<JobContext>[] = [];
  const seen = { maxLoads: 0, maxExecutes: 0, maxRetires: 0 };
  const hooks: { load?: (request: LoadRequest) => void; execute?: (job: JobContext) => void } = {};
  const record = <T>(list: Call<T>[], request: T, key: keyof typeof seen): Promise<void> => {
    const call: Call<T> = { request, d: deferred(), settled: false };
    list.push(call);
    seen[key] = Math.max(seen[key], list.filter((entry) => !entry.settled).length);
    return call.d.promise;
  };
  const ports: WorkPorts = {
    load: (request) => {
      hooks.load?.(request);
      return record(loads, request, 'maxLoads');
    },
    execute: (job) => {
      hooks.execute?.(job);
      return record(executes, job, 'maxExecutes');
    },
    retire: (job) => record(retires, job, 'maxRetires'),
  };
  const merged: SchedulerLimits = {
    maxConcurrentSubmissions: 2,
    maxPreparedJobs: 2,
    maxPendingLoads: 4,
    maxReadbacks: 2,
    agingTicks: 3,
    ...limits,
    queueCaps: { preview: 3, commit: 4, export: 2, background: 2, ...limits.queueCaps },
  };
  const scheduler = new WorkScheduler({ budget, table, ports, limits: merged });

  const pending = <T>(list: Call<T>[], match: (request: T) => boolean): Call<T> => {
    const call = list.find((entry) => !entry.settled && match(entry.request));
    if (!call) throw new Error('no such pending call');
    return call;
  };
  const settle = async <T>(call: Call<T>, how: 'resolve' | Error) => {
    call.settled = true;
    if (how === 'resolve') call.d.resolve();
    else call.d.reject(how);
    await flush();
  };
  return {
    budget,
    table,
    scheduler,
    loads,
    executes,
    retires,
    seen,
    hooks,
    load: (key: string) => pending(loads, (request) => request.key === key),
    exec: (id: string) => pending(executes, (job) => job.id === id),
    retire: (id: string) => pending(retires, (job) => job.id === id),
    finishLoad: (key: string) =>
      settle(
        pending(loads, (request) => request.key === key),
        'resolve'
      ),
    failLoad: (key: string, error = new Error('load failed')) =>
      settle(
        pending(loads, (request) => request.key === key),
        error
      ),
    finishExec: (id: string) =>
      settle(
        pending(executes, (job) => job.id === id),
        'resolve'
      ),
    failExec: (id: string, error = new Error('exec failed')) =>
      settle(
        pending(executes, (job) => job.id === id),
        error
      ),
    finishRetire: (id: string) =>
      settle(
        pending(retires, (job) => job.id === id),
        'resolve'
      ),
    failRetire: (id: string, error = new Error('retire failed')) =>
      settle(
        pending(retires, (job) => job.id === id),
        error
      ),
  };
};
type Harness = ReturnType<typeof harness>;

const read = (key: string, revision = 1): TileWant => ({ key, bytes: TILE, readRevision: revision });
const write = (key: string, revision: number): TileWant => ({ key, bytes: TILE, writeRevision: revision });
const update = (key: string, from: number, to: number): TileWant => ({
  key,
  bytes: TILE,
  readRevision: from,
  writeRevision: to,
});

const spec = (over: Partial<JobSpec> & { wants: readonly TileWant[] }): JobSpec => ({
  documentId: 'd',
  revision: 'd@job',
  priority: 'commit',
  ...over,
});

const accepted = (result: SubmitResult): JobHandle => {
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}`);
  return result.handle;
};

const submit = (h: Harness, over: Partial<JobSpec> & { wants: readonly TileWant[] }): JobHandle =>
  accepted(h.scheduler.submit(spec(over)));

/** Everything the scheduler, the table and the budget hold, as one comparable picture. */
const picture = (h: Harness) =>
  JSON.stringify([
    h.table.tiles(),
    h.budget.snapshot(),
    h.scheduler.diagnostics().queued,
    h.scheduler.diagnostics().counters,
  ]);

/** Nothing queued, running, pinned, claimed or reserved by any job: only resident tiles remain. */
const expectQuiescent = (h: Harness, residentTileBytes: number) => {
  const d = h.scheduler.diagnostics();
  expect(d.queued).toEqual({ preview: 0, commit: 0, export: 0, background: 0 });
  expect([d.preparing, d.pinned, d.executing, d.retiring, d.draining]).toEqual([0, 0, 0, 0, 0]);
  expect(d.pendingLoads).toBe(0);
  expect(d.queuedLoads).toBe(0);
  expect(d.readbackTickets).toBe(0);
  expect(d.residency.pins).toBe(0);
  expect(d.residency.inFlightTiles).toBe(0);
  expect(d.residency.writers).toBe(0);
  expect(h.budget.snapshot().usedBytes).toBe(residentTileBytes);
  const audit = h.scheduler.audit();
  expect(audit.problems).toEqual([]);
  expect(audit.unattributed).toEqual({});
  // Exactly once: nothing was released or unpinned twice.
  expect(h.budget.snapshot().counters.redundantReleases).toBe(0);
  expect(d.residency.counters.redundantUnpins).toBe(0);
  const { pinsTaken, pinsReleased, pinsDropped } = d.residency.counters;
  expect(pinsTaken).toBe(pinsReleased + pinsDropped);
};

describe('limits and specs', () => {
  const build = (limits: unknown) => () =>
    new WorkScheduler({
      budget: new MemoryBudget(config()),
      table: new ResidencyTable({ budget: new MemoryBudget(config()), residentClass: 'gpu-atlas' }),
      ports: {} as WorkPorts,
      limits: limits as SchedulerLimits,
    });
  const codeOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      if (error instanceof SchedulerError) return error.code;
      throw error;
    }
    return 'no-error';
  };

  it('accepts the defaults and rejects zero, negative, fractional and missing limits', () => {
    expect(codeOf(build(DEFAULT_SCHEDULER_LIMITS))).toBe('no-error');
    for (const name of [
      'maxConcurrentSubmissions',
      'maxPreparedJobs',
      'maxPendingLoads',
      'maxReadbacks',
      'agingTicks',
    ]) {
      for (const bad of [0, -1, 1.5, NaN, undefined]) {
        expect(codeOf(build({ ...DEFAULT_SCHEDULER_LIMITS, [name]: bad }))).toBe('invalid-limits');
      }
    }
    for (const priority of Object.keys(PRIORITY_RANK)) {
      expect(
        codeOf(
          build({ ...DEFAULT_SCHEDULER_LIMITS, queueCaps: { ...DEFAULT_SCHEDULER_LIMITS.queueCaps, [priority]: 0 } })
        )
      ).toBe('invalid-limits');
    }
    expect(codeOf(build({ ...DEFAULT_SCHEDULER_LIMITS, queueCaps: undefined }))).toBe('invalid-limits');
  });

  it('ranks the priorities preview, commit, export, background', () => {
    expect(PRIORITY_RANK).toEqual({ preview: 0, commit: 1, export: 2, background: 3 });
  });

  it('throws on a malformed spec and allocates nothing', () => {
    const h = harness();
    const before = picture(h);
    const bad: unknown[] = [
      { ...spec({ wants: [read('a')] }), documentId: '' },
      { ...spec({ wants: [read('a')] }), revision: '' },
      { ...spec({ wants: [read('a')] }), priority: 'urgent' },
      { ...spec({ wants: [read('a')] }), supersedeKey: '' },
      spec({ wants: [read('a')], supersedeKey: 'v', priority: 'commit' }),
      spec({ wants: [] }),
      spec({ wants: [], extra: {} }),
      spec({ wants: [read('a'), read('a')] }),
      spec({ wants: [{ key: 'a', bytes: TILE }] }),
    ];
    for (const entry of bad) expect(() => h.scheduler.submit(entry as JobSpec)).toThrow(SchedulerError);
    expect(() => h.scheduler.submit(spec({ wants: [read('a')], extra: { 'gpu-scratch': -5 } }))).toThrow();
    expect(picture(h)).toBe(before);
    expect(h.scheduler.diagnostics().counters.submitted).toBe(0);
  });
});

describe('lifecycle', () => {
  it('walks queued to done, holding each resource only while it needs it', async () => {
    const h = harness();
    const job = submit(h, { wants: [read('in', 3), write('out', 4)], extra: { 'gpu-scratch': 120 } });
    // Admitted at once: reserved, pinned, and waiting for the one tile that must be paged in.
    expect(job.state).toBe('preparing');
    expect(h.loads.map((call) => call.request.key)).toEqual(['in']);
    expect(h.loads[0]!.request).toMatchObject({ bytes: TILE, revision: 3 });
    expect(h.table.stateOf('in')).toBe('loading');
    expect(h.table.stateOf('out')).toBe('loading');
    // Allocated is not renderable.
    expect(h.table.isRenderable('in')).toBe(false);
    expect(h.table.isRenderable('out')).toBe(false);
    expect(h.budget.snapshot().usedBytes).toBe(2 * TILE + 120);
    expect(h.table.pinsOf('in')).toEqual([job.id]);

    await h.finishLoad('in');
    expect(job.state).toBe('executing');
    expect(h.table.isRenderable('in')).toBe(true);
    expect(h.table.isRenderable('out')).toBe(false);
    expect(h.scheduler.diagnostics().residency.inFlightTiles).toBe(2);
    expect(h.budget.snapshot().byClass['gpu-scratch']).toMatchObject({ committedBytes: 120, reservedBytes: 0 });
    expect(h.executes[0]!.request.outputs).toEqual([{ key: 'out', revision: 4 }]);
    expect(h.executes[0]!.request.signal.aborted).toBe(false);

    await h.finishExec(job.id);
    expect(job.state).toBe('retiring');
    // The output is published as DIRTY, never clean, and the scratch is still reserved.
    expect(h.table.describe('out')).toMatchObject({ state: 'resident-dirty', revision: 4, ackedRevision: null });
    expect(h.table.isRenderable('out')).toBe(true);
    expect(h.scheduler.diagnostics().readbackTickets).toBe(1);
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(120);

    expect(h.retires[0]!.request.acknowledge('out', 4)).toBe('acknowledged');
    await h.finishRetire(job.id);
    expect(job.state).toBe('done');
    expect(job.settled).toBe(true);
    await expect(job.done).resolves.toMatchObject({
      state: 'done',
      failure: null,
      cancelReason: null,
      unbackedOutputs: [],
    });
    expect(h.table.stateOf('out')).toBe('resident-clean');
    expectQuiescent(h, 2 * TILE);
  });

  it('is done when retire returns, not when the output is backed: unacknowledged outputs stay dirty and listed', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('out', 2)] });
    await h.finishExec(job.id);
    expect(job.state).toBe('retiring');
    await h.finishRetire(job.id);
    expect(job.state).toBe('done');
    await expect(job.done).resolves.toMatchObject({ state: 'done', unbackedOutputs: ['out'] });
    expect(h.table.describe('out')).toMatchObject({ state: 'resident-dirty', pins: [] });
    expect(h.table.evictCandidates()).toEqual([]);
    expect(() => h.table.evict('out')).toThrow(ResidencyError);
    expectQuiescent(h, TILE);
  });

  it('a failed transfer reported by retire keeps the tile dirty with a typed failure', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('out', 2)] });
    await h.finishExec(job.id);
    const failure = h.retires[0]!.request.reportFailure('out', 2, new Error('quota exceeded'));
    expect(failure).toMatchObject({ code: 'backing-failed', key: 'out', revision: 2, message: 'quota exceeded' });
    await h.finishRetire(job.id);
    await expect(job.done).resolves.toMatchObject({ unbackedOutputs: ['out'] });
    expect(h.scheduler.diagnostics().residency.failures).toEqual([failure]);
    expect(h.table.stateOf('out')).toBe('resident-dirty');
  });

  it('a job with no outputs skips the retire step and holds no readback ticket', async () => {
    const h = harness();
    const job = submit(h, { wants: [read('a')] });
    await h.finishLoad('a');
    expect(h.scheduler.diagnostics().readbackTickets).toBe(0);
    await h.finishExec(job.id);
    expect(job.state).toBe('done');
    expect(h.retires).toHaveLength(0);
    expectQuiescent(h, TILE);
  });

  it('a read-modify-write of a resident tile pages nothing in and publishes a new dirty revision in place', async () => {
    const h = harness();
    const first = submit(h, { wants: [write('t', 1)] });
    await h.finishExec(first.id);
    h.retires[0]!.request.acknowledge('t', 1);
    await h.finishRetire(first.id);
    const second = submit(h, { wants: [update('t', 1, 2)] });
    expect(h.loads).toHaveLength(0);
    expect(second.state).toBe('executing');
    await h.finishExec(second.id);
    expect(h.table.describe('t')).toMatchObject({ state: 'resident-dirty', revision: 2, ackedRevision: 1 });
    await h.finishRetire(second.id);
    expectQuiescent(h, TILE);
  });

  it('a job on tiles that are already resident goes straight to executing', async () => {
    const h = harness();
    const warm = submit(h, { wants: [read('a')] });
    await h.finishLoad('a');
    await h.finishExec(warm.id);
    const job = submit(h, { wants: [read('a')] });
    expect(job.state).toBe('executing');
    expect(h.loads).toHaveLength(1);
    await h.finishExec(job.id);
  });

  it('refuses to let an executor see a handle that outlives its job: done resolves exactly once with the final state', async () => {
    const h = harness();
    const job = submit(h, { wants: [read('a')] });
    const outcomes: string[] = [];
    void job.done.then((outcome) => outcomes.push(outcome.state));
    await h.finishLoad('a');
    expect(outcomes).toEqual([]);
    await h.finishExec(job.id);
    expect(outcomes).toEqual(['done']);
    expect(job.cancel()).toBe(false);
  });
});

describe('forced tiny budgets', () => {
  it('waits for memory at the head of the line, then evicts only what it must and runs', async () => {
    const h = harness({ maxPreparedJobs: 2 }, 3 * TILE);
    const first = submit(h, { wants: [read('a'), read('b')] });
    await h.finishLoad('a');
    await h.finishLoad('b');
    expect(first.state).toBe('executing');
    const second = submit(h, { wants: [read('c'), read('d')] });
    // Needs 200, one tile is free and a and b are pinned: blocked, not partly admitted.
    expect(second.state).toBe('queued');
    expect(h.loads).toHaveLength(2);
    expect(h.scheduler.diagnostics().blocked).toMatchObject({ jobId: second.id, code: 'blocked' });
    expect(h.scheduler.diagnostics().stalled).toBe(false);
    expect(h.table.stateOf('c')).toBe('absent');
    expect(h.budget.snapshot().usedBytes).toBe(2 * TILE);

    await h.finishExec(first.id);
    // a and b are clean and idle now; only the least recently used one is evicted for c, d.
    expect(second.state).toBe('preparing');
    expect(h.table.stateOf('a')).toBe('absent');
    expect(h.table.stateOf('b')).toBe('resident-clean');
    expect(h.table.isRenderable('c')).toBe(false);
    expect(h.table.isRenderable('d')).toBe(false);
    await h.finishLoad('c');
    await h.finishLoad('d');
    await h.finishExec(second.id);
    expect(second.state).toBe('done');
    // c, d and the surviving b fill the three-tile atlas exactly.
    expect(h.table.stateOf('b')).toBe('resident-clean');
    expectQuiescent(h, 3 * TILE);
  });

  it('refuses at submit, allocating nothing, a job that could never fit even an empty atlas', () => {
    const h = harness({}, 3 * TILE);
    const before = picture(h);
    const result = h.scheduler.submit(spec({ wants: [read('a'), read('b'), read('c'), read('d')] }));
    expect(result).toMatchObject({
      ok: false,
      refusal: { code: 'too-large', budget: { limit: 'gpu-atlas', requestedBytes: 4 * TILE } },
    });
    const scratch = h.scheduler.submit(spec({ wants: [read('a')], extra: { 'gpu-scratch': 301 } }));
    expect(scratch).toMatchObject({ ok: false, refusal: { code: 'too-large', budget: { limit: 'gpu-scratch' } } });
    expect(h.budget.snapshot().usedBytes).toBe(0);
    expect(h.table.tiles()).toEqual([]);
    expect(h.loads).toHaveLength(0);
    expect(JSON.stringify([h.table.tiles(), h.budget.snapshot().usedBytes])).toBe(JSON.stringify([[], 0]));
    expect(h.scheduler.diagnostics().counters.refused).toBe(2);
    // The refused submissions must not mutate scheduler state (tiles, budget, queue);
    // only the refusal counter increments. Compare the immutable parts of the snapshot.
    const after = picture(h);
    const [beforeTiles, beforeBudget, beforeQueued, beforeCounters] = JSON.parse(before);
    const [afterTiles, afterBudget, afterQueued, afterCounters] = JSON.parse(after);
    expect([afterTiles, afterBudget, afterQueued]).toEqual([beforeTiles, beforeBudget, beforeQueued]);
    // Verify only refused counter changed and that no counter disappeared or appeared.
    expect(afterCounters).toEqual({ ...beforeCounters, refused: beforeCounters.refused + 2 });
  });

  it('never evicts a dirty unacknowledged tile: it blocks, reports a stall, and proceeds once the backing owner acknowledges', async () => {
    const h = harness({}, 2 * TILE);
    const a = submit(h, { wants: [write('a', 1)] });
    const b = submit(h, { wants: [write('b', 1)] });
    for (const id of [a.id, b.id]) {
      await h.finishExec(id);
      await h.finishRetire(id);
    }
    expect([a.state, b.state]).toEqual(['done', 'done']);
    const c = submit(h, { wants: [read('c')] });
    expect(c.state).toBe('queued');
    expect(h.scheduler.diagnostics()).toMatchObject({ stalled: true, blocked: { jobId: c.id, code: 'blocked' } });
    expect(h.table.stateOf('a')).toBe('resident-dirty');
    expect(h.table.stateOf('b')).toBe('resident-dirty');
    expect(h.loads).toHaveLength(0);

    expect(h.table.acknowledgeBacked('a', 1)).toBe('acknowledged');
    h.scheduler.notify();
    expect(c.state).toBe('preparing');
    expect(h.table.stateOf('a')).toBe('absent');
    expect(h.table.stateOf('b')).toBe('resident-dirty');
    expect(h.scheduler.diagnostics().stalled).toBe(false);
    await h.finishLoad('c');
    await h.finishExec(c.id);
    expectQuiescent(h, 2 * TILE);
  });

  it('a stalled queue is also unstalled by cancelling the job at its head', () => {
    const h = harness({}, 1 * TILE);
    const first = submit(h, { wants: [write('a', 1)] });
    expect(first.state).toBe('executing');
    const second = submit(h, { wants: [read('b')] });
    expect(second.state).toBe('queued');
    expect(h.scheduler.diagnostics().blocked?.jobId).toBe(second.id);
    expect(second.cancel()).toBe(true);
    expect(h.scheduler.diagnostics().blocked).toBeNull();
  });
});

describe('backpressure comes before allocation', () => {
  it('refuses a full lane with a typed value and changes nothing at all', () => {
    const h = harness({ maxPreparedJobs: 1, queueCaps: { preview: 2 } });
    const first = submit(h, { priority: 'preview', wants: [read('a')] });
    expect(first.state).toBe('preparing');
    submit(h, { priority: 'preview', wants: [read('b')] });
    submit(h, { priority: 'preview', wants: [read('c')] });
    expect(h.scheduler.diagnostics().queued.preview).toBe(2);
    const before = picture(h);
    const usedBefore = h.budget.snapshot().usedBytes;
    const result = h.scheduler.submit(spec({ priority: 'preview', wants: [read('d')] }));
    expect(result).toEqual({ ok: false, refusal: { code: 'queue-full', priority: 'preview', queued: 2, cap: 2 } });
    expect(h.budget.snapshot().usedBytes).toBe(usedBefore);
    expect(h.table.stateOf('d')).toBe('absent');
    expect(picture(h).replace(/"refused":\d+/g, '')).toBe(before.replace(/"refused":\d+/g, ''));
    expect(h.scheduler.diagnostics().counters.refused).toBe(1);
  });

  it('a preview flood cannot close the door a commit or an export comes through', () => {
    const h = harness({ maxPreparedJobs: 1, queueCaps: { preview: 1, commit: 1, export: 1 } });
    submit(h, { priority: 'preview', wants: [read('a')] });
    submit(h, { priority: 'preview', wants: [read('b')] });
    expect(h.scheduler.submit(spec({ priority: 'preview', wants: [read('c')] }))).toMatchObject({ ok: false });
    expect(h.scheduler.submit(spec({ priority: 'commit', wants: [read('d')] })).ok).toBe(true);
    expect(h.scheduler.submit(spec({ priority: 'export', wants: [read('e')] })).ok).toBe(true);
    expect(h.scheduler.submit(spec({ priority: 'commit', wants: [read('f')] }))).toMatchObject({
      ok: false,
      refusal: { code: 'queue-full', priority: 'commit' },
    });
  });

  it('counts only queued jobs against a lane: an admitted job frees its place', () => {
    const h = harness({ maxPreparedJobs: 1, queueCaps: { commit: 1 } });
    submit(h, { wants: [read('a')] }); // admitted, not queued
    submit(h, { wants: [read('b')] }); // queued
    expect(h.scheduler.submit(spec({ wants: [read('c')] })).ok).toBe(false);
  });

  it('bounds the page-ins in flight and starts the next as one finishes', async () => {
    const h = harness({ maxPendingLoads: 2, maxPreparedJobs: 1 });
    const job = submit(h, { wants: [read('a'), read('b'), read('c'), read('d')] });
    expect(h.loads.map((call) => call.request.key)).toEqual(['a', 'b']);
    expect(h.scheduler.diagnostics()).toMatchObject({ pendingLoads: 2, queuedLoads: 2 });
    await h.finishLoad('a');
    expect(h.loads.map((call) => call.request.key)).toEqual(['a', 'b', 'c']);
    await h.finishLoad('b');
    await h.finishLoad('c');
    expect(job.state).toBe('preparing');
    await h.finishLoad('d');
    expect(job.state).toBe('executing');
    expect(h.seen.maxLoads).toBe(2);
  });

  it('bounds concurrent submissions: a prepared job waits, pinned, for a slot', async () => {
    const h = harness({ maxConcurrentSubmissions: 1, maxPreparedJobs: 1 });
    const a = submit(h, { wants: [write('a', 1)] });
    const b = submit(h, { wants: [write('b', 1)] });
    const c = submit(h, { wants: [write('c', 1)] });
    expect([a.state, b.state, c.state]).toEqual(['executing', 'pinned', 'queued']);
    expect(h.table.pinsOf('b')).toEqual([b.id]);
    await h.finishExec(a.id);
    // a is retiring (holding a readback ticket, not a submission slot): b may now execute.
    // b took the one preparation slot's place on the GPU, so c was admitted behind it.
    expect([a.state, b.state, c.state]).toEqual(['retiring', 'executing', 'pinned']);
    await h.finishExec(b.id);
    await h.finishRetire(a.id);
    expect([b.state, c.state]).toEqual(['retiring', 'executing']);
    expect(h.seen.maxExecutes).toBe(1);
  });

  it('bounds readbacks: a writer waits for a ticket while a job with no outputs still runs', async () => {
    const h = harness({ maxReadbacks: 1, maxConcurrentSubmissions: 3, maxPreparedJobs: 3 });
    const first = submit(h, { wants: [write('a', 1)] });
    const second = submit(h, { wants: [write('b', 1)] });
    const reader = submit(h, { wants: [read('r')] });
    expect([first.state, second.state]).toEqual(['executing', 'pinned']);
    await h.finishLoad('r');
    expect(reader.state).toBe('executing');
    expect(h.scheduler.diagnostics().readbackTickets).toBe(1);
    await h.finishExec(first.id);
    await h.finishExec(reader.id);
    expect(second.state).toBe('pinned');
    await h.finishRetire(first.id);
    expect(second.state).toBe('executing');
    expect(h.seen.maxRetires).toBe(1);
    await h.finishExec(second.id);
    await h.finishRetire(second.id);
    expectQuiescent(h, 2 * TILE + TILE);
  });

  it('a readback backlog stops new writers from starting instead of piling up', async () => {
    const h = harness({ maxReadbacks: 2, maxConcurrentSubmissions: 4, maxPreparedJobs: 4 }, 800);
    const jobs = ['a', 'b', 'c', 'd'].map((key) => submit(h, { wants: [write(key, 1)] }));
    expect(jobs.map((job) => job.state)).toEqual(['executing', 'executing', 'pinned', 'pinned']);
    expect(h.scheduler.diagnostics().readbackTickets).toBe(2);
  });
});

describe('priorities', () => {
  it('runs preview before commit before export before background when all wait for one slot', async () => {
    const h = harness({ maxConcurrentSubmissions: 1, maxPreparedJobs: 1, queueCaps: { background: 4, export: 4 } });
    const blocker = submit(h, { priority: 'background', revision: 'blocker', wants: [], extra: { 'gpu-scratch': 10 } });
    expect(blocker.state).toBe('executing');
    const ordered = (['background', 'export', 'commit', 'preview'] as const).map((priority) =>
      submit(h, { priority, revision: priority, wants: [], extra: { 'gpu-scratch': 10 } })
    );
    // The first of them is already prepared (pinned); the rest are queued by rank.
    const order: string[] = [];
    let current = blocker;
    for (let i = 0; i < 4; i++) {
      await h.finishExec(current.id);
      const next = h.executes.at(-1)!.request;
      order.push(next.spec.revision);
      current = ordered.find((job) => job.id === next.id)!;
    }
    // background was admitted first because it was alone; after it, strict rank order.
    expect(order).toEqual(['background', 'preview', 'commit', 'export']);
  });

  it('breaks ties by submission order', async () => {
    const h = harness({ maxConcurrentSubmissions: 1, maxPreparedJobs: 1, queueCaps: { commit: 5 } });
    const blocker = submit(h, { wants: [], extra: { 'gpu-scratch': 10 } });
    const jobs = [1, 2, 3, 4].map((n) => submit(h, { revision: `c${n}`, wants: [], extra: { 'gpu-scratch': 10 } }));
    const order: string[] = [];
    let current = blocker;
    for (let i = 0; i < 4; i++) {
      await h.finishExec(current.id);
      const next = h.executes.at(-1)!.request;
      order.push(next.spec.revision);
      current = jobs.find((job) => job.id === next.id)!;
    }
    expect(order).toEqual(['c1', 'c2', 'c3', 'c4']);
  });

  const starve = async (target: Priority) => {
    const h = harness({
      maxConcurrentSubmissions: 1,
      maxPreparedJobs: 1,
      agingTicks: 3,
      queueCaps: { preview: 100, commit: 10, export: 10, background: 10 },
    });
    const submitted = new Map<string, number>();
    let index = 0;
    const send = (priority: Priority, label: string) => {
      submitted.set(label, index++);
      return submit(h, { priority, revision: label, wants: [], extra: { 'gpu-scratch': 10 } });
    };
    // One executing, one prepared and waiting: the next job to arrive has to queue.
    let running = send('preview', 'p0');
    send('preview', 'p1');
    const victim = send(target, 'victim');
    for (let n = 2; n <= 6; n++) send('preview', `p${n}`);
    let sent = 6;
    const startedBeforeVictim: string[] = [];
    for (let step = 0; step < 60 && victim.state === 'queued'; step++) {
      await h.finishExec(running.id);
      const next = h.executes.at(-1)!.request;
      if (next.id === victim.id) break;
      startedBeforeVictim.push(next.spec.revision);
      // A continuous stream: a fresh preview for every one that finishes.
      send('preview', `p${++sent}`);
      running = { id: next.id } as JobHandle;
    }
    await flush();
    const overtakes = startedBeforeVictim.filter((label) => submitted.get(label)! > submitted.get('victim')!).length;
    return { h, victim, overtakes, bound: h.scheduler.maxOvertakes(target) };
  };

  it.each([
    ['commit', 3],
    ['export', 6],
    ['background', 9],
  ] as const)(
    'a continuous preview stream cannot starve a %s beyond rank x agingTicks (%i) overtakes',
    async (priority, bound) => {
      const { victim, overtakes, bound: reported } = await starve(priority);
      expect(reported).toBe(bound);
      expect(victim.state).not.toBe('queued');
      expect(overtakes).toBeLessThanOrEqual(bound);
      // Aging is what lets it through: the jobs ahead of it really were previews it had to outwait.
      expect(overtakes).toBe(bound);
    }
  );

  it('maxOvertakes is the rank times the aging ticks', () => {
    const h = harness({ agingTicks: 5 });
    expect(h.scheduler.maxOvertakes('preview')).toBe(0);
    expect(h.scheduler.maxOvertakes('commit')).toBe(5);
    expect(h.scheduler.maxOvertakes('export')).toBe(10);
    expect(h.scheduler.maxOvertakes('background')).toBe(15);
  });
});

describe('cancellation releases pins, claims and the reservation exactly once, at every stage', () => {
  it('queued: removed from the queue with nothing to release', async () => {
    const h = harness({ maxPreparedJobs: 1 });
    submit(h, { wants: [read('a')] });
    const queued = submit(h, { wants: [read('b')], extra: { 'gpu-scratch': 50 } });
    expect(queued.state).toBe('queued');
    expect(h.scheduler.diagnostics().queued.commit).toBe(1);
    expect(queued.cancel()).toBe(true);
    expect(queued.state).toBe('cancelled');
    expect(queued.settled).toBe(true);
    await expect(queued.done).resolves.toMatchObject({ state: 'cancelled', cancelReason: 'caller' });
    expect(h.scheduler.diagnostics().queued.commit).toBe(0);
    expect(queued.cancel()).toBe(false);
    expect(h.table.stateOf('b')).toBe('absent');
    expect(h.budget.snapshot().usedBytes).toBe(TILE);
  });

  it('preparing: pins, claims, the scratch reservation and unstarted loads go at once', async () => {
    const h = harness({ maxPendingLoads: 1 });
    const job = submit(h, { wants: [read('a'), read('b'), write('w', 1)], extra: { 'gpu-scratch': 90 } });
    expect(job.state).toBe('preparing');
    expect(h.loads.map((call) => call.request.key)).toEqual(['a']);
    expect(h.budget.snapshot().usedBytes).toBe(3 * TILE + 90);
    expect(job.cancel()).toBe(true);
    expect(job.state).toBe('cancelled');
    expect(job.settled).toBe(true);
    expect(h.table.diagnostics().pins).toBe(0);
    // b never started loading and nobody wants it: untracked at once. w was only allocated: untracked.
    expect(h.table.stateOf('b')).toBe('absent');
    expect(h.table.stateOf('w')).toBe('absent');
    expect(h.scheduler.diagnostics().queuedLoads).toBe(0);
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(0);
    // a's page-in is already running and cannot be revoked: it lands as an unpinned clean tile.
    expect(h.table.stateOf('a')).toBe('loading');
    await h.finishLoad('a');
    expect(h.table.stateOf('a')).toBe('resident-clean');
    expect(h.table.evictCandidates()).toEqual(['a']);
    expect(h.loads).toHaveLength(1);
    expect(job.cancel()).toBe(false);
    expectQuiescent(h, TILE);
    expect(h.table.diagnostics().counters.loadsAborted).toBe(1);
  });

  it('pinned: waiting for a submission slot, everything goes at once', async () => {
    const h = harness({ maxConcurrentSubmissions: 1 });
    const running = submit(h, { wants: [write('a', 1)] });
    const waiting = submit(h, { wants: [write('b', 1)], extra: { 'gpu-scratch': 60 } });
    expect(waiting.state).toBe('pinned');
    expect(h.table.pinsOf('b')).toEqual([waiting.id]);
    expect(waiting.cancel()).toBe(true);
    expect(waiting.settled).toBe(true);
    expect(h.table.stateOf('b')).toBe('absent');
    expect(h.table.pinsOf('b')).toEqual([]);
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(0);
    expect(waiting.cancel()).toBe(false);
    await h.finishExec(running.id);
    await h.finishRetire(running.id);
    expect(h.executes).toHaveLength(1);
    expectQuiescent(h, TILE);
  });

  it('executing: pins go at once, the scratch, the in-flight marks and the slot are held until the executor settles', async () => {
    const h = harness({ maxConcurrentSubmissions: 1 });
    const running = submit(h, { wants: [read('a'), write('w', 1)], extra: { 'gpu-scratch': 90 } });
    await h.finishLoad('a');
    expect(running.state).toBe('executing');
    const next = submit(h, { wants: [read('z')] });
    expect(running.cancel()).toBe(true);
    expect(running.state).toBe('cancelled');
    expect(running.settled).toBe(false);
    expect(h.executes[0]!.request.signal.aborted).toBe(true);
    // Pins: gone now.
    expect(h.table.pinsOf('a')).toEqual([]);
    expect(h.table.pinsOf('w')).toEqual([]);
    // Still held, because the GPU may still be using them.
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(90);
    expect(h.table.diagnostics().inFlightTiles).toBe(2);
    expect(h.table.evictCandidates()).toEqual([]);
    expect(h.scheduler.diagnostics()).toMatchObject({ draining: 1, executing: 0 });
    // The next job cannot take the submission slot yet.
    expect(h.executes).toHaveLength(1);
    expect(running.cancel()).toBe(false);

    await h.finishExec(running.id);
    expect(running.settled).toBe(true);
    await expect(running.done).resolves.toMatchObject({
      state: 'cancelled',
      cancelReason: 'caller',
      unbackedOutputs: [],
    });
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(0);
    // The output was never published: its slot is untracked and nothing is dirty.
    expect(h.table.stateOf('w')).toBe('absent');
    expect(h.table.dirtyTiles()).toEqual([]);
    // And the slot goes to the next job.
    await h.finishLoad('z');
    expect(next.state).toBe('executing');
    await h.finishExec(next.id);
    expectQuiescent(h, 2 * TILE);
  });

  it('executing: an executor that rejects after the cancel releases the same way, once', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('w', 1)], extra: { 'gpu-scratch': 40 } });
    expect(job.cancel()).toBe(true);
    await h.failExec(job.id);
    expect(job.state).toBe('cancelled');
    expect(job.failure).toBeNull();
    expect(job.settled).toBe(true);
    expectQuiescent(h, 0);
  });

  it('retiring: pins go at once, the dirty output is NOT discarded, the retire step is not aborted', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('w', 2)], extra: { 'gpu-scratch': 40 } });
    await h.finishExec(job.id);
    expect(job.state).toBe('retiring');
    expect(job.cancel()).toBe(true);
    expect(job.state).toBe('cancelled');
    expect(job.settled).toBe(false);
    expect(h.retires[0]!.request.signal.aborted).toBe(false);
    expect(h.table.pinsOf('w')).toEqual([]);
    // The sole copy stays resident and non-evictable.
    expect(h.table.describe('w')).toMatchObject({ state: 'resident-dirty', revision: 2 });
    expect(h.table.evictCandidates()).toEqual([]);
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(40);
    expect(job.cancel()).toBe(false);
    // The transfer finishes anyway and may still acknowledge it.
    expect(h.retires[0]!.request.acknowledge('w', 2)).toBe('acknowledged');
    await h.finishRetire(job.id);
    expect(job.settled).toBe(true);
    await expect(job.done).resolves.toMatchObject({ state: 'cancelled' });
    expect(h.table.stateOf('w')).toBe('resident-clean');
    expectQuiescent(h, TILE);
  });

  it('retiring: cancelled, with the transfer never acknowledging, the output stays dirty and reported', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('w', 2)] });
    await h.finishExec(job.id);
    job.cancel();
    await h.finishRetire(job.id);
    expect(h.table.dirtyTiles().map((tile) => tile.key)).toEqual(['w']);
    expect(h.scheduler.diagnostics().residency.dirtyUnacknowledged).toEqual({ tiles: 1, bytes: TILE });
    expectQuiescent(h, TILE);
  });

  it('a cancelled job never monopolises the queue: the next job runs as soon as its slot frees', async () => {
    const h = harness({ maxConcurrentSubmissions: 1, maxPreparedJobs: 1 });
    const first = submit(h, { wants: [], extra: { 'gpu-scratch': 10 } });
    const second = submit(h, { wants: [], extra: { 'gpu-scratch': 10 } });
    const third = submit(h, { wants: [], extra: { 'gpu-scratch': 10 } });
    expect([first.state, second.state, third.state]).toEqual(['executing', 'pinned', 'queued']);
    second.cancel();
    expect(third.state).toBe('pinned');
    first.cancel();
    await h.finishExec(first.id);
    expect(third.state).toBe('executing');
  });

  it('every terminal state is reached with the counters at baseline', async () => {
    const h = harness({ maxConcurrentSubmissions: 4, maxPreparedJobs: 4 }, 800);
    const done = submit(h, { wants: [write('a', 1)] });
    const cancelled = submit(h, { wants: [read('b')], extra: { 'gpu-scratch': 20 } });
    const failed = submit(h, { wants: [read('c')] });
    await h.finishExec(done.id);
    h.retires[0]!.request.acknowledge('a', 1);
    await h.finishRetire(done.id);
    cancelled.cancel();
    await h.failLoad('c');
    await h.finishLoad('b'); // the cancelled job's page-in was already running and lands as a clean tile
    expect([done.state, cancelled.state, failed.state]).toEqual(['done', 'cancelled', 'failed']);
    expect(h.scheduler.diagnostics().counters).toMatchObject({ submitted: 3, done: 1, cancelled: 1, failed: 1 });
    expectQuiescent(h, TILE + TILE);
    expect(h.table.stateOf('b')).toBe('resident-clean');
  });
});

describe('superseding', () => {
  it('a newer preview with the same key cancels the older one while it is queued', () => {
    const h = harness({ maxPreparedJobs: 1 });
    submit(h, { wants: [read('hold')] }); // takes the one preparation slot
    const old = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [read('b')] });
    expect(old.state).toBe('queued');
    expect(h.scheduler.diagnostics().queued.preview).toBe(1);
    const newer = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [read('c')] });
    expect(old.state).toBe('cancelled');
    expect(old.settled).toBe(true);
    expect(newer.state).toBe('queued');
    expect(h.scheduler.diagnostics().queued.preview).toBe(1);
    expect(h.scheduler.diagnostics().counters.superseded).toBe(1);
    expect(h.table.stateOf('b')).toBe('absent');
  });

  it('records why a superseded job ended', async () => {
    const h = harness({ maxPreparedJobs: 1 });
    submit(h, { wants: [read('hold')] });
    const old = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [read('b')] });
    submit(h, { priority: 'preview', supersedeKey: 'view', wants: [read('c')] });
    await expect(old.done).resolves.toMatchObject({ state: 'cancelled', cancelReason: 'superseded' });
  });

  it('cancels an older preview that is preparing or pinned, releasing its pins and reservation', async () => {
    const h = harness({ maxConcurrentSubmissions: 1 });
    const blocker = submit(h, { wants: [], extra: { 'gpu-scratch': 10 } });
    const pinned = submit(h, {
      priority: 'preview',
      supersedeKey: 'view',
      wants: [write('p', 1)],
      extra: { 'gpu-scratch': 50 },
    });
    expect(pinned.state).toBe('pinned');
    const replacement = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [write('q', 1)] });
    expect(pinned.state).toBe('cancelled');
    expect(pinned.settled).toBe(true);
    await expect(pinned.done).resolves.toMatchObject({ state: 'cancelled', cancelReason: 'superseded' });
    expect(h.table.stateOf('p')).toBe('absent');
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(10);
    expect(replacement.state).toBe('pinned');
    await h.finishExec(blocker.id);
    expect(replacement.state).toBe('executing');
  });

  it('does not cancel an older preview that is already executing', async () => {
    const h = harness();
    const old = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [], extra: { 'gpu-scratch': 10 } });
    expect(old.state).toBe('executing');
    const newer = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [], extra: { 'gpu-scratch': 10 } });
    expect(old.state).toBe('executing');
    expect(newer.state).toBe('executing');
    await h.finishExec(old.id);
    expect(old.state).toBe('done');
  });

  it('leaves jobs with another key, another document or no key alone', () => {
    const h = harness({ maxConcurrentSubmissions: 1, maxPreparedJobs: 4 });
    submit(h, { wants: [], extra: { 'gpu-scratch': 10 } });
    const a = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [], extra: { 'gpu-scratch': 10 } });
    const otherKey = submit(h, { priority: 'preview', supersedeKey: 'other', wants: [], extra: { 'gpu-scratch': 10 } });
    const otherDoc = submit(h, {
      priority: 'preview',
      documentId: 'd2',
      supersedeKey: 'view',
      wants: [],
      extra: { 'gpu-scratch': 10 },
    });
    const keyless = submit(h, { priority: 'preview', wants: [], extra: { 'gpu-scratch': 10 } });
    submit(h, { priority: 'preview', supersedeKey: 'view', wants: [], extra: { 'gpu-scratch': 10 } });
    expect(a.state).toBe('cancelled');
    expect([otherKey.state, otherDoc.state, keyless.state]).not.toContain('cancelled');
  });

  it('a refused submission supersedes nothing', () => {
    const h = harness({ maxPreparedJobs: 1, queueCaps: { preview: 1 } }, 2 * TILE);
    const first = submit(h, { priority: 'preview', supersedeKey: 'view', wants: [read('a')] });
    const result = h.scheduler.submit(
      spec({ priority: 'preview', supersedeKey: 'view', wants: [read('a'), read('b'), read('c')] })
    );
    expect(result).toMatchObject({ ok: false, refusal: { code: 'too-large' } });
    expect(first.state).toBe('preparing');
  });

  it('a stream of superseding previews never grows the queue or the reservations', async () => {
    const h = harness({ maxPreparedJobs: 1, maxConcurrentSubmissions: 1 });
    for (let n = 0; n < 100; n++) {
      submit(h, {
        priority: 'preview',
        supersedeKey: 'view',
        revision: `v${n}`,
        wants: [],
        extra: { 'gpu-scratch': 25 },
      });
      const d = h.scheduler.diagnostics();
      expect(d.queued.preview + d.preparing + d.pinned).toBeLessThanOrEqual(1);
      expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBeLessThanOrEqual(50);
    }
    expect(h.scheduler.diagnostics().counters.superseded).toBeGreaterThan(90);
    expect(h.budget.audit()).toEqual([]);
  });
});

describe('failures never lose the sole copy of an edit', () => {
  it('a failing page-in fails the job and every other job waiting on that tile, and untracks it', async () => {
    const h = harness();
    const first = submit(h, { wants: [read('x'), write('w', 1)], extra: { 'gpu-scratch': 30 } });
    const second = submit(h, { wants: [read('x')] });
    expect(h.loads).toHaveLength(1);
    await h.failLoad('x', new Error('backing lost it'));
    for (const job of [first, second]) {
      expect(job.state).toBe('failed');
      expect(job.failure).toMatchObject({ code: 'load-failed' });
      expect(job.failure?.message).toContain('backing lost it');
      expect(job.settled).toBe(true);
    }
    expect(h.table.stateOf('x')).toBe('absent');
    expect(h.table.stateOf('w')).toBe('absent');
    await expect(first.done).resolves.toMatchObject({ state: 'failed' });
    expectQuiescent(h, 0);
  });

  it('a loader that throws instead of returning a promise fails the job the same way', async () => {
    const h = harness();
    h.hooks.load = () => {
      throw new Error('loader exploded');
    };
    const job = submit(h, { wants: [read('x')] });
    await flush();
    expect(job.state).toBe('failed');
    expect(job.failure).toMatchObject({ code: 'load-failed' });
    expectQuiescent(h, 0);
  });

  it('a failing executor leaves a resident tile exactly as it was and untracks a tile it only allocated', async () => {
    const h = harness();
    const setup = submit(h, { wants: [write('t', 1)] });
    await h.finishExec(setup.id);
    h.retires[0]!.request.acknowledge('t', 1);
    await h.finishRetire(setup.id);
    const job = submit(h, { wants: [update('t', 1, 2), write('fresh', 1)], extra: { 'gpu-scratch': 30 } });
    expect(job.state).toBe('executing');
    await h.failExec(job.id, new Error('shader lost'));
    expect(job.state).toBe('failed');
    expect(job.failure).toMatchObject({ code: 'execute-failed', message: 'shader lost' });
    expect(h.table.describe('t')).toMatchObject({
      state: 'resident-clean',
      revision: 1,
      ackedRevision: 1,
      writer: null,
    });
    expect(h.table.stateOf('fresh')).toBe('absent');
    expect(h.executes[1]!.request.signal.aborted).toBe(true);
    expectQuiescent(h, TILE);
  });

  it('an executor that throws synchronously fails the job', async () => {
    const h = harness();
    h.hooks.execute = () => {
      throw new Error('bad dispatch');
    };
    const job = submit(h, { wants: [write('w', 1)] });
    await flush();
    expect(job.failure).toMatchObject({ code: 'execute-failed', message: 'bad dispatch' });
    expectQuiescent(h, 0);
  });

  it('a failing retire fails the job but the output stays resident, dirty and non-evictable', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('w', 3)], extra: { 'gpu-scratch': 30 } });
    await h.finishExec(job.id);
    await h.failRetire(job.id, new Error('readback failed'));
    expect(job.state).toBe('failed');
    expect(job.failure).toMatchObject({ code: 'retire-failed', message: 'readback failed' });
    expect(h.table.describe('w')).toMatchObject({ state: 'resident-dirty', revision: 3, pins: [] });
    expect(h.table.evictCandidates()).toEqual([]);
    expect(() => h.table.evict('w')).toThrow(ResidencyError);
    expect(h.table.isRenderable('w')).toBe(true);
    expectQuiescent(h, TILE);
  });

  it('a job that reads a tile at a revision it no longer holds fails as stale, taking nothing', async () => {
    const h = harness();
    const setup = submit(h, { wants: [write('t', 5)] });
    await h.finishExec(setup.id);
    await h.finishRetire(setup.id);
    const before = JSON.stringify([h.table.tiles(), h.budget.snapshot()]);
    const stale = submit(h, { wants: [read('t', 4)] });
    expect(stale.state).toBe('failed');
    expect(stale.failure).toMatchObject({ code: 'stale-revision' });
    await expect(stale.done).resolves.toMatchObject({ state: 'failed' });
    expect(JSON.stringify([h.table.tiles(), h.budget.snapshot()])).toBe(before);
  });

  it('a job whose output claim was voided while it ran fails instead of reporting done, and keeps the outputs it did publish', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('w', 1), write('v', 1)], extra: { 'gpu-scratch': 30 } });
    expect(job.state).toBe('executing');
    // Something outside the scheduler voids one claim (nothing in the scheduler's own flow does).
    expect(h.table.abortWrite('w', job.id)).toBe(true);
    await h.finishExec(job.id);
    expect(job.state).toBe('failed');
    expect(job.failure).toMatchObject({ code: 'execute-failed' });
    expect(job.failure?.message).toContain('w');
    expect(job.failure?.message).not.toContain('v,');
    expect(h.table.stateOf('w')).toBe('absent');
    // The output that was published stays resident, dirty and non-evictable: it is not lost by the failure.
    expect(h.table.describe('v')).toMatchObject({ state: 'resident-dirty', revision: 1, pins: [] });
    expect(h.table.evictCandidates()).toEqual([]);
    expectQuiescent(h, TILE);
  });

  it('two writers of one tile do not run together: the second waits for the first to finish', async () => {
    const h = harness();
    const first = submit(h, { wants: [write('t', 1)] });
    const second = submit(h, { wants: [write('t', 2)] });
    expect(second.state).toBe('queued');
    expect(h.scheduler.diagnostics().blocked).toMatchObject({ jobId: second.id, code: 'tile-busy' });
    await h.finishExec(first.id);
    h.retires[0]!.request.acknowledge('t', 1);
    await h.finishRetire(first.id);
    expect(second.state).toBe('executing');
    await h.finishExec(second.id);
    await h.finishRetire(second.id);
    expect(h.table.describe('t')).toMatchObject({ revision: 2, state: 'resident-dirty', ackedRevision: 1 });
  });
});

describe('shared page-ins', () => {
  it('two jobs wanting the same absent tile start one load and both proceed when it lands', async () => {
    const h = harness();
    const a = submit(h, { wants: [read('x')] });
    const b = submit(h, { wants: [read('x')] });
    expect(h.loads).toHaveLength(1);
    expect(h.table.pinsOf('x')).toEqual([a.id, b.id]);
    await h.finishLoad('x');
    expect([a.state, b.state]).toEqual(['executing', 'executing']);
  });

  it('cancelling one waiter lets the load finish for the other', async () => {
    const h = harness();
    const a = submit(h, { wants: [read('x')] });
    const b = submit(h, { wants: [read('x')] });
    a.cancel();
    expect(h.table.pinsOf('x')).toEqual([b.id]);
    await h.finishLoad('x');
    expect(b.state).toBe('executing');
    await h.finishExec(b.id);
    expectQuiescent(h, TILE);
  });

  it('cancelling every waiter of a load that has not started removes it and untracks the tile', () => {
    const h = harness({ maxPendingLoads: 1, maxPreparedJobs: 3 });
    submit(h, { wants: [read('busy')] });
    const a = submit(h, { wants: [read('x')] });
    const b = submit(h, { wants: [read('x')] });
    expect(h.loads.map((call) => call.request.key)).toEqual(['busy']);
    expect(h.scheduler.diagnostics().queuedLoads).toBe(1);
    a.cancel();
    expect(h.table.stateOf('x')).toBe('loading');
    b.cancel();
    expect(h.table.stateOf('x')).toBe('absent');
    expect(h.scheduler.diagnostics().queuedLoads).toBe(0);
    expect(h.budget.snapshot().usedBytes).toBe(TILE);
  });

  it('starts queued page-ins in priority order, not arrival order', async () => {
    const h = harness({ maxPendingLoads: 1, maxPreparedJobs: 4, maxConcurrentSubmissions: 4 });
    submit(h, { priority: 'background', wants: [read('first')], revision: 'bg0' });
    submit(h, { priority: 'background', wants: [read('bg')], revision: 'bg' });
    submit(h, { priority: 'commit', wants: [read('commit')], revision: 'c' });
    submit(h, { priority: 'preview', wants: [read('preview')], revision: 'p' });
    expect(h.loads.map((call) => call.request.key)).toEqual(['first']);
    await h.finishLoad('first');
    await h.finishLoad('preview');
    await h.finishLoad('commit');
    expect(h.loads.map((call) => call.request.key)).toEqual(['first', 'preview', 'commit', 'bg']);
  });
});

describe('reconciliation', () => {
  /** A on the GPU writing, B paging in, C waiting; one backed tile and one unbacked edit resident. */
  const busy = async () => {
    const h = harness({ maxConcurrentSubmissions: 1, maxPreparedJobs: 1 }, 800);
    const backing = new MemoryBacking();
    const seed = submit(h, { wants: [write('backed', 1), write('fresh', 4)] });
    await h.finishExec(seed.id);
    const payload = randomPixels('rgba8-unorm', 16, 5);
    expect(transferAndAcknowledge(h.table, 'backed', 1, contentIdOf(meta(), payload), payload, backing).ok).toBe(true);
    await h.finishRetire(seed.id);
    h.table.markDirty('backed', 2); // an edit after the backed copy: revision 1 is recoverable, 2 is not
    const a = submit(h, {
      wants: [write('out', 1)],
      extra: { 'gpu-scratch': 60, 'codec-scratch': 20, 'cpu-recovery-copy': 30 },
    });
    const b = submit(h, { wants: [read('paging')], extra: { 'gpu-scratch': 40 } });
    const c = submit(h, { wants: [read('later')] });
    expect([a.state, b.state, c.state]).toEqual(['executing', 'preparing', 'queued']);
    return { h, a, b, c };
  };

  it('device loss fails the GPU jobs, drops GPU bytes, and reports lost dirty tiles with what stays recoverable', async () => {
    const { h, a, b, c } = await busy();
    const pool = h.budget.reserve({
      bytes: { 'gpu-scratch': 25 },
      owner: 'pool:scratch',
      revision: 'pool',
      pooled: true,
    });
    if (!pool.ok) throw new Error('refused');
    const report = h.scheduler.deviceLost();
    expect(report.cause).toBe('device-loss');
    expect(report.failedJobs).toEqual([a.id, b.id]);
    expect(a.failure).toMatchObject({ code: 'device-lost' });
    expect(b.failure).toMatchObject({ code: 'device-lost' });
    expect(report.tiles.lost.map((tile) => [tile.key, tile.revision, tile.recoverableRevision])).toEqual([
      ['backed', 2, 1],
      ['fresh', 4, null],
    ]);
    expect(report.tiles.applies).toBe(true);
    expect(report.budget.droppedPools.map((entry) => entry.owner)).toEqual(['pool:scratch']);
    // No GPU class holds a byte of anything lost: the only tile is the one the queued job asked for
    // after the loss, and the pool is empty until its owner rebuilds it.
    const snapshot = h.budget.snapshot();
    expect(snapshot.byClass['gpu-atlas'].usedBytes).toBe(TILE);
    expect(snapshot.byClass['gpu-scratch'].usedBytes).toBe(0);
    expect(snapshot.byClass['gpu-staging'].usedBytes).toBe(0);
    expect(pool.reservation.held()).toEqual({});
    expect(h.table.tiles().map((tile) => [tile.key, tile.state])).toEqual([['later', 'loading']]);
    // Jobs that were still queued survive the loss and run in the new epoch.
    expect(c.state).toBe('preparing');
    expect(h.table.epoch).toBe(1);
    expect(h.scheduler.audit().problems).toEqual([]);
    expect(pool.reservation.release()).toBe(true);
  });

  it('callbacks from work started before the loss are ignored: no double release, no resurrected tile', async () => {
    const { h, a, b } = await busy();
    const staleLoad = h.load('paging');
    const staleExec = h.exec(a.id);
    h.scheduler.deviceLost();
    await h.finishExec(a.id);
    await settleStale(staleLoad);
    expect(staleExec.settled).toBe(true);
    expect(h.table.stateOf('out')).toBe('absent');
    expect(h.table.stateOf('paging')).toBe('absent');
    expect(a.state).toBe('failed');
    expect(b.state).toBe('failed');
    expect(h.budget.snapshot().counters.redundantReleases).toBe(0);
    // Only the page-in the queued job started AFTER the loss is pending: the stale one did not
    // decrement the counter a second time.
    expect(h.scheduler.diagnostics().pendingLoads).toBe(1);
    expect(h.loads.filter((call) => !call.settled).map((call) => call.request.key)).toEqual(['later']);
    expect(h.scheduler.audit().problems).toEqual([]);
  });

  it('a scheduler whose table lives in a surviving domain keeps its jobs, loads and tiles through the loss', async () => {
    const h = harness({ maxPendingLoads: 1, maxPreparedJobs: 2 }, 500, 'cpu-tile-store');
    const first = submit(h, { wants: [read('a'), read('b')], extra: { 'gpu-scratch': 30 } });
    expect(h.loads.map((call) => call.request.key)).toEqual(['a']);
    const report = h.scheduler.deviceLost();
    expect(report.failedJobs).toEqual([]);
    expect(report.tiles).toMatchObject({ applies: false, droppedTiles: 0 });
    expect(report.budget.droppedBytes).toEqual({ 'gpu-scratch': 30 });
    expect(h.table.epoch).toBe(0);
    expect(first.state).toBe('preparing');
    expect(h.scheduler.diagnostics()).toMatchObject({ pendingLoads: 1, queuedLoads: 1 });
    await h.finishLoad('a');
    await h.finishLoad('b');
    expect(first.state).toBe('executing');
    expect(h.table.stateOf('a')).toBe('resident-clean');
    // A restart spares it too: the document domain survives both losses.
    expect(h.scheduler.workerRestarted().failedJobs).toEqual([]);
    expect(first.state).toBe('executing');
    await h.finishExec(first.id);
    expect(first.state).toBe('done');
    expectQuiescent(h, 2 * TILE);
  });

  it('a queued job that needs an edit lost with the device fails typed when its page-in cannot be served', async () => {
    const h = harness({ maxPreparedJobs: 1 });
    const writer = submit(h, { wants: [write('t', 4)] });
    await h.finishExec(writer.id);
    await h.finishRetire(writer.id); // t is dirty at revision 4 and no backing owner holds it
    const blocker = submit(h, { wants: [read('x')] }); // takes the one preparation slot
    const reader = submit(h, { wants: [read('t', 4)] });
    expect(reader.state).toBe('queued');
    const report = h.scheduler.deviceLost();
    expect(report.tiles.lost.map((tile) => [tile.key, tile.revision, tile.recoverableRevision])).toEqual([
      ['t', 4, null],
    ]);
    expect(blocker.failure).toMatchObject({ code: 'device-lost' });
    // The queued job survives the loss and is admitted in the new epoch: it has to page the tile in
    // from the backing owner, which is asked for revision 4.
    expect(reader.state).toBe('preparing');
    expect(h.load('t').request).toMatchObject({ key: 't', revision: 4 });
    await h.failLoad('t', new Error('the backing owner holds no revision 4'));
    expect(reader.state).toBe('failed');
    expect(reader.failure).toMatchObject({ code: 'load-failed' });
    expect(reader.failure?.message).toContain('revision 4');
    await settleStale(h.load('x'));
    expectQuiescent(h, 0);
  });

  it('a page-in that had not started when the device was lost is dropped, not started later against a dead tile', async () => {
    const h = harness({ maxPendingLoads: 1, maxPreparedJobs: 2 });
    const job = submit(h, { wants: [read('a'), read('b')] });
    expect(h.loads.map((call) => call.request.key)).toEqual(['a']);
    expect(h.scheduler.diagnostics()).toMatchObject({ pendingLoads: 1, queuedLoads: 1 });
    h.scheduler.deviceLost();
    expect(job.failure).toMatchObject({ code: 'device-lost' });
    expect(h.scheduler.diagnostics()).toMatchObject({ pendingLoads: 0, queuedLoads: 0 });
    await settleStale(h.load('a'));
    expect(h.loads.map((call) => call.request.key)).toEqual(['a']);
    expect(h.table.tiles()).toEqual([]);
    expectQuiescent(h, 0);
  });

  it('after a device loss the queued work runs on fresh tiles and the books are back to baseline', async () => {
    const { h, c } = await busy();
    h.scheduler.deviceLost();
    expect(c.state).toBe('preparing');
    await h.finishLoad('later');
    await h.finishExec(c.id);
    expect(c.state).toBe('done');
    expectQuiescent(h, TILE);
  });

  it('a worker restart also drops the worker-side classes that a device loss spares', async () => {
    const { h, a } = await busy();
    const codec = h.budget.reserve({ bytes: { 'codec-scratch': 30 }, owner: 'codec', revision: 'x@r1' });
    if (!codec.ok) throw new Error('refused');
    const report = h.scheduler.workerRestarted();
    expect(report.cause).toBe('worker-restart');
    expect(a.failure).toMatchObject({ code: 'worker-restarted' });
    expect(report.budget.droppedBytes).toMatchObject({ 'codec-scratch': 30 });
    expect(codec.reservation.held()).toEqual({});
    expect(h.budget.snapshot().byClass['codec-scratch'].usedBytes).toBe(0);
    expect(h.scheduler.audit().problems).toEqual([]);
  });

  it('a device loss spares the worker and document domains: only GPU-domain bytes are zeroed', async () => {
    const { h } = await busy();
    const recovery = h.budget.reserve({ bytes: { 'cpu-recovery-copy': 70 }, owner: 'recovery', revision: 'x@r1' });
    const worker = h.budget.reserve({
      bytes: { 'codec-scratch': 30, 'solver-model': 20, 'transferred-buffer': 10 },
      owner: 'worker-side',
      revision: 'x@r1',
    });
    if (!recovery.ok || !worker.ok) throw new Error('refused');
    const report = h.scheduler.deviceLost();
    expect(h.budget.snapshot().byClass['cpu-recovery-copy'].usedBytes).toBe(70);
    expect(recovery.reservation.held()).toEqual({ 'cpu-recovery-copy': 70 });
    expect(worker.reservation.held()).toEqual({ 'codec-scratch': 30, 'solver-model': 20, 'transferred-buffer': 10 });
    // The failed jobs and the dropped tiles gave their own GPU bytes back before the drop, so there was
    // nothing left to zero: in particular none of the worker or document bytes above.
    expect(report.budget.droppedBytes).toEqual({});
  });

  it('a loss with nothing running reports nothing lost', () => {
    const h = harness();
    const report = h.scheduler.deviceLost();
    expect(report).toMatchObject({ failedJobs: [], tiles: { lost: [], recoverable: [], droppedTiles: 0 } });
    expect(h.scheduler.audit().ok).toBe(true);
  });

  it('a cancelled job still draining when the device is lost is released, once', async () => {
    const h = harness();
    const job = submit(h, { wants: [write('w', 1)], extra: { 'gpu-scratch': 30 } });
    job.cancel();
    expect(job.settled).toBe(false);
    h.scheduler.deviceLost();
    expect(job.settled).toBe(true);
    await h.finishExec(job.id);
    expectQuiescent(h, 0);
  });

  describe('document close', () => {
    it('cancels only the closing document: live jobs of another document at every stage keep running', async () => {
      const h = harness({ maxConcurrentSubmissions: 2, maxPreparedJobs: 2 }, 800);
      const mine = submit(h, { documentId: 'doc1', wants: [write('m', 1)] });
      const running = submit(h, { documentId: 'doc2', wants: [write('t1', 1)] });
      const pinnedOne = submit(h, { documentId: 'doc2', wants: [write('t2', 1)] });
      const pinnedTwo = submit(h, { documentId: 'doc2', wants: [write('t3', 1)] });
      const queued = submit(h, { documentId: 'doc2', wants: [write('t4', 1)] });
      expect([mine.state, running.state, pinnedOne.state, pinnedTwo.state, queued.state]).toEqual([
        'executing',
        'executing',
        'pinned',
        'pinned',
        'queued',
      ]);
      const report = h.scheduler.closeDocument('doc1');
      expect(report.cancelledJobs).toEqual([mine.id]);
      expect(report.draining).toEqual([mine.id]);
      expect([running.state, pinnedOne.state, pinnedTwo.state, queued.state]).toEqual([
        'executing',
        'pinned',
        'pinned',
        'queued',
      ]);
      expect(h.table.pinsOf('t2')).toEqual([pinnedOne.id]);
      expect(h.scheduler.diagnostics().counters.cancelled).toBe(1);
      for (const job of [mine, running]) await h.finishExec(job.id);
      for (const job of [pinnedOne, pinnedTwo, queued]) {
        await h.finishExec(job.id);
        await h.finishRetire(job.id);
      }
      await h.finishRetire(running.id);
      expect([running.state, pinnedOne.state, pinnedTwo.state, queued.state]).toEqual(['done', 'done', 'done', 'done']);
    });

    it('cancels the document jobs, drops its idle tiles, keeps unbacked edits, and leaves other documents and pools alone', async () => {
      const h = harness({ maxConcurrentSubmissions: 2, maxPreparedJobs: 2 }, 800);
      const warm = submit(h, { documentId: 'doc1', wants: [read('warm')] });
      await h.finishLoad('warm');
      await h.finishExec(warm.id);
      const edit = submit(h, { documentId: 'doc1', wants: [write('edit', 3)] });
      await h.finishExec(edit.id);
      await h.finishRetire(edit.id);
      const other = submit(h, { documentId: 'doc2', wants: [read('theirs')] });
      await h.finishLoad('theirs');
      await h.finishExec(other.id);
      const pool = h.budget.reserve({
        bytes: { 'codec-scratch': 40 },
        owner: 'pool:codec',
        revision: 'pool',
        documentId: 'doc1',
        pooled: true,
      });
      if (!pool.ok) throw new Error('refused');
      const running = submit(h, { documentId: 'doc1', wants: [read('warm')], extra: { 'gpu-scratch': 50 } });
      const queuedMore = submit(h, { documentId: 'doc1', wants: [read('x1'), read('x2')], priority: 'export' });
      expect(running.state).toBe('executing');

      const report = h.scheduler.closeDocument('doc1');
      expect([...report.cancelledJobs].sort()).toEqual([running.id, queuedMore.id].sort());
      expect(report.draining).toEqual([running.id]);
      expect(queuedMore.settled).toBe(true);
      expect(running.state).toBe('cancelled');
      expect(running.settled).toBe(false);
      // 'warm' is in flight under the draining job and x1, x2 have page-ins running that cannot be
      // revoked, so they are busy; 'edit' is the sole copy of an edit.
      expect(report.tiles.busy.map((tile) => tile.key)).toEqual(['warm', 'x1', 'x2']);
      expect(report.tiles.retainedDirty.map((tile) => tile.key)).toEqual(['edit']);
      expect(h.table.stateOf('theirs')).toBe('resident-clean');
      expect(h.budget.snapshot().pools.map((entry) => entry.owner)).toEqual(['pool:codec']);

      await h.finishLoad('x1');
      await h.finishLoad('x2');
      await h.finishExec(running.id);
      expect(running.settled).toBe(true);
      expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(0);
      const second = h.scheduler.closeDocument('doc1', { discardDirty: true });
      expect(second.tiles.discarded.map((tile) => [tile.key, tile.revision])).toEqual([['edit', 3]]);
      expect(second.tiles.released).toBe(4);
      expect(second.tiles.busy).toEqual([]);
      expect(h.table.tiles().map((tile) => tile.key)).toEqual(['theirs']);
      expect(h.budget.snapshot().byRevision.map((entry) => entry.revision)).toEqual(['doc2@r1', 'pool']);
      // A holder outside the scheduler releases its own document bytes; the pool is not among them.
      expect(h.budget.releaseDocument('doc1')).toEqual({ released: 0, bytes: {} });
      expect(h.budget.snapshot().pooledBytes).toBe(40);
      expect(h.scheduler.audit().problems).toEqual([]);
    });
  });
});

const settleStale = async (call: { settled: boolean; d: Deferred }) => {
  call.settled = true;
  call.d.resolve();
  await flush();
};

describe('repeated undo and redo through the scheduler', () => {
  it('a hundred stroke, acknowledge, undo cycles return every counter to baseline', async () => {
    const h = harness();
    const backing = new MemoryBacking();
    for (let cycle = 1; cycle <= 100; cycle++) {
      const job = submit(h, { revision: `d@r${cycle}`, wants: [write('t', cycle)], extra: { 'gpu-scratch': 80 } });
      await h.finishExec(job.id);
      const payload = randomPixels('rgba8-unorm', 16, cycle);
      const outcome = transferAndAcknowledge(h.table, 't', cycle, contentIdOf(meta(), payload), payload, backing);
      expect(outcome.ok).toBe(true);
      await h.finishRetire(job.id);
      expect(job.state).toBe('done');
      // Undo: the acknowledged tile leaves the GPU; its revision label goes with it.
      h.table.evict('t');
      expect(h.budget.snapshot().usedBytes).toBe(0);
      expect(h.budget.snapshot().byRevision).toEqual([]);
    }
    expectQuiescent(h, 0);
    const snapshot = h.budget.snapshot();
    expect(snapshot.counters.created).toBe(snapshot.counters.released);
    expect(h.scheduler.diagnostics().counters).toMatchObject({ submitted: 100, done: 100, failed: 0, cancelled: 0 });
  });

  it('redo and undo that rewrite one resident tile between two revisions do not grow anything', async () => {
    const h = harness();
    const first = submit(h, { wants: [write('t', 1)] });
    await h.finishExec(first.id);
    h.retires[0]!.request.acknowledge('t', 1);
    await h.finishRetire(first.id);
    let revision = 1;
    for (let cycle = 0; cycle < 100; cycle++) {
      const next = revision === 1 ? 2 : 1;
      const job = submit(h, {
        revision: `d@r${next}`,
        wants: [update('t', revision, next)],
        extra: { 'gpu-scratch': 40 },
      });
      expect(job.state).toBe('executing');
      await h.finishExec(job.id);
      const retire = h.retires.at(-1)!.request;
      expect(retire.acknowledge('t', next)).toBe('acknowledged');
      await h.finishRetire(job.id);
      revision = next;
      expect(h.budget.snapshot().usedBytes).toBe(TILE);
      expect(h.budget.snapshot().byRevision).toHaveLength(1);
    }
    expectQuiescent(h, TILE);
    expect(h.table.tiles()).toHaveLength(1);
  });
});

describe('diagnostics', () => {
  it('reports queue depth by priority, stage counts, tickets and the head-of-line block', async () => {
    const h = harness({ maxPreparedJobs: 1, maxConcurrentSubmissions: 1, maxReadbacks: 1 }, 2 * TILE);
    const running = submit(h, { wants: [write('a', 1)], extra: { 'gpu-scratch': 20 } });
    const pinned = submit(h, { priority: 'export', wants: [write('b', 1)] });
    const queuedPreview = submit(h, { priority: 'preview', wants: [read('c')] });
    const queuedCommit = submit(h, { wants: [read('d')] });
    const d = h.scheduler.diagnostics();
    expect(d.queued).toEqual({ preview: 1, commit: 1, export: 0, background: 0 });
    expect([d.preparing, d.pinned, d.executing, d.retiring, d.draining]).toEqual([0, 1, 1, 0, 0]);
    expect(d.readbackTickets).toBe(1);
    expect(d.tick).toBe(2);
    expect(d.limits).toEqual(h.scheduler.limits);
    expect(d.residency.residentClass).toBe('gpu-atlas');
    expect(d.blocked).toBeNull();
    expect([running.state, pinned.state, queuedPreview.state, queuedCommit.state]).toEqual([
      'executing',
      'pinned',
      'queued',
      'queued',
    ]);
    expect(h.budget.snapshot().byRevision.map((entry) => entry.revision)).toEqual(['d@job', 'd@r1']);
    expect(h.budget.snapshot().byClass['gpu-scratch'].usedBytes).toBe(20);
  });

  it('exposes the limits it was built with, frozen', () => {
    const h = harness({ agingTicks: 7 });
    expect(h.scheduler.limits.agingTicks).toBe(7);
    expect(Object.isFrozen(h.scheduler.limits)).toBe(true);
    expect(Object.isFrozen(h.scheduler.limits.queueCaps)).toBe(true);
  });
});

/** The ops of the model-based test, each reduced to a small deterministic action on the harness. */
const runModel = async (seed: number, steps: number, withLosses: boolean) => {
  const next = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const h = harness(
    {
      maxConcurrentSubmissions: 2,
      maxPreparedJobs: 2,
      maxPendingLoads: 2,
      maxReadbacks: 1,
      agingTicks: 3,
      queueCaps: { preview: 3, commit: 3, export: 2, background: 2 },
    },
    4 * TILE
  );
  const keys = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5'];
  const known = new Map<string, number>(); // the newest revision the model has seen per key
  const handles: JobHandle[] = [];
  const ownWants = new Map<string, readonly TileWant[]>();
  const ackedByModel = new Set<string>();
  let lossReports = 0;

  const currentRevision = (key: string) => h.table.describe(key)?.revision ?? known.get(key) ?? 0;
  const live = () => handles.filter((job) => !job.settled);
  const holding = () => handles.filter((job) => ['preparing', 'pinned', 'executing', 'retiring'].includes(job.state));

  const checkInvariants = (label: string) => {
    const snapshot = h.budget.snapshot();
    let classTotal = 0;
    for (const [name, usage] of Object.entries(snapshot.byClass)) {
      expect(usage.usedBytes, `${label}: ${name} over its cap`).toBeLessThanOrEqual(usage.capBytes);
      expect(usage.usedBytes, `${label}: ${name} negative`).toBeGreaterThanOrEqual(0);
      classTotal += usage.usedBytes;
    }
    expect(classTotal, `${label}: class bytes do not sum to the total`).toBe(snapshot.usedBytes);
    expect(snapshot.usedBytes, `${label}: over capacity`).toBeLessThanOrEqual(snapshot.capacityBytes);
    expect(
      snapshot.byRevision.reduce((total, entry) => total + entry.totalBytes, 0),
      `${label}: revision bytes do not sum to the total`
    ).toBe(snapshot.usedBytes);
    const audit = h.scheduler.audit();
    expect(audit.problems, `${label}: audit`).toEqual([]);
    expect(audit.unattributed, `${label}: unattributed bytes`).toEqual({});
    // No pinned tile is evicted: every job that holds pins still finds all its tiles, pinned by it.
    for (const job of holding()) {
      for (const want of ownWants.get(job.id)!) {
        const info = h.table.describe(want.key);
        expect(info, `${label}: ${job.id} lost ${want.key}`).not.toBeNull();
        expect(info!.state, `${label}: ${want.key} evicting under ${job.id}`).not.toBe('evicting');
        expect(info!.pins, `${label}: ${want.key} not pinned by ${job.id}`).toContain(job.id);
      }
    }
    // No leaked pins: every pin owner is a job that still holds pins.
    const holders = new Set(holding().map((job) => job.id));
    for (const owner of h.table.diagnostics().pinOwners)
      expect(holders.has(owner.owner), `${label}: leaked pins of ${owner.owner}`).toBe(true);
    if (live().length === 0) {
      const d = h.scheduler.diagnostics();
      expect(d.residency.pins, `${label}: pins with no live job`).toBe(0);
      expect(d.residency.inFlightTiles).toBe(0);
      expect(d.residency.writers).toBe(0);
      expect(d.readbackTickets).toBe(0);
    }
  };

  const doSubmit = () => {
    const count = 1 + Math.floor(next() * 3);
    const chosen = new Set<string>();
    while (chosen.size < count) chosen.add(pick(keys));
    const wants: TileWant[] = [];
    for (const key of chosen) {
      const mode = pick(['read', 'write', 'update'] as const);
      const rev = currentRevision(key);
      if (mode === 'read') wants.push({ key, bytes: TILE, readRevision: rev });
      else if (mode === 'write') wants.push({ key, bytes: TILE, writeRevision: rev + 1 });
      else wants.push({ key, bytes: TILE, readRevision: rev, writeRevision: rev + 1 });
    }
    const priority = pick(['preview', 'commit', 'export', 'background'] as const);
    const scratch = pick([0, 0, 40, 90]);
    const job: JobSpec = {
      documentId: 'd',
      revision: `d@m${Math.floor(next() * 4)}`,
      priority,
      wants,
      extra: scratch > 0 ? { 'gpu-scratch': scratch } : undefined,
      supersedeKey: priority === 'preview' && next() < 0.5 ? pick(['v1', 'v2']) : undefined,
    };
    const result = h.scheduler.submit(job);
    if (result.ok) {
      handles.push(result.handle);
      ownWants.set(result.handle.id, wants);
      for (const want of wants)
        if (want.writeRevision !== undefined)
          known.set(want.key, Math.max(known.get(want.key) ?? 0, want.writeRevision));
    }
  };

  const unsettled = <T>(calls: Call<T>[]) => calls.filter((call) => !call.settled);

  const step = async () => {
    const roll = next();
    if (roll < 0.28) return doSubmit();
    if (roll < 0.4) {
      const call = unsettled(h.loads);
      if (call.length === 0) return;
      const chosen = pick(call);
      return settleCall(chosen, next() < 0.85 ? 'resolve' : new Error('load failed'));
    }
    if (roll < 0.55) {
      const call = unsettled(h.executes);
      if (call.length === 0) return;
      const chosen = pick(call);
      return settleCall(chosen, next() < 0.85 ? 'resolve' : new Error('exec failed'));
    }
    if (roll < 0.7) {
      const call = unsettled(h.retires);
      if (call.length === 0) return;
      const chosen = pick(call);
      const how = next();
      if (how < 0.6)
        for (const output of chosen.request.outputs) {
          if (chosen.request.acknowledge(output.key, output.revision) === 'acknowledged')
            ackedByModel.add(`${output.key}@${output.revision}`);
        }
      else if (how < 0.7)
        for (const output of chosen.request.outputs)
          chosen.request.reportFailure(output.key, output.revision, new Error('quota'));
      return settleCall(chosen, how < 0.9 ? 'resolve' : new Error('retire failed'));
    }
    if (roll < 0.8) {
      const open = live();
      if (open.length === 0) return;
      pick(open).cancel();
      return;
    }
    if (roll < 0.87) {
      const dirty = h.table.dirtyTiles();
      if (dirty.length === 0) return;
      const tile = pick(dirty);
      if (h.table.acknowledgeBacked(tile.key, tile.revision) === 'acknowledged')
        ackedByModel.add(`${tile.key}@${tile.revision}`);
      h.scheduler.notify();
      return;
    }
    if (roll < 0.95) {
      const key = pick(keys);
      const before = h.table.describe(key);
      try {
        h.table.evict(key);
        // It was evicted, so it must have been an unpinned, idle, acknowledged tile.
        expect(before).not.toBeNull();
        expect(before!.state).toBe('resident-clean');
        expect(before!.pins).toEqual([]);
        expect(before!.inFlight).toBe(0);
        expect(before!.ackedRevision).toBe(before!.revision);
      } catch (error) {
        if (!(error instanceof ResidencyError)) throw error;
        // A refusal changes nothing.
        expect(h.table.describe(key)).toEqual(before);
      }
      h.scheduler.notify();
      return;
    }
    if (roll < 0.98 || !withLosses) {
      h.scheduler.notify();
      return;
    }
    const dirtyBefore = h.table.dirtyTiles().map((tile) => `${tile.key}@${tile.revision}`);
    const residentBefore = h.table.tiles().filter((tile) => tile.state.startsWith('resident')).length;
    const report = next() < 0.5 ? h.scheduler.deviceLost() : h.scheduler.workerRestarted();
    lossReports++;
    // Every unbacked edit that was resident is REPORTED lost; none is silently gone or silently clean.
    expect(report.tiles.lost.map((tile) => `${tile.key}@${tile.revision}`).sort()).toEqual([...dirtyBefore].sort());
    // Nothing from before the loss survives: whatever is tracked now was admitted afterwards.
    expect(report.tiles.lost.length + report.tiles.recoverable.length).toBe(residentBefore);
    for (const tile of h.table.tiles()) expect(tile.state).toBe('loading');
    expect(h.budget.snapshot().byClass['gpu-atlas'].usedBytes).toBe(h.table.tiles().length * TILE);
  };

  const settleCall = async <T>(call: Call<T>, how: 'resolve' | Error) => {
    call.settled = true;
    if (how === 'resolve') call.d.resolve();
    else call.d.reject(how);
    await flush();
  };

  for (let index = 0; index < steps; index++) {
    // Tiles that hold an edit no backing owner has seen, before this step.
    const dirtyBefore = new Map(h.table.dirtyTiles().map((tile) => [tile.key, tile.revision] as const));
    const epochBefore = h.table.epoch;
    await step();
    await flush();
    checkInvariants(`seed ${seed} step ${index}`);
    if (h.table.epoch === epochBefore) {
      // No dirty unacknowledged tile was evicted: it is still there, dirty, or newer, or acknowledged by the model.
      for (const [key, revision] of dirtyBefore) {
        const info = h.table.describe(key);
        const acknowledged = ackedByModel.has(`${key}@${revision}`);
        // It may only have left the table (been evicted) after a backing owner acknowledged it.
        if (info === null) {
          expect(acknowledged, `seed ${seed} step ${index}: dirty ${key}@${revision} vanished unacknowledged`).toBe(
            true
          );
          continue;
        }
        const stillDirty = info.state === 'resident-dirty';
        const backedNow = info.ackedRevision !== null && info.ackedRevision >= revision;
        expect(
          stillDirty || backedNow || acknowledged,
          `seed ${seed} step ${index}: ${key}@${revision} went clean without an acknowledgement`
        ).toBe(true);
      }
    }
  }

  // Drain: let everything finish, back every edit, and look at the books.
  for (let round = 0; round < 400 && live().length > 0; round++) {
    for (const call of unsettled(h.loads)) await settleCall(call, 'resolve');
    for (const call of unsettled(h.executes)) await settleCall(call, 'resolve');
    for (const call of unsettled(h.retires)) {
      for (const output of call.request.outputs) call.request.acknowledge(output.key, output.revision);
      await settleCall(call, 'resolve');
    }
    for (const tile of h.table.dirtyTiles()) h.table.acknowledgeBacked(tile.key, tile.revision);
    h.scheduler.notify();
    await flush();
    if (round > 100) for (const job of live()) job.cancel();
  }
  expect(live(), `seed ${seed}: jobs never finished`).toEqual([]);
  for (const call of unsettled(h.loads)) await settleCall(call, 'resolve');
  checkInvariants(`seed ${seed} drained`);
  const d = h.scheduler.diagnostics();
  expect(d.queued).toEqual({ preview: 0, commit: 0, export: 0, background: 0 });
  expect(d.residency.pins).toBe(0);
  expect(d.residency.inFlightTiles).toBe(0);
  expect(h.budget.snapshot().usedBytes).toBe(h.table.tiles().length * TILE);
  expect(h.budget.snapshot().counters.redundantReleases).toBe(0);
  expect(d.residency.counters.pinsTaken).toBe(d.residency.counters.pinsReleased + d.residency.counters.pinsDropped);
  return { handles, lossReports, jobs: d.counters };
};

describe('model-based sequences with invariants checked after every step', () => {
  it.each([1, 7, 42])(
    'seed %i: 2000 random submit, cancel, complete, fail and evict steps keep every invariant',
    async (seed) => {
      const { handles, jobs } = await runModel(seed, 2000, false);
      // The run actually exercised the machinery, not just a trivial path.
      expect(handles.length).toBeGreaterThan(100);
      expect(jobs.done).toBeGreaterThan(10);
      expect(jobs.cancelled).toBeGreaterThan(5);
      expect(jobs.failed).toBeGreaterThan(5);
    }
  );

  it.each([3, 11])(
    'seed %i: with device losses and worker restarts mixed in, every lost edit is reported and the books balance',
    async (seed) => {
      const { lossReports } = await runModel(seed, 2000, true);
      expect(lossReports).toBeGreaterThan(5);
    }
  );
});

// PEWORK-90 (owner decision 13 Dec 2026, option A): a job that can never fit beside the RETAINED pools is refused with a typed
// value instead of waiting at the head of the line forever; jobs that are only temporarily blocked keep their order.
describe('a retained pool makes a too-large job impossible, not merely blocked', () => {
  const holdPool = (h: Harness, bytes: number) => {
    const pool = h.budget.reserve({
      bytes: { 'gpu-atlas': bytes },
      owner: 'pool:warm',
      revision: 'pool',
      documentId: 'd',
      pooled: true,
    });
    if (!pool.ok) throw new Error('pool refused');
    return pool.reservation;
  };
  const tiles = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => read(`${prefix}${i}`));

  it('refuses a 300 B job beside a 300 B pool in a 500 B atlas, and the 100 B job behind it runs', () => {
    const h = harness();
    holdPool(h, 300);
    const big = h.scheduler.submit(spec({ wants: tiles('big', 3) }));
    expect(big.ok).toBe(false);
    if (!big.ok) {
      expect(big.refusal.code).toBe('too-large');
      if (big.refusal.code === 'too-large') {
        expect(big.refusal.budget).toMatchObject({ limit: 'gpu-atlas', requestedBytes: 300, availableBytes: 200 });
      }
    }
    const small = submit(h, { wants: [read('small')] });
    expect(small.state).not.toBe('queued');
    expect(h.scheduler.diagnostics().queued.commit).toBe(0);
    expect(h.scheduler.audit().problems).toEqual([]);
  });

  it('200 B fits beside the pool and 201 B does not', () => {
    const h = harness();
    holdPool(h, 300);
    expect(h.scheduler.submit(spec({ wants: tiles('fits', 2) })).ok).toBe(true);
    const h2 = harness();
    holdPool(h2, 300);
    const over = h2.scheduler.submit(spec({ wants: [{ key: 'odd', bytes: 201, readRevision: 1 }] }));
    expect(over.ok).toBe(false);
  });

  it('a pool that appears AFTER the job queued fails that job as unsatisfiable and the tail progresses', async () => {
    const h = harness();
    const running = submit(h, { wants: tiles('run', 2) });
    for (let i = 0; i < 2; i++) await h.finishLoad(`run${i}`);
    expect(running.state).toBe('executing');
    // 400 B cannot start beside the 200 B running job, but it is admissible once that job drains: temporarily blocked.
    const head = submit(h, { wants: tiles('head', 4) });
    const tail = submit(h, { wants: [read('tail')] });
    expect(head.state).toBe('queued');
    expect(tail.state).toBe('queued');
    holdPool(h, 200);
    h.scheduler.notify();
    await flush();
    expect(head.state).toBe('failed');
    expect(head.failure?.code).toBe('unsatisfiable');
    expect(tail.state).not.toBe('queued');
    await h.finishExec(running.id);
    expect(h.scheduler.audit().problems).toEqual([]);
  });

  it('keeps FIFO for a job that is only temporarily blocked: it waits, the tail does not jump, and it runs after the drain', async () => {
    const h = harness();
    const running = submit(h, { wants: tiles('run', 3) });
    for (let i = 0; i < 3; i++) await h.finishLoad(`run${i}`);
    const head = submit(h, { wants: tiles('head', 3) });
    const tail = submit(h, { wants: [read('tail')] });
    expect(head.state).toBe('queued');
    expect(tail.state).toBe('queued');
    await h.finishExec(running.id);
    expect(head.state).not.toBe('queued');
    expect(head.state).not.toBe('failed');
  });

  it('a pool released later makes the same job admissible again', () => {
    const h = harness();
    const pool = holdPool(h, 300);
    expect(h.scheduler.submit(spec({ wants: tiles('again', 3) })).ok).toBe(false);
    expect(pool.release()).toBe(true);
    expect(h.scheduler.submit(spec({ wants: tiles('again', 3) })).ok).toBe(true);
  });

  it('device loss that drops the pool also makes it admissible', () => {
    const h = harness();
    holdPool(h, 300);
    expect(h.scheduler.submit(spec({ wants: tiles('lost', 3) })).ok).toBe(false);
    h.scheduler.deviceLost();
    expect(h.scheduler.submit(spec({ wants: tiles('lost', 3) })).ok).toBe(true);
  });
});
