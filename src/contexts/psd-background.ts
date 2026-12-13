import type { Layer, LayersRecord } from './layer-types.ts';

/**
 * Which PSD layer is the document's Background, for the app's own autosave record (PEWORK-259).
 *
 * A PSD file cannot say this in a way the app can read back. Photoshop treats a bottom layer
 * without a transparency channel as its Background, but `savePsd` writes every layer with one
 * (`noBackground: true`, so a Background exported to PSD is an ordinary layer to Photoshop),
 * and ag-psd's reader does not expose a layer's channel list. A layer's name and lock flags
 * cannot stand in for it either: an ordinary locked layer may be called "Background". So the
 * autosave record carries this marker beside the PSD it wrote, and recovery hands it to
 * `loadPsd`. A PSD opened as a file, the app's own included, carries no marker and imports
 * without a Background, as before. So does a record written before the marker existed.
 *
 * The marker names a position, not a layer id: `loadPsd` makes new ids. It is honoured only for
 * the flat, bottom-first layer list `savePsd` writes, with exactly `layerCount` layers, and only
 * when the layer it names has the shape a Background always has there (see `loadPsd`). Anything
 * else is ignored, and the document loads as it would without the marker.
 */
export type PsdBackgroundMarker = Readonly<{
  /** The marker's format. A reader ignores a version it does not know. */
  version: 1;
  /** How many layers `savePsd` wrote. */
  layerCount: number;
  /** The Background's position among them, counted from the bottom. */
  backgroundIndex: number;
}>;

/** The layers in the order `savePsd` writes them: bottom first. */
export function psdLayerOrder(layers: LayersRecord): Layer[] {
  return Object.values(layers).sort((a, b) => a.order - b.order);
}

/** The marker for `layers` as `savePsd` will write them, or `undefined` if none is the Background. */
export function psdBackgroundMarker(layers: LayersRecord): PsdBackgroundMarker | undefined {
  const ordered = psdLayerOrder(layers);
  const backgroundIndex = ordered.findIndex((layer) => layer.isBedrock);
  if (backgroundIndex < 0) return undefined;
  return { version: 1, layerCount: ordered.length, backgroundIndex };
}

const ownNumber = (value: object, key: string): number | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor && Number.isSafeInteger(descriptor.value) ? descriptor.value : undefined;
};

/**
 * A stored marker, checked: `undefined` for a record without one, an unknown version, or anything
 * malformed, all of which load without a Background.
 */
export function readPsdBackgroundMarker(value: unknown): PsdBackgroundMarker | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const version = ownNumber(value, 'version');
  const layerCount = ownNumber(value, 'layerCount');
  const backgroundIndex = ownNumber(value, 'backgroundIndex');
  if (version !== 1 || layerCount === undefined || backgroundIndex === undefined) return undefined;
  if (layerCount < 1 || backgroundIndex < 0 || backgroundIndex >= layerCount) return undefined;
  return { version, layerCount, backgroundIndex };
}
