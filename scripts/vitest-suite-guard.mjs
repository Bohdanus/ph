/**
 * Vitest `globalSetup` shared by both vitest configs: a WIDE run (more than WIDE_RUN_FILE_LIMIT spec files, which
 * includes every unfiltered run) must be started through the suite queue (`npm test`, `npm run test:e2e:unit`),
 * never as a bare `npx vitest`. See scripts/lib/ph-lock/suite-exclusion.mjs.
 */
import {
  assertSuiteSlotHeld,
  SuiteExclusionError,
  suiteExclusionRequired,
  WIDE_RUN_FILE_LIMIT,
} from './lib/ph-lock/suite-exclusion.mjs';

export async function guardWideRun({ count, env = process.env, platform = process.platform, check, cwd } = {}) {
  if (!suiteExclusionRequired(env, platform)) return { exempt: true };
  if (Number.isInteger(count) && count <= WIDE_RUN_FILE_LIMIT) return { exempt: true, count };
  return assertSuiteSlotHeld({
    what: Number.isInteger(count)
      ? `a vitest run over ${count} spec files (more than ${WIDE_RUN_FILE_LIMIT})`
      : 'a vitest run whose size could not be determined',
    use: '`npm test -- <paths>` (or `npm run test:e2e:unit`), not `npx vitest`',
    env,
    platform,
    ...(check ? { check } : {}),
    ...(cwd ? { cwd } : {}),
  });
}

export default async function setup(project) {
  let count = null;
  try {
    const vitest = project.vitest;
    count = (await vitest.globTestSpecifications(vitest.filenamePattern)).length;
  } catch {
    count = null;
  }
  try {
    await guardWideRun({ count });
  } catch (error) {
    if (error instanceof SuiteExclusionError) {
      // Print and leave: a thrown error would be followed by vitest's own startup-error noise.
      console.error(`\n${error.message}\n`);
      process.exit(75);
    }
    throw error;
  }
}
