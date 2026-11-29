export type FilterType =
  | 'blend-mode'
  | 'adjustment.levels'
  | 'adjustment.curves'
  | 'adjustment.brightness-contrast'
  | 'adjustment.brightness-contrast-basic'
  | 'adjustment.hue-saturation'
  | 'adjustment.color-balance'
  | 'adjustment.vibrance'
  | 'adjustment.selective-color'
  | 'adjustment.channel-mixer'
  | 'adjustment.gradient-map'
  | 'adjustment.posterize'
  | 'adjustment.threshold'
  | 'adjustment.invert'
  | 'adjustment.black-white'
  | 'blur.gaussian'
  | 'blur.box'
  | 'blur.motion'
  | 'blur.radial'
  | 'blur.lens'
  | 'blur.tilt-shift'
  | 'blur-gallery.field-blur'
  | 'blur-gallery.iris-blur'
  | 'blur-gallery.path-blur'
  | 'blur-gallery.spin-blur'
  | 'sharpen.unsharp-mask'
  | 'sharpen.smart-sharpen'
  | 'sharpen.high-pass'
  | 'noise.add'
  | 'noise.reduce'
  | 'noise.median'
  | 'distort.pinch'
  | 'distort.twirl'
  | 'distort.ripple'
  | 'distort.displace'
  | 'distort.perspective'
  | 'distort.lens-correction'
  | 'distort.glass'
  | 'distort.ocean-ripple'
  | 'distort.polar-coords'
  | 'distort.shear'
  | 'distort.spherize'
  | 'distort.wave'
  | 'distort.zigzag'
  | 'texture.craquelure'
  | 'texture.grain'
  | 'texture.mosaic-tiles'
  | 'texture.patchwork'
  | 'texture.stained-glass'
  | 'texture.texturizer'
  | 'stylize.diffuse'
  | 'stylize.emboss'
  | 'stylize.find-edges'
  | 'stylize.extrude'
  | 'stylize.glowing-edges'
  | 'stylize.oil-paint'
  | 'stylize.solarize'
  | 'stylize.tiles'
  | 'stylize.trace-contour'
  | 'stylize.wind'
  | 'pixelate.color-halftone'
  | 'pixelate.crystallize'
  | 'pixelate.facet'
  | 'pixelate.fragment'
  | 'pixelate.mezzotint'
  | 'pixelate.mosaic'
  | 'pixelate.pointillize'
  | 'render.clouds'
  | 'render.difference-clouds'
  | 'render.fibers'
  | 'render.lens-flare'
  | 'render.lighting-effects'
  | 'render.flame'
  | 'render.picture-frame'
  | 'render.tree'
  | 'extended.filter-gallery'
  | 'extended.adaptive-wide-angle'
  | 'extended.camera-raw'
  | 'extended.lens-correction'
  | 'extended.liquify'
  | 'extended.vanishing-point'
  | 'artistic.colored-pencil'
  | 'artistic.cutout'
  | 'artistic.film-grain'
  | 'artistic.dry-brush'
  | 'artistic.fresco'
  | 'artistic.neon-glow'
  | 'artistic.paint-daubs'
  | 'artistic.palette-knife'
  | 'artistic.plastic-wrap'
  | 'artistic.poster-edges'
  | 'artistic.rough-pastels'
  | 'artistic.smudge-stick'
  | 'artistic.sponge'
  | 'artistic.underpainting'
  | 'artistic.watercolor'
  | 'artistic.accented-edges'
  | 'artistic.angled-strokes'
  | 'artistic.crosshatch'
  | 'artistic.dark-strokes'
  | 'artistic.ink-outlines'
  | 'artistic.spatter'
  | 'artistic.sprayed-strokes'
  | 'artistic.sumie'
  | 'sketch.bas-relief'
  | 'sketch.chalk-charcoal'
  | 'sketch.charcoal'
  | 'sketch.chrome'
  | 'sketch.conte-crayon'
  | 'sketch.graphic-pen'
  | 'sketch.bas-relief'
  | 'sketch.chalk-charcoal'
  | 'sketch.charcoal'
  | 'ai.segmentation'
  | 'ai.super-resolution'
  | 'ai.denoise'
  | 'ai.colorize'
  | 'ai.inpaint'
  | 'neural.skin-smoothing'
  | 'neural.jpeg-removal'
  | 'neural.style-transfer'
  | 'neural.colorize'
  | 'neural.super-zoom'
  | 'neural.depth-blur'
  | 'neural.landscape-mixer'
  | 'neural.smart-portrait'
  | 'neural.makeup-transfer'
  | 'neural.harmonization'
  | 'other.custom'
  | 'other.maximum'
  | 'other.minimum'
  | 'other.offset';

export type BlendMode =
  | 'normal'
  | 'dissolve'
  | 'darken'
  | 'multiply'
  | 'color-burn'
  | 'linear-burn'
  | 'darker-color'
  | 'lighten'
  | 'screen'
  | 'color-dodge'
  | 'linear-dodge'
  | 'lighter-color'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'vivid-light'
  | 'linear-light'
  | 'pin-light'
  | 'hard-mix'
  | 'difference'
  | 'exclusion'
  | 'subtract'
  | 'divide'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity'
  | 'reflect'
  | 'glow'
  | 'phoenix';

export interface FilterParam {
  value: number | boolean | string | number[];
  min?: number;
  max?: number;
  step?: number;
  label: string;
  type: 'slider' | 'checkbox' | 'color' | 'curve' | 'select' | 'gradient';
  options?: { label: string; value: string }[];
}

export interface FilterNode {
  id: string;
  type: FilterType;
  label: string;
  enabled: boolean;
  opacity: number;
  blendMode: BlendMode;
  params: Record<string, FilterParam>;
  inputs: FilterNodeInput[];
  outputs: FilterNodeOutput[];
  cache: FilterCache | null;
  dirty: boolean;
  position: { x: number; y: number };
}

export interface FilterNodeInput {
  id: string;
  name: string;
  type: 'source' | 'mask' | 'aux';
  connectedNodeId: string | null;
  connectedOutputId: string | null;
}

export interface FilterNodeOutput {
  id: string;
  name: string;
  type: 'bitmap' | 'mask' | 'data';
}

export interface FilterCache {
  bitmap: ImageBitmap | OffscreenCanvas | null;
  mipmaps: ImageBitmap[];
  revision: number;
  bounds: { x: number; y: number; width: number; height: number };
  proxyLevel: number;
}

export interface FilterGraph {
  id: string;
  nodes: Map<string, FilterNode>;
  edges: Map<string, string>;
  sinks: string[];
  inputNodeId: string | null;
  outputNodeId: string | null;
  revision: number;
}

export interface FilterParamSpec {
  name: string;
  label: string;
  type: 'slider' | 'checkbox' | 'color' | 'curve' | 'select' | 'gradient';
  defaultValue: number | boolean | string | number[];
  min?: number;
  max?: number;
  step?: number;
  options?: { label: string; value: string }[];
}

export interface FilterTemplate {
  type: FilterType;
  label: string;
  category: string;
  icon: string;
  params: FilterParamSpec[];
  inputs: { id: string; name: string; type: 'source' | 'mask' | 'aux' }[];
  outputs: { id: string; name: string; type: 'bitmap' | 'mask' | 'data' }[];
  shaderKey?: string;
  computeShaderKey?: string;
  isAI?: boolean;
  modelId?: string;
}

export interface RenderContext {
  gl: WebGL2RenderingContext;
  width: number;
  height: number;
  sourceTexture: WebGLTexture;
  targetTexture: WebGLTexture | null;
  texturePool: TexturePool;
  shaderCache: Map<string, WebGLProgram>;
  uniformCache: Map<string, WebGLUniformLocation>;
}

export interface TexturePool {
  acquire(width: number, height: number, format: number): WebGLTexture;
  release(texture: WebGLTexture, width: number, height: number, format: number): void;
  clear(): void;
}

export interface RenderStats {
  nodesProcessed: number;
  gpuTimeMs: number;
  memoryUsedMB: number;
  proxyLevel: number;
}

export interface FilterPipelineResult {
  outputTexture: WebGLTexture | ImageBitmap | OffscreenCanvas;
  stats: RenderStats;
  proxyOutput?: ImageBitmap;
}
