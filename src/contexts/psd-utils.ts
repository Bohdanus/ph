import type { BlendMode, ImageResources, Layer as PsdLayer, Psd } from 'ag-psd';
import { v4 as uuidv4 } from 'uuid';

import type { Size } from './general-types.ts';
import { LAYER_BLEND_MODES, type LayersRecord } from './layer-types.ts';
import { drawLayerSource } from './layer-renderer.ts';
import { getLayerPresentationBounds } from './affine-transform.ts';
import { documentFrameSize, resolveDocumentFrame, type DocumentFrame } from './document-frame.ts';
import { squareResolution, toDocumentResolution, type DocumentResolution } from './document-resolution.ts';
import { MAX_PSD_PIXELS, MAX_PSD_SIDE } from '../util/raster-limits.ts';
import { psdLayerOrder, readPsdBackgroundMarker, type PsdBackgroundMarker } from './psd-background.ts';
import { psdProfileWarning } from './psd-profile-warning.ts';
import { visitPsdRecords } from './psd-preflight.ts';
import { putRgbaPixels, type RgbaImageData } from './raster-utils.ts';
import { inflatePsdChannel } from './psd-zip-channel.ts';
import { retireScratch } from './retire-scratch.ts';

const MAX_PSD_LAYERS = 2000;

/** The most bytes `ag-psd` allocates to stand in for data a file claims past its own end. */
const CODEC_PADDING_BYTES = 100 * 1024 * 1024;

export interface PsdDocument {
  size: Size;
  layers: LayersRecord;
  warnings: string[];
  /** Pixels per inch; absent when the file names none that is usable. */
  resolution?: number;
}

const blendModes = Object.fromEntries(LAYER_BLEND_MODES.map(({ value, psd }) => [psd, value])) as Partial<
  Record<BlendMode, GlobalCompositeOperation>
>;

function validateSize({ width, height }: Size) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_PSD_SIDE ||
    height > MAX_PSD_SIDE ||
    width * height > MAX_PSD_PIXELS
  )
    throw new Error('Unsupported PSD dimensions (1..30000 pixels per side, at most 64 megapixels)');
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get as (
  this: unknown
) => string | undefined;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')?.get as (
  this: unknown
) => number;

/** Use the intrinsic brand and length so unsigned byte views work across realms. Dimensions are already bounded. */
function assertDecodedRgba({ width, height, data }: Size & { data: unknown }, raster: string) {
  const tag = typedArrayTag.call(data);
  if ((tag !== 'Uint8Array' && tag !== 'Uint8ClampedArray') || typedArrayLength.call(data) !== width * height * 4) {
    throw new Error(`Invalid decoded PSD pixels: ${raster}`);
  }
}

/** A canvas with its 2D context. `owned` takes the canvas before anything can fail, so the caller can retire it. */
function canvas2d(width: number, height: number, owned?: HTMLCanvasElement[]) {
  const canvas = document.createElement('canvas');
  owned?.push(canvas);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('PSD requires a 2D canvas context');
  return { canvas, ctx };
}

/** Resets a canvas the import created. It never throws, so the import's own result or error stands. */
function retireCanvas(canvas: HTMLCanvasElement) {
  try {
    canvas.width = 0;
  } catch {
    // The other dimension is still worth trying.
  }
  try {
    canvas.height = 0;
  } catch {
    // Garbage collection remains the final owner.
  }
}

export interface LoadPsdOptions {
  /**
   * The autosave record's Background marker (`psd-background.ts`), as stored. It is checked here,
   * and a marker that is missing, unknown or does not fit the file is ignored.
   */
  background?: unknown;
  /**
   * Asked once the codec has been fetched, which is a yield, and before it reads a byte. `false` abandons the load with an
   * error, so a caller whose request was overtaken or torn down meanwhile does not pay for the decode (PEWORK-95).
   */
  isWanted?: () => boolean;
}

/**
 * The PSD layer a Background marker names, if the file is exactly what `savePsd` wrote for it: a
 * flat list of `layerCount` layers, and the named one shaped as a Background always is there. It
 * covers the whole document from the origin, at full opacity and Fill, with normal blending and
 * no lock, because a Background can be none of moved, faded, blended or locked. Otherwise none.
 *
 * A Background whose document frame was later moved (Canvas Size, Crop) no longer covers the
 * recovered document from its origin, and recovers as an ordinary layer, as it did before.
 */
function markedBackgroundLayer(children: PsdLayer[], marker: PsdBackgroundMarker, size: Size): PsdLayer | undefined {
  if (children.length !== marker.layerCount || children.some((child) => child.children)) return undefined;
  const layer = children[marker.backgroundIndex];
  if (!layer) return undefined;
  const coversDocument =
    (layer.left ?? 0) === 0 && (layer.top ?? 0) === 0 && layer.right === size.width && layer.bottom === size.height;
  const plain =
    (layer.opacity ?? 1) === 1 &&
    (layer.fillOpacity ?? 1) === 1 &&
    (layer.blendMode ?? 'normal') === 'normal' &&
    !layer.transparencyProtected &&
    !Object.values(layer.protected ?? {}).some(Boolean);
  return coversDocument && plain ? layer : undefined;
}

export function validatePsdHeader(buffer: ArrayBuffer): Size {
  if (buffer.byteLength < 26) throw new Error('Invalid PSD header');
  const header = new DataView(buffer);
  if (header.getUint32(0) !== 0x38425053 || header.getUint16(4) !== 1) {
    throw new Error('Only PSD files are supported (not PSB)');
  }
  if (header.getUint16(22) !== 8) throw new Error('Only 8-bit PSD documents are supported');
  if (![1, 3].includes(header.getUint16(24))) throw new Error('Only RGB and grayscale PSD documents are supported');
  const size = { width: header.getUint32(18), height: header.getUint32(14) };
  validateSize(size);
  return size;
}

/**
 * Applies the importer's layer and raster limits to the records in the file, before the codec builds
 * anything from them. The importer applies them again to what the codec returns.
 */
function admitPsdLayers(buffer: ArrayBuffer, size: Size) {
  let pixels = size.width * size.height;
  let count = 0;
  visitPsdRecords(buffer, ({ kind, width, height }) => {
    if (++count > MAX_PSD_LAYERS) throw new Error('PSD has too many layers (maximum 2000)');
    if (kind === 'group') return;
    const raster = { width: Math.max(1, width), height: Math.max(1, height) };
    validateSize(raster);
    pixels += raster.width * raster.height;
    if (pixels > MAX_PSD_PIXELS) throw new Error('PSD exceeds the 64 megapixel total raster budget');
  });
}

/**
 * Turns the codec's log into import warnings, and stops it from allocating padding without limit.
 * With `debug` on, `ag-psd` logs each read past the end of the file before it allocates the padding,
 * so throwing here refuses that read. The padding shares the RGBA byte size of the raster budget.
 */
function codecLog(warnings: string[]) {
  let padding = 0;
  return (...messages: unknown[]) => {
    const message = messages.join(' ');
    if (message === 'Reading bytes exceeding buffer length') {
      padding += CODEC_PADDING_BYTES;
      if (padding > MAX_PSD_PIXELS * 4) throw new Error('PSD claims too much data past the end of the file');
      return;
    }
    // Emitted only because `debug` is on.
    if (message === 'Exceeded section limits' || message === 'Unread section data') return;
    // Patterns are left unread on purpose; see `totalMemoryLimit` below.
    if (/^Unread \d+ bytes left for additional info: Pat[t23]$/.test(message)) return;
    warnings.push(`PSD reader: ${message}`);
  };
}

/**
 * Returns a function that gives a layer to the codec with its ZIP channels already inflated, within
 * bounds, because the codec inflates them without any. The channels of all layers share the RGBA byte
 * size of the raster budget, which only a file that repeats channels can exceed; a layer is charged
 * before any of it is inflated. ZIP channels that never reach the layer's pixels are dropped unread.
 */
function boundedZipDecoder() {
  let bytes = 0;
  return (layer: PsdLayer, width: number, height: number): PsdLayer => {
    const { rawData } = layer;
    // Compression 2 is ZIP, 3 is ZIP with prediction.
    const isZip = ({ compression }: { compression: number }) => compression === 2 || compression === 3;
    if (!rawData?.channels.some(isZip)) return layer;
    const pixels = width * height;
    // Transparency is -1; red (or gray), green and blue are 0 to 2. The rest are masks and spot channels.
    const isUsed = ({ id }: { id: number }) => pixels > 0 && id >= -1 && id <= 2;
    bytes += pixels * rawData.channels.filter((channel) => channel.data && isZip(channel) && isUsed(channel)).length;
    if (bytes > MAX_PSD_PIXELS * 4) throw new Error('PSD ZIP channels exceed the total raster budget');
    const channels = rawData.channels.map((channel) => {
      if (!channel.data || !isZip(channel)) return channel;
      const data = isUsed(channel)
        ? inflatePsdChannel(channel.data, width, height, channel.compression === 3)
        : undefined;
      return { ...channel, compression: 0, data };
    });
    // A copy, so that the inflated samples are released with it once the layer has its canvas.
    return { ...layer, rawData: { ...rawData, channels } };
  };
}

/** Document-level content the codec reads and the importer drops. Empty and default values are not losses. */
function documentLosses({ imageResources = {}, annotations }: Psd): string[] {
  const losses: [boolean, string][] = [
    [!!imageResources.gridAndGuidesInformation?.guides?.length, 'Guides are not preserved.'],
    [!!imageResources.layerComps?.list.length, 'Layer comps are not preserved.'],
    [
      (imageResources.animations?.frames.length ?? 0) > 1 || !!imageResources.timelineInformation?.enabled,
      'Animation is not preserved.',
    ],
    [!!annotations?.length, 'Notes are not preserved.'],
    [
      (imageResources.pixelAspectRatio?.aspect ?? 1) !== 1,
      'Non-square pixels are shown as square; appearance may differ.',
    ],
  ];
  return losses.filter(([lost]) => lost).map(([, message]) => message);
}

/**
 * The file's resolution (resource 1005), or null when it has none, a malformed one, or one for each
 * axis. PSD stores both values in pixels per inch; the unit beside each says only how to show it.
 */
function psdResolution({ imageResources }: Psd): DocumentResolution {
  const info = imageResources?.resolutionInfo;
  return squareResolution(info?.horizontalResolution, info?.verticalResolution);
}

export async function loadPsd(buffer: ArrayBuffer, options: LoadPsdOptions = {}): Promise<PsdDocument> {
  const size = validatePsdHeader(buffer);
  admitPsdLayers(buffer, size);
  const { readPsd, getLayerImageData, getCompositeImageData } = await import('ag-psd');
  if (options.isWanted && !options.isWanted()) throw new Error('The PSD load was superseded before it was decoded');
  const layers: LayersRecord = {};
  const warnings: string[] = [];
  const profileWarning = psdProfileWarning(buffer);
  if (profileWarning) warnings.push(profileWarning);
  const psd = readPsd(buffer, {
    useRawData: true,
    skipThumbnail: true,
    skipLinkedFilesData: true,
    logMissingFeatures: true,
    debug: true,
    log: codecLog(warnings),
    // With raw pixel data this limits only pattern rasters, which the importer never uses. A finite
    // limit would not hold: a pattern with inverted bounds has a negative size and raises it.
    totalMemoryLimit: -Infinity,
  });
  if (psd.colorMode === 1) warnings.push('Grayscale PSD converted to RGB.');
  warnings.push(...documentLosses(psd));
  const marker = readPsdBackgroundMarker(options.background);
  const backgroundLayer = marker ? markedBackgroundLayer(psd.children ?? [], marker, size) : undefined;
  let pixels = size.width * size.height;
  let count = 0;
  const withInflatedChannels = boundedZipDecoder();
  // Every canvas the import makes for the document it is building, taken before anything can fail on it (PEWORK-1662).
  // The document that is returned owns them; a failure returns nothing, so they are reset here instead.
  const owned: HTMLCanvasElement[] = [];
  function visit(children: PsdLayer[], visible = true, opacity = 1, locked = false) {
    for (const source of children) {
      if (++count > MAX_PSD_LAYERS) throw new Error('PSD has too many layers (maximum 2000)');
      const name = source.name ?? 'Layer';
      const warn = (message: string) => warnings.push(`"${name}": ${message}`);
      for (const key of [
        'mask',
        'realMask',
        'vectorMask',
        'effects',
        'clipping',
        'adjustment',
        'vectorFill',
        'vectorStroke',
        'filterMask',
        'filterEffectsMasks',
        'userMask',
        'artboard',
        'knockout',
        'channelBlendingRestrictions',
        'animationFrames',
        'timeline',
      ] as const) {
        if (source[key]) warn(`${key} is unsupported and is not preserved; appearance may differ.`);
      }
      if (source.text) warn('Text is imported as a raster preview; editable text is not preserved.');
      if (source.placedLayer) warn('Smart object is imported as a raster preview; object data is not preserved.');
      if (source.linkGroup) warn('The link to other layers is not preserved.');
      const ranges = source.blendingRanges;
      if (
        ranges &&
        [
          ranges.compositeGrayBlendSource,
          ranges.compositeGraphBlendDestinationRange,
          ...ranges.ranges.flatMap((range) => [range.sourceRange, range.destRange]),
        ].some((range) => range.some((value, index) => value !== [0, 0, 255, 255][index]))
      ) {
        warn('Custom blending ranges (Blend If) are unsupported; appearance may differ.');
      }
      const ownLock = !!source.transparencyProtected || Object.values(source.protected ?? {}).some(Boolean);
      if (ownLock) warn('Photoshop lock flags are represented by a single full-layer lock.');
      const nextVisible = visible && !source.hidden;
      const nextOpacity = opacity * (source.opacity ?? 1);
      const nextFillOpacity = source.fillOpacity ?? 1;
      const nextLocked = locked || ownLock;
      if (source.children) {
        if (nextFillOpacity !== 1) {
          warn(
            'Group Fill opacity is approximated as layer opacity when the group is flattened; appearance may differ.'
          );
        }
        warn('Group flattened to leaf layers; group isolation, blending and opacity fidelity are not preserved.');
        visit(source.children, nextVisible, nextOpacity * nextFillOpacity, nextLocked);
        continue;
      }
      const width = (source.right ?? 0) - (source.left ?? 0);
      const height = (source.bottom ?? 0) - (source.top ?? 0);
      if (width < 0 || height < 0) throw new Error(`Invalid PSD layer dimensions: ${name}`);
      validateSize({ width: Math.max(1, width), height: Math.max(1, height) });
      const declaredPixels = Math.max(1, width) * Math.max(1, height);
      pixels += declaredPixels;
      if (pixels > MAX_PSD_PIXELS) throw new Error('PSD exceeds the 64 megapixel total raster budget');
      const decoded = getLayerImageData(withInflatedChannels(source, width, height));
      let image: RgbaImageData | undefined;
      if (decoded) {
        const { width: decodedWidth, height: decodedHeight } = decoded;
        validateSize({ width: decodedWidth, height: decodedHeight });
        // Keep the declared charge even if the decoder returns a smaller raster.
        // Charge any growth before creating the application canvas.
        pixels += Math.max(0, decodedWidth * decodedHeight - declaredPixels);
        if (pixels > MAX_PSD_PIXELS) throw new Error('PSD exceeds the 64 megapixel total raster budget');
        const sample = { width: decodedWidth, height: decodedHeight, data: decoded.data };
        assertDecodedRgba(sample, `layer "${name}"`);
        image = sample as RgbaImageData;
      }
      const { canvas, ctx } = canvas2d(image ? image.width : 1, image ? image.height : 1, owned);
      if (image) {
        putRgbaPixels(ctx, image);
      } else {
        warn('No raster preview; kept as a transparent 1x1 layer.');
      }
      const blendMode = blendModes[source.blendMode ?? 'normal'];
      if (!blendMode) warn(`Blend mode "${source.blendMode}" is unsupported; using normal.`);
      const id = uuidv4();
      // The autosave record's Background (PEWORK-259) comes back as the Background: the document's
      // backing image, sized by the document and pinned to its origin, as an opened image makes it.
      if (source === backgroundLayer && canvas.width === size.width && canvas.height === size.height) {
        layers[id] = {
          id,
          name,
          bitmap: canvas,
          tmpCanvas: null,
          isBedrock: true,
          visible: nextVisible,
          opacity: 1,
          fillOpacity: 1,
          locked: false,
          blendMode: 'source-over',
          order: Object.keys(layers).length,
          pos: { x: 0, y: 0, ...size },
          presentationBounds: null,
          source: { kind: 'image', bitmap: canvas, name, isBedrock: true, size: { ...size } },
          operations: [],
        };
        continue;
      }
      // The flattened composite is a raster preview of the whole document:
      // the runtime snapshot is not bedrock, while its source is bedrock so
      // replay can retain the imported document frame without treating the
      // preview layer itself as the document-opening layer.
      layers[id] = {
        id,
        name,
        bitmap: canvas,
        tmpCanvas: null,
        isBedrock: false,
        visible: nextVisible,
        opacity: nextOpacity,
        fillOpacity: nextFillOpacity,
        locked: nextLocked,
        blendMode: blendMode ?? 'source-over',
        order: Object.keys(layers).length,
        pos: { x: source.left ?? 0, y: source.top ?? 0, width: canvas.width, height: canvas.height },
        presentationBounds: null,
        source: {
          kind: 'image',
          bitmap: canvas,
          name,
          pos: { x: source.left ?? 0, y: source.top ?? 0, width: canvas.width, height: canvas.height },
        },
        operations: [],
      };
    }
  }
  try {
    // ag-psd's reader/writer preserve PSD record order: bottom layer first.
    visit(psd.children ?? []);
    if (!Object.keys(layers).length) {
      const decoded = getCompositeImageData(psd);
      if (decoded) {
        const { width, height } = decoded;
        if (width !== size.width || height !== size.height) {
          throw new Error('Invalid decoded PSD pixels: composite geometry differs from the document');
        }
        const image = { width, height, data: decoded.data };
        assertDecodedRgba(image, 'composite');
        const { canvas, ctx } = canvas2d(size.width, size.height, owned);
        putRgbaPixels(ctx, image as RgbaImageData);
        const id = uuidv4();
        layers[id] = {
          id,
          name: 'Composite',
          bitmap: canvas,
          tmpCanvas: null,
          isBedrock: false,
          visible: true,
          opacity: 1,
          fillOpacity: 1,
          locked: false,
          blendMode: 'source-over',
          order: 0,
          pos: { x: 0, y: 0, ...size },
          presentationBounds: null,
          source: { kind: 'image', bitmap: canvas, name: 'Composite', isBedrock: true, size: { ...size } },
          operations: [],
        };
        warnings.push('No leaf layers; imported the flattened composite image.');
        // An RGB file has three colour channels, a grayscale one has one. From four channels on the codec reads the first
        // extra one as alpha, even if it is a saved selection, and skips the rest; with fewer it skips every extra one.
        const channels = psd.channels ?? 0;
        if (channels > (psd.colorMode === 1 ? 1 : 3)) {
          warnings.push(
            channels > 3
              ? 'Extra channels are not preserved, and the first is applied to the composite as transparency.'
              : 'Extra channels are not preserved.'
          );
        }
      }
    }
    const resolution = psdResolution(psd);
    return { size, layers, warnings, ...(resolution !== null ? { resolution } : {}) };
  } catch (error) {
    // Nothing is returned, so nothing else can reach these. Each is reset on its own; the original error stands.
    owned.forEach(retireCanvas);
    throw error;
  }
}

/**
 * Whether a raster still reports a size to draw from: a released canvas and a closed bitmap report none. The same rule as
 * the renderer's own check of a usable raster, which is not exported and which many tests replace with their own module.
 */
function hasRasterSize(raster: { width: number; height: number } | null | undefined): boolean {
  return Boolean(
    raster && Number.isFinite(raster.width) && Number.isFinite(raster.height) && raster.width > 0 && raster.height > 0
  );
}

export async function savePsd(
  layers: LayersRecord,
  size: Size,
  frame?: DocumentFrame,
  beforeRasterize?: () => LayersRecord | undefined,
  /** Pixels per inch. Without one the file names none, as the format allows. */
  resolution: DocumentResolution = null
): Promise<ArrayBuffer> {
  validateSize(size);
  const documentFrame = resolveDocumentFrame(size, frame);
  const exportSize = documentFrameSize(documentFrame);
  validateSize(exportSize);
  const sorted = psdLayerOrder(layers);
  if (sorted.length > MAX_PSD_LAYERS) throw new Error('PSD has too many layers (maximum 2000)');
  let pixels = exportSize.width * exportSize.height;
  const prepared = sorted.map((layer) => {
    if (![layer.pos.x, layer.pos.y].every((n) => Number.isFinite(n) && Math.abs(n) <= 0x7fffffff - 30000)) {
      throw new Error(`Invalid PSD layer offset: ${layer.name}`);
    }
    if (![layer.pos.width, layer.pos.height].every((n) => Number.isFinite(n) && n > 0)) {
      throw new Error(`Invalid PSD layer dimensions: ${layer.name}`);
    }
    const presentation = getLayerPresentationBounds(layer);
    const localX = presentation.x - documentFrame.x;
    const localY = presentation.y - documentFrame.y;
    const left = Math.floor(localX);
    const top = Math.floor(localY);
    const width = Math.ceil(localX + presentation.width) - left;
    const height = Math.ceil(localY + presentation.height) - top;
    validateSize({ width, height });
    const layerFillOpacity = layer.fillOpacity ?? 1;
    if (!Number.isFinite(layer.order) || !Number.isFinite(layer.opacity) || layer.opacity < 0 || layer.opacity > 1) {
      throw new Error(`Invalid PSD layer order or opacity: ${layer.name}`);
    }
    if (!Number.isFinite(layerFillOpacity) || layerFillOpacity < 0 || layerFillOpacity > 1) {
      throw new Error(`Invalid PSD layer fill opacity: ${layer.name}`);
    }
    const blendMode = LAYER_BLEND_MODES.find(({ value }) => value === layer.blendMode)?.psd as BlendMode | undefined;
    if (!blendMode) throw new Error(`Unsupported PSD export blend mode: ${layer.blendMode}`);
    pixels += width * height;
    if (pixels > MAX_PSD_PIXELS) throw new Error('PSD exceeds the 64 megapixel total raster budget');
    return { layer, fillOpacity: layerFillOpacity, blendMode, left, top, width, height };
  });
  const { writePsd } = await import('ag-psd');
  const liveLayers = beforeRasterize?.();
  const rasterizationPlan = liveLayers
    ? (() => {
        const ids = Object.keys(liveLayers);
        if (ids.length !== prepared.length || prepared.some(({ layer }) => !liveLayers[layer.id])) {
          throw new Error('PSD layer set changed before rasterization');
        }
        // Rebind only the source records after the caller's freshness check.
        // Their logical metadata and bounds were validated against this same
        // staged snapshot before the import; only disposable caches may differ.
        return prepared.map((entry) => ({ ...entry, layer: liveLayers[entry.layer.id]! }));
      })()
    : prepared;
  // Only canvases this export creates. Layer rasters are borrowed and never listed.
  const scratch: HTMLCanvasElement[] = [];
  try {
    const { canvas, ctx } = canvas2d(exportSize.width, exportSize.height, scratch);
    const children = rasterizationPlan.map(
      ({ layer, fillOpacity: layerFillOpacity, blendMode, left, top, width, height }): PsdLayer => {
        const source = layer.tmpCanvas ?? layer.bitmap;
        const raster = canvas2d(source ? width : 1, source ? height : 1, scratch);
        // Rasterize fractional editor geometry inside enclosing integer PSD bounds.
        if (source) {
          const drawn = drawLayerSource(raster.ctx, layer, layer.pos, {
            x: documentFrame.x + left,
            y: documentFrame.y + top,
            width,
            height,
          });
          // A layer whose rasters were all retired while the codec import was awaited must not become an empty layer
          // inside a file that reads as valid: the export refuses, and the caller keeps the record it already has.
          // A draw that returns false while a raster is alive has nothing to draw (a baked presentation of no extent).
          // A layer with no raster record at all is not drawn and not checked here; it exports blank, as it always did.
          if (!drawn && !hasRasterSize(layer.tmpCanvas) && !hasRasterSize(layer.bitmap)) {
            throw new Error(`PSD raster source unavailable: ${layer.name}`);
          }
        }
        // PSD stores opacity in one byte; composite uses the same quantized value.
        const opacity = Math.round(layer.opacity * 255) / 255;
        const fillOpacity = Math.round(layerFillOpacity * 255) / 255;
        if (layer.visible) {
          ctx.globalAlpha = opacity * fillOpacity;
          ctx.globalCompositeOperation = layer.blendMode;
          ctx.drawImage(raster.canvas, left, top);
        }
        return {
          name: layer.name,
          left,
          top,
          canvas: raster.canvas,
          hidden: !layer.visible,
          opacity,
          fillOpacity,
          blendMode,
          transparencyProtected: layer.locked,
          protected: { transparency: false, composite: layer.locked, position: layer.locked },
        };
      }
    );
    const ppi = toDocumentResolution(resolution);
    const imageResources: ImageResources | undefined =
      ppi === null
        ? undefined
        : {
            resolutionInfo: {
              horizontalResolution: ppi,
              horizontalResolutionUnit: 'PPI',
              widthUnit: 'Inches',
              verticalResolution: ppi,
              verticalResolutionUnit: 'PPI',
              heightUnit: 'Inches',
            },
          };
    return writePsd(
      { ...exportSize, canvas, children, ...(imageResources ? { imageResources } : {}) },
      { trimImageData: false, noBackground: true }
    );
  } finally {
    // A reset that does not take stays owed to the page; neither that nor a throwing reset replaces the result or error.
    for (const canvas of scratch) retireScratch(canvas);
  }
}
