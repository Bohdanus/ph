# Open Problems

Not a changelog. Each entry is an unfixed defect, with the evidence that proves
it. The one section that is not work says so on its own heading. Every citation
names the unit it points at, re-read from the working tree when the entry is
written; where an entry sits against a spec that has since been rewritten, its
references are a record of the past and are labelled as such.

Two sections, because they came from two passes. Everything above
**Transferred findings** was written against this repository. Everything below it
arrived from a review of the pre-migration tree in `/Users/bkalynovskyi/ps-playwright`
and was re-derived against this one before being recorded — see that section's
preamble for what that does and does not license you to conclude.

Gates: `npm run tsc` exits 0, `npm run lint:check` reports no errors, and
`npm run test:e2e:unit` passes. The app's own gates are green too: `npm run tsc`
and `npm run test`.

The numbers this file used to open with — tests passed, expected-fail pins,
files, mode-specific failure sets — were each a snapshot of one tree, and each has
been wrong since it was written while the number beside it stayed silent. A count
that does appear here is a count somebody measured; read the current one off the
command. The latest recorded full headless run, `2026-10-25T16-14-11-312Z-11020`,
ran on this macOS arm64 machine and reported `573 passed, 0 failed, 2 skipped` in
9.1 minutes. This is one machine's observation, not a new baseline.

**A full headed run of the suite as it stands has never been measured, and
`AGENTS.md` forbids an agent from running one.** The headed observations quoted
below are real measurements, but they predate headless becoming the default and
they describe code that has since changed. What a headed run of the suite as it
stands would do is an inference from the shape of the assertions, and it is
labelled as such where it appears.

Many entries below are **pinned** — a unit test asserts the current, incorrect
behavior on purpose. A pin is a tripwire: it passes today and fails the moment the
defect is fixed, so a fix must remove the pin in the same change. Pins are marked
**[pinned]**.

Severity: **P1** = produces a wrong or misleading pass/fail. **P2** = latent
breakage or unmaintainable. **P3** = cosmetic / robustness.

---

## Observed failures

The 2026-10-25 full headless run recorded above had no failures; later local and
mirror observations below supersede that result.

The latest local full headless run (2026-11-18) reported 695 passed and 9 failed. The
text-overlay geometry assertion has since been corrected and its focused E2E passes;
the seven export-baseline mismatches and the Windows cleanup failure remain
unresolved. This is one machine's observation, not a baseline; run
`npm run test:e2e` for the current result. The open findings below describe
independent weaknesses in the suite and remain work even when a full run passes.

The latest mirror CI run, [45028865898](https://github.com/Bohdanus/ph/actions/runs/45028865898),
tested `5c970cdf0bf4f6c9de4a800ef688868821bf8a57` and failed the HiDPI Draw preview comparison
and PNG save/re-import pixel comparison on all three operating systems, the Move replay raster
signature check on all three, crop-history frame parity on macOS, and all seven export visual
cases on Windows. The attempt reports show all three retries failed for each reported test.
These are observations from that mirror run, not a current baseline or a root-cause diagnosis;
the source-side CI workflow was unavailable for this run.

### Cross-platform — HiDPI Draw comparison leaves one-channel mismatch count unbounded

Mirror run [45028865898](https://github.com/Bohdanus/ph/actions/runs/45028865898)
on old commit `5c970cdf0bf4f6c9de4a800ef688868821bf8a57` failed the then-exact Draw
preview/commit pixel comparison on Linux, macOS, and Windows. A Nov 22 local run on the
older source measured 1,068 differing pixels with maximum channel delta 1. Since then,
`src/tools/draw.ts` has rendered commit canvases at `backingScale` and the Draw overlay disables
image smoothing. The `check-dpr.spec.ts` focused Google Chrome HiDPI run on current head `685f1ff` passed and
measured 0 differing pixels with maximum channel delta 0 (`2026-11-29T16-02-08-613Z-28480`).
That single current run does not reproduce a renderer mismatch.

The current test deliberately allows a one-channel edge-rounding delta, but it computes
`differingPixels` only for diagnostics and places no bound on that count. Therefore a
regression with many one-level differences would still pass. Current-source cross-platform
results are not available. Decide an evidence-based count bound only after rerunning the
focused case on supported CI platforms; do not treat the old-source failure as a current
renderer defect. Reproduce with `npm run test:e2e -- e2e/check-dpr.spec.ts`.

### macOS-only — crop-history retained-affine parity fails for the blank source

Focused mirror run [45024770598](https://github.com/Bohdanus/ph/actions/runs/45024770598)
on candidate `8de043d527360399460da2fece066e15b6d53fb6` failed the
`multi-step frame transitions retain byte parity across text, vector, blank, and paint sources`
case on macOS. All three attempts failed for layer `blank-affine` at the
`integer frame fixture retained affine` stage, with 88 differing frame bytes and the same sampled
pixels. A baseline run
[45026204451](https://github.com/Bohdanus/ph/actions/runs/45026204451) on
`1a1486cba8c931cc1c250a9e6d55c07e93b77196` reproduced the same bytes and samples. That
diagnostic commit is based on local `main` and changes only unrelated unit-test fixtures and
classifications; the crop-history spec and renderer source are unchanged, so the repaint candidate
did not introduce this failure. The candidate passed this focused spec on Linux
([45023851588](https://github.com/Bohdanus/ph/actions/runs/45023851588)) and Windows
([45024289894](https://github.com/Bohdanus/ph/actions/runs/45024289894)).

The cause is unknown. This assertion compares the retained-affine diagnostic renderer with the
legacy renderer; the current product still keeps legacy presentation authoritative while retained
operation admission is closed, so these runs do not establish a user-visible output regression.
Mirror run [45028865898](https://github.com/Bohdanus/ph/actions/runs/45028865898) reproduced the
same test failure on macOS shard one, with all three retries failing at the blank-affine retained
affine stage. Keep the exact-zero assertion and investigate the blank-layer materialization
difference before claiming this parity cell passes across supported platforms.

### Cross-platform — PNG save and re-import do not preserve every document pixel

Mirror run [45028865898](https://github.com/Bohdanus/ph/actions/runs/45028865898) failed
`file-roundtrip.spec.ts`'s `a PNG this app saves re-imports to the same pixels` test on Linux,
macOS, and Windows, with all three retries failing on each platform. The first reported mismatch
was at document pixel `(147, 145)`, green channel; the expected value varied between platform
artifacts. The run proves the exact-pixel round trip check fails cross-platform, but does not
identify whether the discrepancy comes from canvas capture, PNG export, import, or test timing.
Reproduce the focused headless test and trace the pixel through save and re-import before changing
the exact comparison or classifying the failure as a rendering or codec defect. The focused
reproduction command is `npm run test:e2e -- e2e/file-roundtrip.spec.ts`.

### Cross-platform — Move redo does not match the pre-move raster signature

Mirror run [45028865898](https://github.com/Bohdanus/ph/actions/runs/45028865898) failed
`zoom-coordinate-tools.spec.ts`'s `Move translates the selected layer by document pixels under
zoom and rotation and replays exactly` test on Linux, macOS, and Windows, with all three retries
failing at the redo raster-signature assertion. The expected and received hashes differ. The
assertion uses a 5-second polling timeout; the report does not show a Playwright timeout or prove a
synchronous hang. Reproduce the focused headless test and compare the before-move, undo, and redo
rasters before changing its polling budget or expected signature. The focused reproduction command
is `npm run test:e2e -- e2e/zoom-coordinate-tools.spec.ts`.

### Invariant — headless is the default, and the refusal is structural

**This is not a work item.** The mitigation is already shipped, and the rest of
this file is the work queue. `playwright.config.ts`'s `use.headless` resolves
`headless: process.env.PLAYWRIGHT_ALLOW_HEADED !== '1'`, and its `globalSetup`
loads `e2e/global-setup.ts`, whose `refuseVisibleBrowser()` throws on `--headed`,
`--ui` and `--debug` and on any project that resolves to `headless: false`.
The refusal arrives before a browser exists, so the
rule is structural rather than remembered. What follows is the reasoning the default
rests on, kept because whoever removes the guard needs it.

A headed browser puts a live, clickable window on the operator's desktop for the
whole run. Anything the human does to that window — a stray click, a mouse that
drifts across it, a keypress, a focus change, an app switch — reaches the page as
real input, indistinguishable from the suite's own `page.mouse` / `page.keyboard`
calls. It fails the test for a reason that is not in the code, and because the
interference is intermittent it is indistinguishable from a real race. Both causes
then get recorded as "flaky" and neither gets fixed.

**This is a preventive rule, and it is worth being precise about the evidence.** No
operator-input-caused failure has been reproduced in this suite: the one
intermittent failure on record before headless became the default
(`sidebar-keyboard.spec.ts`'s `full keyboard flow: open, navigate, select` test)
turned out to be a real race that fires in headless
runs with no operator input at all; the mechanism is recorded in the leading
comment of `sidebar-keyboard.spec.ts`, above `GROUPED_TILE`. The hazard is
reported as recurring across this project's test work generally, which is why the
default is structural rather than procedural: it removes the failure class instead
of relying on everyone to remember.

**The invariant is layered, not "impossible".** Without the explicit
`PLAYWRIGHT_ALLOW_HEADED=1` opt-in, `refuseVisibleBrowser()` rejects `--headed`,
`--debug`, and any project that resolves to `headless: false` before browser launch.
Playwright UI mode returns before `globalSetup`, so the in-process guard cannot reject
`--ui`; `kilo.jsonc` denies `--ui` and `test:e2e:ui` for agents and prompts before
`--debug` and `test:e2e:debug`. Outside that permission layer, UI mode can open a
window. `npm run test:e2e:headed` is the supported operator opt-in; agents use
`npm run test:e2e`.

## P2 — `boundingBox()` is viewport-relative and a CDP capture clip is page-relative

`e2e/helpers/screenshot-scale.ts` — `viewportRectToPageRect()`, `e2e/helpers/cdp-helpers.ts` — `captureCanvasScreenshot()`

The hazard, for whoever refactors this next. `Locator.boundingBox()` measures against
the VIEWPORT and goes negative the moment the page scrolls, and `page.mouse` shares
that space. But `page.screenshot({ clip })` and CDP `Page.captureScreenshot`, which
this suite calls directly, take their clip against the DOCUMENT origin. The two take
**opposite** conventions from each other for the same numbers: Playwright takes a
viewport clip and adds the scroll offset itself, so converting there moves the clip
the wrong way; raw CDP takes a page clip, so converting nothing moves the capture away
from the region the caller measured. Neither direction throws. A clip derived from a
scrolled `boundingBox()` and handed to CDP untranslated either returns the wrong region
or lands off-canvas, where the failure surfaces as `Clipped area is either empty or
outside the resulting image` and reads as a capture bug rather than a coordinate bug.

**This app no longer scrolls, so the numbers in the original version of this entry no
longer describe it.** An earlier version opened "The app is taller than Playwright's
720px window, so the window scrolls… a canvas scrolled 440px down reports `y: -340`
where it reported `y: 100` before" — measured, that was true of a layout that no longer
exists. The shell is now exactly viewport-tall at every size in
`e2e/no-document-overflow.spec.ts`'s matrix, so `getPageScroll` returns `{0, 0}`,
`boundingBox()` is not negative, and `preservingScroll` has nothing to undo. The
hazard above is kept because it is about the two conventions disagreeing, which is a
property of Playwright and CDP rather than of this app, and the same class of bug
returns the moment anything is allowed to scroll the document again.

**The helper-level fix is done, and it is recorded here so a refactor does not
undo it.** The conversion is the pure function `viewportRectToPageRect()`
(`screenshot-scale.ts`), it is applied **at the CDP site only** — inside
`captureCanvasScreenshot()` in `cdp-helpers.ts`, not in the callers — the scroll
offset is read per capture rather than cached (`getPageScroll()` in
`canvas-helpers.ts` — the offset is a live read because a page that scrolls can
scroll again between captures, whatever currently makes it scroll), and the rule is
unit-tested for a non-zero offset by `describe('viewportRectToPageRect')` in
`e2e/helpers/__tests__/screenshot-scale.unit.test.ts`. That unit test is the
load-bearing part now: it is the only coverage of the non-zero-offset case, since the
app cannot produce one.

What is left is a rule for new code: a spec that mixes `boundingBox()` with a CDP
capture must not assume the two agree, and must not introduce a second conversion
somewhere that already has one.

## P3 — transparent pixels weighted as fully opaque (low confidence)

`dominantRed()` and `getColorAtPoint()` in `e2e/helpers/canvas-helpers.ts` **[pinned]**

`dominantRed` and `getColorAtPoint` skip only `alpha === 0`, so a nearly
invisible pixel counts at full weight. A weighting concern rather than a
correctness bug, and the only helper that reports the colour back to the caller.
They are the two places the distinction bites hardest, because the other two
`alpha === 0` filters, in `hasDarkPixels()` and `hasRedPixels()`, answer a yes/no
question where one nearly-invisible pixel is the same as one
opaque one. The other half of the file, `getDarkPixelBounds()` and
`getSelectionBounds()`, filters on `a !== 0` instead — a different question
asked with a boolean rather than a weight.

## P2 — the letterbox is still read as ink by two predicates and by two of the four cell colours

`e2e/helpers/canvas-helpers.ts` — `hasDarkPixels()`, `getDarkPixelBounds()` and `isLetterboxCell()`

The workspace canvas sits on a 20px checkerboard chosen from the resolved theme:
`#f3f3f3` over `#fff` for light and `#121212` over `#000` for dark
(`.chessboard-light` and `.chessboard-dark` in `src/index.scss`, switched by `renderContent()`'s
workspace-canvas `className` in `src/components/Main/Main.tsx`). The document is contained inside it
with a centred letterbox, so a clip that is not derived from the contain fit can straddle that
checkerboard.

`isLetterboxCell` excludes the two exact RGB triples `LETTERBOX_LIGHT_CELL` and
`LETTERBOX_DARK_CELL`, and it is applied inside `getStrokeAnalysis` only. Two things
remain:

1. **The exclusion is two colours, and the checkerboard is four.** `#000` gaps and the
   anti-aliased cell edges between the two cells are still classified as ink, so a
   `getStrokeAnalysis` clip straddling the dark letterbox can still report segments and
   a vertical spread it did not draw.
2. **`hasDarkPixels` and `getDarkPixelBounds` are not letterbox-aware at all.** Under
   the dark theme their threshold is satisfied by `#121212` and `#000` alone, so a wait
   on either can be satisfied by a clip containing no stroke.

**The app-theme precondition is enforced by the shared test fixture, not by
`colorScheme`.** `e2e/fixtures/extended-test.ts` seeds `localStorage.theme` to `light` in a
fresh context, and `extended-fixture.unit.test.ts` plus
`pinned-theme-payload.unit.test.ts` guard that behavior. Playwright's `colorScheme` option
only sets `prefers-color-scheme`; `ThemeContext` no longer reads that query. A test that
switches the app to dark and then passes a capture containing workspace backdrop to one of
these color-only helpers can still wrong-pass. `canvasRedrawClip` keeps the standard stroke
clip inside the document; review custom clips in any dark-theme test separately. Setting
`colorScheme: 'dark'` alone does not select the app's dark theme.

Pinned by the `#000`-wash case
`it('reads a pure #000 capture as ink, so the dark theme's gaps are the residual it leaves')`
in `e2e/helpers/__tests__/canvas-stroke-analysis.unit.test.ts`, which asserts that a
full black capture classifies as `{type: 'spray'}` on purpose. A fix removes that pin
in the same change.

Do not widen RGB thresholds to hide the residual: the dark checkerboard's `#000` gaps are
the same color as the app's default black ink. A generic backdrop-aware fix needs spatial
context (at least the resolved theme, capture origin and scale, and document bounds or a
backdrop mask) so it can exclude backdrop by position without excluding black ink in the
document. Otherwise, keep dark-theme captures out of color-only helper calls. Regression
coverage for a future fix must retain true `#000` document ink while excluding dark cells,
dark gaps, and antialiased checkerboard edges.

## P2 — a CDP capture intermittently returns a screenshot of a page 87px shorter than the one measured

`e2e/helpers/cdp-helpers.ts`

**Signature.** `captureCanvasScreenshot` returns a plausible image of a page that is not the one
the caller measured. In a 700px window, `window.innerHeight` reported 700 before the call and 613
after; in a 900px window, 900 before and 813 after. **The same 87px both times**, with the capture
the only thing between the two readings. The box before was 844x563 and after 844x476 — width and
origin unchanged, height alone. The image looks correct, so nothing downstream can tell; the
caller maps a stroke it measured under the old layout through the new one and the mismatch reads
as a geometry bug in the app.

**How it was found, and what it is not.** `e2e/viewport-drawing.spec.ts` reported a 32.5px /
31.05px line-vs-cursor error at the `wide` viewport, which predicted the 763→676 box change
exactly. The obvious suspect was the rail's new width, and that was wrong: measured per viewport,
all three windows are **height-limited** (the fit never crosses modes, and width-limited at `wide`
would need a 970px-tall window), the app's pointer→document mapping
(`getLocalCoords()` in `src/hooks/usePointerPosition.ts`) and its `object-contain` paint agree
exactly in CSS space, and painting the app's own document point back through its own fit returns
the cursor to the decimal. The residual 3–5.5px is the brush's half-width. So the mapping is
self-consistent and the geometry is fine; the capture is the liar.

**Not fixed.** `captureBeyondViewport: false` is now passed explicitly, which is the documented
scope and the obvious suspect, and it did **not** eliminate the drift: 1 failure in 15 repeats
with it set. Across **50 controlled captures at a fixed viewport the drift did not reproduce at
all** — not once through the full sequence (load, select draw, `drawLine`, `waitForCanvasRedraw`,
marker injection, capture), which is what makes it a race rather than a scope problem, and why
the CDP mechanism is still open. Settling it needs native tracing (`--trace` on a run that
reproduces, or CDP tracing around the call), not more attempts to reproduce it in a loop.

**What is done about the reporting.** `e2e/viewport-drawing.spec.ts` now re-measures the box
across the capture and fails with _"the capture is of a DIFFERENT page than the one that was
measured, so every offset below is meaningless"_ plus both boxes. That guard fired on the real
drift during a 10x repeat run, so it is not theoretical. Before it, the same drift surfaced as a
32.5px app geometry error, which would have sent the next agent to the drawing engine.

**Do not "fix" this by widening a tolerance.** The same spec's tolerance is now DERIVED from the
stroke's own geometry — `(lineWidth / 2) x containFit(box).scale + 2`, which is 6.7–8.4px and
roughly a third of the fixed 25px it replaced — and there is a control asserting the widest
derived tolerance stays below 25 so a later edit cannot silently re-widen it.

## Known-skip tests

Only `e2e/export/photopea.spec.ts` is declared `test.skip`: it round-trips through the
external photopea.com and cannot run offline. The `viewport-drawing.spec.ts` regression
test is active; its historical intermittent capture issue remains open in
`TEST-FLAKES.md` §12, but is not a skip or waiver.

## Still unverified

**Not verified:**

- A headed run of the whole suite. It was never re-measured here, and
  `AGENTS.md` forbids it. The CDP fix removes the only headed-failing group and is
  written to be mode-independent, so headed is expected to be green too — but that
  is an inference from the assertions' shape, not a measurement. The operator-input
  hazard that made headed runs untrustworthy is also why: a headed green run here
  would not be strong evidence.
- Whether the CDP capture scale reproduces on CI's headless Linux runner, a third
  configuration never observed directly. It no longer matters for correctness — the
  assertions no longer name a scale — but it is why the helper's comment still
  describes the capture as "native device pixels" rather than a known factor.
- Any operator-input-caused failure. None has ever been reproduced here; the
  headless default is preventive.
- The pixel baselines are verified against a **dev-server** build, because
  `playwright.config.ts` starts `npm run dev`. Nothing establishes that
  `vite build` output renders byte-identically, so a future switch to serving
  `dist/` should be treated as a possible baseline-affecting change.

## P2 — an explicit redraw clip is in page coordinates, and a canvas-relative one passes for the wrong reason

`e2e/helpers/canvas-helpers.ts`, `buildClip`

`buildClip` returns an explicit `clip` exactly as given; only its own default,
`canvasRedrawClip`, adds the canvas box origin. A caller that passes canvas-relative
offsets therefore polls the wrong region of the page.

The failure mode is the dangerous shape rather than an obvious one: the wrong region is
still a region, and `hasDarkPixels` may be satisfied by something that was already dark —
the app's `#212529` header, for one. The wait returns, the stroke is not what was observed,
and the test continues on a false positive. A clip that lands on empty canvas instead fails
loudly, which is the better of the two outcomes and is not guaranteed.

`setupExportTest` hit this while being decoupled and passed anyway, which is why
`e2e/export/__tests__/helpers.unit.test.ts` pins the clip in page coordinates with literal
values. Worth knowing before passing a custom clip anywhere in this suite: the two forms
differ by the box origin and nothing in the types distinguishes them.

## P2 — document-space gesture audits must be specific to the oracle

`e2e/helpers/canvas-helpers.ts` — `LINE_START_X`, `LINE_START_Y`, `LINE_END_X`, `LINE_END_Y`

**What exists.** `documentToCanvasOffset` maps a DOCUMENT point into the canvas box by reproducing
the app's contain fit, and the export fixture uses it, so `e2e/export/visual-regression.spec.ts` no
longer depends on where the app put the letterbox. That is the right idea and it works.

**What remains.** The mapping now appears in five suite files, at eighteen call sites:
`e2e/canvas-growth.spec.ts` (4), `e2e/filter-tools.spec.ts` (3), `e2e/shape-tools.spec.ts` (6) and
`e2e/export/helpers.ts` (4), plus `e2e/example.spec.ts` (1), counting the calls and not the imports.
`LINE_START_X`/`LINE_START_Y`/`LINE_END_X`/`LINE_END_Y` in `e2e/helpers/canvas-helpers.ts` are still
"relative to the canvas box",
and twelve specs import them: `adjustments`, `color`, `document-dialogs`,
`erase-fill-eyedropper`, `file-roundtrip`, `history-panel`, `keyboard-shortcuts`,
`layers-panel`, `levels`, `paint-tool-pixels`, `select-move`, `transform`. Beyond those, many
gestures use box-relative offsets; a raw occurrence is not by itself evidence that the test
asserts the wrong logical document point. Counted, with the counting command, because a number
here without one is worse than none:

`e2e/example.spec.ts` is the first simple gesture migrated: it maps seeded document points with
`documentToCanvasOffset` and uses the resulting page clip for both redraw polling and capture.
`drawLine` remains box-relative; classify its call sites by oracle contract before considering any
conversion.

```
rg -o -e "[A-Za-z_]*[Bb]ox\.[xy] *\+ *[0-9]+" e2e --glob '*.ts' --glob '*.tsx' | wc -l # 98 source text matches
rg -o -e "[A-Za-z_]*[Bb]ox\.[xy] *\+ *[A-Za-z_][A-Za-z0-9_]*" e2e --glob '*.ts' --glob '*.tsx' | wc -l # 305 source text matches
rg -o -e "[Bb]ox\.[xy] *\+ *[A-Za-z_][A-Za-z0-9_]* *\*" e2e --glob '*.ts' --glob '*.tsx' | wc -l # 0 source text matches
```

These source-text matches include comments, clip/sample math, measured widget offsets and relative
gestures; they are not counts of executable mouse actions or confirmed defects. The zero fraction
match shows that exact `box.width * fraction` pattern is absent, not that every other expression is
wrong. Use the inventory only to find a test whose oracle asserts a stable document point; classify
each such callsite against the assertion before changing it.

**What remains unproven.** A `box.x + 150` gesture can land on a different document pixel after a
fit/layout change. That is a false pass only when the test's oracle expects a stable document pixel
or region; an assertion intentionally relative to the gesture is valid. The Color Sampler and
fixed-size marquee audits established and fixed two such false passes. The broad text inventory does
not establish additional cases. Any next correction needs an exact test title, its logical target,
and a mutation that demonstrates the current oracle accepts the wrong pixel.

Three panel assertions in `e2e/responsive-shell.spec.ts` used to pin the right panel at 250px.
The tests `reclaims the layers column by default and offers a toggle for it` and
`has no tablet toggle and keeps the layers panel open` already prove visibility and state, so their
numeric width reads have been removed. `gives the canvas the space the collapsed panel freed` now
compares the canvas-width change to the panel's measured width. These changes remove the panel's
three fixed-width pins. The remaining coordinate expressions need oracle-specific review, not a
blanket document-space migration.

**Two more were in this list and are gone.** The entry used to name five. The other two were the
rail's own width — the collapsed rail at 56 and the two-column rail at 108 — and they are
resolved, by `feat/toolbar-overflow-collapse`. That change made one column the default and had the
rail fit its tiles to the space it has, which is exactly the kind of change this entry warns about,
and both assertions had to go rather than be re-pointed at the new numbers. What replaced them is
the pattern the rest of this entry asks for: the tablet band's rail is now asserted by the
`<ul>` count the layout renders, by `uses the one-column tool rail and hides the layout toggle` in
`e2e/responsive-shell.spec.ts`, and the two-column rail
by a width RELATION the test measures against itself — one column against two, both measured in the
same test, `keeps the layout toggle and can reach the two-column rail` in the same spec — so
neither pins a pixel. The panel-width pins have likewise been removed or made relational; unclassified
coordinate expressions remain only as search candidates until an oracle-specific issue is proven.

**The pattern to copy is already in the tree.** `measureAtViewport()` in
`e2e/viewport-drawing.spec.ts` gestures at
`box.x + box.width * 0.25` and `box.y + box.height * 0.35` — fractions of the box that preserve a
relative action. Use that form when the test is intentionally relative; use `documentToCanvasOffset`
when the oracle names a logical document coordinate.

**Do not fix this by re-recording anything.** A re-record would bless the new layout, which is
exactly the failure this campaign already made once: the seven export baselines were re-derived from
a moving letterbox before `e8f17ba` specified the line in document space.

## P2 — the AVIF export waits on a wasm encoder inside a 30s download timeout, and only AVIF exceeds it

**The two export failures in one run are the same wait, and the format is the discriminator.**
Run `2026-09-29T22-33-27-196Z-21344` — on `feat/history-remove-append`, a branch whose whole diff
is history/durable-document code with no export surface in it — reported
`334 passed, 3 failed, 3 skipped`, and its two export failures are the same error twice:

- `e2e/export/raster-formats.spec.ts` — the "exports to AVIF (.avif) with pixel verification" case
- `e2e/export/visual-regression.spec.ts` — the "exports to AVIF (.avif) matches visual baseline" case

both `TimeoutError: page.waitForEvent: Timeout 30000ms exceeded while waiting for event
"download"` at the `page.waitForEvent('download')` inside `submitSaveDialogForDownload()`
(`e2e/export/helpers.ts`). **In the same run, in the same two specs, bmp, gif,
jpeg, webp, png, ebp and svg all passed.** The save dialog, the download plumbing and the export
path are therefore not what fails; AVIF is.

The full headless run `2026-10-07T17-21-09-904Z-84103` exposed a different AVIF
failure mode: both export tests failed after the wasm request returned HTTP 403.
The raster export logged a failed wasm fetch, and the visual export did not reach a
valid baseline comparison. Treat the asset response as a separate problem from the
older encode-timeout observation.

**What the 30s is actually timing.** `submitSaveDialogForDownload()` (`e2e/export/helpers.ts`)
waits its `DOWNLOAD_TIMEOUT_MS` for a download event that can only fire once the encoder has
returned a Blob, and `encodeAvif()` (`src/contexts/avif-utils.ts`) awaits `@jsquash/avif`'s
`encode` — which first has to load the `avif_enc-*.wasm` asset the build emits, next to a small
worker shim. So this is an AVIF-encode budget wearing a download's name, and a machine running
other agents' work can spend it before the first pixel is encoded.

**Attributed: the pair does not reproduce on `main`, so the run's machine is the open
question.** Both specs pass there, and quickly — `e2e/export/raster-formats.spec.ts` in
1.4s (run `2026-09-29T22-43-08-281Z-31375`) and all 13 of `visual-regression.spec.ts` in
1.4s (run `2026-09-29T22-43-50-038Z-45877`). Neither is a near-miss on the 30s: on `main`
these two encode in about a second, so the timeout was not approached at all. Since the
branch that failed carries no export surface, load is the remaining explanation, and it is
still an explanation rather than a measurement.

The old timeout observation does not explain the newer 403. First identify why
the wasm asset request is forbidden on the failing tree and confirm the served asset
path; only after the request succeeds can a repeat timeout be attributed to encode
cost or machine load.

**Fix, in order.**

1. **Inspect the failed wasm request on the failing tree.** Record its URL and
   establish why the dev server returns 403 before treating either export as a
   timing failure.
2. **After the request succeeds, rerun the same two export specs.** A repeat
   timeout with the asset available would distinguish encode cost from the
   historical request failure.
3. **If it is contention, the fix is off the main thread, not a longer wait.**
   `encodeAvif` holds the save open across a wasm module load and a full-canvas encode;
   that is what consumed the budget.
4. **Do not raise `DOWNLOAD_TIMEOUT_MS` to get this green.** The same rule as a widened
   pixel budget applies to a widened wait: it hides the cost, and it would equally mask a
   real hang in a format that is not slow at all.

# Transferred findings — external review of the pre-migration tree

This section recorded 33 findings from a read-only review of the pre-migration tree at
`/Users/bkalynovskyi/ps-playwright`, each one re-derived against this tree before it was
written down. **Thirty-one are fixed and their entries deleted**, which is the only thing
worth reading here: if you are looking for one of them, it is gone, and the code is the
record of what it was. The commit that carried them in is `4d47904`; the one that fixed
them is `bfce8f3`, and it is on `main`. Two required follow-up: the mobile/touch finding
remains open, while the unpinned Chrome finding was subsequently fixed by installing
the reviewed Chrome for Testing version and its entry was removed.

**Five `## P…` entries appear below this line, and only one of them is one of those two** —
`P3 — no mobile or HiDPI project, and no touch anywhere`. The `P2` about per-layer rendering
records a separate, reproducible difference on Chrome 157.
The other two,
`P3 — re-verification: the tablet band's option-row floor…` and
`P2 — the mobile bottom bar scrolls 615px with no affordance…`, were filed by later passes
against this tree and are not among the 33. They are here rather than above the section
because they were raised while auditing the fixes, and moving them would break the audit
trail for no gain — but a reader counting the entries to work out which findings survived will
count five, and the two-line arithmetic above is the one to trust.

The source repository is frozen at `78be956` and its own ledger is not maintained, so that
review has no other home. The list of what it claimed and what turned out to be already
fixed here is at the end of this section, under **Checked here and rejected** — that part is
still worth having.

---

## P2 — Chrome 157 on macOS changes seven styled-text layer bytes

`e2e/crop-history.spec.ts`, `playwright.config.ts`

The full mirror run at [41814398488](https://github.com/Bohdanus/ph/actions/runs/41814398488)
used Google Chrome `157.0.8103.39` on macOS and failed the retained styled-text transform
case on all three attempts. The failing strict per-layer comparison reported seven differing
bytes in seven pixels, while the frame composite differed by zero bytes. I reproduced the
same seven-byte result with Chrome for Testing `157.0.8103.38`; the test passes on system
Chrome `156.0.8078.81` and on Chrome for Testing `156.0.8078.80`.

The matrix now installs Chrome for Testing `156.0.8078.80` on every OS so an automatic
Stable-channel update cannot unexpectedly turn this gate red. The exact per-layer assertion
and the existing visual-baseline budgets remain unchanged. The Chrome 157 result is still an
open renderer compatibility issue: do not widen the comparison or advance the pin until the
one-channel pixel difference has a reviewed explanation and resolution.

## P2 — committed export baselines have no pinned-browser provenance

`e2e/export/visual-regression.spec.ts-snapshots/export-baselines/`,
`.github/workflows/capture-platform-export-baselines.yml`

The 21 committed export PNGs are unchanged since the Chrome for Testing pin was introduced,
and none records the browser build that produced it. The capture workflow now installs the
pinned build, verifies the launched version, and includes a `browser-version.txt` sidecar in
each platform artifact. Existing images remain unproven: do not claim they were captured with
the pin or replace them without reviewing all three platform captures and the resulting pixel
diffs. The seven macOS baselines pass against `156.0.8078.80`; that verifies compatibility on
this runner, not capture provenance or the other two platforms. Promotion of refreshed
baselines remains a deliberate operator decision.

## P3 — no dedicated mobile/HiDPI project; touch coverage and the full 2x suite remain partial

`playwright.config.ts` declares one project, with no project-level mobile emulation or touch
profile. Some specs do opt into touch per test: `layers.spec.ts` covers tablet layer reorder,
`text-edit.spec.ts` uses touchscreen taps for tablet re-entry, and `canvas-growth.spec.ts` runs a
tablet touch case. `mobile-shell.spec.ts` still only resizes a viewport and drives its bar with the
mouse; this particular flow has no touch reachability assertion. Separately, `check-dpr.spec.ts`
has test-scoped coverage at device scale factors 1 and 2, but the full suite is not 2x-clean as
described below.

This was raised against the review with a precondition attached: enabling a 2x project
before `getStrokeAnalysis` was DPI-relative "trades a coverage gain for three new failure
modes". **That precondition is now met for the stroke classifier** — its thresholds are
CSS-pixel counts, the captured region is a required argument, and no call site can be
DPI-blind. Two point-sampling specs that were in exactly that class (`levels.spec.ts`,
`adjustments.spec.ts`) were CSS-pixel samples over a device-scaled capture, and are fixed
here.

**The suite as a whole is still not 2x-clean, and an earlier version of this entry
claimed it was.** A prior run with `projects[].use.deviceScaleFactor` forced to 2 (the
project-level `use` overrides the top-level one, so setting it at the top does nothing)
measured 256 pass, 6 fail, 2 skipped. Its reported failures were

- `e2e/helpers/cdp-helpers.spec.ts` — the
  `describe('captureCanvasScreenshot at an emulated deviceScaleFactor of 2')` block, which
  exercises capture behavior under an emulated 2x device scale factor.
- `e2e/erase-fill-eyedropper.spec.ts` — `the eyedropper sample size averages the clicked block`;
  an eyedropper block average over a fixed-size sample, in image pixels.
- `e2e/keyboard-shortcuts.spec.ts` and `e2e/responsive-shell.spec.ts` — one test each, which this
  entry does not name.

The reported `color-helpers.spec.ts` failure was not reproduced in a focused run. That spec now
sets `deviceScaleFactor: 2` and the swatch test asserts that `window.devicePixelRatio` is actually 2;
`npm run test:e2e:verbose -- e2e/helpers/color-helpers.spec.ts` passed all seven tests in run
`2026-11-02T08-51-16-969Z-95889` against code commit
`6a1cbe6cf9a1f6e6fccc94eb9f8a148cef0b73e7`. This focused result removes that test from the
unresolved list; it does not revalidate the other failures or the old whole-suite totals.

The full suite has not been remeasured at 2x since that run, so the current failure count is
unknown. Some test-scoped touch/mobile cases exist, but there is no dedicated project and coverage
remains sparse across controls and gestures. Adding a project multiplies every run's cost and is a
coverage decision, not a one-line change to `playwright.config.ts`.

A focused candidate run while `Google Chrome HiDPI` was declared in the config, on
`2026-12-02T10-39-16-558Z-43340` exercised `cdp-helpers`, `erase-fill-eyedropper`,
`keyboard-shortcuts`, and `responsive-shell`: 71 passed and 3 failed. The failures were
`the eraser cuts transparency out of the active layer` and `the eraser mode select offers all
three Photoshop modes, and the select is live`, which remained on the start page instead of
opening the workspace, plus `captures a visible viewport clip at a non-zero document scroll`,
which sampled a blended pixel at a quadrant boundary. This selected run is not a full-suite
measurement and does not change the unknown full-suite failure count above.

`e2e/check-dpr.spec.ts` also asserts that the four presentation canvases' backing-store
width and height equal the document dimensions multiplied by the expected device scale
factor, at both 1x and 2x. Its `toleranceFor` assertion checks that a drawn line lands near
the cursor using `imageBoundsToCss`, which is scale-agnostic by construction;
the backing-store assertions, not the screenshot mapping, detect a mismatch at those two
tested scale factors. The two export checks that read the store — `the export is independent
of the shell layout` in
`e2e/export/visual-regression.spec.ts`, and `setupExportTest()`'s backing-store read in
`e2e/export/helpers.ts` — assert it is the DOCUMENT size, which is the correct invariant for
export and says nothing about presentation. Broader high-DPI coverage remains open: these
checks do not make the full suite 2x-clean, nor do they exercise mobile/touch input. The
app side, and the app work that has to land first, is in
`CANVAS-RESOLUTION-PLAN.md`. The display/export decoupling that used to gate raising the display
resolution is done: export renders its own surface from `(layers, size, documentFrame)` in
`src/contexts/export-canvas.ts` and no longer reads the visible canvas.

## P3 — re-verification: the tablet band's option-row floor is no longer the panel's measured width

`e2e/responsive-shell.spec.ts` — `MIN_PANEL_WIDTH`, the shared floor both panel tests compare against

**The 4 px shortfall this entry used to record is no longer asserted by the suite, and
the derivation the old entry named as "the next step" has since been done.** The two
"makes the … option panel horizontally scrollable rather than unreachable" tests no
longer pin each panel to its own measured width. They share one derived floor:

```
const MIN_PANEL_WIDTH = TABLET.width + 100;   // the shared floor — 1000 at the 900px tablet band
…
expect(metrics.overflowX, 'the tablet band must scroll the option row').toBe('auto');
expect(
  metrics.scrollWidth,
  'the option row must be wider than the window, with room to spare'
).toBeGreaterThanOrEqual(MIN_PANEL_WIDTH);   // the assertion every panel is measured against
```

The per-panel floors this replaced were 1089 (Shape) and 1036 (Horizontal Type), and
both panels landed 4 px short of them deterministically — 2/2 in isolation, not only in
a full run, so it was never the `vmThreads` pool flake the two suites under
`scripts/__tests__/` usually are. The reasoning is now written out beside `MIN_PANEL_WIDTH` in
`e2e/responsive-shell.spec.ts`: two floors moving by the same 4 px together is
a shared-chrome signal rather than a lost control, because a lost control takes a whole
widget with it. The panels are measured there at 1085 and 1032 against a 900px window,
both clearing the 1000px floor.

**The two tests pass on this host** (`npx playwright test e2e/responsive-shell.spec.ts`,
21 passed), so the assertion is no longer red. That is NOT the same as the defect being
fixed, and the reason matters: the required width was LOWERED, not the row widened. The
panels still measure 1085 and 1032; what changed is the number they are compared against.
So the 4 px the original entry recorded is still missing, and whether it was missing in a
way a user can see is the open question — a derived floor that the current layout happens
to clear will keep clearing it until the layout changes again, and then the test fails for
a reason nobody will read as "the row got narrower".

Nothing else it raised is in question: the row still has to overflow its own box
(`expect(metrics.scrollWidth, 'the row must overflow its own box')`) and still has to scroll to its
end (`expect(scrolled.scrollLeft, 'the row must scroll to its end')`), and both are asserted. The
decision between "widen the row" and "the floor was derived correctly all along" needs someone who
can say which, so this entry stays open rather than being deleted on a green run.

---

## P2 — the mobile bottom bar scrolls 615px with no affordance, and nothing tests it

`src/components/Mobile/MobileBottomBar.tsx`, `e2e/no-document-overflow.spec.ts`

`nav[data-testid="mobile-bottom-bar"]` is `overflow-x-auto` and carries every
`mobileToolGroups` entry in one row — 18 focusable tiles, 16 groups plus Options and
Layers, separated by 5 dividers. Measured, it overflows its own width by **615px** at a
744×1133 viewport and by **969px** at 390×844, which is the reference phone size the rest
of the mobile suite already uses. It now carries `scrollbar-none`, so the only cue that
most of those tiles are off-screen is gone. A user with a mouse and no trackpad has
nothing left to drag: the bar is `position: fixed`, so the document behind it does not
scroll either.

This is the same trade the left tool rail makes, and the rail's version was deliberate and
pinned — the rail scrolls and stays reachable by wheel, arrows and touch. The difference
is magnitude, and it is now starker than it was: **the rail no longer overflows at either
size at all** — 0px at iPad 10.2" portrait (810×1080), whose slot is 834px against a 16-row
grid of 822px, and 0px at iPad mini landscape (1133×744) — where it used to overflow by 71px
and 5px respectively, before the fit stopped reserving a fifth of the slot it measures.
This bar overflows by 615px at the same width and by 969px on a phone. A 5px overflow hides a
cue for something already within reach of a scroll; a 969px one hides most of the tool list.

**The CSS is pinned; the overflow is not.** `no-document-overflow.spec.ts` asserts this
bar is a scroll container with `scrollbar-width: none`, which is a statement about the
stylesheet and would still pass if the group list grew or shrank by a factor of ten. No
test reads the bar's `scrollWidth` against its `clientWidth`.

The open question is a product one, not a defect report: a tool bar with 969px of hidden
overflow needs either a visible scroll affordance or a different layout — the tool sheet
already exists as `MobileToolSheet`, and wrapping is the other obvious answer. What keeps
it undecided is coverage, recorded in the `P3 — no dedicated mobile/HiDPI project` entry below:
touch is enabled in a few test-scoped cases, but this toolbar flow has no touchscreen reachability
test.
`mobile-shell.spec.ts` does run at a device width (it sets `test.use({ viewport: { width:
390, height: 844 } })`) and it drives the bar with `page.mouse`, so what is missing is
touch emulation and a reachability assertion — not a device width, which it already has.

**Exact remaining verification:** decide the affordance, implement it, and add a
reachability test that scrolls the bar to its last tile and asserts that tile is inside
the viewport — the same shape as the rail's swatch test in
`e2e/no-document-overflow.spec.ts`.

## Checked here and rejected

Recorded so the same ground is not re-audited. Each was re-derived against this tree
and **is not a defect here**:

- **A `layers.spec.ts` assertion reads text the app does not contain.** It does
  contain it. `REORDER_ACTION` in `src/util/constants.ts` is `'reorder layers'`,
  rendered through a `capitalize` class, and Playwright's string text matching is
  case-insensitive. A case-sensitive `grep` for the capitalised form is what produced
  the false report.
- **The workspace-canvas helper resolves a union and detonates the suite when the
  testid lands.** `getWorkspaceCanvas()` in `e2e/helpers/canvas-helpers.ts` is testid-only, no
  `.or()`, and `resolveFakeMatches` returns the whole match list so the fake can model a union.
  All three parts landed together.
- **CI-parallelism has no per-test isolation against a shared app.** Playwright's
  default `page`/`context` fixtures give every test a fresh browser context; the app's
  state is client-side, and there is no `storageState`, no `beforeAll` and no
  `newContext` anywhere under `e2e/`. The config caps workers at 1 locally for
  readability, and `webServer` is a stateless Vite dev server shared by every worker.
- **52 timeout literals / 10 unused imports / 8 red CDP assertions / 10 orphaned
  baselines.** The first two are fixed (`noUnusedLocals` and `noUnusedParameters` are
  on, the count is 0); the CDP assertions now derive their scale; the orphans are
  recorded in the P3 entry above.
- **Four review findings about `getStrokeAnalysis` and the Photopea oracle, left
  unaddressed when the orchestrator session died.** All four were re-derived against
  this tree; one was real and is fixed, and three were not defects here:
  - _The capture scale is read off the width axis and spent on a row measurement._ Real,
    and fixed — but **not reachable from any current call site**, so the fix is a rule
    rather than a repair. `canvas-helpers.ts` scales `verticalSpread` (rows) by the row
    scale and the column gap by the column scale. What a later reader must not do is
    re-file this as a live bug: it is pinned by two tests whose capture is DELIBERATELY
    exaggerated, because a real fractional clip diverges by ~2% and that cannot cross a
    threshold against a one-or-two-pixel measurement. The exaggeration is stated at the
    test, and the per-call-site arithmetic is in the `CaptureRegion` JSDoc.
  - _`captureScale` never validates `imageWidth`, so scale 0 is reachable._ Not
    reachable, and the stated mechanism was wrong. The defence is `bottom < 0`, not the
    length of `data` — with `width === 0` the coordinate arithmetic yields `NaN`, a
    `NaN` never compares less than the initial `top`, and the function reports "nothing
    here" before any threshold is consulted. The pre-existing zero-sized test passes an
    EMPTY buffer, so it could not tell the two defences apart; a test carrying real ink
    now does.
  - _A rejection inside a `waitForCanvasPixels` poll aborts the poll instead of
    retrying._ True in mechanism, unreachable at the only poll call site —
    `pen-types.spec.ts` builds its clip's width and height from module constants. The
    JSDoc now states which of `null` and a rejection is which.
  - _The Photopea oracle's JSDoc claimed neither check is reachable without the file
    opening._ The comment was wrong, not the code, and it is corrected in place:
    `getByText` matches regardless of visibility and `not.toHaveCount(0)` is a count,
    so a HIDDEN recent-files row satisfies the name check exactly as a visible one
    would. The canvas-backing-store check is the load-bearing one. Both share the blind
    spot, and the spec is `test.skip`ped, so neither is a proof.

  What makes this worth recording rather than deleting: **four of five defects found in
  that review were defects in the CLAIMS, and a green suite could not tell.** The code was
  correct and every gate was passing in every one of them. A test suite that only fails
  on behaviour will not find this class, and a comment that over-credits what an
  assertion proves is invisible to `tsc`, to `eslint` and to a passing run.
