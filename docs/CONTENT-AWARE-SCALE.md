# Content-Aware Scale: seam-carving reference brief

Status: **prototype reference, not wired into any tool, store or worker.** This brief is the
output of backlog item PEWORK-191 (plan key PH-33-S04). It records what the reference
implements, the decisions taken, and what is still open. It is not a product contract and makes
no claim about what Photoshop's Content-Aware Scale does internally.

- Code: `src/util/seam-carving.ts`
- Tests: `src/util/__tests__/seam-carving.test.ts`, and `seam-carving.bounds.test.ts` for the bounds
- Not done here: UI, history record, PH-19 soft-mask plumbing, worker offload, GPU path.
- Bounded since PEWORK-1381: requests are admitted before allocation and can run in slices (see "Bounds").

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
| Admission before allocation  | `admitSeamCarve`, `SEAM_CARVE_LIMITS`, `limits` option                                |
| Sliced, cancellable run      | `createSeamCarveJob`, `createSeamEnlargeJob` with `runSliced`                         |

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

## Bounds

`admitSeamCarve(request)` throws before a pixel is read or a buffer allocated, with a message that can
be shown to the user as it is. Every carving entry point calls it. Each limit can be overridden in `limits`.

| Limit                      | Default          | Why                                                                      |
| -------------------------- | ---------------- | ------------------------------------------------------------------------ |
| Source (`maxPixels`)       | 25 MP            | unchanged                                                                |
| Output (`maxOutputPixels`) | 50 MP            | enlarging only; the most a 25 MP source can give                         |
| Seams (`maxSeams`)         | 30,000           | longest side of a PSD                                                    |
| Memory (`maxWorkingBytes`) | 512 MiB          | order map and both masks at 25 MP are 475 MB plus the record             |
| Work, sliced (`maxWork`)   | 5e9 pixel visits | about 200 s at 40 ns a pixel; takes 400 seams from 4000x3000 (4.6e9)     |
| Work, blocking             | 1.25e8 visits    | about 5 s; `findSeam`, `carveSeams` and `enlargeSeams` hold their thread |

Work is the number of pixels all seam searches visit: `(count * lanes - count * (count - 1) / 2) * seamLength`.

**A page must use the jobs**, not the blocking functions: `runSliced(createSeamCarveJob(...), { signal })`
from `src/filters/sliced-runner.ts`, the runner the filter dialog uses. It yields about every 10 ms,
reports progress, and never gives a result once `signal` is aborted. The caller must abort when the
document, layer or dialog the run belongs to changes, and must not write to the source until the run ends.
The jobs give the same bytes as the blocking functions, which run the same units.

**Replay is not admitted again.** `applySeamRecord` is held to `maxPixels` only, as before, so a lower
work or memory limit never refuses a result that was accepted. Enlarging has no record: a history entry for
it must store the resulting pixels, or the order map for `insertSeams`, and not call `enlargeSeams` again.

There is no approximate preview and no fallback: a request runs exactly as asked or is refused.

## Memory and time

Peak bytes per source pixel, excluding the caller's input: 4 working RGBA + 4 result RGBA +
1 backpointer, plus 1 per mask, plus 8 with an order map (Int32 original-x, Uint32 order), plus
`4 * seamLength * count` for the record. Both axes cost the same: a horizontal carve writes its transposes
straight into those buffers. (Before PEWORK-1381 it made extra copies, and the model left out the
4 bytes a pixel of the one for the result.)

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

PEWORK-1381 measured it again in plain Node 24 on an Apple laptop, noise input, order map on: 30 to 58 ns per
pixel and seam from 1 to 24 MP on both axes (4000x3000: 482 ms vertical, 515 ms horizontal; 6000x4000: 903 ms
and 1,395 ms). In slices, 99% of units took under 5 ms. The first writes to a new buffer are slower and happen
a few times a run: up to 54 ms at 12 MP and 257 ms at 24 MP, horizontal enlargement being the worst.

Cost is linear in pixels per seam, so one seam at 24 MP would be of the order of one second and
at 60 MP of a few seconds; in that first run those two figures were **extrapolated, not measured**. Building an order
map for hundreds of seams at 24 MP is therefore minutes, which is why interactive drag needs the
map built once, off the main thread, and probably on a downscaled copy. The 60 FPS target in the
ticket is a target to measure; nothing here supports or refutes it.

Acceptance item "memory and time reported at 12, 24 and 60 MP" is **only partly met**: time was
run at 12 and 24 MP, memory is modelled, and 60 MP is neither run nor validated.

## Downscaled-order strategy (proposal, not built)

For sources the refusal rule rejects, or for drag at a usable speed: carve a downscaled copy
(for example long edge at most 2048), keep its order map, and resample the per-row seam
positions up to full resolution. The loss is that full-resolution seams are an approximation of
the downscaled ones, so full-resolution threshold equality does not hold. Needs a visual and
numeric study before it is admitted.

## Numerical comparison kit (PEWORK-1380)

**Native captures pending for every row.** The measurements below come from the CPU reference.
Adobe describes [scaling controls](https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/resize-adjust-resolution/preserve-visual-content-when-scaling-images.html)
including the reference point, dimensions, Amount and skin protection, and
[protecting content with a saved alpha channel](https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/resize-adjust-resolution/specify-content-to-protect-when-scaling.html).
Neither page specifies a seam cost, a mask threshold or an insertion kernel. Compare observable
geometry and pixels. A matching image cannot establish which algorithm produced it.

### Reproduce

From the checkout on Node 24 with dependencies installed, choose a **new** directory outside
the checkout. Its parent must exist. The exporter refuses an existing path.

```sh
node scripts/export-seam-corpus.mjs ../scale-capture
npx vitest run src/util/__tests__/seam-carving.corpus.test.ts
```

[The corpus](../src/util/__tests__/seam-carving.corpus.ts) generates fourteen 32 × 16 RGBA inputs
and nine grayscale protection maps under `inputs/`. [The tests](../src/util/__tests__/seam-carving.corpus.test.ts)
pin the input digest, including transparent RGB and masks. Keep the 30 comparison images in
`cpu/` separate from any native results. Record the commit and input digest with captures.
A changed digest requires a new capture set.

### Fixture matrix

Coordinates start at zero in the transformed raster. Width pairs below are independent shrink
and grow operations from the same original. Height stays 16 except in the final row.

| Inputs                                   | Target widths | CPU observations to compare                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bare`                                   | 24, 40        | Shrink loses all five red left markers and all 48 green pixels. Seven blue right markers survive. The yellow line stays straight at x=6 on shrink and x=22 on growth. Growth yields 80 exact green pixels.                                                                                                                                       |
| `island`                                 | 24, 40        | Full protection on the green rectangle keeps its 6 × 8 extent at y=4, starting at x=0 and x=4 respectively. Shrink loses all 16 yellow pixels. Growth retains 16.                                                                                                                                                                                |
| `barrier`                                | 24, 40        | The full-width white mask row at y=7 is unavoidable. Each seam intersects it once. Both outputs equal `bare` byte for byte.                                                                                                                                                                                                                      |
| `free`, `soft`, `below`, `above`, `hard` | 31, 33        | Only the sample at (1,7) changes between masks, taking values 0, 64, 95, 96 and 255. Up through 95 the green column disappears on shrink and growth inserts grey 96 at x=2. At 96 and 255 the yellow column disappears instead and growth inserts grey 128 at x=19. The crossover is specific to this black-to-white contrast and mask geometry. |
| `innerRed`, `innerBlue`                  | 31, 33        | Protect all columns except x=2 and x=18. Change only the transparent neighbor at x=1. Both variants keep green at x=2 and lose yellow at x=18 on shrink. Growth inserts grey 72 at x=19.                                                                                                                                                         |
| `red`, `blue`                            | 31, 33        | Hidden colors differ at x=1 and x=3. Alpha and all visible samples agree between the pair in each direction. Growth at (1,0) gives grey 96 with alpha 128. Shrink there gives green with alpha 128.                                                                                                                                              |
| `face`, `skin`                           | 24, 40        | Both contain the same schematic face and two swatches. Shrink keeps 24 exact warm pixels without the hook and 98 with it. With the hook, growth yields 104. This tests pigment sensitivity only. Photographic face quality remains unmeasured.                                                                                                   |
| `skin` in two passes                     | 24 × 12       | Width then height closes the gap at x=6. Height then width preserves it. Both have 98 warm pixels, but 12 pixels differ at x=6 and x=11 over the first six rows. Recompute the hook each pass.                                                                                                                                                   |

### Native protocol and thresholds

1. Share a session with PEWORK-1379 for control and transaction observations. Log build, OS,
   GPU mode, color settings, actual target dimensions and accepted control values. Work on
   an ordinary RGB 8-bit layer, unscaled, with room for growth. Preserve the full input rectangle.
   Verify the imported mask values and source samples before scaling. If the import normalizes
   hidden colors, mark the hidden-RGB comparison inconclusive.
2. Use top-left anchoring, unlinked dimensions, Amount 100%, and 75% or 125% width for
   24 or 40 pixels. For 31 or 33 use 96.875% or 103.125%. Use the matching `-mask` image
   as a saved alpha channel under Protect where supplied. Otherwise leave Protect unset.
   Enable Protect Skin Tones only for `skin`. For the two-pass pair, commit each axis separately
   at 75% with the other axis unchanged. Record unavailable controls or rounded dimensions.
   The reference's remove mask is outside this comparison.
3. Repeat each case twice from the original, save lossless RGBA and record transformed bounds
   before cropping to them. Require exact dimensions, matched coordinates and repeatable
   samples before drawing conclusions. Keep both captures and flag unstable results.
4. For this investigation flag any missing marker, any one-pixel difference in position,
   line span or subject extent, or any change in exact-color count. Count opaque green
   (0,255,0), yellow (255,255,0) and warm (200,150,120) separately. Compare the alpha byte
   at every coordinate and RGB wherever alpha is nonzero. Record maximum absolute byte
   difference and number of differing pixels. Flag a single differing byte for inspection.
   These are diagnostic thresholds chosen to expose small differences. They do not define a
   product acceptance tolerance or justify changing the solver.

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
7. **Limits.** 25 MP and 512 MiB rest on the memory model, not on measured peak RSS, and 200 seconds is a judgement
   of how long a cancellable run may take.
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
