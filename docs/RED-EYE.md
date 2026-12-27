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
`glareFraction`. Out-of-range values clamp (+Infinity to the upper bound, -Infinity to the lower bound, for
every numeric option; a hue bound of +/-Infinity becomes 360/0); NaN falls back to the default. A
`petHueRange` spanning 360 degrees or more (for example 0 to 360) admits every hue; `min` equal to `max`
admits one hue, plus the 15 degree soft edge on each side. `correctRedEye` returns `unchanged` only
defensively: a seeded pupil pixel always moves, so it does not occur with this segmentation.

## Algorithm

1. Score pixels inside the region: red mode uses `(R - max(G, B)) / R`; pet mode uses saturation times a
   brightness ramp times a soft hue window (default yellow to blue; orange-red glow is outside it and needs
   `petHueRange`).
2. Seed: 8-connected components at the strict threshold, noise (under 2 px) dropped, the `maxPupils`
   largest by total score kept.
3. Grow the seeds over pixels reaching the `pupilSize` threshold, fill enclosed holes, dilate by at most
   3 px, add the feather ring (ring weights scaled by the pixel's own score so neutral skin barely moves).
4. Catchlight rule: bright desaturated pixels get weight 0 exactly (bit-exact), with a smooth ramp at
   the rim. In pet mode an enclosed bright hole larger than `glareFraction` (default 0.35) of the pupil
   is glare and is corrected instead.
5. Correct: `out = lerp(original, gray(n), weight)` with `n` from the pixel's own `(G + B) / 2` (red) or
   luma (pet), so some internal texture survives (in red mode only the `(G + B) / 2` structure, which flattens
   differences between G and B). `darkenAmount` only changes darkness; at 0 the pupil is
   desaturated, not left red. Alpha is never written; fully transparent pixels are skipped.

## Guarantees (tested in `src/util/__tests__/red-eye.test.ts`)

Pixels outside the region and alpha are untouched; a region with no pupil-like component is a byte-exact
no-op; catchlight pixels are bit-exact for every parameter combination tested; the output is
deterministic; weights are pointwise non-decreasing in `pupilSize` (red mode, and pet mode without the
glare rule changing); output channels are non-increasing in `darkenAmount`.

Also pinned by tests, each against a mutant of the stated rule: the feather ring is scaled by the ring
pixel's own score (neutral surroundings stay at weight 0); the neutral level never exceeds the pixel's own
base, so an already dark pixel is never brightened; `darkenAmount` 100 covers 90 percent of the distance
to `neutralFloor`, so texture survives (centre of the test eye 13, not 10); `neutralFloor` moves that
target; regions over 4,000,000 pixels and images with short data are refused, 4,000,000 exactly is
processed; dilation never exceeds 3 px for a large pupil; pet mode uses Rec. 601 luma; the catchlight rim
ramps smoothly in luma and in saturation; fully transparent pixels do not take part in seeding (a larger
transparent red blob cannot win `maxPupils` 1); equal-mass pupils are ranked by the earliest pixel in
row-major order.

## Known limits and open items

- Thresholds are hand-set on synthetic eyes. The ticket's pupil-IoU gate, its frozen fixture set and its
  licensed real crops do not exist yet, so no accuracy claim is made for real photographs.
- Rectangle regions only. Clipping to a selection mask and history integration (ticket step E) are not done.
- sRGB bytes are mixed directly (no linearisation).
- The grow stage can absorb a reddish-brown iris or lip-coloured surround at the default `pupilSize`: for
  example a red pupil (210, 40, 40) of radius 4 inside a ring (120, 50, 40) of radius 10 grew to area 317
  against the true 49. There is no compactness or area cap; lower `pupilSize` or tighten the region.
- Pet mode's default hue window (yellow to blue) misses orange-red glow; pass `petHueRange`.
- Red clothing or skin touching the pupil that scores above the grow threshold will be absorbed; the
  region and the 3 px dilation cap are the only guards. A natural iris matching the pet hue window can be
  taken at large `pupilSize`.
- White glare is recognised only when enclosed by the chromatic pupil. The glare rule can make
  `pupilSize` non-monotone for the pixels of a hole that stops qualifying as glare.
- Regions over 4,000,000 pixels are refused (`region-too-large`) to bound scratch memory.

## Desktop comparison protocol (PEWORK-1371)

[Adobe's Red Eye instructions](https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/remove-red-eye-in-flash-photos.html)
describe area and darkness controls and selecting a red or white reflection. They leave the pixel formula,
connectivity, edge treatment and drag behavior unspecified. All numbers below measure the repository's
click processor. Photoshop results remain unmeasured.

### Generate the four inputs

Use Node 24 with the repository dependencies. Run `node scripts/qualify-red-eye.mjs` for the checks alone.
Pass a new directory as the sole argument to save four lossless PNGs and `manifest.json`. The directory
must not exist. Keep generated files outside the checkout. Compare decoded RGBA hashes across encoders
because compressed PNG bytes can vary. The manifest contains only local results.

The same 24 px radius pupil sits at (500,500) and (2000,1500) in unscaled images. Coordinates below are
integer pixel offsets from that center, positive y down. Inspect these sites before and after each run.

- Center RGB (200,80,40). With Darken Amount 0, 50 and 100, algorithm 2 gives (80,80,40), (40,40,20)
  and (0,0,0). Legacy replay keeps red at 80 throughout. Preserve the absent discriminator and version 2.
- White (0,-2) stays white. Tinted (0,2) starts at (255,223,215) and becomes (112,112,108) at 50
  in version 2. Compare the highlight's edge and center separately.
- At (-2,0) alpha is zero and all four bytes stay unchanged. At (2,0) alpha stays 128 while straight RGB
  changes. Check for decoder or export normalization using an untouched import and export first.
- Check connected skin at (-26,0), a diagonally attached patch at (26,2), the gap at (29,0) and the
  disconnected second pupil at (52,0). The last two must stay unchanged even inside a large search.
  The neutral companion images must be byte-identical throughout.

For Pupil Size 0, 50 and 100 respectively, the 1000 by 1000 image gives radii 5, 18 and 30 and changes
79, 1007 and 1809 pixels. The 4000 by 3000 image gives radii 15, 53 and 90 and changes 707, 1809 and
1809 pixels. The script checks all 72 combinations of image, size, darkness and replay version against
independent geometric bounds, exact counts and whole-raster bytes, including unchanged areas.

The current `RedEyeToolArea` stages the active layer and reads a bounded search region before dispatch.
The processor still draws and reads the whole raster. These checks cover the pure pixel operation and
search bounds only. The separate region reference above has a different score, feather and highlight
policy. Neither the region reference nor Pet Eye is the comparison standard.

### Capture and decision gates

1. Record Photoshop build, OS, profile, RGB 8-bit mode, layer type, zoom, exact settings and input hash.
   Work at 100% on one unlocked pixel layer. Verify dimensions and the untouched round trip. If the
   host changes hidden RGB, retain the control and label that comparison inconclusive.
2. Start from an untouched copy for each of the 36 image, size and darkness combinations. Click the
   center once. Repeat on fresh copies at the white and tinted sites. Separately try a drag from
   (-30,-30) to (30,30) and record whether a marquee exists, the press acts immediately or nothing
   happens. Record unavailable controls and actual clamped values. Never substitute a click for a drag.
3. Save lossless before and after samples, channel deltas, changed count, bounding box, alpha changes,
   each probe's RGBA and History rows. Repeat identical inputs twice. Compare each run to the import
   control, then compare the changed masks and bytes to the local result. Record the first different
   coordinate and maximum channel error. A repeat disagreement blocks a deterministic baseline.
4. In a separate integration pass use selection coverage 0, 128 and 255 across the pupil, a locked
   target, a Background and an offset active layer under an untouched neighbor. Measure native behavior
   separately. Require no writes outside coverage, no change to unrelated layers, one replayable entry
   per accepted correction, exact Undo and Redo and zero entries on refusal or no-op. Verify fractional
   coverage against captured bytes before choosing blending semantics. Keep PEWORK-445 and PEWORK-456
   with their owners.
5. A native mismatch needs source files, exact settings and repeatable outputs before a parity decision.
   Any changed arithmetic requires History owner review and a new version with old replay vectors intact.
