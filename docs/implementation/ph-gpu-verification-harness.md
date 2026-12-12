# Headless GPU verification harness (PEWORK-213)

Card: PEWORK-213 (PH-38-S01). This page says what the harness is, how to run it, which gates run on
a software adapter and which need hardware, the rule for tolerances, what was measured on the
development machine, and, at the end, what is **not** built. A green run of this harness means
exactly the checks listed in its summary and nothing else.

## What is built

| Part               | Where                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch profile     | `src/engine/verification/launch-profile.ts`, `gpu-playwright-config.ts`, `playwright.gpu.config.ts`                                                                                          |
| Adapter smoke test | `src/engine/verification/adapter-record.ts`, first test of `e2e/gpu-verification-harness.spec.ts`                                                                                            |
| Numeric metrics    | `src/engine/verification/metrics.ts`                                                                                                                                                         |
| Charts             | `chart-micro-ramp.ts`, `chart-slanted-edge.ts`, `chart-seam-torture.ts`, `chart-siemens-star.ts`, `chart-macbeth.ts`, `chart-night-clipped.ts`, `chart-hair-over-cyan.ts`, with `kernels.ts` |
| GPU round trips    | `gpu-roundtrip.ts` (the micro-ramp), `gpu-rgba16-store.ts` (any float32 RGBA image into rgba16float), `gpu-seam.ts` (a WGSL tiled blur), `gpu-common.ts`                                     |
| Leak auditor       | `leak-auditor.ts`                                                                                                                                                                            |
| Run summary        | `summary.ts`; one JSON file per run                                                                                                                                                          |
| Chaos (one case)   | `device.destroy()` then `acquireDevice`, in `e2e/gpu-verification-harness.spec.ts`                                                                                                           |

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
| CPU charts and their negative controls (strict), the five new ones included             | gates, no adapter used  | gates, no adapter used |
| Micro-ramp copy route: bits come back unchanged                                         | gates                   | gates                  |
| Micro-ramp store route: within the stated tolerance of the CPU ramp                     | gates                   | gates                  |
| Colour fixtures through an rgba16float store: delta E_OK, codes, matte error            | gates                   | gates                  |
| Seam torture on the GPU: correct halo under the gate, a short halo over it              | gates                   | gates                  |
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

The tolerances of the GPU colour fixtures and why. Each is the CPU's own figure (round to nearest
binary16) with the room the WebGPU specification gives a conversion that may return either neighbour:

| Check                                       | Tolerance      | Reason                                                                                                      |
| ------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------- |
| Macbeth, skin ramp: delta E_OK              | at most 5e-4   | round to nearest costs 9.4e-5 (white); one step off on every channel costs 3.0e-4                           |
| Macbeth: pixels whose 8-bit code changed    | 0              | a patch is an 8-bit code, at least 0.47 percent from a rounding threshold; a step is 0.1                    |
| skin ramp: largest 8-bit code change        | at most 1      | a ramp colour is not a code and may sit at a threshold, but a code spacing is 0.9 percent                   |
| Macbeth, skin ramp: alpha change            | 0              | alpha is 1.0, representable, so no rounding may touch it; delta E_OK does not see alpha                     |
| skin ramp: smallest lightness step          | at least 0.005 | the smallest designed step is 0.00527; a reversed step would be negative                                    |
| night chart: dark region relative error     | at most 2^-10  | one binary16 step, relative; round to nearest is half of it (measured 4.87e-4)                              |
| night chart: plateau pixels not exactly 1.0 | 0              | 1.0 is representable, so any rounding keeps it                                                              |
| night chart: plateau pixel count            | exactly 8,512  | the clip line must not move                                                                                 |
| night chart: abs(value / 5 - scene)         | at most 1e-4   | one step at the top of the dark range, 2^-11, divided by the gain 5 is 9.8e-5                               |
| hair over cyan: matte error                 | at most 1.1e-3 | worst case with every channel one step off is 1.004e-3 (sum of abs(d) * max(hair, cyan) * 2^-10 / abs(d)^2) |
| hair over cyan: edge colour contamination   | at most 1e-2   | the error divided by alpha, at least 1/8; 3.3e-3 for round to nearest, doubled for the GPU                  |

And of the GPU seam torture, whose arithmetic is float32 in storage buffers (the half-precision
texture of the micro-ramp would put 3.7e-4 of quantisation under a gate of 5e-4):

| Check                                                         | Tolerance     | Reason                                                                    |
| ------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------- |
| halo 8: max boundary discontinuity                            | under 5e-4    | the card's gate, the same as the CPU's                                    |
| halo 8: max abs delta and corner delta against the CPU result | at most 1e-5  | float32 sums against the CPU's float64: 34 additions, 2.0e-6 at the worst |
| halo 4 and halo 0: max boundary discontinuity (controls)      | at least 5e-4 | must be caught: the CPU gives 2.1e-3 and 0.78                             |
| halo 4 and halo 0 against the CPU tiling of the same halo     | at most 1e-5  | the shader implements the same halo rule                                  |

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

**Siemens star.** 256 by 256, 48 bright spokes alternating with 48 dark ones (96 sectors of 3.75
degrees), centred on the pixel corner (128, 128) and drawn to the border, dark 0.125 and bright 0.875.
A sample is bright where Im((x + iy)^48) > 0, which needs only additions and multiplications, so the
chart is the same on every engine; each pixel holds the area coverage of a 4 by 4 sample grid placed
so that no sample lies on a spoke boundary. The measure is **modulation versus radius**: on each
integer ring r, the amplitude of the 48th angular harmonic divided by that of an ideal hard-edged star
of the same contrast, so 1 means fully resolved and 0 means no detail. The **cutoff radius** is where
that falls under 0.5, scanning from ring 112 inward (16 px clear of the border) and interpolating
between rings; it is NaN, which fails, when it is not located. A blur reads a larger radius:

| Chart                       | Cutoff radius | Isotropic Gaussian estimate |
| --------------------------- | ------------- | --------------------------- |
| sharp                       | 13.48 px      | not applicable              |
| binomial order 4, sigma 1   | 43.94 px      | 40.77 px                    |
| binomial order 8, sigma 1.4 | 61.08 px      | 57.65 px                    |
| binomial order 16, sigma 2  | 84.21 px      | 81.53 px                    |

The estimate, N * sigma / sqrt(2 ln 2), is a cross-check of scale only (the measured values lie 3 to 8
percent outside it, because it leaves out the chart's own coverage filter and the anisotropy of a
separable blur); the pinned values come from the independent implementation. The sharp star's 13.48 px
is a limit of the chart and its pixel grid, not of any filter. The check is on the CPU, strict tier.

**Macbeth fixture and skin-tone ramp.** The 24 sRGB 8-bit triples are **commonly published
approximations of the ColorChecker Classic patches whose source could not be verified**: they were
transcribed from a recalled table, no measurement or standard was available to check them, and
**nothing here claims colorimetric accuracy**. The chart uses them as a deterministic fixture only,
24 well-spread named colours that can be round-tripped against themselves; a wrong digit would still be
a fixed input. The repository already held one of them, light skin #c29682, in
`src/util/__tests__/scene-linear-tonal.test.ts`; it agrees. The chart is 6 by 4 patches of 16 px
(96 by 64), each pixel the patch as linear light (the repository's table-driven `srgbDecode8`). The
measure is a **round trip through binary16** (rgba16float): the largest delta E_OK, tolerance 5e-4, and
the 8-bit sRGB codes after it. The skin-tone ramp has 33 steps from patch 0 (dark skin, 115, 82, 68) to
patch 1 (light skin, 194, 150, 130), a straight blend **in linear light**, colour k = dark +
(light - dark) * k / 32, so it is the same skin lit more brightly; the ends are the patches exactly. In
Oklab it rises in lightness from 0.470 to 0.709, each step 0.0053 to 0.0116, 0.239 in all. A patch is
an 8-bit code and keeps it through binary16 on both adapters; a ramp colour is not a code, so on Apple's
Metal one of the 33 moved by one code, and the gate for the ramp is "no code moves by more than one".

**5x clipped night chart.** The card says only "5x clipped night chart"; this is the simplest reading
that is useful. A 256 by 128 scene (4x + y) / 4096 in linear light, 0 to 0.28, is multiplied by 5 and
clipped at 1.0: 8,512 of 32,768 pixels (26 percent) sit on the plateau and 24,256 are below it; 821
distinct values. What must be **preserved**, with its metric: the dark region to the relative error
binary16 is entitled to (at most 2^-11 for round to nearest, 2^-10 for any conversion; measured
4.87e-4), the plateau exactly (no plateau pixel not 1.0, and exactly 8,512 plateau pixels, so the clip
line does not move), and the exposure recovery (value / 5 against the scene, at most 9.8e-5). What is
not preserved is the clipped 26 percent, by construction. An 8-bit store loses the darkest pixels
outright (relative error 1), and a soft clip at 0.95 moves the whole plateau; both are controls.

**Hair over cyan.** A 128 by 96 matte of six thin strands (horizontal widths 0.5 to 2 px, leaning
3.6 to 6.3 degrees either way) over cyan (0, 0.75, 0.875) with hair colour (0.0625, 0.03125, 0.015625),
both linear. Each pixel's alpha is the coverage of a 16 by 16 sample grid, k / 256, in integer arithmetic;
1,258 pixels are touched, 1,102 of them partly. The composite is the analytic alpha * hair + (1 -
alpha) * cyan, exact in float32. The cutout under test is judged by two numbers: the **matte error**,
the largest |alpha_hat - alpha|, and the **edge colour contamination**, the largest delta E_OK between
the recovered straight hair colour and the true one over the edge pixels the cutout keeps (true alpha
under 1, estimate at least 1/8). The **difference matte**, exact for a two-colour composite, scores 0
and 0 on the exact composite; the **hard key** at 0.5, the usual cut-it-out-at-the-threshold, scores
0.5 and 0.363 and is the control. Through binary16 the difference matte scores 2.2e-4 and 3.3e-3
(round to nearest). The application's own matting is not run through these numbers (see NOT DONE).

**Seam torture on the GPU.** The same canvas, selection, kernel and halo rule as the CPU reference, as
two WGSL compute passes over float32 storage buffers (`gpu-seam.ts`): rows over every tile's
272 by 272 working buffer, then columns for the tile's own pixels inside the selection. The tier is
**tolerant**: GPU float32 sums are not the CPU's float64 sums. Against the CPU monolithic result the
correct halo measures a discontinuity of 2.1e-7 (the gate is 5e-4) and a largest difference of
2.4e-7. The negative control, a halo of 4 of 8 pixels, measures 2.14e-3 on the GPU, and no halo
0.78; each also matches the CPU tiling of the same halo to 2.4e-7, which is what shows the shader
implements the same halo rule and not just some blur. Only halos 8, 4 and 0 are run on the GPU. Halos
1 to 3 and 5 to 7 are not run there (on the CPU, 5 to 7 stay under the gate, see the table above;
nothing here shows what the GPU does with them).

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
| `software` | vendor google, architecture swiftshader, fallback adapter, no `shader-f16`, 8192 px | 87 of 87      |
| `auto`     | vendor apple, architecture metal-3, hardware, `shader-f16` offered, 16384 px        | 87 of 87      |

The shared configuration (not strict, `auto`) also passed 87 of 87 here. The two adapters differ on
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

The pass-2 GPU checks, measured on both adapters (limits in the tolerance tables above):

| Check                                     | SwiftShader (software) | Apple Metal 3 (hardware) |
| ----------------------------------------- | ---------------------- | ------------------------ |
| Macbeth store round trip, max delta E_OK  | 9.4e-5                 | 2.1e-4                   |
| Macbeth, pixels whose 8-bit code changed  | 0                      | 0                        |
| skin ramp, max delta E_OK                 | 7.7e-5                 | 1.5e-4                   |
| skin ramp, largest 8-bit code change      | 0                      | 1 (one of 33 steps)      |
| Macbeth and skin ramp, alpha change       | 0                      | 0                        |
| skin ramp, smallest lightness step        | 0.00528                | 0.00531                  |
| night chart, dark region relative error   | 4.87e-4                | 4.87e-4                  |
| night chart, plateau pixels moved         | 0                      | 0                        |
| hair composite, matte error               | 2.2e-4                 | 5.0e-4                   |
| hair composite, edge colour contamination | 3.3e-3                 | 2.3e-3                   |
| seam, halo 8, max boundary discontinuity  | 2.1e-7                 | 2.1e-7                   |
| seam, halo 8, max abs delta               | 2.4e-7                 | 2.4e-7                   |
| seam, halo 4, max boundary discontinuity  | 2.14e-3                | 2.14e-3                  |
| seam, no halo, max boundary discontinuity | 0.780                  | 0.780                    |

The hardware errors lie between round to nearest and one step off on every channel (9.4e-5 and 3.0e-4
for the Macbeth chart), which is consistent with the micro-ramp's finding that the hardware conversion
is a step off on part of the data; all stay inside the limits written beside the checks.

## NOT DONE and NOT VERIFIED

Pass 2 built the Siemens star, the Macbeth fixture and skin ramp, the 5x clipped night chart, the hair
over cyan and the seam torture on the GPU; they are no longer listed as missing. What is still missing
about them, and the rest, is listed in every summary under `notBuilt`:

- **the new charts through the application.** The Siemens star and the seam torture are judged on a
  harness blur, the Macbeth, night and hair fixtures on a plain rgba16float store. None has been run
  through the application's own filters, compositing or export, so none says anything yet about how
  those behave. The hair chart has the metrics and two cutouts (an exact one and a control) but not
  the application's matting;
- **the Macbeth values are not colorimetry.** The table is an unverified approximation used as a
  fixture; no claim of colorimetric accuracy is made or supported;
- **the seam torture on the GPU is one kernel and one halo rule.** Built: the binomial blur of order
  16 with a halo that is missing or short (halo 8, 4 and 0 are run). Not built on the GPU: the CPU's
  no-corner-halo variant, and any other kernel;
- **the GPU seam torture runs one source image and one selection.** The selection (773 by 519 at (61,
  53)) never touches the canvas border, so the shader's clamp to the canvas edge is not exercised on
  the GPU or on the CPU; halos 1 to 3 and 5 to 7 are not run on the GPU;
- **the night chart is a gradient, not a night photograph.** It has no noise, no tone curve and no
  colour; its clip line is known exactly, which is what makes it a chart;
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
