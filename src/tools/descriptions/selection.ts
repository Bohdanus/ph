import type { ToolDescription } from './types.ts';

export const selectionDescriptions: Record<
  | 'rectangular-selection'
  | 'elliptical-selection'
  | 'single-row-marquee'
  | 'single-column-marquee'
  | 'freehand-lasso'
  | 'polygonal-lasso'
  | 'feather-magnetic-lasso'
  | 'magic-wand'
  | 'quick-selection',
  ToolDescription
> = {
  'rectangular-selection': {
    photoshopName: 'Rectangular Marquee Tool',
    summary: 'Drag a rectangular selection; Shift makes it a square, Alt grows it outward from the press point.',
    purpose:
      'The Rectangular Marquee tool makes the simplest selection in Photoshop: drag corner to corner and the area inside the animated border is selected. It is the tool for pixel-exact rectangular work — a swatch, a rectangular adjustment region, a crop of flat geometry — and every other selection tool is a variation on it. Its options bar carries the four selection combination modes, a Feather radius, and a Style dropdown that can lock the drag to a fixed ratio or a fixed size. Because a selection is a pixel channel, the combination modes and the feather are properties of the selection itself, not of the shape you drew.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          'Four buttons that set how the next drag combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state rather than a separate object, and Shift, Alt/Option and Shift+Alt/Option held during the drag set the same four modes. Adobe documents the modifier bindings per tool in the marquee family; the behaviour is identical across Rectangular, Elliptical, and the Lasso tools.',
        status: 'missing',
      },
      {
        control: 'Feather',
        detail:
          'Softens the border over a radius in pixels, default 0. It can be set in the options bar before drawing or applied after a selection with Select > Modify > Feather. The scripting API accepts 0 to 1000 pixels and exposes a separate antiAlias flag defaulting to true, even though the rectangular marquee bar has no Anti-alias box.',
        status: 'missing',
      },
      {
        control: 'Style',
        detail:
          'Normal, Fixed Ratio or Fixed Size. Normal takes its proportions from the drag; Fixed Ratio locks the drag to a height-to-width ratio entered as two decimal fields; Fixed Size ignores the drag and takes its height and width from two pixel fields. In Normal the numeric fields are greyed out.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/RectangularSelection/RectangularSelection.tsx:68',
      },
      {
        control: 'Width and Height',
        detail:
          'The two fields behind Fixed Ratio and Fixed Size. Fixed Ratio accepts decimals and is a pair, not a single ratio number, so a 2:1 box is entered as 2 in one field and 1 in the other. Fixed Size takes whole pixels, and both styles accept document units such as inches or centimetres alongside pixels.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/RectangularSelection/RectangularSelection.tsx:97',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Constrains the drag to a square. The mouse button must be released before Shift, or the constraint is lost. If Shift is pressed after the drag starts, it constrains from that point forward.',
      },
      {
        keys: 'Alt',
        action:
          'Draws the marquee outward from the press point instead of between two corners. The press point becomes the centre of the rectangle.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'Constrains to a square drawn outward from the center. The press point is the square centre. Releasing Shift before the mouse button loses the constraint; releasing Alt loses the centre-outward behaviour.',
      },
    ],
    shortcuts: [
      {
        keys: 'M',
        action:
          'Selects the Marquee tool. Adobe’s current desktop guide says M cycles through the Marquee tools, while its shortcut PDF lists the Rectangular and Elliptical Marquees under M but does not list the 1-pixel tools.',
      },
      {
        keys: 'Shift+M',
        action:
          'With Use Shift Key for Tool Switch selected, Shift+M cycles tools that share a shortcut. Adobe’s desktop shortcut PDF states this preference rule, but it does not establish whether the Single Row and Single Column tools share M.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/rectangularSelection.ts:4',
      'src/tools/settings.ts:132',
      'src/components/ToolbarsRight/RectangularSelection/RectangularSelection.tsx:33',
      'src/components/Main/RectangularSelectionToolArea.tsx:74',
      'src/hooks/useRect.ts:473',
      'src/hooks/useRect.ts:387',
      'toolbar-mapping.ts:41',
    ],
    appNotes:
      'The bar renders the Style dropdown. Fixed Ratio shows one numeric Ratio field with min 0.05, max 20 and step 0.05, while Fixed Size shows numeric Width and Height fields with min 1, max 2000 and step 1; these fields take pixel numbers and do not parse Photoshop units such as inches or centimetres. The ratio is width-to-height, matching Adobe’s 2:1 example, but Photoshop exposes separate Width and Height fields for Fixed Ratio. New/Add/Subtract/Intersect, Feather and Select and Mask are absent. All three fresh-drag modifiers are implemented: `RectangularSelectionToolArea` enables `constrainToSquare` and `fromCentre`, while `sampleFreshDragModifiers` reads Shift and Alt per pointer event and `adjustFreshPoint` applies them. The pointer-up event is sampled too, so its modifier state governs the committed rectangle. Handle resizing is separate and continues to use the aspect-ratio behavior in `getEdgeAtPoint`. The app’s M key reselects the current marquee tool when one is already active and otherwise selects Rectangular Marquee; Shift+M cycles the app’s four-tool marquee group. Adobe’s current desktop marquee guide and shortcut PDF do not agree on whether the single-row and single-column tools are included in Photoshop’s M cycle, so the app’s group is not evidence of Photoshop group membership. There is no Select-menu surface for feathering, inverting, or growing an existing selection.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/rectangular-marquee-tool.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://developer.adobe.com/photoshop/uxp/2022/ps_reference/classes/selection/',
    ],
  },

  'elliptical-selection': {
    photoshopName: 'Elliptical Marquee Tool',
    summary:
      'Drag an elliptical selection; Shift makes a circle, Alt draws from the center, Style locks ratio or size.',
    purpose:
      'The Elliptical Marquee tool is the Rectangular Marquee with one addition: an Anti-alias checkbox, which is the only marquee tool that offers it, because a curved edge is the only one that visibly stair-steps. Drag corner to corner for an ellipse, hold Shift for a circle, hold Alt for one that grows from its center. It shares the Rectangular Marquee’s Style dropdown, so a circle of a fixed diameter or an ellipse of a fixed ratio can be stamped with a single click. This description is of Photoshop 2023 through 2026; the control set has not changed in that window.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          'Four buttons that set how the next drag combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the drag set the same four modes. Adobe documents the modifier bindings per tool in the marquee family; the behaviour is identical across Rectangular, Elliptical, and the Lasso tools.',
        status: 'missing',
      },
      {
        control: 'Feather',
        detail:
          'Softens the border over a radius in pixels, default 0. It can be set in the options bar before drawing or applied after a selection with Select > Modify > Feather. The scripting API accepts 0 to 1000 pixels and exposes a separate antiAlias flag defaulting to true, even though the marquee bar does not show an Anti-alias box.',
        status: 'missing',
      },
      {
        control: 'Anti-alias',
        detail:
          'On by default. Smooths the stair-stepped edge of a curve with intermediate coverage values. The scripting API exposes an antiAlias flag defaulting to true on the same call that takes the feather, so the default is the documented one even on a tool whose bar hides the box. Anti-alias applies to the selection channel; a selection with anti-alias off has a hard pixel boundary.',
        status: 'missing',
      },
      {
        control: 'Style',
        detail:
          'Normal, Fixed Ratio or Fixed Size. Normal takes its proportions from the drag; Fixed Ratio locks the drag to a height-to-width ratio entered as two decimal fields; Fixed Size ignores the drag entirely and takes its height and width from two pixel fields, so a single click is a complete gesture. In Normal the numeric fields are greyed out. Fixed Ratio accepts decimals and is a pair, not a single ratio number — a 2:1 box is entered as 2 in one field and 1 in the other. Both styles accept document units such as inches or centimetres alongside pixels.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/EllipticalSelection/EllipticalSelection.tsx:98',
      },
      {
        control: 'Width and Height',
        detail:
          'The two fields behind Fixed Ratio and Fixed Size. Fixed Ratio is a pair of decimal fields, so a box twice as wide as it is high is entered as 2 and 1; Fixed Size takes whole pixels. Both accept document units such as inches or centimetres alongside pixels.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/EllipticalSelection/EllipticalSelection.tsx:116',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Constrains the drag to a circle. If Shift is pressed after the drag starts, it constrains from that point forward. The mouse button must be released before Shift, or the constraint is lost.',
      },
      {
        keys: 'Alt',
        action:
          'Draws the marquee outward from the press point instead of between two corners. The press point becomes the centre of the ellipse.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'Constrains to a circle drawn outward from the center. The press point is the circle centre. Releasing Shift before the mouse button loses the constraint; releasing Alt loses the centre-outward behaviour.',
      },
    ],
    shortcuts: [
      {
        keys: 'M',
        action:
          'Adobe assigns M to the Rectangular and Elliptical Marquees in its shortcut table. Its current desktop guide says M cycles through the Marquee tools, but the two sources do not resolve whether the 1-pixel tools join that cycle; see selection.notes.md.',
      },
      {
        keys: 'Shift+M',
        action:
          'With Use Shift Key for Tool Switch selected, Adobe says Shift-press cycles tools that share a shortcut. Its table groups Rectangular and Elliptical under M, while the desktop guide describes a wider Marquee cycle; see selection.notes.md.',
      },
    ],
    implementation: 'implemented',
    implementationRefs: [
      'src/tools/ellipticalSelection.ts:155',
      'src/tools/ellipticalSelection.ts:51',
      'src/tools/settings.ts:229',
      'src/components/ToolbarsRight/EllipticalSelection/EllipticalSelection.tsx:98',
      'src/components/Main/EllipticalSelectionToolArea.tsx:176',
      'src/components/Main/EllipticalSelectionToolArea.tsx:247',
      'toolbar-mapping.ts:42',
    ],
    appNotes:
      "The tool is the most complete of the selection family and the only one whose options bar has any Photoshop control on it, and every geometry behaviour Photoshop defines for it is implemented: Shift is read as constrainToCircle, Alt as fromCentre, and fixed-size ignores the drag and takes the press point only as the centre, so a click is a complete gesture. Fresh-drag Shift/Alt state is sampled on pointer-down, each valid move, and pointer-up; the pointer-up state governs committed geometry. With Shift+Alt, the constrained radii are computed before mirroring around the press point, keeping the circle centred. Divergences from Photoshop: Fixed Ratio is a single Ratio field rather than Photoshop's pair of decimal Width and Height fields — the ratio itself matches Adobe (2:1 entered as 2 and 1), but expressiveness is reduced: the app's floor is 0.05 and ceiling is 20, where Photoshop's pair of fields accepts any keyboard input. Fixed Size renders plain pixel number inputs; document-unit entry (inches, cm) is not supported. The committed polygon is a sagitta-bounded inscribed ring rather than a true ellipse, because the data model holds a point path and cannot hold a curve; this is an app architecture choice, not a Photoshop behaviour. The ellipse commits under a borrowed source-tool identifier (`rectangular-selection`) because the selection union has no elliptical member, so the committed ellipse carries no draggable anchor handles. This tool has no selection-combination controls; Quick Selection separately offers Add and Subtract, while shared mode controls and Intersect remain absent. See `docs/TOOLS-TOO-HARD.md` §\"Selection combination modes\". Feather, Anti-alias, and Select and Mask are likewise absent. A drag outside canvas bounds is clamped to the document edge; Photoshop allows the marquee to extend past the edge. A zero-area click creates no selection in Free or Fixed Ratio style; Fixed Size can create its preset ellipse on click.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/elliptical-marquee-tool.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://developer.adobe.com/photoshop/uxp/2022/ps_reference/classes/selection/',
    ],
  },

  'single-row-marquee': {
    photoshopName: 'Single Row Marquee Tool',
    summary: 'Click or drag to select one document row, one pixel tall and as wide as the image.',
    purpose:
      'The Single Row Marquee tool makes the narrowest selection Photoshop offers: one row of pixels, one pixel tall, spanning the entire width of the image. It is a one-click tool — "click near the area you want to select, and then drag the marquee to the exact location" — so the gesture is a placement rather than a shape, and the drag exists only to position the row that was clicked. Its counterpart is the Single Column Marquee tool, which is the same gesture on the other axis. Together they are how you isolate a scanline for a colour lookup, or seed an adjustment to one row.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          "Four buttons that set how the next click combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). Adobe states the step without scoping it to a tool, so these tools carry the four modes, and Shift, Alt/Option and Shift+Alt/Option held during the click set the same four. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the marquee family.",
        status: 'missing',
      },
      {
        control: 'Feather',
        detail:
          'Softens the border over a radius in pixels, default 0. Adobe documents this control on the Single Row/Column Marquee options bar, but a control that cannot soften a 1-pixel band has no visual effect. The scripting API confirms this: selectRow takes neither a feather nor an antiAlias parameter where selectRectangle takes both. Feather would apply to the selection channel, not the 1-pixel geometry.',
        status: 'missing',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush, a plain Brush, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'In Photoshop, sets the click to Add to Selection: Adobe carves single row and single column out of the marquee GEOMETRY modifiers by name — "Any marquee tool (except single column and single row)" — which leaves Shift to the selection mode it binds for every other selection tool. NOT IMPLEMENTED here: this app has no selection modes for any selection tool, and the code reads no modifier at all. Holding Shift during the click changes nothing.',
      },
      {
        keys: 'Alt',
        action:
          'In Photoshop, sets the click to Subtract From Selection, for the same reason Shift is Add. NOT IMPLEMENTED here. Holding Alt during the click changes nothing.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'In Photoshop, sets the click to Intersect With Selection: Adobe lists Shift+Alt twice for marquee tools, once as a geometry constraint and once as Intersect, and only the Quick Selection tool is excluded from the Intersect row. On a 1-pixel row the selection meaning is the live one and the geometric one is inapplicable. NOT IMPLEMENTED here. Holding Shift+Alt during the click changes nothing.',
      },
    ],
    shortcuts: [
      {
        keys: 'M',
        action:
          'Adobe’s current desktop Marquee guide says M cycles through the Marquee tools, including this one. Its default-shortcut PDF lists only Rectangular and Elliptical under M, so the desktop sources conflict about whether this tool joins the M cycle; see selection.notes.md.',
      },
      {
        keys: 'Shift+M',
        action:
          'With Use Shift Key for Tool Switch selected, Adobe says Shift-press cycles tools that share a shortcut. Its shortcut PDF does not list this tool under M, and its desktop Marquee guide does not specify whether Shift changes the described cycle; membership is unresolved. See selection.notes.md.',
      },
    ],
    implementation: 'implemented',
    implementationRefs: [
      'src/tools/singleRowColumnMarquee.ts:81',
      'src/components/Main/SingleRowColumnMarqueeToolArea.tsx:126',
      'src/components/ToolbarsRight/SingleRowColumnMarquee/SingleRowColumnMarquee.tsx:38',
      'src/tools/toolProcessors.ts:248',
      'toolbar-mapping.ts:48',
    ],
    appNotes:
      'The app reselects the active marquee with M and Shift+M cycles its four-tool marquee group. The gesture is implemented in full: a click commits the row under the press, a drag positions it, the row is exactly one document pixel tall and spans the full document width, and a press inside the committed row moves it — the press-inside-moves behaviour every other selection tool here has, narrowed to a 1-pixel hit target. The row is chosen by flooring the pointer position and clamping it into the document, which is this application’s documented answer to a case Adobe leaves open: its scripting API requires the coordinate to be within the document height and publishes no GUI behaviour for a press outside the canvas, and rejecting the press would silently do nothing where a marquee flyout neighbour accepts the same press. No option above is rendered, and that is a statement about Photoshop rather than a shortcut: Adobe scopes Anti-alias to the Elliptical Marquee and Style, Fixed Ratio and Fixed Size to the Rectangular and Elliptical Marquees by name, so this bar has no control of its own to render. The four selection modes and Feather are `missing` from this bar; Quick Selection separately offers Add and Subtract, so their absence is specific to this tool. The three modifiers above are not implemented for this tool: it reads no `shiftKey` or `altKey`, so holding one changes nothing rather than selecting Add, Subtract or Intersect. The committed selection carries the borrowed source-tool identifier `rectangular-selection` because the app’s `SelectionSourceTool` union has no member for either 1-pixel tool; the geometry really is a rectangle, and widening that union is a separate change with its own blast radius.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/selection-tools-overview.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html',
      'https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://developer.adobe.com/photoshop/uxp/2022/ps-reference/classes/selection/',
    ],
  },

  'single-column-marquee': {
    photoshopName: 'Single Column Marquee Tool',
    summary: 'Click or drag to select one document column, one pixel wide and as tall as the image.',
    purpose:
      'The Single Column Marquee tool is the Single Row Marquee tool on the other axis: one column of pixels, one pixel wide, spanning the entire height of the image, placed by a click and positioned by an optional drag. It exists for the same reasons its counterpart does — isolating a scanline in the other direction, or seeding an adjustment to one column — and it shares its options bar, because Adobe gives the two tools the same controls.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          "Four buttons that set how the next click combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). Adobe states the step without scoping it to a tool, and Shift, Alt/Option and Shift+Alt/Option held during the click set the same four. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the marquee family.",
        status: 'missing',
      },
      {
        control: 'Feather',
        detail:
          'Softens the border over a radius in pixels, default 0. Adobe documents this control on the Single Row/Column Marquee options bar, but a control that cannot soften a 1-pixel band has no visual effect. The scripting API confirms this: selectColumn takes neither a feather nor an antiAlias parameter where selectRectangle takes both. Feather would apply to the selection channel, not the 1-pixel geometry.',
        status: 'missing',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush, a plain Brush, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'In Photoshop, sets the click to Add to Selection: Adobe carves single row and single column out of the marquee GEOMETRY modifiers by name — "Any marquee tool (except single column and single row)" — which leaves Shift to the selection mode it binds for every other selection tool. NOT IMPLEMENTED here: this app has no selection modes for any selection tool, and the code reads no modifier at all. Holding Shift during the click changes nothing.',
      },
      {
        keys: 'Alt',
        action:
          'In Photoshop, sets the click to Subtract From Selection, for the same reason Shift is Add. NOT IMPLEMENTED here. Holding Alt during the click changes nothing.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'In Photoshop, sets the click to Intersect With Selection: Adobe lists Shift+Alt twice for marquee tools, once as a geometry constraint and once as Intersect, and only the Quick Selection tool is excluded from the Intersect row. NOT IMPLEMENTED here. Holding Shift+Alt during the click changes nothing.',
      },
    ],
    shortcuts: [
      {
        keys: 'M',
        action:
          'Adobe’s current desktop Marquee guide says M cycles through the Marquee tools, including this one. Its default-shortcut PDF lists only Rectangular and Elliptical under M, so the desktop sources conflict about whether this tool joins the M cycle; see selection.notes.md.',
      },
      {
        keys: 'Shift+M',
        action:
          'With Use Shift Key for Tool Switch selected, Adobe says Shift-press cycles tools that share a shortcut. Its shortcut PDF does not list this tool under M, and its desktop Marquee guide does not specify whether Shift changes the described cycle; membership is unresolved. See selection.notes.md.',
      },
    ],
    implementation: 'implemented',
    implementationRefs: [
      'src/tools/singleRowColumnMarquee.ts:94',
      'src/components/Main/SingleRowColumnMarqueeToolArea.tsx:126',
      'src/components/ToolbarsRight/SingleRowColumnMarquee/SingleRowColumnMarquee.tsx:38',
      'src/tools/toolProcessors.ts:255',
      'toolbar-mapping.ts:49',
    ],
    appNotes:
      'The app reselects the active marquee with M and Shift+M cycles its four-tool marquee group. The gesture is implemented in full: a click commits the column under the press, a drag positions it, the column is exactly one document pixel wide and spans the full document height, and a press inside the committed column moves it. This tool and its counterpart share one processor, one tool area and one options bar, because their Photoshop option sets are identical to each other and differ from the other marquees only in controls neither of them has; the one visible difference is a word in the bar’s sentence. The column is chosen by flooring the pointer position and clamping it into the document, which is this application’s documented answer to a case Adobe leaves open: its scripting API requires the coordinate to be within the document width and publishes no GUI behaviour for a press outside the canvas, and rejecting the press would silently do nothing. No option above is rendered, and the four selection modes and Feather are `missing` from this bar; Quick Selection separately offers Add and Subtract, so the omission is specific to these marquee tools. The three modifiers above are not implemented here, and holding one changes nothing. The committed selection carries the borrowed source-tool identifier `rectangular-selection` because the app’s `SelectionSourceTool` union has no member for either 1-pixel tool; the geometry really is a rectangle.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/using/selecting-marquee-tools.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/selection-tools-overview.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html',
      'https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://developer.adobe.com/photoshop/uxp/2022/ps-reference/classes/selection/',
    ],
  },

  'freehand-lasso': {
    photoshopName: 'Lasso Tool',
    summary: 'Drag a freehand selection border that goes exactly where the cursor goes and closes itself on release.',
    purpose:
      'The Lasso tool draws a selection border by following the pointer with no correction of any kind: wherever you drag is where the selection is. That makes it the right tool for cleaning up an edge another tool got roughly right, and the wrong one for a first attempt at a precise boundary. Releasing the mouse closes the border, and Photoshop bridges a small gap between the end point and the start point rather than leaving the region open. It produces a selection only, never a reusable path; converting a selection into a path is a separate command, and the path direction is the other way round.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          "Four buttons that set how the next drag combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the drag set the same four modes. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the lasso family.",
        status: 'missing',
      },
      {
        control: 'Mode',
        detail:
          "Toggle between Outline and Fill. Outline draws the selection border as a line; Fill paints the enclosed area. This is an app-specific control; Photoshop's Lasso options bar has no Mode toggle.",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:58',
      },
      {
        control: 'Size',
        detail:
          'The stroke width in pixels (1–100). Controls the thickness of the Outline stroke. This is an app-specific control; Photoshop does not expose Size on the Lasso options bar.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:71',
      },
      {
        control: 'Opacity',
        detail:
          'The stroke opacity (0–100%). Controls the transparency of the Outline stroke or Fill. This is an app-specific control; Photoshop does not expose Opacity on the Lasso options bar.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:86',
      },
      {
        control: 'Feather',
        detail:
          'Softens the selection edge. The app stores the 0–250 value with the committed freehand selection and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; marching ants remain a hard geometric outline, and there is no post-selection Feather command.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:102',
      },
      {
        control: 'Anti-alias',
        detail:
          'Smooths jagged selection edges. The app stores the checkbox state with the committed freehand selection and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:117',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Sets the drag to Add to Selection for the duration of the gesture. If pressed after the drag starts, applies from that point forward.',
      },
      {
        keys: 'Alt',
        action:
          'Sets the drag to Subtract From Selection. If pressed after the drag starts, applies from that point forward.',
      },
      {
        keys: 'Alt',
        action:
          'Held after the drag has started, converts the trailing segment to a straight edge between the two points; releasing the mouse while it is held leaves the border open. This is a geometry modifier, distinct from the combination-mode Alt above.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'Sets the drag to Intersect With Selection. If pressed after the drag starts, applies from that point forward.',
      },
    ],
    shortcuts: [
      {
        keys: 'L',
        action:
          'Selects the Lasso. All three lasso tools share L, so pressing it again re-selects this one rather than cycling; Shift+L is the cycling key. With no document open, L has no effect.',
      },
      {
        keys: 'Shift+L',
        action:
          'Cycles between the Lasso, Polygonal Lasso and Magnetic Lasso tools. With no document open, Shift+L has no effect.',
      },
      {
        keys: 'Return',
        action:
          'With the Lasso tool selected, Return (macOS) or Enter (Windows) highlights the Feather field in the options bar so a feather can be set before the next trace.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/polygonSelection.ts:3',
      'src/tools/settings.ts:106',
      'src/components/ToolbarsRight/Lasso/FreehandLasso.tsx:50',
      'toolbar-mapping.ts:52',
    ],
    appNotes:
      "The tool traces a closed loop and commits it, and its bar renders Copy, Paste and Deselect beside a single toggle. That toggle is the app's own control and has no Photoshop counterpart: it is labelled Mode in the bar but switches between Outline and Fill, which changes how the committed border is painted rather than how a new gesture combines with the existing selection. The LassoToolArgs type carries alpha, lineWidth, color and fill, none of which Photoshop puts on this tool's bar. None of the modifiers above is read: the freehand lasso is drawn by the same PolygonClickToolArea as the polygonal one, and neither that component nor anything else on the lasso path consults a modifier key, so the Shift/Alt/Shift+Alt rows describe Photoshop only. The Return row is not bound either — the app registers Escape, Enter, Backspace and Delete on this tool's own gesture and nothing else (`src/components/Main/PolygonClickToolArea.tsx:922`) — so the focus-the-Feather-field binding above is a Photoshop binding with no counterpart here, and neither is Photoshop's mid-trace Space-to-Hand switch, which this app binds on the Shape tool alone and there to pan the shape being drawn (`src/components/Main/ShapeToolArea.tsx:52`) rather than to change tools. The Delete row is bound to the same registration that pops the last point of the trace. This tool has no selection-combination controls; Quick Selection separately offers Add and Subtract, while shared mode controls and Intersect remain absent. See `docs/TOOLS-TOO-HARD.md` §\"Selection combination modes\". Feather and Anti-alias are saved with the committed freehand selection and applied to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; the marching-ants outline stays geometric, and there is no post-selection Feather command. Select and Mask is absent. A drag outside canvas bounds is clamped to the document edge; Photoshop allows the lasso to extend past the edge. A one-point press-and-release cancels the draft without committing a selection.",
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html',
      'https://helpx.adobe.com/photoshop/using/selecting-lasso-tools.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/lasso-tool.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/photoshop/web/edit-images/make-selections/create-selections-with-lasso-tool.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://www.adobe.com/products/photoshop/lasso-tool.html',
      'https://jkost.com/blog/2021/07/25-shortcuts-and-tips-for-creating-better-selections-in-photoshop.html',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html',
    ],
  },

  'polygonal-lasso': {
    photoshopName: 'Polygonal Lasso Tool',
    summary:
      'Click to add straight-sided anchors; close by clicking the start, double-clicking, or Ctrl/Command-clicking. This app lacks Ctrl/Command-click closure.',
    purpose:
      "The Polygonal Lasso tool draws a selection border out of straight segments, which is the right tool for anything with corners: a building edge, a piece of type, a flat geometric shape. Click to add a corner anchor, move, and click again. Hold Shift while selecting to constrain segments to multiples of 45 degrees; hold Alt/Option and drag to temporarily switch to freehand drawing. Close the border by selecting the starting point, double-clicking, or Ctrl-clicking on Windows / Command-clicking on macOS away from the starting point. These gestures are documented in Adobe's current desktop guide.",
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          "Four buttons that set how the next set of anchors combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the gesture set the same four modes. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the lasso family.",
        status: 'missing',
      },
      {
        control: 'Mode',
        detail:
          "Toggle between Outline and Fill. Outline draws the selection border as a line; Fill paints the enclosed area. This is an app-specific control; Photoshop's Polygonal Lasso options bar has no Mode toggle.",
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:26',
      },
      {
        control: 'Size',
        detail:
          'The stroke width in pixels (1–100). Controls the thickness of the Outline stroke. This is an app-specific control; Photoshop does not expose Size on the Polygonal Lasso options bar.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:40',
      },
      {
        control: 'Opacity',
        detail:
          'The stroke opacity (0–100%). Controls the transparency of the Outline stroke or Fill. This is an app-specific control; Photoshop does not expose Opacity on the Polygonal Lasso options bar.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:55',
      },
      {
        control: 'Feather',
        detail:
          'Softens the selection edge. The app stores the 0–250 value with the committed polygon and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; marching ants remain a hard geometric outline, and there is no post-selection Feather command.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:71',
      },
      {
        control: 'Anti-alias',
        detail:
          'Smooths jagged selection edges. The app stores the checkbox state with the committed polygon and applies it to copy, Fill, Eraser, Clone Stamp and Invert pixel masks.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:86',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Constrains each straight segment to a multiple of 45 degrees. If pressed after the first click, applies from that segment forward.',
      },
      {
        keys: 'Alt',
        action: 'Alt/Option-drag temporarily switches to freehand drawing. Releasing Alt returns to straight segments.',
      },
      {
        keys: 'Shift',
        action:
          'Sets the gesture to Add to Selection. If pressed after the first click, applies from that segment forward.',
      },
      {
        keys: 'Alt',
        action:
          'Set as the combination mode, sets the gesture to Subtract From Selection. If pressed after the first click, applies from that segment forward.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'Sets the gesture to Intersect With Selection. If pressed after the first click, applies from that segment forward.',
      },
      {
        keys: 'Ctrl/Command',
        action:
          'Closes the polygon by clicking away from the starting point (Ctrl-click on Windows, Command-click on macOS). Double-click also closes.',
      },
    ],
    shortcuts: [
      {
        keys: 'L',
        action:
          'Selects the Polygonal Lasso. All three lasso tools share L, so pressing it again re-selects this one rather than cycling; Shift+L is the cycling key. With no document open, L has no effect.',
      },
      {
        keys: 'Shift+L',
        action:
          'Cycles between the Lasso, Polygonal Lasso and Magnetic Lasso tools. With no document open, Shift+L has no effect.',
      },
      {
        keys: 'Delete',
        action:
          'Erases the most recently drawn straight segments, one at a time. With no document open, Delete has no effect.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/polygonSelection.ts:3',
      'src/tools/settings.ts:98',
      'src/components/ToolbarsRight/Lasso/PolygonalLasso.tsx:16',
      'src/components/Main/PolygonClickToolArea.tsx:922',
      'toolbar-mapping.ts:53',
    ],
    appNotes:
      'In this app, the tool commits a closed polygon selection using click-to-add-anchor, double-click, right-click, or Enter/Return to close; Delete removes the latest anchor and Escape cancels the draft. Right-click closes with a straight segment to the start point in this app. Its options bar has an app-specific Outline/Fill toggle and no Photoshop selection controls. `PolygonClickToolArea` reads no modifier keys, so the Ctrl/Command-click closure, selection-combination modes, Shift-constrained segments, and Alt/Option-drag freehand behavior documented above are absent in the app. Adobe documents Alt/Option-double-click straight closure for the Magnetic Lasso, not the Polygonal Lasso. Feather and Anti-alias are saved with the committed selection and applied to copy, Fill, Eraser, Clone Stamp and Invert pixel masks; the marching-ants outline stays geometric, and there is no post-selection Feather command. Select and Mask is absent. This tool has no selection-combination controls; Quick Selection separately offers Add and Subtract, while shared mode controls and Intersect remain absent. See `docs/TOOLS-TOO-HARD.md` §"Selection combination modes". A click outside canvas bounds is clamped to the nearest valid point; Photoshop allows the polygon to extend past the edge. A single anchor remains a draft; a polygon requires at least three points before it can be committed.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/isolate-specific-areas-in-images-with-lasso-tool.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/freehand-selections/draw-straight-edged-segments-of-a-selection-border.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html',
      'https://helpx.adobe.com/photoshop/using/selecting-lasso-tools.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/polygonal-lasso-tool.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://www.photoshopessentials.com/basics/selections/polygonal-lasso-tool',
      'https://helpx.adobe.com/photoshop/web/edit-images/make-selections/create-selections-with-lasso-tool.html',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html',
    ],
  },

  'feather-magnetic-lasso': {
    photoshopName: 'Magnetic Lasso Tool',
    summary:
      'Click a starting point and the border snaps to the strongest image edge within Width as you move the pointer.',
    purpose:
      'The Magnetic Lasso tool is an edge detector you drive by hand. You click once to set a fastening point, then move the pointer along the object and the live segment snaps to the strongest edge it can find within the detection Width, laying down extra fastening points at the Frequency interval to anchor what it has already traced. A click adds a manual fastening point where the automatic ones guessed wrong, and closing on the start point finishes the loop. It is the fastest way to select a well-defined object against a high-contrast background, and it is unavailable on 32-bits-per-channel images. This description is of Photoshop 2023 through 2026.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          "Four buttons that set how the next trace combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). They are options-bar state, and Shift, Alt/Option and Shift+Alt/Option held during the trace set the same four modes. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the lasso family.",
        status: 'missing',
      },
      {
        control: 'Feather',
        detail:
          'Softens the border over a radius in pixels, default 0. Photoshop also allows Feather to be applied after a selection through Select > Modify > Feather; this app only applies its stored value when the selection is copied. Adobe documents a 0–1000 pixel scripting range but does not state the desktop options-bar maximum.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:272',
      },
      {
        control: 'Anti-alias',
        detail:
          'On by default. Anti-alias smooths the selection edge. In this app, the setting is stored with the selection and affects the copied pixels only; turning it off leaves a harder, aliased edge. Photoshop applies Anti-alias to the selection channel itself, so this app behavior is partial.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:351',
      },
      {
        control: 'Width',
        detail:
          'The detection width in pixels, entered as a value rather than chosen from a list. The tool detects edges only within that distance of the pointer, and Caps Lock swaps the pointer for a circle of exactly that size. The left and right bracket keys change it by one pixel while the tool is tracing. The app range is 1–64 px; current Adobe desktop help does not state a maximum, while an archived Photoshop CC 2015 reference gives 1–256 px. Current-version range parity is unverified.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:285',
      },
      {
        control: 'Contrast',
        detail:
          "The lasso's sensitivity to edges, entered as a percentage from 1% to 100%. A higher value detects only edges that contrast sharply with their surroundings; a lower value detects lower-contrast edges. The app enforces Adobe's documented range. The comma and period keys for Contrast adjustment are documented by Adobe evangelists (Julieanne Kost) but not in Adobe's official help pages and are not implemented here.",
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:298',
      },
      {
        control: 'Frequency',
        detail:
          'The rate at which the lasso sets fastening points, from 0 to 100. Adobe states it as "A higher value anchors the selection border in place more quickly"; that a higher value also lays fastening points down more densely is the third-party reading this description\'s inversion finding rested on, not Adobe\'s wording. Frequency 0 = longest anchor span (120 px), Frequency 100 = shortest (8 px).',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:311',
      },
      {
        control: 'Snap',
        detail:
          'How strongly the cursor is pulled toward detected edges (0–100%). Lower values reduce over-snapping when the edge detector is too aggressive.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:324',
      },
      {
        control: 'Smooth',
        detail:
          'Simplifies the finished path to remove jitter (0–10 px). Higher values reduce point count but can round fine details.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:338',
      },
      {
        control: 'Stylus Pressure',
        detail:
          'A checkbox that narrows the detection width as stylus pressure increases, so the tool is more precise where you press harder. Shown only when a tablet is in use.',
        status: 'missing',
      },
      {
        control: 'Preview Feather',
        detail: 'Shows a translucent wide outline while drawing to indicate the approximate feather falloff area.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:356',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document.',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Alt',
        action:
          'Draws a freehand segment instead of a snapping one; released, the tool resumes snapping. This is a geometry modifier, distinct from the combination-mode Alt below.',
      },
      {
        keys: 'Alt',
        action: 'Alt/Option-double-click closes the border with a straight segment rather than a magnetic one.',
      },
      {
        keys: 'Shift',
        action:
          'Sets the trace to Add to Selection. If pressed after the trace starts, applies from that point forward.',
      },
      {
        keys: 'Alt',
        action:
          'Set as the combination mode, sets the trace to Subtract From Selection. If pressed after the trace starts, applies from that point forward.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'Sets the trace to Intersect With Selection. If pressed after the trace starts, applies from that point forward.',
      },
    ],
    shortcuts: [
      {
        keys: 'L',
        action:
          'Selects the Magnetic Lasso. All three lasso tools share L, so pressing it again re-selects this one rather than cycling; Shift+L is the cycling key. With no document open, L has no effect.',
      },
      {
        keys: 'Shift+L',
        action:
          'Cycles between the Lasso, Polygonal Lasso and Magnetic Lasso tools. With no document open, Shift+L has no effect.',
      },
      {
        keys: 'Caps Lock',
        action:
          'Replaces the pointer with a circle the width of the detection area, while the tool is selected but not in use. With no document open, Caps Lock has no effect.',
      },
      {
        keys: '[',
        action:
          'Decreases the detection Width by one pixel while tracing; with Shift, drops it to the minimum (1 px). With no document open, [ has no effect.',
      },
      {
        keys: ']',
        action:
          'Increases the detection Width by one pixel while tracing; with Shift, raises it to the maximum (256 px). With no document open, ] has no effect.',
      },
      {
        keys: ',',
        action:
          "Decreases Contrast while tracing; with Shift, drops it to the minimum (0% in app, 1% in Photoshop). This shortcut is documented by Adobe evangelists (Julieanne Kost) but not in Adobe's official help pages. With no document open, , has no effect.",
      },
      {
        keys: '.',
        action:
          "Increases Contrast while tracing; with Shift, raises it to the maximum (100%). This shortcut is documented by Adobe evangelists (Julieanne Kost) but not in Adobe's official help pages. With no document open, . has no effect.",
      },
      {
        keys: 'Return',
        action:
          'Closes the border, or moves focus to the Feather field when no border is open. With no document open, Return has no effect.',
      },
      {
        keys: 'Delete',
        action: 'Removes the most recent fastening point. With no document open, Delete has no effect.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/featherMagneticLasso.ts:4',
      'src/tools/featherMagneticLasso.ts:43',
      'src/tools/settings.ts:114',
      'src/components/ToolbarsRight/Lasso/FeatherMagneticLasso.tsx:272',
      'src/components/Main/FeatherMagneticLassoToolArea.tsx:391',
      'src/components/Main/FeatherMagneticLassoToolArea.tsx:476',
      'src/components/Main/FeatherMagneticLassoToolArea.tsx:458',
      'src/util/selection.ts:752',
      'src/util/selection.ts:755',
      'toolbar-mapping.ts:54',
    ],
    appNotes:
      'The magnetic machinery is real: Width, Contrast and Snap feed an edge detector, Frequency controls automatic fastening points, and Smooth simplifies the traced path. (1) Frequency matches Adobe’s documented 0–100 range and direction: the app maps 0 to the longest anchor span and 100 to the shortest, so higher values anchor sooner. (2) Feather and Anti-alias are stored in selection metadata but read only when copying the selection; unlike Photoshop, they do not affect the selection channel itself. Turning Anti-alias off leaves the copied edge aliased, and Feather does not soften the marching-ants selection. Photoshop also allows Feather after selection through Select > Modify > Feather, which this app does not provide. The app Width slider is capped at 64 px; Adobe’s current desktop guide gives no maximum, while an archived Photoshop CC 2015 reference gives 1–256 px, so current-version range parity is unverified. Snap, Smooth, and Preview Feather are app-specific controls. Alt temporarily draws a freehand segment in this app; the other combination-mode modifiers and the Caps Lock, bracket, comma and period shortcuts are not implemented.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/isolate-specific-areas-in-images-with-lasso-tool.html',
      'https://helpx.adobe.com/photoshop/using/selecting-lasso-tools.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/magnetic-lasso-tool.html',
      'https://helpx.adobe.com/archive/en/photoshop/cc/2015/photoshop_reference.pdf',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://www.adobe.com/products/photoshop/feather-edges.html',
      'https://www.photoshopessentials.com/basics/selections/magnetic-lasso-tool',
      'https://www.lifewire.com/magnetic-lasso-tool-in-adobe-photoshop-4077747',
      'http://www.jkost.com/pdf/photoshop/cs3/PSTips&Tech.pdf',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html',
    ],
  },

  'magic-wand': {
    photoshopName: 'Magic Wand Tool',
    summary:
      'Click a color to select every pixel within Tolerance of it — only the adjacent ones, or the whole image if Contiguous is off.',
    purpose:
      'The Magic Wand tool selects by color and tone rather than by shape: one click takes every pixel whose value falls within Tolerance of the pixel you clicked. With Contiguous on, that flood is limited to the connected region around the click; with it off, the same color range is taken everywhere in the image, which is how a sky repeated in a reflection is caught in one click. It is at its best on large flat areas such as a plain background, and it is widely reported as unavailable on Bitmap and 32-bits-per-channel images — an exclusion Adobe states for the 32-bit half, listing the Wand by name: "All tools in the toolbox except: Magnetic Lasso, Magic Wand, …". The Bitmap half is the half no Adobe page states. Each click within one tool session adds to or subtracts from the selection, so the same tolerance can be dialled in and re-clicked until the region is right. It shares its keyboard key and its Tools-panel flyout with the Quick Selection tool, and the two are the two ways to take the same contiguous region: the Wand takes it by color similarity from a single click, the Quick Selection takes it by following an image edge with a brush, which is why the Wand is better on a flat area and the brush is better on a soft one. This description is of Photoshop 2025 through 2026.',
    options: [
      {
        control: 'New / Add To / Subtract From / Intersect With',
        detail:
          "Four buttons that set how the next click combines with the selection already on the canvas: replace it (New), union with it (Add To), subtract it (Subtract From), or keep only the overlap (Intersect With). Holding Shift/Option or Alt/Option while clicking sets the same modes for that click. The modifier bindings are per-tool in Adobe's documentation; the behaviour is identical across the wand and quick selection.",
        status: 'missing',
      },
      {
        control: 'Sample Size',
        detail:
          'Sets how much of the image is sampled to influence selection sensitivity — point sample, or a 3 by 3 or 5 by 5 neighbourhood of the clicked pixel. A wider sample averages out noise in the sampled color at the cost of picking up more of its surroundings. The menu also includes 11×11, 31×31, 51×51, and 101×101 Average options in current Photoshop.',
        status: 'missing',
      },
      {
        control: 'Tolerance',
        detail:
          "The range of selected color values, from 0 (narrow, exact match only) to 255 (broad). Adobe states the range and no default; the 32 default is a third-party claim, and one of the pages carrying it is Adobe's Photoshop Elements documentation, which is a different product. A low value selects colors very similar to the pixel you click; a higher value selects a broader range either side of it. The app uses a 0–100 scale converted to 0–255 internally.",
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/MagicWand/MagicWand.tsx:63',
      },
      {
        control: 'Smooth',
        detail:
          'Simplifies the traced boundary (0–8 px). Higher values reduce boundary complexity but can round fine details. This is an app-specific control; Photoshop does not expose Smoothing on the Magic Wand options bar.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/MagicWand/MagicWand.tsx:82',
      },
      {
        control: 'Anti-alias',
        detail:
          "On by default, per the third-party and Elements pages that state it — Adobe's current page describes the effect without naming a default. Smooths the stair-stepped edge a pixel-accurate selection leaves behind, and Adobe's own current page on softening selection edges names this tool among those that can be anti-aliased. Anti-alias applies to the selection channel.",
        status: 'missing',
      },
      {
        control: 'Contiguous',
        detail:
          'On by default, on the same third-party and Elements authority rather than an Adobe desktop sentence. When selected, only adjacent areas of similar color are taken; when deselected, every pixel using the same colors is selected throughout the entire image. The app implements 4-connected contiguity.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/MagicWand/MagicWand.tsx:77',
      },
      {
        control: 'Sample All Layers',
        detail:
          'Reported off by default, which is a CS5-era third-party claim and not an Adobe sentence. When selected, colors are sampled from all the visible layers; when deselected, only the active layer is sampled.',
        status: 'missing',
      },
      {
        control: 'Feather',
        detail:
          'Pixel radius, default 0, set before the click. Adobe\'s current desktop help page on softening selection edges (updated 2026-02-23) lists the tools that can be feathered and the wand is **not** among them. Adobe\'s mobile page for this tool (updated 2025-07-02) says to "access the more menu and adjust the **Feather** slider", and the UXP `Selection` reference has a `feather` argument defaulting to 0 on selection-creating calls. The desktop options bar as documented in 2025–2026 carries no Feather control; whether it did in an earlier release is unsettled.',
        status: 'missing',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document. This tool\'s own page ends by naming it: "Select Select and Mask to further refine or preview the selection as a mask."',
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Clicking with Shift held adds the clicked region to the current selection for that click. If pressed after the click, has no effect on that click.',
      },
      {
        keys: 'Alt',
        action:
          'Clicking with Alt held subtracts the clicked region from the current selection for that click. If pressed after the click, has no effect on that click.',
      },
      {
        keys: 'Shift+Alt',
        action:
          'Clicking with both held keeps only the overlap between the clicked region and the current selection. If pressed after the click, has no effect on that click.',
      },
    ],
    shortcuts: [
      {
        keys: 'W',
        action:
          'Selects the Magic Wand. The wand and the Quick Selection share W, so pressing it again re-selects this one rather than cycling; Shift+W is the cycling key. With no document open, W has no effect.',
      },
      {
        keys: 'Shift+W',
        action:
          'Switches between the Magic Wand and the Quick Selection tools. With no document open, Shift+W has no effect.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/magicWand.ts:3',
      'src/tools/settings.ts:126',
      'src/components/ToolbarsRight/MagicWand/MagicWand.tsx:63',
      'src/components/Main/MagicWandToolArea.tsx:58',
      'src/util/magicWand.ts:31',
      'toolbar-mapping.ts:59',
    ],
    appNotes:
      'The app exposes a 0–100 tolerance slider, Contiguous and a Smooth control, and reports the matching-pixel count. Tolerance uses the app’s four-channel RGBA distance rather than Photoshop’s 0–255 control and matching metric. The wand samples the merged visible document canvas; there is no active-layer versus Sample All Layers choice. Its click handler does not read Shift or Alt and commits a fresh selection, so Photoshop’s Add, Subtract and Intersect modes and their click modifiers are absent. Contiguous selects the 4-connected region; when disabled, every matching pixel in the image is selected. Every boundary loop is retained, including disconnected regions and holes. Ordinary results store compound contours. Results that exceed the vector-boundary budget use an authoritative packed one-bit mask when the document remains within the raster-area limit; color-based selection tools are unavailable above that limit. The app derives pixel coverage from its geometry when a raster operation needs it; it does not keep Photoshop’s editable 8-bit selection channel. Smooth simplifies the traced boundary and can change which pixels the outline covers rather than refining an alpha edge. Refine Edge and Select Similar are absent.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/automatic-color-based-selections/select-areas-by-color-with-the-magic-wand-tool.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/magic-wand-tool.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/select-by-color-magic-wand.html',
      'https://helpx.adobe.com/ca/photoshop-elements/using/making-selections.html',
      'https://www.photoshopessentials.com/basics/selections/magic-wand-tool',
      'https://www.adobe.com/products/photoshop/refine-edge.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://helpx.adobe.com/photoshop/using/high-dynamic-range-images.html',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html',
    ],
  },

  'quick-selection': {
    photoshopName: 'Quick Selection Tool',
    summary: 'Brush over an object and the selection grows along the image edges you cross; brush again to add.',
    purpose:
      'The Quick Selection tool is a brush that paints a selection. Drag over an object to expand the selection along defined image edges. Its brush settings include Size, Hardness, Spacing, Angle and Roundness, with an option for pen-pressure or stylus-wheel size sensitivity. The current Quick Selection guide lists New, Add to and Subtract from selection modes, plus Sample All Layers, Enhance Edge and Select and Mask. Adobe’s current general Intersect guide applies its instructions to “any selection tool.” A selection-combination tutorial includes Quick Selection among tools with combination options, then gives general Intersect instructions without showing a Quick Selection-specific Intersect step. These broader sources do not reconcile the dedicated guide’s shorter list, so the exact current Options-bar mode list remains unclear. Adobe’s 2019 keyboard reference separately excludes Quick Selection from the Shift+Alt/Option intersect gesture. Adobe describes the tool as expanding a selection along defined edges; it does not publish the internal edge-detection algorithm.',
    options: [
      {
        control: 'Tool presets',
        detail:
          "The preset picker every Photoshop tool carries, for saving and recalling this tool's whole option-bar state. It is the leftmost item on the bar.",
        status: 'missing',
      },
      {
        control: 'Selection mode',
        detail:
          'Adobe’s current Quick Selection guide lists New, Add to and Subtract from. Its general Intersect guide applies its instructions to “any selection tool.” A selection-combination tutorial includes Quick Selection among tools with combination options, then gives general Intersect instructions without showing a Quick Selection-specific Intersect step. Those broader sources do not reconcile the dedicated guide’s shorter list, so the exact current Options-bar mode list remains unclear. Adobe’s 2019 keyboard reference excludes Quick Selection from the Shift+Alt/Option intersect gesture. Adobe documents temporary Shift-add and Alt/Option-subtract while brushing; this app implements both gestures but has no Intersect mode.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:148',
      },
      {
        control: 'Size',
        detail:
          'The brush diameter, taken from the brush preset picker that also carries Hardness, Spacing, Angle and Roundness. The brush is the whole mechanism: the region grows outward from under the cursor and stops where the image edge is, so the brush diameter sets how much of the image the tool is allowed to reason about, and a smaller brush gives a more accurate result — which is why it is the control a user reaches for at a soft edge. Photoshop exposes size and hardness directly in the options bar.',
        status: 'partial',
        appRef: 'src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:111',
      },
      {
        control: 'Tolerance',
        detail:
          'The color similarity threshold (0–100%). Higher values include more color variation in the selection expansion. This is an app-specific control; Photoshop does not expose Tolerance on the Quick Selection options bar.',
        status: 'present',
        appRef: 'src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:129',
      },
      {
        control: 'Select and Mask',
        detail:
          'Opens the Select and Mask workspace, where the result is refined with a Refine Edge Brush for soft edges such as hair or fur, a plain Brush to add and remove by hand, and Radius, Smart Radius, Smooth, Feather, Contrast, Shift Edge and Decontaminate Colors in the Properties panel, then output as a selection, a layer mask, a new layer or a new document. This tool\'s own page ends by naming it: "Select Select and Mask to refine the selection further."',
        status: 'missing',
      },
      {
        control: 'Select Subject',
        detail:
          'AI-powered button (added CC 2020) that automatically detects and selects the most prominent subject in the image. Click the arrow beside it (added 23.5) to choose Device (local, faster) or Cloud (server, more accurate, requires internet) processing. Appears in the Options Bar when Quick Selection, Object Selection or Magic Wand is active.',
        status: 'missing',
      },
      {
        control: 'Sample All Layers',
        detail:
          'When selected, the selection is made from all the visible layers instead of only the currently selected layer, so a subject on one layer can be selected against a background on another.',
        status: 'missing',
      },
      {
        control: 'Enhance Edge',
        detail:
          "Automatically improves selection edges by making them smoother and more refined. Adobe's current desktop documentation calls this Enhance Edge; the older Auto-Enhance label appears in earlier material and in the narrow options bar mode (Preferences > Workspace).",
        status: 'missing',
      },
    ],
    modifiers: [
      {
        keys: 'Shift',
        action:
          'Temporarily adds the painted area to the existing selection while brushing. If released before the brush stroke ends, reverts to the bar mode.',
      },
      {
        keys: 'Alt',
        action:
          'Alt/Option temporarily subtracts the painted area while brushing. If released before the brush stroke ends, reverts to the bar mode.',
      },
    ],
    shortcuts: [
      {
        keys: 'W',
        action:
          'Selects the Quick Selection. The wand and the Quick Selection share W, so pressing it again re-selects this one rather than cycling; Shift+W is the cycling key. With no document open, W has no effect.',
      },
      {
        keys: 'Shift+W',
        action:
          'Switches between the Magic Wand and the Quick Selection tools. With no document open, Shift+W has no effect.',
      },
      {
        keys: '[',
        action:
          'Decreases the Quick Selection brush size. Adobe Learn directly demonstrates this key in its Compositing tutorial. With no document open, [ has no effect.',
      },
      {
        keys: ']',
        action:
          'Increases the Quick Selection brush size. Adobe’s shortcut reference documents ] for brush-size increases on Brush and Stamp tools, but does not name Quick Selection; applying it here is an inference. With no document open, ] has no effect.',
      },
    ],
    implementation: 'partial',
    implementationRefs: [
      'src/tools/quickSelection.ts:52',
      'src/tools/quickSelection.ts:95',
      'src/tools/quickSelection.ts:144',
      'src/tools/quickSelection.ts:186',
      'src/tools/quickSelection.ts:230',
      'src/tools/settings.ts:308',
      'src/components/ToolbarsRight/QuickSelection/QuickSelection.tsx:111',
      'src/components/Main/QuickSelectionToolArea.tsx:90',
      'toolbar-mapping.ts:70',
    ],
    appNotes:
      'The app offers Size (1–500 px), Tolerance (0–100%), and Add or Subtract. Adobe Photoshop also provides New selection, brush Hardness, Spacing, Angle and Roundness, pen-pressure sensitivity, Sample All Layers, Enhance Edge and Select and Mask; those controls are not implemented here. Adobe’s current general Intersect guide applies its instructions to “any selection tool.” A selection-combination tutorial includes Quick Selection among tools with combination options, then gives general Intersect instructions without showing a Quick Selection-specific Intersect step. The dedicated current guide lists only New, Add and Subtract, so Adobe’s exact current mode list is unclear. Adobe’s published keyboard-shortcut reference excludes Quick Selection from the Shift+Alt/Option intersect gesture. The app reads the merged visible document canvas, so it always samples the composite rather than offering a layer-sampling choice. It samples the stroke at fixed 25% brush-diameter spacing and grows a 4-connected RGBA-tolerance flood fill from sparse points inside each round brush stamp. This is not Photoshop’s image-edge-following Quick Selection algorithm, and the app-only Tolerance control exposes that difference. Holding Shift temporarily adds, and holding Alt/Option temporarily subtracts, for the portion of the stroke where each modifier is held. The app has no Intersect mode and does not implement bracket-key resizing or Shift+Alt intersection. Add and Subtract strokes begin from the active selection rasterized to binary pixel membership. Simple results are stored as compound contours; highly fragmented results use an authoritative packed one-bit mask. Fractional positioning and antialiased coverage are quantized when an existing selection is edited, because the app has no persistent 8-bit selection channel. Quick Selection commits its own `quick-selection` provenance, and preserves disconnected regions and holes in either representation.',
    sources: [
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/adjust-a-selection-manually.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/select-area-intersected-by-other-selections.html',
      'https://helpx.adobe.com/lt/photoshop/how-to/add-to-subtract-from-selections.html',
      'https://helpx.adobe.com/content/dam/help/en/photoshop/using/default-keyboard-shortcuts/photoshop-keyboard-shortcuts.pdf?TVGll=wnKKa',
      'https://helpx.adobe.com/photoshop/desktop/get-started/settings-and-preferences/view-keyboard-shortcuts.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/automatic-color-based-selections/paint-a-selection-with-quick-selection-tool.html',
      'https://helpx.adobe.com/photoshop/using/tool-techniques/quick-selection-tool.html',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/use-quick-selection-tool.html',
      'https://www.adobe.com/learn/photoshop/web/selection-tools-basics',
      'https://helpx.adobe.com/photoshop/web/edit-images/make-selections/automate-selections-with-quick-selection-tool.html',
      'https://asktimgrey.com/2021/04/07/controlling-the-quick-selection-tool',
      'https://helpx.adobe.com/ph_fil/photoshop/how-to/make-precise-selections-in-select-mask.html',
      'https://helpx.adobe.com/photoshop/using/create-temporary-quick-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-your-selection-and-mask.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/refine-and-soften-selection-edges.html',
      'https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/selection-tools-overview.html',
      'https://www.adobe.com/learn/photoshop/web/compositing',
      'https://www.photoshopessentials.com/basics/selections/quick-selection-tool',
      'https://cod.pressbooks.pub/photoshopmastery1250/chapter/selections',
      'https://helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html',
      'https://jkost.com/blog/2023/01/10-little-known-tips-for-working-with-tools-in-photoshop.html',
      'https://jkost.com/blog/2017/05/brushes-and-painting-tool-shortcuts-in-photoshop-cc.html',
      'https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-tool-preset.html',
      'https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/create-brush-set-painting-options.html',
      'https://www.adobe.com/products/photoshop/feather-edges.html',
    ],
  },
};

selectionDescriptions['rectangular-selection'].appNotes = [
  selectionDescriptions['rectangular-selection'].appNotes ?? '',
  'In Free or Fixed Ratio style, a press and release without area commits no selection. In Fixed Size mode, a click creates the preset rectangle from the press point.',
].join(' ');
