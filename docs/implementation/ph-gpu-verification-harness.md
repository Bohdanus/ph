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
| Chaos (device)     | `device.destroy()` then `acquireDevice`, in `e2e/gpu-verification-harness.spec.ts`                                                                                                           |
| WebGL2 profile     | `PH_GPU_PROFILE=webgl2` in `launch-profile.ts` and `adapter-record.ts`; a WebGL2 round trip in `e2e/gpu-verification-harness.spec.ts`                                                        |
| Pointer chaos      | `e2e/gpu-harness-chaos-app.spec.ts`: ten cases on the real application's brush                                                                                                               |
| 200-stroke leak    | `e2e/gpu-harness-leak-audit.spec.ts` (opt-in), its pure model, oracle and judges `e2e/helpers/leak-audit.ts`, and its bounded protocol readings `e2e/helpers/leak-audit-cdp.ts`              |

Everything except the browser specs is plain TypeScript with unit tests, in
`src/engine/verification/__tests__` and `e2e/helpers/__tests__`. The specs are the only parts that need
a browser. The two application specs (pointer chaos, leak audit) drive the real application through its
CPU brush path; neither is part of the `playwright.gpu.config.ts` run, which holds the harness spec alone.
The pointer chaos spec runs in the shared Playwright configuration with every other spec. The leak audit
does not: it is opt-in (see "Where the leak audit runs" below).

## How to run it

The shared Playwright configuration runs the harness spec with everything else, and skips the GPU
checks, recording why, when the browser has no adapter. The harness configuration runs the spec
alone and is strict:

```text
PH_GPU_PROFILE=software npm run test:e2e -- --config playwright.gpu.config.ts
PH_GPU_PROFILE=auto     npm run test:e2e -- --config playwright.gpu.config.ts
PH_GPU_PROFILE=webgl2   npm run test:e2e -- --config playwright.gpu.config.ts
```

`playwright.gpu.config.ts` derives from `playwright.config.ts`, so every guard of the shared
configuration (headless by default, `forbidOnly`, the global setup, a dev server of its own) still
applies. It changes three things: the browser launch flags of the chosen profile, the spec it runs,
and the strict flag.

| Profile    | Browser launch                                                             | Use                                                                            |
| ---------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `auto`     | as the shared configuration launches it                                    | developer machines and hardware runners: records hardware                      |
| `software` | adds the four SwiftShader flags (see `launch-profile.ts`)                  | any machine: repeatable, records software                                      |
| `webgl2`   | adds two of them: `--enable-unsafe-swiftshader`, `--use-angle=swiftshader` | a browser with WebGL2 and no WebGPU adapter: shows the WebGPU-only checks skip |

An unknown value of `PH_GPU_PROFILE` is an error, not a fallback to `auto`. The strict flag
(`PH_GPU_HARNESS=strict`, set by the configuration) makes the smoke test **fail** when the page has
no WebGPU adapter. A machine where only WebGL2 works therefore cannot pass the harness. The
`software` profile also fails when the adapter it gets is not a software one, because then the
flags did not take effect and the run would be labelled wrongly. The `webgl2` profile is the reverse:
it passes only when `requestAdapter()` returns nothing, and fails when an adapter is offered, because
then the run would not be the WebGL2-only run it is labelled as.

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

## The webgl2 profile

`PH_GPU_PROFILE=webgl2` launches a browser that has WebGL2 and **no WebGPU adapter**, so the harness can
be seen to behave on a machine that has only WebGL2. The two switches are
`--enable-unsafe-swiftshader --use-angle=swiftshader`: the `software` profile without its two WebGPU
switches. Measured on macOS, Chrome 158.0.8127.108, headless, on a page served from `http://localhost`:
`navigator.gpu` exists, `requestAdapter()` resolves `null`, and WebGL2 renders on ANGLE over SwiftShader
(`SwiftShader Device (LLVM 10.0.0)`). Details, including the switches that were tried and did **not**
remove the adapter, are in the header of `launch-profile.ts`. Two measured facts matter:

- WebGPU needs a secure context, so a probe on `about:blank` shows no `navigator.gpu` whatever the
  flags are. An earlier probe there proved nothing; the one above was made on `localhost`.
- With **no** flags at all this machine offers an Apple Metal adapter. The adapter is not something a
  macOS run lacks by default, so the profile has to remove it, and a unit test pins that
  `--enable-unsafe-webgpu` and `--use-webgpu-adapter` never enter the profile.

The profile is checked, not trusted: the smoke test passes under `webgl2` only when no adapter comes
back, and fails with "did not take effect" when one does.

**Which checks are WebGPU-only.** Five tests of the harness spec need a WebGPU device and are skipped
under `webgl2`, each with the reason written in the summary (`skipped`) and in the Playwright skip
annotation:

| Skipped under `webgl2`                       | Why it needs WebGPU                                              |
| -------------------------------------------- | ---------------------------------------------------------------- |
| micro-ramp on the GPU                        | a copy into, and a WGSL compute store of, an rgba16float texture |
| colour fixtures on the GPU                   | a WGSL compute store of float32 fixtures into a storage texture  |
| seam torture on the GPU                      | a WGSL tiled-blur compute shader over storage buffers            |
| leak audit on the GPU                        | a wrapped `GPUDevice` that counts textures and buffers           |
| chaos: `device.destroy` then `acquireDevice` | `GPUDevice.destroy()` and `acquireDevice()` on the WebGPU device |

WebGL2 has no compute shaders and no equivalent of a storage texture write, so these have no WebGL2
form here. What runs under `webgl2`: the adapter verdict, every CPU chart and its negative controls,
and one new WebGL2 test: a context exists, its renderer names SwiftShader when the profile is `software`
or `webgl2`, an RGBA8 texture of the 1311-column ramp is drawn with `texelFetch` and read back **bit
exact** (`maxAbsDelta` 0), and `gl.getError()` is 0. That test is skipped in the shared configuration
(not strict) and is therefore listed in `e2e/skip-baseline.json`, additively, under its Playwright spec
id with no `platforms` entry (all three platforms skip it). It is not a check of the application's
WebGL2 path: the application has no backend switch (see NOT DONE).

## Pointer chaos on the real application

`e2e/gpu-harness-chaos-app.spec.ts`: ten tests on the Draw tool (a CPU 2D-canvas stroke committed as a
new layer on `pointerup`; the repository has no GPU stroke path). Each uses real mouse events from
`page.mouse` (the one exception is noted) on the default document with a solid 4 px red brush, so a
stroke's middle is exactly (255, 0, 0, 255). Every test also asserts: no console error (the shared
fixture), no uncaught page error, the number of `<canvas>` elements and the preview overlay as predicted,
the history length as predicted, and that Undo and Redo still work afterwards (the stroke is removed,
then comes back, and the history returns to the same state).

| Case                                                                                                                                                                                            | What the application does, and what the test asserts                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `pointercancel` after four dabs (mouse moves)                                                                                                                                                   | the preview is cleared; no pixel, no history row; the later `pointerup` commits nothing; the next stroke commits exactly one state |
| `pointercancel` before the first dab, and one with no stroke open                                                                                                                               | nothing changes either way                                                                                                         |
| `pointerup` outside the window                                                                                                                                                                  | pointer capture delivers it: one committed state, the part on the canvas is ink                                                    |
| window blur mid-stroke (**synthetic**: dispatched `blur` and `visibilitychange` events; headless Chrome cannot be made to lose focus)                                                           | the draw path has no blur handler, so the stroke commits on `pointerup` as one state                                               |
| a second pointer (touch over CDP `Input.dispatchTouchEvent`, ended and cancelled) during a mouse stroke                                                                                         | the first pointer wins: one state, no touch ink, the view does not pan or zoom                                                     |
| a `pointercancel` of another pointer id mid-stroke                                                                                                                                              | ignored: the stroke is not cancelled                                                                                               |
| a stroke whose `pointerup` never reaches the app: swallowed; capture dropped with the button held and released over the sidebar; neither the `pointerup` nor the `lostpointercapture` delivered | see "App finding A (fixed)" below: one committed state, no ghost preview, Undo works, the next stroke is its own state             |
| a text selection spanning the canvas (select all), then a press held 200 ms and dragged                                                                                                         | see "App finding C (fixed)" below: the stroke commits as one state; Chrome's `dragstart` is cancelled by the application           |

The cancel semantics come from `DrawToolArea.tsx` `handlePointerCancel` (releases the pointer and the
document gesture, cancels the frame, clears the points and the overlay, does not commit) and
`usePointerPosition.ts` (the first pointer wins, `activePointerId`). The window blur case is the weakest
here, because its trigger is synthetic; it shows that a blur event changes nothing, not what a real
blur does to the compositor.

**App finding A (fixed).** If the `pointerup` of a stroke never reached the draw area, the application
never learned the stroke ended: there was no `lostpointercapture` or `blur` handler. The preview stayed on
the overlay (656 and 3335 pixels in the two cases), clicking Undo did nothing (the button stayed enabled),
and the **next** press was refused while its moves were appended to the old stroke, so one history state
held both paths. The cause was `usePointerPosition` still tracking the pointer id: only `pointercancel`
released it.

What Chrome sends (measured with a probe page): the normal release is `pointerup` then
`lostpointercapture` with `buttons === 0`; a swallowed `pointerup` is still followed by
`lostpointercapture` with `buttons === 0`; a capture released while the button is down gives
`lostpointercapture` with `buttons === 1`, and the release then reaches `window` as a `pointerup` on the
element under the pointer. The Draw tool now opts in to `usePointerPosition`'s `onPointerLost`:

- `lostpointercapture` for the tracked pointer with no button down ends the stroke like a `pointerup`:
  it commits what was previewed, once, and clears the preview (a mouse released outside the window after
  drawing is a finished stroke). `pointercancel` keeps its abort convention (nothing is committed): it is
  the browser killing the pointer, not the user releasing it.
- `lostpointercapture` while the button is still down does not end it. The hook then watches `window`
  for that pointer id only: a primary `pointerup`, or a `pointermove` with `buttons === 0` (released
  outside the window), ends it; a `pointercancel` aborts it.
- A press of the same pointer id while one is still tracked finalises the old stroke first (a pointer can
  only press again after releasing), so a new stroke can never absorb an abandoned path. A press of a
  different pointer id is still refused (first pointer wins; it may be a second finger).
- Window `blur` is left alone on purpose: it does not end a pointer's stream (the button may still be
  held and the capture still delivers `pointerup`), and the blur case above asserts that it changes
  nothing.

The three tests that used to record this as annotations now assert the fix, and check from inside the page
that the events they claim to remove were removed. Callers that do not pass `onPointerLost` are unchanged.
Not covered: a stale pointer of a different id (a pen that never released, then a mouse press) is still
refused until the stale one is heard from, and a stroke that is genuinely live still refuses Undo and
Redo by design (the document gesture claim), so an Undo click during one stays a no-op.

**App finding C (fixed; found by running the pointer chaos on Linux and Windows CI).** The capture-dropped
variant of finding A passed on macOS and failed on Linux and Windows CI (the next stroke was lost: 3
states where 4 were expected). The cause is not the stroke recovery but what the abandoned stroke leaves
behind. A drag that has no pointer capture and crosses the sidebar extends a **text selection** from the
draw surface into the sidebar, and that Range selection outlives the stroke (the CI screenshot shows the
collapse button highlighted at the end; locally the selection is a Range whose text is a newline, `«`,
newline). The next press then lands **inside a selection**, which makes it a text-drag candidate in Blink.
Chrome on macOS starts such a drag only after a 150 ms hold, so a quick press-and-drag only restarts the
selection and draws. Linux and Windows are inferred to start it at once (this is inferred from the CI
traces and screenshot, not measured on those systems): Chrome fires `dragstart`, then `pointercancel` for
the mouse pointer, then `dragend`, and the draw area's abort convention for `pointercancel` drops the stroke
(no preview, no commit, the selection stays highlighted). It is an application defect, not only a test
race: a user who selects text across the canvas and sidebar (or presses Select All) and then draws loses
the stroke the same way (on macOS once the press is held for 150 ms, on Linux and Windows at once).

Reproduced on macOS by holding the press before the first move: 100 ms draws, 160 ms and 200 ms lose
the stroke (the same 4 expected, 3 received), and a Select All followed by a 200 ms hold loses it too.
The fix is in `DrawToolArea.tsx`: the surface cancels `dragstart` (`onDragStart` calls `preventDefault`),
so Chrome starts no text drag, sends no `pointercancel`, and the stroke commits. A `select-none` on the
surface was tried and fixed only the leftover case, not Select All, so it was not chosen. The chaos spec
now holds the next press for `PRESS_HOLD_MS` (200 ms, past the macOS delay) so the same path runs on every
platform, records every `dragstart` with its `defaultPrevented` value, asserts the capture-dropped variant
saw exactly one cancelled `dragstart`, and has its own test for the Select All case. Not covered: the
Eraser and Shape tool areas use the same surface class and are probably exposed the same way; they were not
changed. The highlight left in the sidebar by a capture-less drag is a cosmetic glitch that nothing removes.

## The 200-stroke leak audit

`e2e/gpu-harness-leak-audit.spec.ts` with `e2e/helpers/leak-audit.ts` (pure model, pixel oracle and
judges, 55 unit tests). The document is 2400 by 1700 (4.08 MP). The run is 20 blocks of
**ten strokes, five undos, three redos**: 200 strokes, 160 of them visible at the end (a stroke after
an undo throws the redo tail away, so 40 are discarded), 163 history states. It takes about 2 to 2.5
minutes (126 s in the latest run on the development machine).

### Where the leak audit runs

**Only on request.** A default `playwright test` does not collect the spec: `playwright.config.ts` adds it to
`testIgnore` unless `PH_LEAK_AUDIT=1` is set (`e2e/global-setup/opt-in-specs.ts`). It is a collection rule
and not `test.skip`, so nothing is reported as skipped and the cross-shard skip baseline has nothing to
explain; `playwright test --list` shows what a run would execute (the audit is in no shard's list without the
variable, and in exactly one with it). Naming the spec without the variable finds no tests and exits 1.

```text
npm run test:e2e:leak-audit                                                      # PH_LEAK_AUDIT=1 and the spec, locally
npm run test:e2e:mirror -- --spec e2e/gpu-harness-leak-audit.spec.ts --platform linux   # on a CI runner
```

The second form is the existing focused mirror workflow (`.github/workflows/focused-e2e.yml`), which sets
`PH_LEAK_AUDIT=1` for the one spec it runs; the full CI workflow (`ci.yml`) never sets it. The spec never
retries (a hang is deterministic, and a pass after a retry is a failure anyway).

**Why it is not in the default shards.** In CI runs 354 to 356 (2026-12-13) the audit ran on Linux, Windows and
macOS on the pinned Chrome for Testing 156.0.8078.80 and never finished. On Linux (shard 2) and Windows (shard 2)
the first attempt hit its 600 s test timeout, and the retry was cut off by the 20 minute global timeout (about
555 s in, in the Linux trace) with "Target page, context or browser has been closed"; on Linux every other test of
the shard had run by then (229 passed, 7 skipped), on Windows 222 tests never ran. On macOS (shard 1, a 30 minute
limit) the audit was the test still running when the global timeout interrupted the shard, with 223 tests not run
(runs 354 to 356). Two other failures are not this problem: the Windows and Linux shards also fail one pointer
chaos test, and Windows shard 1 fails seven export baselines. For Linux there is a trace of the
retry in two runs (354 and 355) and they agree. Playwright labels each command only "Send CDP command", but the
order matches the code, and the stack of the pending command names `liveObjects` at its `Runtime.queryObjects`
call, reached from the `HTMLCanvasElement` reading of the first `readSnapshot`, "the empty document", before any
stroke. By that order, the same session had answered six earlier commands (`Runtime.enable`,
`HeapProfiler.enable`, the forced collection in 0.04 s, `Runtime.getHeapUsage`, `Memory.getDOMCounters`, the
`Runtime.evaluate` that returns `HTMLCanvasElement.prototype`) and a `page.evaluate` (4 ms) answered just
before, all within about 50 ms; then `Runtime.queryObjects` was still unanswered 553 to 556 s later, when the context
was closed. The page was loaded and idle (navigation 1.4 s, the whole set-up 2.7 s, no page or console error,
no crash event in the trace). The error that was reported named the cleanup `Runtime.releaseObject` in a
`finally`, because an error thrown from a `finally` replaces the one in flight; the trace names the real call.

What the artifacts cannot say: why Chrome 156 does not answer `Runtime.queryObjects` there. Whether it hangs or
walks the heap extremely slowly is not known (on the development machine the call takes 160 ms on average on a 10
to 20 MB heap and 303 ms at most, so 550 s is three orders of magnitude more); nor whether it is specific to that
build or to a headless machine without a GPU; nor, for Windows and macOS, whether the first `queryObjects` is also
where they stopped (the Windows retry and the macOS attempt have no trace). The page not being ready, a handle
gone stale after a navigation, a CDP session on the wrong target and a cold dev-server compile are ruled out for
Linux by the above: the handle was created a millisecond earlier on the page's own session, and the app had
answered clicks for 2.7 s. The calibration (heap slope, per-layer node rate, ceilings) was only ever measured on
macOS arm64 with system Chrome 158, and nothing in it says Chrome for Testing 156 behaves the same.

**What the spec does now when a call does not answer** (`e2e/helpers/leak-audit-cdp.ts`, 50 unit tests, plus 9
on the opt-in rule). Every protocol call and the in-page read are raced against a 30 s limit (the slowest call
in a passing run was 303 ms) and against what is left of a 360 s budget for the whole audit; a call that does
not answer, or a budget that runs out, fails the test with an error that names the call, the phase of the run
and the last calls with their durations, instead of the anonymous 600 s timeout. At that moment six probes are
asked at once, each with a 5 s limit, and their answers are put in the error and in the report (`cdp.stall`): does
the same session still answer `Runtime.evaluate(1 + 1)`, `page.evaluate` and `Runtime.getHeapUsage` (a page that
is alive while `queryObjects` is not), does the browser answer `Browser.getVersion`, and does a **blank page** of
the same browser answer `Runtime.queryObjects` on `Map.prototype` and on `HTMLCanvasElement.prototype` (if it does,
the problem is in the audit page; if it does not, `queryObjects` is not usable in that browser build at all). The
report of every run, passing or not, also holds the per-call timings (`cdp.byLabel`), the last 40 calls and the
page and protocol events that mean a crash or a lost context (`cdp.events`). A failing release of a handle no longer
replaces the failure of the measurement it follows.

**What "leak" means here, and what it does not.** After a forced full garbage collection
(`HeapProfiler.collectGarbage`) and once the page has stopped changing (two consecutive readings agree
on every count), the audit reads:

| Quantity                                  | Source                                                | Judged                                                     |
| ----------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| JS heap in use                            | `Runtime.getHeapUsage`                                | bounded (calibrated), see below                            |
| DOM nodes, JS event listeners             | `Memory.getDOMCounters`                               | bounded: early per-layer rate x 1.05 + 25                  |
| `<canvas>` elements in the document       | `document.querySelectorAll`                           | exact: baseline + one thumbnail per visible layer          |
| live `HTMLCanvasElement` objects          | `Runtime.queryObjects` on the prototype               | exact: equal to the in-document count (no detached canvas) |
| live `OffscreenCanvas`, `ImageBitmap`     | `Runtime.queryObjects`                                | invariance and ceilings, see below                         |
| history rows and the current-state marker | the History panel                                     | exact against a model of the history                       |
| every pixel of the canvas                 | `getImageData` of all 4.08 MP, classified in the page | exact against an independent oracle                        |

It does **not** see: GPU memory; the native backing store of a canvas (it is not in the JS heap); memory of
other processes or workers; anything the page does not reference but the browser keeps. Resident memory of
the whole browser process tree is sampled from outside (`ProcessTreeSampler`, which uses `ps`, so it is
not sampled on Windows) and is **advisory only**: it is recorded in the report, never judged. Because the
application's stroke path is CPU 2D, this is not an audit of a GPU path.

**The pixel oracle** is tri-state, because the pointer lands about 0.05 document pixels off its aim: a
pixel is _certain ink_ (exactly red), _certain paper_ (exactly white) or in a one-pixel _blend band_
where any mix of the two is accepted. A stroke that should have been undone, or truncated, and is still
on the canvas fails; so does a missing stroke, an opaque-alpha violation and any pixel outside the bands.
It is checked at every block (20 times), after the churn, after the rewind (all paper) and after the replay.

**Phases.** (1) the interleaved run with a checkpoint after each block; (2) **churn**: replay rounds of
five undos and five redos over states already visited until two readings agree (that is the reference),
then three batches of ten rounds, one reading after each; (3) rewind to the opening state; (4) replay
to the newest; (5) discard the document (File > New at the same size, accepting the prompt).

**Calibration, measured on seven runs** (macOS arm64, Chrome 158.0.8127.108, headless): the least-squares
heap slope over blocks 1 to 10 was 37.6, 35.8, 33.3, 33.4, 34.3, 44.0 and 45.0 KB per visible layer (the last two in
the final runs, the last after merging main, so the spread of a clean run is 33 to 45), nodes 20 and listeners 6
per layer exactly, JS heap 11.1 to 11.3 MB empty and 20.3 to 20.6 MB at 160 layers (run 1 stopped at its
checkpoint 19 under the first, tighter tolerances, which is why they were widened; its slope and heap series
are used here, its later phases were not reached). Tolerances
(`LEAK_TOLERANCE`, each pinned by a unit test):

- **per-stroke leak ceiling**: the fitted slope must stay at or under 80 KB per layer (1.8 times the
  largest measured, 45.0). A leak present from the first stroke raises the slope itself, so this absolute ceiling is
  what sees it;
- **growth bound**: from stroke 20 on, heap at each checkpoint must stay under
  `fitted value at stroke 20 + 1.5 x slope x layers added + 2 MiB`. The anchor is the fitted line's value
  at stroke 20, not that one reading;
- **transients**: a checkpoint is a finding only when the **next** checkpoint is over its bound too, and
  the last one is confirmed by the churn readings (all must be over). Reason: the collected heap has a
  transient state about **3.7 MB** high (3.3 to 3.7 MB at checkpoint 17 of 20 in run 2, 3.7 MB at
  checkpoint 19 in run 4, and as a churn reading in runs 2 and 3; 1.6 MB at checkpoint 19 in run 1) that the
  neighbouring readings do not share; a leak does not go away;
- **nodes and listeners**: early per-layer rate x 1.05 + 25;
- **churn** (visited states only): replay rounds of five undos and five redos run until two consecutive readings
  agree on **every** count, exactly; if they never agree within eight rounds the test fails, because objects
  are still being added by undo and redo. That zero-tolerance convergence is what sees an object retained per
  undo or redo. The reference is the agreed reading. Then, after each
  of three batches of ten rounds: DOM nodes, listeners, canvas elements, live `HTMLCanvasElement` objects,
  history rows and marker must not move **at all**; live `OffscreenCanvas` objects stay within two per visible
  layer plus 25 of the reference and `ImageBitmap` within 10; the heap within 40 KB per layer + 1.5 MiB in any
  reading, and the **lowest** heap reading within **5 MiB** (not less: the heap sits in one of two levels about 3.5
  MB apart, and in one run the reference was in the lower and all three batches, 3.31, 3.35 and 3.83 MB above
  it, in the higher; a floor under 4 MB failed there. The heap check of this phase is therefore a coarse net, a leak
  would have to lift every reading by 5 MiB, about 175 KB per round, to be seen by it; the exact counts are what is
  sensitive). Only the heap has a lowest-reading test: the
  `OffscreenCanvas` count after a batch was 0, 157, 159 or 315 above the reference (zero, one or two sets of one
  per visible layer), and in one run all three batches were 157 or more, so a lowest-reading test on that count
  flagged a toggle as an accumulation (a false failure found by a mutation run, and removed);
- **discard**: canvas elements and history return to the empty document exactly, listeners to within 2 (measured 0)
  and nodes to within 16 (measured 8, in all four runs);
  what the application keeps is held to the ceilings of `DISCARD_CEILINGS` (below): 10 MiB of heap (the largest
  measured retention, 5.6 MB, plus the 3.7 MB transient, which a reading after the discard can land in), 2400
  `OffscreenCanvas` and 80 `ImageBitmap` objects.

**What it can and cannot see (sensitivity).** From the unit tests on the measured shape: a heap leak of
about **30 to 40 KB per stroke or more from the first stroke** fails (the ceiling; where in that range depends on the
run's own clean slope, 33 to 45 KB per layer: 40 KB per stroke gave 84 KB per layer against the 80 KB ceiling, 20 KB
per stroke was not seen); a leak that starts after the
tenth block fails from about **45 to 60 KB per stroke**; a leak below that is **not seen**, because the heap
of this application moves by up to 1 MB between quiet readings and has the 3.7 MB transient. A detached
canvas, an extra canvas element, a history row or a marker off by one, a node or listener beyond the rate,
and any pixel off the oracle, are seen at the first block where they occur.

**Measured in the four runs that went through every phase (runs 2 to 4 and 6; all four passed under the final tolerances):**

| At the end of the run (160 visible layers)                                     | Run 2             | Run 3       | Run 4       | Run 6       |
| ------------------------------------------------------------------------------ | ----------------- | ----------- | ----------- | ----------- |
| JS heap, MB (baseline 11.07 to 11.26)                                          | 20.34             | 20.48       | 20.61       | 20.78       |
| live OffscreenCanvas / ImageBitmap                                             | 2164 / 52         | 2264 / 52   | 2371 / 57   | 2531 / 60   |
| DOM nodes / listeners / canvases                                               | 4233 / 1455 / 166 | same        | same        | same        |
| churn: heap, lowest reading above the reference, KB                            | 187               | 202         | 148         | -3415       |
| churn: heap, highest reading above the reference, MB                           | 3.77              | 3.76        | 0.34        | -2.34       |
| rewound (all 163 states stay in the panel): OffscreenCanvas                    | 1610              | 1609        | 1614        | 1613        |
| replayed to the newest: OffscreenCanvas / heap MB                              | 4308 / 24.0       | 4077 / 26.9 | 4053 / 23.8 | 4219 / 27.3 |
| after the discard: heap, MB above the empty document                           | 5.50              | 5.60        | 5.37        | 5.37        |
| after the discard: live OffscreenCanvas / ImageBitmap above the empty document | 1768 / 51         | 1767 / 51   | 1769 / 56   | 1771 / 59   |
| after the discard: DOM nodes / listeners above the empty document              | 8 / 0             | 8 / 0       | 8 / 0       | 8 / 0       |
| resident memory of the browser tree, advisory: start to peak, MiB              | 893 to 1194       | 797 to 1215 | 795 to 1176 | 842 to 1170 |

Run 6 is the first under the final reference rule (the agreed reading as it was, not the lower of two): its
churn readings were **below** the reference, 3.4 MB at the lowest. Run 5 was the other way round: a reference
at the lower heap level and all three batches 3.31, 3.35 and 3.83 MB above it, which failed a 1.5 MiB floor
(run 5 stopped there and is not in the table). Together they show that the heap of this application sits in one
of two levels about 3.5 MB apart and that which one a reading is in cannot be chosen by the test.

**App finding B (diagnosed, mostly not the application's: a development-build artifact).** The counts above are
real in the Vite development server that every e2e run uses, but they are not a cache of the application's that
is never trimmed. A temporary probe (not committed) wrapped `OffscreenCanvas` to record the creating call site,
forced a collection, and took heap snapshots; a breadth-first search from the GC roots found what keeps each
object alive. Same run (2400 by 1700, 160 layers), development server against a production build
(`vite build`, served with `vite preview`, run with `E2E_ALLOW_REMOTE=1`); each cell is live
`OffscreenCanvas` objects, then in brackets the full-size 2400 by 1700 ones and the small ones (the Draw
layer's 169 by 9 canvas):

| live OffscreenCanvas (full-size / small) | 8 layers    | 80 layers      | 160 layers       | rewound          | replayed         | discarded        |
| ---------------------------------------- | ----------- | -------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| development server                       | 27 (3 / 24) | 801 (17 / 784) | 2156 (27 / 2129) | 1419 (19 / 1400) | 4334 (53 / 4281) | 1578 (19 / 1559) |
| production build (three runs, identical) | 18 (3 / 15) | 162 (3 / 159)  | 322 (3 / 319)    | 4 (3 / 1)        | 322 (3 / 319)    | 163 (3 / 160)    |

- **Who creates them.** Small: the Draw tool's image processor, through `createLayerSource`, when
  `replayHistory` (every undo, redo and history click) rebuilds a layer through `createLayer` in `useHistory`:
  38,880 of the 41,617 objects created in the run. Full-size: `createLayerSource` for the blank bedrock layer,
  once per replay (480 created) and once per document.
- **Who keeps them, development server.** React 19's development JSX runtime attaches an `Error` to every
  element and fiber as `_debugStack`; V8 keeps the closures of an unformatted error's frames alive, so each one
  pins the render scope that was current when the element was made: its `layers` record and every `tmpCanvas`.
  Remove that one edge (`_debugStack`) from the retaining graph and exactly **322** are still reachable at 160
  layers and **163** after the discard, the production figures, so 1834 of 2156 (85 percent) and 1415 of 1578 (90
  percent) are held by nothing else. Removing `_debugTask`, `_debugOwner` or `_debugInfo` changes nothing.
- **Who keeps them, production build.** Two per visible layer plus three full-size: the live `layers` record,
  and the stale props of the layer-panel row fibers (React keeps the previous render's props on the alternate
  fiber, and a replay builds new layer objects each time; the paths show `pendingProps.layer.tmpCanvas`). The
  count does not grow with the history visited (rewound 4, replayed 322, the same as before) and does not grow
  across documents (three more 20-stroke documents, each discarded: 3 live full-size and no small canvas every
  time).
- **After a discard, production.** The previous document's layers (160 small canvases and one full-size one)
  stay reachable until the header menu is next used: one File menu open and close released them, 163 live objects
  became 2. The holder found is `DesktopHeader`: `handleClickOutside`, a `useCallback([openMenu])` registered on
  `document`, shares its V8 context with the whole render scope (the development snapshot shows
  `handleClickOutside` and `activeLayer` in one scope), and header buttons keep the props of the same render. By
  the code (not shown separately), File, New closes the menu before the new document replaces the old one, so
  `openMenu` does not change again and the callback is not re-created. The two canvases left after the menu
  use (one is the new document's own bedrock) are reached through the alternate fiber props of a layer-row
  `<select>` (via Blink's `DocumentState` form-control list) and a `document` listener closure whose enclosing
  scope holds a layer (`q` in the minified bundle); that listener was not identified in the source.
- **Cost.** A full-size canvas is 2400 x 1700 x 4 = 16.3 MB nominal (an upper bound: the backing store is not in
  the JS heap and was not measured), a Draw layer's canvas 169 x 9 x 4 = 6 KB. Production: 3 full-size (49 MB;
  one is the live bedrock) plus 319 small (1.9 MB), constant in the number of layers and in the history visited.
  On a 24 megapixel document (6000 x 4000) a full-size canvas is 96 MB, so the constant part is 288 MB, of which
  192 MB (two canvases) is not the live bedrock; after a discard one header menu use released one of them. The
  Draw layers do not scale with the document. The development server at the same document: 27 full-size
  (440 MB nominal at 4 MP, about 2.6 GB at 24 MP) at 160 layers and 53 (865 MB, about 5.1 GB) after replaying
  every state, which exists only in a development build. Not measured: layers that are themselves document-sized (160 of them are 15 GB at 24 MP by
  themselves, whatever the retention) and whether the stale generation of the layer rows doubles them.
- **Not fixed.** There is no application cache to trim. The remaining retention is bounded, self-healing and
  lives in closure and React fiber lifetimes, not in history or materialization ownership. A fix of the header
  closure would not move the audit's numbers (the audit measures the development server, where `_debugStack`
  dominates), so it could not be verified by the audit. The ceilings in `DISCARD_CEILINGS` (10 MiB, 2400, 80)
  stay as a ratchet over the development server; a production-build pass of the audit would need its own,
  much lower ones (322 at 160 layers, 163 after the discard).

### How the checks were shown to be able to fail

Every judge was run against deliberate defects, each applied to the source, run, and restored byte for byte
(checked with `cmp`). **63 mutants, 62 killed, one survivor that is the documented limit.**

- **39 on the unit tests** (`e2e/helpers/leak-audit.ts`, `launch-profile.ts`, `adapter-record.ts`, `summary.ts`):
  the stroke model, the pixel oracle (ink rows, band margin, grey-red blend, opaque paper), every exact check
  (canvas elements, detached canvases, history rows, marker), the pair rule and the confirmation of the newest
  checkpoint, each heap, node and listener ceiling and slack, the least-squares fit, a negative slope, the
  churn limits and floor, the discard checks and ceilings, the profile flags, the adapter judgement, and the
  `notBuilt` list. 39 killed. One needed a stronger test first (the transient-spike rule survived a 4 MB spike
  that was inside the bound, so the test spikes 6 MB). A review also found a bound assertion that held by
  construction; it now compares with a bound worked out by hand.
- **24 on the real application and the real browser** (each an e2e run): 11 on the leak audit, 10 on the
  pointer chaos, 3 on the WebGL2 harness run.
  - Leak audit: a detached canvas, an attached canvas, 6 DOM nodes, 200 KB and 40 KB of JS heap per stroke, an
    `OffscreenCanvas` per undo, a canvas kept across the discard, a rewind one undo short, one stroke drawn 3 px
    off, one undo skipped: killed, each by the check meant for it (for example the 40 KB per stroke leak by
    "early JS heap cost 83949 bytes per visible layer, above the ceiling of 80000"). **20 KB of heap per stroke
    survives**: it is below what the audit can see and is stated as such.
  - Chaos: the cancel not sent, sent with another pointer id, the blur replaced by a cancel, the foreign cancel
    given the stroke's own id, the swallowed `pointerup` not swallowed, the mouse never released, a cancel
    after the pointer left the window, an expectation reversed, a half transparent brush: all killed.
  - WebGL2: a shader that reads the wrong texel, a WebGPU-only test that no longer skips, a renderer check
    that looks for Metal: all killed.
- A mutation run also found a **real defect in the audit**: the first version of the churn phase flagged the
  `OffscreenCanvas` toggle as an accumulation ("every reading is above the reference"), which made the mutant
  for a canvas kept across the discard fail for the wrong reason. The lowest-reading test on that count was
  removed and the mutant was run again; it is now killed by "7 canvas elements after the discard, the empty
  document had 6".

## The run summary

One file per run, `gpu-harness-summary.json` in the project's output directory, version 1. It holds
the profile, the strict flag, the adapter record (kind, vendor, architecture, features, whether
`shader-f16` is offered, limits), the environment, every check with its tier, tolerance and measured
value, what was skipped and why, the failing checks as one line each (chart, check, tier, measured
value and required value), advisory misses, totals and the verdict, and the list of what the harness
does not cover.

## Measured on the development machine

macOS 27.2.1 on arm64, Chrome 158.0.8127.108, headless, 2026-12-12.

The harness spec (13 tests), run with each profile. The adapter column is what `requestAdapter()` gave:

| Profile    | Strict                    | Adapter recorded                                                                    | Checks passed | Tests skipped                                           |
| ---------- | ------------------------- | ----------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------- |
| `webgl2`   | yes                       | none (`requestAdapter()` resolved `null`); WebGL2 on ANGLE over SwiftShader         | 44 of 44      | 5 (the WebGPU-only ones, each with its reason)          |
| `software` | yes                       | vendor google, architecture swiftshader, fallback adapter, no `shader-f16`, 8192 px | 91 of 91      | 0                                                       |
| `auto`     | yes                       | vendor apple, architecture metal-3, hardware, `shader-f16` offered, 16384 px        | 90 of 90      | 0                                                       |
| `auto`     | no (shared configuration) | as the line above                                                                   | 87 of 87      | 1 (the WebGL2 test, listed in `e2e/skip-baseline.json`) |

Pass 2 reported 87 of 87 for `software`, `auto` and the shared configuration. Pass 3 adds the WebGL2 test: four
checks under `software` and `webgl2` (the renderer names SwiftShader, no GL error, every byte of the 1311-column
RGBA8 ramp read back, and the readback bit exact), three under `auto` (all but the renderer one, which a hardware run
must not make). That is the whole difference, and the shared configuration, which skips the test, is unchanged at 87. The two adapters differ on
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
  fresh one that round-trips the micro-ramp again, and (pass 3) pointer chaos on the real application's
  CPU brush: cancel after four dabs, cancel before the first dab, `pointerup` outside the window, a window
  blur (**synthetic**), a second touch pointer, a foreign `pointercancel`, and a stroke whose `pointerup`
  never arrives. Not built, because the code they need does not exist in the repository:
  `device.destroy` **mid-stroke** (the application has no GPU stroke path), `memory.grow` **mid-solve**
  (no WASM solver), and `QuotaExceededError` at 95 percent arena fill (no arena);
- the OPFS slab audit: the repository has no OPFS slab bitmap to audit;
- the leak audit is **not an audit of a GPU path** and sees the page only: JS heap, DOM nodes, event
  listeners and live canvas, OffscreenCanvas and ImageBitmap objects after a forced collection. It does not
  see GPU memory or the native backing stores of canvases. Resident memory of the browser process tree is
  sampled but advisory, and not sampled on Windows. Its sensitivity is stated above (about 35 KB per stroke
  from the first stroke, 45 to 60 KB per stroke when it starts later); smaller leaks are not seen. Two
  things it records are held at ceilings, not fixed: the OffscreenCanvas count that grows with the history
  visited, and what is left after a document is discarded; "App finding B" shows that in the development
  server both are mostly React's development-only `_debugStack`, not an application cache. (The
  abandoned-stroke behaviour of "App finding A" used to be a third; it is fixed.);
- the leak audit ran on one machine and one browser build (macOS arm64, Chrome 158.0.8127.108), in eight
  runs (six of them through every phase), and its tolerances come from those runs. The heap of this
  application sits in one of two levels about 3.5 MB apart and the test cannot choose which, so the heap
  checks are coarse (see their tolerances). Another machine may need them widened;
- the WebGL2 profile runs **the harness** without WebGPU. The application has no backend switch, so the
  application's own WebGL2 path is not run and nothing is said about it. Five harness tests are WebGPU-only
  and are skipped under it, with their reasons in the summary;
- the window-blur case of the pointer chaos is synthetic: dispatched events, not a real loss of focus;
- millisecond gates on hardware: only an advisory wall time exists;
- Linux and Windows hosted runners: the launch flags (all three profiles) were measured on macOS only, the
  leak audit has only run on macOS (on Linux CI it exceeded its 10 minute test timeout and took its shard to
  the 20 minute limit), the pointer chaos has run on all three (Linux and Windows CI found "App finding C",
  which was reproduced on macOS only, by emulating the hold; the fix was not run on Linux or Windows), and
  the checks that need an adapter are listed in `e2e/skip-baseline.json` as skipped there;
- adapters other than Apple Metal 3 and SwiftShader;
- Chromium builds other than 158.

The GPU checks have run on two adapters, both on one macOS machine. They have not run on any other
GPU, driver or operating system.
