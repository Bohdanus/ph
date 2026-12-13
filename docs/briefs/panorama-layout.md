# Brief: Panorama layout reference (rotations, projections, memory)

- Work item: PEWORK-217 (PH-33-S13, parent PEWORK-124)
- Status: Draft for review. Reference only; nothing here is wired into tools, stores or rendering.
- Code: `src/util/panorama-layout.ts`, tests in `src/util/__tests__/panorama-layout.test.ts`. It uses `src/util/homography.ts` for the homography type and applying it.
- Not in this checkout: PEWORK-193 (registration), PEWORK-190, PEWORK-101. PEWORK-193's contract is stubbed, as the 10 Dec review suggested; there is no detector or matcher here.

## What this delivers

A pure-function layout stage for a camera that only rotates: from pairwise registrations to one rotation per image, the output projections (perspective, cylindrical, spherical), and a tile-wise memory model. It covers ticket steps B (a generator of known-rotation scenes: `rotationHomography`) and C (layout recovers known rotations). Step A (the literature) and step D (seams and blending) are not done; see below.

## Boundary with PEWORK-193

The module consumes a registration per image pair: `from`, `to`, the `homography` mapping `from` pixels to `to` pixels, the `inliers` that agree with it, and optionally the `matches` tried. Anything that can say "these two images relate by this homography, with this much evidence" can feed it. A pair that fails its own evidence is refused with a named reason and the layout carries on without it. Overlap-graph assembly, global consistency and projection live here; focus and exposure fusion do not.

## Camera model

- Shared intrinsics `K = [[f, 0, cx], [0, f, cy], [0, 0, 1]]`, square pixels, no skew, no lens distortion. The frame is `2 cx` by `2 cy`.
- `R_i` takes world rays to camera `i` rays. The pixel map from image `i` to image `j` is `H_ij = K R_j R_i^T K^-1`. So `K^-1 H_ij K` is `R_j R_i^T` times an unknown scale.
- The scale is removed by dividing by the real cube root of the determinant (the sign too), then the matrix is projected onto the nearest rotation (polar iteration). The distance from orthonormal before the projection, as the largest entry of `M^T M - I`, is the test for "not a pure rotation".
- Reproduced vector from the ticket: `K = [[1000,0,500],[0,1000,500],[0,0,1]]`, yaw 5 degrees gives `H = [[0.952617, 0, 108.944678], [-0.043578, 1, 19.886285], [-0.000087, 0, 1.039773]]`, `(500,500) -> (587.4887, 500)`, `(0,0) -> (104.7774, 19.1256)`. Recovering `H` from four corner correspondences with `H33 = 1` and forming `K^-1 H K` gives an orthonormality error of 0.075; after the cube-root division it is about 7e-16 and the yaw is 5.000 degrees. A test pins both numbers.

## Layout

1. Each pair is judged alone: non-finite, degenerate homography, too few inliers (default 12), inlier ratio below 0.3 when `matches` is given, or not a rotation (default error above 0.05). Placeholders until real matcher output is measured.
2. One pair per two images: the one with more inliers, then the earlier in the input; the others are `duplicate-pair`.
3. Accepted pairs form a graph. Connected components are found, and each is laid out from its root, the lowest image index, which gets the identity. A maximum-evidence spanning tree (most inliers first, ties by image index) composes the relative rotations.
4. Gauss-Seidel passes (chordal, inlier-weighted, root fixed) spread the disagreement of the pairs the tree did not use over the loop. A tree needs none.
5. The aggregate reprojection residual is the RMS distance, over every accepted pair, between the measured homography and the laid-out one at the four corners and centre of the image. It is checked against a declared threshold (default 2 px). Each pair being a good homography says nothing about whether a loop closes: three pairs each biased by 3 degrees are each accepted alone and the layout is refused as `loop-inconsistent`.
6. More than one component is refused as `disconnected`, with the groups named, and the image is not placed. `allowDisconnected` returns the components separately instead, each with its own root. No usable pair at all is `no-usable-pairs`.

The result is a function of the evidence: the order of the pairs does not change a bit of the output, and renumbering the images gives the same relative rotations.

## Projections

Perspective, cylindrical (`x = f lambda`, `y = f Y / sqrt(X^2 + Z^2)`) and spherical (`x = f lambda`, `y = f phi`), each with its inverse, plus `pixelToWorldRay`, `worldRayToPixel` and `imageOutline`. A perspective plane cannot show rays at or behind 90 degrees from its axis; a cylinder cannot show its poles. Both return null rather than a wrong point. Choosing the output centre and handling the wrap of a 360 degree panorama are not done.

## Memory model

`panoramaMemoryModel` is a model, not a measurement. Ten 24 MP images at RGBA16F (8 bytes per pixel) are 1.92 GB resident. A tile-wise multi-band stitch holds, per output tile, each overlapping image's padded tile plus a float32 weight plane, an accumulator, and a pyramid, all scaled by 4/3. For a 512 px tile, 5 pyramid levels (64 px padding each side, 576 px padded) and ten overlapping images that is 58,392,576 bytes, whatever the image count. It assumes a source tile can be read without decoding the whole image, which is not verified, and it leaves out the decode cache and the output file.

## Failure cases

| Case                           | What happens here                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Too little overlap             | `too-few-inliers` or `low-inlier-ratio`; the pair is refused, the image may end up disconnected            |
| Parallax or a near plane       | `not-a-rotation` (the homography is not close to a rotation)                                               |
| Degenerate or non-finite       | `degenerate-homography`, `non-finite`                                                                      |
| Biased loop                    | `loop-inconsistent` on the aggregate residual                                                              |
| Disconnected set               | `disconnected`, or separate components on request                                                          |
| Moving subjects, exposure step | Not detectable from a homography and its inlier count. Spec only: they belong to registration and blending |

## Measured

On exact synthetic homographies (six images, 11 degrees apart, with pitch and roll) the recovered rotations match the truth to about 1e-9 degrees and the residual is below 1e-6 px. With 0.3 px of noise on four-point estimates they stay within 0.1 degrees and 1 px. These are synthetic numbers on one scene; no real photographs, no timing.

## Acceptance status

- Layout recovers known rotations within tolerance on synthetic scenes: covered (0.1 degrees, noisy and exact).
- Memory model shows a bounded peak for 10 x 24 MP: covered as a model (see above), not measured.
- Failure cases return a clear refusal: covered.
- Three-view fixture (A-B, B-C, A and C do not overlap) with shuffled input, and C reported disconnected when B-C is removed: covered.
- Biased loop measured on the aggregate reprojection residual against a declared threshold: covered.

## Not done, and open questions

- Step A: Brown and Lowe (IJCV 2007) was not re-read for this brief; the stage list in the ticket is [recall]. Check it against the paper.
- Step D: seams, exposure compensation and multi-band blending are specification only.
- Focal length is given, shared and known. Estimating it from the homographies, which the paper does in bundle adjustment, is not done; the Gauss-Seidel spreading is not a bundle adjustment and is not claimed to be.
- Lens distortion, vignetting and the Photomerge correction options are not modelled; Photoshop's behaviour for them is [unverified] (help pages unreadable).
- The default thresholds (12 inliers, ratio 0.3, orthonormality 0.05, 2 px) are placeholders pending real matcher output.
- Feature detector licensing and size are PEWORK-193's question.
