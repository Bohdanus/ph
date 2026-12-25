# PH-07 render-worker prototype: protocol, ownership and capability report

Card: PEWORK-86 (PH-07). Status: isolated prototype. Nothing in the application imports it; it is
reachable only from its unit tests, `e2e/render-worker-harness.spec.ts`,
`e2e/render-worker-composite.spec.ts` and `e2e/render-worker-present.spec.ts`. No tool, history or
persistence path uses it.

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
| Worker tile store (PEWORK-88 slice 6)   | `src/engine/workers/tile-store.ts`         |
| Worker canvas (PEWORK-88 slice 7)       | `src/engine/workers/canvas-presenter.ts`   |
| Unit tests                              | `src/engine/{workers,backends}/__tests__/` |
| Real-browser tests                      | `e2e/render-worker-harness.spec.ts`        |

Deferred to later cards:

- **WebGPU execution:** PH-08 (PEWORK-88). Its slice 4 runs the GPU compositor in this
  worker, its slice 6 gives tiles a stable identity across the worker boundary, and its slice 7
  presents frames to a canvas the worker owns; see
  [Composites (protocol version 3)](#composites-protocol-version-3) and
  [Presenting (protocol version 4)](#presenting-protocol-version-4-pework-88-slice-7).
- **The proof that a storage format works in a real pipeline with readback:** PH-37-S02 (PEWORK-212).
- **Read-set leases:** PH-06 (PEWORK-85).
- **The production bridge:** PH-11/12.

## Messages

`WORKER_PROTOCOL_VERSION` is 6 (version 6 added the `operation-limit` error). A worker and a client of different versions refuse each other at
`initialize`. Version 2 added composites; version 3 added tile identity and frame stats; version
4 added presenting to a canvas; version 5 added the tile store budget in `initialize` and the
store's occupancy in frame stats (see
[Eviction in a real worker](#eviction-in-a-real-worker-protocol-version-5)).

The client sends `initialize`, `execute`, `composite`, `cancel`, `release`, `probe-capabilities`, `attach-canvas` and `dispose`.

The worker replies with `ready`, `accepted`, `progress`, `result`, `frame`, `stale`, `refused`, `cancelled`, `error`, `capabilities`, `canvas-attached` and `disposed`.

Every message carries `sessionId`, `documentId` and `generation`. Operation messages also carry `operationId`, and `execute` and `result` carry `algorithmVersion`.

## Identity and ordering rules

**Worker:**

- **One identity:** one worker serves one identity, which `initialize` fixes.
- **Other identities:** a message with another identity gets `wrong-identity` and is otherwise ignored.
- **Operation IDs:** each operation ID is accepted once per worker, even after it finishes.
- **Generation limit:** a worker retains every accepted ID, at most 65,536 (`maxAcceptedOperations`), and evicts none. Beyond that it replies `operation-limit`. Work already accepted still finishes. After the first such reply the client refuses later requests itself with the same code, sending nothing (`isExhausted()`). The owner renews, never the client: `renew()` restarts only while no operation is pending and no canvas is held, and does nothing otherwise. With a canvas, the owner calls `restart()` and attaches a new one. Nothing restarts by itself.
- **Identifier size:** session, document, request and operation IDs are at most `MAX_ID_LENGTH` (256) characters. These limits bound what the worker retains and sends back. They do not bound what arrives: `postMessage` has cloned a message before the worker can refuse it, so the sender has to bound its own requests.
- **Algorithm version:** an `execute` whose algorithm version differs from the worker's gets `algorithm-mismatch`.
- **Queue bound:** at most `maxQueued` operations (default 8) are waiting or running. Beyond that the worker replies `queue-full`.

**Client:**

- **Matching:** the client uses a reply only if all of these hold:
  - its session, document and generation match the current worker;
  - it answers an operation the client is still waiting for;
  - it arrives in order: `accepted`, then non-decreasing `progress` for the requested tile height, then exactly one final reply.
- **Dropped replies:** anything else is dropped and counted in `stats()`.
- **Sender bounds:** at most `maxPending` operations (default 64) and `maxQueuedBytes` bytes of tile content (default 1 GiB, independent of the operation count) are pending at once. A request over either is refused before anything is copied, transferred or recorded: `over-budget` if its content alone exceeds the byte budget, else `queue-full`. An `unknown-tile` resend is held to the byte budget too.
- **Restart:** the client starts a new worker with the next generation. Operations still pending end as `restarted`. The replaced worker's listener is detached and the worker terminated. Even a reply that still got through is dropped as stale.
- **Cancel:**
  - A cancel always wins. If the result was already on its way, the operation still ends as `cancelled` and the output is discarded.
  - The worker checks for cancellation between row bands.
  - Progress after a cancel request is not passed on.
- **Results:** a result must match the request's width, height and algorithm version, and every sample must be finite. The worker also refuses non-finite output itself. Values are checked after the float32 store, since `3e38 × 10` is finite as a double but infinite in float32.

## Composites (protocol version 3)

PEWORK-88 slice 4 runs `CompositeSession` (see
[the WebGPU prototype report](ph-webgpu-prototype-report.md)) inside this worker.

**Request.** `composite` carries `operationId`, a document `revision`, a `grid` (`width`,
`height`, `tileSize`) and a `spec`:

- `normal`: layers, each with an `opacity` and a tile list;
- `translate`: `dx`, `dy` and the source tile list.

Each tile is `{ tx, ty, content }`, where `content` is a Float32Array, `'empty'` or
`'nonresident'`. A tile missing from the list is nonresident. Since version 3 a tile may also
carry an identity; see [Tile identity](#tile-identity-pework-88-slice-6).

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

### Tile identity (PEWORK-88 slice 6)

The GPU compositor keeps tiles resident by the identity of their `Float32Array`. Every message
delivers new arrays, so before this slice nothing was ever resident inside the worker. Tiles now
carry a stable identity, are sent once, and are then referenced.

**Wire shapes.** A tile entry is one of:

| Entry     | Fields                                                        | Meaning                                                                                    |
| --------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Plain     | `tx`, `ty`, `content`                                         | As in version 2. The worker keeps nothing of it after the render.                          |
| Upload    | `tx`, `ty`, `content` (Float32Array), `tileId`, `tileVersion` | Rendered, and kept in the worker's tile store under `tileId`, replacing any other version. |
| Reference | `tx`, `ty`, `tileId`, `tileVersion`                           | Rendered from the array the worker stored for exactly this id and version.                 |

A `tileId` is a string of 1 to 128 characters or a non-negative safe integer. A `tileVersion` is a
non-negative safe integer. `tileId@tileVersion` names immutable content: new content needs a new
version. This copy-on-write rule is the caller's to keep. A violation is not detected for a tile
sent as a reference: the worker renders the upload it validated, and the changed array is never
read (see [What is scanned](#what-is-scanned-pework-88-slice-8)).

**Validation**, in addition to the version 2 rules. The parser rejects:

- an id or version of the wrong type or out of range;
- an id without a version, or a version without an id;
- an identified `'empty'` or `'nonresident'` tile;
- one id with two versions in one request, across all layers;
- content for one id given twice in one request (other uses must be references).

**Worker rules.**

- **Resolution:** a reference resolves to the array stored for exactly that id and version, the
  same object every time, so the compositor's residency hits. A reference to an id uploaded in
  the same request resolves to that upload.
- **Unknown tiles:** a reference the store cannot resolve refuses the whole composite with reason
  `unknown-tile`. This covers an id never sent, evicted, cleared, or held at another version.
  The refusal lists each such id once, with a tile that uses it. Nothing is rendered. Another
  version is never substituted, older or newer.
- **No accept, no revision:** `unknown-tile` is sent instead of `accepted`. The composite consumes
  no revision, so the same revision can be sent again with content. Its position among the checks
  is: duplicate operation, revision order, misfit, unknown tiles, queue bound.
- **Misfit:** a referenced array that is not the size of the tile where it is used (for example a
  full tile referenced at a partial edge) is answered `error` with `invalid-request`.
- **When uploads are kept:** uploads are stored as soon as a composite is read, whatever happens
  to it next (refused, rejected, superseded, cancelled). What the client records as sent is
  therefore what the worker holds, until eviction. A composite's references are resolved, and
  marked as used, before its uploads are stored, so its own uploads never evict what it reads.
- **Memory bound:** the tile store holds at most its byte budget of arrays, and evicts least
  recently used first. The budget is 256 MiB unless `initialize` names one (protocol version 5).
  An upload larger than the whole budget is not kept. Arrays can outlive their store entry only
  while a composite that resolved them is waiting or running, or while the GPU compositor keeps
  them resident. Both are bounded: at most one waiting
  and one running composite, and the compositor's atlas budget.
- **Grid change:** a composite with another grid clears the tile store, because edge-tile sizes
  depend on the grid and the session and device are replaced anyway. The revision order
  survives a grid change. `dispose` clears the store.
- **Frame stats:** every frame carries `stats`:
  - `tilesWithContent` and `tilesReferenced`: entries in the request;
  - `gpu`: the compositor's `uploaded`, `reused` and `evicted` counts for the run that produced
    it, or null on the CPU path;
  - `tileStore` (version 5): the store when the frame was posted: `budgetBytes`, `bytes`,
    `entries`, and `evictions` since the store was created.

  The worker reads the counts by wrapping the session's runner, so `CompositeSession` is
  unchanged.

**Client rules.**

- **Input:** caller tiles always carry content. An identified tile is
  `{ tx, ty, content, tileId, tileVersion }`. The client refuses, before sending:
  - an identified tile without content;
  - one id given different arrays, or used at tiles of different sizes, in one request.
- **What it sends:** the client remembers, per id, the latest version it posted with content to
  the current worker. A tile at that version goes as a reference. Any other version goes with
  content, and becomes the remembered one. A newer upload replaces the version in the worker too,
  so the client never references a version the worker could not have.
- **Forgetting:** the record is cleared when the worker is replaced and when the grid changes,
  which is when the worker clears its store. It is capped at 262 144 ids (`maxTrackedTileIds`).
  Past the cap, the least recently used id is forgotten first. Sending a tile as content or as a
  reference counts as a use, so a tile that is only ever referenced stays remembered. A forgotten
  id only costs a resend of its content.
- **Resend:** on `unknown-tile`, the client forgets the named tiles and posts the composite again,
  once:
  - under a new operation ID;
  - at the same revision, which the worker did not consume;
  - with content for the named tiles and references for the rest.

  `cancel()` with the caller's operation ID reaches the resend. Three cases end the composite
  without a resend:
  - if the caller has posted a newer revision since, a resend would break revision order, so the
    composite ends as `stale`, naming that revision;
  - a second `unknown-tile` ends it as `refused`, listing the tiles;
  - a cancel before the refusal ends it as `cancelled`.

- **Frame fields:** a frame outcome carries the worker's `stats`, and `resent: true` when it
  answers a resend. `tileStats()` counts uploads, references, resends and tracked ids.
- **Arrays held for a resend:** the client holds references to the caller's arrays, never copies,
  until the composite ends.

**Measured through the real worker** (Apple metal-3, headless Chrome, 512×512, 128-texel
tiles, rgba32float banks, warm median of 10 after one cold render, from submit to frame received,
two runs; the plain-tile columns come from the same runs):

| Case             | GPU, plain tiles | GPU, tile ids  | CPU path, plain tiles | CPU path, tile ids |
| ---------------- | ---------------- | -------------- | --------------------- | ------------------ |
| Translation      | 6.8 and 6.4 ms   | 3.1 and 3.4 ms | 31.9 and 21.7 ms      | 25.0 and 20.5 ms   |
| Normal, 3 layers | 13.2 and 14.0 ms | 4.3 and 4.9 ms | 16.0 and 10.9 ms      | 15.3 and 8.9 ms    |

With ids, the cold 512² render took 10.1 and 13.1 ms for translation, and 13.7 and 17.6 ms for
normal. Warm renders
sent references only, and the compositor uploaded nothing: 16 and 48 tiles were reused.

The CPU path runs in parallel with the other e2e tests, so its numbers are noisy. With ids it
saves the copy, transfer and validation of the tiles, but it still composites every sample.

### Eviction in a real worker (protocol version 5)

**Setting the budget.** `initialize` may carry `tileStoreBytes`: an integer from 1 MiB
(`MIN_TILE_STORE_BYTES`) to 2 GiB (`MAX_TILE_STORE_BYTES`).

- **Worker:** with a budget it starts an empty store of that size. Without one it keeps its
  default, 256 MiB. Its parser rejects a value out of range. Like any `initialize` it cannot parse,
  that message gets no answer, because there is no identity to answer to.
- **Client:** it takes the budget as its `tileStoreBytes` option and sends it with every
  `initialize`, after a restart too. Its constructor throws `WorkerProtocolError` for a value out
  of range, so it never sends one.

**A working set larger than the budget.** This is decided as follows:

- **If the first try uploads nothing**, the frame renders after one resend. That is the case
  when every tile the frame names was sent before. The worker refuses the tiles it no longer
  holds. The client resends them with content and references the rest. The resend's references
  resolve before its uploads are stored, so it cannot refuse itself. Each such frame costs a
  refusal and a resend.
- **If the first try also uploads**, its uploads can evict the tiles it referenced, because they
  are stored after its references resolve. The resend then references tiles that are gone and
  is refused again. The composite ends `refused` with `unknown-tile`, naming those tiles. Its
  revision is not consumed, so the caller can send it again with content, or start a worker with
  a larger budget.
- **Either way the composite ends** after at most one resend: the client never resends twice.

**Measured in the real worker** (`e2e/render-worker-composite.spec.ts`; Apple metal-3, and the
CPU path with WebGPU hidden, identical counts). The budget is 2 MiB. Two documents of 384×256
in 64-texel tiles are used, 24 tiles and 1.5 MiB each. They are translated in turn, then
composited together as 2 layers (3 MiB):

| Frame | Document          | Resent | Tiles with content / referenced | Store after: bytes, evictions so far |
| ----- | ----------------- | ------ | ------------------------------- | ------------------------------------ |
| 1     | A                 | no     | 24 / 0                          | 1.5 MiB, 0                           |
| 2     | B                 | no     | 24 / 0                          | 2 MiB, 16                            |
| 3–6   | A, B, A, B        | yes    | 16 / 8                          | 2 MiB, 16 more each                  |
| 7     | A and B, 2 layers | yes    | 16 / 32                         | 2 MiB, 96                            |

- **Frames:** every frame equalled the CPU reference. Translations matched exactly. The 2-layer
  frame was within 2.4e-7 on the GPU and exact on the CPU.
- **Order and traffic:** revisions came back in order. The client made 5 resends and dropped
  nothing.
- **Memory:** no frame reported more than 2 MiB in the store.

The bound is checked when each frame is posted. A refusal carries no stats, but the store
enforces its budget on every upload.

**Tests and mutation checks.**

- **Unit tests:**
  - budget parsing: floor, ceiling and invalid values;
  - the frame's store stats;
  - the client sending and validating the budget;
  - the worker preferring it to its own default;
  - an invalid `initialize` left unanswered;
  - both working-set cases above.
- **Mutants**, each applied and the file restored byte-identical:
  - the store ignoring its budget: the e2e fails in both scopes (store over the budget), and 10
    unit tests fail;
  - the client not resending: the e2e fails in both scopes (composites end `refused`), and 10
    unit tests fail;
  - the worker ignoring the budget in `initialize`: the e2e fails (budget 256 MiB), and 1 unit
    test fails.

### What is scanned (PEWORK-88 slice 8)

Exactly the samples that cross the boundary are scanned against the colour policy, on both
sides. Before slice 8 the client scanned every caller tile, references included: 25 ms per warm
2048² composite of 3 layers, for samples it never sent.

| Tile on the wire               | Client, before posting                                                          | Worker, on receipt                                 |
| ------------------------------ | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| Plain (anonymous) with content | geometry, shape and every sample                                                | the same                                           |
| Upload                         | geometry, id and version rules, shape and every sample                          | the same                                           |
| Reference                      | geometry, id and version rules, and the shape of the caller's array; no samples | geometry and id rules; size when resolved (misfit) |

- **How:** the client parses its request with `parseWorkerRequest(request, { notSent })`, where
  `notSent(id, version)` is true exactly for the content it will replace by a reference (same
  grid, and that version is the one it last uploaded). The worker parses without the option.
- **Content first uploaded later.** A resend after `unknown-tile` uploads content that went as a
  reference before, so the client scans it then, before posting or recording anything. If it
  fails, the composite ends as `error` with `invalid-request`, and nothing is posted. The same
  scan covers any other way a skipped array could come to be uploaded.
- **A broken contract.** If the caller changes the content of a `tileId@tileVersion` it has
  uploaded, a reference still renders the upload, and the change is not reported, NaN included.
  This was already the case in effect: before slice 8 the client scanned the new array, but the
  worker rendered the old one.
- **Other per-pixel passes on the warm reference path.** None that check something not sent.
  The client's finiteness scan of a frame runs only when the frame carries pixels (a
  present-only reply has none), and it checks what crossed. The worker resolves references in
  O(tiles) and the compositor keeps them resident by identity. The readback path copies the
  mapped float range twice (out of the mapping, then row by row to drop the row padding); that
  is a copy of what crosses, not a check, and is left as it is. On the CPU path the reference
  compositor checks input samples inside its compositing loop and scans its result, which is
  new data; it is the shared CPU oracle and is not changed.
- **Measured** (the slice 7 latency test, warm 3-layer 2048² composites of references, two runs;
  the full table is in
  [the WebGPU prototype report](ph-webgpu-prototype-report.md#slice-8-scanning-only-what-is-sent-2026-12-11)):
  `composite()` returns in 0.2 ms (was 25.4 and 25.2 ms), and a GPU present is acknowledged in
  6.8 and 6.9 ms (was 31.7 and 31.5 ms).

**Tests:** `__tests__/render-worker-ref-validate.test.ts` (19) and 3 parser tests for `notSent`.

## Presenting (protocol version 4, PEWORK-88 slice 7)

A composite can now be drawn to a canvas the worker owns, with no readback and no pixels sent
back. The GPU side and the colour policy are in
[the WebGPU prototype report](ph-webgpu-prototype-report.md#slice-7-presenting-without-a-readback-2026-12-11).

**Wire shapes.**

| Message                              | Fields                                                    | Meaning                                                                                                                                         |
| ------------------------------------ | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `attach-canvas`                      | `requestId`, `canvas` (an `OffscreenCanvas`, transferred) | The canvas this worker presents to. The parser accepts only an object whose tag is `OffscreenCanvas`, from any realm.                           |
| `canvas-attached`                    | `requestId`                                               | The worker holds it. A refusal is an `error` whose `operationId` is the `requestId`.                                                            |
| `composite.output`                   | `{ pixels: boolean; present: boolean }`, required         | Pixels back, a present, or both. Both false is rejected. The client's `output` is optional and defaults to pixels only.                         |
| `frame.pixels`                       | `Float32Array` or `null`                                  | `null` exactly when pixels were not asked for.                                                                                                  |
| `frame.presented`                    | `boolean`                                                 | The frame was drawn to the canvas. A frame carries pixels, was presented, or both.                                                              |
| `frame.stats.canvas`                 | `{ context, presents, configurations }` or `null`         | After this frame: the canvas's context type (`webgpu`, `2d` or none yet), canvas textures and 2D puts in total, WebGPU configurations in total. |
| `refused` with `present-unavailable` | as before                                                 | After `accepted`: the frame came from the path the canvas cannot take. Never a frame.                                                           |

**Worker rules.**

- **One canvas:** one per worker. A second `attach-canvas` is refused `invalid-request`. A
  composite asking to present with no canvas attached is refused `invalid-request` (the client
  throws before sending it).
- **Context type:** a canvas keeps the context type it first gets. The first present decides: a
  GPU frame makes it a WebGPU canvas, a CPU frame a 2D canvas. A frame from the other path is
  refused `present-unavailable`. So a GPU worker whose device recreations run out (its frames
  then come from the CPU) refuses presents from then on, and a canvas that first got a CPU frame
  never takes a GPU one. A canvas that offers no WebGPU context refuses GPU frames the same way.
- **GPU frames** are drawn by the compositor on the device that rendered them, in
  `navigator.gpu.getPreferredCanvasFormat()` with `alphaMode: 'premultiplied'`. The worker
  configures the context for that device, and configures it again when the device changes (a
  replacement after a loss, or a new session after a grid change) or the canvas is resized.
  `output.pixels: false` skips the readback entirely.
- **CPU frames** are encoded with the same display policy on the CPU and put with
  `putImageData`.
- **Size:** the canvas is resized to the composite's grid before a present.
- **The present point** is after the composite has finished and right before the present is
  submitted (GPU) or put (CPU), with nothing awaited between the check and the submit. A frame
  may be presented there only if the worker is not disposed, the composite was not cancelled or
  released, and its revision is not older than the newest one presented. The last check is a
  guard: composites run one at a time in revision order, and superseded ones never run.
- **Cancel:** a cancel read before the present point wins. Nothing reaches the canvas and the
  worker posts `cancelled`. A cancel read after it cannot take the present back. The worker posts
  the frame, which says `presented`. On the GPU path a run awaits the GPU, so a cancel sent right
  after the composite is read in time (the e2e sees `cancelled`). On the CPU path the whole
  composite, present included, runs inside the task that received it. So a cancel of a composite
  the worker already received always arrives after the present there.
- **Device loss during a present:** the compositor waits for the present's GPU work, and a lost
  device fails that wait. The session then retries on a new device, asking for the canvas again,
  and the worker configures the canvas for the new device first. The present of the same
  revision is allowed again.
- **Dispose** unconfigures the canvas and drops it.
- **Budget:** the worker's default GPU budget is now 512 MiB (was 64 MiB). A 2048×2048 rgba32float
  output is 64 MiB, its readback buffer another 64 MiB, and 3 layers of tiles 192 MiB, so the old
  budget refused 2048² outright. It is a ceiling, not an allocation: banks are created as tiles
  need them, and the readback buffer only for composites that ask for pixels.

**Client rules.**

- `attachCanvas(canvas)` transfers the canvas (from `transferControlToOffscreen()`) to the
  current worker. It resolves true once the worker holds it, and false if the client is not
  ready (the canvas stays with the caller) or the worker refused it. A second call for the same
  worker throws.
- **Restart loses the canvas.** It lived in the old worker. After `restart()` a present
  composite throws until a new canvas is attached.
- **Cancel:** for a composite that was presented before its cancel arrived, the client reports
  what reached the canvas: a frame with `presented: true` and `afterCancel: true`. Its pixels are
  withheld (null), so cancel still wins for pixels. Otherwise the composite ends `cancelled`, as
  before, and nothing reached the canvas.
- **Matching:** a frame must carry pixels exactly when they were asked for, and `presented` must
  equal what was asked; anything else is `bad-result`.

**Tests.** Parser: 18 new tests. Loopback and core: 13 tests with a fake GPU whose runner calls
the present target at the present point, and a fake canvas (`__tests__/fake-canvas.ts`). Canvas
presenter: 6 tests. Real worker: `e2e/render-worker-present.spec.ts`, 7 tests; results are in the
WebGPU report.

## Buffer ownership

| Transfer                   | Sender keeps                                    | Receiver owns                               | Release rule                                                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execute.input.pixels`     | The caller's original array, never transferred. | A private copy, transferred to the worker.  | The caller's array stays the authoritative source. The client never transfers it, so it is never detached.                                                                                                                        |
| `result.output.pixels`     | Nothing. The worker drops its reference.        | The client, then the caller of `execute`.   | The worker has nothing to publish after it sends. If the client discards the result (cancel, stale), it is just dropped.                                                                                                          |
| `composite` tile contents  | The caller's original arrays.                   | A private copy of each, transferred.        | Same rule as `execute`: validated first, then copied, so a malformed request sends nothing. Since version 3, only plain tiles and uploads carry content; a reference carries none, and since slice 8 its samples are not scanned. |
| Uploaded tiles (version 3) | The caller's original arrays.                   | The worker's tile store, by id.             | Kept until replaced by another version, evicted (LRU, byte budget), cleared by a grid change, or disposed. The worker never holds the only copy: the caller's array stays authoritative.                                          |
| `frame.pixels`             | Nothing. The session keeps no frame reference.  | The client, then the caller of `composite`. | Transferred. A frame view that does not own its whole buffer is copied first, so nothing else is transferred with it. Null when only a present was asked for.                                                                     |
| `attach-canvas.canvas`     | The placeholder `<canvas>` only.                | The worker, for good.                       | Transferred once. The worker keeps it until `dispose` or until it ends; a restart loses it, and the caller attaches a new one.                                                                                                    |
| `accepted` acknowledgement | n/a                                             | n/a                                         | Marks that the worker holds the input. It is required before progress or a result is believed.                                                                                                                                    |

The render worker never holds the only copy of anything. After a restart or a worker failure, the
caller resubmits from its own canonical store. The client keeps no copy of any tile. For an
`unknown-tile` resend it holds references to the caller's own arrays until the composite ends, so
no recovery claim depends on the worker.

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

| Measure                                                           | Median       | Samples / notes                                                                                                                                                                                                                         |
| ----------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cold start (new `Worker` to `ready`)                              | 6.8 ms       | 46.7, 6.8, 7.4, 5.5, 5.2. The first includes module fetch and compile.                                                                                                                                                                  |
| Message round trip (1×1 tile, execute to result)                  | below 0.1 ms | Max 0.4 ms over 40. The page is not cross-origin isolated, so `performance.now` is coarse.                                                                                                                                              |
| 512×512 gain, end to end (copy, transfer, compute, transfer back) | 168 ms       | 157 to 175. NOT a compute baseline: most of it is this harness's 32 `setTimeout(0)` yields (one per 16-row band); a later review measured compute at about 1.4 ms, 128 to 162 ms with that yield, 1.6 ms with a `MessageChannel` yield. |
| Cancel acknowledgement (from `cancel()` to `cancelled`)           | 0.8 ms       | 0.1 to 1.4 here (a later review saw 0.7 to 5.4). One band of 16 rows plus one timer yield.                                                                                                                                              |
