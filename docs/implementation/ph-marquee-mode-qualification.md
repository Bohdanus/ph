# Marquee mode qualification (PEWORK-1304)

**Research receipt**, 2026-12-27. Current-code baseline `e39e17ba7aca78dc91fbfc6fc7f92dc30616009a`.
This is not a new selection schema, interaction decision, or implementation of combination modes.
It is one research slice for PEWORK-103 (selection algebra) and PEWORK-107 (marquee integration).
Native Photoshop is not available in this environment; none of the native timing/geometry results below are measured.

## Sources and evidence boundary

- Adobe, [Make selections with marquee tools](https://helpx.adobe.com/photoshop/desktop/make-selections/get-started-selections/make-selections-with-marquee-tools.html): New/Add/Subtract/Intersect options, Normal/Fixed Ratio/Fixed Size, modifier-constrained geometry, release guidance and Space reposition. Establishes documented capabilities, not a complete event-order oracle.
- Adobe, [Add to and subtract from selections](https://helpx.adobe.com/ph_fil/photoshop/how-to/add-to-subtract-from-selections.html): Shift adds, Alt/Option subtracts, Shift+Alt/Option intersects. Does not resolve every collision between operation modifiers and geometry modifiers.
- The current routes are [`RectangularSelectionToolArea`](../../src/components/Main/RectangularSelectionToolArea.tsx), [`useRect`](../../src/hooks/useRect.ts), [`EllipticalSelectionToolArea`](../../src/components/Main/EllipticalSelectionToolArea.tsx), [`ellipticalSelection`](../../src/tools/ellipticalSelection.ts), and [`useSelectionHistory`](../../src/contexts/useSelectionHistory.ts). The rectangle uses `getActiveRectangularSelection` to decide whether to edit the prior rectangle; ellipse routes an inside press over an active mask to its move arm. Neither has a common four-mode combination consumer. `commitSelection(..., 'create')` appends a selection and deactivates the previous one; `move` retains the active identity; `replace` discards the previous set. An inactive prior selection is not part of the effective mask.
- [`selection`](../../src/util/selection.ts) and [`selection-mask`](../../src/util/selection-mask.ts) are existing point and packed-mask consumers. The tests use them, not a proposed alternative model.

## Reproducible hard-mask oracle

Create a fresh 8 x 8 document, one unchanged raster layer, no feather or antialias for the rectangular mask comparison. For native, use a self-authored image whose pixel at `(x,y)` has unique RGB `(29*x+3, 29*y+5, 17)`, alpha 255. Keep a baseline copy. Document-local x/y each range from 0 to 7, top left `(0,0)`. `#` denotes a selected pixel centre; `.` is unselected. The app harness also uses a nonzero world origin `(30,40)` to expose coordinate confusion.

```text
A        B        Add      Subtract Intersect
........ ........ ........ ........ ........
........ ........ ........ ........ ........
..####.. ........ ..####.. ..####.. ........
..####.. ........ ..####.. ..####.. ........
..####.. ....#### ..###### ..##.... ....##..
..####.. ....#### ..###### ..##.... ....##..
........ ....#### ....#### ........ ........
........ ....#### ....#### ........ ........
```

A is a drag `(2,2)->(6,6)`, B is `(4,4)->(8,8)` at pixel boundaries (pixels 2–5 and 4–7 inclusive). For an outside press, draw B in reverse from `(8,8)` towards `(4,4)`. Expected mathematical hard-mask coverage with a prior effective A:

| Operation | Fixture result | Count |
| --------- | -------------- | ----: |
| New       | B              |    16 |
| Add       | A OR B         |    28 |
| Subtract  | A AND NOT B    |    12 |
| Intersect | A AND B        |     4 |

These are exact set operations, **not an assertion that the app or native reference implements these modes**. The qualification test first verifies the independently enumerated rows against Boolean membership and the real packed-mask encoder / point reader. Repeat with disjoint B and wholly contained B; record empty-result behavior rather than inferring it from a selection ID. For ellipse, use the same drag endpoints but compare the actual contour-derived masks, not the rectangular counts; antialias coverage must be measured separately.

## Native capture matrix

For every cell, reset to the same pristine layer and baseline selection A (also repeat the relevant rows with no prior selection). Run in a licensed pinned desktop Photoshop build; record build, OS, input device, document zoom, style, antialias, feather and visible mode. Capture the precise press/move/up plus key down/up ordering, the visible mode and final mask. Save selection coverage to a separate alpha channel or extract it in a separate verification copy **after** recording History, so measurement does not become an extra edit. Compare underlying RGBA before/after; record History length/names and mask at each Undo and Redo step. If the operation is cancelled or a no-op, record whether the old mask is retained and whether History changes. All native rows remain **unmeasured**; public help is not a substitute for this receipt.

| Gesture / operation                                              | Native capture required                                                                                                      | Current code evidence                                                                                                                                                                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New, Add, Subtract, Intersect selected in toolbar, outside press | A/B rows for each mode; repeat inside A and near border                                                                      | No common mode route; current rectangle outside creates B and leaves A inactive.                                                                                                                                                  |
| Shift, Alt/Option, both held **before** down                     | Start outside then inside, with/without prior A; record operation vs move vs geometry                                        | Rectangle inside+Shift moves same ID; ellipse inside+Alt moves same ID. No combination latch.                                                                                                                                     |
| Start unmodified, press Shift/Alt/both **after** down            | Compare fresh and prior-mask gestures; release key before up and after up; repeat both release orders for combined modifiers | Both sample Shift/Alt during create and on up. Shift removed before up restores non-square geometry; Shift first held at up constrains equal axes.                                                                                |
| Centred drag                                                     | `(4,4)->(6,5)` with Alt only on up, and Alt held from down                                                                   | Actual rect contour bounds `(2,3) 4x2`; ellipse `(3,3.5) 2x1` (world origin excluded). Current discrepancy, not an operator decision.                                                                                             |
| Space during fresh gesture                                       | `(1,1)->(3,3)`, Space, move `(4,5)`, release Space then pointer; also reverse release order, with mode modifier held         | Both consume `temporary-hand` state and reposition `(2,3) 2x2`; browser keyboard routing not mounted by this fixture.                                                                                                             |
| Fixed Ratio and Fixed Size                                       | Ratio 2:1 on uneven drag; size 4x2 click and drag; test Shift/Alt and each mode                                              | Both yield 2:1 bounds; fixed-size click produces 4x2 centered bounds. Interactions with mode modifiers unqualified.                                                                                                               |
| Click without drag                                               | Inside A, outside A, no A; Normal and fixed-size; all modes                                                                  | Outside Normal click keeps A, no history step. Native deselect behavior unknown.                                                                                                                                                  |
| Edge release and cancellation                                    | `(4,4)->(9,9)`; repeat reverse, corners, Alt growth; Escape, lost capture, pointercancel                                     | Current rect 16 pixels, ellipse 15 (first row `.....###`, next three `....####`), no raster edit. Foreign release/cancel ignored and owning cancel restores A in mounted cases. Actual native/browser capture remains unmeasured. |
| Empty/disjoint/contained results                                 | Determine effective mask, stale draft, no-op/empty history and Undo/Redo                                                     | Boolean fixture only; combination behavior not implemented.                                                                                                                                                                       |

## Executable current-app receipt

Run:

```sh
npx vitest run src/components/Main/__tests__/marquee-mode-qualification.test.tsx
```

The fixture mounts the actual rectangle and ellipse tool areas plus `StoreProvider`, uses the real pointer-validation and history-write paths, and supplies tool options, canvas context, bounding box, capture methods and a synthetic pixel sentinel. It checks the accepted selection after release (no edit on movement), active ID, document gesture and preview cleanup, legacy/durable replay at mapped cursors, and unchanged live bitmap identity, position, operations and sentinel bytes. Ellipse contour bounds exclude padded storage bounds. This is jsdom characterization, **not** native Photoshop or real-browser painting/keyboard verification, nor actual Undo/Redo presentation navigation; the latter still needs integration and native evidence. It does not assert feathered coverage or use a new runtime mask implementation.

The known current gaps are lack of shared New/Add/Subtract/Intersect authority, incompatible Alt geometry between areas, modifier ambiguity on a prior mask, and outside zero-size click retaining the old selection. Do not treat these as native requirements until the capture matrix resolves them.

## Integration handoff

1. PEWORK-103 defines the single approved hard-mask algebra and empty result semantics. Do not add a competing codec or persist mode-specific selection copies. PEWORK-107 owns marquee adapters/toolbar modes; resolve the native matrix before modifying runtime timing or geometry.
2. Separate operation intent from live geometry modifiers only after the native event-order receipt. Use the existing document-gesture ownership and temporary-hand channels from PEWORK-603/1077; do not broaden pointer-release or keyboard side effects. Preserve prior mask on rejected/cancelled gestures and commit at most one accepted history transition.
3. Exercise the exact A/B rows through each real mode, both shape adapters, then the existing point and raster consumers. Test feathered behavior with PEWORK-1303's approved consumer; no new feather authority in this slice. Extend the tests to exercise actual history navigation on both backends and verify real layer RGBA via a browser fixture before calling parity complete.
4. Release only against the reviewed native behavior and shared algebra. The executable fixture characterizes old behavior and should be updated deliberately when the corresponding approved product change lands.
