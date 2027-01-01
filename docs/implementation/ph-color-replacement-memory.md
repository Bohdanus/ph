# Color Replacement: staging allocations and the pixel cap (PEWORK-1367)

Scope: the typed-array allocations that `createColorReplacementPlan` and `applyColorReplacementPlan` make in
`src/tools/colorReplacement.ts`, the admission cap `COLOR_REPLACEMENT_MAX_STAGING_PIXELS` (8,388,608), and what the user
sees when the cap refuses a raster. This document does not report resident memory, peak memory or timing. No figure
here was measured on a running app.

Source of the numbers: each figure is labelled either "measured in the test" (the file
`src/tools/__tests__/color-replacement-allocation.test.ts`, run under vitest with jsdom, on a 64 x 64 raster) or
"from reading the code".

## Typed-array allocations per pixel

Measured in the test. Bytes are the sum of `byteLength` over every `Float64Array`, `Float32Array`, `Uint8Array` and
`Int32Array` constructed during one `createColorReplacementPlan` call followed by one `applyColorReplacementPlan` call, divided by
the pixel count (4,096).

| Limits        | Smoothness       | Buffers requested (per pixel)                                                                         | Bytes per pixel |
| ------------- | ---------------- | ----------------------------------------------------------------------------------------------------- | --------------- |
| contiguous    | 0                | `Float32Array` coverage (4) + `Uint8Array` eligibility (1) + `Int32Array` flood queue (4)             | 9               |
| discontinuous | 0                | `Float32Array` coverage (4) + `Uint8Array` eligibility (1)                                            | 5               |
| contiguous    | > 0 (25 in test) | as contiguous, plus the blur's ring (`Float32Array`, 13 rows) and one row of sums (`Float64Array`)    | 9.94            |
| discontinuous | > 0 (25 in test) | as discontinuous, plus the blur's ring (`Float32Array`, 13 rows) and one row of sums (`Float64Array`) | 5.94            |

From reading the code: the flood queue is allocated lazily, only when the contiguous seed loop finds a matching pixel
under the brush. The blur's ring and row of sums are allocated only when the smoothness radius is above 0. Smoothness 25
maps to a radius of 6 pixels (of a 12-pixel maximum). The ring holds `min(height, 2 x radius + 1)` rows of the planned
area's width (PEWORK-2140). The ring itself is never larger than the second full array it replaces; the sums are 8 bytes per pixel of one
row. At the cap (4096 x 2048) and the widest radius that is 409,600 plus 32,768 bytes, where a second full
`Float32Array` would be 33,554,432 bytes. An area no taller than the kernel gets a ring as large as that array and the row
of sums on top of it. Applying the plan allocates no typed arrays.

The test does not measure the `ImageData` buffer itself, because the test builds its own input before it starts
recording.

## Other buffers live on the same path (from reading the code)

These are not typed-array constructor calls in `colorReplacement.ts`, so the test does not count them. Their sizes are
read from the code, and none was measured.

- Input pixels: `readLayerImageData` draws the layer into an `OffscreenCanvas` of the region's size and calls
  `getImageData`. The returned `ImageData` is a `Uint8ClampedArray` of 4 bytes per pixel. The temporary
  `OffscreenCanvas` of the same size is also live during the read.
- Output canvas: the processor creates a new `OffscreenCanvas` of `size.width` x `size.height`, then calls
  `putImageData` with the edited `ImageData`. The output canvas and the input `ImageData` are therefore both live at
  the same time.
- `ColorReplacementToolArea.tsx` stages and reads the layer in more than one place, including a `hasReplacementPlan`
  check that runs when a drag ends. That check stages and reads the layer again, so the same set of buffers can be
  allocated more than once in one gesture. The code path was read, not run.

## The 8,388,608-pixel cap

Facts from reading the code and running the boundary check:

- `isWithinColorReplacementBudget` accepts a raster when `width x height <= 8,388,608`. The check runs before any
  buffer is allocated. The test confirms that 4096 x 2048 (exactly the cap) is accepted and that 8,388,609 x 1 throws
  a `RangeError`. Both checks use a zero-length `data` array and a null sample, so no large buffer is allocated. The
  test does not show what happens to a raster of that size with a real sample. (Measured in the test: the outcome of
  the two boundary calls.)
- From reading the code: the cap is below a 12 MP photo. A 12,000,000-pixel image (for example 4000 x 3000) is
  3,611,392 pixels over the limit.
- From reading the code: the cap is an admission check only. It is not a choice of pixel format or of tile size, so
  its meaning is "this many pixels" and not "this much memory".

## What the user sees when the cap refuses

From reading the code (`src/components/Main/ColorReplacementToolArea.tsx`): when the staging step refuses a raster over
the cap, the tool area shows an inline notice (`RasterCommandNotice`) naming the 8,388,608-pixel limit, writes no history
and does not log the refusal (PEWORK-1446). Other staging and readback failures still log to `console.error`. The
processor's own `RangeError` in `colorReplacement.ts` is a second guard behind the tool area; only tests have exercised
its path.
