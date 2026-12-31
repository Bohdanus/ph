import type { ContentFrame, RasterFrame } from './raster-frame.ts';
import type { BitmapSource, Pos } from './general-types.ts';
import type { NewLayerData, ToolArgs } from './tool-types.ts';
import type { AffineTransform } from './affine-transform.ts';

export type LayerId = string;

export const LAYER_BLEND_MODES = [
  { value: 'source-over', label: 'Normal', psd: 'normal' },
  { value: 'darken', label: 'Darken', psd: 'darken' },
  { value: 'multiply', label: 'Multiply', psd: 'multiply' },
  { value: 'color-burn', label: 'Color Burn', psd: 'color burn' },
  { value: 'lighten', label: 'Lighten', psd: 'lighten' },
  { value: 'screen', label: 'Screen', psd: 'screen' },
  { value: 'color-dodge', label: 'Color Dodge', psd: 'color dodge' },
  { value: 'overlay', label: 'Overlay', psd: 'overlay' },
  { value: 'soft-light', label: 'Soft Light', psd: 'soft light' },
  { value: 'hard-light', label: 'Hard Light', psd: 'hard light' },
  { value: 'difference', label: 'Difference', psd: 'difference' },
  { value: 'exclusion', label: 'Exclusion', psd: 'exclusion' },
  { value: 'hue', label: 'Hue', psd: 'hue' },
  { value: 'saturation', label: 'Saturation', psd: 'saturation' },
  { value: 'color', label: 'Color', psd: 'color' },
  { value: 'luminosity', label: 'Luminosity', psd: 'luminosity' },
] as const satisfies readonly { value: GlobalCompositeOperation; label: string; psd: string }[];

export type LayerBlendMode = (typeof LAYER_BLEND_MODES)[number]['value'];

export function isLayerBlendMode(value: unknown): value is LayerBlendMode {
  return LAYER_BLEND_MODES.some((mode) => mode.value === value);
}

// SOURCES

export type BlankLayerSource = {
  kind: 'blank';
  color: string; // CSS color for blank layer
  opacity: number; // 0..1
} & NewLayerData;

export type ImageLayerSource = {
  kind: 'image';
  bitmap: BitmapSource;
  name?: string;
  /**
   * Layer from Background made this source. If a replay no longer has the Background (its opening row
   * is switched off), the layer goes to the bottom of the stack rather than on top.
   */
  fromBackground?: boolean;
} & NewLayerData;

export type ToolLayerSource = {
  kind: 'tool';
  args: ToolArgs;
  /** Raster scale used when the creator layer was materialized; history replay must retain it. */
  backingScale?: number;
} & NewLayerData;

export type LayerSource = BlankLayerSource | ImageLayerSource | ToolLayerSource;

export const RETAINED_PAINT_SOURCE_TOOL_NAMES: ReadonlySet<ToolArgs['toolName']> = new Set(['draw', 'brush', 'pencil']);

export function isRetainedPaintToolSource(source: LayerSource | undefined): source is ToolLayerSource {
  return source?.kind === 'tool' && RETAINED_PAINT_SOURCE_TOOL_NAMES.has(source.args.toolName);
}

export const RETAINED_VECTOR_TOOL_NAMES: ReadonlySet<ToolArgs['toolName']> = new Set([
  'shape',
  'rectangle',
  'ellipse',
  'triangle',
  'polygon',
  'line',
]);

export function isToolSourceRematerializedAtBounds(toolName: ToolArgs['toolName']): boolean {
  return toolName === 'text' || RETAINED_VECTOR_TOOL_NAMES.has(toolName);
}

export type LayerOperationArgs = Extract<ToolArgs, { toolName: 'blur' | 'color' | 'levels' }>;

// Operations are the canonical editable form; rendered bitmaps are disposable materializations.
export type FilterLayerOperation = Readonly<{
  id: string;
  args: LayerOperationArgs;
  enabled: boolean;
  // Optional for compatibility with documents written before operations were discriminated.
  kind?: 'filter';
}>;

export type AffineLayerOperation = Readonly<{
  id: string;
  kind: 'affine-transform';
  transform: AffineTransform;
  enabled: boolean;
}>;

export type LayerOperation = FilterLayerOperation | AffineLayerOperation;

export type Layer = {
  id: string;
  name: string;

  isBedrock: boolean; // whether the layer is a bedrock layer (used to prevent deletion and other destructive actions)

  tmpCanvas: null | BitmapSource; // used for caching the rendered layer content, to optimize rendering
  bitmap: null | BitmapSource;

  visible: boolean;
  opacity: number; // 0..1
  // Omitted only by pre-Fill runtime records; every current layer factory writes 1.
  fillOpacity?: number; // 0..1; independent from layer opacity, matching Photoshop's Fill
  locked: boolean;
  blendMode: GlobalCompositeOperation;
  order: number;

  pos: Pos;
  presentationBounds: null | Pos;
  /** Set once the raster has grown before its origin or been scaled; see `raster-frame.ts`. */
  contentFrame?: ContentFrame;

  source?: LayerSource;
  operations: readonly LayerOperation[];

  lastHistoryId?: string;
};

export function isUnpromotedCropRasterLayer(layer: Layer): boolean {
  return (
    layer.bitmap === null &&
    (layer.presentationBounds === null || layer.presentationBounds === undefined) &&
    (layer.source?.kind === 'blank' || isRetainedPaintToolSource(layer.source))
  );
}

export type LayersRecord = Record<LayerId, Layer>;

export type LayerPreviewRecord = {
  layer: Layer;
  /** The raster the staged tool args address, to be recorded on the History item. */
  rasterFrame?: RasterFrame;
  /** Logical layer inputs from which this tool preview was materialized. */
  baseLayer?: Layer;
  toolArgs?: ToolArgs;
  previewType?: 'small-caps-text-draft';
};
