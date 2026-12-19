// WHERE: new file src/filters/__tests__/filter-admission.grouping.review.test.ts (or paste the `describe` into
// filter-admission.review.test.ts, which already has planOf / qualify / profileWith / bigProfile).
// WHY: the card's `grouped()` helper replaced toLocaleString('en-US') in four messages, but the suite only
// exercises it for the texture limit (16,384) and two MiB figures; two mutants survive:
//   G10  `(${grouped(limits.maxLiveSide)} pixels on a side)` -> `(${limits.maxLiveSide} ...)`  (live side >= 1000 never printed)
//   G06  `n < 0 ? ...` -> `n <= 0 ? ...`   ("0 MiB" would print as "-0 MiB"; a budget under 1 MiB rounds down to 0)
// Both tests PASS at HEAD and FAIL on the mutant (proved in the review report).
import { describe, expect, it } from 'vitest';

import { admitFilterRun } from '../filter-admission';
import {
  filterBudgetDigest,
  qualifyFilterBudgetProfile,
  type QualifiedFilterBudgetProfile,
} from '../filter-budget-profile';
import { planFilterPeak, type FilterMemoryPlan } from '../filter-memory-plan';
import { FINGERPRINT, RECEIPT, gaussianCase, profileFor, receipt } from './filter-budget-fixtures';

const LIVE = { gpuState: 'available', maxTextureSize: 16384 } as const;
const GAUSS = { type: 'blur.gaussian', params: { radius: 2 }, width: 1000, height: 1000 };

function planOf(input: Record<string, unknown>): FilterMemoryPlan {
  const plan = planFilterPeak({ hasSelection: false, stackLength: 1, ...input });
  if (!plan.ok) throw new Error(plan.detail);
  return plan;
}

function qualify(profile: Record<string, unknown>, receipts: unknown[]): QualifiedFilterBudgetProfile {
  const result = qualifyFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts,
    observedFingerprint: FINGERPRINT,
  });
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.profile;
}

const messageOf = (refused: unknown) => (refused as { message: string }).message;

describe('admission messages: grouping and zero (PEWORK-1030 grouped() helper)', () => {
  it('a live-side limit of a thousand or more is grouped: "9,000 pixels on a side"', () => {
    // A receipt that passed at 9000 x 9000 lets the profile's maxLiveSide be 9000 (derivation: at most the largest passing side).
    const bigReceipt = receipt(
      [
        gaussianCase({ id: 'g1000', side: 1000, outcome: 'pass', processorMs: 30 }),
        gaussianCase({ id: 'g9000', side: 9000, outcome: 'pass', processorMs: 2200 }),
      ],
      'big'
    );
    const base = profileFor([bigReceipt]);
    const plan9000 = planOf({ ...GAUSS, width: 9000, height: 9000 });
    const profile = qualify(
      {
        ...base,
        costModel: { ...base.costModel, processorBaseMsPerMp: 47.872 },
        limits: {
          maxGpuBytesPerRun: Math.floor(0.7 * plan9000.gpuBytes),
          maxCpuBytesPerRun: Math.floor(0.7 * plan9000.cpuBytes),
          maxLiveSide: 9000,
          maxRunMs: 3_000_000,
          maxStackMs: 3_000_000,
        },
      },
      [bigReceipt]
    );
    const wide = planOf({ ...GAUSS, width: 9500, height: 1000 });
    const refused = admitFilterRun({ plan: wide, profile, live: LIVE });
    expect(refused).toMatchObject({ ok: false, reason: 'over-memory-budget' });
    expect(messageOf(refused)).toBe(
      'Gaussian Blur on this 9500 x 1000 layer is past what this device was measured to handle (9,000 pixels on a side). This is an estimate from measurements on this hardware. Try a smaller layer. Your image is unchanged.'
    );
  });

  it('a GPU budget under one MiB rounds down to "0 MiB", never "-0 MiB"', () => {
    const plan = planOf(GAUSS);
    const base = profileFor([RECEIPT]);
    const profile = qualify({ ...base, limits: { ...base.limits, maxGpuBytesPerRun: 500_000 } }, [RECEIPT]);
    const refused = admitFilterRun({ plan, profile, live: LIVE });
    expect(refused).toMatchObject({ ok: false, reason: 'over-memory-budget' });
    expect(messageOf(refused)).toBe(
      "Gaussian Blur on this 1000 x 1000 layer needs an estimated 20 MiB of GPU memory; this device's measured budget is 0 MiB. This is an estimate and the real need can be higher. Try a smaller layer. Your image is unchanged."
    );
  });
});
