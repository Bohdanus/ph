# Foreground command and heavy producer admission (PEWORK-1638)

Proposed implementation contract for PEDEC-50. Source mapping is against
`4f811c188d0d3de55b1df45dab21ce605f4188a6` on the collaboration mirror; it does not
assert canonical parity or that the policy is implemented. This note complements
[history admission](ph-history-admission.md): history identity and the ledger's byte
accounting remain authoritative.

## Contract

A workspace has one foreground mutation owner and one independent heavy producer owner.
A command that needs both acquires both synchronously before any observable side effect.
Refusal is not cancellation, supersession, or an instruction to retry. It leaves epochs,
tool arguments, previews, dirty state, History, and the original owner's work unchanged.
Nonmutating pan/zoom and an already immutable, independently owned storage transaction
do not acquire foreground ownership. Materializing or encoding the storage input does
require heavy ownership. The ledger still accounts for every retained backing and
reservation, including concurrently retained immutable data.

Conceptual interface, not a new production module:

```ts
type Need = 'foreground' | 'heavy' | 'both';
type Target = Readonly<{ documentId: string; documentRevision: number; layerId?: string }>;
declare const ownerBrand: unique symbol;
type Owner = Readonly<{ [ownerBrand]: true }>;
type Admission = { ok: true; owner: Owner } | { ok: false; reason: 'busy' | 'stale' };
interface CommandAdmission {
  acquire(need: Need, target: Target): Admission;
  delegate(owner: Owner, need: Need, target: Target): boolean;
  canPublish(owner: Owner, target: Target): boolean;
  cancel(owner: Owner): void;
  settle(owner: Owner): void;
}
```

This specifies semantics, not the final method names. Owner objects must be minted by
the existing shared command boundary, unique per acquisition, and checked by identity
and workspace lifetime. A delegate validates that the existing owner already covers
the requested resources and the exact operation-specific target; it neither acquires
another owner nor upgrades a partial claim. The outer command includes all required
resources before starting. A successor transition (e.g. Close switching to a neighbor)
must validate its own captured target and share the outer owner's authority; never
authorize an arbitrary target from a caller. The Target sketch is not a replacement for
existing branch/cursor/layer/activation generation checks. Open from an empty workspace
and shell activation also need a workspace-lifetime identity rather than a fictitious active
document. Only the outer owner settles; nested steps report completion to it.

1. Acquire before callbacks that can reenter, before dirty-tool flush, preview discard,
   choices/epochs, native allocation, or registry preparation. Validate target and
   availability, then install the unique owner synchronously. A provisional reservation
   refused by the ledger must unwind only this owner before mutation; no await with
   partial ownership. Check actual required bytes through the existing ledger.
2. Keep publication checks at the real accepted-state boundary: existing
   store/replay/registry checks still run. A reentrant public command sees the owner
   even during append and notification. A delegated append validates the owner instead
   of releasing it early merely to pass the public refusal guard.
3. Explicit cancel fences publication, not physical ownership. Cancellation may return
   a foreground slot when rollback and accepted state are stable, but the heavy slot
   and its ledger reservation stay held until the producer really settles and its
   unadopted backing is retired. A cancelled producer cannot publish. A transfer to
   the document keeps its existing holder capability, without a second charge.
4. Settlement is owner-scoped and idempotent. Cleanup may reenter or throw: retire
   independent owned resources, preserve the first failure, and do not roll back an
   accepted commit just because later cleanup failed. If the physical producer has not
   stopped or ownership is uncertain, do not claim drain. Teardown fences the old
   owner and preserves outstanding custody; stale callbacks cannot release a newer
   owner, even after a provider remount.

## Existing seams and migration order

| Existing authority                                                         | Current behavior at the pinned source                                                                                                                                                                                                                                                                                                           | Bounded successor                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/hooks/document-gesture.ts`                                            | `claimDocumentGesture` is first-wins; transferred operations have a unique ticket. `refuseWhileDocumentGestureOpen` aborts an operation, and `cancelDocumentOperation` releases its logical ticket in finally.                                                                                                                                  | PE1645/1656: use side-effect-free `isDocumentGestureOpen` for unrelated refusal. Keep explicit cancel separate. Do not equate ticket release with native drain.                                                                                                                         |
| `src/engine/history/edit-admission.ts`, `src/hooks/pending-stroke-edit.ts` | `begin` supersedes; `Operation.runCommit` fences identity and sets committing before append, but the pending-stroke glue exposes `releaseClaim` before append. Neither the glue nor `holdClaimOnCommit: true` has a non-test caller at this pin; do not infer a mounted async stroke from these APIs. PE308 reentrancy tripwires already exist. | Reconcile PE308/1633. Keep the existing identity state machine; let the delegated append pass the boundary while the outer owner remains installed. No independent history authority.                                                                                                   |
| `src/contexts/useHistory.ts`                                               | `undo` / `redo` call `resetHistoryTo`; `toggleDisabled` can commit pending Text before delegating replay.                                                                                                                                                                                                                                       | PE1631/1643: take the public navigation owner before Text commit or any replay allocation; delegate the permitted Text flush and reset using the same owner. Keep accepted replay/rollback authority and target checks.                                                                 |
| `src/contexts/WorkspaceContext.tsx`, `store-workspace.ts`                  | `canTransition` is an observation of gesture, layer work, filter, text and preview state. `switchTo` increments choices and returns preparing memory before its busy/validity check; `closePhoto` increments choices before the check and awaits decision without a command claim.                                                              | PE1644/1647: workspace host is the proposed foreground command authority, shared with the mounted editing boundary, not a second registry. Claim before choices or callbacks, and delegate its own prepare, Save and neighbor switch. Keep identity checks and after-paint reservation. |
| `src/hooks/layer-work.ts`                                                  | `beginLayerWork` registers each token independently; `hasLayerWork` only observes them by document. Rename also uses it.                                                                                                                                                                                                                        | Keep the tracker for outstanding work; do not make a rename equivalent to a heavy allocation or turn observation into a nullable lock.                                                                                                                                                  |
| `src/contexts/open-decode-lane.ts`, `useFile.tsx`                          | The lane serializes Open/drop decode and holds through claim release, but newer choices supersede previous requests. The lane does not own clipboard, merge, or export.                                                                                                                                                                         | PE1630/1642: adapt public admission before lane intent, retain its physical decode custody and stale discard; no alternate decode lane.                                                                                                                                                 |
| `src/contexts/useLayer.ts`                                                 | `mergeLayers` flushes dirty state and awaits `createImageBitmap(canvas)`; subsequent identity checks protect publication, not allocation. `mergeAllLayers` registers layer work.                                                                                                                                                                | PE1254/1646: first heavy integration. Take shared ownership before the flush and native allocation. PE1248 qualifies actual source pixels and retained history. Preserve all post-await checks.                                                                                         |
| `src/contexts/useSelectionClipboard.ts`, `useLayer.ts`                     | `pasteSystemClipboardImage` holds layer work through reading and append. PNG preflight uses `admitAppendCopy`; `createLayerFromBitmapRef` receives the bitmap and transfers custody on accepted append.                                                                                                                                         | PE1655: one paste owner through nested append; delegate rather than acquiring independently or charging twice. Do not bypass format/memory admission or stale-fence checks.                                                                                                             |
| `src/contexts/useFile.tsx`, `AutoSaveContext.tsx`                          | `handleImageSave` has snapshot/encoder work. `performAutosave` checks provisional and in-flight state before `getLayersForAutosaveRef.current()` and `savePsd`; storage enqueue rechecks generation and dirty key.                                                                                                                              | PE1653/1649: heavy owner before snapshot materialization and encode. Preserve immutable buffer custody and storage queue; one pending autosave intent, resumed after settlement. No polling or second storage queue.                                                                    |
| `src/engine/memory/architecture-workspace-memory-ledger.ts`                | `tryReserve` is byte admission, not mutual exclusion; `Reservation.cancel()` retains charge until drain/fail, and `HolderCapability.release` refers to its own acquisition.                                                                                                                                                                     | Sole byte authority. A successful byte reservation does not grant command ownership; retain capability and reservation lifecycle.                                                                                                                                                       |

The workspace host is the proposed lifecycle command boundary, but not a sufficient
lifetime for the shared owner. In `App.tsx`, `EditorApp` mounts `FileProvider` above
`StoreProvider` and `WorkspaceProvider`; the file provider cannot directly read a
descendant workspace context. Its existing `SaveDialogLiveStoreBridge` supplies live
store freshness, not command admission. Prefer one editor-lifetime capability source
in the existing provider wiring, shared by File, Store and Workspace, with the
workspace host enforcing lifecycle admission. Pass the same authority explicitly
rather than install separate locks or use an unscoped module singleton. The physical
custody must outlive a store remount while an old native producer is still running.
Until a mounted owner is available, a file route must refuse rather than acquire a
standalone owner. PE1644/1645 and PE1254 owners need to agree on this composition
before adding state. An owner that cannot be observed by a public command before its
first side effect does not satisfy this contract.

Extend the first bounded heavy producer only after PE1248/1636 evidence and current
shared-path ownership have been reconciled. The first implementation must expose an
explicit refusal reason and preserve existing byte/identity checks.

## Acceptance matrix

These are deterministic tests for successors, not claims of current behavior. Use existing
mounted harnesses and held promises, not timers or sleep. Capture owners and exact
accepted-state tokens before the competing request.

| Case                                                           | Required observations                                                                                                                                                                                                               |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A owns foreground, B needs both; or A owns heavy, B needs both | B refused synchronously, no other slot taken, zero mutation/abort/allocation. After A settles B succeeds.                                                                                                                           |
| Close A holds a dirty confirmation; Save A is delegated        | Unrelated switch/edit/close refused before choices or dirty flush; delegated Save and neighbor activation use one owner. A cancel keeps A exact; a failed later disposal does not undo an accepted neighbor.                        |
| Paste receives a PNG then appends                              | Outer owner survives clipboard read, decode and append. Nested append accepted once using same owner and charge; unrelated second producer refused before its decode.                                                               |
| Acquire/append/cleanup callback reenters                       | Reentrant public command refused while outer owner held. Accepted history changes once; callback failure after commit cannot reverse outcome.                                                                                       |
| Native result held, explicit cancel, stale completion          | No publish, unchanged accepted cursor/pixels; retained reservation and heavy owner until actual settle. Late owned result retired once; borrowed backing untouched. New owner succeeds after drain and old cleanup cannot clear it. |
| Provider teardown/replacement                                  | Old logical capability fenced before callbacks; physical work drains under old custody; new provider cannot reset it or inherit its release.                                                                                        |

The tests in `src/contexts/__tests__/command-admission-custody.test.ts` exercise existing
leaf APIs together in a synthetic producer harness. They establish the independent
lifetimes and reentrant ticket behavior, not a mounted command gate, native allocation
measurement, or implementation of the desired admission policy. PE1636 and the other
successor tickets supply the mounted fault tests. Existing PE308 tripwires must not be
duplicated or converted to passing tests without a runtime repair.
