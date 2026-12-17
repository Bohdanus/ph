# Content-Aware Scale: seam-carving reference brief

Status: **prototype reference, not wired into any tool, store or worker.** This brief is the
output of backlog item PEWORK-191 (plan key PH-33-S04). It records what the reference
implements, the decisions taken, and what is still open. It is not a product contract and makes
no claim about what Photoshop's Content-Aware Scale does internally.

- Code: `src/util/seam-carving.ts`
- Tests: `src/util/__tests__/seam-carving.test.ts`
- Not done here: UI, history record, PH-19 soft-mask plumbing, worker offload, GPU path.

## What exists

A dependency-free CPU implementation on RGBA 8-bit buffers:

| Capability                   | Where                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| Forward-energy cost + DP     | `findSeam`, `carveSeams` (`energy: 'forward'`, default)                               |
| Backward energy (comparison) | `energy: 'backward'`: gradient magnitude, the 2007 formulation                        |
| Vertical and horizontal      | `axis`; horizontal is transpose, carve vertically, transpose back                     |
| Seam removal                 | `carveSeams` (re-runs the DP after every seam)                                        |
| Seam insertion               | `insertSeams`, `enlargeSeams`                                                         |
| Protect and remove masks     | `protect`, `remove`: Uint8 0..255, carved with the pixels                             |
| Protect-weight hook          | `protectWeight(r,g,b,a,x,y) => 0..1`, merged into `protect` with max                  |
| Example hook                 | `skinProtectWeight`: a crude YCbCr box, a heuristic only                              |
| Deterministic tie-breaking   | parent preference `j-1`, `j`, `j+1`; final row smallest `x`                           |
| Recorded seam order          | `SeamRecord` (replay) and the optional order map (`recordOrder`)                      |
| Replay                       | `applySeamRecord(image, record, count?)`, no energy computation                       |
| Threshold resize             | `resizeFromOrder(image, order, axis, k)`                                              |
| Memory model and refusal     | `estimateSeamCarveMemory`, `SEAM_CARVE_MAX_PIXELS`, `SeamCarveError` code `too-large` |

## Decisions

1. **Forward energy** follows the 2008 formulation: a seam is priced by the new adjacencies its
   removal creates (`cu`, `cl`, `cr`), not by the pixels it deletes. A test referees the DP
   against a direct count of inserted edges over every seam of tiny images.
2. **Pixel metric** is L1 on alpha-premultiplied RGBA (colour times alpha, alpha times 255).
   All values are integers, so costs are exact in a Float64 and ties are real ties. A fully
   transparent pixel compares as "nothing" whatever RGB it stores.
3. **Missing neighbours cost zero.** Removing a border pixel inserts no edge on the missing side.
   Consequence: under forward energy, peeling a straight border column is free, so an unmasked
   carve eats the image edge first (see open question 1).
4. **Masks are bias, scaled by a provable bound.** The bias unit exceeds the largest possible
   cost of a seam that touches no mask pixel, so `protect = 255` pixels are never taken while a
   seam that avoids every protected pixel exists. The bound is a little loose (it prices every row,
   including the first, at the most expensive diagonal step), and it is needed in full: a free seam
   can be forced into a staircase of maximum-cost steps by pinned pixels, and a test builds that case.
   Soft values (below 255) are a proportional penalty and carry no such guarantee. Overlapping protect
   and remove sum. A `protectWeight` hook value is clamped into 0..1; NaN and the infinities are
   ignored.
5. **No full cost map.** Forward energy depends only on pixels, so the DP keeps two Float64 rows
   plus a 1-byte backpointer per pixel.
6. **Order map semantics** match the ticket: one Uint32 per source pixel holding the rank of the
   seam that removed it, `count` for survivors. The image after `k` seams is exactly the pixels
   with rank `>= k`, so any smaller size is one threshold. Tests check threshold resize against
   iterative carving at every `k`, on both axes.
7. **Replay is the record.** Seams are stored in the coordinates of the image at the time of
   removal, so replay needs no energy code and no source of nondeterminism.
8. **Enlargement** inserts, after each seam pixel from the removal pass, the alpha-weighted mean
   of its two neighbours across the seam (the pixel itself stands in at a border). It is
   implemented and size-tested; the ticket excludes any quality claim until removal is verified.
9. **Refusal rule.** Sources above `SEAM_CARVE_MAX_PIXELS` (25,000,000) throw `too-large`
   unless the caller raises `maxPixels` (it must be finite and positive; `Number.MAX_SAFE_INTEGER` disables the guard). The number is a placeholder (see "Measured").
   Every function that takes the source image honours the option: `findSeam`, `carveSeams`, `enlargeSeams`,
   and the consumers of a carve, `applySeamRecord(image, record, count, { maxPixels })`,
   `resizeFromOrder(image, order, axis, k, { maxPixels })` and `insertSeams(image, order, axis, k, { maxPixels })`.
   A record or order map made under a raised limit can only be replayed, thresholded or inserted under the same limit.

## Memory and time

Peak bytes per source pixel, excluding the caller's input: 4 working RGBA + 4 result RGBA +
1 backpointer, plus 1 per mask, plus 8 with an order map (Int32 original-x, Uint32 order), plus 4
more for a horizontal carve with an order map, plus `4 * seamLength * count` for the record.

| Source | Vertical + order map, no masks (model) |
| ------ | -------------------------------------- |
| 12 MP  | about 204 MB                           |
| 24 MP  | about 408 MB                           |
| 60 MP  | about 1,021 MB                         |

These are the module's own arithmetic (`estimateSeamCarveMemory`), checked by a unit test for
internal consistency only. **They were not validated against a process memory measurement.**

### Measured (single local run, not a benchmark)

One run on an Apple M3 Pro, inside the vitest/jsdom harness, random-noise opaque input, 3
vertical seams with an order map, including allocation and extraction:

| Source            | Time per seam |
| ----------------- | ------------- |
| 1 MP              | about 45 ms   |
| 4 MP              | about 204 ms  |
| 12 MP (4000x3000) | about 533 ms  |

Cost is linear in pixels per seam, so one seam at 24 MP would be of the order of one second and
at 60 MP of a few seconds; those two figures are **extrapolated, not measured**. Building an order
map for hundreds of seams at 24 MP is therefore minutes, which is why interactive drag needs the
map built once, off the main thread, and probably on a downscaled copy. The 60 FPS target in the
ticket is a target to measure; nothing here supports or refutes it.

Acceptance item "memory and time reported at 12, 24 and 60 MP" is **only partly met**: time was
run at 12 MP, memory is modelled, and 24 and 60 MP are neither run nor validated.

## Downscaled-order strategy (proposal, not built)

For sources the refusal rule rejects, or for drag at a usable speed: carve a downscaled copy
(for example long edge at most 2048), keep its order map, and resample the per-row seam
positions up to full resolution. The loss is that full-resolution seams are an approximation of
the downscaled ones, so full-resolution threshold equality does not hold. Needs a visual and
numeric study before it is admitted.

## Open questions

1. **Border cropping.** Forward energy makes a straight edge seam free. Options: a border penalty,
   pad-and-clamp neighbours (what many implementations do), or require a protect border. Which
   matches the product intent?
2. **Skin protection.** `skinProtectWeight` is a fixed YCbCr box. Should the product ship any
   colour heuristic at all, or only accept masks from PH-19 and a segmentation model? The ticket
   defines it as an optional protect mask, not an accuracy claim; this reference agrees.
3. **Soft mask semantics.** Soft protect is a proportional penalty only. Does the product need a
   thresholded hard protect, or is the soft behaviour acceptable?
4. **Pixel metric.** Premultiplied RGBA L1 versus a luma or Lab metric. Not compared on content.
5. **Insertion.** Mean-of-neighbours insertion is the simple 2007 variant. Large enlargements
   and multi-pass enlargement are not studied; the reference allows up to width-1 seams.
6. **Straight lines and faces.** Seam carving distorts both without protection. Stays opt-in.
7. **Memory refusal number.** 25 MP is a placeholder; it should come from measured peak RSS.
8. **History (step E).** What the history record stores: resulting pixels, or source reference plus
   `SeamRecord` (replayable, smaller) plus parameters. Needs the PH-11 decision.
9. **Source confirmation.** The papers named in the code header are cited from memory of the
   literature and still need to be confirmed against the originals (step A of the ticket).

## References (to confirm)

- Avidan and Shamir, "Seam Carving for Content-Aware Image Resizing", SIGGRAPH 2007.
- Rubinstein, Shamir and Avidan, "Improved Seam Carving for Video Retargeting", SIGGRAPH 2008.
- Chai and Ngan, YCbCr skin-colour range used by the example hook (heuristic; not verified here).

## Validation run

Unit tests only: connected seams, minimality against brute force, the tie-breaks against an
independent reference search on tie-heavy random images (pinned columns included, both energies),
the alpha term of the pixel metric, forward versus backward known case, protect and remove masks
(including the worst case for the bias bound), hook equivalence and clamping, removal-then-insertion
size and the inserted pixel for non-opaque neighbours, determinism, replay, order-map threshold
equivalence, input validation, and refusal (the pixel limit passed through to replay, threshold
resize, insertion and enlargement, on a source above the default limit). No browser, no visual
review of output quality.

`docs/README.md` lists this file, and `scripts/__tests__/docs-index.test.mjs` fails for any tracked
markdown document the index does not name.
