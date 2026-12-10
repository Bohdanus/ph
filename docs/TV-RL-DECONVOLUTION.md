# TV-regularised Richardson-Lucy deconvolution experiment (PEWORK-106, slice 25E)

Work item PEWORK-106 (PH-25), slice 25E. Written 2026-12-10 against the landed 25A/25B modules
([`WIENER-DECONVOLUTION.md`](WIENER-DECONVOLUTION.md)).

**Status: dependency-free CPU experiment. Nothing in the app imports it.** No UI, store, history, tiling, GPU or
Develop-graph work.

| Module                                                                  | Tests                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [`src/util/tv-rl-deconvolution.ts`](../src/util/tv-rl-deconvolution.ts) | [`tv-rl-deconvolution.test.ts`](../src/util/__tests__/tv-rl-deconvolution.test.ts) |

It reuses, and does not duplicate, `psf.ts` (PSF contract, origin `floor(size / 2)`), `convolve2d.ts` (direct
convolution and correlation with the boundary models) and the conventions of the Wiener reference (`FloatImage`,
`alphaChannel`, `strength` 0 bypass, `nonFinite` policy, `AbortSignal`, typed errors, work guard before allocation). The
module header is the precise contract; this page is the map, the halo derivation, the measured comparison and the
recommendation.

## Formulation

Observation `y = H x + n`, `H` the convolution by the normalised PSF, `H^T` the correlation with the same kernel
(equivalently convolution with `flipPsf`). Multiplicative one-step-late update of Dey et al. (2006):

```
x <- x / (1 - lambda * div( grad x / |grad x|_eps )) * ( H^T( m * y / (H x) ) / H^T m )
```

`m` is the 0/1 data mask (saturation), `|grad x|_eps = sqrt(gx^2 + gy^2 + eps^2)`, gradient a forward difference and
divergence the matching backward difference (zero-flux edge; wrap for `periodic`). `lambda` is dimensionless (the
divergence of a unit vector field), `lambda = 0` is plain masked Richardson-Lucy. Defaults: 30 iterations,
`lambda = 0.002`, `tolerance = 1e-5` (relative update), `tvEpsilon = 1e-3`.

## Conventions and decisions

- **Positivity and signed data.** RL is multiplicative: zero stays zero and negative values are meaningless, so
  positivity is not applied to the caller's numbers blindly. The caller declares `signalRange = [lo, hi]`
  (default `[0, 1]`); working data is `v - lo` (a declared constant, so identical for every tile) and `lo` is added back
  at the end. A sample below `lo` throws `signed-input`; it is never clipped. Above `hi` is legal; `hi` only fixes the
  scale `span = hi - lo` for the relative epsilons. Offset-and-restore works (`signalRange: [-1, 1]` restores signed
  data, tested) but RL is not shift-invariant, so a large offset weakens the restoration: linear non-negative data is
  the intended input. Data and iterates are floored at `positivityFloor * span` (`1e-6`), so an exact input zero leaves
  as about that floor.
- **Epsilons.** Divisor `max(H x, ratioFloor * span)`; `|grad|_eps` with `tvEpsilon * span` (must be `> 0`); the TV
  denominator `1 - lambda * div` is clamped to at least `0.1` and clamps are counted (`clampedDenominators`).
- **Saturation mask.** Input samples `>= saturationLevel` are excluded from the data term. `saturationDilation: 'psf'`
  (default) also excludes every observed sample whose PSF footprint contains a clipped sample. The numerator is
  normalised by `H^T m` (missing-data RL); where `H^T m < 1e-3` only TV acts, so the clipped core keeps its input level.
  Per channel.
- **Boundary.** `H` and `H^T` use the `convolve2d` boundary model (`reflect` default). The correlation with the same
  boundary is the exact adjoint for `periodic` and `zero` and the usual approximation for `reflect` / `replicate`; the
  tests measured no residual or objective increase for `reflect`, `periodic` and `zero` over the first 30 iterations.
- **Stability.** Every iteration records the masked RMS residual and the objective (Poisson I-divergence plus
  `lambda * smoothed TV`), `iterations + 1` entries each, so at most 501 (`MAX_ITERATIONS = 500`). Stop reasons:
  `max-iterations`, `converged` (relative update under `tolerance`), `diverged`, `bypass`. A candidate that is
  non-finite or beyond `1e4 * max(span, max data)` is discarded; an accepted iterate whose residual exceeds
  `divergenceFactor` (10) times the initial residual is rolled back. Either way status is `diverged` and the last finite
  iterate is returned: output is never NaN.
- **Budget and cancellation.** `maxWork` (default 2^31 multiply-adds) is charged from sizes alone,
  `channels * (2 * iterations + 2) * width * height * kernel area`, before any buffer exists (allocation-spy test). An
  `AbortSignal` is polled before start, between channels and at the top of every iteration.
- **`strength` 0** is an exact copy with status `bypass`, no scan, no budget check, NaNs untouched; options and PSF are
  still validated. Deterministic, bit-identical repeated runs.

## Dependency support (halo for tiling)

Let `r` be the PSF radius (`tvRlPsfRadius`: largest tap offset from the origin on any side). One iteration at pixel `p`
reads `x_k` at:

- **Data term, distance `2r`.** `H x` is needed at every `q` within `r` of `p` (this is `H^T` of the ratio), and each
  `(H x)(q)` reads `x` within `r` of `q`. The data term applies `H` and then `H^T`, so it reaches `2r`, not `r`.
- **TV term, distance 1.** The forward gradient at `p` and at its backward neighbours (the divergence) reads `x` within
  Chebyshev distance 1.
- `y` and the saturation mask are fixed fields read within the same `2r` (the mask is a function of `y` within `r` of `q`
  at `q` within `r` of `p`), so they add nothing beyond the data-term reach.

So one iteration widens the support by `max(2r, 1)` per side and K iterations need

```
tvRlHalo(K, r) = K * max(2r, 1)
```

pixels per side to reproduce the whole-image result exactly. The ticket's `K * (r + 1)` is a lower bound
(`tvRlHaloLowerBound`): equal for `r <= 1`, too small for `r >= 2`. The tests prove both claims by an influence
experiment (a perturbation reaches exactly `K * max(2r, 1)` pixels and not one further, while a pixel beyond `K * (r + 1)`
still changes the target for a 5x5 box PSF) and by a bit-exact tile test (a tile with a `tvRlHalo` margin reproduces the
whole-image core; one pixel less does not).

Conditions for that equality: a fixed iteration count with `tolerance: 0` and no divergence rollback, because the
relative-update stop and the residual-growth rollback are global reductions that couple all pixels; and the tile edge at
a real image border must use the same boundary model as the whole image.

What it costs: the default 30 iterations with the 13x13 Gaussian (`sigma` 1.5, `r = 6`) need a halo of 360 pixels per
side. A 1024-pixel core tile becomes 1744 x 1744, i.e. 2.9x the pixels, and a 64 x 64 test image is smaller than one halo.
Wiener's padding is `max(8, 2r)`. This is the largest structural disadvantage found.

## Measured comparison (tests assert looser bounds than these)

Fixtures and settings: seeded 64 x 64 texture of the Wiener tests clamped at `>= 0.02` (so it is a valid RL signal; the
Wiener numbers in `WIENER-DECONVOLUTION.md` use the unclamped texture and differ slightly), a piecewise-constant
"blocks" scene (three bands plus a dark rectangle, 0.2 / 0.8 / 0.4 / 0.5), Gaussian PSF `sigma` 1.5 (13 x 13), reflect
boundary, additive Gaussian noise of the stated sigma (floored at `1e-3`), peak 1. Wiener uses an ORACLE `K`: the best of
`{1e-1, 3e-2, 1e-2, 3e-3, 1e-3, 3e-4, 1e-4}` chosen with the ground truth, which a product cannot do. TV-RL
columns are fixed settings, not oracle-selected.

RMSE against the truth (PSNR in dB in brackets):

| Scene   | Noise | Blurred input | Wiener, oracle K | TV-RL 30 it, lambda 0.002 (default) | RL 100 it, lambda 0 | TV-RL 100 it, lambda 0.002 | TV-RL 100 it, lambda 0.01 |
| ------- | ----- | ------------- | ---------------- | ----------------------------------- | ------------------- | -------------------------- | ------------------------- |
| texture | 0     | 0.1192 (18.5) | 0.0225 (32.9)    | 0.0961 (20.3)                       | 0.0694 (23.2)       | 0.0908 (20.8)              | not run                   |
| texture | 0.01  | 0.1198 (18.4) | 0.0632 (24.0)    | 0.0972 (20.3)                       | 0.0754 (22.5)       | 0.0924 (20.7)              | not run                   |
| texture | 0.03  | 0.1235 (18.2) | 0.0985 (20.1)    | 0.1036 (19.7)                       | 0.1080 (19.3)       | 0.1026 (19.8)              | not run                   |
| blocks  | 0     | 0.0559 (25.1) | 0.0294 (30.7)    | 0.0379 (28.4)                       | not run             | not run                    | 0.0160 (35.9)             |
| blocks  | 0.01  | 0.0567 (24.9) | 0.0444 (27.1)    | 0.0390 (28.2)                       | not run             | not run                    | 0.0176 (35.1)             |
| blocks  | 0.03  | 0.0632 (24.0) | 0.0548 (25.2)    | 0.0513 (25.8)                       | not run             | not run                    | 0.0267 (31.5)             |

The oracle `K` was 1e-4, 3e-3 and 1e-2 for the texture and 1e-4, 1e-2 and 3e-2 for the blocks at noise 0, 0.01 and
0.03. For reference, `K = 1e-5` gives 0.0198 (texture, noise-free) and 0.0250 (blocks, noise-free), and a fixed
`K = 1e-3` is 0.0330 / 0.0695 / 0.1841 on the texture at the three noise levels.

Reading: on natural-like texture the oracle Wiener is more accurate than every TV-RL setting tried at every noise level
(3.1x to 4.3x noise-free, depending on the TV-RL setting; 1.2x at 0.01 and 1.04x at 0.03 against the best TV-RL setting, 1.5x and 1.05x against the default); TV-RL converges slowly (plain RL needs 100 iterations for
0.0694) and the TV term costs accuracy on genuine fine texture (RL 60 it 0.0800, TV-RL 60 it 0.0927 noise-free). On
piecewise-constant content TV-RL with `lambda 0.01` and 100 iterations beats the oracle Wiener 1.8x to 2.5x in RMSE and
by 5 to 8 dB in PSNR at every noise level. TV-RL with a fixed `lambda` therefore trades texture for edges and flats;
Wiener does not.

- **Ringing** (blurred step 0.2 to 0.8, over/undershoot in signal units): Wiener `K = 1e-3` 0.049, `K = 1e-4` 0.061,
  plain RL 100 it 0.060, TV-RL default 0.032, TV-RL 100 it 0.017.
- **Noise gain** (white noise of sigma 0.03 on a flat 0.5 field, RMS deviation after restoration): input 0.030, TV-RL
  default 0.028, plain RL 0.052, Wiener `K = 1e-2` 0.057, `K = 1e-3` 0.175. TV-RL does not amplify noise on flat
  regions; on the noisy blocks scene (flat-region RMS error, input 0.031) plain RL 100 it reaches 0.082, TV-RL (lambda 0.01) 0.021.
- **Saturated highlight** (radiance 3.0 disc on 0.3, blurred then clipped to 1, RMSE against the clipped truth): clipped
  blur 0.0922, Wiener `K = 1e-3` 0.2197 (the failure case), TV-RL with `saturationLevel 0.999` and PSF dilation 0.0893
  (30 it) / 0.0852 (100 it), maximum 1.002. So the mask removes the Wiener failure, but the result is only about 3 to 8%
  better than doing nothing, because the dilated mask leaves the clipped core unconstrained and it keeps its clipped
  level; no highlight is recovered. Without a mask plain RL treats clips as data: 0.1264, maximum 1.37. With an
  un-dilated mask (`saturationDilation: 'none'`) the unobserved core runs away (maximum 4.64 after 30 iterations, 0.35
  RMSE): nothing bounds it from above, which is why the default dilates.
- **Wrong PSF** (truth `sigma` 1.5, texture, noise-free; TV-RL 30 it / Wiener `K = 1e-3`, blurred input 0.1192):
  assumed sigma 0.8 0.1083 / 0.1063, 1.0 0.1010 / 0.0955, 1.5 0.0961 / 0.0330, 2.0 0.1159 / 0.1190, 3.0 0.1311 / 0.5481.
  Both degrade when the PSF is wrong, but TV-RL is far more benign for a PSF too large (10% worse than doing nothing
  versus 4.6x worse for Wiener) and finite throughout; with the correct PSF Wiener is better. A bad PSF is still not
  safe.
- **Monotonicity.** For `reflect`, `periodic` and `zero` boundaries, `lambda` 0 and 0.002, the residual and the objective
  never increased over 30 noise-free iterations; the residual fell about 4x to 7x.
- **Divergence guard.** `lambda` 0.5 keeps at most one update; 1000 and 1e30 keep none (the input is returned
  unchanged); a hair-trigger `divergenceFactor` of 1.0001 with `lambda` 0.05 rolls the first update back. Status
  `diverged`, finite output.
- **Speed (single Node thread, vitest, direct convolution, not a benchmark).** 64 x 64 x 1 channel, 13 x 13 kernel:
  about 0.15 to 0.25 s for 30 iterations and 0.5 to 0.9 s for 100. Cost is O(iterations * pixels * kernel area).

## Recommendation: REJECT for now as the 25D candidate; keep as a reference

Gates applied to this candidate (the ticket rule is that iteration count alone is not success and a candidate failing
its quality gates is rejected):

| Gate                                             | Result                                                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Finite, positive, never NaN, bounded work, abort | Pass (tested).                                                                                                              |
| Stability / divergence control                   | Pass (guard, rollback, monotone first iterations).                                                                          |
| Beats Wiener on textured content at equal noise  | FAIL at all three noise levels against an oracle-K Wiener; the gap is large noise-free and small at noise 0.03.             |
| Beats Wiener on piecewise-constant content       | Pass (about 2x RMSE), but needs a hand-picked `lambda` of 0.01 and 100 iterations.                                          |
| Saturated highlights                             | Partial: removes the Wiener failure (0.09 versus 0.22) but does not recover anything beyond the clipped input.              |
| Tileable at a practical halo                     | FAIL: halo 360 px per side at the default settings (`K * 2r`), 2.9x pixels on a 1024 tile; iterative, not one pass.         |
| Cost on real devices                             | Not measured; direct O(kernel area) convolution and 60 plus passes are too slow for interactive use as written.             |
| Parameter robustness (no hand tuning)            | FAIL: `lambda` and the iteration count decide whether it helps or hurts (0.002 hurts noise-free texture, 0.01 wins blocks). |

Verdict: **REJECT for now** as the engine for product wiring (25D). It is not a better general sharpener than the
Wiener reference on photographic-like texture, its tile halo is an order of magnitude larger, and it needs per-image
parameters. **ACCEPT only as a retained experiment**: it is the one measured option that fixes the clipped-highlight
failure and the edge ringing, and it is the natural second method to compare against once a faster operator exists. It
should be reconsidered only if all of these change: an FFT-based `H` / `H^T` (the cost), an adaptive or edge-aware
`lambda` and iteration rule (the robustness), and fewer iterations or an accelerated variant so the halo becomes
manageable.

## Not done

- **Tiled execution.** Only the halo formula and a test that a tile with that margin equals the whole-image core. No tile
  scheduler, no seams handling beyond that, no memory planning.
- **GPU** and any FFT-based iteration; **product wiring (25D)**: no operation, history, undo, store, worker or UI.
- **Performance on real devices.** The timings above are one Node thread on a 64 x 64 image; no phone or tablet, no large
  image, no worker, no memory measurement.
- **Automatic `lambda`, iteration count or stopping rule**, noise estimation, Poisson-Gaussian noise weighting, chroma-aware
  or cross-channel regularisation, premultiplied alpha, colour-space handling.
- **Highlight reconstruction.** The mask only stops clipped samples from corrupting the fit; it does not recover them.
- **Blind or spatially varying PSFs**, PSF estimation.
- **Adobe or other primary-source research** on Photoshop Smart Sharpen or Shake Reduction. Nothing here claims to match
  Photoshop; the formulation follows the published Dey et al. TV-RL update and was not verified against the paper in this
  slice beyond the update and the boundary conventions stated above.
