// Seeded model check of withReadSet's error contract, on the real module.
//
// Contract, from the caller's side:
//  - the callback's own failure reaches the caller by identity (sync throw, rejected promise, rejected thenable,
//    thenable whose then throws; any thrown value, including undefined, null, a string, a symbol, a promise);
//  - every pin is released exactly once, even when releases throw, and a throwing release never stops the later ones;
//  - when the callback succeeds, the FIRST release failure rejects the call; otherwise the callback's value comes back;
//  - nothing is left pinned and no promise is left unhandled once the call settles;
//  - a callback whose promise has not settled yet keeps its pins, and releases them when it settles.
// Cleanup faults are injected two ways: wrapping the leases the store hands out (so a release throws after really
// releasing) and a backing whose delete throws after the callback retired the map (the pins are the last holders).
//
// Cases: PH_READSET_SWEEP_SEEDS (default 1500).
import { describe, expect, it } from 'vitest';

import { RasterStoreError } from '../content';
import { ContentStore, type ReadLease } from '../content-store';
import { type ReadSet, prepareReadSet, withReadSet } from '../read-set';
import { createTileMap } from '../tile-map';
import { MemoryBacking, descriptor, importUntiled, randomPixels, rng } from './helpers';

type PrimaryKind = 'error' | 'undefined' | 'null' | 'string' | 'number' | 'object' | 'symbol' | 'promise';
type FaultKind = 'none' | 'error' | 'undefined' | 'string' | 'object';
type CallbackKind =
  | 'return'
  | 'resolve'
  | 'throw'
  | 'reject'
  | 'returnRejected'
  | 'thenableOk'
  | 'thenableBad'
  | 'thenableThrows'
  | 'late'
  | 'natural'
  | 'never';
type CallbackPlan = { kind: CallbackKind; primary: PrimaryKind; lateReject: boolean; retire: boolean };
type Plan = {
  seed: number;
  tiles: number;
  faults: FaultKind[];
  deleteFaults: FaultKind[];
  callback: CallbackPlan;
  nested: null | { inner: CallbackPlan; propagate: boolean };
  independent: boolean;
};

const tick = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
const pick = <T>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

const makePrimary = (kind: PrimaryKind, tag: string): unknown => {
  switch (kind) {
    case 'error':
      return new Error(`primary ${tag}`);
    case 'undefined':
      return undefined;
    case 'null':
      return null;
    case 'string':
      return `primary-${tag}`;
    case 'number':
      return 12345;
    case 'object':
      return { tag };
    case 'symbol':
      return Symbol(tag);
    case 'promise':
      return Promise.resolve(tag);
  }
};
const makeFault = (kind: FaultKind, tag: string): { throws: boolean; value?: unknown } => {
  switch (kind) {
    case 'none':
      return { throws: false };
    case 'error':
      return { throws: true, value: new Error(`fault ${tag}`) };
    case 'undefined':
      return { throws: true, value: undefined };
    case 'string':
      return { throws: true, value: `fault-${tag}` };
    case 'object':
      return { throws: true, value: { fault: tag } };
  }
};

const genCallback = (next: () => number, inner: boolean): CallbackPlan => {
  const kinds: CallbackKind[] = inner
    ? ['return', 'resolve', 'throw', 'reject', 'natural', 'thenableBad']
    : [
        'return',
        'resolve',
        'throw',
        'reject',
        'returnRejected',
        'thenableOk',
        'thenableBad',
        'thenableThrows',
        'late',
        'natural',
        'never',
      ];
  const primaries: PrimaryKind[] = [
    'error',
    'error',
    'error',
    'undefined',
    'null',
    'string',
    'number',
    'object',
    'symbol',
    'promise',
  ];
  return {
    kind: pick(next, kinds),
    primary: pick(next, primaries),
    lateReject: next() < 0.5,
    retire: !inner && next() < 0.6,
  };
};

const genPlan = (seed: number): Plan => {
  const next = rng(seed * 2654435761 + 12345);
  const tiles = 1 + Math.floor(next() * 5);
  const faultKinds: FaultKind[] = ['none', 'none', 'none', 'error', 'error', 'undefined', 'string', 'object'];
  const faults = Array.from({ length: 1 + Math.floor(next() * 6) }, () => pick(next, faultKinds));
  const deleteFaults = Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(next, faultKinds));
  const callback = genCallback(next, false);
  const nested = next() < 0.2 ? { inner: genCallback(next, true), propagate: next() < 0.5 } : null;
  // an undefined, null or number primary could not be told apart from an equal cleanup value by identity
  const ambiguous = [callback.primary, nested?.inner.primary].some(
    (p) => p === 'undefined' || p === 'null' || p === 'number'
  );
  if (ambiguous) {
    for (const list of [faults, deleteFaults]) {
      for (let i = 0; i < list.length; i++) if (list[i] === 'undefined') list[i] = 'error';
    }
  }
  return { seed, tiles, faults, deleteFaults, callback, nested, independent: next() < 0.25 };
};

type LogEntry = { owner: string; didThrow: boolean; thrown: unknown; quiet: boolean };
type Observed = { settle: 'resolved' | 'rejected' | 'pending'; value: unknown; error: unknown };

const run = async (plan: Plan) => {
  const backing = new MemoryBacking();
  const store = new ContentStore({ budgetBytes: 64 * 1024, backing });
  const valid = { x: 0, y: 0, width: plan.tiles * 256, height: 1 };
  const map = importUntiled(
    createTileMap(store, descriptor(valid)),
    randomPixels('rgba8-unorm', plan.tiles * 256, plan.seed)
  );
  const firstId = map.idAt({ tx: 0, ty: 0 })!;
  const log: LogEntry[] = [];
  const releaseCalls: number[] = [];
  const registry: Array<[unknown, string]> = [];
  const note = (value: unknown, label: string) => registry.push([value, label]);
  const labelOf = (x: unknown): string => {
    for (const [value, label] of registry) if (Object.is(value, x)) return label;
    return 'unknown';
  };

  let deletes = 0;
  backing.delete = (id) => {
    backing.saved.delete(id);
    const fault = makeFault(plan.deleteFaults[deletes % plan.deleteFaults.length]!, `d${deletes}`);
    const label = `delete#${deletes++}`;
    if (fault.throws) {
      note(fault.value, label);
      throw fault.value;
    }
  };

  const acquire = store.acquire.bind(store);
  let created = 0;
  store.acquire = async (id, owner, signal) => {
    const lease = await acquire(id, owner, signal);
    const index = created++;
    releaseCalls[index] = 0;
    const fault = makeFault(plan.faults[index % plan.faults.length]!, `c${index}`);
    if (fault.throws) note(fault.value, `cleanup#${index}`);
    const wrapped: ReadLease = {
      get id() {
        return lease.id;
      },
      get meta() {
        return lease.meta;
      },
      get owner() {
        return lease.owner;
      },
      get released() {
        return lease.released;
      },
      copy: () => lease.copy(),
      readInto: (target, offset) => lease.readInto(target, offset),
      transferTo: (to) => lease.transferTo(to),
      release() {
        releaseCalls[index]!++;
        try {
          lease.release();
        } catch (error) {
          note(error, `real#${index}`);
          log.push({ owner, didThrow: true, thrown: error, quiet: false });
          throw error;
        }
        if (fault.throws) {
          log.push({ owner, didThrow: true, thrown: fault.value, quiet: false });
          throw fault.value;
        }
        log.push({ owner, didThrow: false, thrown: undefined, quiet: false });
      },
    };
    return wrapped;
  };

  let independent: ReadLease | null = null;
  let independentBytes: Uint8Array | null = null;
  if (plan.independent) {
    independent = await acquire(firstId, 'independent');
    independentBytes = independent.copy();
  }

  const value = { name: 'callback value' };
  let lateSettle: (() => void) | null = null;
  const behave = (cb: CallbackPlan, set: ReadSet, tag: string): unknown => {
    if (cb.retire) map.retire();
    const primary = () => {
      const made = makePrimary(cb.primary, tag);
      note(made, 'primary');
      return made;
    };
    switch (cb.kind) {
      case 'return':
        return value;
      case 'resolve':
        return Promise.resolve(value);
      case 'throw':
        throw primary();
      case 'reject':
        return (async () => {
          throw primary();
        })();
      case 'returnRejected':
        return Promise.reject(primary());
      case 'thenableOk':
        return { then: (resolve: (v: unknown) => void) => resolve(value) };
      case 'thenableBad': {
        const made = primary();
        return { then: (_resolve: unknown, reject: (e: unknown) => void) => reject(made) };
      }
      case 'thenableThrows': {
        const made = primary();
        return {
          then: () => {
            throw made;
          },
        };
      }
      case 'late': {
        const made = primary();
        return new Promise((resolve, reject) => {
          lateSettle = () => (cb.lateReject ? reject(made) : resolve(value));
        });
      }
      case 'never':
        return new Promise(() => {});
      case 'natural':
        try {
          set.readRegion({ x: 100000, y: 0, width: 1, height: 1 });
        } catch (error) {
          note(error, 'natural');
          throw error;
        }
        return value;
    }
  };

  let callbackCalls = 0;
  const callback = async (set: ReadSet): Promise<unknown> => {
    callbackCalls++;
    if (plan.nested) {
      const nested = plan.nested;
      const inner = withReadSet(
        map,
        { rects: [{ x: 0, y: 0, width: 256, height: 1 }] },
        'inner',
        (innerSet): unknown => behave({ ...nested.inner, retire: false }, innerSet, 'inner') as never
      );
      if (nested.propagate) return inner;
      await inner.catch(() => undefined);
    }
    return behave(plan.callback, set, 'outer');
  };

  const observed: Observed = { settle: 'pending', value: undefined, error: undefined };
  void withReadSet(map, { rects: [valid] }, 'outer', callback as never).then(
    (v) => Object.assign(observed, { settle: 'resolved', value: v }),
    (e: unknown) => Object.assign(observed, { settle: 'rejected', error: e })
  );
  await tick();
  await tick();
  if (lateSettle && observed.settle === 'pending') {
    (lateSettle as () => void)();
    await tick();
    await tick();
  }

  const stats = store.stats();
  const result = {
    observed,
    log,
    labelOf,
    value,
    callbackCalls,
    releaseCalls,
    pins: stats.pins - (independent ? 1 : 0),
    ownerPins: [...store.pinsByOwner().keys()].filter((owner) => owner !== 'independent'),
    independentIntact:
      independent === null ||
      (!independent.released && Buffer.compare(Buffer.from(independent.copy()), Buffer.from(independentBytes!)) === 0),
  };
  try {
    independent?.release();
  } catch {
    // the last holder of a retired map's tile reaches the failing delete
  }
  return result;
};

const FAILING: CallbackKind[] = ['throw', 'reject', 'returnRejected', 'thenableBad', 'thenableThrows', 'natural'];
const callbackFails = (cb: CallbackPlan): boolean => FAILING.includes(cb.kind) || (cb.kind === 'late' && cb.lateReject);
const callbackLabel = (cb: CallbackPlan): string => (cb.kind === 'natural' ? 'natural' : 'primary');

const expectedFor = (
  plan: Plan,
  run_: Awaited<ReturnType<typeof run>>
): { settle: Observed['settle']; label: string } => {
  const first = (owner: string) => run_.log.find((e) => e.owner === owner && e.didThrow);
  const cleanup = (owner: string) => {
    const entry = first(owner);
    return entry ? { settle: 'rejected' as const, label: run_.labelOf(entry.thrown) } : null;
  };
  if (plan.nested?.propagate) {
    if (callbackFails(plan.nested.inner)) return { settle: 'rejected', label: callbackLabel(plan.nested.inner) };
    // the inner call's own cleanup error becomes the outer callback's failure
    return cleanup('inner') ?? cleanup('outer') ?? { settle: 'resolved', label: 'value' };
  }
  if (plan.callback.kind === 'never') return { settle: 'pending', label: 'pending' };
  if (callbackFails(plan.callback)) return { settle: 'rejected', label: callbackLabel(plan.callback) };
  return cleanup('outer') ?? { settle: 'resolved', label: 'value' };
};

const SEEDS = Number(process.env.PH_READSET_SWEEP_SEEDS ?? 1500);

describe('withReadSet error contract (seeded model)', () => {
  it(`reports the callback failure by identity and releases every pin once, over ${SEEDS} seeds`, async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const failures: string[] = [];
    try {
      for (let seed = 1; seed <= SEEDS; seed++) {
        const plan = genPlan(seed);
        const got = await run(plan);
        const want = expectedFor(plan, got);
        const label =
          got.observed.settle === 'rejected'
            ? got.labelOf(got.observed.error)
            : got.observed.settle === 'resolved'
              ? Object.is(got.observed.value, got.value)
                ? 'value'
                : 'other-value'
              : 'pending';
        const problems: string[] = [];
        if (got.observed.settle !== want.settle || label !== want.label) {
          problems.push(`expected ${want.settle}/${want.label}, got ${got.observed.settle}/${label}`);
        }
        if (got.observed.settle !== 'pending') {
          if (got.releaseCalls.some((calls) => calls !== 1))
            problems.push(`release calls ${got.releaseCalls.join(',')}`);
          if (got.pins !== 0) problems.push(`${got.pins} pins left`);
          if (got.ownerPins.length !== 0) problems.push(`owners still pinning: ${got.ownerPins.join(',')}`);
        }
        if (!got.independentIntact) problems.push('the independent holder was disturbed');
        if (problems.length > 0) failures.push(`seed ${seed}: ${problems.join('; ')}`);
        if (failures.length >= 5) break;
      }
      await tick();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(failures).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('keeps the failure of a callback that fails with undefined while every release throws', async () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const valid = { x: 0, y: 0, width: 768, height: 1 };
    const map = importUntiled(createTileMap(store, descriptor(valid)), randomPixels('rgba8-unorm', 768, 3));
    let deleted = 0;
    backing.delete = () => {
      deleted++;
      throw new Error('delete failed');
    };
    const outcome = await withReadSet(map, { rects: [valid] }, 'op', () => {
      map.retire();
      throw undefined;
    }).then(
      () => 'resolved',
      (error: unknown) => ({ rejected: error })
    );
    expect(outcome).toEqual({ rejected: undefined });
    expect(deleted).toBe(3);
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
  });

  it('reports the first release failure, not a later one, when the callback succeeded', async () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const valid = { x: 0, y: 0, width: 768, height: 1 };
    const map = importUntiled(createTileMap(store, descriptor(valid)), randomPixels('rgba8-unorm', 768, 4));
    const failures: Error[] = [];
    backing.delete = () => {
      const failure = new Error(`delete ${failures.length}`);
      failures.push(failure);
      throw failure;
    };
    const error = await withReadSet(map, { rects: [valid] }, 'op', () => {
      map.retire();
    }).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(failures).toHaveLength(3);
    expect(error).toBe(failures[0]);
    expect(store.stats()).toMatchObject({ contents: 0, pins: 0 });
  });

  it('passes the cancellation signal to the preparation: the callback never runs and nothing stays pinned', async () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const valid = { x: 0, y: 0, width: 512, height: 1 };
    const map = importUntiled(createTileMap(store, descriptor(valid)), randomPixels('rgba8-unorm', 512, 5));
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const error = await withReadSet(
      map,
      { rects: [valid] },
      'op',
      () => {
        calls++;
      },
      { signal: controller.signal }
    ).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(RasterStoreError);
    expect((error as RasterStoreError).code).toBe('aborted');
    expect(calls).toBe(0);
    expect(store.stats()).toMatchObject({ contents: 2, pins: 0 });
  });

  it('keeps the pins of a callback that has not settled yet, and releases them when it settles', async () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const valid = { x: 0, y: 0, width: 512, height: 1 };
    const map = importUntiled(createTileMap(store, descriptor(valid)), randomPixels('rgba8-unorm', 512, 6));
    const failure = new Error('late failure');
    let fail!: (error: unknown) => void;
    const pending = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    let settled = false;
    const call = withReadSet(map, { rects: [valid] }, 'op', () => pending).then(
      () => (settled = true),
      (error: unknown) => {
        settled = true;
        return error;
      }
    );
    await tick();
    expect(settled).toBe(false);
    expect(store.stats().pins).toBe(2);
    fail(failure);
    expect(await call).toBe(failure);
    expect(store.stats().pins).toBe(0);
  });

  it('a read set prepared by hand can still be released after the callback form failed', async () => {
    const backing = new MemoryBacking();
    const store = new ContentStore({ budgetBytes: 16 * 1024, backing });
    const valid = { x: 0, y: 0, width: 256, height: 1 };
    const map = importUntiled(createTileMap(store, descriptor(valid)), randomPixels('rgba8-unorm', 256, 7));
    const set = await prepareReadSet(map, { rects: [valid] }, 'hand');
    const primary = new Error('primary');
    await expect(
      withReadSet(map, { rects: [valid] }, 'op', () => {
        throw primary;
      })
    ).rejects.toBe(primary);
    expect(store.stats().pins).toBe(1);
    set.release();
    expect(store.stats().pins).toBe(0);
  });
});
