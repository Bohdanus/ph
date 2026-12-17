# Content-Aware Fill: generalized PatchMatch reference brief

Status: **prototype reference, not wired into any tool, store or worker.** This brief is the
output of backlog item PEWORK-192 (plan key PH-33-S05). It records what the reference
implements, the decisions taken, and what is still open. It is not a product contract and makes
no claim about what Photoshop's Content-Aware Fill does internally.

- Code: `src/util/content-aware-fill.ts`
- Tests: `src/util/__tests__/content-aware-fill.test.ts`
- Not done here: UI, sampling-brush tool, preview/Apply flow, history record, cancel, worker
  offload, GPU path, neural inpainting (a separate optional card), the frozen quality corpus.

## What exists

`fillContentAware(image, hole, options)` fills the non-zero pixels of `hole` in an RGBA 8-bit
buffer and returns a fresh buffer, the finest-level NNF and per-level statistics.

| Capability                  | Where                                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------- |
| Search space                | state (cx, cy, theta, scale, mirror); `allowRotation`, `allowScale`, `allowMirror`, off by default |
| Pure translation by default | integer centres, theta 0, scale 1, no interpolation; transformed taps are bilinear                 |
| Sampling area               | `include`, `exclude` (exclusion wins), `samplingMargin` around the hole                            |
| Refusals                    | `CafError` codes `invalid-input`, `too-large`, `empty-sampling-area`                               |
| Coarse-to-fine pyramid      | `levels` (auto-limited), box-filtered Oklab, conservative hole and source masks                    |
| Voting                      | Wexler-style weighted mean per hole pixel, sigma^2 = 75th percentile of patch distances            |
| Determinism                 | 32-bit PCG (`Pcg32`), raster scan (reversed on odd sweeps), seed mixed with level index            |
| Diagnostics                 | `levels[]`: initial / search / final energy, distance evaluations per pixel per iteration          |

## Decisions

1. **Do not fork PH-18.** No translation PatchMatch exists in `src` on this base (a grep for
   patchmatch / nnf finds nothing), so this file carries its own translation path as the special
   case of the generalized one. When PH-18 lands, the translation baseline should be compared
   against it and the duplicate removed.
2. **Distance** is Oklab with unit weights: `dL^2 + da^2 + db^2 + dAlpha^2`, averaged over the
   counted target pixels. Hole pixels inside a patch weigh `holeWeight` (default 0), so a patch on
   the fill boundary compares known pixels only; a patch with no known pixel compares the current
   estimates instead.
3. **Admissibility is conservative.** A source state is admissible only if the integer bounding
   box of its footprint (plus one pixel for bilinear taps) lies in the image and contains no
   excluded, hole or non-included pixel. Consequence: values used for voting can never come from
   outside the sampling area, at the price of rejecting some transformed patches that would have
   been legal. The test "never reads an excluded or hole pixel with positive bilinear weight"
   re-derives the finest-level voting taps from the returned NNF and requires zero leaks.
4. **Default sampling area** is the whole image minus the hole (and `samplingMargin`, default 0).
   An empty area, or an image where no source patch fits, is a thrown `CafError`, not a silent
   no-op. The patch radius shrinks (down to 0) until one source patch fits.
5. **Translation stays reachable, but only partly.** With transforms on, half of the random
   initial states and one extra candidate per random-search radius are pure translations. Without
   this the search drifted to fractional transforms and lost the exact answer on a periodic texture
   (a first version measured a mean error of about 67 grey levels there, against 0 for translation
   only). The remedy is partial: on the same 64x64 period-8 texture a 12x14 hole is rebuilt within
   about 2 grey levels for 12 of 12 seeds tried, but with a 16x16 hole 4 of 12 seeds end 11 to 15
   grey levels off with rotation, scale and mirror on (the other 8 are still 2 to 4 off), and a
   24x24 hole in a 96x96 copy ends 14 to 19 off on every seed tried, while the translation-only
   search is exact (mean error 0) in all of these. Turn the transforms on only when the source
   needs them.
6. **Bounded memory and size.** `CAF_BYTES_PER_PIXEL` (96) is arithmetic over the typed arrays
   allocated, not a heap measurement. Sources above `CAF_MAX_PIXELS` (2,097,152) throw `too-large`.
   Both numbers are placeholders.
7. **Cross-engine exactness is not promised** (Math.exp, pow, cbrt, sin, cos), only repeatability
   on one engine. Replay stores the accepted result as content.

## Search-space cost

Translation is 2 degrees of freedom, rotation and scale add 2, mirror is a flag. Every random
search step evaluates one candidate (two when rotation or scale is on); propagation adds up to
two. `levels[].distanceEvaluations` and `evaluationsPerPixelPerIteration` report the measured
count of the search sweeps only (candidates the admissibility test rejects are not counted); the
energy passes that produce `initialEnergy`, the vote weights and `finalEnergy` are diagnostics and
are excluded, so the figure does not depend on the iteration count. The tests bound it on a 3x3
image and pin the exact counts of the 72x72 regression runs below; no performance figure is
promised.

## Regression pins

The Wexler vote weight (`exp(-D / (2 sigma^2))`, sigma^2 the 75th percentile of D, floored at
1e-6), the halving random-search radius starting at the image size and the `holeWeight` rule are
contract but have no closed-form expectation on a noise image. The suite therefore pins the exact
evaluation counts and final energies of two recorded runs (72x72 noise, 24x24 hole, defaults and
`holeWeight` 0.5). The figures were recorded on one engine (Node/V8); a deliberate change to the
kernel means re-recording them.

## Open questions

- Whether transformed search beats translation-only on a frozen repetitive-texture corpus is
  **not measured here**. The tests show that translation is reachable for one hole size, that the
  translation-only search is exact on a larger hole where the transform search is not (Decision 5),
  and that mirror recovers a mirrored source in one synthetic case. The corpus is step D.
- Output as a new layer or in place, preview budget, cancel, large-ROI downgrade and the fallback
  to PH-18 are workspace decisions, not made here.
- Peak memory and time on real photographs are unmeasured. Boundary blending (Poisson or
  gradient-domain) is not implemented; the fill is the raw vote.
