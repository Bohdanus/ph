/**
 * The Playwright configuration of the GPU harness run (PEWORK-213), as a pure function of the shared
 * configuration and an environment, so it can be unit-tested without starting a browser.
 *
 * `playwright.gpu.config.ts` is the one-line caller. It is a SECOND configuration on purpose: the
 * shared `playwright.config.ts` keeps launching Chrome exactly as before, and every guard in it
 * (headless default, `forbidOnly`, the global setup, `reuseExistingServer: false`, the dev server)
 * is inherited unchanged, because this function copies the shared configuration and changes three
 * things only:
 *  1. each project's browser gets the launch flags of the chosen profile (see `launch-profile.ts`);
 *  2. the run is limited to the harness spec;
 *  3. the environment is told the run is STRICT (a missing adapter FAILS the run, so a WebGL-only
 *     machine cannot pass it) and which profile was chosen, so the spec reads the same answer.
 *
 * An unknown profile throws: a typo must not fall back to launching with no flags and then reading
 * as a software run.
 */
import { GPU_HARNESS_ENV, GPU_PROFILE_ENV, gpuLaunchArgs, resolveGpuProfile } from './launch-profile.ts';

/** The only spec the harness configuration runs, as a Playwright glob. */
export const GPU_HARNESS_SPEC_GLOB = '**/gpu-verification-harness.spec.ts';

/** The parts of a Playwright configuration this function reads. Structural, so no Playwright import is needed. */
type ProjectLike = { name?: string; use?: { launchOptions?: { args?: string[] } } };
type ConfigLike = { projects?: ProjectLike[]; testMatch?: string | RegExp | Array<string | RegExp> };

/**
 * Returns the harness configuration derived from `base`. Sets `env[GPU_HARNESS_ENV]` to `strict` and
 * `env[GPU_PROFILE_ENV]` to the resolved profile as a side effect, because the worker processes read
 * the environment, not this return value.
 */
export function gpuHarnessConfig<T extends ConfigLike>(
  base: T,
  env: Record<string, string | undefined>
): T & { testMatch: string } {
  const choice = resolveGpuProfile(env[GPU_PROFILE_ENV]);
  if (!choice.ok) throw new Error(choice.reason);
  if (!Array.isArray(base.projects) || base.projects.length === 0) {
    throw new Error('the shared Playwright configuration has no projects, so there is no browser to give launch flags');
  }
  const extra = gpuLaunchArgs(choice.profile);
  const projects = base.projects.map((project) => ({
    ...project,
    use: {
      ...project.use,
      launchOptions: {
        ...project.use?.launchOptions,
        args: [...(project.use?.launchOptions?.args ?? []), ...extra],
      },
    },
  }));
  env[GPU_HARNESS_ENV] = 'strict';
  env[GPU_PROFILE_ENV] = choice.profile;
  return { ...base, testMatch: GPU_HARNESS_SPEC_GLOB, projects };
}
