# PH-08 WebGPU atlas prototype report

Card: PEWORK-88 (PH-08). This is an isolated prototype. Nothing in the application uses it; the
render worker runs it, but nothing in the application starts that worker yet.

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

## Slice 4: the compositor in the render worker (2026-12-10)

The render worker (`src/engine/workers/render-worker-core.ts`) now runs `CompositeSession`. The
client asks with `RenderClient.composite()`; worker protocol version 2 carries the request and
the `frame`, `stale` and `refused` replies. The rules are in
[the worker report](ph-worker-capability-report.md#composites-protocol-version-2). In short:

- Composites run one at a time on one session per grid. Banks are rgba32float, so no input is
  quantized.
- Revisions must strictly increase. A composite still waiting when a newer one arrives is
  answered `stale` and never runs.
- Cancel wins. The GPU run cannot be interrupted, so the worker drops the frame of a cancelled
  run when it ends. The client also drops a frame that was already on its way.
- The device comes from `navigator.gpu` in the worker scope, or the CPU reference renders
  without it. Every frame names its path.

**Tests.**

- 63 parser tests, one per rejection.
- 24 worker and client tests over the cloning loopback, with a fake device and runner.
- `e2e/render-worker-composite.spec.ts` runs in a real worker. Each test runs twice: once with
  WebGPU as the worker finds it, and once with `navigator.gpu` hidden in the worker scope. The
  expected path comes from the worker's own capability probe, and is asserted, never skipped.

### Measured in the worker (Apple metal-3, Chrome for Testing 156, headless)

The correctness runs use a 203×157 document with 64-texel tiles, so the edge tiles are partial.

| Check                                        | GPU path (probe: available)                   | CPU path (WebGPU hidden)                                            |
| -------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------- |
| Translation, 8 offsets                       | bit-exact                                     | bit-exact                                                           |
| Normal, 3 layers + empty tile + hidden layer | max error 4.8e-7, tolerance 5.7e-6            | exact (0)                                                           |
| Nonresident tile                             | refused, naming tile 1,1                      | same                                                                |
| Cancel right after submit                    | client `cancelled`; worker posted `cancelled` | client `cancelled`; worker posted a frame, which the client dropped |
| Revisions 3–8 sent back to back              | 3 and 8 framed, 4–7 `stale`, in order         | all framed, in order                                                |
| Revisions 8 and 5 after 8                    | `revision-order`                              | `revision-order`                                                    |

On the CPU path the render finishes inside the composite message, before the cancel is read. So
there, only the client guarantees that cancel wins.

Latency is measured end to end from the page. It covers copying the tiles, validating them on
both sides, the transfer, the render, the transfer back and the frame check. These are one
headless run's numbers, not a budget.

| Case                                                      | GPU     | CPU     |
| --------------------------------------------------------- | ------- | ------- |
| First composite in a new worker (203×157, adapter+device) | 21.0 ms | 8.7 ms  |
| First composite on a new 512×512 grid (new device)        | 12.4 ms | 26.3 ms |
| 512×512 translation, 128-texel tiles, median of 10        | 7.3 ms  | 21.6 ms |
| 512×512 normal, 3 layers, median of 10                    | 13.4 ms | 10.7 ms |

How to read them:

- The GPU path is three times faster than the CPU for translation.
- The GPU path is slower than the CPU for this 3-layer normal composite. Every render still
  rebuilds its pipeline and textures and uploads 12 MiB of rgba32float tiles.
- A grid change recreates the device.

Caching pipelines and keeping tiles resident should come before any decision based on these
numbers.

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

### Worker timings with caching

With slice 5 merged, the worker e2e gives these medians of 10 on 512×512, over two runs:

| Case             | GPU path         | CPU path |
| ---------------- | ---------------- | -------- |
| Translation      | 6.8 and 6.9 ms   | 23.5 ms  |
| Normal, 3 layers | 13.4 and 13.9 ms | 12.1 ms  |

This is no better than before caching. The cause is structural: every worker message delivers
new tile arrays, so residency keyed by array identity never hits inside the worker, and every
render uploads every tile again. Validating and copying the samples twice, in the client and
in the worker, adds to that. Slice 6 removes that cause.

## Slice 6: stable tile identity across the worker boundary (2026-12-10)

Protocol version 3 lets a composite tile carry a `tileId` and a `tileVersion`. Such a tile is
sent with its content once (an upload), and then by identity only (a reference). The rules are in
[the worker capability report](ph-worker-capability-report.md#tile-identity-pework-88-slice-6).
In short:

- **Worker tile store** (`src/engine/workers/tile-store.ts`): maps each id to one version and its
  array, within a byte budget (256 MiB by default), evicting least recently used first.
  - A reference resolves to the same array object every time, so `GpuCompositor` residency hits
    inside the worker.
  - A reference the store cannot resolve exactly refuses the composite `unknown-tile`, naming
    the tiles. It is sent instead of `accepted` and consumes no revision. Another version is
    never served.
  - A grid change and `dispose` clear the store.
- **Client:** remembers the latest version it posted per id. It sends a reference only for that
  version, and resends the composite once with content after `unknown-tile`, at the same
  revision. If a newer revision was posted meanwhile, it ends the composite as `stale` instead.
- **Measurement:** every frame reports how many entries carried content and how many were
  references, and the compositor's upload, reuse and eviction counts for its run.
  `CompositeSession` and the compositor are unchanged; the worker wraps the session's runner to
  read the counts.

**Through the real worker** (`e2e/render-worker-composite.spec.ts`, 512×512, 128-texel tiles,
rgba32float, warm median of 10 after one cold render, submit to frame, two runs):

| Case             | GPU, plain tiles | GPU, tile ids  | CPU path, plain tiles | CPU path, tile ids |
| ---------------- | ---------------- | -------------- | --------------------- | ------------------ |
| Translation      | 6.8 and 6.4 ms   | 3.1 and 3.4 ms | 31.9 and 21.7 ms      | 25.0 and 20.5 ms   |
| Normal, 3 layers | 13.2 and 14.0 ms | 4.3 and 4.9 ms | 16.0 and 10.9 ms      | 15.3 and 8.9 ms    |

The plain-tile columns come from the same runs. Warm renders with ids sent only references, and
the compositor uploaded nothing and reused all 16 or 48 tiles. The GPU path now beats the CPU
path for 3-layer normal composition in the worker, which it did not before.

The remaining warm cost has not been broken down. The likely bulk is the 4 MiB float readback
and its transfer, since slice 5 measured a full readback as the expensive step, plus the
client's finiteness scan. Presenting without a readback is the next lever.

**Mutation checks.** Each mutant below made at least one test fail, and each file was restored
byte-identical:

| Mutant                                                              | Caught by                                              |
| ------------------------------------------------------------------- | ------------------------------------------------------ |
| The store serves another version of an id                           | Store unit tests; core "never serves another version"  |
| The client references a version it did not post                     | Loopback version-bump test                             |
| An unresolvable reference is not refused (eviction without refusal) | Seven core and loopback tests                          |
| The store does not evict                                            | Budget tests in the store and the core                 |
| The client keeps its record across a restart                        | Scripted restart test                                  |
| A resend ignores a newer posted revision                            | Loopback "overtaken resend ends as stale"              |
| An `unknown-tile` refusal consumes the revision                     | Five core and loopback tests                           |
| A reference resolves to a copy (residency lost)                     | Loopback reuse tests; the real-worker e2e              |
| The client never sends references                                   | Eight loopback and scripted tests; the real-worker e2e |

## Not done yet

The remaining PH-08 steps are open:

- **Tile identity from the document.** Slice 6 built the mechanism; nothing in the application
  assigns ids yet. This waits for PH-06 (immutable tile content and read-set leases), whose
  content revisions are the natural `tileId@tileVersion`.
- **Sizing the worker tile store.** It is a fixed 256 MiB. If one frame's working set exceeds
  it, LRU thrashes, and every warm render becomes a refusal plus a resend: correct, but slow.
- **Eviction in a real worker.** The default store never fills in the e2e, so eviction and the
  automatic resend are proven only over the loopback and against the core.
- **Presenting frames without a readback.**
- **Latency on other GPUs.**

Format choice per map must follow the measured storage matrix in
[`ph-webgpu-storage-self-test.md`](ph-webgpu-storage-self-test.md). On a baseline device only
r32float and r32uint can be updated in place.
