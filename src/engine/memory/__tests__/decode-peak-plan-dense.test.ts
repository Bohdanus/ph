import { describe, expect, it } from 'vitest';

import {
  planDecodePeak,
  type DecodePlanOutcome,
  type DecodePlanRefusal,
  type DecodeProfile,
  type DecodeRequest,
  type DecodeTerm,
} from '../decode-peak-plan.ts';

// PEWORK-336 (ARCH-DECODE-DENSE1). `Array.prototype.every` skips holes, so a profile whose `phases` list had a hole
// passed the "non-empty names" check, and the plan then carried an `undefined` phase label (or, for an all-hole list of
// any length, charged and allocated one slot per hole). The planner takes plain data, so a sparse list is a malformed
// profile and must be refused as a whole, with no partial plan. Only the shape check changes: the arithmetic, the
// refusal kinds and the order of checks are the existing ones. This file drives the real planner; the hand-computed
// plans themselves stay in decode-peak-plan.test.ts.

const term = (t: Partial<DecodeTerm> & Pick<DecodeTerm, 'name' | 'kind' | 'fromPhase' | 'toPhase'>): DecodeTerm => ({
  perPixel: 0,
  perEncodedByte: 0,
  fixed: 0,
  ...t,
});

/** Three phases; the retained term reaches the FINAL index (2), which is where a hole in `phases` hides. */
const TERMS: readonly DecodeTerm[] = [
  term({ name: 'encoded', kind: 'transient', perEncodedByte: 1, fromPhase: 0, toPhase: 1 }),
  term({ name: 'bitmap', kind: 'retained', perPixel: 4, fromPhase: 1, toPhase: 2 }),
];

const profile = (over: Partial<DecodeProfile> = {}): DecodeProfile => ({
  format: 'png',
  qualification: 'measured',
  measurementRef: 'test-run-0',
  phases: ['read', 'decode', 'adopt'],
  terms: TERMS,
  ...over,
});

const request = (over: Partial<DecodeRequest> = {}): DecodeRequest => ({
  format: 'png',
  width: 100,
  height: 50,
  encodedBytes: 1000,
  animated: false,
  ...over,
});

const sparse = (length: number, present: Record<number, string>): string[] => {
  const list = new Array<string>(length);
  for (const [index, name] of Object.entries(present)) list[Number(index)] = name;
  return list;
};

const refused = (outcome: DecodePlanOutcome): DecodePlanRefusal => {
  expect(outcome.kind).toBe('invalid-profile');
  if (outcome.kind === 'planned') throw new Error('expected a refusal, got a plan');
  // No partial plan: a refusal is exactly its kind and its reason.
  expect(Object.keys(outcome).sort()).toEqual(['detail', 'kind']);
  return outcome;
};

describe('a dense valid profile is planned exactly as before', () => {
  it('plans 100 x 50 with the by-hand numbers and a label for every phase', () => {
    // pixels 5000: bitmap 20 000 retained; encoded 1000 live in phases 0..1.
    const outcome = planDecodePeak(request(), profile());
    expect(outcome).toEqual({
      kind: 'planned',
      finalBytes: 20_000,
      peakExtraBytes: 1000,
      peakBytes: 21_000,
      rgba8FloorBytes: 20_000,
      phases: [
        { phase: 'read', bytes: 1000 },
        { phase: 'decode', bytes: 21_000 },
        { phase: 'adopt', bytes: 20_000 },
      ],
    });
  });

  it('is deterministic and does not mutate its inputs', () => {
    const p = profile();
    const r = request();
    const before = JSON.stringify([p, r]);
    const first = planDecodePeak(r, p);
    expect(planDecodePeak(r, p)).toEqual(first);
    expect(JSON.stringify([p, r])).toBe(before);
  });

  it('still ignores a non-index property on the phase list: it is not an element', () => {
    const phases = Object.assign(['read', 'decode', 'adopt'], { note: 'extra' });
    expect(planDecodePeak(request(), profile({ phases })).kind).toBe('planned');
  });
});

describe('a canonical-numeric key that is not an element of the list', () => {
  // 2^32 - 1 is the first canonical-numeric key that is not an array index: assigning it adds a property and leaves
  // `length` alone. The list is dense, so it must still be planned; only the `Number(key) < length` bound separates
  // this key from a real index.
  it.each([
    ['2^32 - 1, the first non-index', '4294967295'],
    ['a key far past any array length', '9007199254740993'],
  ])('%s does not count as an element of a dense list', (_name, key) => {
    const phases = Object.assign(['read', 'decode', 'adopt'], { [key]: 'x' });
    expect(phases.length).toBe(3);
    expect(Object.keys(phases)).toContain(key);
    expect(planDecodePeak(request(), profile({ phases })).kind).toBe('planned');
  });

  it('does not fill a hole of a sparse list either', () => {
    const phases = Object.assign(sparse(3, { 0: 'read', 2: 'adopt' }), { '4294967295': 'decode' });
    refused(planDecodePeak(request(), profile({ phases })));
  });
});

describe('a sparse phase list is refused whole', () => {
  it.each([
    ['a hole at the first index', sparse(3, { 1: 'decode', 2: 'adopt' })],
    ['a hole in the middle', sparse(3, { 0: 'read', 2: 'adopt' })],
    ['a hole at the final index, where the retained term lives', sparse(3, { 0: 'read', 1: 'decode' })],
    ['a trailing hole after the last element', sparse(4, { 0: 'read', 1: 'decode', 2: 'adopt' })],
    ['every index a hole', new Array<string>(3)],
    ['two holes', sparse(5, { 0: 'read', 4: 'adopt' })],
  ])('%s', (_name, phases) => {
    // The terms reach index 2 at most, so the planner has no other reason to refuse these.
    const outcome = refused(planDecodePeak(request(), profile({ phases })));
    expect(outcome.detail).toMatch(/phases/);
  });

  it('a property that merely looks like an index does not fill a hole', () => {
    const phases = Object.assign(sparse(3, { 0: 'read', 2: 'adopt' }), { '01': 'decode' });
    refused(planDecodePeak(request(), profile({ phases })));
  });

  it('refuses a sparse list that is large instead of allocating one slot per hole', () => {
    const started = Date.now();
    const outcome = refused(planDecodePeak(request(), profile({ phases: new Array<string>(2_000_000) })));
    expect(outcome.detail).toMatch(/phases/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('refuses the largest legal array length without allocating or looping over it', () => {
    const started = Date.now();
    refused(planDecodePeak(request(), profile({ phases: new Array<string>(2 ** 32 - 1) })));
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('a hole is refused even when every PRESENT element is valid and the terms are fine', () => {
    const phases = sparse(4, { 0: 'read', 1: 'decode', 3: 'adopt' });
    const terms = [term({ name: 'bitmap', kind: 'retained', perPixel: 4, fromPhase: 0, toPhase: 3 })];
    refused(planDecodePeak(request(), profile({ phases, terms })));
  });
});

describe('the other shape checks are unchanged', () => {
  it.each([
    ['an empty list', []],
    ['an empty name', ['read', '', 'adopt']],
    ['a non-string name', ['read', 7 as unknown as string, 'adopt']],
    ['a null name', ['read', null as unknown as string, 'adopt']],
    ['not an array', 'read,decode,adopt' as unknown as string[]],
  ])('%s is refused as a phase-list problem', (_name, phases) => {
    expect(refused(planDecodePeak(request(), profile({ phases }))).detail).toMatch(/phases must be/);
  });

  it('sparse terms are refused (a hole in the terms was already caught)', () => {
    const terms = new Array<DecodeTerm>(2);
    terms[0] = TERMS[0]!;
    refused(planDecodePeak(request(), profile({ terms })));
    const trailing = new Array<DecodeTerm>(2);
    trailing[1] = TERMS[1]!;
    refused(planDecodePeak(request(), profile({ terms: trailing })));
  });

  it.each([
    ['a negative start', { fromPhase: -1 }],
    ['a fractional start', { fromPhase: 0.5 }],
    ['an end past the last phase', { toPhase: 3 }],
    ['NaN as the end', { toPhase: Number.NaN }],
    ['an end before the start', { fromPhase: 2, toPhase: 1 }],
  ])('a term with %s keeps being refused', (_name, over) => {
    const terms = [TERMS[0]!, { ...TERMS[1]!, ...over }];
    refused(planDecodePeak(request(), profile({ terms })));
  });

  it('a retained term that stops before the last phase, and a retained total below the RGBA8 floor, are refused', () => {
    refused(planDecodePeak(request(), profile({ terms: [TERMS[0]!, { ...TERMS[1]!, toPhase: 1 }] })));
    refused(planDecodePeak(request(), profile({ terms: [TERMS[0]!, { ...TERMS[1]!, perPixel: 3 }] })));
  });

  it('an overflowing product is refused as before', () => {
    const terms = [TERMS[0]!, { ...TERMS[1]!, perPixel: Number.MAX_SAFE_INTEGER }];
    refused(planDecodePeak(request(), profile({ terms })));
  });
});

describe('work bound: a huge phase list costs a bounded number of element accesses', () => {
  /** Numeric `has` / `get` / own-descriptor operations allowed in one plan. A dense three-name list needs well under this. */
  const BUDGET = 64;

  const isIndexKey = (key: string | symbol): boolean => typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key);

  /**
   * A phase list of the given legal length with the given elements, whose numeric `has`, `get` and own-descriptor
   * traps are counted (`Object.hasOwn(list, i)` for every `i < length` touches neither `has` nor `get`).
   * Past the budget the trap throws a sentinel; the planner's own catch turns that into a refusal with a different
   * detail, so an exhausted budget is visible both in `exhausted` and in the detail the test expects.
   */
  function countedList(length: number, present: Record<number, string>) {
    const counts = { numeric: 0, exhausted: false };
    const spend = (): void => {
      counts.numeric += 1;
      if (counts.numeric > BUDGET) {
        counts.exhausted = true;
        throw new Error('element access over the work budget');
      }
    };
    const list = new Proxy(sparse(length, present), {
      has(target, key) {
        if (isIndexKey(key)) spend();
        return Reflect.has(target, key);
      },
      get(target, key, receiver) {
        if (isIndexKey(key)) spend();
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        if (isIndexKey(key)) spend();
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    return { list, counts };
  }

  it.each([
    ['a few elements at the start of a huge length', { 0: 'read', 1: 'decode', 2: 'adopt' }],
    ['no elements at all at the largest legal length', {}],
  ])('%s is refused by its key count, without reading the length', (_name, present) => {
    const { list, counts } = countedList(2 ** 32 - 1, present);
    const outcome = refused(planDecodePeak(request(), profile({ phases: list })));
    expect(outcome.detail).toMatch(/phases/);
    expect(counts.exhausted).toBe(false);
    expect(counts.numeric).toBeLessThanOrEqual(BUDGET);
  });

  it('negative controls: walking the holes by has, get or own-descriptor exhausts the budget instead of looping', () => {
    const probes: ReadonlyArray<readonly [string, (list: readonly string[], i: number) => unknown]> = [
      ['has', (list, i) => i in list],
      ['get', (list, i) => list[i]],
      ['own descriptor', (list, i) => Object.hasOwn(list, i)],
    ];
    for (const [name, probe] of probes) {
      const { list, counts } = countedList(2 ** 32 - 1, { 0: 'read' });
      expect(() => {
        for (let i = 0; i <= BUDGET; i += 1) probe(list, i);
      }, name).toThrow('element access over the work budget');
      expect(counts.exhausted, name).toBe(true);
    }
  });

  it('a dense list wrapped in the same counting proxy still plans, within the budget', () => {
    const { list, counts } = countedList(3, { 0: 'read', 1: 'decode', 2: 'adopt' });
    expect(planDecodePeak(request(), profile({ phases: list }))).toEqual(planDecodePeak(request(), profile()));
    expect(counts.exhausted).toBe(false);
    expect(counts.numeric).toBeLessThanOrEqual(BUDGET);
  });
});
