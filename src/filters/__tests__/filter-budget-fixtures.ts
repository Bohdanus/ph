import {
  FILTER_BUDGET_PROFILE_SCHEMA,
  FILTER_STRESS_RECEIPT_SCHEMA,
  filterBudgetDigest,
  qualifyFilterBudgetProfile,
  type QualifiedFilterBudgetProfile,
} from '../filter-budget-profile';
import { planFilterPeak } from '../filter-memory-plan';

/** Test fixtures for the filter budget profile: a receipt, a profile derived from it, and their digests. */

export const FINGERPRINT = {
  renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)',
  gpuVendor: 'Google Inc. (Apple)',
  driver: 'ANGLE Metal 2.1',
  browserBuild: 'Chrome 158.0.8127.108',
  deviceMemory: 8,
  hardwareConcurrency: 11,
  os: 'macOS 27.2.1',
};

type CaseSpec = Readonly<{
  id: string;
  side: number;
  outcome: 'pass' | 'crash' | 'context-lost' | 'out-of-memory' | 'timeout' | 'refused';
  processorMs: number | null;
}>;

/** A Gaussian r = 2 case on a square raster, with the plan this build computes for it. */
export function gaussianCase({ id, side, outcome, processorMs }: CaseSpec) {
  const plan = planFilterPeak({
    type: 'blur.gaussian',
    params: { radius: 2 },
    width: side,
    height: side,
    hasSelection: false,
    stackLength: 1,
  });
  if (!plan.ok) throw new Error(plan.detail);
  return {
    id,
    type: 'blur.gaussian',
    version: 2,
    params: { radius: 2 },
    width: side,
    height: side,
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

export const gaussianPlan = (side: number) => {
  const plan = planFilterPeak({
    type: 'blur.gaussian',
    params: { radius: 2 },
    width: side,
    height: side,
    hasSelection: false,
    stackLength: 1,
  });
  if (!plan.ok) throw new Error(plan.detail);
  return plan;
};

export function receipt(cases: unknown[], runId = 'stress-2026-12-18T10-00') {
  return {
    schema: FILTER_STRESS_RECEIPT_SCHEMA,
    runId,
    gitSha: '0123456789abcdef0123456789abcdef01234567',
    fingerprint: { ...FINGERPRINT },
    cases,
  };
}

/** Cases at 1000, 2000 and 4000 px a side pass; 6000 crashes. */
export const RECEIPT = receipt([
  gaussianCase({ id: 'g1000', side: 1000, outcome: 'pass', processorMs: 7 }),
  gaussianCase({ id: 'g2000', side: 2000, outcome: 'pass', processorMs: 25 }),
  gaussianCase({ id: 'g4000', side: 4000, outcome: 'pass', processorMs: 110 }),
  gaussianCase({ id: 'g6000', side: 6000, outcome: 'crash', processorMs: null }),
]);

export function profileFor(receipts: unknown[], overrides: Record<string, unknown> = {}) {
  const largest = gaussianPlan(4000);
  return {
    schema: FILTER_BUDGET_PROFILE_SCHEMA,
    fingerprint: { ...FINGERPRINT },
    limits: {
      maxGpuBytesPerRun: Math.floor(0.7 * largest.gpuBytes),
      maxCpuBytesPerRun: Math.floor(0.7 * largest.cpuBytes),
      maxLiveSide: 4000,
      maxRunMs: 1000,
      maxStackMs: 4000,
    },
    costModel: {
      processorFixedMs: 4.3,
      processorBaseMsPerMp: 4.5,
      gpu: {
        'adjustment.invert': { msPerMp: 0, msPerMpPerHaloPx: 0 },
        'blur.gaussian': { msPerMp: 1.9, msPerMpPerHaloPx: 0.038 },
        'sharpen.unsharp-mask': { msPerMp: 5.9, msPerMpPerHaloPx: 0.038 },
        'other.high-pass': { msPerMp: 4.9, msPerMpPerHaloPx: 0.038 },
        'other.fringe-reduction': { msPerMp: 0, msPerMpPerHaloPx: 2 },
      },
    },
    derivation: { rule: 'fraction-of-largest-passing', fraction: 0.7 },
    measurementRef: 'test-results/filter-stress/2026-12-18T10-00.json',
    receiptDigests: receipts.map((r) => filterBudgetDigest(r)),
    ...overrides,
  };
}

export function qualifiedFixture(): QualifiedFilterBudgetProfile {
  const profile = profileFor([RECEIPT]);
  const result = qualifyFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  });
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.profile;
}
