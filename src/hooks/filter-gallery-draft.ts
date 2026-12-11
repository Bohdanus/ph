import type { LayerId, LayerPreviewRecord } from '../contexts/layer-types.ts';
import { EMPTY_FILTER_STACK } from '../filters/filter-stack.ts';
import type { FilterToolArgs } from '../tools/filter.ts';
import { saveLastSettings } from '../util/settings.ts';

/**
 * A Filter Gallery stack is a DRAFT bound to the layer it was first previewed on (PEWORK-240).
 *
 * Every other preview in the app is committed when the user moves on: `goToTool` runs an unscoped
 * `commitDirtyTool()`, which records Brightness/Contrast, Levels or Free Transform as a history
 * state. The gallery is different, as Photoshop's modal gallery is: leaving it, or moving to
 * another layer or document, discards the draft and records nothing. `useFilterGallery` owns the
 * draft while the panel is open; this module is the part the tool switch needs, because the switch
 * commits before the panel unmounts, so the panel cannot discard its own draft in time.
 */

/** Whether `preview` is a Filter Gallery draft rather than another tool's preview. */
export function isFilterGalleryPreview(preview: { toolArgs?: { toolName?: string } } | undefined): boolean {
  return preview?.toolArgs?.toolName === 'filter';
}

/**
 * Discards every Filter Gallery draft and empties the gallery's remembered stack, so returning to
 * the gallery shows an empty stack rather than filters that no longer preview anywhere. Records
 * nothing. Returns the layers whose draft was discarded.
 */
export function discardFilterGalleryDrafts(
  previews: Readonly<Record<LayerId, Pick<LayerPreviewRecord, 'toolArgs'>>>,
  cancelLayerPreview: (layerId: LayerId) => void
): LayerId[] {
  const discarded = Object.entries(previews)
    .filter(([, preview]) => isFilterGalleryPreview(preview))
    .map(([layerId]) => layerId);
  for (const layerId of discarded) cancelLayerPreview(layerId);
  saveLastSettings({ toolName: 'filter', stack: EMPTY_FILTER_STACK } satisfies FilterToolArgs);
  return discarded;
}
