/**
 * Sample All Layers: the pixels an edit READS come from the visible document composite, while the
 * pixels it WRITES stay on the active layer. The Smudge tool picks colour up from it; the Paint
 * Bucket's All Layers finds its region in it (`createAllLayersFillMask` in `fill.ts`); the Clone
 * Stamp's Sample copies from it, where Current & Below composites only up to the painted layer
 * (`documentSampleStack`).
 *
 * Adobe's Smudge options: "Sample All Layers: Smudges by using color data from all visible layers.
 * If this is deselected, the Smudge tool uses colors from only the active layer." (Photoshop CS3
 * user guide, quoted in `src/tools/descriptions/focus.notes.md`.)
 *
 * A raster processor receives one layer's bitmap, so the composite is supplied beside it by every
 * path that runs the processor, and each builds it from the document AS IT WAS when the stroke
 * started:
 * - the live preview composites the committed layers (`tempUpdateLayer` in `useLayer.ts`), never
 *   a preview, so the preview equals the commit;
 * - legacy history replay composites the layers replayed up to the stroke (`applyRasterTool` in
 *   `useHistory.ts`, fed by `replayHistory`);
 * - durable replay captures the layer map at the stroke (`replayDurableDocument`) and composites
 *   it with the durable compositor when the stroke's layer is materialized.
 *
 * The composite is the stroke-start state, never updated while the stroke runs: that is exactly the
 * Smudge engine's default frozen pickup (`pickupSource: 'snapshot'` in `src/util/smudge-engine.ts`),
 * with the composite standing in for the layer's own frozen copy.
 */

import type { BitmapSource } from '../contexts/general-types.ts';

/** The visible document composite at stroke start. Its pixel (0, 0) covers document `(x, y)`. */
export type DocumentSample = Readonly<{
  bitmap: BitmapSource;
  x: number;
  y: number;
}>;

/**
 * Where a live stroke keeps the composite's pixels: its first render reads them back, and every later
 * preview and the commit reuse them. The gesture owns it and drops it when the stroke ends. A replay
 * has none, and reads once for its one history entry.
 */
export type DocumentSampleReadback = { pixels?: ImageData };

/**
 * Whether a recorded raster-processor edit reads from the document composite. A version-2 Smudge
 * stroke stamped with `sampleAllLayers: true` does (the version-1 renderer predates the option), and
 * so does a Paint Bucket fill stamped with it, and a Clone Stamp stroke stamped with either composite
 * `sample`. Every record without the field keeps reading its own layer.
 *
 * Takes plain record fields so the pure durable reducer can ask without importing the tool
 * registry.
 */
export const requiresDocumentSample = (args: Readonly<Record<string, unknown>> | null | undefined): boolean =>
  (args?.sampleAllLayers === true &&
    (args.toolName === 'paint-bucket' || (args.toolName === 'smudge' && args.algorithm === 2))) ||
  (args?.toolName === 'clone-stamp' && (args.sample === 'current-and-below' || args.sample === 'all-layers'));

/**
 * The layers that composite is built from, out of `bottomToTop` (every layer in stacking order).
 * Current & Below stops at the painted layer, inclusive; every other reading takes them all.
 */
export const documentSampleStack = <T>(
  bottomToTop: T[],
  args: Readonly<Record<string, unknown>>,
  isPainted: (layer: T) => boolean
): T[] =>
  args.toolName === 'clone-stamp' && args.sample === 'current-and-below'
    ? bottomToTop.slice(0, bottomToTop.findIndex(isPainted) + 1)
    : bottomToTop;

/** The error every path raises when a stroke that must read the composite was given none. */
export class DocumentSampleMissingError extends Error {
  constructor(toolName: string) {
    super(`${toolName}: a stroke that samples other layers was replayed without a document composite`);
    this.name = 'DocumentSampleMissingError';
  }
}
