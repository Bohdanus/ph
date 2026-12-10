# PH-07 render-worker prototype: protocol, ownership and capability report

Card: PEWORK-86 (PH-07). Status: isolated prototype. Nothing in the application imports it; it is
reachable only from its unit tests, `e2e/render-worker-harness.spec.ts` and
`e2e/render-worker-composite.spec.ts`. No tool, history or persistence path uses it.

## Scope delivered and scope deferred

The card depends on PH-06 (PEWORK-85, immutable tile content and read-set leases), which is not
built. This slice therefore carries plain tile payloads in its messages, not read-set leases.
When PH-06 lands, `ExecuteRequest.input` is the one field to replace with a lease descriptor.
Everything else stays as it is: identities, ordering, cancellation, ownership and the capability
probe.

Delivered:

| Piece                                   | File                                       |
| --------------------------------------- | ------------------------------------------ |
| Message contract and validators         | `src/engine/contracts/worker-protocol.ts`  |
| CPU tile operations and reference       | `src/engine/backends/cpu/tile-ops.ts`      |
| Capability probe and path choice        | `src/engine/backends/capabilities.ts`      |
| Worker message handling (testable core) | `src/engine/workers/render-worker-core.ts` |
| Worker entry                            | `src/engine/workers/render-worker.ts`      |
| Main-thread client                      | `src/engine/workers/render-client.ts`      |
| Unit tests                              | `src/engine/{workers,backends}/__tests__/` |
| Real-browser tests                      | `e2e/render-worker-harness.spec.ts`        |

Deferred to later cards:

- **WebGPU execution:** PH-08 (PEWORK-88). Its slice 4 runs the GPU compositor in this
  worker; see [Composites (protocol version 2)](#composites-protocol-version-2).
- **The proof that a storage format works in a real pipeline with readback:** PH-37-S02 (PEWORK-212).
- **Read-set leases:** PH-06 (PEWORK-85).
- **The production bridge:** PH-11/12.

## Messages

`WORKER_PROTOCOL_VERSION` is 2. A worker and a client of different versions refuse each other at
`initialize`.

The client sends `initialize`, `execute`, `composite`, `cancel`, `release`, `probe-capabilities` and `dispose`.

The worker replies with `ready`, `accepted`, `progress`, `result`, `frame`, `stale`, `refused`, `cancelled`, `error`, `capabilities` and `disposed`.

Every message carries `sessionId`, `documentId` and `generation`. Operation messages also carry `operationId`, and `execute` and `result` carry `algorithmVersion`.

## Identity and ordering rules

**Worker:**

- **One identity:** one worker serves one identity, which `initialize` fixes.
- **Other identities:** a message with another identity gets `wrong-identity` and is otherwise ignored.
- **Operation IDs:** each operation ID is accepted once per worker, even after it finishes.
- **Algorithm version:** an `execute` whose algorithm version differs from the worker's gets `algorithm-mismatch`.
- **Queue bound:** at most `maxQueued` operations (default 8) are waiting or running. Beyond that the worker replies `queue-full`.

**Client:**

- **Matching:** the client uses a reply only if all of these hold:
  - its session, document and generation match the current worker;
  - it answers an operation the client is still waiting for;
  - it arrives in order: `accepted`, then non-decreasing `progress` for the requested tile height, then exactly one final reply.
- **Dropped replies:** anything else is dropped and counted in `stats()`.
- **Restart:** the client starts a new worker with the next generation. Operations still pending end as `restarted`. The replaced worker's listener is detached and the worker terminated. Even a reply that still got through is dropped as stale.
- **Cancel:**
  - A cancel always wins. If the result was already on its way, the operation still ends as `cancelled` and the output is discarded.
  - The worker checks for cancellation between row bands.
  - Progress after a cancel request is not passed on.
- **Results:** a result must match the request's width, height and algorithm version, and every sample must be finite. The worker also refuses non-finite output itself. Values are checked after the float32 store, since `3e38 × 10` is finite as a double but infinite in float32.

## Composites (protocol version 2)

PEWORK-88 slice 4 runs `CompositeSession` (see
[the WebGPU prototype report](ph-webgpu-prototype-report.md)) inside this worker.

**Request.** `composite` carries `operationId`, a document `revision`, a `grid` (`width`,
`height`, `tileSize`) and a `spec`:

- `normal`: layers, each with an `opacity` and a tile list;
- `translate`: `dx`, `dy` and the source tile list.

Each tile is `{ tx, ty, content }`, where `content` is a Float32Array, `'empty'` or
`'nonresident'`. A tile missing from the list is nonresident.

**Validation.** The parser rejects:

- a revision that is not a non-negative safe integer;
- a grid side above 8192, an area above 16 Mpx, a tile side above 1024, or more than 65 536 tiles
  per layer;
- 0 or more than 64 layers, or an opacity that is not a number in [0, 1];
- an offset that is not a safe integer;
- a tile outside the grid, a tile listed twice, or a payload that is not a Float32Array of the
  tile's real size (edge tiles are partial; a detached buffer fails here);
- a sample that breaks the colour policy: non-finite RGB, or alpha outside [0, 1].

Tile arrays from another realm are rewrapped as local Float32Arrays over the same buffer, because
the composite code tells content from markers with `instanceof`.

**Worker rules.**

- **One at a time:** composites run one at a time on one session per grid, so the GPU budget
  holds for the whole worker. A new grid disposes the previous session and its device.
- **Revision order:** revisions must strictly increase across the worker. A non-increasing one is
  refused with `revision-order` and never accepted.
- **Superseding:** a composite still waiting when a newer one is accepted is answered `stale`,
  naming the newer revision, and never runs.
- **Refusals:** a nonresident tile, a full atlas or an over-budget footprint is answered
  `refused`, never as a frame.
- **Cancel:** the GPU run cannot be interrupted. Cancelling a running composite drops its frame
  when the run ends, and the worker posts `cancelled` instead. A waiting composite is removed at
  once.
- **Device:** the device comes from `navigator.gpu` in the worker scope, with a fresh adapter for
  every device. Without WebGPU, frames come from the CPU reference, and each frame names its path
  (`gpu` or `cpu`) and its device generation.
- **Dispose:** `dispose` destroys the session's device.
- **Failures:** any other render failure is answered `error` with code `internal`.

**Client rules.** A composite ends as exactly one of `frame`, `stale`, `refused`, `cancelled`,
`error`, `restarted` or `failed`. A frame is used only if:

- it follows `accepted`;
- it answers the requested revision at the requested size;
- every sample is finite.

Cancel wins: once `cancel()` is called, the composite ends as `cancelled`, even if its frame,
`stale` or `refused` was already on its way.

## Buffer ownership

| Transfer                   | Sender keeps                                    | Receiver owns                               | Release rule                                                                                                             |
| -------------------------- | ----------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `execute.input.pixels`     | The caller's original array, never transferred. | A private copy, transferred to the worker.  | The caller's array stays the authoritative source. The client never transfers it, so it is never detached.               |
| `result.output.pixels`     | Nothing. The worker drops its reference.        | The client, then the caller of `execute`.   | The worker has nothing to publish after it sends. If the client discards the result (cancel, stale), it is just dropped. |
| `composite` tile contents  | The caller's original arrays.                   | A private copy of each, transferred.        | Same rule as `execute`: validated in place first, then copied, so a malformed request sends nothing.                     |
| `frame.pixels`             | Nothing. The session keeps no frame reference.  | The client, then the caller of `composite`. | Transferred. A frame view that does not own its whole buffer is copied first, so nothing else is transferred with it.    |
| `accepted` acknowledgement | n/a                                             | n/a                                         | Marks that the worker holds the input. It is required before progress or a result is believed.                           |

The render worker never holds the only copy of anything. After a restart or a worker failure, the
caller resubmits from its own canonical store. The client deliberately keeps no tile for a
resend, so no recovery claim depends on the worker.

`assertTilePayload` rejects a detached buffer (its length reads as 0), so a transferred-away tile
cannot be mistaken for content.

## Failure paths

| Situation                              | Outcome                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| `Worker` constructor throws            | `start()` resolves false, state `failed`, `execute` returns `failed`.               |
| Worker script fails to load or crashes | `onerror` fails the current generation. Pending operations end as `failed`.         |
| No `ready` within `startTimeoutMs`     | Same as a load failure.                                                             |
| Protocol version mismatch              | The worker answers `protocol-mismatch` and the start fails.                         |
| No WebGPU, no adapter, device failure  | Recorded in the report. The CPU path is unaffected.                                 |
| No working worker                      | `chooseExecutionPath` returns `refuse`. There is no main-thread fallback by design. |

## Precision

The CPU path computes in float32. That holds every code of `rgba8-unorm`, `rgba16-unorm`,
`rgba16f` and `rgba32f` exactly (`roundTripsExactly` in `contracts/raster.ts`). So choosing the
worker CPU never narrows a document. In particular, a high-precision document never falls back to an
8-bit canvas.

## Capability report

The probe runs inside the worker, the environment that would execute the work. Field meanings:

- **`layoutValidates[format]`:** whether a compute bind-group layout naming that storage format
  and access was created without a validation error.
  - It is not proof that a pipeline runs or reads back correctly. That proof belongs to PEWORK-212.
  - A WGSL module can compile while its layout is still rejected.
- **`isFallbackAdapter`:** the browser's own label, or `null` when it gives none. `false` does not
  prove hardware.
- **Optional features:** requested only when the adapter offers them. `enabledFeatures` lists
  what the probe device actually got.

### Recorded reports

Measured 2026-12-10 by `e2e/render-worker-harness.spec.ts` in the dedicated worker. Platform:
Chrome for Testing, headless, on macOS, Apple Silicon, 11 logical cores.

- **Adapter:** vendor `apple`, architecture `metal-3`. `isFallbackAdapter`: `false`.
- **Enabled features:** `bgra8unorm-storage`, `float32-filterable`, `rg11b10ufloat-renderable`,
  `shader-f16`, `texture-formats-tier1` and `texture-formats-tier2` (plus `core-features-and-limits`).
- **Limits:**
  - `maxTextureDimension2D`: 8192
  - `maxStorageBufferBindingSize`: 128 MiB
  - `maxBufferSize`: 256 MiB
  - `maxComputeWorkgroupStorageSize`: 16384
  - `maxStorageTexturesPerShaderStage`: 4

`layoutValidates`, with both texture-format tiers enabled:

| Format      | write-only | read-write |
| ----------- | ---------- | ---------- |
| rgba8unorm  | yes        | yes        |
| rgba16float | yes        | yes        |
| rgba32float | yes        | yes        |
| r32float    | yes        | yes        |
| r32uint     | yes        | yes        |
| r16float    | yes        | yes        |
| rg16float   | yes        | no         |
| r8unorm     | yes        | yes        |

How to read this table:

- **It depends on the optional features.** The 9 Dec SwiftShader matrix in PEWORK-212 was taken
  without them, and there r16float was refused for both accesses. A device without the tiers
  must not use this table: it should take the baseline formats (r32float/r32uint read-write,
  rgba16float write-only).
- **It is not a pipeline proof.** Whether each storage access actually works in a pipeline with
  readback stays with PEWORK-212.
- **It covers one machine.** Other platforms (Windows, Linux, Android, software adapters) are
  unproven here.

## Validation receipts (2026-12-10)

| Check                                                   | Result                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx vitest run src/engine`                             | 101 passed, including 49 new. The new tests cover protocol parsing, banded CPU ops against the oracle, interleavings over a cloning loopback (stale generation, duplicate, out-of-order, cancel race, queue bound, restart, load failure, start timeout, non-finite output), and the capability probe against a scripted WebGPU double. |
| `npm run test:e2e -- e2e/render-worker-harness.spec.ts` | 4 passed in a real worker: oracle match on a 512² tile with page timers ticking, cancel after the first progress, a load failure leading to `failed` and refused work, and the capability report.                                                                                                                                       |
| Production bundling                                     | A Vite build with `render-client.ts` as entry emits `render-worker-*.js` (7.9 KB) as a separate worker chunk.                                                                                                                                                                                                                           |
| `npm run tsc`                                           | Clean.                                                                                                                                                                                                                                                                                                                                  |

### Timings (2026-12-10, same machine and browser)

Measured by the last test in `e2e/render-worker-harness.spec.ts`. The machine was under heavy
parallel load from other sessions, so these are upper bounds, not budgets.

| Measure                                                           | Median       | Samples / notes                                                                              |
| ----------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------- |
| Cold start (new `Worker` to `ready`)                              | 6.8 ms       | 46.7, 6.8, 7.4, 5.5, 5.2. The first includes module fetch and compile.                       |
| Message round trip (1×1 tile, execute to result)                  | below 0.1 ms | Max 0.4 ms over 40. The page is not cross-origin isolated, so `performance.now` is coarse.   |
| 512×512 gain, end to end (copy, transfer, compute, transfer back) | 168 ms       | 157 to 175. Plain JS loop with a checkpoint every 16 rows: the CPU baseline PH-08 must beat. |
| Cancel acknowledgement (from `cancel()` to `cancelled`)           | 0.8 ms       | 0.1 to 1.4. Bounded by one band of 16 rows.                                                  |
