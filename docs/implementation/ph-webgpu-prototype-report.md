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

## Not done yet

The remaining PH-08 steps are open:

- textures backing the banks;
- multi-bank sampling;
- the normal premultiplied compositor and translation-only clone kernels, with CPU references
  and tolerances;
- revision-tagged frame publication;
- the device-loss path;
- the worker integration;
- the warm and cold latency report.

Format choice per map must follow the measured storage matrix in
[`ph-webgpu-storage-self-test.md`](ph-webgpu-storage-self-test.md). On a baseline device only
r32float and r32uint can be updated in place.
