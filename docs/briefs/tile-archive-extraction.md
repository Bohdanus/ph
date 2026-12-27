# Tile archive extraction from PR 28

[PR 28](https://github.com/Bohdanus/ph/pull/28) explored parking editor sessions,
writing their resources to IndexedDB, and running work off the main thread. This
slice qualifies its single-tile storage boundary against the existing canonical
tile format and workspace memory ledger. The caller supplies an open database,
a dedicated object store, and the ledger it shares with other archive handles.
There is no production caller, schema migration, or eviction policy in this slice.

## Crosswalk at public commit `8a4c9021`

| PR 28 file                                                    | Current disposition                                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/engine/memory/tile-archive.ts`                           | Reuse the canonical tile writer and transaction-completion rule. Store one `Blob` per content ID and validate its exact size before reading the bytes.              |
| `src/engine/memory/storage-admission.ts`                      | Reuse validation of approximate quota and usage. Report an advisory classification without the prototype's fixed floor or fractional quota policy.                  |
| `e2e/experimental-memory-archive.spec.ts`                     | Recover the native tile round trip and add abort, budget, identity, and connection lifecycle controls. Its session-generation tests belong with the recovery owner. |
| `src/engine/memory/session-archive.ts`                        | Defer chunk and head publication. PEWORK-1507 owns keyed recovery transactions.                                                                                     |
| `src/engine/memory/session-parking.ts`                        | Defer parking integration to the existing workspace lifetime and pressure-close work.                                                                               |
| `src/engine/memory/session-restore.ts`                        | Defer restoration to PEWORK-582 and the keyed recovery owner.                                                                                                       |
| `src/engine/memory/raster-worker-transport.ts`                | Keep as reference for the render transport owner, including PEWORK-1483.                                                                                            |
| `src/engine/memory/admitted-worker-work.ts`                   | Keep as reference. Existing workspace ledger and worker ownership code remain the accounting authorities.                                                           |
| `src/engine/memory/temporary-work-scope.ts`                   | Reuse current ledger reservations and holder leases in this slice.                                                                                                  |
| `src/contexts/export-memory-gate.ts`                          | Export reservation settlement already has a current implementation and its own lifecycle tests.                                                                     |
| `src/contexts/__tests__/export-memory-gate.test.ts`           | Keep the current export test suite.                                                                                                                                 |
| `src/engine/memory/__tests__/admitted-worker-work.test.ts`    | Defer with the worker prototype.                                                                                                                                    |
| `src/engine/memory/__tests__/raster-worker-transport.test.ts` | Defer with the worker prototype.                                                                                                                                    |
| `src/engine/memory/__tests__/session-parking.test.ts`         | Defer with the parking prototype.                                                                                                                                   |
| `src/engine/memory/__tests__/temporary-work-scope.test.ts`    | Keep the current ledger and holder lease tests.                                                                                                                     |
| `docs/briefs/multi-image-memory-safety-20261219.md`           | Historical prototype evidence, including its limitations.                                                                                                           |
| `docs/briefs/multi-image-offload-design-20261219.md`          | Historical design input for the integration owners.                                                                                                                 |

## Bounds and handoff

The read takes the expected tile metadata from a trusted caller. It reserves for
the decoded tile and the bounded serialized representation before asking IndexedDB
for that key. The stored Blob must match the exact canonical byte length before
`arrayBuffer()` is called. The existing codec verifies the record and the helper
checks the decoded ID against the requested key. The result carries a holder
lease for its payload until the consumer releases it. Reads of the same tile can
share its storage key, but each decoded byte array gets its own charge.

The object store is dedicated to Blob values written by this helper. IndexedDB
can clone a legacy non-Blob value before application code inspects it. Keep
legacy or unknown stores out of this path. The ledger accounts for the bounded
application representation and copies. Browser-internal storage allocation and
physical memory reclamation are outside that accounting.

A write snapshots a tile before it yields and resolves on transaction completion.
The caller retains its recoverable source and all current content-store pins.
A browser estimate can inform a warning. A successful write still depends on the
IndexedDB transaction, and commit does not establish power-loss durability.
A future eviction coordinator must verify revision and ownership after the write
before it releases a resident tile. That integration belongs with PEWORK-1206
and the workspace admission owners.
