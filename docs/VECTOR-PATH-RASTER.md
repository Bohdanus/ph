# Vector path rasterizer (reference)

Prototype brief for PEWORK-194 (PH-33-S07). The code is `src/util/vector-path.ts` with tests in
`src/util/__tests__/vector-path.test.ts`. It is dependency-free, pure, and **not wired into any tool,
store or renderer**. It is the CPU oracle a later GPU or tool implementation is checked against.

## What exists

| Piece         | API                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Path model    | `VectorPath { version: 1, fillRule, subpaths[] }`, subpath `{ closed, anchors[] }`, anchor `{ x, y, handleIn, handleOut }`   |
| Serialization | `serializeVectorPath` (JSON), `parseVectorPath` / `deserializeVectorPath` (validating, versioned, size-limited, null on bad) |
| Flattening    | `flattenVectorPath(path, tolerance)`, `cubicSegmentCount`, `evaluateCubic`                                                   |
| Rasterizer    | `rasterizeVectorPath`, `rasterizePolygons`, `forEachCoverageTile`, `coverageArea`, `coverageToUint8`                         |
| Feather       | `featherCoverage(mask, radius, { clip? })`, `featherRadiusToSigma`                                                           |
| Selection     | `coverageToSelectionMask(mask, threshold)` to the repo's packed one-bit mask; `selectionMaskToCoverage` for the reverse      |

## Conventions

- Pixel (i, j) is the square [i, i+1) x [j, j+1); y grows downwards. Coverage is the exact area of
  pixel intersect fill, in [0, 1], stored as `Float32Array` (`coverageToUint8` gives 8 bits).
- Handles are **offsets from their anchor**; `{0,0}` means no handle. A segment with both facing
  handles zero is a straight line.
- Open subpaths are filled as if closed with a straight segment. Fewer than three distinct
  vertices have zero area.
- Coverage values within 1e-9 of 0 or 1 are snapped to remove accumulation round-off.

## Flattening tolerance

Each cubic is split into `n` uniform-parameter segments with `n = ceil(sqrt(3M / (4 tol)))`, where
`M = max(|P0-2P1+P2|, |P1-2P2+P3|)`. This follows from `|B''| <= 6M` and the linear-interpolation
bound `h^2/8 * max|B''|`, so every curve point is within `tol` of the chord point at the same
parameter, and every polyline vertex lies exactly on the curve. The default is 0.05 px (`DEFAULT_FLATTEN_TOLERANCE`): the polyline is within 0.05 px of the curve, so
the coverage of an edge pixel can be off by up to about 0.05; pass a smaller `tolerance` for tighter edges. `n` is
capped at 4096 per cubic; above the cap the bound is not guaranteed. Non-positive or non-finite
tolerances fall back to the default.

The whole path is limited to `MAX_FLATTENED_VERTICES` (1,048,576) vertices over all subpaths.
`countFlattenedVertices` computes the exact total first, so `flattenVectorPath`, `vectorPathPixelBounds`,
`rasterizeVectorPath` and `forEachCoverageTile` throw a `RangeError` before producing a point; the
tolerance is never loosened to make a path fit. `rasterizePolygons` applies the same limit to raw
polygons. Callers can pass a lower `maxVertices`, not a higher one. The limit is derived from the coverage
window budget (16,777,216 pixels / 16; a path at the limit took about 93 MB of heap in Node, against 64 MiB
for the largest coverage window). `createVectorPath` enforces the same subpath and anchor counts as `parseVectorPath`.

## Rasterizer

Two methods, selected by `options.method`:

- `exact` (default). Per pixel row, edges are clipped to the row, split into slabs at every edge end
  and every pairwise crossing, the fill rule is resolved on each slab (edges sorted by x, running
  winding number), and exact trapezoid areas are accumulated into a per-row signed-area buffer
  that a prefix sum turns into coverage. Exact for nonzero and evenodd, self-intersections, holes
  and overlapping subpaths. Cost per row is roughly quadratic in the edges crossing that row, and grows further with
  pairwise crossings, so it is bounded: `rasterizePolygons` throws a `RangeError` (recommending
  `method: 'accumulation'` or a simpler path) when one pixel row has more than `MAX_EXACT_ROW_EDGES`
  (4,096) edges, or when (pairwise edge crossings in the row) x (edges in the row) exceeds
  `MAX_EXACT_ROW_WORK` (600,000; measured about 95 ms per row for adversarial all-crossing rows at the limit, ~11 ms average on a dense 86k-edge Lissajous path). Ordinary paths are unaffected:
  a 2,000-anchor curvy path with 86k flattened edges and a 20k-edge circle rasterize normally; a random
  self-intersecting polygon beyond roughly 500 vertices on a 256 px window is rejected.
  These caps bound ONE row, not the whole window: roughly 4000 non-crossing near-vertical edges cost about 10 ms per row, so a window of thousands of rows can still take tens of seconds. Callers must budget rows × edges, tile the window, or use `method: 'accumulation'`.
- `accumulation`. The font-rasterizer signed-area accumulation of the winding number, mapped with
  `min(1, |A|)` (nonzero) or a triangle wave (evenodd). Linear time, identical to `exact` when each
  pixel sees winding 0 or 1, but it **mis-estimates pixels where edges overlap or cross, or wind in
  opposite directions inside one pixel** (for example two identical subpaths ending inside a pixel
  give 1.0 instead of 0.5). Use it only as a fast path for simple shapes.

`forEachCoverageTile` is not atomic: a per-row limit can refuse a later tile after earlier tiles were
delivered, so a caller must stage tiles and publish them only after it returns. An empty window yields
an empty mask or no tiles, without flattening the path.

Memory is `O(window + edges)`. A window is capped at 16,777,216 pixels (the selection budget); larger
areas are rendered with `forEachCoverageTile`, which flattens once and rasterizes square tiles. Tiles
are exact individually, so stitched tiles equal one whole-window result. Points must be finite and within
`MAX_VECTOR_COORDINATE` (1e9 px): `createVectorPath`, `rasterizePolygons` throw `RangeError` and
`parseVectorPath` returns null otherwise, and an edge whose slope would overflow also throws, so no edge
is silently dropped. `forEachCoverageTile` requires a safe-integer, non-negative window and at most
`MAX_COVERAGE_TILES` (65,536) tiles. Output is deterministic (fixed edge order, no randomness).

## Ordered component qualification (PEWORK-1327)

This is a research-only contract, not an implementation or native parity result. On public main
`60150f80b04e38015ba79998747af3561c602c59`, `VectorPath` v1 has global winding rules and
subpaths with a closure flag, but no ordered component operations. `parseVectorPath` drops
unknown subpath properties. In particular, adding an operation property to v1 JSON would
silently lose it on a round trip. Opposing winding can cancel overlap; it does not implement
subtraction when the subtracting geometry extends beyond the original geometry. Changing
v1 interpretation would change historical pixels.

### Independent mathematical controls

The disjoint test-only corpus in
`src/util/__tests__/vector-component-boolean.reference.test.ts` defines a proposed ordered set
algebra: start with empty geometry, add the first component, then apply each operation to the
accumulated set. Each component here is an axis-aligned rectangle with optional contained
rectangular holes. Coordinates are integer quarters of a pixel. Every quarter-cell is wholly
inside or outside each rectangle, so counting occupied cells before dividing by 16 gives exact
pixel area for these fixtures. This is **not** a general Bezier Boolean algorithm, a production
renderer, or a recommendation to rasterize masks at four times resolution.

For A = [0, 0, 4, 4], B = [2, 2, 6, 6], C = [3, 0, 5, 4] in document pixels,
the corpus asserts each final pixel and intermediate area:

| Ordered operation                           | Area in square pixels | Reason                                  |
| ------------------------------------------- | --------------------: | --------------------------------------- |
| A union B                                   |                    28 | 16 + 16 - 4                             |
| A minus B                                   |                    12 | 16 - 4                                  |
| A intersect B                               |                     4 | 2 by 2 overlap                          |
| A xor B                                     |                    24 | 28 - 4                                  |
| (A union B) minus C                         |                    22 | C removes 6 from the union              |
| (A minus C) union B                         |                    26 | 12 + 16 - 2 (overlap after subtraction) |
| Hole and nested island                      |                    13 | Outer 16, hole 4, island 1              |
| Coincident xor / touching-edge intersection |                     0 | No positive-area remainder              |

The island is [1.5, 1.5, 2.5, 2.5] inside the [1, 1, 3, 3] hole; a half-pixel gap on all sides
keeps it disconnected from the enclosing fill. The one-pixel discriminator uses L = [0, 0, 0.75, 1] and R = [0.25, 0, 1, 1].
Both inputs have 0.75 coverage; their union/intersection/subtraction/xor have
1 / 0.5 / 0.25 / 0.5 coverage. Replacing R with L leaves both input alpha values unchanged
but gives xor coverage 0. Thus no arithmetic function of only the already-averaged input
alpha values can distinguish both cases; Boolean geometry must precede coverage
(or retain sufficient subpixel geometry). The corpus also checks a signed-origin fractional
window and the v1 rasterizer's exact existing winding, serialization and open-path fill
behavior. Open triangles fill with a straight closing edge but keep their open path identity;
this states the repository's convention, not a native capture.

### Reference and capture matrix

Adobe's [path area options](https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/manage-paths-in-the-paths-panel.html)
and [path component operations](https://helpx.adobe.com/photoshop/desktop/draw-shapes-paths/create-shapes/manage-path-components.html)
(accessed 2026-12-27) document joining, subtraction, intersection, exclusion, arrangement and
merging of components. They do not establish numeric coverage, first-component behavior
under every operation, or the exact evaluation of three mixed operations. The mathematical
fold above is a proposed contract pending pinned native evidence. No native executable
or reference capture was available in this environment.

| Capture                                 | Record and discriminate                                                                                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two rectangles, each operation          | Exact A/B coordinates, ordering and per-component operation; export an alpha plane without stroke, effects or resampling; compare every pixel and area against the table.                                     |
| Three components                        | Apply C after A union B, and B after A minus C; then change arrangement without moving anchors. Capture both component ordering and resulting coverage; determine whether the ordered fold matches native.    |
| Hole, coincident and adjacent edges     | Capture nested subpaths and their orientation, opposite winding versus explicit subtraction, coincident edges and zero-area edge contact.                                                                     |
| Fractional one-pixel overlap            | Capture L/R and L/L with the same input coverage, at native pixel grid and a larger integer-scaled control. Record bit depth and exact alpha codes; do not assume rounding or antialiasing equivalence.       |
| Open vs closed paths                    | Capture anchor count, closure flag, fill selection and editable path before/after fill conversion. A fill's implicit closing segment must not be interpreted as a path edit.                                  |
| Merge and undo/redo                     | Capture component IDs, ordering and anchors before and after merge; check whether covered geometry stays constant, whether editability changes, and whether cancel/undo/redo restores exact input and output. |
| Leading non-add operation and empty set | Capture starting with subtraction, intersection and exclusion; empty-result editing, reorder and subsequent additions. Do not infer native initialization from the corpus.                                    |

For every capture record native application version/build, OS, document size, pixel origin,
bit depth, color/profile, antialias/feather settings, component mode and exact input coordinates,
operation order, raw output alpha and the save/reopen/undo result. Screenshots alone cannot
qualify fractional alpha. Capture a positive control and an intentionally wrong global-fill or
post-coverage arithmetic result. Quantify any native deviation rather than silently relaxing
the mathematical oracle.

### Integration boundary

Route the resulting evidence to the single path-model owner (PEWORK-1323/1326); PEWORK-1328's
aggregate flattening budget is already present. A later change must use a versioned component
representation with stable editable identity and ordered operations, preserve v1 replay,
and preflight aggregate edges, intersection work, bounds, tiles and memory before allocating.
Do not publish partially evaluated contours or tiles on cancellation, refusal or failure;
stage the full change and one history entry, then publish atomically. Native behavior,
curved/self-intersecting geometry and large-path performance remain unqualified. No shared
path schema, renderer or tool behavior changes in this slice.

## Feather

`radius` is the distance from the original edge at which the soft edge reaches about 2 sigma, so
`sigma = radius / 2`. Across a straight edge coverage is about Phi(-d / sigma): 0.5 on the edge,
about 0.98 / 0.02 at +-radius. The kernel is a separable Gaussian truncated at 3 sigma and renormalized, with
zero outside the input window. The output window grows by the kernel half-width, so **total coverage
is preserved** (to float rounding); passing `clip` computes only that window and loses coverage that
falls outside it. Radius is limited to 512. This is a documented convention of this module, not a
claim of matching Photoshop's Feather numbers. Variable (per-pixel) feather and jump-flood are not
implemented.

## Path to selection and the soft-edge loss

`RasterSelectionMask` is binary and has no origin, so `coverageToSelectionMask` returns
`{ mask, bounds }`: a cropped packed mask (built with `encodeRasterSelectionMask`) plus the position of
the crop. A pixel is selected when coverage >= `threshold` (default 0.5). An empty result is `null`
because the format cannot hold an empty selection. The coverage window must already be clipped to the
document.

All anti-aliasing and feathering is lost, irreversibly: only 0 or 1 survives. A partially covered
pixel with coverage c is `1 - c` off when selected and `c` off when not, so the selected area can
differ from the true area by at most `max(threshold, 1 - threshold)` times the number of partially
covered pixels: half of that number at the default threshold 0.5 (usually much less, since errors
cancel), but up to almost all of it for a threshold near 0 or 1 (a 19.8 x 19.8 square at offset 0.1
has 76 partially covered pixels and loses 68 square pixels of its 392 at threshold 0.95, above
half of 76). Keep the path or the
coverage as the source of truth and re-derive the selection after edits. Soft selections need the
fractional soft-mask asset (PH-19).

## Known issue found in existing code (not changed here)

`isCanonicalRasterSelectionMask` in `src/util/selection-mask.ts` rejects some correctly encoded
masks: when the packed byte count is a multiple of 3 and the bit count is not a multiple of 8, the
last byte is rebuilt as `(values[2] << 6) | values[3]` without masking `values[2]` to its low two bits,
so a mask such as 2x9 fully selected (`data: "//8D"`) fails validation and cannot be decoded.
`selectionMaskToCoverage` therefore decodes the bits itself. The fix is `((values[2]! & 3) << 6) | values[3]!`.

## Not done

Path editing, history and persistence records, layer-mask schema, UI, per-pixel variable feather, 60 MP
benchmarking, and the GPU method. The 60 MP acceptance item is covered only structurally (bounded tiles
and `O(window + edges)` memory), not by a 60 MP run.
