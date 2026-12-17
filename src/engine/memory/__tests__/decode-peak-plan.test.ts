import { describe, expect, it } from 'vitest';

import { WorkspaceMemoryLedger } from '../architecture-workspace-memory-ledger.ts';
import {
  planDecodePeak,
  type DecodePlan,
  type DecodeProfile,
  type DecodeRequest,
  type DecodeTerm,
} from '../decode-peak-plan.ts';

/**
 * A TEST profile, not a measurement: every number is invented to make hand arithmetic possible. Phases:
 * 0 read, 1 decode, 2 stage, 3 adopt.
 *   encoded   transient  1 B per encoded byte                 phases 0..1
 *   scratch   transient  2 B per pixel + 1000                 phase  1
 *   bitmap    retained   4 B per pixel, identity 'bitmap'     phases 1..3
 *   staging   transient  1 B per pixel                        phase  2
 *   adopted   retained   4 B per pixel, identity 'bitmap'     phase  3   (the same backing, charged once)
 */
const term = (t: Partial<DecodeTerm> & Pick<DecodeTerm, 'name' | 'kind' | 'fromPhase' | 'toPhase'>): DecodeTerm => ({
  perPixel: 0,
  perEncodedByte: 0,
  fixed: 0,
  ...t,
});

const PNG_TERMS: readonly DecodeTerm[] = [
  term({ name: 'encoded', kind: 'transient', perEncodedByte: 1, fromPhase: 0, toPhase: 1 }),
  term({ name: 'scratch', kind: 'transient', perPixel: 2, fixed: 1000, fromPhase: 1, toPhase: 1 }),
  term({ name: 'bitmap', kind: 'retained', perPixel: 4, identity: 'bitmap', fromPhase: 1, toPhase: 3 }),
  term({ name: 'staging', kind: 'transient', perPixel: 1, fromPhase: 2, toPhase: 2 }),
  term({ name: 'adopted', kind: 'retained', perPixel: 4, identity: 'bitmap', fromPhase: 3, toPhase: 3 }),
];

const profile = (over: Partial<DecodeProfile> = {}): DecodeProfile => ({
  format: 'png',
  qualification: 'measured',
  measurementRef: 'test-run-0',
  phases: ['read', 'decode', 'stage', 'adopt'],
  terms: PNG_TERMS,
  ...over,
});

const request = (over: Partial<DecodeRequest> = {}): DecodeRequest => ({
  format: 'png',
  width: 1000,
  height: 500,
  encodedBytes: 200_000,
  animated: false,
  ...over,
});

const planned = (outcome: ReturnType<typeof planDecodePeak>): DecodePlan => {
  if (outcome.kind !== 'planned') throw new Error(`expected a plan, got ${outcome.kind}: ${outcome.detail}`);
  return outcome;
};

describe('hand-computed plans', () => {
  it('1000 x 500, 200 000 encoded bytes: every phase and the peak by hand', () => {
    // pixels 500 000. read: 200 000. decode: 200 000 + (2*500 000 + 1000) + 2 000 000 = 3 201 000.
    // stage: 2 000 000 + 500 000 = 2 500 000. adopt: 2 000 000 (the same backing, charged once).
    const plan = planned(planDecodePeak(request(), profile()));
    expect(plan.phases).toEqual([
      { phase: 'read', bytes: 200_000 },
      { phase: 'decode', bytes: 3_201_000 },
      { phase: 'stage', bytes: 2_500_000 },
      { phase: 'adopt', bytes: 2_000_000 },
    ]);
    expect(plan.peakBytes).toBe(3_201_000);
    expect(plan.finalBytes).toBe(2_000_000);
    expect(plan.peakExtraBytes).toBe(1_201_000);
    expect(plan.rgba8FloorBytes).toBe(2_000_000);
    expect(plan.finalBytes + plan.peakExtraBytes).toBe(plan.peakBytes);
  });

  it('the 25 MP RGBA8 floor: 5000 x 5000 retains exactly 100 000 000 bytes and peaks at 160 001 000', () => {
    // decode: 10 000 000 + (2*25 000 000 + 1000) + 100 000 000 = 160 001 000; stage: 100 000 000 + 25 000 000.
    const plan = planned(planDecodePeak(request({ width: 5000, height: 5000, encodedBytes: 10_000_000 }), profile()));
    expect(plan.rgba8FloorBytes).toBe(100_000_000);
    expect(plan.finalBytes).toBe(100_000_000);
    expect(plan.peakBytes).toBe(160_001_000);
    expect(plan.peakExtraBytes).toBe(60_001_000);
  });

  it('the same identity in the same phase is charged once, a different identity is charged again', () => {
    const twoBackings = profile({
      terms: PNG_TERMS.map((t) => (t.name === 'adopted' ? { ...t, identity: 'second-copy' } : t)),
    });
    const plan = planned(planDecodePeak(request(), twoBackings));
    // adopt: 2 000 000 + 2 000 000; retained: both copies.
    expect(plan.phases[3]!.bytes).toBe(4_000_000);
    expect(plan.finalBytes).toBe(4_000_000);
  });

  it('overlapping phases add, disjoint phases do not', () => {
    const base: DecodeTerm[] = [term({ name: 'raster', kind: 'retained', perPixel: 4, fromPhase: 1, toPhase: 1 })];
    const disjoint = profile({
      phases: ['a', 'b'],
      terms: [
        ...base,
        term({ name: 'A', kind: 'transient', fixed: 100, fromPhase: 0, toPhase: 0 }),
        term({ name: 'B', kind: 'transient', fixed: 100, fromPhase: 1, toPhase: 1 }),
      ],
    });
    const overlapping = profile({
      phases: ['a', 'b'],
      terms: [
        ...base,
        term({ name: 'A', kind: 'transient', fixed: 100, fromPhase: 0, toPhase: 0 }),
        term({ name: 'B', kind: 'transient', fixed: 100, fromPhase: 0, toPhase: 1 }),
      ],
    });
    const tiny = request({ width: 1, height: 1, encodedBytes: 0 });
    const a = planned(planDecodePeak(tiny, disjoint));
    expect([a.finalBytes, a.peakBytes, a.peakExtraBytes]).toEqual([4, 104, 100]);
    const b = planned(planDecodePeak(tiny, overlapping));
    expect([b.finalBytes, b.peakBytes, b.peakExtraBytes]).toEqual([4, 200, 196]);
  });
});

describe('refusals are distinct and never a zero cost', () => {
  const none = (outcome: ReturnType<typeof planDecodePeak>) => {
    expect('finalBytes' in outcome).toBe(false);
    expect('peakExtraBytes' in outcome).toBe(false);
  };

  it('an unqualified profile, or a measured one with no measurement reference, is an unknown cost', () => {
    const a = planDecodePeak(request(), profile({ qualification: 'unqualified' }));
    expect(a.kind).toBe('unqualified');
    none(a);
    expect(planDecodePeak(request(), profile({ measurementRef: '' })).kind).toBe('unqualified');
  });

  it('a request of another format than the profile is unsupported', () => {
    const a = planDecodePeak(request({ format: 'jpeg' }), profile());
    expect(a.kind).toBe('unsupported');
    none(a);
  });

  it('animated and unknown-animation are refused unless the profile qualifies animation', () => {
    expect(planDecodePeak(request({ animated: true }), profile()).kind).toBe('animated');
    expect(planDecodePeak(request({ animated: 'unknown' }), profile()).kind).toBe('animated');
    expect(planDecodePeak(request({ animated: true }), profile({ qualifiesAnimated: true })).kind).toBe('planned');
    expect(planDecodePeak(request({ animated: true }), profile({ qualifiesAnimated: false })).kind).toBe('animated');
  });

  it.each([
    ['zero width', { width: 0 }],
    ['zero height', { height: 0 }],
    ['negative width', { width: -1 }],
    ['fractional height', { height: 1.5 }],
    ['NaN width', { width: Number.NaN }],
    ['infinite height', { height: Number.POSITIVE_INFINITY }],
    ['negative encoded size', { encodedBytes: -1 }],
    ['fractional encoded size', { encodedBytes: 0.5 }],
    ['unsafe encoded size', { encodedBytes: 2 ** 53 }],
  ] as const)('wrong dimensions: %s is invalid input', (_name, over) => {
    const outcome = planDecodePeak(request(over), profile());
    expect(outcome.kind).toBe('invalid-input');
    none(outcome);
  });

  it('a raster whose byte size is not a safe integer is invalid input (2^26 x 2^26)', () => {
    expect(planDecodePeak(request({ width: 2 ** 26, height: 2 ** 26 }), profile()).kind).toBe('invalid-input');
  });

  it('a multiplier that overflows the product, or the sum, is an invalid profile, not a wrapped number', () => {
    const huge = profile({
      terms: [
        ...PNG_TERMS,
        term({ name: 'huge', kind: 'transient', perPixel: Number.MAX_SAFE_INTEGER, fromPhase: 1, toPhase: 1 }),
      ],
    });
    expect(planDecodePeak(request(), huge).kind).toBe('invalid-profile');
    const sum = profile({
      terms: [
        ...PNG_TERMS,
        term({ name: 'a', kind: 'transient', fixed: Number.MAX_SAFE_INTEGER, fromPhase: 1, toPhase: 1 }),
        term({ name: 'b', kind: 'transient', fixed: 1, fromPhase: 1, toPhase: 1 }),
      ],
    });
    expect(planDecodePeak(request(), sum).kind).toBe('invalid-profile');
  });

  it('a profile that retains less than the RGBA8 floor is refused rather than believed', () => {
    const light = profile({
      terms: PNG_TERMS.map((t) => (t.kind === 'retained' ? { ...t, perPixel: 3 } : t)),
    });
    const outcome = planDecodePeak(request(), light);
    expect(outcome.kind).toBe('invalid-profile');
    expect(outcome.kind === 'invalid-profile' && outcome.detail).toMatch(/floor/);
  });

  it.each([
    ['no phases', { phases: [] }],
    ['no terms', { terms: [] }],
    [
      'a term phase past the last',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', fromPhase: 0, toPhase: 9 })] },
    ],
    [
      'a term ending exactly one past the last phase',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', identity: 'x', fromPhase: 0, toPhase: 4 })] },
    ],
    [
      'a term starting before the first phase',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', identity: 'x', fromPhase: -1, toPhase: 0 })] },
    ],
    [
      'a term whose end precedes its start',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', fromPhase: 2, toPhase: 1 })] },
    ],
    [
      'a negative multiplier',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', fixed: -1, fromPhase: 0, toPhase: 0 })] },
    ],
    [
      'a negative per-pixel multiplier',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', perPixel: -1, fromPhase: 0, toPhase: 0 })] },
    ],
    [
      'a negative per-encoded-byte multiplier (it would understate the phase)',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', perEncodedByte: -1, fromPhase: 0, toPhase: 0 })] },
    ],
    [
      'a fractional per-encoded-byte multiplier',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', perEncodedByte: 0.5, fromPhase: 0, toPhase: 0 })] },
    ],
    [
      'an unsafe per-encoded-byte multiplier',
      {
        terms: [
          ...PNG_TERMS,
          term({ name: 'x', kind: 'transient', perEncodedByte: 2 ** 53, fromPhase: 0, toPhase: 0 }),
        ],
      },
    ],
    [
      'a fractional multiplier',
      { terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', perPixel: 0.5, fromPhase: 0, toPhase: 0 })] },
    ],
    [
      'a retained term that ends before the last phase',
      { terms: PNG_TERMS.map((t) => (t.name === 'adopted' ? { ...t, fromPhase: 2, toPhase: 2 } : t)) },
    ],
    [
      'one identity charged two different sizes in a phase',
      { terms: PNG_TERMS.map((t) => (t.name === 'adopted' ? { ...t, perPixel: 5 } : t)) },
    ],
  ] as const)('an invalid profile is refused: %s', (_name, over) => {
    expect(planDecodePeak(request(), profile(over as Partial<DecodeProfile>)).kind).toBe('invalid-profile');
  });

  it.each([
    ['a fractional start', { fromPhase: 0.5, toPhase: 1 }],
    ['a fractional end', { fromPhase: 0, toPhase: 1.5 }],
    ['a NaN start', { fromPhase: Number.NaN, toPhase: 1 }],
    ['a NaN end', { fromPhase: 0, toPhase: Number.NaN }],
    ['an infinite end', { fromPhase: 0, toPhase: Number.POSITIVE_INFINITY }],
  ] as const)('a term phase index must be a whole number in range: %s', (_name, indexes) => {
    const outcome = planDecodePeak(
      request(),
      profile({ terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', fixed: 5, ...indexes })] })
    );
    expect(outcome).toMatchObject({
      kind: 'invalid-profile',
      detail: expect.stringMatching(/term x: phases .* not within/),
    });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', {}],
    ['an array of one string', ['run-0']],
    ['an object with no prototype', Object.create(null)],
  ])('a measurement reference that is %s is unqualified, not a TypeError from trim()', (_name, measurementRef) => {
    const outcome = planDecodePeak(request(), { ...profile(), measurementRef } as unknown as DecodeProfile);
    expect(outcome.kind).toBe('unqualified');
  });
});

describe('the checks run in the documented order, so a refusal names the first thing wrong', () => {
  const asRequest = (value: unknown) => value as DecodeRequest;
  const unqualified = profile({ qualification: 'unqualified' });
  // A request with every request-side fault at once, against a profile with every profile-side fault at once.
  const huge = term({ name: 'huge', kind: 'transient', perPixel: Number.MAX_SAFE_INTEGER, fromPhase: 1, toPhase: 1 });
  const bogusKind = { ...term({ name: 'bogus', kind: 'transient', fromPhase: 0, toPhase: 0 }), kind: 'bogus' };

  it.each([
    [
      'the format beats everything below it',
      request({ format: 'jpeg', animated: true, width: 0 }),
      { ...unqualified, phases: [] },
      'unsupported',
      /format/,
    ],
    ['qualification beats animation', request({ animated: true }), unqualified, 'unqualified', /measured/],
    [
      'qualification beats a bad animated value',
      asRequest({ ...request(), animated: 'no' }),
      unqualified,
      'unqualified',
      /measured/,
    ],
    ['qualification beats a bad dimension', request({ width: 0 }), unqualified, 'unqualified', /measured/],
    ['qualification beats a bad encoded size', request({ encodedBytes: -1 }), unqualified, 'unqualified', /measured/],
    [
      'animation beats a bad dimension',
      request({ animated: true, width: 0 }),
      profile(),
      'animated',
      /animated is true/,
    ],
    [
      'animation beats a bad encoded size',
      request({ animated: 'unknown', encodedBytes: -1 }),
      profile(),
      'animated',
      /animated is unknown/,
    ],
    [
      'a bad animated value beats a bad dimension',
      asRequest({ ...request(), animated: 'no', width: 0 }),
      profile(),
      'invalid-input',
      /animated/,
    ],
    [
      'a bad dimension beats a malformed profile',
      request({ width: 0 }),
      profile({ phases: [] }),
      'invalid-input',
      /width/,
    ],
    [
      'a bad encoded size beats a malformed profile',
      request({ encodedBytes: -1 }),
      profile({ terms: [] }),
      'invalid-input',
      /encodedBytes/,
    ],
    [
      'the phase list is judged before the terms',
      request(),
      profile({ phases: [], terms: [] }),
      'invalid-profile',
      /phases/,
    ],
    [
      'the shape of every term is judged before the arithmetic of any',
      request(),
      profile({ terms: [...PNG_TERMS, huge, bogusKind as unknown as DecodeTerm] }),
      'invalid-profile',
      /term bogus: kind/,
    ],
  ] as const)('%s', (_name, req, prof, kind, detail) => {
    expect(planDecodePeak(req, prof)).toMatchObject({ kind, detail: expect.stringMatching(detail) });
  });
});

describe('malformed untyped input is a refusal, never a throw', () => {
  const asRequest = (value: unknown) => value as DecodeRequest;
  const asProfile = (value: unknown) => value as DecodeProfile;

  it.each([
    ['a null request', null, profile(), 'invalid-input'],
    ['a string request', 'png', profile(), 'invalid-input'],
    ['a null profile', request(), null, 'invalid-profile'],
    ['an undefined request format', { ...request(), format: undefined }, profile(), 'invalid-input'],
    ['an empty profile format', request({ format: '' }), { ...profile(), format: '' }, 'invalid-input'],
    [
      'both formats undefined (equal but not names)',
      { ...request(), format: undefined },
      { ...profile(), format: undefined },
      'invalid-input',
    ],
    ['a non-boolean animated flag', { ...request(), animated: 'no' }, profile(), 'invalid-input'],
    ['undefined phases', request(), { ...profile(), phases: undefined }, 'invalid-profile'],
    ['phases that are not an array', request(), { ...profile(), phases: 'abc' }, 'invalid-profile'],
    ['an unnamed phase', request(), { ...profile(), phases: ['read', '', 'stage', 'adopt'] }, 'invalid-profile'],
    ['undefined terms', request(), { ...profile(), terms: undefined }, 'invalid-profile'],
    ['terms that are not an array', request(), { ...profile(), terms: new Set(PNG_TERMS) }, 'invalid-profile'],
    ['a null term', request(), { ...profile(), terms: [...PNG_TERMS, null] }, 'invalid-profile'],
    ['a nameless term', request(), { ...profile(), terms: [...PNG_TERMS, { kind: 'transient' }] }, 'invalid-profile'],
    [
      'a misspelt kind that would be read as transient',
      request(),
      { ...profile(), terms: PNG_TERMS.map((t) => (t.name === 'bitmap' ? { ...t, kind: 'Retained' } : t)) },
      'invalid-profile',
    ],
    [
      'a null identity',
      request(),
      {
        ...profile(),
        terms: [
          ...PNG_TERMS,
          term({ name: 'x', kind: 'transient', fixed: 1, identity: null as never, fromPhase: 0, toPhase: 0 }),
        ],
      },
      'invalid-profile',
    ],
    [
      'an empty identity',
      request(),
      {
        ...profile(),
        terms: [...PNG_TERMS, term({ name: 'x', kind: 'transient', fixed: 1, identity: '', fromPhase: 0, toPhase: 0 })],
      },
      'invalid-profile',
    ],
  ] as const)('%s', (_name, req, prof, kind) => {
    expect(planDecodePeak(asRequest(req), asProfile(prof)).kind).toBe(kind);
  });

  const noPrototype = Object.create(null) as unknown;
  const hostileToString = {
    toString() {
      throw new Error('no string form');
    },
  };

  it.each([
    ['a Symbol', Symbol('s')],
    ['an object with no prototype', noPrototype],
    ['an object whose toString throws', hostileToString],
  ])('%s as a term phase index is a refusal that names the term, not a TypeError', (_name, value) => {
    for (const indexes of [{ fromPhase: value }, { toPhase: value }, { fromPhase: value, toPhase: value }]) {
      const outcome = planDecodePeak(
        request(),
        asProfile({
          ...profile(),
          terms: [
            ...PNG_TERMS,
            { ...term({ name: 'x', kind: 'transient', fixed: 1, fromPhase: 0, toPhase: 0 }), ...indexes },
          ],
        })
      );
      expect(outcome).toMatchObject({ kind: 'invalid-profile', detail: expect.stringMatching(/^term x: phases /) });
    }
  });

  it.each([
    ['a Symbol', Symbol('s')],
    ['an object with no prototype', noPrototype],
    ['an object whose toString throws', hostileToString],
  ])('%s as the encoded size, the width or the height is a refusal, not a TypeError', (_name, value) => {
    expect(planDecodePeak(asRequest({ ...request(), encodedBytes: value }), profile())).toMatchObject({
      kind: 'invalid-input',
      detail: expect.stringMatching(/^encodedBytes must be/),
    });
    expect(planDecodePeak(asRequest({ ...request(), width: value }), profile())).toMatchObject({
      kind: 'invalid-input',
      detail: expect.stringMatching(/^width must be/),
    });
    expect(planDecodePeak(asRequest({ ...request(), height: value }), profile())).toMatchObject({
      kind: 'invalid-input',
      detail: expect.stringMatching(/^height must be/),
    });
  });

  it('a whitespace-only measurement reference is not a measurement', () => {
    expect(planDecodePeak(request(), profile({ measurementRef: '   ' })).kind).toBe('unqualified');
  });

  it('a very large phase array is planned or refused, not a RangeError from a spread', () => {
    const phases = Array.from({ length: 200_000 }, (_, n) => `p${n}`);
    const outcome = planDecodePeak(
      request({ width: 1, height: 1, encodedBytes: 0 }),
      profile({
        phases,
        terms: [term({ name: 'raster', kind: 'retained', perPixel: 4, fromPhase: 199_999, toPhase: 199_999 })],
      })
    );
    expect(outcome.kind).toBe('planned');
  });
});

describe('identity sharing', () => {
  it('a transient and a retained term with one identity and one size are charged once where both are live', () => {
    const shared = profile({
      phases: ['a', 'b'],
      terms: [
        term({ name: 'bitmap', kind: 'transient', perPixel: 4, identity: 'px', fromPhase: 0, toPhase: 1 }),
        term({ name: 'raster', kind: 'retained', perPixel: 4, identity: 'px', fromPhase: 1, toPhase: 1 }),
      ],
    });
    const plan = planned(planDecodePeak(request({ width: 10, height: 10, encodedBytes: 0 }), shared));
    // 100 px: phase a 400 (bitmap), phase b 400 (one backing). Retained 400, peak 400, nothing extra.
    expect([plan.finalBytes, plan.peakBytes, plan.peakExtraBytes]).toEqual([400, 400, 0]);
  });

  it('one identity in DIFFERENT phases is not merged: each phase has its own charge', () => {
    const split = profile({
      phases: ['a', 'b'],
      terms: [
        term({ name: 'early', kind: 'transient', fixed: 50, identity: 'buf', fromPhase: 0, toPhase: 0 }),
        term({ name: 'late', kind: 'transient', fixed: 50, identity: 'buf', fromPhase: 1, toPhase: 1 }),
        term({ name: 'raster', kind: 'retained', perPixel: 4, fromPhase: 1, toPhase: 1 }),
      ],
    });
    const plan = planned(planDecodePeak(request({ width: 1, height: 1, encodedBytes: 0 }), split));
    expect(plan.phases.map((p) => p.bytes)).toEqual([50, 54]);
  });

  it('seeded: sharing one identity between random same-size terms equals the BigInt reference with those terms merged', () => {
    let state = 0x1d3a7;
    const next = (bound: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % bound;
    };
    for (let i = 0; i < 200; i += 1) {
      const phaseCount = 2 + next(3);
      const size = 1 + next(900);
      const raster = term({
        name: 'raster',
        kind: 'retained',
        perPixel: 4,
        fromPhase: phaseCount - 1,
        toPhase: phaseCount - 1,
      });
      const terms: DecodeTerm[] = [raster];
      const live: number[][] = Array.from({ length: phaseCount }, () => []);
      const shared = 1 + next(3);
      for (let k = 0; k < shared; k += 1) {
        const from = next(phaseCount);
        const to = from + next(phaseCount - from);
        terms.push(
          term({ name: `s${k}`, kind: 'transient', fixed: size, identity: 'one', fromPhase: from, toPhase: to })
        );
        for (let ph = from; ph <= to; ph += 1) live[ph]!.push(k);
      }
      const plan = planned(
        planDecodePeak(
          request({ width: 1, height: 1, encodedBytes: 0 }),
          profile({ phases: Array.from({ length: phaseCount }, (_, n) => `p${n}`), terms })
        )
      );
      // Reference: a phase holds `size` once if any shared term is live in it, plus the 4-byte raster in the last.
      const expected = live.map((ids, ph) => (ids.length > 0 ? size : 0) + (ph === phaseCount - 1 ? 4 : 0));
      expect({ i, phases: plan.phases.map((p) => p.bytes) }).toEqual({ i, phases: expected });
    }
  });
});

describe('exact capacity against the existing ledger', () => {
  const PEAK = 160_001_000;
  const big = () =>
    planned(planDecodePeak(request({ width: 5000, height: 5000, encodedBytes: 10_000_000 }), profile()));

  it('a budget of exactly the peak admits it; one byte less refuses with the exact numbers', () => {
    const plan = big();
    const at = new WorkspaceMemoryLedger(PEAK).tryReserve(plan.finalBytes, plan.peakExtraBytes);
    expect(at.ok).toBe(true);
    const under = new WorkspaceMemoryLedger(PEAK - 1).tryReserve(plan.finalBytes, plan.peakExtraBytes);
    expect(under).toMatchObject({ ok: false, code: 'over-budget', needed: PEAK, available: PEAK - 1 });
  });

  it('two admissions with room for one: the second is refused until the first is drained', () => {
    const plan = planned(planDecodePeak(request(), profile()));
    const ledger = new WorkspaceMemoryLedger(plan.peakBytes + 1000);
    const first = ledger.tryReserve(plan.finalBytes, plan.peakExtraBytes);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(ledger.tryReserve(plan.finalBytes, plan.peakExtraBytes)).toMatchObject({
      ok: false,
      code: 'over-budget',
      needed: plan.peakBytes,
      available: 1000,
    });

    // Cancelling does not give anything back: the decode may still be holding it.
    first.reservation.cancel();
    expect(ledger.snapshot().availableBytes).toBe(1000);
    expect(ledger.tryReserve(plan.finalBytes, plan.peakExtraBytes).ok).toBe(false);
    expect(ledger.snapshot().cancelledBytes).toBe(plan.peakBytes);

    // Only the drain does, headroom included.
    first.reservation.drain();
    expect(ledger.snapshot().availableBytes).toBe(plan.peakBytes + 1000);
    expect(ledger.tryReserve(plan.finalBytes, plan.peakExtraBytes).ok).toBe(true);
    ledger.assertConsistent();
  });

  it('materializing returns exactly the planned headroom, leaving the final bytes live', () => {
    const plan = planned(planDecodePeak(request(), profile()));
    const ledger = new WorkspaceMemoryLedger(plan.peakBytes);
    const reserved = ledger.tryReserve(plan.finalBytes, plan.peakExtraBytes);
    if (!reserved.ok) throw new Error('expected a reservation');
    reserved.reservation.materialize('doc-1');
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: plan.finalBytes,
      headroomBytes: 0,
      availableBytes: plan.peakExtraBytes,
    });
  });
});

describe('seeded comparison against an independent BigInt reference', () => {
  /** A tiny deterministic generator, so a failure reproduces from the seed alone. */
  const lcg = (seed: number) => {
    let state = seed >>> 0;
    return (bound: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % bound;
    };
  };

  /** Phase sums with no identity sharing, by a different route: BigInt, phase-major, instead of term-major. */
  const reference = (r: DecodeRequest, p: DecodeProfile): { peak: bigint; final: bigint } => {
    const pixels = BigInt(r.width) * BigInt(r.height);
    const bytes = (t: DecodeTerm) =>
      BigInt(t.perPixel) * pixels + BigInt(t.perEncodedByte) * BigInt(r.encodedBytes) + BigInt(t.fixed);
    let peak = 0n;
    for (let phase = 0; phase < p.phases.length; phase += 1) {
      let total = 0n;
      for (const t of p.terms) if (t.fromPhase <= phase && phase <= t.toPhase) total += bytes(t);
      if (total > peak) peak = total;
    }
    let final = 0n;
    for (const t of p.terms) if (t.kind === 'retained') final += bytes(t);
    return { peak, final };
  };

  it('300 random valid profiles and requests agree with the reference on final, peak and extra', () => {
    const next = lcg(0xdec0de);
    for (let i = 0; i < 300; i += 1) {
      const phaseCount = 1 + next(5);
      const terms: DecodeTerm[] = [
        // The retained raster always meets the floor (4 B/pixel) and reaches the last phase.
        term({
          name: 'raster',
          kind: 'retained',
          perPixel: 4 + next(3),
          fixed: next(500),
          fromPhase: next(phaseCount),
          toPhase: phaseCount - 1,
        }),
      ];
      const extra = next(5);
      for (let k = 0; k < extra; k += 1) {
        const from = next(phaseCount);
        terms.push(
          term({
            name: `t${k}`,
            kind: 'transient',
            perPixel: next(9),
            perEncodedByte: next(3),
            fixed: next(2000),
            fromPhase: from,
            toPhase: from + next(phaseCount - from),
          })
        );
      }
      const p = profile({ phases: Array.from({ length: phaseCount }, (_, n) => `p${n}`), terms });
      const r = request({ width: 1 + next(300), height: 1 + next(300), encodedBytes: next(100_000) });
      const plan = planned(planDecodePeak(r, p));
      const ref = reference(r, p);
      expect({ i, peak: BigInt(plan.peakBytes) }).toEqual({ i, peak: ref.peak });
      expect({ i, final: BigInt(plan.finalBytes) }).toEqual({ i, final: ref.final });
      expect(BigInt(plan.peakExtraBytes)).toBe(ref.peak - ref.final);
    }
  });

  it('refuses, never throws, when the profile has a throwing accessor (PEWORK-299)', () => {
    const hostile = profile();
    Object.defineProperty(hostile, 'phases', {
      get() {
        throw new Error('hostile getter');
      },
    });
    const outcome = planDecodePeak(request(), hostile);
    expect(outcome.kind).toBe('invalid-profile');
  });
});
