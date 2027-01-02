# RGB channel visibility and edit-target fixture

PEWORK-1356 research phase on `ea525fd23649f5e86ab4ac6813cda039911a8d1e`.
Native Photoshop captures remain pending. The [editor panel layout](../../src/contexts/PanelLayout.tsx)
currently registers History and Layers. The [feature inventory](../FEATURES.md) records the missing
Channels panel. Existing Levels and Curves processor coverage is a separate baseline.

| Case                              | Adobe Help documents                                                                                                                                                                  | Native capture                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Composite and individual channels | RGB has three component channels and a composite view. The eye column controls visibility, and selected rows are highlighted. [Channels overview][overview] · [Channels panel][panel] | Record visible eyes and highlighted targets separately for RGB, R, G, B and pairs. Toggle visibility without clicking a row, then click a row. Record which action changes target or view and whether the history state changes.                                                                                   |
| Display mode                      | The interface preference can show component channels in color. An alpha channel can be displayed with the composite. [Channels panel][panel]                                          | Compare one visible component with the preference off and on. Enable a saved alpha overlay beside the composite and capture both display and raw RGBA. Switch back to RGB and confirm the viewing-only run preserves source channels, mode, layer type and saved pixel output.                                     |
| Editing and multi-selection       | Adobe describes selecting multiple rows and distinguishes viewing from editing. [Channels overview][overview]                                                                         | Compare paint, Levels, Curves, Copy and Paste for composite, one component and two highlighted components. Record disabled commands, actual target and resulting component values. Help's general description does not establish how each command handles multiple highlighted channels.                           |
| Channel-as-selection              | Adobe documents loading an alpha channel through the panel button or a modified thumbnail click. [Save and load selections][selection]                                                | Try the thumbnail gesture and the panel command on Red and on a named alpha channel. Record resulting coverage and confirm that the color channels are unchanged. Compare no selection with an existing selection using a separate trial.                                                                          |
| Layer and export boundaries       | The Channels panel displays color components while Layers provide image structure. The cited help does not settle these per-command boundaries.                                       | Repeat across a partially transparent top layer and an opaque lower layer. Record the active layer and whether the edit affects the layer, mask, or rendered composite. Export PNG while Red alone is visible, restore RGB and export again. Compare decoded pixels rather than screenshots or encoded file bytes. |

## Fixed inputs

Use a tagged sRGB RGB/8 document with a 16 × 12 opaque layer filled with (20,100,220,255).
Fill a 4 × 4 corner block with (140,60,30,255) as a control. Select Red and make one
fully opaque Normal paint mark with hard edges, using a red component value of 180. Sample
an interior pixel well away from antialiasing. The candidate isolation result is
(180,100,220,255); treat the native gesture, target and actual value as unmeasured.
For Levels and Curves, save the applied settings and compare G, B and alpha independently
from the changed R value. Avoid assuming that a grayscale foreground value maps to a
channel byte without checking the active profile and selection.

For the layer control, add a separate 8 × 8 top raster at (4,2) with RGBA (60,160,40,128).
Keep a saved alpha channel with four uniform stripes 0/64/192/255 and a separate layer mask
with a different shape. Capture the selected layer, mask, visible eyes and highlighted target
for every operation. Use fresh copies for editing, viewing-only, multiselect and export.
Treat source layer pixels, composite pixels and channel thumbnail display as separate readings.

For every run record Photoshop build, OS, profile, document depth, display preference,
selected/visible channels, command outcome, layer identity, sampled bytes and history cursor.
Capture Undo/Redo after an accepted edit, and include a switch from one open document to
another before retrying any stale edit gesture. Leave absent observations unmeasured.

Reuse PEWORK-321/224 for Levels and Curves, PEWORK-103 for selection authority, PEWORK-1335 for
PSD metadata and PEWORK-1343 for layer protection. Retain the existing compositor and history
ownership. This fixture covers 8-bit RGB.

[overview]: https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/channels-in-photoshop.html
[panel]: https://helpx.adobe.com/photoshop/desktop/adjust-color/hdr-and-channel-manipulation/manage-channels-in-the-channels-panel.html
[selection]: https://helpx.adobe.com/photoshop/desktop/create-masks/layer-masks/save-and-load-selections.html
