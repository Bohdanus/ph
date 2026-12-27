# Selection Modify qualification

PEWORK-1358 provides native capture inputs for Expand, Contract, Border, Smooth and Feather.
The native measurements are pending. The mathematical controls help distinguish possible
results on small masks. Keep the existing vector feather reference and selection consumers
separate. Their roles are described in [Vector path rasterizer](VECTOR-PATH-RASTER.md).

Adobe documents the 1–100 px input for [Expand and Contract](https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/expand-or-contract-selection.html),
the centered 1–200 px width for [Border](https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/create-selection-around-selection-border.html),
the neighborhood rule for [Smooth](https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/clean-up-stray-pixels-in-color-based-selection.html)
and the radius and low-coverage warning for [Feather](https://helpx.adobe.com/photoshop/desktop/make-selections/refine-modify-selections/define-feathered-edges.html).
The pages leave the precise raster metric, fractional coverage and half-value rounding open.

## Fixtures

With Node 24 and the checkout dependencies installed, export into a fresh directory
with an existing parent.

```sh
node scripts/export-selection-modify-fixtures.mjs ../selection-modify-inputs
npx vitest run scripts/__tests__/selection-modify-fixtures.test.mjs
```

All inputs are 16 × 16 grayscale PNGs. The manifest hashes decoded alpha bytes in row-major
order. White means selected. Coordinates count from zero.

| Mask       | Coverage                                                                            |
| ---------- | ----------------------------------------------------------------------------------- |
| `square`   | x=2–13, y=2–13 at 255.                                                              |
| `point`    | One full pixel at (8, 8).                                                           |
| `diagonal` | Seven full pixels from (4, 4) to (10, 10).                                          |
| `hole`     | The square with its center four pixels set to zero.                                 |
| `ramp`     | y=8, x=4–11 with bytes 0, 1, 64, 127, 128, 192, 254, 255.                           |
| `plateau`  | Same extent as the square with four columns each at 64, 128 and 255, left to right. |
| `edge`     | Full coverage touching the left edge, x=0–3 and y=4–11.                             |

The controls use maxima for expansion and minima for contraction over stored grayscale
bytes. The three neighborhoods use Chebyshev, Manhattan and Euclidean distances respectively.

| Point expansion radius | Square | Diamond | Disk |
| ---------------------- | ------ | ------- | ---- |
| 1                      | 9      | 5       | 5    |
| 2                      | 25     | 13      | 13   |
| 5                      | 121    | 61      | 81   |

Counts are fully selected pixels. At radius 5 the offset (3, 3) separates the disk from the
diamond. Contracting the edge patch by one with a square kernel keeps 12 samples under zero
padding and 18 under edge extension. The differing samples are x=0, y=5–10.
Contracting the 12 × 12 square and plateau at radius 5 with the same kernel keeps a 2 × 2 core, at 255 and 64 respectively.
The exported reference images allow pixel-by-pixel comparison. A matching mask narrows the
candidate rules for that input.

## Native capture

1. Record OS, Photoshop build, bit depth, working profile, color settings and the command's
   displayed options. Copy each input into a saved alpha channel of a 16 × 16 document, with
   no scaling or offset. Verify it by exporting the saved channel losslessly and comparing
   decoded bytes against the input. If import or export remaps any alpha level, fix the
   channel transfer or label the case inconclusive.
2. In a control copy, load the channel as a selection, save it into a fresh alpha channel
   with the command omitted, and verify another exact byte round trip. In a fresh copy load
   the source selection and run one command. Check before, after, Undo and Redo on the states
   adjacent to that command. Export losslessly from duplicate documents at each state so
   channel creation cannot become the history action under test. Include coverage below 50%
   and compare the unmodified layer pixels separately. Record an unavailable command,
   dropped selection, warning or empty mask explicitly. Keep the source channel.
3. Repeat each case from the same input. Confirm dimensions and alignment, then report
   the bounding box of nonzero samples, the counts at zero, intermediate values and 255,
   and sum of alpha bytes. Compare pixel-by-pixel against the matching reference when one
   exists and retain any mismatches and affected coordinates.

| Command              | Run and compare                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expand and Contract  | Run radius 1, 2 and 5 on point, square, diagonal, hole and edge. Compare point against the controls and repeat on the ramp and plateau to test fractional coverage. The ramp is a thin extinction control for Contract. The plateau can retain fractional values. Where an effect-at-canvas-bounds option exists, record both settings and compare the edge column. |
| Border               | Run widths 1, 2 and 5 on square, hole and edge. Record a horizontal profile through the middle and a diagonal corner profile. Measure inside and outside support and their fractional values for odd and even widths.                                                                                                                                               |
| Smooth               | Run radii 1, 2 and 5 on point, diagonal, hole, square and ramp. Count removed islands and filled holes. Record surviving corner coordinates and near-threshold coverage.                                                                                                                                                                                            |
| Feather              | Run radii 1, 2 and 5 on point, diagonal, square, ramp and edge. Save the original center and edge profiles, peak value and nonzero support after the operation. Capture values from the channel when the warning appears.                                                                                                                                           |
| Repetition and order | Compare Expand 1 twice with Expand 2, Feather 1 twice with Feather 2, and Expand then Contract with the reverse. Repeat one Feather and one Expand on the result of the other to measure order dependence. Save the intermediate channels.                                                                                                                          |

Keep equal-shape controls, fractional levels and boundary-touching results together.
Pixel differences are measurements of the pinned application build. Choosing a runtime
algorithm, a replay format, and a memory or cancellation policy requires the native
captures and coordination with PEWORK-103, PEWORK-1089 and PEWORK-1303.
