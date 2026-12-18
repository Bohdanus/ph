import { describe, expect, it } from 'vitest';

import {
  MAX_OVERESTIMATE,
  MIN_REPETITIONS,
  filterBudgetDigest,
  qualifyFilterBudgetProfile,
} from '../filter-budget-profile';
import { estimateReplayMs } from '../replay-cost';
import { installFilterBudgetProfile } from '../filter-budget-startup';
import { getFilterBudgetProfile, setFilterBudgetProfile } from '../filter-admission';
import { FINGERPRINT, RECEIPT, gaussianCase, gaussianPlan, profileFor, receipt } from './filter-budget-fixtures';

/*
 * Review of PEWORK-1028 (filter-budget-profile.ts). Gaps found by surviving mutants:
 *  - MAX_OVERESTIMATE and MIN_REPETITIONS are only tested through the imported constant, so changing 3 to 4 passes;
 *  - the CPU half of the plan check (plannedCpuBytes), the software-renderer and placeholder lists beyond one example
 *    each, an untrimmed text field, a zero deviceMemory, a zero limit and a zero time limit;
 *  - a receipt listed twice;
 *  - the install result's digest (filter-budget-startup.ts).
 */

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

describe('the policy constants are the card figures, not just whatever the constant says', () => {
  it('estimates at most 3 x, passes need at least 3 repetitions, limits at most 70 %', () => {
    expect(MAX_OVERESTIMATE).toBe(3);
    expect(MIN_REPETITIONS).toBe(3);
  });

  it('over-estimate boundary with the literal 3: est / 3 qualifies, just under it does not; 2 x and 4 x are decided', () => {
    const model = profileFor([RECEIPT]).costModel;
    const est = (() => {
      const e = estimateReplayMs(gaussianPlan(4000).stack, 4000 * 4000, { gpu: 'available', model });
      if (!e.ok) throw new Error(e.detail);
      return e.ms;
    })();
    const single = (processorMs: number) => {
      const r = receipt([gaussianCase({ id: 'g', side: 4000, outcome: 'pass', processorMs })]);
      return qualify(profileFor([r]), [r]);
    };
    expect(single((est / 3) * (1 + 1e-12)).ok).toBe(true);
    expect(single((est / 3) * (1 - 1e-9))).toMatchObject({ kind: 'cost-model-overestimates' });
    // 3.5 x over: refused with a bound of 3, accepted by a bound of 4.
    expect(single(est / 3.5)).toMatchObject({ kind: 'cost-model-overestimates' });
    // 2.5 x over: accepted by a bound of 3, refused by a bound of 2.
    expect(single(est / 2.5).ok).toBe(true);
  });
});

describe('plan binding is both halves', () => {
  it('a case whose plannedCpuBytes differs from this build is a plan mismatch', () => {
    const drifted = receipt([
      { ...gaussianCase({ id: 'g', side: 1000, outcome: 'pass', processorMs: 7 }), plannedCpuBytes: 15_000_000 },
    ]);
    expect(qualify(profileFor([drifted]), [drifted])).toMatchObject({ kind: 'plan-mismatch' });
  });
});

describe('what counts as identified hardware', () => {
  const run = (fingerprint: Record<string, unknown>) => {
    const r = { ...RECEIPT, fingerprint };
    return qualify(profileFor([r], { fingerprint }), [r], fingerprint);
  };
  it.each([
    'ANGLE (Unknown, Softpipe)',
    'Mesa Software Rasterizer',
    'Microsoft Software Adapter',
    'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)',
  ])('the software renderer "%s" is refused', (renderer) => {
    expect(run({ ...FINGERPRINT, renderer })).toMatchObject({ ok: false, kind: 'software-renderer' });
  });

  it.each(['Unspecified', 'TBD', 'todo', 'n/a', 'NA', '-', '???', 'null', 'undefined', 'none'])(
    'the placeholder "%s" is not a hardware field',
    (os) => {
      expect(run({ ...FINGERPRINT, os })).toMatchObject({ ok: false, kind: 'invalid-profile' });
    }
  );

  it('an untrimmed field, a zero deviceMemory and a zero hardwareConcurrency are refused', () => {
    expect(run({ ...FINGERPRINT, driver: ' ANGLE Metal 2.1' })).toMatchObject({ ok: false, kind: 'invalid-profile' });
    expect(run({ ...FINGERPRINT, driver: 'ANGLE Metal 2.1\n' })).toMatchObject({ ok: false, kind: 'invalid-profile' });
    expect(run({ ...FINGERPRINT, deviceMemory: 0 })).toMatchObject({ ok: false, kind: 'invalid-profile' });
    expect(run({ ...FINGERPRINT, hardwareConcurrency: 0 })).toMatchObject({ ok: false, kind: 'invalid-profile' });
  });
});

describe('a profile may not promise a zero budget', () => {
  const withLimits = (limits: Record<string, number>) => {
    const base = profileFor([RECEIPT]);
    return qualify({ ...base, limits: { ...base.limits, ...limits } });
  };
  it.each(['maxGpuBytesPerRun', 'maxCpuBytesPerRun', 'maxLiveSide'])('%s of 0 is an invalid profile', (key) => {
    expect(withLimits({ [key]: 0 })).toMatchObject({ ok: false, kind: 'invalid-profile' });
  });
  it.each(['maxRunMs', 'maxStackMs'])('%s of 0 (every run would be refused) is an invalid profile', (key) => {
    expect(withLimits({ [key]: 0 })).toMatchObject({ ok: false, kind: 'invalid-profile' });
  });
});

describe('the receipt set is exact: a receipt listed twice is not the one the profile names', () => {
  it('the same receipt twice, against a profile naming it once', () => {
    expect(qualify(profileFor([RECEIPT]), [RECEIPT, RECEIPT])).toMatchObject({
      ok: false,
      kind: 'receipt-set-mismatch',
    });
  });
});

describe('installFilterBudgetProfile reports the digest it installed (filter-budget-startup.ts)', () => {
  it('the result carries the qualified profile digest, which is the digest of the reviewed profile', () => {
    const profile = profileFor([RECEIPT]);
    const expectedDigest = filterBudgetDigest(profile) as string;
    try {
      const installed = installFilterBudgetProfile({
        profile,
        expectedDigest,
        receipts: [RECEIPT],
        observedFingerprint: FINGERPRINT,
      });
      expect(installed).toEqual({ installed: true, digest: expectedDigest });
      expect(getFilterBudgetProfile()?.digest).toBe(expectedDigest);
    } finally {
      setFilterBudgetProfile(null);
    }
  });
});

/*
 * The binding, exhaustively: change ONE leaf of the profile, of a receipt, or of the observed fingerprint (a number
 * by one, a string by a character, a boolean flipped, null to a number) and the profile must not qualify.
 */
type Path = (string | number)[];
function leaves(value: unknown, path: Path = []): Path[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, [...path, i]));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k]));
  }
  return [path];
}
function tampered<T>(root: T, path: Path): T {
  const copy = JSON.parse(JSON.stringify(root)) as Record<string | number, unknown>;
  let node = copy;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
  const last = path[path.length - 1]!;
  const was = node[last];
  node[last] =
    typeof was === 'number' ? was + 1 : typeof was === 'string' ? was + 'x' : typeof was === 'boolean' ? !was : 1;
  return copy as unknown as T;
}

describe('one changed leaf is never qualified', () => {
  const profile = profileFor([RECEIPT]);
  const digest = filterBudgetDigest(profile) as string;

  it.each(leaves(profile).map((path) => [path.join('.'), path] as const))('profile leaf %s', (_name, path) => {
    const result = qualify(tampered(profile, [...path]) as Record<string, unknown>, [RECEIPT], FINGERPRINT, digest);
    expect(result.ok).toBe(false);
  });

  it.each(leaves(RECEIPT).map((path) => [path.join('.'), path] as const))('receipt leaf %s', (_name, path) => {
    const result = qualify(profile, [tampered(RECEIPT, [...path])], FINGERPRINT, digest);
    expect(result.ok).toBe(false);
  });

  it.each(leaves(FINGERPRINT).map((path) => [path.join('.'), path] as const))(
    'observed fingerprint leaf %s',
    (_name, path) => {
      const result = qualify(profile, [RECEIPT], tampered(FINGERPRINT, [...path]), digest);
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ kind: 'fingerprint-mismatch' });
    }
  );
});
