import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getFilterBudgetProfile, setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';
import { runnerGpuAvailable, runnerGpuMaxSide } from '../filter-run-admission.ts';

/**
 * PEWORK-1033 review: the two branches of `installFilterBudgetProfile` that the first slice's tests cannot reach (a
 * qualifier that throws; a qualified profile the injection point then refuses) must fail closed too, and the Gallery's
 * default GPU probes must read the runner and survive one that throws.
 */

const control = vi.hoisted(() => ({
  qualifyThrows: false,
  setRefuses: false,
  runner: 'none' as 'none' | 'ok' | 'throws',
}));

vi.mock('../../filters/filter-budget-profile.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/filter-budget-profile.ts')>();
  return {
    ...actual,
    qualifyFilterBudgetProfile: (...args: Parameters<typeof actual.qualifyFilterBudgetProfile>) => {
      if (control.qualifyThrows) throw new Error('the qualifier exploded');
      return actual.qualifyFilterBudgetProfile(...args);
    },
  };
});

vi.mock('../../filters/filter-admission.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/filter-admission.ts')>();
  return {
    ...actual,
    setFilterBudgetProfile: (profile: unknown) =>
      control.setRefuses && profile !== null ? false : actual.setFilterBudgetProfile(profile),
  };
});

vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return {
    ...actual,
    getWebGL2FilterRunner: () => {
      if (control.runner === 'throws') throw new Error('no context');
      return control.runner === 'ok' ? ({ maxTextureSize: 4096 } as never) : null;
    },
  };
});

beforeEach(() => {
  control.qualifyThrows = false;
  control.setRefuses = false;
  control.runner = 'none';
  setFilterBudgetProfile(null);
});

afterEach(() => {
  setFilterBudgetProfile(null);
});

const source = () => {
  const profile = profileFor([RECEIPT]);
  return {
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  };
};

describe('installFilterBudgetProfile fails closed on every refusal path', () => {
  it('a qualifier that throws removes the profile installed before it', () => {
    expect(installFilterBudgetProfile(source())).toMatchObject({ installed: true });
    expect(getFilterBudgetProfile()).not.toBeNull();
    control.qualifyThrows = true;
    expect(installFilterBudgetProfile(source())).toEqual({
      installed: false,
      kind: 'invalid-input',
      detail: 'the source cannot be read',
    });
    expect(getFilterBudgetProfile()).toBeNull();
  });

  it('a qualified profile that the injection point then refuses removes the profile installed before it', () => {
    expect(installFilterBudgetProfile(source())).toMatchObject({ installed: true });
    expect(getFilterBudgetProfile()).not.toBeNull();
    control.setRefuses = true;
    expect(installFilterBudgetProfile(source())).toMatchObject({ installed: false, kind: 'invalid-profile' });
    expect(getFilterBudgetProfile()).toBeNull();
  });
});

describe('the Gallery default GPU probes', () => {
  it('read the runner: none is unavailable with an unknown limit, one reports its texture limit', () => {
    control.runner = 'none';
    expect([runnerGpuAvailable(), runnerGpuMaxSide()]).toEqual([false, null]);
    control.runner = 'ok';
    expect([runnerGpuAvailable(), runnerGpuMaxSide()]).toEqual([true, 4096]);
  });

  it('never throw: a runner that throws is unavailable with an unknown limit', () => {
    control.runner = 'throws';
    expect([runnerGpuAvailable(), runnerGpuMaxSide()]).toEqual([false, null]);
  });
});
