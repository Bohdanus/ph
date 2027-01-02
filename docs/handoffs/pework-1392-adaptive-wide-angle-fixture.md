# Adaptive Wide Angle constraint workspace fixture

PEWORK-1392 research phase on `651c5a0ea96392ec708bbc28c0edb043bd77ba5f`.
Use the [PEWORK-190 reference brief](../PERSPECTIVE-WARP.md#adaptive-wide-angle) and
[existing oracle](../../src/util/wide-angle-correction.ts) for the repository comparison.
Native Photoshop captures are pending.

## Evidence and capture matrix

| Case                                          | Adobe Help documents                                                                                                                                                             | Native observation to record                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correction type                               | Fisheye, Perspective, Panorama, Full Spherical and Auto are documented. Panorama is associated with Photomerge, and Full Spherical with 2:1 360° panoramas. [Adobe Help][adobe]  | Record visible and enabled options for a calibrated fisheye, a conventional near-straight image, a Photomerge output and a known 2:1 equirectangular panorama. Record the Auto result separately from any manual mode.                                                                                                                                                                             |
| Metadata, focal length, crop factor and scale | Detected lens information exposes As Shot. Focal length and crop factor can be supplied manually. Scale resizes the corrected image to reduce blank borders. [Adobe Help][adobe] | Compare decoded pixel-identical files with original metadata and with metadata stripped. Record controls, defaults and previews. Vary one control at a time from the same baseline. Record layer and document bounds, transparent border area and landmark displacement. Do not equate Crop Factor with document resizing.                                                                         |
| Straightening and orientation                 | The Constraint tool uses a drag gesture. Shift-drag constrains orientation and the context menu offers horizontal, vertical and automatic. [Adobe Help][adobe]                   | Use the curved facade edge below. Record the visible path and interior landmark alignment after an endpoint-only drag, then apply horizontal and vertical constraints to fresh tilted lines where appropriate. Change orientation via the context menu and record what happens to pin and landmark geometry.                                                                                       |
| Polygon and constraint lifecycle              | Adobe describes a Polygon Constraint tool and contour following. [Adobe Help][adobe]                                                                                             | Compare the same endpoints with separately specified interior points using the Polygon Constraint tool. Record whether handles can be moved or removed, and whether deleting a constraint restores the previous geometry. On fresh copies apply opposing orientation constraints to nearby lines in both orders. Record refusal, changed fit or order dependence without inferring solver weights. |
| Preview, apply and edit                       | Adobe describes OK, Smart Object use for later adjustment, and possible blank or transparent boundaries. [Adobe Help][adobe]                                                     | Capture preview before and after each edit. Cancel and compare pixels, bounds and history. Apply in a fresh raster run and a Smart Object run. Reopen the Smart Filter, record restored settings, then Undo and compare the original layer and frame.                                                                                                                                              |

## Repeatable inputs

Use a 720 × 500 RGB/8 raster with colored 3 px lines on a flat background. Coordinates are
layer-local pixel centers, with x right and y down. Plot the following path through all listed
landmarks in order. Connect each segment linearly so that the control can be reproduced without
depending on a drawing application's spline interpolation.

| Feature                       | Coordinates                                                                     | Purpose                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Curved off-center facade edge | (72, 84), (168, 109), (264, 124), (360, 129), (456, 124), (552, 109), (648, 84) | Drag only the first and last points for the endpoint case. Retain all seven for residual measurement.                  |
| Tilted near-vertical          | (170, 170), (181, 249), (192, 328), (203, 407)                                  | Apply a vertical constraint on a fresh copy.                                                                           |
| Tilted near-horizontal        | (286, 286), (394, 275), (502, 264), (610, 253)                                  | Apply a horizontal constraint on a fresh copy.                                                                         |
| Opposed-slope control         | (286, 331), (394, 342), (502, 353), (610, 364)                                  | Compare adding same-axis constraints in different orders, then constrain this line and its neighbor to different axes. |
| Unconstrained control         | (51, 451), (269, 449), (525, 427), (674, 181)                                   | Place four distinct asymmetric marks away from the corrected lines to measure movement.                                |

For a straight-only control, replace the facade curve with the chord between its endpoints,
make both near-horizontal lines horizontal and make the near-vertical line vertical. Retain a
separate principal-axis diagnostic with a known effective center and a tilted line through it.
The prototype's radial map moves points along rays from its principal point, so rotation of
this line about that point is outside its model. Record the native center if the UI exposes it.
Otherwise report the native diagnostic's center as unknown.

Use a separately sourced or controlled camera capture with a genuine fisheye projection for
the native Fisheye and EXIF controls. Keep the original and pixel-identical stripped copy and
record known lens, focal length and metadata provenance. Keep this camera fixture separate from
the synthetic facade input, whose lens metadata is absent by design.

## Measurements and interpretation

First record the no-constraint preview for each input and selected mode. From independent
fresh starts capture one constraint, multiple constraints, and deletion. Save the input, UI
capture, output and landmark coordinates. Record the Photoshop build, OS, GPU, input depth,
zoom, effective correction type and parameters, constraint order, and any disabled controls.
Mark missing measurements unmeasured.

Compute signed axis residuals and line-fit RMS in output pixels from the same tracked labels
for each run. Include the maximum point residual and the unconstrained landmark displacement
vectors. If scale or placement changes, report both raw displacements and residuals after
fitting a common translation and uniform scale to separate controls outside the corrected
region. Record output bounds and transparency separately. Run the same measurement on the
straight-only input to expose unnecessary deformation.

The repository oracle fits a global radial model with one output projection. Two distinct
points alone always fit a straight line exactly, so two endpoints alone supply no straightness
information to its straight-line residual. This says nothing about whether Photoshop derives
interior samples from the drag gesture or metadata. Route any measured local-constraint need
through PEWORK-1393 and the existing PEWORK-190, PEWORK-58, and PEWORK-216 references before
selecting a runtime model.

[adobe]: https://helpx.adobe.com/photoshop/desktop/effects-filters/artistic-stylize-filters/use-adaptive-wide-angle-filter.html
