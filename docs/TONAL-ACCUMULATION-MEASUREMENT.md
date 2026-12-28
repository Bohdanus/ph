# Measuring how Dodge, Burn and Sponge accumulate (PEWORK-165)

This app applies one tonal pass over the stroke's coverage: holding still, moving
slowly or crossing the same pixels again within one press adds nothing. Whether
Photoshop behaves the same is **not measured**. Until it is, the behaviour is not
changed. This page is the procedure that answers it.

The cases are in `scripts/measure/tonal-accumulation/protocol.json`; the fixtures
and the analysis are beside it.

## Record

Write `meta.json` in the results directory. Every field is required:

```json
{
  "application": "Adobe Photoshop",
  "version": "exact version and build from About",
  "os": "name and version",
  "colourProfile": "sRGB IEC61966-2.1",
  "bitDepth": 8,
  "brushTip": "round tip, and the preset it came from",
  "inputDevice": "mouse, pen or scripted events, with pointer settings",
  "exportMethod": "the export command and its settings",
  "recordedBy": "who",
  "recordedAt": "date"
}
```

## Perform

1. Create the fixtures, outside the repository:

   ```bash
   node scripts/measure/tonal-accumulation/fixtures.mjs /tmp/tonal-fixtures
   ```

2. List the cases with their points, probes and settings:

   ```bash
   node -e "import('./scripts/measure/tonal-accumulation/protocol.mjs').then((m) => console.log(JSON.stringify(m.expandCases(), null, 1)))"
   ```

3. For each case open the fixture it names at 100 %, assign nothing and convert
   nothing. Set the tool, mode, size, hardness, spacing, range, exposure or flow,
   Protect Tones, Vibrance, the airbrush button and the selection (a rectangle as
   `[x, y, width, height]`). Turn off smoothing and pressure control.
4. Perform the gesture through the listed image coordinates:
   - `hold`: press at the point, keep still for the given seconds, release.
   - `path`: one press; move at constant speed. With `passes` 3, go out, back and
     out again before releasing. The seconds are the whole press.
   - `strokes`: the same path as separate presses, releasing each time.
   - `cross`: one press through the listed points, crossing its own path.
5. Export a PNG named `<case id>.r1.png`, undo, and repeat for `r2`. A case with
   one repeat is reported as inconclusive.

Timed gestures by hand are only as good as the hand. A scripted pointer that
posts events on a fixed schedule is better; say which was used in `inputDevice`.

## Analyze

```bash
node scripts/measure/tonal-accumulation/analyze.mjs <results> --out report.json
```

The report gives each case's mean absolute change at its probes, the spread
between repeats and, per tool and airbrush setting, one of:

| Model          | Meaning                               | What the app would need                       |
| -------------- | ------------------------------------- | --------------------------------------------- |
| `coverage`     | neither time nor distance adds        | keep it, add qualification tests              |
| `distance`     | more passes in the same time add      | spatial deposition along the stroke           |
| `time`         | longer holds or slower passes add     | recorded deposition samples, replayed exactly |
| `combined`     | both                                  | both                                          |
| `inconclusive` | a case is missing, unrepeated or flat | measure again                                 |

A difference counts only when it exceeds one level plus the repeat spread of the
two cases compared. It reads as "no accumulation" only if that margin is under half
of one pass; otherwise the comparison is `undecided` and the model `inconclusive`.
A longer or repeated gesture that deposited less than its control is `less`, which
also leaves the model `inconclusive`.
A time model must not depend on the display rate, the clock at replay or how the
browser batched pointer events.

To compare two applications, run the same cases in both and pass
`--compare <other-results>`. Each case is scaled by that application's own single
pass first, so a different tone curve alone is not reported. A case is listed as
`differs`, or as `undecided` when a repeat or one side is missing, the single pass
is too weak to scale by, or the multiples are not known to within half a pass; the
spread of the single pass counts against them.

This app has no airbrush button and no spacing setting for these three tools, so
the `-airbrush` groups and the `spacing-1` and `spacing-100` variants cannot be run
in it. For the other groups its expected answer is `coverage`.

## Limits

Probes are flat patches: the analysis measures the amount deposited, not edge
shape or the colour model. The `variant.*` cases are reported as numbers for a
person to compare, not classified. Sixteen-bit PNGs are read; other bit depths
and profiles have not been tried.
