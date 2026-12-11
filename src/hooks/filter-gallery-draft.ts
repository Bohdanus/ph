import type { LayerId, LayerPreviewRecord } from '../contexts/layer-types.ts';
import { EMPTY_FILTER_STACK, type FilterStack } from '../filters/filter-stack.ts';
import type { FilterToolArgs } from '../tools/filter.ts';
import { saveLastSettings } from '../util/settings.ts';

/**
 * A Filter Gallery stack is a DRAFT bound to the layer it was first previewed on (PEWORK-240).
 *
 * Every other preview in the app is committed when the user moves on: `goToTool` runs an unscoped
 * `commitDirtyTool()`, which records Brightness/Contrast, Levels or Free Transform as a history
 * state. The gallery is different, as Photoshop's modal gallery is: leaving it, or moving to
 * another layer or document, discards the draft and records nothing. `useFilterGallery` owns the
 * draft while the panel is open; this module holds what the tool switch needs as well, because the
 * switch commits before the panel unmounts, so the panel cannot wait for its own unmount.
 *
 * **Race control.** A cleanup may remove only the preview it installed. The draft records the
 * document, the layer and the exact preview record `tempUpdateLayer` put in that layer's slot
 * (`useLayer.ts` writes a new record object on every preview), and a cleanup deletes the slot only
 * while it is the same document and that very record is still there. A newer preview in the slot,
 * of Curves, Levels or another Filter Gallery stack, is never removed by an older draft's cleanup.
 */

/** The document a draft belongs to. */
export type DraftDocument = Readonly<{ documentId: string; documentRevision: number }>;

export type FilterGalleryDraft = DraftDocument &
  Readonly<{
    layerId: LayerId;
    /** The stack last previewed (or refused) for this layer; Apply commits only this stack. */
    stack: FilterStack;
    /**
     * The preview record this draft installed in the layer's slot, or `null` while it shows none
     * (the stack was refused, or Apply has already removed the preview).
     */
    entry: LayerPreviewRecord | null;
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
export function ownsPreviewSlot(draft: FilterGalleryDraft, current: DraftDocument, previews: PreviewSlots): boolean {
  return draft.entry !== null && sameDraftDocument(draft, current) && previews[draft.layerId] === draft.entry;
}

/**
 * Removes the draft's preview, and only it: nothing happens unless `ownsPreviewSlot`. Records
 * nothing. Returns whether a preview was removed.
 */
export function releaseDraftPreview(
  draft: FilterGalleryDraft,
  current: DraftDocument,
  previews: PreviewSlots,
  cancelLayerPreview: (layerId: LayerId) => void
): boolean {
  if (!ownsPreviewSlot(draft, current, previews)) return false;
  cancelLayerPreview(draft.layerId);
  return true;
}

/** The open galleries' discard functions, for the tool switch. */
const draftOwners = new Set<() => void>();

/** Registers a mounted gallery's discard function; returns the unregister function. */
export function registerFilterGalleryDraftOwner(discard: () => void): () => void {
  draftOwners.add(discard);
  return () => {
    draftOwners.delete(discard);
  };
}

/**
 * The tool switch's cleanup: every open gallery discards its own draft (each removes only the
 * preview it installed), and the gallery's remembered stack is emptied, so returning to the
 * gallery shows an empty stack rather than filters that no longer preview anywhere. Records
 * nothing.
 */
export function discardFilterGalleryDrafts(): void {
  for (const discard of [...draftOwners]) discard();
  saveLastSettings({ toolName: 'filter', stack: EMPTY_FILTER_STACK } satisfies FilterToolArgs);
}
