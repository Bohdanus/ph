# Perspective Warp and Adaptive Wide Angle: behaviour brief and prototypes

Work item PEWORK-190 (plan key PH-33-S03, step 33D of PH-33). Written 2026-12-09 against `main` at `401237e16`.
Executable companions: [`src/util/perspective-warp.ts`](../src/util/perspective-warp.ts) and
[`src/util/wide-angle-correction.ts`](../src/util/wide-angle-correction.ts), tests in
[`src/util/__tests__/perspective-warp.test.ts`](../src/util/__tests__/perspective-warp.test.ts) and
[`src/util/__tests__/wide-angle-correction.test.ts`](../src/util/__tests__/wide-angle-correction.test.ts).

**Status: design plus dependency-free reference prototypes. Nothing in the app imports them.** No UI, store, history,
persistence or GPU work exists here. Adobe's algorithms are not published, so the behaviour below is this repository's
own, tested against stated geometric invariants. It claims no Photoshop equivalence.

## Evidence kinds

- **[ticket-adobe]** a Photoshop behaviour taken from the PEWORK-190 hardening addendum, which attributes it to the
  Adobe Perspective Warp page. This brief did not re-fetch that page.
- **[adobe-open]** a behaviour the design depends on that is unverified: the addendum says the Adaptive Wide Angle help
  page returned only navigation text. Everything about Adaptive Wide Angle that is not our own design is in this class.
- **[repo]** observed in code or tests in this repository.
- **[design]** a decision of this document (tier 4 judgement, not an override of anything).

## Perspective Warp

### Baseline and deviations

[ticket-adobe] Edit > Perspective Warp has a Layout mode (draw quads along image planes) and a Warp mode (move
corners). Auto-level buttons level horizontals, straighten verticals, or both; Shift-click a line to make it vertical;
corners snap together when dragged close; the warp can remove pixels at the frame edge.

| Photoshop behaviour               | This prototype                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Layout then Warp modes            | Same two modes, `PerspectiveWarpModel.mode`                                                                   |
| Corners snap when dragged close   | `moveLayoutCorner(..., snapRadius)` snaps to another plane's corner and copies its coordinates exactly (weld) |
| Auto-level / straighten verticals | **Not implemented.** Needs line detection, which this ticket excludes. See open questions                     |
| Edge pixels can be lost           | Holes inside a plane stay transparent; `outside: 'source'` fills only pixels outside every plane              |
| Needs the GPU preference          | Not applicable: CPU reference through the existing resampler                                                  |

### Model

[design] A plane is `{ id, source: Quad, destination: Quad }`. A quad is four corners, top-left, top-right,
bottom-right, bottom-left as drawn; edge `i` runs from corner `i` to corner `(i + 1) % 4`. Coordinates are
continuous pixel-edge coordinates, the convention of `homography-resample.ts`.

- **Layout mode** edits source quads only. Destination is kept equal to source, so the rendered image is the untouched
  source. `addPlane`, `removePlane` and `moveLayoutCorner` work only here.
- **Warp mode** freezes source quads and edits destination corners with `moveWarpCorner`. Entering it needs at least one
  plane and a solvable homography for each.
- **Back to layout** discards the warp: every destination resets to its source (`enterLayoutMode`). Deviation or not
  from Photoshop is an open question.
- **Quad validity** (`validateQuad`): finite, four distinct corners, not self-intersecting (bow-tie), no three
  collinear corners (sine of the turn above 1e-6), strictly convex. Concave quads are refused, not repaired.
  Layout quads must also lie inside the image; destination corners may leave it.
- **Edits are atomic.** A refused edit returns `{ ok: false, reason, planeId?, quadReason? }` and leaves the model unchanged.

### Homography per plane

`estimateHomographyDLT(source, destination)`: direct linear transform with Hartley normalisation (centroid to origin,
mean distance sqrt 2 on both sides). It needs at least four pairs; four give the exact homography, more give the
algebraic least-squares fit (eigenvector of the 9x9 normal matrix for the smallest eigenvalue, cyclic Jacobi). It
reports `conditionNumber` (largest over second-smallest singular value of the normalised design matrix), `rmsError`
and `maxError` (destination-space transfer error). It refuses fewer than four pairs, mismatched lengths, non-finite
values, a configuration whose null space is larger than one dimension (for example collinear sources), a condition
number above 1e8, and a non-invertible result (for example collinear destinations).

[repo] The ticket's test vector (unit square to `(0.1,0.05),(1,0),(0.8,0.9),(0,1)`) reproduces the stated matrix and
the two stated mapped points to five decimal places; the test asserts it. A four-pair solve at coordinates around 1e5 keeps a
maximum transfer error under 1e-6 in the test.

`quadHomography(source, destination)` validates both quads first. The existing `solveHomography` in `homography.ts`
is four-pair only and not normalised; it is left as it is and not re-implemented here.

### Adjoining planes: sharing and blending

[design] Two planes **share an edge** when two corners of one coincide (within `WELD_TOLERANCE`, 1e-6 px) with two
corners of the other forming an edge, in either direction (`findSharedEdges`). Snapping makes coincidence exact.

- **Coupling in warp mode.** A destination corner drag also moves the destination corner of every other plane whose
  source corner coincides with it. Shared edge end points therefore stay identical in both planes, and a quad grid cannot
  tear. If any affected plane would become invalid, the whole drag is refused and the offending plane is reported.
- **Continuity that is guaranteed.** Each plane's homography maps its source edge onto its destination edge, so a
  shared source edge maps through both planes onto the same destination segment (the test samples 41 points and
  gets under 1e-9 px).
- **Continuity that is not.** The two homographies parameterise that segment differently, so the same destination
  point on the seam can sample two different points of the shared source edge. Content along the seam can therefore
  still jump when the two planes' perspective differs strongly. The prototype does not try to remove this.
- **Blend rule.** Each plane has a mask that is the product over its four edges of `clamp(0.5 + s / width)`, `s` being
  the signed inward distance of the pixel centre to that edge. Free edges use width 1 (anti-aliasing). A shared edge
  uses `blendWidth` (default 2). The two planes on a shared edge see opposite `s`, so their ramps sum to exactly 1:
  an opaque image has no gap and no double coverage on the seam. Planes are sampled over the whole source, not
  clipped to their quad, so both sides of the cross-fade have content.
- An edge whose destination ends have been pulled apart is treated as two free edges.

### Rendering

`renderPerspectiveWarp(source, model, { blendWidth, outside })`. Each plane's homography is inverted and passed to
`resampleThroughHomography` (translated to the plane's bounding tile), so every plane pixel comes from one bilinear
resampling of the original pixels. Planes are never resampled from each other. Weighted premultiplied accumulation in
float64 then converts to bytes once. Layout mode and an empty model return a copy of the source.

[repo] Homography entries within 1e-9 of a whole number are made exact before resampling. Without that the resampler
picks 2x2 supersampling when the footprint comes out as 1 + 1e-16, and a plane only moved by whole pixels was blurred
all over (PEWORK-1391: on a one-pixel checkerboard nearly every interior pixel changed, by up to 96 of 255). The
resampler itself is unchanged, so a scale of 1 + epsilon in a matrix that is otherwise not near whole numbers can still
meet the same effect.

**Limits** (`RangeError`, before anything is allocated): an image above `MAX_PERSPECTIVE_WARP_PIXELS` (25 million), more
than `MAX_PERSPECTIVE_WARP_PLANES` (64) planes, or plane tiles that add up to more than
`MAX_PERSPECTIVE_WARP_TILE_PIXELS` (four times the image limit). A source whose byte length is not four per pixel, a size
that is not whole, a non-finite `blendWidth` and a plane that cannot be solved are refused at the same point. The numbers
are judgement, not measurement, and they are a preflight bound on the inputs, **not a memory admission**: a render holds
five float64 accumulators (40 bytes a pixel), the source and the output (4 each) and one tile, more than 1 GB at the
pixel limit. Wiring this in would need the app's memory admission and a tiled accumulator.
**Cancellation:** `options.signal` is polled before each plane and after each resampled, blended and output row, and an
aborted render throws `OperationAbortedError`. The call is synchronous, so the poll only sees an abort that had already
happened or that the same call stack raised: a user cancel needs a worker that is terminated, or a version that yields.

### Invariants tested

| Invariant                                                             | Test                                                             |
| --------------------------------------------------------------------- | ---------------------------------------------------------------- |
| DLT recovers a known homography from four pairs                       | ticket vector and a pixel-scale matrix                           |
| Over-determined noisy fit beats the four-pair fit                     | 20 seeded trials, 60 pairs vs the four corners, sigma 0.5 px     |
| Collinear, bow-tie, concave, duplicate or non-finite input is refused | `validateQuad`, `estimateHomographyDLT`, `quadHomography`        |
| Identity quad pair renders byte for byte                              | full image, sub-region plane, two adjoining planes               |
| Shared edge continuity                                                | geometric (both homographies), solid image (no seam), ramp image |
| Determinism                                                           | repeated render equal                                            |
| Whole-pixel moves and quarter turns copy the source exactly           | `perspective-warp-seams.test.ts`                                 |
| Seam jump and junction alpha, as measured limits                      | the same file                                                    |
| Render limits and cancellation                                        | the same file                                                    |

## Adaptive Wide Angle

### Status

[adobe-open] The Photoshop help page could not be read, so this brief does not claim to match its correction types
(the ticket recalls Fisheye, Perspective, Auto, Full Spherical), constraint line tool or scale, focal length and crop
factor controls. Confirm against the page before accepting it. Reference to read before any real implementation:
Carroll, Agrawala and Agarwala 2009, content-preserving projections for wide-angle images. The prototype is **not** that
method: it fits two global parameters and has no mesh, no content-preserving term and no local constraint.

### Prototype

[design] Inputs: image size, optional principal point and focal length (half-diagonal units, default 1), and a list of
`LineConstraint { kind: 'straight' | 'horizontal' | 'vertical', points, weight? }` with points in source pixels.
Outputs: `WideAngleParams { k1, blend }` plus `rmsBefore`, `rmsAfter`, iteration count, `converged`, `identifiable`,
`jacobianCondition`, `ignoredConstraints` (lines with fewer than two points), and a rectilinear correction (`correctPoint`, `sourcePointForOutput`, `renderWideAngleCorrected`).
The principal point and focal length are passed to the render as its third argument, `{ principal, focal }`, and must be the
ones the fit was made with; without it the render uses the image centre and a focal length of 1.

- `k1`: first-order radial distortion through the existing `distortNormalized` / `undistortNormalized` of
  `lens-geometry.ts`; nothing re-implemented.
- `blend` in [0, 1]: how stereographic the lens projection is. A scene ray at `rho = tan(theta)` lands at radius
  `fn * ((1 - blend) * rho + blend * 2 * tan(theta / 2))`; 0 is rectilinear, 1 is stereographic.
- **Residuals** in output pixels: `straight` is the signed distance from the orthogonal-regression line through the
  corrected points, `horizontal` is the spread of y, `vertical` is the spread of x. The sign of a `straight` residual
  follows the direction of travel from the first to the last point (an earlier version took it from the principal axis
  angle, which flips between +90 and -90 degrees on a near-vertical line and corrupted the finite-difference Jacobian:
  four near-vertical `straight` lines returned `blend = 1`, converged, 1 px short). A weight multiplies the squared
  residuals, so a weight of 4 counts like four identical constraints and a weight of 0 ignores the line: it is left out
  of the fit, `rmsBefore`, `rmsAfter`, `constraintRms` and `residualCount`. A weight must be a finite number >= 0, otherwise the solver throws
  `RangeError` (it used to answer `uncorrectable`).
- **Solve:** Levenberg-Marquardt over `(k1, blend)` with finite-difference Jacobian and a tiny ridge (1e-6), started
  from the best point of a fixed 45-point grid whose first entry is the identity. Bounds: `k1` in [-0.6, 0.6]. No
  randomness; parameters under 1e-9 snap to zero.
- **Invalid input** throws `RangeError`: an unknown constraint kind, an image size that is not a positive integer
  pair, a non-finite principal
  point, focal length or constraint coordinate, a weight or `ridge` that is not a finite number >= 0, and a
  `maxIterations` that is not an integer >= 0.
- **Work limits** (inclusive, `RangeError` above them; the `MAX_WIDE_ANGLE_*` constants): for the solver and the
  renderer an image side of 30,000; for the renderer an area of 25,000,000 pixels; for the solver 256 constraints,
  8192 points on one, 32,768 in all, and `maxIterations` 500. `correctPoint`, `sourcePointForOutput` and
  `constraintRms` are not limited. The renderer also refuses a `k1` that is not finite and a `blend` outside 0 to 1.
- **Cancellation:** `options.signal` on the solve and, as a fourth argument, on the render. An aborted call throws
  `OperationAbortedError` and returns nothing. The signal is polled before each constraint of each evaluation and
  before each output row. Both calls are synchronous, so an abort that needs the event loop to turn (a click, a timer,
  a worker message) is not seen until they return.
- **Fit status:** `converged` is true only at a minimum within the bounds (a solver that cannot step, or is held
  against the fold of the radial model while the cost still slopes, reports false). `identifiable` is false when the
  data rows of the Jacobian, without the ridge, do not determine both parameters; `jacobianCondition` includes the
  ridge and does not show this. It is taken at the returned parameters and is infinite when it cannot be taken there.
  `constraintRms` leaves out lines with fewer than two points or weight 0, as the fit does; to measure a held-out
  residual, pass it a line the fit was not given.
- **Render:** output grid to source through the forward model, one alpha-weighted bilinear sample per pixel. Identity
  parameters copy the source byte for byte. `invalidPixels` on the result counts the output pixels with no valid
  inverse mapping: those the model sends outside the source (transparent) and those past a barrel fold, which are
  still painted with repeated content.

[repo] On the noise-free synthetic scene in the tests (five horizontals, five verticals, diagonals, true
`k1 = -0.2`, `blend = 0.6`) a probe run converged in 6 iterations to `k1 = -0.2001`, `blend = 0.5989`, constraint RMS
from 3.66 px to 0.0006 px, Jacobian condition about 50. Already-straight input returns exactly zero parameters.

### Failure modes (known)

- **k1 and blend are nearly degenerate.** To leading order both are a cubic radial term (`blend` is about
  `-4 * k1 * fn^2` for the compensating pair), so lines identify the combined radial profile better than either
  parameter. The condition number is reported for this. Expect wide parameter valleys with few constraints near the
  centre; the ridge picks the smallest pair.
- Rectilinear output only. There is no output-projection blend, no scale, no crop and no handling of content pushed out
  of frame. Rays at or beyond 90 degrees are refused (null).
- Barrel models fold past `r^2 = 1 / (3 * |k1|)`; points beyond that return null and a candidate that cannot correct
  every constrained point is rejected.
- The principal point and focal length are inputs, not estimated.
- Straight constraints on one line with only two points constrain nothing. One two-point `horizontal` or `vertical` line
  constrains only one combination of the two parameters (`identifiable` is false for either case).
- No outlier handling: one wrong constraint pulls the fit (the weight test shows the pull is controllable, not removed).

### Corpus plan

No automatic line detection is claimed. Before any detection or quality statement, build a corpus of at least: rectilinear
controls (no correction expected), mild barrel wide-angle, strong barrel, true fisheye (equidistant and stereographic),
architectural interiors with vertical lines off-centre, images with few or collinear-with-radius lines, and images with
curved scene content that must not be straightened. For each, record hand-marked constraint lines, an independent
reference correction (a calibrated lens profile where one exists), and the metrics: constraint RMS after correction,
residual on held-out lines not used for the fit, and parameter stability under leave-one-line-out.

## Open questions

1. **Back to layout resets the warp.** Photoshop's behaviour here is not established; we chose the simple, lossless-
   for-layout rule. Confirm and record any departure in `OVERRIDES.md` only if the operator decides to depart.
2. **Auto-level and vertical straightening** (Shift-click a line, level buttons) are not implemented: they need line
   input and a rule for how a leveled plane re-solves its destination quad.
3. **Seam content continuity.** Position continuity holds; parameterisation continuity does not. Measured
   (PEWORK-1391): with the top edge of one of two 50 px wide planes halved in length, the middle of the 100 px seam
   samples source row 50 from one side and row 66.7 from the other, a jump the two-pixel cross-fade only ghosts.
   Options: constrain neighbouring planes so that they agree along the edge, blend wider, or accept.
4. **Edge pixel fill.** The existing resampler returns transparent outside the source, so edge extension is not
   available through it, and crop is not implemented. A product choice among transparent, edge extension and crop is
   still needed; the ticket asks for it to be defined.
5. **Near-identity resampling.** The resampler's supersample count is `ceil(footprint)`, so a footprint of 1 + epsilon
   doubles the taps. The warp now snaps near-whole matrix entries (above); other callers of the resampler do not.
6. **Fit quality.** The DLT minimises an algebraic error, not reprojection error, and has no outlier rejection.
   A geometric refinement (and RANSAC if pairs come from detection) is a later card.
7. **Overlapping destinations.** Two valid quads can overlap after a warp. The renderer normalises total mask weight
   to 1 there but there is no stacking order or fold-over warning.
8. **Persistence and single-generation commit** (ticket step E): the model is plain data (`width`, `height`, `mode`,
   `planes`) and rendering reads the original pixels, so a commit can render once from the original. History,
   document format and layer handling are not designed here.
9. **Adaptive Wide Angle semantics** against the Adobe page, and whether an output-projection blend (stereographic at
   the periphery, as in the 2009 paper) belongs in scope before a mesh solver.
10. **Mask near vertices.** Four square planes meeting at a point still sum to one. Once the shared vertex is dragged
    and the edges slant, they do not: an opaque image comes out slightly see-through there (lowest alpha 248 of 255 with
    the default blend, 238 with a blend of 8, on 24 px planes).

Native captures still needed before any of this can be compared with Photoshop: a striped facade across a seam, a
three- and a four-plane junction, partial alpha, overlapping destinations, and content outside every plane.

## Not done

UI, store wiring, history, auto line detection, auto-level, crop and edge extension, GPU path, and any claim about
Photoshop parity.
