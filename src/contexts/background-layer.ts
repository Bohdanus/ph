import { NEW_LAYER_ACTION } from '../util/constants.ts';
import type { HistoryItem } from './history-types.ts';
import type { Layer } from './layer-types.ts';

/**
 * Whether `layer` is a Photoshop Background for the erasers: the document's opaque backing image.
 *
 * Every document's first layer is `isBedrock`, a new document with Transparent contents included, and
 * Photoshop gives that one an ordinary layer instead of a Background. Only the creation record tells
 * them apart: a raster edit drops the layer's `source`.
 */
export const isBackgroundLayer = (layer: Layer, history: readonly HistoryItem[]): boolean => {
  if (!layer.isBedrock) return false;
  const created = history.find((entry) => entry.layerId === layer.id && entry.actionName === NEW_LAYER_ACTION);
  const source = created && 'layerSource' in created ? created.layerSource : undefined;

  return !(source?.kind === 'blank' && source.opacity === 0);
};
