/**
 * PEWORK-314: literal fixtures for the pure multi-domain charge calculation, plus a seeded independent BigInt oracle.
 */
import { describe, expect, it } from 'vitest';

import {
  planDomainCharge,
  planStillCurrent,
  type ChargeDomain,
  type ChargeEntry,
  type ChargeLimits,
  type DomainChargeInput,
  type DomainChargePlan,
} from '../workspace-domain-charge.ts';

const entry = (id: string, domain: ChargeDomain, bytes: number): ChargeEntry => ({ id, domain, bytes });
const inventory = (...entries: ChargeEntry[]) => ({ kind: 'inventory' as const, entries });
const MAX = Number.MAX_SAFE_INTEGER;

/** cpu 100 (a) + gpu 50 (b) live. */
const live = () => inventory(entry('a', 'cpu', 100), entry('b', 'gpu', 50));
const plan = (requests: DomainChargeInput['requests'], limits: ChargeLimits, existing = live()) =>
  planDomainCharge({ existing, requests, limits });
const valid = (result: DomainChargePlan) => {
  if (result.kind === 'invalid') throw new Error(`invalid: ${result.code} ${result.message}`);
  return result;
};

describe('planDomainCharge: fit and exceed', () => {
  it('CPU fits while GPU fails: only the GPU domain is reported, with the exact shortfall', () => {
    const result = valid(plan([entry('c', 'cpu', 10), entry('d', 'gpu', 60)], { cpu: 200, gpu: 100 }));
    expect(result.kind).toBe('exceeds');
    expect(result.existing).toEqual({ cpu: 100, gpu: 50, combined: 150 });
    expect(result.delta).toEqual({ cpu: 10, gpu: 60, combined: 70 });
    expect(result.after).toEqual({ cpu: 110, gpu: 110, combined: 220 });
    expect(result.kind === 'exceeds' && result.exceeded).toEqual([
      { domain: 'gpu', limit: 100, existing: 50, delta: 60, after: 110, shortBytes: 10 },
    ]);
  });

  it('both domains fit alone but the combined limit fails: refused, naming combined only', () => {
    const result = valid(plan([entry('c', 'cpu', 60), entry('d', 'gpu', 60)], { cpu: 200, gpu: 200, combined: 250 }));
    expect(result.kind).toBe('exceeds');
    expect(result.after).toEqual({ cpu: 160, gpu: 110, combined: 270 });
    expect(result.kind === 'exceeds' && result.exceeded.map((e) => [e.domain, e.shortBytes])).toEqual([
      ['combined', 20],
    ]);
  });

  it('exact cap fits and one byte over does not, per domain and combined', () => {
    expect(valid(plan([entry('c', 'cpu', 100)], { cpu: 200 })).kind).toBe('fits');
    expect(valid(plan([entry('c', 'cpu', 101)], { cpu: 200 })).kind).toBe('exceeds');
    expect(valid(plan([entry('d', 'gpu', 50)], { gpu: 100 })).kind).toBe('fits');
    expect(valid(plan([entry('d', 'gpu', 51)], { gpu: 100 })).kind).toBe('exceeds');
    expect(valid(plan([entry('c', 'cpu', 30), entry('d', 'gpu', 20)], { combined: 200 })).kind).toBe('fits');
    expect(valid(plan([entry('c', 'cpu', 30), entry('d', 'gpu', 21)], { combined: 200 })).kind).toBe('exceeds');
  });

  it('a limit that is not supplied is not applied, and no limit at all is refused rather than defaulted', () => {
    expect(valid(plan([entry('c', 'cpu', 1_000_000)], { gpu: 10 })).kind).toBe('fits');
    expect(plan([entry('c', 'cpu', 1)], {})).toMatchObject({ kind: 'invalid', code: 'invalid-limits' });
  });

  it('a request that does not grow a domain is never blamed for that domain being already over its limit', () => {
    // cpu is already 100 over a limit of 50, but this request adds only GPU.
    const result = valid(plan([entry('d', 'gpu', 10)], { cpu: 50, gpu: 100 }));
    expect(result.kind).toBe('fits');
    expect(result.existing.cpu).toBe(100);
  });
});

describe('planDomainCharge: identity', () => {
  it('a request for an identity already live (same domain and size) is shared: it costs nothing and is listed', () => {
    const result = valid(plan([entry('a', 'cpu', 100)], { cpu: 100 }));
    expect(result.kind).toBe('fits');
    expect(result.delta).toEqual({ cpu: 0, gpu: 0, combined: 0 });
    expect(result.shared).toEqual(['a']);
    expect(result.liveDedupe).toBe('checked');
  });

  it('the same id repeated in one request with the same domain and size is counted once', () => {
    const result = valid(
      plan([entry('n', 'cpu', 30), entry('n', 'cpu', 30), entry('m', 'gpu', 5)], { combined: 1000 })
    );
    expect(result.delta).toEqual({ cpu: 30, gpu: 5, combined: 35 });
    expect(result.merged).toEqual(['n']);
  });

  it('a CPU copy and a GPU copy are separate allocations with their own ids, both charged', () => {
    const result = valid(plan([entry('tex:cpu', 'cpu', 1000), entry('tex:gpu', 'gpu', 1000)], { combined: 5000 }));
    expect(result.delta).toEqual({ cpu: 1000, gpu: 1000, combined: 2000 });
  });

  it.each([
    ['same id, other domain, in the request', [entry('x', 'cpu', 5), entry('x', 'gpu', 5)], live()],
    ['same id, other size, in the request', [entry('x', 'cpu', 5), entry('x', 'cpu', 6)], live()],
    ['request vs live: other domain', [entry('a', 'gpu', 100)], live()],
    ['request vs live: other size', [entry('a', 'cpu', 99)], live()],
    [
      'conflicting duplicate inside the inventory',
      [entry('z', 'cpu', 1)],
      inventory(entry('q', 'cpu', 1), entry('q', 'cpu', 2)),
    ],
  ])('%s is a conflicting identity naming it, never a second copy', (_name, requests, existing) => {
    const result = plan(requests, { combined: 1000 }, existing);
    expect(result).toMatchObject({ kind: 'invalid', code: 'conflicting-identity' });
    expect(result.kind === 'invalid' && result.ids?.length).toBe(1);
  });

  it('a duplicate that agrees inside the inventory is one live allocation (counted once)', () => {
    const result = valid(plan([], { combined: 1000 }, inventory(entry('q', 'cpu', 40), entry('q', 'cpu', 40))));
    expect(result.existing).toEqual({ cpu: 40, gpu: 0, combined: 40 });
  });
});

describe('planDomainCharge: the existing charge', () => {
  it('a vector alone cannot dedupe: every request is charged in full and the plan says dedupe was not checked', () => {
    const existing = { kind: 'vector' as const, vector: { cpu: 100, gpu: 50 } };
    const result = valid(plan([entry('a', 'cpu', 100)], { cpu: 150 }, existing as never));
    expect(result.liveDedupe).toBe('not-checked');
    expect(result.delta.cpu).toBe(100);
    expect(result.kind).toBe('exceeds'); // the upper bound refuses what an inventory would have shared
    expect(result.shared).toEqual([]);
  });

  it('an inventory plus a vector that agree is accepted; one that disagrees is refused', () => {
    const entries = [entry('a', 'cpu', 100), entry('b', 'gpu', 50)];
    expect(
      valid(plan([], { combined: 1000 }, { kind: 'inventory', entries, vector: { cpu: 100, gpu: 50 } } as never)).kind
    ).toBe('fits');
    for (const vector of [
      { cpu: 101, gpu: 50 },
      { cpu: 100, gpu: 49 },
    ]) {
      expect(plan([], { combined: 1000 }, { kind: 'inventory', entries, vector } as never)).toMatchObject({
        kind: 'invalid',
        code: 'vector-mismatch',
      });
    }
  });

  it('refuses a malformed existing charge', () => {
    for (const existing of [
      null,
      5,
      {},
      { kind: 'other' },
      { kind: 'vector' },
      { kind: 'vector', vector: { cpu: -1, gpu: 0 } },
      { kind: 'inventory', entries: 'x' },
    ]) {
      expect(plan([], { combined: 1 }, existing as never)).toMatchObject({ kind: 'invalid', code: 'invalid-existing' });
    }
  });
});

describe('planDomainCharge: unknown and malformed are explicit', () => {
  it('an unmeasured size is unknown-cost, naming the id, and is never read as zero', () => {
    for (const bytes of [null, undefined] as const) {
      const result = plan([entry('ok', 'cpu', 1), { id: 'mystery', domain: 'gpu', bytes: bytes as never }], {
        combined: 10,
      });
      expect(result).toMatchObject({ kind: 'invalid', code: 'unknown-cost', ids: ['mystery'] });
    }
    expect(plan([], { combined: 10 }, inventory({ id: 'u', domain: 'cpu', bytes: null as never }))).toMatchObject({
      kind: 'invalid',
      code: 'unknown-cost',
    });
  });

  it('a domain other than cpu and gpu (unified, unknown, ...) is refused, not folded into either', () => {
    for (const domain of ['unified', 'unknown', 'CPU', '', undefined, 3]) {
      expect(plan([{ id: 'x', domain: domain as never, bytes: 1 }], { combined: 10 })).toMatchObject({
        kind: 'invalid',
        code: 'unknown-domain',
      });
    }
  });

  it('sizes must be non-negative safe integers; ids non-empty strings; requests an array', () => {
    for (const bytes of [-1, 1.5, Number.NaN, Infinity, MAX + 1, '5']) {
      expect(plan([entry('x', 'cpu', bytes as never)], { combined: 10 })).toMatchObject({
        kind: 'invalid',
        code: 'invalid-size',
      });
    }
    for (const id of ['', 7, null]) {
      expect(plan([{ id: id as never, domain: 'cpu', bytes: 1 }], { combined: 10 })).toMatchObject({
        kind: 'invalid',
        code: 'invalid-request',
      });
    }
    expect(plan('nope' as never, { combined: 10 })).toMatchObject({ kind: 'invalid', code: 'invalid-request' });
    expect(planDomainCharge(null as never)).toMatchObject({ kind: 'invalid', code: 'not-an-object' });
  });

  it('limits must be non-negative safe integers', () => {
    for (const bad of [-1, 1.5, Number.NaN, Infinity, '5']) {
      expect(plan([], { cpu: bad as never })).toMatchObject({ kind: 'invalid', code: 'invalid-limits' });
    }
    expect(plan([], null as never)).toMatchObject({ kind: 'invalid', code: 'invalid-limits' });
  });

  it('an input whose properties throw is an invalid result, not an exception', () => {
    const hostile = {
      get existing(): never {
        throw new Error('boom');
      },
      requests: [],
      limits: { cpu: 1 },
    };
    expect(planDomainCharge(hostile as unknown as DomainChargeInput)).toMatchObject({
      kind: 'invalid',
      code: 'unreadable-input',
    });
  });
});

describe('planDomainCharge: overflow', () => {
  it('a request that overflows a domain is a typed overflow, not a wrapped or rounded number', () => {
    expect(plan([entry('big', 'cpu', 1)], { combined: MAX }, inventory(entry('a', 'cpu', MAX)))).toMatchObject({
      kind: 'invalid',
      code: 'overflow',
    });
    expect(plan([entry('x', 'cpu', MAX), entry('y', 'cpu', 1)], { combined: MAX }, inventory())).toMatchObject({
      kind: 'invalid',
      code: 'overflow',
    });
  });

  it('each domain fits a safe integer but the combined total does not: overflow', () => {
    expect(plan([], { combined: MAX }, inventory(entry('a', 'cpu', MAX), entry('b', 'gpu', 1)))).toMatchObject({
      kind: 'invalid',
      code: 'overflow',
    });
    expect(plan([], { combined: MAX }, { kind: 'vector', vector: { cpu: MAX, gpu: 1 } } as never)).toMatchObject({
      kind: 'invalid',
      code: 'overflow',
    });
  });

  it('exactly MAX_SAFE_INTEGER combined is representable and compared exactly', () => {
    const result = valid(plan([entry('g', 'gpu', MAX - 100)], { combined: MAX }, inventory(entry('a', 'cpu', 100))));
    expect(result.after.combined).toBe(MAX);
    expect(result.kind).toBe('fits');
  });
});

describe('planDomainCharge: input is untouched, results are frozen, a plan is not a grant', () => {
  it('leaves a deep-frozen input unchanged on a fit, an exceed and every refusal', () => {
    const deepFreeze = <T>(value: T): T => {
      if (typeof value === 'object' && value !== null) {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
      }
      return value;
    };
    const inputs: DomainChargeInput[] = [
      { existing: live(), requests: [entry('c', 'cpu', 1)], limits: { combined: 1000 } },
      { existing: live(), requests: [entry('c', 'cpu', 1000)], limits: { cpu: 1 } },
      { existing: live(), requests: [entry('a', 'gpu', 1)], limits: { cpu: 1 } },
      { existing: live(), requests: [entry('c', 'cpu', null as never)], limits: { cpu: 1 } },
    ];
    for (const input of inputs) {
      const before = JSON.stringify(input);
      deepFreeze(input);
      expect(() => planDomainCharge(input)).not.toThrow();
      expect(JSON.stringify(input)).toBe(before);
    }
  });

  it('every plan says grant: false and is frozen', () => {
    const fits = valid(plan([entry('c', 'cpu', 1)], { combined: 1000 }));
    const exceeds = valid(plan([entry('c', 'cpu', 1000)], { cpu: 1 }));
    for (const result of [fits, exceeds]) {
      expect(result.grant).toBe(false);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.after)).toBe(true);
    }
    expect(Object.isFrozen(exceeds.kind === 'exceeds' && exceeds.exceeded)).toBe(true);
  });
});

describe('stale snapshots: two plans that each fit alone are not both grants', () => {
  /**
   * A stand-in for the ONE authority. It admits ONLY on `planStillCurrent` plus a `fits` plan: no replan inside, so a
   * `planStillCurrent` that wrongly said true would let the second job in.
   */
  const authority = (initial: ChargeEntry[]) => {
    let entries: ChargeEntry[] = initial;
    return {
      snapshot: () => ({ kind: 'inventory' as const, entries: [...entries] }),
      replace(next: ChargeEntry[]) {
        entries = next;
      },
      reserve(requests: ChargeEntry[], planned: DomainChargePlan): boolean {
        if (planned.kind !== 'fits' || !planStillCurrent(planned, this.snapshot())) return false;
        entries = [...entries, ...requests];
        return true;
      },
    };
  };

  it('job B planned from the same snapshot as job A fits alone, but after A is reserved its plan is stale and a replan refuses', () => {
    const limits = { combined: 250 };
    const auth = authority([entry('a', 'cpu', 100), entry('b', 'gpu', 50)]);
    const snapshot = auth.snapshot();
    const jobA = [entry('A', 'cpu', 60)];
    const jobB = [entry('B', 'gpu', 60)];
    const planA = planDomainCharge({ existing: snapshot, requests: jobA, limits });
    const planB = planDomainCharge({ existing: snapshot, requests: jobB, limits });
    expect([planA.kind, planB.kind]).toEqual(['fits', 'fits']); // 210 and 210, both under 250 alone

    expect(auth.reserve(jobA, planA)).toBe(true);
    expect(auth.reserve(jobB, planB)).toBe(false); // stale snapshot: only planStillCurrent can refuse it here
    const replanned = planDomainCharge({ existing: auth.snapshot(), requests: jobB, limits });
    expect(replanned.kind).toBe('exceeds'); // 160 + 110 = 270 > 250
    expect(auth.reserve(jobB, replanned)).toBe(false);
  });

  it('a plan that SHARED an identity is stale when that identity was freed and another of the same size took its bytes', () => {
    const limits = { cpu: 100 };
    const auth = authority([entry('a', 'cpu', 100), entry('b', 'gpu', 50)]);
    const shared = planDomainCharge({ existing: auth.snapshot(), requests: [entry('a', 'cpu', 100)], limits });
    expect(shared).toMatchObject({ kind: 'fits', shared: ['a'], delta: { combined: 0 } });

    // `a` is freed and `z` of the same size is allocated: the vector is still cpu 100 / gpu 50.
    auth.replace([entry('z', 'cpu', 100), entry('b', 'gpu', 50)]);
    expect(planStillCurrent(shared, { kind: 'vector', vector: { cpu: 100, gpu: 50 } })).toBe(false); // a bare vector cannot confirm it
    expect(planStillCurrent(shared, auth.snapshot())).toBe(false);
    expect(auth.reserve([entry('a', 'cpu', 100)], shared)).toBe(false);
    // Replanned against the real inventory, `a` is no longer free.
    expect(planDomainCharge({ existing: auth.snapshot(), requests: [entry('a', 'cpu', 100)], limits })).toMatchObject({
      kind: 'exceeds',
    });
  });

  it('planStillCurrent: same identity set (in any order, duplicates agreeing) is current; any change in id, domain or size is not', () => {
    const planned = valid(plan([entry('c', 'cpu', 1)], { combined: 1000 }));
    const same = (...entries: ChargeEntry[]) => planStillCurrent(planned, inventory(...entries));
    expect(same(entry('a', 'cpu', 100), entry('b', 'gpu', 50))).toBe(true);
    expect(same(entry('b', 'gpu', 50), entry('a', 'cpu', 100), entry('a', 'cpu', 100))).toBe(true);
    expect(same(entry('a', 'cpu', 100), entry('b', 'gpu', 51))).toBe(false);
    expect(same(entry('a', 'cpu', 100), entry('b', 'cpu', 50))).toBe(false);
    expect(same(entry('a', 'cpu', 100), entry('B', 'gpu', 50))).toBe(false);
    expect(same(entry('a', 'cpu', 100))).toBe(false);
    expect(same(entry('a', 'cpu', 100), entry('b', 'gpu', 50), entry('c', 'cpu', 0))).toBe(false);
  });

  it('a vector-only plan is current against the same vector, or an inventory with the same totals, and no other', () => {
    const planned = valid(
      plan([entry('c', 'cpu', 1)], { combined: 1000 }, { kind: 'vector', vector: { cpu: 100, gpu: 50 } } as never)
    );
    expect(planStillCurrent(planned, { kind: 'vector', vector: { cpu: 100, gpu: 50 } })).toBe(true);
    expect(planStillCurrent(planned, { kind: 'vector', vector: { cpu: 101, gpu: 50 } })).toBe(false);
    expect(planStillCurrent(planned, { kind: 'vector', vector: { cpu: 100, gpu: 51 } })).toBe(false);
    expect(planStillCurrent(planned, live())).toBe(true);
    expect(planStillCurrent(planned, inventory(entry('a', 'cpu', 100)))).toBe(false);
  });

  it('planStillCurrent is total: an invalid plan, null, a malformed or hostile current is simply not current', () => {
    const planned = valid(plan([], { combined: 1000 }));
    expect(planStillCurrent(plan([], {}), live())).toBe(false);
    for (const current of [
      null,
      undefined,
      5,
      {},
      { kind: 'vector' },
      { kind: 'inventory', entries: 7 },
      { kind: 'vector', vector: { cpu: -0, gpu: 0 } },
    ]) {
      expect(planStillCurrent(planned, current as never)).toBe(false);
    }
    const hostile = {
      get kind(): never {
        throw new Error('boom');
      },
    };
    expect(planStillCurrent(planned, hostile as never)).toBe(false);
    expect(planStillCurrent(null as never, live())).toBe(false);
  });
});

describe('planDomainCharge: an already-over domain is reported, not hidden behind "fits"', () => {
  it('lists the domains whose EXISTING charge is above the supplied limit, while still not blaming a request that does not grow them', () => {
    // existing cpu 100 / gpu 50 / combined 150.
    expect(valid(plan([], { cpu: 10, gpu: 100, combined: 1000 }))).toMatchObject({
      kind: 'fits',
      alreadyOver: ['cpu'],
    });
    expect(valid(plan([entry('g', 'gpu', 1)], { cpu: 10, gpu: 10, combined: 120 }))).toMatchObject({
      kind: 'exceeds',
      alreadyOver: ['cpu', 'gpu', 'combined'],
    });
    expect(valid(plan([], { cpu: 100, gpu: 50, combined: 150 })).alreadyOver).toEqual([]);
    expect(valid(plan([], { cpu: 0, combined: 0 }))).toMatchObject({ kind: 'fits', alreadyOver: ['cpu', 'combined'] });
  });
});

describe('planDomainCharge: odd inputs', () => {
  it('sparse arrays and non-array-like requests are refused with the right code, never a leaked engine message', () => {
    expect(plan(new Array(3) as never, { combined: 10 })).toMatchObject({ kind: 'invalid', code: 'invalid-request' });
    // eslint-disable-next-line no-sparse-arrays
    expect(plan([, entry('x', 'cpu', 1)] as never, { combined: 10 })).toMatchObject({
      kind: 'invalid',
      code: 'invalid-request',
    });
    expect(plan([], { combined: 10 }, { kind: 'inventory', entries: new Array(2) } as never)).toMatchObject({
      kind: 'invalid',
      code: 'invalid-existing',
    });
  });

  it('a domain that cannot be stringified is still unknown-domain', () => {
    const nullProto = Object.create(null);
    expect(plan([{ id: 'x', domain: nullProto, bytes: 1 }] as never, { combined: 10 })).toMatchObject({
      kind: 'invalid',
      code: 'unknown-domain',
    });
  });

  it('negative zero is not a byte count anywhere (sizes, limits, vectors)', () => {
    expect(plan([entry('x', 'cpu', -0)], { combined: 10 })).toMatchObject({ kind: 'invalid', code: 'invalid-size' });
    expect(plan([], { combined: -0 })).toMatchObject({ kind: 'invalid', code: 'invalid-limits' });
    expect(plan([], { combined: 10 }, { kind: 'vector', vector: { cpu: -0, gpu: 0 } } as never)).toMatchObject({
      kind: 'invalid',
      code: 'invalid-existing',
    });
    expect(Object.is(valid(plan([], { combined: 10 })).existing.combined, -0)).toBe(false);
  });

  it('inherited properties are not input, and ids named like Object.prototype members are ordinary ids', () => {
    expect(plan([], Object.create({ cpu: 0 }))).toMatchObject({ kind: 'invalid', code: 'invalid-limits' });
    expect(plan([], { combined: 10 }, Object.create({ kind: 'inventory', entries: [] }))).toMatchObject({
      kind: 'invalid',
      code: 'invalid-existing',
    });
    expect(planDomainCharge(Object.create({ existing: live(), requests: [], limits: { cpu: 1 } }))).toMatchObject({
      kind: 'invalid',
    });
    const odd = ['constructor', '__proto__', 'toString', 'hasOwnProperty'].map((id) => entry(id, 'cpu', 3));
    const result = valid(plan(odd, { combined: 10_000 }));
    expect(result.delta.cpu).toBe(12);
    expect(valid(plan(odd, { combined: 10_000 }, inventory(...odd))).shared).toEqual([
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
    ]);
  });
});

/** Independent oracle: BigInt, a plain Map, written from the identity rules rather than from the planner. */
function oracle(existing: ChargeEntry[], requests: ChargeEntry[], limits: ChargeLimits) {
  const ids = (list: ChargeEntry[]) => {
    const m = new Map<string, { d: string; b: bigint }>();
    for (const e of list) {
      const have = m.get(e.id);
      if (have && (have.d !== e.domain || have.b !== BigInt(e.bytes))) return null;
      m.set(e.id, { d: e.domain, b: BigInt(e.bytes) });
    }
    return m;
  };
  const liveIds = ids(existing);
  const req = ids(requests);
  if (!liveIds || !req) return { kind: 'conflict' as const };
  let cpu = 0n;
  let gpu = 0n;
  for (const v of liveIds.values()) {
    if (v.d === 'cpu') cpu += v.b;
    else gpu += v.b;
  }
  let dc = 0n;
  let dg = 0n;
  for (const [id, v] of req) {
    const l = liveIds.get(id);
    if (l) {
      if (l.d !== v.d || l.b !== v.b) return { kind: 'conflict' as const };
      continue;
    }
    if (v.d === 'cpu') dc += v.b;
    else dg += v.b;
  }
  const over: string[] = [];
  const check = (name: 'cpu' | 'gpu' | 'combined', delta: bigint, after: bigint) => {
    const limit = limits[name];
    if (limit !== undefined && delta > 0n && after > BigInt(limit)) over.push(name);
  };
  check('cpu', dc, cpu + dc);
  check('gpu', dg, gpu + dg);
  check('combined', dc + dg, cpu + gpu + dc + dg);
  const shared = [...req.keys()].filter((id) => liveIds.has(id)).sort();
  return {
    kind: over.length ? ('exceeds' as const) : ('fits' as const),
    over,
    shared,
    existing: [cpu, gpu],
    delta: [dc, dg],
  };
}

describe('planDomainCharge vs an independent BigInt oracle (seeded)', () => {
  it('agrees on kind, exceeded domains, existing and delta over 800 seeded cases, covering every outcome', () => {
    let seed = 0x314;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    // A small id pool with a fixed domain and size per id, so most cases are consistent and some collide on purpose.
    const pool = Array.from({ length: 8 }, (_, i) =>
      entry(`id${i}`, i % 2 === 0 ? 'cpu' : 'gpu', i < 2 ? 0 : 10 + rnd(90))
    );
    const counts: Record<string, number> = {};
    for (let i = 0; i < 800; i++) {
      const pick = (n: number) =>
        Array.from({ length: rnd(n) }, () => {
          const base = pool[rnd(pool.length)];
          return rnd(12) === 0
            ? entry(base.id, base.domain === 'cpu' ? 'gpu' : 'cpu', base.bytes)
            : rnd(12) === 0
              ? entry(base.id, base.domain, base.bytes + 1)
              : base;
        });
      const existing = pick(5);
      const requests = pick(5);
      const limits: ChargeLimits = {
        ...(rnd(2) ? { cpu: rnd(400) } : {}),
        ...(rnd(2) ? { gpu: rnd(400) } : {}),
        combined: rnd(700),
      };
      const got = planDomainCharge({ existing: inventory(...existing), requests, limits });
      const want = oracle(existing, requests, limits);
      const label = JSON.stringify({ existing, requests, limits });
      if (want.kind === 'conflict') {
        expect(got, label).toMatchObject({ kind: 'invalid', code: 'conflicting-identity' });
      } else {
        expect(got.kind, label).toBe(want.kind);
        if (got.kind === 'invalid') throw new Error(label);
        expect([BigInt(got.existing.cpu), BigInt(got.existing.gpu)], label).toEqual(want.existing);
        expect([BigInt(got.delta.cpu), BigInt(got.delta.gpu)], label).toEqual(want.delta);
        expect(got.kind === 'exceeds' ? got.exceeded.map((e) => e.domain) : [], label).toEqual(want.over);
        expect([...got.shared].sort(), label).toEqual(want.shared);
      }
      counts[want.kind] = (counts[want.kind] ?? 0) + 1;
    }
    expect(counts.fits).toBeGreaterThan(50);
    expect(counts.exceeds).toBeGreaterThan(50);
    expect(counts.conflict).toBeGreaterThan(50);
  });
});
