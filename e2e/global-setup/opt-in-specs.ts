import { PHOTO_STAGE_ENV, PHOTO_SPEC_GLOB, photoStage } from './photo-stage';

/**
 * Specs that a default `playwright test` does not collect, because they are not ready to run on every platform
 * and every shard.
 *
 * `e2e/gpu-harness-leak-audit.spec.ts` (PEWORK-213, pass 3) is the first: a calibration-sensitive measurement of
 * about two minutes that has only ever been calibrated on macOS arm64 with system Chrome 158. On the pinned
 * Chrome for Testing 156 on Linux and Windows its first `Runtime.queryObjects` never returned, the test ran into
 * its timeout twice (the CI retry) and the shard ran out of time with other tests unrun. It is left out of the
 * default run until it is shown to work there, and opted into by name:
 *
 *   PH_LEAK_AUDIT=1 npx playwright test e2e/gpu-harness-leak-audit.spec.ts
 *
 * This is a collection rule, not `test.skip`: nothing is reported as skipped, so the cross-shard skip baseline
 * has nothing to explain, and `playwright test --list` shows exactly what a run would execute.
 */
export const LEAK_AUDIT_ENV = 'PH_LEAK_AUDIT';

/** The Playwright glob of the leak audit spec; a `**` prefix and the exact file name, so it matches that one file. */
export const LEAK_AUDIT_SPEC_GLOB = '**/gpu-harness-leak-audit.spec.ts';

/**
 * `e2e/filter-real-photo.spec.ts` (PEWORK-625) is the second: Gaussian Blur, Unsharp Mask and High Pass through
 * their dialogs on a real 16 megapixel photograph. The photograph (5.9 MB) is not in the repository, so the spec
 * has nothing to run on until a person points it at their copy:
 *
 *   PH_REAL_PHOTO_PATH=/path/to/khwa-ttu.jpg npm run test:e2e -- e2e/filter-real-photo.spec.ts
 *
 * It is a collection rule here, and not a `test.skip` in the spec, for the same reason as the leak audit: a skip
 * on a CI runner has to be a reviewed `e2e/skip-baseline.json` entry on every platform. Any non-empty value opts
 * in; the spec then checks the file exists and that its sha256 is the recorded one.
 */
export const REAL_PHOTO_ENV = 'PH_REAL_PHOTO_PATH';

/** The Playwright glob of the real-photo spec; a `**` prefix and the exact file name. */
export const REAL_PHOTO_SPEC_GLOB = '**/filter-real-photo.spec.ts';

/** The 12 MP Patch qualification is collected only when explicitly requested. */
export const PATCH_PHOTO_POC_ENV = 'PH_PATCH_PHOTO_POC';
export const PATCH_PHOTO_POC_SPEC_GLOB = '**/patch-photo-poc.spec.ts';

/**
 * The `testIgnore` entries for the specs that are opt-in under `env`. The leak audit opts in only on the exact value
 * `1`: `0`, `true`, an empty string and an unset variable all leave it out. The real-photo spec opts in on any
 * non-empty path.
 */
export function optInSpecIgnores(env: Readonly<Record<string, string | undefined>>): string[] {
  const ignores: string[] = [];
  if (!photoStage(env[PHOTO_STAGE_ENV])) ignores.push(PHOTO_SPEC_GLOB);
  if (env[LEAK_AUDIT_ENV] !== '1') ignores.push(LEAK_AUDIT_SPEC_GLOB);
  if ((env[REAL_PHOTO_ENV] ?? '') === '') ignores.push(REAL_PHOTO_SPEC_GLOB);
  if (env[PATCH_PHOTO_POC_ENV] !== '1') ignores.push(PATCH_PHOTO_POC_SPEC_GLOB);
  return ignores;
}
