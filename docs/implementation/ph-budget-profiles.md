# PH-09: memory budgets, residency and bounded work (first slice)

Card: PEWORK-90 (PH-09). Three pure TypeScript modules and their tests under `src/engine/raster/`.
Nothing in the application imports them yet: there is no GPU, worker or timer here, and the
loader, executor and retire step are injected async functions that the tests drive by hand.

| Module                                | Job                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------- |
| `src/engine/raster/memory-budget.ts`  | Allocation classes, configured caps, atomic reservations, named profiles    |
| `src/engine/raster/residency.ts`      | Tile states, owner-tagged pins, acknowledgement, LRU eviction, loss reports |
| `src/engine/raster/work-scheduler.ts` | Prepare, pin, execute, retire; bounded queues; priority with aging; cancel  |

## Configured, not measured

Every number in a profile is a quota this program grants itself. None was measured on a device.
WebGPU exposes no free-memory query, and no field in these modules claims to know free VRAM:
`remainingBytes` means "cap minus what this ledger has handed out". Adapter limits
(`maxBufferSize`, `maxTextureArrayLayers`) bound a single allocation, are checked where the
allocation is made (`AtlasDeviceLimits` in the atlas allocator), and never feed the ledger. A
quota the real device would refuse is found by the out-of-memory path, not by this code.

`headroomBytes` is part of the configured total that is never handed out: room for allocations the
ledger cannot see. It is configured by the profile, not derived from anything the device reports.

## Profiles

Each cap carries its provenance. `atlas-budget` means the figure is the one the PEWORK-251 budget
table (`src/engine/backends/webgpu/atlas-budget.ts`) encodes; it is restated in `memory-budget.ts`
(so the CPU raster layer takes no dependency on a GPU backend) and pinned equal to that module by a
test, so drift fails a test. `chosen` means a round default picked for this slice with no source
figure behind it.

| Class                | mobile-conservative | provenance   | desktop-default | provenance |
| -------------------- | ------------------: | ------------ | --------------: | ---------- |
| `gpu-atlas`          |              96 MiB | atlas-budget |         512 MiB | chosen     |
| `gpu-scratch`        |         59.9375 MiB | atlas-budget |         128 MiB | chosen     |
| `gpu-staging`        |               4 MiB | atlas-budget |          16 MiB | chosen     |
| `cpu-tile-store`     |             128 MiB | chosen       |        1024 MiB | chosen     |
| `cpu-recovery-copy`  |              32 MiB | chosen       |         128 MiB | chosen     |
| `transferred-buffer` |              16 MiB | chosen       |          64 MiB | chosen     |
| `codec-scratch`      |               8 MiB | chosen       |          32 MiB | chosen     |
| `display`            |              16 MiB | chosen       |          64 MiB | chosen     |
| `solver-model`       |              16 MiB | chosen       |          64 MiB | chosen     |
| total / headroom     |        320 / 16 MiB | chosen       |  2048 / 128 MiB | chosen     |

On mobile the three GPU classes sum to 159.9375 MiB, which is the 160 MiB gate less its 64 KiB
page-table allowance. `gpu-scratch` is the 16 MiB active write scratch plus the scratch pool that
the atlas-budget table derives as whatever the gate leaves (43.9375 MiB). That pool is derived from
the gate, not a measured need. Class caps may sum past the total (the total binds across classes),
each class cap is at most the total, and every class must have a cap.

The atlas-budget table does not include the canvas back-buffer (`display`) or any solver figure, so
those caps have no source. If `display` is GPU memory on a real device, the mobile gate is exceeded
by exactly that cap; the profile does not hide that, and it is the first number a measured need
should replace.

## Allocation classes and domains

Nine classes: `gpu-atlas`, `gpu-scratch`, `gpu-staging`, `cpu-tile-store`, `cpu-recovery-copy`,
`transferred-buffer`, `codec-scratch`, `display`, `solver-model`. Each belongs to a failure domain
(`CLASS_DOMAIN`), which says what survives which loss:

| Domain     | Classes                                               | Lost on                     |
| ---------- | ----------------------------------------------------- | --------------------------- |
| `gpu`      | `gpu-atlas`, `gpu-scratch`, `gpu-staging`, `display`  | device loss, worker restart |
| `worker`   | `transferred-buffer`, `codec-scratch`, `solver-model` | worker restart              |
| `document` | `cpu-tile-store`, `cpu-recovery-copy`                 | neither                     |

**Assumption, not proof:** the CPU tile store and the CPU recovery copies live on the document
side, outside the render worker, and `display` is GPU memory. If a later slice puts either CPU class
inside the worker, `CLASS_DOMAIN` is the one table to change, and the reconcile tests say what else
moves.

## Reservations

`MemoryBudget.reserve` and `reserveAll` take every class of a request, or of a whole list of
requests, or nothing. A refusal is a typed value naming the first limit the transaction would
exceed (classes in the order above, then the total) with the bytes requested, available, capped and
used. A malformed request or configuration throws `BudgetError`. A reservation is `reserved`
(promised) or `committed` (live); both count against every cap. `commit` and `release` are
idempotent: the second call returns false and changes nothing, so a double release cannot
over-release. `snapshot()` reports bytes by class and by revision label; `audit()` recomputes the
ledger from the live reservations and compares it with the running counters.

A reservation made with `pooled: true` is a warm, bounded pool, a legitimate retained allocation:
document close never releases it and the snapshot lists pools separately.

## Residency

One `ResidencyTable` manages one class. Each tracked tile owns one reservation of its bytes: reserved
while loading, committed once resident, released when it leaves, so residency is never counted
twice.

| State            | Renderable | Evictable                                        |
| ---------------- | ---------- | ------------------------------------------------ |
| `absent`         | no         | n/a                                              |
| `loading`        | no         | no (loading to read, or allocated to be written) |
| `resident-clean` | yes        | only if unpinned, acknowledged, idle             |
| `resident-dirty` | yes        | never                                            |
| `evicting`       | no         | already leaving                                  |

- **Acknowledgement.** A tile is clean only after `acknowledgeBacked(key, revision)` from the backing
  owner for the tile's current revision; a stale revision is ignored. Queuing a readback, finishing
  a job or starting a copy acknowledges nothing. `transferAndAcknowledge` and
  `acknowledgeFromBacking` show the intended source: the PH-06 CPU store (`ContentBacking.has`,
  `ContentStore.refsOf` through `probeOfStore`) saying it holds the content. A failed transfer or
  acknowledgement leaves the tile dirty and non-evictable and returns a typed `TileFailure`.
- **Pins** are a set per owner, so cancelling an owner drops exactly its pins. **In-flight** is a
  separate counter for GPU work that outlives its logical owner.
- **Eviction** is least recently used among candidates by a logical clock (no wall clock).
  `ensureResident` plans first: it finds the shortest LRU prefix of candidates whose release lets the
  whole request fit, and refuses without changing anything when none does.
- **Dirty overwrites are counted.** A dirty tile that is overwritten before any acknowledgement is
  listed on the tile and counted (`supersededUnbacked`); the table cannot know whether history can
  rebuild it.

## Work scheduler

Lifecycle: `queued`, `preparing`, `pinned`, `executing`, `retiring`, then `done`, `cancelled` or
`failed`. Admission to prepare is one atomic `ensureResident` call that reserves every tile and the
job's scratch together, so a job is admitted whole or not at all. `submit` allocates nothing: it
refuses with a typed value when the priority's queue is full, or when the job could never fit the
caps even on an empty ledger.

Bounds (`SchedulerLimits`): concurrent submissions, prepared jobs, pending page-ins, readbacks, and a
queue cap per priority. The defaults are chosen, not measured. A job that writes tiles holds a
readback ticket from execute start to the end of retire, so a readback backlog stops new writers
(backpressure) rather than accumulating memory.

Priority is `preview`, `commit`, `export`, `background`, with aging: a queued job gains one rank per
`agingTicks` admissions, ties go to the earlier submission. Bound, proved in the tests: at most
`rank x agingTicks` jobs submitted after a job are admitted before it, plus the jobs that were
already ahead. When the best queued job is blocked on memory nothing behind it is admitted
(head-of-line), because letting small jobs pass would starve it. This is not preemptive: a prepared
job keeps its slot.

**Cancellation.** From queued, preparing or pinned, everything is released at the call. From
**executing** it is deliberately different: pins are dropped and the state is `cancelled` at once,
and the executor gets an abort signal, but the scratch reservation, the in-flight marks and the
submission slot are held until the executor settles, because the GPU cannot be revoked and freeing
scratch it still uses would let another job alias it. A job cancelled while **retiring** is the same,
except the retire step is not aborted and dirty outputs are never discarded. A newer preview with the
same `(documentId, supersedeKey)` cancels the older one while it is queued, preparing or pinned; one
already executing finishes.

Failure never drops the sole copy: a failed or cancelled executor publishes nothing; a failed retire
leaves the outputs resident, dirty and non-evictable.

## Reconciliation

- **Device loss, worker restart.** `deviceLost()` and `workerRestarted()` fail every job past the
  queue, drop the table's tiles when its class is in a destroyed domain, zero the budget's bytes in
  those domains (pools included, reported so their owners rebuild them), and leave queued jobs
  queued. Dirty tiles are reported lost with the last acknowledged revision that stays recoverable;
  a dirty tile is never reported clean. Callbacks of work started before the loss are ignored. A
  scheduler whose table lives in a domain the loss does not destroy (for example a document-domain
  CPU tile store under a device loss) keeps its jobs, loads and tiles and only has the destroyed
  domains' bytes zeroed in the budget (`tiles.applies` is false); that rests on the domain
  assumption above, which nothing here can verify.
- **Document close.** `closeDocument` cancels the document's jobs and drops its idle tiles. Dirty
  unacknowledged tiles are retained and reported unless the caller passes `discardDirty`; busy tiles
  are retained and reported. Reservations of cancelled jobs that are still draining are released
  when they settle. Holders outside the scheduler release their own document bytes with
  `MemoryBudget.releaseDocument`, which never touches pools.
- **Repeated undo and redo.** Revision labels are the accounting key. A hundred stroke,
  acknowledge, undo cycles, and a hundred rewrites of one tile between two revisions, return every
  byte, pin, reservation and label counter to baseline (tested).

## Tests

Deterministic, no timers: promises resolved by hand, a seeded PRNG. The model-based test runs
2000 random submit, cancel, complete, fail, acknowledge and evict steps per seed and checks after
every step that every class and the total stay within caps, class bytes sum to the total, every
job's tiles are still pinned by it, no pin has an owner that no longer holds pins, no dirty
unacknowledged tile leaves the table without an acknowledgement, and `audit()` is empty. A second
model run mixes in device losses and worker restarts and checks that every lost edit is reported.

## Not done

- No GPU, no real loader, executor or readback, and no integration with `resource-pool.ts` or
  `render-client.ts`: those are later slices.
- No hardware numbers: no p50 or p95 timings, no measurement of any device's memory. Profiles are
  configured.
- No durable persistence: acknowledging a copy held in the CPU store is not durability. A dirty tile
  survives a device loss only if a CPU copy was acknowledged first; surviving a tab or process
  loss needs PH-10.
- No ordering between a job that reads a tile and a job that writes it. Only two concurrent writers of
  one tile are refused; a dependency graph is a later slice.
- No compression policy and no heuristic beyond least recently used.
- A cancelled job's page-in that has already started cannot be revoked: it lands as an unpinned clean
  tile.
