# Brush smoothing and airbrush timing fixture

PEWORK-1370 research phase on `93b2196c53f727729df12b4a86e418d589d3d961`.
Native Photoshop captures remain pending. PEWORK-1297 owns the wider Brush/Pencil comparison;
PEWORK-370 and PEWORK-371 qualify the existing timing utilities.

| Case                             | Adobe Help documents                                                                                                                                              | Native capture                                                                                                                                                                                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Smoothing amount                 | Brush and other supported tools expose smoothing from 0 to 100. Higher amounts can delay the preview. [Stroke smoothing][smoothing]                               | Repeat the same timed corner path at 0, 10, 50 and 100. Capture displayed tip/ink lag, corner deviation and final endpoint after release. Record screenshot or video timestamp uncertainty.                                                                                 |
| Pulled string, catch-up, release | Adobe documents a trailing anchor, catching up when paused, and a separate release option. [Stroke smoothing][smoothing]                                          | At amount 50, toggle each option on and off independently. Pause at the corner and capture the ink front at pause start, end and after button release. Then repeat with both catch-up options together. Record option availability and actual states.                       |
| Adjust for Zoom                  | Adobe describes a zoom adjustment to maintain smoothing behavior. [Stroke smoothing][smoothing]                                                                   | Replay equal layer-local trajectories at 50%, 100% and 200% zoom, converting through each zoom and pan once. Compare image-space lag and corner deviation with the option off and on.                                                                                       |
| Stationary airbrush              | Holding the mouse without moving builds paint with Airbrush enabled. Adobe describes flow building color up to opacity during a stroke. [Brush and Pencil][brush] | Capture a tap, plus 120 and 600 ms stationary holds on fresh overlays, with Airbrush off and on. At opacity 50%, compare flows 10 and 50 and include a 100% opacity reference. Measure center and off-center alpha, boundary, and any paint after release.                  |
| Abort and input batching         | Adobe's pages leave event batching, interruption behavior, and timer constants unspecified. [Stroke smoothing][smoothing] · [Brush and Pencil][brush]             | Compare delivered sample partitions with equal coordinates and sample times. Record which partitions the input driver can actually deliver. Capture a successful release separately from a confirmed cancel or focus loss. Then compare a fresh stroke to detect carryover. |

## Fixed inputs

Use a 256 × 192 RGB/8 document with a transparent paint layer over a visible neutral guard layer.
Use a hard round brush, 12 px diameter, black, normal blend, and record preset spacing and the
Brush Settings. Turn off pressure overrides, dynamic tip settings, symmetry and Airbrush for the
geometry tests. Record any settings the installed build cannot disable.

Use layer-local pointer positions with time measured from press. For the unpaused path use
`(48,96,0 ms)`, `(88,56,120 ms)` and `(128,96,240 ms)`, with evenly spaced intermediate
samples every 20 ms on each segment. For the pause variant stop at (88,56) from 120 through
420 ms, then traverse the same final segment over 120 ms and release. For the release-only
control stop at the corner and release immediately without the pause. Record the actual sent
samples, zoom, pan, DPR, platform, Photoshop build and input device. A manually drawn gesture
may confirm visible controls but does not support timing comparisons.

For dwell use a fresh overlay, a soft round brush of the same size, and a stationary pointer at
(160,96). Sample saved paint-layer alpha at the center and radial offsets 2 and 4 px. Record
both first-contact and post-release frames without merging with the guard layer. Use a frame rate
and timestamp precision sufficient for the lag being claimed. Compare results with the
tap baseline to distinguish the first dab from stationary buildup.

For local batching diagnostics use the same timed samples in singleton events and in grouped
delivery, including a split immediately before the corner. Keep sample chronology stable and
log actual event delivery. Compare completed output, the preview at equal input boundaries and
undo/redo after idle. In a separate cancellation trial record whether a supported cancel restores
the paint layer, leaves history untouched, stops any emitter and avoids carrying debt into the
next stroke. Do not equate release or an event-driver failure with successful cancellation.

## Repository comparisons

- [Current smoothing](../../src/tools/brush.ts) blends each interior point toward the midpoint
  of its two neighbors and keeps endpoints fixed. In the three-sample path (0,0), (10,10),
  (20,0), the middle y values at 0, 10, 50, 100 are 10, 9, 5, 0. The sample ahead is needed for
  that rule. The actual drawing path in [draw.ts](../../src/util/draw.ts) applies it over the
  sampled path for rendering.
- The [stabilizer](../../src/util/brush-stabilizer.ts) and
  [airbrush emitter](../../src/util/brush-airbrush.ts) provide existing timed reference
  utilities. Their constants and debt behavior describe this repository. Adobe Help gives
  no numerical leash, deposition rate or timer budget.
- For future integration compare preview and commit with an exact committed replay fixture.
  Record accepted geometry or deterministic dab inputs once. Verify an idle replay neither
  re-reads wall time nor changes the result. Retain the renderer for existing history and
  check that the new path fits admitted cadence and work limits.

[smoothing]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/create-smoother-more-polished-brush-strokes-with-stroke-smoothing.html
[brush]: https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/paint-with-brush-or-pencil-tool.html
