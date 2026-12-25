import type { DocumentFrame } from './document-frame.ts';
import type { BitmapSource, Pos, Size } from './general-types.ts';
import { isRetainedPaintToolSource, type Layer, type LayersRecord } from './layer-types.ts';
import { MAX_IMAGE_SIZE_PIXELS } from '../util/raster-limits.ts';

/**
 * Crop with Delete Cropped Pixels on: every raster layer loses what lies outside the new frame. The
 * command, history replay and the durable materializer share these rules, so they agree.
 *
 * A layer keeps its place and the size of its raster. The pixels inside the frame are copied 1:1 in
 * the layer's own raster space, rounded outward, so nothing is resampled.
 */

/** A text or shape layer keeps its source. Everything else is pixels: no source, an image, a blank or a paint layer. */
export const isRasterLayer = ({ source }: Layer): boolean =>
  source?.kind !== 'tool' || isRetainedPaintToolSource(source);

const layerRaster = (layer: Layer): BitmapSource | null => layer.tmpCanvas ?? layer.bitmap;

const isUsable = (raster: BitmapSource | null): raster is BitmapSource =>
  !!raster && raster.width > 0 && raster.height > 0;

export const reachesOutside = (pos: Pos, frame: DocumentFrame): boolean =>
  pos.x < frame.x ||
  pos.y < frame.y ||
  pos.x + pos.width > frame.x + frame.width ||
  pos.y + pos.height > frame.y + frame.height;

/** Swallows the float error of a scaled edge that lands on a whole raster pixel. */
const EDGE_TOLERANCE = 1e-6;

function keptSpan(start: number, length: number, pixels: number, from: number, extent: number): [number, number] {
  const edge = (value: number) => ((value - start) * pixels) / length;
  const clamp = (value: number) => Math.min(pixels, Math.max(0, value));
  const first = clamp(Math.floor(edge(from) + EDGE_TOLERANCE));
  const last = clamp(Math.ceil(edge(from + extent) - EDGE_TOLERANCE));
  return [first, Math.max(0, last - first)];
}

/** The pixels of a `raster` placed at `pos` that touch `frame`, in raster coordinates. */
export function keptRasterRect(pos: Pos, raster: Size, frame: DocumentFrame): Pos {
  const [x, width] = keptSpan(pos.x, pos.width, raster.width, frame.x, frame.width);
  const [y, height] = keptSpan(pos.y, pos.height, raster.height, frame.y, frame.height);
  return { x, y, width, height };
}

/** The part a layer keeps, or null when the frame takes nothing from it. */
function trimmedRect(layer: Layer, frame: DocumentFrame): Pos | null {
  const raster = layerRaster(layer);
  if (!isRasterLayer(layer) || !reachesOutside(layer.pos, frame) || !isUsable(raster)) return null;
  const kept = keptRasterRect(layer.pos, raster, frame);
  return kept.width === raster.width && kept.height === raster.height ? null : kept;
}

const releaseCanvas = (canvas: OffscreenCanvas) => {
  canvas.width = 0;
  canvas.height = 0;
};

/** The most the empty-step check reads at once, per side: a 4 MB readback whatever the layer's size. */
const SCAN_TILE = 1024;

/** Whether this part of `raster` has a visible pixel, read a tile at a time. Unreadable counts as yes. */
function hasVisiblePixel(raster: BitmapSource, left: number, top: number, across: number, down: number): boolean {
  let canvas: OffscreenCanvas | null = null;
  try {
    canvas = new OffscreenCanvas(Math.min(across, SCAN_TILE), Math.min(down, SCAN_TILE));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return true;
    for (let row = 0; row < down; row += SCAN_TILE) {
      for (let column = 0; column < across; column += SCAN_TILE) {
        const width = Math.min(SCAN_TILE, across - column);
        const height = Math.min(SCAN_TILE, down - row);
        // No clear between tiles: the scan stops at the first tile that leaves anything behind.
        context.drawImage(raster, left + column, top + row, width, height, 0, 0, width, height);
        const { data } = context.getImageData(0, 0, width, height);
        for (let alpha = 3; alpha < data.length; alpha += 4) if (data[alpha]) return true;
      }
    }
    return false;
  } catch {
    return true;
  } finally {
    if (canvas) releaseCanvas(canvas);
  }
}

/** Whether `raster` holds a visible pixel outside `kept`. */
function holdsPixelsOutside(raster: BitmapSource, { x, y, width, height }: Pos): boolean {
  const strips = [
    [0, 0, raster.width, y],
    [0, y + height, raster.width, raster.height - y - height],
    [0, y, x, height],
    [x + width, y, raster.width - x - width, height],
  ] as const;
  return strips.some(
    ([left, top, across, down]) => across > 0 && down > 0 && hasVisiblePixel(raster, left, top, across, down)
  );
}

/**
 * Whether any layer would lose pixels, which makes a crop to the current frame an edit. A trimmed layer
 * still reaches past the frame, so its pixels are read: deleting twice must not record an empty step.
 */
export const hasCroppedPixels = (layers: LayersRecord, frame: DocumentFrame): boolean =>
  Object.values(layers).some((layer) => {
    const kept = trimmedRect(layer, frame);
    return kept !== null && holdsPixelsOutside(layerRaster(layer)!, kept);
  });

const area = ({ width, height }: Size) => width * height;

/**
 * Why these layers cannot be trimmed to `frame`, or null. It reads sizes only and allocates nothing:
 * the existing rasters and one full-size copy per trimmed layer exist at once.
 */
export function deleteCroppedRefusal(layers: LayersRecord, frame: DocumentFrame): string | null {
  let pixels = 0;
  for (const layer of Object.values(layers)) {
    const [operation] = layer.operations;
    if (operation) {
      const edit = operation.kind === 'affine-transform' ? 'transform' : operation.args.toolName;
      return `Layer "${layer.name}" has an editable ${edit} that Delete Cropped Pixels cannot trim. Undo it or merge the layers first.`;
    }
    const raster = layerRaster(layer);
    if (isUsable(raster)) pixels += area(raster) * (trimmedRect(layer, frame) ? 2 : 1);
    else if (isRasterLayer(layer) && reachesOutside(layer.pos, frame)) {
      return `Layer "${layer.name}" has no pixels to delete.`;
    }
  }
  if (pixels > MAX_IMAGE_SIZE_PIXELS) {
    return `Deleting the cropped pixels needs too much memory. The old and new layers together may hold ${MAX_IMAGE_SIZE_PIXELS.toLocaleString('en-US')} pixels.`;
  }
  return null;
}

/** `deleteCroppedRefusal` for a pending crop, which also cannot be rotated. */
export function deleteCroppedCropRefusal(frame: DocumentFrame, angle: number, layers: LayersRecord): string | null {
  if (angle % 360 !== 0) {
    return 'Delete Cropped Pixels does not work with a rotated crop. Set the rotation to 0 or turn it off.';
  }
  return deleteCroppedRefusal(layers, frame);
}

/** A copy of `source` at its own size holding only the pixels in `kept`; the rest is transparent. */
export function clipRaster(source: BitmapSource, kept: Pos): OffscreenCanvas {
  const canvas = new OffscreenCanvas(source.width, source.height);
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('A 2D canvas context is required to delete cropped pixels');
    context.imageSmoothingEnabled = false;
    const { x, y, width, height } = kept;
    if (width > 0 && height > 0) context.drawImage(source, x, y, width, height, x, y, width, height);
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  }
  return canvas;
}

/**
 * The layers after a crop that deletes. A layer that loses nothing is returned as the same object; a
 * trimmed one becomes pixels with no source. All or nothing: it throws, and releases what it made.
 */
export function clipLayersToFrame(layers: LayersRecord, frame: DocumentFrame): LayersRecord {
  const refusal = deleteCroppedRefusal(layers, frame);
  if (refusal !== null) throw new Error(refusal);
  const made: OffscreenCanvas[] = [];
  try {
    return Object.fromEntries(
      Object.entries(layers).map(([id, layer]) => {
        const kept = trimmedRect(layer, frame);
        if (!kept) return [id, layer];
        const tmpCanvas = clipRaster(layerRaster(layer)!, kept);
        made.push(tmpCanvas);
        return [id, { ...layer, tmpCanvas, bitmap: tmpCanvas, source: undefined, presentationBounds: null }];
      })
    );
  } catch (error) {
    made.forEach(releaseCanvas);
    throw error;
  }
}
