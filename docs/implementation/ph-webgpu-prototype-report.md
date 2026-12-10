# PH-08 WebGPU atlas prototype report

Card: PEWORK-88 (PH-08). This is an isolated prototype. Nothing in the application uses it.

## Slice 1: slot allocator (2026-12-10)

`src/engine/backends/webgpu/atlas-allocator.ts` is pure bookkeeping, with no GPU objects.

**Banks.** A bank is one texture array of square tiles in one format: rgba8unorm, rgba16float or
rgba32float.

- **Opening:** banks open lazily, up to `maxBanks`, and only while the whole tracked footprint
  fits the declared `budgetBytes`. That footprint is banks plus scratch plus readback.
- **Size:** bank size counts every mip level. A 256-slice bank of 256-texel RGBA16F tiles is
  128 MiB, as the card states; a unit test checks this.
- **Device limits:** the configuration is checked against `maxTextureDimension2D` and
  `maxTextureArrayLayers` when given.

**Generations.** Every handout of a slot increases its generation. A `SlotRef` kept past its
release is no longer current, and it can no longer release or pin the slot's next contents.

**Epochs.**

- `beginSubmission()` numbers each queue submission. The caller pins every slot and reservation
  that submission touches.
- `retire(epoch)` records that the GPU finished that submission. WebGPU completes submissions in
  order, so retirement is monotonic.
- Releasing a pinned slot or reservation defers its reuse until its last pinned epoch retires.
  This covers cancellation after submit, including out of order: an operation submitted later
  that is cancelled first waits only for its own epoch.

**Footprint.** `planFootprint` reports whether new slots, scratch and readback fit, and how many
banks would open. It changes nothing, so a too-large dispatch is refused before it starts.

**Tests:** `src/engine/backends/__tests__/atlas-allocator.test.ts`, 27 cases.

- The randomised sequences (8 seeds, 600 steps each) check three invariants against a reference
  model:
  - no slot is live twice;
  - no slot is reused before its epoch retires;
  - usage never exceeds the budget.
- A mutation that frees released slots at once, ignoring pins, fails 11 of these tests.

## Slice 2: kernels and CPU references (2026-12-10)

### CPU references

`src/engine/backends/cpu/composite-reference.ts` defines normal composition and
translation-only clone twice: over the whole document, and tile by tile. The tiled versions
equal the whole-document ones sample for sample.

**Colour policy (PH-04).**

- Samples are linear, premultiplied RGBA float32.
- RGB may be negative or above alpha. Alpha must be finite in [0, 1].
- Normal composition is `out = src * o + dst * (1 - src.a * o)`, bottom layer first.

**Tiles.**

- Tiles are cut from the top-left. The last row and column keep their real, partial size.
- **Empty tiles:** a tile known to be transparent composes like a transparent one.
- **Nonresident tiles:** a tile that has content but is not loaded is never read as transparent.
  An operation that needs one is refused, and the refusal names the tile.
- **Translation footprint:** translation refuses only when the source rectangle it actually
  reads touches a nonresident tile.
- **Opacity 0:** a layer at opacity 0 is not read at all.

**Tests:** 19. They cover seams, corners, partial tiles, negative offsets, HDR values and the
refusals. Two mutants fail them: one uses the wrong stride for partial tiles, the other drops
the empty-tile handling.

### GPU kernels

`src/engine/backends/webgpu/composite-gpu.ts` runs both operations on the GPU:

1. Needed tiles are resolved on the CPU first. A refusal happens before any GPU resource exists;
   a unit test uses a device that throws on any use.
2. The slice-1 allocator plans the footprint and places tiles in up to 4 banks. Banks are
   rgba16float or rgba32float 2D arrays.
3. A page table maps each tile to its bank and slice.
4. One WGSL compute pass reads the banks with `textureLoad`, so nothing is filtered across a
   seam, and writes an rgba32float output.
5. The submission is pinned in the allocator and retired after `onSubmittedWorkDone`.

Half-float uploads use `half.ts`, which rounds to nearest with ties to even. Every half pattern
was checked to round-trip.

### Measured on the Apple GPU

Run by `e2e/webgpu-composite.spec.ts` on Apple `metal-3`, in Chrome for Testing 156. The
document is 37×29 with 8-texel tiles, so it has partial edge tiles.

| Check                                                     | rgba32float banks                    | rgba16float banks |
| --------------------------------------------------------- | ------------------------------------ | ----------------- |
| Normal, 3 visible layers + 1 hidden nonresident, 4 banks  | max error 2.4e-7, tolerance 5.7e-6   | same              |
| Translation at 8 offsets (seams, negative, edge, off-doc) | bit-exact                            | bit-exact         |
| Footprint larger than 4 banks                             | refused `atlas-full` before dispatch |                   |

The tolerance was fixed before the run: `layers × 8 × 2^-24 × (1 + max |input|)`. That allows for
about four float32 roundings per layer on the GPU against one on the CPU. With half banks, the
CPU reference runs on the same half-quantized inputs, so quantization is not counted as kernel
error. A mutant that swaps texel coordinates in the WGSL fails the test.

## Not done yet

The remaining PH-08 steps are open:

- revision-tagged frame publication;
- the device-loss path;
- the worker integration;
- the warm and cold latency report.

Format choice per map must follow the measured storage matrix in
[`ph-webgpu-storage-self-test.md`](ph-webgpu-storage-self-test.md). On a baseline device only
r32float and r32uint can be updated in place.
