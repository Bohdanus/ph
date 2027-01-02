import { worldPointToLayerLocal } from './affine-transform.ts';
import type { Ctx2D, Point } from './general-types.ts';
import { isToolSourceRematerializedAtBounds, type Layer, type LayerId, type LayersRecord } from './layer-types.ts';
import { getSortedLayersArray } from './layer-utils.ts';
import { getBakedPresentationBounds, hasUsableRaster } from './presentation-evaluator.ts';

type Alpha = number | 'unreadable';

let probeContext: Ctx2D | null = null;

/**
 * One reused 1x1 surface: a hover reads it on every pointer move.
 *
 * `willReadFrequently: false` is deliberate. A CPU surface makes Chrome copy the whole GPU layer to
 * take one pixel from it (about 15 ms for 6000x4000, against 0.3 ms this way).
 */
function getProbeContext(): Ctx2D | null {
  if (probeContext) return probeContext;
  if (typeof OffscreenCanvas === 'undefined') return null;
  const context = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: false });
  probeContext = context && typeof context.getImageData === 'function' ? context : null;
  return probeContext;
}

/** The alpha of the raster pixel at `u`, `v`, both 0..1 across the raster. */
function readAlpha(raster: NonNullable<Layer['bitmap']>, u: number, v: number): Alpha {
  try {
    const context = getProbeContext();
    if (!context) return 'unreadable';
    const x = Math.min(raster.width - 1, Math.floor(u * raster.width));
    const y = Math.min(raster.height - 1, Math.floor(v * raster.height));
    context.clearRect(0, 0, 1, 1);
    context.drawImage(raster, x, y, 1, 1, 0, 0, 1, 1);
    return context.getImageData(0, 0, 1, 1).data[3];
  } catch {
    return 'unreadable';
  }
}

/**
 * Whether `layer` shows a non-transparent pixel at a DOCUMENT point.
 *
 * The raster is the one the renderer draws: the baked presentation at its own bounds when there is
 * one, otherwise the layer raster under its retained transform. Position and size are document
 * units, so the raster's own resolution (its backing scale) drops out. A retained Blur is not
 * applied: the layer is hit where its unblurred pixels are.
 *
 * A layer whose pixels cannot be read is hit by its rectangle, as every layer was before.
 */
function hasPixelAt(layer: Layer, point: Point): boolean {
  if (layer.opacity === 0 || layer.fillOpacity === 0) return false;

  const baked = getBakedPresentationBounds(layer);
  // One inversion of the retained transform answers both the bounds test below and the raster position.
  const local: Point | null = baked
    ? { x: point.x - baked.x, y: point.y - baked.y }
    : worldPointToLayerLocal(layer, point);
  const { width, height } = baked ?? layer.pos;
  if (!local || !(local.x >= 0 && local.x <= width && local.y >= 0 && local.y <= height)) return false;
  if (!(width > 0 && height > 0)) return false;

  const raster = hasUsableRaster(layer.tmpCanvas) ? layer.tmpCanvas : layer.bitmap;
  if (!hasUsableRaster(raster)) {
    // Text and shapes can be drawn from their source without a raster; anything else shows nothing.
    return layer.source?.kind === 'tool' && isToolSourceRematerializedAtBounds(layer.source.args.toolName);
  }
  const alpha = readAlpha(raster, local.x / width, local.y / height);
  return alpha === 'unreadable' || alpha > 0;
}

/**
 * The topmost visible layer with a non-transparent pixel at `point`, or `null`.
 *
 * The Background answers `null`: it cannot be moved, and it is usually opaque everywhere, so
 * reporting it would leave a hollow shape above it with no draggable interior.
 */
export function getLayerIdByPixel(layers: LayersRecord, point: Point): LayerId | null {
  for (const layer of getSortedLayersArray(layers).reverse()) {
    if (!layer.visible) continue;
    try {
      if (hasPixelAt(layer, point)) return layer.isBedrock ? null : layer.id;
    } catch {
      // Invalid historical geometry must not make pointer hit testing fail.
    }
  }
  return null;
}
