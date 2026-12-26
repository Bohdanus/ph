import { NEW_LAYER_ACTION } from '../util/constants.ts';
import { retireCanvas } from './retire-canvas.ts';
import type { BitmapSource } from './general-types.ts';
import type { HistoryItem } from './history-types.ts';
import type { Layer } from './layer-types.ts';

/** Rows of pixels read back at a time, so a large image never needs a second whole copy in memory. */
const SCAN_PIXELS = 1024 * 1024;

/** The answer for a raster that has been read once. A creation raster is immutable, so it holds. */
const opaqueRasters = new WeakMap<object, boolean>();

const isOpaqueRaster = (raster: BitmapSource): boolean => {
  const known = opaqueRasters.get(raster);
  if (known !== undefined) return known;

  const { width, height } = raster;
  const rows = Math.max(1, Math.floor(SCAN_PIXELS / width));
  const band = new OffscreenCanvas(width, rows);
  let opaque = true;
  try {
    const ctx = band.getContext('2d', { willReadFrequently: true });
    if (!ctx || typeof ctx.getImageData !== 'function') return true;
    for (let top = 0; opaque && top < height; top += rows) {
      const bandRows = Math.min(rows, height - top);
      ctx.clearRect(0, 0, width, rows);
      ctx.drawImage(raster, 0, top, width, bandRows, 0, 0, width, bandRows);
      const { data } = ctx.getImageData(0, 0, width, bandRows);
      for (let offset = 3; offset < data.length; offset += 4) {
        if (data[offset] !== 255) {
          opaque = false;
          break;
        }
      }
    }
  } finally {
    retireCanvas(band);
  }
  opaqueRasters.set(raster, opaque);

  return opaque;
};

/** What the history recorded the layer being made from: its own creation, or the document it was opened in. */
const creationSource = (id: string, history: readonly HistoryItem[]) => {
  for (const entry of history) {
    if (entry.layerId === id && entry.actionName === NEW_LAYER_ACTION) return entry.layerSource;
    const opened = entry.documentSource?.layers[id];
    if (opened) return opened.source;
  }

  return undefined;
};

/**
 * Whether `layer` is a Photoshop Background for the erasers: the document's opaque backing layer.
 *
 * Every document's first layer is `isBedrock`, but Photoshop makes a Background only of one with no
 * transparency: a new document with Transparent contents, or an opened cut-out, gets an ordinary layer.
 * The answer is read from what the layer was created from, which survives raster edits, recovery and
 * replay; a partly erased image does not stop being what it was opened as.
 */
export const isBackgroundLayer = (layer: Layer, history: readonly HistoryItem[]): boolean => {
  if (!layer.isBedrock) return false;
  const source = creationSource(layer.id, history);
  if (source?.kind === 'blank') return source.opacity === 1;

  return source?.kind === 'image' ? isOpaqueRaster(source.bitmap) : true;
};
