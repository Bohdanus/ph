# Embedded source identity and editing (PEWORK-1331)

Design and fixture qualification only. No new document schema, layer kind, writer, editor feature, spend or rollout has
been approved. This describes a candidate contract for reusable embedded layered documents, not an implementation of
an existing application's interface. It is not an Initial Release prerequisite. Native observations are still missing.

## Source and architectural boundary

Adobe's documentation on [creating embedded objects](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/create-embedded-smart-objects.html),
[duplicating embedded objects](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/duplicate-an-embedded-smart-object.html)
and [editing contents](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/smart-objects/edit-the-contents-of-a-smart-object.html)
establishes the comparison: a layered source may remain editable within an instance; editing one source can update its
shared instances, whereas a newly independent copy does not follow later source edits. This is documented behavior,
not measured native pixels, undo behavior, storage semantics, or a proposed UI.

At base `60150f80b04e38015ba79998747af3561c602c59`:

| Current authority                                                                                     | Implication                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LayerSource` in `layer-types.ts` and `DurableLayerSource` in `history-model.ts`                      | No embedded-document variant. Editable source replacement is explicitly text/vector only; do not smuggle a nested document into tool args or a raster variant.                                                                                                                    |
| `history-adapter.ts` `registerRaster`, `AssetRegistry`                                                | Runtime handles are document-owned references; the adapter borrows legacy rasters. Registered mutable raster identity is the first snapshot, not a future live revision (PEWORK-1225). Distinct source identity is not inferred from a bitmap pointer, file name, or equal bytes. |
| `collectDurableAssetIds`, `reconcileDocumentAssets`                                                   | Every replayable cursor (including redo) retains reachable assets, not only the active view. The current collector recognizes raster references, not recursive embedded revisions. Do not rely on the current collector to retain a new source kind.                              |
| `materialization.ts` `computeMaterializationKey`                                                      | Source and registry generation participate in materialization identity. A future child revision and instance-specific transform/filter context must participate, otherwise an old cached placement could be reused.                                                               |
| `StoreContext.tsx` asset transaction / durable publication, [history migration](HISTORY-MIGRATION.md) | The existing append boundary publishes then commits/reconciles; legacy History is still the logical compatibility timeline. No second writer or hidden per-instance append, and no new source type without versioned replay/round-trip and admission proofs.                      |
| `session-identity.ts`, workspace admission and the ledger                                             | Data token identifies a lifetime/content/branch; presentation additionally checks activation. A child edit result must not target whichever photo is active. The pure ledger/holder primitives alone do not prove a mounted producer is admitted or drained.                      |
| `psd-utils.ts` `visit`                                                                                | A placed object is warned about and imported as a raster preview. Do not assert embedded payload preservation. PEWORK-1333 separately owns embedded/linked interchange; no codec changes here.                                                                                    |

## Proposed contract for the existing owners to decide

- Separate **instance ID** (parent layer, geometry, visibility, locks and retained operations) from **source ID** (logical
  child embedded file within a parent lifetime), immutable **source revision ID** (accepted layered child content) and
  runtime **asset ID** (physical raster handle). Distinct source IDs may initially reference the same immutable raster
  bytes; that must not create propagation. A duplicate that shares a source ID observes the current revision of that
  identity at the parent cursor, through its own placement/transform. An independent duplicate mints a logical source
  ID. No identity derives from current row index, name, pixel equality or current active photo.
- Model source revision selection as a part of the one parent History transaction. A successful child edit creates a
  new immutable revision, retains every affected instance's own geometry and operations, and advances the shared source
  reference for every affected instance in one publication. A historical state refers to its old source revision;
  Undo is not a mutable "set latest source" operation and cannot read current child pixels. Do not add a per-instance
  update loop that can publish half of the placements.
- A candidate child edit starts with the parent lifetime, parent data/branch revision, logical source ID and exact base
  source revision, plus the child editor lifetime and the frozen child revision to be saved. Do not use the child
  document's mutable canvas as a source to the parent. Validate and pin the candidate graph and reserve aggregate
  source, decoder, staged output and scratch overlap first. Read both current lifetimes/revisions immediately before
  one synchronous publication through the existing parent writer; refuse on cancellation, parent/child close, changed
  parent branch or revision, deleted/superseded source, newer child revision, or a newer accepted save. Release only
  locally owned staged resources after refusal; settle reserved producer scratch only after drain. Do not modify the
  parent or acknowledge the child as saved if that parent publication did not accept the exact child revision.
- A parent may be parked. It is a product/architecture decision whether a matching data completion is allowed to
  update an inactive parent. If unsupported, leave it dirty/refuse; never substitute the active document. A
  presentation tagged before an activation change cannot repaint the new foreground. This distinction is the existing
  data/presentation token contract, not a proposal for a second token authority.
- On child close, parent active and historical references remain pinned; on undo, redo assets remain pinned; only
  after accepted branch truncation or explicit source removal leaves a revision unreachable from **every** retained
  state, or the owner closes, can the parent drop its asset interests. An outstanding render/export/child lease holds its own reference until producer settlement. The parent cannot adopt
  a final bitmap twice or close a borrowed bitmap that still belongs to another holder.
- Persistence must use a versioned manifest of stable source/revision references and verified assets, not transient
  runtime AssetIds, the active child canvas, or an external pathname. The actual container, recovery guarantee, hash
  validation, source-size and depth limits, and native Save/Undo expectations remain undecided. Validate version,
  references, bounded dimensions/bytes, missing assets and graph structure before decode or publication; unsupported
  content must refuse or be explicitly reduced to raster under an approved policy. Do not silently flatten, or claim
  editability from a preview. Link handling and native interchange are separate PEWORK-1333 work.

### Nested graph and admission (future validator constraints)

The graph is a finite DAG of **exact revisions**, not source identities whose "latest" value can change during
evaluation. Traverse iteratively with a path-local active set to detect cycles, plus a completed set keyed by exact
revision for memoized evaluation. A global seen set alone cannot distinguish a valid shared subtree from a cycle.
For depth, a completed node reached first on a short path may later be reached on a longer one. Memoize its exact
remaining height (max descendant edge distance), then check incoming distance + remaining height at every reference,
or propagate deepest incoming distances in a validated topological order; reject if any reachable path exceeds the cap.
Validate dimensions, checked integer byte counts and aggregate unique physical allocations before admitting producers;
count distinct transform outputs, each still-live old output, decoded inputs, nested flatten scratch, and copies
unless backing identity proves actual sharing. Reserve all planned allocations in one guarded stage (no async work
between partial grants; roll back partial grants before any producer starts); bind each materialized backing to its
individual holder. Cap depth, revision/edge count, total decoded pixels and aggregate peak as explicit owner-approved
limits, not values guessed by this ticket. Cancellation in flight retains scratch and unmaterialized reservation
until the exact producer settles.

Direct successor fixtures, with a small configured test depth D and byte budget B (not production defaults):

| Graph/input                                                                                | Required verdict                                                                                                                                            |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root -> A@0, B@0; A@0 -> S@0, B@0 -> S@0                                                   | Valid shared subtree; one immutable decoded asset if same physical identity, separate transformed outputs.                                                  |
| Root -> A@0 -> B@0 -> A@0                                                                  | Refuse back-edge even if one node's raster preview exists; no decoder starts.                                                                               |
| Root -> A@1 -> A@0 (both immutable, no back-edge)                                          | No cycle just because logical source ID is equal; check other gates.                                                                                        |
| Root -> S@0 -> T@0, also Root -> A@0 -> B@0 -> S@0 -> T@0                                  | With root depth 0 and D=3 in this fixture, 2-edge path admitted but 4-edge path refused despite prior shallow visit. Traversal order cannot change verdict. |
| Chain depth D then D+1                                                                     | Exact admitted limit vs refuse before any raster allocation; define whether root counts in the final contract.                                              |
| Missing exact revision, corrupt asset bytes or overflowing declared width × height × bytes | Refuse without partially publishing or falling back to a live "latest" revision.                                                                            |
| Batch with aggregate requirement B, then B−1 available                                     | Admit exactly vs refuse without partial charges/producer starts; a later cancellation retains charges until settlement.                                     |

These are requirements for a future graph validator; the current code does not implement such a graph. The executable
fixture enumerates the tiny authored graph's paths independently to check the shared tail's exact longest depth, exact
revision back edge and missing revision cases. That oracle is not a production traversal algorithm. The ledger fixture
separately measures the isolated existing ledger primitive against explicit nominal byte arithmetic.

## Executable design fixture

`src/contexts/__tests__/embedded-source-identity.fixture.test.ts` contains a test-only, self-authored plain manifest:
7×5 transparent child with two sparse painted layers, three placements within a 25×10 parent. The opaque colored marks
and transparent controls are deliberately asymmetric, and the unchanged bottom marks reveal removal of the old overlay.
A and B refer to the same source; B has a right-angle rotation and separate translation; C is an independently named
source with initially identical raster assets. The next child revision replaces only its top layer. Exactly one
modeled parent cursor advance selects the revised source for A and B; C remains on its original revision until a
separate edit. Explicit parent-space expected coordinates verify the entire RGBA plane, including zero outside marks,
and independent transform paths; Undo/Redo revisit old and new states without rewriting the source. The projection is
test-only integer pixel mapping of opaque/transparent marks, not the editor's renderer, interpolation, or native
compositing. The timeline is a set of expected fixture states, not a new history implementation.

The test uses the real `AssetRegistry` with fake immutable RGBA-bearing bitmap handles: exact shared AssetIds,
child-close parent retention, redo pinning, accepted child transaction and rollback, redo-branch removal with an
outstanding lease, and exact final close count. The versioned JSON round trip is only of this fixture's manifest; a
fresh registry receives new runtime handles. It does not go through app Save/Open/Recover or prove native History
persistence. The token cases reuse real `checkDataToken` and `checkPresentationToken` in a fixture-only decision;
two saves based on the same captured revision must not both append. This does not prove a mounted parent writer.

The isolated actual ledger models nominal RGBA8 bytes: 7×5×4 = 140 per bitmap, two old shared child planes (280 total),
three distinct old transformed instance surfaces (420), then 140 new top-plane bytes + 280 for staged A/B + 140 scratch.
700 already held + 560 additional = 1,260. A 1,259 budget refuses; cancellation of the granted aggregate does not return
the 560 until drain. This is a conservative toy scenario with one nested flatten scratch, not a measured native peak or
a proposed cache/admission limit. Real staging must include all actual allocations and release by backing identity.

## Native capture checklist (not performed)

Use a licensed native desktop installation, record exact build, OS, profile, GPU, precision, interpolation, source and
document dimensions, and all selected options; create the same small layered marks rather than importing another
project's artwork. Save original files and exact SHA-256, full RGBA exports (not screenshots alone) and an action log.
Keep source pixels, layer identities, instance transforms and parent History rows separate from rendered appearance.

| Case                                                                                                     | Native observation / follow-up                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Convert one layer, then two layers; place the authored layered source                                    | Verify editable layer stack/frame and parent instance identity; collect original vs child source pixels.                                                                                                                                                                                                                                |
| Shared duplicate and independent duplicate, same initial pixels, distinct placement geometry             | Edit the top layer; save contents; compare exact affected placements, unchanged C and outside pixels. Save child again; record if same-source siblings update atomically and parent History length.                                                                                                                                     |
| Undo and redo parent source edit; navigate child History; redo then branch; cancel child edit            | Determine actual cursor behavior, dirty/close semantics and available revisions; require frozen source for old projections, no stale result, no implicit rasterization. Native project reopen may not keep the parent History timeline: compare source/instance identity after reopen separately from in-memory Undo.                   |
| Replace contents with same and different dimensions, then transform; edit child after opening two copies | Measure retained transforms, placement bounds, interpolation, revision propagation and explicit conflict behavior. Replacement geometry is unknown, not inferred. Coordinate PEWORK-1310.                                                                                                                                               |
| Explicit rasterization and painting on an embedded target (Brush separately from other pixel writers)    | Capture exact confirmation/new-layer/refusal policy, pixel output, source retention and Undo. Use [rasterization documentation](https://helpx.adobe.com/photoshop/desktop/create-manage-layers/get-started-layers/rasterize-layers.html) and the existing [layer rules](ADOBE-LAYERS-HISTORY.md); never generalize the Brush exception. |
| Close/reopen/switch child or parent while a save is pending; corrupted/deep/oversized nested source      | Native results are useful but product safety is independently mandatory: refuse stale writes, preserve old publication, keep charges through actual drain, never update another lifetime.                                                                                                                                               |

After native evidence, align the versioned representation and custody with PEWORK-1225, PEWORK-1199, PEWORK-1310,
PEWORK-1320, PEWORK-628/954 and the existing History owner. Ask that owner for one approved write set and test plan;
no runtime changes until agreement. Next mounted acceptance should cover shared vs independent identity, one parent
History transaction for both changed placements, cancel/failed allocation atomicity, branch release after actual
producer settlement, and supported reopen/round-trip. Do not activate nested editing from this research fixture.
