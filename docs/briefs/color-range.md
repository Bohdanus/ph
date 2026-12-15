# Brief: Color Range and Wand CPU reference

- Work item: PEWORK-129 (PH-35-S03), parent PH-35. Related: PH-04 (contracts), PH-19 (combination), PH-20 (adapters), PH-13.
- Status: Draft for review. Reference only; nothing here is wired into the Magic Wand, the toolbar or a store, and no GPU code exists.
- Code: `src/util/color-range.ts`, tests in `src/util/__tests__/color-range.test.ts`. The legacy Wand (`src/util/flood-fill.ts`, `src/tools/magicWand.ts`) is not touched.
- Not in this checkout: text14 (the spec the ticket cites) and the PH-04, PH-19 and PH-20 contracts. The numbers below are this brief's own choices, each with its reason and each open to change before anything depends on them.

## What this delivers

The "CPU membership/coverage and connected-component oracles" of the ticket's second step, and the label budget that the GPU step must reserve against. In three parts: a colour distance with two named metrics, a coverage per pixel from the distance to the nearest of up to 64 samples, and the connected components of the pixels with coverage, labelled whole or tile by tile with the same answer.

It does not deliver the document-space controls (PH-20), the combination with an existing selection (PH-19), persistence of a fuzzy result, or any GPU classification. Those are stated again under "What is not known" and "Acceptance".

## Decisions

**1. Two metrics, each named and versioned, and the old one is the old code.** `rgba-euclid-v1` calls `getMagicWandColorDistance` and `getToleranceDistance` from the existing Wand, so it cannot drift from it; a test compares `classify` at fuzziness 0 with `createAllMatchingMask`, and `selectColorRange` with `createContiguousMask`, on random images. `lab76-alpha-v1` is new. A selection records the metric string, so an old document reloads under the rule that made it. Changing a constant of either metric means a new string, never an edit.

**2. The Lab metric is CIE76 on the stored sRGB bytes, D65.** The bytes are taken as sRGB with no colour management (the document's profile is not consulted here), the sRGB curve is undone exactly (the 0.04045 knee and the 2.4 power), the matrix is the published sRGB D65 one (0.4124564 and so on), the white is 0.95047, 1, 1.08883. CIE76 (plain Euclidean in Lab) was chosen because it is one subtraction and a square root on a GPU and is exactly reproducible; CIE94 and CIEDE2000 fit perception better in saturated colours, but they have branches and a hue term that make a bit-for-bit CPU and GPU match harder, and no measurement here says they are needed. That is a judgement, not a result (see "What is not known"). Black against white comes out at 100.000004, not 100: the published matrix rows add to 1.0000001 for Y.

**3. Alpha is part of the distance, and a transparent pixel has no colour.** The colour term is multiplied by `min(alpha_p, alpha_q) / 255`, so two fully transparent pixels are at distance 0 whatever their stored RGB, and a half-transparent pixel is compared on a half-strength colour. The alpha term is `(alpha_p - alpha_q) / 255 * 100`, so transparent against opaque is 100 whatever the colours (the span of L*, so alpha is as large a difference as black against white). The two terms are combined as a root of the sum of squares. The legacy metric keeps its own treatment (RGB of a transparent pixel still counts); that is part of keeping it unchanged.

**4. The slider means a share of the metric's largest distance.** The legacy slider is a share of 510 (tolerance 32 gives 163.2). The Lab slider is a share of `LAB_FULL_SCALE`, 277.6, which is built from 259, the largest CIE76 distance between two sRGB colours rounded up (258.68, blue against green; a test finds it over the cube's eight corners and checks the constant), and the 100 of alpha. So a slider value is comparable across metrics only as a share, not as a distance: tolerance 32 is 163.2 legacy units and 88.8 Lab units. The slider is clamped to 0 to 100 as the legacy one is; a non-finite value throws.

**5. Fuzziness is the share of the tolerance, from the far end, over which coverage falls from 1 to 0.** Coverage is 1 up to `threshold * (1 - fuzziness)` inclusive, 0 from `threshold` on, and a straight line between. At fuzziness 0 the two ends meet and the test is the legacy `distance <= threshold`, including the pixel exactly at the threshold. At any positive fuzziness the pixel exactly at the threshold has coverage 0; that is the one place a fuzzy result differs from a hard one at the same tolerance, and it is the reason `selectedPixelCount` counts coverage above 0, not 1.

**6. Several samples are a union by the nearest sample.** A pixel's distance is the minimum over the samples, so the order of the samples cannot matter (a test reverses them, for both metrics) and the coverage equals the maximum of the single-sample coverages. 1 to 64 samples; 0 or 65 throws. How samples are aggregated into a single colour (an average over a 3 by 3 or a 5 by 5 as the legacy sample size does) is the caller's job and is not decided here.

**7. A coverage is a float, and quantizing is a separate named step.** `classify` returns a `Float32Array` in [0, 1]. `quantizeCoverage` rounds half up to 0 to 255 and clamps; `supportOf` is coverage above 0. The components see only the support, so a faint pixel joins what it touches, as a hard Wand would join a pixel at the threshold; a fuzzy edge does not change which region the seed is in, only the weight of the edge pixels. Nothing here writes a one-bit field.

**8. Components are numbered by their first pixel in reading order, for both connectivities and every tile size.** `labelComponentsFlood` is the plain flood fill and is the oracle. `TiledLabeler` does each tile alone with a union-find and then unions across tile edges and corners over the neighbours earlier in reading order (west, north-west, north, north-east for 8; west and north for 4), and renumbers by first pixel. So the tile size is only a unit of work and of cancellation; a test checks every 4 by 4 image (65,536) and every 3 by 5 image (32,768) for tiles 1 to 4, both connectivities, against the oracle, and random 37 by 29 images at four densities for tiles 1 to 64.

**9. A job publishes only for its own key.** `step(count)` labels up to `count` more tiles in row-major order; `cancel()` stops it; `finish(liveRevision)` returns the labelling only when every tile ran, it was not cancelled and the live revision equals the one it was made for, otherwise `null`. The revision is a number the caller owns (the PH-19 composite revision when that exists). No timing is involved, the same rule as the hover atlas.

**10. The contiguous mode is the component that holds the seed.** The seed is floored, as the legacy Wand floors a pointer position; a seed outside the image, or on a pixel with no coverage, gives an empty selection (the legacy result for a mismatching seed). The default connectivity is 4, as the legacy Wand's; 8 is explicit. The kept pixels keep their coverage.

**11. The label budget is exact and it is large.** A pixel starts a provisional label only when none of the neighbours the pass has already seen is set, so the starters are pairwise non-adjacent: at most `ceil(w*h/2)` per tile for 4-connectivity and `ceil(w/2) * ceil(h/2)` for 8, summed over the tiles with the partial edge tiles counted at their real size (a test reaches the bound with a checkerboard and never exceeds it on random images). `workspaceBytes` is the typed-array cost of the whole run: 4 bytes of coverage, 1 of support, 4 of provisional labels and 4 of final labels per pixel, plus two 4-byte tables of `labels + 1` entries. With tiles of even area (64, 256 and 1024 were computed) that is 17 bytes a pixel for 4-connectivity and 15 for 8, and the same at every one of those sizes: 4000 by 3000 is 195 and 172 MiB, and 10000 by 10000 (`MAX_CREATABLE_DOCUMENT_PIXELS`) is 1621 and 1431 MiB. A tile of odd area rounds up per tile, and a one-pixel tile bounds at 21 bytes a pixel. So a larger tile does not shrink the memory of this design; it only lets work stop and resume. A GPU build that cannot spend that has to cap the label count and fail admission, which is why the bound is exposed rather than assumed.

## Results

Measured once in Node under Vitest on this Mac (a single run, so the figures are an order of magnitude, not a benchmark), on a 4000 by 3000 image of smooth gradients plus noise, tolerance 12, fuzziness 0.5, one sample from the middle.

| Step                                           | Time             | Notes                              |
| ---------------------------------------------- | ---------------- | ---------------------------------- |
| `classify`, `rgba-euclid-v1`                   | 189 ms           | 1.50 million pixels in the support |
| `classify`, `lab76-alpha-v1`                   | 1096 ms          | 2.48 million pixels in the support |
| `labelComponents`, tile 256, 1024, 4000        | 227, 206, 212 ms | 21,476 components, connectivity 4  |
| `labelComponentsFlood`                         | 60 ms            | the same 21,476 components         |
| `selectColorRange`, Lab, contiguous, tile 1024 | 1258 ms          | 577,161 pixels                     |

The Lab pass is about six times the legacy one, almost all of it the per-pixel conversion with a power and a cube root and two small allocations; it is not optimised (a 256-entry table for the curve would give identical bits and is the obvious first step). The tiled labeller is about three and a half times the plain flood fill, because its parent table is a plain array and it makes two passes. Neither figure says anything about a GPU.

What the metric changes, for the same step in RGB (distance in the metric's own units, and as a share of its full scale):

| Step                         | Legacy       | Lab         |
| ---------------------------- | ------------ | ----------- |
| dark blue, B +32             | 32.0 (6.3%)  | 21.9 (7.9%) |
| mid green, G +32             | 32.0 (6.3%)  | 16.8 (6.0%) |
| red, R +32                   | 32.0 (6.3%)  | 13.1 (4.7%) |
| light grey, +32 each channel | 55.4 (10.9%) | 11.4 (4.1%) |
| dark grey, +32 each channel  | 55.4 (10.9%) | 15.4 (5.5%) |
| green to yellow-green, R +64 | 64.0 (12.5%) | 9.2 (3.3%)  |

Under the legacy rule a grey step counts for almost twice a single-channel step of the same size, and the same step costs nearly three times as much in light grey as in a dark blue under the Lab rule, which is the point of a perceptual metric. These are seven hand-picked pairs, not a sample of photographs: they show that the two metrics disagree and in which direction, not that the Lab one selects what a person means more often.

## Tests

54 tests: the legacy metric's equality with the old functions; the Lab metric against reference values (black, white, the three primaries, mid grey), the sRGB knee, symmetry, the 259 constant, the alpha rules and the tolerance mapping; `coverageAt` at both ends, on the ramp and monotone; `classify` against `createAllMatchingMask`, for several samples in both metrics and in any order, on float and byte input, and every refusal; quantizing and the support; hand-made labellings, every 4 by 4 and 3 by 5 support against the oracle for both connectivities and tile sizes, random images over tiles, a corner join and a serpentine; the job (steps, cancel, stale revision, early finish); the label budget (the bound, never exceeded, the byte counts); `selectColorRange` (two blobs split by a column, legacy equality, empty seeds, diagonal joins at 8, tile independence, a fuzzy bridge, bounds, an empty image).

Mutation check: 148 hand-made changes to the module (constants, comparison operators, the matrix, the curve, the alpha rule, the ramp, each guard, each neighbour, each tile edge, the budget formulas), run one at a time against the suite. The first run left 20 alive and 1 not applicable (a pattern that prettier had reformatted); nine of those were test gaps and are closed (the alpha and sample-count constants as literals, two size refusals, the Lab union over several samples, the labeller's constructor checks, a tile that is not a positive integer, a connectivity of 8 only, the nearest-sample rule for Lab). Two redundant shortcuts were removed from the module before that run because reading showed their absence changed nothing: the fuzziness-0 test in `coverageAt` (which `distance >= threshold` already covers) and a "seed is set" guard around the keep loop. In the final run 137 of 148 are caught and 11 are alive; each of the 11 is an equivalent mutant, checked in the code:

- `f-cmp` (`>` to `>=` at the Lab knee) and `v-far` (`>=` to `>` at the threshold): at the one value where they differ both branches return the same number (the two arms of the Lab function meet at 6/29; the ramp is 0 at the threshold).
- `fl-ny0`, `fl-nyh`, `tl-ny0`, `sel-in2`, `sel-in4` (a row bound left out): a row outside the image gives an index outside the typed array, which reads as `undefined` and is skipped by the next test. The bounds are kept as the plain statement of intent.
- `lt-y1` (the last tile row not clamped): the same, for the row loop of a partial tile.
- `lt-ne2` (the north-east join bounded by the image and not the tile): the pixel it would join is in the next tile, which has not been labelled yet, so its provisional label is 0 and `join` returns; true for any caller, because tiles are labelled once and in row-major order.
- `cl-lab` (Lab samples converted also for the legacy metric) and `lc-tile` (the default tile is one pixel, not the image): the answer is the same by design; only the cost differs.

## Review

Free read-only review (Solar Mini 4.5, three slices: the metric and the coverage; the two labellers; the selection, the budget and the byte counts; two controls with a planted bug each, a strict instead of inclusive inner edge in `coverageAt` and a missing north-east neighbour in the seam pass). Both controls were found, the second with a concrete 2 by 2 counter-example; the first was the first of six findings, the other five being artefacts of the slice (names the slice did not include). The three real slices came back NONE. A reviewer that finds nothing is weak evidence on its own; the oracles and the mutation run are the evidence.

## What is not known

- **Whether CIE76 is good enough.** Nothing here compares it with CIE94 or CIEDE2000, or with the legacy rule, on photographs, skin or a corpus of selections; the six pairs above are a demonstration. The ticket keeps skin-tone and semantic presets out of this release, and this brief does too.
- **The GPU half of the ticket.** No classification or merging prototype exists, so there is no membership comparison, no timing, and no admission. What is ready for it: an exact label budget, the per-pixel formulas in plain double arithmetic (a GPU computes them in float32, so a tolerance for the comparison has to be chosen, and pixels within a rounding of the threshold may differ), and the exhaustive component fixtures to compare against.
- **How a fuzzy result is stored and reloaded.** The reference returns float coverage; the persistence, its quantization (if any) and the history entry belong to PH-19 and PH-04, which are not in this checkout.
- **The document-space controls and the sample aggregation** (a point sample or an average over a window, and sampling from the layer or from the composite) are PH-20's.
- **Colour management.** The distance is on the stored sRGB bytes. A document in another profile, or a 16-bit or float document, is not handled by this module.
- **Whether the label budget is acceptable.** 17 bytes a pixel is 1.6 GB at 100 million pixels for the worst case, which only a checkerboard reaches; a smaller cap with an admission failure is likely and is a decision for the GPU step.
- **Performance of the reference** beyond the single run above.

## Acceptance, against the ticket

- Membership and coverage match frozen CPU fixtures: the legacy metric **met** by equality with the existing mask builders on random images; the Lab metric **met against published reference values and its own invariants**, not against an independent implementation (none is available in this checkout), so the matrix, the white point and the curve are checked by the standard values only.
- Contiguous components respect the declared connectivity across tile edges and corners: **met**, exhaustively for the small sizes and by random images, against the flood-fill oracle.
- Historical Wand rendering unchanged: **met by construction** (no existing file is changed, and the legacy metric calls the old functions).
- New fuzzy results persist without quantization into the old one-bit field: the reference **does not quantize**; persistence is **not done**.
- Accepted selections have stable history and native reload; stale jobs and failed GPU admission preserve document state: the stale-job rule **met** for the labeller (revision and cancel), tested; history, reload and admission **not done**.
- GPU classification, tile merging, resource receipts, boundary tests on a GPU: **not done**.
- Existing Wand and component tests, mask-combination, undo and budget checks: the existing Wand tests are untouched and are not rerun by this brief; combination and undo are **not done**; the budget is **computed**, not reserved.
