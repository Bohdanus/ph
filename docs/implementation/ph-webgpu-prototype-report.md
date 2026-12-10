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

## Slice 3: frame publication and device loss (2026-12-10)

`src/engine/backends/webgpu/composite-session.ts` wraps the kernels in a `CompositeSession`.

**Revision order.**

- Every render carries a document revision, and revisions submitted to a session must strictly
  increase.
- A frame is published only if it is newer than the last published one. An older render that
  finishes late is reported as `stale` and never overwrites a newer frame.

**Device loss.**

- Each device has a generation number. A result from a generation whose `device.lost` has
  resolved is discarded and the render is retried. A runner error caused by the loss is also
  retried; it waits up to `lossGraceMs` (100 ms) for `device.lost`, because the error can arrive
  first. Any other error is thrown.
- The session asks its provider for a fresh device, recreating it at most
  `maxDeviceRecreations` times (default 2). After that, or when there is no adapter, renders run
  on the CPU reference with the same refusal rules. Each frame records which path produced it.
- `dispose()` destroys the device and does not count as a loss.

**Refusals** are returned and never published.

**Tests.**

- 10 unit tests use fake devices. A mutant without the lost-generation discard fails them, and so
  does one without the stale check.
- `e2e/webgpu-composite-session.spec.ts` runs on Apple metal-3 and destroys the device both
  between renders and in the middle of a render. All 16 frames matched the CPU reference
  bit-for-bit and published in revision order: generations 1, 2 and 3, then the CPU after the
  recreation budget ran out. 3 losses were recorded, and 3 lost-generation results were
  discarded.

### Latency, first measurement

| Case                                              | 256×192, 64-texel tiles, rgba32float, translation |
| ------------------------------------------------- | ------------------------------------------------- |
| Cold: adapter, device, pipeline, upload, readback | 32.6 ms                                           |
| Warm median over 10 renders                       | 3.7 ms                                            |
| Warm maximum                                      | 12.7 ms                                           |

These timings are end to end, including tile upload and a full-document readback, measured
with `performance.now()` in one headless run. They are a first data point, not a budget. Every
render still rebuilds its pipeline and textures. Caching both, and keeping tiles resident
between renders, is the next step before measuring representative documents.

## Slice 5: resident tiles and cached pipeline (2026-12-10)

`src/engine/backends/webgpu/composite-cache.ts` adds a `GpuCompositor`, one per device and
configuration, that keeps the following between renders:

- the compute pipeline;
- the bank textures, created only when first used;
- the output texture and readback buffer for the current document size;
- the resident tiles.

`CompositeSession` now uses it by default, through `runGpuCompositeCached`. A replacement device
after a loss gets a fresh compositor.

**Residency.**

- Residency is keyed by the identity of a tile's `Float32Array`. A tile array is treated as
  immutable: new content must arrive as a new array (copy-on-write).
- A render uploads only the tiles it has not seen.
- When it needs more slots than are free, it releases the least recently used tiles it does not
  read itself. A slot pinned by an in-flight submission is reused only after that submission
  retires.
- A render that still does not fit is refused `atlas-full` before dispatch, and the slots it had
  placed but not written are released.
- Renders on one compositor are serialized. Otherwise one render could evict a slot another had
  placed but not yet pinned.

**Mutation checks.** Writing the test that should catch a missing rollback exposed a real bug: a
refused render left unwritten placements resident. Two mutants now fail the e2e:

- one that lets eviction take this render's own placed tiles;
- one that leaves a refused render's placements resident.

### Latency on Apple metal-3

`e2e/webgpu-composite-cache.spec.ts` runs normal composition of 3 layers with rgba16float banks,
256-texel tiles and opacities 1, 0.6 and 0.8. Times run from submit to `onSubmittedWorkDone`
unless a readback is noted.

| Document  | Tiles | Cold (pipeline, banks, half conversion, upload) | Warm, no change | Warm, one tile edited | Warm with full rgba32float readback |
| --------- | ----- | ----------------------------------------------- | --------------- | --------------------- | ----------------------------------- |
| 1024×1024 | 48    | 110 ms                                          | 1.1 ms          | 3.1 ms                | 9.3 ms                              |
| 2048×2048 | 192   | 445 ms                                          | 2.2 ms          | 4.7 ms                | 62.6 ms                             |

These are single headless runs, medians of 7 warm and 5 one-tile renders. What they show:

- Once tiles are resident, composition is far inside an interactive frame.
- The cold cost is dominated by converting and uploading every tile from JavaScript.
- A full-document float readback is the expensive step. Presenting to the screen should not
  read back at all.

The session e2e (256×192, translation, with readback) went from 32.6 ms cold and 3.7 ms warm
before caching to 8.8 ms cold and 2.7 ms warm.

## Not done yet

The remaining PH-08 steps are open:

- the worker integration;
- presenting frames without a readback, and latency on other GPUs.

Format choice per map must follow the measured storage matrix in
[`ph-webgpu-storage-self-test.md`](ph-webgpu-storage-self-test.md). On a baseline device only
r32float and r32uint can be updated in place.
