# Content-Aware Scale controls and layer transaction fixture

PEWORK-1379 research phase on `651c5a0ea96392ec708bbc28c0edb043bd77ba5f`.
Native Photoshop captures are pending. [PEWORK-191](../CONTENT-AWARE-SCALE.md) supplies the
seam-carving oracle. PEWORK-1380 owns the separate numerical corpus for seam energy, border
protection and enlargement. This fixture covers command admission, preview and document state.

| Case                        | Adobe Help documents                                                                                                                                                                                   | Native observation to record                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eligibility and edit target | The command is in Edit. For Background scaling, Adobe directs the user to select all first. [Scaling Help][scale]                                                                                      | Try ordinary raster with no selection, Select All and a smaller marquee. Try Background before and after Select All, a fully locked raster, text and Smart Object on separate copies. Record disabled state, prompts, any conversion and whether the document selection or entire layer is the transform target.                                                                                                                         |
| Reference and dimensions    | The options include a reference location, relative positioning, numeric X/Y, W/H percentages and an aspect lock. Adobe also describes handle dragging and Shift on corner drags. [Scaling Help][scale] | Test center versus top-left and a typed reference at nonzero origin. Record fixed and moved references, resulting bounds and rounding. Compare typed dimensions with matching handle gestures. Record aspect-link and Shift effects separately in linked and unlinked states.                                                                                                                                                            |
| Amount and protection       | Amount controls the ordinary/content-aware mix. Protect selects an alpha channel saved from a selection. Protect Skin Tones is a separate control. [Scaling Help][scale] · [Protection Help][protect]  | Compare Amount 0, 50 and 100 at fixed W/H. Compare Amount 0 with ordinary Free Transform using the same source, anchor, size and recorded interpolation. Evaluate a named subject channel versus no channel and an equal-area channel on the opposite side. Compare skin protection alone and in combination with the subject channel. Record whether options are available and whether switching a channel changes an existing preview. |
| Commit boundary             | The options bar offers Commit and Cancel. [Scaling Help][scale]                                                                                                                                        | From identical copies, capture preview then Cancel, and preview then Commit → Undo → Redo. Save the committed PSD and reopen separately. Compare the layer stack, target type/name, bounds, visible content, document dimensions, selection, named channels, history and unchanged guard layer. Record reopen fidelity separately from in-session undo behavior.                                                                         |

## Input and execution

On an 80 × 48 RGB/8 document, place a 32 × 16 raster at document coordinate (17, 9).
Coordinates below are layer-local, half-open. Paint a neutral opaque background within
the raster. Make the rectangle `[8,14) × [4,12)` a 6 × 8 subject with an asymmetric
high-contrast interior marker. Include both warm and cool patches of similar brightness
inside the subject. Use red and teal vertical stripes at `[0,2)` and `[30,32)` and a short
blue stripe along the bottom left. Clear a 2 × 2 corner patch to transparent. Add a visible
contrasting guard layer behind the raster and a hidden copy above it. For the Background case
create a separate document-sized flattened copy and record that effective target size.

Save a document-sized alpha channel named `Subject` with value 255 only at the subject
rectangle in document coordinates. Create a second channel `Opposite` with the same area at
`[20,26) × [4,12)` layer-local. Deselect to establish the whole-layer run, then create a fresh
partial marquee `[5,24) × [2,14)` for the selection run. Record source channel and raster alpha
separately. For the skin-only control, repeat with a photo containing a visible skin-tone patch
and an unrelated warm patch. The synthetic swatches give a repeatable comparison but cannot
establish a skin detector's behavior.

Start each trial from the same saved source. Use typed W = 75% and 125% with H = 100%, then
W = 100% with H = 75% and 125%, then test W = 125%, H = 75% with the aspect link off.
Use W = H = 125% for the linked case. For the off-frame case, move a fresh copy of the raster
to (−5, 9) and repeat W = 125% with a left reference. Compare the post-commit layer extent
against the canvas-clipped view to distinguish hidden pixels from discarded pixels. Repeat
representative trials at 0% and 100% and the 75% width case at 50%; retain dimensions, landmark
positions and visible alpha. Record the displayed reference coordinates before and after edits.
Test the intended exact percentage by typed input first, then compare the closest recorded
drag result rather than treating mouse rounding as pixel disagreement.

Capture the Photoshop build, OS, zoom, interpolation setting, source and destination geometry,
active target and selection, channel choices, history panel, preview screenshots and saved/reopened
pixels. Mark missing observations unmeasured. Use PEWORK-1309 and PEWORK-1310 for transform
comparison, PEWORK-1354/103 for selection and channel contracts, and PEWORK-456 for layer
transaction conventions. The existing oracle's masks and seam replay offer prototype checks;
Photoshop option values and transaction behavior require their own captures.

[scale]: https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/resize-adjust-resolution/preserve-visual-content-when-scaling-images.html
[protect]: https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/resize-adjust-resolution/specify-content-to-protect-when-scaling.html
