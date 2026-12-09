# Red-Eye and Pet-Eye correction (reference)

Brief for `src/util/red-eye.ts` (PEWORK-197, PH-33-S10). Status: **reference implementation with unit
tests, not wired into the app.** The click-driven Red Eye tool in `src/tools/redEye.ts` is unchanged and
remains the user-facing behaviour; this module is the region-based, catchlight-preserving reference it
could adopt after review. Nothing here defines Photoshop behaviour: the options mirror Photoshop's Red Eye
tool fields (Pupil Size, Darken Amount, both 0-100, default 50), and anything beyond them is this
repository's own design, marked as such below.

## Contract

Pure functions over 8-bit straight-alpha RGBA (`{ width, height, data }`), no dependencies.

| Export                                             | Job                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `segmentRedEye(image, region, options)`            | Weight map in 0..1 over the clamped region, plus the filled pupil mask. Never writes.      |
| `correctRedEye(image, region, options)`            | Applies the correction in place; returns `status`, `pixelsChanged`, `pupilArea`, `region`. |
| `redEyeScore`, `petEyeScore`, `catchlightStrength` | The per-pixel measures, exported so tests and tuning can read them.                        |
| `redEyeRegionAroundPoint(x, y, radius)`            | Square region for a click, for callers that have a point rather than a marquee.            |

Options: `mode` (`'red'` default, `'pet'`), `pupilSize`, `darkenAmount`, `feather` (0-4 px, default 1),
`petHueRange` (degrees, may wrap through 0), `neutralFloor` (default 10), `maxPupils` (default 1),
`glareFraction`. Out-of-range values clamp; NaN falls back to the default.

## Algorithm

1. Score pixels inside the region: red mode uses `(R - max(G, B)) / R`; pet mode uses saturation times a
   brightness ramp times a soft hue window (default yellow to blue).
2. Seed: 8-connected components at the strict threshold, noise (under 2 px) dropped, the `maxPupils`
   largest by total score kept.
3. Grow the seeds over pixels reaching the `pupilSize` threshold, fill enclosed holes, dilate by at most
   3 px, add the feather ring (ring weights scaled by the pixel's own score so neutral skin barely moves).
4. Catchlight rule: bright desaturated pixels get weight 0 exactly (bit-exact), with a smooth ramp at
   the rim. In pet mode an enclosed bright hole larger than `glareFraction` (default 0.35) of the pupil
   is glare and is corrected instead.
5. Correct: `out = lerp(original, gray(n), weight)` with `n` from the pixel's own `(G + B) / 2` (red) or
   luma (pet), so internal texture survives. `darkenAmount` only changes darkness; at 0 the pupil is
   desaturated, not left red. Alpha is never written; fully transparent pixels are skipped.

## Guarantees (tested in `src/util/__tests__/red-eye.test.ts`)

Pixels outside the region and alpha are untouched; a region with no pupil-like component is a byte-exact
no-op; catchlight pixels are bit-exact for every parameter combination tested; the output is
deterministic; weights are pointwise non-decreasing in `pupilSize` (red mode, and pet mode without the
glare rule changing); output channels are non-increasing in `darkenAmount`.

## Known limits and open items

- Thresholds are hand-set on synthetic eyes. The ticket's pupil-IoU gate, its frozen fixture set and its
  licensed real crops do not exist yet, so no accuracy claim is made for real photographs.
- Rectangle regions only. Clipping to a selection mask and history integration (ticket step E) are not done.
- sRGB bytes are mixed directly (no linearisation).
- Red clothing or skin touching the pupil that scores above the grow threshold will be absorbed; the
  region and the 3 px dilation cap are the only guards. A natural iris matching the pet hue window can be
  taken at large `pupilSize`.
- White glare is recognised only when enclosed by the chromatic pupil. The glare rule can make
  `pupilSize` non-monotone for the pixels of a hole that stops qualifying as glare.
- Regions over 4,000,000 pixels are refused (`region-too-large`) to bound scratch memory.
- This file needs a row in [`README.md`](README.md) (the docs index test requires one for every tracked
  Markdown file); that edit was outside this task's new-files-only boundary.
