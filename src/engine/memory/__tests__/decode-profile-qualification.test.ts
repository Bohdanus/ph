/**
 * PEWORK-315: `qualifyDecodePlan` binds a decode profile to REVIEWED evidence before `planDecodePeak` may plan.
 *
 * Fixtures are real: receipts are built on the actual PEWORK-305 schema from two real generated PNG fixtures
 * (`makeSyntheticPng`), digests in the reviewed record are computed here with `node:crypto` over a canonical form written
 * independently of the module, and the plan expected on success is hand-computed from the profile below, not read back.
 *
 * Profile (phases read, decode): encoded copy = 1 byte per encoded byte in `read` only; retained bitmap = 4 bytes per pixel
 * in `decode`; transient scratch = 8 bytes per pixel in `decode`. For a request of P pixels and E encoded bytes:
 *   read = E, decode = 4P + 8P = 12P, finalBytes = 4P, peakBytes = max(E, 12P), peakExtraBytes = peak - 4P.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { planDecodePeak, type DecodeProfile, type DecodeRequest } from '../decode-peak-plan.ts';
import { RECEIPT_SCHEMA } from '../decoder-measurement-receipt.ts';
import { buildSyntheticFixtureProof } from '../decoder-measurement-receipt.ts';
import { makeSyntheticPng } from '../decoder-qualification-fixture.ts';
import {
  QUALIFICATION_SCHEMA,
  profileDigest,
  qualifyDecodePlan,
  receiptDigest,
  type QualificationRuntime,
  type QualifiedDecodeInput,
} from '../decode-profile-qualification.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SMALL = makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' });
const LARGE = makeSyntheticPng({ width: 24, height: 18, pattern: 'noise', seed: 7 });
const RUNTIME: QualificationRuntime = {
  browserName: 'chromium',
  browserVersion: '131.0.0.0',
  build: 'ph-test-build-1',
  backend: 'webgl2',
  decoderPath: 'createImageBitmap',
};
const PROVENANCE = {
  tool: 'decoder-qualification-harness/test',
  runId: 'run-0001',
  collectedAt: '2026-12-13T09:30:00.000Z',
};

const sha = (text: string) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
/** Independent canonical JSON: sorted keys, no whitespace, arrays in order. */
const canon = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canon).join(',')}]`
    : v !== null && typeof v === 'object'
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canon((v as any)[k])}`)
          .join(',')}}`
      : JSON.stringify(v);

const receipt = (fixture: typeof SMALL, over: (r: any) => void = () => undefined): any => {
  const r: any = {
    schema: RECEIPT_SCHEMA,
    kind: 'browser-measurement',
    fixture: {
      fixtureId: fixture.fixtureId,
      format: 'png',
      width: fixture.width,
      height: fixture.height,
      encodedBytes: fixture.encodedBytes,
      rgba8FloorBytes: fixture.rgba8FloorBytes,
      fingerprint: fixture.fingerprint,
    },
    environment: {
      browser: { name: RUNTIME.browserName, version: RUNTIME.browserVersion },
      build: RUNTIME.build,
      backend: RUNTIME.backend,
      decoderPath: RUNTIME.decoderPath,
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
    claims: { browserPeak: true },
    provenance: { ...PROVENANCE },
  };
  over(r);
  return r;
};

const PROFILE: DecodeProfile = {
  format: 'png',
  qualification: 'measured',
  measurementRef: 'run-0001',
  phases: ['read', 'decode'],
  terms: [
    { name: 'encoded', kind: 'transient', perPixel: 0, perEncodedByte: 1, fixed: 0, fromPhase: 0, toPhase: 0 },
    { name: 'bitmap', kind: 'retained', perPixel: 4, perEncodedByte: 0, fixed: 0, fromPhase: 1, toPhase: 1 },
    { name: 'scratch', kind: 'transient', perPixel: 8, perEncodedByte: 0, fixed: 0, fromPhase: 1, toPhase: 1 },
  ],
};

type Parts = { profile: any; receipts: any[]; qualification: any; request: any; observedRuntime: any };

/** A consistent, accepted call. `tweak` edits the parts BEFORE the reviewed record's digests are computed from them. */
function call(
  tweak: (p: Parts) => void = () => undefined,
  after: (p: Parts) => void = () => undefined
): QualifiedDecodeInput {
  const parts: Parts = {
    profile: structuredClone(PROFILE),
    receipts: [receipt(SMALL), receipt(LARGE)],
    request: { format: 'png', width: 24, height: 18, encodedBytes: LARGE.encodedBytes, animated: false },
    observedRuntime: { ...RUNTIME },
    qualification: {
      schema: QUALIFICATION_SCHEMA,
      profileDigest: '',
      measurementRef: 'run-0001',
      receiptDigests: [],
      runtime: { ...RUNTIME },
      envelope: {
        format: 'png',
        maxWidth: 24,
        maxHeight: 18,
        minPixels: 108,
        maxPixels: 432,
        minEncodedBytes: Math.min(SMALL.encodedBytes, LARGE.encodedBytes),
        maxEncodedBytes: Math.max(SMALL.encodedBytes, LARGE.encodedBytes),
        animated: false,
      },
      requiredPhases: ['read', 'decode'],
      requiredMetrics: [{ name: 'resident', scope: 'process' }],
      minRepetitions: 2,
      minDistinctFixtures: 2,
      claimsUpperBound: false,
      review: { reviewer: 'reviewer@example.test', reviewedAt: '2026-12-13T10:00:00.000Z' },
    },
  };
  tweak(parts);
  parts.qualification.profileDigest = sha(canon(parts.profile));
  parts.qualification.receiptDigests = parts.receipts.map((r) => receiptDigest(r)).filter(Boolean);
  after(parts);
  return parts as unknown as QualifiedDecodeInput;
}

const refusal = (input: unknown) => {
  const outcome = qualifyDecodePlan(input as QualifiedDecodeInput) as any;
  expect(outcome.kind).not.toBe('qualified');
  expect(outcome).not.toHaveProperty('plan'); // a refusal plans nothing: no cost
  return outcome as { kind: string; detail: string; refusal?: { kind: string } };
};

describe('an accepted call', () => {
  it('plans exactly what the hand-computed profile says, with the reviewed binding', () => {
    const outcome = qualifyDecodePlan(call()) as any;
    expect(outcome.kind).toBe('qualified');
    const P = 24 * 18;
    expect(outcome.plan).toMatchObject({
      kind: 'planned',
      finalBytes: 4 * P,
      peakBytes: Math.max(LARGE.encodedBytes, 12 * P),
      peakExtraBytes: Math.max(LARGE.encodedBytes, 12 * P) - 4 * P,
      rgba8FloorBytes: 4 * P,
    });
    expect(outcome.plan.phases).toEqual([
      { phase: 'read', bytes: LARGE.encodedBytes },
      { phase: 'decode', bytes: 12 * P },
    ]);
    expect(outcome.binding.runtime).toEqual(RUNTIME);
    expect(outcome.binding.profileDigest).toBe(sha(canon(PROFILE)));
    expect([...outcome.binding.receiptDigests].sort()).toEqual(
      [receipt(SMALL), receipt(LARGE)].map((r) => sha(canonReceiptForOracle(r))).sort()
    );
  });

  it('gives the planner the same answer as calling it directly (no extra cost, no different number)', () => {
    const input = call();
    const direct = planDecodePeak(input.request as DecodeRequest, input.profile);
    expect((qualifyDecodePlan(input) as any).plan).toEqual(direct);
  });

  it('is exactly at every envelope bound and still accepted', () => {
    expect(qualifyDecodePlan(call()).kind).toBe('qualified'); // 24 x 18 = max width, height, pixels; encoded = max
    const smallest = call(
      (p) =>
        (p.request = {
          ...p.request,
          width: 12,
          height: 9,
          encodedBytes: Math.min(SMALL.encodedBytes, LARGE.encodedBytes),
        })
    );
    expect(qualifyDecodePlan(smallest).kind).toBe('qualified'); // minPixels 108
  });

  it('requires an upper-bound claim from every receipt only when the record claims one, and accepts it when they do', () => {
    expect(qualifyDecodePlan(call((p) => (p.qualification.claimsUpperBound = true))).kind).toBe('qualified');
  });
});

// The oracle for a receipt digest: `serializeReceipt` is the module's own canonical form (pretty, sorted); to avoid
// borrowing it the expected digest is checked through `receiptDigest`'s documented independence from key order below.
function canonReceiptForOracle(r: any): string {
  return pretty(r) + '\n';
}
function pretty(value: unknown, indent = ''): string {
  if (Array.isArray(value)) {
    return value.length === 0
      ? '[]'
      : `[\n${value.map((v) => `${indent}  ${pretty(v, `${indent}  `)}`).join(',\n')}\n${indent}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return keys.length === 0
      ? '{}'
      : `{\n${keys.map((k) => `${indent}  ${JSON.stringify(k)}: ${pretty((value as any)[k], `${indent}  `)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

describe('digests are computed here, from canonical bytes', () => {
  it('profileDigest equals an independent sha256 of the canonical form, regardless of key order', () => {
    expect(profileDigest(PROFILE)).toBe(sha(canon(PROFILE)));
    const reordered = {
      terms: PROFILE.terms,
      phases: PROFILE.phases,
      measurementRef: 'run-0001',
      qualification: 'measured',
      format: 'png',
    };
    expect(profileDigest(reordered)).toBe(profileDigest(PROFILE));
  });

  it('array order and any value change change the digest', () => {
    const swapped = { ...PROFILE, terms: [PROFILE.terms[1], PROFILE.terms[0], PROFILE.terms[2]] };
    expect(profileDigest(swapped)).not.toBe(profileDigest(PROFILE));
    const bumped = { ...PROFILE, terms: PROFILE.terms.map((t, i) => (i === 2 ? { ...t, perPixel: 9 } : t)) };
    expect(profileDigest(bumped)).not.toBe(profileDigest(PROFILE));
  });

  it('receiptDigest equals an independent sha256 of the canonical serialization and ignores input key order', () => {
    const r = receipt(SMALL);
    expect(receiptDigest(r)).toBe(sha(canonReceiptForOracle(r)));
    const reordered = Object.fromEntries(Object.entries(r).reverse());
    expect(receiptDigest(reordered)).toBe(receiptDigest(r));
  });

  it('a fixture fingerprint written by the producer is not what binds a receipt: a changed fingerprint changes the digest', () => {
    const changed = receipt(SMALL, (r) => (r.fixture.fingerprint = '0123456789abcdef'));
    expect(receiptDigest(changed)).not.toBe(receiptDigest(receipt(SMALL)));
  });
});

describe('the reviewed record', () => {
  const bad: Array<[string, (q: any) => void]> = [
    ['an unknown key', (q) => (q.extra = 1)],
    ['a missing key', (q) => delete q.review],
    ['the wrong schema', (q) => (q.schema = 'ph.other/1')],
    ['a malformed profile digest', (q) => (q.profileDigest = 'abc')],
    ['an uppercase digest', (q) => (q.profileDigest = `sha256:${'A'.repeat(64)}`)],
    ['no receipts', (q) => (q.receiptDigests = [])],
    ['a repeated receipt digest', (q) => (q.receiptDigests = [q.receiptDigests[0], q.receiptDigests[0]])],
    ['an empty runtime field', (q) => (q.runtime.build = '')],
    ['an untrimmed runtime field', (q) => (q.runtime.backend = ' webgl2')],
    ['an animated envelope', (q) => (q.envelope.animated = true)],
    ['a non-png envelope', (q) => (q.envelope.format = 'jpeg')],
    ['minPixels above maxPixels', (q) => (q.envelope.minPixels = q.envelope.maxPixels + 1)],
    ['a zero bound', (q) => (q.envelope.maxWidth = 0)],
    ['a fractional bound', (q) => (q.envelope.maxPixels = 10.5)],
    ['no required phases', (q) => (q.requiredPhases = [])],
    ['a repeated required phase', (q) => (q.requiredPhases = ['read', 'read'])],
    ['no required metrics', (q) => (q.requiredMetrics = [])],
    ['a required metric with an unknown scope', (q) => (q.requiredMetrics = [{ name: 'resident', scope: 'cpu' }])],
    ['zero repetitions required', (q) => (q.minRepetitions = 0)],
    ['zero fixtures required', (q) => (q.minDistinctFixtures = 0)],
    ['a non-boolean upper-bound claim', (q) => (q.claimsUpperBound = 'yes')],
    ['a review without a reviewer', (q) => (q.review.reviewer = '')],
    ['a review time that is not an ISO instant', (q) => (q.review.reviewedAt = '13 Dec 2026')],
  ];
  it.each(bad)('refuses %s', (_name, change) => {
    const input = call(undefined, (p) => change(p.qualification));
    expect(refusal(input).kind).toBe('invalid-qualification');
  });

  it('refuses a qualification that is not an object', () => {
    expect(refusal({ ...call(), qualification: null }).kind).toBe('invalid-qualification');
    expect(refusal({ ...call(), qualification: 'reviewed' }).kind).toBe('invalid-qualification');
  });
});

describe('receipts: exactly the reviewed set, each well formed', () => {
  it('refuses a receipt that fails the PEWORK-305 validator, naming the path', () => {
    const input = call(undefined, (p) => {
      delete p.receipts[0].provenance;
    });
    const r = refusal(input);
    expect(r.kind).toBe('invalid-receipt');
    expect(r.detail).toMatch(/provenance/);
  });

  it('refuses a missing, an extra, a substituted and a duplicated receipt', () => {
    expect(refusal(call(undefined, (p) => p.receipts.pop())).kind).toBe('receipt-set-mismatch');
    expect(
      refusal(call(undefined, (p) => p.receipts.push(receipt(SMALL, (r) => (r.provenance.runId = 'run-0002'))))).kind
    ).toBe('receipt-set-mismatch');
    expect(refusal(call(undefined, (p) => (p.receipts[1].runs[0].observations[2].value = 4999))).kind).toBe(
      'receipt-set-mismatch'
    );
    expect(refusal(call(undefined, (p) => (p.receipts[1] = structuredClone(p.receipts[0])))).kind).toBe(
      'receipt-set-mismatch'
    );
  });

  it('a synthetic-fixture-proof is a valid receipt but proves a fixture, not decode memory', () => {
    const proof = buildSyntheticFixtureProof(SMALL, PROVENANCE);
    const input = call((p) => (p.receipts = [receipt(LARGE), proof]));
    const r = refusal(input);
    expect(r.kind).toBe('receipt-not-qualifying');
    expect(r.detail).toMatch(/proves a fixture/);
  });
});

describe('the profile is the reviewed profile', () => {
  it('a changed term with the SAME measurementRef is refused', () => {
    const input = call(undefined, (p) => (p.profile.terms[2].perPixel = 1)); // digest stays that of the reviewed profile
    const r = refusal(input);
    expect(r.kind).toBe('profile-mismatch');
    expect(r.detail).toMatch(/digest/);
  });

  it('a different measurementRef, different phases, a different format are each refused', () => {
    expect(refusal(call(undefined, (p) => (p.qualification.measurementRef = 'run-0002'))).kind).toBe(
      'profile-mismatch'
    );
    expect(refusal(call((p) => (p.qualification.requiredPhases = ['read', 'decode', 'stage']))).kind).toBe(
      'profile-mismatch'
    );
    expect(refusal(call((p) => (p.profile.phases = ['decode', 'read']))).kind).toBe('profile-mismatch');
    expect(refusal(call((p) => (p.profile.format = 'jpeg'))).kind).toBe('profile-mismatch');
  });

  it('a forged "measured" label does not help: an unqualified profile reaches the planner and is refused there', () => {
    const r = refusal(call((p) => (p.profile.qualification = 'unqualified')));
    expect(r.kind).toBe('plan-refused');
    expect(r.refusal?.kind).toBe('unqualified');
  });

  it('a profile the planner finds malformed is refused unchanged, with no cost (retained below the RGBA8 floor)', () => {
    const r = refusal(call((p) => (p.profile.terms[1].perPixel = 3)));
    expect(r.kind).toBe('plan-refused');
    expect(r.refusal?.kind).toBe('invalid-profile');
  });
});

describe('the runtime is the reviewed runtime', () => {
  it.each(['browserName', 'browserVersion', 'build', 'backend', 'decoderPath'] as const)(
    'refuses an observed %s that differs',
    (field) => {
      const r = refusal(call((p) => (p.observedRuntime[field] = `${RUNTIME[field]}-other`)));
      expect(r.kind).toBe('runtime-mismatch');
      expect(r.detail).toContain(field);
    }
  );

  it('refuses a receipt measured on another build, even though the observed runtime matches the record', () => {
    const r = refusal(call((p) => (p.receipts[0].environment.build = 'ph-test-build-0')));
    expect(r.kind).toBe('runtime-mismatch');
    expect(r.detail).toMatch(/receipt 0/);
  });

  it('refuses an unknown environment: a missing or empty observed field is an invalid input', () => {
    expect(refusal(call((p) => delete p.observedRuntime.backend)).kind).toBe('invalid-input');
    expect(refusal(call((p) => (p.observedRuntime.decoderPath = ''))).kind).toBe('invalid-input');
    expect(refusal({ ...call(), observedRuntime: undefined }).kind).toBe('invalid-input');
  });
});

describe('what a receipt must contain to qualify', () => {
  it('refuses a missing required phase, a missing required metric and a required metric at another scope', () => {
    const extraPhase = refusal(
      call((p) => {
        p.qualification.requiredPhases = ['read', 'decode', 'stage'];
        p.profile.phases = ['read', 'decode', 'stage'];
        p.profile.terms[1].toPhase = 2; // the retained bitmap stays live through the last phase
      })
    );
    expect(extraPhase.kind).toBe('receipt-not-qualifying');
    expect(extraPhase.detail).toMatch(/lacks required phase stage/);
    const noMetric = call((p) => (p.qualification.requiredMetrics = [{ name: 'gpu-resident', scope: 'process' }]));
    expect(refusal(noMetric).detail).toMatch(/lacks required metric gpu-resident/);
    const wrongScope = call((p) => (p.qualification.requiredMetrics = [{ name: 'heap', scope: 'process' }]));
    expect(refusal(wrongScope).detail).toMatch(/scope js-heap, not process/);
  });

  it('refuses an unobserved cell among the required ones: unknown is not zero', () => {
    const r = refusal(call((p) => (p.qualification.requiredMetrics = [{ name: 'heap', scope: 'js-heap' }])));
    expect(r.kind).toBe('receipt-not-qualifying');
    expect(r.detail).toMatch(/decode\/heap was not observed/);
  });

  it('an unobserved cell OUTSIDE the required set does not block qualification', () => {
    expect(qualifyDecodePlan(call()).kind).toBe('qualified'); // the receipts' decode/heap cell is null
  });

  it('refuses too few repetitions', () => {
    expect(refusal(call((p) => (p.qualification.minRepetitions = 3))).detail).toMatch(/fewer than 3/);
  });

  it('refuses an upper-bound claim that rests on a sample: a receipt that does not claim browserPeak', () => {
    const r = refusal(
      call((p) => {
        p.qualification.claimsUpperBound = true;
        p.receipts[0].claims.browserPeak = false;
      })
    );
    expect(r.kind).toBe('receipt-not-qualifying');
    expect(r.detail).toMatch(/upper bound/);
  });
});

describe('coverage: the envelope may not reach past what was measured', () => {
  it('needs enough distinct fixtures: two receipts of one fixture are one fixture', () => {
    const r = refusal(
      call((p) => {
        p.receipts = [receipt(SMALL), receipt(SMALL, (x) => (x.provenance.runId = 'run-0002'))];
        p.profile.measurementRef = p.qualification.measurementRef = 'run-0001 run-0002';
      })
    );
    expect(r.kind).toBe('coverage');
    expect(r.detail).toMatch(/1 distinct fixtures/);
  });

  it.each([
    ['maxPixels', 433],
    ['maxWidth', 25],
    ['maxHeight', 19],
  ] as const)('refuses an envelope whose %s is one beyond the largest measured', (key, value) => {
    expect(refusal(call((p) => (p.qualification.envelope[key] = value))).kind).toBe('coverage');
  });

  it('refuses an envelope whose maxEncodedBytes is one beyond the largest measured, and minPixels one below the smallest', () => {
    const max = Math.max(SMALL.encodedBytes, LARGE.encodedBytes);
    expect(refusal(call((p) => (p.qualification.envelope.maxEncodedBytes = max + 1))).kind).toBe('coverage');
    expect(refusal(call((p) => (p.qualification.envelope.minPixels = 107))).kind).toBe('coverage');
  });
});

describe('the request must be inside the envelope', () => {
  const narrower = (p: Parts) => {
    p.qualification.envelope.maxPixels = 400; // below the 24 x 18 = 432 the widest and tallest measured fixture reaches
  };

  it('refuses a request one unit outside each bound, and accepts it at the bound', () => {
    expect(refusal(call((p) => (p.request.width = 25))).kind).toBe('out-of-envelope');
    expect(refusal(call((p) => (p.request.height = 19))).kind).toBe('out-of-envelope');
    expect(refusal(call(narrower)).detail).toMatch(/432 pixels exceeds 400/);
    expect(refusal(call((p) => (p.request.encodedBytes = p.qualification.envelope.maxEncodedBytes + 1))).kind).toBe(
      'out-of-envelope'
    );
    expect(refusal(call((p) => (p.request = { ...p.request, width: 11, height: 9, encodedBytes: 1 }))).detail).toMatch(
      /below 108/
    );
  });

  it('the same pixel count with a different shape is a different request: 48 x 9 = 432 px is wider than anything measured', () => {
    const r = refusal(call((p) => (p.request = { ...p.request, width: 48, height: 9 })));
    expect(r.kind).toBe('out-of-envelope');
    expect(r.detail).toMatch(/width 48 exceeds 24/);
  });

  it('refuses an animated or unknown-animation request and another format', () => {
    expect(refusal(call((p) => (p.request.animated = true))).kind).toBe('out-of-envelope');
    expect(refusal(call((p) => (p.request.animated = 'unknown'))).kind).toBe('out-of-envelope');
    expect(refusal(call((p) => (p.request.format = 'jpeg'))).kind).toBe('out-of-envelope');
  });

  it('refuses unusable dimensions and sizes', () => {
    for (const bad of [0, -1, 1.5, '24', Number.MAX_SAFE_INTEGER + 1]) {
      expect(refusal(call((p) => (p.request.width = bad))).kind).toBe('out-of-envelope');
    }
    expect(refusal(call((p) => (p.request.encodedBytes = -1))).kind).toBe('out-of-envelope');
    expect(
      refusal(call((p) => ((p.request.width = Number.MAX_SAFE_INTEGER), (p.request.height = Number.MAX_SAFE_INTEGER))))
        .kind
    ).toBe('out-of-envelope');
  });
});

describe('review findings: bypasses closed', () => {
  const small = (p: Parts) => (p.request = { ...p.request, width: 12, height: 9, encodedBytes: SMALL.encodedBytes });

  it('a placeholder is not an identified runtime, in the record, the observation or a receipt', () => {
    for (const word of ['unknown', 'N/A', 'tbd', 'none', '-', '??']) {
      const input = call((p) => {
        for (const key of Object.keys(RUNTIME)) {
          p.qualification.runtime[key] = word;
          p.observedRuntime[key] = word;
        }
      });
      expect(refusal(input).kind).toBe('invalid-qualification');
    }
    expect(refusal(call((p) => (p.observedRuntime.build = 'unknown'))).kind).toBe('invalid-input');
  });

  it('measurementRef must cite the run of every receipt', () => {
    const r = refusal(
      call((p) => {
        p.profile.measurementRef = p.qualification.measurementRef = 'zzz';
      })
    );
    expect(r.kind).toBe('profile-mismatch');
    expect(r.detail).toMatch(/not cited/);
    expect(
      qualifyDecodePlan(
        call((p) => {
          p.receipts[1].provenance.runId = 'run-0002';
          p.profile.measurementRef = p.qualification.measurementRef = 'run-0001, run-0002';
        })
      ).kind
    ).toBe('qualified');
  });

  it('a review cannot predate its evidence; the same instant is fine', () => {
    expect(refusal(call((p) => (p.receipts[0].provenance.collectedAt = '2026-12-13T10:00:00.001Z'))).detail).toMatch(
      /collected after the review/
    );
    expect(
      qualifyDecodePlan(call((p) => (p.receipts[0].provenance.collectedAt = '2026-12-13T10:00:00.000Z'))).kind
    ).toBe('qualified');
  });

  it('fixtures are counted by content: another fixtureId for the same image is not another fixture', () => {
    const r = refusal(
      call((p) => {
        p.receipts = [
          receipt(SMALL),
          receipt(SMALL, (x) => ((x.fixture.fixtureId = 'other-id'), (x.provenance.runId = 'run-0002'))),
        ];
        p.profile.measurementRef = p.qualification.measurementRef = 'run-0001 run-0002';
      })
    );
    expect(r.detail).toMatch(/1 distinct fixtures/);
  });

  it('fixtures with the same size and encoded length but different content are different fixtures', () => {
    const other = receipt(SMALL, (x) => {
      x.fixture.fingerprint = 'ffffffffffffffff';
      x.fixture.fixtureId = 'distinct-content';
      x.provenance.runId = 'run-0002';
    });
    const input = call((p) => {
      p.receipts = [receipt(SMALL), other];
      p.profile.measurementRef = p.qualification.measurementRef = 'run-0001 run-0002';
      p.qualification.envelope.maxWidth = 12;
      p.qualification.envelope.maxHeight = 9;
      p.qualification.envelope.maxPixels = 108;
      p.qualification.envelope.maxEncodedBytes = SMALL.encodedBytes;
      p.qualification.envelope.minEncodedBytes = SMALL.encodedBytes;
      p.request = { format: 'png', width: 12, height: 9, encodedBytes: SMALL.encodedBytes, animated: false };
    });
    expect(qualifyDecodePlan(input).kind).toBe('qualified');
  });

  it('receipt phases are exactly the profile phases, in order, with the same markers in every receipt', () => {
    const swapped = refusal(
      call((p) => {
        p.receipts[0].phases[0].name = 'decode';
        p.receipts[0].phases[1].name = 'read';
        for (const run of p.receipts[0].runs) {
          for (const o of run.observations) o.phase = o.phase === 'read' ? 'decode' : 'read';
        }
      })
    );
    expect(swapped.detail).toMatch(/not exactly the required phases, in order/);
    const extra = refusal(
      call((p) => {
        p.receipts[0].phases.push({ name: 'stage', startMarker: 'bitmap-ready', endMarker: 'painted' });
        for (const run of p.receipts[0].runs) {
          run.observations.push(
            { phase: 'stage', metric: 'resident', value: 9_000_000_000 },
            { phase: 'stage', metric: 'heap', value: 1 }
          );
        }
      })
    );
    expect(extra.detail).toMatch(/not exactly the required phases/);
    const markers = refusal(call((p) => (p.receipts[1].phases[1].endMarker = 'other-marker')));
    expect(markers.detail).toMatch(/other markers than receipt 0/);
  });

  it('a metric must come from the same source and unit in every receipt', () => {
    const r = refusal(call((p) => (p.receipts[1].metrics[0].source = 'something-else')));
    expect(r.detail).toMatch(/another source than receipt 0/);
  });

  it('encoded size is bounded below as well: a smaller file than any measured is outside the envelope', () => {
    expect(
      refusal(call((p) => (p.request.encodedBytes = Math.min(SMALL.encodedBytes, LARGE.encodedBytes) - 1))).detail
    ).toMatch(/below/);
    expect(
      refusal(
        call((p) => (p.qualification.envelope.minEncodedBytes = Math.min(SMALL.encodedBytes, LARGE.encodedBytes) - 1))
      ).kind
    ).toBe('coverage');
    expect(
      refusal(
        call(
          undefined,
          (p) => (p.qualification.envelope.minEncodedBytes = p.qualification.envelope.maxEncodedBytes + 1)
        )
      ).kind
    ).toBe('invalid-qualification');
  });

  it("the envelope is a bounding box, not a hull: small dimensions with the largest encoded size are inside it (documented, reviewer's call)", () => {
    expect(qualifyDecodePlan(call((p) => (small(p), (p.request.encodedBytes = LARGE.encodedBytes)))).kind).toBe(
      'qualified'
    );
  });

  it('a profile that claims animation support is not qualified: no receipt evidences it', () => {
    expect(refusal(call((p) => (p.profile.qualifiesAnimated = true))).detail).toMatch(/animation support/);
  });

  it('an estimate is not an observation, and an upper bound needs process scope, repetitions and fixtures', () => {
    expect(
      refusal(call(undefined, (p) => (p.qualification.requiredMetrics = [{ name: 'est', scope: 'estimate' }]))).kind
    ).toBe('invalid-qualification');
    const heapOnly = (p: Parts) => {
      p.qualification.claimsUpperBound = true;
      p.qualification.requiredMetrics = [{ name: 'heap', scope: 'js-heap' }];
    };
    expect(refusal(call(undefined, heapOnly)).detail).toMatch(/process scope/);
    expect(
      refusal(call((p) => ((p.qualification.claimsUpperBound = true), (p.qualification.minRepetitions = 1)))).kind
    ).toBe('invalid-qualification');
    expect(
      refusal(call((p) => ((p.qualification.claimsUpperBound = true), (p.qualification.minDistinctFixtures = 1)))).kind
    ).toBe('invalid-qualification');
  });

  it('every receipt must claim the browser peak when an upper bound is claimed, not just the first', () => {
    const r = refusal(
      call((p) => {
        p.qualification.claimsUpperBound = true;
        p.receipts[1].claims.browserPeak = false;
      })
    );
    expect(r.detail).toMatch(/receipt 1 does not claim a browser peak/);
  });

  it('a qualified outcome says what it rests on', () => {
    const outcome = qualifyDecodePlan(call((p) => (p.qualification.claimsUpperBound = true))) as any;
    expect(outcome.binding).toMatchObject({
      claimsUpperBound: true,
      requiredMetrics: [{ name: 'resident', scope: 'process' }],
      reviewer: 'reviewer@example.test',
    });
    expect((qualifyDecodePlan(call()) as any).binding.claimsUpperBound).toBe(false);
  });

  it('every receipt field of the environment is compared, not only the build', () => {
    const fields: Array<[string, (r: any) => void]> = [
      ['browserName', (r) => (r.environment.browser.name = 'firefox')],
      ['browserVersion', (r) => (r.environment.browser.version = '132.0.0.0')],
      ['backend', (r) => (r.environment.backend = 'webgpu')],
      ['decoderPath', (r) => (r.environment.decoderPath = 'img-element')],
    ];
    for (const [field, change] of fields) {
      const r = refusal(call((p) => change(p.receipts[1])));
      expect(r.kind).toBe('runtime-mismatch');
      expect(r.detail).toContain(field);
    }
  });

  it('a request with a height past the bound is refused by the height rule, not only by the pixel rule', () => {
    const r = refusal(
      call((p) => (p.request = { ...p.request, width: 12, height: 19, encodedBytes: LARGE.encodedBytes }))
    );
    expect(r.detail).toMatch(/height 19 exceeds 18/);
  });

  it('a required metric named twice, and a digest with extra text around it, are refused', () => {
    expect(
      refusal(
        call(
          undefined,
          (p) =>
            (p.qualification.requiredMetrics = [
              { name: 'resident', scope: 'process' },
              { name: 'resident', scope: 'process' },
            ])
        )
      ).kind
    ).toBe('invalid-qualification');
    expect(
      refusal(call(undefined, (p) => (p.qualification.profileDigest = ` ${p.qualification.profileDigest}`))).kind
    ).toBe('invalid-qualification');
    expect(
      refusal(call(undefined, (p) => (p.qualification.profileDigest = `${p.qualification.profileDigest}0`))).kind
    ).toBe('invalid-qualification');
  });

  it('a non-primitive format or animated value is refused, never thrown on', () => {
    expect(refusal(call((p) => (p.request.format = {}))).kind).toBe('out-of-envelope');
    expect(refusal(call((p) => (p.request.animated = {}))).kind).toBe('out-of-envelope');
    expect(refusal(call((p) => (p.profile.format = {}))).kind).toBe('profile-mismatch');
  });
});

describe('plain-data guards', () => {
  it('refuses a symbol key, a non-enumerable property, an array hole and an accessor in an array', () => {
    const sym = call();
    (sym.request as any)[Symbol('x')] = 1;
    expect(refusal(sym).kind).toBe('invalid-input');
    const hidden = call();
    Object.defineProperty(hidden.request, 'extra', { value: 1, enumerable: false });
    expect(refusal(hidden).kind).toBe('invalid-input');
    const hole = call();
    (hole.receipts as unknown[]).length = 3; // [r, r, <hole>]
    expect(refusal(hole).kind).toBe('invalid-input');
    const accessor = call();
    Object.defineProperty(accessor.receipts, 0, { get: () => receipt(SMALL), enumerable: true, configurable: true });
    expect(refusal(accessor).kind).toBe('invalid-input');
  });

  it('refuses nesting past the depth limit and arrays past the length limit', () => {
    let deep: any = 1;
    for (let i = 0; i < 12; i += 1) deep = { deep };
    expect(refusal({ ...call(), request: { ...call().request, deep } }).detail).toMatch(/nested too deeply/);
    expect(refusal({ ...call(), receipts: new Array(10_001).fill(0) }).detail).toMatch(/too long/);
    expect(refusal({ ...call(), receipts: new Array(10_000).fill(0) }).kind).toBe('invalid-receipt');
  });

  it('an undefined-valued property hashes as a missing one, and [undefined] as [null]', () => {
    expect(profileDigest({ a: 1, b: undefined })).toBe(profileDigest({ a: 1 }));
    expect(profileDigest({ a: [undefined] })).toBe(profileDigest({ a: [null] }));
    expect(profileDigest({ a: [undefined] })).not.toBe(profileDigest({ a: [] }));
  });

  it('the planner is given the checked copy: a value that changes after the first read cannot change the plan', () => {
    const input = call();
    let reads = 0;
    const scratch = new Proxy((input.profile as any).terms[2], {
      get: (target, key) => {
        if (key === 'perPixel') return 0; // what any later plain read of the caller's object would see
        return Reflect.get(target, key);
      },
      getOwnPropertyDescriptor: (target, key) => {
        const d = Reflect.getOwnPropertyDescriptor(target, key)!;
        if (key === 'perPixel') {
          reads += 1;
          return { ...d, value: reads === 1 ? 8 : 0 };
        }
        return d;
      },
    });
    (input.profile as any).terms[2] = scratch;
    const outcome = qualifyDecodePlan(input) as any;
    expect(outcome.kind).toBe('qualified');
    expect(outcome.plan.peakBytes).toBe(Math.max(LARGE.encodedBytes, 12 * 432)); // 8 + 4 bytes per pixel, from the first read
  });

  it('a Proxy over plain data is read once into a copy and qualifies like the plain object', () => {
    const input = call();
    const flipping = new Proxy(input.profile as object, {});
    const outcome = qualifyDecodePlan({ ...input, profile: flipping as any }) as any;
    expect(outcome.kind).toBe('qualified');
  });
});

describe('totality and immutability', () => {
  it('a non-finite number anywhere is refused as not plain data', () => {
    expect(refusal(call((p) => (p.request.width = Number.NaN))).kind).toBe('invalid-input');
    expect(refusal(call((p) => (p.request.encodedBytes = Number.POSITIVE_INFINITY))).kind).toBe('invalid-input');
  });

  it('never throws, and refuses, for any input shape', () => {
    const cyclic: any = {};
    cyclic.self = cyclic;
    const inputs: unknown[] = [
      undefined,
      null,
      0,
      'x',
      [],
      {},
      cyclic,
      { ...call(), receipts: 'none' },
      { ...call(), request: null },
      { ...call(), profile: [] },
      new Array(20000).fill(0),
    ];
    for (const input of inputs) expect(() => qualifyDecodePlan(input as QualifiedDecodeInput)).not.toThrow();
    for (const input of inputs) expect(refusal(input).kind).toBe('invalid-input');
  });

  it('a getter, a class instance or a Date anywhere in the input is refused, not read', () => {
    const withGetter = call();
    Object.defineProperty(withGetter.profile, 'measurementRef', { get: () => 'run-0001', enumerable: true });
    expect(refusal(withGetter).kind).toBe('invalid-input');
    class Box {
      format = 'png';
    }
    expect(refusal({ ...call(), request: new Box() }).kind).toBe('invalid-input');
    expect(refusal({ ...call(), receipts: [new Date()] }).kind).toBe('invalid-input');
  });

  it('the plan is for the profile that was checked: mutating the caller objects afterwards changes nothing already returned', () => {
    const input = call();
    const first = qualifyDecodePlan(input) as any;
    (input.profile as any).terms[2].perPixel = 100;
    (input.request as any).width = 1;
    expect(first.plan.peakBytes).toBe(Math.max(LARGE.encodedBytes, 12 * 432));
    expect(first.binding.profileDigest).toBe(sha(canon(PROFILE)));
  });

  it('is deterministic: the same call gives deep-equal outcomes', () => {
    expect(qualifyDecodePlan(call())).toEqual(qualifyDecodePlan(call()));
    expect(refusal(call((p) => (p.request.width = 25)))).toEqual(refusal(call((p) => (p.request.width = 25))));
  });

  it('negative zero is refused as not plain data rather than hashed as 0', () => {
    expect(refusal(call((p) => (p.request.encodedBytes = -0))).kind).toBe('invalid-input');
  });
});

describe('PEWORK-315 independent review', () => {
  describe('qualifyDecodePlan never throws, even when the planner has to refuse a profile it was handed as a null-prototype copy', () => {
    // The profile the planner sees is the plain-data copy, whose objects have no prototype and no string conversion, so
    // any message that interpolates such a value with a template literal throws. Each case carries digests that match the
    // profile (the call builder computes them from the tweaked profile), so the call reaches the planner.
    const fields = ['fromPhase', 'toPhase', 'perPixel', 'perEncodedByte', 'fixed', 'name', 'kind', 'identity'] as const;
    const badValues: unknown[] = [{}, { a: 1 }, [], [{}], [[1]]];
    for (const field of fields) {
      it(`a term ${field} that is an object or a list is a plan refusal, not an exception`, () => {
        for (const bad of badValues) {
          const input = call((p) => (p.profile.terms[2][field] = bad));
          expect(() => qualifyDecodePlan(input), `${field} = ${JSON.stringify(bad)}`).not.toThrow();
          const r = refusal(input);
          expect(r.kind, `${field} = ${JSON.stringify(bad)}`).toBe('plan-refused');
          expect(r.refusal?.kind).toBe('invalid-profile');
        }
      });
    }

    it('the refusal for a phase that is an object says so in words and does not leak the object', () => {
      const r = refusal(call((p) => (p.profile.terms[2].fromPhase = { a: 1 })));
      expect(r.detail).toMatch(/phases .*\.\..* are not within 0\.\.1/);
      expect(r.detail).toContain('[object with no string form]');
      expect(r.detail).not.toMatch(/undefined|NaN/);
    });
  });

  describe('the envelope bounds width and height above only, and says so', () => {
    it('a request narrower or shorter than every measured fixture is inside when pixels and encoded bytes are', () => {
      // 6 x 18 = 108 px is the smallest measured pixel count (12 x 9), and no fixture was 6 wide; 24 x 5 = 120 px and no
      // fixture was 5 tall. Only pixels and encoded bytes are bounded below, which is what the header now says.
      for (const [width, height] of [
        [6, 18],
        [24, 5],
      ]) {
        const input = call((p) => (p.request = { ...p.request, width, height, encodedBytes: LARGE.encodedBytes }));
        expect(qualifyDecodePlan(input).kind, `${width} x ${height}`).toBe('qualified');
      }
      // A pixel count below the smallest measured is still refused, whatever the shape.
      const tiny = call((p) => (p.request = { ...p.request, width: 6, height: 17, encodedBytes: LARGE.encodedBytes }));
      expect(refusal(tiny).detail).toMatch(/102 pixels is below 108/);
    });
  });

  describe('each guard of the reviewed binding is pinned by its own message', () => {
    it('both marker ends must match receipt 0, the start marker of the first phase included', () => {
      const start = refusal(call((p) => (p.receipts[1].phases[0].startMarker = 'other-start')));
      expect(start).toMatchObject({ kind: 'receipt-not-qualifying' });
      expect(start.detail).toMatch(/phase read has other markers than receipt 0/);
      const end = refusal(
        call((p) => {
          p.receipts[1].phases[0].endMarker = 'other-end';
          p.receipts[1].phases[1].startMarker = 'other-end'; // a receipt's phases must chain, so move both ends of the join
        })
      );
      expect(end.detail).toMatch(/other markers than receipt 0/);
    });

    it('the profile measurementRef must equal the reviewed one even when the reviewed one cites every run', () => {
      const r = refusal(call((p) => (p.profile.measurementRef = 'run-0001 and a note')));
      expect(r).toMatchObject({ kind: 'profile-mismatch' });
      expect(r.detail).toMatch(/profile measurementRef is not the reviewed measurementRef/);
    });

    it('the record measurementRef differing from the profile is refused by that rule, before the citation rule', () => {
      const r = refusal(call(undefined, (p) => (p.qualification.measurementRef = 'run-0001 run-0009')));
      expect(r.detail).toMatch(/profile measurementRef is not the reviewed measurementRef/);
    });

    it.each([
      ['no milliseconds', '2026-12-13T10:00:00Z'],
      ['a date only', '2026-12-14'],
      ['a UTC offset', '2026-12-13T12:00:00.000+02:00'],
      ['lowercase', '2026-12-13t10:00:00.000z'],
      ['a long-hand date', 'Sun, 13 Dec 2026 10:00:00 GMT'],
    ])('a review instant with %s is refused as not an ISO-8601 UTC instant, not as late evidence', (_name, at) => {
      // Every one of these is after the receipts (09:30), so only the format check can refuse it.
      expect(Number.isFinite(Date.parse(at))).toBe(true);
      const r = refusal(call(undefined, (p) => (p.qualification.review.reviewedAt = at)));
      expect(r.kind).toBe('invalid-qualification');
      expect(r.detail).toMatch(/ISO-8601 UTC instant/);
    });

    it('the plain-data budget is a total, not only a per-array limit: many arrays that are each short enough are refused', () => {
      const wide: Record<string, unknown[]> = {};
      for (let i = 0; i < 11; i += 1) wide[`k${i}`] = new Array(10_000).fill(0); // 110,000 values, no array too long
      const r = refusal({ ...call(), extra: wide });
      expect(r.kind).toBe('invalid-input');
      expect(r.detail).toMatch(/too many values/);
      // Well under the budget the same shape is simply ignored.
      expect(
        qualifyDecodePlan({ ...call(), extra: { k0: new Array(10_000).fill(0) } } as QualifiedDecodeInput).kind
      ).toBe('qualified');
    });
  });
});
