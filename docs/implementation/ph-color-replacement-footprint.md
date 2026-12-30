# Color Replacement footprint reference (PEWORK-1365)

The [Adobe Photoshop CC 2015 reference, Color Replacement tool](https://helpx.adobe.com/archive/en/photoshop/cc/2015/photoshop_reference.pdf)
describes Contiguous in terms of connected areas of the sampled color, Discontiguous in terms of
matching pixels under the pointer, and Find Edges in terms of connected areas with sharper shape
edges. It distinguishes Continuous sampling during the stroke from Once sampling at its start.
The reference gives no pixel-level Contiguous boundary, connectivity, or edge falloff. The
brush-bounded Contiguous hypothesis needs a native capture on a named build.

## Editor baseline

The [recorded footprint test](../../src/tools/__tests__/color-replacement.footprint.test.ts)
passes an argument set from before Mode through the registered raster processor. Its 16 × 16
opaque inputs are also available as lossless PNGs for native capture. At tolerance and
smoothness zero and full opacity, the test pins the complete changed-pixel support and alpha.

| Input        | Point and editor radius | Contiguous                                 | Discontinuous                         |
| ------------ | ----------------------- | ------------------------------------------ | ------------------------------------- |
| Uniform blue | (6.5, 8.5), 1 px        | All 256 pixels                             | Only pixel (6, 8)                     |
| Islands      | (6.5, 8.5), 3 px        | All 112 pixels in columns 0–6, plus (8, 8) | Columns 4–6 in rows 6–10, plus (8, 8) |

In the islands fixture, the matching island at (8, 8) is reachable as its own seed. The matching
block at x ≥ 11 is outside the tip and across a nonmatching gap. The editor currently exposes two
Limits values. Its Current/All Layers field describes the sampled layer source. Adobe's
Continuous/Once describes when the sample is taken. Keep these axes distinct in the capture.

## Native capture

Run from the repo root with the repository's Node version and dependencies installed.

```sh
node scripts/export-color-replacement-footprint.mjs /tmp/ph-color-replacement-footprint
```

Record the exact Photoshop build, OS, input profile, document depth, zoom, pointer device,
foreground RGB, tool settings, and export settings. Use an 8-bit RGB document with the sRGB
profile assigned to the input and keep that profile through export. Use a single unlocked raster
layer, Color mode, red foreground (255, 0, 0), circular tip, tolerance 0%, and disable pressure
controls. Use Once sampling unless the case specifies otherwise. Record any setting the build disallows. Zoom to place the cursor at the named pixel
centers without resampling the document. Measure native Size using the fixture rather than
assuming that twice the editor radius yields the same support.

| Input                                  | Gesture and variations                                                                                                                                                                                                                                                                     | Measurement                                                                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uniform.png`                          | Click (6, 8) with displayed Size 1 and 2, using each Limits value. If a click makes no mark, capture that separately and repeat with a one-pixel drag (6, 8) to (7, 8).                                                                                                                    | Changed-pixel set, bounds, and change at (15, 15).                                                                                                                         |
| `islands.png`                          | Click (6, 8), using Size 6 and each Limits value. If a click makes no mark, record that and use a one-pixel drag from (6, 8) to (5, 8) within the blue block. Repeat with Size 8, hardness 0% and 100%, and Anti-alias off and on. Compare single and repeated strokes as described below. | Check (5, 8) and (0, 8) on the connected area, (8, 8) on the near island, (11, 8) on the remote block, and (7, 8) on the barrier. Save edge RGBA and repeated-pass deltas. |
| `sampling-split.png`                   | Drag from (4, 8) through (7, 8), (8, 8), and (11, 8) with Size 4 and each Limits value, first with Once and then Continuous.                                                                                                                                                               | Compare changes on both sides of the color seam. Preserve the stroke direction and event coordinates or a capture of the stepped gesture.                                  |
| `uniform.png` and `selection-mask.png` | Save the mask's grayscale values as an alpha channel and load that channel as the selection. With Size 6 and each Limits value, compare a horizontal drag from (4, 8) to (12, 8) with and without the selection.                                                                           | Verify selection values 255, 128, and 0 in columns 0–6, 7–9, and 10–15. Compare corresponding output RGBA with the unselected capture.                                     |

For the repeated-pass comparison, save outputs after one stroke and after two identical strokes.
Once can resample the recolored center in the second stroke. To isolate accumulation with the
original target color, run a separate one-versus-two comparison using Background Swatch fixed to
blue (20, 20, 200). If the build lacks this setting, record resampling as a confounder.

Start every case from a fresh input except for the deliberate repeated-pass comparison. Export an
untouched control via the same PNG path. Check that the decoded control matches the fixture RGBA
before counting differences. If the control differs, save both and resolve the color or export
conversion first. Compare decoded RGBA at identical coordinates, keeping input, control,
post-stroke PNG, and settings together. Record total changed pixels, their coordinates, minimum
and maximum x/y, and probe RGBA before and after. Record any alpha differences separately.

Native outputs are pending. The app cases establish the existing processor contract. A new
footprint requires the native evidence, a mounted app capture, and an explicit compatibility
path for previously recorded raster operations. Sampling, selection coverage, and admission
remain tracked under PEWORK-1366, PEWORK-445, and PEWORK-1367 respectively.
