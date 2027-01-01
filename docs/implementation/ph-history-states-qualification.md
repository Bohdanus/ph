# History States and named snapshot qualification (PEWORK-1351)

**Reference-only scope.** No new state limit, named snapshot commands, History
panel changes, persistent format, or History writer. Native Photoshop has not
been run. The acceptance artifact is a reproducible fixture/matrix and tests of
the existing replay and asset-ownership boundary, not a feature rollout.

## Sources and unresolved native behavior

[Adobe's History panel settings](https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/history-panel-overview.html)
documents ordered session-local states, navigation, an optional opening snapshot,
an option to take a snapshot when saving, and linear versus non-linear history.
Its [snapshot guide](https://helpx.adobe.com/photoshop/desktop/get-started/set-up-toolbars-panels/create-work-snapshots.html)
distinguishes all layers, merged layers (verify visibility and inclusion semantics), and the selected layer as snapshot sources; it explains that
snapshots are session-local and can be renamed, applied and deleted. The
[performance settings guide](https://helpx.adobe.com/photoshop/desktop/get-started/settings-and-preferences/configure-photoshop-performance-preferences.html)
describes the configurable state count and its memory cost. The panel guide
lists a default of 20 states, while the performance guide lists 50. Both cite a
maximum of 1,000. Do not select an app default or infer exact retention behavior
from this discrepancy; record the pinned native build's actual setting.

The guides support measuring the visible retention window independently of source
snapshots. They do not prove the byte semantics of partial snapshots, selection
restoration, dirty state, exact counting (including the opening state), or the
shape of undo/redo when the user jumps to a snapshot and edits. The native
session lifetime does not determine the app's separate durable recovery policy.

## Reproducible five-edit fixture

Use an 8-bit RGB/sRGB document, 4x3 logical pixels, transparent outside the
document, no interpolation, Normal blending, 100% layer opacity/Fill, layers
unlocked, no masks/effects. Set History States to 3, linear history, enable
automatic opening snapshot, disable automatic save snapshot and record the
remaining options. Prepare and save A-only PSD, close it, and freshly open it
with these settings before the measured sequence. Record the baseline panel rows
and opening snapshot, so preparation edits cannot contaminate the state count. Build the layers from lossless RGBA fixtures, not a screen capture.
Use this palette (all listed pixels have alpha 255):

| Symbol | RGB           |
| ------ | ------------- |
| R      | 255, 0, 0     |
| G      | 0, 255, 0     |
| B      | 0, 0, 255     |
| Y      | 255, 255, 0   |
| C      | 0, 255, 255   |
| M      | 255, 0, 255   |
| W      | 255, 255, 255 |
| K      | 0, 0, 0       |

Start with normal raster layer A at document (0,0), size 4x3. Raster B is 2x2 at
(1,0) with rows `BW / KY`, C is 1x1 blue at (2,1). Each slash below is a row
break, starting at the document frame's top-left. Insert B or C in a single
layer-creation action (qualify equivalent native command if import/paste records
multiple rows). Select the logical rectangle x=1..2, y=1 using a crisp
non-feathered selection. Frame change preserves off-frame pixels in this
fixture. Record if native tools change the selection; do not silently reset it
to the app oracle during capture.

| State | Action                        | Frame (x,y,w,h) | Visible bottom-to-top | Expected app fixture composite |
| ----- | ----------------------------- | --------------- | --------------------- | ------------------------------ |
| Open  | A only                        | 0,0,4,3         | A                     | RRGG / RYGG / CCMM             |
| 1     | Add B                         | 0,0,4,3         | A,B                   | RBWG / RKYG / CCMM             |
| 2     | Select rectangle; B active    | 0,0,4,3         | A,B                   | RBWG / RKYG / CCMM             |
| 3     | Move/crop frame; deletion off | 1,1,3,2         | A,B                   | KYG / CMM                      |
| 4     | Delete B                      | 1,1,3,2         | A                     | YGG / CMM                      |
| 5     | Add C                         | 1,1,3,2         | A,C                   | YBG / CMM                      |

The analytical app projection `[3,4,5]` is the proposed three-edit window. It
does **not** assert that Photoshop counts these rows the same way, that a
snapshot occupies no history slot, or that selecting an image region is
undoable under every native setting. At state 2 take a named Full Document
snapshot. In separate reset runs take Merged Layers or Current Layer snapshots
at the same moment. Native setup must not mix differing versions of the fixture.

## Native receipt matrix

Pin application version/build, platform, document mode/profile, exact History
settings and fixture hash. Capture the complete list and ordering of panel rows
and snapshots at each step, selection bounds/coverage (not just marching ants),
logical layer IDs/names/order/visibility/source bytes, active layer, document
dimensions/origin, composite RGBA, and saved/dirty state. If native stable layer IDs are unavailable,
mark that field unavailable rather than infer identity from display names. For exact pixel
extraction use a non-mutating path or a disposable duplicate; do not add a
save-selection/flatten/export action to the sequence whose History rows are
being measured. A screenshot is a row/appearance receipt, not a pixel oracle.

| Scenario                        | Steps and acceptance discriminator                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opening and counting            | Run with automatic opening snapshot on and off, limits 3 and a higher control. After each of the five edits record which rows remain, whether initial/open and snapshot entries count against the limit, whether the setting change is immediate, and the earliest reachable ordinary state. Repeat after changing the limit mid-session.                                                                                                                            |
| Full Document                   | Name at state 2, navigate to 5, apply the named source. Compare to state 2's complete logical and pixel receipt, including selection/active layer and frame; record what differs. Create a new edit after applying and observe which old entries/redo rows remain.                                                                                                                                                                                                   |
| Merged Layers and Current Layer | Replay from fresh copies. Apply each named source at 5. Merged vs Current must be distinguishable: A+B has two distinct sources/positions and only B was active at 2; B is absent at 5. Measure whether application restores a frame, replaces topology or only pixels, how it treats the missing target, and whether hidden layers participate (repeat with a hidden asymmetric sentinel). Record refusal rather than infer behavior.                               |
| Rename/delete                   | Rename the snapshot, including equal display names; record stable identity and whether rows or dirty state change. Delete an inactive then active snapshot; compare retention, current pixels and undo availability. Create a document from each source in a separate run and compare topology and bytes.                                                                                                                                                            |
| Branch and undo                 | After 5 navigate to the oldest available ordinary row, undo/redo to boundaries, branch with a new layer name or visibility change, and test immediate Undo/Redo. Separately branch from state 2 via named Full Document snapshot after its original row is gone. Repeat linear/non-linear settings only to identify behavior; no non-linear rollout is authorized.                                                                                                   |
| Save/close/reopen               | Save after 5 with automatic save snapshot off/on in separate runs; record rows, dirty status and new snapshot source. Navigate to earlier state/snapshot after save, modify then undo back to saved content, repeat save/refusal. Close then reopen the saved file (also discard in a separate run). Record actual loss/persistence of session-local rows/snapshots and exact saved pixels/topology; do not use this as a decision about crash-recovery persistence. |
| Identity and resource pressure  | Open a second document with the same names but different colors and dimensions; switch, attempt to use the first document's snapshot, close/reopen the first, and compare independent state. Repeat with large assets and bounded memory; record denial, old state preservation and release of temporary results, without enabling implicit rasterization.                                                                                                           |

## Existing code: where a naive limit fails

The authoritative [History migration](../HISTORY-MIGRATION.md) still gives the
legacy `HistoryItem[]` timeline logical custody, with the durable model being
staged for presentation. `updateHistoryTimeline` in
`src/contexts/history-timeline.ts` appends from the cursor and discards a redo
tail; `replayHistory` in `src/contexts/history-replay.ts` replays from the
beginning. Neither has a row-window pruning contract. `appendDurableEntry`,
`setDurableCursor`, and `replayDurableDocument` implement the parallel durable
cursor/change primitives, with a baseline and full action prefix. A UI row
limit must not be used as a new baseline or as the recovery log length.

`collectDurableAssetIds` in `src/contexts/history-model.ts` collects raster
sources from the baseline and every asset-bearing operation, regardless of
cursor; `AssetRegistry.reconcileDocumentAssets` releases omitted document
baseline ownership. `AssetRegistry.resolve` creates a holder lease independent
of baseline ownership. No named snapshot reachability exists today; storing an
immutable document object or its numeric cursor without keeping the requisite
assets is not a valid pin. A cursor is not a stable identity across branches.
Count shared identities only once in the asset census, but keep distinct
holder/release obligations.

RQ-1/3/4 in the migration contract clarify the design limits: retained actions
and asset IDs rather than per-edit full images, explicit transactional approval
for an expensive raster-baseline transition, and one History writer. Keep the
history admission and recovery owners in charge; a displayed row limit cannot
silently compact durable history or release required assets.

## Executable evidence

Run `npx vitest run src/contexts/__tests__/history-states-reference.test.ts`.

The fixture uses the real durable append/cursor/replay and compositor functions,
a synthetic RGBA8 PixelOffscreenCanvas double, and a real AssetRegistry. It is
restricted to integer-aligned Normal opaque layers and a frame-only crop; no
native rendering, browser pipeline, filters or mounted History behavior are
claimed.

- Displaying the last three rows leaves all five durable edits. Navigation to
  the oldest visible state correctly restores B, the selection and exact
  six-pixel composite. Undo/redo, the immutable state-2 fixture, and a branch
  from that older state preserve the expected topology/pixels. All reachable
  source IDs remain in the full replay history while the cursor is behind tip.
- The negative control drops the first two edits while retaining the original
  baseline. The oldest visible state then omits B and the active selection,
  paints Y rather than K at its first pixel, and loses B from asset reachability.
  A visible row cap is therefore not a safe durable-log slice.
- The state-2 source fixture shares A and B with tip. The real registry's
  nominal RGBA source records sum to 68 bytes (48 + 16 + 4), not 132 bytes
  for separately counted tip and snapshot holdings. Explicit A/B leases keep
  the earlier state usable across a branch made from the opening state; C's
  ownership is retired, B remains usable through its lease even after document
  reachability drops it. Deleting the fixture's leases retires B exactly once;
  A is released at document disposal. The 68→64→48→0 figures cover **source
  identities only**, excluding materialized cache, compositor scratch, metadata,
  GPU/native memory and any future snapshot-admission overhead. This exercises
  a lease primitive in isolation, not a proposal to hold every history state
  or a production snapshot registry.

## Implementation and handoff gates

Before runtime work, require native receipts and a single owner-approved
retention plan tied to the existing logical writer, durable migration, recovery
and memory admission. Separate visible row count, undoability, replay
dependencies, snapshot identities/leases and durable recovery retention. A
snapshot needs immutable source identity tied to document lifetime and branch
revision with all required assets pinned and admitted before publication; choose
representation per Full/Merged/Current only after native qualification. A
merged snapshot's actual raster output, if required, is a bounded transactional
operation, not a reason to flatten the live document. No bitmap per edit.
Refusal, cancellation, close, stale document/revision, deletion and branch
replacement must preserve old content until commit and discharge precisely the
owned leases after drain. Any restore/branch command must go through the
existing History/replay authority, produce the approved undo semantics, and
preserve the accepted document on failure. Keep History Brush (PEWORK-1353)
source selection and retention consistent with this future owner contract.
