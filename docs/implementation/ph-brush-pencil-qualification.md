# Brush/Pencil reference qualification (PEWORK-1297)

Research-only slice at public base `a80680af993a525ef21a83fbd12e911f960c2b9b`, 28 December 2026.
No native Photoshop instance or private canonical checkout was available. This qualifies the
current shared dab engine against an independent numerical oracle and traces the actual mounted
paint path in source. Neither is a measured Photoshop result. No production renderer, UI,
selection, target or history changes are part of this slice.

## Documented controls and current route

Adobe's [Brush/Pencil guide](https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/paint-with-brush-or-pencil-tool.html)
differentiates brush and pencil edges, describes an opacity limit within each continuous stroke
and the increase after a new stroke, and describes flow as a rate of accumulation subject to
that limit. The [Brush Settings guide](https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/display-brush-panel-brush-options.html)
(6 December 2026) documents size, hardness, spacing, and optional dynamics. These establish
control semantics, not the native tip function, sample centers, coverage quantization, or how
particular presets/tool versions expose the controls.

The current editor has three distinct paths; do not infer a live paint tool from the existence
of a shared utility:

| Path                   | Current public source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Consequence for qualification                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mounted Brush/Pencil   | `Main.tsx` maps both to `DrawToolArea`. `settings.ts` seeds `penType: 'pen'`, `alpha: 1`, width 10/3 and smoothing 10. `Paint.tsx` exposes preset, size, mode, opacity and smoothing. The `Soft Round` preset in `brush.ts` changes size and smoothing, not tip hardness.                                                                                                                                                                                                                                                       | The ordinary bar has no hardness/spacing/flow inputs or real soft-tip asset. A preset named Soft does not establish a soft radial edge.                                                                                                                                 |
| Preview and commit     | `DrawToolArea.flushDrawingFrame` clears the overlay, rebases sampled document points into the same integer-outward crop origin as commit, and calls `setupDrawCtx`/`drawLine`; a captured selection is applied afterwards. `commitStroke` includes the release coordinate and calls `createLayerFromTool`. The registry entries in `toolProcessors.ts` force `penType: 'pen'`; Pencil clamps width to at least 1 (fallback 3). `drawPaintWithSelection` wraps the drawing path; both registered `replay` records are version 1. | The ordinary valid defaults agree on the pen route; this says nothing about malformed settings or pixel equality in a real browser. The layer-creation route and its guards need separate PE414/456 target tests. Do not repair target semantics inside a pixel engine. |
| Ordinary pen rendering | `setupDrawCtx` configures one Canvas2D stroke with rounded cap/join, global alpha, and no image resampling smoothing; `drawLine` smooths the points then `drawPen` emits one path/stroke with Bezier or straight segments. `imageSmoothingEnabled=false` affects resampled images, not antialiasing of paths.                                                                                                                                                                                                                   | There is no separate per-dab hardness, spacing or flow evaluation here; single-stroke opacity is a different mechanism from applying alpha to successive dabs. The current pencil is not a measured hard-edged pixel pencil.                                            |
| Other Draw branches    | `drawLine` also supports `spray` (gradient dabs with elapsed-time flow in `drawSpray`) and the `blockStamp` branch in `drawPen`. `DrawToolArea` collects timed samples when spray is active. The paint bar does not expose either as an ordinary Brush/Pencil setting; commit forces the pen type.                                                                                                                                                                                                                              | These are real code routes, not evidence that Brush/Pencil have native airbrush/block behavior. Keep the operator's legacy Draw OVR-2 and historical replay byte semantics. PEWORK-1370 owns smoothing/timing qualification.                                            |
| Shared dab engine      | `brush-engine.ts` has fixed arc-length centers, optional forced endpoint, circular integer-grid coverage with cosine-squared falloff and straight-alpha source-over per dab. Eraser, Smudge, Clone, Healing and other tools use its geometric helpers; the ordinary Brush/Pencil route above does not call `stampBrushStroke`. `stroke-coverage.ts` additionally uses a maximum-coverage field for tonal tools (not paint opacity).                                                                                             | Only reuse these helpers after verifying the target semantics; neither per-dab compositing nor max-only coverage is automatically a correct native flow/opacity policy. PEWORK-586 already hardened the sampler's malformed-step boundary.                              |

## Executable numerical evidence

`src/util/__tests__/brush-reference-qualification.test.ts` exercises the **current shared
engine**, with hardcoded analytic centers and independent expected RGBA bytes, avoiding any
native or mounted-paint claim. The following cases ran against public source on Linux:

| Case                                                     | Input                                                                                                                                         | Verified observation                                                                                                                                                                                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hard horizontal/diagonal, 20px, spacing 25%, opacity 25% | `(10,12)` to `(22,12)` and fractional `(8.5,8.5)` to `(16,18.5)`; regular 5px centers plus forced endpoint; both coarse and subdivided events | Every RGBA byte agrees with the independent half-open disc hit-count oracle on transparent and colored partial-alpha targets. The diagonal has explicit 3–4–5 geometry. Omitting the endpoint drops the final off-grid center.          |
| Alpha accumulation                                       | Opaque RGB `(200,80,30)` over transparent and over `(20,40,120,128)` with 1–4 hits                                                            | Transparent alpha is `64,112,148,175`; partial target RGBA is `(92,56,84,160)`, `(129,64,65,184)`, `(151,69,54,202)`, `(166,72,47,215)`. Zero-hit pixels are byte-identical.                                                            |
| Hard 1px tap                                             | Integer center `(8,8)` vs half-pixel `(8.5,8.5)`                                                                                              | One painted pixel vs zero; the integer-lattice radius 0.5 excludes every sample at the half-pixel diagonal. This is a material mismatch risk if adopted blindly for Pencil.                                                             |
| Fractional 3px tap                                       | Same half-pixel center, hardness 0/50/100                                                                                                     | Exactly four covered pixels, alpha 139/255/255. No additional covered pixels; the other nearest lattice points are already outside the radius.                                                                                          |
| Radial 20px tap                                          | Integer center, distances 0/5/8/10, hardness 0/50/100                                                                                         | Alpha `[255,128,24,0]`, `[255,255,88,0]`, `[255,255,255,0]` respectively on both signed axes.                                                                                                                                           |
| Continuous retrace vs separate strokes                   | 4px hard tip, spacing 100%, opacity 50%, `(4,5)` to `(12,5)` to `(4,5)` versus two complete strokes                                           | At the turnaround `(12,5)` alpha is 128 for the continuous path, 192 for two separately finished paths. At `(8,5)` both are 192, exceeding a 50% per-stroke ceiling even in the continuous path. The exact rim at `(6,5)` is unpainted. |

The opaque-source quarter-alpha table is derived from the rational source-over recurrence:
for destination byte channel `d`, alpha `a`, source channel `s`, one hit yields
`(255*s + 3*a*d)/(255+3*a)` and alpha `(255+3*a)/4`; rounding each result to the nearest byte
before the next hit makes the 8-bit accumulation observable. The test stores these independently
calculated literals, not values generated with `blendPixel`, and compares the entire small raster
using explicit center coordinates. A hit is `dx² + dy² < 100` for the hard 20px disk.

**Key design constraint:** the shared engine's measured multi-dab accumulation exceeds a
quarter-opacity stroke's ceiling; the Adobe guide separately describes opacity and flow. A
future mounted implementation must qualify both behaviors and not merely forward opacity to
`stampBrushStroke`. The 1px fractional tap also shows why the existing integer-grid sampler is
not sufficient evidence for native Pencil pixel placement. Achieving native parity is not the
same as making the current helper's oracle green.

The existing tests cover the registry pen dispatch, selection binding, preview/refusal and
shared-engine edge cases. They are unit/model checks, not observed mounted browser pixels or
native hardware captures. No native Photoshop or new browser run was performed for this slice.

## Native and mounted capture matrix

Pin native version/build, platform, input device, exact brush preset (export preset or record all
settings), RGB/8 sRGB, normal paint and layer blend, no effects, 100% zoom, known transparent
or precisely seeded RGBA layer, pressure/dynamics/airbrush off, same ordinary raster target.
Create a 64×64 document, use color `#c8501e`, record integer/half-pixel document coordinates
and ordered input events. If exact half-pixel input cannot be produced, log the actual coordinate
resolution instead of declaring the case passed. Capture lossless layer and composite PNG/PSD,
pre/post layer identity and selected target. Repeat capture to quantify deterministic variation;
never sample a checkerboard screenshot as layer alpha.

| Native fixture ID | Inputs and independent controls                                                                                                                                                                                                | Measurements and comparison                                                                                                                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P01-taps          | Pencil and hard/soft round Brush, size 1/3/20, integer `(24,24)` and fractional `(24.5,24.5)`, opacity/flow 100; hardness 0/50/100 where exposed                                                                               | Native nonzero-alpha bounds and exact small RGBA grid, radial scan and pixel placement. Record unavailable controls, especially Pencil; do not force a Brush preset onto the Pencil.                                                                                                                                            |
| P02-path          | Straight `(20,24)` to `(32,24)` and `(20.5,20.5)` to `(28,30.5)`; 3–4–5 partitions and step 5 at diameter20/spacing25; add 1/3px diagonals, reverse direction, exact endpoint vs off-grid endpoint                             | Compare actual coverage, gaps, endpoint dose and sample partition. For each native run record physical event timing and compare reruns with equal total duration; do not assume hidden center list. App oracle above uses translated equivalent coordinates; native fit is separate.                                            |
| P03-opacity-flow  | Hard/soft round 20px, opacity 25/100 and flow 10/100, spacing 25/100, tap then isolated zigzag/return over the same pixel without up, then same geometry as separate strokes; include self-crossing diagonal                   | Capture per-stroke and separate-stroke center alpha/RGBA on transparent and partial RGBA `(20,40,120,128)`. Recover incremental buildup versus the continuous-stroke ceiling; compare actual alpha and RGB, not only luminance. Measure separately from airbrush dwell.                                                         |
| P04-mounted       | App ordinary Brush/Pencil with actual bar settings and same coordinates, all supported cases above, preview captured before release at backing 1×/2× and nonzero frame origin, final committed pixels and exact history/target | Ensure no clipping at crop bounds, no cursor drift on fractional release, compare raw raster versus overlay (not browser screenshot color). Undo/Redo, save/reopen, then alter preset and replay old entry; unchanged historical pixels. Record target identity and original layer separately; PEWORK-456 owns layer targeting. |
| P05-selection     | P03 on selected/partially covered boundary, locked and transparent target, and cancellation                                                                                                                                    | Record selection alpha independently (PEWORK-103/1303), selected target, unchanged outside coverage, refusal/cancel no unintended history. Apply selection once where the native result demands it, not per dab by assumption.                                                                                                  |

For deterministic cases record byte equality and any differing alpha sites. Where native
antialiasing or empirical input timing varies, use repeat measurements to justify a tolerance
and keep exact alpha bounds, no missing taps, and identity/selection/history invariants separate
from a color tolerance. Native dynamics/preset assets and time-based smoothing/airbrush are
PEWORK-1368/1370; pixel blend modes are PEWORK-1369. Do not duplicate those lanes.

## Next implementation decision

When the native evidence is available, route the smallest verified discrepancy to a single
writer: pixel-grid Pencil coverage, tip hardness/spacing or stroke opacity/flow are distinct
residuals. Measure the actual native alpha law before selecting a bounded reusable sampler plus
stroke-coverage/accumulation contract; require deterministic recorded settings, a frozen source
and mask, and one admitted history write. Keep legacy OVR-2 `draw`, replay version 1 and existing
paint records unchanged unless a versioned migration with exact replay fixtures is approved;
no blanket Canvas replacement or shared engine rewrite. A new render path also needs separate
mounted, allocation and cancellation proof. This PR only supplies the reference/fixture evidence.
