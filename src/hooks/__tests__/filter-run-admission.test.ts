import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  filterAdmissionRefusal,
  filterLiveGpuState,
  filterDialogAdmissionRefusal,
  filterGalleryAdmissionRefusal,
} from '../filter-run-admission.ts';
import { rasterCommandBudgetRefusal } from '../raster-command-refusal.ts';
import { getFilterBudgetProfile, setFilterBudgetProfile } from '../../filters/filter-admission.ts';
import { installFilterBudgetProfile } from '../../filters/filter-budget-startup.ts';
import { filterBudgetDigest } from '../../filters/filter-budget-profile.ts';
import { FINGERPRINT, RECEIPT, profileFor } from '../../filters/__tests__/filter-budget-fixtures.ts';

/**
 * PEWORK-1033 (FLT-WIRE1): the mapping from the admission gate's answers to the refusals the user reads, the one
 * profile injection point, and the proof that replay cannot reach admission: no module the `filter` processor or
 * history replay loads imports it.
 */

afterEach(() => {
  setFilterBudgetProfile(null);
  vi.restoreAllMocks();
});

const source = (limits: Record<string, number> = {}) => {
  const base = profileFor([RECEIPT]);
  const profile = { ...base, limits: { ...base.limits, ...limits } };
  return {
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  };
};

describe('filterLiveGpuState', () => {
  it('is available with a runner in hand, whatever the lifecycle says', () => {
    for (const state of ['unknown', 'available', 'lost', 'restoring', 'blocked'] as const) {
      expect(filterLiveGpuState(true, { state })).toBe('available');
    }
  });

  it("is the lifecycle's state without a runner, and unavailable when the lifecycle claims a GPU there is not", () => {
    expect(filterLiveGpuState(false, { state: 'lost' })).toBe('lost');
    expect(filterLiveGpuState(false, { state: 'restoring' })).toBe('restoring');
    expect(filterLiveGpuState(false, { state: 'blocked' })).toBe('blocked');
    expect(filterLiveGpuState(false, { state: 'unknown' })).toBe('unknown');
    expect(filterLiveGpuState(false, { state: 'available' })).toBe('unavailable');
    expect(filterLiveGpuState(false, null)).toBe('unavailable');
    expect(filterLiveGpuState(false, undefined)).toBe('unavailable');
  });
});

describe('filterAdmissionRefusal: every gate code', () => {
  it('keeps the code and the sentence for needs-gpu and the three budget codes', () => {
    for (const code of ['needs-gpu', 'over-memory-budget', 'over-time-budget', 'over-replay-freeze-ceiling'] as const) {
      for (const purpose of ['preview', 'commit'] as const) {
        const refused = filterAdmissionRefusal(code, `estimate for ${code}`, purpose, 'Gaussian Blur');
        expect(refused).toEqual({ code, message: `estimate for ${code}` });
        expect(Object.isFrozen(refused)).toBe(true);
      }
    }
  });

  it("ends the gate's sentence the way the other raster-command refusals do", () => {
    for (const code of ['needs-gpu', 'over-memory-budget', 'over-time-budget'] as const) {
      expect(filterAdmissionRefusal(code, 'Needs 3 MiB. Your image is unchanged.', 'preview', 'Invert').message).toBe(
        'Needs 3 MiB. Nothing was changed.'
      );
    }
    expect(
      filterAdmissionRefusal('over-memory-budget', 'Your image is unchanged. Needs 3 MiB.', 'preview', 'Invert')
        .message,
      'only the closing sentence'
    ).toBe('Your image is unchanged. Needs 3 MiB.');
  });

  it("turns a request the gate cannot read into the command's own failure for that purpose, and logs it", () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(filterAdmissionRefusal('invalid-request', 'x', 'preview', 'Gaussian Blur')).toEqual({
      code: 'preview-failed',
      message: 'Gaussian Blur could not preview on this layer.',
    });
    expect(filterAdmissionRefusal('invalid-request', 'x', 'commit', 'Gaussian Blur')).toEqual({
      code: 'commit-refused',
      message: 'Gaussian Blur could not be applied to this layer. Nothing was changed.',
    });
    expect(logged).toHaveBeenCalledTimes(2);
  });
});

describe('rasterCommandBudgetRefusal', () => {
  it("uses the gate's estimate when there is one", () => {
    expect(rasterCommandBudgetRefusal('over-memory-budget', 'Invert', 'needs 3 MiB')).toEqual({
      code: 'over-memory-budget',
      message: 'needs 3 MiB',
    });
  });

  it('has a sentence of its own for each code when there is none', () => {
    expect(rasterCommandBudgetRefusal('over-memory-budget', 'Invert', '  ')).toEqual({
      code: 'over-memory-budget',
      message:
        'Invert needs more memory than this device was measured to handle for a layer this size. Try a smaller layer. Nothing was changed.',
    });
    expect(rasterCommandBudgetRefusal('over-time-budget', 'Invert')).toEqual({
      code: 'over-time-budget',
      message:
        'Invert would take longer than this device allows for one step on a layer this size. Try a smaller radius or layer. Nothing was changed.',
    });
    expect(rasterCommandBudgetRefusal('over-replay-freeze-ceiling', 'Invert')).toEqual({
      code: 'over-replay-freeze-ceiling',
      message:
        'Invert on a layer this size would freeze the page for too long when it is undone or redone. Nothing was changed.',
    });
  });
});

describe('the dialog and gallery entry points', () => {
  const dialogRun = {
    type: 'adjustment.invert' as const,
    params: {},
    width: 64,
    height: 48,
    hasSelection: false,
    purpose: 'preview' as const,
    gpuState: 'available' as const,
    maxTextureSize: 16384,
  };
  const galleryRun = {
    stack: { version: 1 as const, filters: [{ id: 'f1', type: 'adjustment.invert' as const, enabled: true }] },
    width: 10,
    height: 10,
    hasSelection: false,
    purpose: 'preview' as const,
    gpuState: 'available' as const,
    maxTextureSize: 16384,
  };

  it('admit anything the GPU can take with no profile installed (the budgets are inactive)', () => {
    expect(getFilterBudgetProfile()).toBeNull();
    expect(filterDialogAdmissionRefusal({ ...dialogRun, width: 16384, height: 1525 }, 'Invert')).toBeNull();
    expect(filterGalleryAdmissionRefusal({ ...galleryRun, width: 16384, height: 1525 }, 'Filter Gallery')).toBeNull();
  });

  it('refuse needs-gpu with no profile: no GPU, or a side over the texture limit', () => {
    expect(filterDialogAdmissionRefusal({ ...dialogRun, gpuState: 'lost' }, 'Invert')?.code).toBe('needs-gpu');
    expect(filterDialogAdmissionRefusal({ ...dialogRun, maxTextureSize: 63 }, 'Invert')?.code).toBe('needs-gpu');
    expect(filterDialogAdmissionRefusal({ ...dialogRun, maxTextureSize: 64 }, 'Invert')).toBeNull();
    expect(filterGalleryAdmissionRefusal({ ...galleryRun, gpuState: 'blocked' }, 'Filter Gallery')?.code).toBe(
      'needs-gpu'
    );
    expect(filterGalleryAdmissionRefusal({ ...galleryRun, maxTextureSize: 9 }, 'Filter Gallery')?.code).toBe(
      'needs-gpu'
    );
  });

  it('an unknown texture limit (null) skips the check; 0 is a bad request, not unknown', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(filterDialogAdmissionRefusal({ ...dialogRun, maxTextureSize: null }, 'Invert')).toBeNull();
    expect(filterDialogAdmissionRefusal({ ...dialogRun, maxTextureSize: 0 }, 'Invert')?.code).toBe('preview-failed');
    expect(filterDialogAdmissionRefusal({ ...dialogRun, maxTextureSize: 0, purpose: 'commit' }, 'Invert')?.code).toBe(
      'commit-refused'
    );
  });
});

describe('installFilterBudgetProfile: the one injection point', () => {
  it('installs a profile that qualifies, and the gate then uses it', () => {
    const installed = installFilterBudgetProfile(source({ maxLiveSide: 63 }));
    expect(installed).toMatchObject({ installed: true });
    expect(getFilterBudgetProfile()?.limits.maxLiveSide).toBe(63);
    expect(
      filterDialogAdmissionRefusal(
        {
          type: 'adjustment.invert',
          params: {},
          width: 64,
          height: 48,
          hasSelection: false,
          purpose: 'preview',
          gpuState: 'available',
          maxTextureSize: null,
        },
        'Invert'
      )?.code
    ).toBe('over-memory-budget');
  });

  it('refuses a profile that does not qualify and removes the one installed before it (fails closed)', () => {
    expect(installFilterBudgetProfile(source())).toMatchObject({ installed: true });
    const other = { ...source(), observedFingerprint: { ...FINGERPRINT, renderer: 'another GPU' } };
    expect(installFilterBudgetProfile(other)).toMatchObject({ installed: false, kind: 'fingerprint-mismatch' });
    expect(getFilterBudgetProfile()).toBeNull();
  });

  it('refuses a profile whose digest is not the reviewed one, and anything that is not a source', () => {
    expect(
      installFilterBudgetProfile({ ...source(), expectedDigest: filterBudgetDigest({ another: 'profile' }) })
    ).toMatchObject({
      installed: false,
      kind: 'profile-digest-mismatch',
    });
    expect(installFilterBudgetProfile(42 as never)).toMatchObject({ installed: false });
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
        ownKeys() {
          throw new Error('trap');
        },
      }
    );
    expect(installFilterBudgetProfile(hostile as never)).toMatchObject({ installed: false });
    expect(getFilterBudgetProfile()).toBeNull();
  });

  it('with null removes the profile: the budgets are off again', () => {
    installFilterBudgetProfile(source());
    expect(installFilterBudgetProfile(null)).toEqual({
      installed: false,
      kind: 'no-profile',
      detail: 'no profile: the budgets are off',
    });
    expect(getFilterBudgetProfile()).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// source scans

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const src = join(repositoryRoot, 'src');

function productionFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === '__mocks__') continue;
      files.push(...productionFiles(path));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      files.push(path);
    }
  }
  return files;
}

/** Every relative module a file imports or re-exports, statically or dynamically, resolved to a path. */
function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const specifiers = [
    ...text.matchAll(/(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]/g),
    ...text.matchAll(/import\s*['"]([^'"]+)['"]/g),
    ...text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((match) => match[1]!);
  const resolved: string[] = [];
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.')) continue;
    const base = resolve(dirname(file), specifier);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
    const found = candidates.find((candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate));
    if (found) resolved.push(found);
  }
  return resolved;
}

const ADMISSION = join(src, 'filters/filter-admission.ts');
const RUN_ADMISSION = join(src, 'hooks/filter-run-admission.ts');
const STARTUP = join(src, 'filters/filter-budget-startup.ts');

describe('replay never reaches admission', () => {
  it('no production file under src/tools, src/contexts or src/engine imports the admission modules', () => {
    const offenders = ['tools', 'contexts', 'engine']
      .flatMap((directory) => productionFiles(join(src, directory)))
      .filter((file) => importsOf(file).some((target) => target === ADMISSION || target === RUN_ADMISSION))
      .map((file) => relative(repositoryRoot, file));
    expect(offenders).toEqual([]);
  });

  it('nothing the filter processor or history replay loads, at any depth, imports filter-admission', () => {
    // The import closure of the replay entry points: the `filter` processor (which replays every filter step)
    // and the history navigation that calls it.
    const roots = ['tools/filter.ts', 'tools/toolProcessors.ts', 'contexts/useHistory.ts'].map((path) =>
      join(src, path)
    );
    const seen = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...importsOf(file));
    }
    expect(seen.size, 'the closure was walked').toBeGreaterThan(20);
    expect([...seen].filter((file) => file === ADMISSION || file === RUN_ADMISSION || file === STARTUP)).toEqual([]);
  });

  it('the only production importers of filter-admission are the hooks seam and the startup injection point', () => {
    const importers = productionFiles(src)
      .filter((file) => importsOf(file).includes(ADMISSION))
      .map((file) => relative(src, file))
      .sort();
    expect(importers).toEqual(['filters/filter-budget-startup.ts', 'hooks/filter-run-admission.ts']);
  });

  it('only the startup injection point calls setFilterBudgetProfile in production', () => {
    const callers = productionFiles(src)
      .filter((file) => file !== ADMISSION)
      .filter((file) => /\bsetFilterBudgetProfile\b/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(src, file));
    expect(callers).toEqual(['filters/filter-budget-startup.ts']);
  });

  it('the scan sees an import when there is one (control)', () => {
    expect(importsOf(RUN_ADMISSION)).toContain(ADMISSION);
    expect(importsOf(join(src, 'hooks/useFilterDialog.ts'))).toContain(RUN_ADMISSION);
    expect(importsOf(join(src, 'hooks/useFilterGallery.ts'))).toContain(RUN_ADMISSION);
  });
});
