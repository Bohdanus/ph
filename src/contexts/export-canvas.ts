import type { DocumentFrame } from './document-frame.ts';
import { documentFrameSize, resolveDocumentFrame } from './document-frame.ts';
import type { LayersRecord } from './layer-types.ts';
import type { Size } from './general-types.ts';
import type { DurableComposite } from './durable-compositor.ts';
import type { DurableReplayResult } from './durable-replay.ts';
import { drawLayersToCanvas } from './layer-renderer.ts';
import { retireCanvas } from './retire-canvas.ts';
import { getSortedLayersArray } from './layer-utils.ts';

export type DurableExportRecords = Readonly<{
  layers: LayersRecord;
  size: Size;
  frame: DocumentFrame;
}>;

/**
 * Adapts a complete durable replay/materialization pair to the existing raster
 * and PSD export contracts. The composite owns the bitmaps; this adapter only
 * borrows them until the caller releases the composite after encoding.
 */
export function durableExportRecords(replay: DurableReplayResult, composite: DurableComposite): DurableExportRecords {
  const layers: LayersRecord = {};
  for (const { snapshot } of Object.values(replay.layers)) {
    const materialized = composite.layers[snapshot.id];
    layers[snapshot.id] = {
      id: snapshot.id,
      name: snapshot.name,
      isBedrock: snapshot.isBedrock,
      bitmap: materialized?.bitmap ?? null,
      tmpCanvas: null,
      visible: snapshot.visible,
      opacity: snapshot.opacity,
      fillOpacity: snapshot.fillOpacity,
      locked: snapshot.locked,
      blendMode: snapshot.blendMode,
      order: snapshot.order,
      pos: materialized?.bounds ?? snapshot.pos,
      presentationBounds: null,
      operations: [],
    };
  }
  return {
    layers,
    size: documentFrameSize(replay.frame),
    frame: replay.frame,
  };
}

/** The pixel size `renderExportCanvas` will produce for these inputs, without creating anything. */
export function exportCanvasSize(size: Size, frame?: DocumentFrame): Size {
  return documentFrameSize(resolveDocumentFrame(size, frame));
}

/**
 * Builds the surface a raster export encodes from.
 *
 * WHY THIS EXISTS. Export used to be handed the visible workspace canvas
 * (`canvasRef.current`) by `DesktopHeader`, `MobileHeader` and `MobileMenuDrawer`, which
 * made the surface that decides exported file dimensions the same surface the user looks
 * at. That is a real product invariant today — the export is the document at the document
 * resolution, so image pixels are document pixels — but it is only incidental: nothing
 * stopped a change to the DISPLAY canvas from silently changing what every export
 * produced, and three gates (`e2e/export/visual-regression.spec.ts`,
 * `e2e/export/helpers.ts`, `e2e/helpers/image-comparison.ts`) would all have gone red
 * together. `docs/archive/CANVAS-RESOLUTION-PLAN.md` records this as D1.
 *
 * The export path is now the same shape as the PSD path, which has always been decoupled:
 * `psd-utils.ts` takes `(layers, size, documentFrame)` and rasterizes through
 * `drawLayerSource` into its own canvases. Neither branch reads the display surface any
 * more, so raising the display resolution is a display-only change.
 *
 * Both export formats resolve the same document frame: a valid frame owns the output extent
 * and coordinate origin, while a missing or invalid frame falls back to the frame implied
 * by `size`. `resolveDocumentFrame()` is the shared boundary so raster and PSD exports cannot
 * disagree about frame validity or document dimensions.
 */
export function renderExportCanvas(layers: LayersRecord, size: Size, frame?: DocumentFrame): HTMLCanvasElement {
  const documentFrame = resolveDocumentFrame(size, frame);
  const canvas = document.createElement('canvas');
  try {
    const published = drawLayersToCanvas(
      canvas,
      getSortedLayersArray(layers),
      documentFrame,
      undefined,
      1,
      false,
      'export'
    );
    const { width, height } = documentFrameSize(documentFrame);
    if (!published || canvas.width !== width || canvas.height !== height) {
      throw new Error('Unable to render the document for export');
    }
    return canvas;
  } catch (error) {
    // The encoder never receives a failed target. Only this call owns it.
    retireCanvas(canvas);
    throw error;
  }
}
