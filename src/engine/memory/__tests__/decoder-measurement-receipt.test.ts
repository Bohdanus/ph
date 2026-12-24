import { describe, expect, it } from 'vitest';

import { planDecodePeak, type DecodeProfile } from '../decode-peak-plan.ts';
import { makeSyntheticPng } from '../decoder-qualification-fixture.ts';
import {
  RECEIPT_SCHEMA,
  ReceiptValidationError,
  buildSyntheticFixtureProof,
  parseReceipt,
  serializeReceipt,
  toDecodeRequest,
  validateReceipt,
  type ReceiptErrorCode,
} from '../decoder-measurement-receipt.ts';
import { preflightPngHeader } from '../png-open-preflight.ts';

const PROVENANCE = {
  tool: 'decoder-qualification-harness/test',
  runId: 'run-0001',
  collectedAt: '2026-12-13T09:30:00.000Z',
};

const REAL_FIXTURE = makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' });

/** A valid measurement of a REAL generated fixture: 12 x 9 px (floor 12*9*4 = 432), 2 phases, 2 metrics, 2 repetitions. */
const measurement = (): Record<string, unknown> => ({
  schema: RECEIPT_SCHEMA,
  kind: 'browser-measurement',
  fixture: {
    fixtureId: REAL_FIXTURE.fixtureId,
    format: 'png',
    width: 12,
    height: 9,
    encodedBytes: REAL_FIXTURE.encodedBytes,
    rgba8FloorBytes: 432,
    fingerprint: REAL_FIXTURE.fingerprint,
  },
  environment: {
    browser: { name: 'chromium', version: '131.0.0.0' },
    build: 'ph-test-build-1',
    backend: 'webgl2',
    decoderPath: 'createImageBitmap',
  },
  phases: [
    { name: 'read', startMarker: 'fetch-start', endMarker: 'bytes-in-hand' },
    { name: 'decode', startMarker: 'bytes-in-hand', endMarker: 'bitmap-ready' },
  ],
  metrics: [
    { name: 'resident', scope: 'process', unit: 'bytes', source: 'performance.measureUserAgentSpecificMemory' },
    { name: 'heap', scope: 'js-heap', unit: 'bytes', source: 'performance.memory.usedJSHeapSize' },
  ],
  repetitions: 2,
  runs: [1, 2].map((run) => ({
    run,
    observations: [
      { phase: 'read', metric: 'resident', value: 1000 * run },
      { phase: 'read', metric: 'heap', value: 100 },
      { phase: 'decode', metric: 'resident', value: 5000 * run },
      { phase: 'decode', metric: 'heap', value: null, unobservable: 'heap not exposed in this context' },
    ],
  })),
  unobserved: [{ allocation: 'GPU upload copy', reason: 'no GPU counter available' }],
  claims: { browserPeak: false },
  provenance: PROVENANCE,
});

const mutated = (change: (r: any) => void): unknown => {
  const r = structuredClone(measurement());
  change(r);
  return r;
};

const codes = (value: unknown): ReceiptErrorCode[] => {
  const result = validateReceipt(value);
  return result.ok ? [] : result.errors.map((e) => e.code);
};

describe('a well-formed receipt', () => {
  it('is accepted, including an unobservable cell with its reason and a measured ZERO', () => {
    expect(validateReceipt(measurement())).toMatchObject({ ok: true });
    expect(validateReceipt(mutated((r) => (r.runs[0].observations[1].value = 0)))).toMatchObject({ ok: true });
  });

  it('serializes canonically: sorted keys, trailing newline, identical bytes whatever the key order, and round-trips', () => {
    const a = serializeReceipt(measurement());
    const shuffled = JSON.parse(JSON.stringify(measurement()));
    const reordered = Object.fromEntries(Object.entries(shuffled).reverse());
    expect(serializeReceipt(reordered)).toBe(a);
    expect(a.endsWith('}\n')).toBe(true);
    expect(a.indexOf('"claims"')).toBeLessThan(a.indexOf('"environment"'));
    expect(a.indexOf('"environment"')).toBeLessThan(a.indexOf('"fixture"'));
    const back = parseReceipt(a);
    expect(back.ok && back.receipt).toEqual(JSON.parse(a));
    expect(serializeReceipt(JSON.parse(a))).toBe(a);
  });

  it('serializing an invalid receipt throws with every error, and nothing is written', () => {
    expect(() => serializeReceipt(mutated((r) => (r.repetitions = 5)))).toThrow(ReceiptValidationError);
  });
});

describe('fail closed: unknown is never zero', () => {
  const bad: [string, (r: any) => void, ReceiptErrorCode][] = [
    ['a missing value', (r) => delete r.runs[0].observations[0].value, 'missing'],
    ['an undefined value', (r) => (r.runs[0].observations[0].value = undefined), 'missing'],
    ['NaN', (r) => (r.runs[0].observations[0].value = Number.NaN), 'range'],
    ['Infinity', (r) => (r.runs[0].observations[0].value = Number.POSITIVE_INFINITY), 'range'],
    ['a negative value', (r) => (r.runs[0].observations[0].value = -1), 'range'],
    ['a fractional value', (r) => (r.runs[0].observations[0].value = 1.5), 'range'],
    ['a string value', (r) => (r.runs[0].observations[0].value = '12'), 'range'],
    ['an unsafe integer', (r) => (r.runs[0].observations[0].value = 2 ** 53), 'range'],
    ['null with no reason', (r) => delete r.runs[0].observations[3].unobservable, 'unobservable-reason'],
    ['null with a blank reason', (r) => (r.runs[0].observations[3].unobservable = '  '), 'unobservable-reason'],
    [
      'a measured cell that also says unobservable',
      (r) => (r.runs[0].observations[0].unobservable = 'why'),
      'unobservable-reason',
    ],
    ['a missing cell', (r) => r.runs[1].observations.pop(), 'incomplete'],
    [
      'an extra cell',
      (r) => r.runs[1].observations.push({ phase: 'read', metric: 'resident', value: 1 }),
      'incomplete',
    ],
    ['cells out of canonical order', (r) => r.runs[0].observations.reverse(), 'order'],
    ['an undeclared phase', (r) => (r.runs[0].observations[0].phase = 'upload'), 'mismatch'],
    ['an undeclared metric', (r) => (r.runs[0].observations[0].metric = 'gpu'), 'mismatch'],
    ['a duplicate phase name', (r) => (r.phases[1].name = 'read'), 'duplicate'],
    ['a duplicate metric name', (r) => (r.metrics[1].name = 'resident'), 'duplicate'],
    ['phases that are not contiguous', (r) => (r.phases[1].startMarker = 'elsewhere'), 'order'],
    ['run numbering that skips', (r) => (r.runs[1].run = 3), 'order'],
    ['repetitions that disagree with the runs', (r) => (r.repetitions = 3), 'mismatch'],
    ['no environment on a measurement', (r) => (r.environment = null), 'kind-rule'],
    ['an empty browser version', (r) => (r.environment.browser.version = ''), 'type'],
    ['a missing backend', (r) => delete r.environment.backend, 'missing'],
    ['a missing decoder path', (r) => delete r.environment.decoderPath, 'missing'],
    ['a missing unobserved list', (r) => delete r.unobserved, 'missing'],
    ['an unobserved entry without a reason', (r) => (r.unobserved[0].reason = ''), 'type'],
    ['an unknown top-level key', (r) => (r.extra = 1), 'unknown-key'],
    ['an unknown nested key', (r) => (r.fixture.extra = 1), 'unknown-key'],
    ['a wrong schema', (r) => (r.schema = 'ph.other/1'), 'schema'],
    ['an unknown kind', (r) => (r.kind = 'estimate'), 'type'],
    ['zero repetitions on a measurement', (r) => ((r.repetitions = 0), (r.runs = [])), 'kind-rule'],
    [
      'no metrics on a measurement',
      (r) => (
        (r.metrics = []),
        (r.runs = [
          { run: 1, observations: [] },
          { run: 2, observations: [] },
        ])
      ),
      'kind-rule',
    ],
    ['a non-UTC provenance time', (r) => (r.provenance.collectedAt = '2026-12-13'), 'type'],
    [
      'a provenance time that does not round-trip',
      (r) => (r.provenance.collectedAt = '2026-02-31T00:00:00.000Z'),
      'type',
    ],
    ['a missing tool', (r) => delete r.provenance.tool, 'missing'],
    ['a bad fingerprint', (r) => (r.fixture.fingerprint = 'XYZ'), 'type'],
    ['an upper-case fingerprint', (r) => (r.fixture.fingerprint = 'ABCDEF0123456789'), 'type'],
    ['a 15-digit fingerprint', (r) => (r.fixture.fingerprint = 'abcdef012345678'), 'type'],
    ['a 17-digit fingerprint', (r) => (r.fixture.fingerprint = 'abcdef01234567890'), 'type'],
    ['a non-png format', (r) => (r.fixture.format = 'jpeg'), 'type'],
    ['an unsupported unit', (r) => (r.metrics[0].unit = 'kilobytes'), 'type'],
    ['an unknown metric scope', (r) => (r.metrics[0].scope = 'kernel'), 'type'],
  ];
  it.each(bad)('%s is refused', (_name, change, code) => {
    expect(codes(mutated(change))).toContain(code);
  });

  it.each([[null], [[]], ['receipt'], [42], [undefined]])('a non-object (%j) is refused', (value) => {
    expect(codes(value)).toEqual(['not-object']);
  });

  it('parseReceipt never throws: broken JSON and valid-but-wrong JSON are both refusals', () => {
    expect(parseReceipt('{nope').ok).toBe(false);
    expect(parseReceipt('[]').ok).toBe(false);
    expect(parseReceipt('{nope')).toMatchObject({ ok: false, errors: [{ code: 'json' }] });
  });
});

describe('the RGBA8 floor is recomputed, not trusted', () => {
  it('a stated floor that is not width x height x 4 is refused with both numbers', () => {
    const result = validateReceipt(mutated((r) => (r.fixture.rgba8FloorBytes = 431)));
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.errors.find((e) => e.code === 'mismatch')?.message).toMatch(/432.*431/);
  });

  it('a stated floor ABOVE width x height x 4 is refused too, not only one that is too small', () => {
    const result = validateReceipt(mutated((r) => (r.fixture.rgba8FloorBytes = 433)));
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.errors.find((e) => e.code === 'mismatch')?.message).toMatch(/432.*433/);
  });

  it('a floor that is width x height x 4 for the wrong dimensions is also refused', () => {
    expect(codes(mutated((r) => (r.fixture.width = 13)))).toContain('mismatch'); // 13 x 9 x 4 = 468
  });

  it.each([
    ['zero width', { width: 0 }],
    ['fractional height', { height: 9.5 }],
    ['a floor below one pixel', { rgba8FloorBytes: 0 }],
    ['zero encoded bytes', { encodedBytes: 0 }],
  ])('%s', (_name, patch) => {
    expect(codes(mutated((r) => Object.assign(r.fixture, patch))).length).toBeGreaterThan(0);
  });

  it('a raster whose byte size overflows is refused, not wrapped', () => {
    expect(
      codes(mutated((r) => Object.assign(r.fixture, { width: 2 ** 26, height: 2 ** 26, rgba8FloorBytes: 2 ** 53 })))
    ).toContain('range');
  });
});

describe('a JS heap number is not a browser peak', () => {
  it('browserPeak is accepted only with a process metric observed in every run and phase', () => {
    expect(validateReceipt(mutated((r) => (r.claims.browserPeak = true))).ok).toBe(true);
  });

  it('is refused when the only metric is a heap number', () => {
    const heapOnly = mutated((r) => {
      r.metrics = [r.metrics[1]];
      r.runs.forEach((run: any) => (run.observations = run.observations.filter((o: any) => o.metric === 'heap')));
      r.runs.forEach((run: any) => ((run.observations[1].value = 7), delete run.observations[1].unobservable));
      r.claims.browserPeak = true;
    });
    expect(codes(heapOnly)).toEqual(['claim']);
  });

  it('is refused when the process metric is unobservable in ONE cell', () => {
    expect(
      codes(
        mutated((r) => {
          r.runs[1].observations[2].value = null;
          r.runs[1].observations[2].unobservable = 'counter unavailable in this run';
          r.claims.browserPeak = true;
        })
      )
    ).toEqual(['claim']);
  });

  it('the same receipt without the claim is fine (an unobservable cell is data, not an error)', () => {
    expect(
      validateReceipt(
        mutated((r) => {
          r.runs[1].observations[2].value = null;
          r.runs[1].observations[2].unobservable = 'counter unavailable in this run';
        })
      ).ok
    ).toBe(true);
  });
});

describe('a synthetic fixture proof is not a measurement', () => {
  const fixture = makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' });
  const proof = () => JSON.parse(JSON.stringify(buildSyntheticFixtureProof(fixture, PROVENANCE)));

  it('is valid, carries no environment, observations or claim, and its floor matches the existing preflight', () => {
    const built = proof();
    expect(validateReceipt(built).ok).toBe(true);
    expect(built.environment).toBeNull();
    expect(built.runs).toEqual([]);
    expect(built.claims.browserPeak).toBe(false);
    const header = preflightPngHeader(fixture.bytes);
    expect(header).toMatchObject({ kind: 'png', width: 12, height: 9 });
    expect(built.fixture.rgba8FloorBytes).toBe(header.kind === 'png' ? header.rgba8Bytes : -1);
    expect(built.fixture.rgba8FloorBytes).toBe(432); // by hand
    expect(built.fixture.encodedBytes).toBe(fixture.bytes.length);
  });

  it('serialization is deterministic for the same fixture and provenance', () => {
    expect(serializeReceipt(proof())).toBe(
      serializeReceipt(
        buildSyntheticFixtureProof(makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' }), PROVENANCE)
      )
    );
  });

  const claims: [string, (r: any) => void, ReceiptErrorCode][] = [
    [
      'an environment',
      (r) => {
        r.environment = measurement().environment;
      },
      'kind-rule',
    ],
    [
      'observations',
      (r) => {
        r.runs = [{ run: 1, observations: [] }];
      },
      'kind-rule',
    ],
    [
      'repetitions',
      (r) => {
        r.repetitions = 1;
      },
      'kind-rule',
    ],
    [
      'declared metrics',
      (r) => {
        r.metrics = [{ name: 'heap', scope: 'js-heap', unit: 'bytes', source: 's' }];
      },
      'kind-rule',
    ],
    [
      'a browser-peak claim',
      (r) => {
        r.claims.browserPeak = true;
      },
      'claim',
    ],
  ];
  it.each(claims)('claiming %s is refused', (_name, change, code) => {
    const r = proof();
    change(r);
    expect(codes(r)).toContain(code);
  });

  it('re-labelling a measurement as a fixture proof (numbers and all) is refused', () => {
    expect(codes(mutated((r) => (r.kind = 'synthetic-fixture-proof')))).toContain('kind-rule');
  });
});

describe('the receipt feeds the planner request, and an unqualified profile still plans nothing', () => {
  it('toDecodeRequest carries the fixture facts, and planDecodePeak refuses an unqualified profile without a cost', () => {
    const receipt = validateReceipt(measurement());
    if (!receipt.ok) throw new Error('expected a valid receipt');
    const request = toDecodeRequest(receipt.receipt.fixture);
    expect(request).toEqual({
      format: 'png',
      width: 12,
      height: 9,
      encodedBytes: REAL_FIXTURE.bytes.length,
      animated: false,
    });
    const profile: DecodeProfile = {
      format: 'png',
      qualification: 'unqualified',
      measurementRef: '',
      phases: ['a'],
      terms: [],
    };
    const outcome = planDecodePeak(request, profile);
    expect(outcome.kind).toBe('unqualified');
    expect('finalBytes' in outcome).toBe(false);
  });
});

describe('hostile and odd input: never a throw, never a hang, never an accepted hole', () => {
  const base = () => structuredClone(measurement()) as any;

  it('a hole in runs, observations, phases or any array is refused (sparse arrays used to skip every check)', () => {
    const holeRuns = base();
    holeRuns.runs = new Array(2);
    expect(codes(holeRuns)).toEqual(['not-plain']);
    const holeCells = base();
    holeCells.runs[0].observations = new Array(4);
    expect(codes(holeCells)).toEqual(['not-plain']);
    const holePhases = base();
    holePhases.phases = new Array(1);
    holePhases.runs.forEach((run: any) => (run.observations = []));
    expect(codes(holePhases)).toEqual(['not-plain']);
  });

  it('an array of exactly the cap is walked, one more is refused before any walk (the cap is inclusive)', () => {
    const atCap = base();
    atCap.extra = new Array(100_000).fill(null);
    expect(codes(atCap)).toEqual(['unknown-key']);
    const overCap = base();
    overCap.extra = new Array(100_001).fill(null);
    expect(codes(overCap)).toEqual(['not-plain']);
  });

  it('the total node budget is enforced across arrays that are each under the array cap', () => {
    const within = base();
    for (let i = 0; i < 5; i++) within[`extra${i}`] = new Array(100_000).fill(null);
    expect(codes(within)).not.toContain('not-plain');
    const over = base();
    for (let i = 0; i < 11; i++) over[`extra${i}`] = new Array(100_000).fill(null);
    expect(codes(over)).toEqual(['not-plain']);
  });

  it('keeps at most 50 errors however many problems the receipt has', () => {
    const noisy = base();
    for (let i = 0; i < 80; i++) noisy[`unknown${i}`] = i;
    const result = validateReceipt(noisy);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.length).toBe(50);
  });

  it('a huge sparse array is refused at once, without walking it', () => {
    const huge = base();
    huge.runs[0].observations = new Array(2 ** 32 - 1);
    const started = Date.now();
    expect(codes(huge)).toEqual(['not-plain']);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('inherited properties do not count: an object that only inherits its fields is refused', () => {
    expect(codes(Object.create(measurement()))).toEqual(['not-plain']);
    const nested = base();
    nested.fixture = Object.create(measurement().fixture as object);
    expect(codes(nested)).toEqual(['not-plain']);
  });

  const hostile: [string, () => unknown, string][] = [
    [
      'an accessor property',
      () => {
        const r = base();
        Object.defineProperty(r, 'schema', { get: () => RECEIPT_SCHEMA, enumerable: true });
        return r;
      },
      'not-plain',
    ],
    [
      'a throwing getter',
      () => {
        const r = base();
        Object.defineProperty(r, 'schema', {
          get: () => {
            throw new Error('boom');
          },
          enumerable: true,
        });
        return r;
      },
      'not-plain',
    ],
    [
      'a Proxy whose trap throws',
      () =>
        new Proxy(base(), {
          ownKeys: () => {
            throw new Error('trap');
          },
        }),
      'not-plain',
    ],
    [
      'an accessor on an array element',
      () => {
        const r = base();
        Object.defineProperty(r.runs, 0, { get: () => ({}), enumerable: true });
        return r;
      },
      'not-plain',
    ],
    [
      'a symbol key',
      () => {
        const r = base();
        r[Symbol('x')] = 1;
        return r;
      },
      'not-plain',
    ],
    [
      'a non-enumerable property',
      () => {
        const r = base();
        Object.defineProperty(r, 'extra', { value: 1, enumerable: false });
        return r;
      },
      'not-plain',
    ],
    ['a Date as a run', () => ({ ...base(), runs: [new Date()] }), 'not-plain'],
    ['a bigint', () => ({ ...base(), claims: 5n }), 'not-plain'],
    ['a function', () => ({ ...base(), tool: () => 1 }), 'not-plain'],
    ['a symbol value', () => ({ ...base(), tool: Symbol('s') }), 'not-plain'],
    ['a class instance', () => Object.assign(new (class Receipt {})(), base()), 'not-plain'],
  ];
  it.each(hostile)('%s is a refusal, never an exception', (_name, make, code) => {
    const value = make();
    expect(() => validateReceipt(value)).not.toThrow();
    expect(codes(value)).toEqual([code]);
  });

  it('an array longer than the cap is refused whatever it holds', () => {
    const r = base();
    r.runs[0].observations = new Array(100_001).fill({});
    expect(codes(r)).toEqual(['not-plain']);
  });

  it('a cyclic structure and one nested past the depth cap are refused', () => {
    const cyclic: any = base();
    cyclic.self = cyclic;
    expect(codes(cyclic)).toEqual(['not-plain']);
    let deep: any = {};
    const root = deep;
    for (let i = 0; i < 20; i += 1) deep = deep.next = {};
    expect(codes({ ...base(), deep: root })).toEqual(['not-plain']);
  });

  it('a validated receipt is a snapshot: a getter that changes between reads cannot change what is serialized', () => {
    const flip = base();
    let reads = 0;
    Object.defineProperty(flip.runs[0].observations[0], 'value', {
      get: () => (reads++ === 0 ? 5 : -5),
      enumerable: true,
    });
    expect(codes(flip)).toEqual(['not-plain']); // accessors are not read at all
    const live = base();
    const checked = validateReceipt(live);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      live.runs[0].observations[0].value = -5; // mutating the ORIGINAL afterwards does not reach the validated copy
      expect(checked.receipt.runs[0]!.observations[0]!.value).toBe(1000);
    }
  });

  it('a __proto__ key is an ordinary unknown key', () => {
    const polluted = JSON.parse(JSON.stringify(measurement()).replace('{"schema"', '{"__proto__":{"x":1},"schema"'));
    expect(codes(polluted)).toContain('unknown-key');
    expect(({} as any).x).toBeUndefined();
  });

  it('serialize then parse is stable for every receipt that validates', () => {
    for (const receipt of [measurement(), buildSyntheticFixtureProof(REAL_FIXTURE, PROVENANCE)]) {
      const text = serializeReceipt(receipt);
      const back = parseReceipt(text);
      expect(back.ok).toBe(true);
      expect(serializeReceipt(back.ok ? back.receipt : null)).toBe(text);
    }
  });
});

describe('stricter rules the review asked for', () => {
  const m = () => structuredClone(measurement()) as any;

  it.each([
    ['negative zero', (r: any) => (r.runs[0].observations[0].value = -0), 'range'],
    ['an empty unobserved list on a measurement', (r: any) => (r.unobserved = []), 'kind-rule'],
    [
      'a phase whose start and end markers are the same',
      (r: any) => (r.phases[1].endMarker = r.phases[1].startMarker),
      'order',
    ],
    [
      'a padded phase name',
      (r: any) => {
        r.phases[0].name = ' read';
        for (const run of r.runs) {
          run.observations[0].phase = ' read';
          run.observations[1].phase = ' read';
        }
      },
      'type',
    ],
    ['a padded metric name', (r: any) => (r.metrics[0].name = 'resident '), 'type'],
    [
      'a heap source declared as process scope',
      (r: any) => (r.metrics[0].source = 'performance.memory.usedJSHeapSize'),
      'claim',
    ],
  ] as [string, (r: any) => void, ReceiptErrorCode][])('%s is refused', (_name, change, code) => {
    const r = m();
    change(r);
    expect(codes(r)).toContain(code);
  });

  it('the encoded size is the real generated fixture size, not a hand-typed number', () => {
    const r = m();
    expect(r.fixture.encodedBytes).toBe(REAL_FIXTURE.bytes.length);
    expect(validateReceipt(r).ok).toBe(true);
  });
});
