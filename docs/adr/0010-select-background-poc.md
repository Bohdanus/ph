# ADR 0010: Select Background from one foreground mask (proof of concept)

- Status: **Proposed.** First slice of PEWORK-158, revised after the independent review. Not wired into the app.
- Date: 2026-12-17
- Card: PEWORK-158 (Background Selection). Siblings: PEWORK-1025 (download consent gate), PEWORK-1026 (Face
  Selection). Selection algebra: PEWORK-103 (not landed). Soft-mask storage: PH-19 (not landed).
- Baseline: `main` at `d30cf08f1`
- Code: `src/engine/selection/ai/semantic/` (pure modules): `types.ts`, `foreground.ts`, `geometry.ts`,
  `preprocess.ts`, `postprocess.ts`, `background.ts`, `session.ts`, `evaluation/{metrics,thresholds,
synthetic-fixtures,harness}.ts`; tests in `__tests__/semantic-*.test.ts` with the independent references
  `__tests__/reference.ts`

## Decision

Select Background is derived from **one accepted foreground (subject) coverage**. Inside the document rectangle,
`background = 255 - foreground`, for every one of the 256 coverage values, with fractional coverage preserved. There
is no background model, no Remove Background, no pixel or layer mutation, no Sky, no automatic hair solving and no
PEWORK-61 matting. A foreground that cannot be trusted (nonfinite, constant, implausible, failed) is a typed refusal
with a manual-refinement hint, never an all-selected background and never a silent switch to a bigger model.

The candidate predictor is U2-Netp (4,574,861 bytes of weights, SHA-256 `309c8469…4ddd8`, purpose line "Finds the
main subject so the editor can select everything around it."). It appears only as inert data
(`U2NETP_CANDIDATE`, `status: 'candidate-not-admitted'`). Nothing in this slice fetches, loads or runs a model; all
predictors are test fakes.

## Contract

### Predictor input (pinned, `preprocess.ts`)

Parity target: **rembg**, the source of these exact u2netp bytes (`img.convert('RGB').resize((320, 320),
Image.LANCZOS)`, `im / max(np.max(im), 1e-6)`, ImageNet mean/std, NCHW). The predictor sees an **upright**
straight-RGBA raster: the stored document pixels cropped to the analysis region and reoriented by its EXIF
orientation (1..8). Alpha is dropped like PIL's RGBA -> RGB convert (no compositing). In this order:

1. Resize R, G, B to 320 x 320 with **PIL's Lanczos resample**: separable, a = 3, filter support scaled by
   `max(1, in / out)` (antialiased downscale; unscaled support when upscaling), centres at `(x + 0.5) * scale`,
   per-output weights normalised and edge-clipped, converted to 22-bit fixed point as PIL does
   (`normalize_coeffs_8bpc`), horizontal pass then vertical, each pass rounded and clamped to uint8. An axis whose size
   does not change is not resampled.
2. Max-pixel normalisation: divide by `M`, the maximum over all resized R, G, B values (one scalar). `M = 0` gives 0.
3. Per channel `(v - mean) / std`, mean `(0.485, 0.456, 0.406)`, std `(0.229, 0.224, 0.225)`, float64.
4. Float32, NCHW `[1, 3, 320, 320]`, index `c * 102400 + y * 320 + x`, channels R, G, B.

Evidence: hand fixtures (2 -> 1 = 128 for `[0, 255]`; 2 x 2 -> 1 x 1 = 102 for `[[0, 255], [100, 51]]`; 3 -> 1 = 97 and
158), constant images stay constant, a 12.5x downscale of alternating 0/255 columns lands in 124..131 while 2-tap
bilinear aliases to about 64/191, and agreement with an independent float reference (at most one level apart, at
least 99 % exact).

### Predictor output and postprocessing (`postprocess.ts`)

- The port accepts exactly `{ kind: 'probabilities', width: 320, height: 320, data: Float32Array(102400) }` in
  upright orientation. U2-Net's `d0` is already a sigmoid output, so no sigmoid is applied. `kind: 'logits'` or any
  other kind is `unsupported-output`; a value outside `[-2^-10, 1 + 2^-10]` is `unsupported-output`
  (`not-probabilities`); values within that slack (one fp16 step: the next fp16 value after 1 is 1 + 2^-10) are clamped to `[0, 1]`; a wrong size or
  array type is `malformed`; any NaN or infinity is `no-result` (`nonfinite`) with the hint.
- Min-max normalisation `(p - min) / (max - min)` (U2-Net's `normPRED`, as in rembg). If `max - min < 1/255` the map
  is constant: `no-result` (`constant`) with the hint.
- Inverse mapping: each stored crop pixel goes to its upright pixel by the exact inverse of the EXIF transform, and
  that pixel's centre samples the map with the align-corners-false convention (`s = (u + 0.5) * 320 / uprightSize -
0.5`, clamped), bilinear. Non-square crops scale each axis independently (for orientations 5..8 the upright height
  is the stored width).
- Quantise `Math.round(p * 255)`. The coverage is positioned at the crop in document space.
- Plausibility (the ticket's failure-rate definition): fractional coverage strictly above 90 % or strictly below 1 %
  of the analysed crop is `implausible` with the hint, unless the caller passes `allowImplausible: true`. The test is
  in integers (`sum * 100` against `percent * 255 * area`), so exactly 1 % and exactly 90 % pass. It runs on the
  foreground, before the transparent-area rule.

### Known deltas against rembg (accepted until an IoU comparison against a rembg reference run on real data)

| Step                 | rembg                                                    | This POC                                       |
| -------------------- | -------------------------------------------------------- | ---------------------------------------------- |
| Mask upsample        | `Image.fromarray(...).resize(img.size, LANCZOS)` (uint8) | bilinear, align-corners false, float64         |
| Mask quantisation    | `(pred * 255).astype(uint8)` (truncation), then resample | resample in float, then `Math.round` (nearest) |
| Probability slack    | none (any float accepted)                                | `[-2^-10, 1 + 2^-10]`, clamped; else refused   |
| Nonfinite / constant | propagates NaN / divides by zero                         | typed `no-result` refusal                      |
| Implausible coverage | returned                                                 | refused unless opted in                        |

The comparison needs the real weights, a runtime and real photos; none is available in this slice.

### Foreground validation (`foreground.ts`)

`{ x, y, width, height, data }`, `data` a genuine `Uint8Array` (0..255) or `Float32Array` (finite, 0..1, converted by
`Math.round(v * 255)`), exactly `width * height` long, area at most `MAX_RASTER_SELECTION_PIXELS`, coordinates within
`±2^24`. Every field is read once, the array is copied through its internal slots (a proxy, an own `length` or later
caller mutation cannot change what was validated), and nothing throws: refusals are `malformed`, `too-large`,
`out-of-range`, `no-result`. `assessPlausibility` reads its coverage and options once and never throws either.

### Background and Apply (`background.ts`)

- `selectBackground(foreground, docRect, { documentAlpha? })` returns a fresh document-sized `Uint8Array`:
  `255 - fg` where the foreground covers the document, `255` where it does not; foreground outside the canvas is
  clipped; a foreground with no overlap is `size-mismatch`. With `documentAlpha`: `255 - min(fg, alpha)` (D3).
- `invertCoverage(v) = 255 - v` is the PEWORK-103 seam (D5).
- `toBinarySelection(coverage, threshold = 128)` is the **explicit, lossy** step to today's binary
  `RasterSelectionMask`: `coverage >= threshold` is selected, cropped to its bounds by the existing
  `encodeRasterSelectionMask` and positioned (`PositionedRasterSelectionMask`). Fractional edges are lost here and only
  here. Threshold must be an integer 1..255; an empty result is `empty-selection`; a malformed coverage is refused
  (never throws).
- `mapToDocument`, `orientRaster`, `resampleLanczos` and `preprocessForForeground` are not boundary functions: their
  inputs must come from the validators.

### Session (`session.ts`)

`idle -> consent-needed | predicting -> previewing -> applied | cancelled | stale | denied | no-result`, plus
`applied -> previewing` on `commit-failed`. The pure reducer moves only on explicit events (`begin`,
`consent-resolved`, `prediction-settled`, `document-changed`, `request-asserted`, `apply`, `commit-failed`, `cancel`, `reset`). Each
request has a token (used at most once, even across `reset`) and a document/layer/revision fingerprint. Events with a
foreign token are no-ops, so a late result of request A cannot affect request B; a fingerprint that no longer matches
the document makes the request `stale`. Apply emits exactly one command
`{ kind: 'replace-selection', source: 'select-background', requestToken, fingerprint, mask, softMask }`.

Driver rules:

- `start()` asserts the request's fingerprint before awaiting readiness (`request-asserted`). It is adopted as the
  current document when none is known, when the documentId differs (two documents cannot be ordered, so that case is
  accepted), or when it is the same document at a revision >= the known one, whatever the layer. The revision is
  document-global in this app (`document-slice.ts`, the stale-revision check in `layer-flush-batch.ts`) and only
  increases; Undo reaches the session through `documentChanged`, which adopts unconditionally. Hence a later Select Background after Apply (which changes the revision) or `reset`
  works, and a `documentChanged` during the readiness wait makes the begin `stale`. A request for an OLDER
  revision is not adopted (the known fingerprint never goes backwards): it begins at once as `stale`, without asking
  the readiness port or the predictor.
- At most one prepared request (tensor plus copied document alpha, up to about 18 MB) is retained: the active one or
  the newest one still waiting to begin. Every other request's predictor `AbortSignal` is aborted; `cancel()` also
  abandons a request still waiting for readiness, and `start()` resolves at once on abort even if the predictor never
  settles.
- Only one consent grant runs at a time.
- `documentChanged` and `apply` copy the fingerprint once; an invalid or throwing one is ignored.
- If the command consumer throws, the request returns to `previewing` (`commit-failed`) so Apply can be retried. Every
  command carries `requestToken` (the request's nonce); a retry emits a command with the same `requestToken`, so
  consumers must replace the selection atomically and be idempotent on it.
- A prediction that settled has its controller released before anything is pruned, so only still-pending work is
  aborted. The consent guard is per request: a grant still in flight for a cancelled request does not block the
  grant of a newer one.

Ports: `ModelReadinessPort.ensureModelReady({ model, purpose, consent: 'ask' | 'granted' })` is the PEWORK-1025 seam
(`ready | consent-needed | denied`; a throw is `no-result` `readiness-failed`); `ForegroundPredictorPort.predict(tensor,
signal)` returns an unknown value that `postprocess.ts` validates.

**Soft-mask contract.** The preview background, the command's `softMask` and its data are shared by reference and must
be treated as immutable (typed arrays cannot be frozen); `replayCommand` hands out a fresh copy. Recommendation for
PH-19: store the foreground crop (not the document-sized background) in history and derive the background on replay;
budget up to 16.7 MB per entry at the pixel cap if the background is stored instead.

### Evaluation (`evaluation/`)

Frozen metrics: region IoU of the background at `>= 128` (two empty masks: 1); boundary F-score with Chebyshev band 2 px
(boundary = selected pixel with an unselected 4-neighbour inside the image; the image border is not a boundary);
mean absolute alpha error `sum |p - t| / (255 N)`; failure = refused, implausible, or not document-sized at the origin.
A failed case scores IoU 0, F 0, error 1. Frozen thresholds (`thresholds.ts`): mean IoU >= 0.90, mean boundary F >=
0.75, mean alpha error <= 0.05, failure rate <= 0.05, per category and overall. Synthetic fixtures: five categories
(portrait, product, animal, group, low-contrast), four each with a distinct per-seed offset, two `tuning` and two
`held-out`; a test proves no held-out truth or image buffer equals any tuning buffer. The harness reports the
held-out split by default and every report says `claim: 'none'`.

**No quality claim follows from these fixtures.** They prove that the metrics and plumbing are correct; they say
nothing about U2-Netp or any real model on real photos.

## Decisions

- **D1 Preprocessing parity target is rembg; the downscale is PIL Lanczos, antialiased.** Plain bilinear reads two
  taps per axis and aliases at the typical 12.5x downscale. The mask upsample stays bilinear; its deltas against rembg
  are listed above and accepted until a measured IoU comparison.
- **D2 `M = 0` gives zeros** (rembg's `1e-6` floor gives the same).
- **D3 Transparent area: `background = 255 - min(fg, alpha)`.** Transparent pixels are selectable as background. The
  rule equals the pure inversion at alpha 255, makes alpha 0 fully background, and is continuous in between. No
  compositing before prediction (rembg also drops alpha). Contract: callers MUST pass `documentAlpha` whenever the
  analysed layer has any non-opaque pixel. Revisit with measurements on real transparent documents.
- **D4 Outside the analysis crop is background.** The positioned foreground does not cover it, so its background is 255.
  Plausibility is judged on the analysed crop, before the alpha rule.
- **D5 Local `invertCoverage`.** PEWORK-103's selection algebra has not landed; this one-line function is the whole
  seam. Replace it, keep the 256-value and double-inversion tests.
- **D6 Soft and binary travel together.** Until PH-19 soft-mask storage exists, Apply carries the binary mask for the
  current selection model and the soft coverage as `softMask`, without new asset storage.
- **D7 No thresholding before inversion.** Thresholding happens only in `toBinarySelection`, after inversion.
- **D8 Refusals before results.** Nonfinite, constant, logits, out-of-range and implausible outputs all end in
  `no-result` with `manual-refinement`; there is no fallback model.
- **D9 Apply threshold 128.** `bg >= 128` is exactly `fg <= 127`, so the binary background is the exact complement of
  the binary foreground at the same threshold; it is also the evaluation threshold. Revisit when PH-19 makes soft
  selections first class.
- **D10 EXIF orientation.** The value is the transform from the stored layer pixels to the upright view the predictor
  sees. It must be 1 when import already bakes the orientation into the pixels; the integration must verify this in
  the import path to avoid a double rotation. The helper should be shared with the Face slice once both land.

## Not done (integration handoff)

- Real U2-Netp: no route, no runtime (no onnxruntime or any new dependency), no license or training-data admission (the
  manifest stays `needs-review` in `model-vault`), no SHA check of real bytes, no aggregate size with runtime files.
- Real corpora: no photographs, no annotated real data, no measured quality, no rembg reference run. Device checks
  (memory, latency, WebGL/WASM parity with a reference run) are not done.
- No UI, no StoreContext, no history-model or layer UI wiring, no consent dialog (PEWORK-1025 owns it), no worker.
- No PH-19 soft-mask storage; the soft coverage only lives in the command.
- Not in scope at all: Sky, automatic hair or edge refinement handoff, PEWORK-61 matting, Remove Background.

## Open questions

- **Q1 Measured parity.** Does the bilinear mask upsample with rounding lose measurable IoU against rembg's Lanczos
  upsample with truncation on real photos? Recommended: run the comparison when the runtime exists; switch only on a
  measured gap.
- **Q2 Where does orientation come from at runtime?** Recommended: verify in the import path (D10) during the
  integration slice; until then callers pass 1.
