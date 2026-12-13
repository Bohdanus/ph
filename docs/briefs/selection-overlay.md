# Brief: Selection overlay reference (marching ants and hover tint)

- Work item: PEWORK-214 (PH-27-S05), parent PEWORK-109. Related: PEWORK-156, PEWORK-170, PEWORK-103, PEWORK-212.
- Status: Draft for review. Reference only; nothing here is wired into the app.
- Code: `src/util/selection-overlay.ts`, tests in `src/util/__tests__/selection-overlay.test.ts`.
- Not in this checkout: text_14 (so its `renderSelectionOverlay` and constants are not reproduced), PEWORK-156, PEWORK-103 and PEWORK-212. The page-table, hover atlas and `r16float` write format are not addressed.

## What this delivers

Steps A and B of the ticket: a CPU reference for the ants line of a mask at a view, and tests at zoom 6%, 25%, 100%, 800% and 6400% on a hard mask, a feathered mask, a one-pixel-wide mask and a donut. It also holds the ants phase, the redraw policy and the hover contrast arithmetic, so that findings 5 to 7 have numbers and tests. Steps C and D are notes below; the shader constraints are carried over from the ticket and not re-verified here (no browser was opened).

## The line, in two forms

**Exact (the oracle).** The mask is the bilinear surface through its texel centres, zero outside the canvas. Its boundary is the 0.5 isoline, found by marching squares (saddles by the mean of the four corners). The line is that polyline in screen space; the coverage of a pixel is `clamp(w/2 + 1/2 - d, 0, 1)` for `d` the distance from the pixel centre to the polyline. Measured as the sum of coverage across the line: 1.00 at 6%, 25%, 100%, 800% and 6400%, at five sub-pixel positions, on a hard edge, a feathered edge and the edge of a hole (the tests bound it to 0.98 to 1.05). A hairline mask shows two lines of one pixel each when zoomed in (8 and 64 px apart) and one merged line of 1 to 2 px at 100% and below. A pan by whole pixels is an exact shift, and a pan by a fraction of a pixel changes no pixel by more than that fraction.

**Estimated (what a shader can do).** One filtered sample per pixel, and the distance `(m - level) / |grad m|` with the gradient taken analytically from the bilinear weights, not `fwidth`. The filter is the mean of bilinear taps in a box two pixels wide (a one-pixel box left a boundary that falls between two pixels half a pixel wide at 100%, and invisible at 6%). Measured against the oracle:

| Case                                                               | Estimated width (oracle is 1.00)    |
| ------------------------------------------------------------------ | ----------------------------------- |
| Hard edge at 6%, 25%, 50%, 800%, 6400%                             | 1.00                                |
| Hard edge at 100%                                                  | 0.90 to 1.00, by sub-pixel position |
| Hard edge at 200%                                                  | 0.83 to 0.90                        |
| Feather ramp of about two screen pixels (8 px at 25%, 32 px at 6%) | 0.78 to 0.90                        |
| Feather ramps well away from the filter size                       | 1.00                                |

The estimate never draws a line wider than the oracle, and is up to a quarter thinner where the edge profile and the filter box are about the same size. That misses the acceptance floor of 1 px. It is a first-order estimate, exact on a ramp and approximate where the filtered mask curves. If the floor matters, the options are an oracle-style distance on the GPU (a jump-flood distance field of the 0.5 contour), a narrower filter with the node problem handled another way, or a width correction measured per regime. None is built.

## Canvas2D

Today the ants are a polygon path stroked with a 6 px dash, 6 px gap, 1 px line, advancing 0.4 CSS px a frame (`useAnts.ts`; a test pins that the constants here equal those). A polygon has no feather. `maskIsoline` gives a soft mask's 50% contour as segments that can be joined into a `Path2D` once per mask change; panning and zooming only change the transform, not the contour. Marching squares is one pass over the mask per change, not per frame. The line width and dash are divided by the contain fit as they are now.

## GPU constraints (carried over from the ticket, not re-verified)

- `fwidth` in non-uniform control flow is a compile error; compute the line alpha as a select outside any branch, including the page-table zero tile and the loop case. A shader compile check in CI is not done.
- `fwidth` is one value per 2x2 quad; here the width comes from the analytic bilinear gradient instead. WGSL also has fine derivatives [recall, confirm in the WGSL spec].
- A mask sampled through the page table has no hardware filtering across tiles, so bilinear has to be manual, as `sampleMask` is.
- `r16float` cannot be written by compute (PEWORK-212); a storage format for the selection page table is still to be chosen.

## Ants phase and redraw (finding 5)

`antsDashIsDark` is a diagonal stripe pattern of period dash plus gap, sliding with an offset, so it marches along lines in any direction. How text_14 phases its dashes is not known. `antsRedrawDecision` returns `animate` only for a visible selection in a focused window that has been idle for less than 30 seconds (a placeholder for the ticket's N) and has no reduced-motion preference; reduced motion, lost focus and idleness give `static`; nothing visible gives `none`. The ticket records that `matchMedia('(prefers-reduced-motion: reduce)')` is true under Playwright's reduced-motion emulation, so the static path is testable in CI; that was not run here.

## Hover tint (finding 6)

The fill is `#FF1E8A` at 35% and the stroke is the same colour at full alpha, 2 px. Computed with WCAG relative luminance (0.240): the stroke against white is 3.62:1 and against black 5.8:1, but under 3:1 for any backdrop of relative luminance from 0.047 to 0.82, which is most of a photograph. So the stroke alone does not identify the object on midtones. The two-tone ants beside it do: the better of a black and a white dash is at least 4.58:1 on any backdrop. A user colour setting, as the ticket proposes, is not built. Clamping to SDR 1.0 in extended HDR mode is trivially satisfied by values at or below 1.0 and was not modelled.

## Small selections and holes (finding 7)

- A mask that never reaches the level (a feather that peaks under 0.5) has no 50% contour, hence no line; `maskPeak` says so. Whether Photoshop draws something there is not known.
- Under 3 screen pixels in both directions, `needsMinimumMarker` is true and the caller draws a 3 px marker at the selection. The size is a placeholder.
- A hole is a second loop of the same isoline; the donut test draws both edges at one pixel.
- "Ants at alpha 0.5 for a feathered selection" is read here as the 50% contour. The ticket's wording could also mean the line is drawn at half opacity; text_14 is not in this checkout, so this is [unverified].

## Acceptance status

| Criterion                                                | Status                                                                                                                  |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Line width within 1 to 1.5 px at each zoom on every mask | Oracle: met (1.00). Estimate: not met (0.78 to 1.00)                                                                    |
| No flicker when panning                                  | Oracle: whole-pixel pan is an exact shift, sub-pixel changes bounded by the shift. The estimate was not tested for this |
| Idle redraw stops, reduced motion honoured               | The decision function and its table; no timer or media query is wired                                                   |
| Shader compiles with no uniformity error in CI           | Not done                                                                                                                |

## Open questions

- text_14's overlay, dash function, 0.45 smoothstep and 1.15 px band are not available; the fixed-width distance here replaces them.
- Which of the three ways to close the estimate's gap, if any, and whether the floor of 1 px is a requirement or a target.
- The idle limit N, the minimum marker size, and the user colour setting for the hover tint.
- Whether the Canvas2D path should switch to the isoline for soft masks, which changes what a feathered selection looks like today.
