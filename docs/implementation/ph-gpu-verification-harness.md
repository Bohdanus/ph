# Headless GPU verification harness: first slices (PEWORK-213)

Card: PEWORK-213 (PH-38-S01). This page says what the harness is, how to run it, which gates run on
a software adapter and which need hardware, the rule for tolerances, what was measured on the
development machine, and, at the end, what is **not** built. A green run of this harness means
exactly the checks listed in its summary and nothing else.

## What is built

| Part               | Where                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| Launch profile     | `src/engine/verification/launch-profile.ts`, `gpu-playwright-config.ts`, `playwright.gpu.config.ts` |
| Adapter smoke test | `src/engine/verification/adapter-record.ts`, first test of `e2e/gpu-verification-harness.spec.ts`   |
| Numeric metrics    | `src/engine/verification/metrics.ts`                                                                |
| Charts             | `chart-micro-ramp.ts`, `chart-slanted-edge.ts`, `chart-seam-torture.ts`, with `kernels.ts`          |
| GPU round trip     | `gpu-roundtrip.ts` (the micro-ramp through an rgba16float texture)                                  |
| Leak auditor       | `leak-auditor.ts`                                                                                   |
| Run summary        | `summary.ts`; one JSON file per run                                                                 |
| Chaos (one case)   | `device.destroy()` then `acquireDevice`, in `e2e/gpu-verification-harness.spec.ts`                  |

Everything except the browser spec is plain TypeScript with unit tests in
`src/engine/verification/__tests__`. The spec is the only part that needs a browser.

## How to run it

The shared Playwright configuration runs the harness spec with everything else, and skips the GPU
checks, recording why, when the browser has no adapter. The harness configuration runs the spec
alone and is strict:

```text
PH_GPU_PROFILE=software npm run test:e2e -- --config playwright.gpu.config.ts
PH_GPU_PROFILE=auto     npm run test:e2e -- --config playwright.gpu.config.ts
```

`playwright.gpu.config.ts` derives from `playwright.config.ts`, so every guard of the shared
configuration (headless by default, `forbidOnly`, the global setup, a dev server of its own) still
applies. It changes three things: the browser launch flags of the chosen profile, the spec it runs,
and the strict flag.

| Profile    | Browser launch                                            | Use                                                       |
| ---------- | --------------------------------------------------------- | --------------------------------------------------------- |
| `auto`     | as the shared configuration launches it                   | developer machines and hardware runners: records hardware |
| `software` | adds the four SwiftShader flags (see `launch-profile.ts`) | any machine: repeatable, records software                 |

An unknown value of `PH_GPU_PROFILE` is an error, not a fallback to `auto`. The strict flag
(`PH_GPU_HARNESS=strict`, set by the configuration) makes the smoke test **fail** when the page has
no WebGPU adapter. A machine where only WebGL2 works therefore cannot pass the harness. The
`software` profile also fails when the adapter it gets is not a software one, because then the
flags did not take effect and the run would be labelled wrongly.

## Software and hardware gates

An adapter is `software` when the browser labels it a fallback adapter, or when its vendor,
architecture, device or description names a known CPU rasterizer. The summary records which of
those it was (`kindBasis`).

| Gate                                                                                    | Software adapter        | Hardware adapter       |
| --------------------------------------------------------------------------------------- | ----------------------- | ---------------------- |
| Adapter present, kind recorded                                                          | gates                   | gates                  |
| CPU charts and their negative controls (strict)                                         | gates, no adapter used  | gates, no adapter used |
| Micro-ramp copy route: bits come back unchanged                                         | gates                   | gates                  |
| Micro-ramp store route: within the stated tolerance of the CPU ramp                     | gates                   | gates                  |
| Leak auditor: a deliberate leak is caught, 200 round trips leak none                    | gates                   | gates                  |
| `device.destroy()`, then a fresh device from `acquireDevice` round-trips the ramp again | gates                   | gates                  |
| Wall time of the 200 round trips                                                        | advisory, never fails   | advisory, never fails  |
| `shader-f16` kernels                                                                    | cannot run (no feature) | not built              |
| Millisecond gates on a real device                                                      | not built               | not built              |

The software adapter on the development machine (Chrome 158) offers no `shader-f16`, so any kernel
that needs half-precision shader arithmetic cannot be exercised on it. The micro-ramp does not
need it: an rgba16float storage texture takes `vec4<f32>` in WGSL.

## Two-tier tolerance rule

Every check in the summary carries a tier, and the summary builder enforces the rule.

- **Strict**: a CPU reference. The result is deterministic, so the tolerance is as tight as the check
  allows and is often 0. A strict check that claims to have run on the GPU fails by itself, because
  GPU arithmetic differs from a CPU's in the last bits and a strict tolerance there would be false or
  lucky.
- **Tolerant**: a GPU output. The tolerance is stated beside the check, with its reason, in the spec.
- **Advisory**: a measurement that cannot gate, such as a wall time on a software adapter. A miss is
  listed under `advisoryMisses` and never fails the run.

A measurement that is NaN fails closed under every comparator, and so does a tolerance that is not
a finite number. A run with no checks does not pass.

The tolerances of the GPU micro-ramp, and why:

| Check                               | Tolerance      | Reason                                                                           |
| ----------------------------------- | -------------- | -------------------------------------------------------------------------------- |
| copy route, bit patterns            | 0              | no arithmetic touches the bits                                                   |
| copy route, distinct binary16 codes | exactly 329    | the range holds 329 half values                                                  |
| store route, bit-pattern difference | at most 1      | WGSL lets a conversion return either of the two nearest binary16 values          |
| store route, distinct codes         | at least 328   | rounding toward zero turns the top code 12206 into 12205; fewer is banding       |
| store route, max value error        | at most 2^-14  | one half step in this binade, 6.1035e-5; the error is below one step             |
| store route, PSNR                   | at least 80 dB | measured 89 to 95 dB; 80 leaves room and still fails a 10-bit loss (about 71 dB) |
| store route, max delta E_OK         | at most 5e-4   | one half step is about 1e-4 in Oklab lightness at this grey                      |

## The charts

All charts are generators with a pinned digest in their unit tests. The expected numbers in the tests
were computed by an independent implementation and are written down, not read back from the code.

**Micro-ramp.** 1311 columns by 16 rows, grey from 0.1 to 0.12. 1311 is the number of distinct
unorm16 codes in that range (6554 to 7864), one per column. The same ramp holds 329 distinct
binary16 values and 6 distinct unorm8 values, which is the figure a pipeline that quantised to 8
bits would produce.

**Slanted edge.** 128 by 128, low side 0.125 and high side 0.875, the edge through the centre at an
angle of atan(1/11) = 5.1944 degrees from vertical. The chart is built with integer arithmetic, so
every engine produces the same bytes. The measure is the edge-spread function of the 96 by 96
central region, binned at four bins per pixel, and its 10 to 90 percent rise. The unblurred chart
measures 0.8089 px, within 0.05 px of the geometric 0.7967 px; a blur of binomial order 8 measures
3.83 px, 4.7 times wider.

**Seam torture.** A canvas of 1024 by 768 (4 by 3 tiles of 256), a selection of 773 by 519 at (61,
53), a binomial blur of order 16 (radius 8) through a hard selection, computed monolithically and
tile by tile with a halo. The source puts a 0.75 step on every tile boundary. The measure is the
largest difference between the jump across a tile boundary in the tiled result and in the
monolithic reference, over every boundary line inside the selection. The gate is 5e-4. A correct
tiling is bit-identical to the reference and measures 0. Negative controls:

| Variant                     | Max boundary discontinuity | Caught by the gate |
| --------------------------- | -------------------------- | ------------------ |
| correct tiling              | 0                          | not applicable     |
| tiles blurred independently | 0.7797                     | yes                |
| halo 4 of 8 pixels          | 2.14e-3                    | yes                |
| halo 5 of 8 pixels          | 3.69e-4                    | **no**             |
| halo 6 of 8 pixels          | 4.34e-5                    | **no**             |
| halo 7 of 8 pixels          | 3.04e-6                    | **no**             |
| no corner halo              | 3.76e-2                    | yes                |

The gate catches a halo that is missing, half the radius or less, or missing at the corners. It does
not catch a halo one to three pixels short, because the missing pixels are replaced by their
neighbour from the same side of the step and only the noise differs. A gate of 5e-4 does not promise
otherwise.

## Metrics

`maxAbsDelta`, `psnrDb`, `deltaEOk` (unscaled Oklab distance, using the repository's
`linearRgbToOklab`), `maxDeltaEOk` and `maxBoundaryDiscontinuity`. All are pure and total. A
comparison that cannot be made (different lengths, an empty input, a NaN or an infinity in either
input) returns NaN, which every gate treats as a failure. Identical inputs are a real answer: delta
0 and PSNR infinite.

## The leak auditor

`instrumentDevice` wraps `createTexture`, `createBuffer` and `device.destroy` and records each
resource in a ledger; the wrapped `destroy` of a resource marks it released. `auditOperations` runs
an operation N times and compares the live totals before and after.

The byte count is the **requested** size, computed from the descriptor: for a buffer, `size`; for a
texture, the sum over mip levels of width times height times layers times sample count times the
bytes per texel of the format, each side halved per level and never below 1. The limits are
deliberate:

- block-compressed formats, the `depth24plus` family, `depth32float-stencil8` and any format name the
  table does not know have no size; they count as live resources, so a leak of one is still caught,
  but add nothing to the byte total and are tallied separately;
- driver padding, alignment, residency and GPU-side compression are not seen;
- only resources created through the wrapped device are seen;
- a resource dropped without `destroy()` counts as live: garbage collection is not modelled.

The browser spec audits a real device three ways: a texture of known size (256 by 256 rgba16float is
524,288 bytes), a **deliberately leaked texture** that must be caught with its label, and 200
round trips of the micro-ramp, each of which creates and destroys seven resources, which must leave
nothing live. A wrapper that recorded nothing would also read as "no leak", so the spec checks that
the 1400 allocations were seen.

## The run summary

One file per run, `gpu-harness-summary.json` in the project's output directory, version 1. It holds
the profile, the strict flag, the adapter record (kind, vendor, architecture, features, whether
`shader-f16` is offered, limits), the environment, every check with its tier, tolerance and measured
value, what was skipped and why, the failing checks as one line each (chart, check, tier, measured
value and required value), advisory misses, totals and the verdict, and the list of what the harness
does not cover.

## Measured on the development machine

macOS 27.2.1 on arm64, Chrome 158.0.8127.108, headless, 2026-12-12.

| Profile    | Adapter recorded                                                                    | Checks passed |
| ---------- | ----------------------------------------------------------------------------------- | ------------- |
| `software` | vendor google, architecture swiftshader, fallback adapter, no `shader-f16`, 8192 px | 41 of 41      |
| `auto`     | vendor apple, architecture metal-3, hardware, `shader-f16` offered, 16384 px        | 41 of 41      |

The shared configuration (not strict, `auto`) also passed 41 of 41 here. The two adapters differ on
the store route, which is why that check is tolerant:

| Store route, micro-ramp         | SwiftShader (software) | Apple Metal 3 (hardware)      |
| ------------------------------- | ---------------------- | ----------------------------- |
| max bit-pattern difference      | 0                      | 1                             |
| max value error against float32 | 3.05e-5 (half a step)  | 6.10e-5 (almost a whole step) |
| distinct codes                  | 329                    | 329                           |
| PSNR                            | 94.99 dB               | 88.99 dB                      |
| max delta E_OK                  | 4.4e-5                 | 8.8e-5                        |

The hardware value error sits 1.5e-9 under the stated limit of 2^-14. That is the theoretical
supremum of a conversion that may pick either neighbour, not a sign of drift, but it means the limit
cannot be tightened for hardware. The copy route was exact on both, 200 round trips leaked nothing on
both (about 1.2 s on SwiftShader, about 0.18 s on Metal; advisory only), and after `device.destroy()`
a fresh device from `acquireDevice` gave the same bytes as before on both.

## NOT DONE and NOT VERIFIED

Charts not built: the Macbeth chart, the skin-tone ramp, the 5x-clipped night chart, the hair over
cyan cutout and the Siemens star. Not built is not "passing"; each is listed in every summary.

Not built or not run:

- the seam torture on the GPU (only the CPU reference and its negative controls exist);
- most of the chaos injector. Built: `device.destroy()` on a working device, then `acquireDevice` for a
  fresh one that round-trips the micro-ramp again. Not built: `device.destroy` mid-stroke (the
  application has no GPU stroke), `memory.grow` mid-solve, `pointercancel` after four dabs and
  `QuotaExceededError` at 95 percent arena fill;
- the OPFS slab audit: the repository has no OPFS slab bitmap to audit;
- the leak audit through 200 strokes and 200 undo and redo steps: the application has no GPU stroke
  path, so the audit runs the micro-ramp round trip 200 times instead;
- a WebGL2-forced run: the application has no switch that forces its WebGL2 path;
- millisecond gates on hardware: only an advisory wall time exists;
- Linux and Windows hosted runners: the launch flags were measured on macOS only, and the checks
  that need an adapter are listed in `e2e/skip-baseline.json` as skipped there;
- Chromium builds other than 158.

The GPU checks have run on two adapters, both on one macOS machine. They have not run on any other
GPU, driver or operating system.
