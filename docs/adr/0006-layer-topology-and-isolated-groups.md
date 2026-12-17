# ADR 0006: Layer topology, isolated groups and masks

- Status: **Proposed.** The owner decides; the open questions at the end need an answer before integration.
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
  fill       [0, 1]
  blendMode  one of the 16 legacy LAYER_BLEND_MODES values
  offset     { x, y } safe integers
  mask       null | { assetId, revision, frame: 'node' | 'parent', origin: { x, y } integers, outside: 0 | 1 }
leaf:  content { contentId, revision }   (the leaf's materialized raster at a pinned revision)
group: isolation 'isolated'              (a literal; pass-through will be a new value, see S02)
```

- **Node identity** is the id and nothing else. Array position in `nodes` carries no meaning; z-order comes only from
  `parentId` + `order`. Evaluation is byte-identical for any permutation of `nodes` (tested).
- **Ownership.** Each content id and each mask asset id has exactly one owning node. Sharing one is refused
  (`ambiguous-ownership`): a shared asset would make an edit through one node silently change another.
- **Coordinates.** Each node has a local space. A leaf's local origin is its raster's top-left; a group's local origin
  is the origin of its children's space. `offset` places the local space in the parent's space. Document space is the
  root's space. Offsets are integers: a fractional offset needs resampling, so content with one must be materialized
  first; the topology refuses it (`unsupported-structure`) and never rounds.
- **Mask coordinates.** The mask's `origin` is measured in the node's local space (`frame: 'node'`, the mask moves with
  the node, Photoshop's linked mask) or in the space the node sits in (`frame: 'parent'`, the mask stays put when the
  node moves, unlinked). Inside its rectangle a mask's coverage is its stored value in [0, 1]; outside it is `outside`
  (Photoshop's mask background colour: 0 hides, 1 reveals).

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

- **Group Fill.** Photoshop greys out Fill on a group; PSD import today approximates a group's Fill as opacity. Here
  group `fill` is kept as data and multiplies like opacity. This matters only once layer styles exist (Fill excludes
  effects, opacity does not). See open question 2.
- **Hidden** nodes and everything below a hidden group are not drawn.
- **Empty groups** (no visible leaf below them through visible groups) are no-ops: an isolated group of nothing is
  transparent, and transparent `source-over` changes nothing. They need no scratch and their blend mode is not
  capability-checked.
- **Blend modes.** Every legacy mode can be recorded. The S01 evaluator computes `source-over` only; any other mode on a
  node that would be drawn is refused (`unsupported-blend-mode`), never drawn as Normal.

### Pinning

The evaluator takes one frozen snapshot: the document, the evaluation frame, and tables of content rasters and mask
assets, each with a revision. A snapshot is a complete, consistent revision set:

- every leaf's content and every node's mask must be present, **hidden nodes included** (`missing-content`,
  `dangling-mask`), so a snapshot identifies the whole document state, not just the visible part;
- each present revision must equal the revision the node pins (`stale-content`, `stale-mask`);
- rasters must be well formed: positive integer size, matching length, non-shared `Float32Array` (a shared buffer could
  change during evaluation), premultiplied values in range, frozen records (`malformed-content`, `malformed-mask`);
- the snapshot and its tables must be frozen (`snapshot-not-frozen`); `pinTopologySnapshot` builds one and copies the
  tables, so later changes to the caller's records do not reach it. JavaScript cannot freeze typed-array contents;
  evaluation is synchronous and refuses shared buffers, so the pixels cannot change while it runs.

Entries in the tables that no node references are allowed and ignored.

### Refusal, never repair

Every refusal is a returned value (`{ ok: false, refusals }`), nothing throws, and nothing is mutated. All refusals are
decided before the first pixel is written; a refused evaluation allocates no surface. Validation runs in phases, and a
later phase only runs on a document that passed the earlier ones: shape (`malformed`, `unsupported-version`,
`unsupported-structure`), identity (`duplicate-id`), references (`dangling-parent`, `leaf-parent`, `duplicate-order`,
`ambiguous-ownership`, `cycle`), depth (`depth-exceeded`, at more than 32 levels). Evaluation then checks pinning,
capability and the scratch budget. Within a phase all refusals are reported, in input order.

**Unsupported structures are refused, never flattened.** An unknown key, kind, isolation value, `pass-through`, a
fractional offset or a transform field is `unsupported-structure`. Dropping it would render an editable document
differently from what was recorded, which the epic forbids.

### Scratch

One frame-sized scratch surface per nesting level of contributing groups, reused by siblings and cleared before each
use. The requirement (`levels * width * height * 16` bytes) is computed before rendering and refused when it exceeds the
caller's `scratchBudgetBytes` (`scratch-budget-exceeded`). The output surface is not scratch and is not counted. A flat
document needs no scratch. The reference evaluator also caps a frame at 2^22 pixels (`malformed-frame`): it is a
reference for small surfaces, not a production renderer.

### Legacy documents

A document without a topology record keeps rendering through the flat path, unchanged; nothing in this slice touches
it. `migrateFlatLayers` maps a flat record to a version-1 topology losslessly: every layer becomes a root leaf, ranked
by the same stable `order` sort the durable compositor uses (ties keep record enumeration order), with the same
visibility, opacity, Fill (missing reads as 1, as the legacy renderers read it), blend mode and integer position, and
content id = layer id. Proof: for seeded flat fixtures (overlaps, off-frame, hidden layers, repeated orders, missing
Fill) the topology evaluation equals an independent restatement of the flat compositor with **tolerance 0** (exact
`Float32` equality). A legacy document stays on its recorded semantics: no linear-light or other reinterpretation is
introduced, and the migration refuses what it cannot carry exactly (a fractional position) instead of rounding.

## Deferred to later slices

- **S02:** clipping masks and pass-through groups (a new `isolation` value; refused today).
- **S03:** adjustment layers (a new node kind; refused today).
- **S04-S06:** the epic's later slices: layer styles and their place between steps 2 and 3, Blend If, non-Normal blend
  evaluation in the reference, vector masks, Smart Objects, unlinked-mask editing tools, density/feather on masks, and
  the production renderer that must match this reference.
- Not in any slice yet: tight (bounds-clipped) scratch surfaces, which would lower the budget but not change results.

## Integration handoff

These changes are outside this slice because they touch shared files with other owners. Each needs its integration
owner:

1. `src/contexts/layer-types.ts`: where the topology record lives in the durable document (beside `LayersRecord`, not
   in it), and the pinning of a leaf's content revision to the layer's materialization.
2. `src/contexts/history-model.ts` and the history bridge (PH-11): topology edits as titled, replayable history entries
   through the existing authority. No second authority.
3. `src/contexts/durable-compositor.ts` and the frozen composite sampling (PH-13): choose the topology path only for
   documents that carry a topology record; flat documents stay on the flat path.
4. Soft-mask assets and their revisions (PH-19): the store behind `assetId` and `revision`.
5. `StoreContext` and the document registry/schema: a schema version bump that carries the topology record, with old
   documents read unchanged.
6. `src/contexts/psd-utils.ts`: PSD import today flattens groups with a warning. Once groups are persistent, import must
   build groups, and an unsupported structure must be an explicit refusal, not a silent flatten.
7. A test that pins `TOPOLOGY_BLEND_MODES` to `LAYER_BLEND_MODES` exists here; the owner of the latter should keep it
   green when adding a mode.

## Open questions

1. **Migration order values.** Migrated leaves get their rank (0..n-1) as `order`, not the legacy `order` number. Z-order
   is identical, but the original numbers are not kept. Should they be preserved (and ties refused instead)?
2. **Group Fill.** Kept and multiplied like opacity. Photoshop has no group Fill; should a group with `fill != 1` be
   refused instead, so a PSD round trip cannot invent one?
3. **Hidden content pinning.** Hidden leaves must be pinned too. This makes a snapshot a complete revision set but means
   a missing hidden raster blocks rendering. Is that the right trade?
4. **Capability checks on hidden nodes.** A hidden node with an unevaluated blend mode is accepted (it is not drawn).
   The alternative, refusing it, would make visibility toggles change whether a document renders at all.
5. **Unknown keys.** Every unknown key is `unsupported-structure`, including typos. A future version adds keys under a
   new `version`, so this should not block forward compatibility, but it is stricter than most readers.
6. **Mask on the content edge.** A leaf's mask covers only the leaf's raster: pixels outside the raster are transparent
   whatever the mask says. A group's mask covers the whole frame. This matches Photoshop for revealing masks, but a
   `parent`-frame mask on a moved leaf can be surprising.
7. **Frame-sized scratch.** Simple and bounded, but a small group in a large document pays the full frame per level.
