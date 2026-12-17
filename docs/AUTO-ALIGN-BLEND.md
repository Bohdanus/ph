# Auto-Align / Auto-Blend Layers: registration and fusion reference (PEWORK-193 / PH-33-S06)

Status: prototype-only CPU reference, a scoped slice of an XL ticket. Nothing here is wired into a tool, panel,
store, worker or document model.

- Code: `src/util/image-registration.ts`, `src/util/pyramid-fusion.ts`
- Tests: `src/util/__tests__/image-registration.test.ts`, `src/util/__tests__/pyramid-fusion.test.ts`

The ticket text is the only requirement source used. Photoshop behaviour (Auto-Align Layers projections, Auto-Blend
options) was not researched for this slice, so no Photoshop-fidelity claim is made.

## What exists

### Registration (`image-registration.ts`)

Enhanced correlation coefficient maximisation (Evangelidis and Psarakis 2008), written from the paper's equations
with the forward-additive Gauss-Newton update in its lambda form. Models: translation, affine (also covers
rotation, scale and shear, so it serves focus breathing), and homography (the `Homography` type of
`src/util/homography.ts`). Grayscale (Rec. 709 luma) coarse-to-fine Gaussian pyramid; a step that lowers the
correlation is halved up to three times.

- Entry points: `registerImages()` (float images), `registerPlanes()` (grayscale planes), `warpFloatImage()`
  (resample into the reference frame, with a validity mask), `toResampleInverse()` (the same transform in the
  texel-centre convention of `resampleThroughHomography()`), `rgbaToFloatImage()`.
- Convention: pixel centres at integer coordinates; the transform maps reference to moving coordinates.
- The result is a union. `{ ok: true }` carries the transform, final correlation, overlap, iterations and levels.
  `{ ok: false }` carries a reason (`image-too-small`, `flat-image`, `insufficient-overlap`, `singular-system`,
  `negative-correlation`, `low-correlation`, `implausible-transform`, `non-finite`) and what was measured. A
  transform is never returned when the final correlation is below `minCorrelation` (default 0.8), the overlap is
  below `minOverlap` (0.5), the linear part scales by more than `maxScaleChange` (1.5), or the perspective divisor
  leaves (0.5, 2) at a frame corner. Malformed input (a data length that does not match the size in
  `registerPlanes()` or `registerImages()`, a singular `initial`) throws `RangeError`, which is a caller bug and not
  an image outcome; the data length is checked before the size refusal, so a too-small plane with a wrong buffer
  still throws.

### Fusion (`pyramid-fusion.ts`)

Burt and Adelson (1983) Laplacian-pyramid blending of N aligned layers with per-pixel weights normalised across
layers. This is the simpler pyramid-weight path, not graph-cut.

- Weights: `exposureWeights()` (Mertens et al. 2007 contrast, saturation, well-exposedness), `focusWeights()`
  (local RMS of the 3x3 Laplacian of luma, raised to an exponent; the sharper layer wins softly).
- Entry points: `fuseLayers()` (mode `'exposure'` or `'focus'`), `blendWithWeights()` (caller-supplied weights),
  and the pyramid primitives `reducePlane()`, `expandPlane()`, `buildLaplacianPyramid()`,
  `collapseLaplacianPyramid()`.
- A layer may carry a `valid` mask (from `warpFloatImage()`); invalid pixels get weight 0 and the output reports
  `coverage`. Output is clamped to [0, 1] unless `clamp: false`.
- The pyramid helpers in `src/util/local-laplacian.ts` are module-private and that file was out of the write set,
  so they were not reused; `pyramid-fusion.ts` carries its own REDUCE and EXPAND. Folding the two together is a
  later refactor.

## Evidence (all from the tests, synthetic data only)

| Claim                                                                          | Result                                                                                                                                                                                       |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shift (3.25, -1.5) px, smooth 96x96 scene, translation model                   | error 0.0015 px and 0.0003 px (bound 0.05)                                                                                                                                                   |
| Other fractional shifts                                                        | all within 0.05 px                                                                                                                                                                           |
| Gain 0.55 and bias 0.17 on the moving image                                    | still within 0.05 px (ECC photometric invariance confirmed on this scene)                                                                                                                    |
| Small rotation 0.9 deg, scale 1.015, translation; shear plus anisotropic scale | frame-corner mapping error under 0.05 px (affine)                                                                                                                                            |
| Mild perspective                                                               | frame-corner mapping error under 0.1 px (homography)                                                                                                                                         |
| Unrelated smooth scenes 1 and 2 (the test pair)                                | refused with `negative-correlation` under all three models; no correlation is reported (`correlation` is null)                                                                               |
| Unrelated smooth scenes 7 and 8                                                | refused with `low-correlation`, correlations 0.36 translation, 0.51 affine, 0.50 homography                                                                                                  |
| Perfect match shifted 50 px, started from the true shift                       | correlation 1.0 but overlap 0.454, refused with `insufficient-overlap`; accepted when `minOverlap` is 0.4                                                                                    |
| Perspective divisor 2.1 or 0.45 at a frame corner (fixed projective terms)     | refused with `implausible-transform` although the correlation is above 0.8                                                                                                                   |
| Flat image, tiny image, 30 px shift                                            | refused (`flat-image`, `image-too-small`, `negative-correlation`)                                                                                                                            |
| Capture range on this scene                                                    | 16 px recovered to 0.05 px; 30 px refused                                                                                                                                                    |
| Laplacian pyramid reconstruction                                               | max error under 1e-6 for odd, even, 1xN sizes                                                                                                                                                |
| Fusion of identical layers, both modes                                         | max error under 1e-5                                                                                                                                                                         |
| Step edge, sharp layer plus blurred layer, focus mode                          | 10-90 percent width no wider than the sharp layer plus 1 px; overshoot beyond the plateaus about 0.002; a tail inside the plateaus of about 3.5 percent of the step remains for a few pixels |
| Exposure stack                                                                 | output within [0, 1]; un-clamped output within (-0.1, 1.1)                                                                                                                                   |

## What is NOT done

- Feature-based initialisation (AKAZE or any detector), and PROSAC or RANSAC robust estimation. ECC here starts
  from identity (or a caller `initial`) and has a finite capture range; there is no coarse initialiser.
- Robust ECC. Replacing 20 percent of the moving frame biased translation by 0.24 px on one scene and 0.77 px on
  another, far outside the 0.05 px clean bound. The hardening-addendum case "still aligns on the static part to a
  stated tolerance" is therefore NOT met by plain ECC; the test only asserts a loose 1 px bound and documents
  this.
- Graph-cut (3D contrast) focus stacking and seam optimisation. Only the pyramid-weight path exists.
- Panorama projection (cylindrical, spherical, perspective reprojection) and stitching seams. Out of scope per
  the ticket.
- Euclidean or similarity-constrained models; affine is unconstrained.
- Alpha handling and colour management. Registration ignores alpha (`rgbaToFloatImage()` drops it; luma uses the
  first three channels). Fusion does NOT: `pyramid-fusion.ts` treats every channel of a layer alike, so a fourth
  (alpha) channel enters the saturation spread and the well-exposedness product of `exposureWeights()` and is
  blended like colour by `blendWithWeights()` (in a test fixture the same RGB at alpha 0.5 weighs more than twice
  the weight at alpha 1, and fusing alpha 1 with alpha 0.5 returns an alpha strictly between). Pass 3-channel
  layers, or handle alpha separately, until this is designed. Also not done: linearised colour (luma of sRGB
  values) and non-RGB colour modes.
- Tile-wise or worker execution, cancellation, progress. The code is single-threaded and not tiled.
- Any measured memory or time report (ticket step D). Figures below are computed from array sizes, not measured.
- Any UI, store, history or multi-layer intake wiring.

## Decisions taken

- ECC over feature matching for the first slice because it gives sub-pixel accuracy and has no dependency or
  licence question. No third-party code was copied; no dependency was added.
- Failure is a value, not an exception, so a caller cannot forget to branch. The thresholds are defaults, not
  calibrated numbers.
- `registerImages()` registers on luma; per-channel or multi-spectral correlation is not attempted.
- Pyramid fusion fills invalid pixels with the layer's valid mean before building pyramids so out-of-frame
  content cannot leak; this is a simplification and can tint pixels next to the validity boundary.

## Memory (computed from the code, not measured)

- Registration of one pair at the finest level holds about 29 bytes per pixel (two float planes, two gradient
  planes, a warped plane with two warped gradient planes, a validity byte), roughly 39 bytes per pixel with the
  pyramid. At 24 MP that is about 0.9 GB for one pair.
- `fuseLayers()` holds each layer as float32 (12 bytes per pixel for RGB) and one float32 weight plane per layer
  (4). `blendWithWeights()` then copies every weight plane before normalising it (`normalised`) while the
  originals are still alive in `fuseLayers()`, so two weight planes per layer exist at that point: about
  12 + 4 + 4 = 20 bytes per pixel per RGB layer, before the pyramids and the `fillInvalid` copies of layers with a
  validity mask. Ten 24 MP layers would be about 4.8 GB, so a real tool must work tile-wise or on a down-pyramid.
  For comparison the ticket's own figure for ten 24 MP RGBA16F images is 1.92 GB.

## Open questions

1. Refusal threshold in image count and megapixels (ticket asks for it stated). Not decided here; needs the
   measured report that was not produced.
2. `minCorrelation` 0.8 is a placeholder and the margin is small. A probe over all 91 pairs of unrelated scenes
   (seeds 1 to 14 of the test generator; not asserted by a test) accepted none, but the highest correlation among
   `low-correlation` refusals was 0.65 for translation, 0.7975 for affine and 0.78 for homography, and two pairs
   reached 0.86 (affine) and 0.88 (homography) and were refused only by the plausibility check
   (`implausible-transform`). It needs calibration on a corpus, which the ticket says happens only after freeze.
3. Which feature detector, and its licence. The ticket marks this as unverified; this work did not check the
   licence of AKAZE or of any ECC implementation, and added no dependency.
4. Robustness to moving content: trimmed or reweighted ECC, a caller-supplied mask, or a feature-based initialiser
   with an inlier-ratio rule. Pick one before building the tool.
5. Whether focus-stack quality needs the graph-cut path, or the soft pyramid weights with a larger exponent
   suffice. The residual tail on the step-edge test is the evidence to judge from.
6. Where the primitives live long term (`local-laplacian.ts` and `pyramid-fusion.ts` now duplicate REDUCE and
   EXPAND).
7. Whether the tool inputs come from multi-document intake or multi-layer intake; both are listed as waiting in
   the ticket.
