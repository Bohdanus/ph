# ADR 0007: Clipping chains and pass-through groups

- Status: **Proposed.** Revised after the independent review (see [Decisions taken in review](#decisions-taken-in-review)).
- Date: 2026-12-17
- Card: PEWORK-116 (PH-30-S02), the second slice of the PH-30 layer-topology epic (PEWORK-119)
- Baseline: `main` at `a02fcef55` (the S01 core of ADR 0006)
- Code: `src/engine/compositor/topology/` (pure core, not wired into the app): `types.ts`, `validate.ts`,
  `evaluate.ts`, new `clipping.ts`; tests in `__tests__/topology-clipping-*.test.ts`, the hand-computed corpus
  `__tests__/clip-corpus.ts` and the independent oracle `__tests__/clip-oracle.ts`
- Relation to ADR 0006: ADR 0006 deferred clipping and pass-through to S02 and reserved a new `isolation` value for
  pass-through; it did not reserve an amendment section. This is therefore a **successor ADR**. Everything in ADR 0006
  (identity, coordinates, masks, the frozen order of operations, pinning, read-once, refusal discipline, legacy
  migration) still holds and is not repeated; this ADR only adds to it.

## Decision

Clipping and pass-through become persistent document semantics in a **version 1.1** topology document. Clipping is
**positional** (a flag on a node, its base derived from sibling order, Photoshop's model), clip runs compose as a unit
("Blend Clipped Layers as Group" = on, Photoshop's default), and a pass-through group cross-fades the parent's backdrop
before and after its children. The CPU reference evaluator defines the pixels; a small per-pixel oracle written from the
formulas below, and a corpus of hand-computed fixtures, pin them.

## Versioning: an additive 1.1, not version 2

```
TopologyDocument 1.0 = { version: 1, nodes }              exactly ADR 0006 (no `clipped` key, isolation 'isolated')
TopologyDocument 1.1 = { version: 1, minor: 1, nodes }    every node carries `clipped: boolean` (required)
                                                           a group's isolation is 'isolated' | 'pass-through'
```

- **Why not `version: 2`.** The S01 contract and its tests fix `version: 2` as `unsupported-version` for an S01 build,
  and they stay unedited. A 1.1 document is still refused by an S01 build (there, `minor` is an unknown top-level key:
  `unsupported-structure`), so no build can read a 1.1 document and silently drop its clipping. The cost is that an S01
  build names the refusal less precisely.
- **`minor` is a monotone feature level** (decided in review). Each level includes every feature of the levels
  below it: `minor >= 1` implies clipping and pass-through, and a later slice adds level 2 and so on. A build reads
  the levels up to the highest it knows; this build knows 1, so `minor: 2` and above are `unsupported-version`.
  `minor: 0` is refused too (`unsupported-version`): 1.0 is spelled by leaving `minor` out, so every document has
  exactly one spelling. A non-numeric `minor` is `malformed`.
- In 1.1, `clipped` is required on every node and must be a boolean (`malformed` otherwise). It is never defaulted: a
  missing flag is a malformed document, not an unclipped node.
- A 1.0 document validates, pins and evaluates exactly as in S01. Its validated copy has no `minor` and no `clipped`
  keys, and its pixels and scratch are byte-identical to S01 (the S01 specs run unchanged; a test lifts random 1.0
  documents to 1.1 with `clipped: false` and asserts identical pixels and scratch).

## Clipping

### Structure (validated, O(n), read once)

- A node with `clipped: true` is clipped to its **base**: the nearest sibling **below** it (lower `order`, same
  parent) whose `clipped` is false. A maximal stretch of consecutive clipped siblings is one **clip run**; all its
  members share the base directly below the run. A base is never clipped (by maximality), so there are no chains of
  chains, and cycles are impossible by construction: a base is always strictly below its members.
- A run never crosses a parent. A clipped node with no unclipped sibling below it (a run at the bottom of its parent or
  of the root) is refused, every member of that run named: **`clip-without-base`**. It is not silently unclipped.
- **Hidden siblings count.** Binding is structure; visibility is evaluation. Hiding a base does not rebind its run to
  the next base down; it hides the run (below).
- Leaves and isolated groups may be bases and may be clipped. A clipped group's own children can form their own runs.
- Validation adds a derived, frozen index to `ValidatedTopology`: `clipBaseOf` (member to base) and `clipRunOf` (base to
  members, back to front). Both are empty for a 1.0 document. Clip checks run in a fifth phase, after depth, over the
  already-sorted child lists, so they only see documents whose references and depth are valid; each child list is
  scanned once (a 20,000-node document validates well under the time bound in the tests).

### Evaluation (frozen)

A base and its run are drawn as one **clip unit**, at the base's position in the stack. Notation per document pixel,
premultiplied RGBA, all values as stored in `Float32` surfaces:

- `r` the base's result: its content raster for a leaf (zero outside the raster), or the isolated composition of its
  children for a group (ADR 0006 step 1);
- `m` the base's mask coverage (ADR 0006); `f` the base's Fill; `o` the base's opacity;
- `t` the **clipped stack**: the run's drawn members composed back to front by the ordinary rules (each with its own
  mask, opacity, Fill and isolation) onto a cleared surface. Members are placed in the base's parent space.

```
a    = r.alpha * m            (exactly r.alpha without a mask)     the clip shape
kb   = m * f                  (exactly f without a mask)            the base's own paint factor
u_c  = t_c * a + r_c * kb * (1 - t.alpha)                           for c in R, G, B, A (left to right)
dst_c = u_c * o + dst_c * (1 - u.alpha * o)                         the unit blends into the parent
```

`u` is not stored; it is computed per pixel and blended at once.

Rules this freezes, with the Photoshop behaviour each one reproduces:

- **Clip shape = base alpha times base mask.** An opaque clipped layer over a base pixel at alpha 1/2 yields alpha 1/2
  exactly, not more (`u = t * a` when the stack is opaque). With Fill 1 the formula is `t source-atop P_B` where
  `P_B = r * m` is the base's own paint, which is Photoshop's clipping. (Fixture `CLIP_PARTIAL_BASE`.)
- **Fill paints only the base; it does not shape the clip.** A base at Fill 0 is invisible itself but still clips its
  run to its shape, the common Photoshop "Fill 0 base" technique. (`CLIP_BASE_FILL_ZERO`, `CLIP_BASE_FILL_HALF`.)
- **Opacity fades the whole unit.** The base's opacity applies to the clipped layers too, as in Photoshop.
  (`CLIP_BASE_OPACITY_HALF`.) Unlike a plain node, a base's opacity and Fill are therefore applied separately, not as
  ADR 0006's single `opacity * fill` factor; a plain node keeps that factor unchanged.
- **The base mask applies once to the shape and once to the base paint**, never to the members' own pixels a second
  time. (`CLIP_BASE_MASK`.)
- **The run composes as a unit (Blend Clipped Layers as Group = on).** Members compose with each other in `t`, and only
  the finished stack is clipped. The flag-off behaviour (each member blending into the parent on its own) is **not
  modelled** in this slice: it is a different formula, and a PSD with the flag off is refused (PSD table below), never
  evaluated with this one. Within the modelled (flag-on) case, the grouping of `t` only matters once non-Normal modes
  are evaluated (S04+), where members must see the base as backdrop: then `t` must be composed onto the base paint,
  and that slice must amend the formula.
- **Hidden base:** the whole run is not drawn, as in Photoshop (`CLIP_HIDDEN_BASE`). A base group that draws nothing
  has an empty shape, so its run draws nothing either (`CLIP_EMPTY_GROUP_BASE`).
- **Hidden members** are skipped inside `t`. A run with no drawn member leaves the base drawn by the plain ADR 0006
  rules, bit for bit, with no scratch (`CLIP_MEMBERS_ALL_HIDDEN`).
- **Contribution.** A group contributes (needs scratch, is capability-checked, is drawn) only through unclipped
  children: clipped children never draw without their base. Members of a run whose base is not drawn are not drawn and
  not capability-checked (ADR 0006's rule for hidden nodes).
- Capability: the base and every drawn member must be `source-over` in this slice (`unsupported-blend-mode`
  otherwise), as in ADR 0006.

## Pass-through groups

### Structure

- Pass-through is `isolation: 'pass-through'` on a group, the value ADR 0006 reserved. A pass-through group has no
  blend mode of its own and records `blendMode: 'source-over'`; any other mode on it is `unsupported-structure`.
- Spelling pass-through as a blend mode is refused: on a group `unsupported-structure` (it is spelled as isolation);
  on a leaf, in either spelling, **`pass-through-on-leaf`**. `pass-through` is not added to `TOPOLOGY_BLEND_MODES`,
  which stays pinned to `LAYER_BLEND_MODES`.
- **`clipped-pass-through`**: a pass-through group cannot be clipped. **`pass-through-clip-base`**: a pass-through
  group cannot be a base (named once, on the base). Photoshop accepts both, but what the unit's `r` (the base's
  "result") or a member's contribution to `t` means for a group that has no result of its own is not specified
  precisely enough to reproduce, so both are refused rather than guessed (decided in review; see Decisions).
- A group's Fill stays 1 (ADR 0006), pass-through included.

### Evaluation (frozen)

With `D0` the parent surface before the group and `D1` the same surface after the group's children were drawn
**straight into it** by the ordinary rules (no isolation):

```
k   = m * (opacity * fill)    (exactly opacity * fill without a mask)
out = D0 * (1 - k) + D1 * k    per channel, alpha included
```

The form is frozen (decided in review): it is exact at both ends, `k = 0` gives `D0` and `k = 1` gives `D1` bit for
bit, whereas a difference form `D0 + (D1 - D0) * k` can lose `D1` at `k = 1` (`1e-30 - 1` rounds to `-1`). A test
draws a pass-through group over opaque white with a child of red `1e-30`, once without a mask (no snapshot) and once
with an all-ones mask (snapshot and cross-fade), and requires identical bits.

- `k = 1` exactly with no mask: `out = D1`; no snapshot is taken and no scratch is used (`PASS_THROUGH_ONE`). By the
  exactness above this shortcut is bit-identical to running the cross-fade.
- `k = 0`: `out = D0` exactly (`PASS_THROUGH_ZERO`); the snapshot is still taken (the plan does not special-case it).
- The mask applies to the mix, per pixel (`PASS_THROUGH_MASK`).
- An empty pass-through group (nothing drawn below it) is a no-op with no scratch (`PASS_THROUGH_EMPTY`).
- Clip units inside a pass-through group draw straight into the backdrop (`PASS_THROUGH_HOLDS_CLIP_UNIT`).

**When pass-through equals isolated.** With only `source-over` evaluated, source-over is associative, so
`D1 = G over D0` where `G` is the isolated result, and `D0 * (1 - k) + (G over D0) * k = G * k over D0`: the two are
mathematically equal on any backdrop. They are **byte-identical when the backdrop is transparent** (`D0 = 0`, so both
reduce to `G * k` by the same operations; tested at opacity 0, 1/2, 1 and random values with masks absent). On a
non-transparent backdrop they can differ in the last `Float32` place, because `D1` is rounded once more (tested: under
1e-6). They differ substantively as soon as a child's blend mode is not Normal (S04+): its children then blend against
the real backdrop, which is the point of pass-through.

## Order of operations, updated

For every node that is not clipped, back to front among siblings:

1. If it has a drawn run, draw the **clip unit** (above). Otherwise:
2. Leaf or isolated group: ADR 0006 steps 1 to 4, unchanged.
3. Pass-through group: snapshot the backdrop unless `k = 1` without a mask; draw the children straight into the parent
   surface by these rules; cross-fade.

Clipped nodes are drawn only inside their base's unit.

## Scratch

Scratch is a **stack** of frame-sized surfaces (frame size is capped at 2^22 pixels, so no surface is ever
document-sized or unbounded); a surface at one stack depth is cleared and reused by later siblings.

| Structure                                        | Surfaces it holds while its contents are drawn                      |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| isolated group                                   | 1 (its result)                                                      |
| pass-through group                               | 1 (the backdrop snapshot), or 0 when `k = 1` exactly without a mask |
| clip unit, leaf base                             | 1 (the clipped stack `t`)                                           |
| clip unit, group base                            | 2 (the base's result, then `t`)                                     |
| hidden or empty node, unit without drawn members | 0                                                                   |

The peak is planned by a **dry run of the same traversal** that draws (`traverse` in `evaluate.ts`, with pixel work
switched off), so planning and drawing cannot disagree; the drawing pass also asserts it never exceeds the plan. The
requirement `peak * width * height * 16` bytes is refused above `scratchBudgetBytes` (`scratch-budget-exceeded`),
before the output surface is allocated. For a 1.0 document the peak equals ADR 0006's nesting count. As in ADR 0006,
this is the reference's memory model; production renderers are bound to its pixels, not its memory.

## Pinning

Unchanged. `pinTopologySnapshot` validates through `validateTopology`, so a 1.1 document pins exactly like a 1.0 one:
the content and mask tables keep their shape, every leaf and mask is pinned (hidden run members and hidden bases
included), and everything is copied and read once. An invalid clip structure is refused at pinning, so it never yields
a snapshot and never reaches evaluation.

## Refusals added

| Code                     | Phase     | Meaning                                                                      |
| ------------------------ | --------- | ---------------------------------------------------------------------------- |
| `clip-without-base`      | clip (5)  | a clipped node has no unclipped sibling below it; every member is named      |
| `pass-through-on-leaf`   | shape (1) | a leaf asks for pass-through (blend mode or isolation spelling)              |
| `clipped-pass-through`   | shape (1) | a pass-through group is clipped                                              |
| `pass-through-clip-base` | clip (5)  | a pass-through group has a clip run above it                                 |
| `unsupported-structure`  | shape (1) | pass-through spelled as a group blend mode; a pass-through group with a mode |
| `malformed`              | shape (1) | `clipped` missing or not a boolean in 1.1; non-numeric `minor`               |
| `unsupported-version`    | top       | `minor` other than 1                                                         |

Phase 5 runs only when phases 1 to 4 passed; refusals within it are ordered by input index (ADR 0006's discipline).

## Reorder and delete consequences

Because a base is derived, not stored, edits change bindings implicitly. The topology states the consequence of each
edit; the history owner decides which are legal, and must never let one happen silently.
`clipBindingChanges(before, after)` (pure, in `clipping.ts`) lists every node present in both documents whose base
changed (`null` = unclipped), in `after`'s input order, so a history entry can carry or refuse it.

| Edit                                     | Consequence in the topology                                                                           |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| hide / show the base                     | binding unchanged; the run is hidden / shown with it                                                  |
| change base opacity, Fill, mask, content | binding unchanged; the unit changes per the formulas                                                  |
| move the base and its run together       | binding unchanged (the editor must move them as one block, Photoshop's behaviour)                     |
| move the base alone                      | the run rebinds to the next unclipped sibling below, or the document is refused (`clip-without-base`) |
| delete the base                          | same as moving it away: rebind or refusal                                                             |
| insert an unclipped node inside a run    | it becomes the base of the members above it                                                           |
| insert a clipped node next to a run      | it joins that run                                                                                     |
| unclip a member                          | it becomes the base of the members above it                                                           |
| move / reparent a member                 | it binds to whatever is below it at its new place, or is refused at the bottom                        |
| make a base or member pass-through       | refused (`pass-through-clip-base`, `clipped-pass-through`)                                            |

Rules for the integration owner (decided in review):

- **Deleting a base releases its run**: the same history entry sets `clipped: false` on every surviving member (or
  deletes them, when the user deleted them too), and its title names the binding change. A run is never left to rebind
  silently to the next base down.
- Moving a base moves its run with it, as one block.
- Any other edit for which `clipBindingChanges` is non-empty must name the change in its history title.

## PSD support and refusal (integration item 6 of ADR 0006)

| PSD configuration                                                            | Topology 1.1                                                            |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| layer record `clipping` = 1 over a pixel layer or isolated group             | `clipped: true`; supported                                              |
| clipping byte on the bottom layer of a group (no base)                       | refused (`clip-without-base`); never unclipped on import                |
| base with opacity, Fill, layer mask                                          | supported (formulas above)                                              |
| hidden base                                                                  | supported; run hidden                                                   |
| "Blend Clipped Layers as Group" on (default)                                 | supported                                                               |
| "Blend Clipped Layers as Group" off                                          | refused: a different formula (members blend into the parent one by one) |
| "Transparency Shapes Layer" off, knockout, "Blend Interior Effects as Group" | refused (not modelled)                                                  |
| Blend If ranges on a base or member                                          | refused (S04+)                                                          |
| non-Normal blend mode on a base or member                                    | recorded; evaluation refused (`unsupported-blend-mode`), as ADR 0006    |
| group blend key `pass` (pass-through)                                        | `isolation: 'pass-through'`, `blendMode: 'source-over'`; supported      |
| pass-through group with opacity / layer mask                                 | supported (cross-fade)                                                  |
| pass-through group that is clipped, or is a clip base                        | refused (`clipped-pass-through`, `pass-through-clip-base`)              |
| `pass` on a pixel layer                                                      | refused (`pass-through-on-leaf`)                                        |
| group with a non-pass blend key                                              | isolated group; ADR 0006                                                |
| vector masks, layer styles, adjustment layers, Smart Objects                 | refused (later slices)                                                  |

Refusing means the importer reports the structure and does not open the document as editable topology; it does not
flatten silently (ADR 0006).

## Integration handoff (additions to ADR 0006's list)

1. Document schema (`StoreContext`, registry): store the minor revision; a document that never used clipping or
   pass-through may stay 1.0, and a 1.0 document is never rewritten to 1.1 except by an edit that needs it.
2. History (PH-11): edits that change bindings carry `clipBindingChanges` in their entry and name the change in the
   entry's title (see the rules above); the "move base with run" and "delete base releases the run" commands are
   editor commands, not topology rules. **`clipBindingChanges` takes two `ValidatedTopology` values, not raw
   documents**: the history owner must run `validateTopology` on the proposed after-state first, and map its refusals
   (for example `clip-without-base` when a base at the bottom is deleted without releasing its run) to a refused edit.
   An edit whose after-state does not validate is never applied, and `clipBindingChanges` is never called on it.
3. Layers panel and `layer-types.ts`: the clip flag and pass-through value live on the topology node, not on
   `LayersRecord`. The legacy flat migration (`migrateFlatLayers`) still produces 1.0 documents: the flat record has
   no clipping, and nothing in this slice changes it.
4. Production renderer (PH-13): must match this reference's pixels for 1.1 documents, including the unit formula and
   the pass-through cross-fade; it may bound scratch to group or base bounds.
5. PSD (`psd-utils.ts`): implement the table above. **Gate:** before the importer claims support for a base with
   partial Fill, a measured Photoshop fixture (a PSD with its Photoshop-rendered composite) must match the formula
   within the parity bar of ADR 0002; until then such a base is imported only behind that test, or refused.

## Deferred

- Non-Normal blend modes for bases, members and pass-through children, and the "composed onto the base paint" form of
  `t` they need (S04+). Blend If, knockout, "Blend Clipped Layers as Group" off.
- Clipped pass-through groups and pass-through bases (refused; revisit only with measured Photoshop fixtures).
- Bounds-clipped scratch for units and snapshots (lower budget, same pixels).

## Decisions taken in review

The independent review of the first commit approved the slice and settled the questions this ADR left open:

1. **Additive 1.1, not `version: 2`.** Kept. `minor` is a monotone feature level (see Versioning).
2. **Pass-through groups as bases or clipped members.** Kept refused (`pass-through-clip-base`,
   `clipped-pass-through`) until measured Photoshop fixtures exist for both.
3. **Deleting a base.** Releases (unclips) the run in the same history entry, with the binding change named in the
   entry's title (see Reorder and delete consequences).
4. **Partial base Fill.** The formula is the reference; a measured Photoshop fixture is a gate before the PSD importer
   claims support (integration item 5).
5. **`clipped` required on every 1.1 node.** Kept: refused when missing, never defaulted.
6. **Pass-through cross-fade form.** Frozen as `D0 * (1 - k) + D1 * k` (exact at `k = 0` and `k = 1`).
7. **"Blend Clipped Layers as Group" off.** Not modelled; refused at import.

## Open questions

None outstanding from this slice.
