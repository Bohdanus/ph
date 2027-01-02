# Color Sampler and Info readout fixture

PEWORK-1362 research phase on `ea525fd23649f5e86ab4ac6813cda039911a8d1e`.
Native Photoshop captures remain pending.

| Case                        | Adobe Help documents                                                                                                                                                      | Native capture                                                                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persistent versus pointer   | The Info panel updates at the pointer; placed samplers remain visible as you work. The panel can show original and adjusted values during corrections. [Adobe Help][info] | Place a marker, move the pointer elsewhere, then preview and commit a color change underneath the marker. Record the marker row and pointer row independently before, during and after the edit, then Undo and Redo.                                                             |
| Placement and count         | The current help lists Shift-click with Eyedropper and up to four samplers. [Adobe Help][info]                                                                            | Attempt eleven placements on fresh points. Record the last accepted count, numbering, refusal signal and application version. Delete a middle and then the highest marker, and place again. Do not infer native capacity from the documented four or reports from another build. |
| Movement and visibility     | Adobe describes dragging to move, dragging out to delete, Clear, and hiding via View > Extras. [Adobe Help][info]                                                         | Capture readouts while dragging and on release. Try Alt/Option-click and the Shift-modified gestures separately, then repeat hit tests at two zooms. Verify whether hiding retains markers and Clear removes them without changing pixels.                                       |
| Sample size and color model | Adobe describes Point Sample, neighborhood averages and per-readout display color spaces. [Adobe Help][info]                                                              | Place markers at different sizes, then change the active tool's size without moving them. Compare marker and pointer values at a color edge and frame edge. Record RGB presentation and whether hex is exposed, and capture other spaces only with the profile recorded.         |
| Document lifecycle          | The help page does not specify frame remapping or saved-marker lifetime.                                                                                                  | Test same-size documents, revisit each tab, crop with a shifted origin and resize without cropping. Save and reopen a PSD separately from switching tabs. Record whether each action retains markers, remaps their positions or clears them.                                     |

## Fixed inputs

Use a 64 × 48 RGB/8 sRGB document A. Put pure red in the left half, green in the right half
and a distinct 5 × 5 blue patch centered at (8,8). Use layer-local pixel centers, with x right
and y down. Place marker 1 at (20,16) and marker 2 at (31,16), straddling the red/green edge
for the averaging comparison. Record Point Sample, 3 × 3 Average and 5 × 5 Average on both
markers. For an interior arithmetic control at (31,16), an unweighted encoded-RGB 3 × 3
neighborhood contains six red and three green pixels. Compare independently measured native
values against that hypothesis, retaining rounding and profile settings.

Add an upper layer with an opaque blue square covering marker 1 and toggle its visibility.
Then commit a raster edit to the underlying sample in a separate run. For both, record marker
coordinates, readouts, active layer, exact pixels and history cursor before and after toggles,
commit, Undo and Redo. Use an adjustment preview separately to capture original/adjusted
columns without conflating them with ordinary marker updates.

Open a second 64 × 48 document B filled yellow and place a marker at (20,16). Switch A → B → A
twice. Crop A to the source region beginning at (6,4) and record both the original logical
coordinate and the new local coordinate. Resize a fresh A to 128 × 96 and compare marker motion
and value with the no-edit control. Save and reopen equivalent PSD copies before and after
clearing markers. Compare raster bytes and history after marker-only operations.

Save the source, Photoshop build, OS, profile, proof settings, zoom, DPR, sample-size setting,
marker table and screenshots. Mark unsupported or unmeasured behaviors explicitly.

## Repository baseline

[Color Sampler](../../src/tools/colorSampler.ts) caps placement at four and captures a color.
[The store](../../src/tools/color-sampler-store.ts) moves a marker without resampling and
fences updates with document/frame identity and epoch. The
[workspace](../../src/contexts/WorkspaceContext.tsx) captures and restores per-photo sampler
state in memory. Treat that separately from a full replacement, crop invalidation or PSD
persistence. The [readback](../../src/tools/color-sampler-readback.ts) maps document pixels to
the backing under the existing readback rules. Preserve PEWORK-587 and reuse the session
owner from PEWORK-574. Route any measured profile or serialization requirement through
PEWORK-1335 before changing the readout or format contract.

[info]: https://helpx.adobe.com/photoshop/desktop/adjust-color/selective-color-adjustments/view-pixel-color-values-in-an-image.html
