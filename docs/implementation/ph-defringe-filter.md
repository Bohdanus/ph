# Colour fringe reduction filter (PEWORK-272)

Status: plan, revised 12 Dec 2026 after a paid review against the code and three free reviews. It turns
`src/util/defringe.ts` (PEWORK-74, no callers, PEWORK-174) into a deterministic, replay-safe filter that is
ready for the registry. Nothing is built yet. Each slice lands on its own with its own tests; a later slice may
change this plan with a reason recorded here.

## What it is, and what it is not

The code removes purple and green fringes along high-contrast edges, the kind a lens leaves near blown
highlights. Adobe sources, read on helpx.adobe.com on 12 Dec 2026:

- `Layer > Matting > Defringe` ("Decrease the fringe on a selection") replaces fringe colours at the border of a
  selection from pixels farther inside it, with a Width setting. It is a different feature.
- Lens Correction ("Correct lens distortion and perspective") offers `Fix Red/Cyan Fringe` and
  `Fix Blue/Yellow Fringe` under Chromatic Aberration. Those are the nearest Photoshop controls.
- The Camera Raw and Lightroom Defringe controls could not be read at any URL tried, so they are not cited.

So the command is **not called Defringe**, and nothing claims Adobe parity. Working label `Reduce Color Fringing`,
menu `Other`, parameters `Purple Amount`, `Green Amount`, `Fringe Width`, `Reach`. The stored type id is
`other.fringe-reduction`: it never contains the label, because a stored id cannot be renamed and the label may.

## Constraints from the landed filter system (checked against the code)

1. **Registry entry only.** One `FilterDefinition` in `src/filters/filter-registry.ts`. The dialog, menu, history
   title, strict replay and save/reopen are generated; the history title and replay need tests, not code.
2. **Basic IEEE arithmetic only** for anything that decides stored pixels (registry header). The old code uses
   `Math.cbrt`, `atan2`, `cos`, `exp`, `hypot` and `**`. ECMAScript requires every `+ - * /` on numbers to be one
   correctly rounded IEEE double operation, with no fused multiply-add and no re-association, so these operations
   are the safe base.
3. **Pixel format.** Straight-alpha RGBA8 in and out, input never mutated. The canvas the processor reads is
   premultiplied, so a fully transparent pixel arrives as (0,0,0,0). Selection is applied once, after the stack.
4. **Limits.** `MAX_RASTER_FILTER_PIXELS` 25,000,000; with a selection `MAX_RASTER_SELECTION_PIXELS`.
5. **Edge rule.** The registry gives `cpu` an `edge` argument and only `clamp` exists. The window and Sobel stages
   already clamp; the bilateral window skips out-of-range neighbours instead. That skip is part of algo 1 and is
   documented, and the adapter asserts `edge === 'clamp'`.
6. **Execution model is not settled.** ADR 0005 is **Proposed**. It prefers synchronous GPU integer passes, never
   runs a full-size CPU reference on the main thread when WebGL2 is missing, and lists "a filter cannot be
   expressed as bounded integer passes" as a reconsider trigger. Oklab float defringe is that case. No worker
   exists (PEWORK-84, PEWORK-89 open). This is the reason menu exposure is an owner decision below.
7. **Undo and reopen cost.** Replay re-runs every earlier raster processor, so each stored CPU step adds its full
   CPU time to every later undo (ADR 0005, "undo"). A size limit chosen from preview time does not bound that.
8. **Shared files** (`filter-registry.ts`, `useFilterDialog.ts`, `raster-command-refusal.ts`,
   `DesktopHeader.tsx`) belong to the filters lane. PEMSG-942 asked its owner for agreement; no edit to those
   files lands before an answer.

## Design decisions

D1. **Determinism by construction.** A new module `src/filters/deterministic-math.ts` provides `detCbrt`,
`detAtan2`, `detCos`, `detLn`, `detExpNeg` and the sRGB tables, from `+ - * / < >` and exact power-of-two scaling
only. Each has a stated error bound, tested against `Math.*` and pinned by a digest. `gaussian.ts` is not touched
(its weights are pinned). `Math.sqrt` is correctly rounded by IEEE, but the registry scan bans it textually, so
`hypot` becomes a short Newton square root with a fixed iteration count.

D2. **One implementation.** `src/util/defringe.ts` keeps its public API and becomes deterministic in place. The
filter is a thin adapter, `src/filters/reduce-color-fringing.ts`. `x ** 3` and `Math.hypot` are not bit-equal to
their replacements, so output bytes can differ from today's; the earlier "0 bytes changed" result came from one
synthetic scene and is not a proof. The deterministic version is therefore **algo 1 by definition**: golden bytes
are pinned for a seeded fixture, and the old implementation is kept only inside a test as a quality reference with
a stated tolerance.

D3. **sRGB by table.** Decode is a 256-entry table. Encode counts thresholds: byte `k` is the number of
thresholds `T_j = decode((j + 0.5) / 255)`, `j` from 0 to 254, with `c >= T_j`, found by binary search. The rule at
equality is therefore fixed (`>=` rounds up), and `encode(decode(v)) === v` is tested for all 256 values.

D4. **Validation.** `fringeWidth` and `reach` are integers with caps (0..3, 1..8). `Infinity` radii hang the loops
today and `NaN` silently disables the effect; both are tested as clamped or rejected.

D5. **Dropped: premultiplied gate planes.** It would change the alpha test in `defringe.test.ts` (the `at(0.5)` and
`at(1)` equality), and the hazard it addresses (hidden colour under alpha 0) cannot occur in the app, because the
canvas stores such pixels as (0,0,0,0). Revisit only if a non-canvas caller appears.

D6. **Per-filter size limit, creation only.** An optional `maxPixels` on `FilterDefinition` and on
`RasterCommandTarget`; `rasterCommandRefusal` uses `Math.min` of it and the staging budget and reuses the existing
`over-pixel-limit` code and message. It is passed in `useFilterDialog` `buildArgs` and in the `DesktopHeader` menu
refusal, so the menu item and the dialog refuse with the same text. It is **not** put in `maxStagingPixelCount`,
`readStoredFilterStack`, `tools/filter.ts` or the `cpu` function: a stored entry must always replay, slowly if
need be. A test replays a stored stack above the limit. The value comes from a Chrome measurement.

D7. **Deferred: tiling.** With a limit near 1 MP the float copy is about 16 MB, so tiling and its halo-identity
risk buy nothing until a worker lifts the limit. Halo for the registry is `reach + max(3, fringeWidth + 1)`
(7 by default, at most 12). Tiling returns as its own slice when the limit is lifted.

D8. **Parked, not decided.** GPU form (fixed-point Oklab), a smooth replacement for the `sumW > 1e-9` cliff, the
Adobe-confirmed name and placement, and simplifying the hue window to a dot product, which would be algo 2.

## Measured cost (node 24, Apple arm64, single thread, 12 Dec 2026)

`reduceColorFringing` over 8-bit images, microseconds per pixel:

| scene                                                   | width 1, reach 4 | width 3, reach 8 | width 0, reach 1 |
| ------------------------------------------------------- | ---------------- | ---------------- | ---------------- |
| photo-like (blobs with rims, about 3 % gated)           | 0.9              |                  |                  |
| pathological (1-pixel white/purple checker, 50 % gated) | 3.6              | 10.7             | 1.3              |

So 1 MP takes about 1 s typical, about 4 s pathological at the defaults and about 11 s pathological at the
maximum parameters; 4 MP typical took 3.7 s and 25 MP would take about 22 s. A synchronous preview must stay
near one second, which at the worst case (10.7 microseconds per pixel) is about 0.1 MP, close to the existing
65,536-pixel CPU cap. A limit at that size makes the filter unusable on photographs, which is why the
exposure decision below is the real blocker, not the code. Browser timings (Chrome) are still to be taken in
slice 4.

## Parameters

| key            | label         | type    | range  | step | default | unit    |
| -------------- | ------------- | ------- | ------ | ---- | ------- | ------- |
| `purpleAmount` | Purple Amount | integer | 0..100 | 1    | 100     | percent |
| `greenAmount`  | Green Amount  | integer | 0..100 | 1    | 100     | percent |
| `fringeWidth`  | Fringe Width  | integer | 0..3   | 1    | 1       | px      |
| `reach`        | Reach         | integer | 1..8   | 1    | 4       | px      |

Identity when both amounts are 0 (`isIdentity`). Hue centres, widths, chroma floor, sigmas and thresholds stay
internal and pinned. A later arithmetic change is a new `algo`; algo 1 stays registered and stored documents keep
replaying it. A bug found in algo 1's maths is fixed only by a new algo, never by editing algo 1.

## Slices

| #   | Slice                                                                                   | Lands                                     |
| --- | --------------------------------------------------------------------------------------- | ----------------------------------------- |
| 1   | `deterministic-math.ts` with error-bound and digest tests; scan gains it and `**`       | alone, new files only                     |
| 2a  | `util/defringe.ts` on it, validation, scan gains it; old test green; golden bytes       | alone                                     |
| 3a  | `maxPixels` hook with a synthetic definition and tests, no behaviour change             | after the filters-lane owner agrees       |
| 2c  | `reduce-color-fringing.ts` adapter: pure function, parameter checks, `clamp` only, halo | alone, new files only                     |
| 3b  | registry entry, menu, and the exact test edits that entry forces                        | only after the owner decision on exposure |
| 4   | e2e on a photo, timing, ADR 0005 section, `ph-baseline.md` row, docs                    | last                                      |

Slice 3b also edits, in the same commit: the exact type list in `filter-registry.test.ts`, the exact menu lists
there, the `Other` submenu test in `DesktopHeader.test.tsx` (it asserts exactly `High Pass…`), the registry header
"Registered" list, and the two comments that record unconfirmed names. Scan edits are split by slice so no slice
fails CI on its own.

## Tests that prove each claim

- **Math (1).** For each function: max error against `Math.*` over a dense grid; NaN, `+-0`, `+-Infinity`,
  subnormals, negatives; identical results on repeated runs; sha256 over a fixed input set. The 255 thresholds and
  the table round trip. CI runs the digests on Windows, macOS and Linux; the digest is deterministic by D1 and is
  re-checked in the browser run of slice 4. Engines other than V8 are not in CI and the plan does not claim them.
- **Scan.** The registry scan gains the new modules, `**`, and the hyperbolic functions it misses. It is shown red
  once by restoring a `Math.cbrt`.
- **Behaviour (2a).** Golden bytes for a seeded noise-and-fringe image; the old `defringe.test.ts` unchanged and
  green; 1xN, Nx1, windows larger than the image, all-transparent, NaN and Infinity near a fringe (no hang, no
  throw); extreme options. The radius guard is tested by asserting the clamped or thrown result, never by a timeout.
- **Limit (3a, 3b).** Over the limit the filter function is never invoked (a spy), menu and dialog show the same
  reason, a stored stack above the limit still replays, and the Filter Gallery is unaffected.
- **Filter (3b).** Registry meta-tests, strict reader (bad param, unknown algo), history title, replay of a stored
  algo-1 stack, identity records nothing and returns its input bytes, selection coverage.
- **Browser (4).** Dialog preview and OK on a photo, undo and redo byte-exact, reopen after autosave, the refusal
  state, timing with the hardware named, and the undo cost after several steps.

## Review plan

Free Solar Mini 4.5 reads each diff for defects; every finding is checked against code before any change (about 70 % of
free findings are wrong, as the review of this plan again showed). A paid reviewer reads each slice's diff once
with a different question: numerical correctness, then contract and replay, then performance.

## Open decisions for the owner

1. **Whether to expose it in the menu before a worker or GPU form exists.** A CPU-only filter with a size limit is
   safe to create, but every stored step adds its full CPU time to later undo and reopen, and at about 1 microsecond
   per pixel typical and up to 11 microseconds pathological, the limit is about 0.1 MP, far below a 24 MP photo. Slices 1 to 3a stand on their own either way and make the maths
   safe and the limit hook reusable (Box Blur is CPU-only too); 3b waits for this answer.
2. Name and menu placement, with the Adobe primary pages for the Camera Raw controls still unread.
