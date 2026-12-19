# Memory management for multi-image editing

## Status

Experimental code in this branch provides an IndexedDB snapshot archive, a content-addressed tile archive, and explicit park/restore protocols. None is wired into the editor. The existing RAM-only R1B release and its admission gates remain unchanged. Disk-backed sessions and history require an owner decision about browser storage loss and recovery. No browser storage API guarantees permanent retention.

Three independent Terra reviews covered storage, worker/GPU ownership and history. Source baseline e71154de. Local Node contract exercises passed 23 scenarios using in-memory fakes and transferable buffers. These cover parking/restore, simulated archive transactions, temporary scopes, worker transport and ledger admission. A Chromium launch was attempted and failed because the browser executable is missing. The checked-in Playwright and Vitest contracts, TypeScript checks, hardware measurements and full application integration remain unverified.

## Architecture and choices

| Mechanism | Use | Limit |
| --- | --- | --- |
| Transferable ArrayBuffer | Move exclusive ownership to a worker for processing | Sender becomes detached. Count in-flight and receiver ownership. Transfer does not increase total memory capacity. |
| Web Worker | Decode, encode, tile processing and storage work | Worker memory still consumes resources. Bound concurrency and require explicit settlement. Termination is not an application drain acknowledgment. |
| IndexedDB | First experimental immutable tile and snapshot backing | Transaction completion is the publication boundary. Origin quota and eviction apply. A successful write is not a permanent backup. |
| OPFS | Evaluate later for large sequential or random-access tile arenas | Sync access handles run in workers. Files and an IndexedDB manifest cannot commit atomically together. Cross-tab leases and orphan cleanup are required. |
| GPU | Bounded working textures and reproducible caches | Device loss invalidates residency. Queue completion covers submitted work, with no proof of physical memory reclamation. |

Prefer tile-level content addressing for history. A 256 × 256 RGBA8 tile has 256 KiB of pixel payload. Reuse the canonical PH-06 identity, including dimensions, format and color meaning. A history revision should name immutable tile content through the existing logical history and tile-map structures. Repeated unchanged tiles share storage. Preserve every reachable undo/redo dependency and source needed for deterministic replay. Never treat a missing tile as transparent.

## Implemented boundaries

- `SessionArchive` writes 1 MiB chunks to a fresh generation, checksums each chunk and publishes the manifest and compare-and-swap head in one IndexedDB transaction. Reads verify chunks incrementally. Previous generations remain available. Concurrent writes from separate connections race on the same head transaction.
- `TileArchive` stores and verifies the existing canonical tile format by content ID. Operations are bounded to one tile per instance. It intentionally does not implement the synchronous `ContentBacking.save` contract. The caller must await commit before acknowledging backing.
- `parkSession` pins a snapshot, serializes and writes it, then asks the authoritative owner for a synchronous compare-and-install. Stale, cancelled, failed and refused operations preserve the live session. The owner must explicitly decide whether the archive may be the sole copy.
- `restoreSession` streams a candidate, requires complete consumption, checks the current lifetime and installs synchronously. A failed or stale candidate is disposed. Unknown installation effects retain the candidate for reconciliation. Parking likewise returns the pin and archive reference on uncertain installation, and exposes the pin on uncertain release. Never retry a potentially partial release blindly.
- The single-flight worker transport enforces one transport per Worker. Oversized output and uncertain drain quarantine the transport. It moves disposable staging buffers and waits for settlement. Timeout, worker failure or uncertain drain breaks the transport and retains the charge for explicit reconciliation. The admission wrapper reserves input, output and scratch before input creation and transfers a retained lease on success. Its scalar estimate still needs CPU/GPU domain integration.
- Both archives use advisory origin quota admission. The default per-write limit is 256 MiB with at least 64 MiB or 25% of quota reserved as headroom, whichever is larger. These are conservative proposed policy values, not measured device limits. Estimates can race across tabs; actual transaction failure remains authoritative. No global storage cap or reclamation exists yet.
- These protocols rely on caller-owned admission, pinning and disposal. A snapshot Blob may itself retain a full serialized image. Use the tile path for incremental history once integrated. Neither path currently reduces the editor's resident memory.

## Integration sequence

1. Reconcile live King ownership. PEWORK-628 owns open admission, PEWORK-581 is its pressure-close acceptance reference. PEWORK-256 is a reference-only swap model with remaining lease and quota work. PEDEC-32 defers checkpoint optimization. Agree one writer for shared history files.
2. Establish independent CPU, GPU and combined peak charges using the existing workspace ledger and phase planner. Count unique live backings, staging, pending cancellation, IDB cloning, hashing, serialization, hydration and presentation. Reserve before allocating. Never free a charge just because a promise was cancelled.
3. Introduce a versioned snapshot manifest over the existing tile map and logical history. Include frame, layer tree, masks, selection, cursor, branch, exact processor versions and immutable input references. Validate all references and bounds before allocation. Maintain the existing history authority and replay semantics.
4. Implement asynchronous backing acknowledgment around the content store. Pin a tile, write and await transaction completion, recheck identity and revision, then mark backed. Evict only unpinned acknowledged content with no in-flight readers or writers. A write failure keeps the sole resident copy. Do not silently drop redo.
5. Park inactive sessions through the owner protocol. Reserve the complete serialization peak and require an explicit policy for storage loss or independent backup. On quota failure keep the session resident and offer save/close. On restore reserve hydration and first-presentation peaks before reading. Keep the parked reference if hydration fails. Use activation epochs to reject stale presentations.
6. Integrate the experimental worker transport with bounded messages and transfer lists. Each request carries session lifetime, input revision, branch, job ID and worker generation. Acknowledge actual completion and resource ownership. Limit outstanding transfers and reserve clones if transfer is impossible. Do not transfer a sole live buffer away from the editor without an ownership handoff.
7. Add garbage collection only after a cross-tab protocol is reviewed. Retain manifests and referenced tiles for active readers, history branches and recovery offers. Mark reachable generations, use leases or Web Locks for sweep coordination, and recheck before deletion. Crash-orphan staging and failed cleanup need diagnostics. No deletion is implemented in this prototype.
8. Prove real browser and hardware behavior before rollout. Exercise concurrent writers, quota failure, corrupt/missing tiles, cancellation at every await, cross-tab races, failed restore, worker loss, GPU loss and repeated open/park/restore/close. Verify exact pixels, undo/redo and dirty state. Record peak and retained bytes and physical-memory blind spots. Keep the feature disabled until the owner approves storage-loss behavior.

## Failure boundaries

A successful IndexedDB transaction is atomic at its scope. Default durability can be relaxed. Strict durability is a hint, not immunity to eviction or user clearing. The prototype uses default transaction durability. The storage estimate is advisory and quota may change between calls. Request persistent storage where appropriate and handle refusal. Private browsing may have different limits. Do not rely on browser storage as the only copy without an explicit product decision.

The snapshot archive has no garbage collector, durable backup, cross-tab reader leases or automatic eviction. The tile archive has no reference-aware deletion. Use only in a controlled experimental rollout with bounded storage. Per-instance concurrency limits do not bound all tabs or all workers. The caller must reserve shared RAM and bound global work. Browser-internal copies and GPU memory remain uncertain.

A disposer failure keeps the temporary-work charge in PR #28 until external drain is confirmed. The existing raster checkpoint cache has a different synchronous disposal contract that releases its charge even when disposal throws. Resolve that contract with its owner before any integration involving fallible or asynchronous cleanup.

## Sources

- [Transferable objects](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects)
- [Web Workers](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers)
- [IndexedDB specification](https://www.w3.org/TR/IndexedDB-3/)
- [Storage quotas and eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
- [OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)
- [WebGPU specification](https://www.w3.org/TR/webgpu/)
- [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)
