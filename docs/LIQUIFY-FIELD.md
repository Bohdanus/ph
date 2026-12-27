# Liquify displacement field: contract, evidence ledger, open questions

Work item PEWORK-188 (plan key PH-33-S01, steps 33A and 33B of PH-33). Written 2026-12-09 against `main` at
`d95506eda`. Executable companion: [`src/util/liquify-field.ts`](../src/util/liquify-field.ts), tests in
[`src/util/__tests__/liquify-field.test.ts`](../src/util/__tests__/liquify-field.test.ts).

**Status: design plus a dependency-free reference prototype. Nothing in the app imports it.** There is no UI,
store, history or GPU work here, and no Liquify tool exists at this base. The PEWORK-52 sparse field and brush engine are imported separately (section 1.1).

## How to read the claims

[`DOCUMENTATION.md`](DOCUMENTATION.md) makes Adobe's documentation the source of truth for what Photoshop does and
calls an uncited Photoshop claim a rumour. The labels distinguish the evidence behind each claim.

- **[repo]** observed in this repository or its git history during this work, reproducible with the command or test named.
- **[design]** a proposal of this document (tier 4, judgement). Not Photoshop behaviour, not an override.
- **[adobe-open]** a Photoshop behaviour that still needs measurement. The numerical comparison
  below links the Adobe control descriptions checked for PEWORK-1383.

## 1. Evidence ledger

### 1.1 Existing Liquify work

| Item                                                                                                                            | What was checked                                                                                                                         | Finding                                                                                                                                                                                                                                                                                                                                                                                         | Verdict                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Liquify code on `main`                                                                                                          | `grep -rli liquify` over the tree at `d95506eda` (excluding `node_modules`, `.git`) before adding this work                              | No hits in `src`, `docs` or elsewhere. [repo]                                                                                                                                                                                                                                                                                                                                                   | Nothing to reuse or conflict with                                                                                                                                                                                                                                                                                                     |
| Commit `d32bd1ce1` "Phase 11 Extended Filters - Camera Raw, Liquify, Vanishing Point" (Dan, 2026-11-29)                         | `git show --stat`; grep of its diff. Reachable only from `impl/ai-filters-phase1-20261123` and its mirror, **not an ancestor of `main`** | Touches 4 files: `PHOTOSHOP_FILTER_PLAN.md`, `src/filters/shaders/FilterShaders.ts` (adds a `LIQUIFY_FRAGMENT` GLSL shader with `applyTwirl`, `applyPuckerBloat`, `applyPushLeft`, and a `falloff * pressure * density * 0.01` displacement), and two registrations of `extended.liquify`. No test file. [repo]                                                                                 | **Unproven.** A one-pass shader that warps texture coordinates per brush call. It carries no accumulated field, so successive dabs cannot compose without resampling in between, which is the problem this contract exists to avoid. Not read beyond the grep above; its correctness is not assessed                                  |
| PEWORK-52 candidate patch v4/v5 (Drive `PEWORK-52_liquify-core_base-aed12e4c_v5.patch`, id `1nkTFSZxtURNcW3rukKPKPRc_vLVV5SkF`) | **Read in full (v5, 1652 lines, 66355 bytes).** v4 also exists on Drive. Applies cleanly to origin/main. Reviewed but not approved       | Imported as `src/util/liquify-tiled-field.ts` (`SparseDisplacementField`, `FreezeMask`, `LIQUIFY_TILE_SIZE`, bicubic sampling, atomic `exportTiles`/`importTiles`) and `src/util/liquify-brush.ts` (`applyLiquifyDab`: push, reconstruct, smooth, twirl cw/ccw, pucker, bloat, freeze, thaw; Jacobian floor 0.08, strength cap 0.9, CFL substeps) with 40 tests. Only names and imports changed | **Imported, not independently reviewed.** Convention differs: the patch uses lattice coordinates (integer index = pixel) while `liquify-field.ts` uses pixel centres at half-integers, a half-pixel offset. Unification: see section 1.4 (exact adapter, both kept; the brushes differ). Nothing outside these modules imports either |
| `docs/TOOLS*.md`, `FEATURES.md`                                                                                                 | `grep -i liquify`                                                                                                                        | No mention. [repo]                                                                                                                                                                                                                                                                                                                                                                              | Liquify is absent from the tool inventory                                                                                                                                                                                                                                                                                             |

### 1.2 Reusable code (what was actually reused)

| Helper                                                                    | Used for                                                                                                                                                                                                                                          | How it was verified                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `homography.ts` `applyHomography`                                         | `fieldFromHomography`: a destination-to-source homography becomes a displacement field, so a layer transform joins the same composition algebra                                                                                                   | Test: translation and quarter-turn fields render **byte-identically** to `resampleThroughHomography`                                                                                                    |
| `homography-resample.ts` bilinear rule                                    | The default sampler (`quality: 'bilinear'`) copies its rule: in-range test against `[0, size]`, clamp to texel centres, premultiplied weights, straight output                                                                                    | Same tests as above (max difference 0)                                                                                                                                                                  |
| `clone-resample.ts` `ClonePyramid`, `sampleCloneSource`, `cloneFootprint` | `quality: 'clone'` samples through the field's local affine at each pixel (Jacobian from central differences), so a strongly squeezing field gets anisotropic minification filtering; `analyzeFoldover` uses `cloneFootprint` for singular values | Tests: identity on a zero field; within 1 level of bilinear for a pure translation; within 12 levels for a mild twirl plus bloat on a smooth image. Squeezed checker and stripe controls in section 4.1 |

Missing proofs: nothing here has run against a real canvas, `ImageData` from a browser, a colour-managed layer, a
selection or mask, or at the sizes where the memory cap matters. The prototype takes any `{data, width, height}`.

### 1.3 Ticket hypotheses, tested

The ticket gives a foldover determinant floor of 0.08 and a round-trip gate with minimum determinant 0.05 as
**hypotheses to test**. What the prototype measured (all [repo], from the test file and scratch measurements):

- The determinant formula is right: a single push of `d` pixels with radius `R`, smooth falloff, has minimum
  determinant `1 - 1.5 d / R` on the drag axis (peak `|dw/dr| = 1.5 / R`); the detector reports 0.560 for `d = 3, R = 10` against 0.55 predicted (test `measures the Jacobian determinant`).
- **A legitimate long stroke already violates 0.08.** `pushStroke` over 30 px with radius 14 and default spacing gives
  minimum determinant 0.062 with 26 of 9025 cells below 0.08, in a box of 9 x 4 cells at the trail. Orientation is
  never reversed (determinant stays positive: a product of positive-determinant dabs). Those cells are **stretched**
  (one source pixel over about 16 destination pixels), not folded. So 0.08 as a hard reject floor would refuse a
  stroke most users would call normal; as a warning level it is plausible. Whether it should be a floor is open.
- **The determinant cannot see shear.** A twirl is area preserving: determinant 0.99 at 1.2 rad and 0.975 at 3 rad;
  at 12 rad it falls to 0.57 only because the 1 pixel grid undersamples it. The largest singular value of the same
  Jacobian grows 1.30 (0.6 rad), 1.66 (1.2 rad), 2.99 (3 rad), 10.5 (12 rad). Hence `FoldoverReport.maxSingularValue`;
  a policy needs both numbers. No threshold for it is proposed because none is evidenced.
- The 0.05 round-trip gate was not exercised: the prototype has no "round-trip" operation beyond twirl then inverse
  twirl (section 4), whose determinant stays near 1.

### 1.4 Two implementations: inventory and decision (PEWORK-219)

Checked 2026-12-10 on `main` at `49e7d967d`. All [repo]; tests in
[`src/util/__tests__/liquify-field-adapter.test.ts`](../src/util/__tests__/liquify-field-adapter.test.ts).

- **Callers and persisted IDs: none.** `git grep -i liquify` over `src`, `e2e`, `scripts` and `public` finds only the
  three `src/util/liquify-*` modules and their tests. No tool, store, history record, document format or GPU path names
  either one, so nothing persisted depends on a choice yet.
- **Not duplicates.** Only the storage overlaps. The dense module (`liquify-field.ts`) owns rendering
  (`warpWithField`), composition, inversion and fold-over analysis, which the sparse side lacks. The sparse side owns
  bounded-memory tiles, a freeze mask, tile export/import and a stability-guarded brush (CFL substeps, Jacobian
  damping, push budget), which the dense side lacks.
- **Storage maps exactly.** Both store the backward offset `source - destination` per pixel in Float32, so values copy
  bit for bit; only continuous positions differ by half a pixel (dense = lattice + 0.5). `liquify-field-adapter.ts`
  converts both ways: zero field to zero field with no tile; a 300 x 7 field across a tile seam round-trips bit for bit;
  the dense `dirty` rectangle is the exact bounding box of non-zero sites; a sparse site outside the canvas throws
  instead of being dropped.
- **Sampling agrees in the interior only.** Bilinear samples match to 1e-9 over 500 seeded interior positions. In the
  outer half pixel the dense sampler clamps to texel centres (repeats the edge value) while the sparse sampler blends
  with the zero site beyond the edge (a 2 px edge value reads 2 versus 1.5); outside the canvas the dense sampler
  reports zero and the sparse one keeps blending. Rendering through `warpWithField` uses the dense rule.
- **The brushes are different algorithms.** One dab of each with matched centre, radius and amount: a 0.6 rad twirl
  (radius 12) differs by up to 0.42 px where the larger displacement is 1.68 px, and a 2 px push differs by up to
  0.24 px of 1.80 px. Both turn the same way (`twirl_cw` matches a positive dense angle); the difference is the falloff
  profile (`(1 - xi^2)^3` density family versus smoothstep with hardness) plus the sparse substeps and guard. Neither is
  proven to be Photoshop's.
- **Space.** A radius 32 push on a 4096 x 4096 canvas allocates one 512 KiB tile; the dense field is 128 MiB.

**Decision.** Keep both and delegate instead of deleting: the sparse field and `applyLiquifyDab` are the editing
engine a tool should call, and the dense module stays as the independent reference renderer and analyser, fed through
the adapter (a sparse brush twirl renders through `warpWithField` with changes confined to the dirty box, and
`analyzeFoldover` reports it). The dense dab functions are then a second brush with no caller; remove them only when a
tool lands on the sparse brush, so the comparison above stays reproducible until then. The edge rule (clamp versus
blend) must be settled by whichever renderer ships; it is the one place the two disagree on the same stored values.

## 2. Contract [design]

Everything in this section is a proposal for the implementation card to accept or change, except where the prototype
test named proves the arithmetic.

### 2.1 Field and coordinates

- Backward displacement field `D` on the layer's pixel grid. For the destination pixel centred at `p = (x + 0.5, y + 0.5)`
  the content is the original source at `M(p) = p + D(p)`. Zero field is the identity. Rendering needs no inversion.
- Storage: interleaved Float32 `dx, dy`, 8 bytes per pixel, plus a dirty rectangle. `MAX_LIQUIFY_FIELD_PIXELS = 4096 x 4096`
  (128 MiB) is the dense cap; the prototype throws `RangeError` above it before allocating. That cap is a prototype
  guard, not a product limit.
- Outside the canvas `D` reads as zero and a source position outside the canvas is transparent. Consequence, tested:
  composing where the second map leaves the canvas yields a transparent result, not an edge smear.
- The source and field must be the same size. A layer that moves, resizes or is rotated is a homography on top of the
  field (`fieldFromHomography`, composed with `composeDisplacement`), not a field edit.

### 2.2 Operations

Each dab is a backward displacement `d(p)` folded in by `D'(p) = d(p) + D(p + d(p))`, reading the pre-dab field.
`strength` is clamped to 0..1. Falloff `w(t)`, `t = r / radius`: 1 at the centre, 0 at and beyond the edge, smoothstep
(default) or linear, with `hardness` (0..0.99) the fraction of radius kept at full weight.

| Operation   | Backward map                                                                                   | Property proved by a test                                                                                                                                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push        | `d = -delta * strength * w`                                                                    | Centre pixel shows the content `delta` behind it, exactly; outside the radius, bytes unchanged                                                                                                                                                       |
| Twirl       | `M = c + Rot(-angle * strength * w) (p - c)`; positive angle is clockwise on screen (y down)   | Radius of every pixel preserved to 1e-4 (Float32 storage); a blob keeps its distance from the centre within 0.3 px and its centroid lands within 0.5 px of the predicted rotated position                                                            |
| Bloat       | `M = c + (1 - k)(p - c)`, `k = strength * w`                                                   | Magnifies (mass x1.5 or more at strength 0.6); never reverses orientation at strength 1 (`minDeterminant: 0`), but at strength 1 the default 0.08 floor flags cells (120 smooth, 76 linear on a 64 x 64 field, radius 24), and strength 0.6 is clean |
| Pucker      | `M = c + (1 + k)(p - c)`                                                                       | Minifies; never reverses orientation at strength 1 (`minDeterminant: 0`); the default 0.08 floor flags 40 cells with linear falloff at strength 1 and none with smooth                                                                               |
| Reconstruct | `D' = D * (1 - strength * w)` (revert flavour, no composition)                                 | Core of full weight returns exact zero; half strength halves the displacement                                                                                                                                                                        |
| Freeze      | optional per-pixel mask 0..255; a frozen pixel keeps its previous `D`, partially frozen blends | Fully frozen dabs leave the field the identity; reconstruct respects it                                                                                                                                                                              |

Push is the usual small-step approximation (the brush lives in destination space), so long drags are applied as a
`pushStroke` of equal steps no longer than `spacing * radius`. Smooth is **not** modelled.

### 2.3 One-generation resampling

Pixels are sampled once, from the untouched source, when the field is applied. Tested three ways:

1. Two half-pixel moves composed render a stripe pattern shifted by exactly one pixel, error 0; resampling twice gives an error above 60 of 255.
2. On a linear image (where bilinear is exact) two passes and one composed pass agree to within 1 level, the bound set by the 8-bit rounding of the intermediate.
3. Twelve accumulated small pushes on a checkerboard keep at least 1.5 times the contrast of twelve resample-after-each-dab passes.

The residual cost is the bilinear interpolation of the field itself. For a twirl then the same twirl reversed that is
a worst-case residual displacement of **0.029 px** (measured) and at most 8 levels of image difference (test bound, not measured).

### 2.4 Inversion

`invertDisplacement` solves `M(p + F(p)) = p` by the per-pixel fixed point `F <- -D(p + F)`. It converges where `D` is a
contraction, the same regime in which foldover cannot occur. Measured: a 0.5 rad twirl of radius 30 converges in 17 iterations to a residual of 4.3e-6 px and
matches the analytic opposite twirl to 0.05 px; a 12 rad twirl does not converge in 8 iterations
(`converged: false`, residual 37.9 px) and says so. Inversion is not needed to render; it serves undo
previews, "apply the inverse" and tests.

### 2.5 Foldover policy

The prototype is **detect-only** (`analyzeFoldover`: per-cell determinant plus largest singular value). Options for
the implementation card, none chosen: warn; clamp a push step to keep `1 - 1.5 d / R` above a floor; reject the dab;
let it fold and accept the mirrored content. The ticket's 0.08 floor is untested against Adobe behaviour (section 1.3).

### 2.6 Sparse memory

The dense field costs 8 bytes per pixel (128 MiB at the cap) whether or not it is touched; the dirty rectangle
bounds work, not storage. Recommendation, **not implemented or measured**: allocate fixed 64 x 64
tiles on first write (a typical stroke touches a few), treat a missing tile as zero, keep the dirty rectangle per tile.
The sampling work of `composeDisplacement`, `invertDisplacement` and `warpWithField` is already bound by the dirty area, but
their time and memory are not: compose clones the whole `earlier` field, invert allocates a whole result field and warp copies the
whole source buffer (a 17 x 17 dirty area composed in about 0.7 ms at 1024 x 1024 and 13 ms at 4096 x 4096 on a developer Mac). A tile
map under `data` would have to replace those full copies as well to make the cost follow the edit. Tile size and a hard cap on live tiles are open.

### 2.7 Apply, Cancel and the history record

- Session: the user edits a `LiquifyField` against a frozen copy of the pixels taken at open. Preview renders
  `warpWithField(frozenSource, field)`; the frozen source is never resampled twice.
- Apply: render once, write the result to the layer. Cancel: drop the field; the layer was never touched.
- History, proposed: **persist the parameters and the field's dab list, not only the resulting pixels.** Replaying the
  dab list reproduces the field byte-for-byte (determinism test), so redo can be re-derived and re-edited; but undo of an
  applied Liquify must still restore the pre-Apply pixels, because the render is lossy (alpha-0 colour dropped, 8-bit
  rounding, content pushed off canvas). That means a pre-Apply pixel snapshot or the existing durable-history pixel
  delta (PH-11 bridge) is required in addition to the parameters. What PH-11 already provides is not verified here.
- Whether to also persist the final field (up to 128 MiB dense) is open; the dab list is far smaller.

## 3. Prototype API

All in `src/util/liquify-field.ts`. Pure; no DOM.

| Export                                                                                              | Purpose                                                                                           |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `createLiquifyField`, `cloneLiquifyField`, `liquifyFieldBytes`, `isIdentityField`, `markFieldDirty` | Field lifecycle, size, identity scan, dirty-rectangle upkeep for code that writes `data` directly |
| `liquifyFieldFromFunction`, `fieldFromHomography`                                                   | Build a field from a function or a destination-to-source homography                               |
| `sampleDisplacement`                                                                                | Bilinear read at a continuous position; zero outside the canvas                                   |
| `falloffWeight`                                                                                     | Brush weight                                                                                      |
| `pushDab`, `pushStroke`, `twirlDab`, `bloatDab`, `puckerDab`, `reconstructDab`                      | Brush operations, mutate in place                                                                 |
| `composeDisplacement(earlier, later)`                                                               | `later(p) + earlier(p + later(p))`; new field                                                     |
| `invertDisplacement`                                                                                | Fixed-point inverse with convergence report                                                       |
| `analyzeFoldover`                                                                                   | Determinant and largest-singular-value report                                                     |
| `warpWithField(source, field, {quality, fullScan})`                                                 | Render once; `bilinear` (default) or `clone`                                                      |

Constants: `LIQUIFY_FIELD_CHANNELS`, `MAX_LIQUIFY_FIELD_PIXELS`, `LIQUIFY_OUTSIDE_DISPLACEMENT`,
`DEFAULT_FOLDOVER_MIN_DETERMINANT` (the 0.08 hypothesis), `MAX_LIQUIFY_HARDNESS`.

### Known limitations of the prototype

- Dense storage only; one scratch buffer of the dab rectangle per dab. Dirty rectangles only grow (reconstruct does not shrink them).
- Compositions near the canvas border keep only `later` where `p + later(p)` leaves the canvas. The rendered image is the same
  (transparent), but the stored field there is not the sum, so do not read border field values as a transform.
- `warpWithField` copies zero-displacement pixels verbatim, but any sampled pixel obeys premultiplied alpha: the colour of a fully transparent source pixel is lost.
- Centre-pixel arithmetic assumes the brush centre is given in continuous coordinates (pixel centres at half integers); a centre at an integer is a corner between four pixels.
- Single-threaded, unoptimised; no timing was taken and none is claimed.
- No Smooth, Freeze-from-selection, Mesh Warp, Rigid/Stiff/Loose reconstruct, pressure, rate, or density semantics.
- Input limits (added after review): `MAX_LIQUIFY_DAB_RADIUS` (65536), `MAX_LIQUIFY_DAB_DELTA` (65536 px), `MAX_LIQUIFY_TWIRL_ANGLE` (10000 rad)
  and `MAX_LIQUIFY_STROKE_DABS` (4096) are enforced with `RangeError`; `pushStroke` rejects a NaN `spacing`, and every dab
  function and `falloffWeight` reject a NaN `hardness` (it used to make every weight NaN and the dab a silent no-op that still grew `dirty`).
- `analyzeFoldover` reports `nonFiniteCells`; a field is clean only when `foldedCount` and `nonFiniteCells` are both zero.
  `invertDisplacement` throws `RangeError` on a non-finite displacement. Accumulating many maximal dabs through
  `composeDisplacement` can still overflow Float32; no cumulative check exists.
- Drive v6 (`1mXXlXzfrOL0SW5lSls7ZD3pd4UvAtWFr`, 9 Dec 2026) supersedes v5: sources identical, plus 156 lines of image-level tests for push, twirl, pucker and bloat direction. Those tests are imported into `liquify-brush.test.ts` (33 pass).
- Imported tiled candidate (`liquify-tiled-field.ts`, `liquify-brush.ts`): independently reviewed 9 Dec 2026 for sign and
  density (all nine brush modes and the density weight are correct) and approved only as unwired reference code. Known limits
  before any wiring: `FreezeMask` quantisation stalls adjustments below about 1/255 per dab; `importTiles` accepts loose keys (`"5"`, `"01,2"`) and
  Float64 tiles; both modules export a different `LiquifyDabOptions`; and its lattice coordinates differ from this module's pixel centres.
- Push work budget (PEWORK-220): `planLiquifyPush` computes a push dab's substeps (the `LIQUIFY_PUSH_CFL` rule, unchanged) and an
  upper bound on window pixels (`(ceil(2 * radius) + 10)^2` per substep) before any field access. Over
  `LIQUIFY_MAX_PUSH_SUBSTEPS` (4096) or `LIQUIFY_MAX_PUSH_WORK_PIXELS` (2^27), `applyLiquifyDab` throws `LiquifyPushBudgetError`
  (a `RangeError` carrying the plan) and writes nothing; the step is never clamped or stretched. The plan ignores `bounds`, so an
  off-canvas drag is charged like an on-canvas one. Any step across a 4096 px document's diagonal passes from radius 3.4 px up;
  a caller that must accept longer steps splits the segment into several dabs. The 2^27 limit counts window pixels; it was not
  calibrated against time or memory. Before the limits of PEWORK-1384 below, a dab accepted at the limit without `bounds` blocked its thread for tens of seconds and
  added hundreds of MiB of tiles (radius 300 with 280 substeps, a plan of about 104 Mpx, wrote 79 M pixels in about 15 s on a
  developer Mac; an independent review measured 30 to 50 s at the limit for radius 100, 300 and 1024). With `bounds` the cost is
  capped by the document geometry instead, so a caller that needs a responsive thread passes `bounds` and splits long steps.
- Work and memory limits (PEWORK-1384; tests in `src/util/__tests__/liquify-budget.test.ts`). Every limit is checked before the first
  allocation or write it protects, a refusal is a `RangeError` and leaves the field unchanged, and a caller can lower a limit but not raise it.
  - `SparseDisplacementField` and `FreezeMask` hold at most `LIQUIFY_MAX_TILES` (320 tiles: 160 MiB of displacement, 20 MiB of mask) over their
    whole life, or the constructor's lower `maxTiles`. 320 is what a canvas inside the dense cap with sides up to 16384 px can touch.
    A narrower and longer canvas can be refused.
  - `applyLiquifyDab` walks the windows a dab will run and throws `LiquifyBudgetError` when they exceed the coordinate limit (`2^24`), the scratch of
    one window (about 162 MiB at the largest radius), `LIQUIFY_MAX_RUN_PIXELS` (2^26, windows that miss `bounds` are free) or the tiles left.
    The tile count is an upper bound: a tile the disk reaches counts even if its values would stay zero. `options.limits` lowers the limits per dab.
  - `readWindow` refuses a window larger than the tile budget; `denseFieldFromSparse` checks every site and the size before it allocates, but still
    allocates the whole canvas (128 MiB at the cap) next to the sparse tiles.
  - The dense `pushStroke` refuses a stroke that visits more than `MAX_LIQUIFY_STROKE_PIXELS` (2^28).
  - Not bounded: time. A dab at the run limit is one synchronous call that takes seconds. There is no session object, so there is no cumulative work
    budget across dabs, no cancellation and no stale-generation check; the session that wires the tool must add them between dabs, which are atomic.
- Brush strength is a unitless 0..1, not Adobe's pressure/rate/density; the mapping is open.

## 4. Verification run

- `npx vitest run src/util/__tests__/liquify-field.test.ts`: 57 tests. Zero field is byte-exact identity (also after zero-strength,
  frozen and off-canvas dabs, in both samplers); push exactness; twirl radius preservation; composition equals single-pass sampling; alpha and bounds edge cases;
  byte-identical results on repeat; render does not mutate its inputs; dirty rectangle covers every non-zero entry and trusting it equals a full scan.
- `npm run tsc` and `npx eslint` on the two source files: clean.

### 4.1 Sampling and deformation fixtures (PEWORK-1383)

Run `npx vitest run src/util/__tests__/liquify-field.quality.test.ts src/util/__tests__/liquify-field-adapter.test.ts`.
The [quality tests](../src/util/__tests__/liquify-field.quality.test.ts) exercise the existing CPU
implementations. All measurements here are [repo]. Native results are pending for every fixture.

| Fixture                             | Control                                       | Observation                                                                                                          |
| ----------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 64 × 64 one-pixel checker           | 4 × 1 and 4 × 4 source footprints, two phases | Maximum channel error from the exact area mean is 127.5 for bilinear and 0.5 for clone.                              |
| Separate red and green stripes      | Compress x by four, leave y alone             | Clone averages alternating columns to red 128 and keeps green rows at 0 and 255.                                     |
| Opaque green impulse on hidden red  | Two half-pixel translations versus one pixel  | One composed pass keeps peak alpha 255. Two renders give 128 bilinear or 143 clone. Visible RGB stays green.         |
| Sparse corner offset (4, −8)        | Dense position (0.25, 0.25)                   | Dense clamps to (4, −8). Sparse blends on both axes to (2.25, −4.5).                                                 |
| Push then twirl over a freeze strip | Inside one tile versus at a junction of four  | Equal offsets and rendered bytes in a 33 × 33 window. Reconstruction without the mask retires all tiles.             |
| 30 px push at radius 14             | One segment versus 30 equal segments          | 26 versus 6 cells below 0.08. All sampled determinants stay positive.                                                |
| Shear versus reflection             | 8 × 8 affine fields                           | Shear keeps area with maximum singular value 1 + √2. Reflection reverses all 49 cells with maximum singular value 1. |

**Sampler metric.** For destination centres (x, y), sample at (4x + p, y) or (4x + p, 4y + 0.5)
with p equal to 0.5 or 1.5. Every footprint covers two full checker periods horizontally.
The mean of the stored bytes is 127.5, independent of phase. Measure indices 3 through 12 on
both axes to exclude border effects. Bilinear hits exact black or white centres. Clone returns
128 at every measured site. The stripe control checks for blur in the untouched direction.
These results cover these affine inputs only. They do not predict quality on a photograph.

**Brush controls.** Place the sparse brush at lattice (32, 32) or (256, 256). Freeze its centre
column by 128/255 and the column to the right fully. Push one pixel right at strength 0.5
then twirl clockwise by 0.25 rad, both at radius 12. Check the centre after push against
−0.5 × 127/255. Compare the cumulative field through the adapter and the rendered checker
with a full scan. Remove the mask for reconstruction at radius 25 and rate 1. Require zero
tiles, an empty dense dirty rectangle and the exact source image within 32 dabs.

**Geometry controls.** Run the dense push from (30.5, 40.5) to (60.5, 40.5) on 96 × 96
at default spacing. Check finite offsets after each segment. Across 9025 cell centres,
minimum determinant and maximum singular value are (0.062177, 8.426398) for one segment
and (0.078664, 8.317025) for 30. The warning count depends on input partitioning. Neither
measurement establishes a rejection threshold or rules out subpixel folds.

**Native follow-up [design].** Adobe documents [the Liquify brush controls](https://helpx.adobe.com/photoshop/desktop/effects-filters/artistic-stylize-filters/use-liquify-to-distort-an-image.html)
and [freeze and thaw](https://helpx.adobe.com/photoshop/desktop/effects-filters/artistic-stylize-filters/freeze-or-thaw-areas.html).
These pages supply the controls for PEWORK-1382. They give no numerical interpolation rule or
determinant limit. Reuse that session's unscaled source and lossless outputs. Record build,
brush settings, path samples and mask coverage. Compare marker positions, visible color and
alpha at the edge, frozen-column drift, residual checker contrast and pixels changed after
reconstruction. For squeezed regions measure the actual grid spacing before comparing
contrast. Label any unavailable or unmatched transform explicitly. A UI drag does not
establish an exact affine map, subpixel displacement or internal tile size.

## 5. Open questions

1. **Numerical behaviour [adobe-open]:** Forward Warp, Reconstruct, Smooth, Twirl Clockwise (and the modifier that reverses it),
   Pucker, Bloat, Push Left, Freeze Mask, Thaw Mask; whether Twirl rotates fastest at the centre; what Density and Pressure and Rate do numerically;
   whether Reconstruct modes (Revert, Rigid, Stiff, Smooth, Loose) are linear blends of the field or something stateful; whether Freeze protects
   against Reconstruct; how content pushed past the canvas or over transparency is treated; how large a stretch Photoshop allows before it stops.
   See section 4.1 for the linked Adobe controls and the remaining native comparisons.
2. PEWORK-52: what was built, on which base, with which review findings (section 1.1).
3. Is the 0.08 determinant floor a reject, a clamp or a warning (section 1.3)? Which singular-value ceiling?
4. Persist dab list, final field, or both (section 2.7)? What does the PH-11 history bridge already store for a destructive filter?
5. Tile size and cap for the sparse field; whether canvases above 16 Mpx are in scope.
6. How far does the measured checkerboard improvement extend to curved fields and real photographs?
7. Whether the field belongs on the raster layer's pixel grid or on a Smart Object / non-destructive Liquify (not designed here).
8. PH-32 singular-value resampler: whether `clone-resample.ts` is that resampler or its precursor is not established here.

## 6. Sizing the implementation child [design]

Not a promise. Rough order, M to L, split in three cards: (a) engine integration with worker transport, tile-sparse storage and
the apply path; (b) tool UI with Apply/Cancel, options bar and the freeze mask; (c) history record and undo. Prerequisites: PH-11 history bridge, PH-32 resampler, the
Adobe behaviour pass in question 1, and the PEWORK-52 ledger row. GPU rendering is out of scope here and a separate decision.
