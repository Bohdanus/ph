/**
 * PEWORK-304 (ARCH-13-H6P): a PURE preparation step for the logical-layer flush, so every staged edit is validated and
 * planned BEFORE the first one is dispatched, and a refusal leaves nothing half done.
 *
 * WHY. `commitDirtyTool` (useLayer.ts) walks the staged previews, rebases each onto the live layer properties, collects
 * one logical edit per preview and then, in one loop, plans a history append against the store's live timeline and
 * dispatches `COMMIT_DOCUMENT_EDIT` per edit (layer bytes on the first row only). PEWORK-300 measured that a failure
 * at the second target leaves the first edit published and its previews consumed (ghost pixels, lost previews). This
 * module is the preparation half of the repair seam named there: the planning that can fail is done for ALL edits, on a
 * timeline chained exactly as the reducer chains it, and the caller dispatches only a fully prepared batch.
 *
 * WHAT IT IS. `prepareLayerFlushBatch(input)` returns either `prepared` (ordered rows, the layers to publish, the previews
 * to consume or keep, and every preview it excluded with its reason) or `refused` (a typed code, the failing index and
 * layer, and NOTHING else: no rows, no layers, no consumption). It reuses `planHistoryAppend` (injectable for tests),
 * `updateHistoryTimeline` (the reducer's own append transition), `sameLayerMaterializationInputs` and `createHistoryItem`.
 * It is not a second history engine.
 *
 * WHAT IT IS NOT. It dispatches nothing, allocates and copies no bitmap, mutates no input, touches no store, ref or
 * context, and publishes nothing asynchronously. It does NOT make the product atomic: dispatching the prepared rows is
 * still N store dispatches, and a failure of the SECOND dispatch itself (not of its preparation) is outside this module.
 * Product atomicity needs either one store action that applies all rows, or an owner-approved compensation; that is the
 * integration owner's decision (see INTEGRATION). Nothing here is wired into `useLayer.ts`.
 *
 * SEMANTICS PRESERVED from `commitDirtyTool` (each is a test): the ownership scope (a scoped flush looks at its own layer
 * only); Filter Gallery drafts and a selection move still being dragged are neither flushed nor consumed on an unscoped
 * flush (the drag's release commits its pixels and outline together); each row carries the raster frame its preview was
 * staged with; a preview whose layer was removed,
 * whose inputs changed, that has no base layer, or whose layer is locked is excluded (and consumed, unless previews are
 * preserved); a preview whose tool is refused by `filterRefusal` is excluded; independent live layer properties win over
 * the preview's; the history row is recorded only for a preview with tool args that normalize to a non-null record, one per
 * edit in preview order, the layer records ride on the FIRST row only (`layersRiddenBy`), and a preview without tool
 * args publishes its layer with no row.
 *
 * ALSO MIRRORED: the dirty-layer pass (a layer still holding `tmpCanvas` is saved as a detached copy and asks for a cache
 * promotion: `presentations`), `deferDispatch` (no row is planned; `publication: 'none'`), and the no-edit branch
 * (`publication: 'runtime-presentation'`).
 *
 * LEFT TO THE CALLER. The text-tool branch of `commitDirtyTool` is not mirrored. The mounted and refusing-edits guard stays
 * with the caller, and so does logging what `excluded` reports. The live loop also deletes the previews before it
 * publishes; INTEGRATION below proposes deleting them only after the last dispatch.
 *
 * ONE DELIBERATE DIFFERENCE. When `planHistoryAppend` throws, the existing loop logs and records a legacy item with no
 * durable entry, and carries on. Here the default (`planFailure: 'refuse'`) refuses the whole batch with
 * `plan-failed`; `'legacy-fallback'` reproduces today's behaviour so the two can be compared. Which one production wants
 * is the integration owner's call. Any OTHER injected function that throws (filter refusal, normalize, raster retention)
 * is reported as `callback-failed`; malformed input as `invalid-input`.
 *
 * ASSUMPTIONS THE CALLER MUST KEEP (not enforced here): the frame and the timeline are read ONCE. `commitDirtyTool`
 * re-reads the store before every append, which is equivalent only while no earlier row's dispatch changes the frame or
 * the revision beyond the planned append (row 0 publishes layers only, so today it does not) and while the durable
 * rebuild fallback in the dispatcher does not alter the legacy timeline. The revision check is made once, up front; a
 * revision that moves between two dispatches is the caller's to detect. A test against the real reducer/dispatcher is the
 * integration owner's gate, not covered here.
 *
 * DO NOT WIRE THE PROPOSAL BELOW AS WRITTEN (PEMSG-10974, PEWORK-1984). The first row carries every prepared layer, so a
 * refusal at a later row leaves pixels published that no History step records. The same holds for a preview that
 * normalizes to no row but changed pixels. Each row has to publish only its own layer, and consume its own exact preview,
 * once it is accepted.
 *
 * INTEGRATION (proposal for the single owner of useLayer/StoreContext, NOT applied): in `commitDirtyTool` replace the
 * collect-and-dispatch loop with `const batch = prepareLayerFlushBatch({...})`; on `refused` return null WITHOUT touching
 * `previewLayersRef`; on `prepared` follow `batch.publication`: `rows` dispatches `batch.rows` in order (row 0 carries
 * `{ updates: { layers: batch.layers } }`), `runtime-presentation` publishes `batch.layers`, `none` neither; only after that
 * delete the previews of `batch.consumes` from `previewLayersRef`, request `batch.presentations`, and return
 * `batch.layers`. `consumes` and `kept` name layers, not preview records: remove only the records that were passed in, so
 * a preview staged in the meantime survives.
 */

import type { DocumentFrame } from './document-frame.ts';
import { planHistoryAppend, type AppendBoundaryInput, type AppendBoundaryResult } from './history-append.ts';
import { updateHistoryTimeline, type HistoryTimeline } from './history-timeline.ts';
import { createHistoryItem } from './history-utils.ts';
import type { HistoryItem } from './history-types.ts';
import { sameLayerMaterializationInputs } from './layer-presentation.ts';
import type { Layer, LayerId, LayerPreviewRecord, LayersRecord } from './layer-types.ts';
import type { RasterFrame } from './raster-frame.ts';
import type { ToolArgs, ToolName } from './tool-types.ts';
import { readSelectionMove } from '../tools/moveSelection.ts';
import { TOOL_ACTION } from '../util/constants.ts';

export type PreviewCandidate = Readonly<{ layerId: LayerId; preview: LayerPreviewRecord }>;

export type RevisionStamp = Readonly<{ documentId: string; documentRevision: number }>;

export type ExclusionReason =
  | 'gallery-draft'
  | 'selection-move-draft'
  | 'filter-refused'
  | 'removed-layer'
  | 'no-base-layer'
  | 'inputs-changed'
  | 'locked-layer';

export type FlushBatchInput = Readonly<{
  /** The staged previews, in the order the preview store iterates them (which is the order rows are produced in). */
  candidates: readonly PreviewCandidate[];
  /** The live layer record at the flush. */
  liveLayers: LayersRecord;
  /** A scoped flush looks at this layer only. */
  ownedLayerId?: LayerId;
  /** The Filter Gallery draft records; consulted only on an unscoped flush. */
  galleryDrafts?: ReadonlySet<LayerPreviewRecord>;
  /** The store's timeline at the flush; chained across the batch exactly as the reducer chains an append. */
  timeline: HistoryTimeline;
  currentFrame: DocumentFrame;
  /** The document this flush was requested for, and the one the store holds now. */
  expected: RevisionStamp;
  live: RevisionStamp;
  /**
   * The record to keep for a preview's tool args, or null when nothing is recorded (an identity transform). `live` is the
   * layer as it stands before the preview is rebased onto it.
   */
  normalizeArgs: (layer: Layer, args: ToolArgs, live: Layer) => ToolArgs | object | null;
  /** A refusal for a tool that cannot run here (a missing canvas filter), or null. */
  filterRefusal?: (toolName: ToolName, args?: ToolArgs) => Error | null;
  /** Whether the committed layer keeps the live layer's bitmap (layer-operation and geometry processors). */
  retainsSourceRaster?: (preview: LayerPreviewRecord) => boolean;
  /** Leave the preview store alone (autosave snapshots): `consumes` is then empty. */
  preservePreviewState?: boolean;
  /** Mirror of `commitDirtyTool`'s `deferDispatch`: the caller publishes the layers itself, so no row is planned or dispatched. */
  deferDispatch?: boolean;
  planFailure?: 'refuse' | 'legacy-fallback';
  /** The history planner; injectable so a failure can be produced at a chosen edit. */
  plan?: (input: AppendBoundaryInput) => AppendBoundaryResult;
}>;

export type PreparedRow = Readonly<{
  index: number;
  layerId: LayerId;
  historyItem: HistoryItem;
  durableEntry: AppendBoundaryResult['durableEntry'] | undefined;
  durableDiagnostics: AppendBoundaryResult['diagnostics'] | undefined;
  /** The timeline this row was planned against, and the one it leaves behind (the next row's base). */
  timelineBefore: HistoryTimeline;
  timelineAfter: HistoryTimeline;
}>;

export type PreparedFlushBatch = Readonly<{
  kind: 'prepared';
  rows: readonly PreparedRow[];
  /** `liveLayers` with every flushed preview's rebased layer; what the first row publishes. */
  layers: LayersRecord;
  /** The index of the row that carries `layers`, or null when no row exists (then `layers` is published directly). */
  layersRiddenBy: 0 | null;
  /**
   * What the caller does with `layers`: `rows` dispatches `rows` (row 0 carries the layers); `runtime-presentation` has
   * no logical change to record and publishes `layers` through the presentation boundary; `none` publishes nothing
   * (a deferred call, or a flush that changed nothing). Either way `layers` is what the caller returns.
   */
  publication: 'rows' | 'runtime-presentation' | 'none';
  /** Ids of `layers` records that ask for a cache promotion after publication (empty when previews are preserved). */
  presentations: readonly LayerId[];
  /** Layer ids whose previews the caller deletes after the LAST dispatch (empty when previews are preserved). */
  consumes: readonly LayerId[];
  /** Previews that stay in the store (Filter Gallery drafts and a held selection move, on an unscoped flush). */
  kept: readonly LayerId[];
  excluded: readonly Readonly<{ layerId: LayerId; reason: ExclusionReason }>[];
  finalTimeline: HistoryTimeline;
}>;

export type FlushBatchRefusalCode =
  'stale-revision' | 'plan-failed' | 'duplicate-layer' | 'invalid-input' | 'callback-failed';

export type RefusedFlushBatch = Readonly<{
  kind: 'refused';
  code: FlushBatchRefusalCode;
  /** The failing row index (planning order), when the refusal belongs to one edit. */
  index?: number;
  layerId?: LayerId;
  message: string;
}>;

export type FlushBatchOutcome = PreparedFlushBatch | RefusedFlushBatch;

const refuse = (
  code: FlushBatchRefusalCode,
  message: string,
  extra: { index?: number; layerId?: LayerId } = {}
): RefusedFlushBatch => ({ kind: 'refused', code, message, ...extra });

const isLayerLocked = (layer: Layer): boolean => layer.locked === true;

/** The layer a preview publishes: its pixels and geometry, over the live layer's independent properties. */
function rebase(preview: LayerPreviewRecord, live: Layer, retainsSourceRaster: boolean): Layer {
  return {
    ...preview.layer,
    name: live.name,
    isBedrock: live.isBedrock,
    visible: live.visible,
    opacity: live.opacity,
    ...(Object.hasOwn(live, 'fillOpacity') ? { fillOpacity: live.fillOpacity } : {}),
    locked: live.locked,
    blendMode: live.blendMode,
    order: live.order,
    ...(retainsSourceRaster ? { bitmap: live.bitmap } : {}),
    pos: { ...preview.layer.pos },
    operations: [...preview.layer.operations],
  } as Layer;
}

/**
 * Validate and plan the whole flush. Pure in that nothing outside the result changes and no input is mutated; the
 * outcome is the same for the same input EXCEPT the ids `createHistoryItem` mints for the history rows (a fresh uuid per
 * call). Never throws for a bad batch: malformed input is `invalid-input`; a `plan` that throws is `plan-failed` (or, with
 * `planFailure: 'legacy-fallback'`, a legacy row); any other injected function that throws (`normalizeArgs`,
 * `filterRefusal`, `retainsSourceRaster`) is `callback-failed`.
 */
export function prepareLayerFlushBatch(input: FlushBatchInput): FlushBatchOutcome {
  try {
    return prepare(input);
  } catch (error) {
    return refuse('callback-failed', error instanceof Error ? error.message : String(error));
  }
}

/** A staged preview as the caller must hand it over: a layer id and a preview record that carries its layer. */
function isCandidate(candidate: unknown): candidate is PreviewCandidate {
  if (typeof candidate !== 'object' || candidate === null) return false;
  const { layerId, preview } = candidate as { layerId?: unknown; preview?: { layer?: unknown } | null };
  return (
    typeof layerId === 'string' &&
    typeof preview === 'object' &&
    preview !== null &&
    typeof preview.layer === 'object' &&
    preview.layer !== null
  );
}

function prepare(input: FlushBatchInput): FlushBatchOutcome {
  if (
    !input ||
    !Array.isArray(input.candidates) ||
    !input.expected ||
    !input.live ||
    !input.timeline ||
    input.liveLayers === null ||
    typeof input.liveLayers !== 'object'
  ) {
    return refuse('invalid-input', 'candidates must be an array and liveLayers an object');
  }
  if (!input.candidates.every(isCandidate)) {
    return refuse('invalid-input', 'every candidate needs a layerId and a preview with a layer');
  }
  if (
    input.expected.documentId !== input.live.documentId ||
    input.expected.documentRevision !== input.live.documentRevision
  ) {
    return refuse('stale-revision', 'the document changed since the flush was requested');
  }
  const seen = new Set<LayerId>();
  for (const { layerId } of input.candidates) {
    if (seen.has(layerId)) return refuse('duplicate-layer', `layer ${layerId} is staged twice`, { layerId });
    seen.add(layerId);
  }

  const plan = input.plan ?? planHistoryAppend;
  const committed: LayersRecord = { ...input.liveLayers };
  const edits: Array<{ layerId: LayerId; args: ToolArgs | object; rasterFrame?: RasterFrame }> = [];
  const excluded: Array<{ layerId: LayerId; reason: ExclusionReason }> = [];
  const kept: LayerId[] = [];
  const consumes: LayerId[] = [];
  const galleryDrafts = input.ownedLayerId ? null : (input.galleryDrafts ?? null);
  const pendingPresentations = new Map<LayerId, Layer>();
  let hasPreviewLayers = false;

  for (const { layerId, preview } of input.candidates) {
    // Ownership first: a preview the caller does not own is not this flush's business, flushed or consumed.
    if (input.ownedLayerId && layerId !== input.ownedLayerId) continue;
    if (galleryDrafts?.has(preview)) {
      kept.push(layerId);
      excluded.push({ layerId, reason: 'gallery-draft' });
      continue;
    }
    // Publishing a held selection move's pixels alone would leave its outline behind.
    if (!input.ownedLayerId && readSelectionMove(preview.toolArgs)) {
      kept.push(layerId);
      excluded.push({ layerId, reason: 'selection-move-draft' });
      continue;
    }
    consumes.push(layerId);
    const toolName = (preview.toolArgs as ToolArgs | undefined)?.toolName;
    if (toolName && input.filterRefusal?.(toolName, preview.toolArgs as ToolArgs)) {
      excluded.push({ layerId, reason: 'filter-refused' });
      continue;
    }
    const live = input.liveLayers[layerId];
    if (!live) {
      excluded.push({ layerId, reason: 'removed-layer' });
      continue;
    }
    if (preview.toolArgs) {
      if (!preview.baseLayer) {
        excluded.push({ layerId, reason: 'no-base-layer' });
        continue;
      }
      if (!sameLayerMaterializationInputs(preview.baseLayer, live)) {
        excluded.push({ layerId, reason: 'inputs-changed' });
        continue;
      }
      if (isLayerLocked(live)) {
        excluded.push({ layerId, reason: 'locked-layer' });
        continue;
      }
    }
    const layer = rebase(preview, live, input.retainsSourceRaster?.(preview) === true);
    committed[layerId] = layer;
    hasPreviewLayers = true;
    if (preview.toolArgs) {
      const args = input.normalizeArgs(layer, preview.toolArgs, live);
      const rasterFrame = preview.rasterFrame ? { ...preview.rasterFrame } : undefined;
      if (args) edits.push({ layerId, args, ...(rasterFrame ? { rasterFrame } : {}) });
    }
  }

  // Every remaining dirty layer is saved as a detached copy and asks for promotion (a scoped flush: its own layer only).
  for (const layer of Object.values(committed)) {
    if (input.ownedLayerId && layer.id !== input.ownedLayerId) continue;
    if (layer.tmpCanvas) {
      const detached = { ...layer, pos: { ...layer.pos } };
      pendingPresentations.set(detached.id, detached);
      committed[layer.id] = detached;
      hasPreviewLayers = true;
    }
  }

  // Plan EVERY row on a timeline chained by the reducer's own append transition. Nothing is returned until all succeed.
  const rows: PreparedRow[] = [];
  let timeline = input.timeline;
  for (const [index, edit] of (input.deferDispatch ? [] : edits).entries()) {
    const item = {
      layerId: edit.layerId,
      actionName: TOOL_ACTION,
      args: edit.args,
      ...(edit.rasterFrame ? { rasterFrame: edit.rasterFrame } : {}),
    } as const;
    let planned: AppendBoundaryResult | undefined;
    try {
      planned = plan({
        item,
        timeline,
        currentFrame: input.currentFrame,
        currentLayer: committed[edit.layerId],
      });
    } catch (error) {
      if (input.planFailure !== 'legacy-fallback') {
        return refuse('plan-failed', error instanceof Error ? error.message : String(error), {
          index,
          layerId: edit.layerId,
        });
      }
    }
    const historyItem = planned?.entry ?? createHistoryItem(item);
    const timelineAfter = updateHistoryTimeline(timeline, { type: 'append', entry: historyItem });
    rows.push({
      index,
      layerId: edit.layerId,
      historyItem,
      durableEntry: planned?.durableEntry,
      durableDiagnostics: planned?.diagnostics,
      timelineBefore: timeline,
      timelineAfter,
    });
    timeline = timelineAfter;
  }

  return {
    kind: 'prepared',
    rows,
    layers: committed,
    layersRiddenBy: rows.length > 0 ? 0 : null,
    publication: !hasPreviewLayers || input.deferDispatch ? 'none' : edits.length > 0 ? 'rows' : 'runtime-presentation',
    presentations: input.preservePreviewState ? [] : [...pendingPresentations.keys()],
    consumes: input.preservePreviewState ? [] : consumes,
    kept,
    excluded,
    finalTimeline: timeline,
  };
}
