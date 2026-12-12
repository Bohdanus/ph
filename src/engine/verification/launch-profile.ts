/**
 * Browser launch profiles for the GPU verification harness (PEWORK-213).
 *
 * Two profiles, chosen by the `PH_GPU_PROFILE` environment variable read by
 * `playwright.gpu.config.ts`:
 *  - `auto` (the default): launch the browser as the shared configuration does and take whatever
 *    adapter it offers. On a developer machine that is the real GPU; on a hosted runner it is often
 *    none. Nothing is forced.
 *  - `software`: force the software adapter, so a run is repeatable on any machine. The flags, and
 *    what each one is for:
 *      --enable-unsafe-webgpu        WebGPU stays off on some platforms (and for some software
 *                                    adapters) without it.
 *      --enable-unsafe-swiftshader   allow SwiftShader, which Chromium otherwise refuses for
 *                                    untrusted content; it is the software Vulkan driver.
 *      --use-angle=swiftshader       WebGL2 goes through ANGLE onto SwiftShader as well, so a page
 *                                    sees one software GPU for both APIs. Without it WebGL2 can stay
 *                                    on the hardware driver.
 *      --use-webgpu-adapter=swiftshader  pick the software adapter for WebGPU even when a hardware
 *                                    one exists.
 *    Measured on macOS, Chrome 158.0.8127.108, headless: with all four, `requestAdapter()` returns
 *    vendor google, architecture swiftshader, `isFallbackAdapter` true, without `shader-f16`, and
 *    WebGL2 reports ANGLE over SwiftShader. Combinations tried WITHOUT `--enable-unsafe-webgpu`
 *    (`--enable-unsafe-swiftshader --use-angle=swiftshader`, `--use-angle=swiftshader
 *    --use-webgpu-adapter=swiftshader`, and that pair plus `--enable-unsafe-swiftshader`) returned
 *    no adapter at all, so that flag is the one WebGPU needs here. `--enable-unsafe-webgpu
 *    --use-angle=swiftshader` alone also gave the software adapter; with `--use-webgpu-adapter` but
 *    no `--use-angle`, WebGPU was software and WebGL2 stayed on the hardware driver. All four are
 *    kept because that combination is the one verified, and a switch a Chromium build does not know
 *    is ignored. NOT verified: Linux and Windows hosted runners, Chromium builds other than 158.
 *
 * The flags select an adapter; they do not make a run pass. `adapter-record.ts` fails a `software`
 * run whose adapter is not software.
 */

export const GPU_PROFILES = ['auto', 'software'] as const;
export type GpuProfile = (typeof GPU_PROFILES)[number];

/** The environment variable that selects the profile. */
export const GPU_PROFILE_ENV = 'PH_GPU_PROFILE';

/** Set to `strict` by the harness configuration: no adapter fails the run instead of skipping it. */
export const GPU_HARNESS_ENV = 'PH_GPU_HARNESS';

export const SOFTWARE_ADAPTER_ARGS: readonly string[] = [
  '--enable-unsafe-webgpu',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--use-webgpu-adapter=swiftshader',
];

export type ProfileChoice = { ok: true; profile: GpuProfile } | { ok: false; reason: string };

/**
 * The profile a raw environment value names. Unset or empty is `auto`. Anything else must be a
 * known profile EXACTLY: a typo is an error, never a quiet fall back to `auto`, because a run that
 * believes it forced the software adapter and did not would record numbers under the wrong label.
 */
export function resolveGpuProfile(value: unknown): ProfileChoice {
  if (value === undefined || value === null || value === '') return { ok: true, profile: 'auto' };
  if (typeof value !== 'string') return { ok: false, reason: `${GPU_PROFILE_ENV} must be a string` };
  const known = GPU_PROFILES.find((profile) => profile === value);
  if (known) return { ok: true, profile: known };
  return { ok: false, reason: `${GPU_PROFILE_ENV}=${JSON.stringify(value)} is not one of ${GPU_PROFILES.join(', ')}` };
}

/** Extra Chromium arguments for a profile. A fresh array each call. */
export function gpuLaunchArgs(profile: GpuProfile): string[] {
  return profile === 'software' ? [...SOFTWARE_ADAPTER_ARGS] : [];
}

/** Whether the strict policy is on: `PH_GPU_HARNESS` is exactly `strict`. */
export function isStrictHarness(value: unknown): boolean {
  return value === 'strict';
}
