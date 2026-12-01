# ADR 0003: Entry- and mid-level scope with deferred pro features

- Status: Accepted
- Date: 2026-11-30
- Baseline inspected: `main` at `16cca5587f1444af4497eeb41ce7c209c22b36a8`
- Scope: Product scope for the durable-history migration; defines which features are in scope for the migration and which are deferred

## Decision

Build the durable-history migration for **entry- and mid-level users**. Pro-only work is explicitly deferred and stays on the legacy path. The remaining open decisions are settled by this standard:

| Feature                                                                                                                | Decision     | Rationale                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Adjustment layers (real, with masks and settings payload)                                                              | **Deferred** | Bake pixels via retained filter operations, as today. Adjustment layers change the durable schema and are a pro feature. |
| Multi-layer Background conversion                                                                                      | **Deferred** | Stays unavailable. Relaxing the refusal would need an entry in `docs/OVERRIDES.md`.                                      |
| Pen tool, Freeform Pen, Curvature Pen, Add/Delete Anchor, Convert Point, Path Selection, Direct Selection              | **Deferred** | Marked `unimplemented` in `src/tools/toolProcessors.ts`. Durable support for these is pro work.                          |
| Custom Shape tool                                                                                                      | **Deferred** | Marked `unimplemented`.                                                                                                  |
| Exact-pixel parity for all cases                                                                                       | **Deferred** | Everyday-parity bar (ADR-0002) replaces exact equality for everyday documents.                                           |
| Layer groups, masks, clipping masks, Blend If, Smart Objects, Layer styles (`fx`), Fill opacity, Multi-layer selection | **Deferred** | PSD structure features for pro workflows.                                                                                |

The **everyday document class** covers what entry- and mid-level users actually do:

- Start a blank document or open a photo
- Crop, resize and move
- Apply basic adjustments and filters (blur, color, levels — baked pixels)
- Retouch and paint (brush, pencil, eraser, gradient, dodge, burn, sponge, smudge, sharpen, patch)
- Add text and simple shapes
- Free transform and rotated crop (after macOS re-run against the bar)

## Rationale

Operator ruling 2026-11-27 (Ruling 2): "build for entry- and mid-level users". Pro workflows are deferred. This scope decision unblocks the migration by removing the need to solve pro features before shipping user-visible progress.

The plan measures progress by surfaces that go durable for real everyday documents, not by gates proven closed.

## Consequences

- The migration plan (Phases 1–2) admits source families one at a time in the order: crop/move → adjustments/filters → retouch/paint → text → shapes → free transform.
- `legacy-tool` sources stay on legacy as a named fallback; no new adapters for unimplemented tools (D6).
- Image ▸ Adjustments keeps baking pixels (D4).
- Multi-layer Background conversion stays unavailable (D8).
- The force-legacy switch (Phase 0) lets the team widen admission and back out in minutes if users hit a problem.
- PSD import/export gaps (C-1 in gap review) are not blocked by this migration; they remain separate work.

## Reconsider this decision when

- Everyday documents run on durable replay for undo/redo (Phase 3 complete).
- Operator authorizes pro feature work.
- A concrete pro workflow is scheduled with resources.
