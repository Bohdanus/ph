# History ownership brief (PEWORK-257)

A decision record: who owns the tile-reference model that text_11 section 4 (a copy-on-write undo DAG with
reference-counted `LogicalTileId`s) and the existing code each describe, so that two history models are not built.
No code changes; the numbers below were measured against the code on main with a scratch test that is not kept (the
method is under Measurements). The decisions are proposals for the owner of the shared history files: nothing here is
handed over, and [`ph-history-admission.md`](../implementation/ph-history-admission.md) still requires that handoff
before anything is wired. text_11 itself is not in this checkout; what it says about section 4 and 6.1 is taken from the
ticket and from King document 32.

## What exists today

| Identity         | Where                                                             | What it names                                                                                    | Status                |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------- |
| `LogicalTileId`  | text_11 section 4.1 (the spec)                                    | a tile slot in a snapshot map of `LayerId` to a sparse grid                                      | not in `src`          |
| `ContentId`      | `src/engine/raster/content.ts`, `content-store.ts`, `tile-map.ts` | the bytes of one tile: SHA-256 over a 21-byte header and the payload; position is not part of it | on main, no consumer  |
| `TileId@version` | `src/engine/workers/tile-store.ts`                                | the one version of a tile a render worker holds (Float32)                                        | on main, render cache |
| `AssetId`        | the asset registry (`ph-history-admission.md`, Authority)         | a raster, minted per session                                                                     | on main               |

The timeline is the legacy `HistoryItem[]` plus `historyIndex`; it stores tool arguments, not pixels, and undo
replays from index 0. A new action at a non-tip cursor prunes the redo suffix (`useHistory.ts`), so the timeline is linear. A stored raster result is a
proposed entry kind whose shape is PH-02's to decide (`ph-history-admission.md`, rule 1 and Terms).

`TileMap` (PEWORK-85) already is text_11's snapshot of one layer: an immutable revision, a sparse table from tile
coordinate to `ContentId`, created empty by `createTileMap` and built by `beginEdit` and `commit`, with one store reference per entry and `retire` to give
them back. A document snapshot is then a `LayerId` to `TileMap` map; layers an edit did not touch share the same
`TileMap` object.

## Decisions

| #   | Question                         | Decision (proposed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Owner                                                                                                                 |
| --- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| a   | Identity                         | `ContentId` is the only identity of stored tile content. `LogicalTileId` is not adopted: a position is an address (layer, `tx`, `ty`), and what sits there is a `ContentId`. `TileId@version` stays a render-worker cache key, mapped from `ContentId` at the bridge. `AssetId` stays session-scoped; the persistent identity of `ph-history-admission.md` is `ContentId`.                                                                                                                                                              | `src/engine/raster/content.ts` (PEWORK-85); the mapping is PEWORK-101                                                 |
| b   | Who frees tiles                  | References live in `ContentStore` and are held by `TileMap` revisions. When history drops an entry (redo truncated, or compacted for quota) the timeline owner calls `retire()` on that entry's revisions; the store never decides what to drop and history never touches a count.                                                                                                                                                                                                                                                      | store: `content-store.ts`; caller: the owner of the shared history files                                              |
| c   | What is saved                    | Tile blobs by `ContentId`, and per entry a table of coordinate to `ContentId` for each layer it changed. No DAG is saved or built: the timeline is linear, and sharing between entries is what the reference counts already express.                                                                                                                                                                                                                                                                                                    | the durable document (PH-02 shape), blobs through a `ContentBacking`                                                  |
| d   | The 16 KB snapshot claim         | Not met by the current design (47.5 KiB per one-tile edit of a 50 MP layer), met by a structurally shared table (0.6 KiB). Not needed yet: see the numbers and the trigger below.                                                                                                                                                                                                                                                                                                                                                       | `tile-map.ts`, revisit on the trigger                                                                                 |
| e   | Who drains dirty tiles at commit | The `acknowledging` step of the pending-edit state machine (`edit-admission.ts`): it is the cancellable step in which the consumer makes the result recoverable, and it comes before the synchronous `committing` that runs `append`. The drain does not exist yet: `ContentStore` saves to its `ContentBacking` only when it evicts under budget pressure, so resident content is lost on a crash. It needs an explicit write-through operation for a set of ids, called from `acknowledging`; the backing is PEWORK-256's swap store. | `src/engine/history/edit-admission.ts` consumer calls; `content-store.ts` gets the operation; backing: the swap store |

Why not adopt text_11's `LogicalTileId`: with it there would be a second table (slot to content), a second set of
counts (slot references) and a second lifetime to keep consistent with `ContentStore`, for a benefit that is already
there. Two snapshots that differ in one tile share the other entries by `ContentId`; identical tiles from different
layers deduplicate; and a bit flipped in storage is detected because the id is the hash. What a slot id would add
(identity that survives a content change) is not needed by anything in the ticket: an undo step restores a table.

## Measurements

Method: a scratch test in the repository's own test environment (vitest on Node, this Mac, machine load average
about 20, so timings are noisy and are medians), against the real `ContentStore` and `TileMap`; heap figures are
`heapUsed` after two forced collections. A 50 MP layer is 7071 by 7071 px, 784 tiles of 256 by 256 (RGBA8 tiles for
the table measurements; identical bytes deduplicate, so only table cost is measured).

| What                                                          | Measured                                               |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| `commit` of a one-tile edit on a 784-entry map                | 0.13 ms (median of 100)                                |
| heap per revision (table copy plus references), 100 revisions | 47.5 KiB (4.86 MB after 100), about 62 bytes per entry |
| same with a table of 28 row chunks, one row copied per edit   | 0.60 KiB per revision (79 times less)                  |
| `retire` of 101 revisions                                     | 8.2 ms                                                 |
| `put` of one distinct 256 KiB RGBA8 tile (hash plus copy)     | 6.1 ms median                                          |
| `put` of one distinct 512 KiB RGBA16F tile                    | 11.7 ms median                                         |
| filling the whole 784-tile layer with `put`                   | 4.1 s                                                  |
| SHA-256 of 512 KiB, the synchronous `Sha256`                  | 11.0 ms                                                |
| SHA-256 of 512 KiB, Node's `webcrypto.subtle.digest`          | 0.44 ms (25 times faster; Node, not a browser)         |

At 60 MP (961 tiles) the revision is about 58 KiB. A 20-layer 60 MP document held as one table would be about 19,200
entries, 1.1 MiB per snapshot; the existing design avoids that by sharing untouched layers, so only the edited layer's
table is copied.

What follows from the numbers:

- The 16 KB claim of text_11 is true only with structural sharing, which the spec does not state; the existing
  per-layer sharing gives 47.5 KiB per edit at 50 MP.
- That is cheap enough not to build sharing yet: 50 history states hold 2.3 MiB, 1 000 hold 46 MiB. The trigger to
  revisit is a layer of more than about 10 000 tiles (a 1 gigapixel layer has 15 300, about 0.9 MiB per revision) or
  a history deeper than a few thousand states.
- The expensive part of the model is not the table but the identity. Hashing a 512 KiB RGBA16F tile with the
  synchronous hasher costs about 11 ms, so a stroke that touches 40 tiles spends about 0.45 s hashing at commit, and a
  whole-layer filter about 9 s (784 tiles times 11.7 ms, extrapolated, not run). `acknowledging` is asynchronous and
  cancellable, so it can use `SubtleCrypto` (0.44 ms per tile in Node) or a worker; PEWORK-85 chose a synchronous
  hasher so that identity is available in the same turn as the write, which conflicts with this. `ContentStore.put`
  would need to accept an id computed elsewhere and verify it, or an asynchronous variant. That is for the PEWORK-85
  owner to decide; I have not changed it.

## What this closes, and what it does not

- PEWORK-168's "no ticket says who reconciles" (finding on section 4): answered by decisions a to e above, as a
  proposal. It is closed only when the history owner accepts the owners named.
- text_11 section 4 is a snapshot model on top of what `TileMap` already is, not a second history. It should be
  rewritten as a description of `TileMap` plus the entry kind PH-02 chooses.
- A missing operation: nothing writes content to the backing at commit. `ContentStore` needs a way to back a given set
  of ids (and to say which are already backed) before decision e can be implemented; that is for the PEWORK-85 owner.
- Not decided here: the entry's serialized shape (PH-02), the `ContentId` to `TileId@version` mapping and any change to
  `WorkerTileStore` (PEWORK-101), an asynchronous identity path for `put` (PEWORK-85), the durable format of the tables.

## Unverified

- text_11 itself was not read; section 4.1 and 6.1 are as the ticket and King document 32 describe them.
- Timings were taken under load and on Node; browser performance of the hasher and of `SubtleCrypto` was not measured,
  nor the memory of a revision in a browser engine (bytes per entry will differ).
- The 1 000-step and 1 gigapixel figures are arithmetic from the measured per-entry size.
- Nobody on the history side was asked; the owners named are the modules that already do the job, not agreements.
