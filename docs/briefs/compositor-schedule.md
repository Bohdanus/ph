# Compositor schedule brief (PEWORK-209)

Reference code and measurements for the parts of the layer compositor that no ticket owns: culling, the
8-layer batch, Blend If gradients, adjustment fusion, the pass bindings and dirty tiles. The code is
`src/util/compositor-schedule.ts`; the tests in `src/util/__tests__/compositor-schedule.test.ts` are the oracle
a shader is checked against. Nothing imports it yet and there is no WGSL.

`text_13` is not in this checkout. The tile model, the Deep knockout formula, the binding counts and the
adjustments below are mine and are marked where they matter; check them against the design before relying on a
number. The groups, Pass-Through entry snapshots (B_entry), atlas and page tables are not modelled: a stack is
flat, one tile at a time, premultiplied RGBA, each step stored as a half.

## Decisions

| #   | Finding                 | Decision                                                                                                                                                                                                                                                     |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Blend If halo           | Start a new pass at every Blend If layer, so its halo reads a texture (option c, cut before). Not (a), not (d). See below.                                                                                                                                   |
| 2   | `fwidth` in a branch    | Not tested here (needs a shader and a browser). The pass design must put every derivative in uniform control flow; the cut above should also let the WebGL2 fallback, which has no workgroup memory, read the backdrop gradient from a texture (unverified). |
| 3   | Opaque on RGBA16F       | Opaque means alpha exactly 1, never a threshold. Culling is then bit-identical. Measured loss of a threshold below.                                                                                                                                          |
| 4   | Culling versus topology | Keep the bottom layer as B_root whenever a layer that still draws is a Deep knockout, even when it is culled from the steps. Tested with the Background under an opaque photo and the knockout above.                                                        |
| 5   | Adjustment fusion       | Pointwise runs of two or more bake into a 33 node RGBA16F table behind an ACEScct shaper; 65 nodes for HDR highlights. Anything that reads neighbours breaks the run. Measured errors below; the tolerance is the owner's choice.                            |
| 6   | Texture units           | The 8-layer pass samples 11 textures and writes 1 storage texture, by the ticket's list plus the previous output. 5 sampled units are spare in WebGPU and in WebGL2.                                                                                         |
| 7   | Storage write formats   | Every map in this pass is an `rgba16float` destination or a render attachment; `r16float` is not a core storage format (PEWORK-212). Not testable here.                                                                                                      |

## Half float

`toHalf` rounds to nearest, ties to even, with overflow to infinity from 65520 and subnormals kept. It is tested
over every non-negative finite half and its negative, around every midpoint, and against `Math.f16round` on
random values.

The largest half under 1 is 0.99951171875, a gap of 2^-11 = 4.88e-4. A threshold such as 0.9995 treats a layer
at that alpha as opaque; the composite it culls is then wrong by 2^-11 of the backdrop:

| Backdrop    | Error of the culled composite | Against the 5e-4 seam gate |
| ----------- | ----------------------------- | -------------------------- |
| 1.0 (white) | 4.88e-4                       | 98 percent                 |
| 8.0 (HDR)   | 3.9e-3                        | 7.8 times                  |

`classifyTile` also does not call a tile empty when the alpha is 0 but the colour is not: a premultiplied pixel
can add light. An exact occluder is Normal, opacity exactly 1, not a knockout, every alpha exactly 1; over it the
backdrop is multiplied by exactly 0, so the culled composite equals the full one bit for bit. This holds over 300
random stacks with Multiply, fill opacity, knockouts and HDR colours, and over the fixtures. (A backdrop that
overflowed to infinity would make the full composite NaN where the culled one is finite; not a case the tests
cover.)

## Deep knockout

Defined here as: the layer's shape (its own alpha, not the fill opacity) replaces what is under it by the bottom
layer on its own, then the layer is composited normally. With fill 0 and shape 1 that reveals the Background.
The bottom layer ignores its own flag. This is my reading of the ticket; text_13's formula was not available.

## Blend If

The ticket's 324/256 = 1.2656 is the redundancy for one halo ring of a 16 by 16 workgroup, and it applies to the
layers under the Blend If layer, not to the layers above it. A second Blend If layer above grows the halo again
(two rings: 400/256 = 1.5625).

| Pass of 8 layers, Blend If at slot | Evaluations per pixel        |
| ---------------------------------- | ---------------------------- |
| first                              | 8.0 (halo reads the texture) |
| middle (4th)                       | 8.80                         |
| top (8th)                          | 9.86 (+23 percent)           |
| 4th and 8th                        | 10.75 (+34 percent)          |
| every layer                        | more than 2.1 times          |

Cutting before each Blend If layer costs no extra work and one pass boundary (an RGBA16F target written and read:
16 bytes per pixel, 800 MB at 50 MP). On 20 layers with Blend If at 6 and 12: uncut 22.1 evaluations (+10.6
percent) in 3 passes; cut 20 evaluations in 4 passes.

Edge quality, measured on a plane metric at three angles (error is the error of the summed row against the exact
edge, in pixels; blur is the summed width of the grey pixels):

| Ramp width                                                    | Edge error       | Grey pixels  |
| ------------------------------------------------------------- | ---------------- | ------------ |
| the metric's own gradient (options b, c)                      | 0.01 to 0.074 px | 0.51 to 0.8  |
| none: flat source metric, or the fixed 0.65/4096 floor (a, d) | 0.46 to 0.48 px  | 0.02 to 0.04 |
| a gradient 8 times too shallow                                | 0.39 to 0.44 px  | 0.06 to 0.1  |
| a gradient 8 times too steep                                  | under 0.02 px    | 4 to 6.4     |

So option (a) is only right when the slider is on the source layer; for the underlying slider its width is the
floor and the edge is a hard step. Option (d) is always a hard step. Both stair-step by up to half a pixel.

## Adjustment fusion

Fixture: exposure +0.5 EV, contrast 1.15 about 0.18, saturation 1.25, a white balance, and a soft knee above 4. A
grid of 12 values a channel (0 to 64) gives 1 728 colours. Largest OKLab distance between the chain and its baked
table:

| Table               | SDR 0.01 to 1 | HDR 0.05 to 8 (some channel above 1) | Bytes     |
| ------------------- | ------------- | ------------------------------------ | --------- |
| 33 nodes, no shaper | 0.0125        | 0.63                                 | 287 496   |
| 33 nodes, ACEScct   | 0.0060        | 0.173                                | 287 496   |
| 49 nodes, ACEScct   | 0.0060        | 0.072                                | 941 192   |
| 65 nodes, ACEScct   | 0.0027        | 0.034                                | 2 197 000 |

Without a shaper the table covers 0 to 1 and every highlight above 1 clips, whatever the node count. Storing the
nodes as RGBA16F moves the error by less than 0.001. The worst colours are bright and saturated (for example
4, 16, 4 on this fixture: 0.34 at 33 nodes, 0.30 at 65); these are caused by the knee and the saturation, not
the lattice, and are a reason to let a run opt out. Near black the OKLab distance is large for tiny linear
errors, so the SDR figure above excludes values under 0.01.

## Bindings

By the ticket's list: 4 atlas banks, the stacked page-table array, mask, selection and pre-stroke tables, one LUT
and one shaper, plus the previous pass's output: 11 sampled textures against 16 (WebGPU default, and the WebGL2
guaranteed minimum), and 1 storage texture against 4. A pre-stroke table per layer of the pass would be 18 and
does not fit; 6 would. A stacked table array of 256 layers is the limit of the array; the document needs a plan
for more than 256 layers (open).

## Dirty tiles

A stroke on layer k invalidates the output tiles its rectangle touches (half open), grown by the sum of the
neighbourhoods of every layer above it that reads neighbours (the reaches add), clamped to the document. Layers
below k are untouched. A stroke on the bottom layer also changes what a Deep knockout above shows, but only at the
same pixels. A stroke with no extent (equal corners on either axis of the half-open rectangle) painted nothing and
invalidates nothing, whatever the reach: it is judged before the reach grows the rectangle. The rule is in
`dirtyTileRange`.

## Acceptance

| Criterion                                                 | State                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------- |
| Culled and unculled composites match on every fixture     | Met: bit-identical, 300 random stacks and the fixtures              |
| Fused and unfused chains match within a stated delta E_OK | Measured, not decided: 0.006 SDR at 33 nodes, 0.034 HDR at 65 nodes |
| Texture-unit count computed and below the limits          | Met: 11 of 16 sampled, 1 of 4 storage                               |
| Each finding has a recorded decision                      | 1, 3, 4, 5, 6, 7 yes; 2 needs a browser                             |

## Open

- text_13 and PEWORK-119, 88, 120, 123, 117 are not in this checkout: the tile model, the knockout formula, the
  binding list and the batch size are assumptions.
- Groups and Pass-Through entry snapshots (B_entry) are not modelled, so the interaction of culling with a group
  that needs its own entry snapshot is not tested.
- The fused-run tolerance, and whether a run may opt out above an error probe, is the owner's decision.
- No WGSL, no shader compile in CI, no browser check of the derivative rule or the storage formats.
- More than 256 layers in one stacked page-table array.
