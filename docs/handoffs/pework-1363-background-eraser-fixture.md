# Background Eraser sampling fixture

PEWORK-1363 research phase on `eb7bbb7e262ff2496351b2aa297b636890d9a56d`.
The native Photoshop captures below are pending. The current [tool registry](../../src/tools/toolsMap.ts)
exposes Eraser and Magic Eraser, with no separate Background Eraser entry. The
[processors](../../src/tools/toolProcessors.ts) and [fill tests](../../src/tools/__tests__/fill.test.ts)
provide ordinary stroke erasing and Magic Eraser click controls. PEWORK-1298 is the adjacent
Background behavior for those tools.

| Control                                        | Adobe Help documents                                                                                                                                                                | Native capture                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sampling                                       | Continuous resamples during the drag, Once uses the first sample, and Background Swatch uses the current background color. The tool samples at the brush center. [Adobe Help][help] | Cross a color boundary in both directions. Capture partial path checkpoints and a revisit of an already erased center. Record where a subsequent dab first behaves as if sampled from the new color, and what happens if the center is transparent or partially erased.                                                                                  |
| Limits                                         | Discontiguous acts on matching color under the brush; Contiguous erases adjacent matching pixels; Find Edges is intended to preserve sharper edges. [Adobe Help][help]              | Compare a connected run and two separate islands, one inside the nominal tip and one beyond it. Capture a single click before dragging. Preserve exact alpha maps and record the reach across both a one-pixel barrier and a soft boundary.                                                                                                              |
| Tolerance, brush tip and foreground protection | Adobe lists tolerance and Protect Foreground Color as well as tip size, hardness, spacing, angle and roundness. [Adobe Help][help]                                                  | Measure matched and near-matched patches at tolerance 0, 20 and 100. Toggle protection for a green foreground while sampling green, then use a nonmatching foreground. Repeat with soft and hard tips and record alpha, footprint and selected swatches.                                                                                                 |
| Layer and selection transaction                | The cited help describes the transparency tool. The current build's eligibility, selection coverage and history need captures.                                                      | Test ordinary raster, locked raster and Background on separate copies, then an ordinary layer with a hard selection and a saved fractional selection. Record prompts, conversion, target identity, alpha, selection and history before/after. Separate a confirmed cancel/refusal from pointer release, then check undo/redo on a fresh successful edit. |

## Fixed image and gestures

Make an 80 × 48 RGB/8 document with a transparent target layer over a contrasting guard layer
that can be hidden for raw pixel sampling. Place a 48 × 32 raster on the target at (11, 7).
All coordinates below are layer-local, half-open pixels. Add the offset once to place the
pointer or selection in document coordinates.

- Fill vertical stripes x = [0,16), [16,32), [32,48) with opaque red (220,24,24), green
  (24,210,48) and blue (24,65,215). At x = 15 substitute red (204,31,29), at x = 16
  substitute green (34,186,60), and at x = 17 use green at alpha 128.
- In the green stripe, use two red islands: [19,22) × [13,16) and [27,30) × [23,26).
  Leave the unpainted color barriers between the islands and first stripe. In blue add a
  fully transparent patch [38,42) × [13,17) and a half-alpha patch [38,42) × [18,22).
- For selection cases, limit a hard rectangular selection to [5,26) × [8,20). For the
  fractional case save an alpha channel with that rectangle and a four-column ramp of
  64/128/192/255 at its left edge; load it as a selection. Retain the saved channel and
  source RGBA separately.

For the single-dab case use a 24 px circular tip centered at (12,14), hardness 100%, low
fixed spacing, tolerance 0 and foreground protection off. The first island lies inside
the nominal 12 px radius; the second lies beyond it. For crossing use a 12 px tip and a
horizontal drag from (8,18) to (43,18) via unit steps at a fixed cadence, then reverse on a
fresh copy. With the same settings, take prefixes ending at x = 14, 17, 22, 32 and 43.
Treat separate prefix trials as committed outputs, and capture the live preview separately
for sampling-time observations. Use green as Background Swatch, then rerun with red.
Use the same original for each trial. Capture the setting values and the actual sampled
coordinates, including a one-pixel center offset check near the color boundary.

Compare raw layer RGBA at the known islands, the adjoining edge, color/alpha patches and a
far connected pixel. Preserve full difference masks, target/guard geometry, before/after
layer type, history cursor and selection state. Record Photoshop build, OS, zoom, DPR,
input type, brush settings, stroke timing and document color profile. Keep unmeasured
cases open. Compare donor behavior by revisiting an erased center within a stroke and
then in a new stroke. Report observed output without assuming an immutable donor.
Bring measured contract changes to the existing selection, raster, and history owners
before introducing a versioned stroke or new scratch allocation.

[help]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/change-pixels-to-transparent-with-the-background-eraser-tool.html
