# ADR 0006: Layer topology, isolated groups and masks

- Status: **Proposed.** Revised after the first independent review (decisions recorded under [Decisions taken in review](#decisions-taken-in-review)).
- Date: 2026-12-17
- Card: PEWORK-114 (PH-30-S01), the first slice of the PH-30 layer-topology epic (PEWORK-119)
- Baseline: `main` at `5d0d3917f`
- Code: `src/engine/compositor/topology/` (pure core, not wired into the app)
- Scope relation: this is the successor scope ADR the epic requires. ADR 0003 deferred "layer groups, masks, clipping
  masks, ... Fill opacity" for the durable-history migration. This ADR un-defers **isolated groups and soft masks as
  persistent document semantics** only; clipping, pass-through, adjustments, Blend If, Smart Objects and layer styles
  stay deferred (see [Deferred](#deferred-to-later-slices)).

## Decision

Layer topology is **persistent document semantics**, not an extra render pass. A document gains a versioned topology
record: a forest of nodes with stable ids, a parent and an integer order per node, and per-node render attributes. Its
meaning is defined by one small CPU reference evaluator. Any later renderer (canvas, WebGL2, tiled, worker) must match
that reference; it does not get to define the semantics itself.

The slice delivers data, validation, migration and the reference evaluator, and no application wiring. It does not
create a history authority: the topology record is meant to live inside the existing durable document, written by the
existing history path (see [Integration handoff](#integration-handoff)).

## The contract

### Document

```
TopologyDocument = { version: 1, nodes: TopologyNode[] }
TopologyNode     = leaf | group, each with
  id         non-empty string, unique in the document, never reused for a different node
  parentId   null (document root) or the id of a group
  order      safe integer; rank among siblings, lower is further back; unique among siblings
  visible    boolean
  opacity    [0, 1]
  fill       [0, 1] on a leaf; exactly 1 on a group (version 1)
  blendMode  one of the 16 legacy LAYER_BLEND_MODES values
  offset     { x, y } integers, |x|, |y| <= 2^30
  mask       null | { assetId, revision, frame: 'node' | 'parent', origin: { x, y } integers <= 2^30 in magnitude,
                      outside: 0 | 1 }
leaf:  content { contentId, revision, width, height }   (the leaf's materialized raster, its pinned revision and size)
group: isolation 'isolated'                             (a literal; pass-through will be a new value, see S02)
```

A document holds at most 100,000 nodes (`too-many-nodes`, checked before any node is read) and nests at most 32 levels
(`depth-exceeded`). The nodes array must be a plain array with no other own properties.

- **Node identity** is the id and nothing else. Array position in `nodes` carries no meaning; z-order comes only from
  `parentId` + `order`. Evaluation is byte-identical for any permutation of `nodes` (tested).
- **Ownership.** Each content id and each mask asset id has exactly one owning node. Sharing one is refused
  (`ambiguous-ownership`): a shared asset would make an edit through one node silently change another.
- **Coordinates.** Each node has a local space. A leaf's local origin is its raster's top-left; a group's local origin
  is the origin of its children's space. `offset` places the local space in the parent's space. Document space is the
  root's space. Offsets are integers: a fractional offset needs resampling, so content with one must be materialized
  first; the topology refuses it (`unsupported-structure`) and never rounds. A leaf's raster is drawn 1:1 at its
  offset; its size is part of the content ref, and a pinned raster of another size is refused
  (`content-size-mismatch`), never scaled.
- **Mask coordinates.** The mask's `origin` is measured in the node's local space (`frame: 'node'`, the mask moves with
  the node, Photoshop's linked mask) or in the space the node sits in (`frame: 'parent'`, the mask stays put when the
  node moves, unlinked). Inside its rectangle a mask's coverage is its stored value in [0, 1]; outside it is `outside`
  (Photoshop's mask background colour: 0 hides, 1 reveals).
- **A mask only multiplies.** It scales the node's result and cannot add coverage, so it never affects pixels outside
  what the node itself covers: for a leaf, outside the leaf's raster; for a group, outside what its children drew.
  `outside: 1` reveals the node's own pixels beyond the mask rectangle; it does not create new ones.

### Order of operations (frozen)

Surfaces are premultiplied RGBA. For every visible node, back to front among siblings:

1. **Result.** A leaf's result is its content raster. A group's result is its visible children composed, by these same
   rules, onto a cleared transparent scratch surface (isolation): nothing below the group is visible to its children.
2. **Mask.** Multiply the result by mask coverage at each document pixel.
3. **Opacity and Fill.** Multiply by `opacity * fill`, computed once as one factor (the legacy renderers use
   `globalAlpha = opacity * fillOpacity`, so the factor and its rounding are kept).
4. **Blend.** `source-over` into the parent: `dst = src * k + dst * (1 - srcAlpha * k)`, with
   `k = coverage * (opacity * fill)`, or exactly `opacity * fill` without a mask.

Steps 2 and 3 commute mathematically. The order is frozen anyway so that every back end rounds the same way, and so that
a future step between them (layer styles, S04-S06) has a defined place.

- **Group Fill.** Photoshop has no Fill on a group, so version 1 refuses a group `fill` other than 1
  (`unsupported-structure`); a PSD round trip cannot invent one. Leaf Fill is kept and multiplies with opacity.
- **Hidden** nodes and everything below a hidden group are not drawn.
- **Empty groups** (no visible leaf below them through visible groups) are no-ops: an isolated group of nothing is
  transparent, and transparent `source-over` changes nothing. They need no scratch and their blend mode is not
  capability-checked.
- **Blend modes.** Every legacy mode can be recorded. The S01 evaluator computes `source-over` only; any other mode on a
  node that would be drawn is refused (`unsupported-blend-mode`), never drawn as Normal.

### Pinning

`pinTopologySnapshot({ document, frame, contents, masks })` turns caller-owned inputs into one opaque, complete,
consistent revision set, or refuses:

- the frame must have integer origin and positive integer size, at most 2^22 pixels (`malformed-frame`);
- the document is validated (all document refusals come from here) and only its deep frozen validated copy is kept;
- every leaf's content and every node's mask must be present, **hidden nodes included** (`missing-content`,
  `dangling-mask`), so a snapshot identifies the whole document state, not just the visible part. Lookups use own
  properties only;
- each present revision must equal the revision the node pins (`stale-content`, `stale-mask`), and a content raster's
  size must equal the size the leaf pins (`content-size-mismatch`);
- rasters must be well formed: positive integer size, a plain (not subclassed) non-shared `Float32Array` (a shared
  buffer could change while it is copied, a subclass could override `length`), a copied length that matches the size,
  and premultiplied values in range (`malformed-content`, `malformed-mask`).

**Read once.** Caller-supplied objects may be Proxies or carry getters that answer differently on each read. Pinning
and migration read every caller field exactly once into locals (the frame, each table entry, each raster's revision,
size and pixels, each layer's fields, its chosen bounds, each operation's `enabled`, each `contentOf` answer) and run
every check, and build every output, from those locals only. A table entry that is an accessor is not invoked and
reads as absent. Validation already reads documents through own data descriptors, once each. Tests use counting
getters that change their answer after the first read.

Every referenced raster is then **copied** into storage that only the evaluator can reach; the values are checked on the
copy. The returned snapshot exposes only the frozen document and frame. `evaluateTopology` accepts only snapshots minted
this way (`unpinned-snapshot`). So nothing the caller still holds (the document object, the tables, the pixel arrays) can
change what a pinned snapshot evaluates, including a same-revision mutation. Copying costs one extra pass and one copy
of each referenced raster; the reference already scans every value to check it, and it serves small surfaces, so the
copy is the simpler guarantee. Without it the revision would have to be trusted, and a mutation that keeps the revision
would be undetectable. Entries no node references are ignored and not copied.

### Refusal, never repair

Every refusal is a returned value (`{ ok: false, refusals }`), nothing throws, and nothing is mutated. All refusals are
decided before the first output pixel is written; a refused evaluation allocates no surface. Validation runs in phases,
and a later phase only runs on a document that passed the earlier ones: size (`too-many-nodes`), shape (`malformed`,
`unsupported-version`, `unsupported-structure`), identity (`duplicate-id`), references (`dangling-parent`,
`leaf-parent`, `duplicate-order`, `ambiguous-ownership`, `cycle`), depth (`depth-exceeded`, at more than 32 levels).
Within a phase all refusals are reported, ordered by the input index of the node they name; a cycle is named by its
member that comes first in input order. Validation is linear in the number of nodes: each parent chain is walked once
and every node is settled once (a 20,000-node chain validates in milliseconds; tested with a time bound). Pinning then
checks the inputs, and evaluation checks capability and the scratch budget.

**Unsupported structures are refused, never flattened.** An unknown key (on a node, a sub-record, the document or the
nodes array), kind, isolation value, a blend-mode string outside the legacy list (`pass-through`, `plus-lighter`, ...),
a group Fill other than 1, a fractional or out-of-range offset or a transform field is `unsupported-structure`. Dropping it would render an editable document
differently from what was recorded, which the epic forbids.

### Scratch

One frame-sized scratch surface per nesting level of contributing groups, reused by siblings and cleared before each
use. The requirement (`levels * width * height * 16` bytes) is computed before rendering and refused when it exceeds the
caller's `scratchBudgetBytes` (`scratch-budget-exceeded`). The output surface is not scratch and is not counted. A flat
document needs no scratch. The reference evaluator also caps a frame at 2^22 pixels (`malformed-frame`): it is a
reference for small surfaces, not a production renderer. The frame-sized, per-level scratch is the **reference's**
memory model; a production renderer is bound to the reference's pixels, not to its memory model (it may clip scratch to
group bounds, tile, or use the GPU).

### Legacy documents

A document without a topology record keeps rendering through the flat path, unchanged; nothing in this slice touches
it. A legacy document stays on its recorded semantics: no linear-light or other reinterpretation is introduced.

`migrateFlatLayers` maps a flat record to a version-1 topology, every layer becoming a root leaf. What it carries
exactly: the z-order (the same stable `order` sort the durable compositor uses; ties keep record enumeration order),
visibility, opacity, Fill (missing reads as 1, as the legacy renderers read it), blend mode, and the **draw
placement**: the legacy renderer draws a layer's raster scaled into its draw bounds (`presentationBounds` when a baked
presentation exists, else `pos`) after any operation not baked into it. The caller supplies, through `contentOf`, the
revision and pixel size of the raster the legacy path draws. A leaf is produced only when the legacy draw is a 1:1
copy: integer bounds whose width and height equal that raster's size, and no enabled operation left unbaked. Everything
else is refused as `unsupported-structure` with the layer named, never guessed: a fractional bound, a raster that would
be scaled into its bounds, enabled operations without a baked presentation, empty bounds. Content id = layer id.

Refusal is per document: **one layer the topology cannot carry refuses the migration of the whole document.** An empty
legacy layer (for example one left with zero-size bounds after a crop) is such a layer. The migration does not drop it,
because dropping a layer is a silent edit. Whether integration drops empty layers first (as an explicit, recorded
step) or keeps such documents on the flat path is a decision for the integration owner (handoff item 3).

**What is proven, and what is not.** For ten seeded flat fixtures (overlaps, off-frame, hidden layers, repeated orders,
missing Fill, and about half the layers drawn at presentation bounds that differ from `pos` in place and size) plus a
hand-computed stack, the topology evaluation equals an independent CPU restatement of that 1:1 draw rule with
**tolerance 0** (exact `Float32` equality). That restatement is not the canvas renderer: it does not model 8-bit
storage, `drawImage` resampling, the durable compositor's direct affine path, or how the caller obtains the baked
raster. Equivalence with the real canvas path, within ADR 0002's parity bar, is an integration test for whoever wires
the topology path in (handoff item 3).

## Deferred to later slices

- **S02:** clipping masks and pass-through groups (a new `isolation` value; refused today). Delivered as topology 1.1 in
  [ADR 0007](0007-clipping-and-pass-through.md); a 1.0 document keeps exactly this ADR's behaviour.
- **S03:** adjustment layers (a new node kind; refused today).
- **S04-S06:** the epic's later slices: layer styles and their place between steps 2 and 3, Blend If, non-Normal blend
  evaluation in the reference, vector masks, Smart Objects, unlinked-mask editing tools, density/feather on masks, and
  the production renderer that must match this reference.
- Not in any slice yet: tight (bounds-clipped) scratch surfaces, which would lower the budget but not change results.

## Integration handoff

These changes are outside this slice because they touch shared files with other owners. Each needs its integration
owner:

1. `src/contexts/layer-types.ts`: where the topology record lives in the durable document (beside `LayersRecord`, not
   in it), and the pinning of a leaf's content revision and size to the layer's materialization (`contentOf` for the
   migration: the baked presentation raster when `presentationBounds` is set).
2. `src/contexts/history-model.ts` and the history bridge (PH-11): topology edits as titled, replayable history entries
   through the existing authority. No second authority.
3. `src/contexts/durable-compositor.ts` and the frozen composite sampling (PH-13): choose the topology path only for
   documents that carry a topology record; flat documents stay on the flat path. Owns the parity test of migrated
   documents against the real canvas path (8-bit, `drawImage`, direct affine draws) under ADR 0002, and the
   drop-or-refuse decision for documents with a layer the migration refuses (an empty layer after a crop, say).
4. Soft-mask assets and their revisions (PH-19): the store behind `assetId` and `revision`.
5. `StoreContext` and the document registry/schema: a schema version bump that carries the topology record, with old
   documents read unchanged.
6. `src/contexts/psd-utils.ts`: PSD import today flattens groups with a warning. Once groups are persistent, import must
   build groups, and an unsupported structure must be an explicit refusal, not a silent flatten.
7. A test that pins `TOPOLOGY_BLEND_MODES` to `LAYER_BLEND_MODES` exists here; the owner of the latter should keep it
   green when adding a mode.

## Decisions taken in review

- **Group Fill:** refused unless 1 in version 1 (was: kept and multiplied).
- **Unknown keys:** refused everywhere, including extra own properties on the nodes array.
- **Mask edge:** a mask only multiplies (see [Mask coordinates](#document)); stated as contract, not a question.
- **Frame-sized scratch:** the reference's memory model only; production renderers are not bound to it.
- **Migration order values (accepted as designed):** migrated leaves get their rank (0..n-1) as `order`; z-order is
  identical and the legacy order numbers are not kept.
- **Hidden content pinning (accepted as designed):** hidden leaves and masks must be pinned too.
- **Capability checks on hidden nodes (accepted as designed):** a hidden node with an unevaluated blend mode is
  accepted, because it is not drawn; refusing it would make a visibility toggle decide whether a document renders.

## Open questions

None outstanding from this slice. Pass-through, clipping and adjustments are scoped to their own slices above.
