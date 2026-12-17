# PEWORK-944 S0: architect audit of the lost focus-stroke and Ruler gestures

Read-only. Tree: `/Users/bkalynovskyi/.codex/worktrees/canonical-main-20261207/ph`, HEAD `d9c09293a` (local main). Old tree is `71707323e` (the parent of `acb2f0e12`). Use `git show 71707323e:<path>` to read it. In zsh, `acb2f0e12^` does not resolve as a revision, so use the explicit SHA.

## Findings

### F1. The removal was an accidental stale-tree commit, not a deliberate revert

- `acb2f0e12` ("Pre-merge state") has author `t <t@example.invalid>` and one parent, `71707323e`. It touches 334 files (+4158/-30729).
- Its tree differs from `5e8affce3` (2026-10-04 21:20, "Add the Ruler tool, and dim the unimplemented rail tools") by **0 files**. I checked this with `git diff --name-only 5e8affce3 acb2f0e12`. The commit therefore reset main to the tree of 4 Oct evening and silently reverted **216 commits** (`git log 5e8affce3..71707323e | wc -l`). The focus and Ruler work is only part of that loss.
- No reason for the revert exists anywhere. The commit message is two words. Merge `0ef5d3e06` is `Merge branch 'agents/agents-md-update'`, with a conflict only in AGENTS.md. The PEWORK-486 audit (`docs/handoffs/pework-486-merge-loss-audit.md` on `task/pework-486-historical-merge-audit`) says only "single-parent pre-merge commit … 334 changed paths". HEAD has no mention of `acb2f0e`, `FocusToolArea`, `focus-stroke-mask` or `raster-bounds` (`git grep`). **Nothing records a technical objection to the lost design.** Restoring it is therefore a design choice, not the reversal of an earlier rejection.

### F2. What the lost focus feature did (65278a857, adfe5123c, f0e2a1881, 351692ee8, all 2026-10-05)

- **Gesture.** `src/components/Main/FocusToolArea.tsx` (87 lines) was shared by `BlurToolArea` and `SharpenToolArea`. It used `usePaintStroke`. `onMove` called `tempUpdateLayer` and `onCommit` called `updateLayerByTool` once, so each stroke produced one TOOL_ACTION. It had no `onCancel`, no `gestureKey` and no selection snapshot. Those three came later to Dodge, Smudge and Sponge.
- **Mask.** `src/util/focus-stroke-mask.ts` (58 lines) exported `FOCUS_STROKE_BRUSH_SIZE = 40`, a hard-coded tip, and `compositeStrokeFootprint()`. That function ran the filter over the whole staged frame, then used `ctx.clip()` on the union of hard discs at the `brushDabCenters(points, 40, BRUSH_SPACING_DEFAULT)` centres and drew the filtered result through the clip. The mask had **no hardness, no Strength, no selection clip and no Sample All Layers.** Under the old `focus.ts` all four bar controls were still `missing`, and the verdict was `partial`.
- **Processors.** `blur.ts` and `sharpen.ts` accepted optional `points` and `rasterBounds`. No points meant the whole-layer filter, unchanged. With points, the kernel had a floor (`STROKE_KERNEL_FLOOR` and `STROKE_SPAN_FLOOR` = 1), so a radius-0 bar still produced a visible stroke, and the output went through `compositeStrokeFootprint`. The bar's radius governed the stroke only through that floor. Strokes always used the bar radius, and Sharpen also used the bar's amount.
- **Layer widening.** A stroke carried a document-space `rasterBounds`, built by `rasterBoundsForStroke` (`src/util/raster-bounds.ts`). For Blur the padding was tip/2 + kernel radius, because the canvas `filter: blur()` samples the transparent surround and eroded alpha at the layer edge. For Sharpen it was tip/2 only. `stageProcessorInput` (presentation-evaluator) padded the layer with transparency into that frame. The same frame was passed to legacy replay (`useHistory`, `history-replay`) and to durable materialization, with a raster cap (adfe5123c) so a stroke frame could not allocate 64 Mpx per pointer move.
- **History.** A stroked Blur was classified as `apply-raster-processor` and the bar's no-points Blur stayed `apply-filter`. The split used `isRasterStrokeArgs` (`src/util/typeGuards.ts`) at six classifier sites: history-replay, useLayer, useHistory, materialization, history-adapter and history-append.
- **Smudge (old v1).** Widening was used only when a stroke crossed outward (`strokeExitsRasterBounds`). It had a one-dab-bounded transparent carry (`carried` and `carriedAge <= 1` in `smudgeStroke`).
- **Known deliberate gaps** (commit `a5357677f` / `649afd139`, "Record the two focus-stroke findings the review deliberately did not fix"). The bar still previewed the whole layer while the drag painted a stroke, so the two forms coexisted on one tool.

### F3. What survives at HEAD

- `src/tools/blur.ts` (28 lines) is whole-layer `ctx.filter = buildBlurFilter(radius)`. Its registry entry is `commit: 'layer-operation'`, and the durable form is `apply-filter`. `DURABLE_FILTER_TOOLS = ['blur','color','levels']` in `history-append.ts`, and the same list appears in `history-adapter.ts` `operationForTool`.
- `src/tools/sharpen.ts` (283 lines) is a whole-layer box unsharp mask registered as `commit: 'raster'`, `replay('raster-processor', true)`.
- `src/components/Main/SharpenToolArea.tsx` renders `display:none`. Blur has no area, and Main falls through to `DummyToolArea`.
- `src/tools/tool-visibility.ts` contains `experimentalTools = new Set(['blur','sharpen'])` (781a5aa5d, 2026-12-15, documented in `docs/TOOL-VISIBILITY.md`). `e2e/skip-baseline.json` skips the Blur and Sharpen bar tests ("Paint tools › Sharpen › …", "Blur adjustment …").
- `src/util/typeGuards.ts` `isRasterStrokeArgs` was **re-added orphaned** by `5db344199` (2026-10-14, author `t`, "land validated edge coverage"). It has **no production caller** (`git grep isRasterStrokeArgs -- src ':!*__tests__*'` finds only its definition). Its JSDoc claims "Six classifiers depend on the answer", which is false at HEAD. It is tested only by `src/util/__tests__/typeGuards.edge.test.ts`.
- `src/util/raster-bounds.ts`, `focus-stroke-mask.ts`, `FocusToolArea.tsx`, the stroke-frame staging in `presentation-evaluator.ts` and the related branches in materialization, adapter and append are all **gone**.
- **Smudge is no longer the old design.** `src/tools/smudgeV2.ts` (16e4bc981, 2026-12-10, and later) does carried-pickup rendering with Strength as a half-life, Mode, Finger Painting and Sample All Layers through `documentSample` (6c6f9b077). It **grows the layer** by returning `[canvas, patch]`, where `patch` is an absolute document `Pos`. It applies `clipToDocument` (846635039) and the `smudgeWriteWindow` described in the smudgeV2 module JSDoc. `SmudgeToolArea` stamps `algorithm: 2`, `layerBounds` and `documentBounds` at pointer-down, and has `onCancel` and `gestureKey`. **The "no widening or carry" premise in the S0 brief is out of date.** Smudge v2 already does both, and better than v1 did. The remaining Smudge gap is **selection clipping**: SmudgeToolArea takes no selection snapshot and smudgeV2 has no `selection` arg.
- **Ruler at HEAD** (298-line `RulerToolArea.tsx`, 182-line `ruler.ts`): measure, Shift 45° constrain, Alt protractor from an endpoint (`RULER_ENDPOINT_HIT_RADIUS = 8`), drag-out removal, light-casing rule. PEWORK-357 (75776aadf) keys the store by document and frame, and PEWORK-612 (5023e84a0, today) handles fit × zoom sizing. **Missing compared with the old tree:** the `'move' | 'resize'` draft modes, `distanceToSegment`, `isOnRulerLine`, `RULER_LINE_GRAB_RADIUS`, the click-is-not-a-measurement rule, the pointer-cancel/lost-capture release, the `legAt`/`rulerLegVertex` protractor vertex field (old `ruler.ts`), and `e2e/ruler-visual.spec.ts`.

### F4. Selection admission blocks any selection clip today (PEWORK-443, Blocked)

`src/util/selection-tool-support.ts` `SELECTION_PRESERVING_TOOL_NAMES` contains dodge, burn and sponge but **not** smudge, blur or sharpen. `useApp.goToTool` appends a selection clear when switching to a tool that is not on the list. With the current UI, a selection cannot survive activating these tools. PEWORK-443's evidence says the same. Clipping code with no admission change cannot be tested through the UI.

### F5. Determinism trap in the current Blur kernel

`blur.ts` uses the canvas `ctx.filter = blur()`, which is engine- and GPU-dependent. A stroke is replayed through `requiresRaster: true` processor replay, so non-deterministic pixels would make undo and redo diverge from what was shown. `src/filters/gaussian.ts` (PEWORK-243/244) is a deterministic integer CPU reference with a byte-identical WebGL2 pass. It **clamps edges**, which removes the alpha-erosion reason the old code widened the frame by the kernel radius. `src/filters/unsharp-mask.ts` has `unsharpMaskFromBlur` on top of it.

### F6. A processor version bump cannot express "Blur becomes a raster stroke" today

`processorVersions.ts` documents retiring v1 and raising `replay.version`, but `RETIRED_TOOL_PROCESSORS` is empty, so the mechanism has never been used. In addition, `history-append.ts` (the expected-kind classifier, around `findToolProcessor(toolName)` followed by `processor.commit === 'layer-operation'`) and `useHistory.ts` (`context.processor ?? findToolProcessor(args.toolName)`) read the **current** registry's `commit`, not the version-resolved one. The adapter uses `resolveItemProcessor`. If the registry entry changed to commit `raster` at v2, every recorded v1 Blur would be graded `apply-raster-processor` by append while the adapter says `apply-filter`. That is a durable/legacy divergence.

### F7. History title

`toolArgsHistoryTitle` (`src/contexts/history-provenance.ts`) returns the raw `toolName`. A stroke and a legacy whole-layer entry would both be titled "blur". Photoshop titles the state "Blur Tool". Because the title is derived from args alone, it is replay-stable.

## Reuse-at-HEAD inventory

| Need                          | Present at HEAD                                                                                                                                                                                            | Use                                                                   |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Stroke coverage with hardness | `src/util/stroke-coverage.ts` `buildStrokeCoverage(size, points, BrushTipSettings)`: union of `tipAlphaAt` over `brushDabCenters`, idempotent under replay                                                 | Import as is. Replaces the hard-disc `clip()`                         |
| Selection clip                | `clipCoverageToSelection(coverage, size, selection)` in the same file. `snapshotActiveSelectionForProcessor` in `src/util/selection.ts`                                                                    | Import as is. Same arithmetic as Dodge, Burn and Sponge               |
| Gesture template              | `src/components/Main/DodgeToolArea.tsx`: `usePaintStroke` with `gestureKey`, `onStart` selection snapshot, `onCancel` → `cancelLayerPreview`, `processorPresentationBounds` + `documentPointsToLayerLocal` | Copy the shape for FocusToolArea                                      |
| Processor template            | `src/tools/dodgeBurn.ts` `applyDodgeBurn`: draw source, coverage → clip → per-pixel amount, `putImageData`, idempotent with no build-up                                                                    | Blur and Sharpen: lerp(source, filtered, coverage × strength)         |
| Deterministic kernels         | `src/filters/gaussian.ts` `gaussianBlurRgba8` (max radius 64, clamped edges), `src/filters/unsharp-mask.ts`                                                                                                | Blur and Sharpen stroke kernels. Do not use `ctx.filter`              |
| Layer growth                  | smudgeV2 `[canvas, patch]` ToolResult, merged by preview, replay and materialization                                                                                                                       | Optional later widening for Blur. Do not resurrect `raster-bounds.ts` |
| Sample All Layers             | `src/tools/documentSample.ts` (smudge-only `requiresDocumentSample`), ARCHITECTURE "One operation reads other layers"                                                                                      | Not in the first cut. Widening the predicate touches durable replay   |
| Whole-layer filters           | Filter ▸ Blur ▸ Gaussian Blur and Filter ▸ Sharpen ▸ Unsharp Mask in `src/filters/filter-registry.ts` (PEWORK-245/246, Review)                                                                             | The proper home for the bar's current whole-layer behaviour           |
| Document claim                | `usePaintStroke` claims and releases through `src/hooks/document-gesture.ts`. Raw-surface tools (Draw, Eraser) claim explicitly                                                                            | Use `usePaintStroke` and nothing more                                 |
| Stroke predicate              | Orphan `isRasterStrokeArgs`                                                                                                                                                                                | Rewrite or delete (S2). Do not trust its JSDoc                        |

## Restore vs redesign

- `focus-stroke-mask.ts`: **redesign.** The hard 40px disc is replaced by `buildStrokeCoverage` (size and hardness from args) plus `clipCoverageToSelection` plus a Strength-scaled lerp.
- `FocusToolArea.tsx`: **restore the shape, redesign the internals** on the DodgeToolArea template (cancel, gestureKey, selection snapshot, no `rasterBounds`).
- Blur and Sharpen stroke paths: **redesign.** Use the deterministic gaussian and USM kernels, drop the kernel floors, use args from the stroke and not the whole-layer bar.
- Layer widening for Blur and Sharpen (`raster-bounds.ts`, the stroke-frame staging): **do not restore.** Edge-clamped kernels remove the erosion reason. If widening is wanted later, use the smudgeV2 patch mechanism.
- Smudge carry and widening: **do not restore.** It is superseded by smudgeV2. Only selection clipping remains.
- Ruler move/resize: **restore** from the old tree, rebased onto the PEWORK-357/612 store and sizing.

## Slice plan

Every slice is test-first. Its write sets do not overlap with any other slice's. Each slice must register new test files in suite-budgets and test-write-boundaries (memory: "new test file needs pin entries"). Old test sources are listed as `71707323e:<path>`.

### S1. Pure focus-stroke util

- **Write set:** new `src/util/focus-stroke.ts` and new `src/util/__tests__/focus-stroke.test.ts`, plus pin-registry entries.
- **API:**
  - `focusStrokeCoverage(size, points, {size, hardness}, selection?)`: calls `buildStrokeCoverage` then `clipCoverageToSelection`.
  - `blendThroughCoverage(source: Uint8ClampedArray, filtered: Uint8ClampedArray, coverage: Float32Array, strength0to100)`: premultiplied lerp with an integer-rounding rule pinned by test.
  - `FOCUS_SPACING`.
- **Tests to port:** none directly. `71707323e:src/components/Main/__tests__/FocusToolArea.test.tsx` "pins the tip radius the frame and the mask must agree on" becomes a size-from-args test. Port the gap-free fast-drag property from the adfe5123c message ("dashed line of blurred dots"). Add: strength 0 is the identity, coverage 0 is the identity, a selection-excluded stroke returns null, idempotence (apply twice from source gives equal bytes).
- **Reuse:** stroke-coverage.ts is imported only. Do **not** edit it, because Dodge, Burn and Sponge depend on it (PEWORK-78/6/83 in Review).
- **Risk:** low. The rounding rule must be fixed now because S2 replay depends on it.

### S2. Blur and Sharpen stroke processors, replay-safe and clipped

- **Option.** Optionally split into S2a Sharpen and S2b Blur.
- **Write set:**
  - `src/tools/blur.ts`, `src/tools/sharpen.ts`, `src/tools/toolProcessors.ts` (blur and sharpen entries only), `src/util/typeGuards.ts` (`isRasterStrokeArgs`).
  - The classifier sites `src/contexts/history-adapter.ts`, `src/contexts/history-append.ts`, `src/contexts/useHistory.ts` and `src/contexts/useLayer.ts`, if Blur needs them (see below).
  - `src/contexts/history-provenance.ts` (title).
  - Tests: `src/tools/__tests__/sharpen.test.ts`, `src/tools/__tests__/image-processors.test.ts`, `src/contexts/__tests__/history-append.tool.test.ts`, a new `src/tools/__tests__/blur-stroke.test.ts`.
- **Args (both tools):** `points?`, `size`, `hardness`, `strength`, `selection?`, and `mode?` (Normal / Darken / Lighten / Hue / Saturation / Color / Luminosity). Mode can be deferred, but the field should be reserved. No `points` means the existing whole-layer path, byte-identical. That is the legacy-replay guarantee.
- **Stroke kernels.**
  - Blur stroke: `gaussianBlurRgba8` at a radius fixed by Strength. No `ctx.filter`.
  - Sharpen stroke: the deterministic USM from `unsharp-mask.ts`, with radius and amount derived from Strength. Photoshop's tool has no radius.
  - Both are then passed through `blendThroughCoverage`.
- **Sharpen.** Already `commit: 'raster'`. With `points` it is still `apply-raster-processor`, so no classifier change is needed.
- **Blur classification is the hard part (F6).** Recommendation: add `commitKindForArgs(processor, args)` in `toolProcessors.ts`, which returns `'raster'` for a blur with points, and route the four sites through it. Do not use a version bump. Rewrite `isRasterStrokeArgs` without the `rasterBounds` requirement and fix its JSDoc, or delete it in favour of the helper.
- **Tests to port:**
  - `71707323e:src/tools/__tests__/sharpen.test.ts`, the 47 stroke lines from f0e2a1881.
  - The blur stroke cases in `71707323e:src/tools/__tests__/image-processors.test.ts` (65278a857, adfe5123c).
  - The `history-append.tool.test.ts` additions from `65278a857`.
  - New: a legacy v1 Blur `apply-filter` entry replays unchanged, a stroked Blur records `apply-raster-processor`, adapter and append agree on both, and determinism holds (process twice, bytes equal).
- **Overlap to check:** PEWORK-246 (USM, Review), PEWORK-245 (filter dialog, Review), PEWORK-238 epic. All the context files are hot, so run `git log -5` on each before claiming.

### S3. Gesture surface

- **Write set:**
  - new `src/components/Main/FocusToolArea.tsx`
  - new `src/components/Main/BlurToolArea.tsx`
  - `src/components/Main/SharpenToolArea.tsx`
  - `src/components/Main/Main.tsx` (the blur `interactionMode` and dispatch branch)
  - `src/components/Main/__tests__/Main.toolAreas.test.tsx`
  - new `src/components/Main/__tests__/FocusToolArea.test.tsx`
- **Template:** DodgeToolArea. `onStart` freezes the selection snapshot and the args (size, hardness, strength, mode). `onMove` calls `tempUpdateLayer`, `onCommit` calls `updateLayerByTool` once, and `onCancel` calls `cancelLayerPreview`. The surface is disabled on bedrock.
- **Tests to port:** `71707323e:src/components/Main/__tests__/FocusToolArea.test.tsx` (525 lines). Drop the kernel-margin and `rasterBounds` cases ("widens the Blur frame by its kernel radius", "gives Sharpen no kernel margin"). Keep commit-once, preview-per-move, the bedrock refusal and "the surfaces Main actually mounts". Also port the `Main.toolAreas.test.tsx` deltas from 65278a857 and f0e2a1881.
- **Risk:** while the bar still has its whole-layer preview, a drag and a slider can both be dirty. S3 must land with S5, or the bar preview must be removed in S3. Keeping the tools in `experimentalTools` until S5 contains the risk.

### S4. Smudge selection clip, and selection admission for the focus family

- **Write set:**
  - `src/tools/smudgeV2.ts` (a `selection?` arg that masks the region writes by `createSelectionAlphaMask`)
  - `src/components/Main/SmudgeToolArea.tsx` (snapshot in `onStart`)
  - `src/util/selection-tool-support.ts` (add `smudge`, `blur`, `sharpen`)
  - tests: `src/tools/__tests__/smudgeV2*.test.ts`, `src/components/Main/__tests__/SmudgeToolArea.test.tsx`, the selection-tool-support test
- **Carry and widening:** nothing to port. The old `smudge.test.ts` carry cases (adfe5123c) are superseded by v2.
- **Traps.** Clipping must apply to growth too: a pixel outside the selection must not grow the layer. Old v2 strokes (no `selection` field) must replay byte-identically. Clipping only the deposit and not the pickup matches Photoshop.
- **Overlap (high):** PEWORK-328 (smudge dab bound, Review, owner e170877c), PEWORK-447 and PEWORK-448 (smudge, Review, owner 1eb4a0de), and PEWORK-443 (Blocked, owner 305df007). This slice is the unblock for 443, so coordinate with that owner.

### S5. Toolbar options and the focus.ts status

- **Write set:**
  - `src/components/ToolbarsRight/Blur/Blur.tsx`, `src/components/ToolbarsRight/Sharpen/Sharpen.tsx` and their `__tests__`
  - `src/tools/settings.ts` (blur and sharpen defaults: size 40? hardness, strength 50%)
  - `src/tools/descriptions/focus.ts` and `focus.notes.md`
  - `docs/TOOLS.md` (generated)
  - `src/tools/tool-visibility.ts` (remove `blur` and `sharpen` from `experimentalTools`) and `docs/TOOL-VISIBILITY.md`
  - `e2e/skip-baseline.json` (retire the bar-only entries)
- **Bar contents.** Brush picker for Size and Hardness, Mode, Strength, Sample All Layers (render it disabled or mark it `missing` until a documentSample slice exists), and Protect Detail for Sharpen (mark `missing` unless implemented). **Remove** the whole-layer Radius/Amount preview and its Undo button, because the Filter menu owns that function.
- **Mirror the Smudge bar** (`src/components/ToolbarsRight/Smudge`) for control order and styling.
- **Tests:** a control-set test per bar, and description status flips from `missing` to `present` only for controls that S2/S3 actually honour. Avoid line citations in focus.ts (1e2897814 "cite files, not line numbers").
- **Risk.** Whether to remove the whole-layer bar form is a product decision (open question Q1). Existing saved documents still replay the legacy whole-layer entries through S2's no-points path.

### S6. Ruler move and resize

- **Write set:** `src/components/Main/RulerToolArea.tsx`, `src/tools/ruler.ts`, `src/components/Main/__tests__/RulerToolArea.test.tsx`, `src/tools/__tests__/ruler.test.ts`. `ruler-measurement-store.ts` is touched only if `legAt` needs it.
- **Restore** from `71707323e:src/components/Main/RulerToolArea.tsx` and `71707323e:src/tools/ruler.ts`:
  - `RulerDraftMode` `'move' | 'resize'`
  - `distanceToSegment`, `isOnRulerLine`, `RULER_LINE_GRAB_RADIUS`
  - endpoint hit beats body hit
  - a zero-length press is a click and changes nothing
  - the out-of-frame rule exempts resize and protractor
  - `handlePointerCancel`
  - `legAt` / `rulerLegVertex` / `withRulerLegVertex` / `carryRulerLeg`, so the protractor vertex is a field and an Alt-drag from the start end cannot swap X/Y
- **Tests to port:**
  - `71707323e:src/components/Main/__tests__/RulerToolArea.test.tsx` (the move, resize, click and cancel cases, about 428 removed lines)
  - `71707323e:src/tools/__tests__/ruler.test.ts` (98 removed lines)
  - `71707323e:src/tools/__tests__/ruler-measurement-store.test.ts`, only where it is not superseded by PEWORK-357
- **Keep the HEAD sizing.** The grab radius must be in screen pixels converted through PEWORK-612's fit × zoom, not document pixels. The old code predates that sizing.
- **Overlap:** PEWORK-357 (Review), PEWORK-612 (Review, landed today 5023e84a0), PEWORK-761 and PEWORK-911 (Proposed salvage candidates "RulerToolArea.tsx removed in 9680a748"). Fold or close those two.

### S7. Headless E2E

- **Write set:** new `e2e/focus-tools-gesture.spec.ts`, `e2e/ruler.spec.ts` (move/resize cases), optionally `e2e/ruler-visual.spec.ts`, and helpers only where new. Selection cases go into the focus spec.
- **Port from `71707323e:e2e/focus-tools-gesture.spec.ts`** (552 lines):
  - "Blur/Sharpen changes pixels when painted over a line"
  - "leaves the pixels outside the brush footprint bit-identical": keep the non-vacuous `toneSpread` precondition and the positive-first polling order (351692ee8)
  - "a stroked focus tool is one undoable action": take the baseline before arming
  - `drawLine` waits on a committed history row
- **Drop** "Smudge widens a tight layer…", which smudge-uat already covers.
- **Add:** a selection-clipped stroke (blur, sharpen, smudge), Strength 0 is a no-op, and a hardness 0 vs 100 edge profile.
- **Ruler:** port the move/resize cases from `71707323e:e2e/ruler.spec.ts`.
- **Run headless** with `PLAYWRIGHT_CHANNEL=chrome` (memory). It must run without `VITE_EXPERIMENTAL_TOOLS`, so it lands after S5.

**Order:** S1, then S2, then S3, then S5. S4 can run parallel to S3 once S2 is in. S6 is independent and can go any time. S7 is last.

## Risks and open questions for the user

1. **Q1, product.** Should the Blur and Sharpen tools lose their whole-layer bar form entirely? I recommend yes: Photoshop's tools are brush-only, and Filter ▸ Gaussian Blur and Unsharp Mask exist (PEWORK-245/246 in Review). If yes, the S5 removal depends on those Filter cards landing. If no, the old dual-form defect returns.
2. **Q2, Blur commit-kind strategy (F6).** The choice is a per-args classifier helper (recommended) or a version bump. A bump also requires fixing `history-append` and `useHistory` to use the version-resolved processor, which is a wider and riskier change to a hot boundary. Either way, a regression suite that replays saved documents containing v1 whole-layer Blur must stay green.
3. **Q3, Sample All Layers for Blur and Sharpen.** Do it now (extend `requiresDocumentSample`, durable capture per ARCHITECTURE "One operation reads other layers"), or ship it as `missing`? I recommend `missing` in the first cut.
4. **Stroke-time cost.** A whole-frame gaussian or USM per pointer move on a large layer is the PEWORK-397 problem class, and Dodge already has it. Bound the filter to the stroke's bounding box plus the kernel radius inside the processor. That stays deterministic, because the edge clamp sees only frame edges and not bbox edges if you pad by the radius.
5. **Owner and overlap.** S4 sits on files that three in-Review smudge cards (328/447/448) are changing. S2 touches history-adapter, history-append, useLayer and useHistory, which are hot. Check `git log` and King before each claim (memory: lane overlap, re-check owner before landing).
6. **History size.** Args hold points per stroke, as Dodge does, which is fine. Do not store `rasterBounds` frames or a canvas.
7. **Strength semantics.** Photoshop has no single published formula for Blur and Sharpen Strength. The mapping (radius × lerp) must be pinned by test and documented as app-defined.

## Unverified

- I ran no tests. The claims are based on reading code.
- That `usePaintStroke` behaves correctly for pen and touch on these tools (no pressure is used). I saw only the hook's generic cancel and capture handling.
- 16-bit/float documents: I found no per-layer bit-depth field in `general-types` or `useLayer`, and the processors are 8-bit `ImageData`. I assume 8-bit only. `gaussian.ts` keeps 16-bit intermediates internally.
- Whether `blur.ts`'s `ctx.filter` output already differs between headless Chrome and other engines. I inferred non-determinism from the module's design, not from a measurement.
- Whether `useLayer.ts` (around the `operation.args.toolName === 'blur'` filter-stack check) needs changing for stroked Blur. It needs a read during S2.
- The King card bodies for PEWORK-697/704/705/718 ("removed in adfe5123" candidates). I read only their titles. They look like auto-generated salvage candidates that this plan subsumes.
