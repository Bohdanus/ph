# PSF contract, Fourier oracles and Wiener deconvolution reference

Work item PEWORK-106 (PH-25), slices 25A (PSF contract and direct/Fourier oracles), 25B (one global Wiener
reference) and 25C (a bounded tiled inverse, PEWORK-1043, measured against 25B). Written 2026-12-09 against `main` at
`99c564238`; 25C added 2026-12-18.

**Status: dependency-free CPU reference utilities. Nothing in the app imports them.** There is no UI, store, history,
GPU or Develop-graph work here.

| Module                                                                    | Tests                                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`src/util/psf.ts`](../src/util/psf.ts)                                   | [`psf.test.ts`](../src/util/__tests__/psf.test.ts)                                   |
| [`src/util/convolve2d.ts`](../src/util/convolve2d.ts)                     | [`convolve2d.test.ts`](../src/util/__tests__/convolve2d.test.ts)                     |
| [`src/util/fft2d.ts`](../src/util/fft2d.ts)                               | [`fft2d.test.ts`](../src/util/__tests__/fft2d.test.ts)                               |
| [`src/util/wiener-deconvolution.ts`](../src/util/wiener-deconvolution.ts) | [`wiener-deconvolution.test.ts`](../src/util/__tests__/wiener-deconvolution.test.ts) |
| [`src/util/wiener-tiled-inverse.ts`](../src/util/wiener-tiled-inverse.ts) | [`wiener-tiled-inverse.test.ts`](../src/util/__tests__/wiener-tiled-inverse.test.ts) |

The header comment of each module is the precise contract; this page is the map, the conventions in one place, the
measured numbers and the list of what is missing.

## Conventions (one place, used by every module)

- **PSF.** Row-major Float32 `width x height`, non-negative, sum 1 (tolerance `1e-4`). One tap is one source pixel; all
  lengths (Gaussian sigma, disc radius, motion length) are in image pixels. The origin (offset zero) is tap
  `(floor(width / 2), floor(height / 2))`; x right, y down. Generators emit odd sizes only. Even user kernels are
  accepted with that half-pixel-biased origin, or rejected with `requireOdd`.
- **Convolution versus correlation.** Convolution is `y(p) = sum_d k(d) x(p - d)` (the blur model; a tap at offset `d0`
  moves content by `+d0`). Correlation is `y(p) = sum_d k(d) x(p + d)` (the adjoint). Correlation with `k` equals
  convolution with `flipPsf(k)`; an even side grows by one on flipping because the mirrored support does not fit.
  In the Fourier domain the flip is `conj(H)`; the Wiener filter uses it.
- **Images.** Interleaved Float32 `FloatImage` (`width`, `height`, `channels`, `data`), linear unclamped reals. Alpha is
  never special in `convolve2d` / `fft2d` (the caller lists `passthroughChannels`); the Wiener reference takes an
  explicit `alphaChannel` and copies it bit-exactly. Straight alpha only.
- **Boundaries** (`convolve2d.ts`): `periodic` (what the DFT computes), `replicate`, `reflect` (half-sample symmetric,
  edge repeated, period 2n), `zero`. Any offset is defined, so a kernel larger than the image is legal in the direct
  oracle (periodic folds).
- **FFT.** Forward is unnormalised; the inverse carries the single `1 / (width * height)`. Radix-2 for powers of two,
  Bluestein for other lengths. Kernel placed with its origin at frequency-domain sample (0, 0), colliding taps summed,
  so a kernel larger than the image is supported in `circularConvolve2d` and equals the periodic direct sum (folded).
  Limit: 2^26 points.

## Wiener reference contract

`W = conj(H) / (|H|^2 + K)` with a single constant `K = noiseVariance / signalVariance` (`noiseToSignal`, default
`0.01`; `noiseToSignalRatio` helper). That assumes white noise and a flat signal spectrum, which is crude for natural
images and is the documented simplification; a spectrum-aware Wiener or TV-regularised RL is later work.

- **DC.** The channel mean of the padded grid is removed before the transform and added back, so the zero-frequency
  gain is exactly 1 and a constant image is reproduced exactly (a literal `W` would apply `1 / (1 + K)`).
- **`strength`** in [0, 1] linearly blends the restoration with the source. 0 is an exact identity bypass (copy of the
  source, status `bypass`, no transform, no budget check, NaNs untouched). It is not a K scaling.
- **Boundary.** The image is extended by `padding` pixels per side (default `max(8, 2 * PSF half-extent)`) using
  `boundary` (default `reflect`), rounded up to a power-of-two grid, filtered, and cropped. The extension should match what
  the blur saw. The Wiener kernel is not compactly supported, so a small residual still leaks across the border.
- **Guards, all typed `DeconvolutionError` codes:** `invalid-image`, `invalid-psf`, `invalid-option`,
  `kernel-too-large` (PSF larger than the image), `work-budget-exceeded` (padded grid over `maxPaddedPixels`, default
  2^24, capped at the FFT limit; decided from sizes alone, before any padded buffer is allocated, test-proved with an
  allocation spy), `non-finite-input` (default) or `nonFinite: 'sanitize'` (channel mean substituted, counted),
  `non-finite-output`, `aborted` (`AbortSignal` polled before the OTF, between channels and before every FFT line).
- **Determinism.** No randomness or timing; repeated runs are bit-identical.
- **Metrics.** `paddedWidth`, `paddedHeight`, `padding`, `noiseToSignal` used, `strength`, `boundary`, `maxFilterGain`
  (at most `1 / (2 sqrt(K))`), `channelsProcessed`, `nonFiniteSamples`.

## Measured numbers (the tests assert looser bounds than these)

Seeded 64x64 texture (smooth sinusoids plus 40 blobs), Gaussian PSF sigma 1.5 (13x13), reflect-boundary blur, no noise,
reflect extension, peak 1:

| K    | PSNR blurred -> restored | RMSE blurred -> restored |
| ---- | ------------------------ | ------------------------ |
| 1e-2 | 18.47 -> 22.16 dB        | 0.1192 -> 0.0779         |
| 1e-3 | 18.47 -> 29.62 dB        | 0.1192 -> 0.0330         |
| 1e-4 | 18.47 -> 32.95 dB        | 0.1192 -> 0.0225         |
| 1e-5 | 18.47 -> 34.05 dB        | 0.1192 -> 0.0198         |

The test asserts at K = 1e-4 a gain over 10 dB (measured +14.5 dB) and RMSE under a quarter of the blurred RMSE.

- **Wraparound.** Blurred step (0.2 | 0.8, step at x = 8 of 64), K = 1e-3, max absolute error on the opposite (right)
  border columns 56..63, where the truth is flat: padded `7.5e-5`, naive circular (padding 0, periodic) `0.998`. Near
  the step, columns 0..3: padded `8.7e-3`. A zero extension of a non-zero scene is more than 5x worse than reflect there.
- **Ringing.** Step 0.2 -> 0.8 (height 0.6) blurred by sigma 1.5, restored over/undershoot: K = 1e-5 0.061, 1e-4 0.061,
  1e-3 0.049 (8.1% of the step; the test bound is 10%), 1e-2 0.037, 1e-1 none (and no improvement either).
- **Noise gain** (RMS output / RMS input on pure white noise, sigma 0.01, Wiener is linear): K = 1e-5 59.5, 1e-4 18.6,
  1e-3 5.98, 1e-2 1.93, 1e-1 0.57. Strictly decreasing in K, asserted.
- **Wrong PSF** (truth sigma 1.5, K = 1e-3, RMSE against truth; blurred RMSE 0.1209): assumed sigma 0.7 0.1116, 1.0
  0.0971, 1.5 0.0355, 2.0 0.1214, 3.0 0.5523. Error grows with the mismatch on both sides, output stays finite and
  within |v| < 5 (measured extremes about -1.4 and 2.6); a PSF 33% too wide is already as bad as doing nothing, and
  sigma 3 is far worse than the blurred input. A bad PSF is not safe; K bounds noise gain, not model error.
- **PSFs with spectral nulls (motion, disc).** With an exactly circular model and K = 1e-6 the filter recovers a
  texture to RMSE 0.0038 (motion 7 px at 30 degrees) and 0.0028 (disc radius 2.5). On a finite image blurred with a
  reflect boundary the same filter is worse at small K than at moderate K, because the cropped extension is not
  the exact circular model and the gain `1 / (2 sqrt(K))` amplifies that mismatch where `|H|` is small: motion RMSE
  at K = 1e-2 / 1e-3 / 1e-4 / 1e-5 is 0.107 / 0.198 / 0.447 / 0.929 against 0.146 blurred. K must be tuned per PSF; this
  reference does not pick it.
- **Saturated highlight.** Radiance 3.0 disc on 0.3, blurred then clipped to 1 (sensor clipping), K = 1e-3: restored
  samples reach about 1.96 and -0.36 and the RMSE against the clipped truth is 0.22, worse than the clipped blur
  (0.09), because clipping violates the linear model. Output is finite and bounded; `clampRange` contains it but does
  not fix it. Highlight-aware handling is not done.
- **Impulse.** Blurred 1-pixel impulse, K = 1e-4: peak 0.33 (blurred 0.07) at the correct pixel. With an asymmetric
  off-centre PSF the peak is restored at the true position and the flipped kernel does not recover it.

## Tiled inverse (25C): bounded approximation, domain and measured seams

**Status: CPU-only bounded approximation, PEWORK-1043. Not wired anywhere; the GPU port and any UI are later slices.**
The contract (refusal codes, option list, poll points) is the header of `wiener-tiled-inverse.ts`; this section holds
the results.

**Algorithm 1** (`TILED_WIENER_INVERSE_ALGORITHM`). The regularised inverse response `IFFT(conj(H) / (|H|^2 + K))` is
computed once on a `G x G` grid (`G = nextPowerOfTwo(8R + 1)`) and truncated, with no window, to a `(2R+1)^2` support.
Its L1 mass outside the support is the plan's `tailBound`. Each tile reads its core plus an `R` halo through the global
reflect extension and applies the truncated kernel by direct convolution about a global DC level `mu`, the mean of the
oracle's padded reflect grid (`oracle-grid-mean`). The tap order is fixed, so the output is bit-identical for every
tile core size. A finite PSF does not give a finite inverse, so this is a truncation with a stated bound, not an exact
tiled Wiener. Error against the infinite-extent inverse is at most `tailBound * range` per channel. The global `mu` is
required because the oracle's response jumps by `K / (1 + K)` at DC, and no compact kernel can reproduce that jump.

**Domain** (frozen before measuring; anything outside it is a typed `TiledWienerError` refusal, never a silent
escalation of the radius or a fallback to global processing):

- `K` in `[1e-3, 1e-1]` (`unsupported-noise-to-signal` otherwise, `K = 0` included); odd PSF sides up to 15 that pass
  `assertPsf` (`unsupported-psf`); PSF no larger than the image; 1 to 4 channels, sides 1 to 65536, optional alpha
  copied bit-exactly; reflect boundary only.
- Support radius `R` in `[4, 32]`, chosen by the caller (default 16; there is no automatic search). The plan refuses
  `error-bound-exceeded` when `tailBound > 2^-10`, from PSF, K and R alone, before the image is touched. Tile core
  `[16, 256]`, default 128.
- Minimal admitted `R` (tail in brackets; `-` = refused at every `R <= 32`):

| PSF (size)          | K = 0.1     | K = 0.03    | K = 0.01    | K = 0.003   | K = 0.001   |
| ------------------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| gauss 0.8 (9x9)     | 8 (6.2e-4)  | 10 (4.5e-4) | 12 (5.0e-4) | 13 (5.3e-4) | 14 (6.2e-4) |
| gauss 1.0 (9x9)     | 10 (6.2e-4) | 12 (9.6e-4) | 15 (6.0e-4) | 18 (5.1e-4) | 20 (6.4e-4) |
| gauss 1.5 (13x13)   | 15 (7.0e-4) | 19 (5.8e-4) | 22 (8.8e-4) | 26 (8.7e-4) | 30 (7.3e-4) |
| asym 5x5 (fixture)  | 10 (8.8e-4) | 12 (8.8e-4) | 14 (9.3e-4) | 16 (9.2e-4) | 19 (9.3e-4) |
| disc 1.5 (5x5)      | 14 (8.8e-4) | 25 (7.2e-4) | -           | -           | -           |
| disc 2.5 (7x7)      | 22 (6.1e-4) | -           | -           | -           | -           |
| motion 5 @ 0 (7x7)  | 23 (6.2e-4) | -           | -           | -           | -           |
| motion 7 @ 30 (9x9) | 28 (8.9e-4) | -           | -           | -           | -           |
| box 3x3             | 18 (6.3e-4) | -           | -           | -           | -           |

Smooth PSFs are admitted across the K range. PSFs with spectral nulls (disc, box, motion) are admitted only at large K,
because their inverse decays over hundreds of pixels at small K.

**Gates** (frozen before measuring; unit: one 8-bit level of a unit-range signal, scaled by `max(range, 1)` per
channel):

- Plan gate `tailBound <= 2^-10` (0.25 level): by the bound above, truncation alone cannot exceed it.
- Measured gate per region (corner, border, seam, interior) against the oracle: `max <= 2^-9` (0.5 level) and
  `rms <= 2^-10`. The factor 2 over the plan gate covers what is not truncation (the oracle's own border residual,
  kernel aliasing, two Float32 roundings).
- Bound check in seam and interior bands: `max <= tailBound * range + 2^-20 * (scale + peak)`, so the plan's bound
  is shown to be a real bound, not only that errors are small.

**Measured worst cases.** Fixtures: impulses on and next to every seam and corner (I1, 97x61), a flat field (I2,
131x77x3), seeded noisy texture with alpha (I3, 131x77x4), blurred texture (I4, 97x61x3), one odd channel (I5,
131x77). Cases c1 asym 5x5 K 0.01 R 16, c2 gauss 1.5 K 0.01 R 24, c3 gauss 0.8 K 0.001 R 16, c4 disc 1.5 K 0.1 R
16, c5 asym 5x5 K 0.001 R 24; core 48; the oracle runs with `padding = max(default, 2R)`. All 210 rows pass. Worst row
per case (every range here is 1 or just under):

| Case | Image | Region | max     | rms     | tailBound |
| ---- | ----- | ------ | ------- | ------- | --------- |
| c1   | I1    | seam   | 2.23e-5 | 3.24e-6 | 2.23e-4   |
| c2   | I1    | border | 1.54e-5 | 3.42e-6 | 3.42e-4   |
| c3   | I1    | border | 1.76e-5 | 1.42e-6 | 1.21e-4   |
| c4   | I1    | border | 1.29e-5 | 2.07e-6 | 1.69e-4   |
| c5   | I3    | border | 2.80e-6 | 5.04e-7 | 6.78e-5   |

The worst fixture overall is c1 on the impulses (I1): `2.23e-5`, about 0.006 of a level, 88 times under the max gate
and 10 times under its own bound. The worst seam row is within 4% of the worst interior row (`2.23e-5` against
`2.16e-5` on the same fixture), as expected, because tiling is bit-identical to a single tile. The flat field is
reproduced bit-exactly. A deliberately undersized radius (gauss 1.5, K 0.01, R 8: tail 0.53) fails the measured gate,
so the gate is not vacuous.

**Oracle finding.** With its default padding (`max(8, 2 * PSF half-extent)`), the oracle's own border residual is
larger than the tiled error. In the planner's exploration (uniform noise, gauss 1.5, K 1e-3, R 32, 150x40) the
tiled-versus-oracle difference in the border band was `3.2e-2` at the default padding and `1.5e-5` at `padding = 2R`.
On the acceptance fixtures the default-padding difference is up to `2.5e-4` (c4, I1: a uniform `mu` shift between the
two paddings at K 0.1, present in every region); the largest border-localised one is `1.5e-4` (c2, I4, corner), against
`5.7e-6` with the harness padding. All comparisons therefore use `padding = max(default, 2R)`; the tiled plan takes the
same `padding`, but only to define `mu`. The oracle is unchanged. The `wiener-deconvolution.ts` header still lists
"tiled/overlap-save inversion and its seam guarantees (25C)" as not covered: that line predates 25C and describes the
global helper, which is out of scope for this slice.

**Budget.** Checked from sizes alone, before any typed array exists (`budget-exceeded` with the resource).
`scratchBytes` bounds the PEAK of live scratch, not the cumulative total:

```text
scratchBytes = 16 G^2 + 28 G + 8 (2R+1)^2 + 4 (w + 2R) + 4 (h + 2R)
             + 8 (min(C,w) + 2R)(min(C,h) + 2R) + 8 (w + h) + 8 c
outputBytes  = 4 w h c            workUnits = w h c_processed (2R+1)^2
defaults: 64 MiB / 1 GiB / 2^33 multiply-adds; hard limits 2^30 / 2^32 / 2^40
```

The output is the only allocation of `w * h` or more samples. A cold execute-with-options allocates in total up to
`16 G + 900` bytes more than `scratchBytes + outputBytes` (the FFT column buffers of the second transform and the
private PSF copy; 8,292 B measured at R 32 with the 5x5 PSF), while the peak stays within the formula. With a plan,
execute allocates only the maps, counts, window and output: 226,584 B of scratch measured against 1,291,040 B planned
(1024x768x3, core 128; the kernel build is already done). Receipt, plan only: 8192 x 8192 x 4 with alpha, asym 5x5,
K 0.01, R 16, core 128 gives 4096 tiles, scratch 1,466,152 B, output 1,073,741,824 B (exactly the default cap), and
219,244,658,688 work units. The default work cap refuses it; with `maxWorkUnits: 2^40` it is admitted (tail
2.2314e-4). Cancellation is polled at entry, before allocation, per channel, per tile and per core row, and never
returns a partial image. Two passes are NOT polled inside: the non-finite scan of all samples and each channel's `mu`
pass (each a single O(w h c) loop; the review measured a worst gap of 71 ms on 2048x2048x4).

**Limits.** The oracle is not ground truth: this measures agreement with it plus a bound, not restoration quality.
`mu` follows the oracle's padded grid, so `padding` shifts the output by `K / (1 + K) * delta mu`. The tail is measured
on the grid `G`, checked against `2G`. Bit-exactness holds within one platform. About 0.8 GMAC/s measured in Node (R
16 is 1089 multiply-adds per sample), so this is not a product path. Not proven: perceptual quality, real or noisy
photographs, saturated highlights, browser performance, GPU parity, JS-engine memory beyond the typed arrays.

## Not done

- **Tiled inverse beyond 25C.** No GPU port and no product wiring of `executeTiledWienerInverse`; no wider K/PSF
  domain (even PSFs, PSFs over 15 px, nulled PSFs at small K); no per-tile FFT application; performance is neither
  measured in a browser nor tuned.
- **Product wiring (25D).** No operation, history, undo, store, worker, GPU or UI integration; no consumer.
- **TV-regularised Richardson-Lucy (25E)** exists only as an experiment with a recorded comparison and recommendation:
  see [`TV-RL-DECONVOLUTION.md`](TV-RL-DECONVOLUTION.md). No other iterative method.
- **Blind deconvolution**, PSF estimation, spatially varying or per-channel PSFs, PSF resampling between resolutions.
- Signal-spectrum estimation (K is a scalar), noise estimation, automatic K, highlight/saturation-aware handling,
  premultiplied alpha, colour-space handling, real-input half-spectrum speed-ups. Performance has not been measured or
  tuned (complex FFT on real data, one channel at a time).
- Photoshop Shake Reduction / Smart Sharpen parameter matching: no Adobe primary-source research was done for this
  slice, so nothing here claims to match Photoshop behaviour.
