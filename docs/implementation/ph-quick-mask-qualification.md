# Quick Mask reference qualification (PEWORK-1355)

**Reference phase only.** Quick Mask is not implemented. This brief defines native
measurements and app-side conversion evidence; it does not authorize runtime/UI
changes, a new document writer or release of any topology hold. No native Photoshop
capture has been performed for this brief.

## Evidence and convention

Adobe's [current Quick Mask guide](https://helpx.adobe.com/photoshop/desktop/create-masks/layer-masks/create-a-temporary-quick-mask.html)
(updated 2026-10-06) describes temporary channel lifetime, selection refinement and
conversion on exit. The boundary drawn on a fractional selection corresponds to
half coverage, not to the storage precision. The [Quick Mask options guide](https://helpx.adobe.com/in/photoshop/using/create-temporary-quick-mask.html)
describes the masked/selected-area polarity options, painting with black and white,
and overlay color/opacity as appearance settings only. These are behavioral
references, not measured byte-level parity. In particular, switching the polarity
preference may affect the channel values as well as which area is tinted; measure
it rather than infer the stored channel representation from its displayed color.

Use document-space selection coverage `C` as an unsigned 8-bit scalar: 0 means
unselected and 255 fully selected. Candidate analytical protection coverage is
`P = 255 - C`. This is not a claim that the native grayscale channel stores `P`:
under the documented default black-protected/white-selected presentation its
luminance may instead be `C`. Measure the channel and resulting selection separately.

| Pixel                                                        |   A |   B |   C |   D |
| ------------------------------------------------------------ | --: | --: | --: | --: |
| Initial selection coverage                                   |   0 |  64 | 192 | 255 |
| Complement/protection candidate                              | 255 | 191 |  63 |   0 |
| No-edit exit/re-enter expectation                            |   0 |  64 | 192 | 255 |
| Hard-only threshold (not an acceptable soft-mask conversion) |   0 |   0 | 255 | 255 |

Use exact bytes, not a percentage rounded by a color picker. Repeat with
`[0, 1, 254, 255]` and `[0, 127, 128, 255]` to distinguish low alpha, midpoint
rounding and display threshold. Keep no active selection distinct from a genuinely
empty coverage plane; do not infer one from the other.

## Native capture plan

Pin Photoshop build, OS, document mode (8-bit RGB), scale, color profile and Quick
Mask preference; reset each case from a saved 4x1 RGBA document with four distinct
opaque colors and the exact alpha-channel fixture above. Create the initial alpha
channel from a lossless grayscale fixture, load it as a selection, and independently
read back the selection by saving to an alpha channel or extracting exported raw
channel bytes without color/alpha transformations. Validate that round trip before
using it as an oracle. Also record native channel bytes while Quick Mask is active,
using a non-mutating extraction or disposable duplicate, and record selection state
(inactive, empty, active) independently of bytes. Do not introduce a channel save
operation into the measured History sequence. If capture is impossible, mark that
measurement unavailable; screenshots of marching ants/overlay are not numeric
receipts. Repeat using a magnified view and a larger padded fixture for brush/filter
cases, recording actual integer coordinates and all brush/filter parameters.

| Case                 | Action and acceptance discriminator                                                                                                                                                                                                                   | Evidence still needed                                                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry/exit           | Toggle Q (verify shortcut), no selection, empty, full, hard, fractional; repeat twice. Preserve the supported state and unchanged fractional bytes across no-edit conversion.                                                                         | Exact no-selection versus empty semantics; native bytes, history entries and channel creation/removal.                                                      |
| Appearance           | With the same seed, change color and opacity to 0/50/100%, toggle masked versus selected areas (also test change before entry). Compare resulting selection bytes, visible tint and temporary channel bytes independently.                            | Actual polarity switch behavior and whether settings persist per document or globally.                                                                      |
| Paint grayscale      | In each polarity, hard brush with black, white and exact mid-gray, 100% opacity/flow on B only. White/black enlarge the selection or protection according to the polarity option; neighboring bytes must remain unchanged for a truly isolated pixel. | Gray arithmetic, endpoint values, target channel, rounding and native brush footprint.                                                                      |
| Soft brush           | Use padded constant 64 and 192 coverage backgrounds and a single controlled soft stamp at a known center, repeat and vary opacity/flow one at a time.                                                                                                 | Raw channel planes after each stamp; falloff/compositing and rounding; distinguish a soft stroke from a second feather pass.                                |
| Erase/invert/filter  | Apply each independently to the temporary channel; capture before/after, then exit/re-enter. Test invert on endpoints and gray; measure whether erase paints the background value and which filters are enabled.                                      | Command availability, actual target, filter parameters/edge treatment; native inverse and rounding.                                                         |
| Cancel/history       | Record history list before Q, after a no-op, after paint, after undo/redo while active, after exit, and after undo/redo after exit; test any cancel action separately.                                                                                | Native entry grouping, rollback of mask vs prior selection, shortcuts and available actions; don't assume cancel exists or Q means cancel.                  |
| Tool/document switch | Switch to a selection tool, layer-mask target, another tool and then a second document with different dimensions and distinct coverage; test switching back, closing/reopening a document and any late completion.                                    | Native target/mode lifetime, saved channel ownership and exact selection restoration; app must prevent cross-document mutation regardless of native timing. |

For every case compare full RGBA source bytes, layer-mask bytes and any saved
channel bytes before/after. Expected product safety: temporary mask edits never
write source RGB, layer-mask or saved-channel data unless the user initiates an
explicit separate command. Record selection state, temporary channel bytes,
final selection alpha, history order and source identity with build and fixture
hash. No-edit overlay preference changes must not quantize the selection.

## Measured app-side boundary

Run `npx vitest run src/util/__tests__/quick-mask-reference.test.ts`.
The fixture exercises the existing production selection helpers rather than a
hypothetical Quick Mask implementation:

- `createFeatheredAlphaMask` with zero feather, antialias enabled and explicit
  coverage provenance preserves `[0,64,192,255]` and returns an owned byte array.
  The provenance flag is essential for coverage containing only 0 and 1, otherwise
  it is interpreted as binary selection membership. Disabling antialias at this
  conversion boundary thresholds the bytes.
- `encodeRasterSelectionMask` packs only values equal to 1. Passing the fixture
  directly returns null, and mixed input `[1,64,192,255]` preserves only the first
  bit. Explicitly thresholding first gives `[0,0,255,255]` after
  `createSelectionAlphaMask`, not the original coverage. These are observations of
  the legacy **binary** contract, not defects to fix in that encoder.
- Positioned packed selection geometry can generate fractional raster coverage:
  a two-pixel block shifted by 3/4 pixel yields `[0,64,255,191]` using pixel overlap.
  This is computed coverage; the packed payload still cannot author arbitrary
  per-pixel grayscale. Neither a generated edge nor a marching-ants contour is
  sufficient to prove lossless editable mask storage.

## Implementation handoff and release conditions

PEWORK-103 (versioned soft-mask assets/shared selection algebra) must own persistent
coverage and immutable revisions. PEWORK-1303 must provide the common consumer
coverage boundary; reuse it rather than add separate Quick Mask consumer math.
PEWORK-1297/165/1329 govern shared mask/channel/edit-target lifecycle decisions;
coordinate with those owners before adding any mode or routing. Keep the temporary
mask scoped to a document lifetime, with a unique edit target distinct from layer
masks and saved channels, fenced by the initiating document/revision. Require
admission and measured allocation for full-size coverage, scratch and undo data;
no unbounded extra raster allocations. Preserve the source revision across
enter/edit/exit and reject stale edits. A committed selection change must use the
existing replay/history writer with a titled entry; exact native history grouping
remains a measurement gap. Do not feather an already authored coverage plane a
second time on conversion; capture any intentional native filtering separately.

This qualification closes neither native parity nor production readiness. A later
implementation needs the native receipts, shared coverage ownership and target
lifecycle gates, a byte-preserving round trip through real consumers, cancellation
and document isolation tests, and exact browser receipts on supported desktop/tablet
platforms. No runtime edits or new independent authority are part of this slice.
