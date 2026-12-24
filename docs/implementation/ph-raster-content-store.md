# PH-06: immutable raster content store (CPU reference)

Library and tests under `src/engine/raster/`. Nothing in the editor imports it yet: it is the
content foundation the isolated harness consumes, not a production commit path, a native project
format or device-loss recovery. It adds no history stack; the revisions here are harness-local
state beneath history ([`ph-history-admission.md`](ph-history-admission.md)).

## Identity

A tile's content id is `sha256:` + SHA-256 over a 21-byte canonical little-endian header followed
by the stored bytes. The header carries schema version, semantic type (`color` or `mask`), storage
format, the whole colour descriptor (primaries, transfer, premultiplication, zero-alpha policy), the
tile's own width and height, and the payload length. The same bytes under a different type,
profile or shape therefore never share an id, and deduplication cannot merge them. The byte layout
is in the header comment of `content.ts` and is pinned by a test against a value computed outside
this code base. The synchronous SHA-256 is `src/util/sha256.ts` (checked against `node:crypto`). A tile's position is not part of identity: the same pixels at two coordinates are
one content.

Float formats refuse non-finite samples and alpha outside [0, 1] at every entry (`put`,
`serializeContent`, `deserializeContent`); RGB may be negative or above 1. Nothing is repaired.

A serialized tile is header, payload, then the 32-byte digest. `deserializeContent` refuses a
wrong length, a bad header, a digest that does not match, an invalid payload, and (when asked) any
type, profile or size the caller did not expect.

## Addressing

Tiles are 256 by 256 in document coordinates, indexed by floor, so a raster at a negative origin
addresses the same tiles a positive one would. A raster's valid rectangle need not be tile aligned:
edge tiles are partial and hold only the pixels inside it, and a tile's size is part of its
identity. A footprint is a list of rectangles plus a halo; `footprintTiles` returns every tile it
touches, so a kernel or interpolation reach is declared, not guessed. A multi-resolution read
declares one rectangle per level.

## The store

`ContentStore` separates three things:

- Reference: a tile map revision (or an open edit) names the content. Unreferenced content is freed.
- Pin: a read lease is looking at the bytes. Pinned content is never evicted and is not freed while
  pinned, so an operation finishes on the bytes it started with even if its revision is retired.
- Residency: whether the bytes are in memory. Content with a `ContentBacking` can be evicted and is
  restored on demand. A missing resident copy is restored (asynchronously) or refused with a typed
  error; it is never replaced by other bytes and never read as zero. Logical zero is a tile map
  entry that does not exist, which costs nothing and is a different thing.

`put` and leases copy, so no caller buffer aliases accepted content (`verify()` re-hashes every
resident content). `residentBytes + reservedBytes` never exceeds the budget: space is checked, and
least recently used unpinned content is evicted, before the bytes it is for are allocated. The one
allocation outside the budget is the copy handed to `ContentBacking.save`, one content's bytes for as
long as that call runs. A budget refusal comes before any eviction and changes nothing, unless a
backing callback took the room during an earlier one; when the backing fails part-way, contents already evicted stay evicted and restorable. A restore reserves its
space before it asks the backing for bytes and verifies the hash of what comes back. A backing
callback may call back into the store, so nothing decided before a callback is trusted after it.

## Revisions, edits, read sets

`TileMap` is an immutable revision. `beginEdit` opens a `TileEdit` (the write lease);
`commit` publishes a new revision that shares every unchanged tile with its parent, and the
parent's bytes are untouched. An edit is atomic: any refused write (wrong size, outside the raster,
invalid payload, over budget) aborts it and releases everything it staged. `retire` gives a
revision's references back.

`prepareReadSet` pins everything a footprint touches before the operation runs, restoring
nonresident tiles first. If any tile cannot be prepared (no backing copy, load failure, corrupt
bytes, not enough budget, cancellation) it fails as a whole and releases every pin it took, so an
operation never starts on a half-prepared input. The map's references are held for the whole
preparation, so retiring the map mid-restore cannot free the content. `readRegion` assembles any
rectangle inside the prepared tiles across tile borders and refuses one outside them rather than
reading zero. `withReadSet` releases the pins on success, error and cancellation.

## PEWORK-75 codec disposition

`src/util/tile-codec.ts` (PEWORK-75, landed as 2aa145ab1, reviewed) is a lossless codec for full
256 by 256 RGBA16F tiles only (shuffle, LZ4, xxh32). It has no importer in the tree at the time of
this change, and this store does not use it. Contract differences, recorded rather than reimplemented:

- It has no codec for partial edge tiles or for the other three storage formats.
- Its xxh32 detects corruption but is not a collision-resistant identity; identity here is SHA-256.
- It carries no semantic or profile header, which identity requires.

The container here keeps raw payload bytes. Compressing an RGBA16F full-tile payload inside the
container with that codec is a later, separate step; it needs the codec's bounds and precision
checks re-read at that point.

## Not done

- No production consumer, no harness wiring, no history or `AssetId` bridge. The worker's
  `WorkerTileStore` (`src/engine/workers/tile-store.ts`, Float32 arrays keyed by `TileId@version`)
  is a separate PH-07 bookkeeping structure and is not reconciled with this one.
- No persistent backing (OPFS, IndexedDB, swap arena) or quota policy: the backing is an interface
  and the tests use memory. PEWORK-256 owns swap sizing and lease order.
- Reference lifetime is store reference counts held by revisions. Whether a longer-lived
  `LogicalTileId` sits above content ids is PEWORK-257's question and is not decided here.
- No GPU residency, no mip generation, no lease transfer across threads (`transferTo` moves
  accounting between owner labels in one realm only).
- Tile maps copy their entry table per revision (cost proportional to tile count). Content bytes
  are shared; a structurally shared table is an optimisation not measured here.
