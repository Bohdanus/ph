# Handoff

Open defects in this code. [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md) is the rule: **fixed and
verified DELETES the entry**, a tombstone is not a record, and this file is scoped to `history` by
`SCOPE_BY_FILE`. Where a finding belongs in another document, that document is named in the entry.

The text before the PEWORK-2247 compaction, with full evidence, tables and commands, is the archive:
`git show 05f52efeb:HANDOFF.md`.

Numbering is stable and gaps are expected — a deleted entry's number is not reused.

For imports, retire numbered entries with an explicit list heading such as `### Items 3, 8 — deleted`.
A descriptive numbered heading ending in a status word is ambiguous and makes `swarm import`
refuse the batch; remove the status word for a live entry.

### Items 0, 2-4, 5-10, 11-30, 33-44, 46-54, 56-62, 64-66, 67-73, 75-77, 81-82, 84-85, 87-93, 95, 96-97, 100-102, 104-106, 108, 111-112, 114, 115, 117-118, 122, 124-138, 140-145, 147-150, 154-159, 161, 165-166, 168, 170, 172, 175-178, 180, 185-188, 190-192, 194-200, 202-203, 204-208, 210-214, 219-220, 222, 224-227, 230-232, 234-235 — deleted

Numbers only: `deadNumbers` in `scripts/lib/agent-board/handoff-import.mjs` reads this heading so a
retired number is never re-filed. Add no per-entry prose; the verification is `git log`.

## 1. P0 — durable replay remains staged presentation authority, with append/reorder publication

**State.** Legacy `HistoryItem[]` → `replayHistory` (`resetHistoryTo`, `useHistory.ts`) is still the
logical authority; this is not a cutover. `StoreContext.tsx` publishes a separate
`durableRenderProjection` chosen by the pending/durable/legacy `renderSelector`.

**What is durable today.**

- Navigation and eligible committed append/reorder (composed in the background while legacy stays
  visible); export has its own guarded projection (`useFile.tsx`).
- An image/blank `NEW_LAYER_ACTION` append, only when the active prefix before the create passes the
  ownership and frame gates. The create's own undo/redo cursor and later edits stay legacy.
  `e2e/source-backed-history.spec.ts` "disabling the default blank history row allows one durable
  create at its append cursor" proves only that user-disabled-opening-row route (the default blank
  row and imported raster baselines are gated).
- `buildDurableDocument` derives the durable fields. Production readers: `useCurrentTool.tsx` (tool
  args when `durableStatus === 'current'`), `useHistory.ts` (panel projection), `useFile.tsx`
  (export). `DevStatusStrip.tsx` (DEV) and `ErrorBoundary.tsx` are diagnostics.
- `StoreContext.durable-boundary.test.tsx` "no longer exposes replayCoordinator,
  presentationMaterialization or getReplayRevisionToken" pins that the removed coordination layer
  stays absent.

**Gates that stay closed** (`durablePresentationGateReason`, `StoreContext.tsx`): frame changes
(`frame-parity-unproven`); layer creates, merges, source replacement and image-backed open
(`ownership-unproven`). Unsupported renderers fall back with `renderer-incompatible`. Previews stay
on the complete legacy path. Source-backed cursors and commits, frame changes, previews and the
remaining surfaces each need their own parity gate before they are mounted.

**Rotated crop / frame transforms.** One History entry carries frame plus global affine; both
`replayHistory` and `replayDurableDocument` apply it. The presentation gate stays closed: do not add
`SET_DOCUMENT_FRAME_ACTION` to background presentation until the full frame gate is explicit.

- Proven in `e2e/crop-history.spec.ts`: 90° single raster; 37° two rasters; point, paragraph, blank,
  vector and Draw paint sources; a three-transition mixed sequence with exact per-layer bounds and
  pixels; two rasters through two non-quarter transforms with fractional origins; bold-italic serif
  paragraph through two frames.
- Unproven: other angles and affine combinations, other blank opacities, other text styling or
  rotation, exact fractional bounds across the wider source matrix. Composite parity does not imply
  per-layer or export parity.
- A raster at opacity 0.58 with `multiply` has exact materialization and direct composite, but normal
  admission refuses its retained operations, so the product renders and exports it through legacy.
  Manually invoked refused adapters differ by some bytes (runtime, export, PNG, PSD), cause unknown,
  not a proven product defect. Keep admission closed; follow the isolation steps in
  `docs/HISTORY-MIGRATION-NEXT.md`. The old 146-byte isolated-layer comparison is not a valid oracle.

**Boundary mismatch.** The legacy path can prefer `layer.tmpCanvas` to `layer.bitmap`
(`getLayerBitmap`, `layer-renderer.ts`), while the durable selector renders its materialized record.
Reconcile before wiring more surfaces, or pixel-tool results change.

**Text source replacement (PH-93) stays behind the ownership gate.** `commitDirtyTool` →
`replaceLayerSource` (`useLayer.ts`) → `REPLACE_LAYER_SOURCE_ACTION`. Typed append, fallback when
durable derivation throws, and point-text Canvas/PNG/PSD pixels are covered (evidence in
`docs/HISTORY-MIGRATION-NEXT.md`): raster/export consistency only, not layout or Photoshop parity.
The action registers no raster asset or lease. `textRasterCache` (`src/tools/text.ts`) is capped and
`StoreContext.tsx` calls `clearTextRasterCache()` on document replacement, but durable ownership and
disposal of the replaced layer's runtime `tmpCanvas` are unproven. Open `ownership-unproven` only by
a separately reviewed proof of source ownership and failure containment; teardown, broader
frame/style parity and durable undo/redo cutover are separate contracts.

**Background conversion gaps.** `convertBedrockLayer()` (`useLayer.ts`) still refuses a hidden
Background and one retaining a Blur operation (spatial spill has no finite source bound in the
layer-operation model, so baking would drop pixels). `docs/LAYERS-PANEL.md` still says multi-layer
conversion is refused; that sentence is stale, the code converts with layers above.

**Fix.** Gate runtime, export, History-panel and preview projections independently, and keep legacy
logical state authoritative until each is staged, lease-safe and failure-contained. Do not remove
legacy logical replay. Preview and rollback proofs (not durable authority):
`useLayer.render.test.tsx`, `resetHistoryTo.durable.test.tsx`, `e2e/undo-redo.spec.ts`. Gate on
backing pixels; CSS-screenshot resampling deltas are not document differences.

**Files.** `src/contexts/materialization.ts`, `src/contexts/durable-replay.ts`,
`src/contexts/layer-renderer.ts`, `src/contexts/presentation-evaluator.ts`,
`src/contexts/StoreContext.tsx`, `src/contexts/useCurrentTool.tsx`

## 31. The selection baseline lookup must stay unbounded over the whole timeline

**Rule to keep (not a bug).** `deriveSelectionBaseline` (`selection-baseline.ts`) reads the whole
timeline, never stopping at the replay target: a later `SELECTION_ACTION`'s `previousSelectionState`
can be the only record of a selection that predates it, so bounding the lookup turns undoing a
tool-switch deselect into a silent visual no-op. It starts from the first enabled row's previous
snapshot and rewinds through earlier disabled rows only while each validated next snapshot exactly
matches the baseline so far (a mismatch keeps the later snapshot). If every row is disabled, the
first is a witness only when both snapshots are valid. `replayHistory` (`history-replay.ts`) and
`legacyHistoryToDurable` (`history-adapter.ts`) must both stay on it. `replayHistory` likewise seeds
`documentFrame` from the first `SET_DOCUMENT_FRAME_ACTION`'s `previousFrame` anywhere in the
timeline; do not bound that either.

**Tripwires.** `useHistory.test.tsx` "restores a cleared selection when undoing the tool-switch
history entry"; `history-replay.test.ts` "uses the first selection action baseline before it and its
next state at or after it" and "replays before the first crop from its recorded previous frame, not
the current cropped frame"; `selection-baseline.test.ts`; `selection-replay.parity.test.ts`.

**Files.** `src/contexts/selection-baseline.ts`, `src/contexts/history-replay.ts`,
`src/contexts/history-adapter.ts`

## 32. Every selection change now appears as a "Selection" row in the History panel

**Open UX decision (operator's).** Every selection change appends a History row (Clear/Deselect and
tool switch, magic-wand click, marquee drag end, lasso close, polygon anchor or body drag), so one
session of gestures adds many, for example a lasso creation and then its move. Each row is a
navigation target and can be disabled. Labels now come from `selectionHistoryTitle`
(`history-provenance.ts`): `deselect` or `change selection`, so creation and move still look alike
(the raw action name is no longer shown). Choose: hide them, group consecutive rows, or label create,
move and clear apart. Derive any label from `previousSelectionState` / `nextSelectionState` already
on the item; add no presentation-only history field while the legacy timeline is replay authority.

Append sites: `clearSelections` / `appendSelectionClear` (`useSelectionHistory.ts`; `goToTool` in
`useApp.ts`) and the `commitSelection` callers in `MagicWandToolArea.tsx`,
`RectangularSelectionToolArea.tsx`, `EllipticalSelectionToolArea.tsx`,
`SingleRowColumnMarqueeToolArea.tsx`, `QuickSelectionToolArea.tsx`, `PolygonClickToolArea.tsx` and
`FeatherMagneticLassoToolArea.tsx`.

**Files.** `src/contexts/useHistory.ts`, `src/contexts/history-provenance.ts`,
`src/contexts/useSelectionHistory.ts`, `src/components/SidebarRight/HistoryTab.tsx`

## 45. The codecs' raster ceilings disagree, and 80 MP AVIF export is an explicit limit

**Decided 2026-09-28: the 80 MP AVIF ceiling stands.** So New ▸ A3 @ 1200 dpi is not
AVIF-exportable, by decision: do not raise `MAX_AVIF_PIXELS` without asking again, and do not record
it in `docs/OVERRIDES.md` (operator's file, for departures from Adobe). Above it the encoder throws,
`handleImageSave` (`useFile.tsx`) resolves `null` and `SaveDialog` shows the failure.

**Rule.** Above any ceiling, reject with an error; never clamp or downscale (a clamp silently returns
a smaller image, a rejection loses nothing).

**Ceilings** (`src/util/raster-limits.ts`, deliberately separate budgets):

- `MAX_CREATABLE_DOCUMENT_PIXELS` 100,000,000 (largest document the app creates).
- `MAX_AFFINE_PIXELS` and `MAX_PSD_PIXELS` 67,108,864 each.
- `MAX_AVIF_PIXELS` 80,000,000, open and save.
- `MAX_TIFF_PIXELS` 200,000,000, open and save. `MAX_TIFF_BYTES` is 100 MP at 16 bytes per pixel
  (what `UTIF.decodeImage` allocates for a 4-sample page) and bounds page plus tile buffers, so a
  smaller tiled page can exceed it.

The remaining gap: a 100 MP document saves as BMP, GIF, SVG and TIFF, not as AVIF or PSD.

**Loader behaviour worth knowing before changing it.**

- BMP and SVG cap at 100 MP on load and save, GIF on load (encoder 65535 per axis), ICO at 256 per
  axis both ways; they and the PNG/JPEG/WebP header preflights check before the allocation.
- TIFF dispatches only compressions 1, 5, 8 and 32773 with at most 16,384 tiles or segments (some
  valid small-tile files exceed it). Do not widen either without bounding the decoder's allocations
  and work; keep that tradeoff visible (`tiff-utils-parser.test.ts`).
- Refusing an ICO entry above 256 (for example a 512×512 PNG entry, which Windows opens) is this
  build's round-trip rule: loosening the load side creates documents that cannot be saved.
- SVG import is intentionally narrower than SVG and fails closed (64 MiB source, nested data URLs,
  `foreignObject`, `feImage`, unsupported CSS resource flows), with one path for this app's own
  PNG-embedding export (`image-load-save-utils.ts`).
- PSD import stages replacement canvases before publishing (`prepareDocumentSurfaces`,
  `e2e/psd-resize-atomicity.spec.ts`). Residual of that change: the extra surfaces (at least 288 MB
  at DPR 1, 1.15 GB at DPR 2, for 24 MP) are bounded per surface, not by a process-wide memory
  budget (global peak admission belongs to the multi-photo open pipeline); a process-killing
  allocation cannot be rolled back; failures after publication are not rolled back. This does not
  prove other PSD paths safe.

**Files.** `src/util/raster-limits.ts`, `src/contexts/image-load-save-utils.ts`,
`src/contexts/avif-utils.ts`, `src/contexts/tiff-utils.ts`, `src/contexts/bmp-utils.ts`,
`src/contexts/psd-utils.ts`, `src/contexts/svg-utils.ts`

## 55. The `EXCLUDED-touched-by-prior-campaigns` manifest is not a safe boundary

**Problem.** `.kilo/reviews/2026-09-27-untouched/scope/EXCLUDED-touched-by-prior-campaigns.txt`
(gitignored) is a historical ownership snapshot, not a boundary. It lists 136 files; rebuilding from
the session store found 72 `src/` files it omits (2026-09-27), and 45 of the 77 `src/` paths then in
live entries' `Files` lines were outside it, `src/tools/draw.ts` among them: absence is
incompleteness, not permission. It also knows nothing of unmerged branches
(`git branch --no-merged main`), a second ownership axis.

**Fix.** Regenerate it from the session store and add the unmerged-branch file set. Until then "not
in the manifest" carries no information.

**Rebuilding** (exact commands in the archive): from `~/.local/share/kilo/kilo.db` take the
`apply_patch`, `edit` and `write` targets of OpenAI/GPT sessions (`session.model` is JSON text, filter
with `json_extract`); strip both the `ph/` and `WebstormProjects/lightshopy.com/` prefixes (a clone
of this repository; missing it loses about a third) and `.kilo/worktrees/*/`. `package.json` and
lockfile changes made through `npm` are not captured.

## 74. Photoshop toolbar roster: current implementation and unresolved default target

**Standing requirement, not a defect** (`AGENTS.md`: toolbar fidelity is required). The Tools rail
mirrors Adobe's panel: same tools, rendered names, groups and letters, and no invented tools. `Draw`
is the app-only OVR-2 override: keep it and exclude it from roster counts. `color`, `levels`,
`transform` (also `invert`, `curves`, `filter`) are menu commands in `extraTools`, not rail tools; do
not delete their processors or durable types. Internal ids are free (`reposition`), rendered labels
are not.

**Now.** `toolbar-mapping.ts` has 50 entries (49 Adobe names plus Draw), 21 groups, four sections, 45
distinct `ToolName` ids (six figures share `shape`). `extraTools` and `availableTools` are imported
only by tests. `docs/TOOLS-INVENTORY.md` lists 22 unmapped candidates plus default-off Content-Aware
Tracing, with evidence. Adobe publishes no full default roster, so the old 41/70/36/34 and 70/72
figures are not targets.

**Membership traps** (details in the inventory): Selection Brush, Adjustment Brush, Remove, Artboard,
Frame, Perspective Crop, Slice and Slice Select belong on the panel; 3D Material Eyedropper/Drop,
Rounded Rectangle and Clone Source (a panel, not a tool) must not be added.

**Missing families and their blockers.** Note and Count (pixel-free, Eyedropper family); Object
Selection, Selection Brush, Content-Aware Move and Remove (selection or retouch primitives); History
and Art History Brush (retained raster history); Type Mask (glyph-to-selection); Path and Direct
Selection (path model); Artboard and Frame (layer kinds). Image ▸ Analysis scale is a menu command.

**Unresolved; needs a restored Photoshop default workspace.** Group order and separators (so far
reconstructed from third-party diagrams), including Frame's; Line vs Star order in the Shape flyout;
Adjustment Brush's group and visibility; Content-Aware Tracing's Pen-flyout slot; Note/Count default
visibility; the total default roster.

**Next step.** Source the default label set, then test it separately from flyout order and layout,
with Draw as its own expected entry. No current test asserts that set
(`SidebarLeft.rendering.test.tsx` pins primary-tile order, `toolbar-mapping.test.ts` the shape flyout
and shortcuts). The `AppKeyboardShortcuts.tsx` comment says cycle arrays equal the map's groups, but
`penGroup` holds three of the Pen tile's six; nothing tests it.

## 78. The Draw shortcut collision and uniqueness gap are fixed; Gradient remains outside the Paint Bucket tile

Two of the three original findings no longer reproduce. The Draw entry in `toolbar-mapping.ts` has
no shortcut, and `toolbar-mapping.test.ts` now asserts both cross-entry/group uniqueness and the
Draw omission. The old claims that Draw still carries `B` and that no uniqueness test exists are
stale and are removed here.

The B/E shortcut groups are separate in the current rail mapping, so the former six-tool merged
flyout claim is also stale. One related Photoshop rail discrepancy remains: Paint Bucket and
Gradient are separate singleton tiles, so neither has a flyout, even though `G`/`Shift+G` cycles
between them. `SidebarLeft.rendering.test.tsx` pins the current separate-tile behavior. §74 owns the
toolbar roster/grouping decision; this audit does not authorize regrouping the tiles. Preserve the
keyboard cycle and resolve the rail grouping against the §74 requirement before changing layout.

**Stale research/test comments.** `eyedropper-draw.notes.md` still says the Draw `B` collision is
present; that prose is corrected in this pass. `paint-tools.spec.ts` still describes an
"erase-and-fill flyout" for Paint Bucket; `color.spec.ts` and `paint-tool-pixels.spec.ts` contain
outdated group counts, and `paint-tool-pixels.spec.ts` cites a source line instead of a stable
identifier. These test comments are left untouched in this pass because E2E/test-file edits are
outside the current safe edit scope.

**Files.** `toolbar-mapping.ts`, `src/components/SidebarLeft/SidebarLeft.tsx`,
`src/components/Common/AppKeyboardShortcuts.tsx`, `src/components/SidebarLeft/__tests__/toolbar-mapping.test.ts`,
`src/components/SidebarLeft/__tests__/SidebarLeft.rendering.test.tsx`, and the cited E2E specs.

## 83. The panel workspace mixes documented gaps with explicit scope deferrals and partial behavior

Adobe behaviour is transcribed in `src/contexts/PanelLayout.tsx` and `docs/LAYERS-PANEL.md` (direct
page fetches returned 403). The list is not known to be complete.

- Floating panels: not implemented and retired by operator requirement (`docs/LAYERS-PANEL.md`); a
  scope decision, not a defect.
- `Tab` / `Shift+Tab` hide panels: deferred, because `Tab` closes an open tool flyout
  (`SidebarLeft.tsx`); resolve that before adding a global shortcut. No Collapse Panels menu command.
- `PanelGroup` can be dragged but not grouped into tabs (matters once a third panel exists).
- A dock cannot be shorter than the workspace (no bottom-edge resize).
- Icon-strip icons are click-only, not draggable.
- A panel group has no title bar, so it cannot be moved as a unit (the header is the tab).
- Workspaces are partial: one persisted arrangement plus Window ▸ Reset Workspace; no save, switch or
  delete, no Window panel list, no per-tab Close / Close Tab Group. `F7` toggles Layers.

**Warnings.**

- A dock's resize handle sits on its canvas side and the border follows (`SidebarRight.tsx`,
  `dockSide`). Assert geometry (`e2e/panel-workspace.spec.ts`): an outcome-only unit test stayed
  green with the handle inverted. The rail can no longer be re-docked.
- `PanelGroup`'s header `title` must not contain "Drag to reorder": that is the layer row's title and
  `getByTitle` matches substrings. Originally five e2e specs and three unit tests depended on it;
  more do now.
- A tile-anchored flyout overlaps the rail's own first column, which `toBeVisible()` cannot see (the
  overlay is portalled and `fixed`, so it is overlap, not clipping). `AnchoredOverlay`'s `xAnchor`
  places it off the rail edges; no current test references `xAnchor`.

## 86. `useRect`'s border still sits still for the three callers that are not a selection

**Problem.** `useRect.drawMask` animates its dashed border only with `borderMode: 'while-dragging'`
(the rectangular marquee in flight). Move, Crop and Text use `'always'`, whose dash never moves.
Committed selections already animate (`useSelectionMarchingAnts`); `useMarchingAnts` outlines only
the Move tool's hovered layer.

**Open decision.** Whether those three borders should animate. If so, add an explicit mode with
focused coverage; otherwise `'always'` stays static. Keep `'while-dragging'` semantics (the marquee
in flight is its only evidence and the ants stand down meanwhile), and never animate the handles
(resize hit area). Moving the marquee border to the ants canvas would mean moving the handles too, or
the dim-out scrim wipes the ants.

**Files.** `src/hooks/useRect.ts`, `src/hooks/useAnts.ts`, `src/hooks/useSelectionAnts.ts`,
`src/components/Main/MoveToolArea.tsx`, `src/components/Main/CropToolArea.tsx`,
`src/components/Main/TextToolArea.tsx`, `src/hooks/__tests__/useRect.drag.test.ts`

## 94. A skipped duplicate leaves the fold advanced, so a later `set-document-frame` can carry a `previous` the durable history never reached

**Problem.** When a duplicate id is skipped, the publication is withheld and the **fold state is
deliberately left advanced** (the duplicate-id skip inside `legacyHistoryToDurable()` in
`history-adapter.ts`). That breaks the invariant the frame derivation states in its own docstring —
`deriveSetDocumentFrameEntry()`'s, which documents `currentFrame` as the last enabled **durable**
frame — so a later `set-document-frame` that supplies no `previousFrame` takes its `previous`
from `currentFrame` (inside `deriveSetDocumentFrameEntry()`) and publishes a frame the durable
history never reached.

**User-visible failure, today: none.** Nothing reads `previous`. Durable replay applies `next` only
(the `'set-document-frame'` case in `durable-replay.ts`), exactly as `set-selection` applies `after`
only (the selection case in `durable-replay.ts`). This is a latent hazard for the day something does
read it, not a live
wrong answer — recorded here so the day it stops being latent is not also the day the advance is
"fixed" by someone who has not read this.

**The advance is deliberate and must not be undone.** `replayHistory` addresses entries by position
and has no id check, so it **applies both** repeats and ends in the same
fold state the converter holds. Not advancing would add a second, independent way for a later
derivation to disagree with the legacy timeline — the converter would then differ from both the
document and itself. Parity is the reason; the stale `previous` is the price, and it is a price
worth paying while `previous` is unread.

**Fix.** Not a fix to the advance. When something starts reading `previous`, the invariant has to be
restored then — most likely by recording the durable-reachable frame separately from the fold — and
that change must re-point the `it('leaves the frame fold advanced, so the next derived frame starts
where the skipped repeat ended')` and `it('leaves the layer fold advanced, so a reorder after a
skipped repeat is not derived from stale order')` titles in
`history-adapter.diagnostics.test.ts`, which
assert the advanced fold on purpose.

**Files.** `src/contexts/history-adapter.ts`, `src/contexts/durable-replay.ts`

## 98. Console diagnostics remain the general operational-error channel, with existing local error surfaces

**Policy (2026-09-30).** Native `alert()` was removed and there is no app-wide toast or banner:
`console.error` is the general operational-error channel, and code comments rely on that. Local
inline surfaces exist (`SaveDialog`'s `role="alert"` save error; `ErrorBoundary` around the canvas
and right sidebar, render errors only, not event or async failures). **Do not add an app-wide error
surface without a product decision.** Whether other failures (file open, selection copy) should tell
the user is that open question. Pass caught values to the log as an argument, not stringified.
`copySelection()` returns `false` without throwing, so every caller must log that.

A failed export resolves `null` and leaves the document dirty and intact.

**Not verified.** Test coverage of each console report, and whether any Playwright spec drives a
failed open, save, export or copy. `e2e/helpers/console-police.ts` is test instrumentation, not user
reporting.

**Files.** `src/contexts/useFile.tsx`, `src/hooks/useApp.ts`,
`src/contexts/useSelectionClipboard.ts`, `src/components/SaveDialog/SaveDialog.tsx`, `src/App.tsx`

## 116. Three of the six pen tools have no shortcut and no Tools-menu entry

**A record, not a defect.** `add-anchor-point`, `delete-anchor-point` and `convert-point` have no key
binding (`penGroup` in `AppKeyboardShortcuts.tsx` cycles only `pen`, `freeform-pen`, `curvature-pen`
on `P` / `Shift+P`) and no `TOOL_MENU_ITEMS` entry (`DesktopHeader.tsx`). Adobe's shortcut reference
gives them none, so adding one would be a departure with no `docs/OVERRIDES.md` entry: **do not add a
shortcut without asking.** A Tools-menu row for them would also be a departure, not a fix. `docs/PHOTOSHOP-UX.md` ("Open violations") owns the unimplemented Pen
family.

**Files.** `src/components/Common/AppKeyboardShortcuts.tsx`,
`src/components/DesktopHeader/DesktopHeader.tsx`

## 119. The Draw tool is bound to no key at all, and whether it should be is a decision nobody has taken

**The title is out of date: the decision was taken.** OVR-2 (`docs/OVERRIDES.md`, operator,
2026-10-02) keeps the tile and rules **no keyboard letter**. The `draw` entry declares no `shortcut`
(it once declared `B`, the Brush's key), nothing in `AppKeyboardShortcuts.tsx` binds it, and
`toolbar-mapping.test.ts` "gives the Draw tool no shortcut, because no key selects it" pins that.
No code change is wanted.

**Warnings.** Do not restore the claim that Adobe binds Draw to `Shift+W`: it was fabricated (`w` and
`shift+w` are Object Selection, `b` and `shift+b` the brush group). The premise that Adobe's panel has
no Draw tool (OVR-2's heading and the comment above the entry) has not been re-derived from Adobe.

**Files.** `toolbar-mapping.ts`, `src/components/Common/AppKeyboardShortcuts.tsx`,
`src/components/SidebarLeft/__tests__/toolbar-mapping.test.ts`

## 120. The Move tool has seven missing controls and three unimplemented modifiers; implementation is unprioritized

`docs/TOOLS.md` — "Move Tool" — gives `reposition` a written `partial` verdict and lists nine
options-bar rows. Two are `partial`: Auto-Select has its checkbox and Command/Ctrl modifier
(PEWORK-1307) but no Group mode, and Show Transform Controls has behavior without a visible control.
The other seven are `missing`: Tool Preset Picker,
Auto-Select Group/Layer, Align, Distribute, Align to, Width and Height. Three modifiers remain
missing: Alt-drag duplicate, Shift axis constraint and Shift-click selection extension. Arrow-key
nudge now moves one active unlocked non-bedrock layer by one document pixel, or ten with Shift, when
no selection is active. Multi-layer and selection nudging remain unavailable. This section already
tracks those gaps; the older claim that no HANDOFF entry named them, and the instruction to add a
duplicate entry, are stale.

**Current implementation evidence.** `Reposition.tsx` renders no Tool Preset Picker,
Group/Layer, Align/Distribute, Align-to, or numeric transform controls. `MoveToolArea.tsx` draws a
resize rectangle without a toggle. The code has no Move-tool
Alt-drag duplicate, Shift axis-lock, or Shift-click multi-select path. Arrow-key nudges in `AppKeyboardShortcuts.tsx` commit through
`updateLayerByTool` and are limited to one active unlocked non-bedrock layer when no selection is
active. The `isLayerLocked()` checks in `useLayer.ts` now refuse edits/moves of locked layers; do not
repeat older claims that locked layers remain draggable. Multi-layer selection remains blocked by the
missing `selectedLayerIds` state described in `docs/LAYERS-PANEL.md` §4.

**Remaining work.** This entry is the tracking item. The gaps span distinct features: preset
management, transform-bar controls, alignment requiring multi-layer selection, and pointer gestures.
No implementation priority or sequencing is established here. In particular, do not implement
alignment before the `selectedLayerIds` model exists, and do not claim Photoshop parity for
multi-layer or selection nudging, spring-loaded V behavior, lock dialogs, or transform-box behavior
from the missing-control list alone; `transform.notes.md` records those as separate
divergences/product questions.

**Files.** `src/tools/descriptions/transform.ts`; generated `docs/TOOLS.md` — "Move Tool";
`src/components/ToolbarsRight/Move/Reposition.tsx`; `src/components/Main/MoveToolArea.tsx`;
`src/hooks/useRect.ts`; `src/contexts/useLayer.ts`;
`src/components/Common/AppKeyboardShortcuts.tsx`; `docs/LAYERS-PANEL.md`.

## 123. Most pointer moves of a stroke still re-rasterize the stroke's whole bounding box

**Problem.** The normal Draw, Brush and Pencil gesture does not pass through `tempUpdateLayer`.
`Main.tsx` dispatches those tools to `DrawToolArea`, which stores the full point list, clears the
overlay, and calls `drawLine` with the whole path on each animation frame. Pointer-up commits that
path once with `createLayerFromTool`. The processor path therefore has no incremental Draw behavior. A `DrawToolArea` test verifies that a
coalesced repaint receives all points accumulated for that frame, but it does not characterize the repeated work over a long stroke.

`tempUpdateLayer` does reuse prior previews for Eraser brush mode, Dodge, Burn and Sponge when their
tool-specific settings remain compatible and the new points extend the previous path. Other
accumulating raster previews still reprocess their covered bounds. A long Draw gesture also repeats
work over the full path as it grows; Gradient repeats full-layer rasterization per pointer move.
Sharpen and Red Eye are discrete actions, not accumulating pointer strokes.

**Reproduce.** Drag a long Draw stroke and profile `DrawToolArea.flushDrawingFrame`. Compare the
number of points sent to `drawLine` over successive frames; it grows with the entire path.

**Coverage.** `DrawToolArea.test.tsx` drives eight pointer moves and verifies that the next coalesced repaint sends
all nine accumulated points to `drawLine`. That proves full-path input for that frame; it does not
quantify cost over a long stroke or assert per-frame work across many successive frames. Existing Draw
tests pin raster output and block-stamp spacing. E2E pixel checks establish visible output, not
per-frame cost. The removed incremental-helper tests did not exercise the actual gesture lifecycle.

**Fix.** If profiling justifies incremental Draw rendering, accumulate segments in transient
gesture-owned state in `DrawToolArea`, preserving shared-endpoint spacing and reset behavior on
cancel, release, and setting changes. Keep canvas state out of durable tool args.

**Files.** `src/components/Main/DrawToolArea.tsx`, `src/components/Main/Main.tsx`, and focused
pointer-lifecycle tests.

## 146. Two of the Sponge's seeded defaults are choices Adobe never documents, and one is destructive if wrong

**Problem.** The Sponge shipped with `mode: 'desaturate'` and `vibrance: true`
(`src/tools/settings.ts` — the `sponge` entry in `defaultSettings`). **Neither is an Adobe default,
because Adobe documents neither.** A
dedicated search of Adobe's desktop Sponge page, its tool-techniques page, the CS4 manual and the
CS2 Bible found no statement of which `Mode` the bar opens on and no statement of whether `Vibrance`
ships checked. The app's two seeds rest on arguments, recorded at `SPONGE_MODE_DEFAULT`
(`src/tools/sponge.ts`) and in the tool's `appNotes`:

- `Desaturate` was chosen because it is the non-destructive direction, since a saturated stroke that
  clips a channel cannot be painted back. **One non-Adobe source asserts it** and no second was found.
- `Vibrance` **on** was chosen because Adobe documents the control as the thing that prevents
  clipping. Against that: Adobe's sentence is an _action_ ("Select the Vibrance option to minimize
  clipping"), which reads as an instruction to enable it and so points at **unchecked**, and one
  2026 tutorial is consistent with unchecked.

**Why it is filed rather than settled.** `docs/OVERRIDES.md` may not be edited by an agent, and there
is nothing to override here in any case: **the source is silent, not contradicted**, so neither seed
is a deviation from Adobe. That leaves an unverifiable default in shipped code, which is exactly the
kind of thing a reviewer cannot check and an operator can settle in about ten seconds against a live
Photoshop. If `Vibrance` is really unchecked, the tool's Saturate direction clips channel values that
`Vibrance` was on precisely to protect; if `Mode` really opens on Saturate, a first stroke out of the
box can clip.

**Fix.** Confirm both against a live Photoshop and change the `sponge` entry in
`src/tools/settings.ts`'s `defaultSettings` if either is
inverted. The `mode` choice is isolated as `SPONGE_MODE_DEFAULT` and `sponge.test.ts` pins that
constant to `desaturate`. `vibrance` is currently a literal `true` in `defaultSettings`; the processor
tests exercise both vibrance values but do not pin the application default. Do not describe that
literal as a documented or test-confirmed Photoshop default. If the defaults cannot be
confirmed, the alternative is to stop asserting either: render the `Mode` select unseeded and refuse
the commit until the user chooses, which is worse and is not recommended.

**Files.** `src/tools/settings.ts` — the `sponge` entry in `defaultSettings`; `src/tools/sponge.ts` —
`SPONGE_MODE_DEFAULT` and `SPONGE_FLOW_DEFAULT`;
`src/tools/descriptions/focus.ts` §sponge `appNotes`;
`src/tools/descriptions/focus.notes.md` §Sponge Tool and items 15-16

## 152. Canvas input lacks a stylus policy

**Problem.** Tablet canvas input has no tool policy for distinguishing pen from touch or consuming
stylus pressure. Palm rejection and pressure behavior remain undefined across canvas tools.

**Evidence.** `useCanvasTouchNavigation.ts` handles two-finger canvas navigation while leaving a
single touch with the active tool. `usePointerPosition` stores and returns `pointerTypeRef`, but no
canvas tool consumes it to filter input. No tool processor consumes pointer pressure. Touch E2E
coverage exists (`layers.spec.ts`, `text-edit.spec.ts`, `canvas-growth.spec.ts` opt in per test), but
the suite has no dedicated touch project. The slider hit-target contract is covered separately by
`TouchSlider` and `e2e/touch-slider-target.spec.ts`.

**Next work.** Define pen, touch, pressure and palm-rejection behavior for canvas tools. Keep this
work within the desktop and tablet/touch product boundary.

**Files.** `src/hooks/usePointerPosition.ts`, canvas tool input handlers and processors, and their
pen/pressure coverage.

## 153. The main-worktree guard runs after the edit, so a subagent fan-out rooted in main is still unstopped

**Open.** `scripts/main-worktree-guard.mjs` (run by `.husky/pre-commit`; override only exact
`ALLOW_MAIN_COMMIT=1`) refuses commits in the primary and `main` worktrees but does not stop the
write. A `task` subagent inherits the caller's directory, so a main-rooted fan-out writes into
`main`. `npm run task:start -- <slug>` (or `--adopt <path>`) now provisions task worktrees, but no
verified native pre-edit barrier covers every host, and nothing refuses or warns on `agent_manager`
`mode: 'local'` at a root checkout. `kilo.jsonc` path permissions cannot express the working
directory. `.kilo/` is gitignored, so agent definitions there cannot be audited from a worktree.

**Until fixed.** Launch and resume from the registered task worktree, keep the shared checkout
read-only, and name the worktree path in every subagent brief.

**Fix.** Tool defaults, not prose: (1) a root hook or launcher that provisions the worktree before any
edit tool is available; (2) refuse or warn for `mode: 'local'` at a root checkout. Fixing half does
not retire this entry.

**Files.** `scripts/main-worktree-guard.mjs`, `scripts/task-start.mjs`, `.husky/pre-commit`,
`scripts/__tests__/main-worktree-guard.test.mjs`, `docs/ORCHESTRATION.md`, `kilo.jsonc`

## 164. Centered 1px strokes can antialias across rows; Photoshop pixel-grid parity is unproven

`src/tools/shape.ts` — `setShapeCtx()`, `src/tools/draw.ts` — `setupDrawCtx()`, `src/util/draw.ts` —
`drawPen()`

Neither context setup contains a half-pixel offset, a coordinate snap, or any `Math.round` on a
point. `setShapeCtx` (`shape.ts`) sets `strokeStyle`, `fillStyle`, `lineWidth`,
`lineCap`, `globalAlpha` and `setLineDash` and nothing else; `setupDrawCtx` (`tools/draw.ts`)
adds `globalCompositeOperation`, `lineJoin` and `lineCap`. Canvas centers a stroke on its path, so
a 1px horizontal stroke at an integer y spans `y ± 0.5` and can distribute coverage across adjacent
pixel rows. MDN's Canvas `lineWidth` example documents this position-dependent antialiasing for odd
widths (<https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Tutorial/Applying_styles_and_colors#a_linewidth_example>).
The current tests cited below do not pin the resulting pixels for integer and half-integer path
positions, so the exact alpha pattern has not been measured here.

**This is not yet a Photoshop parity finding.** Adobe's shape documentation describes stroke width,
alignment, and caps, but the reviewed sources do not establish automatic snapping for ordinary Draw
or shape strokes, nor guarantee that a centered 1px stroke becomes one fully covered pixel. There is
no entry in `docs/OVERRIDES.md`; do not add global half-pixel offsets or coordinate snapping as a
presumed Photoshop fix. The thickness slider reaches half-integers
(`step="0.5"` in `src/components/ToolbarsRight/Figures/Shape.tsx`), and snapping only some
axis-aligned strokes would change document pixels without defining behavior for fractional widths
or diagonals.

**Raster characterization:** `e2e/stroke-pixel-coverage.spec.ts` samples the workspace backing
pixels for 1px Draw Pen and Shape Line strokes at integer and half-integer positions, with a
diagonal control. It pins partial coverage and neighboring rows in the current browser; it is not a
Photoshop comparison. Any Photoshop-parity claim still requires a reproducible comparison against
Photoshop's default behavior, and any pixel-changing alignment policy requires review of the export
visual-regression gate and its baseline prohibition.

**Coverage.** `draw.test.ts` checks path calls rather than exact pixel coverage; the new E2E test is
the 1px raster oracle for Draw Pen and Shape Line. `e2e/pen-types.spec.ts` still covers stroke
categories, not pixel rows. The export visual-regression fixture uses a 10px Draw stroke and is not
an oracle for 1px coverage. Any alignment change alters committed pixels and must not be hidden by
re-recording that baseline.

**Files.** `src/tools/shape.ts` (`setShapeCtx()`), `src/tools/draw.ts` (`setupDrawCtx()`),
`src/util/draw.ts` (`drawPen()`), `src/components/ToolbarsRight/Figures/Shape.tsx` (the thickness
slider's `step`), `e2e/export/visual-regression.spec.ts`

## 167. The `Edit ▸ Transform` submenu is missing and its commands span distinct preview, range and geometry constraints

**Gap.** `Edit` holds only `Free Transform`. Adobe's submenu
([source](https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/transformation-options-in-adobe-photoshop.html)):
Scale, Rotate, Skew, Distort, Perspective, Warp, Rotate 180°, 90° CW, 90° CCW, Flip Horizontal, Flip
Vertical, plus `Again` (repeat the last transform).

**Constraints: product and architecture decisions, not one-line menu items.**

- Preview: `patchToolArgs` (`useCurrentTool.tsx`) is pure state. Pixels move only through
  `tempUpdateLayer` (`useLayer.ts`), which `throttledOnChange` in `Transform.tsx` calls. A menu item
  must preview the same way, without one History entry per frame.
- Range: `#rotate-slider` spans -90 to 90, while the 180° and ±90° buttons write wrapped angles it
  cannot show. `resizeX` / `resizeY` are percentages; absolute Width/Height needs the document size.
- `TransformToolArgs` has no Warp member and no independent-corner state for Distort or Perspective
  (the trapezoid path is one taper only). `Again` needs stored repeat-transform state.

**Files.** `src/components/DesktopHeader/DesktopHeader.tsx`,
`src/components/ToolbarsRight/Transform/Transform.tsx`, `src/tools/transform.ts`,
`src/contexts/useCurrentTool.tsx`, `src/contexts/useLayer.ts`

## 169. Seven of Photoshop's eleven menus are still missing, so most of its commands have no menu surface at all

**Problem.** The bar is **five** menus — File, Tools, Image, Edit, Window
(the five `header-*-menu-button` triggers in `DesktopHeader.tsx`). Adobe's is eleven: File, Edit,
Image, Layer,
Type, Select, Filter, 3D, View, Window, Help. Two of the five that exist are nearly empty: `Edit` holds
one item, and `Image` holds one submenu.

The gap is not cosmetic. A user who knows Photoshop reaches for `Select > Deselect`,
`Select > Modify > Feather`, `Layer > New Adjustment Layer`, `View > Zoom In` and `Filter > …` and finds
nothing. Worse, several of those are **unreachable entirely**, not merely unreachable from a menu: the
app has no selection inverse, no morphological grow or shrink, and no blur-based feather over a selection
(`src/util/selection.ts` exports no such function), and no adjustment layers at all
(the unsupported-key warning list in `src/contexts/psd-utils.ts` names `adjustment`, `mask` and
`clipping`, and says they are not preserved on import).

**The documentation consequence is the part to fix first.** `docs/TOOLS-TOO-HARD.md` files the Select
gaps as capability absences and justifies them with a menu that does not exist — "There is no menu
surface that could host them". There **is** a menu bar now; there is no `Select` menu on it. Adding that
menu is separable work from the selection-model work, and conflating the two is how a menu gap got filed
as an algorithm gap in the first place.

**Fix.** Add the missing top-level menus in Adobe's order, each carrying the commands the app can
already do and a **disabled** item for each it cannot — the shape `Image ▸ Adjustments` already uses
(the `MenuHostItem` rule that an item is enabled by having a `toolName` and nothing else, applied by the
`disabled={toolName === undefined}` attribute on the menu item button).
Start with **`Select`**: its honest contents are the smallest, because Select All and Deselect are
trivial and Feather / Grow / Modify / Inverse are `disabled` items until the model work lands. Then
**`Layer`**, almost all of it disabled while adjustment layers do not exist. **`View`** and **`Filter`**
follow the same rule. **`Type`** last of the plausible ones; **`3D`** is a candidate for never shipping
at all, and should be decided rather than deferred.

**Files.** `src/components/DesktopHeader/DesktopHeader.tsx` (`MenuHostItem`, `ADJUSTMENTS_ITEMS`
and their doc comments, and the five menu triggers), `src/util/selection.ts`,
`src/contexts/psd-utils.ts` (the unsupported-key warning list),
`docs/TOOLS-TOO-HARD.md` (the Select and Mask and Select ▸ Modify entries), `docs/FEATURES.md`

## 173. `color`, `levels` and `transform` are unreachable below 768px, because the rail is not the only thing `toolbarMap` drives

**Gap.** `mobileToolGroups` (`mobile-tools.ts`) derives the mobile bar and sheet from `toolbarMap`, so
taking the three off the rail removed them below 768px (`MOBILE_MEDIA_QUERY`). Their only hosts
(`Image ▸ Adjustments`, `Edit ▸ Free Transform`) are in a `max-md:hidden` header, and
`MobileMenuDrawer.tsx` has neither. Tablet widths are unaffected. This is a capability regression
against `docs/PHOTOSHOP-UX.md` ("restructured, not dropped").

**Operator instruction (2026-10-01): file it, do not fix it.** `docs/DEVICE-SUPPORT.md` and
`AGENTS.md` exclude phone layouts, so confirm the item is still wanted before any work. Options then:
(a) a mobile command group from `extraTools` (needs labels; the bar already overflowed by 542px at
744px); (b) the menus in the drawer (extract `ADJUSTMENTS_ITEMS`, submenu in a modal); (c) a separate
mobile view of `toolbarMap` (re-creates two lists).

**Files.** `toolbar-mapping.ts`, `src/components/Mobile/mobile-tools.ts`,
`src/components/Mobile/MobileMenuDrawer.tsx`, `src/components/DesktopHeader/DesktopHeader.tsx`

## 174. The discard prompt has no Save option, and adding one is a product decision

**Problem.** `ConfirmDialog` (`src/components/ConfirmDialog/ConfirmDialog.tsx`) is the app's
replacement for the six native `window.confirm()` guards, and its footer is Discard / Cancel.
Photoshop's prompt before a modified document is replaced carries a third button, and which
buttons it carries is the part that has not been decided here rather than the part that was
implemented around.

**Why it is not simply "add a Save button".** The app's only save is Save As to a NEW file:
`openSaveImageDialog` always proposes `"<name> (copy)"`
(the `proposedName` the dialog is rendered with, in `src/contexts/useFile.tsx`) and `SaveDialog`'s
own title is `Save File As...`
(the dialog's own `<h2>` in `src/components/SaveDialog/SaveDialog.tsx`). There is no path that writes
back to the file
the document was opened from, and no save point to return to — `hasUnsavedChanges` is a boolean
with no `savedRevision` to compare against, and undo always ends dirty
(`projectPublishedTimeline()` in `src/contexts/StoreContext.tsx` hard-codes
`hasUnsavedChanges: true`). So a Save
button on the discard prompt would have to open Save As, and then RESUME the interrupted action —
open the New Image dialog the user asked for, or continue the file open. Whether the user should be
able to do that at all, or whether the interrupted action should simply be abandoned after a save,
is a decision about product behaviour and belongs to the operator.

**What is decided and does not need revisiting.** The guard itself is complete against the
document's actual contents: `hasDiscardableWork` (`src/util/document-dirty.ts`) covers committed
history, an unplaced text box in `currentArgs`, and an in-flight tool transaction in
`previewLayers` — the last of which the store's `hasUnsavedChanges` cannot see, because a live
tool drag dispatches nothing for the whole gesture. The prompt's wording is unchanged from the
native `confirm()` calls it replaced, so the question being put to the user did not change with the
widget.

**Fix.** Decide whether the discard prompt should offer Save. If it should, the pieces it needs are
a real save point first (a revision or history index to compare `hasUnsavedChanges` against, so
undo can return to clean), then Save As, then a resume of the interrupted action — and the resume is
the part with a user-visible choice in it, because the alternative is that saving abandons the New.
If it should not, `docs/OVERRIDES.md` is where the deviation from Adobe belongs, and that file is
the operator's to write.

**Files.** `src/components/ConfirmDialog/ConfirmDialog.tsx`,
`src/contexts/UnsavedChangesContext.tsx`, `src/contexts/useFile.tsx` (the `proposedName` the save
dialog is rendered with), `src/components/SaveDialog/SaveDialog.tsx` (its own title),
`src/contexts/StoreContext.tsx` (`projectPublishedTimeline()`), `docs/FEATURES.md`

## 179. `fix/migration-review-sweep` cannot merge, and one of its hunks reopens a blank-canvas defect

**Warning: never merge or cherry-pick `5d388e02` whole.** One hunk narrows the previous-pixel
snapshot in `drawLayersToCanvas` (`layer-renderer.ts`) to resize-only. `main` snapshots always,
because a `drawImage` that throws after `resizeCanvas` / `clearRect` otherwise leaves a blank
document; the branch's test pins the regression. Some of its fixes also landed under other names
(`PresentationFilterRefusal` vs `FilterArgumentUnrenderableError`, `hasAsset` vs
`registryResolvesAsset`), and its `layer-renderer.filters.test.ts` change would delete
`getLayerFilter`, which `main` tests use.

**Worth re-applying:** `presentation-evaluator.parity.test.ts` (`materializeLayer` against
`drawLayerSource`; `main` has a much smaller file of that name);
`durable-compositor.refusal.test.ts` negative cases (its abort case, `new AbortController().abort()`,
does not test what it claims); `history-append.merge.test.ts` key-order reversal; the
`history-append.create.test.ts` fix for a vacuous case.

**Undecided, and the branch would settle it by test:** per-layer refusal vs whole-document rejection
in materialization (`SD-8` in `.kilo/plans/history-migration-finalisation.md`, operator's ruling).
It also guards `validateBounds: false` only by convention, and grades `opacity` against the live
record.

## 181. The orphan report does not establish branch disposition

**Problem.** `npm run branches:orphan` reports local branches without worktrees using reachability,
ahead/behind, and merge-conflict information. A non-ancestor branch can still be patch-equivalent
because its changes were cherry-picked, and a zero cherry-patch count can still hide a distinct
merge result.

`WORKTREES.json` now includes branch-only refs with ancestry and `git cherry` observations:
`ancestor`, `unmatched-patches`, `zero-cherry-patches`, or `unknown`. These labels make the missing
refs visible, but do not establish ownership, provenance, final-tree equivalence, merge intent, or
a recover/retire decision. `git cherry` compares non-merge commit patches and omits merge commits;
zero unmatched patches are not proof that the branch tree matches `main`.

**What remains.** For non-ancestor refs, inspect the commit parents, `git diff main <branch>`,
changed files, and relevant transcripts before deciding what to do. Treat unknown comparisons and
branches without a current owner as unproven. Neither the inventory nor `branches:orphan` may merge
or retire a branch automatically.

## 182. At-risk work has no explicit operator disposition for "reviewed, keep nothing"

**The landed-branch half is fixed.** The inventory now computes `patchEquivalence` for commits whose
patches may already be on the base and `mergeResultMatchesBase` for a clean merge that produces the
exact base tree. `classify.mjs` can classify a clean absorbed/no-op branch as disposable, and
`dispose-worktree.mjs` anchors its tip before the guarded branch deletion. The inventory and disposal
tests cover both cases. The old claim that `fix/vacuous-assertions` and `fix/blind-gates` are still
refused solely because their commits are non-ancestors is stale.

**The remaining gap is the operator's "keep nothing" decision.** The historical `fix/unit-tests` case
was recorded as `at-risk` even though a review found no unique content worth landing. The branch's
current ref/content state must be rechecked before any action; this entry does not authorize disposal.
What remains true is that `at-risk` requires preservation or human review, and there is no supported
operator disposition that records "reviewed; retire without preserving work." The current
`mustNotPrune` flag is a veto, not that disposition.

**Do not add a force bypass.** `dispose-worktree.mjs` intentionally refuses `--force`, and the
inventory's owner/liveness and dirty-work checks must remain. A future reviewed-retirement path needs
an explicit operator-authenticated disposition, a fresh-inventory check, and tests proving that live,
unreviewed, or unique work remains protected. This is a policy/safety design, not a correction to the
already-landed patch-equivalence logic.

**Files.** `scripts/lib/worktree-inventory/git.mjs` — `patchEquivalence` and merge-tree comparison;
`scripts/lib/worktree-inventory/classify.mjs`; `scripts/dispose-worktree.mjs`;
`scripts/__tests__/worktree-inventory.test.mjs`; `scripts/__tests__/dispose-worktree.test.mjs`.

## 193. Paragraph overflow at the document edge has no verified raster contract

**App behaviour.** `calculateNewRect` (`src/util/rect.ts`) grows a paragraph box for all wrapped
lines, then clamps it with `trimRect2`. Every line is drawn, but the committed raster is sized to
`pos`, so ink beyond it is clipped. The layer source keeps text and rect, so re-editing
(`textLayerEditTarget`) retains them. The draft can show an overflow icon at the document edge.

**Unknown.** Whether Photoshop grows the box, clips committed overflow to it, renders past it, or
reveals it after canvas expansion. Current Adobe pages (for example
[type layers](https://helpx.adobe.com/photoshop/desktop/text-typography/type-layers-creation/type-layers-in-photoshop.html))
do not say.

**Blocker: do not change committed pixels or add parity tests until observed in Photoshop:**
paragraph overflow inside the document and at its bottom edge, editing vs committed ink, canvas
expansion without resizing the box, then re-edit and resize. Then choose one fixed layout/raster
extent or separate retained extents.

**Coverage.** `e2e/text-tool.spec.ts` "the overflow icon is on the draft overlay only while the type
outgrows the box" covers the draft icon, not whether overflow lines survive commit.

## 201. Brightness/Contrast pixel parity with Photoshop is unverified

**Problem.** `buildLevelsFilter()` (`src/tools/functions.ts`) maps the app's Brightness and Contrast
sliders to CSS `brightness()` and `contrast()` factors. [Adobe's current desktop Help page](https://helpx.adobe.com/photoshop/desktop/adjust-color/color-corrections/apply-brightness-and-contrast-adjustment.html)
documents slider ranges and qualitative effects but no default-mode transfer formula. [An older
Adobe Help page](https://helpx.adobe.com/photoshop/using/apply-brightness-contrast-adjustment.html)
describes normal mode as a proportionate nonlinear adjustment, without publishing the curve. The app's
CSS factors therefore do not establish Photoshop pixel parity.

The CSS behavior is defined separately by the [W3C Filter Effects Level 1 Working Draft](https://www.w3.org/TR/filter-effects-1/):
for normalized input `x`, `brightness(f)` multiplies by `f`, while `contrast(f)` maps `x` to
`(x - 0.5) * f + 0.5`; filter outputs clamp to the allowed color range. At the app's maximum
factor of 2, with the other control neutral, brightness reaches white for inputs at or above
0.5; contrast clamps to black at or below 0.25 and white at or above 0.75. The existing
`e2e/levels.spec.ts` verifies deterministic app output but has no Photoshop reference pixels.
The source-backed description must keep the CSS mapping separate from Photoshop behavior until
that comparison exists.

**Affected.** `buildLevelsFilter()` and `proportionateFactor()` in `src/tools/functions.ts`, the Levels
description in `src/tools/descriptions/transform.ts`, and the Brightness/Contrast research notes in
`src/tools/descriptions/transform.notes.md`.

**What would close it.** Establish a measured Photoshop transfer curve for a defined color mode and
bit depth, then implement and test the corresponding per-channel pixel operation across preview,
commit, replay, and export. A CSS filter string cannot express an arbitrary lookup table.

## 216. Board claims have owner release, but active liveness still blocks full disposal

**Supported path.** From the owned worktree: `npm run dispose -- --self --dry-run`, then without
`--dry-run`. It needs a readable owner record, refuses Git operations, unmerged paths, ignored work,
other or unknown process activity, archives the working-tree snapshot when needed (preserve distinct staged
content yourself) and keeps the branch. Keep a refusal for investigation. Holders release their own
claims and locks with `npm run swarm -- release <issue>` / `unlock <files>`; landing releases
branch-owned ones.

**Gap.** Without `--self`, `preflight` still refuses live board agents, recent sessions and
inventory-derived writers after release: `collectOwnership` and `preflight` do not resolve the caller,
agents have no release timestamp, the session query does not map its agent field to the branch
identity, and write history has no release watermark. Those signals only age out (35 sessions had
escalated at filing). The case left is finished work that will not land or was folded elsewhere.

**Closing it** needs an authenticated owner disposition covering all three signals, recording who
released what and when, distinguishable from an operator override. No `--force` on disposal (the
board's `--force` is only for another holder's claim); never bypass I/O, session, dirty-tree or
operation-state checks.

**Files.** `scripts/dispose-worktree.mjs`

## 218. Legacy citations and structured source references can evade semantic validation

New line citations in maintained documents are already rejected (`agents-citations.test.mjs`). Gaps:

1. Excluded point-in-time documents and operator-owned `docs/OVERRIDES.md` keep historical line
   citations (`scripts/resolve-citations.mjs` listed 77 unresolved across three documents and 18
   target files at filing: a worklist, not proof of staleness).
2. `tool-descriptions.test.mjs` checks that `appRef` / `implementationRefs` paths exist and lines are
   in range, not that they point at related code; citation-like text in string literals is unchecked.

**To close.** Triage the resolver list and use stable identifiers where a document stays maintained;
decide whether `implementationRefs` moves to symbol anchors or gets a stronger review policy. Change
`docs/TOOLS.md` only through its generator, then rerun the description and citation tests.

**Files.** `scripts/__tests__/agents-citations.test.mjs`, `scripts/check-new-line-citations.mjs`,
`scripts/resolve-citations.mjs`, `scripts/__tests__/tool-descriptions.test.mjs`

## 223. The harvest gate sequence cannot dispose the worktree the harvest just gated

**Problem.** `dispose-worktree.mjs` refuses `derived-live-writer` when `derivedLive` or
`writeHistory.derivedChatIds` is set. Running the gates in a worktree
(`.skills/worktree-merge-harvest.md` steps 5 then 6) creates that history, so a harvest cannot finish
its own removal. `--no-live-writers "<why>"` does not clear it (`classify` keeps `derivedLive`). Write
history expires after `LIVE_WINDOW_MS` (30 min), shell I/O after `RECENT_IO_WINDOW_MS` (2 h): see
`docs/ORCHESTRATION.md`, "`derived-live-writer` can refuse the session that is asking". An owned task
worktree can use `--self` instead (§216).

**Missing: a safe self-scoped release.** Matching the root chat id is not enough: `resolveIdentity`
uses `KILO_RUN_ID`, which subagents inherit, `rootSessionId` rolls their calls up to the parent, and
there is no per-actor liveness or per-worktree release record (`ownership.suppressed` is global).
Both are needed, and whether an agent may clear its own name is an operator decision. Until then stay
fail-closed; the global override is not a workaround.

## 228. Every shape draws unfilled by default, and no entry records whether that is the ruling

**Problem.** A rectangle drawn on a fresh document is stroked and never filled, because the shape
args seed no `hasFill`: `src/tools/settings.ts` seeds `backgroundColor: null` and no `hasFill` key,
so `Figures/Shape.tsx` renders `filled-toggle` unchecked and `drawShape()`'s gate —
`args.toolMode !== 'path' && !!args.hasFill && !!args.backgroundColor` — is false on its first
conjunct. The colour half is not the blocker: `Shape.tsx` adopts the store's `backgroundColor`, and
`StoreContext.tsx`'s `initialState` carries `#ffffff`, so ticking `Filled` does fill. The default is
the whole of the question.

Whether Adobe's own shape tools fill by default was **not established** while filing this. Adobe's
current [Shape, Path, and Pixel mode options](https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html)
page says Fill Color controls the center of shapes, but does not say whether Fill starts enabled.
The default-keyboard-shortcut reference settles a different question — whether a Draw tool has a
letter — and returns no row either way for shapes. So this entry records the app's behaviour without
asserting what Photoshop does.

**Affected.** `src/tools/settings.ts` — the `shape` default; `src/components/ToolbarsRight/Figures/Shape.tsx`
— `filled-toggle` and `handleFillToggle()`; `src/tools/shape.ts` — `drawShape()`'s `hasFill`
conjunct; `src/tools/__tests__/tool-settings.test.ts` pins the seeded table with `toEqual`, so it
refuses a flip until it is re-derived.

**Blocker.** The Adobe page documents Fill Color's purpose but not the enabled state of a newly
created shape. The component's unfilled default also prevents the Filled checkbox from changing
from uncontrolled to controlled; keep that default for this technical reason, not as a claim about
Photoshop, until a version-specific Photoshop observation or an operator ruling settles the UX. If
the eventual ruling differs from this app, add a shape-specific decision to `docs/OVERRIDES.md`:
OVR-2 is about the Draw tool, not shapes. Preserve the `!!args.backgroundColor` half of the fill
gate either way; it prevents a filled figure without a colour from painting with whatever
`fillStyle` the shared overlay last carried.

## 233. Fixed-size marquee's ordinary-click anchor lacks Photoshop evidence

**Problem.** `useRect.adjustFreshPoint()` centers the configured fixed-size rectangle on the press
point, and the current `e2e/selection-tools.spec.ts` fixed-size test pins that behavior. The
unlanded `salvage/systemic-marquee-20261117` change clarifies that later drag movement does not
change those dimensions. Adobe's current [Marquee tools guide](https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html)
defines Fixed Size as exact pixel dimensions and describes center-origin drawing for Alt/Option-drag,
but does not establish the anchor for an ordinary click in Fixed Size style. Treat center-on-press as
the app's current behavior, not verified Photoshop parity; do not expand the test's compatibility
claim until a current Photoshop observation or authoritative source settles the anchor.

**Affected.** `src/hooks/useRect.ts` — `adjustFreshPoint()`; `src/components/Main/RectangularSelectionToolArea.tsx`;
`e2e/selection-tools.spec.ts` — the fixed-size rectangular marquee test.

**Blocker.** The fixed-size click anchor needs a version-specific Photoshop observation or an
authoritative source before this behavior can be accepted as a compatibility contract.
