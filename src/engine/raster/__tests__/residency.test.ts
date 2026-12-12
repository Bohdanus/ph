import { describe, expect, it } from 'vitest';

import { contentIdOf } from '../content';
import { ContentStore } from '../content-store';
import { type AllocationClass, type BudgetConfig, MemoryBudget } from '../memory-budget';
import {
  ResidencyError,
  type ResidencyErrorCode,
  ResidencyTable,
  type EnsureOutcome,
  type TileWant,
  acknowledgeFromBacking,
  probeOfStore,
  residencyKey,
  transferAndAcknowledge,
} from '../residency';
import { MemoryBacking, meta, randomPixels } from './helpers';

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

const env = (residentClass: AllocationClass = 'gpu-atlas', atlasBytes = 500) => {
  const budget = new MemoryBudget(config({ classCaps: caps({ 'gpu-atlas': atlasBytes }) }));
  const table = new ResidencyTable({ budget, residentClass });
  return { budget, table };
};
type Env = ReturnType<typeof env>;

const read = (key: string, revision = 1, bytes = TILE): TileWant => ({ key, bytes, readRevision: revision });
const write = (key: string, revision: number, bytes = TILE): TileWant => ({ key, bytes, writeRevision: revision });
const update = (key: string, from: number, to: number): TileWant => ({
  key,
  bytes: TILE,
  readRevision: from,
  writeRevision: to,
});

const ensure = (
  { table }: Env,
  owner: string,
  wants: readonly TileWant[],
  extra?: Partial<Record<AllocationClass, number>>,
  documentId = 'd'
): EnsureOutcome => table.ensureResident({ owner, documentId, revision: `${documentId}@job`, wants, extra });

const ok = (outcome: EnsureOutcome) => {
  if (!outcome.ok) throw new Error(`refused: ${outcome.code} ${outcome.detail}`);
  return outcome;
};

/** A tile resident, clean and unpinned, as if paged in and then released. */
const addClean = (e: Env, key: string, revision = 1, documentId = 'd') => {
  const outcome = ok(ensure(e, `loader:${key}`, [read(key, revision)], undefined, documentId));
  expect(e.table.completeLoad(key, outcome.epoch)).toBe(true);
  e.table.unpinOwner(`loader:${key}`);
};

/** A tile resident and dirty at `revision` (never acknowledged), unpinned. */
const addDirty = (e: Env, key: string, revision = 5, documentId = 'd') => {
  const outcome = ok(ensure(e, `writer:${key}`, [write(key, revision)], undefined, documentId));
  expect(e.table.finishWrite(key, `writer:${key}`, outcome.epoch)).toBe(true);
  e.table.unpinOwner(`writer:${key}`);
};

const codeOf = (fn: () => unknown): ResidencyErrorCode | 'no-error' => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ResidencyError) return error.code;
    throw error;
  }
  return 'no-error';
};

const used = (e: Env) => e.budget.snapshot().byClass['gpu-atlas'].usedBytes;

describe('states and renderability', () => {
  it('walks absent, loading, resident-clean and never renders a tile that is only allocated', () => {
    const e = env();
    expect(e.table.stateOf('a')).toBe('absent');
    expect(e.table.isRenderable('a')).toBe(false);
    const outcome = ok(ensure(e, 'job', [read('a')]));
    expect(outcome.started).toEqual(['a']);
    expect(outcome.waiting).toEqual(['a']);
    expect(e.table.stateOf('a')).toBe('loading');
    expect(e.table.isRenderable('a')).toBe(false);
    expect(used(e)).toBe(TILE);
    expect(e.budget.snapshot().byClass['gpu-atlas'].reservedBytes).toBe(TILE);
    expect(e.table.completeLoad('a', outcome.epoch)).toBe(true);
    expect(e.table.stateOf('a')).toBe('resident-clean');
    expect(e.table.isRenderable('a')).toBe(true);
    expect(e.budget.snapshot().byClass['gpu-atlas'].committedBytes).toBe(TILE);
  });

  it('a tile allocated to be written is not renderable until the write is published, and then it is dirty', () => {
    const e = env();
    const outcome = ok(ensure(e, 'job', [write('out', 7)]));
    expect(outcome.started).toEqual([]);
    expect(outcome.waiting).toEqual([]);
    expect(e.table.describe('out')).toMatchObject({
      state: 'loading',
      loadingFor: 'write',
      writer: 'job',
      revision: 7,
    });
    expect(e.table.isRenderable('out')).toBe(false);
    expect(e.table.finishWrite('out', 'job', outcome.epoch)).toBe(true);
    expect(e.table.describe('out')).toMatchObject({
      state: 'resident-dirty',
      ackedRevision: null,
      revision: 7,
      writer: null,
    });
    expect(e.table.isRenderable('out')).toBe(true);
  });

  it('a failed page-in untracks the tile and returns every byte; it is never renderable', () => {
    const e = env();
    const outcome = ok(ensure(e, 'job', [read('a'), read('b')]));
    expect(e.table.failLoad('a', outcome.epoch)).toBe(true);
    expect(e.table.stateOf('a')).toBe('absent');
    expect(e.table.isRenderable('a')).toBe(false);
    expect(used(e)).toBe(TILE);
    expect(e.table.failLoad('a', outcome.epoch)).toBe(false);
    expect(e.table.completeLoad('a', outcome.epoch)).toBe(false);
    expect(e.table.audit()).toEqual([]);
  });

  it('completions quoting another epoch or the wrong purpose are ignored', () => {
    const e = env();
    const outcome = ok(ensure(e, 'job', [read('a'), write('w', 2)]));
    expect(e.table.completeLoad('a', outcome.epoch + 1)).toBe(false);
    expect(e.table.completeLoad('w', outcome.epoch)).toBe(false);
    expect(e.table.finishWrite('a', 'job', outcome.epoch)).toBe(false);
    expect(e.table.finishWrite('w', 'someone-else', outcome.epoch)).toBe(false);
    expect(e.table.finishWrite('w', 'job', outcome.epoch + 1)).toBe(false);
    expect(e.table.stateOf('a')).toBe('loading');
    expect(e.table.stateOf('w')).toBe('loading');
  });

  it('keys are unique per layer and coordinate, including negative coordinates', () => {
    expect(residencyKey('l1', { tx: -1, ty: 2 })).toBe('l1/-1,2');
    expect(residencyKey('l1', { tx: 1, ty: 2 })).not.toBe(residencyKey('l1', { tx: -1, ty: 2 }));
    expect(residencyKey('a/1,2', { tx: 3, ty: 4 })).not.toBe(residencyKey('a', { tx: 1, ty: 2 }));
  });
});

describe('pins are per owner', () => {
  it('pin is a set per owner and unpinOwner drops exactly that owner', () => {
    const e = env();
    addClean(e, 'a');
    addClean(e, 'b');
    expect(e.table.pin('a', 'o1')).toBe(true);
    expect(e.table.pin('a', 'o1')).toBe(false);
    expect(e.table.pin('a', 'o2')).toBe(true);
    expect(e.table.pin('b', 'o1')).toBe(true);
    expect(e.table.pinsOf('a')).toEqual(['o1', 'o2']);
    expect(e.table.unpinOwner('o1')).toBe(2);
    expect(e.table.pinsOf('a')).toEqual(['o2']);
    expect(e.table.pinsOf('b')).toEqual([]);
    expect(e.table.unpinOwner('o1')).toBe(0);
    expect(e.table.diagnostics().pins).toBe(1);
    expect(e.table.audit()).toEqual([]);
  });

  it('unpin releases one pin and reports a redundant one', () => {
    const e = env();
    addClean(e, 'a');
    e.table.pin('a', 'o1');
    expect(e.table.unpin('a', 'o1')).toBe(true);
    expect(e.table.unpin('a', 'o1')).toBe(false);
    expect(e.table.unpin('missing', 'o1')).toBe(false);
    const { counters } = e.table.diagnostics();
    // addClean pinned and unpinned once as its loader; the explicit pin and unpin are the second pair.
    expect(counters).toMatchObject({ pinsTaken: 2, pinsReleased: 2, redundantUnpins: 2 });
  });

  it('refuses to pin an absent or evicting tile and an empty owner', () => {
    const e = env();
    addClean(e, 'a');
    expect(codeOf(() => e.table.pin('missing', 'o'))).toBe('unknown-tile');
    expect(codeOf(() => e.table.pin('a', ''))).toBe('invalid-argument');
    e.table.beginEvict('a');
    expect(codeOf(() => e.table.pin('a', 'o'))).toBe('evicting');
  });

  it('a pinned tile cannot be evicted until every owner has let go', () => {
    const e = env();
    addClean(e, 'a');
    e.table.pin('a', 'o1');
    e.table.pin('a', 'o2');
    expect(e.table.evictCandidates()).toEqual([]);
    expect(codeOf(() => e.table.evict('a'))).toBe('pinned');
    e.table.unpinOwner('o1');
    expect(codeOf(() => e.table.evict('a'))).toBe('pinned');
    e.table.unpinOwner('o2');
    expect(e.table.evictCandidates()).toEqual(['a']);
    e.table.evict('a');
    expect(e.table.stateOf('a')).toBe('absent');
    expect(used(e)).toBe(0);
  });

  it('in-flight work blocks eviction even when nothing is pinned, until it is balanced', () => {
    const e = env();
    addClean(e, 'a');
    e.table.markInFlight('a');
    e.table.markInFlight('a');
    expect(e.table.evictCandidates()).toEqual([]);
    expect(codeOf(() => e.table.evict('a'))).toBe('in-flight');
    expect(e.table.clearInFlight('a')).toBe(true);
    expect(codeOf(() => e.table.evict('a'))).toBe('in-flight');
    expect(e.table.clearInFlight('a')).toBe(true);
    expect(e.table.clearInFlight('a')).toBe(false);
    expect(e.table.clearInFlight('missing')).toBe(false);
    e.table.evict('a');
    expect(codeOf(() => e.table.markInFlight('a'))).toBe('unknown-tile');
  });
});

describe('write claims', () => {
  it('a tile that carries a write claim is not an eviction candidate even with no pin and nothing in flight', () => {
    const e = env();
    addClean(e, 'a');
    const outcome = ok(ensure(e, 'writer', [update('a', 1, 2)]));
    expect(outcome.waiting).toEqual([]);
    // The owner lets go of its pin but still holds the claim.
    expect(e.table.unpinOwner('writer')).toBe(1);
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-clean', pins: [], inFlight: 0, writer: 'writer' });
    expect(e.table.evictCandidates()).toEqual([]);
    expect(codeOf(() => e.table.evict('a'))).toBe('in-flight');
    // Pressure from another request cannot take it either.
    const pressed = env('gpu-atlas', 2 * TILE);
    addClean(pressed, 'a');
    ok(ensure(pressed, 'writer', [update('a', 1, 2)]));
    pressed.table.unpinOwner('writer');
    addClean(pressed, 'b');
    // Only b can give way: the claimed tile a is never the one evicted.
    expect(ok(ensure(pressed, 'other', [read('c')])).evicted).toEqual(['b']);
    expect(ensure(pressed, 'third', [read('d')])).toMatchObject({ ok: false, code: 'blocked', evictableBytes: 0 });
    expect(pressed.table.stateOf('a')).toBe('resident-clean');
    // Dropping the claim makes it an ordinary candidate again.
    expect(e.table.abortWrite('a', 'writer')).toBe(true);
    expect(e.table.evictCandidates()).toEqual(['a']);
  });
});

describe('dirty tiles and acknowledgement', () => {
  it('a dirty unacknowledged tile cannot be evicted and is never a candidate', () => {
    const e = env();
    addDirty(e, 'a', 5);
    expect(e.table.evictCandidates()).toEqual([]);
    expect(codeOf(() => e.table.evict('a'))).toBe('dirty-unacknowledged');
    expect(codeOf(() => e.table.beginEvict('a'))).toBe('dirty-unacknowledged');
    expect(e.table.stateOf('a')).toBe('resident-dirty');
    expect(used(e)).toBe(TILE);
  });

  it('only an acknowledgement for the current revision makes the tile clean and evictable', () => {
    const e = env();
    addDirty(e, 'a', 5);
    expect(e.table.acknowledgeBacked('a', 4)).toBe('stale');
    expect(e.table.acknowledgeBacked('a', 6)).toBe('stale');
    expect(e.table.stateOf('a')).toBe('resident-dirty');
    expect(e.table.acknowledgeBacked('a', 5)).toBe('acknowledged');
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-clean', ackedRevision: 5 });
    expect(e.table.acknowledgeBacked('a', 5)).toBe('already-acknowledged');
    expect(e.table.evictCandidates()).toEqual(['a']);
    expect(e.table.acknowledgeBacked('nope', 1)).toBe('unknown-tile');
  });

  it('an acknowledgement that arrives after a newer edit is ignored and the new edit stays dirty', () => {
    const e = env();
    addDirty(e, 'a', 5);
    e.table.markDirty('a', 6);
    expect(e.table.acknowledgeBacked('a', 5)).toBe('stale');
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-dirty', revision: 6, supersededUnbacked: [5] });
    expect(e.table.diagnostics().counters.supersededUnbacked).toBe(1);
    expect(e.table.acknowledgeBacked('a', 6)).toBe('acknowledged');
  });

  it('a loading or evicting tile cannot be acknowledged', () => {
    const e = env();
    ok(ensure(e, 'job', [read('a')]));
    expect(e.table.acknowledgeBacked('a', 1)).toBe('not-resident');
    addClean(e, 'b');
    e.table.beginEvict('b');
    expect(e.table.acknowledgeBacked('b', 1)).toBe('not-resident');
  });

  it('a clean tile that is edited again becomes dirty at the new revision, keeping its last backed revision', () => {
    const e = env();
    addClean(e, 'a', 3);
    e.table.markDirty('a', 4);
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-dirty', revision: 4, ackedRevision: 3 });
    expect(e.table.evictCandidates()).toEqual([]);
  });

  it('a revision republished after it was acknowledged (an undo) is dirty until a fresh acknowledgement', () => {
    const e = env();
    addClean(e, 'a', 5);
    e.table.markDirty('a', 6);
    e.table.markDirty('a', 5);
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-dirty', revision: 5, ackedRevision: 5 });
    expect(e.table.evictCandidates()).toEqual([]);
    expect(codeOf(() => e.table.evict('a'))).toBe('dirty-unacknowledged');
    expect(e.table.audit()).toEqual([]);
    expect(e.table.acknowledgeBacked('a', 5)).toBe('acknowledged');
    expect(e.table.evictCandidates()).toEqual(['a']);
  });

  it('markDirty refuses a tile that is not resident, an unchanged revision and a bad revision', () => {
    const e = env();
    ok(ensure(e, 'job', [read('a')]));
    expect(codeOf(() => e.table.markDirty('a', 2))).toBe('not-resident');
    expect(codeOf(() => e.table.markDirty('missing', 2))).toBe('unknown-tile');
    addClean(e, 'b', 3);
    expect(codeOf(() => e.table.markDirty('b', 3))).toBe('revision');
    expect(codeOf(() => e.table.markDirty('b', -1))).toBe('invalid-argument');
  });

  it('a failed backing report leaves the tile dirty and non-evictable with a typed failure', () => {
    const e = env();
    addDirty(e, 'a', 5);
    const failure = e.table.reportBackingFailure('a', 5, new Error('disk full'));
    expect(failure).toEqual({ code: 'backing-failed', key: 'a', revision: 5, message: 'disk full' });
    expect(e.table.stateOf('a')).toBe('resident-dirty');
    expect(codeOf(() => e.table.evict('a'))).toBe('dirty-unacknowledged');
    expect(e.table.diagnostics().failures).toEqual([failure]);
    expect(e.table.diagnostics().counters.backingFailures).toBe(1);
    // A stale failure (older revision, or a tile that is not dirty) is ignored.
    expect(e.table.reportBackingFailure('a', 4, 'old')).toBeNull();
    expect(e.table.reportBackingFailure('missing', 1, 'x')).toBeNull();
    // A later success clears it.
    expect(e.table.acknowledgeBacked('a', 5)).toBe('acknowledged');
    expect(e.table.diagnostics().failures).toEqual([]);
    expect(e.table.reportBackingFailure('a', 5, 'late')).toBeNull();
  });

  it('a new write clears a stale failure of the older revision', () => {
    const e = env();
    addDirty(e, 'a', 5);
    e.table.reportBackingFailure('a', 5, 'boom');
    e.table.markDirty('a', 6);
    expect(e.table.describe('a')?.failure).toBeNull();
    expect(e.table.diagnostics().failures).toEqual([]);
  });
});

describe('acknowledgement from the PH-06 CPU store', () => {
  const M = meta();
  const payload = randomPixels('rgba8-unorm', 16, 11);
  const id = contentIdOf(M, payload);

  it('transferAndAcknowledge saves, checks the backing holds it, then acknowledges', () => {
    const e = env();
    const backing = new MemoryBacking();
    addDirty(e, 'a', 5);
    const outcome = transferAndAcknowledge(e.table, 'a', 5, id, payload, backing);
    expect(outcome).toEqual({ ok: true, ack: 'acknowledged' });
    expect(backing.has(id)).toBe(true);
    expect(e.table.stateOf('a')).toBe('resident-clean');
    expect(e.table.evictCandidates()).toEqual(['a']);
  });

  it('a failing save keeps the tile dirty and non-evictable and surfaces the failure', () => {
    const e = env();
    const backing = new MemoryBacking();
    backing.failSaveIds.add(id);
    addDirty(e, 'a', 5);
    const outcome = transferAndAcknowledge(e.table, 'a', 5, id, payload, backing);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toBe('disk full');
      expect(outcome.failure).toMatchObject({ code: 'backing-failed', key: 'a', revision: 5 });
    }
    expect(e.table.stateOf('a')).toBe('resident-dirty');
    expect(e.table.evictCandidates()).toEqual([]);
    expect(codeOf(() => e.table.evict('a'))).toBe('dirty-unacknowledged');
  });

  it('a backing that does not hold the content is not an acknowledgement', () => {
    const e = env();
    addDirty(e, 'a', 5);
    const empty = { has: () => false };
    const outcome = acknowledgeFromBacking(e.table, 'a', 5, id, empty);
    expect(outcome.ok).toBe(false);
    expect(e.table.stateOf('a')).toBe('resident-dirty');
    expect(e.table.diagnostics().failures).toHaveLength(1);
  });

  it('a backing whose probe throws is a failure, not an acknowledgement', () => {
    const e = env();
    addDirty(e, 'a', 5);
    const outcome = acknowledgeFromBacking(e.table, 'a', 5, id, {
      has: () => {
        throw new Error('probe down');
      },
    });
    expect(outcome.ok).toBe(false);
    expect(e.table.stateOf('a')).toBe('resident-dirty');
  });

  it('an acknowledgement for a stale revision through the adapter changes nothing', () => {
    const e = env();
    const backing = new MemoryBacking();
    addDirty(e, 'a', 5);
    e.table.markDirty('a', 6);
    const outcome = transferAndAcknowledge(e.table, 'a', 5, id, payload, backing);
    expect(outcome).toEqual({ ok: true, ack: 'stale' });
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-dirty', revision: 6 });
  });

  it('the independent CPU ContentStore acknowledges while it holds a reference', () => {
    const e = env();
    const store = new ContentStore({ budgetBytes: 4096 });
    addDirty(e, 'a', 5);
    const stored = store.put(M, payload);
    const probe = probeOfStore(store);
    expect(acknowledgeFromBacking(e.table, 'a', 5, stored, probe)).toEqual({ ok: true, ack: 'acknowledged' });
    expect(e.table.stateOf('a')).toBe('resident-clean');
    store.release(stored);
    expect(probe.has(stored)).toBe(false);
    // With no reference left the store would not acknowledge a second dirty edit of the same bytes.
    e.table.markDirty('a', 6);
    expect(acknowledgeFromBacking(e.table, 'a', 6, stored, probe).ok).toBe(false);
    expect(e.table.stateOf('a')).toBe('resident-dirty');
  });

  it('queuing work is never an acknowledgement: finishing a write and unpinning leave the tile dirty', () => {
    const e = env();
    const outcome = ok(ensure(e, 'job', [write('a', 3)]));
    e.table.finishWrite('a', 'job', outcome.epoch);
    e.table.markInFlight('a');
    e.table.clearInFlight('a');
    e.table.unpinOwner('job');
    expect(e.table.stateOf('a')).toBe('resident-dirty');
    expect(e.table.evictCandidates()).toEqual([]);
  });
});

describe('eviction order and two-phase eviction', () => {
  it('orders candidates least recently used first by the logical clock', () => {
    const e = env();
    for (const key of ['a', 'b', 'c']) addClean(e, key);
    expect(e.table.evictCandidates()).toEqual(['a', 'b', 'c']);
    e.table.touch('a');
    expect(e.table.evictCandidates()).toEqual(['b', 'c', 'a']);
    e.table.pin('b', 'o');
    e.table.unpin('b', 'o');
    expect(e.table.evictCandidates()).toEqual(['c', 'a', 'b']);
    expect(e.table.touch('missing')).toBe(false);
  });

  it('is deterministic: the same operations give the same order every time', () => {
    const order = () => {
      const e = env();
      for (const key of ['d', 'a', 'c', 'b']) addClean(e, key);
      e.table.touch('c');
      return e.table.evictCandidates();
    };
    expect(order()).toEqual(['d', 'a', 'b', 'c']);
    expect(order()).toEqual(order());
  });

  it('beginEvict stops the tile being renderable and pinnable but keeps its bytes counted until completeEvict', () => {
    const e = env();
    addClean(e, 'a');
    e.table.beginEvict('a');
    expect(e.table.stateOf('a')).toBe('evicting');
    expect(e.table.isRenderable('a')).toBe(false);
    expect(e.table.evictCandidates()).toEqual([]);
    expect(used(e)).toBe(TILE);
    expect(codeOf(() => e.table.beginEvict('a'))).toBe('evicting');
    expect(codeOf(() => e.table.evict('a'))).toBe('evicting');
    e.table.completeEvict('a');
    expect(e.table.stateOf('a')).toBe('absent');
    expect(used(e)).toBe(0);
    expect(codeOf(() => e.table.completeEvict('a'))).toBe('unknown-tile');
    addClean(e, 'b');
    expect(codeOf(() => e.table.completeEvict('b'))).toBe('state');
  });

  it('refuses to evict a loading or unknown tile and changes nothing', () => {
    const e = env();
    ok(ensure(e, 'job', [read('a')]));
    expect(codeOf(() => e.table.evict('a'))).toBe('loading');
    expect(codeOf(() => e.table.evict('zzz'))).toBe('unknown-tile');
    expect(e.table.stateOf('a')).toBe('loading');
    expect(used(e)).toBe(TILE);
  });

  it('a refused eviction leaves the tile, the budget and the counters exactly as they were', () => {
    const e = env();
    addClean(e, 'a');
    e.table.pin('a', 'o');
    addDirty(e, 'b');
    const before = JSON.stringify([e.table.tiles(), e.budget.snapshot(), e.table.diagnostics().counters]);
    expect(codeOf(() => e.table.evict('a'))).toBe('pinned');
    expect(codeOf(() => e.table.evict('b'))).toBe('dirty-unacknowledged');
    expect(JSON.stringify([e.table.tiles(), e.budget.snapshot(), e.table.diagnostics().counters])).toBe(before);
  });
});

describe('ensureResident: plan first, then apply', () => {
  /** Five tiles in a five-tile atlas: a, b clean and idle; c pinned; d dirty; e clean but in flight. */
  const fullAtlas = () => {
    const e = env();
    for (const key of ['a', 'b', 'c', 'd', 'e']) addClean(e, key);
    e.table.pin('c', 'holder');
    e.table.markDirty('d', 2);
    e.table.markInFlight('e');
    expect(used(e)).toBe(5 * TILE);
    return e;
  };
  const picture = (e: Env) =>
    JSON.stringify([e.table.tiles(), e.budget.snapshot(), e.table.diagnostics().counters, e.table.diagnostics().pins]);

  it('refuses without evicting anything when every eviction together is still not enough', () => {
    const e = fullAtlas();
    const before = picture(e);
    const outcome = ensure(e, 'job', [read('x'), read('y'), read('z')]);
    expect(outcome).toMatchObject({ ok: false, code: 'blocked', evictableBytes: 2 * TILE });
    if (!outcome.ok) expect(outcome.budget).toMatchObject({ limit: 'gpu-atlas', requestedBytes: 3 * TILE });
    expect(picture(e)).toBe(before);
    expect(e.table.stateOf('a')).toBe('resident-clean');
    expect(e.table.stateOf('b')).toBe('resident-clean');
    expect(e.table.diagnostics().counters.evictions).toBe(0);
    expect(e.table.audit()).toEqual([]);
  });

  it('evicts exactly the least recently used prefix that is enough, never pinned, dirty or in-flight tiles', () => {
    const e = fullAtlas();
    e.table.touch('a');
    const outcome = ok(ensure(e, 'job', [read('x')]));
    expect(outcome.evicted).toEqual(['b']);
    expect(e.table.stateOf('b')).toBe('absent');
    expect(e.table.stateOf('a')).toBe('resident-clean');
    expect(e.table.stateOf('x')).toBe('loading');
    const second = ok(ensure(e, 'job2', [read('y')]));
    expect(second.evicted).toEqual(['a']);
    for (const key of ['c', 'd', 'e']) expect(e.table.stateOf(key)).not.toBe('absent');
    expect(used(e)).toBe(5 * TILE);
    expect(e.table.diagnostics().counters.evictions).toBe(2);
  });

  it('never evicts a tile the request itself wants, even though it is evictable', () => {
    const e = env();
    for (const key of ['a', 'b', 'c', 'd', 'e']) addClean(e, key);
    const outcome = ok(ensure(e, 'job', [read('a'), read('x')]));
    expect(outcome.evicted).toEqual(['b']);
    expect(e.table.pinsOf('a')).toEqual(['job']);
    expect(outcome.started).toEqual(['x']);
    expect(outcome.waiting).toEqual(['x']);
  });

  it('needs no eviction and evicts nothing when the request fits', () => {
    const e = env();
    addClean(e, 'a');
    const outcome = ok(ensure(e, 'job', [read('x'), read('y')]));
    expect(outcome.evicted).toEqual([]);
    expect(e.table.stateOf('a')).toBe('resident-clean');
  });

  it('takes tiles and scratch in one transaction and returns the scratch reservation', () => {
    const e = env();
    const outcome = ok(ensure(e, 'job', [read('x'), write('w', 1)], { 'gpu-scratch': 120, 'codec-scratch': 30 }));
    expect(outcome.extra?.held()).toEqual({ 'gpu-scratch': 120, 'codec-scratch': 30 });
    expect(outcome.extra?.owner).toBe('job');
    expect(e.budget.snapshot()).toMatchObject({ usedBytes: 2 * TILE + 150 });
  });

  it('refuses the whole transaction, evicting nothing, when only the scratch part cannot fit', () => {
    const e = env();
    for (const key of ['a', 'b', 'c', 'd', 'e']) addClean(e, key);
    expect(e.budget.reserve({ bytes: { 'gpu-scratch': 200 }, owner: 'other', revision: 'x@r1' }).ok).toBe(true);
    const before = picture(e);
    // Evicting every tile would free atlas bytes, which cannot help a scratch class that is full.
    const outcome = ensure(e, 'job', [read('x')], { 'gpu-scratch': 150 });
    expect(outcome).toMatchObject({ ok: false, code: 'blocked' });
    if (!outcome.ok) expect(outcome.budget?.limit).toBe('gpu-scratch');
    expect(picture(e)).toBe(before);
  });

  it('refuses a request larger than the caps as unsatisfiable, however empty the budget is', () => {
    const e = env();
    const tooMany = ensure(e, 'job', [read('a'), read('b'), read('c'), read('d'), read('e'), read('f')]);
    expect(tooMany).toMatchObject({ ok: false, code: 'unsatisfiable' });
    const tooMuchScratch = ensure(e, 'job', [read('a')], { 'gpu-scratch': 301 });
    expect(tooMuchScratch).toMatchObject({ ok: false, code: 'unsatisfiable' });
    expect(e.table.tiles()).toEqual([]);
    expect(e.budget.snapshot().usedBytes).toBe(0);
  });

  it('counts tiles it already tracks toward the footprint it needs together', () => {
    const e = env();
    for (const key of ['a', 'b', 'c', 'd']) addClean(e, key);
    // 4 tracked + 2 new would be 6 tiles pinned at once in a 5-tile atlas.
    const outcome = ensure(e, 'job', [read('a'), read('b'), read('c'), read('d'), read('x'), read('y')]);
    expect(outcome).toMatchObject({ ok: false, code: 'unsatisfiable' });
    expect(e.table.diagnostics().pins).toBe(0);
  });

  it('pins every tile of the request for the owner, new and already resident', () => {
    const e = env();
    addClean(e, 'a');
    ok(ensure(e, 'job', [read('a'), read('x'), write('w', 1)]));
    expect(e.table.pinsOf('a')).toEqual(['job']);
    expect(e.table.pinsOf('x')).toEqual(['job']);
    expect(e.table.pinsOf('w')).toEqual(['job']);
    expect(e.table.diagnostics().pinOwners).toEqual([{ owner: 'job', pins: 3 }]);
  });

  it('lets a second request join a load already in flight instead of starting it twice', () => {
    const e = env();
    const first = ok(ensure(e, 'job1', [read('x')]));
    const second = ok(ensure(e, 'job2', [read('x')]));
    expect(first.started).toEqual(['x']);
    expect(second.started).toEqual([]);
    expect(second.waiting).toEqual(['x']);
    expect(e.table.pinsOf('x')).toEqual(['job1', 'job2']);
    expect(used(e)).toBe(TILE);
  });

  it('refuses transiently when a tile is being evicted or already has a writer', () => {
    const e = env();
    addClean(e, 'a');
    e.table.beginEvict('a');
    expect(ensure(e, 'job', [read('a')])).toMatchObject({ ok: false, code: 'tile-busy', key: 'a' });
    addClean(e, 'b');
    ok(ensure(e, 'writer1', [write('b', 2)]));
    expect(ensure(e, 'writer2', [write('b', 3)])).toMatchObject({ ok: false, code: 'tile-busy', key: 'b' });
    expect(e.table.pinsOf('b')).toEqual(['writer1']);
    // A tile being produced by another job cannot be read yet either.
    ok(ensure(e, 'writer3', [write('c', 1)]));
    expect(ensure(e, 'reader', [read('c', 1)])).toMatchObject({ ok: false, code: 'tile-busy', key: 'c' });
  });

  it('refuses a stale read revision, and a write that would produce the revision already held', () => {
    const e = env();
    addClean(e, 'a', 4);
    expect(ensure(e, 'job', [read('a', 3)])).toMatchObject({ ok: false, code: 'stale-revision', key: 'a' });
    expect(ensure(e, 'job', [write('a', 4)])).toMatchObject({ ok: false, code: 'stale-revision', key: 'a' });
    expect(ok(ensure(e, 'job', [update('a', 4, 5)])).waiting).toEqual([]);
    expect(e.table.describe('a')?.writer).toBe('job');
  });

  it('a request that is refused changes nothing, whichever want caused it', () => {
    const e = env();
    addClean(e, 'a', 4);
    const before = picture(e);
    expect(ensure(e, 'job', [read('x'), read('a', 3)]).ok).toBe(false);
    expect(picture(e)).toBe(before);
  });

  it('throws on malformed requests before changing anything', () => {
    const e = env();
    expect(codeOf(() => ensure(e, '', [read('a')]))).toBe('invalid-argument');
    expect(codeOf(() => ensure(e, 'job', [read('a'), read('a')]))).toBe('invalid-argument');
    expect(codeOf(() => ensure(e, 'job', [{ key: 'a', bytes: TILE }]))).toBe('invalid-argument');
    expect(codeOf(() => ensure(e, 'job', [{ key: 'a', bytes: 0, readRevision: 1 }]))).toBe('invalid-argument');
    expect(codeOf(() => ensure(e, 'job', [{ key: '', bytes: 1, readRevision: 1 }]))).toBe('invalid-argument');
    expect(codeOf(() => ensure(e, 'job', [{ key: 'a', bytes: 1, readRevision: -1 }]))).toBe('invalid-argument');
    addClean(e, 'b');
    expect(codeOf(() => ensure(e, 'job', [read('b', 1, TILE + 1)]))).toBe('invalid-argument');
    expect(e.table.diagnostics().pins).toBe(0);
  });

  it('an empty request succeeds and does nothing', () => {
    const e = env();
    const outcome = ok(ensure(e, 'job', []));
    expect(outcome).toMatchObject({ started: [], waiting: [], evicted: [], extra: null });
  });
});

describe('writes', () => {
  it('abortWrite untracks a tile that was only allocated and leaves a resident tile alone', () => {
    const e = env();
    addClean(e, 'a', 4);
    ok(ensure(e, 'job', [write('a', 5), write('n', 1)]));
    expect(e.table.abortWrite('n', 'job')).toBe(true);
    expect(e.table.stateOf('n')).toBe('absent');
    expect(e.table.abortWrite('a', 'job')).toBe(true);
    expect(e.table.describe('a')).toMatchObject({ state: 'resident-clean', revision: 4, writer: null });
    expect(e.table.abortWrite('a', 'job')).toBe(false);
    expect(used(e)).toBe(TILE);
  });

  it('abortWritesOf releases every claim of one owner and no other', () => {
    const e = env();
    ok(ensure(e, 'job1', [write('a', 1), write('b', 1)]));
    ok(ensure(e, 'job2', [write('c', 1)]));
    expect(e.table.abortWritesOf('job1')).toBe(2);
    expect(e.table.stateOf('a')).toBe('absent');
    expect(e.table.stateOf('c')).toBe('loading');
    expect(e.table.abortWritesOf('job1')).toBe(0);
  });

  it('publishing over a dirty tile that was never acknowledged is counted and listed, not hidden', () => {
    const e = env();
    addDirty(e, 'a', 5);
    const outcome = ok(ensure(e, 'job', [write('a', 6)]));
    e.table.finishWrite('a', 'job', outcome.epoch);
    expect(e.table.describe('a')).toMatchObject({ revision: 6, supersededUnbacked: [5], ackedRevision: null });
    expect(e.table.diagnostics().counters.supersededUnbacked).toBe(1);
  });

  it('a tile published in place keeps one reservation: the byte count does not change', () => {
    const e = env();
    addClean(e, 'a', 4);
    const before = used(e);
    const outcome = ok(ensure(e, 'job', [update('a', 4, 5)]));
    e.table.finishWrite('a', 'job', outcome.epoch);
    expect(used(e)).toBe(before);
    expect(e.budget.snapshot().counters.redundantCommits).toBe(0);
    expect(e.budget.snapshot().byRevision).toEqual([
      { revision: 'd@r5', reservations: 1, totalBytes: TILE, byClass: { 'gpu-atlas': TILE } },
    ]);
  });
});

describe('device loss and worker restart', () => {
  const populate = () => {
    const e = env();
    addClean(e, 'clean', 3); // backed, recoverable
    addClean(e, 'edited', 3);
    e.table.markDirty('edited', 4); // newest revision never backed, revision 3 recoverable
    addDirty(e, 'fresh', 9); // never backed at all
    ok(ensure(e, 'job', [read('loading'), write('out', 2)]));
    e.table.pin('clean', 'viewer');
    e.table.markInFlight('clean');
    return e;
  };

  it('drops every tile, returns every byte, and reports dirty tiles as lost, never clean', () => {
    const e = populate();
    const report = e.table.dropResident('device-loss');
    expect(report.applies).toBe(true);
    expect(report.droppedTiles).toBe(5);
    expect(report.droppedBytes).toBe(5 * TILE);
    expect(report.lost.map((tile) => [tile.key, tile.revision, tile.recoverableRevision])).toEqual([
      ['edited', 4, 3],
      ['fresh', 9, null],
    ]);
    expect(report.recoverable.map((tile) => [tile.key, tile.revision])).toEqual([['clean', 3]]);
    expect(report.interrupted.map((tile) => tile.key)).toEqual(['loading', 'out']);
    // viewer on clean, and job on loading and out.
    expect(report.pinsDropped).toBe(3);
    expect(e.table.tiles()).toEqual([]);
    expect(used(e)).toBe(0);
    expect(e.budget.snapshot().usedBytes).toBe(0);
    expect(e.table.diagnostics().pins).toBe(0);
    expect(e.table.audit()).toEqual([]);
    expect(e.budget.audit()).toEqual([]);
  });

  it('advances the epoch so a load or write that finishes after the loss is ignored', () => {
    const e = env();
    const before = ok(ensure(e, 'job', [read('a'), write('w', 1)]));
    e.table.dropResident('device-loss');
    expect(e.table.epoch).toBe(before.epoch + 1);
    expect(e.table.completeLoad('a', before.epoch)).toBe(false);
    expect(e.table.finishWrite('w', 'job', before.epoch)).toBe(false);
    // The same keys can be tracked again in the new epoch; the old epoch still cannot complete them.
    const after = ok(ensure(e, 'job2', [read('a')]));
    expect(e.table.completeLoad('a', before.epoch)).toBe(false);
    expect(e.table.completeLoad('a', after.epoch)).toBe(true);
    expect(e.table.stateOf('a')).toBe('resident-clean');
  });

  it('a worker restart drops a worker-domain table that a device loss spares', () => {
    const budget = new MemoryBudget(config());
    const table = new ResidencyTable({ budget, residentClass: 'solver-model' });
    const outcome = table.ensureResident({ owner: 'j', documentId: 'd', revision: 'd@j', wants: [read('a')] });
    if (!outcome.ok) throw new Error('refused');
    table.completeLoad('a', outcome.epoch);
    const spared = table.dropResident('device-loss');
    expect(spared).toMatchObject({ applies: false, droppedTiles: 0, epoch: 0 });
    expect(table.stateOf('a')).toBe('resident-clean');
    const dropped = table.dropResident('worker-restart');
    expect(dropped).toMatchObject({ applies: true, droppedTiles: 1 });
    expect(table.stateOf('a')).toBe('absent');
  });

  it('a document-domain table survives both causes untouched', () => {
    const e = env('cpu-tile-store');
    const outcome = ok(ensure(e, 'j', [read('a')]));
    e.table.completeLoad('a', outcome.epoch);
    expect(e.table.dropResident('device-loss').applies).toBe(false);
    expect(e.table.dropResident('worker-restart').applies).toBe(false);
    expect(e.table.stateOf('a')).toBe('resident-clean');
    expect(e.table.epoch).toBe(0);
  });

  it('after a loss the pages that were backed can be paged in again: nothing is stuck', () => {
    const e = populate();
    e.table.dropResident('device-loss');
    for (const key of ['clean', 'edited', 'fresh', 'loading', 'out']) {
      const outcome = ok(ensure(e, `again:${key}`, [read(key, 3)]));
      expect(outcome.started).toEqual([key]);
    }
    expect(used(e)).toBe(5 * TILE);
  });
});

describe('document close', () => {
  it('drops idle clean tiles of the document, keeps dirty ones unless discarded, and reports busy ones', () => {
    const e = env('gpu-atlas', 800);
    addClean(e, 'clean', 1, 'doc1');
    addDirty(e, 'dirty', 5, 'doc1');
    addClean(e, 'pinned', 1, 'doc1');
    e.table.pin('pinned', 'job');
    addClean(e, 'busy', 1, 'doc1');
    e.table.markInFlight('busy');
    ok(ensure(e, 'loader', [read('loading')], undefined, 'doc1'));
    addClean(e, 'other', 1, 'doc2');
    const report = e.table.closeDocument('doc1');
    expect(report.released).toBe(1);
    expect(report.releasedBytes).toBe(TILE);
    expect(report.retainedDirty.map((tile) => [tile.key, tile.revision])).toEqual([['dirty', 5]]);
    expect(report.discarded).toEqual([]);
    expect(report.busy.map((tile) => tile.key)).toEqual(['busy', 'loading', 'pinned']);
    expect(e.table.stateOf('clean')).toBe('absent');
    expect(e.table.stateOf('dirty')).toBe('resident-dirty');
    expect(e.table.stateOf('other')).toBe('resident-clean');
  });

  it('discardDirty drops the dirty tile and reports it as discarded: an explicit loss', () => {
    const e = env();
    addDirty(e, 'dirty', 5, 'doc1');
    const report = e.table.closeDocument('doc1', { discardDirty: true });
    expect(report.discarded.map((tile) => [tile.key, tile.revision, tile.recoverableRevision])).toEqual([
      ['dirty', 5, null],
    ]);
    expect(report.released).toBe(1);
    expect(e.table.stateOf('dirty')).toBe('absent');
    expect(used(e)).toBe(0);
  });

  it('closing a document that has no tiles does nothing', () => {
    const e = env();
    expect(e.table.closeDocument('nothing')).toEqual({
      released: 0,
      releasedBytes: 0,
      discarded: [],
      retainedDirty: [],
      busy: [],
    });
  });
});

describe('diagnostics', () => {
  it('reports bytes, pins and tiles by state and by revision', () => {
    const e = env();
    addClean(e, 'a', 2);
    addClean(e, 'b', 2);
    addDirty(e, 'c', 7);
    ok(ensure(e, 'job', [read('x', 1), write('y', 8)]));
    e.table.pin('a', 'viewer');
    e.table.markInFlight('b');
    const d = e.table.diagnostics();
    expect(d.residentClass).toBe('gpu-atlas');
    expect(d.tiles).toBe(5);
    expect(d.byState['resident-clean']).toEqual({ tiles: 2, bytes: 2 * TILE });
    expect(d.byState['resident-dirty']).toEqual({ tiles: 1, bytes: TILE });
    expect(d.byState.loading).toEqual({ tiles: 2, bytes: 2 * TILE });
    expect(d.byState.evicting).toEqual({ tiles: 0, bytes: 0 });
    expect(d.byRevision).toEqual([
      { revision: 'd@r1', tiles: 1, bytes: TILE },
      { revision: 'd@r2', tiles: 2, bytes: 2 * TILE },
      { revision: 'd@r7', tiles: 1, bytes: TILE },
      { revision: 'd@r8', tiles: 1, bytes: TILE },
    ]);
    expect(d.pins).toBe(3);
    expect(d.pinOwners).toEqual([
      { owner: 'job', pins: 2 },
      { owner: 'viewer', pins: 1 },
    ]);
    expect(d.inFlightTiles).toBe(1);
    expect(d.writers).toBe(1);
    expect(d.evictable).toEqual({ tiles: 0, bytes: 0 });
    expect(d.dirtyUnacknowledged).toEqual({ tiles: 1, bytes: TILE });
    expect(e.table.audit()).toEqual([]);
  });

  it('describe, tiles and dirtyTiles are sorted and independent copies', () => {
    const e = env();
    addDirty(e, 'b', 2);
    addClean(e, 'a');
    addDirty(e, 'c', 3);
    expect(e.table.tiles().map((tile) => tile.key)).toEqual(['a', 'b', 'c']);
    expect(e.table.dirtyTiles().map((tile) => tile.key)).toEqual(['b', 'c']);
    expect(e.table.describe('zzz')).toBeNull();
    const info = e.table.describe('a')!;
    expect(info.pins).toEqual([]);
    e.table.pin('a', 'o');
    expect(info.pins).toEqual([]);
  });
});

describe('repeated undo and redo', () => {
  it('a hundred stroke, acknowledge, undo cycles return every counter to baseline', () => {
    const e = env();
    const backing = new MemoryBacking();
    for (let cycle = 1; cycle <= 100; cycle++) {
      const label = `r${cycle}`;
      const outcome = ok(ensure(e, `stroke-${cycle}`, [write('t', cycle)], { 'gpu-scratch': 50 }));
      e.table.finishWrite('t', `stroke-${cycle}`, outcome.epoch);
      outcome.extra?.release();
      const payload = randomPixels('rgba8-unorm', 16, cycle);
      const id = contentIdOf(meta(), payload);
      expect(transferAndAcknowledge(e.table, 't', cycle, id, payload, backing).ok).toBe(true);
      e.table.unpinOwner(`stroke-${cycle}`);
      expect(e.budget.snapshot().byRevision.map((entry) => entry.revision)).toEqual([`d@${label}`]);
      // Undo: the clean, acknowledged tile is evicted, and redo pages it back later.
      e.table.evict('t');
      expect(e.budget.snapshot().usedBytes).toBe(0);
      expect(e.table.audit()).toEqual([]);
    }
    const snapshot = e.budget.snapshot();
    expect(snapshot.usedBytes).toBe(0);
    expect(snapshot.byRevision).toEqual([]);
    expect(snapshot.counters.created).toBe(snapshot.counters.released);
    expect(snapshot.counters.redundantReleases).toBe(0);
    const { counters } = e.table.diagnostics();
    expect(counters.pinsTaken).toBe(counters.pinsReleased);
    expect(counters.pinsDropped).toBe(0);
    expect(e.table.tiles()).toEqual([]);
  });

  it('a tile edited back and forth between two revisions never accumulates labels or bytes', () => {
    const e = env();
    addClean(e, 'a', 1);
    for (let cycle = 0; cycle < 100; cycle++) {
      const next = cycle % 2 === 0 ? 2 : 1;
      e.table.markDirty('a', next);
      expect(e.table.acknowledgeBacked('a', next)).toBe('acknowledged');
      expect(e.budget.snapshot().byRevision).toHaveLength(1);
      expect(used(e)).toBe(TILE);
    }
    expect(e.table.audit()).toEqual([]);
  });
});
