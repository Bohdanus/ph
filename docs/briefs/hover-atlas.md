# Brief: Hover candidate atlas (reference)

- Work item: PEWORK-156 (PH-27-S02), parent PEWORK-109 (PH-27). Related: PEWORK-155 (lasso prompts), PEWORK-157 (ROI re-encode), PEWORK-113 (PH-26, the model export), PH-09 (reservations), PH-19.
- Status: Draft for review. Reference only; nothing here is wired into the app and nothing runs a model.
- Code: `src/util/hover-atlas.ts`, tests in `src/util/__tests__/hover-atlas.test.ts`.
- Not in this checkout: text14 (the spec the ticket cites), PH-09's reservations, PH-26's exported decoder. The spec's numbers (12 by 12 prompts, batches of 32, 0.80, 0.88, 0.72, 0.85, a 512 by 512 hit map) are the ticket's claims about text14, adopted as defaults and kept as options; section "What is not known" lists what each depends on.

## What this delivers

Step A of the ticket (the CPU reference of the filter and the suppression, deterministic), the hit map build and lookup of step C without the overlay, and the pure half of step B: the rule for which batches may publish and the bookkeeping of batches. The scheduler, the PH-09 reservations, the presentation-pass overlay and the measurements on named devices (steps B and D) are not here.

The input is what a decoder returns for a grid of point prompts: up to three masks per prompt (SAM 2 multimask output), each a 256 by 256 logit grid with a predicted IoU. The output is a short list of candidates (a 64 by 64 bitmask, a box, a score, a parent link), a two-channel hit map, and a count of what was dropped and why.

## Decisions

**1. The filters follow the reference generator, read from its source on 2026-12-12.** In `sam2/automatic_mask_generator.py` a proposal is kept when `iou_preds > pred_iou_thresh` (strictly above; the filter is skipped at 0.0) and `stability_score >= stability_score_thresh` (at least), and the stability score of `sam2/utils/amg.py` is the count of logits above `mask_threshold + offset` over the count above `mask_threshold - offset`, with offset 1.0 and threshold 0.0. The prompts sit at cell centres, `offset = 1 / (2 n)`, row-major with x fastest. The module uses the same comparators and the same score, so a result can be compared to the reference's. Where the spec differs on purpose it is an option: 12 by 12 prompts (reference default 32 by 32), stability 0.88 (0.95), suppression by overlap of the bitmasks at 0.72 (the reference runs NMS on boxes at 0.7, scored by the predicted IoU), batches of 32 (64).

**2. Every batch is reduced the moment it arrives.** One batch of 32 prompts with three masks each is 96 logit grids of 256 KB in float32, 24 MiB. Keeping all 144 prompts' logits would be 108 MiB. `analyse` filters one proposal, packs it to a bitmask and drops the logits, so the builder only ever holds bitmasks (512 bytes each) and the peak is one batch (`atlasBytes` reports it). The consequence is that the click commit cannot read logits from the atlas: a candidate carries its `point` and `mask` index, and the commit reruns the decoder for that prompt (one call, on the cached embedding) and takes the full logits from it. Keeping float16 logits for 64 candidates would be 8 MiB (16 MiB in float32); whether one extra decoder call at click time is cheaper than that is a device measurement.

**3. The bitmask is a majority vote, 64 by 64.** A cell covers 4 by 4 logit texels and is set when more than half of them are above the mask threshold, so a tie is unset. "Any texel" would grow every mask by up to a cell on all sides; "the centre texel" would make the cell depend on one noisy value. 64 by 64 is 4096 bits, 512 bytes, 128 words; 64 candidates are 32 KB. The side is an option from 32 to 256 (128 bytes to 8 KB per mask).

**4. Suppression is by overlap of the bitmasks, strictly above 0.72, in a canonical order.** The order is predicted IoU descending, then the lower prompt index, then the lower mask index, so the result does not depend on the order batches arrived in and two equal scores never depend on the sort's stability. A candidate that overlaps a kept one too much is counted as suppressed; one that would be the 65th is counted as capped. The pair test has two exact shortcuts: boxes that do not overlap cannot overlap in cells, and the IoU is at most min(area) / max(area), so a pair whose area ratio is already at or below the threshold cannot exceed it. Both are exact (a correctly rounded division keeps the order), and the test runs the shortcut against the plain count on every pair of 12 random scenes. On the synthetic scene below only 8 percent of the pairs reach the count.

**5. Candidate ids are 1-based, in suppression order, and 0 means none.** The hit map is 16 bit per channel, so at most 65535 candidates; the default cap is the spec's 64.

**6. Parents are containment, nothing more.** A candidate's parent is the smallest strictly larger candidate that holds at least 85 percent of it, the lower id among equals. Up to 15 percent of the smaller one may stick out, so the boxes need not nest. This is geometric nesting only (the ticket's warning): the UI may say "larger object under the cursor", not "part of".

**7. The hit map has two channels: the smallest candidate covering a texel and the next larger one covering it.** Painting the candidates largest first leaves the smallest in channel 0 and the one painted before it in channel 1; for equal areas the lower id is painted last, so it is the smaller. Channel 1 is the second smallest cover, not the parent: it needs no threshold and also works where two objects overlap without nesting. The parent links are separate (`ancestry`).

**8. A 512 by 512 hit map from 64 by 64 bitmasks holds no information beyond them.** Each bitmask cell fills an 8 by 8 block. On 9504 by 6336 the three scales are: a hit texel 18.56 by 12.375 document pixels, a logit texel 37.1 by 24.75, a bitmask cell 148.5 by 99. So the 1 MiB hit map is 64 times the 16 KiB of facts it is made of (64 by 64 cells, two channels, 16 bit), and the spec's "18.6 by 12.4" is not the resolution of the highlight. The module takes both sides as options (`packSide` 32 to 256, `hitSide` a multiple of it): a 256 bitmask (8 KB per mask, 512 KB for 64) with a 512 hit map is real 512 resolution at the logit grid's own limit; a 128 hit map from 64 cells is the same picture as the default at 64 KiB. Which to ship depends on whether a blocky outline is acceptable for a hint, and is a corpus and device decision.

**9. A late batch cannot publish, by key equality and not by timing.** The key is the composite revision, the selection revision and the model. A builder is made for one key: `submit` rejects a batch tagged with another key (`stale-key`), a batch after `cancel` (`cancelled`), a batch twice, an unknown batch, and a whole batch with one bad proposal (a prompt outside the batch, two proposals for one prompt and mask, a malformed one) without keeping part of it. `build(live)` returns the atlas only when every batch is in and `live` is still the builder's key, so an edit that moves the live key while a builder finishes cannot publish its atlas. Batches may arrive in any order; the result is the same bytes.

**10. A lookup is one array read.** `hitAt` maps a document point to a texel anisotropically (`x / width * side`; the model squashes the document to a square), and finds nothing for a point outside the document, a document that is not finite or has no area, or NaN. No clamp is needed at the far edge: for `x < width` the quotient is below 1 by more than half a unit in the last place, so the product stays below `side`; the test pins the largest double under the width for 9504 and for 6336, and a value a unit or two under it for six widths.

**11. The memory is computed, not reserved.** `atlasBytes` gives the hit map (1,048,576 bytes at 512), the bitmasks of every proposal that could survive (221,184 at 12 by 12), and the logits of one batch (25,165,824). Reserving them is PH-09's job.

## Results on synthetic scenes

Ten random rectangles and ellipses; for each prompt the nearest object at three scales (half, whole, 1.6 times) as crisp-edged logits, predicted IoU uniform from 0.7 to 1. These are not SAM 2 outputs, so the timings are the cost of the arithmetic only. Node on a loaded laptop, median of five.

| Case                                       | Result                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| 12 by 12 grid, 432 proposals               | analyse 47 ms (0.11 ms each), assemble with hit map 1.5 ms; 25 candidates |
| 16 by 16 grid, 768 proposals               | analyse 92 ms, assemble 2.2 ms; 25 candidates                             |
| Dropped, 12 by 12                          | 157 by IoU, 40 by stability, 210 suppressed, 0 by area, 0 capped          |
| Pair shortcuts, 12 by 12                   | 27,495 pairs, 7,806 with overlapping boxes, 2,282 counted (8.3 percent)   |
| Whole build by `packSide` 32, 64, 128, 256 | 43, 54, 67, 88 ms; bitmask 128, 512, 2048, 8192 bytes                     |
| `hitAt`                                    | 136 ns per lookup in Node, including the returned object                  |

What the grid can see. An object smaller than a grid cell contains a prompt only by luck; for an axis-aligned object of `w` by `h` document pixels that is `min(1, w / cell_w) * min(1, h / cell_h)` (a simulation of 20,000 placements gives 10.0 percent where the formula gives 9.6, for 200 by 200 on 12 by 12). On 9504 by 6336:

| Grid | Cell (px)  | 200 by 200 | 400 by 400 | 800 by 600 |
| ---- | ---------- | ---------- | ---------- | ---------- |
| 12   | 792 by 528 | 9.6%       | 38.3%      | 100%       |
| 14   | 679 by 453 | 13.0%      | 52.1%      | 100%       |
| 16   | 594 by 396 | 17.0%      | 67.3%      | 100%       |
| 32   | 297 by 198 | 67.3%      | 100%       | 100%       |

This is a bound on the grid, before any model: at the spec's 12 by 12 a 200 pixel object on a 9504 by 6336 photo is found one time in ten, so hover finds large objects and the click prompt stays the way to select small ones. A denser grid costs batches (the reference's 32 by 32 is 1024 prompts, 32 batches of 32), and the ticket's own acceptance, recall of the reduced grid against the reference defaults on the frozen corpus, is the number that decides it.

## Tests

60 tests: the constants and the grid, the stability score (strict cuts, empty, NaN, threshold and offset), the bitmask (majority, tie, bit order, other sides), `analyse` (every filter at its boundary, the reference order of reasons, the box across word boundaries, the options actually used, malformed proposals), the options, suppression (exactly 0.72 on a 43-cell pair past the area shortcut, identical one-cell masks, tie-breaks, the cap, the counts, order independence, the shortcut against the plain count on 12 scenes), parents (85 percent edge, equal areas, the smaller of two holders, the lower id of equal holders), the hit map (nesting, equal areas, a brute-force cover list on random scenes, block fill, the anisotropic mapping, the far edge, invalid input), the whole atlas (the same bytes on every run and for 20 shuffles of 60 proposals, every proposal accounted for once), the memory numbers, and the builder (batches, any arrival order, stale keys, the live key, cancel, bad batches, all three masks). Mutation run: 186 hand-written mutants in the first pass (constants, comparators, bit arithmetic, tie-breaks, the pair shortcuts, the parent rule, the hit-map painting order and block fill, the lookup, the byte arithmetic, every refusal of the builder and every option bound). It left 32 alive. 19 were real gaps, each now caught by a test: the fractional mask index, the stability value and the options `analyse` passes on, the exact 0.72 past the area shortcut, identical one-cell masks (four mutants of the box shortcut), the counts `assemble` adds to (two), a negative `y`, an infinite height, a fractional batch (two), a prompt on the edge of the next batch (two), a batch with all three masks, and a `packSide` that only the sides list rejects. 10 pointed at code that did nothing or did it twice, and the code was removed or tightened: an unsigned conversion that changes nothing modulo 2^32, the clamp at the far texel (which the rounding argument of decision 10 shows can never act; two mutants), two redundant document checks, `stopped` in `build`, the order of batches in `build`, a lower bound of `hitSide` that the modulo test already implies, the test-only flag of `assemble` (replaced by two exported functions the test compares), and `Math.min` of two lengths (now a refusal of masks of different sizes). One was a pattern that did not match. The final pass of 184 leaves 3 alive, all equivalent: the length in the loop of `intersectionCount` after the lengths are checked equal, and the two ways of making the area-ratio shortcut skip less often (a `<` for the `<=`, a ratio that is always 1), which only decide how often the exact count is skipped, never its result.

## Review

Free read-only review (Solar Mini 4.5, four slices: bitmask and analysis, suppression and hit map, lookup and memory, the builder; two controls with a planted bug each, an inverted painting order and an inverted live-key check, both found). On the real code it gave 8 findings and 2 slices (suppression and hit map, lookup and memory) came back with nothing. None was a bug in the module. Three claimed the bit count gives 40 for a full word, from a wrong product of the byte sums (a full word is 0x08080808 after the third step and the top byte of its product with 0x01010101 is 32; a test pins 32, and the signed forms). Of the five on the builder, four were not bugs: a failure of `analyse` after the checks cannot happen because `checkProposal` covers every throw; the result does not depend on arrival order because `assemble` sorts canonically (a test reverses the batches); a point past the grid in the short last batch is refused by the grid check (a test now pins it, since nothing did); and the rejection counts of a cancelled builder are never read. The fifth, a batch that is not a list throwing a `TypeError`, was right to ask about: a result from a worker is checked now and refused as `invalid-batch`.

## What is not known

- **Recall of the reduced grid against the reference defaults** on the frozen corpus: no model was run. The bound above is only the grid's.
- **The stability and predicted-IoU distributions of the real decoder.** The 0.88 and the logit offset of 1 are in logit units of a model that was not run here; the synthetic logits are crisp by construction.
- **Whether the three multimask outputs are all worth a candidate**, and whether the best predicted IoU is the right order for suppression when a part and its whole both score high (the reference does the same with boxes).
- **The cost of idle discovery on a device** (a batch of 32 decoder calls, the readback of 96 bitmasks) and whether it stays inside the PH-00 latency profile.
- **Whether a blocky outline from 64 by 64 cells is acceptable** for the hover highlight (decision 8).
- **Commit by rerunning the decoder** against keeping logits (decision 2).
- The overlay in the presentation pass, the scheduler and PH-09 reservations, and ROI interaction are outside this brief.

## Acceptance, against the ticket

- No inference is scheduled from pointermove; discovery yields: **by construction** for the module (it has no model and `hitAt` is a read); the yielding scheduler is step B and is not built, so the latency claim is **not measured**.
- Any edit, layer visibility change or tool switch invalidates the atlas; late batches cannot publish: **met for the rule** (key equality, cancel, publish only for the live key), tested; connecting the real revision counters is integration work.
- Hit-test lookup latency and overlay cost measured: lookup **measured** in Node (136 ns); overlay cost **not measured** (no overlay).
- Atlas memory reserved up front and released on tool exit: sizes **computed** (`atlasBytes`); the reservation itself belongs to PH-09 and is **not done**.
- With the model unavailable the tool degrades to point/box without error: an empty atlas is valid and every lookup on it finds nothing; the fallback itself is the caller's.
- Validation: determinism and stale-batch tests **met**; idle discovery time per tier and the E2E hover-click-undo **not done**.
