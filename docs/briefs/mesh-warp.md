# Brief: Mesh Warp (grid warp) reference and oracle

- Work item: PEWORK-216 (PH-33-S12, parent PEWORK-124)
- Status: Draft for review. Reference only; nothing here is wired into tools, stores, history or rendering.
- Code: `src/util/mesh-warp.ts`, tests in `src/util/__tests__/mesh-warp.test.ts`. It builds on `src/util/liquify-field.ts` (field type, fold-over measure, composition, resampler).
- The ticket's own dependencies are not in this checkout: PEWORK-125 (shared resampler), PEWORK-212 (displacement tile format) and PEWORK-101. `liquify-field.ts` is the resampler and field format used instead; swapping is a change of import.

## What this delivers

A pure-function reference for a Bezier control net over a layer: the data model with a version and limits, the forward evaluator with analytic derivatives, a backward solver that turns the net into a Liquify displacement field, the fold-over measures, editing functions that return a new mesh, and strict persistence. It covers ticket steps B and D. Step A (File 3) and step C (the shared resampler) are recorded as assumptions below.

## Step A: what was assumed

The Liquify spec (File 3) was not supplied. The Mesh Warp behaviour here comes from the ticket text and from Photoshop's Warp as remembered. The Adobe Help page for Warp could not be read (access denied), so every statement about Photoshop's own behaviour is [unverified] and is listed under open questions.

## Model

- A mesh is `rows x cols` bicubic Bezier patches over a `width x height` pixel frame. The net holds `(3 * cols + 1) x (3 * rows + 1)` control points as interleaved float64 `x, y` destination pixels, row-major.
- Points at multiples of three in both directions are NODES (patch corners, shared by neighbours); the other points are HANDLES. A node and its eight neighbours move together in `moveNodeWithHandles`; `moveControlPoint` moves one handle.
- Evenly spaced controls `0, 1/3, 2/3, 1` evaluate to the identity, so `createMeshWarp` is the identity. `bilinearMeshWarp` places the controls on the bilinear interpolation of the patch corners, so a bilinear patch is the same type.
- Version 1. Limits: 1 to 32 patches per axis (97 x 97 control points, 150,544 bytes of net at most) and a frame side of 1 to 65,536 pixels. Everything outside them is refused with a named code: `version`, `frame`, `grid`, `net-length`, `non-finite`, `index`, `format`.
- Memory of the field built from a mesh is the Liquify field's: 8 bytes per pixel (two float32). The tile format of PEWORK-212 is not available to size against.

## Forward and backward

`evaluateMesh(u, v)` is the forward map: the source point `(u * width, v * height)` goes to its destination. A Liquify field is backward (`M(p) = p + D(p)` names where the content shown at `p` comes from), so the field is the inverse of the forward map at every pixel centre. The Bezier case has no closed form.

## Backward solver

- Damped, projected Newton on `F(u, v) = p`, tolerance 1e-6 px, 24 iterations, up to ten halvings of the step. The step is projected onto the unit square.
- Seeds, in order: the previous pixel's answer (a scanline warm start), the identity guess `(px / width, py / height)`, then the three patch centres whose images are nearest the target, computed only if the first two fail.
- A solve that stalls on the unit-square boundary with a residual above tolerance is OUTSIDE: the warped image does not cover that pixel. Any other non-convergence, including a singular Jacobian, is FAILED.
- Outside and failed pixels get `LIQUIFY_OUTSIDE_DISPLACEMENT` (transparent) so a failure never reads garbage. `meshWarpField` returns counters (`pixels`, `inside`, `outside`, `failed`, `iterations`, `fallbacks`, `maxResidual`, `identity`) with `inside + outside + failed = pixels` always.
- An identity mesh skips the solver and yields the exact zero field, which `warpWithField` copies byte for byte.

## Fold-over

The Liquify measure is the determinant of the backward map, with the 0.08 floor. For a mesh the backward determinant is the reciprocal of the forward one, so the floor means a forward magnification above 12.5. A true fold (forward determinant at or below 0) has no backward field at all. Detection therefore runs on the forward map (`analyzeMeshForward`) and `analyzeMeshFoldover` reports both measures.

| Vector                             | Forward det | Backward det | Reported                             |
| ---------------------------------- | ----------- | ------------ | ------------------------------------ |
| stretch x2 (`a = 0.5`)             | 2           | 0.5          | clean                                |
| stretch x20 (`a = 0.95`)           | 20          | 0.05         | over-stretched, under the 0.08 floor |
| node dragged across its neighbours | <= 0        | none         | folded                               |

Two things the tests found:

- The Liquify field detector counts the cells on the edge of any uncovered strip, because the field jumps to the transparent value there. A plain translation was reported as over-stretched by it. The flags (`folded`, `overStretched`) therefore come from the forward map alone, and the field report is returned for reference.
- The forward sampler evaluates each sample in its own patch, including the far edge. Evaluating the global `(u, v)` hands a shared boundary to the next patch, so a kink at a node (derivative discontinuous across it, which independent handles allow) was seen from one side only.

Policy, proposed: report, never repair. The tool layer decides whether to refuse the drag, hold the last unfolded frame, or warn.

## Single generation

Two mesh edits compose as fields with `composeDisplacement(earlier, later)` and resample once with `warpWithField`. Tolerance, measured on a 48 x 36 image with two curved edits: against resampling twice, a smooth image differs by at most 8 of 255 in any channel (mean 0.05); a checkerboard differs by up to 112 (mean 2.2), which is the generation loss the rule exists to avoid. Two whole-pixel translations match exactly.

## Editing contract (UI)

- Every edit function returns a new mesh and leaves its input alone.
- A drag is a function of the mesh at pointer-down and the pointer position, never of the previous frame, so one drag is one history entry whose before state is the mesh at pointer-down. Fifty moves then a final move equals one move to the final point.
- Photoshop shows a grid with draggable points and handles; the design of the overlay, preset shapes, and the rows and columns fields are not part of this brief.

## Persistence

The final mesh is content, not a procedure: `encodeMeshWarp` writes JSON with the exact keys `cols, height, net, rows, version, width`, and float64 round-trips exactly. `decodeMeshWarp` refuses extra or missing keys, a wrong type, a wrong version, a wrong net length and out-of-limit values, each with a named code.

## Acceptance status

- Identity mesh bit-identical: covered (exact zero field; byte-identical resample on a smooth image and a checkerboard; a net within 1e-12 of identity also resamples byte-identically).
- Fold-over reported on the three vectors: covered.
- Two sequential edits match one composed edit within a stated tolerance: covered, with a checkerboard negative control.
- Reference tests for identity, translation, bilinear corner move (against a closed-form quadratic inverse) and bicubic bend (against a dense search): covered.

## Not done, and open questions

- Step C (shared resampler PEWORK-125) and the displacement tile format (PEWORK-212): not in this checkout.
- Performance: the solver was not timed or run through a harness. No claim is made.
- [unverified] Photoshop's Warp presets, custom grid size limits, handle behaviour and fold-over behaviour. Decide from the product before the UI is fixed.
- [unverified] Whether Photoshop's Warp is a Bezier surface per patch (assumed here from the ticket).
- Newton failure near folds is recorded, not repaired. A decision is needed on whether a fold blocks the commit.
- Reconcile with the Liquify spec when File 3 is available.
