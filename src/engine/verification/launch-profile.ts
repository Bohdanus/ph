/**
 * Browser launch profiles for the GPU verification harness (PEWORK-213).
 *
 * Three profiles, chosen by the `PH_GPU_PROFILE` environment variable read by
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
 *  - `webgl2`: a WebGL2-only browser, so the checks that need WebGPU can be seen to skip. It is the
 *    `software` profile MINUS the two WebGPU switches (`--enable-unsafe-webgpu`,
 *    `--use-webgpu-adapter=swiftshader`): WebGL2 stays on ANGLE over SwiftShader, and Chrome then
 *    refuses to hand out a WebGPU adapter. Measured on macOS, Chrome 158.0.8127.108, headless, on a
 *    page served from `http://localhost` (WebGPU is secure-context only, so `about:blank` shows no
 *    `navigator.gpu` whatever the flags are, which is why an earlier probe there proved nothing):
 *      - `--use-angle=swiftshader --enable-unsafe-swiftshader`: `navigator.gpu` is defined,
 *        `requestAdapter()` resolves `null`, WebGL2 renders on "SwiftShader Device (LLVM 10.0.0)".
 *      - with `--enable-unsafe-webgpu` added the adapter comes back (vendor google, architecture
 *        swiftshader), so this profile must never contain it; a unit test pins that.
 *      - NO flags at all: an Apple Metal adapter and WebGL2 on the Metal driver, so the adapter
 *        is NOT something a macOS run lacks by default.
 *      Switches tried that do NOT remove the adapter: `--disable-blink-features=WebGPU`,
 *      `--disable-features=WebGPU`, `--disable-webgpu` (each left the Metal adapter in place on
 *      a hardware run). `--disable-features=WebGPUService` and `--disable-gpu` do remove it, and
 *      are NOT used: the first also replaces Playwright's own `--disable-features=` list (the
 *      browser keeps the LAST such switch, so its defaults such as
 *      `AvoidUnnecessaryBeforeUnloadCheckSync` would be dropped for this profile only), the
 *      second is the same software-GL outcome with a broader effect. NOT verified: Linux and
 *      Windows, Chromium builds other than 158.
 *
 * The flags select an adapter; they do not make a run pass. `adapter-record.ts` fails a `software`
 * run whose adapter is not software and a `webgl2` run that has any WebGPU adapter.
 */

export const GPU_PROFILES = ['auto', 'software', 'webgl2'] as const;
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

/**
 * The `webgl2` profile's switches: WebGL2 through ANGLE onto SwiftShader, and nothing that enables a
 * WebGPU adapter. Each is the same switch the `software` profile uses for the same purpose.
 */
export const WEBGL2_ONLY_ARGS: readonly string[] = ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'];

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
  switch (profile) {
    case 'software':
      return [...SOFTWARE_ADAPTER_ARGS];
    case 'webgl2':
      return [...WEBGL2_ONLY_ARGS];
    case 'auto':
      return [];
  }
}

/**
 * Whether a run under `profile` is required to have NO WebGPU adapter. Only `webgl2`: its purpose is
 * to run the harness where WebGPU is unavailable, so an adapter there means the flags did not take.
 */
export function profileRequiresNoAdapter(profile: GpuProfile): boolean {
  return profile === 'webgl2';
}

/** Whether the strict policy is on: `PH_GPU_HARNESS` is exactly `strict`. */
export function isStrictHarness(value: unknown): boolean {
  return value === 'strict';
}
