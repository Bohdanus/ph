# Perspective Warp plane editing fixture

PEWORK-1390 research phase. Repository baseline: `651c5a0ea96392ec708bbc28c0edb043bd77ba5f`.
The [PEWORK-190 brief and prototype](../PERSPECTIVE-WARP.md) provide the comparison behavior.
The native Photoshop captures below are pending.

## Evidence and capture matrix

| Case                        | Adobe Help documents                                                                                                                                                                                          | Prototype and native capture to collect                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Define and join planes      | Draw quads on physical planes. Use connected quads for areas edited together. [Define planes][define] · [Multiple perspectives][multiple]                                                                     | Start with two close but separate edges. Capture feedback while bringing both ends together, then repeat with just one coincident corner. Drag the meeting corner in Warp after each Layout setup. Record which vertices follow and whether a whole edge joins. The prototype snaps corners and couples coincident source vertices, even if they do not form a shared edge. Its coincidence tolerance has no native evidence. |
| Preserve a third plane      | Edit connected quads while leaving a separate quad alone. Independent quads can also be edited separately. [Multiple perspectives][multiple]                                                                  | Compare all four corners of C before and after the shared drag on A/B. Compare an interior pixel crop separately from the boundary. Reverse the control by moving C alone and comparing A/B. The prototype report should distinguish corner geometry from resampled pixels.                                                                                                                                                   |
| Straighten one edge         | Shift-click straightens and locks a quad edge in Warp. The highlight is yellow. Repeat to unlock. [Adjust planes][adjust] · [Shortcuts][keys]                                                                 | On separate fresh runs, Shift-click A's sloped top and the shared near-vertical edge. Measure both endpoint deltas, test persistence during an adjacent corner drag, then unlock and repeat the drag. Record axis selection and propagation to adjoining planes. The prototype has no straightening lock.                                                                                                                     |
| Automatic controls          | Warp has separate near-horizontal, near-vertical and combined controls. [Adjust planes][adjust]                                                                                                               | Run each control separately from the same unset baseline. Record the enabled state and signed endpoint residuals for both orientations on A, B and C. Repeat with the same quads over a plain unlabeled raster. Compare geometry to learn whether image content matters in this fixture. Adobe Help does not specify the solver, angle thresholds or automatic image-line detection.                                          |
| Mode changes and shortcuts  | L/W switch modes, H controls grid visibility in Warp, arrows nudge a pin, and Shift-drag constrains an edge extension in Layout. Enter/Return advances Layout to Warp or commits from Warp. [Shortcuts][keys] | After the shared drag, capture Warp → Layout → Warp without editing a source quad, then repeat with one Layout edit. Record source and destination geometry at each step. The prototype resets destination geometry on returning to Layout. Also capture arrow nudge distance, H visibility and constrained edge extension independently.                                                                                     |
| Transaction and eligibility | Adobe Help describes committing a warp and GPU requirements by document depth. [Adjust planes][adjust] · [Define planes][define]                                                                              | Check Cancel after a move, then Commit → Undo → Redo on a fresh copy. Compare target-layer bounds, interior pixels, transparency, the guard layer and history panel. Repeat setup for the layer controls below. The prototype has no layer gate, app UI or history integration.                                                                                                                                               |

## Three-plane input and run procedure

Use a transparent 720 × 500 RGB/8 document. Place a 560 × 340 raster at document coordinate
`(72, 64)` at 100% scale. Add a visible contrasting guard layer underneath. Coordinates below are
layer-local pixel edges in top-left, top-right, bottom-right, bottom-left order. To place guides in
document coordinates, add `(72, 64)` once. Record zoom and pan for each capture.

| Plane | Layer-local vertices                         | Role            |
| ----- | -------------------------------------------- | --------------- |
| A     | (32, 54), (210, 38), (218, 234), (38, 250)   | Left facade     |
| B     | (210, 38), (360, 60), (352, 255), (218, 234) | Right facade    |
| C     | (400, 76), (518, 82), (512, 214), (394, 208) | Separate facade |

Paint distinct flat fills bounded by the three quads. Add an inset cross, a diagonal and a small
asymmetric mark inside each quad to expose drift or reflection. Use a copy filled with plain gray
for the automatic-control comparison and retain both input files. Draw C first, then A and B. Use
the intended shared A/B edge as the full-edge case. For the one-corner control, leave B's upper left
at (210, 38) and put its lower left at (232, 234). For the unjoined control, use (224, 38) and
(232, 234) as B's left endpoints. At a second zoom level repeat the Layout snap gesture from
nearby positions and report the input displacement in both screen and layer coordinates. Treat
the observed threshold as specific to the recorded environment.

In Warp, drag A's upper shared vertex from (210, 38) toward (220, 49). Record actual coordinates if
the UI restricts the requested move. Start every straightening run from a fresh copy and clear any
locks. Use `Δx` for vertical residual and `Δy` for horizontal residual, retaining signs and both
endpoints. Use an interior C crop with at least 16 px clearance from its edges for the preserve
control. Repeat at a zero-offset layer position while keeping A/B/C layer-local geometry fixed.
Include one attempted outside-image Layout corner and one attempted outside-image Warp corner to
separate Photoshop's boundary policy from the prototype's inside-image Layout requirement.

For eligibility, try equivalent unlocked raster, locked raster, Smart Object, type, shape and
group targets. Record command availability and whether the app warns, converts, rasterizes or
rejects the target. For accepted targets record mask and Smart Object status alongside history.
Capture the Photoshop build, OS, GPU and VRAM, document depth, selected layer type, zoom, source
file, operation path, screenshots and before/after geometry or pixel samples. Mark missing captures
unmeasured. Use [the existing prototype tests](../../src/util/__tests__/perspective-warp.test.ts)
for the repository baseline and [the rendering brief](../PERSPECTIVE-WARP.md#rendering)
for the prototype's sampling limits. Use PEWORK-1309 and PEWORK-1310 for adjacent transform
qualification evidence.

[define]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/define-planes-to-adjust-perspective.html
[multiple]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/edit-different-perspectives-in-the-same-image.html
[adjust]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/manipulate-the-planes-to-adjust-perspective.html
[keys]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/keyboard-shortcuts-to-adjust-perspective.html
