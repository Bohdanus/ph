# Match Color: optimal-transport reference (PEWORK-198 / PH-33-S11)

Status: prototype-only CPU reference. It is not wired into any tool, panel, store or document model.

- Code: `src/util/match-color.ts`
- Tests: `src/util/__tests__/match-color.test.ts`

## Naming

Photoshop calls the image that is changed the Target and the image whose colours are copied the Source. This
module says `target` for the image being changed and `reference` for the colour source, to avoid the clash with
other "source" meanings in this repository. `targetMask` and `referenceMask` are the "Use Selection in Target"
and "Use Selection in Source" equivalents.

## Algorithm

1. Convert sRGB8 to Oklab (linear sRGB, D65). Oklab is close to perceptually uniform.
2. Draw a seeded, stratified subsample (at most `maxSamples`, default 16384) of eligible pixels from each image.
   Eligible means alpha > 0 and mask > 0.
3. Sliced optimal transport, after Pitie, Kokaram and Dahyot (2007): per iteration, rotate Oklab by an
   orthonormal basis, solve the exact 1-D optimal transport per axis (monotone quantile map, 512 knots), and
   move the samples. The first and last iterations use the identity basis, so the L, a and b marginals,
   including the lightness CDF, are matched exactly at the end; the others use a seeded random rotation.
   A full 3-D (rotated) match therefore needs `iterations >= 3`: with 1 or 2 iterations every step is
   axis-aligned and only the marginals are matched. A run of equal source values (a flat target) maps to the
   mean of the reference over the tied quantile range, not the midrange.
4. Replay the stored per-axis curves on every eligible target pixel.
5. Controls, applied to the matched Oklab colour:
   - Luminance (0-200, default 100): multiplies Oklab L.
   - Color Intensity (0-200, default 100): multiplies Oklab a and b. 0 gives greyscale.
   - Fade (0-100, default 0): blends the result back toward the original in sRGB. 100 returns the original bytes.
     This is Photoshop's meaning. The PEWORK-198 acceptance text says "Fade 0 returns the original exactly";
     that reads as inverted against Photoshop and against the task statement, so this module follows Photoshop.
6. Gamut rule: L is clamped to 0-1; a colour still outside sRGB has its chroma reduced at constant L and hue
   (bisection) to the largest in-gamut value; non-finite results become black. Output is rounded to 8 bits.

## Guarantees

- Output depends on `seed`: sampling and the sliced-OT random rotations come from it, so different seeds give
  slightly different bytes (identical seed, inputs and options give identical bytes). The seed is any finite
  number, floored and taken modulo 2^32 (so `2 ** 32 + n` is the stream of `n` and `-1` is `2 ** 32 - 1`); a
  non-finite seed uses the default. Seeds are wrapped, not clamped: two large seeds do not collapse into one.
- Fade and mask blends are done in encoded sRGB bytes, not in Oklab or linear light.
- Deterministic: a mulberry32 stream seeded by `seed` drives sampling and rotations; no `Math.random`.
- Alpha is never modified. Alpha-0 pixels are neither sampled nor changed. Pixels with target mask 0 keep their
  exact bytes; mask values in 1-254 weight the effect.
- Matching an image to itself is a byte-exact identity (identical images yield identical samples, so every
  quantile map is the identity).
- Memory is O(`maxSamples` + knots) plus one output copy of the target; no per-pixel eligibility list is built.
- Option ranges (tested): `luminance` and `colorIntensity` clamp to 0-200, `fade` to 0-100 (negative is no fade),
  `iterations` is floored and clamped to 1-64, `maxSamples` to 64-262144, a mask value above 255 counts as 255;
  non-finite numbers use the default.
- Also tested against a mutant of each rule: the identity first and last iterations (the L, a and b
  distributions of the output match the reference's to about 0.006 in Oklab, and 2 iterations equal 1); the
  stratified subsample (a reference whose halves differ in lightness is sampled from both halves); the exact
  rank-to-rank map up to 512 knots; a tie group mapping to the mean of the reference over the tied ranks;
  the gamut bisection reaching the sRGB boundary to within 2e-4; `+Infinity` lightness giving black, not
  white; the population covariance (divide by N).

## API

- `matchColor(target, reference, options?) => Uint8ClampedArray` (new RGBA8 buffer; inputs untouched).
- `optimalTransport1D(source, reference)`: exact 1-D OT, used by the fit and exported for tests.
- `computeOklabStats(image, mask?)`: exact Oklab mean and covariance, for tests and future UI readouts.
- `srgb8ToOklab`, `oklabToSrgbGamutMapped`, `MATCH_COLOR_DEFAULTS`.

## Not done / open

- Neutralize (automatic cast removal) is not implemented.
- The ticket's closed-form Gaussian (covariance square-root) map and the "robust to clipped pixels" statistics
  are not implemented; sliced OT matches the full distribution, not just its first two moments, and is
  rank-based, which limits the influence of a few clipped pixels but does not remove it.
- Persistence record, layer/adjustment output, multi-document reference access and the PH-22 Develop graph
  decision are outside this prototype.
- Cost is about 3 microseconds per target pixel at 12 iterations on a development laptop (a 512 x 512 image took
  about 0.8 s in a single measurement); large images want a worker or a GPU port.
- Strong casts can posterize: sampling is a subsample and the maps are piecewise linear with 512 knots. Use
  Color Intensity and Fade to bound it.
