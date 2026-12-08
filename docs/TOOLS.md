# Tools

Every tool in this editor, described against Adobe Photoshop.

<!-- GENERATED FILE - DO NOT EDIT. Source: src/tools/descriptions/*.ts -->
<!-- Regenerate with `npm run docs:tools`; a test fails if this file is stale. -->

The prose below is generated from `src/tools/descriptions/`, which is the single source of
truth. Each tool carries what Photoshop does with it, what this editor does with it, and the
option controls Photoshop puts in its options bar with each one’s status here — `present`,
`partial`, `inert` (declared or displayed, and nothing wired behind it) or `missing`.
Every Photoshop claim is sourced; the per-family notes files carry the long-form research and
the list of what could not be verified.

The toolbar tooltip shows the one-line summary and, for a tool this editor does not fully
implement, a status line.

## Selection

Long-form research, provenance and unverified claims: [`src/tools/descriptions/selection.notes.md`](../src/tools/descriptions/selection.notes.md).

### Rectangular Marquee Tool

`rectangular-selection` · **M**

Drag a rectangular selection; Shift makes it a square, Alt grows it outward from the press point.

The Rectangular Marquee tool makes the simplest selection in Photoshop: drag corner to corner and the area inside the animated border is selected. It is the tool for pixel-exact rectangular work — a swatch, a rectangular adjustment region, a crop of flat geometry — and every other selection tool is a variation on it. Its options bar carries the four selection combination modes, a Feather radius, and a Style dropdown that can lock the drag to a fixed ratio or a fixed size. Because a selection is a pixel channel, the combination modes and the feather are properties of the selection itself, not of the shape you drew.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | In this app                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next drag combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state rather than a separate object, and Shift, Alt/Option and Shift+Alt/Option held during the drag set the same four modes. Adobe documents the modifier bindings per tool in the marquee family; the behaviour is identical across Rectangular, Elliptical, and the Lasso tools. | `missing`                                                                                   |
| Feather                                       | Softens the border over a radius in pixels, default 0. It can be set in the options bar before drawing or applied after a selection with Select > Modify > Feather. The scripting API accepts 0 to 1000 pixels and exposes a separate antiAlias flag defaulting to true, even though the rectangular marquee bar has no Anti-alias box.                                                                                                                                                                               | `missing`                                                                                   |
| Style                                         | Normal, Fixed Ratio or Fixed Size. Normal takes its proportions from the drag; Fixed Ratio locks the drag to a height-to-width ratio entered as two decimal fields; Fixed Size ignores the drag and takes its height and width from two pixel fields. In Normal the numeric fields are greyed out.                                                                                                                                                                                                                    | `partial` — `src/components/ToolbarsRight/RectangularSelection/RectangularSelection.tsx:68` |
| Width and Height                              | The two fields behind Fixed Ratio and Fixed Size. Fixed Ratio accepts decimals and is a pair, not a single ratio number, so a 2:1 box is entered as 2 in one field and 1 in the other. Fixed Size takes whole pixels, and both styles accept document units such as inches or centimetres alongside pixels.                                                                                                                                                                                                           | `partial` — `src/components/ToolbarsRight/RectangularSelection/RectangularSelection.tsx:97` |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.                                                                                                                                                     | `missing`                                                                                   |

**Modifiers**

- **Shift** — Constrains the drag to a square. The mouse button must be released before Shift, or the constraint is lost. If Shift is pressed after the drag starts, it constrains from that point forward.
- **Alt** — Draws the marquee outward from the press point instead of between two corners. The press point becomes the centre of the rectangle.
- **Shift+Alt** — Constrains to a square drawn outward from the center. The press point is the square centre. Releasing Shift before the mouse button loses the constraint; releasing Alt loses the centre-outward behaviour.

**Shortcuts**

- `M` — Selects the Marquee tool. Adobe’s current desktop guide says M cycles through the Marquee tools, while its shortcut PDF lists the Rectangular and Elliptical Marquees under M but does not list the 1-pixel tools.
- `Shift+M` — With Use Shift Key for Tool Switch selected, Shift+M cycles tools that share a shortcut. Adobe’s desktop shortcut PDF states this preference rule, but it does not establish whether the Single Row and Single Column tools share M.

**In this app:** `partial` — The bar renders the Style dropdown. Fixed Ratio shows one numeric Ratio field with min 0.05, max 20 and step 0.05, while Fixed Size shows numeric Width and Height fields with min 1, max 2000 and step 1; these fields take pixel numbers and do not parse Photoshop units such as inches or centimetres. The ratio is width-to-height, matching Adobe’s 2:1 example, but Photoshop exposes separate Width and Height fields for Fixed Ratio. New/Add/Subtract/Intersect, Feather and Select and Mask are absent. All three fresh-drag modifiers are implemented: `RectangularSelectionToolArea` enables `constrainToSquare` and `fromCentre`, while `sampleFreshDragModifiers` reads Shift and Alt per pointer event and `adjustFreshPoint` applies them. The pointer-up event is sampled too, so its modifier state governs the committed rectangle. Handle resizing is separate and continues to use the aspect-ratio behavior in `getEdgeAtPoint`. The app’s M key reselects the current marquee tool when one is already active and otherwise selects Rectangular Marquee; Shift+M cycles the app’s four-tool marquee group. Adobe’s current desktop marquee guide and shortcut PDF do not agree on whether the single-row and single-column tools are included in Photoshop’s M cycle, so the app’s group is not evidence of Photoshop group membership. There is no Select-menu surface for feathering, inverting, or growing an existing selection. In Free or Fixed Ratio style, a press and release without area commits no selection. In Fixed Size mode, a click creates the preset rectangle from the press point.

Implementation:

- `src/tools/rectangularSelection.ts:4`
- `src/tools/settings.ts:132`
- `src/components/ToolbarsRight/RectangularSelection/RectangularSelection.tsx:33`
- `src/components/Main/RectangularSelectionToolArea.tsx:74`
- `src/hooks/useRect.ts:473`
- `src/hooks/useRect.ts:387`
- `toolbar-mapping.ts:41`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/rectangular-marquee-tool.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps_reference/classes/selection/>

---

### Elliptical Marquee Tool

`elliptical-selection`

Drag an elliptical selection; Shift makes a circle, Alt draws from the center, Style locks ratio or size.

The Elliptical Marquee tool is the Rectangular Marquee with one addition: an Anti-alias checkbox, which is the only marquee tool that offers it, because a curved edge is the only one that visibly stair-steps. Drag corner to corner for an ellipse, hold Shift for a circle, hold Alt for one that grows from its center. It shares the Rectangular Marquee’s Style dropdown, so a circle of a fixed diameter or an ellipse of a fixed ratio can be stamped with a single click. This description is of Photoshop 2023 through 2026; the control set has not changed in that window.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | In this app                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next drag combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the drag set the same four modes. Adobe documents the modifier bindings per tool in the marquee family; the behaviour is identical across Rectangular, Elliptical, and the Lasso tools.                                                                                   | `missing`                                                                                  |
| Feather                                       | Softens the border over a radius in pixels, default 0. It can be set in the options bar before drawing or applied after a selection with Select > Modify > Feather. The scripting API accepts 0 to 1000 pixels and exposes a separate antiAlias flag defaulting to true, even though the marquee bar does not show an Anti-alias box.                                                                                                                                                                                                                                     | `missing`                                                                                  |
| Anti-alias                                    | On by default. Smooths the stair-stepped edge of a curve with intermediate coverage values. The scripting API exposes an antiAlias flag defaulting to true on the same call that takes the feather, so the default is the documented one even on a tool whose bar hides the box. Anti-alias applies to the selection channel; a selection with anti-alias off has a hard pixel boundary.                                                                                                                                                                                  | `missing`                                                                                  |
| Style                                         | Normal, Fixed Ratio or Fixed Size. Normal takes its proportions from the drag; Fixed Ratio locks the drag to a height-to-width ratio entered as two decimal fields; Fixed Size ignores the drag entirely and takes its height and width from two pixel fields, so a single click is a complete gesture. In Normal the numeric fields are greyed out. Fixed Ratio accepts decimals and is a pair, not a single ratio number — a 2:1 box is entered as 2 in one field and 1 in the other. Both styles accept document units such as inches or centimetres alongside pixels. | `partial` — `src/components/ToolbarsRight/EllipticalSelection/EllipticalSelection.tsx:98`  |
| Width and Height                              | The two fields behind Fixed Ratio and Fixed Size. Fixed Ratio is a pair of decimal fields, so a box twice as wide as it is high is entered as 2 and 1; Fixed Size takes whole pixels. Both accept document units such as inches or centimetres alongside pixels.                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/EllipticalSelection/EllipticalSelection.tsx:116` |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.                                                                                                                                                                                                         | `missing`                                                                                  |

**Modifiers**

- **Shift** — Constrains the drag to a circle. If Shift is pressed after the drag starts, it constrains from that point forward. The mouse button must be released before Shift, or the constraint is lost.
- **Alt** — Draws the marquee outward from the press point instead of between two corners. The press point becomes the centre of the ellipse.
- **Shift+Alt** — Constrains to a circle drawn outward from the center. The press point is the circle centre. Releasing Shift before the mouse button loses the constraint; releasing Alt loses the centre-outward behaviour.

**Shortcuts**

- `M` — Adobe assigns M to the Rectangular and Elliptical Marquees in its shortcut table. Its current desktop guide says M cycles through the Marquee tools, but the two sources do not resolve whether the 1-pixel tools join that cycle; see selection.notes.md.
- `Shift+M` — With Use Shift Key for Tool Switch selected, Adobe says Shift-press cycles tools that share a shortcut. Its table groups Rectangular and Elliptical under M, while the desktop guide describes a wider Marquee cycle; see selection.notes.md.

**In this app:** `implemented` — The tool is the most complete of the selection family and the only one whose options bar has any Photoshop control on it, and every geometry behaviour Photoshop defines for it is implemented: Shift is read as constrainToCircle, Alt as fromCentre, and fixed-size ignores the drag and takes the press point only as the centre, so a click is a complete gesture. Fresh-drag Shift/Alt state is sampled on pointer-down, each valid move, and pointer-up; the pointer-up state governs committed geometry. With Shift+Alt, the constrained radii are computed before mirroring around the press point, keeping the circle centred. Divergences from Photoshop: Fixed Ratio is a single Ratio field rather than Photoshop's pair of decimal Width and Height fields — the ratio itself matches Adobe (2:1 entered as 2 and 1), but expressiveness is reduced: the app's floor is 0.05 and ceiling is 20, where Photoshop's pair of fields accepts any keyboard input. Fixed Size renders plain pixel number inputs; document-unit entry (inches, cm) is not supported. The committed polygon is a sagitta-bounded inscribed ring rather than a true ellipse, because the data model holds a point path and cannot hold a curve; this is an app architecture choice, not a Photoshop behaviour. The ellipse commits under a borrowed source-tool identifier (`rectangular-selection`) because the selection union has no elliptical member, so the committed ellipse carries no draggable anchor handles. This tool has no selection-combination controls; Quick Selection separately offers Add and Subtract, while shared mode controls and Intersect remain absent. See `docs/TOOLS-TOO-HARD.md` §"Selection combination modes". Feather, Anti-alias, and Select and Mask are likewise absent. A drag outside canvas bounds is clamped to the document edge; Photoshop allows the marquee to extend past the edge. A zero-area click creates no selection in Free or Fixed Ratio style; Fixed Size can create its preset ellipse on click.

Implementation:

- `src/tools/ellipticalSelection.ts:155`
- `src/tools/ellipticalSelection.ts:51`
- `src/tools/settings.ts:229`
- `src/components/ToolbarsRight/EllipticalSelection/EllipticalSelection.tsx:98`
- `src/components/Main/EllipticalSelectionToolArea.tsx:176`
- `src/components/Main/EllipticalSelectionToolArea.tsx:247`
- `toolbar-mapping.ts:42`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/elliptical-marquee-tool.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps_reference/classes/selection/>

---

### Single Row Marquee Tool

`single-row-marquee`

Click or drag to select one document row, one pixel tall and as wide as the image.

The Single Row Marquee tool makes the narrowest selection Photoshop offers: one row of pixels, one pixel tall, spanning the entire width of the image. It is a one-click tool — "click near the area you want to select, and then drag the marquee to the exact location" — so the gesture is a placement rather than a shape, and the drag exists only to position the row that was clicked. Its counterpart is the Single Column Marquee tool, which is the same gesture on the other axis. Together they are how you isolate a scanline for a colour lookup, or seed an adjustment to one row.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | In this app |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next click combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). Adobe states the step without scoping it to a tool, so these tools carry the four modes, and Shift, Alt/Option and Shift+Alt/Option held during the click set the same four. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the marquee family. | `missing`   |
| Feather                                       | Softens the border over a radius in pixels, default 0. Adobe documents this control on the Single Row/Column Marquee options bar, but a control that cannot soften a 1-pixel band has no visual effect. The scripting API confirms this: selectRow takes neither a feather nor an antiAlias parameter where selectRectangle takes both. Feather would apply to the selection channel, not the 1-pixel geometry.                                                                                               | `missing`   |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush, a plain Brush, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors.                                                                                                                                                                                                                                                                                                           | `missing`   |

**Modifiers**

- **Shift** — In Photoshop, sets the click to Add to Selection: Adobe carves single row and single column out of the marquee GEOMETRY modifiers by name — "Any marquee tool (except single column and single row)" — which leaves Shift to the selection mode it binds for every other selection tool. NOT IMPLEMENTED here: this app has no selection modes for any selection tool, and the code reads no modifier at all. Holding Shift during the click changes nothing.
- **Alt** — In Photoshop, sets the click to Subtract From Selection, for the same reason Shift is Add. NOT IMPLEMENTED here. Holding Alt during the click changes nothing.
- **Shift+Alt** — In Photoshop, sets the click to Intersect With Selection: Adobe lists Shift+Alt twice for marquee tools, once as a geometry constraint and once as Intersect, and only the Quick Selection tool is excluded from the Intersect row. On a 1-pixel row the selection meaning is the live one and the geometric one is inapplicable. NOT IMPLEMENTED here. Holding Shift+Alt during the click changes nothing.

**Shortcuts**

- `M` — Adobe’s current desktop Marquee guide says M cycles through the Marquee tools, including this one. Its default-shortcut PDF lists only Rectangular and Elliptical under M, so the desktop sources conflict about whether this tool joins the M cycle; see selection.notes.md.
- `Shift+M` — With Use Shift Key for Tool Switch selected, Adobe says Shift-press cycles tools that share a shortcut. Its shortcut PDF does not list this tool under M, and its desktop Marquee guide does not specify whether Shift changes the described cycle; membership is unresolved. See selection.notes.md.

**In this app:** `implemented` — The app reselects the active marquee with M and Shift+M cycles its four-tool marquee group. The gesture is implemented in full: a click commits the row under the press, a drag positions it, the row is exactly one document pixel tall and spans the full document width, and a press inside the committed row moves it — the press-inside-moves behaviour every other selection tool here has, narrowed to a 1-pixel hit target. The row is chosen by flooring the pointer position and clamping it into the document, which is this application’s documented answer to a case Adobe leaves open: its scripting API requires the coordinate to be within the document height and publishes no GUI behaviour for a press outside the canvas, and rejecting the press would silently do nothing where a marquee flyout neighbour accepts the same press. No option above is rendered, and that is a statement about Photoshop rather than a shortcut: Adobe scopes Anti-alias to the Elliptical Marquee and Style, Fixed Ratio and Fixed Size to the Rectangular and Elliptical Marquees by name, so this bar has no control of its own to render. The four selection modes and Feather are `missing` from this bar; Quick Selection separately offers Add and Subtract, so their absence is specific to this tool. The three modifiers above are not implemented for this tool: it reads no `shiftKey` or `altKey`, so holding one changes nothing rather than selecting Add, Subtract or Intersect. The committed selection carries the borrowed source-tool identifier `rectangular-selection` because the app’s `SelectionSourceTool` union has no member for either 1-pixel tool; the geometry really is a rectangle, and widening that union is a separate change with its own blast radius.

Implementation:

- `src/tools/singleRowColumnMarquee.ts:81`
- `src/components/Main/SingleRowColumnMarqueeToolArea.tsx:126`
- `src/components/ToolbarsRight/SingleRowColumnMarquee/SingleRowColumnMarquee.tsx:38`
- `src/tools/toolProcessors.ts:248`
- `toolbar-mapping.ts:48`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/selection-tools-overview.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html>
- <https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps-reference/classes/selection/>

---

### Single Column Marquee Tool

`single-column-marquee`

Click or drag to select one document column, one pixel wide and as tall as the image.

The Single Column Marquee tool is the Single Row Marquee tool on the other axis: one column of pixels, one pixel wide, spanning the entire height of the image, placed by a click and positioned by an optional drag. It exists for the same reasons its counterpart does — isolating a scanline in the other direction, or seeding an adjustment to one column — and it shares its options bar, because Adobe gives the two tools the same controls.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next click combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). Adobe states the step without scoping it to a tool, and Shift, Alt/Option and Shift+Alt/Option held during the click set the same four. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the marquee family. | `missing`   |
| Feather                                       | Softens the border over a radius in pixels, default 0. Adobe documents this control on the Single Row/Column Marquee options bar, but a control that cannot soften a 1-pixel band has no visual effect. The scripting API confirms this: selectColumn takes neither a feather nor an antiAlias parameter where selectRectangle takes both. Feather would apply to the selection channel, not the 1-pixel geometry.                                                       | `missing`   |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush, a plain Brush, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors.                                                                                                                                                                                                                                                                      | `missing`   |

**Modifiers**

- **Shift** — In Photoshop, sets the click to Add to Selection: Adobe carves single row and single column out of the marquee GEOMETRY modifiers by name — "Any marquee tool (except single column and single row)" — which leaves Shift to the selection mode it binds for every other selection tool. NOT IMPLEMENTED here: this app has no selection modes for any selection tool, and the code reads no modifier at all. Holding Shift during the click changes nothing.
- **Alt** — In Photoshop, sets the click to Subtract From Selection, for the same reason Shift is Add. NOT IMPLEMENTED here. Holding Alt during the click changes nothing.
- **Shift+Alt** — In Photoshop, sets the click to Intersect With Selection: Adobe lists Shift+Alt twice for marquee tools, once as a geometry constraint and once as Intersect, and only the Quick Selection tool is excluded from the Intersect row. NOT IMPLEMENTED here. Holding Shift+Alt during the click changes nothing.

**Shortcuts**

- `M` — Adobe’s current desktop Marquee guide says M cycles through the Marquee tools, including this one. Its default-shortcut PDF lists only Rectangular and Elliptical under M, so the desktop sources conflict about whether this tool joins the M cycle; see selection.notes.md.
- `Shift+M` — With Use Shift Key for Tool Switch selected, Adobe says Shift-press cycles tools that share a shortcut. Its shortcut PDF does not list this tool under M, and its desktop Marquee guide does not specify whether Shift changes the described cycle; membership is unresolved. See selection.notes.md.

**In this app:** `implemented` — The app reselects the active marquee with M and Shift+M cycles its four-tool marquee group. The gesture is implemented in full: a click commits the column under the press, a drag positions it, the column is exactly one document pixel wide and spans the full document height, and a press inside the committed column moves it. This tool and its counterpart share one processor, one tool area and one options bar, because their Photoshop option sets are identical to each other and differ from the other marquees only in controls neither of them has; the one visible difference is a word in the bar’s sentence. The column is chosen by flooring the pointer position and clamping it into the document, which is this application’s documented answer to a case Adobe leaves open: its scripting API requires the coordinate to be within the document width and publishes no GUI behaviour for a press outside the canvas, and rejecting the press would silently do nothing. No option above is rendered, and the four selection modes and Feather are `missing` from this bar; Quick Selection separately offers Add and Subtract, so the omission is specific to these marquee tools. The three modifiers above are not implemented here, and holding one changes nothing. The committed selection carries the borrowed source-tool identifier `rectangular-selection` because the app’s `SelectionSourceTool` union has no member for either 1-pixel tool; the geometry really is a rectangle.

Implementation:

- `src/tools/singleRowColumnMarquee.ts:94`
- `src/components/Main/SingleRowColumnMarqueeToolArea.tsx:126`
- `src/components/ToolbarsRight/SingleRowColumnMarquee/SingleRowColumnMarquee.tsx:38`
- `src/tools/toolProcessors.ts:255`
- `toolbar-mapping.ts:49`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/selection-tools-overview.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html>
- <https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps-reference/classes/selection/>

---

### Lasso Tool

`freehand-lasso` · **L**

Drag a freehand selection border that goes exactly where the cursor goes and closes itself on release.

The Lasso tool draws a selection border by following the pointer with no correction of any kind: wherever you drag is where the selection is. That makes it the right tool for cleaning up an edge another tool got roughly right, and the wrong one for a first attempt at a precise boundary. Releasing the mouse closes the border, and Photoshop bridges a small gap between the end point and the start point rather than leaving the region open. It produces a selection only, never a reusable path; converting a selection into a path is a separate command, and the path direction is the other way round.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                          | In this app                                                            |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next drag combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the drag set the same four modes. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the lasso family. | `missing`                                                              |
| Mode                                          | Toggle between Outline and Fill. Outline draws the selection border as a line; Fill paints the enclosed area. This is an app-specific control; Photoshop's Lasso options bar has no Mode toggle.                                                                                                                                                                                                                                                   | `present` — `src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:58`  |
| Size                                          | The stroke width in pixels (1–100). Controls the thickness of the Outline stroke. This is an app-specific control; Photoshop does not expose Size on the Lasso options bar.                                                                                                                                                                                                                                                                        | `present` — `src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:71`  |
| Opacity                                       | The stroke opacity (0–100%). Controls the transparency of the Outline stroke or Fill. This is an app-specific control; Photoshop does not expose Opacity on the Lasso options bar.                                                                                                                                                                                                                                                                 | `present` — `src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:86`  |
| Feather                                       | Softens the selection edge. The app stores the 0–250 value with the committed freehand selection and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; marching ants remain a hard geometric outline, and there is no post-selection Feather command.                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:102` |
| Anti-alias                                    | Smooths jagged selection edges. The app stores the checkbox state with the committed freehand selection and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks.                                                                                                                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:117` |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.                                                                                  | `missing`                                                              |

**Modifiers**

- **Shift** — Sets the drag to Add to Selection for the duration of the gesture. If pressed after the drag starts, applies from that point forward.
- **Alt** — Sets the drag to Subtract From Selection. If pressed after the drag starts, applies from that point forward.
- **Alt** — Held after the drag has started, converts the trailing segment to a straight edge between the two points; releasing the mouse while it is held leaves the border open. This is a geometry modifier, distinct from the combination-mode Alt above.
- **Shift+Alt** — Sets the drag to Intersect With Selection. If pressed after the drag starts, applies from that point forward.

**Shortcuts**

- `L` — Selects the Lasso. All three lasso tools share L, so pressing it again re-selects this one rather than cycling; Shift+L is the cycling key. With no document open, L has no effect.
- `Shift+L` — Cycles between the Lasso, Polygonal Lasso and Magnetic Lasso tools. With no document open, Shift+L has no effect.
- `Return` — With the Lasso tool selected, Return (macOS) or Enter (Windows) highlights the Feather field in the options bar so a feather can be set before the next trace.

**In this app:** `partial` — The tool traces a closed loop and commits it, and its bar renders Copy, Paste and Deselect beside a single toggle. That toggle is the app's own control and has no Photoshop counterpart: it is labelled Mode in the bar but switches between Outline and Fill, which changes how the committed border is painted rather than how a new gesture combines with the existing selection. The LassoToolArgs type carries alpha, lineWidth, color and fill, none of which Photoshop puts on this tool's bar. None of the modifiers above is read: the freehand lasso is drawn by the same PolygonClickToolArea as the polygonal one, and neither that component nor anything else on the lasso path consults a modifier key, so the Shift/Alt/Shift+Alt rows describe Photoshop only. The Return row is not bound either — the app registers Escape, Enter, Backspace and Delete on this tool's own gesture and nothing else (`src/components/Main/PolygonClickToolArea.tsx:922`) — so the focus-the-Feather-field binding above is a Photoshop binding with no counterpart here, and neither is Photoshop's mid-trace Space-to-Hand switch, which this app binds on the Shape tool alone and there to pan the shape being drawn (`src/components/Main/ShapeToolArea.tsx:52`) rather than to change tools. The Delete row is bound to the same registration that pops the last point of the trace. This tool has no selection-combination controls; Quick Selection separately offers Add and Subtract, while shared mode controls and Intersect remain absent. See `docs/TOOLS-TOO-HARD.md` §"Selection combination modes". Feather and Anti-alias are saved with the committed freehand selection and applied to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; the marching-ants outline stays geometric, and there is no post-selection Feather command. Select and Mask is absent. A drag outside canvas bounds is clamped to the document edge; Photoshop allows the lasso to extend past the edge. A one-point press-and-release cancels the draft without committing a selection.

Implementation:

- `src/tools/polygonSelection.ts:3`
- `src/tools/settings.ts:106`
- `src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:50`
- `toolbar-mapping.ts:52`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html>
- <https://helpx.adobe.com/photoshop/using/selecting-lasso-tools.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/lasso-tool.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/photoshop/web/edit-images/make-selections/create-selections-with-lasso-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://www.adobe.com/products/photoshop/lasso-tool.html>
- <https://jkost.com/blog/2021/07/25-shortcuts-and-tips-for-creating-better-selections-in-photoshop.html>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>

---

### Polygonal Lasso Tool

`polygonal-lasso`

Click to add straight-sided anchors; close by clicking the start, double-clicking, or Ctrl/Command-clicking. This app lacks Ctrl/Command-click closure.

The Polygonal Lasso tool draws a selection border out of straight segments, which is the right tool for anything with corners: a building edge, a piece of type, a flat geometric shape. Click to add a corner anchor, move, and click again. Hold Shift while selecting to constrain segments to multiples of 45 degrees; hold Alt/Option and drag to temporarily switch to freehand drawing. Close the border by selecting the starting point, double-clicking, or Ctrl-clicking on Windows / Command-clicking on macOS away from the starting point. These gestures are documented in Adobe's current desktop guide.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                       | In this app                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next set of anchors combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the gesture set the same four modes. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the lasso family. | `missing`                                                              |
| Mode                                          | Toggle between Outline and Fill. Outline draws the selection border as a line; Fill paints the enclosed area. This is an app-specific control; Photoshop's Polygonal Lasso options bar has no Mode toggle.                                                                                                                                                                                                                                                      | `present` — `src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:26` |
| Size                                          | The stroke width in pixels (1–100). Controls the thickness of the Outline stroke. This is an app-specific control; Photoshop does not expose Size on the Polygonal Lasso options bar.                                                                                                                                                                                                                                                                           | `present` — `src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:40` |
| Opacity                                       | The stroke opacity (0–100%). Controls the transparency of the Outline stroke or Fill. This is an app-specific control; Photoshop does not expose Opacity on the Polygonal Lasso options bar.                                                                                                                                                                                                                                                                    | `present` — `src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:55` |
| Feather                                       | Softens the selection edge. The app stores the 0–250 value with the committed polygon and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; marching ants remain a hard geometric outline, and there is no post-selection Feather command.                                                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:71` |
| Anti-alias                                    | Smooths jagged selection edges. The app stores the checkbox state with the committed polygon and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks.                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:86` |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.                                                                                               | `missing`                                                              |

**Modifiers**

- **Shift** — Constrains each straight segment to a multiple of 45 degrees. If pressed after the first click, applies from that segment forward.
- **Alt** — Alt/Option-drag temporarily switches to freehand drawing. Releasing Alt returns to straight segments.
- **Shift** — Sets the gesture to Add to Selection. If pressed after the first click, applies from that segment forward.
- **Alt** — Set as the combination mode, sets the gesture to Subtract From Selection. If pressed after the first click, applies from that segment forward.
- **Shift+Alt** — Sets the gesture to Intersect With Selection. If pressed after the first click, applies from that segment forward.
- **Ctrl/Command** — Closes the polygon by clicking away from the starting point (Ctrl-click on Windows, Command-click on macOS). Double-click also closes.

**Shortcuts**

- `L` — Selects the Polygonal Lasso. All three lasso tools share L, so pressing it again re-selects this one rather than cycling; Shift+L is the cycling key. With no document open, L has no effect.
- `Shift+L` — Cycles between the Lasso, Polygonal Lasso and Magnetic Lasso tools. With no document open, Shift+L has no effect.
- `Delete` — Erases the most recently drawn straight segments, one at a time. With no document open, Delete has no effect.

**In this app:** `partial` — In this app, the tool commits a closed polygon selection using click-to-add-anchor, double-click, right-click, or Enter/Return to close; Delete removes the latest anchor and Escape cancels the draft. Right-click closes with a straight segment to the start point in this app. Its options bar has an app-specific Outline/Fill toggle and no Photoshop selection controls. `PolygonClickToolArea` reads no modifier keys, so the Ctrl/Command-click closure, selection-combination modes, Shift-constrained segments, and Alt/Option-drag freehand behavior documented above are absent in the app. Adobe documents Alt/Option-double-click straight closure for the Magnetic Lasso, not the Polygonal Lasso. Feather and Anti-alias are saved with the committed selection and applied to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; the marching-ants outline stays geometric, and there is no post-selection Feather command. Select and Mask is absent. This tool has no selection-combination controls; Quick Selection separately offers Add and Subtract, while shared mode controls and Intersect remain absent. See `docs/TOOLS-TOO-HARD.md` §"Selection combination modes". A click outside canvas bounds is clamped to the nearest valid point; Photoshop allows the polygon to extend past the edge. A single anchor remains a draft; a polygon requires at least three points before it can be committed.

Implementation:

- `src/tools/polygonSelection.ts:3`
- `src/tools/settings.ts:98`
- `src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:16`
- `src/components/Main/PolygonClickToolArea.tsx:922`
- `toolbar-mapping.ts:53`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/isolate-specific-areas-in-images-with-lasso-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/freehand-selections/draw-straight-edged-segments-of-a-selection-border.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html>
- <https://helpx.adobe.com/photoshop/using/selecting-lasso-tools.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/polygonal-lasso-tool.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://www.photoshopessentials.com/basics/selections/polygonal-lasso-tool>
- <https://helpx.adobe.com/photoshop/web/edit-images/make-selections/create-selections-with-lasso-tool.html>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>

---

### Magnetic Lasso Tool

`feather-magnetic-lasso`

Click a starting point and the border snaps to the strongest image edge within Width as you move the pointer.

The Magnetic Lasso tool is an edge detector you drive by hand. You click once to set a fastening point, then move the pointer along the object and the live segment snaps to the strongest edge it can find within the detection Width, laying down extra fastening points at the Frequency interval to anchor what it has already traced. A click adds a manual fastening point where the automatic ones guessed wrong, and closing on the start point finishes the loop. It is the fastest way to select a well-defined object against a high-contrast background, and it is unavailable on 32-bits-per-channel images. This description is of Photoshop 2023 through 2026.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | In this app                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next trace combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the trace set the same four modes. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the lasso family.                                             | `missing`                                                                     |
| Feather                                       | Softens the border over a radius in pixels, default 0. Photoshop also allows Feather to be applied after a selection through Select > Modify > Feather; this app only applies its stored value when the selection is copied. Adobe documents a 0–1000 pixel scripting range but does not state the desktop options-bar maximum.                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:272` |
| Anti-alias                                    | On by default. Anti-alias smooths the selection edge. In this app, the setting is stored with the selection and affects the copied pixels only; turning it off leaves a harder, aliased edge. Photoshop applies Anti-alias to the selection channel itself, so this app behavior is partial.                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:351` |
| Width                                         | The detection width in pixels, entered as a value rather than chosen from a list. The tool detects edges only within that distance of the pointer, and Caps Lock swaps the pointer for a circle of exactly that size. The left and right bracket keys change it by one pixel while the tool is tracing. The app range is 1–64 px; current Adobe desktop help does not state a maximum, while an archived Photoshop CC 2015 reference gives 1–256 px. Current-version range parity is unverified. | `partial` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:285` |
| Contrast                                      | The lasso's sensitivity to edges, entered as a percentage from 1% to 100%. A higher value detects only edges that contrast sharply with their surroundings; a lower value detects lower-contrast edges. The app enforces Adobe's documented range. The comma and period keys for Contrast adjustment are documented by Adobe evangelists (Julieanne Kost) but not in Adobe's official help pages and are not implemented here.                                                                   | `partial` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:298` |
| Frequency                                     | The rate at which the lasso sets fastening points, from 0 to 100. Adobe states it as "A higher value anchors the selection border in place more quickly"; that a higher value also lays fastening points down more densely is the third-party reading this description's inversion finding rested on, not Adobe's wording. Frequency 0 = longest anchor span (120 px), Frequency 100 = shortest (8 px).                                                                                          | `present` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:311` |
| Snap                                          | How strongly the cursor is pulled toward detected edges (0–100%). Lower values reduce over-snapping when the edge detector is too aggressive.                                                                                                                                                                                                                                                                                                                                                    | `present` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:324` |
| Smooth                                        | Simplifies the finished path to remove jitter (0–10 px). Higher values reduce point count but can round fine details.                                                                                                                                                                                                                                                                                                                                                                            | `present` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:338` |
| Stylus Pressure                               | A checkbox that narrows the detection width as stylus pressure increases, so the tool is more precise where you press harder. Shown only when a tablet is in use.                                                                                                                                                                                                                                                                                                                                | `missing`                                                                     |
| Preview Feather                               | Shows a translucent wide outline while drawing to indicate the approximate feather falloff area.                                                                                                                                                                                                                                                                                                                                                                                                 | `present` — `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:356` |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.                                                                                                                                | `missing`                                                                     |

**Modifiers**

- **Alt** — Draws a freehand segment instead of a snapping one; released, the tool resumes snapping. This is a geometry modifier, distinct from the combination-mode Alt below.
- **Alt** — Alt/Option-double-click closes the border with a straight segment rather than a magnetic one.
- **Shift** — Sets the trace to Add to Selection. If pressed after the trace starts, applies from that point forward.
- **Alt** — Set as the combination mode, sets the trace to Subtract From Selection. If pressed after the trace starts, applies from that point forward.
- **Shift+Alt** — Sets the trace to Intersect With Selection. If pressed after the trace starts, applies from that point forward.

**Shortcuts**

- `L` — Selects the Magnetic Lasso. All three lasso tools share L, so pressing it again re-selects this one rather than cycling; Shift+L is the cycling key. With no document open, L has no effect.
- `Shift+L` — Cycles between the Lasso, Polygonal Lasso and Magnetic Lasso tools. With no document open, Shift+L has no effect.
- `Caps Lock` — Replaces the pointer with a circle the width of the detection area, while the tool is selected but not in use. With no document open, Caps Lock has no effect.
- `[` — Decreases the detection Width by one pixel while tracing; with Shift, drops it to the minimum (1 px). With no document open, [ has no effect.
- `]` — Increases the detection Width by one pixel while tracing; with Shift, raises it to the maximum (256 px). With no document open, ] has no effect.
- `,` — Decreases Contrast while tracing; with Shift, drops it to the minimum (0% in app, 1% in Photoshop). This shortcut is documented by Adobe evangelists (Julieanne Kost) but not in Adobe's official help pages. With no document open, , has no effect.
- `.` — Increases Contrast while tracing; with Shift, raises it to the maximum (100%). This shortcut is documented by Adobe evangelists (Julieanne Kost) but not in Adobe's official help pages. With no document open, . has no effect.
- `Return` — Closes the border, or moves focus to the Feather field when no border is open. With no document open, Return has no effect.
- `Delete` — Removes the most recent fastening point. With no document open, Delete has no effect.

**In this app:** `partial` — The magnetic machinery is real: Width, Contrast and Snap feed an edge detector, Frequency controls automatic fastening points, and Smooth simplifies the traced path. (1) Frequency matches Adobe’s documented 0–100 range and direction: the app maps 0 to the longest anchor span and 100 to the shortest, so higher values anchor sooner. (2) Feather and Anti-alias are stored in selection metadata but read only when copying the selection; unlike Photoshop, they do not affect the selection channel itself. Turning Anti-alias off leaves the copied edge aliased, and Feather does not soften the marching-ants selection. Photoshop also allows Feather after selection through Select > Modify > Feather, which this app does not provide. The app Width slider is capped at 64 px; Adobe’s current desktop guide gives no maximum, while an archived Photoshop CC 2015 reference gives 1–256 px, so current-version range parity is unverified. Snap, Smooth, and Preview Feather are app-specific controls. Alt temporarily draws a freehand segment in this app; the other combination-mode modifiers and the Caps Lock, bracket, comma and period shortcuts are not implemented.

Implementation:

- `src/tools/featherMagneticLasso.ts:4`
- `src/tools/featherMagneticLasso.ts:43`
- `src/tools/settings.ts:114`
- `src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:272`
- `src/components/Main/FeatherMagneticLassoToolArea.tsx:391`
- `src/components/Main/FeatherMagneticLassoToolArea.tsx:476`
- `src/components/Main/FeatherMagneticLassoToolArea.tsx:458`
- `src/util/selection.ts:752`
- `src/util/selection.ts:755`
- `toolbar-mapping.ts:54`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/isolate-specific-areas-in-images-with-lasso-tool.html>
- <https://helpx.adobe.com/photoshop/using/selecting-lasso-tools.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/magnetic-lasso-tool.html>
- <https://helpx.adobe.com/archive/en/photoshop/cc/2015/photoshop_reference.pdf>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://www.adobe.com/products/photoshop/feather-edges.html>
- <https://www.photoshopessentials.com/basics/selections/magnetic-lasso-tool>
- <https://www.lifewire.com/magnetic-lasso-tool-in-adobe-photoshop-4077747>
- <http://www.jkost.com/pdf/photoshop/cs3/PSTips&Tech.pdf>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>

---

### Magic Wand Tool

`magic-wand` · **W**

Click a color to select every pixel within Tolerance of it — only the adjacent ones, or the whole image if Contiguous is off.

The Magic Wand tool selects by color and tone rather than by shape: one click takes every pixel whose value falls within Tolerance of the pixel you clicked. With Contiguous on, that flood is limited to the connected region around the click; with it off, the same color range is taken everywhere in the image, which is how a sky repeated in a reflection is caught in one click. It is at its best on large flat areas such as a plain background, and it is widely reported as unavailable on Bitmap and 32-bits-per-channel images — an exclusion Adobe states for the 32-bit half, listing the Wand by name: "All tools in the toolbox except: Magnetic Lasso, Magic Wand, …". The Bitmap half is the half no Adobe page states. Each click within one tool session adds to or subtracts from the selection, so the same tolerance can be dialled in and re-clicked until the region is right. It shares its keyboard key and its Tools-panel flyout with the Quick Selection tool, and the two are the two ways to take the same contiguous region: the Wand takes it by color similarity from a single click, the Quick Selection takes it by following an image edge with a brush, which is why the Wand is better on a flat area and the brush is better on a soft one. This description is of Photoshop 2025 through 2026.

**Options bar**

| Control                                       | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | In this app                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| New / Add To / Subtract From / Intersect With | Four buttons that set how the next click combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). Holding Shift/Option or Alt/Option while clicking sets the same modes for that click. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the wand and quick selection.                                                                                                                                                | `missing`                                                             |
| Sample Size                                   | Sets how much of the image is sampled to influence selection sensitivity — point sample, or a 3 by 3 or 5 by 5 neighbourhood of the clicked pixel. A wider sample averages out noise in the sampled color at the cost of picking up more of its surroundings. The menu also includes 11×11, 31×31, 51×51, and 101×101 Average options in current Photoshop.                                                                                                                                                                                                                     | `missing`                                                             |
| Tolerance                                     | The range of selected color values, from 0 (narrow, exact match only) to 255 (broad). Adobe states the range and no default; the 32 default is a third-party claim, and one of the pages carrying it is Adobe's Photoshop Elements documentation, which is a different product. A low value selects colors very similar to the pixel you click; a higher value selects a broader range either side of it. The app uses a 0–100 scale converted to 0–255 internally.                                                                                                             | `partial` — `src/components/ToolbarsRight/MagicWand/MagicWand.tsx:63` |
| Smooth                                        | Simplifies the traced boundary (0–8 px). Higher values reduce boundary complexity but can round fine details. This is an app-specific control; Photoshop does not expose Smoothing on the Magic Wand options bar.                                                                                                                                                                                                                                                                                                                                                               | `present` — `src/components/ToolbarsRight/MagicWand/MagicWand.tsx:82` |
| Anti-alias                                    | On by default, per the third-party and Elements pages that state it — Adobe's current page describes the effect without naming a default. Smooths the stair-stepped edge a pixel-accurate selection leaves behind, and Adobe's own current page on softening selection edges names this tool among those that can be anti-aliased. Anti-alias applies to the selection channel.                                                                                                                                                                                                 | `missing`                                                             |
| Contiguous                                    | On by default, on the same third-party and Elements authority rather than an Adobe desktop sentence. When selected, only adjacent areas of similar color are taken; when deselected, every pixel using the same colors is selected throughout the entire image. The app implements 4-connected contiguity.                                                                                                                                                                                                                                                                      | `present` — `src/components/ToolbarsRight/MagicWand/MagicWand.tsx:77` |
| Sample All Layers                             | Reported off by default, which is a CS5-era third-party claim and not an Adobe sentence. When selected, colors are sampled from all the visible layers; when deselected, only the active layer is sampled.                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                             |
| Feather                                       | Pixel radius, default 0, set before the click. Adobe's current desktop help page on softening selection edges (updated 2026-02-23) lists the tools that can be feathered and the wand is **not** among them. Adobe's mobile page for this tool (updated 2025-07-02) says to "access the more menu and adjust the **Feather** slider", and the UXP `Selection` reference has a `feather` argument defaulting to 0 on selection-creating calls. The desktop options bar as documented in 2025–2026 carries no Feather control; whether it did in an earlier release is unsettled. | `missing`                                                             |
| Select and Mask                               | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document. This tool's own page ends by naming it: "Select Select and Mask to further refine or preview the selection as a mask."                                                                                        | `missing`                                                             |

**Modifiers**

- **Shift** — Clicking with Shift held adds the clicked region to the current selection for that click. If pressed after the click, has no effect on that click.
- **Alt** — Clicking with Alt held subtracts the clicked region from the current selection for that click. If pressed after the click, has no effect on that click.
- **Shift+Alt** — Clicking with both held keeps only the overlap between the clicked region and the current selection. If pressed after the click, has no effect on that click.

**Shortcuts**

- `W` — Selects the Magic Wand. The wand and the Quick Selection share W, so pressing it again re-selects this one rather than cycling; Shift+W is the cycling key. With no document open, W has no effect.
- `Shift+W` — Switches between the Magic Wand and the Quick Selection tools. With no document open, Shift+W has no effect.

**In this app:** `partial` — The app exposes a 0–100 tolerance slider, Contiguous and a Smooth control, and reports the matching-pixel count. Tolerance uses the app’s four-channel RGBA distance rather than Photoshop’s 0–255 control and matching metric. The wand samples the merged visible document canvas; there is no active-layer versus Sample All Layers choice. Its click handler does not read Shift or Alt and commits a fresh selection, so Photoshop’s Add, Subtract and Intersect modes and their click modifiers are absent. Contiguous selects the 4-connected region; when disabled, every matching pixel in the image is selected. Every boundary loop is retained, including disconnected regions and holes. Ordinary results store compound contours. Results that exceed the vector-boundary budget use an authoritative packed one-bit mask when the document remains within the raster-area limit; color-based selection tools are unavailable above that limit. The app derives pixel coverage from its geometry when a raster operation needs it; it does not keep Photoshop’s editable 8-bit selection channel. Smooth simplifies the traced boundary and can change which pixels the outline covers rather than refining an alpha edge. Refine Edge and Select Similar are absent.

Implementation:

- `src/tools/magicWand.ts:3`
- `src/tools/settings.ts:126`
- `src/components/ToolbarsRight/MagicWand/MagicWand.tsx:63`
- `src/components/Main/MagicWandToolArea.tsx:58`
- `src/util/magicWand.ts:31`
- `toolbar-mapping.ts:59`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/automatic-color-based-selections/select-areas-by-color-with-the-magic-wand-tool.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/magic-wand-tool.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/select-by-color-magic-wand.html>
- <https://helpx.adobe.com/ca/photoshop-elements/using/making-selections.html>
- <https://www.photoshopessentials.com/basics/selections/magic-wand-tool>
- <https://www.adobe.com/products/photoshop/refine-edge.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://helpx.adobe.com/photoshop/using/high-dynamic-range-images.html>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>

---

### Quick Selection Tool

`quick-selection`

Brush over an object and the selection grows along the image edges you cross; brush again to add.

The Quick Selection tool is a brush that paints a selection. Drag over an object to expand the selection along defined image edges. Its brush settings include Size, Hardness, Spacing, Angle and Roundness, with an option for pen-pressure or stylus-wheel size sensitivity. The current Quick Selection guide lists New, Add to and Subtract from selection modes, plus Sample All Layers, Enhance Edge and Select and Mask. Adobe’s current general Intersect guide applies its instructions to “any selection tool.” A selection-combination tutorial includes Quick Selection among tools with combination options, then gives general Intersect instructions without showing a Quick Selection-specific Intersect step. These broader sources do not reconcile the dedicated guide’s shorter list, so the exact current Options-bar mode list remains unclear. Adobe’s 2019 keyboard reference separately excludes Quick Selection from the Shift+Alt/Option intersect gesture. Adobe describes the tool as expanding a selection along defined edges; it does not publish the internal edge-detection algorithm.

**Options bar**

| Control           | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | In this app                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Tool presets      | The preset picker every Photoshop tool carries, for saving and recalling this tool's whole option-bar state. It is the leftmost item on the bar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `missing`                                                                        |
| Selection mode    | Adobe’s current Quick Selection guide lists New, Add to and Subtract from. Its general Intersect guide applies its instructions to “any selection tool.” A selection-combination tutorial includes Quick Selection among tools with combination options, then gives general Intersect instructions without showing a Quick Selection-specific Intersect step. Those broader sources do not reconcile the dedicated guide’s shorter list, so the exact current Options-bar mode list remains unclear. Adobe’s 2019 keyboard reference excludes Quick Selection from the Shift+Alt/Option intersect gesture. Adobe documents temporary Shift-add and Alt/Option-subtract while brushing; this app implements both gestures but has no Intersect mode. | `partial` — `src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:148` |
| Size              | The brush diameter, taken from the brush preset picker that also carries Hardness, Spacing, Angle and Roundness. The brush is the whole mechanism: the region grows outward from under the cursor and stops where the image edge is, so the brush diameter sets how much of the image the tool is allowed to reason about, and a smaller brush gives a more accurate result — which is why it is the control a user reaches for at a soft edge. Photoshop exposes size and hardness directly in the options bar.                                                                                                                                                                                                                                    | `partial` — `src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:111` |
| Tolerance         | The color similarity threshold (0–100%). Higher values include more color variation in the selection expansion. This is an app-specific control; Photoshop does not expose Tolerance on the Quick Selection options bar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `present` — `src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:129` |
| Select and Mask   | Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document. This tool's own page ends by naming it: "Select Select and Mask to refine the selection further."                                                                                                                                                                                                                                                                                 | `missing`                                                                        |
| Select Subject    | AI-powered button (added CC 2020) that automatically detects and selects the most prominent subject in the image. Click the arrow beside it (added 23.5) to choose Device (local, faster) or Cloud (server, more accurate, requires internet) processing. Appears in the Options Bar when Quick Selection, Object Selection or Magic Wand is active.                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                                        |
| Sample All Layers | When selected, the selection is made from all the visible layers instead of only the currently selected layer, so a subject on one layer can be selected against a background on another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                                        |
| Enhance Edge      | Automatically improves selection edges by making them smoother and more refined. Adobe's current desktop documentation calls this Enhance Edge; the older Auto-Enhance label appears in earlier material and in the narrow options bar mode (Preferences > Workspace).                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `missing`                                                                        |

**Modifiers**

- **Shift** — Temporarily adds the painted area to the existing selection while brushing. If released before the brush stroke ends, reverts to the bar mode.
- **Alt** — Alt/Option temporarily subtracts the painted area while brushing. If released before the brush stroke ends, reverts to the bar mode.

**Shortcuts**

- `W` — Selects the Quick Selection. The wand and the Quick Selection share W, so pressing it again re-selects this one rather than cycling; Shift+W is the cycling key. With no document open, W has no effect.
- `Shift+W` — Switches between the Magic Wand and the Quick Selection tools. With no document open, Shift+W has no effect.
- `[` — Decreases the Quick Selection brush size. Adobe Learn directly demonstrates this key in its Quick Selection tutorial. With no document open, [ has no effect.
- `]` — Increases the Quick Selection brush size. Adobe Learn directly demonstrates this key in its Quick Selection tutorial. With no document open, ] has no effect.

**In this app:** `partial` — The app offers Size (1–500 px), Tolerance (0–100%), and Add or Subtract. Adobe Photoshop also provides New selection, brush Hardness, Spacing, Angle and Roundness, pen-pressure sensitivity, Sample All Layers, Enhance Edge and Select and Mask; those controls are not implemented here. Adobe’s current general Intersect guide applies its instructions to “any selection tool.” A selection-combination tutorial includes Quick Selection among tools with combination options, then gives general Intersect instructions without showing a Quick Selection-specific Intersect step. The dedicated current guide lists only New, Add and Subtract, so Adobe’s exact current mode list is unclear. Adobe’s published keyboard-shortcut reference excludes Quick Selection from the Shift+Alt/Option intersect gesture. The app reads the merged visible document canvas, so it always samples the composite rather than offering a layer-sampling choice. It samples the stroke at fixed 25% brush-diameter spacing and grows a 4-connected RGBA-tolerance flood fill from sparse points inside each round brush stamp. This is not Photoshop’s image-edge-following Quick Selection algorithm, and the app-only Tolerance control exposes that difference. Holding Shift temporarily adds, and holding Alt/Option temporarily subtracts, for the portion of the stroke where each modifier is held. The app has no Intersect mode and does not implement bracket-key resizing or Shift+Alt intersection. Add and Subtract strokes begin from the active selection rasterized to binary pixel membership. Simple results are stored as compound contours; highly fragmented results use an authoritative packed one-bit mask. Fractional positioning and antialiased coverage are quantized when an existing selection is edited, because the app has no persistent 8-bit selection channel. Quick Selection commits its own `quick-selection` provenance, and preserves disconnected regions and holes in either representation.

Implementation:

- `src/tools/quickSelection.ts:52`
- `src/tools/quickSelection.ts:95`
- `src/tools/quickSelection.ts:144`
- `src/tools/quickSelection.ts:186`
- `src/tools/quickSelection.ts:230`
- `src/tools/settings.ts:308`
- `src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:111`
- `src/components/Main/QuickSelectionToolArea.tsx:90`
- `toolbar-mapping.ts:70`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/select-area-intersected-by-other-selections.html>
- <https://helpx.adobe.com/lt/photoshop/how-to/add-to-subtract-from-selections.html>
- <https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf?TVGll=wnKKa>
- <https://helpx.adobe.com/photoshop/desktop/get-started/settings-and-preferences/view-keyboard-shortcuts.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/automatic-color-based-selections/paint-a-selection-with-quick-selection-tool.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/quick-selection-tool.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/use-quick-selection-tool.html>
- <https://www.adobe.com/learn/photoshop/web/selection-tools-basics>
- <https://helpx.adobe.com/photoshop/web/edit-images/make-selections/automate-selections-with-quick-selection-tool.html>
- <https://asktimgrey.com/2021/04/07/controlling-the-quick-selection-tool>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html>
- <https://helpx.adobe.com/photoshop/using/create-temporary-quick-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/selection-tools-overview.html>
- <https://www.adobe.com/learn/photoshop/web/use-quick-selection-tool>
- <https://www.adobe.com/learn/photoshop/web/compositing>
- <https://www.photoshopessentials.com/basics/selections/quick-selection-tool>
- <https://cod.pressbooks.pub/photoshopmastery1250/chapter/selections>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>
- <https://jkost.com/blog/2017/05/brushes-and-painting-tool-shortcuts-in-photoshop-cc.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html>
- <https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/create-brush-set-painting-options.html>
- <https://www.adobe.com/products/photoshop/feather-edges.html>

---

## Painting and erasing

Long-form research, provenance and unverified claims: [`src/tools/descriptions/paint.notes.md`](../src/tools/descriptions/paint.notes.md).

### Brush Tool

`brush` · **B**

Paints the foreground color onto the layer in strokes: Opacity caps a single stroke, Flow builds it up, and the tip is stamped at Spacing intervals.

The Brush is Photoshop's general painting tool. Click and drag to lay down a stroke of the foreground color on the active layer. The options bar carries the tip, the blend Mode, Opacity, Flow, Airbrush and stroke Smoothing; the Brush panel behind it carries the tip's Spacing, shape dynamics, scattering and texture. Opacity is a per-stroke ceiling — a stroke never exceeds the set level however many times the pointer crosses the same pixels, and a new stroke re-applies it. Flow is the per-dab build-up inside that ceiling, so one slow pass with low Flow is lighter than the same pass at 100%, and a low Flow with a low Spacing builds up faster where dabs overlap.

**Options bar**

| Control                         | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | In this app                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Tool Preset Picker              | A dropdown at the far left of the options bar, beside the tool icon, that saves and recalls a whole options-bar state for the active tool. Adobe's own current documentation places it explicitly: "You can also select the Tool Presets dropdown menu next to the tool at the upper-left of the Options bar", with a Create New Tool Preset icon on it. It is also the only per-tool reset on the bar, offering Reset Tool and Reset All Tools — which is what makes it the escape hatch from per-tool stickiness.                                                                                                                                                                                                                 | `missing`                                                      |
| Brush Preset Picker             | The tip thumbnail and the chevron beside it, and the leftmost of the bar's own controls once the Tool Preset Picker is set aside. Clicking it opens a popout from which the tip's Size and Hardness can be changed temporarily, plus an Angle/Roundness drag widget, a settings gear, a New Preset button and a grid of tip thumbnails. Size is the tip diameter in pixels, 1 to 5000. Current Photoshop carries no top-bar Size and no top-bar Hardness for this tool: both live in this popout and in the Brush Settings panel, and the popout is where a temporary change is made. The settings-snapshot picker this app renders in the same position is not standing in for the Tool Preset Picker.                             | `partial` — `src/components/ToolbarsRight/Paint/Paint.tsx:137` |
| Toggle the Brush Settings panel | The button immediately right of the Brush Preset Picker, third from the left of the bar's own controls. Opens the Brush Settings panel, where Brush Tip Shape, Shape Dynamics, Scattering, Texture, Dual Brush, Color Dynamics, Transfer, Brush Pose, Noise, Wet Edges, Airbrush, Smoothing and Protect Texture live.                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                      |
| Mode                            | The blend mode the stroke composites with. The app offers sixteen canvas compositing operations: Normal, Darken, Multiply, Color Burn, Lighten, Screen, Color Dodge, Overlay, Soft Light, Hard Light, Difference, Exclusion, Hue, Saturation, Color and Luminosity. Photoshop additionally offers Behind for the Brush and Clear for the painting tools, but those values are not present in this bar. Default Normal. Adobe’s blending-mode page lists 11 modes for 32-bit images; its 32-bpc HDR support page lists 15 for 32-bpc HDR images. Since 32-bpc HDR is a 32-bit scope, the lists overlap, and Adobe does not reconcile their different counts. The blending-mode page says availability varies by tool and image mode. | `partial` — `src/components/ToolbarsRight/Paint/Paint.tsx:131` |
| Opacity                         | A label with a numeric field, 0 to 100 percent. Default 100. A hard ceiling for one stroke, not a per-dab rate. The app seeds its Brush at 100 percent, matching Photoshop's 100.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `present` — `src/components/ToolbarsRight/Paint/Paint.tsx:123` |
| Always Use Pressure for Opacity | A toggle that forces stylus pressure to drive opacity regardless of the numeric field and of the tip's own Transfer settings. Off by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                      |
| Flow                            | A label with a numeric field, 0 to 100 percent. Default 100. The per-dab build-up rate inside the Opacity ceiling.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                      |
| Airbrush                        | A toggle that keeps stamping while the pointer is stationary, so a stroke that stops still darkens up to Opacity. With it on, the number keys drive Flow and Shift with them drives Opacity, the reverse of the normal binding.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                      |
| Smoothing                       | A numeric field, 0 to 100 percent, beside a gear. Default 10. The amount of stroke smoothing. Of the controls on this bar, three carry across to the Pencil and the Eraser's bars: Opacity, Smoothing and Symmetry. The gear beside it opens Smoothing Options.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/util/draw.ts:96`                              |
| Smoothing Options               | The gear beside Smoothing. Four independent checkboxes — Pulled String Mode, Stroke Catch-up, Catch-up on Stroke End and Adjust for Zoom — with defaults Stroke Catch-up on, Adjust for Zoom on, and the other two off. Checking Pulled String Mode greys out the two catch-up modes.                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                      |
| Brush Angle                     | A numeric field of degrees beside a small tip widget, placed after Smoothing and before Symmetry. It sets the exact tip angle for the stroke and is the precise counterpart to the Angle widget inside the Brush Preset picker popout. It does nothing on a round tip.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `missing`                                                      |
| Always Use Pressure for Size    | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics. On by default for the Hard Round class of presets and off for most others.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                      |
| Symmetry                        | A butterfly button. Offers Vertical, Horizontal, Dual Axis, Diagonal, Wavy, Circle, Spiral, Parallel Lines, Radial (2 to 12 segments) and Mandala (3 to 10 segments), so every dab is mirrored live. Present for the Brush, the Pencil and the Eraser only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `missing`                                                      |

**Modifiers**

- **Alt** — Temporarily switches to the Eyedropper for the duration of the press, so a color can be sampled from the canvas without leaving the Brush. NOT IMPLEMENTED in this app — no Alt handling in DrawToolArea for paint tools.
- **Shift** — Constrains the stroke to a straight line: click once, then Shift-click a second point and the stroke is drawn between the two. NOT IMPLEMENTED for Brush/Pencil/Color Replacement in this app — only Eraser implements Shift straight-line constraint.

**Shortcuts**

- `B` — Selects the Brush Tool.
- `Shift+B` — Photoshop cycles Brush, Pencil, Color Replacement and Mixer Brush. THIS APP cycles its three implemented group members (Brush, Pencil and Color Replacement); Mixer Brush is absent.
- `0–9` — In current Photoshop, bare number keys 0–9 set Brush Opacity: 0 = 100%, 1 = 10%, and two quick digits set an exact percentage. This app binds only 0 and 1.
- `Shift+0–9` — Shift+number sets Flow and two quick digits set an exact percentage; this app does not implement numeric Flow shortcuts. The 2019 generic reference notes that with Airbrush enabled bare numbers set Flow and Shift+number sets Opacity.
- `[` — Decreases the tip size.
- `]` — Increases the tip size.
- `0` — Sets Opacity to 100 percent while the Brush is active.
- `1` — Sets Opacity to 10 percent while the Brush is active.

**In this app:** `partial` — A real painting tool, and the closest of the seven: a drag paints the foreground colour, one mouse-up is one history state, and Opacity behaves as Photoshop's per-stroke ceiling because the stroke is a single alpha-weighted pass over the whole path, though the bar seeds it at 100 percent, matching Photoshop's 100. The divergences are structural. There is no Flow and therefore no within-stroke build-up; there is no tip, so no Hardness, Spacing, angle, roundness, shape dynamics, scattering or texture, and so no Brush Angle; there is no Airbrush, no stylus pressure, no symmetry and no Brush Settings panel. Mode offers sixteen canvas compositing operations rather than Photoshop's 29 for this tool, and it is applied to the layer the stroke creates rather than to the stroke's own pixels. The Size the app renders directly on the bar is the app's own addition — current Photoshop carries no top-bar Size or Hardness here, both living in the Brush Preset picker popout and the Brush Settings panel — and it is capped at 500 px, not the 5000 the picker offers, because a stroke is rasterized into a canvas padded by the full tip width and committed as its own layer. Smoothing is real but a different algorithm: it pulls each sampled interior point toward the midpoint of its neighbours, whereas Photoshop's is a trailing anchor over the raw input stream, so the app has no catch-up and no pulled-string slack. The largest divergence is not in the bar at all — a brush stroke is committed by creating a NEW layer rather than by painting the active one. One caveat on the bindings above, and it is narrower than an earlier version of this record claimed: `B` selects the tool, and the four shortcut rows that follow it ARE implemented. `AppKeyboardShortcuts.tsx` keeps a per-tool `tipSizeField` table and a per-tool `opacityField` table, the brush appears in both, and `[`, `]`, `0` and `1` are registered against them — so `[` and `]` step the tip size by one pixel and `0` and `1` set Opacity to 100% and 10%. The Alt and Shift modifiers above are Photoshop's own and the app binds neither: `AppKeyboardShortcuts.tsx` is the complete global table, it registers no Alt override and no Shift constraint for any paint tool, and `altKey` in a pointer handler is read only by the shape, the magnetic lasso, the elliptical selection and the clone stamp. Adobe documents numeric Opacity/Flow bindings, but this app does not implement digits `2`–`9`, two-digit exact Opacity, or numeric Flow shortcuts; only `0` and `1` set Brush Opacity. A press and release at one point paints a single dab. Pointer-move previews are coalesced with `requestAnimationFrame`, and the final pointer-up coordinate is flushed before commit.

Implementation:

- `src/tools/toolProcessors.ts:276`
- `src/tools/brush.ts:70`
- `src/components/ToolbarsRight/Paint/Paint.tsx:43`
- `src/components/Main/DrawToolArea.tsx:143`
- `src/tools/brush.ts:109`
- `src/contexts/layer-utils.ts:230`
- `src/tools/settings.ts:140`
- `src/components/Common/AppKeyboardShortcuts.tsx:88`
- `src/components/Common/AppKeyboardShortcuts.tsx:101`

Sources:

- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/paint-with-brush-or-pencil-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/choose-colors/choose-a-color-while-painting.html>
- <https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf>
- <https://asktimgrey.com/2023/09/01/flow-versus-opacity-for-brushes>
- <https://photoshopcafe.com/use-flow-opacity-photoshop-brushes>
- <https://community.wacom.com/en-us/guide-to-photoshop-brushes-pt-1/>
- <https://flylib.com/books/en/4.462.1.114/1/>
- <https://asktimgrey.com/2017/03/21/pencil-brush-shape/>
- <https://web.archive.org/web/20201111235536/https:/helpx.adobe.com/photoshop/using/whats-new/2018.html>
- <https://helpx.adobe.com/photoshop/using/paint-symmetry.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/features-that-support-32-bpc-hdr-images.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps-reference/modules/constants>
- <https://helpx.adobe.com/ca/photoshop/desktop/repair-retouch/clean-restore-images/healing-brush-tool.html>
- <https://www.tipsquirrel.com/5-awesome-icon-buttons-might-know-photoshop/>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html>
- <https://www.glensmith.co.uk/photoshop/brush>
- <https://www.practicalphotoshop.com/downloads/Practical-Photoshop-2022-Level1-sample-chapters.pdf>
- <http://www.jkost.com/pdf/photoshop/cs3/PSTips&Tech.pdf>
- <https://community.adobe.com/questions-712/changing-brush-size-shortcuts-ctrl-alt-second-click-and-drag-1167556>

---

### Pencil Tool

`pencil`

Paints hard-edged, non-antialiased foreground lines, with an Auto Erase option that paints background over foreground at the stroke's start.

The Pencil is a Brush whose tip is always hard-edged, so its strokes never blend into the pixels underneath and never take a soft falloff however far the tip's hardness is reduced. It is the tool for pixel-level work, icons and hard-edged graphics, and it shares the Brush's slot in the Tools panel. Its one genuinely own control is Auto Erase, which is decided once when the drag begins: if the cursor is over the foreground color at that moment the stroke paints background color, and if it is over anything else the stroke paints foreground color. Crossing the other color mid-stroke does not switch modes.

**Options bar**

| Control                         | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | In this app                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Tool Preset Picker              | A dropdown at the far left of the options bar, beside the tool icon, that saves and recalls a whole options-bar state for the active tool, with a Create New Tool Preset icon on it and the Reset Tool / Reset All Tools items on its menu. Adobe's own current documentation places it explicitly: "You can also select the Tool Presets dropdown menu next to the tool at the upper-left of the Options bar".                                                                                                                                                                                                                                                                                                       | `missing`                                                      |
| Brush Preset Picker             | The tip thumbnail and its chevron, and the leftmost of the bar's own controls once the Tool Preset Picker is set aside. Clicking it opens a popout whose Size and Hardness change the tip temporarily, plus an Angle/Roundness widget, a settings gear, a New Preset button and a grid of tips. Size is the tip diameter in pixels, 1 to 5000. The Pencil offers hard-edged tips only, so its Hardness is fixed. Current Photoshop carries no top-bar Size and no top-bar Hardness for this tool, for the same reason as on the Brush. The settings-snapshot picker this app renders in the same position is not standing in for the Tool Preset Picker.                                                              | `partial` — `src/components/ToolbarsRight/Paint/Paint.tsx:137` |
| Toggle the Brush Settings panel | The button immediately right of the Brush Preset Picker, opening the Brush Settings panel.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `missing`                                                      |
| Mode                            | The blend mode the stroke composites with. The app offers sixteen canvas compositing operations: Normal, Darken, Multiply, Color Burn, Lighten, Screen, Color Dodge, Overlay, Soft Light, Hard Light, Difference, Exclusion, Hue, Saturation, Color and Luminosity. Photoshop additionally offers Clear for the Pencil, but that value is not present in this bar; Behind is Brush-only. Default Normal. Adobe’s blending-mode page lists 11 modes for 32-bit images; its 32-bpc HDR support page lists 15 for 32-bpc HDR images. Since 32-bpc HDR is a 32-bit scope, the lists overlap, and Adobe does not reconcile their different counts. The blending-mode page says availability varies by tool and image mode. | `partial` — `src/components/ToolbarsRight/Paint/Paint.tsx:131` |
| Opacity                         | A label with a numeric field, 0 to 100 percent. Default 100. A hard ceiling for one stroke. The app seeds its Pencil at 100 percent, matching Photoshop's 100.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `present` — `src/components/ToolbarsRight/Paint/Paint.tsx:123` |
| Always Use Pressure for Opacity | A toggle that forces stylus pressure to drive opacity regardless of the numeric field and of the tip's own Transfer settings. Off by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `missing`                                                      |
| Auto Erase                      | A checkbox, unique to the Pencil. Off by default. When on, a drag that begins over the foreground color erases to the background color, and a drag that begins over anything else paints the foreground color — decided at mouse-down, not per sample.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                      |
| Smoothing                       | A numeric field, 0 to 100 percent, beside a gear. Default 10. One of only four tools that carry it, with the Brush, the Mixer Brush and the Eraser.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `partial` — `src/util/draw.ts:96`                              |
| Smoothing Options               | The gear beside Smoothing: Pulled String Mode, Stroke Catch-up, Catch-up on Stroke End and Adjust for Zoom.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                      |
| Brush Angle                     | A numeric field of degrees beside a small tip widget, placed after Smoothing and before Auto Erase. It sets the exact tip angle for the stroke and is the precise counterpart to the Angle widget inside the Brush Preset picker popout. It does nothing on a round tip.                                                                                                                                                                                                                                                                                                                                                                                                                                              | `missing`                                                      |
| Always Use Pressure for Size    | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics. On by default for the Hard Round class of presets and off for most others.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `missing`                                                      |
| Symmetry                        | A butterfly button offering Vertical, Horizontal, Dual Axis, Diagonal, Wavy, Circle, Spiral, Parallel Lines, Radial and Mandala. Present for the Brush, the Pencil and the Eraser only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                      |

**Modifiers**

- **Alt** — Temporarily switches to the Eyedropper for the duration of the press. NOT IMPLEMENTED in this app — no Alt handling in DrawToolArea for paint tools.
- **Shift** — Click once, then Shift-click a second point and the stroke is drawn between the two as a straight line. NOT IMPLEMENTED for Brush/Pencil/Color Replacement in this app — only Eraser implements Shift straight-line constraint.

**Shortcuts**

- `B` — Photoshop selects Brush and Shift+B cycles Brush, Pencil, Color Replacement and Mixer Brush. THIS APP binds B to Brush; Shift+B cycles Brush, Pencil and Color Replacement, with Mixer Brush absent.
- `Shift+B` — Cycles the Brush group. THIS APP cycles Brush, Pencil and Color Replacement; Photoshop also includes Mixer Brush.
- `N` — Selects the Pencil Tool. NOT BOUND in this app — reached by cycling the Brush tile with Shift+B, where Photoshop binds it to N.
- `0–9` — In current Photoshop, bare number keys 0–9 set Pencil Opacity: 0 = 100%, 1 = 10%, and two quick digits set an exact percentage. This app binds only 0 and 1.
- `Shift+0–9` — Shift+number sets Flow and two quick digits set an exact percentage; this app does not implement numeric Flow shortcuts. The current Photoshop guide limits Airbrush mode to the Brush, so that exception does not apply to Pencil.
- `[` — Decreases the brush size to the next smaller preset diameter. On the Brush, Pencil, Eraser, Color Replacement Tool, Smudge, Dodge, Burn and Clone Stamp.
- `]` — Increases the brush size to the next larger preset diameter. On the Brush, Pencil, Eraser, Color Replacement Tool, Smudge, Dodge, Burn and Clone Stamp.
- `0` — Sets the brush Opacity to 100 percent. On the Brush, Pencil, Eraser, Color Replacement Tool and Clone Stamp.
- `1` — Sets the brush Opacity to 10 percent. On the Brush, Pencil, Eraser, Color Replacement Tool and Clone Stamp.

**In this app:** `partial` — The app renders the Pencil through the same bar factory as the Brush, with its own three synthetic presets, and its stroke is one round-capped pass of the same painter. That reproduces the hard edge, so the two agree on the one property that distinguishes them, but it is a hard edge by construction rather than by a hard tip: a round cap is aliased because the canvas rasterizes it that way, and there is no tip model that could be made soft. The Pencil's one own feature, Auto Erase, is absent entirely — there is no background color in the app's tool state, so the checkbox has nothing to decide between, and no component renders it. Mode offers sixteen canvas operations and is applied to the layer the stroke creates, not to the stroke's pixels. The Size the app renders directly on the bar is the app's own addition — current Photoshop carries no top-bar Size or Hardness here — and it is capped at 500 px rather than the 5000 the picker offers, and the shared bar seeds Opacity at 100 percent, matching Photoshop's 100. The `Alt` and `Shift` modifiers above are Photoshop's own and the app binds neither: `AppKeyboardShortcuts.tsx` is the complete global table, it registers no Alt override and no Shift constraint for any paint tool, and `altKey` in a pointer handler is read only by the shape, the magnetic lasso, the elliptical selection and the clone stamp. The `[`, `]`, `0` and `1` shortcut rows, by contrast, ARE implemented: the global table's `tipSizeField` and `opacityField` maps both list the pencil. The Pencil has no keyboard shortcut of its own here for the tool-select row: it is reached by cycling the Brush tile with Shift+B, where Photoshop binds it to N. As with the Brush, each stroke creates a new layer rather than painting the active one. Adobe documents numeric Opacity bindings, but this app does not implement digits `2`–`9`, two-digit exact Opacity; only `0` and `1` set Pencil Opacity.

Implementation:

- `src/tools/toolProcessors.ts:297`
- `src/components/ToolbarsRight/Paint/Paint.tsx:43`
- `src/components/Main/DrawToolArea.tsx:143`
- `src/tools/settings.ts:157`
- `src/components/Common/AppKeyboardShortcuts.tsx:88`
- `src/components/Common/AppKeyboardShortcuts.tsx:101`

Sources:

- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/paint-with-brush-or-pencil-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/choose-colors/choose-a-color-while-painting.html>
- <https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/auto-erase-with-the-pencil-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/features-that-support-32-bpc-hdr-images.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps-reference/modules/constants>
- <https://helpx.adobe.com/ca/photoshop/desktop/repair-retouch/clean-restore-images/healing-brush-tool.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=337>
- <https://www.oreilly.com/library/view/photoshop-elements-8/9780596809188/ch12s04.html>
- <https://www.dummies.com/article/the-new-partial-sketch-photoshop-elements-feature-259266>
- <https://asktimgrey.com/2025/08/08/pencil-versus-brush/>
- <https://asktimgrey.com/2017/03/21/pencil-brush-shape/>
- <https://flylib.com/books/en/4.462.1.114/1/>
- <https://www.glensmith.co.uk/photoshop/pencil>
- <https://helpx.adobe.com/photoshop/using/paint-symmetry.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html>

---

### Color Replacement Tool

`color-replacement`

Recolors the pixels it paints over with the foreground color while keeping their luminosity and texture, rather than covering them.

The Color Replacement Tool substitutes one color for another in a stroke, keeping the luminosity and the texture of what was underneath — Adobe describes its default options bar as maintaining a color's luminosity and saturation while replacing its hue. It works by painting through a Hue/Saturation/Color/Luminosity blend mode rather than compositing on top, so the foreground color should be left in Color mode. Sampling decides which color is the target — resampled continuously under the cursor, locked to the first click, or taken from the background swatch — and Limits decides how far the replacement spreads from the cursor. Adobe describes Tolerance qualitatively as a percentage: lower values match colors more similar to the sample, while higher values widen the range. The archived 2015 reference does not state numeric bounds, a default, or the matching algorithm. It is not a selection tool: there are no marching ants, and what separates it from the Paint Bucket is the trigger rather than the reach. The click that chooses the colour is the only sampling gesture, and with Limits set to Contiguous the replacement still floods the whole connected matching region from that one click, exactly as the bucket fills; Discontiguous is what confines it to the pixels under the brush.

**Options bar**

| Control                      | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | In this app                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Tool Preset Picker           | The leftmost button on the bar, applying a whole saved options-bar state in one action.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `missing`                                                                            |
| Brush Preset Picker          | The tip thumbnail and its chevron, opening a popout whose Size and Hardness change the tip temporarily, plus an Angle/Roundness widget, a settings gear, a New Preset button and a grid of tips. Size is the tip diameter in pixels, 1 to 5000, and it sets how much of the target colour the stroke reaches in Discontiguous mode; under Contiguous it seeds the flood rather than bounding it. This tool has no top-bar Size of its own — the popout is where Adobe puts it, which is why there is no Size row here. THIS APP DIVERGES: ColorReplacement.tsx renders a Size slider (1-200) directly on the bar, contradicting Adobe's design. | `missing`                                                                            |
| Mode                         | The blend mode that decides which component of the pixel is transferred. Hue, Saturation, Color and Luminosity are the ones that make the tool a replacement rather than a paint; Adobe says to keep it set to Color, and the default options bar does. THIS APP DIVERGES: ColorReplacement.tsx renders NO Mode control. The tool substitutes luminance directly via replaceColorPreservingLuminance rather than using canvas composite modes.                                                                                                                                                                                                  | `missing`                                                                            |
| Opacity                      | The strength of the replacement, 0 to 100 percent. Default 100.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `present` — `src/components/ToolbarsRight/ColorReplacement/ColorReplacement.tsx:162` |
| Sampling                     | Three small icons. Continuous resamples the color under the crosshair as you drag; Once locks the color of the first click for the whole stroke; Background Swatch replaces only areas containing the current background color. Adobe does not state which is the default; a third-party walkthrough of the current tool says Continuous. THIS APP DIVERGES: ColorReplacement.tsx renders a Sampling dropdown with "current-layer" \| "all-layers" (disabled) — wrong semantics entirely. Photoshop's Continuous/Once/Background Swatch are not represented.                                                                                    | `inert` — `src/components/ToolbarsRight/ColorReplacement/ColorReplacement.tsx:94`    |
| Limits                       | A dropdown. Contiguous replaces colors contiguous with the pixel under the pointer; Discontiguous replaces the sampled color wherever it occurs under the pointer; Find Edges replaces connected areas containing the sampled color while preserving the sharpness of shape. Adobe does not state which is the default; two third-party walkthroughs of the current tool say Contiguous. THIS APP DIVERGES: ColorReplacement.tsx LIMITS_OPTIONS has "contiguous" \| "discontinuous" — second entry is spelled "Discontinuous" where Adobe writes "Discontiguous". Find Edges missing.                                                           | `partial` — `src/components/ToolbarsRight/ColorReplacement/ColorReplacement.tsx:105` |
| Tolerance                    | A percentage slider: a lower percentage replaces colors more similar to the sampled color, while a higher percentage widens the range. Adobe's archived 2015 reference does not state numeric bounds, a default, or the matching algorithm. A CS3/CS4 manual transcript on third-party mirrors says 0–255, but that range is not corroborated by Adobe and is unresolved. Third-party tutorials commonly cite 30% as the default; Adobe does not establish it.                                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/ColorReplacement/ColorReplacement.tsx:121` |
| Anti-aliased                 | A checkbox giving the deposited color anti-aliased edges. On by default. THIS APP DIVERGES: Anti-aliased is NOT a control. Instead, a Smoothness slider (0-50, COLOR_REPLACEMENT_SMOOTHNESS_MAX) is rendered. colorReplacement.ts documents: "Adobe's Smoothness (Anti-aliased on older builds) runs 0-50, not 0-100."                                                                                                                                                                                                                                                                                                                          | `missing`                                                                            |
| Brush Angle                  | A numeric field of degrees beside a small tip widget, placed after Anti-alias. It sets the exact tip angle for the stroke and is the precise counterpart to the Angle widget inside the Brush Preset picker popout. It does nothing on a round tip.                                                                                                                                                                                                                                                                                                                                                                                             | `missing`                                                                            |
| Always Use Pressure for Size | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics. Off by default for most presets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                                            |

**Shortcuts**

- `B` — Photoshop selects Brush with B and Shift+B cycles Brush, Pencil, Color Replacement and Mixer Brush. THIS APP binds B to Brush; Shift+B cycles its three implemented members, with Mixer Brush absent.
- `Shift+B` — Cycles the Brush group. THIS APP cycles Brush, Pencil and Color Replacement; Photoshop also includes Mixer Brush.

**In this app:** `partial` — A click samples the active layer color to replace; later drags use the live foreground color and commit the substitution to the active layer. The implementation preserves luminance with an additive offset, has no live preview, and returns no history operation when nothing matches. Photoshop describes Tolerance qualitatively as a percentage: lower values select more similar colors and higher values widen the range. Adobe does not state numeric bounds, a default, or the matching algorithm. Third-party CS3/CS4 manual transcripts report 0-255 and third-party tutorials commonly cite 30%; neither numeric claim is established by Adobe. The app uses a 0-100 slider and squared RGB-distance threshold; exact Photoshop parity is unverified. Limits offers Contiguous and misspelled Discontinuous but omits Find Edges. Sampling is a disabled dropdown with Current Layer/All Layers rather than Photoshop Continuous/Once/Background Swatch. Mode and Anti-aliased controls are absent; the app adds Smoothness and a 1-200 px Size slider on the bar, unlike the Photoshop Brush Preset picker placement. Opacity is live. The app has no tip pressure, Brush Angle, or Tool Preset Picker.

Implementation:

- `src/tools/toolsMap.ts:138`
- `src/components/ToolbarsRight/ColorReplacement/ColorReplacement.tsx:71`
- `src/components/Main/ColorReplacementToolArea.tsx:141`
- `src/tools/colorReplacement.ts:182`
- `src/tools/colorReplacement.ts:313`
- `src/tools/toolProcessors.ts:310`
- `src/tools/settings.ts:174`
- `src/components/Common/AppKeyboardShortcuts.tsx:796`
- `src/components/Common/AppKeyboardShortcuts.tsx:804`

Sources:

- <https://www.photoshopessentials.com/photo-editing/photoshop-color-replacement-tool-tutorial>
- <https://helpx.adobe.com/archive/en/photoshop/cc/2015/photoshop_reference.pdf>
- <https://adobe.manymanuals.com/software/photoshop-cs4/user-manual-35148/215>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=209>
- <https://www.glensmith.co.uk/photoshop/color-replace>
- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://www.photoshopessentials.com/photo-editing/color-replacement-tool/>
- <https://www.creativebloq.com/how-to/photoshop-colour-change>
- <https://design.tutsplus.com/tutorials/how-to-use-the-color-replacement-tool-in-photoshop--cms-39825>
- <https://flylib.com/books/en/4.462.1.114/1/>

---

### Eraser Tool

`eraser` · **E**

Removes pixels to transparency along a stroke, in Brush, Pencil or Block mode, with per-stroke Opacity, per-dab Flow and Erase to History.

The Eraser removes pixels under a dragged tip, writing transparency on a layer and the background color on a Background layer or one whose transparency is locked. Its Mode chooses the tip: Brush is a soft round tip with adjustable hardness, Pencil is hard-edged, and Block is a fixed-size square with no opacity control at all. Opacity is a per-stroke ceiling as on the Brush, while Flow is the per-dab rate that builds erasure up within that ceiling. Erase to History turns the same drag into a restore, painting the area back to whichever state or snapshot is set in the History panel.

**Options bar**

| Control                         | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                            | In this app                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Tool Preset Picker              | The leftmost button on the bar, applying a whole saved options-bar state in one action.                                                                                                                                                                                                                                                                                                                              | `missing`                                                        |
| Brush Preset Picker             | The tip thumbnail and its chevron, opening a popout whose Size and Hardness change the tip temporarily, plus an Angle/Roundness widget, a settings gear, a New Preset button and a grid of tips. Block mode uses a square and no preset. Unlike the Brush, the Pencil and the Clone Stamp, the Eraser also keeps Size and Hardness on the bar itself, so the two are not in competition here.                        | `missing`                                                        |
| Toggle the Brush Settings panel | The button immediately right of the Brush Preset Picker, opening the Brush Settings panel.                                                                                                                                                                                                                                                                                                                           | `missing`                                                        |
| Mode                            | A dropdown of Brush, Pencil and Block. Brush erases with adjustable softness and opacity; Pencil erases with hard edges and is fixed at 100 percent hardness; Block erases in a fixed-size square shape with no opacity control.                                                                                                                                                                                     | `present` — `src/components/ToolbarsRight/Eraser/Eraser.tsx:38`  |
| Size                            | The tip diameter in pixels. Adobe's current page names the control on the bar but gives no range, and a third-party Elements walkthrough gives 1 to 2500; neither figure could be confirmed against an Adobe page for this tool.                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Eraser/Eraser.tsx:42`  |
| Hardness                        | A slider, 0 to 100 percent, in the Brush and Pencil modes. Pencil mode is fixed at 100. Block mode has no hardness.                                                                                                                                                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/Eraser/Eraser.tsx:46`  |
| Opacity                         | A label with a numeric field, 0 to 100 percent. Default 100. 100 erases pixels completely, lower erases partially. Not available in Block mode, and Adobe removes the control there rather than greying it.                                                                                                                                                                                                          | `present` — `src/components/ToolbarsRight/Eraser/Eraser.tsx:57`  |
| Always Use Pressure for Opacity | A toggle that forces stylus pressure to drive the erase strength regardless of the numeric field. Off by default.                                                                                                                                                                                                                                                                                                    | `missing`                                                        |
| Flow                            | Controls how quickly erasure builds across dabs beneath the Opacity ceiling; Photoshop offers it in Brush and Pencil modes. Adobe documents the default but the numeric lower bound was not verified in this audit. THIS APP implements Flow for Brush and Pencil: its slider uses 1–100%, defaults to 100%, and the processor accumulates per-dab coverage up to Opacity. Block mode omits Flow, as Photoshop does. | `partial` — `src/components/ToolbarsRight/Eraser/Eraser.tsx:151` |
| Airbrush                        | A toggle that keeps erasing while the pointer is stationary, so a stopped stroke keeps cutting toward Opacity. Brush mode only.                                                                                                                                                                                                                                                                                      | `missing`                                                        |
| Smoothing                       | A numeric field, 0 to 100 percent, beside a gear. Default 10. One of only four tools that carry it, with the Brush, the Mixer Brush and the Pencil.                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Smoothing Options               | The gear beside Smoothing: Pulled String Mode, Stroke Catch-up, Catch-up on Stroke End and Adjust for Zoom.                                                                                                                                                                                                                                                                                                          | `missing`                                                        |
| Brush Angle                     | A numeric field of degrees beside a small tip widget, placed after Smoothing and before Erase to History. It sets the exact tip angle for the erase and is the precise counterpart to the Angle widget inside the Brush Preset picker popout.                                                                                                                                                                        | `missing`                                                        |
| Erase to History                | A checkbox. With a state or snapshot set in the History panel, a drag paints the area back to that state instead of erasing it. Holding Alt while dragging turns this mode on temporarily.                                                                                                                                                                                                                           | `missing`                                                        |
| Always Use Pressure for Size    | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics.                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Symmetry                        | A butterfly button offering Vertical, Horizontal, Dual Axis, Diagonal, Wavy, Circle, Spiral, Parallel Lines, Radial and Mandala. Present for the Brush, the Pencil and the Eraser only.                                                                                                                                                                                                                              | `missing`                                                        |

**Modifiers**

- **Alt** — While dragging, temporarily switches the stroke to Erase to History, restoring the area to the state or snapshot set in the History panel. NOT IMPLEMENTED in this app.
- **Shift** — Click once, then Shift-click a second point and the erase is drawn between the two as a straight line. IMPLEMENTED in EraserToolArea.tsx:184-190 — the ONE paint tool where Shift straight-line constraint works.

**Shortcuts**

- `E` — Selects the Eraser Tool.
- `Shift+E` — Photoshop cycles Eraser, Magic Eraser and Background Eraser. THIS APP cycles Eraser and Magic Eraser; Background Eraser is absent.
- `[` — Decreases the brush size to the next smaller preset diameter. On the Brush, Pencil, Eraser, Color Replacement Tool, Smudge, Dodge, Burn and Clone Stamp.
- `]` — Increases the brush size to the next larger preset diameter. On the Brush, Pencil, Eraser, Color Replacement Tool, Smudge, Dodge, Burn and Clone Stamp.
- `0` — Sets the brush Opacity to 100 percent. On the Brush, Pencil, Eraser, Color Replacement Tool and Clone Stamp.
- `1` — Sets the brush Opacity to 10 percent. On the Brush, Pencil, Eraser, Color Replacement Tool and Clone Stamp.

**In this app:** `partial` — The Eraser edits the active layer in place by subtracting alpha; one pointer-up produces one history action. Brush uses a soft stamped tip, Pencil is hard-edged, and Block stamps a square. Size is capped at 500 px; Opacity is the stroke-strength ceiling and is correctly absent in Block mode. Flow is live in Brush and Pencil modes, and absent in Block mode. New actions persist `flow` and use `eraseWithFlow`, which accumulates per-dab coverage up to Opacity using lazily allocated coverage tiles; actions without `flow` retain their legacy renderer. The app slider is 1–100% with default 100%. Adobe documents Flow for Brush/Pencil, but this audit did not verify its numeric lower bound or whether Photoshop uses the same deposit algorithm; the app minimum and renderer should not be presented as Photoshop specifications. The bar also has app-only Spacing in Brush mode. Sample All Layers, pressure controls, Airbrush, Smoothing, Brush Angle, Erase to History and Symmetry are absent. Alt-drag to Erase to History is not implemented. Shift-click straight-line constraint is implemented. Changing Brush/Pencil/Block mode changes only the mode argument; it does not reset the other stroke settings. Shift-click straight-line handling runs before mode-specific rendering, so it also applies in Block mode.

Implementation:

- `src/tools/toolsMap.ts:143`
- `src/tools/eraser.ts:26`
- `src/tools/eraser.ts:85`
- `src/tools/eraser.ts:215`
- `src/components/Main/EraserToolArea.tsx:211`
- `src/components/ToolbarsRight/Eraser/Eraser.tsx:38`
- `src/tools/settings.ts:192`
- `src/components/Common/AppKeyboardShortcuts.tsx:88`
- `src/components/Common/AppKeyboardShortcuts.tsx:101`
- `src/components/Common/AppKeyboardShortcuts.tsx:910`
- `src/components/Common/AppKeyboardShortcuts.tsx:918`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/erase-parts-of-an-image-with-the-eraser-tool.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>
- <https://www.mediacollege.com/adobe/photoshop/tool/eraser.html>
- <https://www.underwaterphotography.com/photoshop/photoshop/1_12_3_1.html>
- <https://www.glensmith.co.uk/photoshop/eraser>
- <https://www.dummies.com/article/technology/software/adobe-products/photoshop/how-to-erase-image-areas-with-eraser-tools-in-photoshop-elements-9-190185/>
- <https://helpx.adobe.com/photoshop/using/paint-symmetry.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html>
- <https://flylib.com/books/en/4.462.1.114/1/>
- <https://flylib.com/books/en/2.547.1.71/1/>

---

### Magic Eraser Tool

`magic-eraser`

Erases every pixel similar to the one you click, to transparency, in a single click, bounded by Tolerance, Anti-alias and Contiguous.

The Magic Eraser is the Paint Bucket run in reverse: one click erases every pixel whose color falls within Tolerance of the pixel clicked, rather than a dragged tip erasing a stroke. It works like the Magic Wand without the preview, which is its whole cost — there is no marching ants, so the region it will remove is visible only in the History panel afterwards. Tolerance sets how far a color may differ and still count, Contiguous limits the erase to the region connected to the click rather than every match in the layer, Anti-alias smooths the boundary, and Opacity sets how completely the matched pixels are cleared. On a layer whose transparency is locked the matched pixels change to the background color instead of becoming transparent; on a Background layer Photoshop converts it to a normal layer first and then clears the matched pixels to transparency.

**Options bar**

| Control           | Photoshop                                                                                                                                                                                                                          | In this app                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Tolerance         | A slider, 0 to 255. A low tolerance erases only pixels within a very narrow range of the clicked pixel; a high tolerance erases within a broader range. Adobe does not document a default; a widely-cited third-party value is 32. | `present` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:34` |
| Anti-alias        | A checkbox that smooths the edges of the erased area. On by default.                                                                                                                                                               | `inert` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:80`   |
| Contiguous        | A checkbox. On (the default) erases only pixels contiguous to the one clicked; off erases every similar pixel in the layer.                                                                                                        | `present` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:38` |
| Sample All Layers | A checkbox. On samples the erased colors from the merged data of all visible layers rather than from the active layer alone.                                                                                                       | `missing`                                                                 |
| Opacity           | A label with a numeric field, 0 to 100 percent. Default 100. 100 erases the selected pixels completely; lower erases partially, leaving some of the color visible.                                                                 | `present` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:44` |

**Shortcuts**

- `Shift+E` — Cycles the Eraser group. Adobe's current help page prints the bare letter E beside the tool, but Adobe's documented family gesture is Shift+E. The app implements this cycle between Eraser and Magic Eraser (`selectEraserTool` in `AppKeyboardShortcuts.tsx`).

**In this app:** `partial` — A working flood-based eraser: one click, one atomic commit, a hard 0-255 tolerance, 4-connected Contiguous as a real 4-neighbor scan, and an Opacity that scales the alpha removed per pixel so a partial erase is a partial erase. The 0-255 numeric scale and default 32 are widely reported for Photoshop but are not established by Adobe's current page; the scale is therefore an app fact, not a verified Photoshop match. It shares its args type with the Paint Bucket and both run the same mask code. Anti-alias renders with the app's legacy `Anti-aliased` spelling and Photoshop's checked state, but the input is disabled and the flood fill produces a hard-threshold boolean mask, so there is no coverage to smooth. Sample All Layers is absent, and the tool reads only the active layer's own raster. There is no preview. Unlike the previously incorrect note, the app does bind Shift+E: its eraser-group shortcut cycles between Eraser and Magic Eraser (`selectEraserTool` in `AppKeyboardShortcuts.tsx`). Its bar is the shared fill bar, built by `createFillToolbar` and rendered in `MagicEraser.tsx`.

Implementation:

- `src/tools/toolsMap.ts:144`
- `src/tools/fill.ts:163`
- `src/util/floodFill.ts:76`
- `src/components/Main/FillToolArea.tsx:91`
- `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:24`
- `src/tools/settings.ts:206`
- `src/components/Common/AppKeyboardShortcuts.tsx:918`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/magic-eraser-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/change-similar-pixels-with-the-magic-eraser-tool.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>
- <https://www.glensmith.co.uk/photoshop/magic-eraser>
- <https://www.ephotozine.com/article/introduction-to-photoshop-s-magic-eraser-tool-18410>
- <https://www.photoshopforphotographers.com/CC_2013/Help_guide/tp/Magic_eraser.html>
- <https://www.teachucomp.com/the-magic-eraser-tool-in-photoshop-elements-instructions/>
- <https://community.adobe.com/questions-712/why-does-the-magic-eraser-tool-delete-everything-1055165>

---

### Spot Healing Brush Tool

`spot-healing`

Drags a stroke that automatically samples surrounding pixels to repair the area, with Type (Proximity Match / Content-Aware / Create Texture) and Diffusion.

The Spot Healing Brush is the Healing Brush without the Alt-click: it infers the source from the neighborhood of each stroke segment. Type decides the algorithm: Proximity Match samples a ring around the stroke; Content-Aware synthesizes new pixels; Create Texture makes a pattern from the area. Diffusion controls how far the sample pool extends. This app implements a deterministic outward-ring sampling approximation without luminance correction. Content-Aware and Create Texture are deferred (proprietary synthesis).

**Options bar**

| Control                      | Photoshop                                                                                                                                                                                                                                       | In this app |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Tool Preset Picker           | The leftmost button on the bar, applying a whole saved options-bar state in one action.                                                                                                                                                         | `missing`   |
| Brush Preset Picker          | The tip thumbnail and its chevron, opening a popout whose Size and Hardness change the tip temporarily, plus an Angle/Roundness widget, a settings gear, a New Preset button and a grid of tips. Size is the tip diameter in pixels, 1 to 5000. | `missing`   |
| Mode                         | The blend mode for the healed pixels. Photoshop offers Normal, Replace, Multiply, Screen, Darken, Lighten, Color, Luminosity. This app renders no Mode control. Default Normal.                                                                 | `missing`   |
| Type                         | A dropdown: Proximity Match, Content-Aware, Create Texture. Default Proximity Match. THIS APP DIVERGES: Only Proximity Match implemented. Content-Aware and Create Texture deferred.                                                            | `missing`   |
| Sample                       | A dropdown: Current Layer, Current & Below, All Layers. Default Current Layer. This app renders no Sample control. Only samples active layer.                                                                                                   | `missing`   |
| Diffusion                    | A slider, 1 to 7. Default 4. Controls how far the sample pool extends from the stroke. THIS APP DIVERGES: No Diffusion control. Implementation uses fixed outward ring sampling.                                                                | `missing`   |
| Always Use Pressure for Size | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics. Off by default for most presets.                                                                                                                 | `missing`   |

**Modifiers**

- **Alt** — NOT a modifier for Spot Healing — it has no Alt-click sampling. Photoshop documents no Alt gesture for this tool.

**Shortcuts**

- `J` — Photoshop selects the healing-tool family; Shift+J cycles it. THIS APP binds J directly to Healing Brush and does not bind Shift+J.

**In this app:** `partial` — Spot Healing uses a deterministic outward-ring sampling approximation without luminance correction. Edits active layer only. Size, Hardness, Opacity present. Type/Mode/Sample/Diffusion missing. No Alt modifier. J shortcut selects healing tile.

Implementation:

- `src/tools/toolsMap.ts:137`
- `src/tools/spotHealing.ts:39`
- `src/components/Main/SpotHealingToolArea.tsx:60`
- `src/components/ToolbarsRight/SpotHealing/SpotHealing.tsx:24`
- `src/tools/settings.ts:250`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/spot-healing-brush-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/remove-unwanted-objects.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>

---

### Healing Brush Tool

`healing-brush`

Alt/Option-click to set a source, then drag to paint the sampled texture with luminance correction, like the Patch tool but stroke-based.

The Healing Brush is the stroke-based Patch tool: Alt-click sets a source point, then dragging paints the sampled texture with luminance correction so the repair blends into the destination's brightness. Aligned continues sampling from the most recent source position; with it off, each new stroke returns to the original Alt/Option-clicked source. Mode is the blend mode for the healed pixels. Sample chooses which layers the source is read from. Diffusion controls how far the sample pool extends. This app uses luminance correction like Patch tool. Alt/Option-click sets source point.

**Options bar**

| Control                      | Photoshop                                                                                                                                                                                                                                                                                                                                            | In this app                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Tool Preset Picker           | The leftmost button on the bar, applying a whole saved options-bar state in one action.                                                                                                                                                                                                                                                              | `missing`                                                                   |
| Brush Preset Picker          | The tip thumbnail and its chevron, opening a popout whose Size and Hardness change the tip temporarily, plus an Angle/Roundness widget, a settings gear, a New Preset button and a grid of tips. Size is the tip diameter in pixels, 1 to 5000.                                                                                                      | `missing`                                                                   |
| Mode                         | The blend mode for the healed pixels. Photoshop offers Normal, Replace, Multiply, Screen, Darken, Lighten, Color, Luminosity. This app renders no Mode control. Default Normal.                                                                                                                                                                      | `missing`                                                                   |
| Source                       | A radio group: Sampled (Alt-click sets source) or Pattern. Default Sampled. Pattern deferred.                                                                                                                                                                                                                                                        | `partial` — `src/components/Main/HealingBrushToolArea.tsx:115`              |
| Aligned                      | A checkbox. With Aligned on, the app advances the source by each completed stroke displacement; with it off, each new stroke starts from the original Alt/Option-clicked source. Both modes keep the source offset fixed during a drag. New actions save that per-stroke offset for replay; older actions without it retain their original renderer. | `present` — `src/components/ToolbarsRight/HealingBrush/HealingBrush.tsx:88` |
| Sample                       | A dropdown: Current Layer, Current & Below, All Layers. Default Current Layer. This app renders no Sample control. Only samples active layer.                                                                                                                                                                                                        | `missing`                                                                   |
| Diffusion                    | A slider, 1 to 7. Default 4. Controls how far the sample pool extends. This app renders no Diffusion control. Implementation uses fixed outward ring.                                                                                                                                                                                                | `missing`                                                                   |
| Always Use Pressure for Size | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics. Off by default for most presets.                                                                                                                                                                                                                      | `missing`                                                                   |

**Modifiers**

- **Alt** — Sets the healing source point. IMPLEMENTED in HealingBrushToolArea — Alt/Option-click stores source point for subsequent strokes.
- **Shift** — Click once, then Shift-click a second point and the heal is drawn between the two as a straight line. NOT IMPLEMENTED.

**Shortcuts**

- `J` — Selects Healing Brush. Photoshop uses Shift+J to cycle the healing-tool family; THIS APP does not bind Shift+J.
- `[` — Decreases the brush size to the next smaller preset diameter.
- `]` — Increases the brush size to the next larger preset diameter.
- `0` — Sets the brush Opacity to 100 percent.
- `1` — Sets the brush Opacity to 10 percent.

**In this app:** `partial` — Healing Brush uses an Alt/Option-clicked source, copies texture with luminance correction and edits the active layer. Size, Hardness, Opacity and Aligned are present; Sample and Diffusion controls are absent, and Pattern source is unavailable. Aligned advances the source by each completed stroke displacement; with Aligned off, each stroke starts from the original Alt/Option source. Both modes use a fixed source offset within the stroke. New actions persist `samplingOffset` for deterministic history replay, while historical actions without that field keep their original renderer. J selects Healing Brush directly.

Implementation:

- `src/tools/toolsMap.ts:128`
- `src/tools/healingBrush.ts:75`
- `src/components/Main/HealingBrushToolArea.tsx:78`
- `src/components/Main/HealingBrushToolArea.tsx:115`
- `src/components/ToolbarsRight/HealingBrush/HealingBrush.tsx:88`
- `src/tools/settings.ts:390`
- `src/components/Common/AppKeyboardShortcuts.tsx:607`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/healing-brush-tool.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/healing-brush-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/repair-a-selected-area-with-the-patch-tool.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>

---

### Paint Bucket Tool

`paint-bucket` · **G**

Fills the contiguous area of similar color you click with the foreground color or a pattern, in one click, at a chosen Mode and Opacity.

The Paint Bucket fills the whole connected region of similar color around the click in a single click. Tolerance decides how far a pixel's color may differ from the clicked pixel and still be filled, Contiguous limits the fill to the region connected to the click rather than every match in the layer, Anti-alias smooths the boundary, and Fill chooses the foreground color or a pattern. Mode and Opacity composite the fill, so a fill is a real layer edit rather than a paste. It shares a Tools-panel slot with the Gradient tool. Unlike the Magic Eraser it fills rather than clears; and unlike the Color Replacement tool it is committed by the single click that starts it, with no drag gesture to continue or extend the region.

**Options bar**

| Control            | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | In this app                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Tool Preset Picker | The leftmost button on the bar, applying a whole saved options-bar state in one action.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `missing`                                                                 |
| Fill               | A dropdown choosing Foreground or Pattern; choosing Pattern enables a second dropdown from which a pattern is picked. Default Foreground.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/MagicEraser/PaintBucket.tsx:51` |
| Mode               | The blend mode for the fill. Photoshop offers the layer blend modes plus Clear for Paint Bucket; Behind is Brush-only. The app renders no Mode control for Paint Bucket. Default Normal. Adobe's blending-mode page lists 11 modes for 32-bit images; its 32-bpc HDR support page lists 15 for 32-bpc HDR images. Since 32-bpc HDR is a 32-bit scope, the lists overlap, and Adobe does not reconcile their different counts. The blending-mode page says availability varies by tool and image mode. The HDR page marks Paint Bucket unsupported for 32-bpc HDR, so Clear availability for that tool does not apply in that mode; the blending-mode page separately lists Clear for Paint Bucket. | `missing`                                                                 |
| Opacity            | A label with a numeric field, 0 to 100 percent. Adobe states that lower values create more transparent fills. Default 100.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `present` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:44` |
| Tolerance          | A slider, 0 to 255. Lower values such as 10 to 20 fill only similar colors; values of 100 or more fill a broader range. Adobe does not document a default; a widely-cited third-party value is 32.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `present` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:34` |
| Anti-alias         | A checkbox that smooths the edges of the filled area. On by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `inert` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:80`   |
| Contiguous         | A checkbox. On (the default) fills only pixels contiguous to the click; off fills all similar pixels in the image.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `present` — `src/components/ToolbarsRight/MagicEraser/MagicEraser.tsx:38` |
| All Layers         | A checkbox. On fills based on the merged color data of all visible layers rather than the active layer alone, which is what lets the bucket fill an empty layer from the artwork beneath it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                                 |

**Shortcuts**

- `G` — Selects the Paint Bucket Tool; with the Gradient Tool active, Shift+G cycles back to it.

**In this app:** `partial` — The Paint Bucket shares its flood-fill implementation with the Magic Eraser and both run the same mask code. Tolerance 0-255, Contiguous 4-connected, Opacity scales alpha added. Fill dropdown (Foreground/Pattern) present but Pattern fills use a hardcoded checkerboard. Mode missing (default Normal). Anti-alias inert (disabled checkbox, flood fill produces hard threshold). All Layers missing. No Sample All Layers equivalent for bucket. G shortcut selects Paint Bucket; Shift+G cycles to Gradient. Tool shares slot with Gradient in Photoshop; this app has them on separate tiles.

Implementation:

- `src/tools/toolsMap.ts:145`
- `src/tools/fill.ts:129`
- `src/tools/fill.ts:151`
- `src/components/Main/FillToolArea.tsx:154`
- `src/components/Main/FillToolArea.tsx:160`
- `src/components/ToolbarsRight/MagicEraser/PaintBucket.tsx:35`
- `src/tools/settings.ts:215`
- `src/components/Common/AppKeyboardShortcuts.tsx:870`
- `src/components/Common/AppKeyboardShortcuts.tsx:878`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/paint-bucket-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/fill-selections-with-color-or-pattern.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/features-that-support-32-bpc-hdr-images.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>
- <https://www.glensmith.co.uk/photoshop/paint-bucket>

---

### Clone Stamp Tool

`clone-stamp` · **S**

Stamps a sampled source onto the destination: Alt/Option-click to set the source point, then drag to paint the sampled pixels into the active layer.

The Clone Stamp copies pixels from a source location and paints them at the destination. Aligned keeps the sampled offset continuous across successive strokes; with Aligned off, each stroke starts again from the Alt/Option-clicked source. Opacity caps the stroke, while Flow controls per-dab build-up beneath that ceiling. THIS APP implements both controls separately. Sample chooses which layers the source is read from (missing here). Mode is the blend mode for the stamped pixels (missing). Airbrush keeps stamping while stationary (missing). Ignore Adjustment Layers skips adjustment layers when sampling (missing). Clone Source panel manages multiple sources (missing).

**Options bar**

| Control                         | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                              | In this app                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Tool Preset Picker              | The leftmost button on the bar, applying a whole saved options-bar state in one action.                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                                |
| Brush Preset Picker             | The tip thumbnail and its chevron, opening a popout whose Size and Hardness change the tip temporarily, plus an Angle/Roundness widget, a settings gear, a New Preset button and a grid of tips. Size is the tip diameter in pixels, 1 to 5000.                                                                                                                                                                                                                        | `missing`                                                                |
| Toggle the Brush Settings panel | The button immediately right of the Brush Preset Picker, opening the Brush Settings panel.                                                                                                                                                                                                                                                                                                                                                                             | `missing`                                                                |
| Mode                            | The blend mode for the stamped pixels. Photoshop offers the full layer blend mode list. This app renders no Mode control for Clone Stamp. Default Normal. Adobe’s blending-mode page lists 11 modes for 32-bit images; its 32-bpc HDR support page lists 15 for 32-bpc HDR images. Since 32-bpc HDR is a 32-bit scope, the lists overlap, and Adobe does not reconcile their different counts. The blending-mode page says availability varies by tool and image mode. | `missing`                                                                |
| Opacity                         | A label with a numeric field, 0 to 100 percent. Default 100. The strength of each stamped copy.                                                                                                                                                                                                                                                                                                                                                                        | `present` — `src/components/ToolbarsRight/CloneStamp/CloneStamp.tsx:170` |
| Always Use Pressure for Opacity | A toggle that forces stylus pressure to drive opacity regardless of the numeric field and of the tip's own Transfer settings. Off by default.                                                                                                                                                                                                                                                                                                                          | `missing`                                                                |
| Flow                            | A per-dab build-up rate beneath the Opacity ceiling. Adobe's current Clone Stamp page does not publish numeric bounds. THIS APP IMPLEMENTS FLOW separately from Opacity: the bar exposes a 1–100% slider, defaults to 100%, persists `flow`, and the processor accumulates per-pixel coverage across dabs up to the Opacity ceiling.                                                                                                                                   | `present` — `src/components/ToolbarsRight/CloneStamp/CloneStamp.tsx:187` |
| Aligned                         | Checkbox controlling how the source point advances between strokes. Photoshop’s current guide distinguishes the most recent sampling point (on) from restarting at the original point (off), but does not state the default. The app defaults off; when on, it advances the source by each committed stroke displacement.                                                                                                                                              | `present` — `src/components/ToolbarsRight/CloneStamp/CloneStamp.tsx:201` |
| Airbrush                        | A toggle that keeps stamping while the pointer is stationary, so a stopped stroke keeps painting toward Opacity. Off by default.                                                                                                                                                                                                                                                                                                                                       | `missing`                                                                |
| Sample                          | A dropdown: Current Layer, Current & Below, All Layers. Default Current Layer. This app renders no Sample control. Only samples the active layer (sourceData copied from active layer bitmap).                                                                                                                                                                                                                                                                         | `missing`                                                                |
| Ignore Adjustment Layers        | A checkbox that excludes adjustment layers when Sample All Layers is on. Off by default.                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                                |
| Toggle Clone Source panel       | A button opening the Clone Source panel to manage up to five source points with offsets, rotation, scale and flip.                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                                |
| Smoothing                       | A numeric field, 0 to 100 percent, beside a gear. Default 10. One of only four tools that carry it, with the Brush, the Mixer Brush and the Pencil.                                                                                                                                                                                                                                                                                                                    | `missing`                                                                |
| Smoothing Options               | The gear beside Smoothing: Pulled String Mode, Stroke Catch-up, Catch-up on Stroke End and Adjust for Zoom.                                                                                                                                                                                                                                                                                                                                                            | `missing`                                                                |
| Brush Angle                     | A numeric field of degrees beside a small tip widget. Sets the exact tip angle for the stroke.                                                                                                                                                                                                                                                                                                                                                                         | `missing`                                                                |
| Always Use Pressure for Size    | A toggle that forces stylus pressure to drive tip size regardless of the tip's Shape Dynamics. Off by default for most presets.                                                                                                                                                                                                                                                                                                                                        | `missing`                                                                |

**Modifiers**

- **Alt** — Sets the clone source point. IMPLEMENTED in CloneStampToolArea — Alt/Option-click stores source point for subsequent strokes.
- **Shift** — Click once, then Shift-click a second point and the clone is drawn between the two as a straight line. NOT IMPLEMENTED.

**Shortcuts**

- `S` — Selects the Clone Stamp Tool.
- `[` — Decreases the brush size to the next smaller preset diameter. On the Brush, Pencil, Eraser, Color Replacement Tool, Smudge, Dodge, Burn and Clone Stamp.
- `]` — Increases the brush size to the next larger preset diameter. On the Brush, Pencil, Eraser, Color Replacement Tool, Smudge, Dodge, Burn and Clone Stamp.
- `0` — Sets the brush Opacity to 100 percent. On the Brush, Pencil, Eraser, Color Replacement Tool and Clone Stamp.
- `1` — Sets the brush Opacity to 10 percent. On the Brush, Pencil, Eraser, Color Replacement Tool and Clone Stamp.

**In this app:** `partial` — The app requires an Alt/Option-clicked source and a writable active raster layer; no source refuses the gesture, and bedrock or locked layers cannot be painted. A stroke previews on pointer move and commits one raster history action on release, respecting the active selection. Aligned advances the sampled source by each committed stroke displacement. With Aligned off, each new stroke returns to the original Alt/Option source. New actions persist per-stroke `samplingOffset` for deterministic history replay; legacy actions without that field retain their original offset calculation. Opacity controls the maximum source-over coverage, while the separate 1–100% Flow slider accumulates per-dab coverage up to Opacity; historical actions without Flow retain their original renderer. Size is limited to the app slider range (1–500 px), not Photoshop’s larger maximum. Sample is not exposed and reads the active layer only. Mode, Airbrush, Ignore Adjustment Layers, Clone Source panel, Brush Preset Picker, pressure controls, Smoothing and Brush Angle are absent. The app exposes Hardness and an Aligned checkbox. `S`, `[`, `]`, `0` and `1` are bound to the Clone Stamp.

Implementation:

- `src/tools/toolsMap.ts:146`
- `src/tools/cloneStamp.ts:345`
- `src/tools/cloneStamp.ts:198`
- `src/components/Main/CloneStampToolArea.tsx:316`
- `src/components/Main/CloneStampToolArea.tsx:401`
- `src/components/ToolbarsRight/CloneStamp/CloneStamp.tsx:76`
- `src/tools/settings.ts:228`
- `src/components/Common/AppKeyboardShortcuts.tsx:88`
- `src/components/Common/AppKeyboardShortcuts.tsx:101`
- `src/components/Common/AppKeyboardShortcuts.tsx:925`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/clone-stamp-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/clone-parts-of-an-image.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/features-that-support-32-bpc-hdr-images.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>
- <https://www.glensmith.co.uk/photoshop/clone-stamp>

---

### Red Eye Tool

`red-eye`

Clicks a red pupil and corrects it to a natural color using a bounded connected-component algorithm on red pixels, with Pupil Size and Darken Amount controls.

The Red Eye Tool corrects the red-eye effect from flash photography. Click on a red pupil and the tool finds connected red pixels within a radius and darkens them. Pupil Size sets the search radius, Darken Amount sets how much to darken. Photoshop uses a proprietary detector; this app uses a bounded connected red-pixel correction.

**Options bar**

| Control       | Photoshop                                                                                                                                                                                            | In this app                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Pupil Size    | A slider, 0 to 100 percent. Maps to radius proportional to image dimensions, seeded at 50. Implementation: radius = Math.max(2, Math.round(Math.min(width, height) * (0.005 + (size/100) * 0.025))). | `present` — `src/components/ToolbarsRight/RedEye/RedEye.tsx:34` |
| Darken Amount | A slider, 0 to 100 percent, seeded at 50. Sets how much to darken the corrected pixels.                                                                                                              | `present` — `src/components/ToolbarsRight/RedEye/RedEye.tsx:44` |

**Shortcuts**

- `J` — Reaches the Red Eye Tool through the healing slot it shares with Spot Healing, Healing Brush, Patch and Content-Aware Move. NOT BOUND in this app — J selects Healing Brush directly, Red Eye is in flyout.

**In this app:** `partial` — Red Eye uses bounded connected red-pixel correction (not Photoshop's proprietary detector). Pupil Size and Darken Amount controls present with 0-100 ranges. MAX_PIXELS limit of 50,000 prevents runaway corrections. One click, one commit, edits active layer in place. No Alt/Shift modifiers. J shortcut not bound for Red Eye specifically — healing family reached via Healing Brush tile.

Implementation:

- `src/tools/toolsMap.ts:147`
- `src/tools/redEye.ts:39`
- `src/components/Main/RedEyeToolArea.tsx:71`
- `src/components/ToolbarsRight/RedEye/RedEye.tsx:24`
- `src/tools/settings.ts:241`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/red-eye-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/remove-red-eye.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=335>

---

## Focus and tone

Long-form research, provenance and unverified claims: [`src/tools/descriptions/focus.notes.md`](../src/tools/descriptions/focus.notes.md).

### Gradient Tool

`gradient`

Fills a selection or layer with a gradient you define by dragging: the click sets the first colour stop, the release the second.

The Gradient tool fills the current layer, or the selection when there is one, with a smooth blend between two or more colours. Where you click is where the first stop sits and where you release is where the second sits, so the drag sets the length and the angle of the gradient at once, and the gradient clamps to its ends beyond the drag rather than fading to transparent - which is why a short drag fills everything. The bar runs from a tool-preset picker, past the Tool Mode dropdown, to the gradient swatch and then through the five gradient types, the Dither and Reverse checkboxes and a Method dropdown, and every one of those controls belongs to the tool itself rather than to a brush. A blend Mode, an Opacity and a Transparency checkbox are also part of the Gradient tool, but only on the older destructive Classic gradient: on the live tool they are layer properties in the Layers panel instead. From 24.5 the bar also offers that Tool Mode dropdown, which picks between the two, and the live gradient can be corrected after the fact by dragging its handles on the canvas.

**Options bar**

| Control                    | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | In this app                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Tool Preset Picker         | The button at the left end of the bar, before everything else, which opens the drop-down of saved tool presets for the Gradient tool. Photoshop ships one - a "Circular Rainbow" - and it is the control every tool carries for recalling a saved bar configuration, so it is the bar's first stop rather than a Gradient-specific setting.                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                            |
| Tool Mode                  | The dropdown immediately to the right of the Tool Preset picker, picking between "Gradient" and "Classic gradient". It exists only in 24.5 and later, and it is not cosmetic: the choice changes which options follow it, since Mode, Opacity and Transparency belong to the Classic one alone. The classic tool is destructive and must be reapplied after Dither or Reverse changes; the live one writes an editable gradient adjustment layer instead.                                                                                                                                                                                                                                                                         | `missing`                                                            |
| Gradient preset picker     | The gradient swatch just to the right of the Tool Mode dropdown. Clicking it opens the Gradient Editor, where the stops, their locations, their colours, their opacity stops and their midpoints are edited and the preset saved; its dropdown arrow opens the presets library instead. It is two controls in one swatch, and the two do different things. On the live tool the Gradient Editor cannot be opened this way at all - the swatch is read-only there, and a live gradient is edited from its adjustment layer instead.                                                                                                                                                                                                | `missing`                                                            |
| Gradient Type              | Five buttons: Linear, a straight ramp from the start point to the end point; Radial, a circle from the start point at its centre to the end point at its outer edge; Angle, a sweep in the direction the drag points; Reflected, a linear ramp mirrored about the start point; and Diamond, a rhombus radiating from it. Linear is the default, and Angle, Reflected and Diamond are the three most often left off a smaller implementation.                                                                                                                                                                                                                                                                                      | `partial` — `src/components/ToolbarsRight/Gradient/Gradient.tsx:13`  |
| Mode                       | The blend mode the gradient is composited with, Normal by default, which is how a gradient is used to tint or to knock back whatever is beneath it rather than to replace it. It is a control of the Classic gradient only: on the live (default) Gradient tool there is no Mode in the bar at all, because the gradient is written as an adjustment layer and the blend mode is a property of that layer in the Layers panel instead.                                                                                                                                                                                                                                                                                            | `missing`                                                            |
| Opacity                    | The opacity of the whole gradient, 0-100% and 100% by default. It scales the fill and is not a third stop: the gradient keeps its own alpha ramp, and this multiplies it. It is a control of the Classic gradient only - the teachucomp walkthrough is explicit that the Mode and Opacity drop-downs "do not appear in the Options bar Control panel if using the new Gradient Tool, as it applies its gradient adjustment in a separate adjustment layer", and on the live tool opacity is the adjustment layer's own property. So this row describes a control that is not on the 27.x bar for the default tool, and the app's status is partial because it renders a slider in a place Photoshop has moved the setting out of. | `partial` — `src/components/ToolbarsRight/Gradient/Gradient.tsx:129` |
| Dither                     | It adds noise at the boundaries of each colour in the interpolation so transitions appear smoother, which is what stops an 8-bit ramp from showing visible banding. On a live gradient the setting is live, so ticking it updates the existing gradient immediately; on the Classic tool it has to be reapplied. No Adobe page states a default for it, and a third-party walkthrough is the only one that calls it one, describing Dither-on and Perceptual as "both the default settings".                                                                                                                                                                                                                                      | `missing`                                                            |
| Transparency               | Enables the gradient pattern transparency. It is not available on the new Gradient tool at all - the checkbox belongs to the Classic gradient only - and with it off the opacity stops in the gradient are ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                            |
| Reverse                    | Swaps the gradient ends, so the colour that was at the first stop moves to the second. As with Dither it is live on a live gradient and requires reapplying the gradient on the Classic tool, and as with Dither no page I opened states a default for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `missing`                                                            |
| Method                     | The interpolation method: Perceptual, which is the default and interpolates in the OKLab colour space so the ramp looks natural to the eye; Linear, which interpolates in linear colour space; and Classic, the interpolation Photoshop used for decades, kept for backwards compatibility. Perceptual became the default in 23.0, so gradients made in 22.x or earlier render differently in 23.0 and later unless this is set back to Classic.                                                                                                                                                                                                                                                                                  | `missing`                                                            |
| On-canvas gradient handles | Not an options-bar control but the tool defining editing surface, and the load-bearing one. After the drag, two round handles mark the gradient ends and a small diamond between them sets the midpoint, all draggable straight on the canvas. Dragging a handle re-aims the gradient and changes its length; dragging the line itself - avoiding the dots and the diamond - moves the whole gradient rather than one end of it, and no modifier is involved. Photoshop added these on-canvas controls together with an automatic live preview in 24.5.                                                                                                                                                                           | `missing`                                                            |

**Modifiers**

- **Shift** — Constrains the drag to multiples of 45 degrees, so a linear gradient lands on a square angle. NOT IMPLEMENTED in this app — gradient.ts and GradientToolArea.tsx have no Shift handling for angle constraint.

**Shortcuts**

- `G` — Reaches the Gradient tool, but only on the second press: a plain G selects the Paint Bucket, and it is Shift+G that cycles the pair. The Gradient tile declares no shortcut letter of its own, while the Paint Bucket's declares G.
- `Delete` — In Photoshop, removes the stop under the pointer from the on-canvas gradient line. The app has no editable on-canvas gradient handles or stops, so this binding is not implemented here.

**In this app:** `partial` — The fill itself is right: the drag sets both endpoints, the projection clamps to the ends rather than fading to transparent, and a linear ramp puts the exact mean of the two stops at the midpoint of the axis. Everything around it is thinner than the bar. The bar has four controls where Photoshop's bar has eleven, and it does not even start where Photoshop's does: the Tool Preset picker is the control at the left end of the Photoshop bar and this bar opens with `Type` instead, so there is no saved-preset recall at all. Gradient Type offers only Linear and Radial - Angle, Reflected and Diamond have no representation in a fixed from/to pair. The Radial is also a different fill: the app's holds its end colour past the circle through the second stop, and no page I opened states that Photoshop mirrors there, so that difference is recorded as a structural consequence of the fixed `from`/`to` args rather than as a Photoshop behaviour. Dither, Reverse and the Method dropdown are all missing, and Method is the most consequential omission of the three: the app interpolates the two stops as plain per-channel RGB, which is closest to the Classic behaviour that Photoshop stopped defaulting to in 23.0, so every gradient this editor paints is one Method dropdown away from a different ramp. The Tool Mode dropdown is missing too, so there is no live/classic choice at all - the app is permanently the destructive one, and even a Dither checkbox would have had to be reapplied by hand. Transparency is absent, which happens to match the modern tool rather than the Classic one, but for the wrong reason: there is no alpha ramp at all. The Opacity slider is the one control the app carries that Photoshop has taken off the live tool's bar entirely - on the Classic gradient it is a bar dropdown, and on the live one it is the adjustment layer's own property in the Layers panel - so the app shows a control Photoshop moved, which is why that row is `partial` and not `present`. The preset picker and the Gradient Editor are gone, so there are no multi-stop gradients, no per-stop opacity or position, no midpoints, and no gradient styles. The two stops are two colour inputs in the bar rather than a picker, and they are the tool's only gradient state - there is no Foreground-to-Background preset and nothing to reset to. The load-bearing gap is the on-canvas handles: the tool area accepts the overlay context and never draws to it, and from/to are written only by the drag, so once the fill is committed its geometry cannot be changed at all without painting a second gradient over it. Photoshop's live-preview gradient, added in 24.5, is not a refinement of that - it is the difference between a fill and an editable object. Nothing is bound to Shift, so a drag is never constrained to a square angle. The two preset keys are bound nowhere in the app at all: `,` and `.` are on no keyboard handler, and `[` and `]` are registered but as the shared tip-size nudge, which is gated to the tools that carry a tip-size field and the Gradient is not one of them, so both are dead while this tool is active. The only `Delete` bindings belong to the two lasso tool areas, so no key removes a gradient stop. The bar's four controls are not the ones Photoshop sequences, so a user arriving from Photoshop finds neither the Order nor the Method. The verdict is `partial` and not `placeholder` because the fill does reach the document as a real raster with a real history entry; what it commits is not what Photoshop's tool commits, which is a narrower gradient with no editable object left behind.

Implementation:

- `src/components/ToolbarsRight/Gradient/Gradient.tsx:13`
- `src/components/ToolbarsRight/Gradient/Gradient.tsx:116`
- `src/components/ToolbarsRight/Gradient/Gradient.tsx:129`
- `src/components/ToolbarsRight/Gradient/Gradient.tsx:146`
- `src/tools/gradient.ts:132`
- `src/tools/settings.ts:243`
- `src/components/Main/GradientToolArea.tsx:40`
- `src/components/Main/GradientToolArea.tsx:95`
- `src/tools/toolProcessors.ts:221`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/adjust-color/color-effects-techniques/apply-gradient-fill.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/gradient-tool.html>
- <https://www.teachucomp.com/how-to-use-the-gradient-tool-in-photoshop-instructions/>
- <https://www.teachucomp.com/how-to-edit-a-gradient-adjustment-in-photoshop-instructions/>
- <https://taylorhieber.co/how-to-use-the-improved-gradient-interpolations-in-adobe-photoshop/>
- <https://www.adobe.com/learn/photoshop/web/blend-two-images-gradient>
- <https://community.adobe.com/announcements-710/photoshop-24-5-is-now-available-1154445>
- <https://www.photoshopessentials.com/photo-effects/fade-an-image-to-color-in-photoshop-faster-with-live-gradients/>
- <https://www.photoshopessentials.com/photo-effects/add-a-vignette-to-a-photo-with-photoshops-live-gradients/>
- <https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/>
- <https://luminousworks.substack.com/p/grokking-gradients>
- <https://glensmith.co.uk/photoshop/gradient-tool>
- <https://digital-photography-school.com/photoshop-gradient-tool/>

---

### Blur Tool

`blur`

Paints blur under the brush, softening hard edges and reducing detail wherever you drag; the effect builds up pass by pass.

The Blur tool reduces local contrast and smooths detail in the areas you paint it over, so one pass is subtle and repeated passes are not. It shares a Tools-panel slot, options bar and tip with Sharpen and Smudge: Adobe documents a brush preset with Size/Hardness, Strength and Sample All Layers. Blur-specific control remains unconfirmed for a separate Mode field, so this description does not infer one from global blend-mode lists. It is a different thing from Filter > Blur and from the Blur Gallery, which run a Gaussian, Box, Lens, Motion, Radial, Smart, Surface or Tilt-Shift, Iris or Field blur over a whole selection or layer in one command with no brush and no per-stroke build-up.

**Options bar**

| Control             | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | In this app |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Brush Preset Picker | The tip the blur is painted with, carrying its Size and Hardness. Photoshop exposes the whole preset library here; Size and Hardness are the preset's two live parameters, and a soft tip is what lets a stroke blend into its surroundings instead of standing out against them.                                                                                                                                                                                                                                                                                                                                     | `missing`   |
| Strength            | The percentage of the blurred result blended in per pass, 1-100% and 50% by default. It is the per-stroke build-up rate, not a radius: at 100% one pass is the full blur, and at a low value the same stroke has to be repeated to get there. Adobe and the CS-era documentation both describe 10-30% as the subtle setting and 50% or more as strong. The 1% floor is not Adobe's own statement - no Adobe page gives the range either way - but the CS2 Bible states it directly ("1 percent being the minimum and 100 percent being the maximum"), and a 2009 report on the tool repeats that the range is 1-100%. | `missing`   |
| Sample All Layers   | Off by default. With it on, the blur samples the composite of every visible layer, so painting on a blank layer above the stack produces a separable, opacity-adjustable result; with it off the tool reads only the active layer. The blur is written into whichever layer is active either way.                                                                                                                                                                                                                                                                                                                     | `missing`   |

**In this app:** `partial` — The app's blur is a whole-layer FILTER, not a paint tool, and the two are not the same thing. Its options bar is a single Blur Radius slider plus an Undo Blur button; there is no brush, no Size, no Hardness, no Mode, no Strength and no Sample All Layers, because the bar's only argument is a radius in pixels that the processor hands straight to the canvas blur filter. There is no gesture surface at all: `Main`'s tool-area dispatch has no `blur` branch, so the canvas area for blur falls through to `DummyToolArea`, the inert `display: none` surface every unrouted tool gets. That is a different component from the Sharpen's: the Sharpen mounts a `SharpenToolArea` of its own, which also renders `display: none` and is documented as the deliberate absence of a gesture. Two components with the same rendering, not one. So nothing can be painted, and the whole active layer is previewed as soon as the slider moves: the bar routes through `tempUpdateLayer`, which publishes a preview layer and no history entry, and the entry is written later by the dirty-tool commit on tool switch, on export or in `mergeAllLayers`. That makes it the closest thing this editor has to Filter > Blur > Gaussian Blur - a true Gaussian, with the canvas blur filter as its kernel - wearing Photoshop's Blur tool's name. The verdict is `partial` and not `placeholder` for one specific reason, and it is the same reason the Sharpen's is: the tool does reach the document. It commits a real blurred raster with a real history entry, and `placeholder` is defined as committing nothing. What it commits is simply not what Photoshop's tool commits, which is what `partial` is for. Every one of the four controls above is therefore absent rather than incomplete. `Flow` is not one of them: no page I opened puts it on the Blur bar, so it is omitted from the table as unsourced rather than recorded as a gap - and the app could not have rendered it in any case, having no per-dab and per-stroke opacity pair to express one with, so the omission costs no fidelity claim.

Implementation:

- `src/tools/blur.ts:11`
- `src/tools/settings.ts:86`
- `src/components/ToolbarsRight/Blur/Blur.tsx:101`
- `src/components/ToolbarsRight/Blur/Blur.tsx:121`
- `src/components/Main/Main.tsx:360`
- `src/tools/toolProcessors.ts:160`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/blur-specific-areas-with-the-blur-tool.html>
- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/whats-new/photoshop-on-desktop-release-notes.html>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=210>
- <https://www.oreilly.com/library/view/adobe-photoshop-cs2/9780240520025/20_Chapter17.html>
- <https://flylib.com/books/en/2.190.1.43/1/>
- <https://flylib.com/books/en/2.816.1.14/1/>
- <https://www.photoshopgurus.com/forum/threads/why-doesnt-the-blur-tool-ever-work.22153/>
- <https://www.bwillcreative.com/how-to-use-the-blur-tool-in-photoshop/>
- <https://www.webpages.uidaho.edu/larc246/toolBarPages/blur.htm>
- <https://en.wikiversity.org/wiki/Adobe_Photoshop/Blur_Tool>
- <https://expertphotography.com/blur-tool-photoshop>
- <https://www.dummies.com/article/technology/software/adobe-products/photoshop/using-the-blur-tool-to-soften-image-areas-in-photoshop-elements-9-205964/>
- <https://www.adobe.com/products/photoshop/smooth-edges.html>

---

### Sharpen Tool

`sharpen`

Paints extra edge contrast where you drag, so a soft area reads sharper without sharpening the rest of the image at all.

The Sharpen tool increases local contrast at edges, and therefore the apparent sharpness, only in the areas you brush. It shares one options bar and one tip with the Blur and Smudge tools, and what separates it from the Blur is the direction of the local change: the Blur smooths, the Sharpen exaggerates the difference between neighbouring pixels over a wider radius, with a falloff that behaves like an unsharp mask rather than a flat average. Adobe’s October 2026 desktop guide lists a Brush tip, blend Mode and Strength in Brush Settings; Adobe also documents Sample All Layers and Protect Detail. Another current desktop guide omits Mode, and Adobe does not give the tool-specific blend-mode choices or default. It is not the Filter > Sharpen family: those are one-shot commands with no brush and no per-stroke build-up, and Sharpen More in particular is simply the Sharpen filter with a larger fixed amount and no controls of its own.

**Options bar**

| Control             | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | In this app |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Brush Preset Picker | The tip the sharpening is painted with, carrying its Size and Hardness. A small hard tip over one edge and a large soft tip over a whole face are two different jobs, and the tool has no other way to express that choice.                                                                                                                                                                                                                                                                                      | `missing`   |
| Mode                | Adobe’s October 2026 desktop guide lists this control in the Brush Settings menu, but neither page enumerates Sharpen’s tool-specific blend-mode set. Adobe’s blending-mode page lists 11 modes for 32-bit images; its 32-bpc HDR support page lists 15 for 32-bpc HDR images. Since 32-bpc HDR is a 32-bit scope, the lists overlap, and Adobe does not reconcile their different counts. Neither page establishes Sharpen’s available choices or default; the HDR page includes Sharpen among supported tools. | `missing`   |
| Strength            | How much sharpening each pass contributes, 1-100% and 50% by default. It is a per-stroke build-up rate on a filtered copy of the pixels under the brush, not a kernel radius; the effect accumulates with repeated passes over the same place, and at 10-20% it is subtle where at 50% or more it degrades quickly. No Adobe page gives the range either way; the CS2 Bible states the floor directly ("1 percent being the minimum and 100 percent being the maximum") for the Blur and Sharpen Strength alike. | `missing`   |
| Protect Detail      | Adobe’s current desktop guide documents this checkbox and says it reduces pixelation while maintaining image quality, but does not state its initial state. A 2010 Deke McClelland guide reports it checked by default for the Photoshop CS5-era tool.                                                                                                                                                                                                                                                           | `missing`   |
| Sample All Layers   | Off by default. With it on, the tool sharpens using the composite of every visible layer, so on a blank layer above the stack the sharpening is a separable, opacity-adjustable layer rather than a destructive change to the pixels underneath.                                                                                                                                                                                                                                                                 | `missing`   |

**In this app:** `partial` — What the app ships under this name is the Filter > Sharpen > Unsharp Mask filter, not the tool. The options bar is Amount (0-500%, 50% by default) and Radius (0-100 px, 1 px by default) - the Unsharp Mask's own control names, not the tool's - and there is no brush, no Strength, no Mode, no Sample All Layers and no Protect Detail. The Radius is the sharper divergence of the two, because Photoshop's tool has no radius control at all: the bar Adobe enumerates runs brush Size and Hardness, Strength, Protect Detail, Sample All Layers, and a write-up on the CS5 rebuild is explicit that 'the tool has no radius control, so it's really just for screen sharpening'. A slider the tool does not have is a control rendered in a place Photoshop has nothing, which is the same defect the Gradient's Opacity slider is filed under. There is no gesture either: the Sharpen's canvas area renders display:none by design, so nothing can be brushed. The layer is previewed when a slider moves rather than committed by it: the bar routes through `tempUpdateLayer`, which publishes a preview layer and no history entry, and the entry is written later by the dirty-tool commit on tool switch, on export or in `mergeAllLayers`. As on the Blur, the verdict is `partial` and not `placeholder` because the tool does reach the document: it commits a real convolved raster with a real history entry, and `placeholder` is defined as committing nothing. The kernel is a two-pass separable BOX blur subtracted from the source, which is an unsharp mask over a box kernel rather than over Photoshop's Gaussian; the file says so. That matters more for this tool than for the filter, because the addendum's own account of the three focus tools is that they are distinguished precisely by kernel behaviour - the Blur smooths, the Sharpen uses a wider radius with unsharp-like falloff rather than a box blur. The kernel class is not the gap here, because the app does have the box kernel and says so in caps. What is missing is Photoshop's Gaussian: a real unsharp mask subtracts a Gaussian-blurred copy, whose response decays smoothly away from an edge, while a box window responds flatly across its whole width and stops dead at the edge. At small radii the two are nearly interchangeable; at a wide one the app's Sharpen hardens a band of the full window width with a step at its boundary, where Photoshop tapers. So the Blur and the Sharpen here differ in radius and in magnitude, not in the shape of the kernel's response - which is exactly the distinction the addendum says separates them, and the app does not reproduce it. The one genuine strength here is over the pixels underneath: the blur runs on premultiplied colour with alpha unsharp-masked on its own scale, so a transparent hole does not bleed a ring into the opaque side - a halo Photoshop's own USM does not go out of its way to avoid either.

Implementation:

- `src/tools/sharpen.ts:243`
- `src/tools/sharpen.ts:90`
- `src/tools/settings.ts:254`
- `src/components/ToolbarsRight/Sharpen/Sharpen.tsx:125`
- `src/components/ToolbarsRight/Sharpen/Sharpen.tsx:143`
- `src/components/Main/SharpenToolArea.tsx:46`
- `src/tools/toolProcessors.ts:246`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/effects-filters/smart-filters/sharpen-a-selection.html>
- <https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/increase-sharpness-in-selected-image-areas.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/features-that-support-32-bpc-hdr-images.html>
- <https://helpx.adobe.com/photoshop/desktop/whats-new/photoshop-on-desktop-release-notes.html>
- <https://www.deke.com/content/advanced-sharpening-techniques-or-close-to-the-edge-part-deux>
- <https://insider.kelbyone.com/living-on-the-edge-an-exploration-of-the-sharpening-tools-in-photoshop-by-scott-valentine/>
- <https://www.macphun.com/hans/how-to/how-to-sharpen-your-image-in-photoshop>
- <https://helpx.adobe.com/nz/photoshop/using/filter-effects-reference.html>
- <https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=221>
- <https://flylib.com/books/en/2.816.1.14/1/>
- <https://kalyankrishna4886.wordpress.com/wp-content/uploads/2013/09/adobe-photoshop-elements-reference-help-tutorial.pdf>
- <https://thelinuxcode.com/how-i-use-photoshops-blur-and-sharpen-tools-without-ruining-detail/>

---

### Smudge Tool

`smudge`

Drags the pixels under the brush along the stroke, picking up colour where the stroke begins and pushing it where you pull.

The Smudge tool simulates a finger through wet paint: it picks up the colour where the stroke starts and pushes it in the direction you drag, blending what it carries into what it passes over. It is the only one of the three focus tools that transports rather than transforms, which is why it is the only one that needs Sample All Layers, the only one with Finger Painting, and the only one where sampling the wrong pixels shows up as a visible smear. Alongside the brush preset and Mode the bar has a Strength percentage - where 100% is described as effectively infinite, carrying one colour the whole length of the drag - plus Finger Painting, which starts each stroke with the foreground colour instead of the colour under the pointer.

**Options bar**

| Control             | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | In this app                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Brush Preset Picker | The tip the smudge is carried with, carrying its Size and Hardness. The smudge is the size of the fingertip, so the preset is a statement about scale rather than about texture.                                                                                                                                                                                                                                                                                                                                                                                                                               | `partial` — `src/components/ToolbarsRight/Smudge/Smudge.tsx:138` |
| Mode                | The blend mode the carried colour is composited with; Adobe's own page for this tool puts "blend mode options" on the bar without naming a default, and Normal is the one every painting tool starts on. Darken and Lighten are the useful ones here: they smear only the pixels that are darker or lighter than the colour the stroke started on, which is how a smudge is used to push a background out from behind a subject.                                                                                                                                                                               | `missing`                                                        |
| Strength            | The percentage of the carried colour blended per dab, 1-100% and 50% by default. A Strength of 100% is described as equivalent to infinity: it carries the colour sampled at the start of the drag all the way to the release, at which point the smudge is effectively painting. Below 100% the carried colour fades and picks up the new colour under the brush as it goes. No Adobe page gives the range either way; the CS2 Bible covers the Smudge Strength in the same paragraph as the Blur and Sharpen one and gives the same floor ("1 percent being the minimum and 100 percent being the maximum"). | `partial` — `src/components/ToolbarsRight/Smudge/Smudge.tsx:168` |
| Finger Painting     | Off by default, and called "dipping" in older versions of Photoshop. With it on, the stroke first applies a drop of the foreground colour and blends it into the image, then smudges that through as if a finger had been dipped in paint; the Strength setting then specifies how much foreground colour is applied, so at 100% the Smudge becomes the Brush. With it off, the colour under the pointer at the start of the stroke is used instead.                                                                                                                                                           | `missing`                                                        |
| Sample All Layers   | Off by default, and called "Use All Layers" before CS2. With it on, the tool grabs colour from every visible layer and smudges it into the current layer. The layers underneath are not modified either way, which is what makes the recommended workflow - a new empty layer with the box ticked - non-destructive.                                                                                                                                                                                                                                                                                           | `missing`                                                        |

**Modifiers**

- **Alt** — Temporarily reverses the Finger Painting setting for the drag; holding Alt/Option toggles it on or off, and releasing the key restores the option-bar setting.

**Shortcuts**

- `R` — Adobe's current desktop Smudge guide says R cycles through retouching tools until Smudge appears. Adobe's 2024 Rotate View guide labels Rotate View as R, and its 2019 shortcut reference also assigns R to Rotate View. Because these first-party references conflict, the default binding is unresolved; check Photoshop's Keyboard Shortcuts and Menus dialog. This app assigns R to Rotate View and does not cycle the family with Shift+R.
- `[` — Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.
- `]` — Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.

**In this app:** `partial` — This is the closest match in the family. The processor reads each covered pixel from the untouched source raster at the texel one dab-behind along the drag, never from the buffer it is writing, so colour travels exactly one segment per dab instead of compounding into a single streak; the falloff is the shared brush engine's tipAlphaAt, so the smudge's soft edge is the same edge the Brush, Eraser, Dodge, Burn and Clone Stamp stamp. Strength is a real per-dab coverage seeded at 50% as in Photoshop, and it is `partial` rather than `present` for one narrow reason: the bar lets the slider reach 0, where `SMUDGE_STRENGTH_MIN` is 0 and the module says so in caps, while every source that states a floor for this Strength puts it at 1%. The transport semantics are right, and the app matches Photoshop's layering rule without being told to: the stroke edits the active layer, which is exactly what Sample All Layers does not change. Three controls are missing rather than wrong. Mode has nowhere to live because no control anywhere in the app edits a layer's blend mode: `Layer.blendMode` is a data field the paint tool's own Mode select writes and the PSD importer sets, and a grep for `blendMode` across `src/components/` finds only that select - the Layers panel has no blend-mode control at all. Finger Painting needs an args field of its own before it can be a control, and it is a per-dab source selection rather than a setting on the same axis as the other three. Sample All Layers would need the composite, and the processor is handed one layer's bitmap. The Brush Preset Picker is partial rather than absent because this editor has one tip shape and no presets, though Size and Hardness - the preset's two live parameters - are both there. This app does not bind Alt/Option to Finger Painting. There is no build-up while the button is held: the shared stroke hook appends a point to the drag on a pointer move and there is no timer and no dwell accumulation anywhere in it, so holding the brush still deposits nothing, and one stroke is one undo entry. That is the same absence this file calls the tool's defining interaction on the Dodge and the Burn, and it is why this tool is filed `partial` on the same bar rather than `implemented` - not because the drag misbehaves, which it does not, but because the interaction the tool exists for is not there.

Implementation:

- `src/tools/smudge.ts:149`
- `src/tools/smudge.ts:123`
- `src/tools/settings.ts:255`
- `src/components/ToolbarsRight/Smudge/Smudge.tsx:138`
- `src/components/ToolbarsRight/Smudge/Smudge.tsx:168`
- `src/components/Main/SmudgeToolArea.tsx:62`
- `src/components/Common/AppKeyboardShortcuts.tsx:69`
- `src/components/Common/AppKeyboardShortcuts.tsx:539`
- `src/tools/toolProcessors.ts:252`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/smudge-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/fill-objects-selections-layers/smudge-image-areas.html>
- <https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/rotate-view-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/settings-and-preferences/view-keyboard-shortcuts.html>
- <https://www.adobe.com/products/photoshop/blend-colors.html>
- <https://help.adobe.com/archive/en/photoshop-elements/11/photoshop-elements_reference.pdf>
- <https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=210>
- <https://flylib.com/books/en/2.817.1.103/1/>
- <https://flylib.com/books/en/2.816.1.11/1/>
- <https://flylib.com/books/en/2.816.1.14/1/>
- <https://helpx.adobe.com/si/photoshop-elements/using/painting-overview.html>

---

### Dodge Tool

`dodge` · **O**

Lightens the tonal range you choose as you paint, the way holding back paper under a finger brightens a print.

The Dodge tool comes from the darkroom: a printer holds light back under a finger to lighten that part of the print, and this is the digital version. Dragging it lightens the pixels it passes over, and it keeps doing so for as long as the button is held, so the effect is built by dwelling rather than by painting more. It is a tone operation gated by a tonal range, which is what separates it from the Sponge tool in the same flyout - the Sponge is a chroma operation with a Saturate/Desaturate mode and neither a Range nor an Exposure. Exposure is the only intensity control on the bar: there is no Opacity and no Flow, unlike the paint tools. The bar also offers Airbrush, which makes the build-up automatic while the brush rests, and Protect Tones, which helps maintain color and prevent clipping in highlights and shadows.

**Options bar**

| Control             | Photoshop                                                                                                                                                                                                                                                                                                                  | In this app                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Brush Preset Picker | The tip the dodge is painted with, carrying its Size and Hardness. A large soft tip with a low Exposure is how a dodge is built gradually; a small hard one is how a catchlight is placed.                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Tonal/Tonal.tsx:156` |
| Range               | Which tonal range the stroke is allowed to touch: Shadows, Midtones or Highlights, with Midtones as the default. Choosing the range is what makes the same tool usable on a face without taking the specular highlights with it, and it is why the Dodge and Burn are tone operations while the Sponge beside them is not. | `present` — `src/components/ToolbarsRight/Tonal/Tonal.tsx:126` |
| Exposure            | How strongly each pass lightens, as a percentage, 0-100% with 50% as the default, and the only intensity control on the bar. A low value with repeated passes is the intended workflow; a high one in a single pass is how a dodge turns into a blown highlight.                                                           | `present` — `src/components/ToolbarsRight/Tonal/Tonal.tsx:139` |
| Protect Tones       | Helps maintain color and prevent clipping in highlights and shadows. Adobe’s 2024 Photoshop for iPad guide states that it is on by default; the current desktop guide does not state a desktop default. A 2021 fstoptraining guide also reports it on by default.                                                          | `missing`                                                      |
| Airbrush            | Off by default. With it on, the effect keeps building on its own wherever the brush rests, without needing a new stroke - the automatic version of what holding the button still otherwise does, and the reason the tool is a "toning tool" that can build up "on the fly".                                                | `missing`                                                      |

**Shortcuts**

- `O` — Selects the Dodge tool; the letter is shared with the Burn and Sponge tools in the same flyout.
- `Shift+O` — Adobe’s 2019 shortcut reference says Shift+O cycles the Dodge, Burn and Sponge tools when Use Shift Key for Tool Switch is enabled; with that preference disabled, press O repeatedly to cycle.
- `0–9` — Adobe’s 2019 shortcut reference says number keys 0–9 set Exposure: 0 = 100%, 1 = 10%, and two quick digits set an exact percentage. With Airbrush enabled, Shift+number adjusts Exposure. This app does not implement Dodge Exposure digit shortcuts.
- `[` — Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.
- `]` — Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.

**In this app:** `partial` — Range and Exposure are both real and both wired: Range writes a field the processor reads, and Exposure drives a per-pixel amount rather than a display-only value, with the band's power driven by the exposure so a high value narrows the band instead of dragging a hard edge across the picture. The band itself is a quadratic falloff in Rec.709 luma of the encoded sRGB the editor stores, split at a flat luma 128. That is a defensible reading of what the tool does - Photoshop also scales stored channel values towards 255 - but it is a single hard split against a real tonal scale, and the three Photoshop bands are not equal halves of the range. The bar also matches Photoshop in a negative that is easy to get wrong: there is no Opacity and no Flow, only Exposure, which is why `DodgeBurnToolArgs` has no opacity or spacing field and takes both from the shared engine's defaults. Three controls are missing. There is no `Mode` control on the Dodge or Burn bar to be missing: the blend mode is fixed, and Peachpit's account of the tools is that they 'are effectively operating with the Color Burn and Color Dodge blending modes', which is why they shift colour and why Protect Tones has to be there to hold the colour back. Protect Tones is a real omission and the component says so: there is no field for it, so a checkbox would read as on while doing nothing. Airbrush is missing for the same reason. The Brush Preset Picker is partial rather than absent because Size and Hardness, the preset's two live parameters, are both present and clamped to 1-500 px and 0-100%. The largest behavioural gap is not a control: there is NO BUILD-UP. Each stroke commits once, at the slider's full Exposure value in a single pass, because a one-shot commit has to be a pure function of its args, which is also what makes the registry's replay reproduce it exactly. Holding the button still does nothing, so the tool's defining interaction is absent - and Airbrush, which exists precisely to make that build-up automatic when you cannot hold still, is missing for the same reason. Dodge and Burn deliberately share one options component, so a change to this control set cannot land on one tool and miss the other. This app does not implement Exposure digit shortcuts for Dodge or Burn.

Implementation:

- `src/tools/dodgeBurn.ts:119`
- `src/tools/dodgeBurn.ts:171`
- `src/tools/dodgeBurn.ts:84`
- `src/tools/settings.ts:256`
- `src/components/ToolbarsRight/Tonal/Tonal.tsx:126`
- `src/components/ToolbarsRight/Tonal/Tonal.tsx:139`
- `src/components/ToolbarsRight/Tonal/Tonal.tsx:156`
- `src/components/Main/DodgeToolArea.tsx:50`
- `src/components/Common/AppKeyboardShortcuts.tsx:458`
- `toolbar-mapping.ts:94`
- `src/tools/toolProcessors.ts:258`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/dodge-or-burn-image-areas.html>
- <https://helpx.adobe.com/photoshop/ipad/retouch-and-adjust-images/dodge-burn-ipad.html>
- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf>
- <https://www.peachpit.com/articles/article.aspx?p=3104540>
- <https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/>
- <https://fstoptraining.com/dodge-burn-tools/>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=211>
- <https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=217>
- <https://www.webpages.uidaho.edu/larc246/toolBarPages/dodge.htm>
- <https://flylib.com/books/en/2.816.1.11/1/>
- <https://www.dummies.com/article/technology/software/adobe-products/photoshop/using-the-dodge-and-burn-tools-in-photoshop-elements-9-205974/>

---

### Burn Tool

`burn`

Darkens the tonal range you choose as you paint, the way letting more light onto a print deepens its shadows.

The Burn tool is the Dodge tool measured from the other end: instead of holding light back, you let more of it onto the print, which deepens that part of the image. Dragging darkens the pixels it passes over, and it keeps darkening for as long as the button is held. Range confines the work to Shadows, Midtones or Highlights, and Exposure - the bar's only intensity control, with no Opacity and no Flow - sets how hard each pass works. Airbrush makes the build-up automatic while the brush rests, and Protect Tones helps maintain color and prevent clipping in highlights and shadows.

**Options bar**

| Control             | Photoshop                                                                                                                                                                                                                                                         | In this app                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Brush Preset Picker | The tip the burn is painted with, carrying its Size and Hardness. A large soft tip with a low Exposure builds a burn gradually; a small hard one places a precise one.                                                                                            | `partial` — `src/components/ToolbarsRight/Tonal/Tonal.tsx:156` |
| Range               | Which tonal range the stroke is allowed to touch: Shadows, Midtones or Highlights, with Midtones as the default. Restricting a burn to the shadows is what keeps it from muddying the midtones it was not aimed at.                                               | `present` — `src/components/ToolbarsRight/Tonal/Tonal.tsx:126` |
| Exposure            | How strongly each pass darkens, as a percentage, 0-100% with 50% as the default, and the only intensity control on the bar. Low values with repeated passes are the intended workflow; a high one in a single pass closes the shadows up.                         | `present` — `src/components/ToolbarsRight/Tonal/Tonal.tsx:139` |
| Protect Tones       | Helps maintain color and prevent clipping in highlights and shadows. Adobe’s 2024 Photoshop for iPad guide states that it is on by default; the current desktop guide does not state a desktop default. A 2021 fstoptraining guide also reports it on by default. | `missing`                                                      |
| Airbrush            | Off by default. With it on, the darkening keeps building wherever the brush rests, without needing a new stroke.                                                                                                                                                  | `missing`                                                      |

**Shortcuts**

- `0–9` — Adobe’s 2019 shortcut reference says number keys 0–9 set Exposure: 0 = 100%, 1 = 10%, and two quick digits set an exact percentage. With Airbrush enabled, Shift+number adjusts Exposure. This app does not implement Burn Exposure digit shortcuts.
- `Shift+O` — Adobe’s 2019 shortcut reference says Shift+O cycles the Dodge, Burn and Sponge tools when Use Shift Key for Tool Switch is enabled; with that preference disabled, press O repeatedly to cycle.
- `[` — Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.
- `]` — Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.

**In this app:** `partial` — The same processor as the Dodge, with the endpoint swapped: the burn's rule is c' = c - c * amount against the dodge's c' = c + (255 - c) * amount, and the module is explicit that burn is not the inverse of dodge. Range and Exposure are both wired to real per-pixel work through the same band function, and the band is a quadratic falloff in Rec.709 luma of the encoded sRGB the editor stores - a defensible reading, since Photoshop also scales stored channel values towards 0, but a single hard split at luma 128 where the three real tonal bands are not equal halves of the range. Protect Tones and Airbrush are both missing for the same reason as on the Dodge: `DodgeBurnToolArgs` has no field to hold them, and a control that renders a value the processor never reads is the failure this bar is written against. As on the Dodge there is no `Mode` control to miss, because the blend mode is fixed in Photoshop rather than selectable. The Brush Preset Picker is partial because Size and Hardness are present. The defining gap is again the absence of build-up while the button is held - one stroke, one commit, at the slider's full Exposure value in a single pass - which is a deliberate choice to keep the commit a pure function of its args so the registry replays it exactly, and which costs the tool the behaviour it exists for. This tool and the Dodge share one options component by design, so the control set cannot drift between them. This app does not implement Exposure digit shortcuts for Dodge or Burn.

Implementation:

- `src/tools/dodgeBurn.ts:310`
- `src/tools/dodgeBurn.ts:119`
- `src/tools/dodgeBurn.ts:171`
- `src/tools/settings.ts:264`
- `src/components/ToolbarsRight/Tonal/Tonal.tsx:126`
- `src/components/ToolbarsRight/Tonal/Tonal.tsx:139`
- `src/components/Main/BurnToolArea.tsx:56`
- `src/components/Common/AppKeyboardShortcuts.tsx:458`
- `toolbar-mapping.ts:95`
- `src/tools/toolProcessors.ts:264`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/dodge-or-burn-image-areas.html>
- <https://helpx.adobe.com/photoshop/ipad/retouch-and-adjust-images/dodge-burn-ipad.html>
- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf>
- <https://www.peachpit.com/articles/article.aspx?p=3104540>
- <https://cheat-sheet.org/en/post/photoshop-keyboard-shortcuts/>
- <https://fstoptraining.com/dodge-burn-tools/>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=211>
- <https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=217>
- <https://flylib.com/books/en/2.816.1.11/1/>
- <https://www.lenscraft.co.uk/photo-editing-tutorials/tutorial-mastering-the-photoshop-dodge-and-burn-tool/>
- <https://www.dummies.com/article/technology/software/adobe-products/photoshop/using-the-dodge-and-burn-tools-in-photoshop-elements-9-205974/>

---

### Sponge Tool

`sponge`

On color images, adjusts saturation under the brush. In Grayscale mode, Photoshop changes contrast by moving gray levels toward or away from middle gray.

On color images, the Sponge tool changes saturation: Saturate intensifies the colour and Desaturate dilutes it. In Grayscale mode, Photoshop instead changes contrast by moving gray levels away from or toward middle gray. On color images, this makes the Sponge distinct from Dodge and Burn, which adjust tone. The Sponge bar has Flow but no Opacity; Flow is its intensity control. A generic Photoshop shortcut reference assigns Shift+number to Flow, but the current Sponge-specific guide does not confirm a numeric binding; treat that generic evidence cautiously, especially for Airbrush. Dragging compounds: the effect builds up pass by pass and keeps building for as long as the button is held, which is why retouching with it is done at a low Flow with repeated passes. Vibrance, the checkbox beside Flow, helps prevent clipping when colors are fully saturated or desaturated. Adobe introduced it in the CS4 rework of the toning tools, which also gave Dodge and Burn Protect Tones.

**Options bar**

| Control               | Photoshop                                                                                                                                                                                                                                                                                                                                      | In this app                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Brush Preset Picker   | The tip the sponge is painted with, carrying its Size and Hardness. A large soft tip at a low Flow is how a whole area is evened out; a small hard one is how one stubborn patch is treated.                                                                                                                                                   | `partial` — `src/components/ToolbarsRight/Sponge/Sponge.tsx:172` |
| Mode                  | Saturate or Desaturate, and nothing else: Adobe names exactly the two, as 'Saturate: Intensifies the color's saturation' and 'Desaturate: Dilutes the color's saturation'. Which one is the default is not something Adobe states anywhere, so the app's own seeded value is recorded as a choice rather than as an Adobe fact.                | `present` — `src/components/ToolbarsRight/Sponge/Sponge.tsx:133` |
| Flow                  | The rate at which the saturation changes, as a percentage, 1-100%, and the bar's only intensity control. Adobe describes it only as setting 'the rate of saturation change' and states neither a default nor a range; the 1% floor and the 50% seed are the CS2 Bible's and a third-party walkthrough's, not Adobe's.                          | `present` — `src/components/ToolbarsRight/Sponge/Sponge.tsx:146` |
| Vibrance              | Adobe's only documented description of it is 'Select the Vibrance option to minimize clipping for fully saturated or desaturated colors', so it is a gamut guard rather than a second intensity control: with it on the stroke cannot push a channel off the end of its range. Whether Adobe ships it checked is not stated on any page found. | `present` — `src/components/ToolbarsRight/Sponge/Sponge.tsx:163` |
| Airbrush              | Off by default. With it on, the saturation keeps building wherever the brush rests without needing a new stroke. It is listed in community descriptions of the bar rather than in Adobe own enumeration of it.                                                                                                                                 | `missing`                                                        |
| Use Pressure for Size | A pressure-tablet toggle that sizes the tip by how hard the stylus is pressed. No tool in this app reads tablet pressure, so the control would have nothing behind it.                                                                                                                                                                         | `missing`                                                        |

**Shortcuts**

- `Shift+0–9` — The 2019 generic painting/editing shortcut reference says Shift+number sets Flow. This is historical generic evidence rather than a current Sponge-specific confirmation; for Airbrush, it does not establish whether that exception applies to the Sponge.
- `O` — Selects the Dodge tool. Adobe lists the Dodge, the Burn and the Sponge as three rows with the same letter rather than one row, which puts the Dodge first; the Sponge is reached by cycling.
- `Shift+O` — Adobe’s 2019 shortcut reference says Shift+O cycles the Dodge, Burn and Sponge tools when Use Shift Key for Tool Switch is enabled; with that preference disabled, press O repeatedly to cycle.
- `Shift+Alt+D` — Sets the tool to Desaturate while the Sponge is active. Photoshop prints it Shift+Option+D on macOS.
- `Shift+Alt+S` — Sets the tool to Saturate while the Sponge is active - and is Shadows on the Dodge and the Burn, on the same page of the same Adobe table, so the two tools share one key and Photoshop resolves it by which tool is selected. Photoshop prints it Shift+Option+S on macOS.
- `[` — Decreases the brush tip size by one pixel, and repeats as a scrub while the key is held.
- `]` — Increases the brush tip size by one pixel, and repeats as a scrub while the key is held.

**In this app:** `partial` — This is filed partial on two independent grounds, and both are stated here rather than left for the next reader to infer. The first is the one the Dodge, the Burn and the Smudge already carry: there is no build-up. Photoshop's Sponge compounds for as long as the button is held and every tutorial retouches it at a low Flow with repeated passes, while this app commits once per stroke, on release, at the Flow value in full. That is what keeps the commit a pure function of its args, which is in turn what lets the registry's raster replay reproduce it exactly, and the cost is the tool's defining interaction - the same cost `docs/TOOLS-TOO-HARD.md` records for the other two toning tools. Flow therefore means 'the whole effect of one pass' here rather than Photoshop's 'the strength of one dab', and the two are only the same number at Flow 100. The second is the Vibrance checkbox: it is a control welded to one of its two states. It caps the chroma scale at the pixel's own gamut boundary, which is the strictest reading of Adobe's 'minimize clipping', and that cap can only ever bind in the Saturate direction - Desaturate moves every channel toward the pixel's own luma, so its result is the convex combination of two in-range values and provably cannot leave the range, which makes the checkbox do nothing in that mode. Airbrush and Use Pressure for Size are missing for the reasons given in the option table: the first is the build-up above and the second is a tablet this app does not read. Protect Texture and Tolerance are deliberately absent from this record's option table rather than filed as missing: no source puts Protect Texture on the Sponge's own bar (it is a Brush-panel checkbox) and none puts Tolerance on it at all - it belongs to the Magic Wand and the Color Replacement. Adobe's bare digit keys step Flow on this tool, because the Sponge has a Flow and no Opacity, and the app's Opacity table has no Sponge entry, so 0 and 1 do nothing here; that is recorded rather than listed, since the shortcut table describes Photoshop. Adobe's Grayscale-mode rule is also not implemented, and the reason is structural rather than an oversight: the rule pivots grey levels about mid-grey in a document MODE this app does not have, and on an RGB pixel with no chroma the chroma scale is already an exact no-op, so adding the pivot would make the tool behave the way Photoshop behaves in a mode that cannot be reached. Grayscale PSDs are expanded to RGB on import and the source mode is not retained, so that no-op reasoning does not settle the Photoshop-specific behavior for imported grayscale pixels; the current tool cannot distinguish those from ordinary achromatic RGB. Two seeded values are choices Adobe declines to document rather than divergences from it, and both are recorded in full at `SPONGE_MODE_DEFAULT` and `SPONGE_FLOW_DEFAULT`: no Adobe page states which Mode the bar opens on, and no Adobe page states a Flow default. The Mode seeds at Desaturate because it is the non-destructive direction - a saturated stroke that clips a channel cannot be painted back - and Flow at the midpoint of the range every other percentage control in this app uses. The pixel arithmetic is a chroma scale about a Rec.709 luma of the ENCODED sRGB the editor stores, in the same space and for the same stated reason as the Dodge and the Burn, rather than in a colour space Adobe names and this repo does not have; Adobe publishes no per-pixel specification for this tool, and the one community implementation that states its rule says the same thing. One deliberate departure from `computeLuma`: the pivot reads the stored channels and does not fold alpha in the way the shared helper does, because folding alpha composites a partly transparent pixel toward white and would drag its hue with it - the opposite of what a chroma tool should do to a cut-out edge. A fully transparent pixel is left alone outright. The stroke coverage field is the shared one, extracted out of `dodgeBurn.ts` into `src/util/stroke-coverage.ts` rather than written a second time, and dabs are unioned rather than summed so a replay cannot compound. The 2026 Sponge guide documents Flow but no numeric binding; a 2019 generic painting/editing reference assigns Flow to Shift+number. No Shift+number handler sets Flow in this app.

Implementation:

- `src/tools/sponge.ts:392`
- `src/tools/sponge.ts:207`
- `src/tools/sponge.ts:177`
- `src/tools/sponge.ts:60`
- `src/tools/sponge.ts:279`
- `src/tools/settings.ts:292`
- `src/components/ToolbarsRight/Sponge/Sponge.tsx:134`
- `src/components/Main/SpongeToolArea.tsx:52`
- `src/components/Common/AppKeyboardShortcuts.tsx:53`
- `src/components/Common/AppKeyboardShortcuts.tsx:592`
- `src/components/Common/AppKeyboardShortcuts.tsx:602`
- `toolbar-mapping.ts:100`
- `src/tools/toolProcessors.ts:301`

Sources:

- <https://helpx.adobe.com/photoshop/using/change-color-saturation-sponge-tool.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/sponge-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/adjust-color-saturation-in-selected-image-areas.html>
- <https://helpx.adobe.com/content/dam/help/en/pdf/photoshop_reference.pdf>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/dodge-or-burn-image-areas.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>
- <http://www.cheat-sheets.org/saved-copy/PSCS2_Shortcuts_Windows.pdf>
- <https://www.manualsdir.com/manuals/753900/adobe-photoshop-cs3.html?page=646>
- <https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=217>
- <https://flylib.com/books/en/2.816.1.14/1/>
- <https://www.glensmith.co.uk/photoshop/sponge-tool>
- <https://www.adobe.com/products/photoshop/blend-colors.html>

---

## Filters

Long-form research, provenance and unverified claims: [`src/tools/descriptions/filter.notes.md`](../src/tools/descriptions/filter.notes.md).

### Filter Gallery

`filter`

Apply and stack non-destructive smart filters with live preview

The Filter Gallery and smart filters system allows applying multiple filters non-destructively. Each filter is a re-editable node in a filter graph with its own parameters, blend mode, opacity, and mask. Filters execute on the GPU via WebGL/WebGPU for real-time 60fps preview at full resolution, with proxy rendering for interactive adjustment.

**Options bar**

| Control           | Photoshop                                                                                                    | In this app                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Filter Category   | Categories: Blend Modes, Adjustments, Blur, Sharpen, Noise, Distort, AI Filters                              | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:14`  |
| Add Filter        | Click any filter to add it to the active layer's filter stack                                                | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:292` |
| Filter Parameters | Each filter exposes Photoshop-compatible sliders, checkboxes, dropdowns, curve editors, and gradient editors | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:68`  |
| Enabled           | Toggle filter on/off without removing it from the stack                                                      | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:184` |
| Opacity           | Blend filter result with source (0-100%)                                                                     | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:193` |
| Blend Mode        | 27+ Photoshop blend modes (Normal, Multiply, Screen, Overlay, Soft Light, etc.)                              | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:208` |
| Move Up/Down      | Reorder filters in the stack to change processing order                                                      | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:247` |
| Remove            | Delete a filter from the stack                                                                               | `present` — `src/components/ToolbarsRight/FilterOptionsBar.tsx:238` |

**In this app:** `partial` — Filter graph DAG implementation is complete with WebGL shader pipeline. AI filters (MobileSAM, MediaPipe, Real-ESRGAN, DDColor, LaMa) are templated but require ONNX Runtime Web integration. All 27+ blend modes implemented in shaders. Proxy rendering and mipmap pyramid for zoom-independent quality are implemented. Non-destructive smart filter stack per layer is functional.

Implementation:

- `src/filters/graph/FilterGraph.ts:1`
- `src/filters/webgl/FilterPipeline.ts:1`
- `src/components/ToolbarsRight/FilterOptionsBar.tsx:1`

Sources:

- <https://helpx.adobe.com/photoshop/using/filter-gallery.html>
- <https://helpx.adobe.com/photoshop/using/smart-filters.html>

---

## Shapes

Long-form research, provenance and unverified claims: [`src/tools/descriptions/shape.notes.md`](../src/tools/descriptions/shape.notes.md).

### Rectangle Tool

`rectangle` · **U**

Drag-defined rectangle or square with an optional corner radius, drawn as a shape layer, path, or filled pixels.

The Rectangle tool draws a four-sided figure from two drag corners, and Shift holds it square while Alt/Option draws it from its centre outward. Radius rounds the corners before you draw, and the shape it produces is a Live Shape whose four corner radii can afterwards be set independently — Alt/Option-drag the on-canvas radius control to break one corner out of the link. The separate Rounded Rectangle tool was removed in Photoshop 22.3 because the Radius field on this tool subsumes it. Clicking the canvas with no drag opens a Create Rectangle dialog so an exact width, height and corner radius can be typed instead of dragged.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |
| Radius                                | Rounds the shape corners in pixels, default 0 px. Adobe documents the control on the Rectangle tool ("Radius of rounded corners: Manually set the radius…") and on the Triangle tool ("specify Width, Height, and Corner Radius"); the Ellipse and Line tools have no rounded corners. The Rectangle tool keeps four independent radii and the Triangle tool a single value that rounds every corner at once. Whether the Polygon tool offers it is third-party only — no Adobe page listing the Polygon tool’s bar was found — so the polygon half of that gap is a judgment, not a match.                                                                                                                                                                                                                                                                              | `present` — `src/components/ToolbarsRight/Figures/Shape.tsx:317` |

**Modifiers**

- **Shift** — Constrains the drag to a square drag box, which is a square for the Rectangle tool and a circle for the Ellipse tool.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `partial` — The drag geometry, Shift, Alt and the corner radius all behave as they do in Photoshop, and the radius is clamped to half the shorter side exactly as a rounded rectangle must be. That is the whole of what is right, and the divergences below are why the verdict is `partial` and not `implemented`. The three the group carries apply to the Rectangle verbatim: Path mode does not create a path, Pixels mode rasterizes onto a new layer exactly as Shape mode does rather than painting into the active one, and the options bar shares one colour with the rest of the app rather than carrying its own Fill and Stroke swatches, so the fill is whatever the global background colour currently is and there is no way to turn the stroke off at all. The Rectangle adds two divergences of its own, and the first is a default rather than a gap: it seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched rectangle is drawn five times as heavy as Photoshop would draw it. The Radius slider runs 0–250 px with no numeric entry on the bar, and only the rectangle gets a radius — the app gates the whole control on this figure. Fill and Stroke are on the bar, then, and `partial` in the table above is the honest reading of them: what the app renders is a single wired `Filled` checkbox over its one shared colour, and it is the separate swatches with their None / Solid / Gradient / Pattern menu that are missing, not the controls. The mode group, the stroke width, the stroke type and the opacity each diverge from Photoshop’s control in the same way, and the path weight, the pixel-mode blend mode, the anti-alias control, the three path-operation rows and the gear are absent outright. A bare click is where this figure is at its closest: Adobe’s one documented sentence is this figure’s own, and all four of the fields it names — Width, Height, corner radii and align from centre — are in the app’s Create Rectangle dialog, so nothing is left over on this figure. The corner radius is seeded from the bar’s live slider and applied to the layer being created, so a radius typed in the dialog does not rewrite the slider behind the user’s back. What diverges is the entry point rather than the fields: `Shape W&H` is a control on Photoshop’s bar and this app’s bar has none, so here the exact geometry is reachable only by opening the dialog with a click. A click without a drag opens the Create Rectangle dialog instead of creating a 1 px shape; Width and Height must each be at least 1 px.

Implementation:

- `src/tools/toolProcessors.ts:369`
- `src/tools/shape.ts:262`
- `src/tools/shape.ts:277`
- `src/components/ToolbarsRight/Figures/Shape.tsx:253`
- `src/tools/settings.ts:49`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/using/modify-shapes.html>
- <https://www.photoshopessentials.com/basics/how-to-draw-shapes-with-the-shape-tools/>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>
- <https://www.photoshopessentials.com/basics/shapes/photoshop-shape-essentials/>
- <https://jkost.com/blog/2021/07/working-with-the-shape-tools-in-photoshop.html>

---

### Ellipse Tool

`ellipse`

Drag-defined ellipse or circle drawn as a shape layer, a work path, or a filled pixel region.

The Ellipse tool inscribes an ellipse in the drag box; Shift holds it a circle, and Alt/Option draws it from its centre outward. It has no Corner Radius, because an ellipse has no corners, and the field does not appear in the bar. No desktop Adobe page enumerating the Ellipse tool’s bar was found, so that this matches Photoshop is a judgment rather than a documented match. The result is a Live Shape whose width, height and angle stay editable in the Properties panel. Clicking without dragging opens a Create Ellipse dialog for exact dimensions.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |

**Modifiers**

- **Shift** — Constrains the drag to a square drag box, which is a square for the Rectangle tool and a circle for the Ellipse tool.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `partial` — The geometry matches: the ellipse is drawn as a real ctx.ellipse from the half-extents of the drag box, and Shift produces a true circle rather than a square-boxed oval. That is the whole of what is right, and the divergences below are why the verdict is `partial` and not `implemented`. The three the group carries apply to the Ellipse verbatim: Path mode does not create a path, Pixels mode rasterizes onto a new layer exactly as Shape mode does rather than painting into the active one, and the options bar shares one colour with the rest of the app rather than carrying its own Fill and Stroke swatches, so the fill is whatever the global background colour currently is and there is no way to turn the stroke off at all. The Ellipse then carries the same wrong default as every other figure, a 5 px stroke where Photoshop seeds 1 px, and keeps a cornerRadius: 0 key in its persisted defaults for a control its own bar withholds. Withholding Radius is the app’s rectangle-only gate, and that is a judgment about Photoshop rather than a documented match, since the only evidence for it is a third-party page and no desktop Adobe page enumerating the Ellipse tool’s bar was found. The bar itself is the shared one — the Ellipse gets no control of its own, so the options bar names it and shows the same controls every figure gets: the tool-mode select, the thickness slider, the Filled checkbox, the dashed toggle with its dash and gap sliders, the opacity slider and the live preview. That is the same set the rectangle has minus the radius, so the same reading applies to each: fill and stroke are on the bar as a wired Filled checkbox over one shared colour rather than as Photoshop’s two swatches, the mode group, the stroke type and the opacity each diverge from Photoshop’s control, and the path weight, the pixel-mode blend mode, the anti-alias control, the three path-operation rows and the gear are absent outright. A bare click opens the app’s Create Ellipse dialog, titled per figure, with Width, Height and From Center and no corner radius — the same gate as the bar’s, on a figure whose corners are not rounded anywhere on either side. Adobe’s own documentation of a click dialog is the rectangle’s, so this figure’s dialog is the app’s field set rather than a documented one.

Implementation:

- `src/tools/toolProcessors.ts:370`
- `src/tools/shape.ts:286`
- `src/tools/shape.ts:107`
- `src/components/ToolbarsRight/Figures/Shape.tsx:253`
- `src/tools/settings.ts:50`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://www.photoshopessentials.com/basics/how-to-draw-shapes-with-the-shape-tools/>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/create-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>
- <https://www.photoshopessentials.com/basics/shapes/photoshop-shape-essentials/>

---

### Line Tool

`line`

Drag-defined straight line or arrow, drawn as a shape layer, a work path, or a filled pixel region.

The Line tool drags a single straight segment between two points, and Shift snaps the segment to the nearest multiple of 45 degrees so it lands on a compass bearing. Its colour is the Stroke, not the Fill, because a line is an open path with a stroke and no interior to fill. The Arrowheads panel adds Start and End toggles, with Width, Length and Concavity to size them; Adobe documents it as a section of the Contextual Task Bar (Window > Contextual Task Bar), not a field in the options bar. The end caps are Butt, Round or Square.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |
| Caps                                  | Appearance of the two ends of a segment: Butt, Round or Square. Photoshop exposes these through Stroke Options for stroked paths. THIS APP DIVERGES: its Cap dropdown is restricted to the Line figure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:392` |
| Arrowheads                            | Start and End toggles that put an arrowhead on either or both ends of the line, sized by Width and Length and shaped by Concavity, which Adobe documents as a value "between -50% and +50%" controlling "the curve where the arrowhead meets the line". Adobe places the panel in the Arrowheads section of the Contextual Task Bar (Window > Contextual Task Bar) with the tool selected; it is never a field in the options bar, and the Concavity default could not be sourced to a current Adobe page.                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |

**Modifiers**

- **Shift** — Constrains the line angle to a multiple of 45 degrees, so the segment lands on a compass bearing.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `partial` — The drag is the tool, and the drag is right: `normalizeShapeGeometry` routes the line figure to `snapLineGeometry`, which quantizes the drag angle to `LINE_ANGLE_STEP` — `Math.PI / 4` — so a Shift-drag snaps to a multiple of 45 degrees exactly as Adobe specifies, and unlike every other figure the line is not squared by Shift. The two things that are missing are the arrowheads and the shape of the bar. Arrowheads are absent outright — `drawShape` strokes a bare moveTo/lineTo pair, with no start or end cap geometry — which is why a line here can never become an arrow, and that is what keeps the verdict at `partial` rather than `implemented`: the tool that draws arrows does not draw them. The Cap select the app renders for this figure offers Photoshop’s three cap styles but only the Line figure gets one, where Photoshop offers caps for any stroked path, through the Stroke Options panel rather than a bar-level select. A bare click gets no dialog at all on this figure, and that is the contract rather than a gap: Adobe documents the Line tool as a drag and a release and never names a Create Line dialog, so the click refuses on the console instead of opening a dialog Adobe has not got. A line has no Width and Height on Adobe’s side either, so the drag is the only place either can give it a length.

Implementation:

- `src/tools/toolProcessors.ts:373`
- `src/tools/shape.ts:237`
- `src/tools/shape.ts:117`
- `src/components/ToolbarsRight/Figures/Shape.tsx:392`
- `src/tools/settings.ts:52`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/line-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/draw-an-arrow.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>
- <https://www.photoshopessentials.com/basics/shapes/photoshop-shape-essentials/>
- <https://www.photoshopessentials.com/basics/how-to-draw-shapes-with-the-shape-tools/>

---

### Triangle Tool

`triangle`

Drag-defined triangle with its apex at the top-centre of the drag box; hold Shift while dragging to constrain it to an equilateral triangle.

The Triangle tool, added in Photoshop 2021 (v22), draws a three-sided figure whose apex sits at the top-centre of the drag box and whose base spans its bottom. Adobe states the drag and the Shift constraint but never the resulting geometry, so reading that box as an isosceles triangle rather than a regular one is this description’s inference, not Adobe’s wording. Shift while dragging is the equilateral constraint — it forces the height to √3⁄2 of the width — and it is not a square-drag aspect snap. Alt/Option draws from the centre, and a single Radius control rounds all three corners together, because this tool has no per-corner radius handles. The tool is a shortcut for the Polygon tool at three sides, not a separate shape vocabulary.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |
| Radius                                | Rounds the shape corners in pixels, default 0 px. Adobe documents the control on the Rectangle tool ("Radius of rounded corners: Manually set the radius…") and on the Triangle tool ("specify Width, Height, and Corner Radius"); the Ellipse and Line tools have no rounded corners. The Rectangle tool keeps four independent radii and the Triangle tool a single value that rounds every corner at once. Whether the Polygon tool offers it is third-party only — no Adobe page listing the Polygon tool’s bar was found — so the polygon half of that gap is a judgment, not a match.                                                                                                                                                                                                                                                                              | `missing`                                                        |

**Modifiers**

- **Shift** — Constrains the triangle to equilateral, forcing the height to √3⁄2 of the width. THIS APP DIVERGES: Shift squares the drag box instead of forcing equilateral — for a 3-gon inscribed in a square box, that is not h = √3⁄2 · w.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `partial` — The geometry is wrong in the specific way the premise correction warns about. The app inscribes a regular three-sided polygon in the drag box, so a wide drag yields a squat isosceles-looking triangle only by accident, and Shift squares the drag box instead of forcing equilateral — for a 3-gon inscribed in a square box, that is not h = √3⁄2 · w. Because the figure is built by the shared triangle/polygon branch, its Radius field is both absent from the bar and unimplemented in the renderer, so its corners can never be rounded. The Shift behaviour is version-dependent in wording only: the equilateral constraint has been the tool’s Shift since 2021 (v22), and later versions add the persistent Equilateral checkbox to the gear menu. A bare click opens the app’s Create Triangle dialog with Width, Height and From Center, so of the five things Adobe documents for this figure’s click dialog — Width, Height, Corner Radius, Equilateral and From Center — three can be typed here and two are gaps. Equilateral is absent outright, and it is the same gap the Shift row above reaches from the other direction. Corner Radius is withheld rather than absent: `drawShape` reads `cornerRadius` in its rectangle branch only, so a triangle field would take a value and round nothing, and this figure’s corners cannot be rounded here either way.

Implementation:

- `src/tools/toolProcessors.ts:371`
- `src/tools/shape.ts:277`
- `src/tools/shape.ts:247`
- `src/tools/shape.ts:115`
- `src/tools/settings.ts:51`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/triangle-tool.html>
- <https://jkost.com/blog/2020/10/adobe-announces-updates-to-photoshop-2021-v22.html>
- <https://www.photoshopessentials.com/basics/how-to-draw-shapes-with-the-shape-tools/>
- <https://www.photoshopessentials.com/basics/shapes/photoshop-shape-essentials/>
- <https://helpx.adobe.com/photoshop/using/modify-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>

---

### Polygon Tool

`polygon`

Drag-defined polygon of any number of sides, with the side count set before the draw; the star of a given point count is a separate tool.

The Polygon tool is drag-defined, not a click-to-place-vertices tool: Adobe says to click and drag on the canvas, and the ordinary reading of that is a regular n-gon inscribed in the drag box — the regularity is this description’s inference, not Adobe’s wording. Sides sets the n before the draw and defaults to 5. The star is not this tool’s to draw in the current release: Adobe’s tools list puts a separate Star tool in the same shapes group, and the star attributes — the number of points, the Inner Radius that sets the depth of the indents and the Outer Radius that sets the length of the spikes — are documented on that tool, in the Contextual Task Bar and the Properties panel. Shift constrains proportions, Alt/Option draws from the centre — though a polygon is already centred in its drag box — and third-party reports say Control/Cmd-drag rotates it; the Adobe pages reviewed here do not confirm that gesture. A single Radius control rounds every corner at once. The result is a Live Shape whose side count stays editable in the Properties panel.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |
| Sides                                 | Number of sides the drag produces, default 5. The star’s indent control is not on this tool’s bar in the current release: Adobe lists a separate Star tool in the same group, and carries the point count and the inner and outer radii there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `present` — `src/components/ToolbarsRight/Figures/Shape.tsx:295` |
| Radius                                | Rounds the shape corners in pixels, default 0 px. Adobe documents the control on the Rectangle tool ("Radius of rounded corners: Manually set the radius…") and on the Triangle tool ("specify Width, Height, and Corner Radius"); the Ellipse and Line tools have no rounded corners. The Rectangle tool keeps four independent radii and the Triangle tool a single value that rounds every corner at once. Whether the Polygon tool offers it is third-party only — no Adobe page listing the Polygon tool’s bar was found — so the polygon half of that gap is a judgment, not a match.                                                                                                                                                                                                                                                                              | `missing`                                                        |

**Modifiers**

- **Shift** — Constrains the drag to a box whose sides match, so the polygon comes out symmetrical; reported to be off by default in the gear menu, which is a third-party account rather than an Adobe sentence. THIS APP DIVERGES: Shift squares the drag box rather than constraining the polygon's own proportions.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `partial` — The load-bearing premise is right here: the app builds a regular n-gon in the drag box, so the drag-defined model is already correct, and the side count is a real setting seeded at 5, matching Photoshop — though the regularity itself is an inference from Adobe's drag instruction rather than something Adobe states. Sides is on the bar for this figure, takes the integers 3 through 100 — Adobe's own floor and ceiling — and persists per figure. The separate Star figure now owns its points and Star Ratio controls, so Polygon does not claim those controls. The `[` and `]` rows Photoshop gives this tool are still absent from the table above, but the reason has changed and the old one would now be a falsehood: the side count does exist at runtime, and the gap is that the app's bracket keys reach only the eight tools that carry a tip Size, so they have nothing to act on. The Radius field is withheld from the bar for this figure, matching the app's rectangle-only gate but not Photoshop, which third-party sources say offers it. Shift squares the drag box rather than constraining the polygon's own proportions, and the Control-drag rotation the Polygon tool has over every other figure is not implemented — which is why `Control` is absent from the `modifiers` table above: in this app holding it while drawing a polygon changes nothing. A bare click opens the app's Create Polygon dialog with Width, Height and From Center, and no field of this figure's own geometry is in it: the dialog commits the bar's current Sides rather than taking one of its own. The polygon is the one figure whose full click-dialog list Adobe published and then stopped publishing: a January 2021 archive of `drawing-shapes.html` names Symmetric, Number of Sides, Corner Radius, Star Ratio and Smooth Star Indents beside Width & Height and From Center, and the current page carries none of them — and of those the renderer reads only Number of Sides, from the bar rather than from the dialog, because no star or indent argument is read at all. Those are gaps rather than withheld fields, and the dialog is not where any of them can be closed.

Implementation:

- `src/tools/toolProcessors.ts:372`
- `src/tools/shape.ts:218`
- `src/tools/shape.ts:247`
- `src/components/ToolbarsRight/Figures/Shape.tsx:353`
- `src/tools/settings.ts:52`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://www.photoshopessentials.com/basics/how-to-draw-shapes-with-the-shape-tools/>
- <https://www.photoshopessentials.com/basics/shapes/photoshop-shape-essentials/>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/draw-star-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://jkost.com/blog/2021/07/working-with-the-shape-tools-in-photoshop.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>

---

### Star Tool

`star`

Drag-defined star with a configurable number of points and alternating outer and inner radii.

The Star tool draws a customizable star from the Shapes tool group. Adobe documents Number of Points, Outer Radius, Inner Radius and Corner Radius, plus Fill and Stroke. Third-party reports say Shift constrains proportions, but the Adobe pages reviewed here do not specify this gesture. Alt/Option draws from the centre. The app exposes points through the existing 3–100 Polygon bounds and represents the two radii as a Star Ratio / Indent percentage.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |
| Number of Points                      | Number of outer points in the star. This app reuses the Polygon bounds of 3–100 points and defaults to 5.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `present` — `src/components/ToolbarsRight/Figures/Shape.tsx:353` |
| Star Ratio / Indent                   | Percentage of the outer radius used by each inner vertex, controlling the depth of the star indents. Adobe documents Inner Radius and Outer Radius, but not an exact default; this app represents their ratio as 1–99% and chooses 50% as an app-side default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `present` — `src/components/ToolbarsRight/Figures/Shape.tsx:377` |
| Radius                                | Rounds the shape corners in pixels, default 0 px. Adobe documents the control on the Rectangle tool ("Radius of rounded corners: Manually set the radius…") and on the Triangle tool ("specify Width, Height, and Corner Radius"); the Ellipse and Line tools have no rounded corners. The Rectangle tool keeps four independent radii and the Triangle tool a single value that rounds every corner at once. Whether the Polygon tool offers it is third-party only — no Adobe page listing the Polygon tool’s bar was found — so the polygon half of that gap is a judgment, not a match.                                                                                                                                                                                                                                                                              | `missing`                                                        |

**Modifiers**

- **Shift** — Third-party reports say Photoshop Shift constrains star proportions; the Adobe pages reviewed here do not specify this gesture. THIS APP DIVERGES: its shared shape handler squares the drag box and has no Star-specific proportion constraint.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `partial` — The Star is implemented as another figure in the shared shape processor. Its path alternates outer and inner vertices, points default to 5, and the Star Ratio / Indent control reaches the renderer. Shape, Path and Pixels modes, Fill/Stroke behaviour, Shift constraint and Alt-from-center are inherited from the existing family. Adobe does not publish exact inner/outer defaults or all min/max bounds, so the 50% ratio default and 1–99% app range are explicit app decisions, not Adobe defaults. Corner Radius, Photoshop’s separate Inner Radius and Outer Radius fields, and true vector/path-mode commits remain limitations of the shared app architecture.

Implementation:

- `src/tools/toolProcessors.ts:191`
- `src/tools/shape.ts:242`
- `src/tools/shape.ts:107`
- `src/components/ToolbarsRight/Figures/Shape.tsx:353`
- `src/components/ToolbarsRight/Figures/Shape.tsx:377`
- `src/tools/settings.ts:67`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/draw-star-shapes.html>
- <https://helpx.adobe.com/photoshop/using/create-star-shape.html>

---

### Custom Shape Tool

`custom-shape`

Draws a preset vector graphic from Photoshop's shape library, or one you define from a path.

The Custom Shape tool draws any of the vector presets in Photoshop’s shape library — a library that includes the Leaf Trees, Wild Animals, Boats and Flowers groups, with the full set reached through Legacy Shapes and More in the Shapes panel. Those four were the default loaded groups in a 2020 account, and Adobe Community threads from 2019–2021 report that the picker changed and moved them behind Legacy Shapes and More, so what a current install shows on first launch is not established here. Third-party accounts, not Adobe’s own documentation, say this is the only shape tool whose Shift constraint preserves the drawn shape’s own aspect ratio rather than squaring the drag box, so a recognisable graphic comes out undistorted. Its Path Operations menu is where the boolean work happens: New Shape Layer, Combine Shapes, Subtract Front Shape — which Adobe’s 2022 wording calls Subtract From Shape Area — Intersect Shape Areas, Exclude Overlapping Shapes, and Merge Shape Components, which converts the live shape into a plain path and warns you that it can no longer be edited component by component. No single Adobe page enumerates that whole set. Any path — drawn with the Pen tool, made from a shape layer, or produced by converting text to a path — becomes a new preset through Edit ▸ Define Custom Shape, and Preset Manager saves and loads the result as a `.csh` file.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Shape Picker                          | Opens the shape library as a grid of thumbnails, grouped by theme, with a fly-out that reaches Preset Manager, the Reset Shapes command and the Legacy Shapes and More set. Shift while dragging is reported to draw the preset at its own aspect ratio, on third-party authority.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37` |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `missing`                                                               |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `missing`                                                               |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37` |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37` |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                               |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                               |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                               |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                               |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                               |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                               |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `missing`                                                               |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                               |

**Modifiers**

- **Shift** — Draws the preset at its own original width-to-height ratio instead of filling the drag box — a third-party account, echoed by an Adobe training partner’s modifier cheat sheet and stated in no Adobe help page.
- **Alt** — Draws from the centre outward, so the press point is the middle of the shape rather than one corner.
- **Space** — Repositions the shape while the drag is still in progress, without changing its size.

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.

**In this app:** `placeholder` — Registered, selectable, and a dead button. The processor row declares commit: 'unimplemented' and wires the shared unimplemented rasterizer, the tools map renders PlaceholderTool with a TODO badge, and the only state the settings hold is the tool name — no shape preset, no fill, no geometry. The placeholder panel does list Photoshop’s real control names for this bar, so the six chips a user sees are the genuine Photoshop set rather than placeholders for placeholders: Tool Mode, Fill, Stroke, W/H, Shape Picker, Path Operations. That is why those six rows read `inert` and not `missing` — the names are on screen and nothing is wired behind any of them, which is the exact shape the `inert` status exists for. The three rows that were `partial` above are also `missing` rather than partial, but for the opposite reason: Stroke width, Stroke type and Opacity have no chip in this tool's list at all, and the real shape bar that carries them never renders here, because this tool is absent from the canvas dispatch that gives the other five figures their gesture surface. It is a `display: none` area, so the three modifiers named above — Shift, Alt and Space — are bound to nothing either, and the app’s Shift constraint, which squares the drag box for every figure except the line, has no drag to apply to. That is also the whole of the app side of the Shape W&H row: a bare click opens a Create <Figure> dialog on the five figures that mount `ShapeToolArea`, and this tool mounts `DummyToolArea` instead, so none of that runs here and a click with no drag does nothing rather than opening a sized dialog. Subtract needs a multi-subpath model with a fill rule, which a single convex outline cannot express, so the boolean operations are not a bar toggle away; they are a data-model decision first.

Implementation:

- `src/tools/toolProcessors.ts:374`
- `src/tools/toolProcessors.ts:170`
- `src/tools/toolsMap.ts:180`
- `src/components/Main/Main.tsx:82`
- `src/tools/settings.ts:48`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:37`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/draw-custom-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>
- <https://www.photoshopessentials.com/basics/how-to-draw-custom-shapes-in-photoshop/>
- <https://www.adobe.com/products/photoshop/shapes.html>
- <https://tonton-pixel.codeberg.page/photoshop-file-formats/custom-shapes-file-format.html>
- <https://www.makeuseof.com/photoshop-path-operations-add-subtract-intersect-exclude/>
- <https://www.pcworld.com/article/399355/photoshop-shapes-what-they-are-and-how-to-use-them.html>
- <https://community.adobe.com/questions-712/where-do-i-get-photoshop-custom-shapes-it-needs-csh-files-1137992>
- <https://glensmith.co.uk/photoshop/custom-shape-tool>

---

### Shape Tool (the Tools panel group; no entry by that name)

`shape`

Draws a vector shape, a path, or a filled pixel region, and stamps it onto its own shape layer.

Adobe’s Tools panel has no entry named “Shape Tool”, so there is no Photoshop tool behind this one: the panel groups seven separate tools — Rectangle, Ellipse, Triangle, Polygon, Star, Line and Custom Shape — behind a single group icon, and the Star arrived as a tool of its own in 26.10. Whichever of the seven is active, the three-button Mode group at the left of the options bar decides what a drag commits — a filled shape layer with a vector mask, a work path with no pixels at all, or a rasterized region painted straight into the active layer. Fill and Stroke are set independently of each other and of the drawing mode, so the same rectangle can be a solid block, a hairline outline, or an outline over a gradient. The drawn shape stays a Live Shape, so its fill, stroke, corner radius and dimensions remain editable from the Properties panel long after the drag.

**Options bar**

| Control                               | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Mode                                  | The first of the two controls Adobe names Mode, and the one at the left of the bar: the three-button drawing-mode group, where Shape creates a filled shape layer, Path creates a vector path with no pixels, and Pixels rasterizes the shape straight into the current layer. Shape is the default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:272` |
| Fill                                  | The interior colour of the shape, as a swatch offering None, Solid Color, Gradient or Pattern. Fill and Stroke are independent: a shape can have a fill and no stroke, or the reverse. THIS APP DIVERGES: No separate Fill swatch with None/Solid/Gradient/Pattern menu. Only a single wired "Filled" checkbox over one shared app colour — the fill is whatever the global background colour currently is, and there is no way to choose None, Gradient, or Pattern fill independently.                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:409` |
| Stroke                                | The colour of the outline, as a second swatch with the same None / Solid Color / Gradient / Pattern choices. Set it to None to draw a fill with no outline. THIS APP DIVERGES: no separate Stroke swatch or stroke-off control. Its single "Filled" checkbox controls fill only; stroke is always drawn using the app stroke color and width. The app seeds a 5 px stroke where Photoshop seeds 1 px, so an untouched shape is drawn five times as heavy as Photoshop would draw it.                                                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke width                          | Thickness of the stroke in pixels. Photoshop adds a 1 px black stroke by default. THIS APP DIVERGES: the app exposes a 0.5–500 px Thickness slider and seeds it at 5 px, so a new shape starts with a stroke five times as heavy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:290` |
| Stroke type                           | Opens Photoshop’s Stroke Options panel, which sets line style (Solid, Dashed or Dotted, with a custom dash array under More Options), stroke alignment (Inside, Center or Outside), end Caps (Butt, Round, Square) and corner joins (Miter, Round, Bevel; not applicable to the Line tool). Centered alignment, solid style and Butt cap are defaults. THIS APP DIVERGES: no Stroke Options panel, alignment selector or corner-join selector. The app has its own Dashed checkbox and Dash/Gap sliders; a Cap dropdown is available for the Line figure only, rather than for any stroked path.                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:424` |
| Shape W&H                             | Exact width and height for the next shape, set on the bar before the draw. A click with no drag opens a Create <Shape> dialog, which Adobe documents for two of the figures: the rectangle, where you manually set "the dimensions, corner radii of your rectangle, and choose to align from centre", and the triangle, which adds Corner Radius, Equilateral and From Center — so exact geometry can be typed instead of dragged. The Line tool has no click dialog; Adobe documents the drag and the release only.                                                                                                                                                                                                                                                                                                                                                     | `partial` — `src/components/Main/ShapeToolArea.tsx:205`          |
| Path Operations                       | How a new shape combines with the shapes already on the selected vector mask: New Shape Layer, Combine Shapes, Subtract Front Shape, Intersect Shape Areas, or Exclude Overlapping Shapes, with Merge Shape Components available afterwards. The subtract entry is labelled Subtract Front Shape in Adobe Community and Subtract From Shape Area in Adobe’s 2022 wording; no single Adobe page opened here enumerates the whole set.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Path Alignment                        | Align and distribute the path components of the selected vector mask against one another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                        |
| Path Arrangement                      | Stacking order of the shapes on a vector mask: bring to front, bring forward, send backward, send to back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                        |
| Operation                             | Path mode only: how a new path interacts with the paths already there — Add, Subtract, Intersect or Exclude. This is the Path-mode setting, not the Path Operations control, which is the separate show/hide for the Shape-mode operation buttons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `missing`                                                        |
| Weight                                | Thickness of the path, and it means two different things by mode. In Path mode — and in Shape mode for every figure except the Line tool — Adobe documents it as "Set the width of the path in pixels (visual reference only)": a display aid for the on-screen outline, which never prints and never appears in a saved image. In Pixel mode it is the width that actually paints, "Set the width of the line or shape edge in pixels". The Line tool is the exception in Shape mode, where Adobe's own instruction is to "choose Shape mode in the Options bar and then set the Stroke and Weight": a line has no filled area, so there the weight is the stroke itself. THIS APP DIVERGES: No Weight control at all. The app has a single stroke width slider shared across all modes, but no distinction between Path-mode visual weight and Pixel-mode paint width. | `missing`                                                        |
| Set additional shape and path options | The gear at the right of the bar, which Adobe describes as setting "additional Path options, Live Shapes Controls, Arrowheads, and more". Holds the on-screen Path Options (path colour and width), the Live Shapes controls, the Arrowheads, the Import Shapes command and the per-tool geometry options such as Unconstrained, Square, Circle, Fixed Size, Proportional, From Center and Equilateral.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Mode                                  | The second of the two controls Adobe names Mode, and a different control from the three-button drawing-mode group at the left of the bar: the blend mode the rasterized shape composites with, chosen from the full layer blend-mode list. Clear is available when a fill region is selected and Lock Transparency is deselected. Pixel mode only, and it sits at the right-hand end of the bar in the group with Opacity and Anti-alias, which Shape and Path modes do not have either.                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                        |
| Opacity                               | Pixel mode only in Photoshop: opacity of the rasterized shape, 1–100%. Shape and Path modes expose no Opacity slider. THIS APP DIVERGES: Opacity is present in all three app modes; it affects fill and stroke in Shape/Pixels modes and stroke only in Path mode, where fill is suppressed. The app rasterizes this Path-mode stroke rather than producing a true vector path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Figures/Shape.tsx:489` |
| Anti-alias                            | Pixel mode only: smooths the shape edges when rasterizing. Photoshop applies it automatically, so it has no meaningful unchecked state in practice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `missing`                                                        |

**Shortcuts**

- `U` — Selects the shapes tool group. The six geometric figures share one app tool name and differ only by their figure, so U keeps whichever of them is active rather than forcing the rectangle; the Custom Shape tool carries its own tool name, and U from there lands on the rectangle. Nothing happens until an image is open.
- `Shift+U` — Cycles to the next tool in the shapes tool group. The rail flyout and keyboard cycle hold seven entries — rectangle, ellipse, line, triangle, polygon, star and Custom Shape. The group closes, so the press after Custom Shape returns to the Rectangle.

**In this app:** `partial` — The Star entry is now present in the app’s seven-entry shapes fly-out (`toolbar-mapping.ts`), and the `shape` registry entry this description hangs off remains the group container rather than a tool the rail displays by itself. The processor is live and every drag commits a layer, so nothing here is a placeholder, but the group diverges from Photoshop in three further ways worth naming. Path mode does not create a path: the mode only suppresses the fill inside the rasterizer, so a Path-mode shape still rasterizes to a layer with a stroke. Pixels mode is not a mode of its own: the figure is rasterized and put on a new layer exactly as in Shape mode, where Photoshop paints straight into the active layer and leaves nothing new in the Layers panel. And the options bar shares one colour with the rest of the app rather than carrying its own Fill and Stroke swatches, so the fill is whatever the global background colour currently is and there is no way to turn the stroke off at all. A click with no drag is the group’s one place where the app meets Adobe head-on: Adobe documents the click dialog in a single sentence, for the rectangle — "Click on the canvas to bring up the Create Rectangle dialog" — and the app opens a `CreateShapeDialog` modal for every figure except the Line, titled per figure, offering Width, Height and From Center, plus a Corner Radius field on the rectangle that is seeded from that figure’s live Radius slider and applied to the layer being created rather than to the bar. The click itself commits nothing: OK is the only commit, Cancel, the backdrop, the header × and Escape all close without one, and OK is disabled outright while a dimension is under 1 px. The Line is the exception and is excluded by contract rather than by taste — Adobe documents the drag and the release for it and never names a Create Line dialog, so a click there refuses on the console instead of inventing a dialog Adobe has not got. What the dialog still leaves out is per-figure rather than shared, and the triangle and polygon entries below each name their own figure’s gaps against what this renderer can honour.

Implementation:

- `src/tools/toolProcessors.ts:170`
- `src/tools/shape.ts:251`
- `src/tools/shape.ts:107`
- `src/components/ToolbarsRight/Figures/Shape.tsx:225`
- `src/tools/toolsMap.ts:65`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/adjust-light-tone/blending-mode-descriptions.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://community.adobe.com/questions-712/how-to-change-shape-tool-options-1181207>
- <https://helpx.adobe.com/photoshop/using/modify-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/create-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/draw-star-shapes.html>
- <https://community.adobe.com/questions-712/photoshop-v26-10-create-the-perfect-star-shape-for-your-designs-and-multiple-enhancements-1181840>
- <https://www.cgchannel.com/2025/08/adobe-releases-photoshop-26-10/>
- <https://www.photoshopessentials.com/basics/how-to-draw-shapes-with-the-shape-tools/>
- <https://www.photoshopessentials.com/basics/how-to-draw-custom-shapes-in-photoshop/>

---

## Pen and path

Long-form research, provenance and unverified claims: [`src/tools/descriptions/pen.notes.md`](../src/tools/descriptions/pen.notes.md).

### Pen Tool

`pen` · **P**

Draws precise vector paths from click-placed anchor points, with draggable direction handles for the curves between them.

The Pen tool builds a path of straight and curved segments by clicking to place anchor points and dragging to pull out the direction handles that shape each curve. It draws no pixels: Path mode creates a work path in the Paths panel, which draws nothing on the canvas and can be stroked, filled or loaded as a selection later. The drawing mode group decides which of those you get — Shape makes a filled, stroked shape layer, Path makes the work path, Pixels rasterizes straight onto the current layer. Every path-construction decision the tool makes is a decision about vector geometry, which is why it stays sharp at any zoom and survives scaling that would blur a painted line.

**Options bar**

| Control                   | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | In this app                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Mode                      | The three-button drawing-mode group at the left of the bar, and the control that decides what the rest of the bar shows. The current Pen settings page tabulates the values as Shape, Path and Pixels, and Adobe’s older drawing page names the same three buttons Shape Layers, Paths and Fill Pixels. Shape creates a shape layer with a vector mask; Path creates a work path that can be stroked or filled later; Pixels creates a rasterized shape directly on the current layer. The Fill, Stroke and Stroke width controls exist in Shape mode; the Operation, Path arrangement and Path alignment controls exist in Path mode. The app names this chip "Tool Mode". | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Fill                      | Fill color: a swatch that sets the color, pattern or gradient used to fill the shape, and can be set to None. Shape mode only. Double-clicking the swatch opens the color menu.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Stroke                    | Stroke color: a swatch setting the color of the shape outline, with a width and a stroke type (solid, dashed or dotted, with Inside/Center/Outside alignment, Butt/Round/Square caps and a corner treatment). Shape mode only.                                                                                                                                                                                                                                                                                                                                                                                                                                              | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Operation                 | Path mode only. The path area option that decides how the component you are about to draw combines with the components already in the path: Add To Path Area, Subtract From Path Area, Intersect Path Areas, or Exclude Overlapping Path Areas. A shape tool may hold Shift to temporarily pick Add and Alt (Windows) or Option (macOS) to temporarily pick Subtract. The app labels this "Path Operations", and that is the single chip of that name in the list it renders — so this row, and not the Path Selection tool’s control below, is what the chip stands for.                                                                                                   | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Path Operations           | The Path Selection tool’s drop-down of the same four overlap modes, named Combine Shapes, Subtract From Shape Area, Intersect Shape Areas and Exclude Overlapping Shape Areas, plus Merge Shape Components, which fuses every overlapping component into one. It acts on an existing path component rather than on the one being drawn, so the Pen family shares the vocabulary without owning the control. The app’s bar does not carry it: the one "Path Operations" chip on it stands for the Pen’s own Operation control above, and nothing on the bar names this one — which is a divergence from Photoshop, not a rendering fact.                                     | `missing`                                                               |
| Path alignment            | Align and distribute path components, the same way the alignment controls work for layers: align selected components, or distribute at least three. The app labels this "Alignment".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Path arrangement          | The stacking order used when several paths are present, so that a later path draws over an earlier one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                               |
| Path thickness (Weight)   | Sets the width in pixels of the on-canvas line that represents the path. A display aid only: it has no effect on a stroke applied later, and on the pen family it lives in the Set additional pen and path options flyout, where newer releases label it Weight.                                                                                                                                                                                                                                                                                                                                                                                                            | `missing`                                                               |
| Path color                | The other half of the same Path Options panel, and Adobe states the pair as one control: "Path options: Thickness and Color". The color of the on-canvas line that represents the path, set in the same Set additional pen and path options flyout as the thickness. A display aid only, for the same reason — it changes nothing about the path and has no effect on a stroke applied later.                                                                                                                                                                                                                                                                               | `missing`                                                               |
| Selection… / Mask / Shape | The group at the right end of the bar that converts the path you have already drawn: Selection… loads it as a selection through the Make Selection dialog (which is where feathering and anti-aliasing are set), Mask turns it into a vector mask, and Shape fills it into a new shape layer. These act on the current path, not on the next one you draw. The app names this chip "Make Selection".                                                                                                                                                                                                                                                                        | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Auto Add/Delete           | A checkbox, on by default, that makes the Pen tool morph as you move over an existing path: over a segment it becomes the Add Anchor Point tool, over an anchor point it becomes the Delete Anchor Point tool. It also stops selecting an anchor point from changing the shape of the path. Deselect it to start a new path on top of an existing one.                                                                                                                                                                                                                                                                                                                      | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Rubber Band               | Live preview of the segment you are about to commit, drawn between the pointer and the pending anchor point as you move, so you can see the path before you click. Lives in the Set additional pen and path options flyout at the right of the bar.                                                                                                                                                                                                                                                                                                                                                                                                                         | `missing`                                                               |

**Modifiers**

- **Shift** — Constrains the segment being placed to 45-degree angles.
- **Alt** — Converts a smooth point to a corner point when you click it, and unhinges a direction handle from its opposite so you can set the two independently while dragging a curve.
- **Ctrl/Command** — Temporarily activates the Direct Selection tool while you draw, so that you can adjust segments you have already drawn.

**Shortcuts**

- `P` — Selects the Pen tool, or keeps whichever Pen-family tool is already active — with the Freeform Pen or the Curvature Pen selected, P selects that one rather than jumping back to the Pen. Nothing happens until an image is open.
- `Shift+P` — Cycles through the tools nested in the Pen group.
- `Ctrl+Enter` — Loads the current path as a selection, the same as the Load path as a selection button at the bottom of the Paths panel.
- `Ctrl+Alt` — Activates the Convert Point tool temporarily while the Direct Selection tool is selected, when the pointer is over an anchor point.

**In this app:** `placeholder` — Not implemented. The processor exists but is the shared stub that returns a null bitmap, and its commit kind is unimplemented, so a drag over the canvas produces no layer, no history state and no durable operation. The app registers this tool, but it has no options bar of its own: the panel it renders is the shared amber placeholder with a TODO badge, and no control below is a working control — the ones that panel names are its chips, and the rest are absent from it entirely. The tool carries a single state key, its own name, so there is no setting behind any chip to be out of range. Selecting the tool changes nothing on the canvas — there is no path layer, no anchor point and no stroke to place. It has no gesture surface either. The canvas dispatch turns a tool name into an interaction mode and names none of the six Pen tools in any of its branches, so all six mount the dummy tool area — a `display: none` div — instead of a canvas handler. There is no drag for a modifier to change and no path for a key to act on, which is why none of the modifiers or shortcuts above is bound: the app registers no `Escape` for this family, and the only five `Escape` handlers bound to a tool anywhere in it belong to the lasso (twice), the crop tool, the font picker and the transform box. The app does bind the letter P and Shift+P cycling for the Pen group — and those two keys are the whole of the Pen's Photoshop chrome here, along with a tool-preset entry for the tool. Neither of the two shortcuts the bar above names that act on a path, `Ctrl+Enter` and `Ctrl+Alt`, is bound anywhere in the app. The options table above is the Shape and Path mode bar; Adobe's own enumeration of the Pixels-mode controls — `Mode`, `Opacity` and `Anti-alias` — carries the scope line "When using the Line tool or other shape tools", and the Pen settings page confirms that the Pen has a Pixels mode without ever listing what that mode's bar contains, so no row above describes Pixels mode and none is invented for it.

Implementation:

- `src/tools/toolProcessors.ts:333`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:149`
- `src/components/ToolbarsRight/ToolbarPlaceholder.tsx:8`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23`
- `src/tools/settings.ts:295`
- `src/contexts/tool-types.ts:68`
- `src/util/settings.ts:111`
- `src/components/Main/Main.tsx:360`
- `src/components/Common/AppKeyboardShortcuts.tsx:513`
- `src/components/ToolbarsRight/__tests__/ToolbarPlaceholder.test.tsx:45`
- `src/tools/__tests__/tool-processors.test.ts:344`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/overview-of-pen-tool-settings.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/draw-paths-with-the-pen-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://helpx.adobe.com/photoshop/using/editing-paths.html>
- <https://helpx.adobe.com/photoshop/using/paths.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/pen-tool.html>
- <https://helpx.adobe.com/photoshop/using/drawing.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://www.adobe.com/products/photoshop/pen-tool.html>

---

### Freeform Pen Tool

`freeform-pen`

Draws a path freehand, placing anchor points and fitting bezier handles to the stroke as you drag instead of clicking them one at a time.

The Freeform Pen takes a single drag and turns it into a path, so it is the tool for tracing something by hand rather than plotting it. The raw trail is simplified on release into as few anchor points as fit it, mixing straight corner points with curved ones. Turn on Magnetic and the trail stops following your hand and starts following the image: the live segment snaps to the strongest edge within Width, and fastening points are dropped along the border to anchor what you have already traced. It is the one Pen-family tool you can pick up in a photograph and use immediately, and the one to reach for when the precision of the standard Pen is more than the job needs.

**Options bar**

| Control                   | Photoshop                                                                                                                                                                                                                                                                                                                                                  | In this app                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Mode                      | The same three-button drawing-mode group as the standard Pen — Shape, Path, Pixels — and the control that decides what the rest of the bar shows. The app names this chip "Tool Mode".                                                                                                                                                                     | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Fill                      | Fill color for the shape. Shape mode only.                                                                                                                                                                                                                                                                                                                 | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Stroke                    | Stroke color, width and type for the shape outline. Shape mode only.                                                                                                                                                                                                                                                                                       | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Curve Fit                 | A single numeric field, 0.5 to 10 pixels, that sets the tolerance the fitted path is simplified to: a low value follows your hand closely and yields a dense, spiky path with many anchor points, a high value yields a coarse one with few. It is one number, not a menu of fit styles. Enter it from the inverted-arrow flyout beside the shape buttons. | `missing`                                                               |
| Magnetic                  | The checkbox that turns edge snapping on. With it off the tool is a plain freehand pen; with it on, the last active segment snaps to the strongest edge in the image, using the same Width / Contrast / Frequency / Stylus Pressure controls the Magnetic Lasso documents. The cursor carries a magnet while it is active.                                 | `missing`                                                               |
| Align Edges               | The neighboring control in the same flyout, which straightens a traced segment against the edge it snapped to. It is unavailable while the Freeform Pen is the active tool.                                                                                                                                                                                | `missing`                                                               |
| Selection… / Mask / Shape | The group at the right end of the bar that converts the path you have already drawn into a selection, a vector mask or a shape layer. The app names this chip "Make Selection".                                                                                                                                                                            | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Path color                | The color half of the Path Options panel — Adobe states the pair as one control, "Path options: Thickness and Color" — which sets the color of the on-canvas line that represents the path. A display aid only, in the same Set additional pen and path options flyout as the thickness, and it has no effect on a stroke applied later.                   | `missing`                                                               |
| Rubber Band               | Live preview of the pending path segment. Lives in the Set additional pen and path options flyout.                                                                                                                                                                                                                                                         | `missing`                                                               |

**Shortcuts**

- `P` — Selects the Pen tool, or keeps the Freeform Pen if it is the Pen-family tool already active. P never selects the Freeform Pen from another tool — from anywhere outside the three pens it is the Pen tool that comes up.
- `Shift+P` — Cycles through the tools nested in the Pen group.

**In this app:** `placeholder` — Not implemented, and the placeholder config is itself wrong for this tool in a way a test pins. The chip list the Freeform Pen actually renders is the standard Pen's — the config entry written for the Freeform Pen, with its Magnetic and Curve Fit chips, is dead configuration that no tool reaches, and a test asserts that it stays dead. So the two controls that are this tool's entire reason for existing are the two it does not even name in its bar. The app registers this tool, but it has no options bar of its own: the panel it renders is the shared amber placeholder with a TODO badge, and no control below is a working control — the ones that panel names are its chips, and the rest are absent from it entirely. The tool carries a single state key, its own name, so there is no setting behind any chip to be out of range. Selecting the tool changes nothing on the canvas — there is no path layer, no anchor point and no stroke to place. It has no gesture surface either. The canvas dispatch turns a tool name into an interaction mode and names none of the six Pen tools in any of its branches, so all six mount the dummy tool area — a `display: none` div — instead of a canvas handler. There is no drag for a modifier to change and no path for a key to act on, which is why none of the modifiers or shortcuts above is bound: the app registers no `Escape` for this family, and the only five `Escape` handlers bound to a tool anywhere in it belong to the lasso (twice), the crop tool, the font picker and the transform box.

Implementation:

- `src/tools/toolProcessors.ts:335`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:153`
- `src/components/ToolbarsRight/ToolbarPlaceholder.tsx:8`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:24`
- `src/tools/settings.ts:296`
- `src/contexts/tool-types.ts:69`
- `src/util/settings.ts:112`
- `src/components/Main/Main.tsx:360`
- `src/components/ToolbarsRight/__tests__/ToolbarPlaceholder.test.tsx:172`
- `src/components/Common/AppKeyboardShortcuts.tsx:53`

Sources:

- <https://www.adobe.com/products/photoshop/pen-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/overview-of-pen-tool-settings.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/using/paths.html>
- <https://helpx.adobe.com/photoshop/using/editing-paths.html>
- <https://helpx.adobe.com/photoshop/desktop/make-selections/freehand-selections/snap-to-image-edges-using-magnetic-lasso-tool.html>

---

### Curvature Pen Tool

`curvature-pen`

Draws smooth curved paths from plain clicks, computing the curve for you so there are no direction handles to manage at all.

The Curvature Pen is Illustrator’s Curvature tool ported into Photoshop, and it exists to remove the part of the standard Pen people find hardest. You click to place points; Photoshop fits the curve through them and keeps fitting as you add more, so a path is a sequence of smooth points and you never see, drag or think about a bezier handle. You shape it by pushing and pulling whole segments, and you switch one point between straight and curved with a double-click. Because the fit is continuous it will not give you the deliberately angular corner the standard Pen can, nor the deliberately flat run of a long handle; it is for the organic outline, and the standard Pen for everything else. It arrived in Photoshop CC 2018 (19.0) and is the newest tool in this family.

**Options bar**

| Control                   | Photoshop                                                                                                                                                                                                                                                                   | In this app                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Mode                      | The same three-button drawing-mode group as the standard Pen — Shape, Path, Pixels — and the control that decides what the rest of the bar shows. The app names this chip "Tool Mode".                                                                                      | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Fill                      | Fill color for the shape, and it is set to None for the tracing workflow the tool is usually used in. Shape mode only.                                                                                                                                                      | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Stroke                    | Stroke color, width and type for the shape outline, also set to None for pure path tracing. Shape mode only.                                                                                                                                                                | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Path thickness (Weight)   | The gear icon in the options bar opens the Path Options flyout, where the width and color of the on-canvas line representing the path are set. A display aid only: it changes nothing about the path and has no effect on a stroke applied later.                           | `missing`                                                               |
| Path color                | The other half of the Path Options panel Adobe states as one control — "Path options: Thickness and Color" — the color of the on-canvas line representing the path, set in that same flyout beside the thickness. A display aid only, for the same reason the thickness is. | `missing`                                                               |
| Align Edges               | The neighboring control in that flyout, which straightens a segment against the edge it snapped to. It is reported as unavailable while the Curvature Pen is the active tool.                                                                                               | `missing`                                                               |
| Selection… / Mask / Shape | The group at the right end of the bar that converts the path you have already drawn into a selection, a vector mask or a shape layer. The app names this chip "Make Selection".                                                                                             | `inert` — `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23` |
| Rubber Band               | Live preview of the pending path, so the curve Photoshop is about to fit is visible before you click.                                                                                                                                                                       | `missing`                                                               |

**Modifiers**

- **Shift** — Constrains the path you are placing to 90° and 45° angles.
- **Alt/Option** — Creates a corner point where you click — the same result as double-clicking a point, which switches it between straight and curved.

**Shortcuts**

- `P` — Selects the Pen tool, or keeps the Curvature Pen if it is the Pen-family tool already active. P never selects the Curvature Pen from another tool — from anywhere outside the three pens it is the Pen tool that comes up.
- `Shift+P` — Cycles through the tools nested in the Pen group.
- `Esc` — Stops drawing the current path.

**In this app:** `placeholder` — Not implemented, and the placeholder config is wrong for this tool the same way it is wrong for the Freeform Pen: the chip list this tool renders is the standard Pen's, and the config entry written for the Curvature Pen is dead configuration that no tool reaches. That entry also lists Magnetic and Curve Fit, which are the Freeform Pen's controls and not this tool's. The app registers this tool, but it has no options bar of its own: the panel it renders is the shared amber placeholder with a TODO badge, and no control below is a working control — the ones that panel names are its chips, and the rest are absent from it entirely. The tool carries a single state key, its own name, so there is no setting behind any chip to be out of range. Selecting the tool changes nothing on the canvas — there is no path layer, no anchor point and no stroke to place. It has no gesture surface either. The canvas dispatch turns a tool name into an interaction mode and names none of the six Pen tools in any of its branches, so all six mount the dummy tool area — a `display: none` div — instead of a canvas handler. There is no drag for a modifier to change and no path for a key to act on, which is why none of the modifiers or shortcuts above is bound: the app registers no `Escape` for this family, and the only five `Escape` handlers bound to a tool anywhere in it belong to the lasso (twice), the crop tool, the font picker and the transform box. `Esc` is named above as Photoshop’s way of stopping a path, and the app binds no `Escape` for this tool or any other in the family: its five `Escape` handlers belong to the lasso (twice), the crop tool, the font picker and the transform box.

Implementation:

- `src/tools/toolProcessors.ts:340`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:158`
- `src/components/ToolbarsRight/ToolbarPlaceholder.tsx:8`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:25`
- `src/tools/settings.ts:297`
- `src/contexts/tool-types.ts:70`
- `src/util/settings.ts:113`
- `src/components/Main/Main.tsx:360`
- `src/components/ToolbarsRight/__tests__/ToolbarPlaceholder.test.tsx:172`
- `src/components/Common/AppKeyboardShortcuts.tsx:53`

Sources:

- <https://helpx.adobe.com/ph_fil/photoshop/how-to/draw-edit-curves-curvature-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/draw-lines-curves/shape-path-and-pixel-mode-options.html>
- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/using/editing-paths.html>
- <https://www.photoshopessentials.com/basics/use-curvature-pen-tool-photoshop-cc-2018>
- <https://photoshoptrainingchannel.com/photoshop-cc-2018-tutorials>
- <https://www.creativebloq.com/news/photoshop-to-launch-new-curvature-pen-tool>
- <https://www.adobe.com/products/photoshop/pen-tool.html>

---

### Add Anchor Point Tool

`add-anchor-point`

Inserts an anchor point into an existing path exactly where you click on a segment.

The Add Anchor Point tool subdivides a path. It only means anything against a path that already exists and is selected in the Paths panel, which is why it is a Tools-panel entry rather than a mode of the Pen: the standard Pen reaches the same result on its own when Auto Add/Delete is on, and this tool is the explicit version for when you want to add a point without switching tools mid-drag. Clicking a segment inserts a point there; dragging while you click reshapes the path as you add, so you can bend the line and place the new point in one gesture. The point it adds is a smooth point with direction handles, which is why the segments either side of it can change shape rather than merely being cut in two.

_Photoshop gives this tool no options bar of its own._

**In this app:** `placeholder` — Not implemented. Photoshop documents no options-bar control specific to this tool — selecting it shows the Pen group's bar, so every control on it belongs to the Pen and none is the Add Anchor Point tool's own — which is why its options table is empty. What the app does render is the standard Pen's chip list, on a panel with a TODO badge, over a tool whose registered processor is the same shared stub that returns a null bitmap the whole Pen family uses, over state that is nothing but its own name, and over no Paths panel to select a path in. The app's SidebarLeft gives this tool the same pen-nib icon as the Pen itself, so the three anchor-point tools are visually indistinguishable from it. It has no gesture surface either. The canvas dispatch turns a tool name into an interaction mode and names none of the six Pen tools in any of its branches, so all six mount the dummy tool area — a `display: none` div — instead of a canvas handler. There is no drag for a modifier to change and no path for a key to act on, which is why none of the modifiers or shortcuts above is bound: the app registers no `Escape` for this family, and the only five `Escape` handlers bound to a tool anywhere in it belong to the lasso (twice), the crop tool, the font picker and the transform box. The keyboard is the other half of the gap. The app binds exactly two keys for this family: `P`, which selects the Pen tool or keeps whichever of the three pens is already active, and `Shift+P`, which cycles that same three. The rail’s Pen flyout lists six tools, so the cycle covers three of the six and the three path-modification tools — Add Anchor Point, Delete Anchor Point and Convert Point — are unreachable from any key in the app.

Implementation:

- `src/tools/toolProcessors.ts:345`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:163`
- `src/components/ToolbarsRight/ToolbarPlaceholder.tsx:8`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23`
- `src/tools/settings.ts:298`
- `src/contexts/tool-types.ts:71`
- `src/util/settings.ts:114`
- `src/components/Main/Main.tsx:360`
- `src/components/SidebarLeft/toolIcons.tsx:58`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/using/editing-paths.html>

---

### Delete Anchor Point Tool

`delete-anchor-point`

Removes the anchor point you click from an existing path, and the two segments around it re-solve.

The Delete Anchor Point tool takes a point out of a path that already exists and is selected in the Paths panel. The consequence is the interesting part: the two segments that met at the removed point do not simply join end to end, they are re-fitted across the new span, so deleting a point from a curve usually changes the curve and can smooth out the kink that point was holding. It is the counterpart to the Add Anchor Point tool and, like it, mostly exists so the Pen family is not a three-tool round trip for every edit; the standard Pen reaches it on its own when Auto Add/Delete is on. Note the trap Adobe calls out: the keyboard Delete key is not this tool. It removes the point and the segments joined to it, splitting the path in two.

_Photoshop gives this tool no options bar of its own._

**In this app:** `placeholder` — Not implemented. Photoshop documents no options-bar control specific to this tool — selecting it shows the Pen group's bar, so every control on it belongs to the Pen and none is the Delete Anchor Point tool's own — which is why its options table is empty. What the app does render is the standard Pen's chip list, on a panel with a TODO badge, over a tool whose registered processor is the same shared stub that returns a null bitmap the whole Pen family uses, over state that is nothing but its own name, and over no Paths panel to select a path in. The app's SidebarLeft gives this tool the same pen-nib icon as the Pen itself. It has no gesture surface either. The canvas dispatch turns a tool name into an interaction mode and names none of the six Pen tools in any of its branches, so all six mount the dummy tool area — a `display: none` div — instead of a canvas handler. There is no drag for a modifier to change and no path for a key to act on, which is why none of the modifiers or shortcuts above is bound: the app registers no `Escape` for this family, and the only five `Escape` handlers bound to a tool anywhere in it belong to the lasso (twice), the crop tool, the font picker and the transform box. The keyboard is the other half of the gap. The app binds exactly two keys for this family: `P`, which selects the Pen tool or keeps whichever of the three pens is already active, and `Shift+P`, which cycles that same three. The rail’s Pen flyout lists six tools, so the cycle covers three of the six and the three path-modification tools — Add Anchor Point, Delete Anchor Point and Convert Point — are unreachable from any key in the app.

Implementation:

- `src/tools/toolProcessors.ts:350`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:168`
- `src/components/ToolbarsRight/ToolbarPlaceholder.tsx:8`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23`
- `src/tools/settings.ts:299`
- `src/contexts/tool-types.ts:72`
- `src/util/settings.ts:115`
- `src/components/Main/Main.tsx:360`
- `src/components/SidebarLeft/toolIcons.tsx:59`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/using/editing-paths.html>

---

### Convert Point Tool

`convert-point`

Converts an anchor point between corner and smooth, with or without independent direction lines.

The Convert Point tool changes the type of a point on a path that already exists and is selected in the Paths panel, and a single drag does three different things depending on what you grabbed. Drag away from a corner point and direction lines appear, making it a smooth point whose handles you then shape. Click a smooth point and it becomes a corner point with no direction lines, so the segments either side leave it independently. Drag one of a smooth point’s direction points and the point stays smooth but the two handles are unhinged, so they can point in different directions — which is what produces an S-curve. The Pen reaches all three with Alt held, and with the Direct Selection tool selected, Ctrl+Alt (Windows) or Command+Option (macOS) over an anchor point reaches this tool without leaving that tool.

_Photoshop gives this tool no options bar of its own._

**Shortcuts**

- `Ctrl+Alt` — Activates the Convert Point tool temporarily while the Direct Selection tool is selected and the pointer is over an anchor point.

**In this app:** `placeholder` — Not implemented. Photoshop documents no options-bar control specific to this tool — selecting it shows the Pen group's bar, so every control on it belongs to the Pen and none is the Convert Point tool's own — which is why its options table is empty. What the app does render is the standard Pen's chip list, on a panel with a TODO badge, over a tool whose registered processor is that same shared null-bitmap stub and over state that is nothing but its own name. This is also one of the tools the durable document refuses: converting a history item that names it is rejected as an unsupported feature rather than silently replayed. It has no gesture surface either. The canvas dispatch turns a tool name into an interaction mode and names none of the six Pen tools in any of its branches, so all six mount the dummy tool area — a `display: none` div — instead of a canvas handler. There is no drag for a modifier to change and no path for a key to act on, which is why none of the modifiers or shortcuts above is bound: the app registers no `Escape` for this family, and the only five `Escape` handlers bound to a tool anywhere in it belong to the lasso (twice), the crop tool, the font picker and the transform box. `Ctrl+Alt` is named above as the way to reach this tool from the Direct Selection tool, and the app registers no Alt-bearing keybinding at all: the five tools that read `altKey` are the shape tool, the elliptical marquee, the eyedropper, the clone stamp and the magnetic lasso, none of which is in this family. The keyboard is the other half of the gap. The app binds exactly two keys for this family: `P`, which selects the Pen tool or keeps whichever of the three pens is already active, and `Shift+P`, which cycles that same three. The rail’s Pen flyout lists six tools, so the cycle covers three of the six and the three path-modification tools — Add Anchor Point, Delete Anchor Point and Convert Point — are unreachable from any key in the app.

Implementation:

- `src/tools/toolProcessors.ts:355`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:173`
- `src/components/ToolbarsRight/ToolbarPlaceholder.tsx:8`
- `src/components/ToolbarsRight/toolbarPlaceholderConfig.ts:23`
- `src/tools/settings.ts:300`
- `src/contexts/tool-types.ts:73`
- `src/util/settings.ts:116`
- `src/components/Main/Main.tsx:360`
- `src/components/SidebarLeft/toolIcons.tsx:60`
- `src/contexts/__tests__/history-adapter.tool-conversion.test.ts:242`
- `src/contexts/history-adapter.ts:550`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/drawing-tools-overview.html>
- <https://helpx.adobe.com/photoshop/using/editing-paths.html>
- <https://helpx.adobe.com/illustrator/using/tool-techniques/pen-tool.html>

---

## Type and crop

Long-form research, provenance and unverified claims: [`src/tools/descriptions/type-crop.notes.md`](../src/tools/descriptions/type-crop.notes.md).

### Crop Tool

`crop` · **C**

Frames a document boundary; extending past the image reveals retained pixels. Enter applies; Esc cancels. No Fill, Straighten or Delete Cropped Pixels.

A crop sets a new boundary for the document. Selecting the Crop tool shows a crop box you can drag out and resize by its handles; dragging just outside a corner rotates the image inside the box (Adobe: "Place the pointer a little outside the corner handles and drag to rotate the image. A grid displays inside the crop box and the image rotates behind it"), while dragging inside the box moves the image and leaves the box where it is. Adobe's newer crop page says the opposite on both counts; the behavior asserted here follows the current desktop page and third-party literature. Nothing is committed until you confirm with Enter/Return, the Done button, or a double-click inside the box, and Esc cancels and restores the framing you had before. Photoshop treats the crop as non-destructive until that commit, and it is only irreversible once the commit happens with Delete Cropped Pixels on. This describes Photoshop 2024–2026, where Straight Crop is the tool's default mode and Perspective Crop is a separate tool in the same flyout.

**Options bar**

| Control                      | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | In this app                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Tool Preset picker           | The drop-down at the upper-left of the bar, beside the tool icon, that recalls a saved configuration of the whole bar. Adobe: "You can also select the Tool Presets dropdown menu next to the tool at the upper-left of the Options bar." A crop preset can carry a ratio, or a width, height and resolution.                                                                                                                                                                                                                                                                                                                                                                             | `missing`                                                    |
| Aspect ratio menu            | Holding Ratio, W x H x Resolution, Original Ratio, 1 : 1 (Square), 4 : 5 (8 : 10), 5 : 7, 2 : 3 (4 : 6), 16 : 9 and Front Image, plus New Crop Preset… to save the current values and Delete Crop Preset to remove a saved one. Adobe names the first entry Ratio (not "Free") and defines it as cropping freely without a fixed ratio; clicking the Clear button clears the Width, Height and Resolution fields. The app now offers Free, Original Ratio, Square, 3:4, 4:3, 16:9 and 9:16 with Apply/Clear buttons, but still has no W x H x Resolution fields, Front Image preset or custom preset management (`Crop.tsx`).                                                             | `partial` — `src/components/ToolbarsRight/Crop/Crop.tsx:109` |
| Swap Width and Height values | The double-arrow button beside the Width and Height fields, which swaps them and changes the crop orientation without changing its size. Adobe: "Clicking the double-arrow icon changes the crop orientation by swapping the Width and Height values. This replaces the Rotate Crop Box button." The older Rotate Crop Box button it replaced is gone, and the `X` key does the same swap. The app has no swap button and `X` is unbound.                                                                                                                                                                                                                                                 | `missing`                                                    |
| Clear                        | The button beside the Width and Height fields that removes the constraints applied to the current crop preset, returning the tool to unconstrained — Adobe: "press 'clear' to remove any constraints applied to your crop preset", and it clears the Width, Height and Resolution fields. The app has a button labelled Clear in the same panel, but it drops the draft crop rect rather than clearing a preset's constraints.                                                                                                                                                                                                                                                            | `partial` — `src/components/ToolbarsRight/Crop/Crop.tsx:223` |
| Overlay                      | Chooses the composition guide drawn inside the crop box. Rule of Thirds is the default; the full set is Rule of Thirds, Grid, Diagonal, Triangle, Golden Ratio and Golden Spiral. `O` cycles through them and `Shift+O` flips the orientation of the asymmetric ones. The app implements all six overlays plus a Grid divisions input (`Crop.tsx:94`).                                                                                                                                                                                                                                                                                                                                    | `present` — `src/components/ToolbarsRight/Crop/Crop.tsx:94`  |
| Straighten                   | A control-bar button that arms the Straighten tool, so that the reference line you drag across the photo rotates the image inside the box to match it. Adobe: "Click Straighten in the control bar and then using the Straighten tool, draw a reference line to straighten the photo." Straighten is the only crop-variant control on the current bar: no Adobe page and no third party gives the crop a Curve, a Default, or a Content-Aware control (Content-Aware is a value inside the Fill dropdown; the adjustable corner form is the separate Perspective Crop tool). The app has no Straighten.                                                                                   | `missing`                                                    |
| Grid                         | Photoshop’s Grid overlay helps align a subject to uniform divisions inside the crop box. THIS APP EXTENDS IT: the Settings menu has a configurable Grid divisions input (default 10, range 2–100), not a Photoshop options-bar control.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `partial` — `src/components/ToolbarsRight/Crop/Crop.tsx:185` |
| Settings (gear) menu         | Photoshop’s gear opens crop-specific settings. THIS APP DIVERGES: it renders a text-labeled Settings menu rather than the gear control, containing app-specific Overlay visibility, Orientation and Grid divisions controls; it does not expose Photoshop’s crop settings.                                                                                                                                                                                                                                                                                                                                                                                                                | `partial` — `src/components/ToolbarsRight/Crop/Crop.tsx:135` |
| Overlay orientation          | Photoshop can rotate asymmetric crop overlays with Shift+O. THIS APP DIVERGES: when Triangle or Golden Spiral is selected, it exposes a Settings-menu dropdown with four Triangle orientations or eight Golden Spiral orientations, and Shift+O remains available to cycle them.                                                                                                                                                                                                                                                                                                                                                                                                          | `partial` — `src/components/ToolbarsRight/Crop/Crop.tsx:167` |
| Delete Cropped Pixels        | Decides whether pixels outside the crop boundary are permanently removed or retained as hidden layer data. Adobe says the option permanently removes outside areas, but allows editing when turned off; its current non-destructive editing guidance documents recovery with Image > Reveal All or by dragging the Crop tool beyond the image edge. Adobe says the unchecked option is unavailable for documents containing only a Background layer. The on-by-default state, Background-layer demotion, and file growth remain third-party observations. The app has no toggle; it implements the Delete Cropped Pixels OFF case as its default (frame changes, layer sources retained). | `missing`                                                    |
| Use Classic Mode             | Adobe's whole sentence: "Enable this option if you want to use the Crop tool like it was in previous versions of Photoshop (CS5 and earlier)." The legacy behavior — the crop box moving while the image stays put, against the modern mode where the image moves behind a stationary box — is a third-party description, not Adobe text. The app has no Classic Mode toggle.                                                                                                                                                                                                                                                                                                             | `missing`                                                    |
| Auto Center Preview          | Keeps the crop box centered in the document while the crop area is being adjusted, which is what makes the image shift rather than the box. The app has no such control.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                    |
| Show Cropped Area            | Displays the area outside the pending crop boundary as a shaded preview (Adobe’s wording); it does not mean pixels are deleted. Retention depends on Delete Cropped Pixels. THIS APP HAS NO TOGGLE: it draws a fixed dim preview at 0.7 alpha for the relevant crop area, which cannot be switched off from a Photoshop-style Show Cropped Area control.                                                                                                                                                                                                                                                                                                                                  | `missing`                                                    |
| Enable Crop Shield           | Applies a customizable color and opacity overlay outside the pending crop boundary. It is a visual shield, not pixel deletion. THIS APP HAS NO CROP SHIELD CONTROL: its fixed dim preview is not user-configurable by color or opacity.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `missing`                                                    |
| Fill                         | Chooses how Photoshop fills newly exposed pixels when a crop extends beyond the image. Adobe names Content-Aware Fill and says it can expand the canvas beyond the original image size; its full dropdown value list is not published. Content-Aware Fill and Generative Expand synthesize new pixels rather than reveal retained layer data. This app has no Fill control: applying a frame-only crop reveals existing off-frame layer pixels and leaves only areas with no source pixels transparent (OVR-1).                                                                                                                                                                           | `missing`                                                    |
| Done / Cancel                | The pair on the options bar, above the canvas rather than below the crop box. Done commits the crop (also Enter/Return and double-click inside the box); Cancel discards it (also Esc). The app renders Apply and Clear buttons; Apply or Enter/Return commits; Clear or Esc cancels; double-click inside the box does not apply; no dedicated Cancel button (Clear serves both).                                                                                                                                                                                                                                                                                                         | `partial` — `src/components/ToolbarsRight/Crop/Crop.tsx:79`  |

**Modifiers**

- **Shift** — Two different things, both Adobe's. Dragging a fresh box with it held constrains that box to a square; dragging a corner handle with it held constrains the proportions the box already has. The app implements both via `useRect` (`constrainToSquare: true`).
- **Alt** — Draws the crop box outward from its center, so the opposite edge moves as well. The app implements this via `useRect` (`fromCentre: true`).
- **Alt+Shift** — Constrains the proportions and draws from the center at the same time. The app implements both simultaneously.
- **Ctrl / ⌘** — Two more of Adobe's: held on its own it invokes the Straighten tool without visiting the bar, and held during a drag it temporarily disables snapping to the crop box edge. The app has no Straighten and no snapping to disable.
- **Shift while rotating** — Restricts the rotation to 15-degree increments. The app does not implement rotation snapping.
- **Ctrl while rotating** — Prevents the crop box from shrinking as it rotates. The app does not implement this.

**Shortcuts**

- `C` — Select the Crop tool.
- `Shift+C` — Re-selects the same tool rather than cycling a flyout. Adobe groups four tools on `C` — Perspective Crop, Slice and Slice Select beside the Straight Crop — and this tile holds one entry, so the other three are unreachable.
- `Enter / Return` — Commits the pending crop, the same as the Done/Apply button.
- `Esc` — Cancels the pending crop and restores the previous framing.
- `X` — Switches the crop box orientation between portrait and landscape. Unbound in the app.
- `O` — Cycles the six crop overlay options while the Crop tool is active; the tool-scoped handler takes precedence over the global tonal-tool binding. Implemented.
- `Shift+O` — Flips the orientation of the Triangle and Golden Spiral overlays while the Crop tool is active; other overlays ignore this key. Implemented.
- `Backspace / Delete` — Resets the crop box. Unbound in the app for this tool.

**In this app:** `partial` — The app commits crop as a SET_DOCUMENT_FRAME_ACTION, changing documentFrame rather than trimming layer bitmaps. At angle zero, layer source coordinates are unchanged: after a frame crop, re-entering Crop seeds the current bounds, extending them previews retained off-frame layer pixels, and Apply reveals those pixels without resampling. The workspace compensates its contain-fit zoom when a frame changes, including undo and redo, so existing document pixels keep the same on-screen size; compensation is bounded by the view zoom limits. The live preview clears the current frame to avoid double-compositing translucent layers and budgets at most 4,194,304 backing pixels per frame-sized surface; very large previews may be lower resolution. Rotated crops apply a layer transform. Because overhang geometry is axis-aligned, retained-pixel preview and letterbox guides are suppressed at nonzero rotation; rotated recrops reveal retained content on commit. OVR-1 applies to newly exposed areas with no retained source pixels, regardless of the bottom layer; existing off-frame pixels remain recoverable and are revealed when the document frame expands. Adobe documents Delete Cropped Pixels off, Reveal All/drag recovery, a Background-only limitation, and separate Content-Aware and Generative synthesis features. The app still lacks the Delete Cropped Pixels toggle, Image > Reveal All, Fill, and Generative Expand. Retention across save/reopen or flattened export is unverified. When there has been no applied frame change, Crop has no seeded rectangle; after a frame change, reopening seeds the current bounds. There is no double-click-to-apply handler: Apply or Enter/Return commits, while Clear or Escape cancels. The overlay menu offers the six overlay styles. Triangle and Golden Spiral have an Orientation dropdown; Shift+O remains bound to cycle their orientations. Grid divisions range from 2 to 100 and default to 10; overlay visibility offers Always, Auto, and Never.

Implementation:

- `src/tools/crop.ts:48`
- `src/tools/toolProcessors.ts:190`
- `src/components/ToolbarsRight/Crop/Crop.tsx:1`
- `src/components/Main/CropToolArea.tsx:80`
- `src/components/Main/CropToolArea.tsx:113`
- `src/components/Main/CropToolArea.tsx:154`
- `src/components/Main/CropToolArea.tsx:241`
- `src/hooks/useRect.ts:635`
- `src/util/rect.ts:134`
- `src/contexts/useLayer.ts:1445`
- `src/contexts/document-frame.ts:52`
- `src/contexts/layer-renderer.ts:212`
- `src/contexts/layer-utils.ts:17`
- `src/contexts/history-replay.ts:101`
- `src/contexts/history-adapter.ts:1004`
- `src/contexts/presentation-evaluator.ts:304`
- `src/tools/settings.ts:101`
- `e2e/crop-history.spec.ts:1108`
- `e2e/crop-history.spec.ts:1155`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/crop-straighten/crop-tool-options.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/crop-straighten/crop-photos.html>
- <https://helpx.adobe.com/photoshop/desktop/create-manage-layers/create-layer-compositions/non-destructive-editing-techniques.html>
- <https://helpx.adobe.com/ro/photoshop/how-to/image-resizing-basics.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/resize-adjust-resolution/crop-tool-effects-on-image-dimensions.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/crop-straighten/apply-content-aware-fill-while-cropping-images.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/crop-straighten/transform-perspective-while-cropping.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/learn-the-basics/boost-workflows-with-the-contextual-task-bar.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/crop-tool.html>
- <https://helpx.adobe.com/photoshop/using/crop-straighten-photos.html>
- <https://help.adobe.com/archive/en/photoshop/cs6/photoshop_reference.pdf>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/content-aware-crop-fill.html>
- <https://www.adobe.com/products/photoshop/crop-image.html>
- <https://www.adobe.com/products/photoshop/generative-fill.html>
- <https://shotkit.com/extend-background-photoshop-generative-fill>
- <https://www.photoshopessentials.com/basics/photoshop-crop-tool-tips-and-tricks>
- <https://creativepro.com/essential-tips-for-cropping-images-photoshop>
- <https://design.tutsplus.com/tutorials/10-things-you-should-know-about-the-crop-tool--psd-34592>

---

### Horizontal Type Tool

`text` · **T**

Creates raster text layers; a 3 CSS px drag threshold distinguishes point from paragraph type. Unlike Photoshop, text is not live vector type.

Photoshop's Type tools create live, vector-based type: glyph outlines re-rendered from the font, so a type layer stays resolution-independent and editable until deliberately rasterized. Clicking places point type (independent lines, no wrap); dragging a bounding box places paragraph type (lines wrap and reflow on resize). Type can also flow along an open or closed work path, or fill the inside of a closed shape. Paragraph settings — alignment, justification, indents and hyphenation — apply to paragraph type only. The anti-aliasing pull-down (None, Sharp, Crisp, Strong, Smooth; Sharp by default) was on the type options bar until Photoshop 26.10 (community-reported); it is now reached from the Character panel, the layer's properties, and the Type menu. This app has no live type: each committed text presentation is rasterized via `fillText` into a layer-sized OffscreenCanvas. The durable engine re-runs the creator from retained args so characters survive there; the runtime renderer uses `layer.bitmap` so scaling resamples pixels.

**Options bar**

| Control                                          | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | In this app                                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Tool Preset picker                               | The drop-down at the upper-left of the bar, beside the tool icon, that recalls a saved configuration of the whole bar. Adobe: "You can also select the Tool Presets dropdown menu next to the tool at the upper-left of the Options bar." A type preset can carry the font, the size, the colour and the anti-aliasing choice together.                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                    |
| Text Orientation                                 | The button in the bar that switches new type between horizontal and vertical; Adobe names it exactly — "Select a type tool, and click the Text Orientation button in the options bar." Layer > Type > Horizontal/Vertical and Change Text Orientation in the Character panel menu do the same to an existing layer, and the change flips the whole layer regardless of what is selected.                                                                                                                                                                                                                                                                                                              | `missing`                                                    |
| Font family                                      | A combo box showing every font available to Photoshop in a WYSIWYG list, each entry rendered in its own face so the list previews the fonts. The app renders a native `<select>` with system fonts; no WYSIWYG preview.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `partial` — `src/components/ToolbarsRight/Text/Text.tsx:309` |
| Font Style                                       | A combo box over the styles the chosen family actually has — Regular, Italic, Bold, Bold Italic and family-specific variants — whose values are the family's own PostScript names. Faux Bold and Faux Italic are separate boolean settings in the Character panel, off by default, synthesized when the family lacks a real weight or slant. The app has no Font Style control; it relies on the font family select alone.                                                                                                                                                                                                                                                                            | `missing`                                                    |
| Size                                             | The type size, entered in points by default and accepting a unit suffix. `TypeUnits` is `MILLIMETERS / PIXELS / POINTS`. The app renders a number input with a unit suffix selector (px/pt/mm).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `partial` — `src/components/ToolbarsRight/Text/Text.tsx:332` |
| Text color                                       | A color swatch that opens the Color Picker and sets the type fill, also reachable by Alt+Backspace for the foreground color and Ctrl+Backspace for the background color. Selecting characters rather than the layer limits the change to those characters. The app renders a color input for the whole layer; no per-character color.                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Text/Text.tsx:428` |
| Align Text Left / Center Text / Align Text Right | A row of three buttons that set paragraph alignment, defaulting to Align Text Left. Justify Last Left, Justify Last Centered, Justify Last Right and Justify All live in the Paragraph panel. The app renders all three alignment buttons; they apply to the whole layer (paragraph type only).                                                                                                                                                                                                                                                                                                                                                                                                       | `present` — `src/components/ToolbarsRight/Text/Text.tsx:440` |
| Toggle the type on a path                        | A T on a baseline that appears once a work path is selected, moving the type layer onto that path so its characters follow the path as a baseline. The app has no work paths and no path type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `missing`                                                    |
| Create Work Path                                 | Turns the type layer's glyph outlines into a work path in the Paths panel, from which the text can be selected, filled, stroked, or used as a container for more type. The app has no work paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                    |
| Warp Text                                        | A T over a curved line that opens the Warp Text dialog: a Style list (None, Arc, Arc Lower, Arc Upper, Arch, Bulge, Chevron, Flag, Fish, Future, Inflate, Slant, Spiral, Styles, Twist and Wave), a Horizontal/Vertical orientation, and Bend plus Horizontal Distortion and Vertical Distortion sliders. Choosing None in the dialog unwraps the layer, and warped text stays editable as type. The app has no warp text.                                                                                                                                                                                                                                                                            | `missing`                                                    |
| Toggle the Character and Paragraph panels        | The last of the bar's settings controls, which brings the Character and Paragraph panels to the front of the panel group so the settings that are not on the bar can be reached. It is not the last button on the bar: the Cancel and Commit pair sits to its right, and that pair is the part of the bar that appears only in edit mode.                                                                                                                                                                                                                                                                                                                                                             | `missing`                                                    |
| Commit / Cancel                                  | The check mark and the cancel cross, which appear only while a type layer is in edit mode — Adobe's own test for edit mode is that they are there: "look in the options bar — if you see the Commit button and the Cancel button, the type tool is in edit mode." Commit also fires on the numeric keypad's Enter and on Ctrl+Enter (Windows) or Command+Return (Mac OS). Esc commits by default, and the Use Esc key to commit text preference that flips it to cancel moved from Edit > Preferences > Type to Settings > Type in 23.0. The app renders Commit/Cancel buttons in edit mode; Escape commits (not cancels) by default; Enter on keypad commits; no preference to flip Escape behavior. | `partial` — `src/components/ToolbarsRight/Text/Text.tsx:555` |
| Leading                                          | The distance between baselines, in points. Auto leading is 120% of the type size. The app renders a leading input (number with unit).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Text/Text.tsx:350` |
| Tracking                                         | The space between all characters in the selection, in 1/1000 em. The app renders a tracking input.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `partial` — `src/components/ToolbarsRight/Text/Text.tsx:362` |
| All Caps                                         | A checkbox that renders all characters as capitals. The app renders this checkbox.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `present` — `src/components/ToolbarsRight/Text/Text.tsx:378` |
| Small Caps                                       | A checkbox that renders lowercase letters as smaller capitals. The app renders this checkbox and previews Small Caps in the draft via a canvas overlay (`publishSmallCapsTextDraftPreview`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `present` — `src/components/ToolbarsRight/Text/Text.tsx:384` |
| Superscript / Subscript                          | Checkboxes for superscript and subscript. The app does not render these.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `missing`                                                    |
| Underline / Strikethrough                        | Checkboxes for underline and strikethrough. The app renders both as toggle buttons in the Text options bar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `present` — `src/components/ToolbarsRight/Text/Text.tsx:517` |
| Anti-aliasing                                    | A dropdown: None, Sharp, Crisp, Strong, Smooth (Sharp default). Adobe moved this off the bar in 26.10 (community report). The app does not render it; text is rendered with the canvas default anti-aliasing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `missing`                                                    |

**Shortcuts**

- `T` — Select the Type tool.
- `Shift+T` — Re-selects the same tool rather than cycling a flyout. Adobe groups four tools on `T` — Horizontal Type, Vertical Type, Horizontal Type Mask and Vertical Type Mask — and this tile holds one entry, so two of the four are unreachable and the other two are one keypress away on a different tile that does not exist.

**In this app:** `partial` — The app's type layer is baked pixels, not live type. `renderText` paints the string into a 2D context with `fillText`, and the text creator hands back a single OffscreenCanvas, so what reaches the Layers panel is a bitmap. On the runtime path the layer renderer re-runs a tool's creator only for the six shape tools; text is not among them, so the visible canvas, undo replay and the PSD writer all draw `layer.bitmap` and enlarging a text layer rescales those pixels where a Photoshop type layer re-renders at the new size. The durable path is the exception: the durable materializer re-runs the text creator from the retained args, so the characters survive in one of the two engines and are re-derivable there. There are two kinds of type layer, `kind: 'point' | 'paragraph'`, distinguished by a 3 CSS px drag threshold (`POINT_TYPE_MAX_DRAG_PX`) on the pointer's travel in client pixels (not the box extent). A press that travels ≤3 px on both axes places point type; anything further places paragraph type. Adobe distinguishes the two by intent (click vs drag) and documents no threshold, no minimum box size, and nothing about which way a box grows — all three are this app's own. The threshold is applied by the Text tool, NOT by `useRect`. A press inside an existing draft or on its handles is a move/resize and does not reclassify the kind. A second placement while a draft is open commits the first draft (`commitDirtyTool` via `flushSync`) before placing the new one — Adobe commits on tool switch, panel click, or menu command. Placeholder text (`Lorem ipsum`) is seeded only on a fresh placement, not on a move/resize (which would overwrite user text). Paragraph boxes are forced to at least 1 px wide to avoid a zero-width throw in `createLayerSource`. Clicking an existing committed text layer hydrates its source into the tool args and opens the in-place editor (`beginTextLayerEdit`). Small Caps is previewed in the draft via a canvas overlay (`publishSmallCapsTextDraftPreview`) that renders with the same `renderText` used at commit. The overflow indicator (red `+`) is drawn in the draft when paragraph text overflows its box (`drawOverflowIndicator`). Escape commits by default (no preference to flip). No Font Style, no per-character color, no warp, no path type, no Character/Paragraph panels. The `TextOrientation` button is absent (Vertical Type and Type Mask tools are not implemented).

Implementation:

- `src/tools/text.ts:14`
- `src/tools/text.ts:23`
- `src/tools/text.ts:34`
- `src/tools/text.ts:75`
- `src/tools/text.ts:179`
- `src/tools/text.ts:207`
- `src/tools/text.ts:248`
- `src/tools/text.ts:310`
- `src/tools/text.ts:441`
- `src/tools/text.ts:485`
- `src/tools/text.ts:508`
- `src/tools/text.ts:590`
- `src/tools/text.ts:617`
- `src/tools/text.ts:1077`
- `src/tools/toolProcessors.ts:171`
- `src/components/ToolbarsRight/Text/Text.tsx:92`
- `src/components/ToolbarsRight/Text/Text.tsx:154`
- `src/components/ToolbarsRight/Text/Text.tsx:199`
- `src/components/ToolbarsRight/Text/Text.tsx:274`
- `src/components/ToolbarsRight/Text/Text.tsx:296`
- `src/components/Main/TextToolArea.tsx:24`
- `src/components/Main/TextToolArea.tsx:37`
- `src/contexts/useLayer.ts:447`
- `src/contexts/layer-renderer.ts:54`
- `src/contexts/layer-renderer.ts:62`
- `src/contexts/materialization.ts:136`
- `src/util/rect.ts:116`
- `src/util/settings.ts:31`
- `src/tools/settings.ts:85`
- `src/tools/text.ts:1077`
- `toolbar-mapping.ts:127`

Sources:

- <https://helpx.adobe.com/photoshop/using/creating-type.html>
- <https://helpx.adobe.com/photoshop/desktop/text-typography/get-started-with-text/setup-paragraph-formatting.html>
- <https://helpx.adobe.com/ph_fil/photoshop/how-to/add-text-to-image.html>
- <https://helpx.adobe.com/photoshop/using/editing-text.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/horizontal-type-tool.html>
- <https://helpx.adobe.com/photoshop/using/formatting-characters.html>
- <https://helpx.adobe.com/photoshop/using/formatting-paragraphs.html>
- <https://helpx.adobe.com/photoshop/using/line-character-spacing.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html>
- <https://helpx.adobe.com/photoshop/desktop/text-typography/text-on-paths-shapes/add-text-along-paths-or-inside-shapes.html>
- <https://helpx.adobe.com/photoshop/desktop/text-typography/text-on-paths-shapes/warp-and-unwarp-text.html>
- <https://helpx.adobe.com/photoshop/using/layers.html>
- <https://developer.adobe.com/photoshop/uxp/2022/ps-reference/classes/characterstyle>
- <https://developer.adobe.com/photoshop/uxp/2022/ps_reference/objects/options/justificationproperties/>
- <https://developer.adobe.com/photoshop/uxp/2022/ps-reference/modules/constants>
- <https://www.adobe.com/learn/photoshop/web/rasterize-type-shape-layer>
- <https://www.adobe.com/products/photoshop/rasterize.html>
- <https://community.adobe.com/bug-reports-711/p-bring-back-font-anti-aliasing-pulldown-in-the-type-tool-bar-658044>

---

## Move, transform and adjustments

Long-form research, provenance and unverified claims: [`src/tools/descriptions/transform.notes.md`](../src/tools/descriptions/transform.notes.md).

### Move Tool

`reposition` · **V**

Photoshop's Move tool (V) drags layers, selections and artboards around the document, and hosts the transform box Free Transform hangs off.

The Move tool is how content gets placed. Select it, press on a layer, a selection or an artboard, and drag: the layer follows the pointer and settles when the button comes up, so a single drag is a single undo step. It is also the entry point to everything geometric — with Show Transform Controls checked, the same bounding box appears and dragging its handles scales, skews and rotates the layer, which is exactly the state Cmd+T enters. Auto-Select makes the tool pick the layer under the pointer instead of requiring a trip to the Layers panel, and Alt-dragging a layer moves a duplicate of it rather than the original.

**Options bar**

| Control                    | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | In this app                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Tool Preset Picker         | The tool icon at the far left of the options bar with a flyout arrow. Clicking it lists that tool's saved presets; Control-clicking it (Command-clicking on macOS) opens a two-item menu — Reset Tool, which returns the current tool's options to their defaults, and Reset All Tools, which does the same for every tool. It is the escape hatch for the fact that a tool's options are the ones you last used, not the ones it shipped with.                                                                                                                                                                                                                         | `missing`                                              |
| Auto-Select                | Checkbox that, when on, resolves the target by hit test: the tool selects the topmost layer that actually has pixels under the cursor, rather than moving whichever layer happens to be active. THIS APP DIVERGES: No checkbox rendered. The tool ALWAYS resolves the layer under the pointer by hit test and makes it active — Auto-Select: Layer is permanently ON with no way to disable, and no Group/Layer menu exists.                                                                                                                                                                                                                                            | `partial` — `src/components/Main/MoveToolArea.tsx:178` |
| Auto-Select: Group / Layer | Menu beside the Auto-Select checkbox choosing what the hit test resolves to. Layer takes the individual layer under the pointer; Group takes the whole layer group that layer belongs to, so a click anywhere on a grouped child moves the group. THIS APP DIVERGES: No Group/Layer menu. Clicking a grouped child always selects the individual layer, never the group.                                                                                                                                                                                                                                                                                                | `missing`                                              |
| Show Transform Controls    | Checkbox that displays transform handles on the selected layer without entering Free Transform; dragging a handle starts the transform. THIS APP DIVERGES: No checkbox or Photoshop numeric transform fields/reference point. The app uses a resize rectangle for ordinary layers and enables rotation handles only for rotatable shape layers (`activeLayerSupportsRotation` via `useRect.rotationEnabled`).                                                                                                                                                                                                                                                           | `partial` — `src/components/Main/MoveToolArea.tsx:285` |
| Align                      | Six buttons, enabled once two or more layers or groups are selected: Top Edges, Vertical Centers, Bottom Edges, Left Edges, Horizontal Centers and Right Edges. Each moves the selected layers so the named edge or center coincides with the extreme of the selection, or with the selection border. Adobe also states the target as two menu commands — Layer > Align against the selected layers, Layer > Align Layers To Selection against the selection border — and the bar control reaches the same two targets through the `Align to` row below. THIS APP DIVERGES: No align buttons implemented.                                                               | `missing`                                              |
| Distribute                 | The distribute row, enabled only at three or more selected layers: the same six edge and center commands to space the layers evenly between the outermost two, plus the Horizontally and Vertically spacing buttons. The two outermost layers are treated as fixed and only the ones between them move. THIS APP DIVERGES: No distribute buttons implemented.                                                                                                                                                                                                                                                                                                           | `missing`                                              |
| Align to                   | The control that chooses what the align and distribute commands align to: Selection, the default, against the border of the current selection, or Canvas, the whole document. It sits at the right of the alignment group, reached through the three-dot More control, and it changes what the same six buttons do rather than adding a command. Adobe's own account of it is the Canvas route — "To align layers based on the canvas, click the More icon (the three dots) to choose Canvas" — and the Selection default is the state users report as "the alignment is set to 'Selection' and not 'Canvas'". THIS APP DIVERGES: No align target selector implemented. | `missing`                                              |
| Width                      | Numeric text box, in percent, for the layer width. It replaces the Auto-Select controls while a transform is active, and carries a Link icon that is on by default since Photoshop 21.0. THIS APP DIVERGES: No numeric width percentage field in options bar.                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                              |
| Height                     | Numeric text box, in percent, for the layer height, paired with Width through the Link icon so a corner drag scales proportionally. THIS APP DIVERGES: No numeric height percentage field in options bar.                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                              |

**Modifiers**

- **Alt** — Drag a duplicate of the layer or selection instead of the original, leaving the source layer where it was. Printed by Adobe as Alt on Windows and Option on macOS. THIS APP DIVERGES: Alt+drag does not duplicate layer; behaves as normal drag.
- **Shift** — Constrain the drag to a single axis, so a sloppy diagonal snaps to purely horizontal or purely vertical movement. THIS APP DIVERGES: Shift does not constrain drag to single axis.
- **Shift** — Click a layer in the canvas or the Layers panel to add it to the current selection rather than replacing it. Adjacent layers need only Shift-click; noncontiguous layers need Ctrl-click (Command-click on macOS). THIS APP DIVERGES: Shift+click does not add layer to selection.
- **Arrow keys** — Nudge the active layer by one pixel when nothing is selected on it, or the selection itself by one pixel when there is. THIS APP DIVERGES: Arrow keys do not nudge layer by 1px (or 10px with Shift).
- **Shift+Arrow keys** — Nudge by ten pixels instead of one. THIS APP DIVERGES: Not implemented.

**Shortcuts**

- `V` — Select the Move tool. Tapping the key selects it; holding it springs the Move tool onto the currently active tool for as long as the key is down, and releasing returns to the tool you were on. Spring-loaded switching is a preference (Preferences > Tools > Spring-loaded Tool Shortcuts) and is on by default.

**In this app:** `partial` — The app moves and resizes through a custom surface, not Photoshop’s Move options-bar controls. Auto-Select: Layer is effectively always on; there is no Group/Layer selector, Show Transform Controls checkbox, alignment/distribution group or align target. The overlay is a resize rectangle for ordinary layers; when the active layer is a rotatable shape, `activeLayerSupportsRotation` enables rotation handles through `useRect.rotationEnabled`. Numeric W/H, reference point and Photoshop’s transform-field bar are absent. Arrow keys nudge the active unlocked non-bedrock layer by one document pixel, or ten with Shift, when no selection is active. Alt-drag duplication, Shift-axis constraint and Shift-click-to-extend are not implemented.

Implementation:

- `src/components/Main/MoveToolArea.tsx:119`
- `src/components/Main/MoveToolArea.tsx:150`
- `src/components/Main/MoveToolArea.tsx:178`
- `src/components/Main/MoveToolArea.tsx:199`
- `src/contexts/useLayer.ts:334`
- `src/tools/reposition.ts:12`
- `src/tools/toolProcessors.ts:115`
- `src/components/ToolbarsRight/Move/Reposition.tsx:13`
- `src/components/Common/AppKeyboardShortcuts.tsx:327`
- `src/components/SidebarLeft/SidebarLeft.tsx:644`
- `src/components/SidebarLeft/SidebarLeft.tsx:974`
- `toolbar-mapping.ts:39`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/move-tool.html>
- <https://helpx.adobe.com/photoshop/using/moving-stacking-locking-layers.html>
- <https://helpx.adobe.com/photoshop/using/free-transformations-images-shapes-paths.html>
- <https://helpx.adobe.com/photoshop/desktop/create-manage-layers/create-layer-compositions/align-content-of-layers-and-groups.html>
- <https://helpx.adobe.com/photoshop/desktop/create-manage-layers/create-layer-compositions/align-image-layers.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/move-reference-point-for-transformations.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/spring-loaded-shortcuts.html>
- <https://helpx.adobe.com/photoshop-elements/desktop/keyboard-shortcuts/keys-selecting-moving-objects.html>
- <https://helpx.adobe.com/photoshop-elements/using/keys-transforming-selections.html>
- <https://helpx.adobe.com/photoshop-elements/using/moving-copying-selections.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/history-panel-overview.html>
- <https://helpx.adobe.com/ie/photoshop/using/aligning-layers.html>
- <http://www.photoshopforphotographers.com/3101-1901/Help_guide/tp/Move_tool.html>
- <https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html>
- <https://jkost.com/blog/2021/10/align-and-distribute-layers-in-photoshop.html>
- <https://www.bwillcreative.com/the-move-tool-in-photoshop/>
- <https://community.adobe.com/questions-712/move-tool-align-to-canvas-by-default-1171406>
- <https://photoshoptrainingchannel.com/tips/show-transform-controls>

---

### Free Transform — the Edit > Free Transform command, not a Tools panel Tool

`transform`

Photoshop's Free Transform (Cmd+T) scales, rotates, skews, distorts, adds perspective or warps a layer in one continuous operation.

Free Transform puts a bounding box around the active layer and lets one continuous operation change its size, angle and shape together, which is the point: rotating and rescaling an image in two steps resamples it twice. Every mode is a drag on that box, and the mode is chosen by right-click menu, by an options-bar button, or by holding a modifier so the box changes behavior mid-gesture. Nothing is written to the document until you commit, so a transform can be abandoned and undone as a unit.

**Options bar**

| Control                                      | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | In this app                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Width                                        | Numeric text box, in percent, for the layer width. The paired Link icon is on by default since Photoshop 21.0, so a corner handle scales proportionally. THIS APP DIVERGES: Implementation has Resize X slider (10-300%) but NO numeric text field for width percentage. No Link icon for aspect ratio.                                                                                                                                                                                                                                       | `partial` — `src/components/ToolbarsRight/Transform/Transform.tsx:290` |
| Height                                       | Numeric text box, in percent, for the layer height, linked to Width by the Link icon. THIS APP DIVERGES: Implementation has Resize Y slider (10-300%) but NO numeric text field for height percentage.                                                                                                                                                                                                                                                                                                                                        | `partial` — `src/components/ToolbarsRight/Transform/Transform.tsx:305` |
| Maintain Aspect Ratio (Link)                 | Toggle between proportional and non-proportional scaling, on by default since Photoshop 21.0. Shift is bound to the same state and inverts it while held. THIS APP DIVERGES: No Link toggle icon to maintain aspect ratio between Width/Height.                                                                                                                                                                                                                                                                                               | `missing`                                                              |
| Reference point location                     | A 3-by-3 grid of squares choosing the pivot, draggable in the document to move the transform origin. The reference point is hidden by default and must be shown from this control; transforms start from the object center until it is moved. THIS APP DIVERGES: No 3x3 grid for reference point selection. No draggable reference point in document.                                                                                                                                                                                         | `missing`                                                              |
| Rotation                                     | Numeric text box, in degrees, for the rotation angle. The same angle is produced by dragging outside the bounding box, where Shift snaps to 15-degree increments. THIS APP DIVERGES: Implementation has rotate buttons (-90°, 180°, +90°) and rotation slider (-90 to 90), but NO numeric text field for rotation angle in degrees.                                                                                                                                                                                                           | `partial` — `src/components/ToolbarsRight/Transform/Transform.tsx:218` |
| H                                            | Numeric text box, in degrees, for horizontal skew. Adobe names the field H: "To skew numerically, enter degrees in the H (horizontal skew) and V (vertical skew) text boxes in the options bar." The pair is absent from the bar when a Smart Object is the thing being transformed. THIS APP DIVERGES: Implementation has Skew X slider (-45 to 45) but NO numeric text field.                                                                                                                                                               | `partial` — `src/components/ToolbarsRight/Transform/Transform.tsx:239` |
| V                                            | Numeric text box, in degrees, for vertical skew — Adobe's V, the other half of the H/V pair above. THIS APP DIVERGES: Implementation has Skew Y slider (-45 to 45) but NO numeric text field.                                                                                                                                                                                                                                                                                                                                                 | `partial` — `src/components/ToolbarsRight/Transform/Transform.tsx:254` |
| Trapezoid (app-only)                         | This is not a Photoshop Free Transform control. The app adds a projective Trapezoid slider from -85 to 85. Changing it resets rotation, mirroring, skew and scale to their defaults; changing any of those controls clears Trapezoid. The transforms are mutually exclusive in this panel.                                                                                                                                                                                                                                                    | `present` — `src/components/ToolbarsRight/Transform/Transform.tsx:272` |
| Switch Between Free Transform And Warp Modes | Button that swaps the box for a warp mesh, after which a Warp pop-up menu offers the predefined warp styles and a square handle adjusts the chosen one. THIS APP DIVERGES: No warp mode switch button. App has Trapezoid slider (-85 to 85) which is a projective transform not in Photoshop's main Free Transform.                                                                                                                                                                                                                           | `missing`                                                              |
| X                                            | Numeric text box for the horizontal position of the transform reference point. It is the numeric form of dragging the item inside its own bounding box, and Adobe describes it as taking "values for the new location of the reference". THIS APP DIVERGES: No numeric field for reference point X position.                                                                                                                                                                                                                                  | `missing`                                                              |
| Y                                            | Numeric text box for the vertical position of that same reference point, paired with X; which of the two positionings they express is the Relative Positioning button's state. THIS APP DIVERGES: No numeric field for reference point Y position.                                                                                                                                                                                                                                                                                            | `missing`                                                              |
| Relative Positioning                         | Button that switches what the X and Y values mean: click it "to specify the new position in relation to the current position", so the pair becomes a measured displacement from where the item already is rather than a coordinate. THIS APP DIVERGES: No toggle for relative vs absolute reference point positioning.                                                                                                                                                                                                                        | `missing`                                                              |
| Commit                                       | The checkmark that applies the transform. Enter works too — Adobe prints it as "Press Enter (Windows) or Return (macOS) to apply the transformation." A third route, clicking away from the transform controls once the pointer is a black arrow again rather than a handle cursor, is documented outside Adobe. Selecting a new tool commits the transform too. THIS APP DIVERGES: No explicit Commit button. Commits automatically on slider "change" event (pointer release) and discrete button clicks. Enter key not handled for commit. | `missing`                                                              |
| Cancel                                       | The cancel button that abandons the transform and restores the original shape and size. Esc does the same. THIS APP DIVERGES: Only cancels via Escape key — no visible Cancel button in UI.                                                                                                                                                                                                                                                                                                                                                   | `partial` — `src/components/ToolbarsRight/Transform/Transform.tsx:36`  |

**Modifiers**

- **Shift** — With a rotation drag outside the bounding box, constrain the angle to 15-degree increments. With a handle drag, toggle proportional scaling off and on, which is what Shift means since Photoshop 21.0.
- **Alt** — Distort relative to the center point of the bounding box, so the opposite handle moves at the same time in the opposite direction. Printed by Adobe as Alt on Windows and Option on macOS.
- **Cmd** — Distort freely by dragging a handle, in any direction, with no constraint. Printed by Adobe as Command on macOS and Control on Windows.
- **Cmd+Shift** — Skew: drag a side handle to slant that side while the opposite side stays parallel.
- **Cmd+Alt+Shift** — Perspective: drag a corner handle so the layer recedes toward one edge, the two sides no longer meeting at a right angle.

**Shortcuts**

- `Cmd+T` — Free Transform. Choosing the Move tool and checking Show Transform Controls enters the same state, which is how a pixel layer gets its box.
- `Cmd+Option+T` — Duplicate the layer or selection and enter Free Transform on the duplicate, leaving the original untouched.
- `Enter` — Commit the transform. Selecting another tool or another layer commits it too.

**In this app:** `partial` — Free Transform is a command, not a tool. The primary evidence is a negative one and it is a good one: a complete, version-stamped inventory of the Photoshop 2026 Tools panel lists every entry in the bar — Move, the marquees, the crop, the pen family, the type tools, the shape tools, Hand, Zoom — and has no Transform entry in it, while Photoshop reaches the operation through Edit > Free Transform or Cmd+T. Adobe's own routing agrees, sending a pixel layer to the Move tool with Show Transform Controls rather than to any transform tool. Note the shape of the menu, because it is two items and not one: Edit > Free Transform is a top-level Edit item, and Edit > Transform is a separate submenu carrying the six single modes — Scale, Rotate, Skew, Distort, Perspective and Warp. One counter-sentence exists on Adobe's marketing copy — "Select the Transform tool by pressing Ctrl + T (Cmd + T for Mac)" — but the very next clause of the same page is "You can also go to Edit > Free Transform": the page names the menu route itself, and uses "tool" for the interactive state rather than for a Tools-panel entry. The app reaches the same command from Edit > Free Transform and Cmd/Ctrl+T, so the command routes match and the panel does not: it makes the panel in the options bar a different thing from Free Transform's bar, and the two should not be described as the same control set. Colors and Levels went the other way, out of the toolbar and into Image > Adjustments, because they are commands too; `extraTools` in toolbar-mapping.ts is the list of registered tool ids that deliberately carry no rail entry. What the app builds is a fixed-parameter panel for the Image > Transform operations — rotate 90 degrees left, 180 and 90 degrees right, a continuous rotation slider clamped to plus or minus 90, skew X and skew Y in plus or minus 45 degrees, scale X and Y in 10 to 300 percent, and horizontal and vertical flip — plus one projective operation the app calls Trapezoid (-85 to 85) which is not in Photoshop's Free Transform bar. No numeric text fields for W/H/X/Y/rotation/H/V, no Link icon, no reference point grid, no warp mode switch, no Commit button, Cancel only via Escape. The app's panel is a different control set from Photoshop's Free Transform bar. Rotation, skew, and Trapezoid default to zero; scale defaults to 100%. Their ranges are rotation ±90°, skew ±45°, Trapezoid ±85%, and scale 10–300%. Slider changes render a live layer preview through `tempUpdateLayer`; Escape cancels the preview. Trapezoid is a projective pixel transform, not corner-handle manipulation.

Implementation:

- `src/components/ToolbarsRight/Transform/Transform.tsx:155`
- `src/components/ToolbarsRight/Transform/Transform.tsx:35`
- `src/contexts/affine-transform.ts:173`
- `src/contexts/affine-transform.ts:216`
- `src/tools/transform.ts:119`
- `src/tools/transform.ts:153`
- `src/tools/toolProcessors.ts:142`
- `src/contexts/useLayer.ts:552`
- `src/contexts/useLayer.ts:348`
- `toolbar-mapping.ts:189`

Sources:

- <https://helpx.adobe.com/photoshop/using/free-transformations-images-shapes-paths.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/adjust-scale-rotation-and-perspective.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/apply-transformations.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/duplicate-objects-as-you-transform.html>
- <https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/move-reference-point-for-transformations.html>
- <https://helpx.adobe.com/photoshop-elements/using/keys-transforming-selections.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/manage-image-states.html>
- <https://jkost.com/blog/2019/06/new-free-transform-preference-in-photoshop.html>
- <https://morris-photographics.com/photoshop/shortcuts/downloads/PSCS3_Keyboard_Shortcuts_Mac.pdf>
- <https://glensmith.co.uk/photoshop/tools>
- <https://www.adobe.com/products/photoshop/resize-image.html>
- <https://www.photoshopessentials.com/basics/free-transform>
- <https://www.peachpit.com/articles/article.aspx?p=3150375>
- <https://community.adobe.com/questions-712/horizontal-h-and-vertical-v-skew-fields-are-missing-in-the-options-bar-on-photoshop-cc-2019-1078402>

---

### Levels — the Image > Adjustments command, not a Tools panel Tool

`levels`

Photoshop's Levels remaps an image's tonal range through a histogram, a gamma pivot and per-channel black, white and output points.

Levels is the tonal correction tool: it stretches or compresses where the image's darkest and lightest pixels land, and bends the midtones independently of the ends, which is what separates it from a brightness or contrast slider. The histogram above the controls is the working surface — you read where the data actually sits, then move the three input sliders until the blacks reach the black point, the whites the white point, and the middle slider makes the gamma adjustment that sets overall midtone brightness without crushing either end. Every move can be scoped to one color channel, which is how a cast gets removed rather than merely desaturated. The two routes are not equivalent, and Adobe says so: choosing Image > Adjustments > Levels "makes direct adjustments to the image layer and discards image information", while an adjustment layer stays editable.

**Options bar**

| Control                     | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | In this app                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Preset                      | Menu of saved settings, with Save Preset alongside it. Adobe states the round trip in one sentence and counts nothing: "You can save Levels settings as a preset, then apply them to other images." THIS APP DIVERGES: No preset menu or save preset functionality.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Channel                     | Menu choosing the channel the adjustment applies to — RGB and the individual Red, Green and Blue channels, plus the channel combinations selected in the Channels panel, whose names the menu abbreviates ("CM for cyan and magenta", as Adobe puts it). RGB is the resting choice, a default Adobe does not state. Choosing a combination is unavailable in a Levels adjustment layer, which Adobe notes alongside the menu. THIS APP DIVERGES: No channel selector (RGB, Red, Green, Blue).                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                        |
| Histogram                   | The graph of how pixels are distributed across tonal levels, drawn over the three input sliders as their backing track. It is the guide, not a control: reading it is how you decide where the black and white points belong, and Adobe says so — "drag the black and white Input Levels sliders to the edge of the first group of pixels at either end of the histogram." THIS APP DIVERGES: No histogram display.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Input Levels: black point   | Leftmost input slider, on the 0 to 255 level domain Adobe states for the adjustment, with a text box beside it for entering the level directly. It sits at level 0, which Adobe does not state as a default. Adobe prints the worked case itself, and it is the clipping case: "if you move the black point slider to the right at level 5, Photoshop maps all the pixels at level 5 and lower to level 0." THIS APP DIVERGES: No black point input slider (0-255).                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `missing`                                                        |
| Input Levels: midtone gamma | Middle input slider, which "adjusts the gamma in the image" and "moves the midtone (level 128)" rather than either extreme. It sits at 1.00 by default, which Adobe does not state; moving it left makes the image lighter and right darker, and the pivot is the midpoint level between the output sliders, which is level 128 while they are at their defaults. THIS APP DIVERGES: No midtone gamma slider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                        |
| Input Levels: white point   | Rightmost input slider, with a text box beside it, sitting at level 255 by default, which Adobe does not state as a default. Adobe does print the worked case on this slider: "if you move the white point slider to the left at level 243, Photoshop maps all pixels at level 243 and higher to level 255." THIS APP DIVERGES: No white point input slider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `missing`                                                        |
| Output Levels: black        | Left output slider, the level the black point maps to, and its default is Adobe's: "By default, the Output sliders are at level 0, where the pixels are black, and level 255, where the pixels are white." The output pair is what the two input points are defined against, so moving it changes where black lands without touching where it is read from. THIS APP DIVERGES: No output levels black slider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                        |
| Output Levels: white        | Right output slider, default level 255, the level the white point maps to — the other half of Adobe's stated Output-slider defaults. THIS APP DIVERGES: No output levels white slider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `missing`                                                        |
| Auto                        | Button that clips a small fraction of the shadows and highlights in every channel and maps the remaining extremes to pure black and pure white, as a starting point to refine by hand. Adobe states both halves of it: the domain is 0 to 255, and "By default, the Auto option and the Auto Tone command clip the white and black pixels by 0.1% — that is, it ignores the first 0.1% of either extreme." THIS APP DIVERGES: No Auto button.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `missing`                                                        |
| Auto Options                | Entry in the Properties panel menu that opens the Auto Color Correction Options dialog, which chooses the algorithm Auto runs and sets the shadow and highlight clipping percentages; Alt-clicking (Windows) or Option-clicking (Mac OS) the Auto button opens the same dialog. Adobe states the route verbatim: "To experiment with other automatic adjustment options, choose Auto Options from the Properties panel menu, then change Algorithms in the Auto Color Corrections Options dialog box." Adobe's guidance for the Clip boxes is that a value between 0.0% and 1% is recommended. Three of the four algorithms are Adobe-named — Enhance Monochromatic Contrast, Enhance Per Channel Contrast and Find Dark & Light Colors — and the fourth, Enhance Brightness and Contrast, is third-party only; the dialog also has a Snap Neutral Midtones checkbox, which Adobe does name. THIS APP DIVERGES: No Auto Options dialog. | `missing`                                                        |
| Eyedroppers                 | Three eyedroppers — Set Black Point, Set Gray Point and Set White Point — that set each point by clicking the image. Using them discards any Levels adjustment already made, so Adobe advises using them first. The gray point one is for removing a color cast and is unavailable on grayscale images. THIS APP DIVERGES: No Set Black/Gray/White Point eyedroppers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `missing`                                                        |
| Reset                       | Returns the adjustment to its original settings. Part of the adjustment panel rather than the tonal controls themselves, and listed here because it belongs to this adjustment. THIS APP DIVERGES: Reset button resets Brightness/Contrast sliders (0,0), not Levels controls. The panel is actually Brightness/Contrast, not Levels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `partial` — `src/components/ToolbarsRight/Levels/Levels.tsx:140` |

**Modifiers**

- **Alt** — Hold while dragging the black point or white point slider to see which areas are being clipped, instead of moving the slider. Adobe prints it as Alt on Windows and Option on macOS. Choosing Show Clipping For Black/White Points from the panel menu makes the same preview permanent.

**Shortcuts**

- `Cmd+L` — Apply the Levels command. Cmd+Option+L re-applies it with the last settings used. Cmd+Shift+L is not a second Levels binding — it is Auto Tone.

**In this app:** `partial` — FUNDAMENTAL MISMATCH: The app exposes Brightness/Contrast at Image > Adjustments > Brightness/Contrast; its internal tool id is `levels`, but it is NOT Photoshop's Levels command. Photoshop's Levels item is disabled in the app, and the app has no Levels histogram, channel selector, input or output controls, gamma control, Auto command, or eyedroppers. The app's Brightness/Contrast sliders use Adobe's documented ranges: Brightness -150 to +150 and Contrast -50 to +100. The neutral values emit `brightness(100%)` and `contrast(100%)`; the minimum Brightness value emits `brightness(0%)`, which maps normalized channel values to black. The implementation uses CSS `brightness()` and `contrast()` factors. CSS brightness multiplies normalized channel values, and CSS contrast applies a linear adjustment around mid-grey; filter output is clamped to the allowed color range. Factors above 1 can therefore clamp some channel values to black or white. This is the app's CSS mapping, not verified pixel parity with Photoshop: Adobe's current desktop Help page describes the slider ranges and qualitative effects but does not publish the default-mode transfer formula. A committed adjustment is retained as a layer operation and replayed by the renderer, but it is not re-editable; undo is the way to remove it after commit.

Implementation:

- `src/components/ToolbarsRight/Levels/Levels.tsx:110`
- `src/components/ToolbarsRight/Levels/Levels.tsx:86`
- `src/tools/levels.ts:12`
- `src/tools/functions.ts:160`
- `src/tools/settings.ts:56`
- `src/tools/toolProcessors.ts:133`
- `src/contexts/useLayer.ts:571`
- `src/contexts/useLayer.ts:348`
- `src/contexts/history-replay.ts:352`
- `src/contexts/layer-renderer.ts:18`
- `src/contexts/materialization.ts:84`
- `src/test/setup.ts:320`
- `toolbar-mapping.ts:189`

Sources:

- <https://helpx.adobe.com/photoshop/using/levels-adjustment.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/color-corrections/apply-brightness-and-contrast-adjustment.html>
- <https://www.w3.org/TR/filter-effects-1/>
- <https://helpx.adobe.com/photoshop/using/adjust-color-tone-levels-curves.html>
- <https://helpx.adobe.com/photoshop/using/making-quick-tonal-adjustments.html>
- <https://helpx.adobe.com/photoshop/using/viewing-histograms-pixel-values.html>
- <https://helpx.adobe.com/photoshop/using/color-adjustments.html>
- <https://helpx.adobe.com/ca/photoshop/web/edit-images/color--tone--and-lighting/modify-tones-with-levels-adjustment.html>
- <https://www.adobe.com/learn/photoshop/web/photoshop-improve-tones-levels>
- <https://morris-photographics.com/photoshop/shortcuts/downloads/PSCS3_Keyboard_Shortcuts_Mac.pdf>
- <https://glensmith.co.uk/photoshop/tools>
- <https://www.photoshopessentials.com/basics/photoshop-tools-toolbar-overview>

---

### Invert — the Image > Adjustments command, not a Tools panel Tool

`invert`

Photoshop's Invert replaces every channel value with its inverse on the 256-step scale, turning the layer into its negative.

Invert turns an image into its negative: each pixel's brightness in every channel is replaced by its inverse on the 256-step scale, so 255 becomes 0 and 5 becomes 250. It has no dialog and no settings, which is why it is bound to a single chord, Cmd+I. It is used as a creative effect and as a step in building masks, and it is the command that swaps the hidden and revealed areas of a selected layer mask. Chosen from Image > Adjustments it changes the layer's pixels directly; the non-destructive route is an Invert adjustment layer. With an active selection it inverts only the selected pixels.

_Photoshop gives this tool no options bar of its own._

**Shortcuts**

- `Cmd+I` — Apply Invert to the active layer, or to the selected pixels when a selection is active.

**In this app:** `implemented` — Invert is a one-shot command here as in Photoshop: Image > Adjustments > Invert and Cmd+I both call the same command, which commits one raster history state and never becomes the current tool, so it has no options bar and no rail tile. Alpha is left as it is; only the colour channels are inverted. An active selection clips the inversion, and a feathered or anti-aliased edge blends each pixel toward its inverse by its selection coverage rather than stepping. Two differences from Photoshop are deliberate. First, the command refuses the bedrock layer, which is the document's backing image and which no raster edit in this app targets; Photoshop inverts its Background layer. Second, there are no adjustment layers and no layer masks, so the Invert adjustment layer and inverting a selected mask have nothing to act on. While another tool's live preview (Levels, Color, Free Transform) is still uncommitted on the layer, Invert does nothing rather than discard that preview; switching tools commits it.

Implementation:

- `src/tools/invert.ts:34`
- `src/tools/invert.ts:46`
- `src/tools/toolProcessors.ts:286`
- `src/hooks/useInvertLayer.ts:29`
- `src/components/Common/AdjustmentShortcuts.tsx:20`
- `src/components/DesktopHeader/DesktopHeader.tsx:258`
- `toolbar-mapping.ts:247`

Sources:

- <https://helpx.adobe.com/ca/photoshop/using/applying-special-color-effects-images.html>
- <https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html>
- <https://community.adobe.com/questions-712/where-is-the-invert-command-1172919>
- <https://www.adobe.com/products/photoshop/invert-mask.html>

---

### Curves — the Image > Adjustments command, not a Tools panel Tool

`curves`

Photoshop's Curves remaps tones through a draggable curve for the whole image or for one colour channel at a time.

Curves is the fine-grained tonal and colour correction: instead of three Levels sliders it gives a curve whose horizontal axis is the input value and whose vertical axis is the output value, and any number of points can be placed on it. Dragging a point up lightens that tonal range and dragging it down darkens it, and the points stay anchored until they are moved, so one tonal area can be changed while the others are left alone. The curve can be edited for the composite RGB image or for the red, green or blue channel separately, which is how a colour cast is removed or a toned look is built. Chosen from Image > Adjustments it changes the layer's pixels directly; the non-destructive route is a Curves adjustment layer.

**Options bar**

| Control                  | Photoshop                                                                                                                                                                                                                                                                                                                                   | In this app                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Channel                  | Menu that chooses which curve is shown and edited: the composite RGB curve, or the Red, Green or Blue channel.                                                                                                                                                                                                                              | `present` — `src/components/ToolbarsRight/Curves/Curves.tsx:24`     |
| Curve                    | The plot itself: click to add a point, drag to move it, and delete a point to remove it. THIS APP DIVERGES: at most 16 points per curve, the end points move vertically only, and the curve is a monotone cubic spline, which cannot overshoot between points. Whether Photoshop interpolates with the same spline is not established here. | `partial` — `src/components/ToolbarsRight/Curves/CurveEditor.tsx:1` |
| Preset                   | Menu of saved and predefined curve sets. THIS APP DIVERGES: no preset menu and no way to save a curve.                                                                                                                                                                                                                                      | `missing`                                                           |
| Auto                     | Applies an automatic correction using the current Auto Color Correction Options. THIS APP DIVERGES: no Auto button.                                                                                                                                                                                                                         | `missing`                                                           |
| On-image adjustment tool | Drag in the image to move the curve at the tone under the cursor. THIS APP DIVERGES: not implemented.                                                                                                                                                                                                                                       | `missing`                                                           |
| Eyedroppers              | Set the black point, grey point and white point from a pixel in the image. THIS APP DIVERGES: not implemented.                                                                                                                                                                                                                              | `missing`                                                           |
| Show Clipping            | Shows which pixels the black and white points would clip. THIS APP DIVERGES: not implemented.                                                                                                                                                                                                                                               | `missing`                                                           |
| Preview                  | Shows the adjustment on the image while the dialog is open. THIS APP DIVERGES: no live preview; the adjustment is computed once, when Apply is pressed.                                                                                                                                                                                     | `missing`                                                           |

**Shortcuts**

- `Cmd+M` — Open the Curves dialog from Image > Adjustments. THIS APP DIVERGES: not bound here; Curves is reached from the menu only.

**In this app:** `partial` — Curves is a destructive command here, as Image > Adjustments > Curves is in Photoshop: Apply commits one raster history state to the active layer and clips to the active selection, with a feathered or anti-aliased edge blended by its selection coverage. There is no adjustment layer, so a Curves adjustment cannot be re-edited afterwards. The tool is partial rather than implemented because the dialog around the curve is mostly absent (see the options above) and because the combination order of the composite and channel curves is an unverified assumption: the app runs the composite curve first and each channel curve second, on the strength of one community answer about Photoshop, with no Adobe statement found, and another editor runs them the other way round. The curves work on 8-bit sRGB values; there is no 16-bit or HDR path. Alpha is left as it is. The command refuses the bedrock layer, as Invert does, and does nothing while another tool's live preview is uncommitted on the layer. Provenance: when this entry was written Adobe's Curves page was retrieved but only its navigation came back, not the article body, so the option names above rest on the earlier Adobe manual page and on a third-party shortcut list, and they have not been checked against the current article.

Implementation:

- `src/tools/curves.ts:33`
- `src/util/curves-adjust.ts:84`
- `src/tools/toolProcessors.ts:314`
- `src/hooks/useApplyCurves.ts:21`
- `src/components/ToolbarsRight/Curves/Curves.tsx:24`
- `src/components/DesktopHeader/DesktopHeader.tsx:133`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/adjust-color/color-corrections/adjust-color-and-tone-with-curves.html>
- <https://www.manualsdir.com/manuals/753896/adobe-photoshop-cs4.html?page=178>
- <https://jkost.com/blog/2019/10/working-with-the-curves-in-photoshop.html>
- <https://www.uniquephoto.com/community/qa/how-do-the-rgb-and-individual-channel-curves-interact-in-a-single-photoshop-curves-adjustment>

---

### Black & White — the Image > Adjustments command, not a Tools panel Tool

`color`

Photoshop's Black & White converts a color image to monochrome with six hue-sextant sliders, optionally tinted with a tone color.

Black & White is not a desaturation — it is a weighted mix, and the six sliders are the weights. Each of the six sextants of the color wheel, Reds, Yellows, Greens, Cyans, Blues and Magentas, gets its own control over how bright that family of hues becomes in the result, so a landscape can have a dark sky and a bright sky in the same conversion, and skin can be lifted without touching the greens. Every slider starts at a value that reproduces a conventional conversion — Photoshop opens the adjustment having already applied "a default grayscale conversion to your image" — and dragging one away from that value is the whole technique. Ticking Tint lays a uniform tone color over the monochrome so it reads as toned rather than neutral, which is how a sepia or a split-tone is made from a color original without going back to it.

**Options bar**

| Control                  | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | In this app                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Preset                   | Menu of predefined grayscale mixes and of any mix the user has saved, with Save Black & White Preset alongside it. THIS APP DIVERGES: No preset menu for Black & White mixes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `missing`                                                       |
| On-image adjustment icon | The Targeted Adjustment tool, sitting directly under the Preset option at the top of the panel. Adobe states the gesture as a drag of the icon itself: "Select and drag On-image adjustment icon onto the image to adjust tones." It moves the sextant slider for whichever family of hues dominates the pixels under the cursor, and that one slider moves every area containing those hues rather than a mark you place. THIS APP DIVERGES: No targeted adjustment tool.                                                                                                                                                                                                                  | `missing`                                                       |
| Auto                     | Sets a grayscale mix based on the values in the image itself — Adobe's own words are "Set a grayscale mix based on your image's color values" — so it reads the layer rather than asking you to weight six families by hand. THIS APP DIVERGES: No Auto button for automatic grayscale mix.                                                                                                                                                                                                                                                                                                                                                                                                 | `missing`                                                       |
| Tint                     | Checkbox that lays a uniform tone color over the monochrome result, which is what turns a neutral conversion into a toned or sepia one. THIS APP DIVERGES: No Tint checkbox.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `missing`                                                       |
| Tint Color               | The color swatch beside the Tint checkbox. Choosing it opens the Color Picker, and the tone applied is called Tint Color. THIS APP DIVERGES: No tint color swatch/picker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `missing`                                                       |
| Color sliders            | Six sliders, one per sextant of the color wheel, in the order Reds, Yellows, Greens, Cyans, Blues, Magentas. Each sets how bright that family of hues renders in the monochrome. Adobe's own page names the block and nothing inside it — "Color sliders: Drag sliders to adjust gray tones for specific colors" — so both the six family names and their order are third-party, as are their resting values: the default of 40, 60, 40, 60, 20 and 80 is documented, but the pages that print it print only the first three, "Reds set to 40%, Yellows set to 60%, and so on". THIS APP DIVERGES: No Reds, Yellows, Greens, Cyans, Blues, Magentas sliders. No per-hue weighting anywhere. | `missing`                                                       |
| Reset                    | The reset icon that returns the sliders to their default values, and more generally the panel control that returns the adjustment to its original settings. THIS APP DIVERGES: Reset button resets Grayscale/Sepia/Saturation, not Black & White sextant sliders. Disabled unless uncommitted preview is live; restores panel's own defaults rather than sextant defaults.                                                                                                                                                                                                                                                                                                                  | `partial` — `src/components/ToolbarsRight/Colors/Color.tsx:185` |

**Shortcuts**

- `Shift+Cmd+Opt+B` — Open the Black & White command. Printed by Adobe's shipped shortcut sheet as "Black & White... Opt+Shift+Cmd+B" on macOS, and Ctrl+Alt+Shift+B on Windows; the app binds no shortcut for it.

**In this app:** `partial` — FUNDAMENTAL MISMATCH: Black & White is an Image > Adjustments command, or an adjustment layer — not a toolbar tool — so it has no rail entry, and the app reaches the same three CSS filters from Image > Adjustments > Desaturate, which is the Adobe command the bar's grayscale slider actually computes. That name is a bounded divergence rather than a match: sepia and saturation are controls Desaturate does not have. Adobe's Photo Filter is a separate command in the same submenu and it is a disabled item, because it is a lens filter with a Density slider and a Preserve Luminosity option and this bar reproduces none of those. No control of Photoshop's seven is reproduced, and the three sliders that are rendered are not Black & White controls: there is no sextant weighting anywhere in the app, so no per-hue decision can be made and the conversion is a flat luminance desaturation rather than a mix. The one control whose name the app shares is Reset, and it does not behave as Photoshop's does: it is disabled unless an uncommitted preview is live, and it restores that panel's own defaults rather than the sextant defaults, so a committed conversion can only be undone. The grayscale slider is the nearest thing to the whole panel and it is the one control that cannot stand in for it, because a hue-weighted mix and a luminance average differ the moment any of the six families is pushed. Sepia is not the Tint checkbox either: Tint lays a uniform tone color over a conversion whose mix you still control, and applying sepia is a second filter stage that tints the whole image rather than replacing its channel weights, so the two can be combined and the result is not the same look. Saturation belongs to no part of Black & White; it is a Hue/Saturation control, and the fact that this app has one is a leftover from the identity question this tool's shape was chosen to answer. Presets, Auto, Tint, Tint Color, the on-image adjustment icon and the six sliders are all absent. As with Levels, the engine is CSS filters (grayscale, sepia, saturate) not a per-hue mixer.

Implementation:

- `src/components/ToolbarsRight/Colors/Color.tsx:134`
- `src/components/ToolbarsRight/Colors/Color.tsx:110`
- `src/tools/colors.ts:12`
- `src/tools/functions.ts:60`
- `src/tools/settings.ts:55`
- `src/tools/toolProcessors.ts:127`
- `src/contexts/useLayer.ts:571`
- `src/contexts/useLayer.ts:348`
- `src/contexts/history-replay.ts:352`
- `src/contexts/layer-renderer.ts:16`
- `src/contexts/materialization.ts:78`
- `src/test/setup.ts:320`
- `toolbar-mapping.ts:189`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/adjust-color/color-effects-techniques/convert-a-color-image-to-black-and-white.html>
- <https://helpx.adobe.com/photoshop/using/color-adjustments.html>
- <https://helpx.adobe.com/photoshop/using/color-monochrome-adjustments-using-channels.html>
- <https://www.photoshopessentials.com/photo-editing/black-and-white-cs3>
- <https://www.photoshopessentials.com/photo-editing/converting-color-photos-to-black-and-white-in-photoshop>
- <https://www.photoshopessentials.com/photo-effects/easy-selective-color-effect-with-photoshop>
- <https://photoshoptrainingchannel.com/black-white-photos-photoshop/>
- <https://glensmith.co.uk/photoshop/tools>
- <https://www.photoshopessentials.com/basics/photoshop-tools-toolbar-overview>
- <https://training-nyc.com/legacy/photoshop_cs6_all_keyboard_shortcuts_sheet.pdf>

---

## Eyedropper and draw

Long-form research, provenance and unverified claims: [`src/tools/descriptions/eyedropper-draw.notes.md`](../src/tools/descriptions/eyedropper-draw.notes.md).

### Eyedropper Tool

`eyedropper` · **I**

Samples a color from the composited canvas while clicking or dragging and writes it to the foreground or background swatch; no history entry.

The Eyedropper reads a color from the composited workspace canvas and sets it as the foreground color (click or drag) or background color (Alt/Option-click or drag). The sampled color is not added to the Swatches panel in this app. Sample Size sets the averaging footprint: Point Sample reads the exact center pixel, and 3×3 through 101×101 Average read the arithmetic mean of an odd-sided square clipped at the document frame. Holding Alt/Option from any painting tool temporarily activates the Eyedropper at its current Sample Size, sampling to the foreground color.

**Options bar**

| Control            | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | In this app                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Sample Size        | Sets the sampling footprint. Adobe enumerates seven entries: Point Sample (1×1), 3 by 3 Average, 5 by 5 Average, 11 by 11 Average, 31 by 31 Average, 51 by 51 Average, 101 by 101 Average. No Median entries. The menu order and labels match Adobe. The app seeds Point Sample. The footprint is an odd-sided square centred on the click, clipped at the document frame rather than shifted inward, reduced by an arithmetic mean with per-channel rounding.                                                                                                                                                                           | `present` — `src/components/ToolbarsRight/Eyedropper/Eyedropper.tsx:22` |
| Sample             | Chooses which layers a sample is read from: All Layers, Current Layer, Current & Below, All Layers No Adjustments, Current and Below No Adjustments. Adobe enumerates that menu and states no default. Earlier versions expressed this as a Sample All Layers checkbox. The app renders no control for it. The `sampleAllLayers` field persists in settings (seeded `false` at `src/tools/settings.ts:265`), no control writes it, and a click that finds it `true` refuses loudly with `eyedropper-sample-all-layers-unsupported` rather than silently sampling the composite. The tool always samples the composited workspace canvas. | `missing`                                                               |
| Show Sampling Ring | When enabled, a ring appears around the eyedropper cursor showing the newly sampled color (top half) against the current foreground color (bottom half), surrounded by neutral gray to offset surrounding color influence. Requires OpenGL. The app does not render this control.                                                                                                                                                                                                                                                                                                                                                        | `missing`                                                               |

**Modifiers**

- **Alt** — Sets the sampled color as the background color instead of the foreground color. In this app the modifier works on pointer-down and while dragging or at pointer-up.

**Shortcuts**

- `I` — Selects the Eyedropper. Holding I temporarily switches to it (spring-loaded) while another tool is active.
- `Shift+I` — Cycles the tools that share the letter: Eyedropper, Color Sampler, Ruler, Note and Count. The app cycles its three implemented members (Eyedropper, Color Sampler and Ruler); Note and Count are absent.

**In this app:** `partial` — The app implements the tool without a processor: it is a member of `PIXEL_FREE_TOOLS`, so it rasterizes nothing, has no `commit` kind, and its `toolsMap` entry carries only an icon and an options bar. Pointer-down starts the gesture, pointer-move and pointer-up update the swatch while dragging, and no history entry is created (the same no-history class as sampling and other view-only state changes). Two behaviors diverge from Photoshop: (1) Sample All Layers: no control renders; `sampleAllLayers` persists in settings but no control writes it, and `true` triggers a loud refusal (`eyedropper-sample-all-layers-unsupported`). (2) Swatches panel: the sampled color is not added to a Swatches panel (the app has no Swatches panel). The composited read uses the workspace canvas (all visible layers), not the active layer alone. Alpha is dropped because the foreground/background controls are `<input type="color">` elements that cannot express alpha. A click outside the frame dispatches nothing.

Implementation:

- `src/components/Main/EyedropperToolArea.tsx:59`
- `src/components/Main/EyedropperToolArea.tsx:102`
- `src/components/Main/EyedropperToolArea.tsx:133`
- `src/components/ToolbarsRight/Eyedropper/Eyedropper.tsx:22`
- `src/tools/eyedropper.ts:7`
- `src/tools/eyedropper.ts:34`
- `src/tools/toolProcessors.ts:82`
- `src/tools/toolsMap.ts:148`
- `toolbar-mapping.ts:64`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/eyedropper-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/adjust-color/choose-colors/set-foreground-and-background-colors.html>
- <https://helpx.adobe.com/photoshop/using/viewing-histograms-pixel-values.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/spring-loaded-shortcuts.html>

---

### Color Sampler Tool

`color-sampler`

Places up to four numbered markers with RGB/hex readouts. Drag to move; Alt-click or drag off-canvas to delete. Clear removes all markers.

The Color Sampler places persistent markers that report color values at fixed document locations. Up to four markers can exist simultaneously (Adobe documents four; some third-party observations say ten — the conflict is recorded in `src/tools/colorSampler.ts`). Click places a marker; dragging a marker moves it; dragging a marker outside the document frame deletes it; Alt-clicking a marker deletes it (the scissors cursor is not drawn — the app has no cursor registry). The Clear button removes all markers at once and is disabled when none exist. Sample Size sets the averaging footprint identically to the Eyedropper. The `Sample` dropdown (All Layers / Current Layer / Current & Below / No Adjustments variants) is not rendered; the app always reads the composited canvas. The `Change the display of the sample values` color-space switcher is not rendered (the app has no Info panel). Markers persist in a module store (`color-sampler-store.ts`), not in `StoreContext`, because a measurement is not a document fact. Readouts are frozen at placement — they do not track edits — because the app has no invalidation seam for pixel changes; a live readout would go stale on every edit. Readouts report RGB channels and hex only; no Lab, XYZ, or CMYK conversion exists.

**Options bar**

| Control                                 | Photoshop                                                                                                                                                                                                                                                                                                                               | In this app                                                                  |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Sample Size                             | Sets the footprint each marker reads, identical to the Eyedropper: Point Sample (1×1), 3 by 3 Average, 5 by 5 Average, 11 by 11 Average, 31 by 31 Average, 51 by 51 Average, 101 by 101 Average. The app renders all seven with Adobe labels and seeds Point Sample. The block is clipped at the frame edge rather than shifted inward. | `present` — `src/components/ToolbarsRight/ColorSampler/ColorSampler.tsx:64`  |
| Clear                                   | Removes every sampler at once. The button is disabled while no sampler exists. Implemented in `ColorSamplerToolArea` via `removeColorSampler` on the store.                                                                                                                                                                             | `present` — `src/components/ToolbarsRight/ColorSampler/ColorSampler.tsx:108` |
| Sample                                  | Photoshop's layer-source dropdown — All Layers, Current Layer, Current & Below and the No Adjustments variants. The app renders no control for it and reads the composited canvas for every marker (the Eyedropper's `All Layers` end). Recorded rather than omitted so the gap is visible.                                             | `missing`                                                                    |
| Change the display of the sample values | The per-marker colour-space switcher. Adobe documents its function in the Info panel; no source for the options-bar label itself. The app has no Info panel, so it renders no switcher and reports RGB and hex only, both direct readings of the sampled pixel.                                                                         | `missing`                                                                    |

**Modifiers**

- **Alt** — Deletes the marker under the pointer. The scissors cursor is not drawn (the app has no cursor registry), but the gesture is implemented. Checked on pointer-down before drag so a deletion takes precedence over a move.
- **Shift** — With the Eyedropper selected, Shift-click places a sampler and Shift+Alt-click deletes one. Both gestures live in `EyedropperToolArea` because `ColorSamplerToolArea` is not mounted while the Eyedropper holds the tile.

**Shortcuts**

- `I` — Selects Eyedropper if no member of the Eyedropper/Color Sampler/Ruler group is selected; otherwise keeps the current group member.
- `Shift+I` — Cycles the tools that share the letter: Eyedropper, Color Sampler, Ruler, Note and Count. The app cycles its three implemented members (Eyedropper, Color Sampler and Ruler); Note and Count are absent.

**In this app:** `partial` — The tool is a pixel-free tool — it has no entry in `toolProcessors.ts` and dispatches nothing. Adobe's one-line summary is a readout ("displays color values for up to four areas"), so placing a marker changes no pixel, creates no history state, and needs no durable operation. Six behaviors diverge from Photoshop: (1) Cap is four (Adobe docs say four; Julieanne Kost and two third-party observations say ten — recorded in `colorSampler.ts`). (2) Refusal at cap is loud, not a silent replacement — no source describes Photoshop replacing the oldest marker. (3) Readouts are RGB and hex only, frozen at placement (no Info panel, no invalidation seam). (4) `Sample` dropdown absent; always reads composite. (5) `Change display` absent; no color-space switcher. (6) Scissors cursor absent; no cursor registry. The marker glyph is a crosshair (drawn dark then light for contrast over any background); Adobe sources disagree on the glyph (crosshair vs target icon) and no Adobe sentence describes it. The hit radius for grab/delete is 8 document pixels (`COLOR_SAMPLER_HIT_RADIUS`), an app decision; Adobe states the gesture but publishes no tolerance. A document resize drops all samplers (`syncColorSamplerFrameSize`).

Implementation:

- `src/components/Main/ColorSamplerToolArea.tsx:166`
- `src/components/Main/ColorSamplerToolArea.tsx:210`
- `src/components/Main/ColorSamplerToolArea.tsx:152`
- `src/components/Main/ColorSamplerToolArea.tsx:51`
- `src/components/Main/EyedropperToolArea.tsx:114`
- `src/components/ToolbarsRight/ColorSampler/ColorSampler.tsx:49`
- `src/components/ToolbarsRight/ColorSampler/ColorSampler.tsx:64`
- `src/tools/colorSampler.ts:137`
- `src/tools/colorSampler.ts:68`
- `src/tools/color-sampler-store.ts:69`
- `src/tools/toolProcessors.ts:110`
- `src/tools/toolsMap.ts:154`
- `toolbar-mapping.ts:81`

Sources:

- <https://helpx.adobe.com/photoshop/using/viewing-histograms-pixel-values.html>
- <https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/fill-objects-selections-layers/painting-tools-overview.html>
- <https://helpx.adobe.com/photoshop/using/image-information.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/eyedropper-tool.html>
- <https://helpx.adobe.com/photoshop/using/show-or-hide-non-printing.html>
- <https://developer.adobe.com/photoshop/uxp/ps_reference/classes/colorsampler>
- <https://jkost.com/blog/2018/03/the-eyedropper-color-samplers-and-info-panel-in-photoshop-cc.html>

---

### Ruler Tool

`ruler`

Measures position, distance and angle with a nonprinting line; Shift constrains to 45°. Alt-drag an endpoint to add a protractor leg.

The Ruler measures distances and angles on the canvas without changing pixels. Drag a line from one point to another; the options bar reports the starting location (X, Y), horizontal and vertical distances (W, H), angle relative to the axis (A), and total length (D1). The line is a nonprinting overlay — it creates no history state, cannot be undone, and disappears when dragged out of the frame or cleared. Shift constrains the drag to 45° increments. Alt-drag (Option-drag on macOS) from within 8 document pixels of either endpoint pulls a second leg (D2) turning the measurement into a protractor; the angle (A) then reads the angle between the two legs. The double-click alternative ("double-click the line and drag") is not implemented because Adobe does not specify which end pivots. The measurement scale (Image > Analysis > Set Measurement Scale) is not implemented — the app has no Analysis menu. There is no Info panel; the options bar is the only surface for readouts. The ruler line survives a tool switch (Adobe: "If your document has an existing measuring line, selecting the Ruler tool causes it to be displayed").

**Options bar**

| Control               | Photoshop                                                                                                                                                                                                          | In this app                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| X, Y                  | The starting location of the measurement (the pointer-down point). The app reads the pointer-down point directly, so a drag that ends up and to the left of where it started reports the start it was given.       | `present` — `src/components/ToolbarsRight/Ruler/Ruler.tsx:42` |
| W, H                  | The horizontal and vertical distances traveled from the x and y axes. Both are unsigned magnitudes in the app (a drag up-left reports the same W, H as down-right); Adobe prints them as unsigned distances too.   | `present` — `src/components/ToolbarsRight/Ruler/Ruler.tsx:44` |
| A                     | The angle measured relative to the axis, in degrees. Exempt from document units per Adobe. With a protractor present, the bar re-reads A as the angle between the two legs (Adobe's own reuse of the same letter). | `present` — `src/components/ToolbarsRight/Ruler/Ruler.tsx:46` |
| D1                    | The total length traveled, reported in document pixels (the app has no Units & Rulers preference). A measurement scale would rescale this number, not the geometry.                                                | `partial` — `src/components/ToolbarsRight/Ruler/Ruler.tsx:47` |
| D2                    | The second leg of a protractor. Present only after an Alt-drag has pulled a leg from an existing line; absent before that, not reported as zero.                                                                   | `present` — `src/components/ToolbarsRight/Ruler/Ruler.tsx:50` |
| Clear                 | Removes the measuring line. Adobe describes two ways: drag it outside the image area, or press Clear. The app implements both; the button is disabled while no line exists.                                        | `present` — `src/components/ToolbarsRight/Ruler/Ruler.tsx:64` |
| Use Measurement Scale | A checkbox Adobe's Ruler page does not document and this app does not render. The scale itself is an Image > Analysis menu command; the app has no Analysis submenu. Recorded so the gap is visible.               | `missing`                                                     |

**Modifiers**

- **Shift** — Constrains the measuring line to 45-degree increments — the drag is rotated onto the nearest multiple of 45° while keeping its length and direction of travel.
- **Alt** — Pulls a second leg out of an existing measuring line (protractor). The drag must start within 8 document pixels of either end (`RULER_ENDPOINT_HIT_RADIUS`), an app decision; Adobe states the gesture but not the radius. Without a radius, every Alt-drag anywhere would be a protractor.

**Shortcuts**

- `I` — Selects Eyedropper if no member of the Eyedropper/Color Sampler/Ruler group is selected; otherwise keeps the current group member.
- `Shift+I` — Cycles the tools that share the letter: Eyedropper, Color Sampler, Ruler, Note and Count. The app cycles its three implemented members (Eyedropper, Color Sampler and Ruler); Note and Count are absent.

**In this app:** `partial` — The tool is a pixel-free tool (`PIXEL_FREE_TOOLS`), so it has no entry in `toolProcessors.ts` and dispatches nothing — no history, no durable operation. Adobe calls the line "nonprinting" and gives its removals as drag-out or Clear, neither of which is an undo. Four behaviors diverge from Photoshop: (1) Protractor has one of Adobe's two gestures: Alt-drag is implemented; double-click-and-drag is not (Adobe does not specify which end pivots). (2) Measurement scale is missing with its `Image > Analysis` menu. (3) No Info panel; options bar is the only readout surface (Adobe names both). (4) Endpoint tolerance for protractor is 8 document pixels (`RULER_ENDPOINT_HIT_RADIUS`), an app decision; Adobe states the gesture but no radius. The line survives a tool switch and lives in a module store (`ruler-measurement-store.ts`), not `StoreContext`. The rule is drawn at 1 CSS px at every contain fit (`RULE_WIDTH_CSS`), dark edge then light face for contrast over any background. `isInsideFrame` uses `<=` on the frame bounds so a line exactly on the edge is kept.

Implementation:

- `src/components/Main/RulerToolArea.tsx:203`
- `src/components/Main/RulerToolArea.tsx:237`
- `src/components/Main/RulerToolArea.tsx:246`
- `src/components/Main/RulerToolArea.tsx:118`
- `src/components/ToolbarsRight/Ruler/Ruler.tsx:31`
- `src/tools/ruler.ts:120`
- `src/tools/ruler.ts:77`
- `src/tools/ruler-measurement-store.ts:44`
- `src/tools/toolProcessors.ts:103`
- `src/tools/toolsMap.ts:153`
- `toolbar-mapping.ts:79`

Sources:

- <https://helpx.adobe.com/photoshop/using/positioning-ruler-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/spring-loaded-shortcuts.html>
- <https://helpx.adobe.com/photoshop/using/default-keyboard-shortcuts.html>
- <https://helpx.adobe.com/photoshop/using/viewing-images.html>

---

### Draw Tool

`draw`

Photoshop's name for it is **No Photoshop tool — this app's own tool (nearest Photoshop: Brush tool)**.

This app's own freehand stroke tool (OVR-2 override): a drag becomes a new layer of ink, drawn with Pen, Dashed Pen, or Spray renderers.

Draw is the app-only OVR-2 override: Photoshop has no Draw tool, but this app deliberately keeps one. This bar documents its local behavior rather than claiming Photoshop parity. A drag accumulates pointer samples into a stroke; the stroke is drawn in the foreground color; the finished stroke is committed as a new layer (each mark is a separately undoable, separately deletable object). A Pen Type dropdown picks one of three renderers — Pen (solid round-capped stroke), Dashed Pen (dashed stroke with configurable Dash and Gap), Spray (soft radial gradients with Flow controlling deposit rate). Size, Opacity, and Spray Flow shape all three; Dash and Gap are Dashed Pen only. A live preview at the end of the bar draws the current settings. A user coming from Photoshop should reach for the Brush tool for the solid stroke. This app has no dedicated Airbrush toggle; Spray Flow builds deposits while the pointer is held. There is no Photoshop equivalent to a dashed freehand ink stroke. No keyboard shortcut is declared (OVR-2); the tool is reachable by pointer only.

**Options bar**

| Control             | Photoshop                                                                                                                                                                                                                                                            | In this app                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Brush Preset picker | Opens the brush tip chooser, and lets the current preset's Size and Hardness be changed without reopening the Brush panel. The app has no brush tips, so there is no picker and no hardness.                                                                         | `missing`                                                    |
| Size                | The diameter of the brush tip, in pixels. Photoshop's Size runs from 1 to 5000 px; the app's slider runs from 0.5 to 500 in steps of 0.5.                                                                                                                            | `partial` — `src/components/ToolbarsRight/Draw/Draw.tsx:172` |
| Mode                | The blend mode the stroke's paint composites with. Default: Normal. Declared on args but no Draw-bar control writes it; the value is always absent.                                                                                                                  | `missing`                                                    |
| Opacity             | The transparency of the color applied. As a stroke passes over an area the color does not exceed this level until the button is released; a further stroke adds more. Adobe states no default; the app seeds 90% for Pen and Dashed Pen, 50% for Spray.              | `partial` — `src/components/ToolbarsRight/Draw/Draw.tsx:234` |
| Flow                | The rate at which spray deposits build while the pointer is held, independently of Opacity. The app exposes a 1–100% Flow slider for Spray only; one tap remains visible at any Flow. Adobe states no default for it.                                                | `partial` — `src/components/ToolbarsRight/Draw/Draw.tsx:257` |
| Airbrush            | A toggle that keeps the brush laying down color while the pointer is held still. The Draw bar has no dedicated Airbrush toggle; its Spray Flow control does build deposits during a stationary hold, but Spray is selected from the Pen Type dropdown.               | `missing`                                                    |
| Smoothing           | How much intelligent smoothing is applied to the stroke, 0 to 100. Adobe names the Brush, Pencil, Mixer Brush and Eraser as the tools it applies to. The app declares `smoothing` on the draw args but no Draw-bar control writes it, so the value is always absent. | `missing`                                                    |
| Pen Type            | App-only dropdown with three renderers: Pen (solid round-capped), Dashed Pen (dashed with Dash/Gap), Spray (soft radial gradients). Not a Photoshop control.                                                                                                         | `present` — `src/components/ToolbarsRight/Draw/Draw.tsx:140` |
| Dash                | Dashed Pen only: the length of each dash in pixels. No Photoshop counterpart.                                                                                                                                                                                        | `present` — `src/components/ToolbarsRight/Draw/Draw.tsx:188` |
| Gap                 | Dashed Pen only: the gap between dashes in pixels. No Photoshop counterpart.                                                                                                                                                                                         | `present` — `src/components/ToolbarsRight/Draw/Draw.tsx:201` |

**In this app:** `implemented` — No Photoshop provenance is claimed and none is invented: the Tools panel has no freehand-annotation or pen-stroke tool, and this app's Draw tile sits in the tonal group where Photoshop has no tool at all (OVR-2). The nearest Photoshop tools are the Pen tool family (path work) and the Brush (freehand paint). The `shortcut` field on a toolbar entry is display-only and binds nothing; its only consumers are the tile tooltip and the `<kbd>` in the flyout. Key bindings live in a separate hand-written table. This tool declares no shortcut. Adobe's published default-keyboard-shortcut reference gives no letter for a Draw tool, so there is no Adobe binding this app is surrendering; the letters are occupied by this app's own keymap — `W`/`Shift+W` select Object Selection, `B`/`Shift+B` select the Brush group — so there is no free key to declare. It was previously badged `B`, which was wrong twice: `B` belongs to the Brush in Photoshop, and in this app `B` is bound to the brush group with `Shift+B` cycling it, so pressing `B` selected the Brush and could never select this tool. The badge is gone rather than reassigned because a declared shortcut the app does not implement is a falsehood the rail prints. Photoshop's spring-loaded switch is also absent: no key selects this tool, so holding a letter cannot reach it either. The `Mode` and `Smoothing` fields are declared on args but unreachable from this bar — no draw control writes either, the default args set neither, and a draw stroke's layer is forced to Normal by the blend-mode gate that admits only the paint tools. Three of the Brush bar's controls diverge rather than match: Size capped at 500 vs 5000, Opacity seeded per-pen vs 100%, and no Flow on Pen/Dashed Pen (Spray Flow is a different control). Each stroke commits via `createLayerFromTool` (new layer), unlike Photoshop's Brush which paints into the active layer.

Implementation:

- `src/components/ToolbarsRight/Draw/Draw.tsx:20`
- `src/components/Main/DrawToolArea.tsx:112`
- `src/util/draw.ts:216`
- `src/tools/draw.ts:6`
- `src/tools/toolProcessors.ts:153`
- `src/tools/settings.ts:53`
- `toolbar-mapping.ts:116`

Sources:

- <https://helpx.adobe.com/photoshop/using/painting-tools.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/create-smoother-more-polished-brush-strokes-with-stroke-smoothing.html>
- <https://helpx.adobe.com/ee/photoshop/how-to/color-management-basics.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/spring-loaded-shortcuts.html>
- <https://helpx.adobe.com/photoshop/using/default-keyboard-shortcuts.html>

---

## View and navigation

Long-form research, provenance and unverified claims: [`src/tools/descriptions/view.notes.md`](../src/tools/descriptions/view.notes.md).

### Hand Tool

`hand` · **H**

Pans the canvas; double-click or Fit On Screen restores contain-fit. No flick momentum, Pan All Windows or Overscroll.

The Hand tool moves the viewport over an image that is larger than the window. It changes only the presentation of the canvas, so panning never creates a History entry or changes exported pixels. Hold Space while another non-Type tool is active for Photoshop's temporary Hand behavior. Double-clicking the Hand surface resets the view to the default centered contain-fit (Fit On Screen). The app also provides a 100% button that centers the image at one image pixel per physical display pixel, accounting for display density.

**Options bar**

| Control            | Photoshop                                                                                                                                                                                                                             | In this app                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Fit On Screen      | Restores the default centered view so the whole image fits the workspace (contain-fit). Implemented as a button that resets pan, zoom and rotation to `DEFAULT_VIEW_STATE` while keeping the Scrubby Zoom and Pixel Grid preferences. | `present` — `src/components/ToolbarsRight/View/View.tsx:32` |
| 100%               | Returns the view to a centered 100% scale without rotating the document. At 100%, one image pixel maps to one monitor pixel (accounting for device pixel ratio). Implemented as a button that sets zoom to the 1:1 magnification.     | `present` — `src/components/ToolbarsRight/View/View.tsx:38` |
| Zoom level display | The app adds a live percentage readout and +/- step buttons to the Hand bar; Photoshop places its zoom controls on the Zoom tool bar rather than this Hand-bar control.                                                               | `partial` — `src/components/ToolbarsRight/View/View.tsx:77` |

**Modifiers**

- **Space** — Temporarily pans with the Hand tool while another non-Type tool is active (spring-loaded). Implemented globally in `AppKeyboardShortcuts.tsx`.

**Shortcuts**

- `H` — Selects the Hand tool.
- `Space (hold)` — Spring-loaded Hand tool from any non-Type tool. Implemented globally.
- `Double-click` — Resets view to Fit On Screen (contain-fit). Implemented on the Hand surface.

**In this app:** `implemented` — Panning is transient and is not sent through the processor or history paths. The view state (`panX`, `panY`, `zoom`, `rotation`, `fitScaleCompensation`, `minimumZoomOverride`) lives in `StoreContext` and is updated directly by the tool area and options bar. Flick momentum, Pan All Windows, and the Overscroll preference are not implemented. The Hand bar includes zoom step buttons (+/-) and a live zoom readout that Photoshop's Hand bar does not have (Photoshop puts zoom controls on the Zoom tool's bar). The 100% button on the Hand bar centers at 1:1 magnification; the Fit On Screen button restores the contain-fit. The lower bound follows document size so the shorter edge reaches one physical display pixel — an aspect-ratio interpretation of Adobe's documented one-pixel minimum. Animated zoom, marquee zoom, and wheel preferences are not implemented.

Implementation:

- `src/components/Main/ViewToolArea.tsx:95`
- `src/contexts/view-state.ts:29`
- `src/components/Main/Main.tsx:453`
- `src/components/ToolbarsRight/View/View.tsx:55`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/hand-tool.html>
- <https://helpx.adobe.com/photoshop/using/touch-gestures.html>

---

### Rotate View Tool

`rotate-view`

Rotates the canvas view; Shift snaps to 15°. Esc, Reset View or double-click returns to 0°. No compass, GPU checks or Rotate All Windows.

The Rotate View tool turns the displayed canvas so a retoucher can work at a comfortable angle. The image data remains unchanged and the rotation is not recorded in History. Drag around the workspace centre to rotate; the rotation angle is measured from the viewport center. Press Escape or click Reset View to return to zero degrees. Double-click the tool surface also resets. The options bar provides a numeric angle input (-180 to 180) and a Reset View button.

**Options bar**

| Control        | Photoshop                                                                                                                                                                                    | In this app                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Rotation Angle | Sets the displayed angle from -180 to 180 degrees. A numeric input with `step="any"`. The value is normalized to (-180, 180] with -180 mapped to 180. Implemented in `RotateView` component. | `present` — `src/components/ToolbarsRight/View/View.tsx:185` |
| Reset View     | Returns the displayed rotation to zero without changing pixels. Implemented as a button that sets `rotation: 0`.                                                                             | `present` — `src/components/ToolbarsRight/View/View.tsx:195` |

**Modifiers**

- **Shift** — Snaps a rotate drag to 15° increments. Implemented: `event.shiftKey ? Math.round(rotation / 15) * 15 : rotation`.

**Shortcuts**

- `R` — Selects the Rotate View tool.
- `Shift+H` — Cycles between the Hand and Rotate View tools. Implemented in `AppKeyboardShortcuts.tsx`.
- `Esc` — Resets the view angle to zero while Rotate View is active. Implemented in `ViewToolArea` (double-click also resets).
- `Double-click` — Resets the view angle to zero. Implemented on the Rotate View surface.

**In this app:** `implemented` — Rotation is a CSS presentation transform (`transform: rotate(${rotation}deg)`) applied to the workspace canvas and remains outside document history. The rotation is measured from the viewport center, not the document center. The angle is normalized to the range (-180, 180] with -180 mapped to 180. Graphics-processor capability checks, a compass overlay, and Rotate All Windows are not implemented. The Shift constraint (15° increments) applies during the drag gesture, not to the numeric input. The tool surface cursor is `cursor-grab` when idle, `cursor-grabbing` when dragging.

Implementation:

- `src/components/Main/ViewToolArea.tsx:99`
- `src/components/ToolbarsRight/View/View.tsx:174`
- `src/components/Common/AppKeyboardShortcuts.tsx:502`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/rotate-view-tool.html>
- <https://helpx.adobe.com/photoshop/using/viewing-images.html>

---

### Zoom Tool

`zoom` · **Z**

Click or scrub to zoom. Turn Scrubby Zoom off for a marquee, then hold Space to reposition it. Use presets and the Pixel Grid toggle.

The Zoom tool changes only the displayed scale of the canvas and keeps the selected point under the pointer. Click to zoom in, hold Alt or Option to zoom out, and drag horizontally for Scrubby Zoom. Turn Scrubby Zoom off to drag a rectangular marquee that fits the selected region in the workspace. Hold Space during the marquee drag to move its rectangle, then release Space to resume resizing. The options bar provides common percentage presets, a continuous zoom slider and readout, Fit On Screen and 100% buttons, plus a Pixel Grid toggle. When enabled, the Pixel Grid appears above 500% physical magnification. Zoom never changes image pixels or adds a History entry.

**Options bar**

| Control       | Photoshop                                                                                                                                                                                                                                                                                                                                                     | In this app                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Zoom          | Continuous zoom slider ranging from the document minimum zoom (shorter edge = 1 physical pixel) up to 3200% (32x). The slider maps non-linearly to magnification via `viewZoomToSliderPosition` / `sliderPositionToViewZoom`. The readout shows the current percentage. Photoshop's bar has a similar slider and a text field for typing an exact percentage. | `present` — `src/components/ToolbarsRight/View/View.tsx:174` |
| Fit On Screen | Resets the view to the centered contain-fit scale. Implemented as a button.                                                                                                                                                                                                                                                                                   | `present` — `src/components/ToolbarsRight/View/View.tsx:32`  |
| 100%          | Centers the image at one image pixel per physical display pixel, accounting for display density. Implemented as a button.                                                                                                                                                                                                                                     | `present` — `src/components/ToolbarsRight/View/View.tsx:38`  |
| Zoom preset   | Selects a common percentage from 6.25% through 3200%. A Custom entry identifies scales between the presets.                                                                                                                                                                                                                                                   | `present` — `src/components/ToolbarsRight/View/View.tsx:209` |
| Scrubby Zoom  | When enabled, horizontal dragging continuously zooms. When disabled, dragging a rectangular marquee fits that region to the workspace.                                                                                                                                                                                                                        | `present` — `src/components/ToolbarsRight/View/View.tsx:228` |
| Pixel Grid    | Toggles document-pixel boundaries above 500% physical magnification. The grid remains view chrome and does not change image pixels.                                                                                                                                                                                                                           | `present` — `src/components/ToolbarsRight/View/View.tsx:238` |

**Modifiers**

- **Alt/Option** — Reverses a click or scrubby drag from zoom-in to zoom-out. Implemented: `alternate` flag on gesture reads `event.altKey`.
- **Ctrl/Cmd + wheel** — Zooms around the cursor. Implemented in `onWheel` handler.

**Shortcuts**

- `Z` — Selects the Zoom tool.
- `Click` — Zoom in (1.25x step) at the click point.
- `Alt/Option + Click` — Zoom out (0.8x step) at the click point.
- `Drag horizontally` — Scrubby zoom (continuous zoom proportional to drag distance).
- `Space-drag with Scrubby Zoom off` — Repositions the active zoom marquee before pointer release.
- `Ctrl/Cmd + Wheel` — Zoom around cursor.
- `Wheel` — Pan (when Zoom tool is active and no modifier).

**In this app:** `implemented` — The view percentage stays stable when the workspace is resized or moved between displays with different pixel density; pan and zoom remain outside document history. The zoom slider uses a non-linear mapping to magnification (`VIEW_ZOOM_SLIDER_STEPS` = 1000 steps) with a dynamic minimum zoom that ensures the shorter document edge reaches at least one physical display pixel. The slider interaction freezes the minimum zoom floor (`interactionMinimumZoom`) during drag/keyboard interaction so the slider doesn't jump when the floor changes. The minimum zoom floor is derived from `minimumSliderZoomForCurrentView` which accounts for document frame size, current magnification, and any `minimumZoomOverride` from prior crops. Marquee zoom is available when Scrubby Zoom is off, and Space moves the active marquee without switching tools. The Pixel Grid appears above 500% physical magnification when enabled. Double-click on the Zoom surface does not reset (only Hand and Rotate View do).

Implementation:

- `src/components/Main/ViewToolArea.tsx:108`
- `src/components/ToolbarsRight/View/View.tsx:89`
- `src/hooks/usePointerPosition.ts:354`

Sources:

- <https://helpx.adobe.com/photoshop/desktop/get-started/learn-the-basics/zoom-images.html>
- <https://helpx.adobe.com/photoshop/desktop/get-started/learn-the-basics/high-density-monitor-support-and-per-monitor-scaling.html>
- <https://helpx.adobe.com/photoshop/using/tool-techniques/zoom-tool.html>
- <https://helpx.adobe.com/photoshop/using/viewing-images.html>

---

## Patch

Long-form research, provenance and unverified claims: [`src/tools/descriptions/patch.notes.md`](../src/tools/descriptions/patch.notes.md).

### Patch Tool

`patch`

Repairs a selection with texture dragged from a donor. This app implements Source only; Destination, Content-Aware, Pattern and Transparent are unavailable.

Photoshop's Patch Tool uses an active selection as the repair target in Source mode, then samples a donor area while the selection is dragged. The donor texture is blended into the target with luminance matching so the repair does not change the target area's overall brightness. Diffusion controls the feather width at the patch boundary (1–7, mapping to a 0–1 feather factor). This app implements a deterministic MVP: an existing active selection, Source mode only, a donor drag, and a replayable raster action. Content-Aware, Destination, Pattern, and Transparent modes are deferred because their synthesis is proprietary or requires architecture not present.

**Options bar**

| Control                        | Photoshop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | In this app                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Patch                          | Top-level mode dropdown: Normal (Source or Destination sub-modes) or Content-Aware. In Normal mode, Source drags the selection to a donor area; Destination drags a donor area into the selection. Content-Aware synthesizes pixels from the surrounding area. The app renders a disabled dropdown showing only Normal > Source; Destination, Content-Aware, Pattern, and Transparent are not implemented.                                                                                 | `partial` — `src/components/ToolbarsRight/Patch/Patch.tsx:15` |
| Transparent                    | Normal mode only. When checked, applies texture with transparency rather than replacing pixels. Use on simple backgrounds (e.g., sky, solid color). The app does not implement this.                                                                                                                                                                                                                                                                                                       | `missing`                                                     |
| Use Pattern                    | Normal mode only. Fills the selection with a pattern preset using a healing-type blend. The app does not implement this.                                                                                                                                                                                                                                                                                                                                                                   | `missing`                                                     |
| Diffusion                      | Normal mode only. Controls how smoothly the patch blends at the edge (1–7). Lower values for detail, higher for smooth areas. Photoshop describes it as "how quickly the pasted region adapts to the surrounding image"; exact algorithm unpublished. The app maps this to a feather factor of `diffusion / 7` (0 to 1), applied as a linear falloff from the patch edge inward over 4 pixels: `weight = 1 - feather * min(1, min(distToLeft, distToTop, distToRight, distToBottom) / 4)`. | `present` — `src/components/ToolbarsRight/Patch/Patch.tsx:19` |
| Structure / Color / Adaptation | Content-Aware mode only. Structure (1–7) controls how closely the patch adheres to existing image patterns (7 = strong adherence). Color (0–10) controls algorithmic color blending (0 = off, 10 = maximum). Adaptation (Strict / Medium / Loose / Very Loose) controls how loosely the patch adapts to surroundings; default Medium. These are deferred because their synthesis is proprietary.                                                                                           | `missing`                                                     |
| Sample All Layers              | Content-Aware mode only. When on, the donor is sampled from merged visible layers rather than the active layer alone, enabling non-destructive work on a new empty layer. The MVP samples and writes the active raster layer only.                                                                                                                                                                                                                                                         | `missing`                                                     |

**Modifiers**

- **Alt/Option** — Polygonal selection modifiers remain owned by the active selection tool. The Patch tool itself reads no modifier keys; it requires a pre-existing selection.

**Shortcuts**

- `J` — Selects the healing-tool flyout family; this app selects Healing Brush directly and exposes Patch from its flyout. Photoshop's J cycles Spot Healing Brush, Healing Brush, Patch, Red Eye, Remove, and Content-Aware Move.

**In this app:** `partial` — The tool requires an active selection (`activeSelectionId` with `isActive: true`) and a non-bedrock active layer. The active selection is preserved when switching among selection-aware tools and safe non-destructive tools; pixel-editing tools that do not clip to selections clear it before editing. The processor stores rectangle and donor coordinates directly in the tool args so replay does not depend on live selection state. The gesture: pointer-down on the selection starts a drag; pointer-move previews the donor texture via `tempUpdateLayer` (live preview, no history); pointer-up commits via `updateLayerByTool` (one history entry). The donor point is computed as `selection.pos + (currentPointer - dragStart)`. The app uses `selection.pos` as a rectangular target; non-rectangular contours and feathered selection coverage do not clip the repair, so use a rectangular selection for an exact target. Luminance correction matches the donor's luminance to the target before blending (`correction = targetLuminance - donorLuminance`), keeping the repaired patch from changing the target area's overall brightness. The feather factor is `diffusion / 7` (0 at diffusion=0, 1 at diffusion=7), applied as a linear falloff from the patch edge inward over 4 pixels. The blend uses `blendPixel` with the corrected donor color and the computed weight. The tool is disabled (cursor-not-allowed) when no valid selection or layer exists. No keyboard shortcut selects Patch directly; it is reached via the healing flyout from Healing Brush (J). Source mode only; Destination mode dropdown is rendered but disabled. Content-Aware, Pattern, and Transparent modes are absent. Sample All Layers is absent. The app has no Info panel readout for the patch.

Implementation:

- `src/tools/patch.ts:15`
- `src/components/Main/PatchToolArea.tsx:50`
- `src/components/ToolbarsRight/Patch/Patch.tsx:1`

Sources:

- <https://helpx.adobe.com/photoshop/using/tool-techniques/patch-tool.html>
- <https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/repair-a-selected-area-with-the-patch-tool.html>
- <https://helpx.adobe.com/photoshop/using/content-aware-patch-move.html>

---
