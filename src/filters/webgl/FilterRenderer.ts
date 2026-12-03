import type { TexturePool, FilterNode, FilterType } from '../types';
import { getShader, getVertexShader } from '../shaders/FilterShaders';
import { runAIFilter, type AIFilterResult } from '../ai/AIFilters';
import type { BitmapSource } from '../../contexts/layer-types';

export class WebGLFilterRenderer {
  private gl: WebGL2RenderingContext;
  private texturePool: TexturePool;
  private shaderCache: Map<string, WebGLProgram> = new Map();
  private uniformCache: Map<string, WebGLUniformLocation> = new Map();
  private vao: WebGLVertexArrayObject | null = null;
  private vertexBuffer: WebGLBuffer | null = null;
  private indexBuffer: WebGLBuffer | null = null;
  private useFloatTextures: boolean = false;
  private framebuffers: WebGLFramebuffer[] = [];

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.texturePool = new TexturePoolImpl(gl);
    this.initGeometry();
  }

  setUseFloatTextures(value: boolean): void {
    this.useFloatTextures = value;
  }

  private initGeometry(): void {
    const gl = this.gl;

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    this.vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    const vertices = new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, 1, 1, 1, 1, -1, 1, 0, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    this.indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    const posLoc = 0;
    const texLoc = 1;
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(texLoc);
    gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, 16, 8);

    gl.bindVertexArray(null);
  }

  getTexturePool(): TexturePool {
    return this.texturePool;
  }

  getShaderProgram(key: string): WebGLProgram | null {
    if (this.shaderCache.has(key)) {
      return this.shaderCache.get(key)!;
    }

    const fragmentSource = getShader(key);
    if (!fragmentSource) {
      console.error(`Shader not found: ${key}`);
      return null;
    }

    const program = this.createProgram(getVertexShader(), fragmentSource);
    if (program) {
      this.shaderCache.set(key, program);
    }
    return program;
  }

  private createProgram(vsSource: string, fsSource: string): WebGLProgram | null {
    const gl = this.gl;

    const vs = gl.createShader(gl.VERTEX_SHADER)!;
    gl.shaderSource(vs, vsSource);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      console.error('Vertex shader error:', gl.getShaderInfoLog(vs));
      return null;
    }

    const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
    gl.shaderSource(fs, fsSource);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      console.error('Fragment shader error:', gl.getShaderInfoLog(fs));
      return null;
    }

    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('Program link error:', gl.getProgramInfoLog(program));
      return null;
    }

    return program;
  }

  getUniformLocation(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    const key = `${program.toString()}:${name}`;
    if (this.uniformCache.has(key)) {
      return this.uniformCache.get(key)!;
    }
    const location = this.gl.getUniformLocation(program, name);
    if (location) {
      this.uniformCache.set(key, location);
    }
    return location;
  }

  drawFullScreenQuad(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
  }

  createTexture(
    width: number,
    height: number,
    format: number = this.gl.RGBA,
    type: number = this.gl.UNSIGNED_BYTE
  ): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  createFloatTexture(width: number, height: number, internalFormat: number = this.gl.RGBA16F): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  createFramebuffer(texture: WebGLTexture): WebGLFramebuffer {
    const gl = this.gl;
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      console.error('Framebuffer incomplete:', status);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.framebuffers.push(fb);
    return fb;
  }

  isAIFilter(type: FilterType): boolean {
    return type.startsWith('ai.');
  }

  async renderFilterAsync(
    node: FilterNode,
    sourceBitmap: BitmapSource,
    _width: number,
    _height: number,
    onProgress?: (stage: string, progress: number) => void
  ): Promise<AIFilterResult> {
    if (!this.isAIFilter(node.type)) {
      throw new Error(`Not an AI filter: ${node.type}`);
    }
    return runAIFilter(node, sourceBitmap, onProgress);
  }

  renderFilter(
    node: FilterNode,
    sourceTexture: WebGLTexture,
    targetTexture: WebGLTexture | null,
    width: number,
    height: number,
    textureMap?: Map<string, WebGLTexture>
  ): WebGLTexture {
    const gl = this.gl;
    const template = node.type;

    if (template === 'blend-mode') {
      return this.renderBlendMode(node, sourceTexture, targetTexture, width, height, textureMap);
    }

    const shaderKey = this.getShaderKey(node.type);
    if (!shaderKey) {
      console.warn(`No shader for filter type: ${node.type}`);
      return sourceTexture;
    }

    const program = this.getShaderProgram(shaderKey);
    if (!program) return sourceTexture;

    const outputTexture =
      targetTexture || this.texturePool.acquire(width, height, this.useFloatTextures ? 0x881a : 0x1908);
    const fb = this.createFramebuffer(outputTexture);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    this.setUniform(program, 'u_input', 0);
    this.setUniform(program, 'u_texelSize', [1.0 / width, 1.0 / height]);
    this.setUniform(program, 'u_resolution', [width, height]);

    // Bind mask texture if node has mask input
    const maskInput = node.inputs.find((input) => input.type === 'mask' && input.connectedNodeId);
    if (maskInput && textureMap) {
      const maskKey = `${maskInput.connectedNodeId}->${maskInput.connectedOutputId || 'mask'}`;
      const maskTexture = textureMap.get(maskKey);
      if (maskTexture) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, maskTexture);
        this.setUniform(program, 'u_mask', 1);
        this.setUniform(program, 'u_hasMask', 1);
      } else {
        this.setUniform(program, 'u_hasMask', 0);
      }
    } else {
      this.setUniform(program, 'u_hasMask', 0);
    }

    this.bindNodeUniforms(program, node);

    // Handle curve/gradient texture uploads for specific filter types
    if (node.type === 'adjustment.curves') {
      this.uploadCurvesTextures(program, node);
    } else if (node.type === 'adjustment.gradient-map') {
      this.uploadGradientTexture(program, node);
    }

    this.drawFullScreenQuad();

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    return outputTexture;
  }

  private renderBlendMode(
    node: FilterNode,
    baseTexture: WebGLTexture,
    targetTexture: WebGLTexture | null,
    width: number,
    height: number,
    textureMap?: Map<string, WebGLTexture>
  ): WebGLTexture {
    const gl = this.gl;
    const program = this.getShaderProgram('blend-mode');
    if (!program) return baseTexture;

    // Find blend input - blend nodes have two 'source' type inputs (base and blend)
    const blendInput = node.inputs.find((input) => input.type === 'source' && input.id !== 'base');
    let blendTexture: WebGLTexture | null = null;
    if (blendInput && blendInput.connectedNodeId && blendInput.connectedOutputId) {
      const key = `${blendInput.connectedNodeId}->${blendInput.connectedOutputId}`;
      blendTexture = textureMap?.get(key) || null;
    }
    if (!blendTexture) {
      console.warn(`Blend mode filter "${node.label}" missing blend input texture; returning base texture`);
      return baseTexture;
    }

    // Find mask input
    const maskInput = node.inputs.find((input) => input.type === 'mask' && input.connectedNodeId);
    let maskTexture: WebGLTexture | null = null;
    if (maskInput && textureMap) {
      const maskKey = `${maskInput.connectedNodeId}->${maskInput.connectedOutputId || 'mask'}`;
      maskTexture = textureMap.get(maskKey) || null;
    }

    const outputTexture =
      targetTexture || this.texturePool.acquire(width, height, this.useFloatTextures ? 0x881a : 0x1908);
    const fb = this.createFramebuffer(outputTexture);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, baseTexture);
    this.setUniform(program, 'u_base', 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, blendTexture);
    this.setUniform(program, 'u_blend', 1);

    if (maskTexture) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, maskTexture);
      this.setUniform(program, 'u_mask', 2);
      this.setUniform(program, 'u_hasMask', 1);
    } else {
      this.setUniform(program, 'u_hasMask', 0);
    }

    this.setUniform(program, 'u_mode', this.getBlendModeIndex((node.params.mode?.value as string) || 'normal'));
    this.setUniform(program, 'u_opacity', ((node.params.opacity?.value as number) || 100) / 100);
    this.setUniform(program, 'u_resolution', [width, height]);

    this.drawFullScreenQuad();

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    return outputTexture;
  }

  private getBlendModeIndex(mode: string): number {
    const modes = [
      'normal',
      'dissolve',
      'darken',
      'multiply',
      'color-burn',
      'linear-burn',
      'darker-color',
      'lighten',
      'screen',
      'color-dodge',
      'linear-dodge',
      'lighter-color',
      'overlay',
      'soft-light',
      'hard-light',
      'vivid-light',
      'linear-light',
      'pin-light',
      'hard-mix',
      'difference',
      'exclusion',
      'subtract',
      'divide',
      'hue',
      'saturation',
      'color',
      'luminosity',
      'reflect',
      'glow',
      'phoenix',
    ];
    return modes.indexOf(mode);
  }

  private getShaderKey(type: FilterType): string | null {
    const shaderMap: Record<string, string> = {
      'adjustment.levels': 'levels',
      'adjustment.curves': 'curves',
      'adjustment.brightness-contrast': 'brightness-contrast',
      'adjustment.brightness-contrast-basic': 'brightness-contrast',
      'adjustment.hue-saturation': 'hue-saturation',
      'adjustment.color-balance': 'color-balance',
      'adjustment.vibrance': 'vibrance',
      'adjustment.selective-color': 'selective-color',
      'adjustment.channel-mixer': 'channel-mixer',
      'adjustment.invert': 'invert',
      'adjustment.posterize': 'posterize',
      'adjustment.threshold': 'threshold',
      'adjustment.black-white': 'black-white',
      'artistic.colored-pencil': 'colored-pencil',
      'artistic.cutout': 'cutout',
      'artistic.film-grain': 'film-grain',
      'artistic.dry-brush': 'dry-brush',
      'artistic.fresco': 'fresco',
      'artistic.neon-glow': 'neon-glow',
      'artistic.paint-daubs': 'paint-daubs',
      'artistic.palette-knife': 'palette-knife',
      'artistic.plastic-wrap': 'plastic-wrap',
      'artistic.poster-edges': 'poster-edges',
      'artistic.rough-pastels': 'rough-pastels',
      'artistic.smudge-stick': 'smudge-stick',
      'artistic.sponge': 'sponge',
      'artistic.underpainting': 'underpainting',
      'artistic.watercolor': 'watercolor',
      'artistic.accented-edges': 'accented-edges',
      'artistic.angled-strokes': 'angled-strokes',
      'artistic.crosshatch': 'crosshatch',
      'artistic.dark-strokes': 'dark-strokes',
      'artistic.ink-outlines': 'ink-outlines',
      'artistic.spatter': 'spatter',
      'artistic.sprayed-strokes': 'sprayed-strokes',
      'artistic.sumie': 'sumie',
      'sketch.bas-relief': 'bas-relief',
      'sketch.chalk-charcoal': 'chalk-charcoal',
      'sketch.charcoal': 'charcoal',
      'sketch.chrome': 'chrome',
      'sketch.conte-crayon': 'conte-crayon',
      'sketch.graphic-pen': 'graphic-pen',
      'blur.gaussian': 'gaussian-blur',
      'blur.box': 'box-blur',
      'blur.motion': 'motion-blur',
      'blur.radial': 'radial-blur',
      'blur.lens': 'lens-blur',
      'blur.tilt-shift': 'tilt-shift',
      'blur-gallery.field-blur': 'field-blur',
      'blur-gallery.iris-blur': 'iris-blur',
      'blur-gallery.path-blur': 'path-blur',
      'blur-gallery.spin-blur': 'spin-blur',
      'sharpen.unsharp-mask': 'unsharp-mask',
      'sharpen.smart-sharpen': 'smart-sharpen',
      'sharpen.high-pass': 'high-pass',
      'noise.add': 'add-noise',
      'distort.pinch': 'pinch',
      'distort.twirl': 'twirl',
      'distort.ripple': 'ripple',
      'distort.displace': 'displace',
      'distort.perspective': 'perspective',
      'distort.lens-correction': 'lens-correction',
      'distort.glass': 'glass',
      'distort.ocean-ripple': 'ocean-ripple',
      'distort.polar-coords': 'polar-coords',
      'distort.shear': 'shear',
      'distort.spherize': 'spherize',
      'distort.wave': 'wave',
      'distort.zigzag': 'zigzag',
      'texture.craquelure': 'craquelure',
      'texture.grain': 'grain',
      'texture.mosaic-tiles': 'mosaic-tiles',
      'texture.patchwork': 'patchwork',
      'texture.stained-glass': 'stained-glass',
      'texture.texturizer': 'texturizer',
      'stylize.diffuse': 'diffuse',
      'stylize.emboss': 'emboss',
      'stylize.find-edges': 'find-edges',
      'stylize.extrude': 'extrude',
      'stylize.glowing-edges': 'glowing-edges',
      'stylize.oil-paint': 'oil-paint',
      'stylize.solarize': 'solarize',
      'stylize.tiles': 'tiles',
      'stylize.trace-contour': 'trace-contour',
      'stylize.wind': 'wind',
      'pixelate.color-halftone': 'color-halftone',
      'pixelate.crystallize': 'crystallize',
      'pixelate.facet': 'facet',
      'pixelate.fragment': 'fragment',
      'pixelate.mezzotint': 'mezzotint',
      'pixelate.mosaic': 'mosaic',
      'pixelate.pointillize': 'pointillize',
      'render.clouds': 'clouds',
      'render.difference-clouds': 'difference-clouds',
      'render.fibers': 'fibers',
      'render.lens-flare': 'lens-flare',
      'render.lighting-effects': 'lighting-effects',
      'render.flame': 'flame',
      'render.picture-frame': 'picture-frame',
      'render.tree': 'tree',
      'extended.filter-gallery': 'filter-gallery',
      'extended.adaptive-wide-angle': 'adaptive-wide-angle',
      'extended.camera-raw': 'camera-raw',
      'extended.lens-correction': 'lens-correction',
      'extended.liquify': 'liquify',
      'extended.vanishing-point': 'vanishing-point',
      'other.custom': 'custom',
      'other.maximum': 'maximum',
      'other.minimum': 'minimum',
      'other.offset': 'offset',
    };
    return shaderMap[type] || null;
  }

  private bindNodeUniforms(program: WebGLProgram, node: FilterNode): void {
    for (const [name, param] of Object.entries(node.params)) {
      const uniformName = `u_${name}`;
      const location = this.getUniformLocation(program, uniformName);
      if (!location) continue;

      const gl = this.gl;
      const value = param.value;

      switch (param.type) {
        case 'slider':
          if (typeof value === 'number') gl.uniform1f(location, value);
          break;
        case 'select':
          // Map string enum to integer index for shader
          if (typeof value === 'string' && param.options) {
            const idx = param.options.findIndex((o) => o.value === value);
            if (idx >= 0) gl.uniform1i(location, idx);
          } else if (typeof value === 'number') {
            gl.uniform1i(location, value);
          }
          break;
        case 'checkbox':
          if (typeof value === 'boolean') gl.uniform1i(location, value ? 1 : 0);
          break;
        case 'color':
          if (Array.isArray(value) && value.length >= 3) {
            gl.uniform3fv(location, value.slice(0, 3));
          } else if (Array.isArray(value) && value.length === 4) {
            gl.uniform4fv(location, value);
          }
          break;
        case 'curve':
        case 'gradient':
          // These need texture upload via upload1DLUT, not uniform1fv
          // Skip binding here; handled in renderFilter for specific filter types
          break;
      }
    }
  }

  setUniform(program: WebGLProgram, name: string, value: number | number[]): void {
    const gl = this.gl;
    const location = this.getUniformLocation(program, name);
    if (!location) return;

    if (typeof value === 'number') {
      gl.uniform1f(location, value);
    } else if (Array.isArray(value)) {
      if (value.length === 2) gl.uniform2fv(location, value);
      else if (value.length === 3) gl.uniform3fv(location, value);
      else if (value.length === 4) gl.uniform4fv(location, value);
      else if (value.length > 4) gl.uniform1fv(location, value);
    }
  }

  upload1DLUT(texture: WebGLTexture, data: Float32Array): void {
    const gl = this.gl;
    // WebGL2 doesn't support TEXTURE_1D, use 2D texture with height 1
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, data.length, 1, 0, gl.RED, gl.HALF_FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  upload3DLUT(texture: WebGLTexture, data: Float32Array, size: number): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_3D, texture);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, size, size, size, 0, gl.RGB, gl.HALF_FLOAT, data);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private uploadCurvesTextures(program: WebGLProgram, node: FilterNode): void {
    const gl = this.gl;

    // Get curve parameters
    const curveR = node.params.curveR?.value as number[] | undefined;
    const curveG = node.params.curveG?.value as number[] | undefined;
    const curveB = node.params.curveB?.value as number[] | undefined;
    const curveRGB = node.params.curveRGB?.value as number[] | undefined;

    if (!curveR && !curveG && !curveB && !curveRGB) return;

    // Create identity curve if not provided (256 points)
    const identityCurve = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      identityCurve[i] = i / 255;
    }

    const curves = {
      r: curveR || identityCurve,
      g: curveG || identityCurve,
      b: curveB || identityCurve,
      rgb: curveRGB || identityCurve,
    };

    // Create/upload textures for each curve channel
    // WebGL2 doesn't support TEXTURE_1D, use 2D texture with height=1
    const textureUnitBase = 1; // Start from TEXTURE1 (TEXTURE0 is input)

    const curveTextures = [
      { name: 'u_curveR', data: curves.r },
      { name: 'u_curveG', data: curves.g },
      { name: 'u_curveB', data: curves.b },
      { name: 'u_curveRGB', data: curves.rgb },
    ];

    curveTextures.forEach(({ name, data }, index) => {
      const texture = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE0 + textureUnitBase + index);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, data.length, 1, 0, gl.RED, gl.HALF_FLOAT, new Float32Array(data));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      const location = this.getUniformLocation(program, name);
      if (location) {
        gl.uniform1i(location, textureUnitBase + index);
      }
    });
  }

  private uploadGradientTexture(program: WebGLProgram, node: FilterNode): void {
    const gl = this.gl;
    const gradient = node.params.gradient?.value as number[] | undefined;

    if (!gradient || gradient.length === 0) return;

    // Gradient is expected as array of [r, g, b, a] values for each stop
    // Create 1D texture (256x1) with gradient data
    const texture = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    // Convert gradient stops to 256-point interpolation
    const gradientData = new Float32Array(256 * 4);
    const stops = gradient.length / 4;

    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      const stopIndex = Math.min(Math.floor(t * (stops - 1)), stops - 2);
      const localT = (t * (stops - 1)) % 1;

      const r1 = gradient[stopIndex * 4];
      const g1 = gradient[stopIndex * 4 + 1];
      const b1 = gradient[stopIndex * 4 + 2];
      const a1 = gradient[stopIndex * 4 + 3];
      const r2 = gradient[(stopIndex + 1) * 4];
      const g2 = gradient[(stopIndex + 1) * 4 + 1];
      const b2 = gradient[(stopIndex + 1) * 4 + 2];
      const a2 = gradient[(stopIndex + 1) * 4 + 3];

      gradientData[i * 4] = r1 + (r2 - r1) * localT;
      gradientData[i * 4 + 1] = g1 + (g2 - g1) * localT;
      gradientData[i * 4 + 2] = b1 + (b2 - b1) * localT;
      gradientData[i * 4 + 3] = a1 + (a2 - a1) * localT;
    }

    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 256, 1, 0, gl.RGBA, gl.HALF_FLOAT, gradientData);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const location = this.getUniformLocation(program, 'u_gradient');
    if (location) {
      gl.uniform1i(location, 1);
    }
  }

  generateGaussianKernel(sigma: number, radius: number): Float32Array {
    const kernel = new Float32Array(radius + 1);
    const twoSigmaSq = 2.0 * sigma * sigma;
    let sum = 0.0;

    for (let i = 0; i <= radius; i++) {
      const val = Math.exp(-(i * i) / twoSigmaSq);
      kernel[i] = val;
      sum += i === 0 ? val : val * 2.0;
    }

    for (let i = 0; i <= radius; i++) {
      kernel[i] /= sum;
    }

    return kernel;
  }

  destroy(): void {
    const gl = this.gl;
    this.shaderCache.forEach((program) => gl.deleteProgram(program));
    this.shaderCache.clear();
    this.uniformCache.clear();
    this.texturePool.clear();
    this.framebuffers.forEach((fb) => gl.deleteFramebuffer(fb));
    this.framebuffers = [];
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.vertexBuffer) gl.deleteBuffer(this.vertexBuffer);
    if (this.indexBuffer) gl.deleteBuffer(this.indexBuffer);
  }
}

class TexturePoolImpl implements TexturePool {
  private gl: WebGL2RenderingContext;
  private pools: Map<string, WebGLTexture[]> = new Map();

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
  }

  acquire(width: number, height: number, format: number = 0x1908): WebGLTexture {
    const key = `${width}x${height}x${format}`;
    const pool = this.pools.get(key) || [];
    if (pool.length > 0) {
      return pool.pop()!;
    }
    return this.createTexture(width, height, format);
  }

  private createTexture(width: number, height: number, format: number): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, gl.UNSIGNED_BYTE, null);

    // Generate mipmaps for zoom-independent quality
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // Generate mipmap chain
    gl.generateMipmap(gl.TEXTURE_2D);

    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  release(texture: WebGLTexture, width: number, height: number, format: number = 0x1908): void {
    const key = `${width}x${height}x${format}`;
    const pool = this.pools.get(key) || [];
    if (pool.length < 8) {
      pool.push(texture);
      this.pools.set(key, pool);
    } else {
      this.gl.deleteTexture(texture);
    }
  }

  clear(): void {
    this.pools.forEach((textures) => {
      textures.forEach((t) => this.gl.deleteTexture(t));
    });
    this.pools.clear();
  }
}

export function createWebGLFilterRenderer(canvas: HTMLCanvasElement): WebGLFilterRenderer | null {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });

  if (!gl) {
    console.error('WebGL2 not supported');
    return null;
  }

  const floatExt = gl.getExtension('EXT_color_buffer_float');
  const halfExt = gl.getExtension('EXT_color_buffer_half_float');
  if (!floatExt && !halfExt) {
    console.warn('Float textures not supported, falling back to RGBA8');
  }

  return new WebGLFilterRenderer(gl);
}
