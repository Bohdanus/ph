# Layers Panel — Requirements

What the Adobe Photoshop Layers panel actually is, and what this editor must build for it. Sources in
[§21](#21-sources); the per-control confidence for every Photoshop claim is stated inline, because
Adobe publishes no single page that enumerates the panel top to bottom and a specification assembled
from training data is a rumour.

This is a requirements document, not a plan. It states the target surface, marks what exists today,
and separates the parts Photoshop gets from a native panel framework from the parts it gets from
Canvas 2D plus the app's own document model — because that line decides which requirements are cheap,
which are approximate, and which are not reachable at all in a browser.

**Status legend.** `HAVE` — implemented in this repo. `PARTIAL` — implemented, behaviour narrower
than the requirement. `GAP` — not implemented. `OUT` — deliberately not implemented, with the reason.
`SCOPE` — a Photoshop capability this file routes to another file, and says which. `UNVERIFIED` — a
fact about Photoshop this document could not establish; it is neither required nor ruled out. Read
the marker, not just the prose around it: `UNVERIFIED` in particular is not a decision.

**Scope.** The Layers panel only. It is the tab `SidebarRight` renders at
`src/components/SidebarRight/SidebarRight.tsx` — `renderPanel()`, and its tablet touch counterpart
`src/components/Mobile/MobileLayersDrawer.tsx`. It is **not** a handheld-phone surface, nor is it the History panel, the Channels or
Paths tabs, the tool options bars that `docs/TOOLS.md` generates, or the dock layout. Where the panel
is not the right home for a Photoshop requirement, this file says where that home is instead of
restating it.

---

## Operator Requirements (2026-10-09)

These requirements override the earlier workspace-docking direction and are the product contract
for the desktop and tablet shell:

- `HAVE` — Layers and History share a movable horizontal separator. Dragging it up or down changes
  both panels' heights, with minimum usable heights on both sides.
- `HAVE` — The right dock width is adjustable from its canvas-facing edge and is persisted with the
  workspace. Both panels inherit that width.
- `HAVE` — The Tools rail remains pinned to the left window edge and the History/Layers dock remains
  pinned to the right window edge. Rail and panel headers do not re-dock or float; panel tabs may
  reorder within the pinned dock by drag.
- `HAVE` — Desktop and tablet layer rows render a thumbnail preview using the same layer presentation
  renderer as the document. History rows remain text-only; history previews are not invented.

Adobe's official documentation confirms that Photoshop normally supports movable panels, but the
operator has explicitly retired that interaction for this clone. The authoritative source summary is
[`ADOBE-LAYERS-HISTORY.md`](ADOBE-LAYERS-HISTORY.md). Panel width and the shared vertical divider are
still retained because Adobe documents resizing panel edges and dividers.

---

## 1. Current state

| Area                      | File                                                                               | Notes                                                                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Panel body                | `src/components/SidebarRight/LayersTab.tsx`                                        | Layer rows plus `LayerThumbnail` and a bottom New Layer/Delete action bar, using the existing presentation renderer                                                                        |
| Panel chrome              | `src/components/SidebarRight/SidebarRight.tsx`, `PanelGroup.tsx`                   | Pinned dock, tabs, collapse, width resize, shared vertical split. `PanelId = 'history' \| 'layers'` in `src/contexts/PanelLayout.tsx`                                                      |
| Layer model               | `src/contexts/layer-types.ts` — `Layer`, `LayerSource`, `LayerOperation`           | `Layer` is a flat record; `LayerSource` is a 3-way union; `LayerOperation` a 2-way union                                                                                                   |
| Layer creation / ordering | `src/contexts/layer-utils.ts`                                                      | `createLayerSource()` places a new layer above its selected anchor; `getSortedLayersArray()`, `reorderLayers()`                                                                            |
| Mutations                 | `src/contexts/useLayer.ts`, `LayersTab.tsx`                                        | New Layer and Delete actions, `updateLayer()`, `removeLayer()`, `setActiveLayer()`, `toggleVisibility()`, `moveLayerAfter()`, `convertBedrockLayer()`, text re-entry, opacity, blend, lock |
| Property application      | `src/contexts/layer-renderer.ts` — `drawLayer()`                                   | `ctx.globalAlpha = layer.opacity`, `ctx.globalCompositeOperation = layer.blendMode`                                                                                                        |
| Lock enforcement          | `src/contexts/useLayer.ts` — `isLayerLocked()`                                     | Checked by tool edits, temporary edits, `replaceLayerSource()`, `moveLayerAfter()`, and layer removal; PSD import and the Layers panel can set the full-lock boolean                       |
| History / undo            | `src/contexts/history-replay.ts` — `replayHistory()`                               | Layer insertion anchors replay with the creation action; the document-frame and selection arms remain per-action                                                                           |
| Durable property path     | `src/contexts/history-adapter.ts` — `LayerPropertyKey`                             | Explicit actions derive and validate `visible`, `name`, `opacity`, `blendMode`, and `locked` patches                                                                                       |
| Tablet touch panel        | `src/components/Mobile/MobileLayersDrawer.tsx`                                     | Tablet touch surface: new-layer-above-selection, confirmed delete, rename, move up/down, opacity, blend mode, and full lock; handheld phones are out of scope                              |
| Tests                     | `src/components/SidebarRight/__tests__/LayersTab*.test.tsx`, `e2e/layers*.spec.ts` | What each suite pins is in [§16](#16-test-coverage-that-exists)                                                                                                                            |

The panel today has **visibility, live thumbnails, opacity, blend mode, full lock, confirmed deletion of the selected layer, and a bottom New Layer/Delete action bar**. New layers are inserted directly above the selected layer and that placement is preserved by undo, redo, and durable history. The stack uses a midpoint order while one is representable; when precision is exhausted, equal order values are disambiguated by inserting immediately after the anchor in both history paths. The remaining requirements below distinguish actual model gaps from missing panel affordances. Two facts drive most of what follows:

<!-- `docs/TOOLS.md` is GENERATED by `npm run docs:tools`, and a test fails on drift, so
     its line numbers move on every regeneration. Cite its section headings instead: a
     heading survives every regeneration, a line number does not. The same is true of
     `docs/TOOLS-TOO-HARD.md`, which is hand-maintained and grows for the same reason. -->

1. **`Layer` is flat and untyped by kind.** There is no `parentId`, no `kind` discriminator on the
   layer itself, no `fillOpacity`, no `mask`, no `clipping`. Runtime `LayerSource` in
   `src/contexts/layer-types.ts` has exactly three kinds (`blank`, `image`, `tool`) and
   `LayerOperation` in the same file exactly two (three filter args, plus affine). This is not the
   same union as durable replay's `DurableLayerSource`, which distinguishes raster, vector, text,
   paint, blank, and legacy-tool sources. Photoshop's own taxonomy is Image, Adjustment, Fill, Type,
   Shape, Smart Object, Video, Background.
2. **A stroke is a layer.** `DrawToolArea` commits through `createLayerFromTool`, so a canvas with
   many brush strokes has many layers. `docs/TOOLS-TOO-HARD.md` §"Layer opacity, and the paint model"
   records that this is deliberate and expensive to reverse, and
   `docs/TOOLS.md` §Smudge Tool states the same consequence from the Smudge tool's side. **Every**
   panel requirement below has to survive that model: a user with a 60-row Layers panel is looking at
   60 strokes, not 60 objects.

---

## 2. Panel chrome

Photoshop's Layers panel is a tab group, a **single** filter row (the kind selector and its icons sit
on one line), a blend-mode/Opacity row, a lock/Fill row, the list itself, and a bottom action bar. In
that order. Each is specified below with its current status.

Adobe describes both the Opacity slider and the lock controls as sitting **above** the layer stack —
"the Opacity slider located near the top of the Layers panel", "the lock icon above your stack of
layers" — so nothing but the filter row separates the tab group from the list. **The one ordering
that has changed across versions is the blend row against the lock row:** a 2012 walkthrough puts
the locks above the blending section and a 2016 one puts the blend mode on top with the locks just
beneath it. The order above is the current one; treat the blend/lock relationship as
version-sensitive if a source disagrees with it.

### 2.1 The tab group — Layers, Channels, Paths

- `HAVE` (partially) — Two tabs, `History` and `Layers`, each a `PanelGroup` with its own roll-up
  and split ratio. Relocation drag is intentionally disabled by the operator requirement; in-dock
  tab reordering remains available.
- `GAP` — **Channels and Paths do not exist.** `PanelId` is the closed union
  `'history' | 'layers'` (`src/contexts/PanelLayout.tsx`). The omission is a recorded decision,
  not an oversight: the same file's `## Deliberately NOT modelled` note on **Panel tab GROUPS**
  calls the group a second axis of drag that "only pays off once a third panel exists".
- `OUT` — Building the tab group now, before either panel exists, is a layout change with no user
  visible consequence. **The requirement is that `PanelId` grows, not that the tabs are built first.**
  When Channels or Paths is built, the group is the correct model and the split is a one-line type
  change.
- The active tab is visually distinct from the inactive ones. Corroborating source only; no Adobe
  page specifies the rendering, and this is a rendering convention rather than a requirement.
- `HAVE` — `F7` shows or hides the Layers panel while History remains visible. When Layers is hidden,
  History fills the dock and the saved split ratio is retained for when Layers returns. The dock-wide
  collapse affordance (`data-testid="dock-collapse-toggle"`) and tablet-width auto-hide
  (`src/contexts/RightPanelVisibility.tsx` — `RightPanelVisibilityProvider()`) remain separate controls.

### 2.2 The filter row

One control: a filter-kind selector whose default is **`Kind`**, immediately below the tab strip. Adobe
principal designer Julieanne Kost enumerates the nine filter kinds as `Kind`, `Name`, `Effect`, `Mode`,
`Attribute`, `Color`, `Smart Object`, `Selected`, and `Artboard`. The taxonomy is therefore Adobe-sourced;
the separate icon glyphs and their ordering remain corroborated reconstruction rather than settled Adobe
truth.

- `GAP` — There is no filter state in the panel at all. `LayersTab.tsx` — `LayersTab()` — holds
  **seven** `useState` values (`draggedLayerId`, `dropTargetId`, `isOverBottom`,
  `editingLayerId`, `animatingLayerId`, `isShrinking`, `isExpanding`) and four `useRef`s
  (`listItemRefs`, `dragImageRef`, `dragImageNameRef`, `lockedRef`), all of it drag, rename and
  animation bookkeeping.
- **Requirement.** Filtering changes panel display only. It must never change what the document
  renders and must never change which layer is active.

### 2.3 The quick-filter icons (same row as the selector)

These are **not a second row**. They sit to the right of the `Kind` selector in
[§2.2](#22-the-filter-row) and are the same control: the number and meaning of the icons change with
the selected kind. When `Kind` is selected the row shows **six** controls, left to right — the
selector, five icons and the switch. The count and order rest on two third-party sources that agree;
**whether a separate magnifier glyph also sits in this row is `UNVERIFIED`**
([§21](#21-sources)) — build the six and treat a seventh as a question, not a defect.

| #   | Control                            | Filters for          |
| --- | ---------------------------------- | -------------------- |
| 1   | Filter for Pixel Layers            | Raster layers only   |
| 2   | Filter for Adjustment Layers       | Adjustment layers    |
| 3   | Filter for Type Layers             | Text layers          |
| 4   | Filter for Shape Layers            | Shape layers         |
| 5   | Filter for Smart Objects           | Smart objects        |
| 6   | **Turn layer filtering on or off** | The whole filter row |

The order is corroborated by two independent third-party sources that agree; the sixth control is
named by Adobe itself ("Use **Turn layer filtering on or off** to turn filtering on or off") and drawn
as a **light switch** — a rounded track with a circle, **red and raised when filtering is on, grey
and lowered when off** (Adobe principal designer Julieanne Kost, whose write-up is the only source
found that describes the glyph). The icons are multi-select toggles, and filtering is off by default.
Adobe's own older `Kind` list is five: "1. Pixel, 2. Adjustment, 3. Type, 4. Shape, 5. Smart
Objects." The current official Smart Object page instead documents five Smart Object link states:
library-linked, locally linked, out-of-date linked, missing linked, and embedded. **There is no
primary confirmation here of a video-layer filter icon**; do not treat its absence as a guaranteed
Photoshop rule without rechecking the live panel.

- `GAP` — none of the six exist. Corroborating only: no Adobe page enumerates this row.
- **The last control is the filter switch, not a transparency toggle.** This is a live trap: the
  switch sits at the far right of the row, and any switch-shaped glyph reads as a show-transparency
  toggle. The colour and position of the circle is what distinguishes them. A separate, real
  "clip thumbnails to pixel bounds" control exists — but it is in **Panel Options…**, and
  `Show Layer Bounds` is a **View-menu** item. Neither belongs on this row.

### 2.4 Blend mode and Opacity

Two controls on one row: an unlabelled blend-mode pop-up on the left (default **`Normal`**), and the
`Opacity:` field on the right (default **100%**), itself a pop-up slider with a drop-down of presets.

- `HAVE` — the panel blend-mode selector edits the active layer through the dedicated
  `SET_LAYER_BLEND_MODE_ACTION`. The selector lists the 16 Photoshop modes supported by this
  renderer and leaves unsupported imported canvas modes unchanged until the user chooses a supported
  mode. Background and full-locked layers cannot change blend mode.
- `PARTIAL` — an `Opacity:` pop-up slider writes the selected, unlocked layer from 0–100%. A completed
  gesture creates one titled `SET_LAYER_OPACITY_ACTION` history entry that is derived, append-validated,
  and replayable. The Adobe-documented preset drop-down is not included: its exact values are
  unverified. `Layer.opacity` (`src/contexts/layer-types.ts`) is also populated by PSD import
  (`src/contexts/psd-utils.ts` — `loadPsd()`) and defaults to `1` in `createLayerSource()`
  (`src/contexts/layer-utils.ts`).
- Group default is **`Pass Through`**, not `Normal` — "By default, the blending mode of a layer group
  is Pass Through, which means that the group has no blending properties of its own." (Adobe, primary)
- Adobe documents no preset list for the Opacity drop-down. **Unverified**: the exact preset values.

### 2.5 The lock row and Fill

A row labelled `Lock:` with **four** icons at the left, and the `Fill:` field at the right of the
**same row** (default **100%**). Fill shares the row with the locks and not with Opacity — see
[§2.4](#24-blend-mode-and-opacity) — and the label itself is `Lock:`. The four locks, in Photoshop's
order:

| #   | Lock                    | Adobe's words                                                                                                                                           | Glyph             |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| 1   | Lock Transparent Pixels | "Confines editing to the opaque portions of the layer. This option is equivalent to the Preserve Transparency option in earlier versions of Photoshop." | tiny checkerboard |
| 2   | Lock Image Pixels       | "Prevents modification of the layer's pixels using the painting tools."                                                                                 | paintbrush        |
| 3   | Lock Position           | "Prevents the layer's pixels from being moved."                                                                                                         | crossed arrows    |
| 4   | Lock All                | "Click the Lock All option in the Layers panel."                                                                                                        | padlock           |

Lock All is the full-layer lock represented by the single `locked` boolean `Layer` has today.
`loadPsd()` treats `transparencyProtected` or any truthy member of ag-psd's `protected` object as
that full lock and emits a warning, so it cannot preserve which protection scope was originally
set. This also includes ag-psd's `protected.artboards` field, which is not one of Photoshop's four
visible lock-row controls. `savePsd()` writes the boolean as `transparencyProtected: locked` and
`protected: { transparency: false, composite: locked, position: locked }`. The pinned
[`ag-psd@31.0.2` format guide](https://app.unpkg.com/ag-psd@31.0.2/files/README_PSD.md#layer)
defines `transparencyProtected: true` with `protected.transparency: false` as the canonical
"Lock All" representation. Therefore an app full lock round-trips, while a partial PSD lock
becomes full-layer-locked and its original scope cannot be recovered.
four flags in, one out, never the reverse.

The three partial locks are primary-sourced twice each (the `moving-stacking-locking-layers` help page
and the `unlock-layers` product page) — **both excerpt-only** ([§21](#21-sources)); the order is
corroborated by a third-party source that agrees.
Note that four visible controls do not imply four model fields: Adobe's UXP `Layer` class exposes
**five** lock booleans, so the UXP surface is a superset of this row.

- `PARTIAL` — the panel can apply and remove Photoshop's full lock through distinct
  `LOCK_LAYER_ACTION` and `UNLOCK_LAYER_ACTION` history entries. The locked state is shown beside the
  layer name, and tablet rows expose a 44px lock control. The desktop lock row displays all four
  Photoshop lock icons in order; the three partial-lock controls are disabled with an explanation
  because the model cannot represent those flags independently. The full-lock padlock occupies the
  fourth (rightmost) slot. PSD import collapses any such flag to full-layer-locked.
- `HAVE` — `Fill:` is a separate layer property on this row. A completed slider gesture records one titled `SET_LAYER_FILL_OPACITY_ACTION`; PSD leaf Fill values round-trip independently. The app has no layer effects yet, so rendered appearance currently uses the product of Opacity and Fill.
- The panel lock state renders **on the row** as a solid padlock when fully locked. Partial-lock and
  locked-group rendering remain unavailable because neither state exists in the flat layer model.
  (Adobe, primary)
- Photoshop's keyboard shortcut for lock/unlock is `Cmd+/` (macOS) or `Ctrl+/` (Windows). A bare `/`
  toggles the most recently applied lock. (Adobe primary for the first; Adobe Elements primary for
  the second, and corroborated third-party for desktop.)

### 2.6 The bottom action bar

**Seven** icons, in this order:

| #   | Control                            | Has a drop-down | Notes                                        |
| --- | ---------------------------------- | --------------- | -------------------------------------------- |
| 1   | Link layers                        | no              |                                              |
| 2   | Add a layer style (`fx`)           | **yes**         | Also the route to `Blending Options`         |
| 3   | Add layer mask                     | no              | Glyph: rectangle with a circle               |
| 4   | Create a new fill/adjustment layer | **yes**         | Glyph: circle split diagonally black/white   |
| 5   | Create a new group                 | no              | Glyph: folder                                |
| 6   | Create a new layer                 | no              | Drag a layer onto it to duplicate            |
| 7   | Delete layer                       | no              | Glyph: trash; drag a layer onto it to delete |

Two independent third-party sources enumerate this row and agree on all seven and on the order; Adobe
names controls 2 and 4 directly.

- `PARTIAL` — the desktop bar implements **Create a new layer** and **Delete layer**. The other five
  icons remain unavailable because their model-backed capabilities do not exist. The bottom trash
  control is the sole Delete button and can also receive a dragged layer.
- `HAVE` — New layers land **directly above** the selected layer. The selected-layer anchor is recorded
  in the single creation history entry, so undo, redo, and durable conversion preserve the same order.
  Creating inside a selected group is unavailable because the layer model has no groups.
- **Requirement.** `Alt`/`Option`-clicking New Layer or New Group opens the dialog;
  `Ctrl`/`Cmd`-clicking New Layer creates **below** the selected layer; `Shift`-clicking New Group
  groups the current selection. (Adobe, primary) The `Shift`-click is load-bearing, not a shortcut:
  **a plain click on the group button creates an EMPTY group** — no layer inside it. Only the
  Shift-click sweeps the current selection in.

### 2.7 The panel menu

A line-icon button in the panel's top-right corner. This app has **no** panel menu of any kind:
`PanelGroup`'s header contains a title span and a `headerAction` slot, and the only `headerAction`
wired in is the dock's collapse double-arrow (`SidebarRight.tsx` — `renderPanel()`).

Sourced menu items, grouped: `New Layer` · `New Group from Layers` · `Duplicate Layer` ·
`New Layer from Background` · `Background From Layer` · `Delete ▸ Layer` / `Delete Layer` /
`Delete Group` · `Delete ▸ Hidden Layers` · `Merge Down` · `Merge Linked` · `Merge Visible` ·
`Flatten Image` · `Lock Layers` · `Lock All Layers In Group` · `Select Linked Layers` · `Show Layers`
· `Hide Layers` · `Panel Options…`.

**`Duplicate Group` is a disputed label, not a second command.** Adobe documents one command —
"Select the layer **or layer group** to duplicate… Select **Layer > Duplicate Layer**" — while
tutorials and community reports say the item reads `Duplicate Group` when a group is selected.
**Model one duplicate command that accepts either.** Do not build two features out of a menu label.

- `GAP` — a complete panel menu. No source I found enumerates the whole flyout, so specify against
  Adobe's _commands_ first ([§21](#21-sources)) and decide which of them this menu carries
  afterwards. Two of those commands already have an implementation and no panel route: **Merge** is
  reachable only from the Move and Colors option bars (the `Merge all` button in
  `ToolbarsRight/Move/Reposition.tsx`, `handleMergeAll()` in `ToolbarsRight/Colors/Color.tsx`), and
  the `test('Merge all collapses the document to one layer and keeps the artwork')` case in
  `e2e/layers-panel.spec.ts` — which is filed _under this panel_ — reaches it by first selecting
  the `reposition` tool and then clicking that bar's `Merge all` button.
- **`Align` and `Distribute` are not flyout entries.** They are `Layer > Align` commands (Adobe,
  primary), also mirrored in the Move tool's options bar. `Group Layers` and `Ungroup Layers` are
  `Layer` menu commands too; `Ungroup Layers` additionally appears on a group's right-click menu.
  Adobe's own statement of the flyout's scope is "create a new or duplicate layer, work with a layer
  group, convert to a smart object, and add layer effects". `Copy CSS` and `Export Layers To Files`
  are context/File-menu items and are not panel-menu entries either.

### 2.8 Panel Options

`Panel Options…` opens a dialog carrying thumbnail **Size** (`Small` / `Medium` / `Large` / `None`),
thumbnail **Contents** (`Entire Document` / `Layer Bounds`), and three checkboxes: `Use Default Masks
on Fill Layers`, `Expand New Effects`, `Add "copy" to Copied Layers and Groups`.

Provenance is uneven and the spec has to say so: `Contents` and `Expand New Effects` are Adobe
primary; the other three items are third-party, one of them a 2014 walkthrough, and the third-party
claim for `Add "copy" to Copied Layers and Groups` is corroborated only by a 2025 user report.
**No primary source itemises the current dialog.** Adobe's current `/desktop/` guide dropped full
Panel Options coverage, so this list is the best-supported reconstruction, not an attested
enumeration. Checked and ruled out: there is no `Color` control, no `Hit Target` control, and no
`Extra Small` thumbnail size in Photoshop.

- `GAP` — no panel and no dialog. The **mechanism** a preference needs is already in the dock:
  `PanelLayout` persists to `localStorage` (`src/contexts/PanelLayout.tsx` — `readStoredLayout()` and
  `PanelLayoutProvider()`), which is
  exactly where a display preference belongs. What is missing is the dialog, and the rule that it
  must not travel through the document.
- **Requirement.** Panel display preferences are not document state. They must not enter
  `HistoryItem[]`, must not mark the document dirty, and must survive a document switch.

---

## 3. Layer row anatomy

Left to right, on a Photoshop layer row:

1. **Visibility eye** — leftmost column, before the thumbnail.
2. **Disclosure triangle** — indented right of the eye column, left of the thumbnail, for anything
   that has children: a group, or a layer with expandable Smart Filters/effects. Do not infer that
   every adjustment layer has child rows; Adobe's current panel documentation does not establish that.
3. **Thumbnail** — a live preview of the layer, checkerboard where empty, auto-updated as you edit.
   A `T` marker overlays thumbnails backed by retained Text-tool sources, following Photoshop's
   type-layer marker. The model still lacks a dedicated layer-kind discriminator; a Smart Object
   page icon remains unavailable.
4. **Mask thumbnails** — to the right of the layer thumbnail, linked by a chain icon.
5. **Name** — double-click to rename.
6. **`fx`** — to the right of the name, when a layer style is applied. Expandable so each effect is
   its own row.
7. **Padlock** — to the right of the name, when locked.

What this app renders today: eye, thumbnail, name, and a full-lock indicator when applicable. The
thumbnail uses `previewLayers.current[layer.id]?.layer ?? layer` and `LayerThumbnail`, which draws
through the same `drawLayerSource()` presentation path as the document. Eligible rows are draggable
as a whole, matching Photoshop; deletion is in the bottom action bar and applies to the selected
layer rather than adding a trash control to every row.

| Element        | Status    | Evidence                                                                                                                                                                                             |
| -------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eye            | `HAVE`    | `LayersTab.tsx` — the row's eye button (`aria-label` `Hide layer`); `toggleVisibility()` in `useLayer.ts`                                                                                            |
| Drag target    | `HAVE`    | The eligible row itself is the drag target; no separate drag-handle glyph is rendered                                                                                                                |
| Thumbnail      | `HAVE`    | Desktop and tablet use `LayerThumbnail`, a 48x32 checkerboard-backed preview from the live preview layer or committed layer through `drawLayerSource()`; row coverage is pinned in both test suites. |
| `T` badge      | `PARTIAL` | `LayerThumbnail` marks retained Text-tool thumbnails; dedicated type metadata and a Smart Object icon are unavailable. See `docs/TOOLS.md` §Horizontal Type Tool                                     |
| Disclosure     | `GAP`     | No layer has children to disclose                                                                                                                                                                    |
| Name           | `HAVE`    | `LayersTab.tsx` — double-click the `layer-name` span to rename; see [§7](#7-rename)                                                                                                                  |
| Delete         | `HAVE`    | The bottom action bar deletes the selected layer after confirmation; individual rows have no delete button                                                                                           |
| `fx`           | `GAP`     | `Layer.operations` (`layer-types.ts` — `LayerOperation`) holds three filter args plus affine, not layer styles                                                                                       |
| Full-lock mark | `PARTIAL` | The UI can apply the full lock and shows its padlock state; separate partial-lock flags remain unmodeled                                                                                             |

The desktop and tablet previews are **row previews**, not a second document compositor. `LayerThumbnail` calls
`drawLayerSource()` for the chosen layer presentation; it does not call `drawLayer()` and therefore
does not independently apply the layer's opacity/blend composition against neighboring rows. During
an in-flight `tempUpdateLayer()` preview, the ref can change without a store update or a React render,
so this document must not promise that thumbnails repaint for every pointer sample. The committed
layer preview is the supported contract today.

`MobileLayersDrawer` uses the same `LayerThumbnail` without touch-reorder capture, preserving native
drawer scrolling while bringing tablet rows into thumbnail parity with desktop.

Adobe updates visible layer thumbnails as the document changes and Panel Options can reduce their size
or choose `None`. The clone currently exposes neither preference. `Option`/`Alt`-clicking an eye to
temporarily isolate one layer is also an Adobe panel behavior; the clone's eye button only toggles the
clicked layer.

- `PARTIAL` — the active row. Photoshop distinguishes the **active** layer (the one edits apply to)
  from merely-**selected** layers: "Some actions, like painting or tonal adjustments, **apply only to
  the active layer**, while others, such as moving, aligning, or transforming, can involve multiple
  layers." (Adobe, primary) This app has a single `activeLayerId` and no multi-selection at all, so
  "selected" and "active" are the same set of size one.
- `OUT` — the four-corner bounding box seen around the active text layer in a Photoshop screenshot.
  **No source documents a bounding box in the panel row**; Adobe documents transform borders in the
  _document window_. Do not specify it as panel chrome.
- `UNVERIFIED` — the _italic_ rendering of a Background layer's name. **Unresolved, and left unresolved
  deliberately.** No Adobe page and no third-party source describes any special typeface for a layer
  name; the only documented visual distinction is the padlock at the right of the name, and the
  Background row is otherwise drawn like any other. Settling it takes one look at a live Photoshop,
  not more searching.
- `GAP` — layer color labels. Right-clicking a layer offers a color, and the label renders as a thin
  bar on the row. The New Layer / New Group dialogs expose the same `Color` field. Third-party only;
  the exact palette and the bar's geometry are unverified.

---

## 4. Groups

- A group row is a **folder icon with a disclosure triangle to its left**, and its children are
  **indented** beneath it. (Adobe primary for the triangle; the folder glyph is corroborated.)
- **Groups are closed when created.** A newly grouped set of layers is nested away behind a
  right-pointing disclosure triangle. (Third-party, but consistent across three sources including one
  published 2022 and one set of 2023 screenshots, and corroborated behaviourally: a recorded action
  that groups layers replays with the group collapsed.)
- A group created from the bottom-bar folder button is **empty** — see
  [§2.6](#26-the-bottom-action-bar).
- Dragging a layer into a closed group inserts it at the top of that group. Groups can also receive
  masks and adjustment layers whose effects target the group or its contents.
- A group has **Opacity and Blend Mode but not Fill** — "(If you selected a group, only Opacity is
  available.)" (Adobe, primary)
- A group's default blend mode is **`Pass Through`**, and choosing anything else flattens the group
  composite first, which changes how adjustment layers and blend modes _inside_ the group interact
  with layers _outside_ it. (Adobe, primary)
- A group can be locked as a unit, and its members then show a **greyed** padlock. (Adobe, primary)
- `Alt`/`Option`-click the triangle to recurse into nested groups; right-click it for
  `Open This Group`. (Adobe, primary)
- Deleting a group offers `Group Only` or `Group and Contents`. (Third-party.)

- `GAP` — everything. `Layer` has no parent reference (`src/contexts/layer-types.ts` — the `Layer`
  record), `LayerSource` has no group kind, and PSD import **flattens groups with a warning**:
  "Group flattened to leaf layers; group isolation, blending and opacity fidelity are not preserved."
  (`src/contexts/psd-utils.ts` — `loadPsd()`).
- **This is the largest single gap in the panel** and it is not a UI gap. Nesting changes the meaning
  of `order`, of every render pass, of selection, of delete, of drag-to-reorder, and of the durable
  document. It is sequenced **eighth** in [§17](#17-priorities), not last, and only because §17's
  bottom-action-bar row is narrowed to new-layer and delete; drop that button and group nesting goes
  last, as the rest of this section argues.

---

## 5. Selection

Photoshop's model, in Adobe's words:

- **Single**: click the layer.
- **Contiguous range**: "Select the first layer, then Shift+select the last layer."
- **Non-contiguous**: "Ctrl+select (Windows) or Command+select (macOS) each layer in the panel."
- **All**: `Select > All Layers`.
- **Similar**: `Select > Similar Layers` selects layers matching the active layer's kind.
- Clicking a **thumbnail** selects the layer's non-transparent pixels; clicking the row selects the
  layer itself. These are distinct gestures and must not collapse into one hit target.

(Adobe, primary — the `select-layers` help page, corroborated by the `ps-layers-basics` learn page.)

- **THE NAME COLLISION IS A TRAP. Read this before adding anything.**
  `StoreData` already holds `selections: Selection[]` and `activeSelectionId: string | null`
  (the two `StoreData` fields in `src/contexts/StoreContext.tsx`) — and those are **marquee**
  selections, not layers. They
  are history-bearing: `appendSelectionClear()` and `commitSelection()` in `useSelectionHistory.ts`
  write `previousSelectionState` /
  `nextSelectionState` entries for them, `history-model.ts` carries a durable `set-selection`
  operation with `before`/`after` snapshots, and `selection-baseline.ts` — `deriveSelectionBaseline()`
  — reconstructs them by
  scanning the timeline. **Do not add `LayerId`s to `selections`, and do not reuse
  `activeSelectionId` for the active layer.** That would retype a structure three subsystems assume
  holds `Selection` geometry, and it would corrupt replay.
- `PARTIAL` — the **layer** selection. The panel has `activeLayerId: LayerId | null` and no layer set.
  A row click calls `selectLayer()` rather than only setting the id: when the selected layer's tool
  matches the current tool it hydrates `toolArgs`, and a text source enters text editing through
  `textLayerEditTarget()` / `beginTextLayerEdit()`. The test
  `it('hydrates a selected text layer into canvas space for re-entry')` pins that behavior.
- **Requirement.** The store must be able to hold layer _selected_ (a set) and layer _active_ (one
  member of it) **separately**, or multi-select cannot be added without renaming every consumer of
  `activeLayerId`. Name the new fields so they cannot be confused with the two above —
  `selectedLayerIds` / `activeLayerId`, never `selections` / `activeSelectionId`.
- `docs/TOOLS.md` §Move Tool already tells the Move tool that "Click a layer in the canvas or the
  Layers panel to add it to the current selection" — and that tool's overall verdict is `partial`
  (same section). The panel is the blocker, not the Move tool.

---

## 6. Reorder

- **Drag up or down** to change layer order; a **drop-target insertion bar** appears between rows
  during the drag. (Adobe primary for the drag; the insertion bar is corroborated.)
- Four arrange commands, with shortcuts: `Bring to Front` `Shift+Cmd+]` / `Shift+Ctrl+]`,
  `Bring Forward` `Cmd+]` / `Ctrl+]`, `Send Backward` `Cmd+[` / `Ctrl+[`, `Send to Back`
  `Shift+Cmd+[` / `Shift+Ctrl+[`. (Adobe primary for the commands; the desktop shortcut keys are
  corroborated, with one documented disagreement — the Photoshop _web_ table uses `Alt` where the
  desktop uses `Shift`. **Desktop is `Shift`.**)
- **Requirement.** A new layer lands above the selected layer. A **locked** layer with **Lock
  Position** cannot be dragged to a different stacking position — the position lock covers the stack
  order, not only the canvas. (Third-party; consistent with [§9](#9-the-layer-model-the-panel-requires),
  which records that Lock All and Lock Position cannot share a boolean.)
- **Requirement.** The **Background** layer cannot be reordered at all.

- `HAVE` — drag-to-reorder with an insertion indicator, a refusal to drop on the row directly above
  the dragged row, and a bottom drop zone (both in `LayersTab.tsx` — the draggable row `<div>` and
  the `isOverBottom` drop zone). Pinned by the `describe('LayersTab drag and drop guards')` block in
  `LayersTab.test.tsx` and by the `test('layers change order and are deleted sequentially')` case in
  `e2e/layers.spec.ts`.
- `HAVE` — the four arrange commands and shortcuts. They are exposed from the Layers action bar's
  `Arrange layer` disclosure and are bound through `AppKeyboardShortcuts.tsx`.
  `docs/TOOLS.md` §Rectangle Tool and six sibling shape-tool sections (Ellipse, Line, Triangle,
  Polygon, Custom Shape and the Shape group)
  already record `Path Arrangement` (bring to front / forward / send backward / back) as `missing` on
  every shape tool's bar. Those rows are correct and stay as they are: the command belongs to the
  panel, and this is the panel's requirement to satisfy.
- **Requirement.** Reorder is one history entry and one undo step. `HAVE` today —
  `e2e/layers-panel.spec.ts` and `src/contexts/__tests__/StoreContext.reorder.test.tsx` both pin it.
  `HANDOFF.md` §15 records the one real defect in that path: a self-anchored move
  is refused by `reorderOrderAfterIntent`, and a **dangling-anchor reorder still records a
  `REORDER_ACTION` entry that no-ops**.

---

## 7. Rename

- **Double-click the name**, type, press **Enter (Windows) / Return (macOS)**. Also `Layer > Rename
Layer`. (Adobe, primary, twice.)
- **The precision requirement**: double-clicking _on the name text_ renames. Adobe documents Layer
  Style for a double-click outside both the name and thumbnail ("Access the Layer Style dialog by
  double-clicking a layer (outside the layer name or thumbnail)"). [§9](#9-the-layer-model-the-panel-requires)
  marks layer styles `GAP`, so other row regions must not claim that gesture until the dialog exists.
  In this app, double-clicking a text-layer thumbnail continues to open text editing.
- Tab / Shift-Tab walk the rename edit box down and up through the layers. (Third-party.)

- `HAVE` — double-clicking the `layer-name` span enters `contentEditable`, with the current name
  focused and selected. A single click selects the row without entering rename mode. Blur and Enter
  commit (`onBlur` / `onKeyDown`); Escape restores the stored name (`onKeyDown`); a blank or
  whitespace-only name is refused **and the previous label written back** (`handleNameChange()`).
  A single touch selects the row; touch/pen rename also requires the documented double-click
  gesture. The tablet drawer keeps its separate explicit Rename button.
  That
  last clause was a real defect — a refused rename used to leave a nameless layer on screen, because
  the span stops being `contentEditable` and React no longer owns its text — and it is now pinned as
  fixed by the `it('restores the previous label in the row when a blank rename is rejected')` case in
  `LayersTab.test.tsx`, a plain `it`, with the write-back explained in the comment above
  it against the two current code sites. Pinned in full by the `describe('LayersTab inline rename')`
  block in `LayersTab.test.tsx` and by the `test('renaming a layer commits the new name when Enter is
pressed')` and `test('abandoning a rename with Escape keeps the original name')` cases in
  `e2e/layers-panel.spec.ts`.
- `HAVE` — name double-click stops at the name span and cannot also trigger text editing; other row
  regions have no double-click action until the Layer Style dialog exists.
- `GAP` — Tab / Shift-Tab navigation between rows during a rename.
- **Locator trap, load-bearing.** A layer row's `title` is `"Drag to reorder"` (the row `<div>` in
  `LayersTab.tsx`) and `page.getByTitle` matches on **substring**. That string is a locator used
  verbatim by **eight e2e call sites across five files** — the file-local `layerRows` locator in
  `e2e/layers.spec.ts`, which each of that file's two `test()` cases declares for itself and so
  counts twice, the `test('a tool shortcut is ignored while a layer name is being edited')`
  case in `e2e/keyboard-shortcuts.spec.ts`, the `test('committing a draft adds a text layer to the
layers panel')`, `test('committed text reaches the canvas as foreground pixels inside the dragged
rectangle')` and `test('Clear discards the draft without committing a layer')` cases in
  `e2e/text-tool.spec.ts`, the file-local `layerRows` locator in `e2e/layers-panel.spec.ts`, and the
  file-local `openWorkspace` helper in `e2e/erase-fill-eyedropper.spec.ts` — and by three unit files
  (the `getLayerDivs()`, `getRow()` and `getRowByName()` helpers in `LayersTab.test.tsx`,
  `LayersTab.dispatch.test.tsx` and `LayersTab.store.test.tsx`).
  `PanelGroup`'s header `title` is written around it deliberately (the `PanelGroupProps` `title` doc
  comment in `src/components/SidebarRight/PanelGroup.tsx`). **Any work on the row that
  adds, removes or rewords that `title` silently repoints every one of those locators at a different
  element.** Keep it.

> The tally "five e2e specs and three unit tests" — stated in that `PanelGroupProps.title` doc
> comment and in
> `HANDOFF.md` §83 — counts **files**, and it is right on that reading. It reads as a count of call
> sites and is short by three: `getByTitle('Drag to reorder')` has eight call sites across five
> files.
> Anyone auditing this trap should count sites, not files.

---

## 8. Delete

Adobe distinguishes three paths, in Adobe's words: "To delete with a **confirmation message**, click
the **Delete icon**. Alternatively, choose **Layer > Delete > Layer** or Delete Layer or Delete Group
from the Layers panel menu. To delete the layer or group **without confirmation**, drag it to the
**Delete icon**, **Alt-click** (Windows) or **Option-click** (macOS) the **Delete icon**, or **press
the Delete key**." (Adobe, primary; corroborated by the Elements shortcut page and the
`ps-layers-basics` learn page.)

> Adobe's own legacy help page writes `Layers > Delete > Layer` in that sentence while writing
> `Layer > Merge Down` and `Layer > Flatten Image` on the same page. The singular is correct; the
> plural is a typo in Adobe's text. Do not copy the plural into this app's menu.

- `HAVE` — the action-bar Delete click confirms before removing the selected layer; there is no
  per-row delete button. Desktop Alt/Option-click skips confirmation; dragging a layer to the
  action-bar trash also removes it immediately. The tablet drawer uses its active-layer delete
  control and the same confirmation dialog, and suspends its own modal
  semantics while that dialog is open. If the requested layer changes or disappears before
  confirmation, the stale request closes without deleting a different layer. Removal is available on a **bedrock**
  layer, which the `it('keeps the action-bar delete control available for a selected bedrock layer')` case in
  `LayersTab.test.tsx` pins as intended. Honouring the backing layer's movement refusal does not
  remove its delete control; it is not a Photoshop Background layer.
- `GAP` — the `Delete` key as a panel-level shortcut.
- `GAP` — `Delete ▸ Hidden Layers`.

---

## 9. The layer model the panel requires

Every panel requirement in this document reduces to a field. This is the table to implement against.

| Photoshop concept | `Layer` field today                   | Status    | Consequence of the gap                                                                                                                                                                         |
| ----------------- | ------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backing image     | `isBedrock`                           | `HAVE`    | Tool areas refuse edits and the desktop panel refuses drag-reordering — [§12](#12-the-background-layer)                                                                                        |
| Background layer  | none                                  | `GAP`     | Not the same thing as `isBedrock`, which is the document's backing image                                                                                                                       |
| Layer selection   | `selectedLayerIds` (proposed)         | `GAP`     | Singular only. **Must not reuse `selections`** — [§5](#5-selection)                                                                                                                            |
| Visibility        | `visible: boolean`                    | `HAVE`    | —                                                                                                                                                                                              |
| Opacity           | `opacity: number`                     | `PARTIAL` | Desktop and tablet panels edit the field and replay `SET_LAYER_OPACITY_ACTION`; Photoshop's layer-kind rules remain absent                                                                     |
| Fill opacity      | `fillOpacity: number`                 | `PARTIAL` | Opacity and Fill are independently stored, replayed, rendered and PSD round-tripped; layer effects are not supported, so their visual distinction is not yet observable                        |
| Blend mode        | `blendMode: GlobalCompositeOperation` | `PARTIAL` | Desktop and tablet selectors write one of 16 supported Photoshop modes; unsupported values fall back to `source-over` on import (`psd-utils.ts` — `loadPsd()`)                                 |
| Full lock         | `locked: boolean`                     | `PARTIAL` | Panel Lock All is replayable; PSD import still collapses Photoshop's four protection flags into one (`psd-utils.ts` — `loadPsd()`)                                                             |
| Partial locks (3) | none                                  | `GAP`     | Lock All and Lock Position are not the same rule and cannot share a boolean                                                                                                                    |
| Layer kind        | `source?.kind` (3-way union)          | `PARTIAL` | Distinguishes blank/image/tool sources, not Photoshop's type, shape, adjustment, fill, Smart Object, group, or Background kinds. The `T` marker is inferred from retained Text-tool arguments. |
| Group parent      | none                                  | `GAP`     | No nesting, no group opacity, no `Pass Through`                                                                                                                                                |
| Mask              | none                                  | `GAP`     | Import warns it is unsupported (`psd-utils.ts` — `loadPsd()`, one arm of a 16-key loop)                                                                                                        |
| Clipping          | none                                  | `GAP`     | Import warns it is unsupported (`psd-utils.ts` — `loadPsd()`)                                                                                                                                  |
| Linked layers     | none                                  | `GAP`     | —                                                                                                                                                                                              |
| Layer styles      | `operations` (filters + affine)       | `GAP`     | Not layer styles. A filter is not an effect; they share a menu, nothing else                                                                                                                   |
| Smart Object      | none                                  | `GAP`     | Import degrades to a raster preview (`psd-utils.ts` — `loadPsd()`)                                                                                                                             |
| Color label       | none                                  | `GAP`     | —                                                                                                                                                                                              |
| Blend If          | none                                  | `GAP`     | Import warns it is unsupported (`psd-utils.ts` — `loadPsd()`)                                                                                                                                  |
| Video layer       | none                                  | `OUT`     | Not a browser-canvas capability; see [§19](#19-platform-constraints)                                                                                                                           |

### 9.1 Opacity and Fill are not the same field

Adobe, **excerpt only** ([§21](#21-sources)): "A layer's overall opacity determines to what degree it obscures or reveals the layer beneath
it … In addition to overall opacity, which affects layer styles and blending modes applied to a layer,
you can specify fill opacity. **Fill opacity affects only pixels, shapes, or text on a layer without
affecting the opacity of layer effects such as drop shadows.**" (Adobe, primary.)

"**You cannot change the opacity of a background layer or a locked layer.**" (Adobe, primary.)

- **The rule for implementation: keep `opacity` and `fillOpacity` separate.** Photoshop's two fields
  differ in whether layer effects are also faded. The app now records each property in its own
  runtime/durable field and action; leaf PSD import/export retains both fields. The renderer multiplies
  them because this app does not support layer effects yet. When effects arrive, Opacity must affect
  both layer pixels and effects while Fill affects layer pixels alone.
- PSD groups are flattened. A group's Opacity and Fill are combined into the inherited child Opacity,
  and import warns about the lost group isolation/opacity fidelity. Leaf Fill remains separate.

---

### 9.2 Layer editability and rasterization gates

The Layers panel must describe whether the active layer accepts a pixel edit; a thumbnail alone does
not make every row paintable. Adobe's rules are type-specific:

| Photoshop layer or protection | Direct pixel paint/filter operation                                                                                                                                                       | Photoshop path                                                                                                         | Clone status and documentation rule                                                                                                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Type layer                    | Raster-only filters and many pixel writers cannot edit the live text directly. **Current Photoshop's Brush exception creates a new transparent layer instead of prompting to rasterize.** | Rasterize the type only when the chosen operation requires it; rasterization makes the text no longer editable as text | `PARTIAL`: `textLayerEditTarget()` preserves editable text sources, while presentation is rasterized. Do not claim the clone enforces Photoshop's warning, new-layer Brush exception, or rasterize command. |
| Shape layer                   | Vector shape content is not a pixel layer for pixel-only edits. The current Brush exception creates a new transparent layer rather than rasterizing the shape.                            | Rasterize the shape for operations that require pixels; otherwise edit its vector fill, stroke, or path                | `PARTIAL`: shape tool output is retained as a tool source and rendered to pixels; there is no Photoshop shape-layer kind or rasterize command.                                                              |
| Smart Object                  | The embedded object is edited through its contents or Smart Filters; direct pixel editing of the object layer requires rasterizing it                                                     | Double-click the thumbnail to edit contents, use a Smart Filter, or rasterize the object                               | `GAP` on import fidelity: `loadPsd()` warns that placed layers become raster previews and object data is not preserved. Never call an imported preview a Smart Object.                                      |
| Adjustment or fill layer      | It is not a paintable pixel layer; target the layer's properties or its mask instead                                                                                                      | Create or edit the adjustment/fill layer and paint black, white, or gray on its mask for localized coverage            | `GAP`: the model has no adjustment, fill, or mask kind. Route this to the model work rather than inventing paint behavior in the panel.                                                                     |
| Lock Image Pixels             | Painting tools cannot modify pixels                                                                                                                                                       | Toggle the image-pixel lock in the Layers panel                                                                        | `PARTIAL`: Lock All prevents layer edits, but a separate image-pixel lock is not modeled.                                                                                                                   |
| Lock Transparent Pixels       | Paint is confined to existing opaque pixels                                                                                                                                               | Toggle the transparent-pixel lock                                                                                      | `GAP`: there is no transparency-lock field or control.                                                                                                                                                      |
| Lock Position                 | Pixels cannot be moved or reordered                                                                                                                                                       | Toggle the position lock                                                                                               | `GAP`: position protection is not represented separately from full lock.                                                                                                                                    |
| Layer mask                    | Paint black, white, or gray on the mask to hide, reveal, or partially reveal pixels without rasterizing the underlying layer                                                              | Select the mask thumbnail before painting; rasterizing the vector mask is a separate destructive conversion            | `GAP`: masks and mask thumbnails are not modeled.                                                                                                                                                           |
| Vector mask                   | A path mask is not a paint surface; rasterize the vector mask when pixelwise mask editing is required                                                                                     | Use `Layer > Rasterize > Vector Mask`                                                                                  | `GAP`: no vector-mask or raster-mask kind exists.                                                                                                                                                           |
| Linked layers                 | Linking constrains move/transform relationships; it does not independently prohibit painting, which targets the active layer                                                              | Link or unlink from the Layers panel                                                                                   | `GAP`: no linked-layer set exists. Do not confuse this with linked Smart Object source data.                                                                                                                |
| Background layer              | Position, opacity, and masks are restricted; convert it before ordinary layer edits                                                                                                       | Use `Layer from Background`                                                                                            | `PARTIAL`: `isBedrock` blocks several tool edits and reorder, but is deliberately not a Photoshop Background-layer kind; see [§12](#12-the-background-layer).                                               |

These distinctions are not optional explanatory detail. A future Layers-panel row needs a kind and
protection state before it can safely expose paint, mask, opacity, blend, or conversion controls. The
panel must disable or route an operation according to the selected layer's state; it must not offer a
button that silently rasterizes, silently edits a different layer, or silently discards editable text
or Smart Object data. A control that is not implemented is `GAP`, not permission to describe the
Photoshop operation as available.

The current clone has an important narrower behavior: ordinary paint gestures create their own tool
layers rather than painting into the selected layer. Raster processors can also silently bake a
processed canvas into a special layer, while retained filter operations do not apply Photoshop's
kind-specific refusal checks. That is an app architecture fact, not Photoshop parity. Documentation
for a future direct-paint feature must state the target layer, the Brush-new-layer exception, and the
rasterization gate explicitly, and must add history/replay coverage for both the refusal and the accepted
path.

Adobe sources: [Edit text in Photoshop](https://helpx.adobe.com/photoshop/using/editing-text.html),
[Painting tools](https://helpx.adobe.com/photoshop/using/painting-tools.html),
[Rasterize type and shape layers](https://www.adobe.com/learn/photoshop/web/rasterize-type-shape-layer),
[Rasterize Smart Objects](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/rasterize-smart-objects.html),
[Adjustment and fill layers overview](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/color-adjustment-fill-layers/adjustment-and-fill-layers-overview.html),
[Create embedded Smart Objects](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/create-embedded-smart-objects.html),
[Work with adjustment layers](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/color-adjustment-fill-layers/work-with-adjustment-and-fill-layers.html),
[Add and edit layer masks](https://helpx.adobe.com/photoshop/desktop/create-masks/layer-masks/add-layer-masks.html),
[Link and unlink layers](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/transform-manipulate-layers/link-and-unlink-layers.html),
and [Move, stack, and lock layers](https://helpx.adobe.com/photoshop/using/moving-stacking-locking-layers.html).

---

## 10. History and undo

This app's architecture decides what a panel requirement costs, so the rules are stated here rather
than repeated in every section.

- `HistoryItem[]` is the **production replay authority** (`AGENTS.md`, "Architecture status"). The
  durable document is shadow-only. A panel requirement that adds a document-visible property must
  therefore land in **both** `history-replay.ts` and the durable adapter, or the property will change
  on commit and not revert.
- **Every property write goes through `updateLayer(id, patch, actionName)`
  (`src/contexts/useLayer.ts` — `updateLayer()`)**, and that function plans a durable append **only**
  when `isSetLayerPropertiesAction(actionName)` is true. The whitelist is
  `LAYER_PROPERTY_BY_ACTION` (`src/contexts/history-adapter.ts`) and its key type is the
  closed set `LayerPropertyKey = 'visible' | 'name' | 'opacity' | 'blendMode' | 'locked'`.
- `DurableLayerPropertyPatch` admits `opacity`, `locked`, `blendMode` and `pos`
  (`src/contexts/history-model.ts`). A property is supported only when its dedicated action has an
  explicit branch in `LAYER_PROPERTY_BY_ACTION`, its derivation and append validation, legacy replay,
  and a History title. The panel supports `'visible' | 'name' | 'opacity' | 'blendMode' | 'locked'`;
  `pos` remains reserved for geometry actions.
- `LAYER_TRANSPARENCY_ACTION` already exists in `src/util/constants.ts`, carrying the comment
  `// todo this is not triggered not recorded nor replayed yet`. It is a placeholder, not a
  half-implementation.
- The opacity path is the worked example: use its dedicated action, rather than `TOOL_ACTION`, and
  keep durable derivation, append validation, legacy replay, and the History title in agreement.

**Requirements.**

- Every document-visible property the panel can change is **one** history entry per user gesture, with
  a **titled** entry, and it **replays**.
- A gesture that fires many steps (a slider drag, a spin control) commits **once**, on release. This
  prevents one user gesture from creating a trail of intermediate history entries.
- Selection of the active layer is **not** a history entry. `HAVE` — `SET_ACTIVE_LAYER`
  (`useLayer.ts` — `setActiveLayer()`) dispatches no history item.
- Panel **display** state — filter kind, thumbnail size, expanded groups, which tab is open — is
  **never** a history entry and never marks the document dirty.

---

## 11. What the panel must not do

- It must not change what the document renders **as a side effect of showing** a control: a control is
  inert until used. Used, the row-level actions that do change the composite are **hide, reorder and
  delete** — and each is already, or must be, exactly **one** history entry.
- It must not be the only route to a capability that belongs elsewhere. **Merge is the live example,
  and it is a warning rather than a rule**: `mergeAllLayers()` (`src/contexts/useLayer.ts`) is
  reachable only from the **Move** tool's options bar (its `Merge all` button in
  `src/components/ToolbarsRight/Move/Reposition.tsx`) and the Colors bar (`handleMergeAll()` in
  `src/components/ToolbarsRight/Colors/Color.tsx`) — never from the History panel, and never
  from the Layers panel. So a capability Photoshop puts in the Layers panel menu is currently
  unreachable from the panel it belongs to, and reachable from two tool bars it does not. See
  [§2.7](#27-the-panel-menu).
- It must not introduce a control Photoshop does not have, and it must not relabel a Photoshop
  control. `docs/PHOTOSHOP-UX.md` §"Open violations" is the same rule applied to the rail.
- It must not make a locked layer editable, and it must not make a Background layer movable, opacity-
  less or maskable — the lock is data, not a disabled attribute. **Two of these are already `HAVE`,
  and one of them is `HAVE` in the canvas and `GAP` in this panel:**
  - must not make a **locked** layer editable — `HAVE` on the canvas (`isLayerLocked()` in
    `useLayer.ts`, checked from `updateLayerByTool()` and `tempUpdateLayer()`).
  - must not make a **Background** layer movable — `HAVE` on the canvas
    (`getMoveTarget()` and `handlePointerDown()` in `MoveToolArea.tsx`, the `handlePointerDown`
    bedrock guard in `useRect.ts`) and **`GAP` in this panel** (see
    [§12](#12-the-background-layer)).
  - opacity-less and maskable — `GAP`, both, and both are model gaps ([§9](#9-the-layer-model-the-panel-requires)).

---

## 12. The Background layer

- "You **can't change a background layer's position in the stacking order**, it **can't have a
  mask**, and it's **always opaque**." (Adobe training text, verbatim; corroborated.)
- "the bottom layer automatically becomes the background layer, and it's **partially locked so you
  can't alter its opacity or position in your stacking order**." (Adobe, primary.)
- "You **cannot change the opacity of a background layer or a locked layer.**" (Adobe, primary.)
- Converted by **double-clicking it** and choosing `Layer from Background`; also `Layer > New > Layer
From Background`, or clicking its padlock. (Adobe, primary.)
- A document holds **at most one**, always at the bottom.
- As of Photoshop 24.2 a Background layer **rejects** a blend-mode assignment instead of silently
  converting itself into a regular layer. (Adobe UXP `Layer` reference, primary — a real behaviour
  change, and the kind a clone that predates it gets wrong by accident.)

- **`GAP` — the app has no Background layer, and it should not claim that `isBedrock` is one.**
  `isBedrock` is the document's **backing image**, not Photoshop's Background layer. **There are two
  fields of that name and they do not always agree**, which is the part worth knowing before touching
  anything:
  - The **layer** field (`Layer.isBedrock`) is `true` for a new blank document
    (`src/App.tsx` — `DEFAULT_BLANK_IMAGE`) and an opened image file (`src/hooks/useApp.ts` —
    `setImageFromUpload()`). The tablet drawer's `New Layer` action creates an ordinary blank layer
    and does not set `isBedrock`.
  - The **source** field (`LayerSource.isBedrock`) is what `psd-utils.ts` — `loadPsd()` — sets: PSD
    import
    marks every layer it reads `false`, and the flattened composite carries `false` on the
    layer but **`true` on its source**.
  - `sourceToRuntimeLayer()` in `history-adapter.ts` derives the layer field back from the source on
    durable replay
    (`isBedrock: !!source.isBedrock`). **So a PSD composite can come back as a bedrock layer after a
    round trip when it was not one at runtime.** That divergence is real, it is not what this spec
    set out to fix, and it is recorded here so nobody "corrects" the import to `false` and changes
    durable behaviour.
- `HAVE` — the flag is enforced at **thirteen** production sites, so this is not an unenforced field:
  four guards in `MoveToolArea.tsx` (`activeLayerRect`, the selected-layer effect,
  `getMoveTarget()` and `updateHover()` — a press on a bedrock layer is refused and the
  selection
  cleared), the `handlePointerDown` bedrock guard in `useRect.ts`, `handlePointerDown()` in
  `FillToolArea.tsx`, and `isEnabled` in `EraserToolArea.tsx`,
  `isEnabled` in `SmudgeToolArea.tsx`, `isEnabled` in `CloneStampToolArea.tsx`, `enabled` in
  `BurnToolArea.tsx`, `isEnabled` in `GradientToolArea.tsx`, `enabled` in `DodgeToolArea.tsx`, and
  `enabled` in `SpongeToolArea.tsx`, each disabling itself on a bedrock layer.
- **`HAVE` — the desktop panel refuses to drag or reorder a bedrock row, matching the canvas's
  refusal to move the backing layer.** The row remains selectable and removable; `isBedrock` is not
  a Photoshop Background-layer model.
  `src/components/SidebarRight/LayersTab.tsx` uses `isBedrock`, through
  `canConvertBackgroundLayer()` (`src/hooks/raster-command-refusal.ts`), for the
  `canConvertBackground` gate on the `Layer from Background` control, and now guards drag start and reorder gestures for bedrock
  rows. The delete control remains available by design; the panel does not treat the backing image
  as a Photoshop Background layer.
- `HAVE` — the desktop panel exposes `convertBedrockLayer()` for a visible bedrock record, with or
  without layers above it, and records the conversion through the existing history boundary; the
  layer keeps its place at the bottom. The tonal paint tools still refuse the backing layer until
  that explicit action is taken.
- `HAVE` — Invert, Curves and the Filter Gallery edit the backing layer in place, as Photoshop
  edits a Background layer (operator decision of 2026-12-11, `HISTORY-MIGRATION.md` "Operator
  rulings"). Each apply is one `TOOL_ACTION` on that layer: it keeps its id, its row at the bottom
  and its `isBedrock` flag, this panel still offers `Layer from Background` for it, and undo and redo replay the edit on top of the opened or blank source. The edit does
  not loosen the layer's other protections: it still cannot be dragged, reordered, moved, locked,
  or given another opacity, fill opacity or blend mode (the `isBedrock` guards in `useLayer.ts` and
  above). The three commands still refuse, and say why, a layer locked with this panel's lock,
  another tool's pending preview, a layer above the 25,000,000-pixel staging limit (16,777,216 inside a selection), and a commit
  the layer store refused: beside a disabled Apply in the Curves and Filter Gallery options bars,
  under the disabled `Image ▸ Adjustments ▸ Invert` item, and in the footer for `Ctrl+I`
  (`src/hooks/raster-command-refusal.ts`).
- `GAP` — there is no `isBackground` concept or Photoshop Background-layer opacity rule, and
  multi-layer conversion remains intentionally refused.

---

## 13. Channels, Paths and History parity

Not this file's scope, named once so nobody files the omission here:

- `SCOPE` — the **Channels** and **Paths** tabs. They are not layer rows; they are a different panel
  with a different data model. See [§2.1](#21-the-tab-group--layers-channels-paths) for the tab-group
  requirement that gates them.
- `HAVE` — the **History** panel: rewind, per-entry enable/disable
  (`e2e/history-panel.spec.ts`, `src/components/SidebarRight/HistoryTab.tsx`).

---

## 14. Tablet Touch Surface (Not Handheld Phone)

**Hard boundary:** the `MobileLayersDrawer` name is historical. It supports tablet-sized touch devices,
including Retina/high-DPI tablets; handheld phone layouts such as iPhone-sized screens are not supported.
Do not add phone-only layer interactions or phone breakpoints. The tablet surface must obey the same
document and pinned-panel rules as desktop.

`MobileLayersDrawer.tsx` is a **separate component** from `LayersTab`, not a responsive variant. Both
surfaces offer New Layer and Delete; the tablet drawer additionally has rename and explicit move-up /
move-down controls and 44px hit targets. Both surfaces render the same live layer thumbnail.

- Each mobile layer row has an opacity slider, full-lock toggle, and the active row's blend-mode selector.
  They edit the same fields as desktop; lock and blend changes each create one dedicated durable action.
  Opacity is disabled for locked/background layers and commits one `SET_LAYER_OPACITY_ACTION` when the
  pointer or keyboard gesture ends. The dedicated action has a durable replay entry and a history title; the old
  `TOOL_ACTION` patch path is not used.
- The mobile drawer's row is a plain `div` (`MobileLayersDrawer.tsx` — the row whose `onClick` calls
  `setActiveLayer(layer.id)`) with `onClick` and **no
  role, no `tabIndex`, no key handler**, and a long comment above it explaining why
  (the `A plain \`div\`, NOT \`role="button"\``comment): a`role="button"`container makes its four
real button descendants presentational,
and the keyboard path is the name's own button. That reasoning applies to the desktop row too,
which currently has the same defect in the other direction — a`contentEditable` name and no
row-level keyboard handling at all (`LayersTab.tsx`— the draggable row`<div>`).

---

## 15. Locators and test contracts

Renaming anything in this panel has blast radius beyond the panel. Current contracts:

| Contract           | Value / locator                                                                                          | Used by                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Row testid         | `data-testid="layer-row"` (the row `<div>` in `LayersTab.tsx` — `LayersTab`)                             | the `test('finds layer rows without matching History rows')` case in `e2e/layers-panel.spec.ts`        |
| List testid        | `data-testid="layers-list"` (the list `<ul>` in `LayersTab.tsx` — `LayersTab`)                           | —                                                                                                      |
| Name testid        | `data-testid="layer-name"` (the name span in `LayersTab.tsx` — `LayersTab`)                              | one e2e file, through its `LAYER_NAME` constant in `e2e/layers-panel.spec.ts`; no unit file queries it |
| Row title          | `title="Drag to reorder"` (the row `<div>`'s `title` in `LayersTab.tsx` — `LayersTab`)                   | 8 e2e call sites, 3 unit files, substring-matched — [§7](#7-rename)                                    |
| Panel header title | `${title} panel — drag this tab to move it, …` (the header's `title` in `PanelGroup.tsx` — `PanelGroup`) | Deliberately avoids the phrase above (the `PanelGroupProps` `title` doc comment)                       |
| Panel body id      | `id="panel-body-{id}"` (the rolled-up body's `<div>` in `PanelGroup.tsx` — `PanelGroup`)                 | `aria-controls` must name the element that exists                                                      |
| Default layer name | `Blank 1`                                                                                                | `openWorkspace` waits for the seeded row **by name** — the row name is a test contract                 |

---

## 16. Test coverage that exists

| Suite                                                | What it pins                                                                                                                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SidebarRight/__tests__/LayersTab.test.tsx`          | Empty state, top-first order, active highlight, eye states, **one live preview thumbnail per row**, action-bar deletion, rename (all branches), opacity and Fill slider gestures, and drag guards |
| `SidebarRight/__tests__/LayersTab.dispatch.test.tsx` | Exact dispatched action objects for New Layer placement, delete, hide, show, select, rename, remove, blend mode, opacity, Fill, full lock, and reorder intents                                    |
| `SidebarRight/__tests__/LayersTab.store.test.tsx`    | Live-subscription rendering, refused drops, and abandoned drags leave stacking order untouched                                                                                                    |
| `SidebarRight/__tests__/SidebarRight.test.tsx`       | Dock gating, collapse, roll-up, pinned-panel behavior, and resize                                                                                                                                 |
| `e2e/layers-panel.spec.ts`                           | New Layer ordering and undo, hide/show compositing, rename, Merge all, layer-vs-History row identity, row selection, history entries, and empty state                                             |
| `e2e/layers.spec.ts`                                 | Four-layer drag reorder, deletion, and hidden-state preservation                                                                                                                                  |
| `Mobile/__tests__/MobileLayersDrawer.test.tsx`       | Thumbnail coverage without touch-scroll capture, move up/down exactness, 44px targets, ARIA structure, opacity gestures, blend mode, full lock, locked-layer behavior, and history groups         |

> The `openWorkspace` helper these specs use is **file-local**, not shared.
> `e2e/erase-fill-eyedropper.spec.ts` carries its own `openWorkspace`, and it is the only e2e
> that filters a layer row by its **name** — so `Blank 1` is a contract with a second owner.

---

## 17. Priorities

Ordered by what each one unblocks, **not** by Photoshop's own order. Completed rows remain in place
so the dependency history is readable; their current status is authoritative. Every row's prerequisite is either earlier in
this table or explicitly marked as not blocking.

| #   | Requirement                                 | Unblocks                                                                                                                                                                                       |
| --- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Honor `isBedrock` in the panel** (`HAVE`) | The desktop panel now refuses to drag/reorder the backing layer, matching the canvas. No new model needed ([§12](#12-the-background-layer))                                                    |
| 2   | **Layer kind discriminator**                | Folder, filter, mask, and Smart Object UI; the `T` marker is already inferred for retained Text-tool sources ([§9](#9-the-layer-model-the-panel-requires))                                     |
| 3   | **Layer thumbnail** (`HAVE`)                | Live 48x32 previews are implemented; remaining gaps are thumbnail-size preference and the Smart Object marker ([§3](#3-layer-row-anatomy))                                                     |
| 4   | **Bottom action bar** (`PARTIAL`)           | New Layer and Delete are implemented, including insertion above the selected layer and drag-to-trash; the remaining five controls need their model support ([§2.6](#26-the-bottom-action-bar)) |
| 5   | **Opacity + blend mode** (`PARTIAL`)        | Opacity and 16 supported blend modes are editable on desktop and tablet; Photoshop's exact opacity presets and unsupported blend modes remain absent ([§2.4](#24-blend-mode-and-opacity))      |
| 6   | **Lock controls + Fill** (`PARTIAL`)        | Lock All and independent Fill opacity are replayable; three partial lock flags remain unavailable ([§2.5](#25-the-lock-row-and-fill))                                                          |
| 7   | **Selection set**                           | The Move tool's Shift-click row (`docs/TOOLS.md` §Move Tool) and Shift-click-to-extend selection ([§5](#5-selection))                                                                          |
| 8   | **Group nesting**                           | The new-group button, the folder row, the filter icons, the mask column, and the `Pass Through` default. The largest model change, so it gates rather than follows ([§4](#4-groups))           |
| 9   | **Panel menu + Panel Options**              | Routes Merge out of two tool bars and into the panel it belongs in ([§2.7](#27-the-panel-menu))                                                                                                |
| 10  | **Filter row**                              | Needs #2. Useless without it ([§2.2](#22-the-filter-row))                                                                                                                                      |
| 11  | **The four arrange commands**               | Needs #7 for multi-layer move, and ships in #9's menu ([§6](#6-reorder))                                                                                                                       |

**This table is not a definition of done.** Not sequenced here: layer color labels, Fill,
Background conversion and the `isBackground` concept, the panel-menu commands beyond Merge, layer
styles and the `fx` control, and tablet touch parity ([§14](#14-tablet-touch-surface-not-handheld-phone), which is in scope and whose pinned
tests any opacity work changes). They are requirements, not priorities.

The ordering rule this table encodes: **a visual requirement that a model field enables comes after
the field, and a control that needs a model feature comes after that feature even when Photoshop puts
it first.** Group nesting is #9 rather than last only because #5's new-group button is explicitly
narrowed above; drop that button and group nesting can go last, as [§4](#4-groups) argues.

---

## 18. Verification

A requirement is not done until a test fails without the change. For this panel specifically:

- Any new **property** needs all three: a dispatch test naming the exact action object, a
  `history-replay` test proving the property reverts, and a `history-adapter` test proving the
  durable entry derives. The third is the one that gets skipped.
- Any new **row locator** needs the e2e audit first: `rg 'getByTitle|getByTestId' e2e/` and count
  what resolves to the row. A renamed `title` breaks all **eleven** of them — the 8 e2e call sites
  and 3 unit files in [§7](#7-rename) — silently.
- Any **history count** claim needs an e2e that counts History rows, not a unit test — the unit test
  sees one dispatch, the user sees one row per step.
- **Not pinned by a test:** thumbnail pixel fidelity, checkerboard geometry, and the drawing of an eye
  or padlock. The unit test pins thumbnail presence and row coverage; a jsdom assertion on canvas pixels
  would not prove browser rendering. Pin state and renderer inputs, then use a headless visual test for
  the pixels when that surface is stabilized.

---

## 19. Platform constraints

`In a browser?` is a **platform** verdict, not an app-status one — the app status lives in §3 and §9, and several rows below are `yes` there while the feature is `GAP`.

| Photoshop feature                | Browser capability         | In a browser? | App status | Note                                                                                                                               |
| -------------------------------- | -------------------------- | ------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Layer panel rows and scroll      | yes                        | yes           | `HAVE`     |                                                                                                                                    |
| Live thumbnails                  | yes                        | yes           | `HAVE`     | `LayerThumbnail` draws the live preview layer through `drawLayerSource`; Panel Options size/None preferences remain a separate gap |
| Drag-to-reorder                  | yes                        | yes           | `HAVE`     | Bedrock rows cannot be dragged or reordered; other rows remain reorderable                                                         |
| Mask thumbnails                  | yes                        | yes           | `GAP`      | Needs a compositing change, not a platform one                                                                                     |
| Panel tab drag (in-dock reorder) | Pointer Events             | yes           | `HAVE`     | `SidebarRight.tsx` — tabs reorder within the pinned dock; relocation/re-docking is retired                                         |
| Color labels                     | yes                        | yes           | `GAP`      |                                                                                                                                    |
| Blend modes                      | `globalCompositeOperation` | **partial**   | `PARTIAL`  | The panel exposes the 16 Photoshop modes supported by Canvas; unsupported Photoshop modes remain unavailable                       |
| **Video layers**                 | **no**                     | **no**        | `OUT`      | A browser canvas has no video layer and no timeline. Record it in `docs/TOOLS-TOO-HARD.md`, do not stub it                         |
| **Artboard filtering**           | **no**                     | **no**        | `OUT`      | The app has no artboards, so one of the nine filter kinds has nothing to filter                                                    |

---

## 20. Open questions

1. **Where does the spec live relative to the component?** This file is in `docs/` because it is
   cross-cutting and cites `docs/TOOLS.md`, `docs/TOOLS-TOO-HARD.md` and `HANDOFF.md`. The repo's
   other requirements document sits beside its code
   (`src/components/ToolbarsRight/Text/TEXT_TOOL_REQUIREMENTS.md`). Both placements have precedent; a
   later agent may want to move this one next to `LayersTab.tsx`.
2. **Filter row before the thumbnails, or after?** The filter needs a kind discriminator; the
   thumbnail does not. Sequencing follows [§17](#17-priorities) but the call is not forced.
3. **Does the layer-selection set and the active layer both land in `StoreData` as new fields, and
   under what names?** Every existing consumer of `activeLayerId` is affected, and the two existing
   `selections` / `activeSelectionId` fields are marquee state that must not be reused
   ([§5](#5-selection)). This is the largest single decision in the panel and it belongs to whoever
   owns `StoreContext.tsx`.
4. **Resolved: the separate drag-handle glyph is removed.** Photoshop's row itself is the drag
   target ([§3](#3-layer-row-anatomy)).
5. **What is the keyboard and focus contract for layer rows?** A prior hardening plan proposed
   listbox semantics, arrow/Home/End navigation, and comma and `Alt`-bracket shortcuts, but did not
   establish these as Photoshop behavior. `Ctrl+/` is already documented as the Photoshop lock
   shortcut in [§2.5](#25-the-lock-row-and-fill); validate accessible focus semantics and any
   additional shortcuts against current Photoshop before adopting the proposal.

---

## 21. Sources

**Primary — Adobe.** Two tiers, and the difference is load-bearing:

- `(Adobe, primary)` — the `/photoshop/desktop/…` and `adobe.com` pages resolved, or the text was
  read from a web-archive capture of the page.
- `(Adobe, primary — excerpt)` — a `helpx.adobe.com/photoshop/using/*.html` page, which returns 403
  to a direct fetch. **The quotation is Adobe's; it came from a search-result excerpt of the page, not
  from a full-page read.** Treat an excerpt as a strong quotation of a sentence and as a weak claim
  that the page says nothing more. Any requirement resting only on an excerpt is a requirement to
  re-verify when the page becomes reachable.

Every claim marked "Adobe, primary" traces to one of these.

- [Manage layers and groups in Photoshop](https://helpx.adobe.com/photoshop/using/layers.html) — rename
  gestures, the three delete paths, `Merge Down` / `Merge Linked` / `Merge Visible` / `Flatten Image`,
  the adjustment-layer merge restriction, `Select Linked Layers`, `Delete Hidden Layers`.
- [Move, stack, and lock layers in Photoshop](https://helpx.adobe.com/photoshop/using/moving-stacking-locking-layers.html)
  — the four locks and Adobe's own wording for each, the solid/hollow/greyed padlock, type and shape
  layer defaults, `Lock All Layers In Group`.
- [Layer opacity and blending modes in Adobe Photoshop](https://helpx.adobe.com/photoshop/using/layer-opacity-blending.html)
  — Opacity vs Fill, the Background/locked opacity rule, `Pass Through` group default, group opacity
  without fill, `Blending Options` reached from the `fx` icon.
- [Work with the Layers panel](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/work-with-the-layers-panel.html)
  — show/hide, drag to reorder, rename, create.
- [Select layers](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/transform-manipulate-layers/select-layers.html)
  — single / range / non-contiguous selection, and the active-versus-selected distinction.
- [Organize layers with groups](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/organize-layers-with-layer-groups.html)
  — closed-group insertion and group disclosure behavior.
- [Layers overview](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/layers-overview.html)
  and [Video layers](https://helpx.adobe.com/photoshop/using/video-animation-overview.html) — the
  current layer taxonomy and video-layer indicator.
- [Filter the Layers panel by Smart Objects](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/filter-the-layers-panel-by-smart-objects.html)
  — "Use Turn layer filtering on or off"; the five Smart-Object filter icons.
- [Select and Filter Layer Options in Photoshop CC](https://jkost.com/blog/2018/03/select-and-filter-layer-options-in-photoshop-cc.html)
  — Adobe principal designer Julieanne Kost's enumeration of the nine Layers-panel filter kinds.
- [How to unlock layers in Photoshop](https://www.adobe.com/products/photoshop/unlock-layers.html) —
  the three partial locks, the keyboard shortcut, the Background layer's partial lock.
- [Create layers and groups](https://helpx.adobe.com/photoshop/using/create-layers-groups.html) — the
  group triangle, `New Group from Layers`, where a new layer lands, the bottom-bar modifiers, the
  `Color` field, `Use Previous Layer to Create Clipping Mask` being unavailable for groups.
- [Panels and menus in Photoshop](https://helpx.adobe.com/photoshop/using/panels-menus.html) — the
  Opacity/Fill pop-up slider behaviour.
- [Layer effects and styles](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/apply-layer-effects/layer-style-effects-and-options-overview.html)
  — the `fx` indicator, and Layer Style opening on a double-click **outside** the name and thumbnail.
- [Layers overview](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/layers-overview.html)
  — Adobe's own layer-type taxonomy: Image, Adjustment, Fill, Type, Shape, Smart Object, Video,
  Background.
- [Type layers in Photoshop on desktop](https://helpx.adobe.com/photoshop/desktop/text-typography/type-layers-creation/type-layers-in-photoshop.html)
  — editable Type layers display a `T` icon in the layer thumbnail.
- [Manage preset styles](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/apply-layer-effects/manage-preset-styles.html)
  — "Select Add a layer style icon"; the drop-down on that control.
- [Duplicate layers](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/duplicate-layers.html)
  and [Quick Export](https://helpx.adobe.com/photoshop/desktop/save-and-export/export-files-to-different-formats/export-your-work-using-the-quick-export-as-option.html)
  — row context-menu actions that are distinct from the panel's core row controls.
- [Convert background and regular layers](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/convert-background-and-regular-layers.html)
  — `Layer From Background`, `Background From Layer`.
- [Keyboard shortcuts for the Layers panel](https://helpx.adobe.com/photoshop-elements/desktop/keyboard-shortcuts/keys-layers-panel.html)
  — `Alt`-click delete, `/` toggles the last lock, Alt-click the eye. **Elements**, so used for
  desktop claims only where the desktop page agrees.
- [Default keyboard shortcuts](https://helpx.adobe.com/photoshop/using/default-keyboard-shortcuts.html)
  — the arrangement shortcuts are only listed in-app, under `Edit > Keyboard Shortcuts`.
- [UXP `Layer` class](https://developer.adobe.com/photoshop/uxp/2022/ps-reference/classes/layer) — the
  five lock booleans, and the 24.2 change where a Background layer rejects a blend mode instead of
  silently converting.
- [Painting tools](https://helpx.adobe.com/photoshop/using/painting-tools.html) — the current Brush
  behavior that creates a new transparent layer when brushing over a type, shape, Smart Object, or
  adjustment layer; do not generalize that exception to every pixel writer.
- [Rasterize type and shape layers](https://www.adobe.com/learn/photoshop/web/rasterize-type-shape-layer)
  and [Rasterize Smart Objects](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/rasterize-smart-objects.html)
  — destructive conversion boundaries for vector/generated content.
- [Adjustment and fill layers overview](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/color-adjustment-fill-layers/adjustment-and-fill-layers-overview.html),
  [Add and edit layer masks](https://helpx.adobe.com/photoshop/desktop/create-masks/layer-masks/add-layer-masks.html),
  and [Link and unlink layers](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/transform-manipulate-layers/link-and-unlink-layers.html)
  — non-destructive masks, generated layer content, and linked-layer relationships.

**Corroborating — third party.** Used only where no Adobe page enumerates the thing: the quick-filter
icon row's order and count, `Panel Options` contents, the tab group's rendering, the insertion bar, and
the desktop arrangement shortcut keys. Two independent sources agreeing is the bar; a claim carried by
one third-party source is marked as such inline.

- [Photoshop Essentials — Layers panel](https://www.photoshopessentials.com/basics/layers/layers-panel)
- [Photoshop Essentials — Layer panel essentials](https://www.photoshopessentials.com/basics/photoshop-cs5-layers-panel-essentials)
- [Photoshop Essentials — Layer panel options](https://www.photoshopessentials.com/basics/layers/essential-layers-panel-preferences)
- [Photoshop Essentials — Opacity vs Fill](https://www.photoshopessentials.com/basics/layers/opacity-vs-fill)
- [Photoshop Essentials — Managing panels](https://www.photoshopessentials.com/basics/managing-panels-in-photoshop-cs6)
- [PS-2-LAYER_BASICS.pdf, Curry Public Library](https://www.currypubliclibrary.org/wp-content/uploads/2023/07/PS-2-LAYER_BASICS.pdf)
  — the seven bottom-bar controls and the six filter-row controls, both unambiguous.
- [The master guide to the Photoshop Layers panel, Design Shack](https://designshack.net/articles/software/the-master-guide-to-the-photoshop-layers-panel)
  — independent confirmation of the bottom-bar order.
- [Adobe Photoshop Classroom in a Book via Peachpit](https://www.peachpit.com/articles/article.aspx?p=3104542&seqNum=3)
  — the Background-layer rules, quoted from Adobe training material; the thumbnail size context menu.
- [Photoshop CC: The Missing Manual via O'Reilly](https://www.oreilly.com/library/view/photoshop-cc-the/9781449342401/ch04s02.html)
  — the double-click-on-the-name precision rule.

**Unverified, and not specified as a requirement anywhere above:** the Opacity drop-down's preset
values; the ITALIC Background name; the four-corner bounding box in the panel row; the color-label
palette and bar geometry; the exact set of seven label colors; the presence of a separate magnifier
glyph in the filter row; the complete ordered Layers-panel menu.

**Fetching note.** `webfetch` returns **403** on the `helpx.adobe.com/photoshop/using/*.html` pages
(403 on `layer-basics`, `layers`, `moving-stacking-locking-layers`, `layer-opacity-blending`). Every
Adobe claim above therefore rests on search-result excerpts from those pages, not on a full-page
fetch. The `/photoshop/desktop/...` and `adobe.com` URLs resolved. **A re-verification pass that can
open the `using/` pages should re-read [§2.4](#24-blend-mode-and-opacity),
[§2.5](#25-the-lock-row-and-fill) and [§9.1](#91-opacity-and-fill-are-not-the-same-field) first** —
they carry the most weight and were the hardest to reach.
