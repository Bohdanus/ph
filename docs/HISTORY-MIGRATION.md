# History Migration

This document owns the durable-history migration requirements, sequencing, and
decision record. It is the implementation contract for the migration; current
code facts remain in [`ARCHITECTURE.md`](ARCHITECTURE.md), and open defects
remain in [`../HANDOFF.md`](../HANDOFF.md).

## Authority

The legacy `HistoryItem[]` timeline remains the logical authority. Navigation and
eligible committed append/reorder transitions stage a complete durable render
projection beside the legacy logical layers; `renderSelector` holds the
pending/durable/legacy canvas authority, while export consumes its own guarded
durable projection. Logical undo/redo remains legacy-authoritative. Append and
reorder keep the already-visible legacy selector active while composition runs,
so transient previews do not wait behind durable publication. `durableDocument`
is a mounted presentation projection as well as the durable state model. The
migration is not complete until one replay/materialization authority feeds undo,
redo, navigation, render, export and history-panel state without a second logical
state writer.

The durable model is not disposable scaffolding. Its action log, typed layer
sources, asset registry, immutable operation cloning, and append boundary are
the target architecture. The safe path is to complete and prove it before
changing production authority, not to keep two renderers indefinitely.

## Requirements

### RQ-1: actions, not bitmap snapshots

History entries must carry replayable tool arguments and references to external
raster assets, not a new bitmap for every edit. This is already true for normal
tool commits through `createHistoryItem()` and `ToolArgs`. It is not yet true for
all document-source carriers: the legacy `documentSource`, image layer sources,
and merge arguments can retain raster payloads. Imported and intentionally
rasterized pixels must be owned by the document-scoped asset registry and
addressed by identity; they must not be duplicated into the timeline.
Tool-created layer sources also retain the backing scale used for their initial
rasterization, so legacy replay preserves that scale across device-pixel-ratio
changes; older entries without it use the current ratio. This is rasterization
context, not a bitmap snapshot or a durable-source field.

### RQ-2: lossless correction

Editing an existing text or shape layer must edit its source arguments rather
than create a replacement layer and leave the old one behind.
`DurableLayerPropertyPatch` still deliberately omits `source`, so the
capability needs its own operation: `create-layer` and `merge-document` carry
complete layer snapshots, while the property, position, order, filter, affine,
raster-processor, frame, document-transform and selection operations change
something other than a layer's arguments.

**The authorized operation has landed and is named.** `replace-layer-source`
carries a `layerId`, an `EditableDurableLayerSource` and the layer's `pos`, and
`source` and `pos` travel together deliberately: a source edit re-measures the
layer box, so a legacy entry that moved both must produce ONE operation or the
legacy-to-durable cursor map grows by two for one edit. `DurableOperation` holds
fourteen kinds. The operation is derived by `deriveReplaceLayerSourceEntry()`
(`history-adapter.ts`), reached from `legacyHistoryToDurable`, planned at the
append boundary (`history-append.ts`), replayed by the `'replace-layer-source'`
case in `durable-replay.ts`, and deep-frozen by `cloneOperation`
(`history-model.ts`). Its retained operations deliberately survive a source
rewrite, so a live filter or transform is not dropped when the text is retyped.

**What the requirement still owes.** `CurrentToolProvider` now rehydrates matching
text and vector source arguments from the durable navigation document while
protecting pending text and active gestures; saved settings remain the fallback
for unsupported sources. The affine-resampling divergence found by the pixel differential
is fixed; the remaining differential obligations are listed under Sequencing.
Nested `args.enabled` remains action payload rather than a history gate; this
legacy-compatible behavior is pinned by `history-adapter.branches.test.ts`.

### RQ-3: bounded replay with explicit permission

Replay cost must be measured. When replay exceeds a user-facing budget, the app
may offer a choice, but it must never rasterize automatically. Acceptance must
be explicit and transactional: publish a safe raster baseline first, preserve
the visible document on failure, release old assets only after publication, and
make the resulting history state undo-safe. The empty-history case must not
leave a History-panel row whose disabled action blanks the document.

The budget is a user setting, not an architecture constant. The repository has
no recorded override for this requirement; agents must not invent one or write
`OVERRIDES.md`.

The earlier proposal for an automatic `rasterize-layer` escape hatch — one more
durable operation, whichever number it would have taken — is superseded.
`DurableOperation` now holds fourteen kinds: eleven from the finalisation audit,
the authorized `replace-layer-source`, `transform-document` for atomic rotated
crop replay, and `set-document-resolution` for a change of the pixels per inch alone. The source-edit operation preserves editable text and shape sources;
the document transform stays behind the frame-presentation gate until its browser
pixel parity is proven. Count the union in `history-model.ts`, not from this
sentence.
The count is also derived by `history-model.reachability.test.ts`'s
`it('declares exactly the kinds the DurableOperation union declares')`, rather
than by a hand-written list that could miss a newly added kind.

### RQ-4: one replay authority

The final state has one logical replay authority. Runtime rendering, export,
undo, redo, navigation, and history-panel state must agree. During migration,
legacy-versus-durable differential checks are allowed; shipping two authorities
is not.

The retired coordination gate forbids production imports of `replay-budget.ts`,
`replay-coordinator.ts` and `replay-checkpoints.ts` by name.
`replay-coordinator.ts` and `replay-checkpoints.ts` were deleted as dead code —
nothing imported them outside `__tests__` — and the gate keeps both names rather
than dropping them with the files, so reintroducing either is reported rather
than silently absorbed. Production materialization has one runtime consumer,
`durable-compositor.ts`; `durable-render-projection.ts` imports only the
`MaterializedLayer` type. `StoreContext.boundary-gates.test.ts` pins both
source-level import sites. The compositor is mounted for navigation presentation
and its `tmpCanvas` is already consumed by render and export. The remaining
cutover surfaces stay legacy-authoritative until their differential and ownership
gates pass.

### RQ-5: Photoshop fidelity follows the precedence ladder

Adobe documentation decides Photoshop behaviour. Repository docs decide this
code's current and required behaviour. A deviation requires an operator-written
entry in `docs/OVERRIDES.md`; difficulty, uncertainty, and an agent's proposed
fallback are not overrides.

## Tool reachability consequence

Burn, Sponge, Dodge, Smudge, Clone Stamp, Gradient and Paint Bucket still
refuse a bedrock layer through their tool-area enabled predicates and
`usePaintStroke()`'s disabled path. The Eraser and Magic Eraser are an exception
since 2026-12-26, recorded below. New and opened documents start with one
bedrock layer, and the desktop Layers panel now exposes an explicit conversion
action for a visible bedrock layer, with or without layers above it. Their pixel
kernels and generic durable `apply-raster-processor` representation are not the
blocker.

Filter Gallery, Invert and Curves are the exception, by the operator decision of
2026-12-11 below. As in Photoshop, they edit the bedrock layer in place: one
`TOOL_ACTION` through `updateLayerByTool`, replayed on top of the layer's
original source, so the layer keeps its id, its place at the bottom, its frame
and its `isBedrock` flag, and the durable shadow records an
`apply-raster-processor` operation on it. No history or replay code changed for
this; `rasterCommandRefusal()` simply no longer refuses the bedrock layer. The
bedrock layer's other protections are unchanged: it still cannot be moved,
reordered, locked or given another opacity, fill opacity or blend mode.

The implemented product path is Photoshop's editable-layer conversion model:
`convertBedrockLayer()` records a deliberate conversion through the existing
history boundary, and the existing non-bedrock gate continues to protect the
backing image. Do not auto-merge from a refused pointer gesture.
`mergeAllLayers()` remains a separate explicit Flatten-like command. Relaxing
the bedrock gate for any other tool, or requiring flatten before every tonal
edit, would be a product deviation and cannot be implemented without an operator
decision; the 2026-12-11 decision covers Filter Gallery, Invert and Curves only.

The conversion
reuses the existing `NEW_LAYER_ACTION` boundary rather than Flatten: naming the
bedrock layer's own id makes `replayHistory`'s create arm replace the record
instead of adding a second one, so the panel keeps its row, `activeLayerId`
stays valid, and an undo rebuilds the backing layer from the document's first
entry. The durable shadow derives the same `create-layer` operation from the same
entry. `pos` is copied verbatim and the document frame is never touched, which is
what preserves the pixels.

Layers above the Background are left alone (PEWORK-1345): a create that names a
layer already in the document takes that layer's order instead of `maxOrder + 1`
(`deriveLayerNameAndOrder()`, shared by legacy replay and the durable shadow), so
the converted layer stays where the Background was with no second reorder entry.
If the opening image row is switched off, the named layer is absent at replay; the conversion's image
source carries `fromBackground`, which puts it underneath the other layers.

## Sequencing

1. Record the operator rulings below and make the requirements document part of
   the tracked architecture map.
2. Keep every currently appendable durable operation replayable without changing
   production authority. The runtime retained-operation boundary, the supported
   raster append path and the navigation presentation mount are closed, and the
   §87-§89 append-boundary defects are fixed. The reproduced source-backed create
   after moving the same layer to the bottom twice is covered by
   `StoreContext.durable-append.test.tsx`. The regression checks the sparse
   orders, created name and order, and durable-document equality against full
   legacy conversion. This closes that reproduction only; it is not proof of
   durable authority for unrelated operation shapes.
3. The source-edit durable slice is in: `replace-layer-source` is derived,
   planned, replayed and cloned. Logical replay parity, history-panel parity, the
   browser authority seam, options-bar rehydration, and the pixel/export
   differential now exist alongside it. The production `durableExportRecords()`
   adapter is exercised by the cursor matrix, and FileProvider coverage proves
   raster/PSD routing, refusal fallback, stale fallback, and exactly-once release.
   Unsupported-source fallback is now pinned at the StoreContext publication seam.
   The browser seam's raster/blank forced durable-publication case is pinned by
   `e2e/undo-redo.spec.ts`, and nested `args.enabled` parity is pinned by
   `history-adapter.branches.test.ts`; vector and broader text pixel gaps remain proof gaps,
   not permission to weaken the authority gate.
   This operation-level source-edit support does not prove the product-reachable
   `commitDirtyTool` producer's typed text edit at the StoreContext append/navigation boundary or
   its source lifetime. That producer integration and lifecycle proof remains open; the
   `REPLACE_LAYER_SOURCE_ACTION` path stays gated as `ownership-unproven` until a separate reviewed
   slice proves those behaviors.
4. Preserve the explicit bedrock conversion UX and its history operation while
   keeping merge/flatten explicit and separate from a tool gesture.
5. Measure replay and build the cooperative, manually accepted slow-replay path
   only after the empty-history and transactional-baseline invariants are safe.
6. Keep the staged durable projection as the authority for runtime presentation
   and both raster/PSD export paths only after each surface has an explicit parity
   proof. Identity, coverage, freshness and failure fallback are guarded; adapter
   parity is established only for the currently admitted no-operation layer cases.
   Supported committed eligible append/reorder presentation now composes in the background with
   legacy as the immediate selector. Image/blank layer creates also request background presentation
   after asset finalization. A Shape Tool create converts to a typed vector entry, but its
   presentation remains behind the `NEW_LAYER_ACTION` ownership gate. Other tool-source creates,
   source replacements, merge and frame-changing commits retain their independent ownership or
   frame-parity gates. A
   rotated crop is one `SET_DOCUMENT_FRAME_ACTION` with a `transform-document` durable
   operation, and legacy plus durable logical replay both transform every extant layer.
   `e2e/crop-history.spec.ts` proves the real raster result and one-step undo/redo, but
   publication intentionally remains legacy. Direct browser differentials now prove byte-identical
   legacy/durable composition for a 90-degree single-raster crop (exact `0,0,64,64` materialized
   bounds), a non-quarter 37-degree crop with two differently positioned raster layers, Arial point
   text, serif paragraph text, non-centered right-aligned monospace point text, blank, vector-shape,
   and Draw paint sources. A three-transition mixed-source case checks the durable cursor after each
   transition against the matching legacy frame: 37-degree transform, frame-only transition, then
   -17-degree transform.
   The text cases exercise left, center and right alignment; the rotated fixtures use non-zero frame
   origins. Exact quarter-turn matrices prevent floating trigonometric residue from expanding the
   pixel grid. The retained two-layer affine/frame sequence pins exact materialized bounds and
   requires exact frame and tight-bitmap equality, including alpha-boundary pixels. A
   transparent/one-alpha pair also needs adjacent samples of that same color in both neighborhoods;
   composites remain byte-identical.
   The three-transition
   mixed-source fixture pins exact bounds and checks per-layer frame and tight bitmaps exactly in
   premultiplied space. The styled-text fixture also compares tight bitmaps exactly after
   premultiplying readback color channels; alpha, frame pixels, and composites remain byte-identical.
   Premultiplication preserves the exact color values used in compositing while avoiding false
   differences from unpremultiplied canvas readback rounding.
   The mixed-source fixture also checks bitmap dimensions and
   pixels for its blank, vector, paint, and point-text layers at each affine cursor and after each
   transition. It applies two sequential retained affines to an opaque blank, one affine to a 45%-
   opacity blank, and one each to the other layers, checking per-layer bounds and dimensions at all
   nine changed cursors. The other source-only cases assert byte-identical composites and
   materialized-layer presence. The
   mixed-source integer fixture uses integer frame origins and extents. A recovered fractional
   variant now checks the exact three-transition sequence at angles 37, 0 and -17 with fractional
   origins and extents; its per-layer bounds/pixels and composites pass byte-for-byte in the tested
   browser environment. The earlier first-transition observation at `(5, 26)` (legacy red/alpha
   `188/122`, durable `190/121`) is not reproduced for this fixture. Treat only that observation as
   resolved for these exact inputs; no root cause or broader/cross-platform frame proof has been
   established. The
   retained-affine fixtures below separately pin exact per-layer bounds for their listed raster and
   styled-text combinations.
   A separate 23-degree crop fixture uses a fractional frame and two positioned raster layers. It
   passed exact legacy/durable composite, materialized-bounds, and HTMLCanvas/OffscreenCanvas layer
   pixel checks for that input. It adds one frame-matrix datapoint only; it does not exercise runtime,
   PNG, PSD, or export parity and does not close the wider frame gate. The run and exact fixture are
   recorded in [`HISTORY-MIGRATION-NEXT.md`](HISTORY-MIGRATION-NEXT.md).
   A separate transformed-raster fixture uses opacity `0.58` and `multiply`. Its premultiplied tight
   pixels, bounds, dimensions, opacity and blend metadata match in HTML and OffscreenCanvas
   materialization at the affine and fractional-frame cursors, and the direct durable composite
   matches legacy exactly. macOS returns 12 one-channel differences in straight-alpha readback at
   both cursors, while premultiplied pixels remain byte-identical. Drawing the production Invert
   processor's returned OffscreenCanvas into a fresh HTMLCanvas readback yields identical bytes for
   legacy and durable inputs through both source canvas paths. This pins the downstream draw/read
   boundary, not raw processor backing-store identity. The test keeps raw source samples as
   diagnostics and gates exact premultiplied pixels and readback output.
   The diagnostic fixture also inspects runtime projection,
   `durableExportRecords()`/`renderExportCanvas()`, decoded PNG, and PSD layer plus composite pixels.
   The normal admission predicate refuses the retained affine and fractional-frame cases, so these
   adapter outputs are recorded only as diagnostics and do not represent the product's selected
   render/export path. An earlier local Chrome run of the refused adapters reported runtime,
   export-canvas, and decoded-PNG differences of 42 channel bytes at the affine cursor and 46 after
   the fractional frame. The latest run-specific measurements and direct `drawImage` reproduction
   are in [`HISTORY-MIGRATION-NEXT.md`](HISTORY-MIGRATION-NEXT.md#direct-drawimage-reproduction--2026-11-14):
   runtime/export/PNG are 42 bytes at both cursors; fractional-frame PSD composite is 13 bytes and
   the background layer is 11 bytes across 4 pixels. PSD has zero composite/layer differences in the
   earlier run at the affine cursor; after that run's fractional frame, its composite differs by 8
   bytes, the background layer by 7, and the foreground layer by zero. The test requires the refusal
   reason and would require exact zero on every surface
   if admission were allowed. These results do not establish a product-output defect; the root cause
   remains unproven. A captured single `drawImage` call exactly reproduces the legacy source's
   8-byte/3-pixel difference when backing height changes from 46 to 47, with zero direct-replay error
   against `drawLayerSource()`. The browser's underlying backing-height effect remains unexplained;
   the restart guide records the transparent/source-bound, source-overload, all-edge, and right-edge-
   only controls. In the 64×64 diagnostic, right-only extension matches all-edge and original-source
   replay while differing from transparent padding; the 89×89 control remains exact. These results
   do not identify a browser mechanism or explain the fractional-frame PSD difference. The earlier
   146-byte isolated-layer comparison over transparency is not a valid blend-mode oracle. Retained operations stay outside runtime and export admission. The export
   preflight shares the runtime's exact layer-set and conservative source/operation/metadata/bounds
   checks, blocks durable PSD export when any hidden layer lacks materialized pixels, and checks
   actual materialized bounds before selecting durable records. Unsupported, transformed, or
   otherwise unproven cases keep legacy records. This changes neither logical history authority nor
   the closed frame-publication gate.
   Current platform-specific frame-surface measurements, the diagnostic-only alpha-neighborhood
   classifier, the opaque-backdrop control, the PSD pre-encode comparison, and the same-backing clip
   experiment are recorded in [`HISTORY-MIGRATION-NEXT.md`](HISTORY-MIGRATION-NEXT.md). They remain
   refused-adapter diagnostics; do not combine Mac and Linux counts or use the classifier to relax
   exact gates.
   These fixtures close only their listed cases, not the frame gate: other angles and source/tool
   variants, additional text styling/rotation combinations, other frame sequences and other
   retained-affine operation combinations still need parity proof. The blank pair and 45%-opacity case
   close only those tested settings. Previews and unsupported documents
   still use the complete legacy compatibility path.
   Unsupported-source fallback is pinned by the StoreContext publication seam. Preview safety is
   also pinned at the renderer boundary: while a preview is live, `drawAllLayers` receives the
   complete legacy layer base; accepted append publication reveals the durable base only after the
   preview clears, and a stale/refused append keeps the complete legacy base. The refused-final-draw
   rollback is covered through the real StoreProvider by `resetHistoryTo.durable.test.tsx`, while
   `e2e/undo-redo.spec.ts` checks live Brush preview pixels on a current durable document and pixel
   preservation at commit. These close the preview-interleaving and timeline-compensation proofs;
   previews remain a legacy presentation surface and these tests do not authorize a logical
   authority cutover.

   The retained-affine/frame proof now covers two transformed raster layers across two successive
   non-quarter frame transforms with fractional origins and extents, checking exact per-layer bounds
   and exact tight per-layer pixels, including alpha-boundary pixels, at both affine cursors, both
   frame cursors, and a frame-only control. A separate styled
   paragraph-text fixture checks its affine cursor and two frame cursors against exact per-layer
   bounds and pixels. Both fixtures also require byte-identical composites, and their frame-only
   controls pass with zero differing bytes. These listed cases do not close the frame gate. Do not
   add frame-changing commits to durable publication from these cases alone. Continue across the
   remaining angles, retained-affine combinations, source/tool variants, text styling/rotation,
   frame sequences and exact fractional materialized bounds across the wider source matrix. Establish
   ownership and parity for source-backed imports/replacements as a separate, unordered gate; it may
   proceed before, after, or in parallel with the broader frame matrix. Keep the unsupported-source
   fallback explicit.

   The image/blank create slice is separately scoped to background publication for the current
   `NEW_LAYER_ACTION`: it is permitted only after asset reconciliation and only when the preceding
   active cursor prefix passes the ownership and frame gates. The create cursor itself still uses the
   full legacy navigation fallback. `StoreContext.source-backed-presentation.test.tsx` pins stale,
   incomplete, and failed finalization behavior; `e2e/source-backed-history.spec.ts` proves a
   product-reachable disabled-root path for raster paste and transparent blank creation with exact
   canvas/PNG/PSD pixels and legacy undo/redo fallback. The default active root remains gated.
   A Shape Tool `NEW_LAYER_ACTION` converts to a typed vector entry, but its presentation remains
   unpublished: planner and StoreContext tests prove conversion is current without invoking the
   compositor. The desktop E2E uses the real Shape Tool from the disabled opening row, observes a
   new `shape` history row and legacy-only presentation, and compares the full canvas, PNG, PSD
   composite, and PSD layer crop to an independent rectangle pixel oracle through undo/redo. That
   browser test does not inspect its `HistoryItem` payload; source emission and typed conversion are
   separate evidence. This is a characterization boundary only; it does not authorize vector-source
   publication or change logical history authority.

   Adobe distinguishes a layer transform, which leaves other layers in place, from image rotation,
   which reorients every layer at once ([rotate a layer](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/transform-manipulate-layers/rotate-a-layer.html),
   [rotate or flip entire images](https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/crop-straighten/rotate-or-flip-entire-images.html)).
   The browser differential checks this app's two history operations against each other; it is not
   an independent pixel oracle for Photoshop.

## Operator rulings

Recorded 2026-10-03 from the operator's direct answers. These are architecture
decisions, not Photoshop overrides, and are intentionally not encoded in
`OVERRIDES.md`:

- **Source edit:** authorized one typed durable source-edit operation for
  lossless text and shape post-editing. Its legacy consumer, durable replay,
  and options-bar rehydration must land as one behavior slice.
- **Authority gate:** durable materialization is the eventual single production
  authority. The transfer is staged surface by surface: each surface must pass
  its differential, ownership, and failure gates before its legacy reads are
  removed. During parity, legacy replay is an explicit compatibility fallback,
  not a second normal authority, and a publication must never mix durable and
  legacy presentation for one document.
- **Bedrock UX:** use an explicit Photoshop-faithful Layer-from-Background or
  equivalent conversion action. Keep the bedrock refusal, do not auto-flatten,
  and do not silently relax the gate, except Filter Gallery, Invert and Curves
  (2026-12-11), and the Eraser and Magic Eraser (2026-12-26).
- **Replay budget:** make the budget configurable, measure replay cooperatively,
  and require explicit user acceptance before any raster baseline is created.
  No automatic rasterization is permitted.

Recorded 2026-10-08 from the operator's direct answers. These decisions extend
the authority gate above and are architecture decisions, not Photoshop
overrides; they are intentionally not encoded in `OVERRIDES.md`:

- **History-panel identity:** durable history must preserve the exact labels the
  panel uses today. Durable entries therefore need stable action provenance or
  display metadata; deriving labels from `DurableOperation.kind` alone is not
  accepted because it collapses rename, show, hide, opacity and other distinct
  actions into one property operation.
- **Materialization failure:** if one layer cannot be durably materialized, the
  whole durable publication is declined. The document keeps its last valid
  presentation, and no mixed durable/legacy composition is exposed.
- **Unsupported sources:** a document containing a `legacy-tool` source remains
  on the legacy compatibility path until that source has an explicit durable
  adapter. It must not be rasterized merely to bypass the authority boundary.
- **Options-bar hydration:** after durable navigation, the active layer's
  durable source arguments win when they match the active tool. Saved settings
  are fallback for a new or unsupported source, and an active preview gesture
  must never be overwritten by rehydration.
- **Export authority:** raster and PSD export transfer together through the
  durable materialized-layer projection. PSD remains the current flattened
  layer export, not a new editable-operation serializer.

Recorded 2026-12-11 from the operator's direct answer, verbatim: "Adobe
Photoshop edits the Background layer in place when you apply Filters, Invert, or
Curves directly—it does not refuse or block those pixel edits".

- **Background edits in place:** Filter Gallery, Invert and Curves edit the
  Background (bedrock) layer in place. It stays the Background, and each apply
  is one History state. This supersedes the 2026-10-03 Bedrock UX ruling for
  these three commands only. The paint tools (Burn, Dodge, Eraser, Fill and the
  rest) keep their refusal, and the Background keeps its other protections: it
  stays at the bottom, cannot be moved or reordered, and its opacity, fill
  opacity, blend mode and lock cannot be changed. A layer locked with the
  Layers panel's lock is still refused by all three commands.

Recorded 2026-12-26 from the operator's approval of PEWORK-1298, which makes an explicit exception
to the refusal above for the Eraser and the Magic Eraser only:

- **Eraser on the Background:** the stroke paints the background colour. The layer stays opaque and
  stays the Background. The colour is captured when the stroke starts and recorded in the action
  (`EraserToolArgs.backgroundPaint`), so replay never reads the current swatch.
- **Which layer is the Background:** the bedrock layer, when what it was created from is fully
  opaque (`readBacking()`). Photoshop gives a new document with Transparent contents, and an
  opened image with transparency, an ordinary layer instead.
- **Magic Eraser on the Background:** one click makes it an ordinary layer and erases the matched
  region in a single History state: a `new layer` entry naming the Background's own id, holding the
  erased raster, with the tool's args, which also title it. Replay creates from the stored raster and
  runs no processor. A click that would erase nothing converts nothing.
- The other paint tools keep their refusal.

## Provenance

The five-requirement decomposition comes from the latest architect synthesis
(`ses_f01bd6881ffeOsE9q6awvQNKZP`, 2026-10-03) and its cited operator history
requirements. The bedrock/tool finding comes from the burn and Sponge analysis
(`ses_efe746247ffenRtikzH1fKtUF0`, 2026-10-03), which verified the same
reachability gate across the tonal and raster family. Earlier Sponge planning
(`ses_f042cf2f8ffekDCIE3I4bf4tOk`, 2026-10-02) established that the kernels and
existing generic replay shape work on editable layers; later review corrected
its proposed panel scope and rejected an agent-authored override.

The chronological audit also records the original action-log intent
(`ses_f36a81896ffe3iD9IjJoVnPlS4`, 2026-09-22), the migration gate map and its
later corrections (`ses_f0e4972affferCVQgMzXvsM3bq`, 2026-09-30, and
`ses_f08dac9d0ffecDCBGi4vT4mOre`, 2026-10-01), and the explicit replay-budget
correction (`ses_f0242cc9bffeG7iokG7agnCnMY`, 2026-10-02). Those earlier records
are historical provenance; the operator rulings above are the active contract.

## Continuation checkpoint — 2026-11-22 00:55 UTC

This is the current continuation record. A prior inspection during this
continuation found uncommitted changes in the PH-93 worktree to
`docs/HISTORY-MIGRATION-NEXT.md`, `HANDOFF.md`, and the continuation plan; this
task branch does not include those edits. Recheck that worktree after a safe
owner handoff before refreshing its restart guidance; preserve this checkpoint
in the meantime.

### Verified source state

- The designated local `main` was clean at `3b168574e6f7e33a62347fe80e0271cde00c3807`.
  The current task branch was created from that tree. The one startup remote
  reconciliation recorded `origin/main` at
  `e6b6183e4c507ed6dd18dbf2b5d267926b348ab6`; `main...origin/main` was `24 2`
  (24 commits only on local `main`, two only on `origin/main`). Do not interpret
  the tracked remote ref as proof that those two remote-only commits are in
  this checkout. No second fetch was performed during this continuation.
  A read-only local-ref check at 00:55 UTC found the same clean main SHA, the
  same `origin/main` tracking SHA, and the same 24/2 divergence; the task
  branch's merge base remains that local main SHA. This check did not fetch or
  query the live remote.
- Since history insertion-anchor landing `7892d4f82cda40d37ae3421ae30483d725a03c51`,
  local `main` advanced through the paint-docs landing to the tree above. Its
  13-file delta was paint documentation, selection/tooling, and landing-test
  work; it contains no durable-history implementation change. History
  insertion-anchor evidence remains in the ancestry.
- The earlier cross-chat reconciliation of Kilo, Codex, and Copilot is recorded
  in the 2026-11-21 23:31 UTC checkpoint in `docs/HISTORY-MIGRATION-NEXT.md`.
  That was a local-history search with documented store and timestamp limits;
  no new broad transcript scan was made for this continuation. The GIMP, Krita,
  and Aseprite research and its scope limits remain in the prior migration
  record. Treat those searches as evidence with stated limits, not as proof
  that no other session or implementation exists.
- The authority contract remains unchanged: legacy `HistoryItem[]` and
  `replayHistory()` own logical navigation. Durable replay/materialization is
  still staged presentation behind its existing source, ownership, frame,
  failure, and export gates. No admission, authority, publication, or export
  gate was opened by this checkpoint.
- PH-71 is closed. PH-93 remains open. At the 00:55 UTC board check, its claim
  and file locks were absent; the inventory generated at 2026-11-21 23:51 UTC
  marked its worktree `in-use` based on a then-recent board heartbeat. The
  inventory snapshot is now stale, and neither it nor the absent claim/locks
  proves the owner chat and full process tree are dead. Do not inspect or alter its dirty files,
  duplicate its scope, or reclaim the worktree without an explicit owner
  handoff or the documented owner-and-process-death recovery proof. The
  default `repo:state` also reports unrelated worktree-operation markers;
  preserve them and use the source-scoped landing check for this task.

### Proof added in this continuation

Issue `ph-108` adds one browser differential in `e2e/crop-history.spec.ts`: an
asymmetric vector triangle with a retained vertical-mirror-only affine, followed
by a +90-degree document-frame transition to a non-zero fractional frame. An
untransformed control uses the same source and frame. A second control keeps the
vertical mirror and fractional frame but uses a 0-degree frame transition. The
test requires both legacy and durable pixels to differ from the untransformed
control and from the same-mirror no-rotation control, so both the mirror and
quarter-turn effects must be observable. It also asserts exact legacy/durable
composite parity for the transformed case and both controls, frame equality,
materialized bounds and bitmap dimensions, and exact per-layer frame bytes
plus tight premultiplied pixels at the affine and frame cursors. The focused test passed as
`a vector triangle keeps exact parity through a vertical mirror and fractional
quarter-turn frame` (`1 passed`, 9.7 seconds, run
`2026-11-22T00-51-10-210Z-39556`, 2026-11-22 00:51 UTC).

This is app-internal legacy-versus-durable parity, not an independent Photoshop
pixel oracle and not export, source ownership, publication, or authority-cutover
evidence. Existing component tests for quarter-turn frame changes and vertical
mirrors did not cover their combination with a vector source and fractional
frame bounds; the new case closes only that matrix cell for internal parity and
observable transform effects. `npm run tsc`, `npm run lint:check`, and
`npm run build` passed on the task branch at 00:51 UTC. Lint reported zero
errors and 127 warnings. No `src/` production code changed; this slice changes
one E2E spec and this migration document.

Three cost-free Nemotron responses were checked against the source and current
tests. One made the blanket claim that neither quarter-turn nor vertical-mirror
coverage existed; that was false because component cases already existed. The
specific combined vector, vertical-mirror-only, and fractional quarter-turn
cell was absent. A second response identified that combined cell as useful and
correctly warned that legacy-versus-durable parity is not a Photoshop oracle.
A third response contained only a pseudo tool-call and was rejected as
incomplete. The model outputs are review leads only; source inspection and the
passing browser test are the evidence. The scheduled Terra review occurred at
00:45 UTC; its finding and correction are recorded below.

Luna and Nemotron's earlier read-only source reviews reviewed assertions, not
browser execution. Source inspection verified that
`CropParityLayerFixture` dispatches `kind: 'vector'` to a typed tool source with
no bitmap, and `compareCropRenderers` returns the final transition's legacy and
durable pixels; the test compares those arrays directly. Nemotron's concerns
about lacking a correctness oracle are valid limitations and are stated above.
Its other review points either describe assertions already present or do not
apply because the target frame is an explicit input to this differential, not
an output predicted by an independent geometry oracle. Luna suggested calling
the no-transform control “untransformed”; the fixture and checkpoint now use
that wording. Nemotron's later documentation reviews flagged ambiguous
coverage, ownership-snapshot, source-change, and remote-refresh wording. Those
claims are now narrowed to the specific matrix cell, dated inventory and board
snapshots, the absence of `src/` changes, and a distinct future continuation.
The scheduled Terra review at 00:45 UTC found a real test gap: the original
control changed the mirror but kept the same +90-degree frame transition, so
the test did not require the quarter-turn itself to affect pixels. The fixture
now adds a same-mirror, same-frame 0-degree control and asserts that both
history paths differ from it; the browser run at 00:51 UTC above passed after
that fix. Terra also caught stale restart guidance, updated below. The bounded
differential still has no independent Photoshop pixel oracle.

Post-fix Luna and Nemotron reviews confirmed that the new control isolates the
frame rotation. Luna caught the stale Terra due-time note, which is removed
from the ordered steps below. Nemotron also questioned whether the identity
control's parity was explicit; its transition already asserts zero differing
bytes, and the test now additionally compares its legacy and durable arrays
directly. A final full-diff Nemotron review at 00:53 UTC returned non-empty text
with `finish_reason=stop`, `cost=0`, and no remaining concrete defect. The other
review concerns did not identify a reproducible defect; the three same-page
renders use deterministic fixtures, and no independent Photoshop correctness
claim is made.

### Ordered next steps

1. Keep PH-93 untouched until its owner explicitly hands off the dirty work or
   the documented recovery procedure proves the owner chat and full process
   tree are dead. Then independently review its source, tests, exact runtime
   identity/lifetime claims, and resulting authority gates before reconciling
   its docs.
2. The 00:45 UTC Terra review found the missing quarter-turn control and stale
   restart step; both are now corrected. Luna and Nemotron completed read-only
   re-reviews, and focused E2E, typecheck, lint, and build pass on the current
   candidate. Keep it unchanged unless a new concrete issue is reproduced.
   Schedule the next Terra review no earlier than 03:45 UTC.
3. After this candidate lands, continue with a distinct uncovered history
   proof cell from the broader
   source × affine × frame matrix. Keep exact per-layer bounds and pixels, and
   identify an independent Photoshop or other primary-source oracle wherever
   making a product-parity claim. Do not convert browser differential parity
   into a Photoshop-correctness claim.
4. Do not fetch again during this continuation or push. At the beginning of a
   distinct future continuation, refresh and reconcile remote drift once
   before writing more code. For this candidate, retain the recorded
   two-commit `origin/main` drift. Before local landing, sync the task branch
   with the current local `main`, inspect the exact candidate, pass the scoped
   `repo:state -- --for-landing task/history-migration-continuation-20261121`
   and path-ownership gates, and land only through the pinned owner-tracked
   wrapper. Recheck local `main`, `origin/main`, parent/tree pins, and status
   afterward.
5. Once PH-93 releases them, reconcile this checkpoint into
   `docs/HISTORY-MIGRATION-NEXT.md`, `HANDOFF.md`, and the continuation plan;
   remove only stale problem entries whose fixes are verified. Keep the
   ordered remaining gates and explicit unresolved risks in those docs, not
   only in chat.
