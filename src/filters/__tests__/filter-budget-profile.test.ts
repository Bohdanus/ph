import { describe, expect, it } from 'vitest';

import { planFilterPeak } from '../filter-memory-plan';
import { estimateReplayMs } from '../replay-cost';
import {
  MAX_OVERESTIMATE,
  filterBudgetDigest,
  isQualifiedFilterBudgetProfile,
  qualifyFilterBudgetProfile,
  readFilterStressReceipt,
} from '../filter-budget-profile';
import {
  FINGERPRINT,
  RECEIPT,
  gaussianCase,
  gaussianPlan,
  profileFor,
  qualifiedFixture,
  receipt,
} from './filter-budget-fixtures';

const qualify = (
  profile: Record<string, unknown>,
  receipts: unknown[] = [RECEIPT],
  observed: unknown = FINGERPRINT,
  digest?: unknown
) =>
  qualifyFilterBudgetProfile({
    profile,
    expectedDigest: digest ?? filterBudgetDigest(profile),
    receipts,
    observedFingerprint: observed,
  });

describe('qualifyFilterBudgetProfile', () => {
  it('qualifies a profile derived from its receipts on the same hardware', () => {
    const result = qualify(profileFor([RECEIPT]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.profile.qualified).toBe(true);
    expect(result.profile.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.isFrozen(result.profile) && Object.isFrozen(result.profile.limits)).toBe(true);
    expect(isQualifiedFilterBudgetProfile(result.profile)).toBe(true);
    expect(isQualifiedFilterBudgetProfile({ ...result.profile })).toBe(false);
  });

  it('the digest is canonical: key order does not change it', () => {
    const a = { b: 1, a: [1, { d: 2, c: 3 }] };
    const b = { a: [1, { c: 3, d: 2 }], b: 1 };
    expect(filterBudgetDigest(a)).toBe(filterBudgetDigest(b));
    expect(filterBudgetDigest({ a: 1 })).not.toBe(filterBudgetDigest({ a: 2 }));
    expect(filterBudgetDigest({ f: () => 1 })).toBeNull();
  });

  it('a changed limit with the old digest is a digest mismatch', () => {
    const profile = profileFor([RECEIPT]);
    const digest = filterBudgetDigest(profile);
    const changed = { ...profile, limits: { ...profile.limits, maxRunMs: 999 } };
    expect(qualify(changed, [RECEIPT], FINGERPRINT, digest)).toMatchObject({
      ok: false,
      kind: 'profile-digest-mismatch',
    });
  });

  it('other hardware, a software renderer or another browser build are refused', () => {
    const profile = profileFor([RECEIPT]);
    for (const key of ['renderer', 'gpuVendor', 'driver', 'browserBuild', 'os'] as const) {
      expect(qualify(profile, [RECEIPT], { ...FINGERPRINT, [key]: `${FINGERPRINT[key]} other` })).toMatchObject({
        ok: false,
        kind: 'fingerprint-mismatch',
      });
    }
    expect(qualify(profile, [RECEIPT], { ...FINGERPRINT, deviceMemory: 16 })).toMatchObject({
      kind: 'fingerprint-mismatch',
    });
    expect(qualify(profile, [RECEIPT], { ...FINGERPRINT, hardwareConcurrency: 12 })).toMatchObject({
      kind: 'fingerprint-mismatch',
    });
    const software = {
      ...FINGERPRINT,
      renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)',
    };
    const softReceipt = { ...RECEIPT, fingerprint: software };
    expect(qualify(profileFor([softReceipt], { fingerprint: software }), [softReceipt], software)).toMatchObject({
      kind: 'software-renderer',
    });
    expect(qualify(profile, [RECEIPT], { ...FINGERPRINT, os: 'unknown' })).toMatchObject({ kind: 'invalid-input' });
  });

  it('a receipt from other hardware is refused even when the profile and the page agree', () => {
    const other = { ...RECEIPT, fingerprint: { ...FINGERPRINT, deviceMemory: 4 } };
    expect(qualify(profileFor([other]), [other])).toMatchObject({ kind: 'fingerprint-mismatch' });
  });

  it('a missing, extra or substituted receipt is a set mismatch', () => {
    const second = receipt([gaussianCase({ id: 'x', side: 500, outcome: 'pass', processorMs: 1 })], 'second');
    const profile = profileFor([RECEIPT]);
    expect(qualify(profile, [RECEIPT, second])).toMatchObject({ kind: 'receipt-set-mismatch' });
    expect(qualify(profileFor([RECEIPT, second]), [RECEIPT])).toMatchObject({ kind: 'receipt-set-mismatch' });
    expect(qualify(profile, [second])).toMatchObject({ kind: 'receipt-set-mismatch' });
    expect(qualify(profileFor([RECEIPT, RECEIPT]), [RECEIPT, RECEIPT])).toMatchObject({ kind: 'invalid-profile' });
  });

  it('a case planned by another build is a plan mismatch', () => {
    const drifted = receipt([
      { ...gaussianCase({ id: 'g', side: 1000, outcome: 'pass', processorMs: 7 }), plannedGpuBytes: 16_000_000 },
    ]);
    expect(qualify(profileFor([drifted]), [drifted])).toMatchObject({ kind: 'plan-mismatch' });
  });

  describe('the derivation rule: at most 70 % of the largest passing size, never the crash point', () => {
    const largest = gaussianPlan(4000);
    it.each([
      ['GPU limit at 70 %', { maxGpuBytesPerRun: Math.floor(0.7 * largest.gpuBytes) }, true],
      ['GPU limit one byte over 70 %', { maxGpuBytesPerRun: Math.floor(0.7 * largest.gpuBytes) + 1 }, false],
      ['CPU limit one byte over 70 %', { maxCpuBytesPerRun: Math.floor(0.7 * largest.cpuBytes) + 1 }, false],
      ['side at the largest passing side', { maxLiveSide: 4000 }, true],
      ['side past it', { maxLiveSide: 4001 }, false],
    ])('%s', (_name, limit, admitted) => {
      const base = profileFor([RECEIPT]);
      const result = qualify({ ...base, limits: { ...base.limits, ...limit } });
      expect(result.ok).toBe(admitted);
      if (!admitted) expect(result).toMatchObject({ kind: 'limit-not-derived' });
    });

    it('a limit at or above a failing case is refused even under 70 % of the largest pass', () => {
      // 1000 and 4000 pass, 2000 runs out of memory: the GPU limit must stay below the 2000 case's bytes.
      const r = receipt([
        gaussianCase({ id: 'a', side: 1000, outcome: 'pass', processorMs: 7 }),
        gaussianCase({ id: 'b', side: 2000, outcome: 'out-of-memory', processorMs: null }),
        gaussianCase({ id: 'c', side: 4000, outcome: 'pass', processorMs: 110 }),
      ]);
      const failing = gaussianPlan(2000);
      const at = profileFor([r]);
      const limits = { ...at.limits, maxGpuBytesPerRun: failing.gpuBytes, maxCpuBytesPerRun: failing.cpuBytes - 1 };
      expect(qualify({ ...at, limits }, [r])).toMatchObject({ kind: 'limit-not-derived' });
      const below = { ...limits, maxGpuBytesPerRun: failing.gpuBytes - 1 };
      expect(qualify({ ...at, limits: below }, [r]).ok).toBe(true);
    });

    it('a fraction over 0.7 is not a valid profile', () => {
      expect(
        qualify(profileFor([RECEIPT], { derivation: { rule: 'fraction-of-largest-passing', fraction: 0.71 } }))
      ).toMatchObject({
        kind: 'invalid-profile',
      });
    });
  });

  it('a cost model that under-estimates a measured case is refused', () => {
    const slow = receipt([gaussianCase({ id: 's', side: 1000, outcome: 'pass', processorMs: 11 })]);
    const profile = profileFor([slow]);
    const limits = { ...profile.limits, maxGpuBytesPerRun: 1, maxCpuBytesPerRun: 1, maxLiveSide: 1000 };
    expect(qualify({ ...profile, limits }, [slow])).toMatchObject({ kind: 'cost-model-underestimates' });
  });

  it('too few repetitions or no passing case is insufficient evidence', () => {
    const once = receipt([
      { ...gaussianCase({ id: 'o', side: 1000, outcome: 'pass', processorMs: 7 }), repetitions: 2 },
    ]);
    expect(qualify(profileFor([once]), [once])).toMatchObject({ kind: 'insufficient-evidence' });
    const none = receipt([gaussianCase({ id: 'n', side: 1000, outcome: 'timeout', processorMs: null })]);
    expect(qualify(profileFor([none]), [none])).toMatchObject({ kind: 'insufficient-evidence' });
  });

  it.each([
    ['not an object', 5],
    ['a getter', Object.defineProperty({}, 'profile', { get: () => ({}), enumerable: true })],
    ['a class instance', new (class Input {})()],
    [
      'a cycle',
      (() => {
        const a: Record<string, unknown> = {};
        a.self = a;
        return a;
      })(),
    ],
    ['-0', { profile: { x: -0 }, expectedDigest: '', receipts: [], observedFingerprint: FINGERPRINT }],
    ['a NaN', { profile: { x: Number.NaN }, expectedDigest: '', receipts: [], observedFingerprint: FINGERPRINT }],
    ['an extra key', { profile: {}, expectedDigest: '', receipts: [], observedFingerprint: FINGERPRINT, extra: 1 }],
    [
      'a throwing Proxy',
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('trap');
          },
        }
      ),
    ],
  ])('hostile input (%s) is refused, never thrown', (_name, input) => {
    expect(() => qualifyFilterBudgetProfile(input)).not.toThrow();
    expect(qualifyFilterBudgetProfile(input)).toMatchObject({ ok: false, kind: 'invalid-input' });
  });

  it('reads the input once: mutating it afterwards does not change the qualified profile', () => {
    const profile = profileFor([RECEIPT]);
    const result = qualify(profile);
    (profile.limits as { maxRunMs: number }).maxRunMs = 1;
    expect(result.ok && result.profile.limits.maxRunMs).toBe(1000);
    expect(qualifiedFixture().limits.maxRunMs).toBe(1000);
  });
});

describe('readFilterStressReceipt', () => {
  it('accepts the fixture and refuses malformed receipts with a reason', () => {
    expect(typeof readFilterStressReceipt(RECEIPT)).toBe('object');
    expect(readFilterStressReceipt({ ...RECEIPT, gitSha: 'abc' })).toMatch(/gitSha/);
    expect(readFilterStressReceipt({ ...RECEIPT, cases: [] })).toMatch(/at least one case/);
    expect(readFilterStressReceipt({ ...RECEIPT, extra: 1 })).toMatch(/unknown key/);
    const c = gaussianCase({ id: 'a', side: 10, outcome: 'pass', processorMs: 1 });
    expect(readFilterStressReceipt(receipt([c, c]))).toMatch(/repeats/);
    expect(readFilterStressReceipt(receipt([{ ...c, processorMs: null }]))).toMatch(/no processor time/);
    expect(readFilterStressReceipt(receipt([{ ...c, phase: 'warmup' }]))).toMatch(/phase/);
    expect(readFilterStressReceipt(receipt([{ ...c, type: 'blur.lens' }]))).toMatch(/type/);
  });
});

/** A case of any request, with this build's plan. */
function anyCase(
  id: string,
  request: { type: string; params: Record<string, number>; width: number; height: number },
  outcome: string,
  processorMs: number | null
) {
  const plan = planFilterPeak({ ...request, hasSelection: false, stackLength: 1 });
  if (!plan.ok) throw new Error(plan.detail);
  return {
    id,
    ...request,
    version: 2,
    hasSelection: false,
    stackLength: 1,
    phase: 'apply',
    outcome,
    repetitions: outcome === 'pass' ? 3 : 1,
    processorMs,
    plannedGpuBytes: plan.gpuBytes,
    plannedCpuBytes: plan.cpuBytes,
  };
}
const PASSES = [
  gaussianCase({ id: 'p1000', side: 1000, outcome: 'pass', processorMs: 7 }),
  gaussianCase({ id: 'p4000', side: 4000, outcome: 'pass', processorMs: 110 }),
];
const qualifyWith = (
  cases: unknown[],
  limits: Record<string, number> = {},
  overrides: Record<string, unknown> = {}
) => {
  const r = receipt([...PASSES, ...cases]);
  const base = profileFor([r], overrides);
  return qualify({ ...base, limits: { ...base.limits, ...limits } }, [r]);
};

describe('qualifyFilterBudgetProfile: failures cap only the memory they can be blamed on', () => {
  it('a studio filter running out of memory (no GPU bytes) does not block qualification', () => {
    const oom = anyCase(
      'm8000',
      { type: 'noise.median', params: { radius: 1 }, width: 8000, height: 8000 },
      'out-of-memory',
      null
    );
    expect(qualifyWith([oom]).ok).toBe(true);
  });

  it('a GPU-form crash caps the GPU limit, not the CPU limit', () => {
    const crash = gaussianCase({ id: 'c2000', side: 2000, outcome: 'crash', processorMs: null });
    const failing = gaussianPlan(2000);
    const cpuCeiling = Math.floor(0.7 * gaussianPlan(4000).cpuBytes);
    expect(cpuCeiling).toBeGreaterThan(failing.cpuBytes);
    expect(qualifyWith([crash], { maxGpuBytesPerRun: failing.gpuBytes - 1, maxCpuBytesPerRun: cpuCeiling }).ok).toBe(
      true
    );
  });

  it('a CPU failure caps the CPU limit strictly: at the failing bytes refused, one below qualifies', () => {
    const oom = anyCase(
      'm1500',
      { type: 'noise.median', params: { radius: 1 }, width: 1500, height: 1500 },
      'out-of-memory',
      null
    );
    const failing = oom.plannedCpuBytes;
    expect(qualifyWith([oom], { maxCpuBytesPerRun: failing })).toMatchObject({ ok: false, kind: 'limit-not-derived' });
    expect(qualifyWith([oom], { maxCpuBytesPerRun: failing - 1 }).ok).toBe(true);
  });

  it.each(['crash', 'context-lost', 'out-of-memory'] as const)('a %s below a pass caps the GPU limit', (outcome) => {
    const failing = gaussianPlan(2000);
    const fail = gaussianCase({ id: 'f2000', side: 2000, outcome, processorMs: null });
    expect(qualifyWith([fail], { maxGpuBytesPerRun: failing.gpuBytes })).toMatchObject({ kind: 'limit-not-derived' });
    expect(qualifyWith([fail], { maxGpuBytesPerRun: failing.gpuBytes - 1 }).ok).toBe(true);
  });

  it.each(['timeout', 'refused'] as const)('a %s is not a memory failure', (outcome) => {
    const failing = gaussianPlan(2000);
    const fail = gaussianCase({ id: 'f2000', side: 2000, outcome, processorMs: null });
    expect(qualifyWith([fail], { maxGpuBytesPerRun: failing.gpuBytes }).ok).toBe(true);
  });

  it('the live side is the larger of width and height (a tall case)', () => {
    const tall = anyCase(
      'tall',
      { type: 'blur.gaussian', params: { radius: 2 }, width: 1000, height: 4500 },
      'pass',
      30
    );
    expect(qualifyWith([tall], { maxLiveSide: 4500 }).ok).toBe(true);
    expect(qualifyWith([tall], { maxLiveSide: 4501 })).toMatchObject({ kind: 'limit-not-derived' });
  });
});

describe('qualifyFilterBudgetProfile: the cost model is bounded on both sides', () => {
  const model = profileFor([RECEIPT]).costModel;
  const estimateFor = (side: number) => {
    const e = estimateReplayMs(gaussianPlan(side).stack, side * side, { gpu: 'available', model });
    if (!e.ok) throw new Error(e.detail);
    return e.ms;
  };
  const single = (processorMs: number) => {
    const r = receipt([gaussianCase({ id: 'g', side: 4000, outcome: 'pass', processorMs })]);
    return qualify(profileFor([r]), [r]);
  };

  it('a measurement equal to the estimate qualifies; one just above it does not', () => {
    const est = estimateFor(4000);
    expect(single(est).ok).toBe(true);
    expect(single(est + 1e-9)).toMatchObject({ kind: 'cost-model-underestimates' });
  });

  it(`the estimate may be at most ${MAX_OVERESTIMATE} times the measurement`, () => {
    const est = estimateFor(4000);
    expect(single((est / MAX_OVERESTIMATE) * (1 + 1e-12)).ok).toBe(true);
    expect(single((est / MAX_OVERESTIMATE) * (1 - 1e-9))).toMatchObject({ kind: 'cost-model-overestimates' });
  });

  it('a model with an absurd base or fixed cost is refused, not qualified into refusing every run', () => {
    const absurd = { ...model, processorBaseMsPerMp: 1e9 };
    expect(qualify(profileFor([RECEIPT], { costModel: absurd }))).toMatchObject({ kind: 'cost-model-overestimates' });
    const fixed = { ...model, processorFixedMs: 1000 };
    expect(qualify(profileFor([RECEIPT], { costModel: fixed }))).toMatchObject({ kind: 'cost-model-overestimates' });
  });

  describe('a MAX_TEXTURE_SIZE strip (16384 x 1, 0.016 MP) measured at 3 ms', () => {
    const strip = anyCase(
      'strip',
      { type: 'blur.gaussian', params: { radius: 2 }, width: 16384, height: 1 },
      'pass',
      3
    );
    const withStrip = receipt([...PASSES, strip]);
    const qualifyModel = (costModel: Record<string, unknown>) => {
      const base = profileFor([withStrip], { costModel });
      return qualify({ ...base, limits: { ...base.limits, maxLiveSide: 4000 } }, [withStrip]);
    };

    it('qualifies with an honest model that has a fixed per-call term', () => {
      // 4.3 + 0.016384 * (4.5 + 1.9 + 0.038 * 6) = 4.41 ms: at least 3 ms and at most 9 ms.
      expect(qualifyModel(model).ok).toBe(true);
    });

    it('is refused with the fixed term at 0: the per-MP terms cannot cover a fixed cost', () => {
      expect(qualifyModel({ ...model, processorFixedMs: 0 })).toMatchObject({ kind: 'cost-model-underestimates' });
    });

    it('cannot be covered by inflating the per-MP base instead: the 1 MP case is then over 3 x', () => {
      // 3 ms over 0.016384 MP needs a base of about 183 ms/MP; the 1 MP case measured 7 ms then estimates ~185 ms.
      expect(qualifyModel({ ...model, processorFixedMs: 0, processorBaseMsPerMp: 200 })).toMatchObject({
        kind: 'cost-model-overestimates',
      });
    });
  });

  it('the cost model schema refuses a missing or invalid fixed term and unknown keys', () => {
    const { processorFixedMs: _drop, ...missing } = model;
    expect(qualify(profileFor([RECEIPT], { costModel: missing }))).toMatchObject({ kind: 'invalid-profile' });
    expect(qualify(profileFor([RECEIPT], { costModel: { ...model, processorFixedMs: -1 } }))).toMatchObject({
      kind: 'invalid-profile',
    });
    expect(qualify(profileFor([RECEIPT], { costModel: { ...model, extra: 1 } }))).toMatchObject({
      kind: 'invalid-profile',
    });
  });
});

describe('qualifyFilterBudgetProfile: software renderers', () => {
  it.each([
    'Google SwiftShader',
    'llvmpipe (LLVM 15.0.7, 256 bits)',
    'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)',
  ])('%s is refused', (renderer) => {
    const fp = { ...FINGERPRINT, renderer };
    const r = { ...RECEIPT, fingerprint: fp };
    expect(qualify(profileFor([r], { fingerprint: fp }), [r], fp)).toMatchObject({ kind: 'software-renderer' });
  });
});

describe('receipt diagnostics', () => {
  it('an optional diagnostics object per receipt and per case is accepted, ignored by the rules and digested', () => {
    const [first, ...rest] = RECEIPT.cases as Record<string, unknown>[];
    const withDiagnostics = {
      ...RECEIPT,
      diagnostics: { rendererRssPeakBytes: 1_234_567, notes: ['warm'] },
      cases: [{ ...first, diagnostics: { gpuProcessBytes: 99, longTasks: [{ ms: 51 }] } }, ...rest],
    };
    expect(typeof readFilterStressReceipt(withDiagnostics)).toBe('object');
    expect(qualify(profileFor([withDiagnostics]), [withDiagnostics]).ok).toBe(true);
    expect(filterBudgetDigest(withDiagnostics)).not.toBe(filterBudgetDigest(RECEIPT));
    // The profile names the plain receipt's digest: the receipt with diagnostics is another receipt.
    expect(qualify(profileFor([RECEIPT]), [withDiagnostics])).toMatchObject({ kind: 'receipt-set-mismatch' });
  });

  it('diagnostics must be a bounded object; other unknown keys are still refused', () => {
    expect(readFilterStressReceipt({ ...RECEIPT, diagnostics: 5 })).toMatch(/diagnostics must be an object/);
    expect(
      readFilterStressReceipt({
        ...RECEIPT,
        diagnostics: { blob: 'x'.repeat(500), list: Array.from({ length: 200 }, () => 'y'.repeat(400)) },
      })
    ).toMatch(/over 65536/);
    const [first, ...rest] = RECEIPT.cases as Record<string, unknown>[];
    expect(readFilterStressReceipt({ ...RECEIPT, cases: [{ ...first, diagnostics: [] }, ...rest] })).toMatch(
      /cases\[0\]\.diagnostics/
    );
    expect(readFilterStressReceipt({ ...RECEIPT, cases: [{ ...first, rss: 1 }, ...rest] })).toMatch(/unknown key rss/);
  });
});
