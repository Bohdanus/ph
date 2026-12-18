# Raster checkpoint cache brief (PEWORK-266, FLT-14)

The pure core of the undo checkpoint cache (audit-A slice A9; audit-C Q4, CK-1), plus the integration contract for the
history owner (CK-2, CK-3). The core is built and tested. Nothing is wired: `useHistory.ts`, `history-replay.ts` and
`materialization.ts` are the history owner's files, and wiring into them needs the PH-01 handoff
([`ph-history-admission.md`](../implementation/ph-history-admission.md)). ADR 0005 ("The checkpoint cache, as
measured") gives the motivation: undo after N steps costs N − 1 replays today, and only a checkpoint removes that slope.

## What exists

| File                                            | What it is                                                                                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/engine/history/raster-checkpoint-plan.ts`  | `prefixIdentities` (content identity of each timeline prefix), `replayStartFor`, `planCheckpoints` (when to checkpoint), `resolveReplayStarts` (barrier fixpoint), `checkpointsToPut`. |
| `src/engine/history/raster-checkpoint-cache.ts` | `createRasterCheckpointCache({ ledger, budgetBytes?, maxEntries?, dispose? })`: the budgeted LRU store and its ledger accounting.                                                      |

Both are pure (no DOM, no React, no timers) and never throw on hostile input, revoked proxies included: refusals are
typed values, caller objects are read once, outputs are frozen. The location is `src/engine/history/` next to
`edit-admission.ts`; the history owner may move it.

## Contract

**Validity is content-addressed.** A checkpoint is keyed by
`(documentId, documentRevision, layerId, scaleKey, entryId, prefixIdentity)`.

- `prefixIdentity` is `prefixIdentities(steps, baselineIdentity).identities[index]`: a 128-bit hash of the baseline
  identity and of `(entryId, disabled, contentDigest?)` for every entry `0..index`, over a length-prefixed (prefix-free)
  encoding.
- **`entryId` must name IMMUTABLE content.** History items are immutable today apart from `disabled` (a toggle replaces
  the item and the flag is hashed). Any future operation that rewrites an entry's arguments in place (re-editing a
  filter's parameters, compaction that merges entries) must mint a new `entryId`; otherwise a stale checkpoint is
  served. As a check, a step may carry an optional `contentDigest` (for example a digest of the entry's arguments, in
  development builds or always); when present it joins the identity (tested), so a rewritten entry misses.
  `branchRevision` is NOT trusted: `useHistory` derives it as `timeline.branchRevision + 1`, so a rolled-back replay
  followed by another edit can produce the same number for a different timeline. With content addressing a checkpoint
  is only ever found for the exact prefix that produced it, so a stale one cannot be served (up to a hash collision).
- Hash: two 64-bit lanes (FNV-1a 64, and an add-multiply-xorshift lane with another multiplier), pure JS with `BigInt`
  (no Web Crypto, no `node:crypto`). It is not cryptographic. Inputs are app-minted ids, and a key also holds the exact
  `entryId`, so a wrong hit needs the same entry id plus a 128-bit collision; accidental odds for `n` prefixes are about
  `n² / 2¹²⁹`.
- `documentRevision` stays: a replaced document can reuse its id.
- `scaleKey` names the backing scale the raster was made at (for example `dpr=2`; `createLayerSource` uses `dpr`), so a
  device-pixel-ratio change misses instead of serving a raster at the wrong scale.

**Baseline identity (what the history owner must hash).** `replayHistory` derives its starting state from the WHOLE
history, not from the prefix (`history-replay.ts`, start of `replayHistory`): the frame baseline is the `previousFrame`
of the first `SET_DOCUMENT_FRAME_ACTION` entry anywhere in the history (else the initial frame passed in), and the
selection baseline is `deriveSelectionBaseline(history)` (`selection-baseline.ts`), which reads the first enabled
selection action and the disabled selection actions before it. So `baselineIdentity` must be a canonical string of:
the first frame entry's id and disabled flag (or the serialized initial frame when there is none), and the id and
disabled flag of every selection action up to and including the first enabled one (or the first one, if none is
enabled). Any change there changes every prefix identity, so every checkpoint misses (tested).

**Value.** Opaque to the cache. For CK-2 it is the raster-carrying fields of one replayed `Layer` right after one entry:
a COPY of `tmpCanvas` (an `ImageBitmap` or canvas; ADR 0005 measured that a second canvas round trip adds no drift),
and the `pos`, `operations`, `source` and `presentationBounds` that `applyRasterTool` returned with it. `bytes` is the
caller's figure, normally `rgba8Bytes(width, height)` from the ledger module.

**Operations.**

| Call                                                                        | Does                                                                                                                                         |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `put({ key, value, bytes })`                                                | Stores; evicts least-recently-used unpinned entries to make room (the most recent goes last). If that cannot make room: `no-room`.           |
| `get(key)`                                                                  | Hit (refreshes recency) or `absent` / `invalid-key`.                                                                                         |
| `pin(key)`                                                                  | Returns `{ value, bytes, pin }`: protects the entry while a replay reads it; `pin.release()` is idempotent.                                  |
| `retireEntry(documentId, entryId)`                                          | Retires that entry's checkpoints, every layer, scale and prefix.                                                                             |
| `retireBranch({ documentId, documentRevision, livePrefixIdentities })`      | Keeps the document's checkpoints at that revision whose prefix identity is live; retires the rest of that document. Housekeeping only.       |
| `dropDocument(documentId)`                                                  | Document closed or released: retires its checkpoints.                                                                                        |
| `dropAll()`                                                                 | Device or context loss: retires everything.                                                                                                  |
| `trim(targetBytes)`                                                         | Memory pressure: evicts unpinned entries, least recent first, down to the target.                                                            |
| `nearestCheckpoint({ …, timelineEntryIds, prefixIdentities, targetIndex })` | For one layer and scale: the newest live checkpoint at or before the target, matched by entry id and prefix identity per index, or `origin`. |
| `cachedIndices({ …, timelineEntryIds, prefixIdentities, targetIndex? })`    | For one layer and scale: EVERY index up to the target with a live checkpoint, ascending; the per-layer input of `resolveReplayStarts`.       |

**Refusals.** `invalid-options`, `invalid-key`, `invalid-bytes`, `invalid-list`, `oversized` (bytes above the whole
budget, with `needed` and `available`), `no-room`, `duplicate`, `absent`, `ledger-refused` (with the ledger's code),
`ledger-fault`, `reentrant`. ANY refused `put` changes nothing but its refusal counter (bytes, order, ledger holds,
disposals and every other statistic are unchanged; tested per code and in the model test), and the caller still owns
the value.

**Budget and ledger.** Default budget 512 MiB (ADR 0005, ADR 0011), injected; default 1 024 entries, at most 4 096.
The bytes of every value the cache owns, retired-but-pinned ones included, never exceed the budget. Each stored value
holds one `HolderLease` from `acquireHolder` (`src/engine/memory/workspace-holder-lease.ts`) on a fresh identity, taken
before anything is evicted and released exactly once, after `dispose(value, reason)`. A throwing `dispose` or `release`
is counted in `stats()`, not thrown. Callbacks run only after the cache's state is final and never inside a mutation:
a pin released from inside the ledger's `adopt` queues its disposal until the mutation ends; a mutation or new pin
from inside `adopt` is refused as `reentrant`.

**Checkpoint policy (`planCheckpoints`).** The plan is a list of `(index, layerId, reason)` checkpoints
(`plan.checkpoints`, and per step `decisions[i].checkpoints`). A checkpoint `(i, X)` is layer `X`'s raster right after
entry `i`, and `X` need NOT be the layer entry `i` changed: replay holds every layer at every index, so the integrator
snapshots `X` at that index (keyed by entry `i`'s id and prefix identity, layer `X`). Disabled steps are skipped
(replay skips them) and never carry a checkpoint. At an enabled step on a raster layer `L`:

- `stride` (default 4): `(i, L)` when `L` has had `stride` expensive or unknown-cost steps since its last checkpoint.
  Cheap steps (below 50 ms) do not count toward the stride.
- `replay-ceiling` (default 2 000 ms, the owner's freeze ceiling; A8 owns the shared constant): the raster replay window
  `W = Σ_existing layers msSince[layer]`. Every enabled raster step's known estimate, cheap ones included, adds to its
  layer. While `W ≥ ceiling`, the layer holding the MOST time (ties:
  `L`, then the smallest id) is checkpointed at `i`; each layer at most once per index, so the loop is bounded by the
  layer count (one pass always suffices, since the window was below the ceiling before the step and the chosen layer holds
  at least the step's increment; tested). Any checkpoint resets its layer's time and stride count.
  Choosing the heaviest layer is what stops a storm: with A at 1 999 ms and then 20 one-millisecond steps on B, the
  plan is one checkpoint of A at the first B step, not 20 copies of B (tested, with the 1 990 + 50 × 10 ms probe).
- `layerId: null` steps add nothing to `W` and never trigger a checkpoint: structural replay walks every entry from 0,
  so no checkpoint can skip their work, and a checkpoint triggered by it would copy a raster for nothing (alternating
  2 000 ms `null` steps with 1 ms steps on B used to checkpoint B every pair; tested, now none).
- **Layer removal.** A step lists `removes` (never its own layer) for layers that no longer exist after it. Their time
  and stride count leave the window at that step, and no checkpoint names them afterwards (until a step uses the id
  again: a new layer). Tested: A at 1 500 ms, a merge into M, then M at 600 ms no longer plans a checkpoint of A, which
  the integrator could not produce after the merge.
- **Step mapping (exact, against `history-replay.ts`).**

  | Entry                                                                 | Step                                                                              |
  | --------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
  | Raster edit of layer `L` (stroke, filter, fill)                       | `{ layerId: L }`                                                                  |
  | Sample All Layers on `L` (`composeDocumentSample` over sorted layers) | `{ layerId: L, reads: every other layer present at that index }`                  |
  | `MERGE_ACTION` with a stored `source` (~360-363)                      | `{ layerId: result, removes: every other layer present at that index }`, NO reads |
  | `MERGE_ACTION` with no source (replay `continue`s, ~361)              | `{ layerId: null }`: removes NOTHING (those layers survive in replay)             |
  | `REMOVE_ACTION` of layer `L` (~411-413)                               | `{ layerId: null, removes: [L] }`                                                 |
  | Anything else (properties, order, selection, frame)                   | `{ layerId: null }`                                                               |

  A merge does NOT read its sources at replay: the result is built from the entry's stored `source`, and the old
  layers are read only for name and order (`deriveLayerNameAndOrder`, `layer-utils.ts`). So the sources' pre-merge
  steps are skipped by `resolveReplayStarts` (unless a running Sample All Layers before the merge reads them), and the
  merged layer starts from its stored source. Declaring merge sources as `reads` would be wrong in cost: an
  un-checkpointed merge would become a barrier pulling every source back to a real start. A merge with no stored
  source must remove nothing, or layers that survive in replay would be skipped and drawn with wrong pixels (fixture
  pair tested).

- Bounded (tested against an independent oracle that recomputes each layer's replay from the checkpoint pairs and
  removals): after every enabled raster step, `W < ceiling`; no layer has more than `stride − 1` expensive steps since
  its checkpoint; and since each ceiling checkpoint removes at least `ceiling / layers` from the window, which grows
  only by raster estimates, the number of ceiling checkpoints is at most `total raster ms × layers / ceiling`. So the
  estimated raster replay of undo to any raster step, with every planned checkpoint present and no barrier pulling a
  start earlier, is below the ceiling.
- Not bounded, stated plainly: `null`-layer work, which structural replay always runs from entry 0; unknown estimates
  add 0 ms (they count toward the stride instead); evictions and barriers lengthen replays, including a Sample All
  Layers before a removal that pulls the removed layer back (its steps then replay outside `W`).
- The cost model is the injected `StepCost`; its real source is `estimateReplayMs` of PEWORK-1028 (A8), not landed.

**Barriers (`resolveReplayStarts(steps, targetIndex, cached)`).** A step may list `reads` (layers it reads besides its
own: Sample All Layers through `composeDocumentSample`). Given each layer's cached checkpoint indices it
returns per-layer `starts` (`-1` = origin; every other value is a cached checkpoint index of that layer) such that every barrier that runs (its own layer's start is before it, or it
has no layer) sees each layer it reads exact at its index; read layers whose start is later move to their newest
checkpoint at or before the barrier, repeated to a fixpoint. The result is the greatest feasible assignment (tested by
brute force), and `rasterSteps` is the number of raster calls replay will make. A layer removed at or before the target
(`removes` on an enabled step `r`) and not used after `r` is SKIPPED: it is left OUT of `starts` and listed in
`result.skipped` (layer → `r`), so it can never be mistaken for a checkpoint to pin. None of its raster steps run and
nothing is restored for it, since it does not exist at the target; a running reader at or before `r` (a Sample All
Layers whose own layer is not restored past it) pulls it back to a real start. Cached indices of a layer at or after
its removal mean nothing and must not be passed.

**Puts from a replay (`checkpointsToPut(plan.checkpoints, replayStarts)`).** A replay that restores layers from
checkpoints does NOT hold every layer exact at every index: a skipped layer never ran, and below or at its start a
layer holds its creation raster or the restored checkpoint. Storing such a raster under the plan's key would poison
the cache: the content key cannot detect a wrong VALUE. `checkpointsToPut` returns only `(i, X)` with `X` in `starts`
(not skipped) and `starts[X] < i ≤ targetIndex`; at `i = starts[X]` the raster is the restored checkpoint, already
cached. Tested with the review probe (A 1 500, A 1 500, B 10, remove A: the plan lists `(1, A)`, the replay to 3 skips
A, nothing is stored), both boundaries, and a symbolic replay simulation over random timelines that checks every
stored checkpoint is exact and every exact one is stored. Every REPLAY put must go through it; a LIVE commit holds
exact state and may put any planned checkpoint at the committed index.

## Decisions

| #   | Decision                                                                                      | Why                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | Validity is content-addressed (prefix identity); no revision generations.                     | A derived `branchRevision` can repeat for different timelines; a hash of the prefix cannot (up to collision).               |
| 2   | `documentRevision` and `scaleKey` are in the key.                                             | A replaced document can reuse its id; the same prefix at another `dpr` gives another raster.                                |
| 3   | Plain LRU with pin protection; the most recent entry goes last but can go.                    | With room for one checkpoint, the newer one replaces the older instead of the cache freezing.                               |
| 4   | Any refused put changes nothing; a ledger refusal evicts nothing.                             | Refusals change nothing, as in the ledger.                                                                                  |
| 5   | Workspace pressure (`ledger-refused`) does not make the cache evict its own entries to retry. | Checkpoints are optional; under pressure they stop being added. Shrinking is the owner's explicit `trim`.                   |
| 6   | A retired pinned entry leaves the index at once but keeps its bytes until its last pin goes.  | A replay may be reading the bitmap; it must not be closed under it, and its memory is still real.                           |
| 7   | The replay window is summed across layers and counts cheap steps, not `null`-layer steps.     | One undo replays every layer; per-layer or expensive-only accounting let 3 × 1.9 s or 100 × 49 ms pass with no checkpoint.  |
| 8   | A ceiling checkpoint takes the layer holding the most time, which may not be the step's own.  | Checkpointing the stepping layer let one heavy layer make every small step elsewhere copy a raster (a storm).               |
| 9   | Checkpoints are put from live commits as well as from replay.                                 | Replay-only puts leave the first undo of a long session with nothing cached; CK-2's differential test covers both sources.  |
| 10  | `removes` on a step; merges map to removals with no reads (no carry).                         | The planner must never name a layer that no longer exists; replay builds a merge from its stored source, not the sources.   |
| 11  | Replay puts go through `checkpointsToPut`; skipped layers are not in `starts`.                | A partial replay is not exact everywhere, and a wrong value under a right key is undetectable; a skipped start is no index. |

## Integration contract for the history owner (CK-2, CK-3; PH-01 handoff, not done here)

One cache per workspace (the budget is workspace-wide), created where the workspace ledger lives (`src/contexts`,
startup). `dispose` closes the `ImageBitmap` or releases the canvas.

**Call order.** Retiring and pruning are housekeeping and may happen at any time; correctness never depends on them.
`put` only for a timeline whose prefix identities were computed from the live timeline and baseline at the moment the
raster was produced (compute them before the replay or commit, check they are still current when publishing, as
`isReplayTimelineCurrent` does today). `nearestCheckpoint` / `cachedIndices` / `pin` only with the identities of the timeline
being replayed. Between the query and the `pin` an entry can go (eviction, retirement): a `pin` that answers `absent`
is never an error: drop that index from that layer's cached list, re-run `resolveReplayStarts`, and pin the new
choices again. NEVER just set that layer's start to `-1`: a barrier skipped under the old starts (restored from a
checkpoint of its own layer) could then run while a layer it reads still starts after it, giving stale Sample All
Layers input.

| Event (file)                                                                                                        | Call                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any timeline change: append, `toggleDisabled`, replace history (`useHistory.ts`, the store)                         | Optionally `retireBranch({ documentId, documentRevision, livePrefixIdentities })` with the new timeline's identities, to free dead prefixes early.                                                                                              |
| Document replaced (`REPLACE_DOCUMENT`) in `StoreContext.tsx`                                                        | `dropDocument(outgoingId)`, UNLESS the outgoing document is parked (`retainOutgoing && canPark(state)`): then it keeps its checkpoints like any parked one.                                                                                     |
| Document closed (`CLOSE_LIVE_DOCUMENT`), parked document released (`RELEASE_PARKED_DOCUMENT`) in `StoreContext.tsx` | `dropDocument(documentId)`. A parked session (`SWITCH_DOCUMENT`) keeps its checkpoints; LRU makes them the first to go.                                                                                                                         |
| Any entry dropped other than by redo truncation (a future compaction)                                               | `retireEntry(documentId, entryId)`, under the same rules `StoreContext.tsx` uses to retire presentation bitmaps.                                                                                                                                |
| WebGL context lost, GPU device lost                                                                                 | `dropAll()`.                                                                                                                                                                                                                                    |
| Device pixel ratio changed                                                                                          | Nothing required (a new `scaleKey` misses); optionally `trim` or `dropAll` to free the old-scale rasters.                                                                                                                                       |
| Workspace memory pressure                                                                                           | `trim(bytes)` (for example to half, or to 0).                                                                                                                                                                                                   |
| Live commit of entry `i` and the plan lists `(i, X)`                                                                | `put` with a COPY of layer `X`'s raster after entry `i` (any layer, not only the one `i` changed) and the fields above. A refusal is not an error.                                                                                              |
| Replay reached entry `i` and `checkpointsToPut(plan.checkpoints, starts)` lists `(i, X)`                            | The same `put`. NEVER put a plan entry that `checkpointsToPut` withholds: the replay does not hold `X` exact at `i`.                                                                                                                            |
| Undo, redo, history-panel click (`resetHistoryTo` in `useHistory.ts`)                                               | `cachedIndices` per layer into `resolveReplayStarts`; `pin` each chosen key, use `pin`'s value, release in a `finally`. A `pin` answering `absent`: drop that index, re-run `resolveReplayStarts`, pin again; never just set the start to `-1`. |

**How replay uses it (`history-replay.ts`).** `replayHistory` still walks every entry from 0 for structure (layer
creation, order, properties, selections, frame). For a layer with start `c`, its `applyRasterTool` calls at indices up
to `c` are skipped, and at `c` its raster-carrying fields are replaced by the checkpoint's; for a layer in `skipped`
(removed at `r`), all its calls are skipped and nothing is restored. Each entry maps to a step by the table under the
checkpoint policy. Disabled entries are skipped
as today; `planCheckpoints` and `resolveReplayStarts` already skip them. Acceptance (CK-2): with every planned
checkpoint present, replay makes at most `stride − 1` expensive processor calls per layer and stays under the ceiling
estimate, and the bytes equal a no-cache replay over random step sequences including sliced filters, strokes and
Sample All Layers barriers (a differential property test on the CPU oracle path). Checkpoints are put from BOTH sources,
the live commit and replay results (decision 9), so that differential test must seed the cache from live commits as
well as from replays, and compare against a no-cache replay in both cases. It must also assert that a replay with
non-origin starts and skipped layers never stores a non-exact value: every value a replay puts equals the same layer
after the same entry in a no-cache replay.

**When replay fails.** A checkpoint value that cannot be used (closed bitmap, `drawImage` throws, wrong size):
`retireEntry` for it and replay from the origin once, without the cache. If that fails too, the existing failure path
applies unchanged (rollback, history kept). A replay that needs a GPU on a device without one still fails closed with
the "needs GPU" refusal (ADR 0011); a checkpoint after the GPU step lets undo above it succeed without the GPU, which is
correct because the pixels were recorded.

**Durable materialization (CK-3, `materialization.ts`).** Either honour the same cache for `apply-raster-processor`
operations, or show it is not needed by measuring zero repeated processor calls on that path first.

## Not done

- The wiring above (CK-2, CK-3): shared history files, PH-01 handoff required.
- `StepCost` from A8 (`estimateReplayMs`, PEWORK-1028) and its shared `REPLAY_FREEZE_CEILING_MS`: pass them in when they
  land.
- Measured numbers: undo and redo RSS over 20 or more steps at 25 MP before and after wiring (audit-A local run 6), on
  local hardware only.

## Verification

Unit tests in `src/engine/history/__tests__/`:

- `raster-checkpoint-plan.test.ts`: prefix identities (locality of change, baseline, prefix-free encoding, no
  collisions over random timelines); `replayStartFor` against a sort-and-scan oracle; the policy's hand fixtures
  (100 × 49 ms, 3 × 1 900 ms, the 1 999 + 20 × 1 ms and 1 990 + 50 × 10 ms storm probes, `null`-layer steps that no
  longer trigger, deletes and merges, disabled steps, stride and ceiling at one index) and the stride, window and ceiling-count bounds against an oracle computed
  from the checkpoint pairs; the optional content digest; `resolveReplayStarts` fixtures (merge, stale B, cascade, skipped removed layers, the
  merge and removal mapping pair) and a brute-force greatest-feasible check that includes removals; `checkpointsToPut`
  with the poisoning probe, both boundaries and a symbolic replay simulation; revoked proxies on every function.
- `raster-checkpoint-cache.test.ts`: key components, `cachedIndices` fed to `resolveReplayStarts`, the rolled-back-toggle aliasing case, baseline change, the
  refused-put invariant per code, eviction, pins, deferred and queued disposal, ledger exactly-once against a fake and
  the real `WorkspaceMemoryLedger`, re-entrancy, revoked proxies.
- `raster-checkpoint-cache-model.test.ts`: seeded random sequences against a separately written array-and-clock model,
  every outcome reached.

The mutation-check results are in the commit report.
