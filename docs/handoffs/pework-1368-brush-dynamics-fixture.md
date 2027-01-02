# Brush tip and dynamics fixture

PEWORK-1368 research phase on `eb7bbb7e262ff2496351b2aa297b636890d9a56d`.
The native Photoshop captures below are pending. PEWORK-1297 owns the wider paint comparison,
PEWORK-1370 owns smoothing and dwell, and PEWORK-586 and OVR2 supply the existing constraints.

| Case                               | Adobe Help documents                                                                                                                                                | Native capture                                                                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tip shape                          | Brush Tip Shape exposes size, angle, roundness and spacing. [Custom brushes][custom]                                                                                | Measure single-mark bounds and principal axis at angle 0°/45°/90° and roundness 100%/50%. With dynamics off, compare placement at spacing 25%/75%/100% on the same straight drag. Measure in image pixels at each size.                                                       |
| Custom tip and preset              | Adobe describes defining a brush from selected content, saving a preset, optionally including tool settings or color, and exporting a set. [Custom brushes][custom] | Make the asymmetric grayscale tip below. Capture the saved and reloaded preset's tip, orientation, dimensions and alpha at each swatch. Separately test preset export with and without tool settings and color.                                                               |
| Pressure size and minimum diameter | Shape Dynamics exposes pen pressure and a minimum diameter. [Brush dynamics][dynamics]                                                                              | With size pressure enabled only, measure mark extent at 0/.25/.5/1 pressure and minimum diameter 0%/25%. If zero pressure prevents contact, record the missing dab and a separate smallest accepted contact. Run an equivalent ordinary mouse input without pressure data.    |
| Opacity and flow                   | Transfer exposes controls for opacity and flow, including pen-based input and minimums. [Brush dynamics][dynamics]                                                  | Toggle opacity and flow pressure separately. Compare center alpha and footprint at each pressure. Repeat at low flow on overlapping dabs and compare with isolated taps. Inspect toolbar pressure overrides separately from Brush Settings controls.                          |
| Tilt, scatter and texture          | Adobe documents tablet-based angle/roundness controls and separate Brush Settings groups. [Brush dynamics][dynamics] · [Brush Settings][settings]                   | On compatible hardware repeat fixed force at neutral and opposing tilt offsets. For scatter/texture enable one group at a time and repeat the same stroke after reopening the preset. Record the observed repeatability and dependency on device, asset or application build. |

## Fixed inputs and capture

Use a 320 × 200 RGB/8 document with a transparent paint layer and separate neutral guard layer.
Set Brush to Normal, black, 32 px, 100% opacity and flow, zero smoothing, Airbrush off, and turn
off all optional dynamics for the baseline. Record the chosen hard round preset and export it
once. Save subsequent trials as variants of that baseline, changing one setting per trial unless
testing a specific interaction.

Create a 32 × 32 grayscale source over white. Fill the rectangle `[5,11) × [6,25)` black,
`[11,22) × [19,25)` with gray 128, and `[22,27) × [8,13)` with gray 192.
Define the whole selection as a tip. Save the original image, preset file and exact setting
manifest. Capture the monochrome stamp on transparency; compare spatial orientation and the
relative alpha of the three interior swatches. Record any cropping or normalization of the tip.

Stamp at (52,48), (108,48), (164,48), and (220,48) on independent layers for the four pressure
levels. For pressure-controlled line buildup, draw from (40,120) to (280,120) with equal 4 px
layer-local steps using a constant pressure per trial. For spacing use an additional 16 px tip
and capture edge and center profiles over the same straight run. If marks overlap, report bounds
on detectable spacing rather than inventing individual centers. Record button transitions,
pressure, device-reported tilt, pixel-coordinate mapping, actual timestamps, Photoshop build,
OS, hardware, driver and pressure calibration. Synthetic browser pointer events qualify the
repository harness only. A compatible pen or validated native event driver is required to
measure Photoshop pressure behavior.

Compare positive, missing and mouse pressure separately. Sample alpha on the paint layer at a
fixed position and compute nonzero and half-peak bounds; use the same thresholds across trials.
After a successful stroke, change the active preset, undo/redo and verify the accepted pixels
against the original. Repeat save/reopen separately from in-session replay.

## Repository baseline and acceptance

The current [preset](../../src/tools/brush.ts) stores paint settings and width/alpha, with no tip
asset identity. The [brush engine](../../src/util/brush-engine.ts) provides circular falloff and
fixed spacing of 1%–100% of diameter within the existing tip size bound. The
[tip LUT](../../src/util/brush-tip.ts) is a separate reference. Keep covered sizing, spacing and
admission limits when qualifying additional behavior. Future accepted stroke inputs should
snapshot immutable settings and tip asset version. If stochastic behavior is added, verify
deterministic replay independently of later preset edits and budget worst-case stamp footprint
and count. Do not treat repository geometry or random seeds as Photoshop measurements.

[custom]: https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/create-brush-set-painting-options.html
[dynamics]: https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/fill-objects-selections-layers/brush-dynamics-settings.html
[settings]: https://helpx.adobe.com/photoshop/desktop/apply-painting-techniques/brushes-presets/display-brush-panel-brush-options.html
