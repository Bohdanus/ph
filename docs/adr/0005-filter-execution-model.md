# ADR 0005: Filter execution model

- Status: **Proposed.** The owner decides; the budgets below are the card's proposal and may change.
- Date: 2026-12-11
- Card: PEWORK-242 (FLT-04), a spike. No production code changed.
- Baseline measured: `main` at `8178ce40c`
- Harness: `e2e/bench/` (see [How to rerun](#how-to-rerun))

## Decision

Choose **option (a)**: synchronous WebGL2 integer passes for filter preview, apply and replay,
plus an in-memory raster checkpoint cache with a byte budget for undo and redo.

Option (b), a worker (the PH-07 render client) with asynchronous preview and commit (PEWORK-84),
is not rejected. It is deferred to the CPU fallback path, where it is the only way to keep the UI
responsive, and it waits on PEWORK-84 and PEWORK-89, which are both still Proposed.

Separately, and needed by either option:

1. **Undo must stop re-running every earlier filter.** Undo cost today is linear in the number of
   earlier raster steps (measured below). A checkpoint cache fixes this for both options.
2. **The WebGL2 runner should read back bytes, not `Uint32`.** It is 3 to 5 times slower and holds
   16 bytes per pixel during readback (PEWORK-244 owns the runner's byte identity).
3. **Raise the filter pixel cap to 25,000,000** for Invert, Curves and the Filter Gallery, apart
   from the selection-mask bound (see [Pixel cap](#pixel-cap)).

## Why

- **The budgets are met by the GPU, not by a thread.** The integer Gaussian on the CPU takes
  0.57 / 3.3 / 16.4 s at 4 MP for r = 2 / 10 / 64. A worker keeps the UI alive while that runs, but
  the preview is still seconds late. The WebGL2 prototype does the same integer passes in
  21 / 31 / 70 ms at 4 MP, upload and readback included, and 386 ms at 24 MP for r = 64. That meets
  the preview budget (≤ 100 ms at 4 MP) and the apply budget (≤ 1 s at 16 MP) synchronously, inside
  the existing synchronous processor contract that preview, commit, legacy replay and durable
  materialization all depend on. The third budget, undo ≤ 500 ms independent of the number of
  earlier filters, is not met by either option alone: it needs the checkpoint cache (below).
- **Its bytes match the CPU reference.** 0 mismatched bytes in every WebGL2 run (48 runs, 4 to
  24 MP, r = 2, 10, 64), including the transparent and partly transparent band in the source. So
  history stays reproducible on a device that replays on the CPU.
- **Option (b) needs unbuilt history work.** Asynchronous commit means asynchronous pointer
  ownership (PEWORK-84, Proposed, no owner) and versioned processor replay (PEWORK-89, Proposed).
  The render client also works in `Float32Array` tiles and copies its input, so a 16 MP layer
  costs 256 MB per copy before any work (computed from the format, not measured).
- **Undo needs checkpoints either way.** The measured cost is the number of earlier steps times
  one processor call. A faster kernel shrinks the slope; only a checkpoint removes it.

## Measurements

### Environment

| Item    | Value                                                                                                          |
| ------- | -------------------------------------------------------------------------------------------------------------- |
| Machine | Apple M3 Pro, 11 cores, 18 GiB, macOS 27.2.1                                                                   |
| Browser | Google Chrome 158.0.8127.108 (system Chrome, `channel: 'chrome'`), headless                                    |
| WebGL2  | **Hardware**: `ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)`; MAX_TEXTURE_SIZE 16384 |
| App     | Vite dev server (development build), device pixel ratio 1, 1600 × 1000 viewport                                |
| Sizes   | 4 MP = 2304 × 1728, 12 MP = 4000 × 3000, 16 MP = 4608 × 3456, 24 MP = 6000 × 4000                              |

Values are the median of 3 runs with the range in brackets, unless n is given. The machine was
shared with other agents; heavy commands ran inside the shared `ph-heavy` slot. Only one machine
was measured.

### Kernels (in Chrome, on the same source)

Times include everything the call does: the WebGL2 rows include texture upload and readback. The
source is a photo-like gradient with noise, opaque except one band in eight whose alpha sweeps
0 to 255.

| Kernel                                                                | 4 MP                   | 12 MP                  | 16 MP                  | 24 MP                  |
| --------------------------------------------------------------------- | ---------------------- | ---------------------- | ---------------------- | ---------------------- |
| Invert, CPU kernel `invertPixels`                                     | 16.8 [16.7–17.2]       | 41.8 [41.8–42.3]       | 53.5 [53.5–54.2]       | 84.6 [84.4–84.7]       |
| Invert, app processor (drawImage, getImageData, kernel, putImageData) | 25.5 [24.6–74.4]       | 77.5 [66.9–130]        | 91.6 [86.1–191]        | 129 [129–182]          |
| Invert, `webgl2-filter-runner.ts` (Uint32 readback)                   | 35.0 [34.0–44.1]       | 97.4 [93.0–118]        | 118 [114–153]          | 190 [188–236]          |
| Gaussian CPU r = 2                                                    | 569 [550–904]          | 1 502 [1 495–1 505]    | 1 954 [1 949–1 959]    | 3 054 [3 051–3 064]    |
| Gaussian CPU r = 10                                                   | 3 289 [2 237–3 289]    | 6 900 [6 877–6 996]    | 9 129 [9 103–9 764]    | 13 894 [13 645–13 941] |
| Gaussian CPU r = 64                                                   | 16 440 [16 415–16 457] | 46 031 [45 803–46 394] | 65 216 [65 140–66 696] | 94 184 [94 112–94 204] |
| Gaussian CPU r = 10, pass-1 buffers `Uint16`                          | 2 082 [2 043–3 303]    | 6 452 [6 122–9 472]    | 8 138 [8 105–8 160]    | 12 595 [12 588–12 620] |
| Gaussian WebGL2 r = 2 (UNORM readback)                                | 21.0 [17.9–70.2]       | 68.2 [67.5–117]        | 83.0 [81.6–126]        | 142 [113–161]          |
| Gaussian WebGL2 r = 10 (UNORM readback)                               | 31.3 [29.1–36.8]       | 67.2 [65.6–77.1]       | 116 [97.2–117]         | 138 [137–226]          |
| Gaussian WebGL2 r = 10 (Uint32 readback, as the runner does)          | 56.9 [54.5–66.6]       | 164 [146–172]          | 200 [192–201]          | 310 [291–326]          |
| Gaussian WebGL2 r = 64 (UNORM readback)                               | 69.5 [58.7–74.2]       | 180 [174–188]          | 194 [192–235]          | 386 [325–400]          |

All times in ms. The CPU Gaussian is `src/filters/gaussian.ts` itself; the card's Node figures
(1 MP) are of the same order.

WebGL2 Gaussian split, median ms (upload / compute to a 1-pixel fence / full readback):

| Radius             | 4 MP        | 12 MP         | 16 MP         | 24 MP          |
| ------------------ | ----------- | ------------- | ------------- | -------------- |
| r = 2              | 7 / 7 / 8   | 36 / 12 / 21  | 43 / 23 / 27  | 66 / 30 / 42   |
| r = 10             | 6 / 16 / 7  | 17 / 29 / 23  | 53 / 31 / 26  | 51 / 49 / 41   |
| r = 10, Uint32 out | 6 / 18 / 31 | 17 / 30 / 117 | 23 / 32 / 142 | 38 / 46 / 207  |
| r = 64             | 19 / 44 / 8 | 51 / 109 / 21 | 23 / 144 / 28 | 124 / 216 / 46 |

Compute alone, what a GPU-resident preview that never reads back would pay, is 7 to 216 ms.

**Byte identity.** The prototype (`e2e/bench/webgl2-gaussian-prototype.ts`) ports the reference's
integer passes: RGBA8UI in, an RGBA16UI intermediate holding the reference's 16-bit pass-1 values,
weights from `gaussianWeights()` in an R32I texture, integer division for un-premultiplying. Every
WebGL2 Gaussian output, with either readback, matched `gaussianBlurRgba8` with 0 differing bytes;
the `Uint16` CPU variant also matched with 0. The existing runner's Invert matched `invertPixels`
with 0. This is evidence for PEWORK-244, not its test: one GPU, one driver.

### The application, through the real UI

The photo is opened with File ▸ Open, so it is the Background, which Invert and the Filter Gallery
edit in place (PEWORK-239). The `invert` and `filter` processors are counted and timed by wrapping
their registry entries at run time in the benchmark's page; each call is attributed to its caller
by stack frame. "Input to paint" runs from the pointerdown or keydown to the second animation
frame after the result is on screen. "Undo timer" is the app's own `getUndoRedoTimings()`
(development builds), recorded in `resetHistoryTo`'s `finally`, after the durable presentation
settles. Two complete runs of this flow agreed within their ranges; the table is the second.

| Step                                                    | 4 MP          | 12 MP         | 16 MP         |
| ------------------------------------------------------- | ------------- | ------------- | ------------- |
| Gallery preview, input to paint (Invert, WebGL2), n = 3 | 53 [47–54]    | 129 [109–136] | 157 [138–159] |
| of which the processor                                  | 44 [38–45]    | 117 [99–123]  | 144 [128–148] |
| Gallery preview, first (shader compile included), n = 1 | 61            | 180           | 180           |
| Gallery Apply, input to paint, n = 1                    | 83            | 152           | 184           |
| of which the processor, run again on Apply              | 38            | 109           | 137           |
| Ctrl+I Invert, input to paint, n = 9                    | 54 [45–63]    | 90 [78–137]   | 107 [99–169]  |
| of which the processor (one call per apply)             | 20 [18–22]    | 51 [50–96]    | 70 [67–127]   |
| **Undo after 1 filter step**, undo timer                | 8 [8–10]      | 8 [8–8]       | 8 [8–9]       |
| **Undo after 5 filter steps**, undo timer               | 104 [102–119] | 284 [274–352] | 383 [356–406] |
| **Undo after 10 filter steps**, undo timer              | 198 [193–199] | 579 [562–592] | 769 [757–788] |
| Undo after 10 filter steps, input to paint              | 207 [199–208] | 585 [572–599] | 780 [767–795] |
| of which processor calls                                | 186 [182–187] | 568 [552–581] | 759 [747–776] |
| Redo to 10 filter steps, undo timer                     | 209 [205–225] | 606 [592–623] | 836 [800–837] |

The two Gallery Apply rows were measured before PEWORK-265, when Apply ran the processor again.

Processor calls per undo, every run:

| Filter steps on the timeline | Calls per undo | Calls per redo | Caller                          |
| ---------------------------- | -------------- | -------------- | ------------------------------- |
| 1                            | 0, 0, 0        | 1, 1, 1        | legacy replay (`useHistory.ts`) |
| 5                            | 4, 4, 4        | 5, 5, 5        | legacy replay                   |
| 10                           | 9, 9, 9        | 10, 10, 10     | legacy replay                   |

What this shows:

- **Undo is linear in the earlier steps.** `replayHistory` replays from index 0 and re-runs every
  raster processor before the target, so undoing step N costs N − 1 processor calls: about 21 ms
  each at 4 MP, 63 ms at 12 MP and 84 ms at 16 MP for Invert, which is 96 to 99 % of the undo.
  Undo after 10 steps at 16 MP is 769 ms against a 500 ms budget. A Gaussian step replays at its own cost, so with the WebGL2
  prototype one r = 64 step at 16 MP adds about 194 ms to every later undo, and with the CPU
  reference 65 s.
- **"Paid twice" was not observed.** The durable materialization path made 0 processor calls in
  all 108 measured undos and redos (two runs), and the app's undo timer, which includes the durable
  publication, is within 10 ms of the replay's processor time. The harness cannot tell whether the
  durable path hit its cache or the navigation took the legacy fallback; on a cold durable cache
  `materialization.ts` does call processors, so the risk stands but was not reproduced.
- **Apply computed again, when this was measured.** The gallery's Apply ran the processor once more
  (38 to 137 ms here) instead of committing the preview it already shows. PEWORK-265 removed that:
  see "Filter Gallery Apply commits the preview it shows" below. Ctrl+I has no separate preview and
  runs once.
- **Undo memory grows with the replay.** Peak RSS of the browser rose by 198 / 639 / 733 MiB
  (4 / 12 / 16 MP, median) during one undo after 10 steps, because each replayed step allocates
  its own canvases before collection.

### The Gaussian Blur dialog (PEWORK-245)

`Filter ▸ Blur ▸ Gaussian Blur…` through the real UI, on the machine and browser above, with a
generated photo opened as the Background. The preview and the commit both run the registry's GPU
form (`runner.gaussianBlur`; the backend the app reports is `webgl2`). "Input to paint" runs from
the last keydown (typing a radius, or Enter for OK) to the second animation frame after the
processor call it caused. Median of 5 with the range in brackets, in ms; the processor's own time
is the `filter` processor call alone. Measured on 2026-12-11 with nothing else holding the heavy
slot.

| Radius | Preview at 4 MP, input to paint | of which the processor | Apply (OK) at 16 MP, Enter to paint | of which the processor |
| ------ | ------------------------------- | ---------------------- | ----------------------------------- | ---------------------- |
| 1      | 53 [36–56]                      | 30 [25–38]             | 149 [130–205]                       | 105 [95–155]           |
| 4      | 53 [38–59]                      | 33 [25–35]             | 142 [136–211]                       | 106 [103–179]          |
| 16     | 52 [50–55]                      | 36 [29–46]             | 155 [149–267]                       | 122 [115–188]          |
| 64     | 84 [69–87]                      | 66 [60–69]             | 244 [241–252]                       | 212 [210–221]          |

- **Both budgets are met at every radius**, including the slowest sample: preview at most 87 ms
  against 100 ms at 4 MP, apply at most 267 ms against 1 s at 16 MP.
- **The first preview, on opening the dialog, is slower**: 114 ms from the click on the menu item,
  and 415 ms in an earlier run in a fresh browser, because it compiles the Gaussian programs.
  Later previews reuse them.
- An earlier run that overlapped a commit gate (`tsc` and a production build) gave 4 MP previews
  of 56 to 86 ms median with one sample at 107 ms (r = 64), and 16 MP applies of 159 to 243 ms.
- OK runs the processor once more, as the gallery's Apply did when this was measured (it no longer
  does, PEWORK-265), instead of committing the preview it shows. A preview at 16 MP takes 106 to
  224 ms here; 16 MP has no preview budget.

#### Without WebGL2 (PEMSG-880)

> **Superseded by PEWORK-1027** (`docs/briefs/flt-gpu-only.md`): filters with a GPU form no longer
> run on the CPU anywhere. The dialog refuses `needs-gpu` at every size (the 65,536-pixel CPU tier is
> removed), and replay without a GPU fails the navigation closed instead of falling back. The text
> below is the PEMSG-880 record.

The dialog never runs the full-size CPU reference on the main thread. When WebGL2 is missing or the
context is lost, `useFilterDialog` refuses a raster over `FILTER_DIALOG_CPU_MAX_PIXELS` (65,536
pixels; measured CPU Gaussian at radius 64: 0.23 s at 65,536 px, 0.9 s at 262,144 px, 4.0 s at
1,048,576 px) with a visible reason (`needs-gpu`), before anything runs, for the preview and for OK
alike; a raster within it still previews on the CPU. Replay of stored history is not affected: it
keeps the CPU fallback, slowly, because an entry must always replay. A context lost in the middle of
one run still finishes that run on the CPU; the next preview sees the runner gone and refuses. Chosen
over a progress-and-Cancel worker because it needs no new threading code; a worker path would lift the
limit and is a separate card. Covered by `e2e/filter-gaussian-dialog.spec.ts` (WebGL2 off, the 960x640
photograph) and the hook tests.

### Unsharp Mask and High Pass (PEWORK-246)

`Filter ▸ Sharpen ▸ Unsharp Mask…` and `Filter ▸ Other ▸ High Pass…` are Gaussian Blur plus one
integer pass over the bytes in JavaScript (`src/filters/unsharp-mask.ts`). Their registry GPU form
blurs on the GPU (`runner.gaussianBlur`, byte-identical to the CPU blur) and runs that same
combine, so CPU and GPU cannot differ, and the card's golden vectors are exact through both
(`e2e/filter-sharpen-dialog.spec.ts`, the processor in Chrome).

The `filter` processor alone (`drawImage`, `getImageData`, blur, combine, `putImageData`) on a
generated opaque image, system Chrome 158 on the GPU path, median of 5 after a warm-up, in ms,
measured on 2026-12-12 with another gate holding the heavy slot (so the figures are an upper
bound), by `e2e/bench/filter-sharpen-processor.bench.ts`:

| Call                        | 4 MP | 16 MP |
| --------------------------- | ---- | ----- |
| Gaussian Blur, r = 2.5      | 34   | 115   |
| Gaussian Blur, r = 64       | 60   | 245   |
| Unsharp Mask 100 %, r = 2.5 | 48   | 194   |
| Unsharp Mask 300 %, r = 2.5 | 49   | 206   |
| Unsharp Mask 100 %, r = 64  | 79   | 285   |
| High Pass, r = 2.5          | 50   | 153   |
| High Pass, r = 64           | 72   | 283   |

- **Both budgets are met** with room: preview at most 89 ms against 100 ms at 4 MP (the worst
  sample, Unsharp Mask at r = 64), apply at most 322 ms against 1 s at 16 MP.
- **The combine alone**, on 16 MP of bytes in Node (V8) with a synthetic blur: Unsharp Mask 181 ms
  and High Pass 102 ms (median of 9). It first ran the formula per channel and took 555 ms
  (750 ms with a threshold that applies to some channels); looking each channel's difference up
  in a 511-entry table of the formula's results is 3 times faster and gives the same bytes
  (tested over every source and blur byte). In Chrome it adds about 40 to 90 ms to the blur at
  16 MP, as the table above shows.
- Unsharp Mask's radius stops at 64 where Adobe's goes to 250: the limit is Gaussian Blur's, and
  `gaussian.ts`'s weights are pinned over 0.1 to 64 only.
- The no-WebGL2 refusal of a raster over 65,536 pixels (above) applies to both, since they go
  through the same dialog session.

### Reduce Color Fringing (PEWORK-1039, DF-6)

`Filter ▸ Other ▸ Reduce Color Fringing…` has a GPU form only (`runner.defringe`, six integer passes, equal byte for
byte to the integer oracle `src/filters/defringe-int.ts`; see `docs/implementation/ph-defringe-filter.md`). Its
replay-cost reference in `src/filters/replay-cost.ts` is 0 ms/MP plus 2 ms/MP per halo pixel (halo 7 at the defaults,
12 at most), a fit to the DF-3 runner timings on a worst-case image where most pixels are gated: 1 MP 13 to 17 ms at
reach 4 and 22 ms at reach 8, 4 MP 44 to 53 and 85 to 99 ms. With the processor terms (4.3 ms + 4.5 ms/MP) the model
gives one replayed step at the defaults 23, 78 and 226 ms at 1, 4 and 12 MP (18.5 ms/MP).

Measured on 18 December 2026 on the same Apple M3 Pro, in the Claude Browser pane (Chrome, ANGLE Metal), against the
Vite dev server, at the pane's device pixel ratio of 2 (an N MP document is four canvases of 4N MP), on a photograph
tiled from the quality contract's photo-like scene (2 to 5 % of pixels gated), parameters at the defaults (100, 100,
width 1, reach 4). Two cycles each (open the dialog, OK, undo, redo), n = 2, so these are a record of one machine
and not a budget. The pane tab was in the background, where Chrome reports no `longtask` entries and runs no
animation frames, so main-thread blocks were taken with a `MessageChannel` gap probe (a gap over 50 ms between two
pings; checked against a 200 ms busy loop, which it read as 200 ms) and the app's frame callbacks ran on a 16 ms
timer. "Processor" is the `filter` processor call alone (the wrapper of `e2e/bench/filter-cost-page.ts`).

| Step, ms (first and second cycle)               | 1 MP (1152 x 864)       | 4 MP (2304 x 1728)             | 12 MP (4000 x 3000)        |
| ----------------------------------------------- | ----------------------- | ------------------------------ | -------------------------- |
| Runner alone, photo, reach 4 / 8 (n = 3)        | 9 / 11                  | 25 / 26                        | 80 / 85                    |
| Preview: processor                              | 36, 22                  | 113, 59                        | 355, 228                   |
| Preview: main-thread block                      | under 50, 92            | 115, 60                        | 360, 235                   |
| OK: processor (run again)                       | 41, 21                  | 91, 55                         | 343, 313                   |
| OK: main-thread blocks until the dialog is gone | 161 + 79, 116 + 81      | 210 + 67 + 149, 183 + 70 + 116 | 478 + 272, 467 + 169       |
| Redo (replay): processor                        | 35, 26 + 17 (two calls) | 59, 55 + 45 (two calls)        | 217, 116 + 100 (two calls) |
| Redo: main-thread block                         | 115, 135                | 98, 189                        | 272, 291                   |
| JS heap at OK, before to peak, MiB              | 58 to 101               | 64 to 253                      | 142 to 725                 |

- **Per megapixel, in the app**: the preview is 15 to 30 ms/MP at 4 and 12 MP (60 / 3.98 to 360 / 12; one block, the
  processor nearly all of it). The commit blocks for 53 to 63 ms/MP at 12 MP, 93 to 107 ms/MP at 4 MP and 197 to
  240 ms at 1 MP: roughly 200 ms fixed (not broken down here) plus about 40 ms/MP, a line within 10 % of the three
  sizes' means (218, 398 and 693 ms). One replayed step (the first cycle's redo) blocks for about 23 ms/MP at 12 MP
  (272 ms); the second cycle's redo replays two steps.
- **Against the model's 18.5 ms/MP (23, 78 and 226 ms)**: the processor call is 0.7 to 1.8 times the model: the first
  cycle's preview and OK calls 1.2 to 1.8 times (1.6 and 1.8 at 1 MP, 1.4 and 1.2 at 4 MP, 1.6 and 1.5 at 12 MP; the
  first preview includes the shader compile), the second cycle's 0.7 to 1.4 times, and the first cycle's replayed step
  0.8 to 1.5 times. Only the runner alone is under it: 6 to 11 ms/MP on this photograph whatever the reach, against 11
  to 25 ms/MP on DF-3's worst case, so the model's halo term is the worst case's. One replayed step blocks for 1.2
  times the model at 12 MP (272 against 226 ms), 1.3 times at 4 MP and 5 times at 1 MP (the fixed part), and the
  commit is about 3 times the model at 12 MP (693 against 226 ms) and 5 times at 4 MP. The Gaussian's in-app commit at
  24 MP was about 27 ms/MP against the model's 7.3 (about 4 times, `docs/GPU-VERIFICATION.md`); the multiple is of the
  same order. As there: calibrate time admission on the in-app commit, not the processor.
- **One block of 0.2 to 1.6 s, 1.1 to 1.5 s after each OK** (175 and 227 ms at 1 MP, 305 and 557 at 4 MP, 1,093 and
  1,573 at 12 MP; not in the table) is most likely the autosave, not the filter: its timing and its growth with the
  document match the autosave block described in the Median section below, but no profile attributed it.
- Both budgets of this ADR are met for the preview at 4 MP (60 to 115 ms against 100 ms: the first preview, with
  the shader compile, is just over) and for the commit at 12 MP (under 1 s); the 16 MP apply was not measured in the
  app (the processor bench row below covers the processor at 16 MP).

The `filter` processor alone, `e2e/bench/filter-sharpen-processor.bench.ts` on its generated opaque image (not a
fringe photograph; few pixels gated), median of 3 after a warm-up, the bench's page body replayed in the same pane:

| Call                                         | 4 MP | 16 MP |
| -------------------------------------------- | ---- | ----- |
| Gaussian Blur, r = 2.5 (for comparison)      | 26   | 116   |
| Reduce Color Fringing, 100/100, w 1, reach 4 | 39   | 125   |
| Reduce Color Fringing, 100/100, w 3, reach 8 | 38   | 145   |

`e2e/bench/filter-cost.bench.ts` also times the runner (`defringe WebGL2 runner`) against the integer oracle, whose
bytes it compares: on 1152 x 864 of the bench's source, replayed in the pane, the runner took 8 to 9 ms (reach 4) and
9 ms (width 3, reach 8) after a first call of 14 to 22 ms, 0 mismatching bytes, and the oracle 462 and 549 ms.
Not measured: the Playwright benches themselves (the agent shell cannot start Chrome's GPU process), a quiet
machine (other agents were running), a foreground tab with real frames, 16 MP and 24 MP in the app, reach 1 to 3,
and the production build.

### Median, Surface Blur and Dust and Scratches (PEWORK-248)

`Filter ▸ Noise ▸ Median…`, `Filter ▸ Noise ▸ Dust & Scratches…` and `Filter ▸ Blur ▸ Surface Blur…`
run the CPU reference in `src/util/studio-filters.ts` (kept as the oracle, not rewritten) under this
ADR's option (a): on the main thread, in slices, with progress and Cancel. They have no GPU form and
no live preview, because one preview call would be the whole reference on the whole layer.

How it works:

- **Units.** `src/filters/studio-bands.ts` cuts the raster into row bands (narrower rectangles where a
  row is dear) sized by a cost model to about 3 ms each. A unit is the util's own public call on a crop
  grown by the filter's apron (`studioFilterApron`, the radius), clamp-replicated at the raster's edge,
  with a mask that is 255 over the unit and 0 over the apron; only the unit's interior is copied back.
  `studio-bands.test.ts` proves the joined units byte-identical to the whole-raster call and to the util's
  own tiled mode, over odd sizes, one-pixel units, windows larger than the raster and every alpha mode.
- **Slices.** `src/filters/sliced-runner.ts` runs units until 10 ms have passed (so a slice is at most
  10 ms plus one unit), reports progress, and yields to the event loop (a `MessageChannel` macrotask)
  between slices. Clock and scheduler are injectable; Cancel is an `AbortSignal` read between units.
  The result is only handed over when every unit has run.
- **Commit.** The dialog reads the layer's raster, runs the slices, and only then offers the bytes to the
  `filter` processor (`precomputed-filter-result.ts`), which takes them after comparing the algorithm,
  the parameters, the size and every input byte with the raster it is about to filter, and otherwise
  computes as before. The commit is the existing `updateLayerByTool`: one `TOOL_ACTION` history state.
  Cancel, the dialog closing and a store change mid-run leave no state and no preview.
- **Replay.** The stored step is the typed, versioned parameters only. Undo, redo and reopening run the
  algorithm's `cpu` function (the same util call) synchronously: **that freezes the page for the length of
  the reference** (see the figures below) until the checkpoint cache card lands (see Consequences).
  This is a known cost of this card, not one it removes.
- **Caps** are this app's, the util's own: Median radius 1 to 100, Surface Blur radius 1 to 64 and
  threshold 1 to 255, Dust & Scratches radius 1 to 16 and threshold 0 to 255. The dialog states them as
  "this app's limit". Adobe's filter effects reference lists Median and Dust & Scratches under Noise and
  Surface Blur under Blur; this implementation could not re-read it (the fetch tool is refused with HTTP 403) and relies on the card's reading. Neither the page's radius ranges nor Photoshop's kernels are
  claimed: the kernels are the util's.

The reference's cost on one thread, Node 24.15 on the machine above, a noisy generated photograph,
one run each, with other agents holding the machine (load average 7 to 16, so a quiet machine may be
faster):

| Call                        | 1 MP (1152 x 864) | 4 MP (2304 x 1728) |
| --------------------------- | ----------------- | ------------------ |
| Median r = 2                | 0.57 s            |                    |
| Median r = 10               | 0.63 s            | 0.78 s             |
| Median r = 100              | 2.2 s             | 3.7 s              |
| Dust & Scratches r = 1      | 0.52 s            |                    |
| Dust & Scratches r = 16     | 0.73 s            | 0.91 s             |
| Surface Blur r = 5, thr 30  | 1.15 s            |                    |
| Surface Blur r = 16, thr 30 | 10.7 s            | 13.8 s             |

Those are seconds **per megapixel**. The card's figures (about 1 s for Median r = 10 and about 16 s for
Surface Blur r = 16 per megapixel) are the same order; this machine, loaded as it was, measured
somewhat under them. The cost model that sizes units and the dialog's estimate (600 + 22 r ns per pixel
for Median and Dust & Scratches; 200 ns plus 16 ns per window tap for Surface Blur) gives 0.82, 2.8, 0.95
and 13.0 s per megapixel for the four anchors above, within about 25 % either way; Surface Blur at
radius 64 (about 200 s per megapixel) is the model's, not measured.

The banded run against the whole call on 1 MP in Node, same raster, bytes compared (identical in every
case), with the longest single unit:

| Call                        | Whole    | Banded   | Units | Longest unit |
| --------------------------- | -------- | -------- | ----- | ------------ |
| Median r = 10               | 672 ms   | 658 ms   | 288   | 4.6 ms       |
| Dust & Scratches r = 16     | 739 ms   | 825 ms   | 432   | 5.4 ms       |
| Surface Blur r = 5, thr 30  | 1112 ms  | 1082 ms  | 864   | 2.7 ms       |
| Surface Blur r = 16, thr 30 | 10129 ms | 10398 ms | 4320  | 7.1 ms       |

The banding costs between about -3 % and +12 % in that run (noise on a loaded machine is of that size).
Both node tables were taken with throwaway scripts that are not in the repository; the in-app figures
below are the spec's.

In the app (`e2e/filter-studio-dialog.spec.ts`, system Chrome 158, dev server, headless, 1x), a
4000 x 3000 photograph built in the page, a `longtask` observer and a `requestAnimationFrame` gap probe
from the OK press to the dialog going away. Two runs in the final configuration; three in the one
before it (where the commit block was part of the last slice's task) give the same ranges for the commit:

| Run                        | End to end   | While the slices run                                   | The commit after them    |
| -------------------------- | ------------ | ------------------------------------------------------ | ------------------------ |
| Median r = 10              | 7.8 to 7.9 s | no task over 50 ms; frames at most 100 and 17 ms apart | one task of 89 to 117 ms |
| Surface Blur r = 3, thr 25 | 4.9 s        | no task over 50 ms; frames at most 17 ms apart         | one task of 58 to 147 ms |

**The slices meet the card's 200 ms**; the page keeps drawing about 60 frames a second while they run
(468 frames in 7.8 s), and the progress bar and Cancel respond. **The commit is one block of about 60 to
150 ms** that is not sliced: it stages, compares and records a 12 MP raster through the ordinary commit
path, as every filter's commit does. Before the dialog yielded between the last slice and the commit,
that block was added to the last slice's and reached 238 ms once; it is now a task of its own, and the
spec holds it to 400 ms and the slices to 200 ms. One more block of 261 to 272 ms was seen and is not
the filter's: the app's autosave loads its PSD writer (`contexts/psd-utils.ts`, a dynamic import, in the
dev server) a few seconds after the first commit, so the spec starts its second run when the autosave
has finished.

**Surface Blur was not made faster.** The card allowed an exact and simple improvement only. At 10.7
to 13.8 s per megapixel the reference is two orders of magnitude from "1 s at 16 MP" (about 0.06 s per
megapixel); a separable or box approximation would not be byte-exact, and an exact speed-up of the
bilateral kernel would duplicate the reference's arithmetic in a second place for at most about a factor
of two (an estimate, not built). The reference stays as written, the time is stated in the dialog
(an estimate, and a warning when it exceeds a minute), and 12 MP at radius 16 is about two to three
minutes: the
card's budget is NOT MET for Surface Blur, and is not claimed.

Not measured: another machine, another browser engine (the one `Math.sqrt` in Surface Blur's weight
table is pinned by a test but not verified outside V8), the undo and redo of a 12 MP run (the replay
runs the reference; expect about its time in the table), a quiet machine, the production build, and a
Surface Blur at the radii above 5 in the app at 12 MP.

### Filter Gallery Apply commits the preview it shows (PEWORK-265)

Apply used to run the `filter` processor a second time on the layer the preview had already filtered
(38, 109 and 137 ms for Invert at 4, 12 and 16 MP in the first table above, and a whole Gaussian on the
CPU fallback). It now publishes the preview's own raster, with the same args in history.

How it works:

- **One record, one token.** The draft keeps the exact `LayerPreviewRecord` that `tempUpdateLayer`
  wrote into the layer's preview slot. Apply hands that record to `updateLayerByTool` with an ownership
  token (`expectedPreview`: the record, the layer id, the document id and revision, the history branch
  and cursor). The writer then skips `tempUpdateLayer`, and `commitDirtyTool` takes the raster from the
  slot as it takes any staged preview: one `TOOL_ACTION` state, the same args, no new writer and no new
  store field.
- **When a record is reusable.** `reusableDraftPreview` (`src/hooks/filter-gallery-draft.ts`) returns
  it only if the draft installed it and it is still the object in the slot (`ownsPreviewSlot`: same
  document id and revision, same layer inputs), the draft's layer is still active, the history branch
  and cursor are the ones the draft previewed in, the args Apply would store (stack, selection snapshot,
  and the edge rule, which sits inside the stack) are deeply equal to the args the record was made
  from, and the raster is not empty. The writer checks every token field again against the live store
  and compares the record's base layer with the current layer, because the caller's check ran earlier.
- **A stale Apply is refused, never recomputed.** Apply from a closed or replaced draft, another
  document or layer, or a slot that now holds a newer or foreign preview is `nothing-to-apply` before
  the writer is reached (PEWORK-240's fence is unchanged). A token that goes stale after the caller's
  check makes the writer return false without cancelling the slot, so the newer preview survives and
  no pixel or history state changes.
- **Fallback.** A valid, current Apply whose preview cannot be reused (a selection appeared after
  the preview, the history cursor moved, the args differ) releases its own preview and the writer
  computes once, as before. A refused reused Apply keeps its draft and record, so Apply can be retried.
- **Not the PEWORK-248 hand-over.** `precomputed-filter-result.ts` offers bytes computed outside the
  processor to the processor, which still runs and compares every input byte with the raster first.
  Using it here would keep one processor call and add a full-raster comparison; the ownership token
  needs neither.

Measured with `e2e/filter-gallery-apply-reuse.spec.ts` (`PH_APPLY_REUSE_SIZES=4,12,16`), through the real
UI on the machine and browser above: a photo opened with File > Open (so it is the Background), one
Invert added to the gallery, Apply clicked. "Input to paint" runs from the pointerdown to the second
animation frame after the draft's entry has left the panel. "Before" is the same build with
`reusableDraftPreview` forced to return `null` (the spec fails at its zero-call assertion and prints the
time), three runs of one Apply per size; "after" is four Applies in one run (the last three after an undo). The
machine was busy with another agent's push gate in both, so the spread is wide.

| Step                                       | 4 MP (2400 x 1700) | 12 MP (4000 x 3000) | 16 MP (4000 x 4000) |
| ------------------------------------------ | ------------------ | ------------------- | ------------------- |
| Apply, processor run again, ms             | 77 [76-78]         | 161 [128-176]       | 221 [179-336]       |
| Apply, preview committed, ms               | 45 [44-46]         | 45 [39-60]          | 45 [43-62]          |
| Processor calls at Apply, before and after | 1 and 0            | 1 and 0             | 1 and 0             |

The 45 ms that remain include the two animation frames the timer waits for; they did not grow with the photo in these runs. The spec also
exports the document as a PNG at its own size after Apply, after undo and after redo, and compares each
with the photo and its inversion computed in the spec from the bytes it generated: Apply equals the
inversion, undo equals the photo, redo (one processor call: the replay) equals the inversion again, and
History gains one state. A second test makes an Apply whose preview is no longer what it would store (a
selection appears after the preview): the processor runs once at Apply and History still gains one state.
`useFilterGallery.apply-reuse.test.tsx` and `filter-gallery-draft.reuse.test.ts` run the real writer and
the real processor with a call counter: 0 calls and bytes equal to the computed result, delayed old
Applies from every stale scope against a current control, the writer's token refusals, one recompute on a
cache miss, and byte-identical undo, redo and replay with and without reuse over several arg sets and a
selection.

Not measured: the CPU fallback (the gallery writes only Invert today, so a Gaussian commit through it was
not exercised, and the 65 s figure is the kernel measurement above); a quiet machine; another browser or
GPU; photos above 16 MP.

### Peak memory

`ps` RSS of the whole browser process tree was sampled every 25 ms during each step. Two limits
apply, so analytic figures are given alongside:

- On Apple silicon, Metal allocations in the GPU process do not show as RSS: the GPU process
  delta was 0 for every WebGL2 Gaussian run.
- For the CPU kernels, freed memory is reused by the allocator between runs, so the delta under-
  reads (for example +65 MiB for a 24 MP Gaussian that allocates 458 MiB).

Where the measurement can be checked it agrees with the arithmetic: the runner's `Uint32`
readback raised renderer RSS by 59 / 183 / 243 / 366 MiB at 4 / 12 / 16 / 24 MP, which is
16 bytes per pixel.

| Allocation at 24 MP (24.0 M pixels)                                                  | MiB, analytic                                                    | Measured                 |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------ |
| One RGBA8 raster                                                                     | 92                                                               |                          |
| Open the 24 MP photo (whole browser, peak RSS rise)                                  |                                                                  | +412 and +586 (two runs) |
| Invert app processor: canvas, ImageData and its staging                              | ~275                                                             | +183 renderer            |
| Runner Invert: `Uint32` readback (16 B/px) and `Uint8ClampedArray.from`              | 366 + 92                                                         | +366 renderer, +91 GPU   |
| CPU Gaussian working set: pass-1 `Uint32` (366) and output (92)                      | 458                                                              | under-read (see above)   |
| Same with `Uint16` pass-1 buffers                                                    | 275 (−183)                                                       | under-read               |
| WebGL2 Gaussian GPU textures: source, RGBA16UI pass 1, result, pack target (20 B/px) | 458 (corrected by PEWORK-1027; was 366, without the pack target) | not visible in RSS       |
| WebGL2 Gaussian readback (UNORM)                                                     | 92                                                               |                          |

The `Uint16` pass-1 buffers save 183 MiB at 24 MP (8 bytes per pixel) and were 6 to 37 % faster
for r = 10, with identical bytes. Worth taking in `gaussian.ts` when its owner next touches it.

Since PEWORK-2126 the CPU Gaussian keeps only the pass-1 rows the vertical pass still reads, so it holds no full-height
pass-1 buffer. The two CPU Gaussian rows above, and the timings measured with them, describe the earlier code.

Whole-flow peak RSS of the browser, Ctrl+I steps and undo included: 1.2 to 1.3 GiB at 4 MP,
2.3 to 2.6 GiB at 12 MP, 2.8 to 2.9 GiB at 16 MP (two runs).

### Semi-transparent round trips

Every (value, alpha) pair once, 65 536 pixels, 65 280 of them partly transparent:

| Path                                                                                  | Partly transparent pixels whose RGB changed | Max RGB change | Alpha changed | Second trip changes more |
| ------------------------------------------------------------------------------------- | ------------------------------------------- | -------------- | ------------- | ------------------------ |
| OffscreenCanvas 2D `putImageData` → `getImageData`                                    | 43 528                                      | 127            | 0             | no                       |
| Same, `willReadFrequently: true`                                                      | 43 575                                      | 127            | 0             | no                       |
| Layer canvas → `createImageBitmap` → `drawImage` → `getImageData` (the app's staging) | 43 528                                      | 127            | 0             | no                       |
| Invert processor applied twice (should be the identity)                               | 43 528                                      | 127            | 0             | no                       |

Opaque pixels never change. Fully transparent pixels lose their RGB (256 of 256).

So the round trip is **not lossless** for partly transparent pixels: Chrome stores canvases
premultiplied, and the loss reaches 127 levels at alpha 1. It is **stable**: a second trip of the
result changes nothing, so replay reproduces the committed pixels and a checkpoint stored as a
canvas or bitmap adds no further drift. But Invert twice is not the identity on such pixels, and
the WebGL2 and CPU paths are byte-identical only on the `ImageData` they receive, after the loss.
Keeping straight-alpha pixels lossless would need layer storage that is not a 2D canvas; that is
outside both options here.

## The two options

|                          | (a) Synchronous WebGL2 + checkpoints                                                                                                                                                   | (b) Worker, async preview/commit + checkpoints                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Preview, 4 MP            | Gaussian 21–70 ms measured, Invert 56 ms input to paint: within 100 ms                                                                                                                 | Same GPU work plus a transfer each way; the CPU in a worker is 0.6–16 s, so a downscaled preview would be needed |
| Apply, 16 MP             | Gaussian r = 64: 194 ms measured                                                                                                                                                       | Same kernel cost; UI stays responsive, progress and Cancel possible                                              |
| Undo                     | Checkpoints make it independent of earlier steps                                                                                                                                       | Same                                                                                                             |
| CPU fallback (no WebGL2) | Runs on the main thread: Gaussian 2.0 / 9.1 / 65 s at 16 MP (r = 2 / 10 / 64), UI frozen. Mitigate by a downscaled preview and refusing large radii, or hand the fallback to (b) later | Same CPU cost, off the main thread, with progress and Cancel                                                     |
| Memory, 24 MP            | GPU 366 MiB per Gaussian (textures) plus 92 MiB readback                                                                                                                               | Plus at least one `Float32Array` copy: 366 MiB at 24 MP, before work                                             |
| Blocked by               | Nothing for the kernels; the checkpoint cache needs the history owner's handoff (PH-01)                                                                                                | PEWORK-84 (Proposed, no owner), PEWORK-89 (Proposed), PEWORK-86 in Review                                        |

### Files and lane owners each option touches

Board state read from Supabase `work_items` on 2026-12-11.

| Area                            | Files                                                                                             | Lane / owner                                               | (a)                        | (b)                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------- | ------------------------ |
| WebGL2 passes, readback         | `src/filters/webgl2-filter-runner.ts`, new Gaussian pass                                          | filters / core menu; PEWORK-244 (Proposed, no owner)       | yes                        | yes                      |
| Filter registry and stack       | `src/filters/filter-stack.ts`, `src/tools/filter.ts`                                              | filters / core menu (being edited in another worktree now) | yes                        | yes                      |
| Gaussian CPU reference          | `src/filters/gaussian.ts`                                                                         | filters / core menu; PEWORK-243 (Review)                   | optional `Uint16`          | optional                 |
| Preview and commit              | `src/contexts/useLayer.ts` (`tempUpdateLayer`, `commitDirtyTool`)                                 | shared history files, PH-01 handoff rule (PEWORK-92, Done) | reuse the preview on Apply | async preview and commit |
| Checkpoint cache                | `src/contexts/useHistory.ts`, `src/contexts/history-replay.ts`, `src/contexts/materialization.ts` | PH program / integration/history; PEWORK-92 contract       | yes                        | yes                      |
| Pointer ownership, async commit | `StoreContext.tsx`, `history-adapter.ts`, `history-append.ts`, `history-model.ts`                 | PEWORK-84 (Proposed, no owner); PEWORK-89 (Proposed)       | no                         | yes                      |
| Worker                          | `src/engine/workers/render-client.ts`, `render-worker*.ts`                                        | PH program / raster/compute; PEWORK-86 (Review)            | no                         | yes                      |
| Pixel cap                       | `src/tools/toolProcessors.ts` (`maxStagingPixelCount`), `src/util/selection-mask.ts`              | filters / core menu (FLT-01 PEWORK-239 in Review)          | yes                        | yes                      |

PH-01 (`docs/implementation/ph-history-admission.md`) says integration into the shared history
files needs the current owner's handoff of an exact write set and base first. The checkpoint
cache is that kind of change under both options.

### The checkpoint cache, as measured

Undo after N steps costs N − 1 replays. A cache that keeps the raster a raster-processor step
produced, keyed by history entry id and layer, lets replay start from the newest cached entry at
or before the target. With every step cached, undo after 10 steps falls to the 8 ms the 1-step
undo costs now. The budget per checkpoint is one RGBA8 raster (15 MiB at 4 MP, 61 MiB at 16 MP,
92 MiB at 24 MP); a byte budget of 512 MiB holds 8 checkpoints at 16 MP, so with one every few
steps no undo replays more than a few steps. Eviction by least recent use; the cost of a miss is
today's replay. Checkpoints must be closed with the history entries they belong to, under the same
retirement rules `StoreContext.tsx` applies to presentation bitmaps.

## Pixel cap

**Decided 11 Dec 2026 (PEDEC-22) and built in PEWORK-264:** Invert, Curves and the Filter Gallery take
a whole layer of up to **25,000,000 pixels, inclusive** (`MAX_RASTER_FILTER_PIXELS`,
`src/util/raster-filter-limit.ts`, registered as `maxStagingPixelCount` in `toolProcessors.ts`). It
covers 24 MP cameras (6000 x 4000, 6016 x 4016 = 24.2 M). A layer of 25,000,001 pixels is refused
before any buffer is allocated, with "works on layers up to 25,000,000 pixels. This layer has N
pixels."

`MAX_RASTER_SELECTION_PIXELS` (16 777 216) is not raised. It bounds the selection mask, which is built
beside the raster and kept in history, so a command that runs inside a selection still refuses a layer
above it, with its own code (`selection-over-pixel-limit`) and a message that says to deselect. The
whole-layer limit is reported first when both apply. Above 25 M the work needs tiling (separate work).

The GPU limits each texture side (16 384 here), not the pixel count. A layer wider or taller than the
GPU accepts goes straight to the CPU reference, which gives the same bytes, without logging an error.
That path is unit-tested; no layer that wide was measured in the app (New Image stops at 10 000 a
side, and the 10 000 x 2 500 strip below is inside the limit).

### Measured in the app (PEWORK-264)

`e2e/bench/filter-cost.bench.ts`, app part only, 3 runs, one Apple M3 Pro, Chrome 158 with hardware
WebGL2 (ANGLE Metal), dev build, 1600 x 1000 viewport. "Peak" is the browser's whole process tree
sampled with `ps`, so it includes the app's baseline of about 1.0 to 2.2 GiB; "delta" is the rise
during the step. No console error at any size.

| Step (median)                              | 16 MP      | 24 MP      | 25 MP (5000 x 5000) | 25 MP wide (10000 x 2500) |
| ------------------------------------------ | ---------- | ---------- | ------------------- | ------------------------- |
| Open the photo, peak MiB (delta)           | 1312 (331) | 1660 (412) | 1692 (403)          | 1712 (398)                |
| Ctrl+I, input to paint, ms                 | 116        | 153        | 167                 | 181                       |
| Ctrl+I, the Invert processor, ms           | 82         | 114        | 127                 | 129                       |
| Ctrl+I, peak MiB (delta)                   | 1495 (62)  | 1622 (94)  | 2124 (96)           | 1916 (96)                 |
| Filter Gallery preview, input to paint, ms | 122        | 342        | 119                 | 123                       |
| Filter Gallery Apply, input to paint, ms   | 41         | 62         | 46                  | 44                        |
| Undo after 1 step, ms                      | 9          | 9          | 9                   | 9                         |
| Undo after 5 steps, ms                     | 445        | 434        | 489                 | 500                       |
| Undo after 10 steps, ms                    | 861        | 1086       | 1208                | 1218                      |
| Redo of a filter step, ms                  | 114        | 134        | 116                 | 204                       |

Undo still replays every earlier raster step (the checkpoint cache above is not built), so it grows
with the step count and with the layer: ten steps at 25 MP take 1.2 s. The "Undo after 1 step" row is
the case the cap change alone governs, and it is flat.

`e2e/filter-pixel-cap.spec.ts` runs the commands through the real UI at 24 MP (Ctrl+I, Curves,
Filter Gallery), at exactly 25 MP (Ctrl+I), and on the 10 000 x 2 500 strip (Filter Gallery), reading a
5 x 5 grid of the composite that reaches all four corners before, after, after undo and after redo. It
also pins the refusals: 25,005,000 pixels names the new limit, and a selection on a 24 MP layer keeps
the 16,777,216 message and works again once deselected.

Not measured: a software or no-GPU run (the CPU path is unit-tested and byte-identical to the GPU
path, but its time at 25 MP was not measured here); GPU memory (Metal allocations are not in the
process tree's RSS); a second machine; peak memory with a selection (it refuses above 16.8 M).

## What was not measured

- **Gaussian in the app.** It is not wired to any UI, so its preview, apply and undo are kernel
  measurements, not input-to-paint.
- **The 24 MP app flow.** Refused by the cap, so only its open was measured.
- **GPU memory.** Metal allocations are not in RSS; the GPU figures are analytic.
- **CPU kernel peak memory.** RSS deltas under-read because the allocator reuses freed memory;
  analytic figures are given.
- **A note for the next harness.** A dynamic `import(url)` inside a module Vite serves is
  rewritten to `import(url + '?import')`, which loads a second instance of the module. A first
  version of this harness read an empty undo timer that way. The harness now imports the app's
  modules inside `page.evaluate`, which Vite does not transform; the processor counter never used
  the second instance.
- **Option (b).** No worker prototype was run for filters; its transfer cost is computed from the
  render client's `Float32Array` format, not measured.
- **Other hardware.** One Apple M3 Pro. No integrated or low-end GPU, no Windows or Linux, no
  software WebGL2, and no lost-context or fallback path.
- **Durable materialization double cost.** Not reproduced (0 calls); whether that was a cache hit
  or a legacy fallback is not known.

## Consequences

- PEWORK-244 can build on the prototype's passes: it already matches the reference, and it should
  read back bytes (RGBA8 UNORM, `value / 255`) rather than `Uint32`.
- The Filter Gallery's Apply commits the preview it shows rather than running the processor again
  (PEWORK-265, done): that saved the 38 to 137 ms re-run per Apply measured here (4 to 16 MP) and
  would save a whole Gaussian on the CPU path. The Gaussian dialog's OK still runs the processor once
  more; it was not changed.
- A checkpoint cache card is needed in the integration/history lane, through the PH-01 handoff.
- The CPU fallback stays a main-thread cost until (b) is built. Until then the fallback should
  preview downscaled and refuse radii it cannot apply within the budget.

## Reconsider this decision when

- A target device without hardware WebGL2 is in scope: the fallback is then the main path, and (b)
  is needed.
- A filter cannot be expressed as bounded integer passes, or needs more than one GPU frame.
- PEWORK-84 and PEWORK-89 land, which removes most of (b)'s cost.

## How to rerun

The benchmark is never collected by the default e2e run: it is `e2e/bench/filter-cost.bench.ts`,
not a `.spec.ts`, it has its own config, and it skips unless `PH_BENCH=1`. It starts its own Vite
dev server on port 5199 and launches system Chrome.

```sh
PH_BENCH=1 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts
```

Options: `PH_BENCH_SIZES=4,12` (megapixel labels from 4, 12, 16, 24, 25, 25-wide; the last two are the whole-layer cap, square and 10000 x 2500), `PH_BENCH_RUNS=3`,
`PH_BENCH_PARTS=env,kernels,roundtrip,app`, `PH_BENCH_PORT`. The full run takes about 20 minutes on
the machine above, 15 of them the CPU Gaussian at r = 64. Every sample is written to
`test-results/bench/filter-cost-<timestamp>.json` (not committed) and medians are printed as
`[bench]` lines. Test photos are generated in the page and cached in `test-results/bench-fixtures/`.

The Gaussian Blur dialog's budgets (PEWORK-245) are measured alone by naming its file; it takes
about a minute and writes `test-results/bench/filter-gaussian-dialog-<timestamp>.json`:

```sh
PH_BENCH=1 PH_BENCH_RUNS=5 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts filter-gaussian-dialog
```

The processor cost of Unsharp Mask and High Pass beside Gaussian Blur (PEWORK-246) is measured by
`e2e/bench/filter-sharpen-processor.bench.ts` (about 20 seconds, writes
`test-results/bench/filter-sharpen-processor-<timestamp>.json`):

```sh
PH_BENCH=1 PH_BENCH_RUNS=5 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts filter-sharpen-processor
```

The 12 MP responsiveness of Median, Surface Blur and Dust & Scratches (PEWORK-248) is asserted by an
ordinary spec, which prints its figures as test annotations and in its failure messages:

```sh
PLAYWRIGHT_CHANNEL=chrome npm run --silent test:e2e -- e2e/filter-studio-dialog.spec.ts
```

| File                                          | Role                                                                |
| --------------------------------------------- | ------------------------------------------------------------------- |
| `e2e/bench/filter-cost.bench.ts`              | Runner: launches Chrome, drives the UI, samples RSS, writes results |
| `e2e/bench/filter-cost-page.ts`               | In-page kernels, processor counter, round trips, paint waiters      |
| `e2e/bench/webgl2-gaussian-prototype.ts`      | The WebGL2 integer Gaussian prototype and the `Uint16` CPU variant  |
| `e2e/bench/process-memory.ts`                 | `ps` sampler for the browser's process tree                         |
| `e2e/bench/playwright.bench.config.ts`        | Separate config: dev server and the "Google Chrome" project         |
| `e2e/bench/filter-gaussian-dialog.bench.ts`   | The Gaussian Blur dialog's preview and apply, against the budgets   |
| `e2e/bench/filter-sharpen-processor.bench.ts` | The processor for Gaussian Blur, Unsharp Mask and High Pass         |
