# Frequency separation, wavelet denoise and Anscombe foundations

Work items PEWORK-104 (additive frequency separation) and the first slice of PEWORK-110 / PEWORK-167 (denoiser
foundations). Written 2026-12-09 against `main` at `401237e16`.

**Status: dependency-free CPU reference utilities. Nothing in the app imports them.** There is no UI, store, history,
Develop-graph, tiling or GPU work here; the tickets' acceptance criteria that depend on those (undo, persistence,
tile-versus-monolithic agreement, cancellation, resource budgets) are **not** met by this slice.

| Module                                                                    | Tests                                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`src/util/frequency-separation.ts`](../src/util/frequency-separation.ts) | [`frequency-separation.test.ts`](../src/util/__tests__/frequency-separation.test.ts) |
| [`src/util/wavelet-denoise.ts`](../src/util/wavelet-denoise.ts)           | [`wavelet-denoise.test.ts`](../src/util/__tests__/wavelet-denoise.test.ts)           |
| [`src/util/anscombe.ts`](../src/util/anscombe.ts)                         | [`anscombe.test.ts`](../src/util/__tests__/anscombe.test.ts)                         |

The header comment of each module is the precise contract; this page is the map and the list of what is missing.

## Covered

- **Two-band additive separation.** `low` = separable Gaussian of the source (radius is the Gaussian sigma in pixels,
  taps out to `ceil(5 sigma)`, renormalised, `clamp` or `mirror` borders); `high = source - low`, signed and never
  clamped. `gaussianHalo` gives the exact dependency apron. `recombineFrequencies` returns `low + high` after an
  optional per-band edit hook that receives copies, so stored bands are never mutated.
- **What "exact" means.** Real arithmetic: exact by definition. Float storage: both bands are Float32, reconstruction
  error is at most about 2^-24 of the residual's magnitude (tested below 1e-6 on unit-range data). It is **not** a
  bit-exact claim, in line with the PEWORK-104 acceptance text. The 8-bit path (`separateRgba8`) rounds the low band to
  bytes and stores `source - low + 128`, which is byte-exact for every sample whose residual is in [-128, 127]; the rest
  are clipped and lose exactly the excess (`clipped`, `maxClipError` report it). `encodeSignedBand8` /
  `decodeSignedBand8` are the same offset-128 helper for an arbitrary float band, with rounding loss up to 0.5.
- **Edge-stopping stationary wavelet transform.** A-trous B3-spline, N levels, `residual + sum(details)` reconstructs
  perfectly to float rounding for any smoother, so the optional bilateral variant (`edgeSigma`, weights from the
  all-channel distance of the current level) keeps perfect reconstruction. `swtNoiseGain` derives each band's noise
  gain from the kernels; `swtHalo` gives the linear halo.
- **Per-band soft thresholding.** BayesShrink (default) or universal, per channel and level, from a given or MAD-estimated
  noise sigma; `strength` scales the thresholds and `0` returns the source untouched. `swtDenoiseRgba8` wraps it for
  8-bit RGBA with alpha copied through.
- **Anscombe / generalized Anscombe.** Forward transform, exact algebraic inverse `alpha * D^2 / 4 - 3 alpha / 8 -
sigma^2 / alpha + mu` (not `D^2 / (4 alpha)`; a test pins the difference for `alpha != 1`), domain clip, array helpers,
  and the closed-form approximation of the unbiased inverse for the pure Poisson case (`sigma = 0`).
- **Poisson-Gaussian noise estimator.** Plane-fit residual variance on non-overlapping patches, mean bins, robust bin
  statistics with outlier-patch rejection, least-squares fit of `variance = alpha (mean - mu) + sigma^2`.

## Measured (tests and one probe, seeded)

- Separation reconstructs random 1/3/4-channel images to under 1e-6 over radii 0 to 12 and both border modes; the
  8-bit path is byte-exact when nothing clips and off by exactly the clipped excess when it does.
- SWT reconstructs to under 1e-6 (unit range) for 1 to 6 levels, both borders, linear and edge-stopping, including
  images smaller than the kernel support. A constant image gives zero details and is returned unchanged.
- Pure Gaussian noise denoised with the true sigma and 3 levels falls to within 10% of the variance predicted by the
  residual kernel's energy (the test averages 8 seeds of 256x256; a separate seed-5 probe gave 0.00379 against the
  predicted 0.00364 of the input variance).
- Step edge with noise: flat-region error below half the input noise, the step keeps 0.58 to 0.62 of its 0.6 height, and
  the two pixels beside the edge stay within 1.2 noise sigma of their plateau. That test uses the `universal` threshold
  with `edgeSigma = 3 sigma`; the default BayesShrink setting on the same image was not tuned or claimed.
- Generalised Anscombe stabilises Poisson-Gaussian data to std 0.93 to 1.07 at means 8, 30 and 120 for
  `alpha = 2, sigma = 2, mu = 3`. The closed-form inverse of the mean stabilised value is within 2% of the true Poisson
  mean at means 3, 10 and 30 and closer than the algebraic inverse, by Monte Carlo.
- The estimator recovers the gain and the noise-level curve `sqrt(alpha (m - mu) + sigma^2)` within 10% on synthetic
  gradients (including a known `mu` and a quarter of the image textured). In a seed-5 probe with true
  `alpha = 2, sigma = 3` it returned `alpha` 2.01 and `sigma` 2.31: **the read-noise term alone is poorly conditioned
  and was 23% low there**, while the predicted noise std stayed within 3% at means 30 to 200. Use the curve, not `sigma`
  in isolation.

## Not covered

- Wiener, TV-RL or any deconvolution tier; chroma blotch pyramids; PSF synthesis; boundary extrapolation and
  overlap-discard (PEWORK-167 sections 3.3, 4.x).
- A statistically unbiased inverse for `sigma > 0`; the algebraic inverse of a denoised value is biased low at small
  counts and the closed form exists only for `sigma = 0`. No calibration from real photographs.
- Three-band or telescoping separation, log-quotient separation, and retouch interop on signed bands (sections 5.1, 5.3).
- Signal-dependent thresholds, level-adaptive edge sigma (`edgeSigma` is a caller-chosen constant), and noise-gain
  correction for the edge-stopping transform (the linear gains are used as an approximation).
- Premultiplied or alpha-weighted treatment: RGB is blurred as straight colour, transparent pixels included.
- Tiling, shared per-image noise parameters across tiles, progress/cancel, history, persistence, GPU, and every
  Develop-graph, tool-capability and cache requirement of PEWORK-104 and PEWORK-110. The edge-stopping transform costs
  25 taps per pixel and level in plain JavaScript; no throughput or memory budget has been measured.
- Photoshop equivalence: no Adobe page was read, so no claim is made that `radius` or the thresholds match any
  Photoshop control.
