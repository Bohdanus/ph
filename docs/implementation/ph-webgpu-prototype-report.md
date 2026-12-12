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

## Slice 7: presenting without a readback (2026-12-11)

A composite can now be drawn to a canvas the render worker owns, instead of (or as well as) being
read back. Slice 5 measured why: at 2048×2048 a warm 3-layer composite took 2.2 ms on the GPU,
and 62.6 ms with a full rgba32float readback. The protocol and worker rules (protocol version 4,
`attach-canvas`, `output`, cancel and context rules) are in
[the worker report](ph-worker-capability-report.md#presenting-protocol-version-4-pework-88-slice-7).

**GPU present** (`src/engine/backends/webgpu/present-pass.ts`, `composite-cache.ts`):

- `GpuCompositor.run(grid, request, { readback?, present? })`. A `present` target has a canvas
  `format` and `acquire(device, width, height)`, which returns the canvas texture configured for
  that device, or null to skip.
- **The present point.** The run calls `acquire` once the composite's submission is done on the
  GPU, then synchronously encodes and submits the present pass. Nothing is awaited between the
  decision and the submit, so a cancel or a newer revision seen by `acquire` is final.
- **The present pass** is one full-screen triangle. Each fragment loads its own texel of the
  output with `textureLoad` (no sampler, no filtering) and writes the canvas format. The output
  texture gained `TEXTURE_BINDING`; the bind group layout is explicit, `unfilterable-float`. The
  pipeline is compiled once per device and format.
- **Completion and loss.** The present submission also clears a 4-byte probe buffer, and the run
  maps it. That waits until the present's GPU work is done, and fails on a lost device. The
  session then retries on a new device, and `acquire` configures the canvas for it.
- **No readback unless asked.** The readback buffer and its budget reservation are now created by
  the first run that reads back, not with the output. A present-only worker never allocates it.
- `CompositeSession.render(revision, request, { readback?, present? })` passes these to the
  runner on every attempt, and frames say whether they were `presented`.

**Display policy.** The shader and its CPU twin (`src/engine/backends/cpu/display-encode.ts`)
apply the same steps to linear, premultiplied, unbounded working content (PH-04):

1. Alpha is clamped to [0, 1]. At alpha 0 the pixel is transparent black, whatever its colour.
2. RGB is unpremultiplied and clamped per channel to [0, 1]. **HDR above 1 clips to 1, and
   negative (out-of-gamut) values clip to 0.** This is a display clip only: no tone mapping, no
   gamut mapping, and the document is not changed.
3. Each channel is encoded with the sRGB transfer function. The shader computes it by hand rather
   than writing through an `-srgb` view, so both paths use one formula.
4. The canvas is `alphaMode: 'premultiplied'`, so the encoded colour is multiplied by alpha again
   in encoded space; the 8-bit canvas format quantizes it. On a 2D canvas the CPU path writes
   straight-alpha bytes through `ImageData` (a 65 536-step table, within one 8-bit step of the
   exact formula).

The canvas format is `navigator.gpu.getPreferredCanvasFormat()`: `bgra8unorm` on this machine.

**CPU fallback: present, not refuse.** Without WebGPU the worker encodes the CPU frame with the
same policy and calls `putImageData` on the canvas's 2D context, inside the worker. A canvas keeps
its first context type, so a frame from the other path is refused `present-unavailable`.

**Budget.** The worker's default GPU budget went from 64 MiB to 512 MiB, because 2048² needs a
64 MiB output alone, plus 64 MiB for a readback and 192 MiB for 3 layers of tiles.

### Verified in the real worker (Apple metal-3, Chrome for Testing 156, headless)

`e2e/render-worker-present.spec.ts` reads the canvas back **in the test only**: two animation
frames after the reply, the page draws the placeholder into a 2D canvas and calls `getImageData`.
(Since slice 8 it reads once per animation frame until the expected frame shows; see
[slice 8](#slice-8-scanning-only-what-is-sent-2026-12-11).)
Expected values are the CPU reference converted with the display policy. The comparison is in
premultiplied 8-bit units, with tolerances fixed beforehand: alpha within 1, colour within 2 (the
canvas's rounding, the probe's unpremultiply rounding, and on the 2D path the table or the 2D
canvas's own premultiply). The 203×157 test images have HDR and negative straight RGB, and alpha
0, 1 and in between, so every rule of the policy is exercised.

| Check                                                 | GPU path (WebGPU canvas)                                                                   | CPU path (WebGPU hidden, 2D canvas)                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Translation, present only (2 offsets), max deviation  | colour 0.98, alpha 0.50                                                                    | colour 1.71, alpha 0.50                                    |
| Normal, 3 layers, present and pixels, max deviation   | colour 0.96, alpha 0.50                                                                    | colour 1.75, alpha 0.50                                    |
| 8 presents sent back to back                          | 1 and 8 presented, 2–7 `stale`; canvas shows 8                                             | all 8 presented in order; canvas shows 8                   |
| Cancel sent right after a composite                   | `cancelled`; canvas unchanged; not counted                                                 | presented before the cancel was read: frame, `afterCancel` |
| Device destroyed after the 2nd and 4th canvas texture | retried on devices 2 and 3, canvas reconfigured each time; all 4 presents within tolerance | n/a                                                        |

The device-loss test wraps the worker module and destroys the device right after
`getCurrentTexture` returns, once during a present-only composite and once during one that also
reads back. Each frame names its device generation, and `stats.canvas.configurations` shows one
configuration per device.

### Latency: present vs readback

Warm, 3 layers of normal composition, 256-texel tiles sent by id (resident: every warm frame sent
48 or 192 references and the GPU uploaded nothing), rgba32float banks. Medians of 15 (GPU), and
of 9 at 1024² and 5 at 2048² (CPU), two runs. Every interval starts at the top of an animation
frame callback on the page, when it calls `client.composite()`:

- **post:** `composite()` returns. The client has validated the caller's whole spec, every sample
  of every tile included, chosen references, and posted.
- **present, ack:** the frame reply is resolved. In between, the worker resolved references,
  composited, ran the present pass and waited for it on the GPU. No pixels cross.
- **present, next frame:** the first animation frame callback after the ack. The browser shows a
  worker canvas from its next frame, so this bounds when the page can show the frame; it is not a
  measured display time. The frame interval was 16.7 ms. When the main thread is busy past a
  frame deadline, the callback runs as soon as it is free.
- **readback, frame:** the same composite with pixels: the float readback, its transfer and the
  client's finiteness scan.
- **readback, put:** plus encoding with the same policy on the main thread and `putImageData`
  into a main-thread canvas.
- **readback, next frame:** the first animation frame callback after the put.

| Path | Size  | post        | present, ack | present, next frame | readback, frame | readback, put | readback, next frame |
| ---- | ----- | ----------- | ------------ | ------------------- | --------------- | ------------- | -------------------- |
| GPU  | 1024² | 6.6, 6.6 ms | 9.7, 10.0 ms | 16.7, 16.7 ms       | 16.2, 15.5 ms   | 27.2, 26.6 ms | 27.3, 26.6 ms        |
| GPU  | 2048² | 25.4, 25.2  | 31.7, 31.5   | 31.7, 31.5          | 59.5, 54.1      | 101.8, 94.3   | 102.0, 94.5          |
| CPU  | 1024² | 6.6, 6.5    | 43.3, 44.2   | 49.5, 49.2          | 35.5, 35.6      | 45.6, 45.8    | 49.3, 49.0           |
| CPU  | 2048² | 26.7, 25.4  | 176.1, 174.7 | 176.1, 174.8        | 142.2, 146.4    | 185.8, 186.6  | 186.0, 186.8         |

What this shows:

- **On the GPU, presenting is 3 times faster to a displayable frame at 2048²** (about 32 ms
  against about 98 ms), and the main thread does no per-pixel work for it.
- **The worker and GPU share of a warm present is small:** ack minus post is about 3 ms at 1024²
  and 6 ms at 2048².
- **The largest remaining cost is on the client.** `composite()` validates every sample of the
  caller's tiles, 12.6 M pixels at 2048², even when every tile goes as a reference: 25 ms. A
  reference names content that was validated when it was uploaded, so skipping that scan for
  references would bring a warm 2048² present to roughly 7 ms (an estimate from the measured
  ack minus post, not measured). Not done here: it changes slice 6's
  rule that the whole request is validated before anything is sent. Done in slice 8 (below):
  6.8 and 6.9 ms measured.
- **On the CPU path presenting saves little.** The composite dominates, and the worker's encode
  and put cost about what the transfer, main-thread encode and put cost. What it buys is a main
  thread free of the 40 ms encode at 2048².

**Mutation checks.** Each mutant below was applied, the named tests run, and the file restored
byte-identical (`cmp`):

| Mutant                                                                     | Caught by                                                                                       |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A GPU present ignores the present-point check (cancelled, disposed, older) | Loopback "cancel before the present point", "dispose"; e2e GPU cancel: a frame, not `cancelled` |
| A CPU present ignores the check                                            | Loopback "a cancel read before the render returns wins on the CPU path"                         |
| A superseded composite is answered `stale` but still runs and presents     | Loopback "newer wins"; e2e GPU order test                                                       |
| The shader skips the sRGB encode                                           | e2e GPU colour: 73.7 against 2                                                                  |
| The shader clips premultiplied colour (no unpremultiply)                   | e2e GPU colour: 34.8 against 2                                                                  |
| The CPU encoder skips the unpremultiply                                    | Two display-encode unit tests; e2e CPU colour: 34.9 against 2                                   |
| The canvas is not configured again for a new device                        | Presenter unit test; loopback device-loss test; e2e device loss                                 |

One mutant survived: removing the probe-buffer wait. The e2e device-loss test still passed,
because `CompositeSession` also discards a run whose device it saw lost. Most likely the run's
error-scope pops gave `device.lost` time to resolve first. The wait stays: it makes the reply mean the GPU
finished the present, and the loss check independent of when `device.lost` resolves. No test
here tells the two apart.

**Not verified.**

- **Display timing.** The animation-frame bound is not a measured on-screen time. Slice 8 found
  that after two presents a few milliseconds apart the placeholder showed the newest a frame
  after the reply.
- **HDR and wide-gamut output.** The canvas is standard-range sRGB; an extended-range or
  display-p3 canvas is not tried.
- **Other GPUs and browsers.** Only Chrome on Apple metal-3; OffscreenCanvas with WebGPU in other
  browsers is untested.
- **A real driver loss during a present.** The tests destroy the device from the page's code.
- **A GPU canvas receiving CPU frames** (after device recreations run out) is refused
  `present-unavailable` by design; this is covered by unit tests only.
- **The revision guard at the present point** cannot be reached by any message order, so no test
  makes it fire.

## Slice 8: scanning only what is sent (2026-12-11)

The client no longer scans the samples of tiles it sends as references. It scans exactly what
crosses the boundary: every sample of every upload and plain tile, as the worker does on
receipt. References are still checked for geometry, id and version rules, and the shape of the
caller's array. The rules, the resend case and the copy-on-write consequence are in
[the worker report](ph-worker-capability-report.md#what-is-scanned-pework-88-slice-8).

**Latency again,** same test, method and machine as slice 7 (two runs; frame interval 16.6 to
16.8 ms). Every warm frame still sent 48 or 192 references, and on the GPU uploaded nothing:

| Path | Size  | post        | present, ack | present, next frame | readback, frame | readback, put | readback, next frame |
| ---- | ----- | ----------- | ------------ | ------------------- | --------------- | ------------- | -------------------- |
| GPU  | 1024² | 0.1, 0.1 ms | 4.0, 4.2 ms  | 16.6, 16.6 ms       | 12.1, 11.2 ms   | 24.7, 24.2 ms | 24.8, 24.4 ms        |
| GPU  | 2048² | 0.2, 0.2    | 6.8, 6.9     | 16.7, 16.6          | 39.8, 32.0      | 81.0, 72.8    | 81.1, 73.0           |
| CPU  | 1024² | 0.1, 0.1    | 39.1, 37.9   | 50.0, 50.1          | 29.7, 29.8      | 39.9, 40.0    | 50.0, 50.0           |
| CPU  | 2048² | 0.2, 0.2    | 150.2, 149.0 | 150.4, 149.1        | 121.3, 116.6    | 163.3, 157.0  | 163.4, 157.1         |

Against slice 7:

- **post** fell to 0.1 ms at 1024² (was 6.5 to 6.6 ms) and to 0.2 ms at 2048² (was 25.2 to
  26.7 ms), on both paths. It is now O(tiles).
- **GPU present, ack** fell from 9.7 and 10.0 to 4.0 and 4.2 ms at 1024², and from 31.7 and
  31.5 to 6.8 and 6.9 ms at 2048², as slice 7 estimated. A warm 2048² present now fits in one
  animation frame: the next frame callback comes at 16.7 ms, not 31.7.
- **GPU readback, frame** fell from 16.2 and 15.5 to 12.1 and 11.2 ms at 1024², and from 59.5
  and 54.1 to 39.8 and 32.0 ms at 2048². What remains is the readback, its two copies in the
  worker, the transfer and the client's finiteness scan of the pixels it receives.
- **On the CPU path** ack fell by about the same as post (about 5 ms at 1024², 26 ms at 2048²).
  The composite still dominates.

**Other per-pixel passes on the warm path,** checked and kept:

- The client scans a frame's pixels for finiteness only when the frame carries pixels; a
  present-only reply skips it. The pixels it scans have crossed.
- The GPU readback copies the mapped range, then copies it row by row to drop the row padding.
  These are copies of what crosses, not checks.
- On the CPU path the reference compositor checks each input sample inside its compositing loop,
  not in a separate pass, and scans the result, which is new data. It is the shared CPU oracle,
  so it is not changed here.

Only the client's scan of referenced content was removed: it checked samples that never cross.

**The flaky slice 7 present tests: display timing, not ordering.** In "presents reach the canvas
in revision order", the canvas check after the 8-present burst failed on the GPU with a
deviation of 255: in 6 of 20 runs, and 2 of 20 in another series. "A device lost at a present"
failed the same way once in 10 runs, at the present retried on a new device. Both checks read
the placeholder two animation frames after the reply.

- **Evidence.** A diagnostic copy of the order test wrapped the worker to log every canvas
  texture taken, every submit and every probe-buffer map. It read the placeholder every animation
  frame for 30 frames, labelling each read with the revision it matched. Over 52 bursts:
  - the worker took a new texture for each present (revisions 1 and 8, about 3 ms apart), never
    the same one twice. It took revision 8's only after revision 1's present had finished on the
    GPU: one submit each, in revision order;
  - the placeholder showed revision 1 and then, a frame later, revision 8, or revision 8 at
    once. It never showed revision 8 and then an older one, never anything else, and kept revision
    8 for the rest of the 30 frames.

  Read the same way, the device-loss test showed the previous revision first, then the right one,
  in 26 of 30 runs at each of its two retried presents. Each of those takes two textures a few
  milliseconds apart: the lost attempt's and the retry's. Its single presents always showed at
  the first read. So the frame reply means the GPU finished the present, not that the placeholder
  shows it. After two presents close together the placeholder was a frame behind. Two animation
  frames were not always enough: the second callback after the reply sometimes ran within 2 ms of
  it.

- **Fix** (test only). Every canvas check in `e2e/render-worker-present.spec.ts` now reads the
  placeholder once per animation frame after the reply, until it shows the expected frame, at
  most 10 reads, and then 3 more. Each read is labelled with the frame it matches. The checks now
  also assert that before the expected frame the canvas shows only frames presented earlier (or
  nothing): never a superseded or cancelled one, never a mix. They also assert that the expected
  frame stays. The tolerances are unchanged. A failure message lists every read. In the burst,
  cancel and device-loss checks the expected images are computed before the composites, so the
  reads start right after the reply.
- **Result**, `--repeat-each 20` on the spec's 5 tests other than latency (100 runs):
  - before, 94 of 100: the GPU order test failed 6 times;
  - after, 100 of 100. The first read showed the previous frame in 16 of 20 GPU bursts; in the
    device-loss test, at the first retried present in 20 of 20 runs and at the second in 18 of
    20; and in 4 of 20 CPU cancels, where two puts come close together. Every time the expected
    frame showed by the second read and stayed.
  - with only the burst check changed, the order test passed 40 of 40 (both paths), then 40 of
    40 more on the GPU.

**Mutation checks** (each applied, the named tests run, the file restored byte-identical):

| Mutant                                                                  | Caught by                                                                                                                  |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The parser skips the samples of every identified tile (no upload scan)  | 14 tests: client and worker refuse uploads with NaN, infinity or bad alpha (10), the resend test, and the parser tests (3) |
| The parser never scans samples                                          | 23 tests: plain tiles and uploads, on the client and in the worker, and the parser's colour tests                          |
| The client does not scan content a resend uploads                       | "scans content when a resend has to upload it"                                                                             |
| The client takes every identified tile for a reference at `composite()` | 5 upload tests: the error no longer names where the tile is used (the scan before posting still refuses it)                |
| The client scans references again, as in slice 7                        | "does not scan content it sends as a reference", and the resend test                                                       |

## Eviction in a real worker (2026-12-11)

Until now eviction and the automatic resend were proven only over the loopback and against the
core, because the default 256 MiB store never filled. Protocol version 5 lets `initialize` set
the store's budget (1 MiB to 2 GiB), and every frame reports the store's budget, bytes, entries
and evictions. The rules are in
[the worker report](ph-worker-capability-report.md#eviction-in-a-real-worker-protocol-version-5).

In `e2e/render-worker-composite.spec.ts` the budget is 2 MiB. Two 1.5 MiB documents with tile ids
are composited in turn, on the GPU and with WebGPU hidden:

- **Resends:** from the third frame on, each frame found 16 of its 24 tiles evicted by the other
  document. The worker refused it `unknown-tile`, and the client resent those 16 once.
- **Frames:** every frame equalled the CPU reference, revisions stayed in order, and the store
  never reported more than 2 MiB.
- **A frame needing both documents** (3 MiB) rendered after one resend.

Both paths gave the same counts. Removing the store's budget, the client's resend, or the worker's
use of the `initialize` budget each fails the e2e.

## Bank sizing and the mobile budget table (PEWORK-251)

`src/engine/backends/webgpu/atlas-budget.ts` is arithmetic over the allocator's own types, with
nothing importing it yet. It gives the atlas implementation numbers to check. Every figure is pinned
in `src/engine/backends/__tests__/atlas-budget.test.ts`.

- **Bank size follows the cap.** The spec's `S = min(256, maxTextureArrayLayers)` makes a bank of
  256-texel RGBA16F tiles 128 MiB, which is 32 MiB over the 96 MiB mobile cap, and a bank is one whole
  texture, so eviction inside it cannot honour the cap. The rule is
  `S_bank = min(maxSlicesPerBank (256), maxTextureArrayLayers, allocated slices)`: one 192-slice
  bank at the mobile cap and two 256-slice banks at the desktop cap, exactly the tier bytes.
- **The zero tile counts inside the cap by default**: 192 slices, 191 usable tiles. `outside-cap`
  allocates one more slice. The allocator needs no change either way: the zero tile is its first
  allocation, held for good.
- **A tail bank** holds the remainder when the allocated slices are not a multiple of `S_bank`, so a
  plan never exceeds the cap. The allocator takes one `slicesPerBank`, so `toAtlasConfig` refuses a
  plan with a tail bank instead of exceeding the cap. That is a gap for the allocator to close when
  a cap that is not a multiple appears.
- **Lowering the cap frees whole banks** and costs eviction. `planCapLowering` keeps the longest
  identical prefix of banks, frees the rest, then opens the replacements; the atlas is a cache (dirty
  tiles go back through the download ring first), so the transition never holds old plus new. At the
  spec's 85 percent step (192 to 163 tiles) one 192-slice bank evicts everything, and three 64-slice banks
  evict a third. `maxSlicesPerBank` is a parameter for that reason. Which to choose for the mobile
  profile is a decision for the atlas owner; this module only prices it.
- **The mobile table.** Atlas 96 MiB, write scratch 16 MiB (256 x 256 x 32 layers of rgba16float),
  download ring 4 MiB, a 64 KiB page-table allowance (782 tiles a 50 MP layer at 4 bytes is 3,128
  bytes; the allowance covers 20 layers) and a scratch pool of whatever the 160 MiB gate leaves:
  44 MiB less the allowance. The card's two readings do not meet the gate: 180 MiB with a 64 MiB pool
  beside the write scratch, 164 MiB with the scratch counted inside it. The pool size is derived from
  the gate, not a measured need. The tracked part of the table is what the allocator holds, and a test
  fills every slot and reservation and checks that one more byte is refused.

Not done: a desktop gate (neither the card nor the repository states one), readback staging and
canvas back-buffer figures, and the real-device checks (allocation grants, Safari Jetsam accounting,
out-of-memory error scope on a 2d-array texture, whether the 160 MiB gate includes browser copies).

## Page-table residency contract (PEWORK-252)

`src/engine/backends/webgpu/page-table-residency.ts` models what a tile read means, in what order
the table and the atlas change, and how a whole-layer operation fits under the cap. It runs on the
real `AtlasAllocator` with a stand-in for the atlas texels, nothing imports it yet, and
`src/engine/backends/__tests__/page-table-residency.test.ts` pins every rule below.

- **Miss behavior: guaranteed resident.** A tile is `empty` (no content, logical zero, no slot),
  `resident` or `swapped` (content that is not in the atlas). A dispatch that needs a swapped tile is
  refused before anything is pinned or an epoch is spent, and the caller restores the tile first. That
  is what `planTiles` already does with `'nonresident'`, so the shader needs no flag branch and a hole
  never hides a missing tile. The missing-flag branch (zero or a lower mip) stays an unmeasured
  alternative; this is the card's rollback option made the rule.
- **An out-of-range entry is not a safety net.** `resolveEntry` models the probe: slice 200 on a
  4-layer bank reads the bank's last layer on a clamping adapter (another tile's pixels) and a hole on
  a zeroing one. Both are flagged stale; correctness comes from the update order, from `validate` on
  the CPU, and from the debug generation check.
- **Update order.** Becoming resident: write the slot, then publish the entry (`publish` refuses a
  slot that was not written, or is stale). Evicting: clear the entry, then release the slot; the
  allocator keeps a slot an unretired submission reads out of circulation, and a dispatch records the
  table words it was submitted with, so an eviction (and a new tile in that slot after retirement)
  never changes what the in-flight dispatch reads. Table writes must reach the GPU in queue order
  (`queue.writeBuffer` or a copy in command order), never through a mapped buffer while a submission
  is in flight; that part is reasoned and not verified on a real adapter.
- **Batches.** `planLayerBatches` splits a layer into rectangular blocks of core tiles. Each batch
  carries its pin set (the core grown by the halo, clipped to the layer, so an apron is pinned with the
  tiles it reads) and, when asked, one output slot per core tile; the slots never exceed the cap. A
  50 MP layer is 34 x 23 = 782 tiles: at a cap of 192 that is 5 batches (the card's ceil(782 / 192)),
  and a 64 px apron costs a sixth. 257 px or more of apron is a second ring of tiles, and a cap that
  cannot hold one core tile with its apron (and its output) is refused with the number it needs.
  The shape is the fewest batches among blocks, not an optimal partition. `runLayerBatches` runs the
  plan on the allocator with one submission in flight at a time; pipelining two needs half the cap.
- **Binding layout.** The compositor binds one storage buffer of `vec2<i32>` plus four bank textures
  (4 sampled textures and 1 storage buffer). One `r32uint` texture array of page tables is 5 sampled
  textures at any layer count. One table texture per layer is 12 at eight layers, past the target of
  6, and 13 layers plus 4 banks (17) is over the default limit of 16 sampled textures. Both single-binding layouts meet the target;
  which one the engine keeps is the atlas owner's call. Unused bank slots bind one shared dummy
  texture.
- **Debug generation check.** `packEntry` puts slice (10 bits), bank (2), flags (4) and the low 16
  bits of the slot generation in one u32. `GenerationBuffer.check` catches a stale entry, a bad bank
  or slice and a corrupted generation. Known limit: a slot handed out an exact multiple of 65536
  times since reads as current.

Not done: any shader or WGSL change, a real-adapter check of clamping, the cost of a flag branch,
queue ordering of table writes, pipelined batches, a partition better than block tiles, and the
owners' acknowledgement (PEWORK-88, PEWORK-90, PEWORK-209).

## Not done yet

The remaining PH-08 steps are open:

- **Tile identity from the document.** Slice 6 built the mechanism; nothing in the application
  assigns ids yet. This waits for PH-06 (immutable tile content and read-set leases), whose
  content revisions are the natural `tileId@tileVersion`.
- **Sizing the worker tile store.** It is 256 MiB unless `initialize` names a budget (1 MiB to
  2 GiB). Nothing sizes it from the document's working set yet. When one frame's working set
  exceeds it, every warm render costs a refusal and a resend. A first try whose own uploads
  evict its references ends `refused` (see
  [Eviction in a real worker](#eviction-in-a-real-worker-2026-12-11)).
- **Presenting from the application.** Slice 7 built the present path; nothing in the
  application attaches a canvas yet.
- **HDR display.** Presents clip to standard-range sRGB.
- **Latency on other GPUs.**

Format choice per map must follow the measured storage matrix in
[`ph-webgpu-storage-self-test.md`](ph-webgpu-storage-self-test.md). On a baseline device only
r32float and r32uint can be updated in place.
