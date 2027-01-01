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

/** The one layer of File > New, drawn on a canvas its caller already holds, so no failure here can lose a raster. */
export function drawBlankLayer({ color, opacity, size, isBedrock }: NewDocumentBlankParams, canvas: OffscreenCanvas) {
  const source: BlankLayerSource = { kind: 'blank', color, opacity, size, isBedrock };
  return createLayerSource({ layers: {}, source, issuedNames: [], blankCanvas: canvas });
}

/**
 * What File > New asks for, as a document: that layer, holding its raster as the bitmap a drawn layer ends up with, and its
 * first History entry.
 */
export function blankDocument(drawn: Layer, bitmap: ImageBitmap, { size, resolution }: NewDocumentBlankParams) {
  const layer: Layer = { ...drawn, bitmap, tmpCanvas: null };
  const entry = createHistoryItem({
    layerId: layer.id,
    layerName: layer.name,
    actionName: NEW_LAYER_ACTION,
    layerSource: layer.source,
  });
  return {
    size: { ...size },
    history: [entry],
    updates: newDocumentUpdates(layer, { size, hasUnsavedChanges: true, fileName: '', resolution }),
  };
}

/**
 * The blank canvas a development session starts on: untitled, saved and with nothing done to it. New and Open replace it
 * rather than leave an empty tab beside what they open. Production starts with no document, so nothing there is replaced.
 */
export function isStartupPlaceholder({
  fileName,
  hasUnsavedChanges,
  history,
}: Readonly<{ fileName: string; hasUnsavedChanges: boolean; history: readonly unknown[] }>) {
  return import.meta.env.DEV && !fileName && !hasUnsavedChanges && history.length <= 1;
}
