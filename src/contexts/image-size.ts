import { contentFrameAfterScale } from './raster-frame.ts';
import { documentFrameEquals, type DocumentFrame } from './document-frame.ts';
import type { BitmapSource, Pos, Size } from './general-types.ts';
import { RETAINED_PAINT_SOURCE_TOOL_NAMES, type Layer, type LayersRecord } from './layer-types.ts';
import { MAX_IMAGE_SIZE_PIXELS, MAX_PSD_PIXELS, MAX_PSD_SIDE } from '../util/raster-limits.ts';
import { retireCanvas } from './retire-canvas.ts';

/**
 * How `Image > Image Size` makes the new pixels. Both are the browser's own canvas sampling:
 * `nearest` copies the closest source pixel, `smooth` asks for its high-quality filter, whose exact
 * weights belong to the browser. Neither is one of Photoshop's named methods.
 */
export const RESAMPLE_METHODS = ['smooth', 'nearest'] as const;

export type ResampleMethod = (typeof RESAMPLE_METHODS)[number];

export function isResampleMethod(value: unknown): value is ResampleMethod {
  return RESAMPLE_METHODS.some((method) => method === value);
}

/** Furthest a PSD layer may sit from the document origin (`savePsd`). */
const MAX_LAYER_OFFSET = 0x7fffffff - MAX_PSD_SIDE;

function scaleSpan(start: number, length: number, origin: number, from: number, to: number): [number, number] {
  const first = Math.round(((start - origin) * to) / from);
  const last = Math.round(((start + length - origin) * to) / from);
  return [origin + first, Math.max(1, last - first)];
}

/**
 * Where a layer lands when the document goes from frame `previous` to `next`. Both edges are scaled
 * about the frame's origin and rounded to whole pixels, so layers that touch still touch and a layer
 * that fills the document fills the new one. A layer never becomes smaller than one pixel.
 */
export function scaleLayerPos(pos: Pos, previous: DocumentFrame, next: DocumentFrame): Pos {
  const [x, width] = scaleSpan(pos.x, pos.width, previous.x, previous.width, next.width);
  const [y, height] = scaleSpan(pos.y, pos.height, previous.y, previous.height, next.height);
  return { x, y, width, height };
}

/** The nearest switched-off Image Size: the frame it recorded, and the one the document kept instead. */
export type SkippedResize = Readonly<{ recorded: DocumentFrame; actual: DocumentFrame }> | null;

/**
 * The frame an Image Size entry scales from. That is the `previous` frame it recorded, unless that is
 * the result of an earlier Image Size that is now switched off: the layers were then never scaled to
 * it, so the frame from before that one counts. A switched-off Crop changes no pixels, so the recorded
 * frame still holds and the view stays the same.
 *
 * Every reader of the timeline must use this: both replays, the durable adapter and Crop's bounds.
 * `current` is the frame at this point. On a switched-off Image Size, keep `{ recorded: next, actual }`
 * with this result as `actual`; forget it at the next frame change that is switched on.
 */
export function resizeOrigin(previous: DocumentFrame, current: DocumentFrame, skipped: SkippedResize): DocumentFrame {
  return skipped && documentFrameEquals(previous, skipped.recorded) && !documentFrameEquals(previous, current)
    ? skipped.actual
    : previous;
}

/**
 * `source` stretched over a new raster of `size`. `willReadFrequently` keeps the surface off the GPU,
 * so replaying the entry gives the same pixels as making it did. The canvas belongs to this function
 * until it returns, so a context or draw failure gives it back and the failure is what the caller sees.
 */
export function resampleRaster(source: BitmapSource, size: Size, method: ResampleMethod): OffscreenCanvas {
  const canvas = new OffscreenCanvas(size.width, size.height);
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('A 2D canvas context is required to resample a layer');
    context.imageSmoothingEnabled = method !== 'nearest';
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, 0, 0, size.width, size.height);
  } catch (error) {
    retireCanvas(canvas);
    throw error;
  }
  return canvas;
}

/** The raster the renderer draws for a layer without retained operations. */
const layerRaster = (layer: Layer): BitmapSource | null => layer.tmpCanvas ?? layer.bitmap;

/** Why this layer cannot be resized, as the end of a sentence that starts with its name. */
function layerBlocker(layer: Layer): string | null {
  const [operation] = layer.operations;
  if (operation) {
    const edit = operation.kind === 'affine-transform' ? 'transform' : operation.args.toolName;
    return `has an editable ${edit} that Image Size cannot resize yet. Undo it or merge the layers first.`;
  }
  // A Brush, Pencil or Draw stroke keeps its arguments for sharper redraws, but it is pixels to the user.
  const madeBy = layer.source?.kind === 'tool' ? layer.source.args.toolName : null;
  if (madeBy !== null && !RETAINED_PAINT_SOURCE_TOOL_NAMES.has(madeBy)) {
    return `is a ${madeBy} layer, which Image Size cannot resize yet. Merge the layers first.`;
  }
  const raster = layerRaster(layer);
  if (!raster || !(raster.width > 0 && raster.height > 0)) return 'has no pixels to resize.';
  return null;
}

const nameLayer = (layer: Layer, reason: string) => `Layer "${layer.name}" ${reason}`;

/** Why the document cannot be resized to any size, naming the first layer in the way, or null. */
export function imageSizeBlocker(layers: LayersRecord): string | null {
  for (const layer of Object.values(layers)) {
    const reason = layerBlocker(layer);
    if (reason !== null) return nameLayer(layer, reason);
  }
  return null;
}

const area = ({ width, height }: Size) => width * height;
const count = (value: number) => value.toLocaleString('en-US');

/**
 * Why the document cannot become `size`, or null when it can. It reads sizes only and allocates
 * nothing. Three limits hold, all in pixels:
 * - the PSD ones for each side, and for the document plus all its layers, because autosave writes a
 *   PSD. A document already above them may still shrink;
 * - `MAX_IMAGE_SIZE_PIXELS` for the old and new layer rasters together, which exist at once.
 */
export function imageSizeRefusal(size: Size, frame: DocumentFrame, layers: LayersRecord): string | null {
  if (![size.width, size.height].every((side) => Number.isInteger(side) && side >= 1)) {
    return 'The new width and height must each be a whole number of pixels, at least 1.';
  }
  const blocker = imageSizeBlocker(layers);
  if (blocker !== null) return blocker;

  const next: DocumentFrame = { x: frame.x, y: frame.y, ...size };
  const sideLimit = `The limit is ${count(MAX_PSD_SIDE)} pixels per side.`;
  const tooLong = (from: Size, to: Size) =>
    (to.width > MAX_PSD_SIDE && to.width > from.width) || (to.height > MAX_PSD_SIDE && to.height > from.height);
  if (tooLong(frame, next)) return `The new image is too large. ${sideLimit}`;

  let oldRasters = 0;
  let oldPixels = area(frame);
  let newPixels = area(next);
  for (const layer of Object.values(layers)) {
    const pos = scaleLayerPos(layer.pos, frame, next);
    if (tooLong(layer.pos, pos) || Math.max(Math.abs(pos.x), Math.abs(pos.y)) > MAX_LAYER_OFFSET) {
      return nameLayer(layer, `would become too large or too far from the image. ${sideLimit}`);
    }
    oldRasters += area(layerRaster(layer)!);
    oldPixels += area(layer.pos);
    newPixels += area(pos);
  }
  if (newPixels > MAX_PSD_PIXELS && newPixels > oldPixels) {
    return `The new size is too large. The image and its layers together may hold ${count(MAX_PSD_PIXELS)} pixels.`;
  }
  if (oldRasters + newPixels - area(next) > MAX_IMAGE_SIZE_PIXELS) {
    return `Resizing needs too much memory. The old and new layers together may hold ${count(MAX_IMAGE_SIZE_PIXELS)} pixels.`;
  }
  return null;
}

/**
 * Every layer resampled and moved for a document that goes from `previous` to `next`. Only pixels and
 * place change; the result has one raster pixel per document pixel.
 *
 * Both raster fields hold the new canvas. Move, filters and Crop drop `tmpCanvas` and draw `bitmap`,
 * and without a source nothing else could bring the pixels back. Sharing it is safe: a published
 * raster is never drawn into, only an `ImageBitmap` is ever closed, and the promotion after the commit
 * replaces both fields together.
 *
 * The command and history replay
 * both call this, so they agree. All or nothing: it throws, naming the layer, for one it cannot
 * resize, and on any failure it releases what it made.
 */
export function resizeLayers(
  layers: LayersRecord,
  previous: DocumentFrame,
  next: DocumentFrame,
  method: ResampleMethod
): LayersRecord {
  const blocker = imageSizeBlocker(layers);
  if (blocker !== null) throw new Error(blocker);
  const made: OffscreenCanvas[] = [];
  try {
    return Object.fromEntries(
      Object.entries(layers).map(([id, layer]) => {
        const pos = scaleLayerPos(layer.pos, previous, next);
        const tmpCanvas = resampleRaster(layerRaster(layer)!, pos, method);
        made.push(tmpCanvas);
        // By the document's factor: a layer's own width rounds differently with its place.
        const contentFrame = contentFrameAfterScale(
          layer.contentFrame,
          next.width / previous.width,
          next.height / previous.height
        );
        return [
          id,
          {
            ...layer,
            pos,
            ...(contentFrame ? { contentFrame } : {}),
            tmpCanvas,
            bitmap: tmpCanvas,
            source: undefined,
            presentationBounds: null,
          },
        ];
      })
    );
  } catch (error) {
    made.forEach(retireCanvas);
    throw error;
  }
}
