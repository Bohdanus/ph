# History Brush: source and fixture matrix (PEWORK-1353)

**Status: research only. Nothing is implemented** (`FEATURES.md` lists the History Brush as absent) and **no Photoshop
capture has been made**, so every statement below about Photoshop is a claim from a secondary source, to be checked.
Adobe's help pages were not read: `helpx.adobe.com` refuses automated fetches.

- [A] Adobe's "paint image states" help page, only as summarised on the card by an earlier research pass: the brush
  paints from the selected state or snapshot, on the same layer unless the source is a merged snapshot

- [B] [Editing History States](https://flylib.com/books/en/4.462.1.123/1/), an excerpt from _Photoshop CS Savvy_
- [G] [How to Use the History Brush Tool](https://www.geeksforgeeks.org/computer-science-fundamentals/how-to-use-the-history-brush-tool-in-photoshop/) (GeeksforGeeks, updated June 2024)
- [C] [An Adobe Community thread](https://community.adobe.com/t5/photoshop-ecosystem-discussions/history-brush-error/m-p/12928504)
  on the "does not contain a corresponding layer" refusal, seen only through a web-search summary

## Matrix

| Subject                    | Published                                                                    | This app                                                        | Still needed                               |
| -------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------ |
| Choosing the source        | the Source column of a History state or snapshot [B]                         | a linear `HistoryItem[]` with ids and a cursor                  | record the row id, never the cursor index  |
| Snapshots                  | of the full document or of a single layer [B]                                | none                                                            | a snapshot model; merged layers unverified |
| Which pixels               | the same layer of the source; all layers only from a merged snapshot [A] [B] | layers keep their id across replay                              | match by layer id; composite for merged    |
| Layer absent in the source | refused [C]                                                                  | can be told from the layer id                                   | a message; no History row                  |
| Layer deleted or reordered | not stated                                                                   | reorder keeps the id; a deleted layer takes no paint            | capture                                    |
| Crop or resize since       | not stated                                                                   | document frame changes are History rows                         | capture; refuse until known                |
| Options                    | brush tip; mode (Normal), opacity 0 to 100%, flow [G]                        | Brush stroke semantics are under review (PEWORK-1297)           | reuse the Brush writer, no second engine   |
| Hardness, spacing          | not stated                                                                   | same Brush tip                                                  | capture                                    |
| Selection                  | not stated                                                                   | selection coverage is under review (PEWORK-1303)                | capture                                    |
| Locks, Background          | not stated                                                                   | a whole-layer lock exists; separate protections are PEWORK-1343 | capture                                    |
| Partial alpha              | not stated                                                                   | straight-alpha layers                                           | capture                                    |
| History entry              | not stated                                                                   | one row per finished stroke is what every paint tool does       | confirm the name                           |

The Art History Brush is a separate tool with its own algorithm and is out of scope.

## What this app's History forces

- A row stores arguments, not pixels, and Undo replays from the first row (`history-replay.ts`, `replayHistory`). A
  stroke that only named its source row would have to replay inside a replay, and its result would change whenever an
  earlier row was switched off or on. **The stroke should therefore carry the pixels it sampled**, frozen when it is
  committed.
- A source ahead of the cursor disappears when the next action truncates the redo tail. A frozen sample survives that.
- History has no size limit today. A later limit (Photoshop's default is 50 states) must not drop anything a recorded
  stroke needs, which a frozen sample also settles.
- Keep the sample bounded: the stroke's bounding rectangle, not the whole layer.

Implementation should reuse the existing Brush writer and History writer. Related cards: PEWORK-1297 (stroke
semantics), PEWORK-165 (other brush-applied retouch tools), PEWORK-1303 (selection coverage), PEWORK-1343 (locks).
The Eraser's "Erase to History" and Fill from History use the same source choice [B] and should share the sample.

## Fixtures (defined, not yet executable)

Layer `L`, 8 by 8. Red `(255, 0, 0)` where `x < 3`, blue `(0, 0, 255)` elsewhere, opaque except `(6, 3)` at alpha 128.
Row 1 creates `L`; row 2 inverts it (red becomes `(0, 255, 255)`, blue `(255, 255, 0)`, alpha unchanged). The source is
the state after row 1. Stroke: a hard 3 px brush at 100%, along the middle of pixel row 3, starting and ending outside the layer.

| Case                                        | Expected                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| The stroke                                  | pixel rows 2 to 4 equal the source, alpha included; all others stay inverted; the source is unchanged; one History row |
| Undo, then Redo                             | the inverted layer, then the stroke again                                                                              |
| Cancelled stroke                            | no History row, layer unchanged                                                                                        |
| Row 2 switched off afterwards               | the stroke still writes its frozen pixels                                                                              |
| New action while the source is in redo tail | the stroke is unchanged                                                                                                |
| Target layer added after the source state   | refused, nothing changes                                                                                               |
| Opacity 50%                                 | values and rounding to be captured                                                                                     |
| Selection covering `x < 4`                  | only selected pixels change (to be captured)                                                                           |
| Document cropped after the source state     | to be captured                                                                                                         |

### Merged snapshot

Add an opaque green `(0, 255, 0)` layer `M` above `L` covering `x >= 5`, present before the source state; row 2 still
inverts only `L`. Paint the same stroke on `L`.

| Source                       | Expected on `L` in pixel rows 2 to 4                                    |
| ---------------------------- | ----------------------------------------------------------------------- |
| Layer `L` of the state       | red `x < 3`, blue from `x = 3`, alpha 128 kept at `(6, 3)`              |
| Merged snapshot (to capture) | red `x < 3`, blue at `x` 3 and 4, green from `x = 5`; `M` itself intact |

## Captures needed from a pinned Photoshop version

The strokes above with their native RGBA; opacity and flow at 50%; hardness and spacing; a layer reordered or
deleted after the source; a selection with a soft edge; a locked layer and the
Background; a layer added after the source; a crop and a canvas-size change after the source; a snapshot of the whole
document against one of a single layer; the History entry's name.
