import type { Layer, LayerId, LayerPreviewRecord, LayersRecord } from '../contexts/layer-types.ts';
import { sameLayerMaterializationInputs } from '../contexts/layer-presentation.ts';
import { EMPTY_FILTER_STACK, type FilterStack } from '../filters/filter-stack.ts';
import type { FilterToolArgs } from '../tools/filter.ts';
import { saveLastSettings } from '../util/settings.ts';

/**
 * A Filter Gallery stack is a DRAFT bound to the layer it was first previewed on (PEWORK-240), and
 * so is a filter command's dialog session, `Filter ▸ Blur ▸ Gaussian Blur…` (PEWORK-245,
 * `useFilterDialog`). Both register here as draft owners, so the tool switch, the layer commands,
 * export and autosave treat a dialog's preview exactly as they treat the gallery's.
 *
 * Every other preview in the app is committed when the user moves on: `goToTool` runs an unscoped
 * `commitDirtyTool()`, which records Brightness/Contrast, Levels or Free Transform as a history
 * state. The gallery is different, as Photoshop's modal gallery is: leaving it, or moving to
 * another layer or document, discards the draft and records nothing. `useFilterGallery` owns the
 * draft while the panel is open; this module holds what the tool switch and the layer commands
 * need as well, because both commit before the panel can react: the switch before the panel
 * unmounts, and New Layer, Layer via Copy, Merge or Layer from Background while it stays open.
 * Every other unscoped flush (export, autosave) leaves the draft out and keeps it previewing
 * (`filterGalleryDraftPreviews`).
 *
 * **Race control.** A cleanup may remove only the preview it installed. The draft records the
 * document, the layer and the exact preview record `tempUpdateLayer` put in that layer's slot
 * (`useLayer.ts` writes a new record object on every preview), and a cleanup deletes the slot only
 * while it is the same document and that very record is still there. A newer preview in the slot,
 * of Curves, Levels or another Filter Gallery stack, is never removed by an older draft's cleanup.
 */

/** The document a draft belongs to. */
export type DraftDocument = Readonly<{ documentId: string; documentRevision: number }>;

/** What any filter draft holds to own its preview: its document, its layer and the record it installed. */
export type FilterPreviewDraft = DraftDocument &
  Readonly<{
    layerId: LayerId;
    /** The committed layer inputs this draft is authorized to filter. */
    baseLayer: Layer;
    /**
     * The preview record this draft installed in the layer's slot, or `null` while it shows none
     * (the stack was refused, the preview is switched off, or Apply has already removed it).
     */
    entry: LayerPreviewRecord | null;
  }>;

export type FilterGalleryDraft = FilterPreviewDraft &
  Readonly<{
    /** History scope at the last preview; any mismatch makes the cached raster ineligible for reuse. */
    branchRevision: number;
    historyIndex: number;
    /** Monotonic owner token; delayed callbacks may act only on the draft they captured. */
    generation: number;
    /** The stack last previewed (or refused) for this layer; Apply commits only this stack. */
    stack: FilterStack;
  }>;

type PreviewSlots = Readonly<Record<LayerId, LayerPreviewRecord | undefined>>;

/** Whether `preview` is a Filter Gallery preview rather than another tool's. */
export function isFilterGalleryPreview(preview: { toolArgs?: { toolName?: string } } | undefined): boolean {
  return preview?.toolArgs?.toolName === 'filter';
}

export const sameDraftDocument = (draft: DraftDocument, current: DraftDocument): boolean =>
  draft.documentId === current.documentId && draft.documentRevision === current.documentRevision;

/**
 * Whether the draft's preview is still exactly the record it installed, in the same document. A
 * draft that installed nothing owns nothing.
 */
export function ownsPreviewSlot(
  draft: FilterPreviewDraft,
  current: DraftDocument & Readonly<{ layers: LayersRecord }>,
  previews: PreviewSlots
): boolean {
  const layer = current.layers[draft.layerId];
  return (
    draft.entry !== null &&
    sameDraftDocument(draft, current) &&
    previews[draft.layerId] === draft.entry &&
    !!layer &&
    sameLayerMaterializationInputs(draft.baseLayer, layer)
  );
}

/**
 * Removes the draft's preview, and only it: nothing happens unless `ownsPreviewSlot`. Records
 * nothing. Returns whether a preview was removed.
 */
export function releaseDraftPreview(
  draft: FilterPreviewDraft,
  current: DraftDocument & Readonly<{ layers: LayersRecord }>,
  previews: PreviewSlots,
  cancelLayerPreview: (layerId: LayerId) => void
): boolean {
  if (!ownsPreviewSlot(draft, current, previews)) return false;
  cancelLayerPreview(draft.layerId);
  return true;
}

/** A mounted gallery or an open filter dialog, as the commands that must not commit its draft see it. */
export type FilterGalleryDraftOwner = Readonly<{
  /**
   * Ends the draft, removing only the preview record it installed. `emptyPanel` asks the gallery
   * to empty the stack its panel shows, for a discard the panel stays open through. A filter dialog
   * closes, as Cancel would, either way.
   */
  discard: (emptyPanel: boolean) => void;
  /**
   * The preview record the draft installed, while it is still that very record in its layer's
   * slot in the same document (`ownsPreviewSlot`); otherwise `null`.
   */
  preview: () => LayerPreviewRecord | null;
}>;

/** The open galleries and filter dialogs, for the commands that must not commit a draft. */
const draftOwners = new Set<FilterGalleryDraftOwner>();

/** Registers a mounted gallery or an open filter dialog; returns the unregister function. */
export function registerFilterGalleryDraftOwner(owner: FilterGalleryDraftOwner): () => void {
  draftOwners.add(owner);
  return () => {
    draftOwners.delete(owner);
  };
}

/**
 * The preview records the open galleries' drafts installed and still own (PEWORK-262).
 *
 * An unscoped `commitDirtyTool()` that is not preceded by a discard (export from any of its four
 * entry points, and the autosave snapshot) skips exactly these records: it neither returns their
 * pixels nor records them, and it leaves them in their slots, so the draft keeps previewing and
 * its Apply or Cancel still works. Photoshop's gallery is modal and blocks export; exporting the
 * document without the draft and keeping it is the closest equivalent. The records are compared
 * by identity, so a newer record in the slot (Curves, Levels, another stack) is flushed as before.
 */
export function filterGalleryDraftPreviews(): ReadonlySet<LayerPreviewRecord> {
  const records = new Set<LayerPreviewRecord>();
  for (const owner of draftOwners) {
    const record = owner.preview();
    if (record) records.add(record);
  }
  return records;
}

/**
 * The tool switch's cleanup: every open gallery discards its own draft (each removes only the
 * preview it installed), and the gallery's remembered stack is emptied, so returning to the
 * gallery shows an empty stack rather than filters that no longer preview anywhere. Records
 * nothing. The panel is not asked to empty itself: it is about to unmount, and setting its tool
 * args now would race the switch to the next tool.
 */
export function discardFilterGalleryDrafts(): void {
  for (const owner of [...draftOwners]) owner.discard(false);
  saveLastSettings({ toolName: 'filter', stack: EMPTY_FILTER_STACK } satisfies FilterToolArgs);
}

/**
 * The cleanup of the layer commands that flush every pending preview with an unscoped
 * `commitDirtyTool()` before they act (PEWORK-261): New Layer, Layer via Copy and paste as a new
 * layer (`createBlankLayer`, `createLayerFromBitmap`), Merge (`mergeLayers`) and Layer from
 * Background (`convertBedrockLayer`), all in `useLayer.ts`. That flush is how Brightness/Contrast,
 * Levels or Free Transform reach history, but a gallery stack is a draft only Apply commits. So,
 * just before the flush, every open gallery discards its own draft (removing only the preview
 * record it installed) and empties its panel's stack; the gallery stays the current tool, and the
 * flush then finds nothing of the draft to record. Records nothing itself.
 */
export function discardFilterGalleryDraftsBeforeLayerCommand(): void {
  for (const owner of [...draftOwners]) owner.discard(true);
}
