# PSF contract, Fourier oracles and Wiener deconvolution reference

Work item PEWORK-106 (PH-25), slices 25A (PSF contract and direct/Fourier oracles) and 25B (one global Wiener
reference). Written 2026-12-09 against `main` at `99c564238`.

**Status: dependency-free CPU reference utilities. Nothing in the app imports them.** There is no UI, store, history,
tiling, GPU or Develop-graph work here.

| Module                                                                    | Tests                                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`src/util/psf.ts`](../src/util/psf.ts)                                   | [`psf.test.ts`](../src/util/__tests__/psf.test.ts)                                   |
| [`src/util/convolve2d.ts`](../src/util/convolve2d.ts)                     | [`convolve2d.test.ts`](../src/util/__tests__/convolve2d.test.ts)                     |
| [`src/util/fft2d.ts`](../src/util/fft2d.ts)                               | [`fft2d.test.ts`](../src/util/__tests__/fft2d.test.ts)                               |
| [`src/util/wiener-deconvolution.ts`](../src/util/wiener-deconvolution.ts) | [`wiener-deconvolution.test.ts`](../src/util/__tests__/wiener-deconvolution.test.ts) |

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

## Not done

- **Tiling and seams (25C).** Only whole-image filtering; no overlap-save tiles, halo bookkeeping or tile-versus-whole
  agreement.
- **Product wiring (25D).** No operation, history, undo, store, worker, GPU or UI integration; no consumer.
- **TV-regularised Richardson-Lucy (25E)** exists only as an experiment with a recorded comparison and recommendation:
  see [`TV-RL-DECONVOLUTION.md`](TV-RL-DECONVOLUTION.md). No other iterative method.
- **Blind deconvolution**, PSF estimation, spatially varying or per-channel PSFs, PSF resampling between resolutions.
- Signal-spectrum estimation (K is a scalar), noise estimation, automatic K, highlight/saturation-aware handling,
  premultiplied alpha, colour-space handling, real-input half-spectrum speed-ups. Performance has not been measured or
  tuned (complex FFT on real data, one channel at a time).
- Photoshop Shake Reduction / Smart Sharpen parameter matching: no Adobe primary-source research was done for this
  slice, so nothing here claims to match Photoshop behaviour.
