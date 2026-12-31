# Autosave materialization admission (PEWORK-1641)

Test-design slice of PEDEC-50, pinned to collaboration mirror
`5c7e58a17358442d9e05ccd9209fdd728ddf221b`. This does not activate shared admission
or change recovery policy. PEWORK-1649 is the production successor; PEWORK-1293 owns
snapshot custody, PEWORK-1292 PSD admission, PEWORK-302 accepted-state autosave,
and PEWORK-582 per-photo recovery. Reconcile their existing candidates first.
PEWORK-1638 / PR #114 describes the shared command capability; this note only
specifies the autosave adaptation.

## Requalification on current main (31 Dec 2026)

The original design below was pinned to the older candidate base. On public mirror `654f8a06`,
PEWORK-1651 now captures an exact storage-slot grant, revalidates it before encoding and queue entry,
and retires it synchronously when the provider is disposed. The old coalesced-unmount tripwire now passes
as an ordinary test. Additional mounted controls preserve an earlier checkpoint when a still-current
encode drains after disposal, refuse an encoded write queued behind an already started clear after
disposal, allow that already started clear to settle, and allow an already entered accepted write to finish
without a new capture. A fresh provider can write its own document afterward. The harness has controlled
store/storage/encoder ports; this is not native IndexedDB or physical-memory qualification. Do not remove
or replace the slot grant when integrating the existing shared heavy producer and snapshot custody.

## Existing boundaries

- `AutoSaveContext.tsx` / `performAutosave`: recovery and clean/current guards,
  `savingRef` / `saveAgainRef`, and the accepted-state provisional guard all run before
  `getLayersForAutosaveRef.current()`. The single-flight lasts through the
  queued storage transaction. It prevents another autosave, not another independent
  heavy producer. `beginAutosaveActivity` starts after snapshot capture and runs
  through IDB completion; its boolean is used by `outgoing-photo-census.ts`, not a
  preallocation admission capability. Keep that observable lifecycle as it is.
- `useLayer.ts` / `getLayersForAutosave`: non-Text dry-run
  `commitDirtyTool(true, ..., { preservePreviewState: true })`; unchanged Text returns the
  existing records, edited Text can return `buildReplacementLayerSource`, and new
  Text uses `buildLayerFromTool`. The latter two can call `createLayerSource` to build
  a raster. Even a new map or a different Layer object can borrow the same backing.
  No generic map comparison proves exclusive ownership.
- `psd-utils.ts` / `savePsd`: metadata and dimensions are validated before the
  asynchronous ag-psd import; the optional `beforeRasterize` refresh is called after
  import, before allocating composite and layer scratch. At the original pinned base autosave passed
  undefined at that seam; current main passes the exact slot/freshness recheck. Manual export has its own callback. The encoder
  already retires its own canvas scratch in finally. This says nothing about the
  producer's owned snapshot rasters or borrowed sources, nor does it prove native
  memory reclamation or account for the immutable encoded buffer.

## Proposed wiring and lifetime

Acquire the shared heavy capability before `getLayersForAutosaveRef.current()`,
not just before `savePsd`, and before declaring a save in flight. Preserve the existing
accepted-state check and recovery hold. Busy is not an error: retain one latest
intent scoped to provider/document lifetime, subscribe once to the owner's physical
settlement, and re-enter normal eligibility once. Do not retain a layer map while
waiting, add a polling timer, replay a stale captured closure, or allocate merely to
get a size estimate. The existing debounce/minimum interval remains; a wake only
reconsiders it, not bypasses all freshness/recovery gates. An in-flight autosave
continues to coalesce using `saveAgainRef`.

Producer-issued snapshot receipt identifies owned scratch and borrowed pins, and
has an idempotent retirement callback. Check freshness and backing custody before
rasterization after the codec import; do not rebind to unrelated live layers. An
alias must remain pinned through the last encoder read, not merely through a
logical cancel. If the receipt cannot be kept safely, discard/retry accepted state.
The encoder's own scratch cleanup stays inside `savePsd`. No second raster ledger,
clone-all fallback, or reset of borrowed live/cache backing.

End the heavy producer capability only after encoding has settled and snapshot
custody is retired, or after all failed preparation/encoding work physically
settles. A successful immutable buffer belongs to the existing storage lane; keep
its retained bytes charged until storage settles under the ledger, without holding
an independent **producer** slot through the entire IDB transaction. Do not release
the existing `savingRef` or activity signal early: those have a different contract.
An old callback must not clear a newer owner's capability or schedule more work
after unmount. An already started accepted IDB transaction has its existing
commit/retirement semantics; unmount is not a request to cancel IDB or delete a copy.

## Qualification plan

Extend existing harnesses rather than make another autosave model. A genuine
external heavy owner must be exercised through the shared admission seam once it
exists; a raw ledger reservation, fake boolean, or `isAutosaveRunning` alone does not
prove mutual exclusion.

| Held phase / action                                                                 | Checkpoint assertions                                                                                                                                                              |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External producer A held; accepted B dirty; repeated debounce ticks                 | Zero additional captures, encodes, writes, or allocations; exactly one pending intent, no new polling; owner A is unchanged.                                                       |
| A settles; latest C accepted                                                        | Exactly one new capture and encode for C, one accepted write, no B write; another ordinary dirty edit is saved.                                                                    |
| Snapshot receipt acquired; encoder held before rasterization; close/replace/unmount | No stale read or publish, owned scratch retired exactly once after drain, borrowed source still readable while pinned; old wake never starts new work.                             |
| Encoder throws synchronously or rejects; preparation returns null or throws         | Release only granted/owned resources after settlement, preserve prior recovery record, count no success/ACK, following valid intent works.                                         |
| Immutable IDB transaction held after encoder completes                              | Heavy producer can start independently subject to budget and other guards. Existing autosave single-flight remains closed; multiple dirty ticks coalesce to latest accepted state. |
| Provisional History or clean/recovery-held state when owner settles                 | No snapshot or encode until existing guards allow. A stale wake after dispose or replace cannot publish for the new provider.                                                      |

Use `architecture-autosave-revision.test.tsx` for deterministic snapshot/encoder/write
counts and tags, `AutoSaveContext.real-store-navigation.test.tsx` for the real replay
guard, `AutoSaveContext.activity-lifecycle.test.tsx` for encoding/writing lifetime,
and `architecture-text-autosave-offscreen.test.tsx` for real Text producer behavior.
PEWORK-1293 should supply the backing identity/pin tests at the producer boundary;
do not infer them from the mocked encoder harness. Actual native allocation and IDB
transactions remain separate qualification.

## Executable evidence and outstanding defect

The revision harness now has a positive control for A's held write with dirty
B then C: exactly one capture/encode/write before release, then one capture/encode
of C. This pins the existing coalescing behavior and prevents new heavy admission
from accidentally replacing that lane.

It also originally had a known-failure tripwire for an unmount with a pending retry. Hold A's
encode, observe a dirty B and its debounce, then unmount and drain A.
Expected: one capture/encode, zero writes and empty slot. On the pinned source the
ordinary test failed with two captures, two encodes, one write of B (cursor 2).
The source path is `performAutosave`'s finally: it clears `savingRef`, consumes
`saveAgainRef` and calls `performAutosaveRef.current?.()`; neither the top of
`performAutosave` nor this retry gate checks `unmountedRef`. Cleanup clears only
the existing timer. This is a real mounted AutoSaveProvider with mocked store,
snapshot, encoder, and storage, not evidence of a native browser overwrite.

The current slot-grant fence fixes this particular disposed-provider retry (see the current-base
requalification above). Keep the ordinary regression and its started-versus-queued storage controls.
The remaining PEWORK-1649/1293 shared heavy producer and immutable snapshot custody migration must retain
these protections and physical ownership until the last read/settlement. An accepted transaction that already
started may settle; disposal does not authorize a new capture, encode, or transaction. No provider runtime edit.
