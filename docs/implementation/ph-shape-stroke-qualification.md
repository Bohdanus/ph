# Shape stroke and drag geometry qualification (PEWORK-1324)

Research-only slice at public base `b5d4c682fa0d164067a3fb0b41b464976ed8c3b8`, 28 December 2026.
No native Photoshop instance or private canonical checkout was available. This is a cited control
inventory, executable geometry evidence, and a native comparison plan, not a parity verdict or an
instruction to change historical shape rendering.

## Reference controls versus current source

Adobe's [stroke settings](https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/set-and-manage-shape-stroke-options.html)
(9 October 2026) describe stroke positioning, endpoint treatments, corner joins, and line patterns.
Its [drawing modes](https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html)
(23 February 2026) distinguish retained shapes, paths, and raster drawing.
The [rectangle guide](https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/draw-rectangles-with-the-rectangle-tool.html)
(4 October 2026) documents corner-radius configuration, square constraints and center-origin drags.
These are documentation of controls, not measured rasterization or proof of timing and defaults.

| Probe                                            | Present source / reachability                                                                                                                                                                                                        | What must be measured natively                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No stroke, no fill; solid stroke only; fill only | `Shape.tsx` has Filled and color controls; `drawShape` always strokes a valid figure and fills non-lines only with a fill color, outside Path mode. No explicit stroke-disabled flag in `ShapeToolArgs`. The width UI starts at 0.5. | Which no-paint choices exist per mode, whether an empty retained shape still has editable geometry, selection bounds, and history. Do not equate numeric width zero with no stroke.                 |
| Stroke placement                                 | `setShapeCtx` uses a Canvas2D centered stroke; no alignment field in the current arguments.                                                                                                                                          | Width 8 on a sharp rectangle, three placements; inspect fill edge, ink envelope and layer/path bounds separately.                                                                                   |
| Corners and cap                                  | `setShapeCtx` fixes miter join/limit 10, defaults to butt cap; options bar exposes cap only for lines. `shapeGeometryBounds` adds a conservative miter envelope for triangle/polygon/star and projecting-cap envelope for lines.     | Three joins on an acute triangle and a five-point star, plus all three caps on a diagonal and horizontal line. Record whether cap settings apply to dash segment ends.                              |
| Stroke pattern                                   | `Shape.tsx` toggles a two-entry dash pattern and exposes dash/gap sliders. `setShapeCtx` forwards those numbers to Canvas2D.                                                                                                         | Solid, dotted and dashed; compare actual lengths, gap, phase, cap and closed-path seam for an odd perimeter. No claim about native dash units or normalization.                                     |
| Rectangle corners                                | `drawShape` clamps one radius to half of both extents and uses quadratic corner curves.                                                                                                                                              | Try uniform radius 8, unequal radii 0/4/8/16 if supported, then resize a 20×12 box. Record actual path control points/coverage and radius constraints.                                              |
| Polygon/star orientation                         | `drawShape` fixes the first vertex at the top of the bounding ellipse; star alternates inner/outer radial fractions. Reverse drag quadrants do not rotate the shape.                                                                 | Five/seven sides, star ratios 18 and 50; record starting vertex, rotation, drag aspect, and how ratio is defined.                                                                                   |
| Drag modifiers                                   | `normalizeShapeGeometry` implements box constraints and line angle snapping. See timing and line split below.                                                                                                                        | Press/release modifiers before down, after down, before up and after up. Include Space translation followed by resizing. Capture geometry and preview immediately before up, then committed result. |

## Source geometry is not the mounted gesture

`normalizeShapeGeometry` alone has no pointer lifetime or keyboard history. For the Line tool,
anchor `(50,50)`, pointer `(80,50)`, no modifiers yields `(50,50)` to `(80,50)`. Alt alone
reflects the start to `(20,50)` and keeps the end `(80,50)`. Shift alone leaves the horizontal
segment unchanged. Alt+Shift reflects the pointer before angle quantization, yielding
`(50,50)` to approximately `(20,50)` (floating-point sine residue), not a 60-pixel centered
segment. The existing `shape.test.ts` tests this combination for a non-horizontal drag. This
is a source discrepancy relative to combining the two individual constraints, not evidence
that the native **Line** tool combines them that way; the rectangle guide does not establish it.

`ShapeToolArea.handlePointerDown` latches Alt, `handlePointerMove` samples Shift and the
latched Alt, and a previewed drag normally commits its last stored geometry on pointer-up
rather than recomputing from release modifiers. Only a no-preview release recomputes.
The Space branch translates stored endpoints by incremental pointer delta after the first
normalized move, with a separate key listener; when Space is released the ordinary branch
still normalizes against `anchorRef`, which was initialized on pointer-down, not moved by the
Space branch. A return-to-anchor jump is therefore a source-level hypothesis to reproduce
with actual pointer/RAF ordering, not a verified native or mounted bug.

`flushDrawingFrame` computes and clears preview bounds and draws with `setShapeCtx`/`drawShape`.
`handlePointerUp` converts endpoints to document coordinates before calling `commitShape`;
the size dialog likewise supplies document-space endpoints. `commitShape` computes integer
bounds and subtracts the allocation origin before handing off layer arguments. This is a second
coordinate space; the isolated probes below do not demonstrate frame conversion, overlay
DPR routing, target intent, or durable replay. The `shape()` processor has the same drawing
primitives and explicit backing scale. Path mode suppresses fill in the renderer; mode/target
routing belongs to PEWORK-1322/1323/194, not to this qualification.

## Executable evidence and limits

- `src/tools/__tests__/shape-stroke-envelope.test.ts` checks an analytic straight-stroke
  envelope independent of the allocation formula: rotated butt/projecting cap corners,
  round cap disk extrema, seven directions, four widths, fractional negative origin,
  endpoint reversal and integer rebase/translation. Bounds must contain the extrema
  with at least one logical pixel of slack. This tests geometric containment, not raster alpha.
- `e2e/shape-stroke-envelope.spec.ts` invokes a bounded processor-only diagnostic on a blank
  page. Eight configurations at backing scales 1 and 2 compare `drawShape` on an oversized
  transparent reference with the real `shape()` raster after integer-origin rebasing. It
  requires no ink outside the allocation or on the reference border, and byte equality with
  `drawShape` of the unshifted coordinates on a canvas of the processor's own size. Against the
  oversized reference, opacity may differ by at most 32 of 255: Chrome shades a few edge pixels
  differently on a smaller canvas (up to 18 measured on hosted Linux). A renderer defect that
  depends on canvas size and stays within that limit, or changes only colour, is not caught.
  Reference and output must be nonempty, fully contained and aligned; this compares the **same
  current renderer**, not an independent native rendering oracle. No mounted gesture,
  history, shape-source edit or replay is exercised.
- Local unit run: both shape suites, 136 ordinary passes and two pre-existing expected
  failures. The pinned Chrome for Testing 156.0.8078.80 installation succeeded; the guarded
  E2E runner refused to start because the container has no working systemd user scope for
  the aggregate memory ceiling. A standalone bounded processor probe also failed to launch
  Chrome (`socket() failed: Operation not permitted`). Consequently the browser assertions
  are **unexecuted** here; qualify exact-head hosted CI on a supported runner before landing.

## Native capture plan and acceptance

1. Pin Photoshop version/build, platform, input device, RGB/8 sRGB document, shape mode,
   output PNG/PSD, no transforms or effects, 100% zoom, known transparent background, precise
   coordinates. Save the settings and a clean source for each probe; record which controls are
   unavailable instead of substituting a similar mode. Save the native path/geometry and a
   lossless transparent raster separately, so a path box is not mistaken for ink bounds.
2. Use a 256×256 canvas, rectangle `(64,64)` to `(112,96)` and reversed drag, ellipse on the
   same box; widths 0.5, 1, 8 and 20, opaque stroke first, then 65% opacity with a contrasting
   fill. Compare all alignments, stroke/fill absence, joins/caps/pattern and corner variants
   in the table. Use dark red stroke and blue fill; report stroke and fill color separately
   from alpha, including overlap opacity. For acute joins use points on a narrow triangle
   and a star with a small inner ratio; check miter clipping and actual ink box.
3. For modifiers use the horizontal 30-pixel line above, repeat with diagonals in all
   quadrants and an off-angle 30×11 drag. For each ordering log down/move/up plus modifier
   transitions and capture the final preview; for Space run move, Space down, move by
   `(15,-7)`, Space up, move by `(4,3)`, then release. Repeat rectangle and ellipse with
   Shift and Alt changed separately. Compare the geometry, not only the screen pixels.
4. Export alpha and RGBA from native and app at document resolution; separately compare
   mounted preview to commit at 1×/2× backing and after a nonzero frame origin. Count
   nonzero/outside-box pixels, record min/max alpha bounds and interior samples, with
   exact geometry coordinates and documented antialias tolerance chosen from repeat native
   captures rather than assumed. Include undo/redo and a saved/reopened retained source;
   verify a no-op/refused write never silently clears the existing preview or changes another
   document. Coordinate those mounted cases with the current source owner.

If the native measurements disagree, route the smallest verified residual to the responsible
lane: geometry/style to PEWORK-1324 follow-up with a single-writer grant, target intent to
PEWORK-1322, mode/path authority to PEWORK-1323/194, refusal custody to PEWORK-1346, transform
and replay evidence to PEWORK-1310. Do not introduce fields or change old replay defaults
until the owner approves a versioned behavior with a saved legacy fixture. This research
slice changes no runtime source or tool UI.
