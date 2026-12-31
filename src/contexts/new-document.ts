import { NEW_LAYER_ACTION } from '../util/constants.ts';
import { documentFrameFromSize } from './document-frame.ts';
import type { DocumentResolution } from './document-resolution.ts';
import type { Size } from './general-types.ts';
import { createHistoryItem } from './history-utils.ts';
import type { BlankLayerSource, Layer } from './layer-types.ts';
import { createLayerSource } from './layer-utils.ts';
import type { NewDocumentBlankParams } from './tool-types.ts';

/**
 * The fields a document of one layer replaces the store's with. Shared by the replacement that File > New and a file open
 * make and by the New that opens beside the current photo, so the two cannot come to differ.
 */
export function newDocumentUpdates(
  layer: Layer,
  newDocument: Readonly<{ size: Size; hasUnsavedChanges: boolean; fileName: string; resolution?: DocumentResolution }>
) {
  return {
    layers: { [layer.id]: layer },
    activeLayerId: layer.id,
    deletedLayers: {},
    totalSize: { ...newDocument.size },
    documentFrame: documentFrameFromSize(newDocument.size),
    documentResolution: newDocument.resolution ?? null,
    fileName: newDocument.fileName,
    hasImage: true,
    hasUnsavedChanges: newDocument.hasUnsavedChanges,
    selections: [],
    activeSelectionId: null,
    selectionDraft: { status: 'idle' as const },
    selectionCleared: null,
  };
}

/**
 * What File > New asks for, as a document: its one blank layer and first History entry. The layer already holds its raster
 * as the bitmap a drawn layer ends up with, so there is one raster, under the one identity the memory ledger charges.
 */
export function createBlankDocument({ resolution, ...params }: NewDocumentBlankParams) {
  const source: BlankLayerSource = { kind: 'blank', ...params };
  const drawn = createLayerSource({ layers: {}, source, issuedNames: [] });
  const canvas = drawn.tmpCanvas as OffscreenCanvas;
  let bitmap: ImageBitmap;
  try {
    bitmap = canvas.transferToImageBitmap();
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
  const layer: Layer = { ...drawn, bitmap, tmpCanvas: null };
  const entry = createHistoryItem({
    layerId: layer.id,
    layerName: layer.name,
    actionName: NEW_LAYER_ACTION,
    layerSource: source,
  });
  const size = { ...params.size };
  return {
    bitmap,
    size,
    history: [entry],
    updates: newDocumentUpdates(layer, { size, hasUnsavedChanges: true, fileName: '', resolution }),
  };
}

/**
 * An untitled canvas nothing has been done to, such as the blank one a session can start on. It holds nothing to keep, so
 * New and Open replace it rather than leave an empty tab beside what they open.
 */
export function isUntouchedCanvas({
  fileName,
  hasUnsavedChanges,
  history,
}: Readonly<{ fileName: string; hasUnsavedChanges: boolean; history: readonly unknown[] }>) {
  return !fileName && !hasUnsavedChanges && history.length <= 1;
}
