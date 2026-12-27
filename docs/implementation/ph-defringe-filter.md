# Reduce Color Fringing filter (PEWORK-272)

Status: under [ADR 0011](../adr/0011-filters-gpu-contract-and-hardening-programme.md) decision D9, revised
18 Dec 2026 (PEWORK-1038, PEWORK-1039). Landed: the deterministic float maths and the float filter (now the quality
oracle), the quality contract (DF-1), the integer algo 1 byte oracle (DF-2), its WebGL2 shader form (DF-3), and the
registry entry, menu item and dialog with the no-GPU refusal (DF-4, DF-5), and the hardware e2e spec, its place in the
qualification run, the bench rows and the ADR 0005 cost section (DF-6). Remaining: the operator's Playwright run of the
spec (below). ADR 0011 is the home of the GPU-only contract and of the decision itself; this document only applies them to this
filter.

## What it is, and what it is not

The filter removes purple and green fringes along high-contrast edges, the kind a lens leaves near blown
highlights: a fringe pixel keeps its Oklab lightness and takes its chroma from clean neighbours at a similar
lightness. The method, its gates and its deliberate deviations from the source spec are written once, in the
header of `src/util/defringe.ts`.

It is **not** an Adobe command, and it is never called "Defringe". Adobe sources, read on helpx.adobe.com on
12 Dec 2026:

- `Layer > Matting > Defringe` ("Decrease the fringe on a selection") replaces fringe colours at the border of a
  selection from pixels farther inside it, with a Width setting. It is a different feature.
- Lens Correction ("Correct lens distortion and perspective") offers `Fix Red/Cyan Fringe` and
  `Fix Blue/Yellow Fringe` under Chromatic Aberration. Those are the nearest Photoshop controls.
- The Camera Raw and Lightroom Defringe controls could not be read at any URL tried, so they are not cited.

Display name **Reduce Color Fringing**, under **Filter > Other**. Stored type id **`other.fringe-reduction`**: it
never contains the label, because a stored id cannot be renamed and the label may.

## Product path and oracles

- **The product path is the GPU** (ADR 0011 D9 and section 3.1). There is no CPU product path and no CPU
  fallback: without a usable GPU the menu item and the dialog are disabled with a reason, and replay of a
  stored step fails closed with the "needs GPU" refusal (ADR 0011 D1).
- **Algo 1 is the integer / fixed-point design** in `src/filters/defringe-int.ts` (`reduceColorFringingInt()`).
  It is the **byte oracle**: the shader must equal it byte for byte, and tests replay stored steps against it.
  Its stage-by-stage representation, rounding rules and the bound of every intermediate (all below 2^31, so
  GLSL ES 3.00 `highp int` runs the same maths) are in that module's header; each bound is asserted in
  `src/filters/__tests__/defringe-int.test.ts`.
- **The float version is the quality oracle and is never stored.** `src/util/defringe.ts` with its adapter
  `src/filters/reduce-color-fringing.ts` (`reduceColorFringing()`) is what algo 1 is measured against. Neither
  is registered, and their bytes are not a contract.

Algo 1 keeps the float method and its constants (hue centres 328 and 148 degrees, half-widths 38 and 35, the
smoothstep edges, sigmas 2.5 px and 0.2 L, the 7x7 window, the bilateral window that skips pixels outside the
image). What changed, by design:

- sRGB decode is a 256-entry table to Q20 linear light (the Oklab path) and Q16 (the gate planes); encode
  counts integer thresholds.
- Oklab uses Ottosson's matrices in Q16 with exact row sums (a grey has a = b = 0 exactly) and an exact
  split multiply, so each matrix product is rounded once.
- The cube root is an 898-entry table over [1/8, 1] with linear interpolation and an exact power-of-8 scale.
- The hue gate is a dot-product window: d = cos(hue - centre), the dot product of (a, b) with the centre's unit
  vector divided by the chroma (an integer square root), indexes a 4097-entry table of the same raised cosine.
  No `atan2` and no `cos` per pixel.
- Spatial and lightness weights are Q14 tables, as in `gaussian.ts`; the weighted average is an integer long
  division that rounds half away from zero.
- The float filter's `sumW > 1e-9` test becomes "the integer weight sum is not 0". This is the one deliberate
  deviation from the float version, and it is outside the quality contract. A neighbour's integer weight is 0
  when it is at least 0.912 L away (the range table's zero tail), when its own gate is at least 4051/4096, or
  when its weight rounds below half a unit. So an isolated gated pixel with no neighbour in range (a light
  fringe-coloured pixel on black, a dark purple pixel on white) is left alone, while the float version, whose
  weights there are small but above its floor, moves it. **This difference has no small bound**: a review
  found 255 levels on an adversarial 4 px cell mosaic (a pure magenta pixel whose reach-1 neighbours are all
  gated stays magenta, the float version turns it to (0, 194, 42)), pinned in
  `defringe-int-deviation-worst-case.test.ts`. The same review measured up to 133 levels where the integer
  weight sum is tiny but not 0, and about 0.25 % of pixels more than 1 level apart on such mosaics; no test pins
  those two figures. Two milder cases are pinned byte for byte in `defringe-int.test.ts`: 24 levels (an 11x11
  black field with (200, 240, 184) at the centre and a blue pixel 2 px away, fringe width 2, reach 1) and 4
  levels ((4, 0, 9) on white). The fixtures of the contract contain no such pixel; near-black pixels, whose
  Oklab hue is barely defined, can also differ by a few levels.

## The quality contract (DF-1)

`QUALITY_CONTRACT` in `src/util/__tests__/defringe-quality-fixtures.ts` is the single home of the numbers and
of how they were measured. In short: on three seeded synthetic scenes and a 0.2 MP photo-like fixture, at three
parameter sets, at most 0.1 % of pixels may differ from the float version by more than 1 level, and none by
more than 2. An independent library-maths transcription of the spec (`defringe-quality.test.ts`) and algo 1
both measured within 1 level on every pixel. The contract is shown to bite: a hue centre moved by 2 degrees,
or an LMS coefficient moved by 0.01, breaches it, and a breach names the fixture, the parameters and the first
pixel.

## Parameters

| key            | label         | type    | range  | step | default | unit    |
| -------------- | ------------- | ------- | ------ | ---- | ------- | ------- |
| `purpleAmount` | Purple Amount | integer | 0..100 | 1    | 100     | percent |
| `greenAmount`  | Green Amount  | integer | 0..100 | 1    | 100     | percent |
| `fringeWidth`  | Fringe Width  | integer | 0..3   | 1    | 1       | px      |
| `reach`        | Reach         | integer | 1..8   | 1    | 4       | px      |

Identity when both amounts are 0. Halo `fringeHalo()` = `reach + max(3, fringeWidth + 1)` (7 by default, at
most 12). Straight-alpha RGBA8 in and out, the input never modified, every alpha byte kept, `clamp` the only
edge mode. Once algo 1 is registered, a change to any of its tables, constants or roundings is a new `algo`;
algo 1 stays registered and stored documents keep replaying it.

What `defringe-int.test.ts` pins, so that such a change is seen: the sha256 of every table; the sha256 of the
output bytes AND of the gate plane for each of the 12 quality runs (4 fixtures x 3 parameter sets) and of three
smaller seeded scenes; the two deviation cases byte for byte; and hand or BigInt values at the exact ties of
each rounding step (`roundDiv512`, the luminance, the mix, a single neighbour of weight 1, the Sobel
components). The digests are not a proof that every change is caught. In the mutation check (83 mutants: 52 of
the implementer's, 31 of the reviewer's) 73 fail these tests. The 10 that pass give the same bytes on every
input: a window that skips a term whose weight is already 0 (`w === 0`, `clean <= 1`, a gate of 0, `dot <= 0`
against `dot < 0`, the identity fast path), a clamp or index written another way (range index 1023 against
1024, `dy * dy` spelt with `abs`), a rounding the alpha gate saturates (alpha 127 to Q16, 1 unit), and
`x < e0` against `x <= e0` in the smoothstep. One of them, dropping the row bounds check of the propagation
window, is equivalent in JavaScript, and measured so on ANGLE Metal, but undefined in GLSL (see the GPU form below).

## Registered (DF-4, DF-5, PEWORK-1039)

`other.fringe-reduction` in `filter-registry.ts`, `Filter > Other > Reduce Color Fringing…` after High Pass in
`FILTER_MENU`, through the shared filter dialog (four integer sliders and fields, live preview on the GPU, OK one
history state named "Reduce Color Fringing", Cancel restores). Algo 1: `cpu` = `reduceColorFringingInt` (the byte
oracle, never run outside a test), `gpu` = `{ run: (runner, { data, width, height }, params) => runner.defringe(...) }`.
The strict stored-parameter reader takes exactly the oracle's integer ranges (the table above); a value off them, a
non-integer, a missing key or an unknown one is `bad-param`, any algo but 1 is `unknown-algo`. `isIdentity` is both
amounts 0 (nothing previews or records); `halo` is `fringeHalo`. `livePathOf` is `gpu-defringe`. The replay-cost
reference is 0 ms/MP + 2 ms/MP per halo pixel (`replay-cost.ts` states the derivation from the DF-3 timings; one
machine, not a qualified profile). The Filter Gallery lists it, as every synchronous menu filter, as unusable with a
pointer to the menu.

No GPU: the menu item is disabled with its reason once the GPU is `blocked`; the dialog refuses with `needs-gpu` at any
layer size when there is no runner (no WebGL2, lost, restoring, blocked) and recovers by itself after the backoff
(PEWORK-1036); a stored step replays only on the GPU and otherwise fails closed with the typed
`FilterGpuUnavailableError`, the history kept (ADR 0011 D1). The CPU oracle never runs in any of these.

**Accepted for algo 1 (not reachable): the gate reads hidden colour.** Algo 1's edge detection (luminance window and
Sobel) reads the straight RGB of pixels with alpha 0, so the colour hidden under a transparent pixel can open or close
the gate of a visible neighbour (on the invariants' noise fixture, 105 of 369 visible pixels change, by up to 34 levels,
when only hidden colours change). The chroma it propagates is weighted by alpha, so a hidden colour is never copied; the
registry's invariant suite records the exception (`READS_HIDDEN_COLOUR`) and checks that alpha never moves and that every
pixel that moves has a gate that changed within its reach. It is not reachable in the app: the filter processor
(`src/tools/filter.ts`) reads its input from a 2D canvas (`drawImage`, then `getImageData`), and canvas storage is
premultiplied, so RGB under alpha 0 reads back as (0, 0, 0). A future input path that does not go through a canvas must
bring algo 2.

## End to end (DF-6, PEWORK-1039)

`e2e/filter-defringe-dialog.spec.ts`, in `FILTER_QUALIFICATION_SPECS` (so `npm run qualify:filters:local` runs it).
The photograph is the quality contract's photo-like scene (`photoLikeScene(960, 640, 2026)`) built in the page and
opened as a PNG through File > Open; the expected bytes are `reduceColorFringingInt` run in the page on the
document's own pixels. It checks: the menu item and the dialog (the four fields, focus, Preview); the preview at the
defaults and at edited values equals the oracle and ran on `webgl2`; Preview off and on; Cancel and Escape restore
the original exactly and record nothing; OK (Enter) records one state titled "Reduce Color Fringing" whose bytes are
the oracle's; undo and redo are byte-exact; the values are remembered after OK and not after Cancel; reach 12, width
9 and amount 250 are held to 8, 3 and 100 and preview the oracle at those; both amounts 0 show the layer as it is and
OK records nothing; through a rectangular marquee the inside is the oracle's whole-layer result, the outside the
original, and every pixel of the 4 px band at the edge is `replaceByCoverage(original, oracle, k)` for some k; a
context lost while the dialog is open (no restore) shows the lost sentence with the canvas back to the original, read
in one synchronous turn together with the lifecycle's `lost`, records nothing, and the preview comes back by itself
after the backoff; with WebGL2 stubbed out the menu item is disabled with its reason (title, `aria-describedby`, the
reason line), opens nothing, never runs the processor and records nothing. The GL renderer is recorded as the
`gl-renderer` annotation. No digest check passes vacuously: each oracle result the spec compares
against changes over 1,000 pixels (7,277 at the defaults, 7,331 at the edited values, 5,948 at the held values on the
committed layer), and the oracle changes over 100 pixels outside the selection (4,745), where the document must stay
the original. The "records nothing" checks also read the History count once it has settled, two frames after the
dialog closed.

Every page-side body and the menu and dialog steps were replayed on the operator's Apple M3 Pro in the Browser pane
(18 Dec 2026), not as a Playwright run: all held (0 mismatching bytes against the oracle for the preview, OK, undo,
redo, the held values and the selection; the lost refusal read in 19 to 82 ms with the state `lost`, the recovery at
about 2.1 s). After the review's hardening the changed bodies were replayed once more, all held, with the counts above and
the settled History counts unchanged. Not exercised there: Playwright's file chooser (a drop event opened the same PNG), its forced click on the
disabled item (a DOM `click()` was used), Escape and Enter as real key presses (dispatched `keydown` events were used),
the marquee drag as Playwright's mouse (the pane's own mouse once, synthetic pointer events after), the stub installed
before the page loads (it was installed after load, with the runner reset), and frame timing (the pane tab ran in the
background, so the app's frames ran on a timer). A mutation check of 14 hand-made production mutants, each replayed in
the pane against a restarted dev server, killed 13; the survivor, the halo one smaller, gives the same bytes because
the processor filters the whole layer and applies the selection afterwards (the halo sizes the cost and memory plans,
which the registry's unit tests pin).

The cost in the app at 1, 4 and 12 MP is in ADR 0005, section "Reduce Color Fringing"; the processor and runner
bench rows are in `e2e/bench/filter-sharpen-processor.bench.ts` and `e2e/bench/filter-cost.bench.ts`.

**It also runs in GitHub CI.** The default `playwright.config.ts` collects it (it is not one of the opt-in specs of
`e2e/global-setup/opt-in-specs.ts`), so every CI e2e job (Linux and Windows, eight shards each; macOS is paused) runs it on that
runner's software GL (SwiftShader, or WARP), as it runs the sibling filter dialog specs (ADR 0011 F5; taking the GPU
specs out of default CI is the owner's open decision D-B1, not applied). A CI pass is wiring, not qualification:
qualification is the local `npm run qualify:filters:local` run on hardware. What could fail on software GL: the integer
render targets (RGBA32I, RG32I, R32I) are colour-renderable in core OpenGL ES 3.0, so they are expected to work; the
main risk is time on a slow shard, which the spec's 20 s canvas polls and its three-times-default test budget are
meant to absorb (the oracle takes about 0.26 s per 0.6 MP document run on the M3 Pro, so expect 3 to 4 times that on
CI, several runs per test).

**Needs the operator:** `npm run test:e2e -- e2e/filter-defringe-dialog.spec.ts` (the wrapper; a bare
`npx playwright test e2e/filter-defringe-dialog.spec.ts` is refused by `e2e/global-setup.ts` outside a held suite slot,
docs/TESTING.md) and `PH_QUALIFY_MACHINE_LABEL=<label> npm run qualify:filters:local`, which now runs this spec too,
on a machine where Chrome can start its GPU process; the agent shell cannot (docs/GPU-VERIFICATION.md).

## The GPU form (DF-3, PEWORK-1039)

`WebGL2FilterRunner.defringe(pixels, width, height, params)` in `src/filters/webgl2-filter-runner.ts` runs the shaders
of `src/filters/webgl2-defringe.ts`, whose header holds the pass table, the reasons for the split and the table
texture's layout. In short: six GLSL ES 3.00 passes in `highp int` (Oklab and luminance to RGBA32I; the 7x7 luminance
window in two halves through RG32I; the Sobel magnitudes and the axial gate; the dilation in two halves, the second
also evaluating the gate and storing it with the alpha byte; the propagation, inverse Oklab and encode to RGBA8UI),
then the runner's pack and read-back. No float type reaches a pixel. The seven tables are one 1024 x 16 R32I texture
built from the oracle's copy accessors. The window SKIPS neighbours outside the image with explicit tests before any
fetch; the other windows clamp.

- **Byte parity.** `src/filters/__tests__/webgl2-defringe.test.ts` translates the shader text itself to JavaScript
  (`glsl-int-emulator.ts`: line by line, int32-checked, with a `texelFetch` that throws outside its texture) and runs
  the real runner on a software WebGL2 context: every pass equals the oracle's stage, and the output equals
  `reduceColorFringingInt`, for every reach 1..8 and fringe width 0..3 on 1x1 to 20x16 images with gated pixels on
  all four corners and borders, the 12 quality runs, the deviation cases and two rounding-tie images. On the
  operator's Apple M3 Pro (Browser pane, 18 Dec 2026) the GPU bytes equal the oracle with 0 mismatching bytes over the
  12 quality runs, 576 random cases (1x1 to 257x129, alpha 0 / 255 / mixed, every reach and width, three amount
  pairs), four 1920x1080 runs and the three deviation cases; an integer probe of `/`, `udiv`, `isqrt`,
  `roundDiv512`, signed `>>`, `mulQ16`, `cbrtQ16`, `encodeQ16` and `smoothstepQ12` (390,812 cases, numerators up to
  2^31 - 1) matched JavaScript exactly.
- **Memory.** 44 bytes per pixel on the GPU (source 4, Oklab RGBA32I 16, two pooled RG32I planes 8 + 8, result 4,
  pack 4) plus 64 KiB of tables: 1.1 GB at 25 MP. `defringeRunItems` in `filter-memory-plan.ts` (path
  `gpu-defringe`) states it and the test records it on the software context. The runner refuses only a side over
  MAX_TEXTURE_SIZE (`texture-limit`, before any allocation), as for the Gaussian; a 32-bit integer target the context
  cannot render to (WebGL2 requires all of them, so a driver size limit or a non-conforming context) is `gl-error`
  "Framebuffer incomplete".
- **Time** (M3 Pro, worst-case image where most pixels are gated): 1 MP 13 ms at reach 4 and 22 ms at reach 8;
  4 MP 44 and 85 ms.
- **Refusals** are the runner's existing reasons (`no-webgl2`, `context-lost`, `out-of-memory`, `texture-limit`,
  `compile`, `gl-error`); an invalid parameter is the oracle's `RangeError`. Both amounts 0 still run on the GPU
  (and give the input back): `isIdentity` belongs to the registry.

Notes from DF-2 that the shader keeps:

- **Out-of-image fetches.** In JavaScript an out-of-range typed-array read is `undefined`, which `>>` turns into a
  weight of 0, so a mutant that drops the propagation's row bounds check is equivalent there; on the M3 Pro (ANGLE
  Metal) an out-of-range `texelFetch` reads 0, so it is equivalent there too, but GLSL leaves it undefined. The
  shader tests both coordinates, and the emulator throws on such a fetch.
- **Arithmetic.** Integer division appears only in `udiv`, on non-negative operands, and corrects a quotient that is
  one off (some drivers have emulated integer division through floats); `>>` on a negative `int` extends the sign.
  Loops: the integer square root is 16 fixed rounds, the cube-root scale at most 6, the encode search 8.
