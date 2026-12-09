import type { FilterGraphData, WorkerCapabilities, RenderStats } from './protocol';

interface FilterNodeData {
  id: string;
  type: string;
  label: string;
  enabled: boolean;
  opacity: number;
  blendMode: string;
  params: Record<string, FilterParamData>;
  inputs: FilterNodeInputData[];
  outputs: FilterNodeOutputData[];
  position: { x: number; y: number };
}

interface FilterNodeInputData {
  id: string;
  name: string;
  type: 'source' | 'mask' | 'aux';
  connectedNodeId: string | null;
  connectedOutputId: string | null;
}

interface FilterNodeOutputData {
  id: string;
  name: string;
  type: 'bitmap' | 'mask' | 'data';
}

interface FilterParamData {
  value: number | boolean | string | number[];
  min?: number;
  max?: number;
  step?: number;
  label: string;
  type: 'slider' | 'checkbox' | 'color' | 'curve' | 'select' | 'gradient';
  options?: { label: string; value: string }[];
}

class FilterWorkerRenderer {
  private canvas!: OffscreenCanvas;
  private gl!: WebGL2RenderingContext;
  private textures: Map<string, WebGLTexture> = new Map();
  private framebuffers: Map<string, WebGLFramebuffer> = new Map();
  private programs: Map<string, WebGLProgram> = new Map();
  private vao: WebGLVertexArrayObject | null = null;
  private sourceImages: Map<string, ImageBitmap> = new Map();
  private abortController: AbortController | null = null;

  async initialize(options: {
    width: number;
    height: number;
    proxyLevel?: number;
    useFloatTextures?: boolean;
  }): Promise<WorkerCapabilities> {
    this.canvas = new OffscreenCanvas(options.width, options.height);
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });

    if (!gl) {
      throw new Error('WebGL2 not supported in worker');
    }

    this.gl = gl;

    const floatExt = gl.getExtension('EXT_color_buffer_float');
    const halfExt = gl.getExtension('EXT_color_buffer_half_float');

    const capabilities: WorkerCapabilities = {
      webgl2: true,
      floatTextures: !!floatExt,
      halfFloatTextures: !!halfExt,
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
    };

    this.initGeometry();
    return capabilities;
  }

  private initGeometry(): void {
    const gl = this.gl;

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    const vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    const vertices = new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, 1, 1, 1, 1, -1, 1, 0, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    const indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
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

  private getShader(type: string): string {
    const shaders: Record<string, string> = {
      'blend-mode': BLEND_MODE_FRAGMENT,
      levels: LEVELS_FRAGMENT,
      curves: CURVES_FRAGMENT,
      'brightness-contrast': BRIGHTNESS_CONTRAST_FRAGMENT,
      'hue-saturation': HUE_SATURATION_FRAGMENT,
      'color-balance': COLOR_BALANCE_FRAGMENT,
      vibrance: VIBRANCE_FRAGMENT,
      'selective-color': SELECTIVE_COLOR_FRAGMENT,
      'channel-mixer': CHANNEL_MIXER_FRAGMENT,
      'colored-pencil': COLORED_PENCIL_FRAGMENT,
      cutout: CUTOUT_FRAGMENT,
      'film-grain': FILM_GRAIN_FRAGMENT,
      'dry-brush': DRY_BRUSH_FRAGMENT,
      fresco: FRESCO_FRAGMENT,
      'neon-glow': NEON_GLOW_FRAGMENT,
      'paint-daubs': PAINT_DAUBS_FRAGMENT,
      'palette-knife': PALETTE_KNIFE_FRAGMENT,
      'plastic-wrap': PLASTIC_WRAP_FRAGMENT,
      invert: INVERT_FRAGMENT,
      posterize: POSTERIZE_FRAGMENT,
      threshold: THRESHOLD_FRAGMENT,
      'black-white': BLACK_WHITE_FRAGMENT,
      'gaussian-blur': GAUSSIAN_BLUR_FRAGMENT,
      'box-blur': BOX_BLUR_FRAGMENT,
      'motion-blur': MOTION_BLUR_FRAGMENT,
      'radial-blur': RADIAL_BLUR_FRAGMENT,
      'lens-blur': LENS_BLUR_FRAGMENT,
      'smart-sharpen': SMART_SHARPEN_FRAGMENT,
      'unsharp-mask': UNSHARP_MASK_FRAGMENT,
      'high-pass': HIGH_PASS_FRAGMENT,
      'add-noise': ADD_NOISE_FRAGMENT,
      pinch: PINCH_FRAGMENT,
      twirl: TWIRL_FRAGMENT,
      displace: DISPLACE_FRAGMENT,
      perspective: PERSPECTIVE_FRAGMENT,
      'lens-correction': LENS_CORRECTION_FRAGMENT,
      glass: GLASS_FRAGMENT,
      'ocean-ripple': OCEAN_RIPPLE_FRAGMENT,
      'polar-coords': POLAR_COORDS_FRAGMENT,
      shear: SHEAR_FRAGMENT,
      spherize: SPHERIZE_FRAGMENT,
      ripple: RIPPLE_FRAGMENT,
      wave: WAVE_FRAGMENT,
      zigzag: ZIGZAG_FRAGMENT,
      craquelure: CRACKLE_FRAGMENT,
      grain: GRAIN_FRAGMENT,
      'mosaic-tiles': MOSAIC_TILES_FRAGMENT,
      patchwork: PATCHWORK_FRAGMENT,
      'stained-glass': STAINED_GLASS_FRAGMENT,
      texturizer: TEXTURIZER_FRAGMENT,
      diffuse: DIFFUSE_FRAGMENT,
      emboss: EMBOSS_FRAGMENT,
      'find-edges': FIND_EDGES_FRAGMENT,
      extrude: EXTRUDE_FRAGMENT,
      'glowing-edges': GLOWING_EDGES_FRAGMENT,
      'oil-paint': OIL_PAINT_FRAGMENT,
      solarize: SOLARIZE_FRAGMENT,
      tiles: TILES_FRAGMENT,
      'trace-contour': TRACE_CONTOUR_FRAGMENT,
      wind: WIND_FRAGMENT,
      'color-halftone': COLOR_HALFTONE_FRAGMENT,
      crystallize: CRYSTALLIZE_FRAGMENT,
      facet: FACET_FRAGMENT,
      fragment: FRAGMENT_FRAGMENT,
      mezzotint: MEZZOTINT_FRAGMENT,
      mosaic: MOSAIC_FRAGMENT,
      pointillize: POINTILLIZE_FRAGMENT,
      'filter-gallery': FILTER_GALLERY_FRAGMENT,
      'adaptive-wide-angle': ADAPTIVE_WIDE_ANGLE_FRAGMENT,
      'gradient-map': GRADIENT_MAP_FRAGMENT,
    };
    return shaders[type] || '';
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

  private getProgram(key: string): WebGLProgram | null {
    if (this.programs.has(key)) {
      return this.programs.get(key)!;
    }

    const fragmentSource = this.getShader(key);
    if (!fragmentSource) {
      console.error(`Shader not found: ${key}`);
      return null;
    }

    const program = this.createProgram(VERTEX_SHADER, fragmentSource);
    if (program) {
      this.programs.set(key, program);
    }
    return program;
  }

  private drawFullScreenQuad(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
  }

  private createTexture(
    width: number,
    height: number,
    format: number = this.gl.RGBA,
    type: number = this.gl.UNSIGNED_BYTE
  ): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, type, null);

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

  private createFramebuffer(texture: WebGLTexture): WebGLFramebuffer {
    const gl = this.gl;
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      console.error('Framebuffer incomplete:', status);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return fb;
  }

  async openSource(sourceId: string, imageBitmap: ImageBitmap): Promise<void> {
    this.sourceImages.set(sourceId, imageBitmap);
  }

  async render(
    graph: FilterGraphData,
    options: {
      quality: 'interactive' | 'settled' | 'final';
      roi?: { x: number; y: number; width: number; height: number };
      previewExtent?: { width: number; height: number };
      seed?: number;
    },
    onProgress?: (stage: string, fraction: number) => void
  ): Promise<{ imageBitmap: ImageBitmap; stats: RenderStats }> {
    const gl = this.gl;

    this.abortController = new AbortController();

    const textureMap = new Map<string, WebGLTexture>();

    for (const node of graph.nodes) {
      if (node.type === 'source' && node.inputs.length > 0) {
        const sourceId = node.id;
        const bitmap = this.sourceImages.get(sourceId);
        if (bitmap) {
          const texture = this.createTexture(bitmap.width, bitmap.height);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
          textureMap.set(`${node.id}-out`, texture);
        }
      }
    }

    const executionOrder = this.getExecutionOrder(graph);
    let currentTexture: WebGLTexture | null = null;
    const stats: RenderStats = {
      nodesProcessed: 0,
      gpuTimeMs: 0,
      memoryUsedMB: 0,
      proxyLevel: 0,
    };

    for (let i = 0; i < executionOrder.length; i++) {
      if (this.abortController?.signal.aborted) {
        throw new Error('Cancelled');
      }

      const node = executionOrder[i];
      if (!node.enabled) continue;

      onProgress?.(`Rendering ${node.label}`, i / executionOrder.length);

      const nodeStartTime = performance.now();
      currentTexture = this.renderNode(node, currentTexture, graph, textureMap, options);
      stats.gpuTimeMs += performance.now() - nodeStartTime;
      stats.nodesProcessed++;

      for (const output of node.outputs) {
        textureMap.set(`${node.id}->${output.id}`, currentTexture!);
      }
    }

    onProgress?.('Reading back result', 1.0);

    const outputBitmap = await this.readbackTexture(currentTexture!, options);

    return {
      imageBitmap: outputBitmap,
      stats,
    };
  }

  private getExecutionOrder(graph: FilterGraphData): FilterNodeData[] {
    const visited = new Set<string>();
    const temp = new Set<string>();
    const order: string[] = [];

    const visit = (nodeId: string): void => {
      if (temp.has(nodeId)) {
        throw new Error('Cycle detected in filter graph');
      }
      if (visited.has(nodeId)) return;

      temp.add(nodeId);
      const node = graph.nodes.find((n) => n.id === nodeId);
      if (node) {
        for (const input of node.inputs) {
          if (input.connectedNodeId) {
            visit(input.connectedNodeId);
          }
        }
      }
      temp.delete(nodeId);
      visited.add(nodeId);
      order.push(nodeId);
    };

    for (const node of graph.nodes) {
      if (!visited.has(node.id)) {
        visit(node.id);
      }
    }

    return order
      .reverse()
      .map((id) => graph.nodes.find((n) => n.id === id)!)
      .filter(Boolean);
  }

  private renderNode(
    node: FilterNodeData,
    sourceTexture: WebGLTexture | null,
    _graph: FilterGraphData,
    textureMap: Map<string, WebGLTexture>,
    options: {
      quality: 'interactive' | 'settled' | 'final';
      roi?: { x: number; y: number; width: number; height: number };
      previewExtent?: { width: number; height: number };
      seed?: number;
    }
  ): WebGLTexture {
    const gl = this.gl;

    if (node.type === 'blend-mode') {
      return this.renderBlendMode(node, sourceTexture!, textureMap, options);
    }

    const shaderKey = this.getShaderKey(node.type);
    if (!shaderKey) {
      console.warn(`No shader for filter type: ${node.type}`);
      return sourceTexture!;
    }

    const program = this.getProgram(shaderKey);
    if (!program) return sourceTexture!;

    const width = options.previewExtent?.width || 512;
    const height = options.previewExtent?.height || 512;

    const outputTexture = this.createTexture(width, height);
    const fb = this.createFramebuffer(outputTexture);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    this.setUniform(program, 'u_input', 0);
    this.setUniform(program, 'u_texelSize', [1.0 / width, 1.0 / height]);
    this.setUniform(program, 'u_resolution', [width, height]);

    this.bindNodeUniforms(program, node);

    this.drawFullScreenQuad();

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    return outputTexture;
  }

  private renderBlendMode(
    node: FilterNodeData,
    baseTexture: WebGLTexture,
    textureMap: Map<string, WebGLTexture>,
    options: any
  ): WebGLTexture {
    const gl = this.gl;
    const program = this.getProgram('blend-mode');
    if (!program) return baseTexture;

    const blendInput = node.inputs.find((input) => input.type === 'source' && input.id !== 'base');
    let blendTexture: WebGLTexture | null = null;
    if (blendInput && blendInput.connectedNodeId && blendInput.connectedOutputId) {
      const key = `${blendInput.connectedNodeId}->${blendInput.connectedOutputId}`;
      blendTexture = textureMap.get(key) || null;
    }
    if (!blendTexture) {
      console.warn(`Blend mode filter "${node.label}" missing blend input texture`);
      return baseTexture;
    }

    // Find mask input
    const maskInput = node.inputs.find((input) => input.type === 'mask' && input.connectedNodeId);
    let maskTexture: WebGLTexture | null = null;
    if (maskInput && textureMap) {
      const maskKey = `${maskInput.connectedNodeId}->${maskInput.connectedOutputId || 'mask'}`;
      maskTexture = textureMap.get(maskKey) || null;
    }

    const width = options.previewExtent?.width || 512;
    const height = options.previewExtent?.height || 512;

    const outputTexture = this.createTexture(width, height);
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

  private getShaderKey(type: string): string | null {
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
      'blur.gaussian': 'gaussian-blur',
      'blur.box': 'box-blur',
      'blur.motion': 'motion-blur',
      'blur.radial': 'radial-blur',
      'blur.lens': 'lens-blur',
      'blur.tilt-shift': 'tilt-shift',
      'sharpen.unsharp-mask': 'unsharp-mask',
      'sharpen.smart-sharpen': 'smart-sharpen',
      'sharpen.high-pass': 'high-pass',
      'noise.add': 'add-noise',
      'distort.pinch': 'pinch',
      'distort.twirl': 'twirl',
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

  private bindNodeUniforms(program: WebGLProgram, node: FilterNodeData): void {
    for (const [name, param] of Object.entries(node.params)) {
      const uniformName = `u_${name}`;
      const location = this.gl.getUniformLocation(program, uniformName);
      if (!location) continue;

      const gl = this.gl;
      const value = param.value;

      switch (param.type) {
        case 'slider':
          if (typeof value === 'number') gl.uniform1f(location, value);
          break;
        case 'select':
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
          break;
      }
    }
  }

  private setUniform(program: WebGLProgram, name: string, value: number | number[]): void {
    const gl = this.gl;
    const location = this.gl.getUniformLocation(program, name);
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

  private async readbackTexture(texture: WebGLTexture, options: any): Promise<ImageBitmap> {
    const gl = this.gl;
    const width = options.previewExtent?.width || 512;
    const height = options.previewExtent?.height || 512;

    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    const imageData = new ImageData(new Uint8ClampedArray(pixels), width, height);
    ctx.putImageData(imageData, 0, 0);

    return canvas.transferToImageBitmap();
  }

  cancel(): void {
    this.abortController?.abort();
  }

  releaseSource(sourceId: string): void {
    this.sourceImages.delete(sourceId);
  }

  shutdown(): void {
    const gl = this.gl;
    this.programs.forEach((program) => gl.deleteProgram(program));
    this.programs.clear();
    this.textures.forEach((texture) => gl.deleteTexture(texture));
    this.textures.clear();
    this.framebuffers.forEach((fb) => gl.deleteFramebuffer(fb));
    this.framebuffers.clear();
    if (this.vao) gl.deleteVertexArray(this.vao);
  }
}

// Shader sources (inlined for worker)
const VERTEX_SHADER = `#version 300 es
precision highp float;

in vec2 a_position;
in vec2 a_texCoord;

out vec2 v_texCoord;

uniform vec2 u_resolution;

void main() {
  vec2 clipSpace = (a_position / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clipSpace * vec2(1, -1), 0, 1);
  v_texCoord = a_texCoord;
}
`;

const BLEND_MODE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_base;
uniform sampler2D u_blend;
uniform sampler2D u_mask;
uniform int u_mode;
uniform float u_opacity;
uniform bool u_hasMask;

vec3 blendNormal(vec3 base, vec3 blend) { return blend; }
vec3 blendDissolve(vec3 base, vec3 blend) { return blend; }
vec3 blendDarken(vec3 base, vec3 blend) { return min(base, blend); }
vec3 blendMultiply(vec3 base, vec3 blend) { return base * blend; }
vec3 blendColorBurn(vec3 base, vec3 blend) { return max(1.0 - (1.0 - base) / max(blend, vec3(1e-6)), vec3(0.0)); }
vec3 blendLinearBurn(vec3 base, vec3 blend) { return max(base + blend - 1.0, 0.0); }
vec3 blendDarkerColor(vec3 base, vec3 blend) { float lb = dot(base, vec3(0.2126, 0.7152, 0.0722)); float ll = dot(blend, vec3(0.2126, 0.7152, 0.0722)); return ll < lb ? blend : base; }
vec3 blendLighten(vec3 base, vec3 blend) { return max(base, blend); }
vec3 blendScreen(vec3 base, vec3 blend) { return 1.0 - (1.0 - base) * (1.0 - blend); }
vec3 blendColorDodge(vec3 base, vec3 blend) { return min(base / max(1.0 - blend, vec3(1e-6)), vec3(1.0)); }
vec3 blendLinearDodge(vec3 base, vec3 blend) { return min(base + blend, 1.0); }
vec3 blendLighterColor(vec3 base, vec3 blend) { float lb = dot(base, vec3(0.2126, 0.7152, 0.0722)); float ll = dot(blend, vec3(0.2126, 0.7152, 0.0722)); return ll > lb ? blend : base; }
vec3 blendOverlay(vec3 base, vec3 blend) { return base < vec3(0.5) ? 2.0 * base * blend : 1.0 - 2.0 * (1.0 - base) * (1.0 - blend); }
vec3 blendSoftLight(vec3 base, vec3 blend) { vec3 result = vec3(0.0); result.x = blend.x < 0.5 ? base.x - (1.0 - 2.0 * blend.x) * base.x * (1.0 - base.x) : base.x + (2.0 * blend.x - 1.0) * (sqrt(base.x) - base.x); result.y = blend.y < 0.5 ? base.y - (1.0 - 2.0 * blend.y) * base.y * (1.0 - base.y) : base.y + (2.0 * blend.y - 1.0) * (sqrt(base.y) - base.y); result.z = blend.z < 0.5 ? base.z - (1.0 - 2.0 * blend.z) * base.z * (1.0 - base.z) : base.z + (2.0 * blend.z - 1.0) * (sqrt(base.z) - base.z); return result; }
vec3 blendHardLight(vec3 base, vec3 blend) { return blendOverlay(blend, base); }
vec3 blendVividLight(vec3 base, vec3 blend) { return blend < vec3(0.5) ? blendColorBurn(base, 2.0 * blend) : blendColorDodge(base, 2.0 * (blend - 0.5)); }
vec3 blendLinearLight(vec3 base, vec3 blend) { return blend < vec3(0.5) ? blendLinearBurn(base, 2.0 * blend) : blendLinearDodge(base, 2.0 * (blend - 0.5)); }
vec3 blendPinLight(vec3 base, vec3 blend) { return blend < vec3(0.5) ? min(base, 2.0 * blend) : max(base, 2.0 * blend - 1.0); }
vec3 blendHardMix(vec3 base, vec3 blend) { return (base + blend >= vec3(1.0)) ? vec3(1.0) : vec3(0.0); }
vec3 blendDifference(vec3 base, vec3 blend) { return abs(base - blend); }
vec3 blendExclusion(vec3 base, vec3 blend) { return base + blend - 2.0 * base * blend; }
vec3 blendSubtract(vec3 base, vec3 blend) { return max(base - blend, 0.0); }
vec3 blendDivide(vec3 base, vec3 blend) { return min(vec3(1.0), base / max(blend, vec3(1e-6))); }
float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 setLuminosity(vec3 c, float lum) { float d = lum - luminance(c); vec3 result = c + vec3(d); float l = luminance(result); float cMin = min(min(result.x, result.y), result.z); float cMax = max(max(result.x, result.y), result.z); if (cMin < 0.0) result = mix(vec3(l), result, l / (l - cMin)); if (cMax > 1.0) result = mix(vec3(l), result, (1.0 - l) / (cMax - l)); return result; }
vec3 setSaturation(vec3 c, float s) { float l = luminance(c); float cMax = max(max(c.x, c.y), c.z); float cMin = min(min(c.x, c.y), c.z); if (cMax == cMin) return vec3(l); float cMid = c.x + c.y + c.z - cMax - cMin; float scale = (cMax - l) / (cMax - cMid); return mix(vec3(l), c, s * scale); }
vec3 blendHue(vec3 base, vec3 blend) { return setLuminosity(setSaturation(blend, max(max(blend.x, blend.y), blend.z) - min(min(blend.x, blend.y), blend.z)), luminance(base)); }
vec3 blendSaturation(vec3 base, vec3 blend) { return setLuminosity(setSaturation(base, max(max(blend.x, blend.y), blend.z) - min(min(blend.x, blend.y), blend.z)), luminance(base)); }
vec3 blendColor(vec3 base, vec3 blend) { return setLuminosity(blend, luminance(base)); }
vec3 blendLuminosity(vec3 base, vec3 blend) { return setLuminosity(base, luminance(blend)); }
vec3 blendReflect(vec3 base, vec3 blend) { return min(base * base / max(1.0 - blend, vec3(1e-6)), vec3(1.0)); }
vec3 blendGlow(vec3 base, vec3 blend) { return blendReflect(blend, base); }
vec3 blendPhoenix(vec3 base, vec3 blend) { return min(base, blend) - max(base, blend) + 1.0; }
vec3 sRGBToLinear(vec3 c) { vec3 low = c / 12.92; vec3 high = pow((c + 0.055) / 1.055, vec3(2.4)); return mix(low, high, step(vec3(0.04045), c)); }
vec3 linearToSRGB(vec3 c) { vec3 low = c * 12.92; vec3 high = 1.055 * pow(c, vec3(1.0/2.4)) - 0.055; return mix(low, high, step(vec3(0.0031308), c)); }
vec3 applyBlendMode(vec3 base, vec3 blend, float baseAlpha, float blendAlpha, int mode, float opacity) { vec3 result; bool isSeparable = mode != 24 && mode != 25 && mode != 26 && mode != 27 && mode != 28 && mode != 29 && mode != 30; vec3 baseSRGB = isSeparable ? base : sRGBToLinear(base); vec3 blendSRGB = isSeparable ? blend : sRGBToLinear(blend); switch (mode) { case 0: result = blendNormal(baseSRGB, blendSRGB); break; case 1: result = blendDissolve(baseSRGB, blendSRGB); break; case 2: result = blendDarken(baseSRGB, blendSRGB); break; case 3: result = blendMultiply(baseSRGB, blendSRGB); break; case 4: result = blendColorBurn(baseSRGB, blendSRGB); break; case 5: result = blendLinearBurn(baseSRGB, blendSRGB); break; case 6: result = blendDarkerColor(baseSRGB, blendSRGB); break; case 7: result = blendLighten(baseSRGB, blendSRGB); break; case 8: result = blendScreen(baseSRGB, blendSRGB); break; case 9: result = blendColorDodge(baseSRGB, blendSRGB); break; case 10: result = blendLinearDodge(baseSRGB, blendSRGB); break; case 11: result = blendLighterColor(baseSRGB, blendSRGB); break; case 12: result = blendOverlay(baseSRGB, blendSRGB); break; case 13: result = blendSoftLight(baseSRGB, blendSRGB); break; case 14: result = blendHardLight(baseSRGB, blendSRGB); break; case 15: result = blendVividLight(baseSRGB, blendSRGB); break; case 16: result = blendLinearLight(baseSRGB, blendSRGB); break; case 17: result = blendPinLight(baseSRGB, blendSRGB); break; case 18: result = blendHardMix(baseSRGB, blendSRGB); break; case 19: result = blendDifference(baseSRGB, blendSRGB); break; case 20: result = blendExclusion(baseSRGB, blendSRGB); break; case 21: result = blendSubtract(baseSRGB, blendSRGB); break; case 22: result = blendDivide(baseSRGB, blendSRGB); break; case 23: result = blendHue(baseSRGB, blendSRGB); break; case 24: result = blendSaturation(baseSRGB, blendSRGB); break; case 25: result = blendColor(baseSRGB, blendSRGB); break; case 26: result = blendLuminosity(baseSRGB, blendSRGB); break; case 27: result = blendReflect(baseSRGB, blendSRGB); break; case 28: result = blendGlow(baseSRGB, blendSRGB); break; case 29: result = blendPhoenix(baseSRGB, blendSRGB); break; default: result = blendNormal(baseSRGB, blendSRGB); } if (!isSeparable) { result = linearToSRGB(result); } vec3 basePM = base * baseAlpha; vec3 blendPM = blend * blendAlpha; vec3 blended = mix(basePM, result * blendAlpha, opacity); float outAlpha = baseAlpha + blendAlpha * (1.0 - baseAlpha); if (outAlpha > 0.0) { blended /= outAlpha; } return blended; }

void main() { vec4 base = texture(u_base, v_texCoord); vec4 blend = texture(u_blend, v_texCoord); vec3 blended = applyBlendMode(base.rgb, blend.rgb, base.a, blend.a, u_mode, u_opacity); if (u_hasMask) { float mask = texture(u_mask, v_texCoord).r; blended = mix(base.rgb * base.a, blended, mask); } float outAlpha = base.a + blend.a * (1.0 - base.a); fragColor = vec4(blended, outAlpha); }
`;

const LEVELS_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec4 u_minima; uniform vec4 u_maxima; uniform vec4 u_gamma; uniform vec4 u_outMinima; uniform vec4 u_outMaxima; uniform int u_channel;
vec4 applyLevels(vec4 color) { vec4 range = max(abs(u_maxima - u_minima), vec4(1.0/255.0)); vec4 col = (color - u_minima) / range; vec4 gamma = u_gamma; col = pow(max(col, vec4(0.0)), 1.0 / gamma); col = col * (u_outMaxima - u_outMinima) + u_outMinima; return clamp(col, 0.0, 1.0); }
void main() { vec4 color = texture(u_input, v_texCoord); vec4 result = applyLevels(color); if (u_channel == 1) result.gb = color.gb; else if (u_channel == 2) result.rb = color.rb; else if (u_channel == 3) result.rg = color.rg; fragColor = result; }
`;

const CURVES_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform sampler2D u_curveR; uniform sampler2D u_curveG; uniform sampler2D u_curveB; uniform sampler2D u_curveRGB; uniform int u_channel;
float sampleCurve(sampler2D curve, float x) { return texture(curve, vec2(x, 0.5)).r; }
void main() { vec4 color = texture(u_input, v_texCoord); vec4 result = color; if (u_channel == 0) { result.r = sampleCurve(u_curveRGB, color.r); result.g = sampleCurve(u_curveRGB, color.g); result.b = sampleCurve(u_curveRGB, color.b); } else if (u_channel == 1) { result.r = sampleCurve(u_curveR, color.r); } else if (u_channel == 2) { result.g = sampleCurve(u_curveG, color.g); } else if (u_channel == 3) { result.b = sampleCurve(u_curveB, color.b); } fragColor = result; }
`;

const BRIGHTNESS_CONTRAST_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_brightness; uniform float u_contrast; uniform bool u_legacy;
vec3 applyBrightnessContrast(vec3 color, float brightness, float contrast, bool legacy) { vec3 result = color; if (legacy) { result += vec3(brightness / 100.0); result = (result - 0.5) * (1.0 + contrast / 100.0) + 0.5; } else { result = clamp(result + vec3(brightness / 100.0), 0.0, 1.0); float contrastFactor = pow(2.0, contrast / 50.0); result = clamp((result - 0.5) * contrastFactor + 0.5, 0.0, 1.0); } return result; }
void main() { vec4 color = texture(u_input, v_texCoord); vec3 adjusted = applyBrightnessContrast(color.rgb, u_brightness, u_contrast, u_legacy); fragColor = vec4(adjusted, color.a); }
`;

const HUE_SATURATION_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_hue; uniform float u_saturation; uniform float u_lightness; uniform bool u_colorize; uniform float u_colorizeHue; uniform float u_colorizeSaturation; uniform int u_range;
vec3 rgb2hsv(vec3 c) { vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0); vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g)); vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r)); float d = q.x - min(q.w, q.y); float e = 1.0e-10; return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x); }
vec3 hsv2rgb(vec3 c) { vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0); vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www); return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y); }
float hueToRange(float h, int range) { if (range == 0) return 1.0; float hDeg = h * 360.0; if (range == 1) return smoothstep(345.0, 15.0, hDeg) * smoothstep(15.0, 345.0, hDeg); if (range == 2) return smoothstep(15.0, 45.0, hDeg) * smoothstep(75.0, 45.0, hDeg); if (range == 3) return smoothstep(45.0, 75.0, hDeg) * smoothstep(105.0, 75.0, hDeg); if (range == 4) return smoothstep(105.0, 135.0, hDeg) * smoothstep(165.0, 135.0, hDeg); if (range == 5) return smoothstep(135.0, 165.0, hDeg) * smoothstep(195.0, 165.0, hDeg); if (range == 6) return smoothstep(165.0, 195.0, hDeg) * smoothstep(225.0, 195.0, hDeg); if (range == 7) return smoothstep(195.0, 225.0, hDeg) * smoothstep(255.0, 225.0, hDeg); if (range == 8) return smoothstep(225.0, 255.0, hDeg) * smoothstep(285.0, 255.0, hDeg); if (range == 9) return smoothstep(255.0, 285.0, hDeg) * smoothstep(315.0, 285.0, hDeg); if (range == 10) return smoothstep(285.0, 315.0, hDeg) * smoothstep(345.0, 315.0, hDeg); if (range == 11) return smoothstep(315.0, 345.0, hDeg); return 1.0; }
void main() { vec4 color = texture(u_input, v_texCoord); vec3 hsv = rgb2hsv(color.rgb); if (u_colorize) { hsv.x = u_colorizeHue / 360.0; hsv.y = u_colorizeSaturation / 100.0; } else { float rangeMask = hueToRange(hsv.x, u_range); hsv.x = mod(hsv.x + u_hue / 360.0, 1.0); hsv.y = clamp(hsv.y * (1.0 + u_saturation / 100.0 * rangeMask), 0.0, 1.0); hsv.z = clamp(hsv.z + u_lightness / 100.0 * rangeMask, 0.0, 1.0); } vec3 rgb = hsv2rgb(hsv); fragColor = vec4(rgb, color.a); }
`;

const COLOR_BALANCE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec3 u_shadows; uniform vec3 u_midtones; uniform vec3 u_highlights; uniform bool u_preserveLuminosity;
float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 applyColorBalance(vec3 color) { float lum = luminance(color); vec3 adj = vec3(0.0); float shadowWeight = smoothstep(0.0, 0.5, 1.0 - lum); float midtoneWeight = 1.0 - abs(lum - 0.5) * 2.0; float highlightWeight = smoothstep(0.5, 1.0, lum); adj += u_shadows * shadowWeight; adj += u_midtones * midtoneWeight; adj += u_highlights * highlightWeight; vec3 result = color + adj / 100.0; if (u_preserveLuminosity) { float newLum = luminance(result); if (newLum > 0.0) { result *= lum / newLum; } } return clamp(result, 0.0, 1.0); }
void main() { vec4 color = texture(u_input, v_texCoord); vec3 balanced = applyColorBalance(color.rgb); fragColor = vec4(balanced, color.a); }
`;

const VIBRANCE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_vibrance; uniform float u_saturation;
float saturation(vec3 c) { float maxC = max(max(c.x, c.y), c.z); float minC = min(min(c.x, c.y), c.z); return maxC - minC; }
vec3 hsv2rgb(vec3 c) { vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0); vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www); return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y); }
vec3 rgb2hsv(vec3 c) { vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0); vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g)); vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r)); float d = q.x - min(q.w, q.y); float e = 1.0e-10; return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x); }
void main() { vec4 color = texture(u_input, v_texCoord); vec3 hsv = rgb2hsv(color.rgb); float sat = saturation(color.rgb); float vibranceFactor = 1.0 + (u_vibrance / 100.0) * (1.0 - sat); hsv.y = clamp(hsv.y * vibranceFactor, 0.0, 1.0); hsv.y = clamp(hsv.y * (1.0 + u_saturation / 100.0), 0.0, 1.0); vec3 rgb = hsv2rgb(hsv); fragColor = vec4(rgb, color.a); }
`;

const SELECTIVE_COLOR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_method;
uniform int u_color;
uniform float u_cyan;
uniform float u_magenta;
uniform float u_yellow;
uniform float u_black;

vec3 rgb2cmyk(vec3 c) {
  float k = 1.0 - max(max(c.r, c.g), c.b);
  float c = (1.0 - c.r - k) / (1.0 - k + 1e-10);
  float m = (1.0 - c.g - k) / (1.0 - k + 1e-10);
  float y = (1.0 - c.b - k) / (1.0 - k + 1e-10);
  return vec3(c, m, y);
}

vec3 cmyk2rgb(vec3 cmyk) {
  float k = 1.0 - max(max(cmyk.x, cmyk.y), cmyk.z);
  vec3 rgb = vec3(
    1.0 - min(1.0, cmyk.x * (1.0 - k) + k),
    1.0 - min(1.0, cmyk.y * (1.0 - k) + k),
    1.0 - min(1.0, cmyk.z * (1.0 - k) + k)
  );
  return rgb;
}

float getComponentWeight(vec3 color, int colorIndex) {
  float h = atan(color.g - color.b, 2.0 * color.r - color.g - color.b) / 3.14159265;
  float s = 1.0 - 3.0 * min(min(color.r, color.g), color.b) / (color.r + color.g + color.b + 1e-10);
  float v = max(max(color.r, color.g), color.b);
  
  if (colorIndex == 0) return smoothstep(0.08, 0.0, abs(h - 0.0)) * v;
  if (colorIndex == 1) return smoothstep(0.08, 0.0, abs(h - 0.167)) * v;
  if (colorIndex == 2) return smoothstep(0.08, 0.0, abs(h - 0.333)) * v;
  if (colorIndex == 3) return smoothstep(0.08, 0.0, abs(h - 0.5)) * v;
  if (colorIndex == 4) return smoothstep(0.08, 0.0, abs(h - 0.667)) * v;
  if (colorIndex == 5) return smoothstep(0.08, 0.0, abs(h - 0.833)) * v;
  if (colorIndex == 6) return v * (1.0 - s);
  if (colorIndex == 7) return v * (1.0 - s) * (1.0 - abs(h - 0.5) * 2.0);
  return 1.0 - v;
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 cmyk = rgb2cmyk(color.rgb);
  
  float weight = getComponentWeight(color.rgb, u_color);
  
  float cyanAdj = u_cyan / 100.0 * weight;
  float magentaAdj = u_magenta / 100.0 * weight;
  float yellowAdj = u_yellow / 100.0 * weight;
  float blackAdj = u_black / 100.0 * weight;
  
  if (u_method == 0) {
    cmyk.x = clamp(cmyk.x + cyanAdj * (1.0 - cmyk.x), 0.0, 1.0);
    cmyk.y = clamp(cmyk.y + magentaAdj * (1.0 - cmyk.y), 0.0, 1.0);
    cmyk.z = clamp(cmyk.z + yellowAdj * (1.0 - cmyk.z), 0.0, 1.0);
  } else {
    cmyk.x = clamp(cmyk.x + cyanAdj, 0.0, 1.0);
    cmyk.y = clamp(cmyk.y + magentaAdj, 0.0, 1.0);
    cmyk.z = clamp(cmyk.z + yellowAdj, 0.0, 1.0);
  }
  cmyk = clamp(cmyk + vec3(0.0, 0.0, blackAdj), 0.0, 1.0);
  
  vec3 rgb = cmyk2rgb(cmyk);
  fragColor = vec4(rgb, color.a);
}
`;

const CHANNEL_MIXER_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_outputChannel;
uniform float u_redSourceRed;
uniform float u_redSourceGreen;
uniform float u_redSourceBlue;
uniform float u_redConstant;
uniform float u_greenSourceRed;
uniform float u_greenSourceGreen;
uniform float u_greenSourceBlue;
uniform float u_greenConstant;
uniform float u_blueSourceRed;
uniform float u_blueSourceGreen;
uniform float u_blueSourceBlue;
uniform float u_blueConstant;
uniform bool u_monochrome;

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 rgb = color.rgb;
  vec3 result = rgb;
  
  if (u_monochrome) {
    float gray = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    result = vec3(
      gray * (u_redSourceRed + u_greenSourceRed + u_blueSourceRed) / 300.0 + u_redConstant / 100.0,
      gray * (u_redSourceGreen + u_greenSourceGreen + u_blueSourceGreen) / 300.0 + u_greenConstant / 100.0,
      gray * (u_redSourceBlue + u_greenSourceBlue + u_blueSourceBlue) / 300.0 + u_blueConstant / 100.0
    );
  } else {
    if (u_outputChannel == 0) {
      result.r = rgb.r * u_redSourceRed / 100.0 + rgb.g * u_redSourceGreen / 100.0 + rgb.b * u_redSourceBlue / 100.0 + u_redConstant / 100.0;
    } else if (u_outputChannel == 1) {
      result.g = rgb.r * u_greenSourceRed / 100.0 + rgb.g * u_greenSourceGreen / 100.0 + rgb.b * u_greenSourceBlue / 100.0 + u_greenConstant / 100.0;
    } else if (u_outputChannel == 2) {
      result.b = rgb.r * u_blueSourceRed / 100.0 + rgb.g * u_blueSourceGreen / 100.0 + rgb.b * u_blueSourceBlue / 100.0 + u_blueConstant / 100.0;
    }
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const INVERT_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input;
void main() { vec4 color = texture(u_input, v_texCoord); fragColor = vec4(1.0 - color.rgb, color.a); }
`;

const POSTERIZE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform int u_levels;
void main() { vec4 color = texture(u_input, v_texCoord); float levels = float(u_levels); fragColor = vec4(floor(color.rgb * levels) / levels, color.a); }
`;

const THRESHOLD_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_threshold;
void main() { vec4 color = texture(u_input, v_texCoord); float lum = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722)); float result = lum > u_threshold / 255.0 ? 1.0 : 0.0; fragColor = vec4(vec3(result), color.a); }
`;

const BLACK_WHITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec3 u_channelWeights; uniform bool u_tint; uniform float u_tintHue; uniform float u_tintSaturation;
vec3 rgb2hsv(vec3 c) { vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0); vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g)); vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r)); float d = q.x - min(q.w, q.y); float e = 1.0e-10; return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x); }
vec3 hsv2rgb(vec3 c) { vec4 K = vec4(1.0, 2.0/3.0, 1.0/3.0, 3.0); vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www); return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y); }
void main() { vec4 color = texture(u_input, v_texCoord); float lum = dot(color.rgb, u_channelWeights / 300.0); vec3 gray = vec3(lum); if (u_tint) { vec3 hsv = vec3(u_tintHue / 360.0, u_tintSaturation / 100.0, lum); gray = hsv2rgb(hsv); } fragColor = vec4(gray, color.a); }
`;

const GAUSSIAN_BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_texelSize; uniform vec2 u_direction; uniform float u_kernel[21]; uniform int u_kernelRadius; uniform bool u_useLinearFilter;
void main() { vec2 uv = v_texCoord; vec3 color = texture(u_input, uv).rgb * u_kernel[0]; if (u_useLinearFilter) { for (int i = 1; i < 21; i += 2) { if (i > u_kernelRadius) break; float k = u_kernel[i] + u_kernel[i+1]; float t = u_kernel[i+1] / k; vec2 offset = u_direction * (float(i) + t) * u_texelSize; color += texture(u_input, uv + offset).rgb * k; color += texture(u_input, uv - offset).rgb * k; } } else { for (int i = 1; i < 21; i++) { if (i > u_kernelRadius) break; vec2 offset = u_direction * float(i) * u_texelSize; color += texture(u_input, uv + offset).rgb * u_kernel[i]; color += texture(u_input, uv - offset).rgb * u_kernel[i]; } } fragColor = vec4(color, 1.0); }
`;

const BOX_BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_texelSize; uniform vec2 u_direction; uniform int u_radius;
void main() { vec2 uv = v_texCoord; vec3 color = vec3(0.0); float count = 0.0; for (int i = -10; i <= 10; i++) { if (i > u_radius || i < -u_radius) continue; vec2 offset = u_direction * float(i) * u_texelSize; color += texture(u_input, uv + offset).rgb; count += 1.0; } fragColor = vec4(color / count, 1.0); }
`;

const LENS_BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_texelSize; uniform float u_radius; uniform float u_brightness; uniform float u_threshold; uniform int u_bladeCount; uniform float u_rotation;
float hexagon(vec2 uv, float radius) { float angle = atan(uv.y, uv.x) + u_rotation; float r = radius / max(abs(cos(angle * 0.5 * float(u_bladeCount))), abs(sin(angle * 0.5 * float(u_bladeCount)))); return length(uv) / r; }
void main() { vec2 uv = v_texCoord; vec4 center = texture(u_input, uv); float maxDist = u_radius * max(u_texelSize.x, u_texelSize.y); vec3 color = vec3(0.0); float weightSum = 0.0; for (int y = -8; y <= 8; y++) { for (int x = -8; x <= 8; x++) { vec2 offset = vec2(float(x), float(y)) * u_texelSize; float dist = length(offset); if (dist > maxDist) continue; float w = 1.0 - dist / maxDist; w = w * w * w * w; vec4 sample = texture(u_input, uv + offset); float brightness = dot(sample.rgb, vec3(0.2126, 0.7152, 0.0722)); if (brightness > u_threshold / 255.0) { w *= 1.0 + u_brightness / 100.0; } color += sample.rgb * w; weightSum += w; } } fragColor = weightSum > 0.0 ? vec4(color / weightSum, center.a) : center; }
`;

const SMART_SHARPEN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform sampler2D u_blurred; uniform float u_amount; uniform float u_radius; uniform float u_reduceNoise; uniform int u_remove;
vec3 applySmartSharpen(vec3 original, vec3 blurred, float amount, float radius, float reduceNoise, int removeType) { vec3 diff = original - blurred; float magnitude = length(diff); float noiseThreshold = reduceNoise / 100.0; float mask = magnitude > noiseThreshold ? 1.0 : 0.0; float radiusFactor = radius / 10.0; float sharpenStrength = amount / 100.0 * radiusFactor; if (removeType == 1) { sharpenStrength *= 1.5; } else if (removeType == 2) { sharpenStrength *= 1.2; } vec3 result = original + diff * sharpenStrength * mask; return clamp(result, 0.0, 1.0); }
void main() { vec4 original = texture(u_input, v_texCoord); vec4 blurred = texture(u_blurred, v_texCoord); vec3 sharpened = applySmartSharpen(original.rgb, blurred.rgb, u_amount, u_radius, u_reduceNoise, u_remove); fragColor = vec4(sharpened, original.a); }
`;

const UNSHARP_MASK_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform sampler2D u_blurred; uniform float u_amount; uniform float u_threshold;
void main() { vec4 original = texture(u_input, v_texCoord); vec4 blurred = texture(u_blurred, v_texCoord); vec3 diff = original.rgb - blurred.rgb; float magnitude = length(diff); float mask = magnitude > u_threshold / 255.0 ? 1.0 : 0.0; vec3 result = original.rgb + diff * (u_amount / 100.0) * mask; fragColor = vec4(clamp(result, 0.0, 1.0), original.a); }
`;

const HIGH_PASS_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform sampler2D u_blurred;
void main() { vec4 original = texture(u_input, v_texCoord); vec4 lowFreq = texture(u_blurred, v_texCoord); vec3 highFreq = original.rgb - lowFreq.rgb + 0.5; fragColor = vec4(highFreq, original.a); }
`;

const ADD_NOISE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_amount; uniform int u_distribution; uniform bool u_monochromatic; uniform float u_seed;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float gaussianRand(vec2 p) { float u1 = hash(p); float u2 = hash(p + vec2(1.0, 1.0)); return sqrt(-2.0 * log(u1)) * cos(6.28318530718 * u2); }
void main() { vec4 color = texture(u_input, v_texCoord); vec2 noiseCoord = v_texCoord * u_seed; float noise; if (u_distribution == 0) { noise = (hash(noiseCoord) - 0.5) * 2.0; } else { noise = gaussianRand(noiseCoord); } vec3 result; if (u_monochromatic) { float n = noise * u_amount / 100.0; result = color.rgb + vec3(n); } else { vec3 n = vec3(hash(noiseCoord) - 0.5, hash(noiseCoord + vec2(1.0, 0.0)) - 0.5, hash(noiseCoord + vec2(0.0, 1.0)) - 0.5) * 2.0 * u_amount / 100.0; result = color.rgb + n; } fragColor = vec4(clamp(result, 0.0, 1.0), color.a); }
`;

const PINCH_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_center; uniform float u_amount;
void main() { vec2 uv = v_texCoord; vec2 dir = uv - u_center; float dist = length(dir); float factor = 1.0 - u_amount * 0.01 * smoothstep(0.0, 1.0, dist); vec2 newUV = u_center + dir * factor; fragColor = texture(u_input, clamp(newUV, 0.0, 1.0)); }
`;

const TWIRL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_center; uniform float u_angle; uniform float u_radius;
void main() { vec2 uv = v_texCoord; vec2 dir = uv - u_center; float dist = length(dir); if (dist < u_radius) { float angle = u_angle * (1.0 - dist / u_radius) * 3.14159 / 180.0; float c = cos(angle); float s = sin(angle); vec2 newDir = vec2(c * dir.x - s * dir.y, s * dir.x + c * dir.y); uv = u_center + newDir; } fragColor = texture(u_input, clamp(uv, 0.0, 1.0)); }
`;

const MOTION_BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_texelSize; uniform float u_angle; uniform float u_distance; uniform int u_samples;
void main() { vec2 uv = v_texCoord; vec3 color = vec3(0.0); vec2 dir = vec2(cos(u_angle), sin(u_angle)) * u_distance * u_texelSize; for (int i = 0; i < 64; i++) { if (i >= u_samples) break; float t = (float(i) / float(u_samples - 1) - 0.5); color += texture(u_input, uv + dir * t).rgb; } fragColor = vec4(color / float(u_samples), 1.0); }
`;

const RADIAL_BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform vec2 u_center; uniform float u_amount; uniform int u_method; uniform int u_quality;
void main() { vec2 uv = v_texCoord; vec2 toCenter = uv - u_center; vec3 color = vec3(0.0); int samples = u_quality == 0 ? 8 : (u_quality == 1 ? 16 : 32); for (int i = 0; i < 32; i++) { if (i >= samples) break; float t = float(i) / float(samples - 1); vec2 sampleUV; if (u_method == 0) { float angle = t * u_amount * 0.1; float c = cos(angle); float s = sin(angle); sampleUV = u_center + vec2(c * toCenter.x - s * toCenter.y, s * toCenter.x + c * toCenter.y); } else { sampleUV = u_center + toCenter * (1.0 + t * u_amount * 0.01); } color += texture(u_input, sampleUV).rgb; } fragColor = vec4(color / float(samples), 1.0); }
`;

const DISPLACE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform sampler2D u_map; uniform float u_horizontalScale; uniform float u_verticalScale; uniform int u_undefinedAreas;
void main() { vec2 uv = v_texCoord; vec4 mapColor = texture(u_map, uv); float hDisp = (mapColor.r - 0.5) * 2.0 * u_horizontalScale / 100.0; float vDisp = (mapColor.g - 0.5) * 2.0 * u_verticalScale / 100.0; uv += vec2(hDisp, vDisp); if (u_undefinedAreas == 0) { uv = fract(uv); } else { uv = clamp(uv, 0.0, 1.0); } fragColor = texture(u_input, uv); }
`;

const PERSPECTIVE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform mat3 u_matrix;
void main() { vec3 uv = vec3(v_texCoord, 1.0); vec3 transformed = u_matrix * uv; vec2 newUV = transformed.xy / transformed.z; fragColor = texture(u_input, clamp(newUV, 0.0, 1.0)); }
`;

const LENS_CORRECTION_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform float u_geometricDistortion; uniform float u_horizontalPerspective; uniform float u_verticalPerspective; uniform float u_angle; uniform float u_scale; uniform float u_vignetteAmount; uniform float u_vignetteMidpoint;
void main() { vec2 uv = (v_texCoord - 0.5) * 2.0; float r = length(uv); float theta = atan(uv.y, uv.x) + u_angle * 3.14159 / 180.0; float distortion = 1.0 + u_geometricDistortion / 100.0 * (r * r); uv /= distortion; uv.x += u_horizontalPerspective / 100.0 * uv.y; uv.y += u_verticalPerspective / 100.0 * uv.x; uv *= u_scale / 100.0; uv = uv * 0.5 + 0.5; vec4 color = texture(u_input, clamp(uv, 0.0, 1.0)); float vignette = 1.0 - u_vignetteAmount / 100.0 * smoothstep(u_vignetteMidpoint / 100.0, 1.0, r); fragColor = vec4(color.rgb * vignette, color.a); }
`;

const FILTER_GALLERY_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_filterType;
uniform int u_selectedFilter;
uniform float u_amount;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_amount / 100.0;
  
  vec3 result = color.rgb;
  
  if (u_filterType == 0) {
    if (u_selectedFilter == 0) {
      float hatch = sin(uv.x * 50.0) * sin(uv.y * 50.0);
      hatch = smoothstep(0.3, 0.7, hatch);
      float edge = abs(luminance(color.rgb) - 0.5) * 2.0;
      result = mix(result, vec3(0.2, 0.2, 0.3), hatch * edge * amount);
    } else if (u_selectedFilter == 1) {
      float levels = 6.0;
      result = floor(result * levels) / levels;
    } else if (u_selectedFilter == 2) {
      float grain = (noise(uv * 200.0) - 0.5) * 0.3 * amount;
      result += vec3(grain);
    } else {
      result = mix(result, vec3(luminance(result)), amount * 0.5);
    }
  } else if (u_filterType == 1) {
    float blurAmount = amount * 0.1;
    vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
    for (int i = 1; i <= 4; i++) {
      float r = float(i) * blurAmount;
      result += texture(u_input, uv + vec2(r, 0.0) * texelSize).rgb;
      result += texture(u_input, uv + vec2(-r, 0.0) * texelSize).rgb;
      result += texture(u_input, uv + vec2(0.0, r) * texelSize).rgb;
      result += texture(u_input, uv + vec2(0.0, -r) * texelSize).rgb;
    }
    result /= 17.0;
  } else if (u_filterType == 2) {
    float brush = sin(uv.x * 30.0) * sin(uv.y * 30.0);
    brush = smoothstep(0.2, 0.8, brush);
    result = mix(result, vec3(0.9), brush * amount * 0.3);
  } else {
    result = mix(result, vec3(luminance(result)), amount * 0.3);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const ADAPTIVE_WIDE_ANGLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_correctionAmount;
uniform float u_scale;
uniform float u_focalLength;
uniform float u_cropFactor;
uniform bool u_asShotProfile;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_correctionAmount / 100.0;
  float scale = u_scale / 100.0;
  float focal = u_focalLength / 100.0;
  float crop = u_cropFactor;
  
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  
  float r = length(delta);
  float maxR = length(vec2(0.5)) * scale;
  float normalizedR = r / maxR;
  
  float k1 = -0.5 * amount * (1.0 / focal);
  float k2 = 0.1 * amount * (1.0 / (focal * focal));
  
  float distortion = 1.0 + k1 * normalizedR * normalizedR + k2 * pow(normalizedR, 4.0);
  
  vec2 correctedUV = center + delta / distortion;
  correctedUV = center + (correctedUV - center) * crop;
  correctedUV = center + (correctedUV - center) * scale;
  
  vec4 result = texture(u_input, clamp(correctedUV, 0.0, 1.0));
  
  if (u_asShotProfile) {
    float vignette = 1.0 - 0.3 * amount * smoothstep(0.7, 1.0, normalizedR);
    result.rgb *= vignette;
  }
  
  fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);
}
`;

const GRADIENT_MAP_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texCoord; out vec4 fragColor;
uniform sampler2D u_input; uniform sampler2D u_gradient; uniform bool u_dither; uniform bool u_reverse;
float luminance(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() { vec4 color = texture(u_input, v_texCoord); float lum = luminance(color.rgb); if (u_reverse) { lum = 1.0 - lum; } vec4 gradientColor = texture(u_gradient, vec2(lum, 0.5)); if (u_dither) { float dither = (fract(sin(dot(v_texCoord * 100.0, vec2(127.1, 311.7))) * 43758.5453) - 0.5) / 255.0; gradientColor.rgb += dither; } fragColor = gradientColor; }
`;

const GLASS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_distortion;
uniform float u_smoothness;
uniform int u_texture;
uniform float u_scaling;
uniform vec2 u_texelSize;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv, float scale) {
  return fract(sin(dot(uv * scale, vec2(127.1, 311.7))) * 43758.5453);
}

// FBM for glass texture
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency, 100.0);
    amplitude *= 0.5;
    frequency *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  // Texture type: 0=blocks, 1=frosted, 2=tiny-lens
  float texType = float(u_texture);
  float scale = u_scaling / 100.0;
  float distortion = u_distortion / 20.0 * 0.1;
  float smoothness = u_smoothness / 15.0;
  
  // Generate displacement based on texture type
  vec2 displacement = vec2(0.0);
  vec2 texCoord = uv * scale * 50.0;
  
  if (texType == 0.0) {
    // Blocks - sharp square-like displacement
    vec2 blockUV = floor(texCoord);
    vec2 blockFract = fract(texCoord);
    float blockNoise = hash(blockUV);
    float edge = step(0.5 - smoothness * 0.2, blockFract.x) * step(0.5 - smoothness * 0.2, blockFract.y);
    displacement = (vec2(blockNoise, hash(blockUV + vec2(1.0, 0.0))) - 0.5) * 2.0 * distortion * edge;
  } else if (texType == 1.0) {
    // Frosted - smooth organic noise
    float n1 = fbm(texCoord, 4);
    float n2 = fbm(texCoord + vec2(100.0, 100.0), 4);
    displacement = (vec2(n1, n2) - 0.5) * 2.0 * distortion * (1.0 + smoothness);
  } else {
    // Tiny Lens - circular lens pattern
    vec2 lensUV = texCoord * 5.0;
    vec2 lensCenter = floor(lensUV) + 0.5;
    vec2 toCenter = lensUV - lensCenter;
    float dist = length(toCenter);
    float lens = smoothstep(0.5, 0.0, dist / 0.5);
    displacement = toCenter * lens * distortion * (1.0 + smoothness * 0.5);
  }
  
  // Apply displacement
  vec2 newUV = uv + displacement * u_texelSize * 100.0;
  
  // Sample with smooth filtering
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  
  // Add subtle highlight/shadow for glass depth
  float highlight = displacement.x * 0.5 + 0.5;
  color.rgb += (highlight - 0.5) * 0.05 * distortion;
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const OCEAN_RIPPLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_rippleSize;
uniform float u_rippleMagnitude;
uniform vec2 u_texelSize;
uniform float u_time;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// FBM for organic ripple
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv);
    amplitude *= 0.5;
    uv *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float rippleSize = max(1.0, u_rippleSize) * 0.1;
  float rippleMagnitude = u_rippleMagnitude / 20.0 * 0.05;
  
  // Generate ocean-like ripple using multiple sine waves with noise
  float time = u_time * 0.5;
  
  // Primary ripple direction (horizontal with vertical variation)
  float wave1 = sin(uv.x / rippleSize * 6.28318 + time) * 0.5;
  float wave2 = sin(uv.x / rippleSize * 6.28318 * 2.0 + time * 1.3 + noise(uv * 10.0)) * 0.25;
  float wave3 = sin(uv.x / rippleSize * 6.28318 * 0.5 + time * 0.7 + noise(uv * 5.0 + vec2(100.0))) * 0.25;
  
  // Vertical ripple component
  float vWave1 = sin(uv.y / rippleSize * 6.28318 * 0.3 + time * 0.5) * 0.3;
  float vWave2 = sin(uv.y / rippleSize * 6.28318 * 0.6 + time * 0.8 + noise(uv * 7.0 + vec2(50.0))) * 0.15;
  
  // Combine waves
  float xDisp = (wave1 + wave2 + wave3) * rippleMagnitude;
  float yDisp = (vWave1 + vWave2) * rippleMagnitude * 0.5;
  
  // Add noise-based turbulence
  float turb = fbm(uv * 20.0 + time * 0.2, 3);
  xDisp += (turb - 0.5) * rippleMagnitude * 0.3;
  
  vec2 newUV = uv + vec2(xDisp, yDisp);
  
  // Sample with clamping
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  
  // Add subtle caustic-like highlights
  float caustic = noise(uv * 50.0 + time * 0.3);
  color.rgb += (caustic - 0.5) * 0.02 * rippleMagnitude;
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const POLAR_COORDS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_conversion; // 0 = rect-to-polar, 1 = polar-to-rect
uniform vec2 u_center;
uniform float u_scale;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = u_center;
  float scale = u_scale / 100.0;
  
  vec2 newUV;
  
  if (u_conversion == 0) {
    // Rectangular to Polar
    // Convert from Cartesian to polar coordinates
    vec2 delta = uv - center;
    float r = length(delta) * 2.0 * scale; // radius
    float theta = atan(delta.y, delta.x); // angle in radians
    
    // Map radius to V coordinate (0 to 1), angle to U coordinate (0 to 1)
    // Full circle maps to U: 0 to 1
    // Center to edge maps to V: 0 to 1
    newUV = vec2(
      (theta + 3.14159) / (2.0 * 3.14159), // U: angle [-PI, PI] -> [0, 1]
      clamp(r, 0.0, 1.0) // V: radius [0, 1]
    );
  } else {
    // Polar to Rectangular
    // Convert from polar to Cartesian coordinates
    float theta = uv.x * 2.0 * 3.14159 - 3.14159; // U [0,1] -> angle [-PI, PI]
    float r = uv.y / scale; // V [0,1] -> radius [0, 1/scale]
    
    newUV = center + vec2(cos(theta), sin(theta)) * r;
  }
  
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const SHEAR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_angle; // degrees
uniform int u_direction; // 0 = horizontal, 1 = vertical
uniform int u_undefinedAreas; // 0 = wrap, 1 = repeat, 2 = background

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  float angleRad = u_angle * 3.14159 / 180.0;
  float shear = tan(angleRad);
  
  vec2 delta = uv - center;
  vec2 newUV;
  
  if (u_direction == 0) {
    // Horizontal shear: shift X based on Y
    newUV = vec2(delta.x + shear * delta.y, delta.y) + center;
  } else {
    // Vertical shear: shift Y based on X
    newUV = vec2(delta.x, delta.y + shear * delta.x) + center;
  }
  
  vec4 color;
  if (u_undefinedAreas == 0) {
    // Wrap around
    color = texture(u_input, fract(newUV));
  } else if (u_undefinedAreas == 1) {
    // Repeat edge pixels
    color = texture(u_input, clamp(newUV, 0.0, 1.0));
  } else {
    // Background color (transparent)
    if (newUV.x < 0.0 || newUV.x > 1.0 || newUV.y < 0.0 || newUV.y > 1.0) {
      color = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
      color = texture(u_input, newUV);
    }
  }
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const SPHERIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount; // -100 to 100
uniform int u_mode; // 0 = normal, 1 = horizontal only, 2 = vertical only

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  float dist = length(delta);
  
  // Only apply within the circle
  if (dist > 0.5) {
    fragColor = texture(u_input, uv);
    return;
  }
  
  // Normalize distance
  float normalizedDist = dist / 0.5;
  
  // Spherize factor: amount / 100
  float factor = u_amount / 100.0;
  
  // Apply spherical distortion
  // For normal mode: bulge out (positive) or pinch in (negative)
  float scale;
  if (factor >= 0.0) {
    // Bulge outward - use sine curve for smooth bulge
    scale = sin(normalizedDist * 1.5708 * (1.0 + factor)) / sin(1.5708 * (1.0 + factor));
  } else {
    // Pinch inward
    scale = 1.0 - (1.0 - normalizedDist) * abs(factor) * 2.0;
  }
  
  vec2 newDelta;
  if (u_mode == 0) {
    // Normal: both axes
    newDelta = normalize(delta) * scale * 0.5;
  } else if (u_mode == 1) {
    // Horizontal only
    newDelta = vec2(delta.x * scale, delta.y);
  } else {
    // Vertical only
    newDelta = vec2(delta.x, delta.y * scale);
  }
  
  vec2 newUV = center + newDelta;
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const RIPPLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount; // -100 to 100
uniform int u_size; // 0 = small, 1 = medium, 2 = large
uniform float u_waveCount;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  // Size parameter affects wavelength
  float wavelength;
  if (u_size == 0) wavelength = 0.05;      // Small
  else if (u_size == 1) wavelength = 0.1;  // Medium
  else wavelength = 0.2;                    // Large
  
  float amount = u_amount / 100.0 * 0.1;
  float waves = u_waveCount;
  
  // Generate ripple distortion
  float phase = uv.y * waves * 3.14159 * 2.0 / wavelength;
  float displacement = sin(phase) * amount;
  
  // Add some noise for organic feel
  float organicNoise = (noise(uv * 50.0) - 0.5) * 0.3;
  displacement += organicNoise * amount * 0.5;
  
  vec2 newUV = uv + vec2(displacement, 0.0);
  
  vec4 color = texture(u_input, clamp(newUV, 0.0, 1.0));
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const WAVE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_numGenerators;
uniform float u_wavelengthMin;
uniform float u_wavelengthMax;
uniform float u_amplitudeMin;
uniform float u_amplitudeMax;
uniform float u_horizontalScale;
uniform float u_verticalScale;
uniform int u_undefinedAreas;
uniform float u_randomSeed;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float randomFloat(vec2 seed) {
  return fract(sin(dot(seed, vec2(12.9898, 78.233))) * 43758.5453);
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  
  float hScale = u_horizontalScale / 100.0;
  float vScale = u_verticalScale / 100.0;
  
  vec2 displacement = vec2(0.0);
  
  // Multiple wave generators
  for (int i = 0; i < 5; i++) {
    if (i >= u_numGenerators) break;
    
    // Deterministic random parameters per generator
    float seedBase = u_randomSeed + float(i) * 100.0;
    vec2 genSeed = vec2(seedBase, seedBase * 1.5);
    
    // Random wavelength between min and max
    float wavelength = mix(u_wavelengthMin, u_wavelengthMax, randomFloat(genSeed));
    wavelength = max(1.0, wavelength) * 0.01;
    
    // Random amplitude between min and max
    float amplitude = mix(u_amplitudeMin, u_amplitudeMax, randomFloat(genSeed + vec2(100.0)));
    amplitude = amplitude * 0.01;
    
    // Random angle
    float angle = randomFloat(genSeed + vec2(200.0)) * 6.28318;
    float cosA = cos(angle);
    float sinA = sin(angle);
    
    // Rotate coordinates
    vec2 rotated = vec2(
      delta.x * cosA - delta.y * sinA,
      delta.x * sinA + delta.y * cosA
    );
    
    // Add wave displacement
    float wave = sin(rotated.x / wavelength * 6.28318) * amplitude;
    displacement.x += wave * cosA;
    displacement.y += wave * sinA;
  }
  
  vec2 newUV = uv + displacement;
  
  vec4 color;
  if (u_undefinedAreas == 0) {
    // Wrap around
    color = texture(u_input, fract(newUV));
  } else if (u_undefinedAreas == 1) {
    // Repeat edge pixels
    color = texture(u_input, clamp(newUV, 0.0, 1.0));
  } else {
    // Background color (transparent)
    if (newUV.x < 0.0 || newUV.x > 1.0 || newUV.y < 0.0 || newUV.y > 1.0) {
      color = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
      color = texture(u_input, newUV);
    }
  }
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const ZIGZAG_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_amount; // -100 to 100
uniform float u_ridges;
uniform int u_style; // 0 = around-center, 1 = out-from-center, 2 = pond-ripples
uniform int u_undefinedAreas;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 center = vec2(0.5);
  vec2 delta = uv - center;
  float dist = length(delta);
  float angle = atan(delta.y, delta.x);
  
  float amount = u_amount / 100.0 * 0.2;
  float ridges = max(1.0, u_ridges);
  
  float displacement = 0.0;
  
  if (u_style == 0) {
    // Around Center: circular zigzag
    displacement = sin(ridges * angle) * amount;
    displacement *= (1.0 - dist * 2.0); // Fade at edges
  } else if (u_style == 1) {
    // Out from Center: radial zigzag
    displacement = sin(dist * ridges * 50.0) * amount;
  } else {
    // Pond Ripples: concentric circles with noise
    displacement = sin(dist * ridges * 20.0) * amount;
    displacement += sin(angle * ridges * 2.0) * amount * 0.3;
  }
  
  // Apply displacement along the angle direction
  vec2 dispDir = normalize(delta);
  if (dist < 0.001) dispDir = vec2(1.0, 0.0);
  
  vec2 newUV = uv + dispDir * displacement;
  
  vec4 color;
  if (u_undefinedAreas == 0) {
    // Wrap around
    color = texture(u_input, fract(newUV));
  } else if (u_undefinedAreas == 1) {
    // Repeat edge pixels
    color = texture(u_input, clamp(newUV, 0.0, 1.0));
  } else {
    // Background color (transparent)
    if (newUV.x < 0.0 || newUV.x > 1.0 || newUV.y < 0.0 || newUV.y > 1.0) {
      color = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
      color = texture(u_input, newUV);
    }
  }
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const CRACKLE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_crackSpacing;
uniform float u_crackDepth;
uniform float u_crackBrightness;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// Voronoi noise for crack pattern
float voronoi(vec2 uv, float spacing) {
  vec2 g = floor(uv * spacing);
  vec2 f = fract(uv * spacing);
  float minDist = 1.0;
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 point = hash(g + neighbor) * 2.0 - 1.0;
      float dist = distance(f, point + neighbor);
      minDist = min(minDist, dist);
    }
  }
  
  return minDist;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float spacing = max(1.0, u_crackSpacing) * 0.05;
  float depth = u_crackDepth / 100.0;
  float brightness = u_crackBrightness / 255.0;
  
  // Generate crack network using Voronoi
  float cracks = voronoi(uv * 50.0, spacing);
  
  // Sharpen cracks
  cracks = smoothstep(0.0, 0.02, cracks);
  cracks = 1.0 - cracks;
  
  // Apply crack depth
  vec3 crackColor = vec3(0.0);
  vec3 highlightColor = vec3(brightness);
  
  // Base color with cracks
  vec3 result = color.rgb * (1.0 - cracks * depth);
  
  // Add crack highlights
  result += highlightColor * cracks * depth * 0.5;
  
  // Add subtle texture variation
  float textureNoise = (noise(uv * 100.0) - 0.5) * 0.02;
  result += vec3(textureNoise);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const GRAIN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_contrast;
uniform int u_grainType;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// FBM for multi-octave grain
float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  float frequency = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv * frequency);
    amplitude *= 0.5;
    frequency *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float intensity = u_intensity / 100.0;
  float contrast = u_contrast / 100.0;
  
  float grain;
  
  if (u_grainType == 0) {
    // Regular: simple noise
    grain = noise(uv * 200.0);
  } else if (u_grainType == 1) {
    // Soft: FBM
    grain = fbm(uv * 100.0, 3);
  } else if (u_grainType == 2) {
    // Sprinkles: sparse dots
    grain = step(0.95, noise(uv * 150.0));
  } else if (u_grainType == 3) {
    // Clumped: clustered noise
    grain = pow(fbm(uv * 80.0, 4), 2.0);
  } else if (u_grainType == 4) {
    // Contrasty: high contrast noise
    grain = step(0.5, noise(uv * 200.0));
  } else if (u_grainType == 5) {
    // Enlarged: large scale noise
    grain = noise(uv * 50.0);
  } else if (u_grainType == 6) {
    // Stippled: point pattern
    grain = step(0.9, noise(uv * 100.0)) + step(0.9, noise(uv * 100.0 + 100.0));
  } else if (u_grainType == 7) {
    // Horizontal: horizontal lines
    grain = noise(vec2(uv.x * 200.0, uv.y * 10.0));
  } else {
    // Vertical: vertical lines
    grain = noise(vec2(uv.x * 10.0, uv.y * 200.0));
  }
  
  // Apply contrast
  grain = (grain - 0.5) * (1.0 + contrast) + 0.5;
  
  // Apply grain to image
  vec3 result = color.rgb + (grain - 0.5) * intensity * 0.5;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const MOSAIC_TILES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_tileSize;
uniform float u_groutWidth;
uniform float u_lightenGrout;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float tileSize = max(2.0, u_tileSize) * 0.01;
  float groutWidth = u_groutWidth * 0.005;
  float lightenGrout = u_lightenGrout / 100.0;
  
  // Tile grid
  vec2 tileUV = uv / tileSize;
  vec2 tileCoord = floor(tileUV);
  vec2 tileFract = fract(tileUV);
  
  // Grout mask
  float groutMask = step(groutWidth, tileFract.x) * step(groutWidth, tileFract.y);
  groutMask *= step(groutWidth, 1.0 - tileFract.x) * step(groutWidth, 1.0 - tileFract.y);
  
  // Sample color at tile center
  vec2 sampleUV = (tileCoord + 0.5) * tileSize;
  vec4 tileColor = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  // Grout color (darker or lighter)
  vec3 groutColor = vec3(0.3 + lightenGrout * 0.7);
  
  vec3 result = mix(groutColor, tileColor.rgb, groutMask);
  
  // Add slight tile variation
  float tileVar = (hash(tileCoord) - 0.5) * 0.05;
  result += vec3(tileVar);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), tileColor.a);
}
`;

const PATCHWORK_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_squareSize;
uniform float u_relief;
uniform int u_lightDirection;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float squareSize = max(2.0, u_squareSize) * 0.01;
  float relief = u_relief / 100.0;
  
  // Light direction
  vec2 lightDir;
  if (u_lightDirection == 0) lightDir = normalize(vec2(-1.0, -1.0));      // top-left
  else if (u_lightDirection == 1) lightDir = normalize(vec2(1.0, -1.0));   // top-right
  else if (u_lightDirection == 2) lightDir = normalize(vec2(-1.0, 1.0));   // bottom-left
  else lightDir = normalize(vec2(1.0, 1.0));                                // bottom-right
  
  // Square grid
  vec2 squareUV = uv / squareSize;
  vec2 squareCoord = floor(squareUV);
  vec2 squareFract = fract(squareUV);
  
  // Sample color at square center
  vec2 sampleUV = (squareCoord + 0.5) * squareSize;
  vec4 baseColor = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  // Add color variation per square
  float colorVar = (hash(squareCoord) - 0.5) * 0.3;
  vec3 squareColor = baseColor.rgb + vec3(colorVar);
  
  // Relief shading
  float edgeDist = min(squareFract.x, squareFract.y);
  edgeDist = min(edgeDist, min(1.0 - squareFract.x, 1.0 - squareFract.y));
  float shade = smoothstep(0.0, 0.05, edgeDist);
  
  // Apply relief based on light direction
  float dx = squareFract.x - 0.5;
  float dy = squareFract.y - 0.5;
  float reliefShade = (dx * lightDir.x + dy * lightDir.y) * relief * 0.5;
  
  vec3 result = squareColor * (1.0 - shade * 0.3) + vec3(reliefShade);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), baseColor.a);
}
`;

const STAINED_GLASS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;
uniform float u_borderThickness;
uniform float u_lightIntensity;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// Voronoi for stained glass cells
vec2 voronoi(vec2 uv, float cellSize) {
  vec2 g = floor(uv * cellSize);
  vec2 f = fract(uv * cellSize);
  float minDist = 1.0;
  vec2 cellCenter = vec2(0.0);
  vec2 cellColor = vec2(0.0);
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 point = hash(g + neighbor) * 2.0 - 1.0;
      float dist = distance(f, point + neighbor);
      if (dist < minDist) {
        minDist = dist;
        cellCenter = point + neighbor;
        cellColor = hash(g + neighbor + vec2(100.0)) * 2.0 - 1.0;
      }
    }
  }
  
  return vec2(minDist, hash(g + cellCenter * 10.0));
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(2.0, u_cellSize) * 0.05;
  float borderThickness = u_borderThickness * 0.005;
  float lightIntensity = u_lightIntensity / 10.0;
  
  // Voronoi cells
  vec2 vor = voronoi(uv, cellSize);
  float dist = vor.x;
  float cellID = vor.y;
  
  // Border mask
  float border = step(borderThickness, dist);
  
  // Sample color at cell center (approximate)
  vec2 cellUV = uv + normalize(uv - (floor(uv * cellSize) + 0.5) / cellSize) * dist * 0.5;
  vec4 baseColor = texture(u_input, clamp(cellUV, 0.0, 1.0));
  
  // Color variation per cell
  float hueShift = sin(cellID * 100.0) * 0.1;
  vec3 cellColor = baseColor.rgb;
  
  // Apply hue shift
  float h = atan(cellColor.g - cellColor.b, 2.0 * cellColor.r - cellColor.g - cellColor.b) / 3.14159;
  float s = 1.0 - 3.0 * min(min(cellColor.r, cellColor.g), cellColor.b) / (cellColor.r + cellColor.g + cellColor.b + 1e-10);
  float v = max(max(cellColor.r, cellColor.g), cellColor.b);
  h += hueShift;
  
  // HSV to RGB
  vec3 rgb = vec3(0.0);
  float c = v * s;
  float x = c * (1.0 - abs(mod(h * 6.0, 2.0) - 1.0));
  float m = v - c;
  float hMod = mod(h * 6.0, 6.0);
  if (hMod < 1.0) rgb = vec3(c, x, 0.0);
  else if (hMod < 2.0) rgb = vec3(x, c, 0.0);
  else if (hMod < 3.0) rgb = vec3(0.0, c, x);
  else if (hMod < 4.0) rgb = vec3(0.0, x, c);
  else if (hMod < 5.0) rgb = vec3(x, 0.0, c);
  else rgb = vec3(c, 0.0, x);
  rgb += vec3(m);
  
  cellColor = rgb;
  
  // Combine cell color with border
  vec3 borderColor = vec3(0.1);
  vec3 result = mix(borderColor, cellColor, border);
  
  // Add lighting on borders
  float borderHighlight = (1.0 - border) * lightIntensity * 0.2;
  result += vec3(borderHighlight);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), baseColor.a);
}
`;

const TEXTURIZER_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform sampler2D u_texture;
uniform int u_textureType; // 0=brick, 1=burlap, 2=canvas, 3=sandstone, 4=custom
uniform float u_scaling;
uniform float u_relief;
uniform int u_light;
uniform bool u_invert;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// Built-in texture patterns
float texturePattern(vec2 uv, int type) {
  float scale = 100.0;
  
  if (type == 0) {
    // Brick
    vec2 brickUV = uv * scale * 0.5;
    vec2 brickFract = fract(brickUV);
    vec2 brickCoord = floor(brickUV);
    // Alternate rows
    float row = mod(brickCoord.y, 2.0);
    float edgeX = min(brickFract.x, 1.0 - brickFract.x);
    float edgeY = min(brickFract.y, 1.0 - brickFract.y);
    // Mortar lines
    float mortar = step(0.02, edgeX) * step(0.02, edgeY);
    return mortar;
  } else if (type == 1) {
    // Burlap: crosshatch weave
    float h = noise(vec2(uv.x * scale, uv.y * scale * 0.5));
    float v = noise(vec2(uv.x * scale * 0.5, uv.y * scale));
    return (h + v) * 0.5;
  } else if (type == 2) {
    // Canvas: fine weave
    float n = 0.0;
    n += noise(uv * scale) * 0.5;
    n += noise(uv * scale * 2.0) * 0.25;
    n += noise(uv * scale * 4.0) * 0.125;
    return n;
  } else if (type == 3) {
    // Sandstone: multi-octave
    float n = 0.0;
    n += noise(uv * scale * 0.5) * 0.5;
    n += noise(uv * scale) * 0.25;
    n += noise(uv * scale * 2.0) * 0.125;
    n += noise(uv * scale * 4.0) * 0.0625;
    return n;
  }
  return noise(uv * scale);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Light direction
vec3 lightDir(int light) {
  if (light == 0) return normalize(vec3(-1.0, -1.0, 1.0));   // top-left
  if (light == 1) return normalize(vec3(1.0, -1.0, 1.0));    // top-right
  if (light == 2) return normalize(vec3(-1.0, 1.0, 1.0));    // bottom-left
  if (light == 3) return normalize(vec3(1.0, 1.0, 1.0));     // bottom-right
  if (light == 4) return normalize(vec3(0.0, -1.0, 1.0));    // top
  return normalize(vec3(0.0, 1.0, 1.0));                       // bottom
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float scaling = u_scaling / 100.0;
  float relief = u_relief / 20.0;
  
  // Get texture pattern
  float texPattern;
  if (u_textureType == 4) {
    // Custom texture from aux input
    texPattern = luminance(texture(u_texture, uv).rgb);
  } else {
    texPattern = texturePattern(uv * scaling, u_textureType);
  }
  
  // Calculate normals from texture for relief
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float hL = texturePattern((uv - vec2(texelSize.x, 0.0)) * scaling, u_textureType);
  float hR = texturePattern((uv + vec2(texelSize.x, 0.0)) * scaling, u_textureType);
  float hU = texturePattern((uv - vec2(0.0, texelSize.y)) * scaling, u_textureType);
  float hD = texturePattern((uv + vec2(0.0, texelSize.y)) * scaling, u_textureType);
  
  vec3 normal = normalize(vec3(hL - hR, hU - hD, 1.0 / relief));
  vec3 lDir = lightDir(u_light);
  
  float NdotL = max(dot(normal, lDir), 0.0);
  float shading = NdotL * relief;
  
  // Apply texture and relief
  vec3 result = color.rgb;
  
  if (u_invert) {
    texPattern = 1.0 - texPattern;
  }
  
  // Blend texture
  result = mix(result, vec3(texPattern), 0.3);
  
  // Apply relief shading
  result = result * (1.0 - relief * 0.5) + vec3(shading) * relief;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a)
}
`;

const DIFFUSE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_mode; // 0=normal, 1=darken, 2=lighten
uniform float u_amount;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float amount = u_amount / 50.0 * 0.05;
  
  vec2 offset = (noise(uv * 100.0) - 0.5) * 2.0 * amount;
  
  vec4 sampled;
  if (u_mode == 0) {
    sampled = texture(u_input, clamp(uv + offset, 0.0, 1.0));
  } else if (u_mode == 1) {
    float lum = luminance(color.rgb);
    float factor = smoothstep(0.0, 0.5, 1.0 - lum);
    sampled = texture(u_input, clamp(uv + offset * factor, 0.0, 1.0));
  } else {
    float lum = luminance(color.rgb);
    float factor = smoothstep(0.0, 0.5, lum);
    sampled = texture(u_input, clamp(uv + offset * factor, 0.0, 1.0));
  }
  
  fragColor = vec4(clamp(sampled.rgb, 0.0, 1.0), sampled.a);
}
`;

const EMBOSS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_angle;
uniform float u_height;
uniform float u_amount;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  float angleRad = u_angle * 3.14159 / 180.0;
  float cosA = cos(angleRad);
  float sinA = sin(angleRad);
  
  vec2 dir = vec2(cosA, sinA) * u_height * texelSize;
  vec4 color1 = texture(u_input, uv + dir);
  vec4 color2 = texture(u_input, uv - dir);
  
  float diff = luminance(color1.rgb) - luminance(color2.rgb);
  float emboss = diff * u_amount / 100.0 + 0.5;
  
  vec3 result = vec3(emboss);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

const FIND_EDGES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  float Gx = 0.0;
  float Gy = 0.0;
  
  // Top row
  Gx += luminance(texture(u_input, uv + vec2(-texelSize.x, -texelSize.y)).rgb) * -1.0;
  Gx += luminance(texture(u_input, uv + vec2(0.0, -texelSize.y)).rgb) * 0.0;
  Gx += luminance(texture(u_input, uv + vec2(texelSize.x, -texelSize.y)).rgb) * 1.0;
  
  // Middle row
  Gx += luminance(texture(u_input, uv + vec2(-texelSize.x, 0.0)).rgb) * -2.0;
  Gx += luminance(texture(u_input, uv + vec2(0.0, 0.0)).rgb) * 0.0;
  Gx += luminance(texture(u_input, uv + vec2(texelSize.x, 0.0)).rgb) * 2.0;
  
  // Bottom row
  Gx += luminance(texture(u_input, uv + vec2(-texelSize.x, texelSize.y)).rgb) * -1.0;
  Gx += luminance(texture(u_input, uv + vec2(0.0, texelSize.y)).rgb) * 0.0;
  Gx += luminance(texture(u_input, uv + vec2(texelSize.x, texelSize.y)).rgb) * 1.0;
  
  // Gy kernel
  Gy += luminance(texture(u_input, uv + vec2(-texelSize.x, -texelSize.y)).rgb) * -1.0;
  Gy += luminance(texture(u_input, uv + vec2(0.0, -texelSize.y)).rgb) * -2.0;
  Gy += luminance(texture(u_input, uv + vec2(texelSize.x, -texelSize.y)).rgb) * -1.0;
  
  Gy += luminance(texture(u_input, uv + vec2(-texelSize.x, 0.0)).rgb) * 0.0;
  Gy += luminance(texture(u_input, uv + vec2(0.0, 0.0)).rgb) * 0.0;
  Gy += luminance(texture(u_input, uv + vec2(texelSize.x, 0.0)).rgb) * 0.0;
  
  Gy += luminance(texture(u_input, uv + vec2(-texelSize.x, texelSize.y)).rgb) * 1.0;
  Gy += luminance(texture(u_input, uv + vec2(0.0, texelSize.y)).rgb) * 2.0;
  Gy += luminance(texture(u_input, uv + vec2(texelSize.x, texelSize.y)).rgb) * 1.0;
  
  float edge = sqrt(Gx * Gx + Gy * Gy);
  
  vec3 result = vec3(1.0 - edge);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

const EXTRUDE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_type; // 0=blocks, 1=pyramids
uniform float u_size;
uniform float u_depth;
uniform float u_randomSeed;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float size = max(2.0, u_size) * 0.01;
  float depth = u_depth / 100.0;
  float seed = u_randomSeed;
  
  vec2 blockUV = uv / size;
  vec2 blockCoord = floor(blockUV);
  vec2 blockFract = fract(blockUV);
  
  float r = hash(blockCoord + vec2(seed, seed * 2.0));
  float g = hash(blockCoord + vec2(seed * 3.0, seed * 4.0));
  float b = hash(blockCoord + vec2(seed * 5.0, seed * 6.0));
  
  vec3 blockColor = vec3(r, g, b);
  
  float edgeDist = min(blockFract.x, blockFract.y);
  edgeDist = min(edgeDist, min(1.0 - blockFract.x, 1.0 - blockFract.y));
  edgeDist /= size * 50.0;
  
  vec3 result;
  if (u_type == 0) {
    result = blockColor;
  } else {
    float pyramid = 1.0 - edgeDist * 2.0;
    pyramid = clamp(pyramid, 0.0, 1.0);
    vec3 centerColor = texture(u_input, (blockCoord + 0.5) * size).rgb;
    result = mix(blockColor, centerColor, pyramid);
  }
  
  float shade = (1.0 - edgeDist) * depth;
  result = result * (1.0 - shade) + vec3(shade * 0.5);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

const GLOWING_EDGES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_edgeWidth;
uniform float u_edgeBrightness;
uniform float u_smoothness;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  float Gx = 0.0;
  float Gy = 0.0;
  
  mat3 sobelX = mat3(
    -1.0, 0.0, 1.0,
    -2.0, 0.0, 2.0,
    -1.0, 0.0, 1.0
  );
  mat3 sobelY = mat3(
    -1.0, -2.0, -1.0,
    0.0, 0.0, 0.0,
    1.0, 2.0, 1.0
  );
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 offset = vec2(float(x), float(y)) * texelSize;
      float lum = luminance(texture(u_input, uv + offset).rgb);
      int idx = (y + 1) * 3 + (x + 1);
      int row = idx / 3;
      int col = idx % 3;
      Gx += lum * sobelX[row][col];
      Gy += lum * sobelY[row][col];
    }
  }
  
  float edge = sqrt(Gx * Gx + Gy * Gy);
  
  float width = u_edgeWidth / 20.0 * 0.1;
  float smooth = u_smoothness / 15.0;
  
  float edgeMask = smoothstep(0.0, width * (1.0 + smooth), edge);
  float brightness = u_edgeBrightness / 50.0;
  
  float angle = atan(Gy, Gx);
  vec3 neonColor = vec3(
    0.5 + 0.5 * sin(angle),
    0.5 + 0.5 * sin(angle + 2.094),
    0.5 + 0.5 * sin(angle + 4.188)
  );
  
  vec3 result = vec3(0.0);
  result += neonColor * edgeMask * brightness;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

const OIL_PAINT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_stylization;
uniform float u_cleanliness;
uniform float u_scale;
uniform float u_bristleDetail;
uniform float u_angularDirection;
uniform float u_shine;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  
  float scale = max(0.1, u_scale) * 0.01;
  float stylization = max(1.0, u_stylization) * 0.5;
  float cleanliness = max(1.0, u_cleanliness) * 0.1;
  float bristleDetail = max(0.0, u_bristleDetail) * 0.1;
  float angle = u_angularDirection * 3.14159 / 180.0;
  float shine = u_shine;
  
  vec2 brushDir = vec2(cos(angle), sin(angle));
  
  vec3 sumColor = vec3(0.0);
  float sumWeight = 0.0;
  
  int radius = int(stylization * 3.0 + 1.0);
  
  for (int y = -3; y <= 3; y++) {
    for (int x = -3; x <= 3; x++) {
      if (x*x + y*y > radius*radius) continue;
      
      vec2 offset = vec2(float(x), float(y)) * texelSize * scale;
      vec4 sample = texture(u_input, uv + offset);
      float sampleLum = luminance(sample.rgb);
      float centerLum = luminance(color.rgb);
      
      float diff = abs(sampleLum - centerLum);
      float weight = exp(-diff * cleanliness * 50.0);
      
      vec2 dirToSample = normalize(offset);
      float brushAlign = max(0.0, dot(dirToSample, brushDir));
      weight *= 0.5 + brushAlign * 0.5;
      
      sumColor += sample.rgb * weight;
      sumWeight += weight;
    }
  }
  
  vec3 result = sumWeight > 0.0 ? sumColor / sumWeight : color.rgb;
  
  if (bristleDetail > 0.0) {
    float bristleNoise = (noise(uv * 200.0) - 0.5) * 2.0 * bristleDetail;
    result += vec3(bristleNoise * 0.05);
  }
  
  if (shine > 0.0) {
    float highlight = pow(luminance(result), 2.0) * shine;
    result += vec3(highlight * 0.3);
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const SOLARIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_threshold;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float threshold = u_threshold / 255.0;
  float lum = luminance(color.rgb);
  
  float solarized = lum < threshold ? lum : 1.0 - lum;
  
  vec3 result = color.rgb * (solarized / max(lum, 0.001));
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const TILES_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_numTiles;
uniform float u_maxOffset;
uniform int u_fillEmpty;
uniform float u_randomSeed;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  int numTiles = max(1, u_numTiles);
  float maxOffset = u_maxOffset / 50.0 * 0.1;
  float seed = u_randomSeed;
  
  vec2 tileUV = uv * float(numTiles);
  vec2 tileCoord = floor(tileUV);
  vec2 tileFract = fract(tileUV);
  
  vec2 tileSeed = tileCoord + vec2(seed, seed * 2.0);
  float offsetX = (hash(tileSeed) - 0.5) * 2.0 * maxOffset;
  float offsetY = (hash(tileSeed + vec2(100.0, 0.0)) - 0.5) * 2.0 * maxOffset;
  
  vec2 sampleUV = (tileCoord + tileFract + vec2(offsetX, offsetY)) / float(numTiles);
  
  vec4 result;
  if (sampleUV.x < 0.0 || sampleUV.x > 1.0 || sampleUV.y < 0.0 || sampleUV.y > 1.0) {
    if (u_fillEmpty == 0) {
      result = vec4(0.0, 0.0, 0.0, 1.0);
    } else if (u_fillEmpty == 1) {
      result = vec4(1.0, 1.0, 1.0, 1.0);
    } else if (u_fillEmpty == 2) {
      vec4 inverse = texture(u_input, clamp(uv, 0.0, 1.0));
      result = vec4(1.0 - inverse.rgb, inverse.a);
    } else {
      result = vec4(0.0, 0.0, 0.0, 0.0);
    }
  } else {
    result = texture(u_input, sampleUV);
  }
  
  fragColor = vec4(clamp(result.rgb, 0.0, 1.0), result.a);
}
`;

const TRACE_CONTOUR_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_level;
uniform int u_edgeType; // 0=lower, 1=upper

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float level = u_level / 255.0;
  float lum = luminance(color.rgb);
  
  float edge = 0.0;
  if (u_edgeType == 0) {
    edge = smoothstep(level - 0.02, level + 0.02, lum) * (1.0 - smoothstep(level - 0.01, level + 0.01, lum));
  } else {
    edge = smoothstep(level - 0.02, level + 0.02, 1.0 - lum) * (1.0 - smoothstep(level - 0.01, level + 0.01, 1.0 - lum));
  }
  
  vec3 result = vec3(1.0 - edge);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

const WIND_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_method; // 0=wind, 1=blast, 2=stagger
uniform int u_direction; // 0=from-left, 1=from-right
uniform float u_strength;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float strength = u_strength / 50.0 * 0.1;
  int dir = u_direction;
  
  vec3 result = color.rgb;
  
  if (u_method == 0) {
    for (int i = 1; i <= 10; i++) {
      float offset = float(i) * strength;
      float sampleX = dir == 0 ? uv.x - offset : uv.x + offset;
      if (sampleX >= 0.0 && sampleX <= 1.0) {
        vec4 sample = texture(u_input, vec2(sampleX, uv.y));
        float weight = exp(-float(i) * 0.3);
        result += sample.rgb * weight * 0.1;
      }
    }
  } else if (u_method == 1) {
    for (int i = 1; i <= 5; i++) {
      float offset = float(i) * strength * 2.0;
      float sampleX = dir == 0 ? uv.x - offset : uv.x + offset;
      if (sampleX >= 0.0 && sampleX <= 1.0) {
        vec4 sample = texture(u_input, vec2(sampleX, uv.y));
        float weight = exp(-float(i) * 0.5);
        result += sample.rgb * weight * 0.2;
      }
    }
  } else {
    float stagger = hash(vec2(0.0, uv.y * 100.0)) * strength;
    for (int i = 1; i <= 8; i++) {
      float offset = float(i) * strength + stagger;
      float sampleX = dir == 0 ? uv.x - offset : uv.x + offset;
      if (sampleX >= 0.0 && sampleX <= 1.0) {
        vec4 sample = texture(u_input, vec2(sampleX, uv.y));
        float weight = exp(-float(i) * 0.4);
        result += sample.rgb * weight * 0.15;
      }
    }
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a)
}
`;

const COLOR_HALFTONE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_maxRadius;
uniform float u_channel1Angle;
uniform float u_channel2Angle;
uniform float u_channel3Angle;
uniform float u_channel4Angle;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float halftone(vec2 uv, float angle, float radius) {
  float a = angle * 3.14159 / 180.0;
  vec2 rotated = vec2(
    cos(a) * uv.x - sin(a) * uv.y,
    sin(a) * uv.x + cos(a) * uv.y
  );
  float dist = abs(rotated.y);
  return smoothstep(radius * 0.5, radius, dist);
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float maxRadius = u_maxRadius * 0.01;
  
  vec3 cmyk = vec3(
    1.0 - color.r,
    1.0 - color.g,
    1.0 - color.b
  );
  float k = min(min(cmyk.r, cmyk.g), cmyk.b);
  cmyk = (cmyk - k) / (1.0 - k + 0.001);
  
  float r = halftone(uv, u_channel1Angle, maxRadius);
  float g = halftone(uv, u_channel2Angle, maxRadius);
  float b = halftone(uv, u_channel3Angle, maxRadius);
  float kChan = halftone(uv, u_channel4Angle, maxRadius);
  
  float threshold = 0.5;
  float dotR = step(threshold, r) * cmyk.r;
  float dotG = step(threshold, g) * cmyk.g;
  float dotB = step(threshold, b) * cmyk.b;
  float dotK = step(threshold, kChan) * k;
  
  float cyan = dotR;
  float magenta = dotG;
  float yellow = dotB;
  float black = dotK;
  
  vec3 result = vec3(
    1.0 - min(1.0, cyan + black),
    1.0 - min(1.0, magenta + black),
    1.0 - min(1.0, yellow + black)
  );
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const CRYSTALLIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec2 voronoi(vec2 uv, float cellSize) {
  vec2 g = floor(uv * cellSize);
  vec2 f = fract(uv * cellSize);
  float minDist = 1.0;
  vec2 nearest = vec2(0.0);
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 point = hash(g + neighbor) * 2.0 - 1.0;
      float dist = distance(f, point + neighbor);
      if (dist < minDist) {
        minDist = dist;
        nearest = point + neighbor;
      }
    }
  }
  
  return vec2(minDist, hash(g + nearest * 10.0));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(3.0, u_cellSize) * 0.01;
  
  vec2 vor = voronoi(uv, cellSize);
  float dist = vor.x;
  float cellID = vor.y;
  
  vec2 cellCenter = (floor(uv * cellSize) + 0.5) / cellSize;
  vec4 cellColor = texture(u_input, clamp(cellCenter, 0.0, 1.0));
  
  float var = (cellID - 0.5) * 0.1;
  vec3 result = cellColor.rgb + vec3(var * 0.05);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), cellColor.a);
}
`;

const FACET_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(3.0, u_cellSize) * 0.01;
  
  vec2 gridUV = uv / cellSize;
  vec2 gridCoord = floor(gridUV);
  vec2 gridFract = fract(gridUV);
  
  vec2 sampleUV = (gridCoord + 0.5) * cellSize;
  vec4 color = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  float var = (hash(gridCoord) - 0.5) * 0.05;
  vec3 result = color.rgb + vec3(var);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const FRAGMENT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_horizontalOffset;
uniform float u_verticalOffset;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  
  float hOffset = u_horizontalOffset / 100.0 * 0.5;
  float vOffset = u_verticalOffset / 100.0 * 0.5;
  
  vec4 c1 = texture(u_input, clamp(uv + vec2(hOffset, vOffset), 0.0, 1.0));
  vec4 c2 = texture(u_input, clamp(uv + vec2(-hOffset, vOffset), 0.0, 1.0));
  vec4 c3 = texture(u_input, clamp(uv + vec2(hOffset, -vOffset), 0.0, 1.0));
  vec4 c4 = texture(u_input, clamp(uv + vec2(-hOffset, -vOffset), 0.0, 1.0));
  
  vec3 result = (color.rgb + c1.rgb + c2.rgb + c3.rgb + c4.rgb) / 5.0;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const MEZZOTINT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_type;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 uv, int octaves) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    value += amplitude * noise(uv);
    amplitude *= 0.5;
    uv *= 2.0;
  }
  return value;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  vec4 color = texture(u_input, uv);
  float lum = luminance(color.rgb);
  
  float pattern = 0.0;
  
  if (u_type == 0) {
    pattern = step(0.5 + lum * 0.3, noise(uv * 200.0));
  } else if (u_type == 1) {
    pattern = step(0.5 + lum * 0.3, noise(uv * 100.0));
  } else if (u_type == 2) {
    pattern = step(0.5 + lum * 0.3, fbm(uv * 80.0, 3));
  } else if (u_type == 3) {
    pattern = step(0.5 + lum * 0.3, noise(uv * 40.0));
  } else if (u_type == 4) {
    float line = noise(vec2(uv.x * 100.0, uv.y * 10.0));
    pattern = step(0.5 + lum * 0.3, line);
  } else if (u_type == 5) {
    float line = noise(vec2(uv.x * 50.0, uv.y * 5.0));
    pattern = step(0.5 + lum * 0.3, line);
  } else if (u_type == 6) {
    float line = noise(vec2(uv.x * 20.0, uv.y * 2.0));
    pattern = step(0.5 + lum * 0.3, line);
  } else {
    float stroke = noise(uv * 150.0);
    pattern = step(0.5 + lum * 0.3, stroke);
  }
  
  vec3 result = mix(vec3(0.0), vec3(1.0), pattern);
  result = mix(result, color.rgb, 0.3);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const MOSAIC_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(2.0, u_cellSize) * 0.01;
  
  vec2 gridUV = uv / cellSize;
  vec2 gridCoord = floor(gridUV);
  
  vec2 sampleUV = (gridCoord + 0.5) * cellSize;
  vec4 color = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}
`;

const POINTILLIZE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_cellSize;
uniform vec3 u_backgroundColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = v_texCoord;
  
  float cellSize = max(3.0, u_cellSize) * 0.01;
  vec3 bgColor = u_backgroundColor / 255.0;
  
  vec2 cellUV = uv / cellSize;
  vec2 cellCoord = floor(cellUV);
  vec2 cellFract = fract(cellUV);
  
  float minDist = 1.0;
  vec2 nearestCenter = vec2(0.5);
  
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 center = cellCoord + neighbor + 0.5;
      float dist = distance(cellFract, neighbor + 0.5);
      if (dist < minDist) {
        minDist = dist;
        nearestCenter = center;
      }
    }
  }
  
  vec2 sampleUV = nearestCenter * cellSize;
  vec4 cellColor = texture(u_input, clamp(sampleUV, 0.0, 1.0));
  
  float distToCenter = distance(cellFract, 0.5);
  float dotRadius = 0.35;
  float dot = smoothstep(dotRadius, dotRadius - 0.05, distToCenter);
  
  vec3 result = mix(bgColor, cellColor.rgb, dot);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), 1.0)
}
`;

// Colored Pencil Filter - Simulates colored pencil drawing with crosshatch strokes
const COLORED_PENCIL_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_pencilWidth;
uniform float u_strokePressure;
uniform float u_paperBrightness;
uniform vec3 u_paperColor;
uniform vec3 u_pencilColor;

float edgeStrength(vec2 uv, sampler2D tex) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  float center = luminance(texture(tex, uv).rgb);
  float right = luminance(texture(tex, uv + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(tex, uv - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(tex, uv + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(tex, uv - vec2(0.0, texelSize.y)).rgb);
  
  float hEdge = abs(right - left);
  float vEdge = abs(up - down);
  return max(hEdge, vEdge);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float crosshatch(vec2 uv, float width, float angle) {
  float pattern = sin(uv.x * width * 50.0 + angle) * sin(uv.y * width * 50.0 + angle);
  return smoothstep(0.3, 0.7, pattern);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  float paperBright = u_paperBrightness / 50.0;
  vec3 paper = u_paperColor * (0.5 + paperBright * 0.5);
  
  vec3 pencil = u_pencilColor * (0.3 + u_strokePressure / 15.0 * 0.7);
  
  float edge = edgeStrength(v_texCoord, u_input);
  
  float hatchScale = u_pencilWidth / 24.0;
  float hatch1 = crosshatch(v_texCoord, hatchScale, 0.0);
  float hatch2 = crosshatch(v_texCoord, hatchScale, 1.5708);
  
  float hatch = max(hatch1, hatch2) * (0.5 + u_strokePressure / 15.0 * 0.5);
  
  float stroke = hatch * edge * (1.0 + u_strokePressure / 15.0);
  
  vec3 result = mix(inputColor, paper, 0.3);
  result = mix(result, pencil, stroke * 0.5);
  result = mix(result, inputColor * 0.7, 1.0 - edge * 0.5);
  
  result = mix(paper * 0.2, result, 0.8);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const CUTOUT_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_numberOfLevels;
uniform float u_edgeSimplicity;
uniform int u_edgeFidelity;

vec3 posterize(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

vec3 bilateralBlur(sampler2D tex, vec2 uv, float radius) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 result = texture(tex, uv).rgb;
  float weightSum = 1.0;
  
  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 offset = vec2(float(x), float(y)) * texelSize * radius;
      vec3 sample = texture(tex, uv + offset).rgb;
      float w = exp(-float(x*x + y*y) / (2.0 * radius * radius));
      result += sample * w;
      weightSum += w;
    }
  }
  
  return result / weightSum;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  float blurRadius = 1.0 + u_edgeSimplicity / 10.0 * 3.0;
  vec3 smoothed = bilateralBlur(u_input, v_texCoord, blurRadius);
  
  vec3 posterized = posterize(smoothed, u_numberOfLevels);
  
  float fidelity = float(u_edgeFidelity) / 3.0;
  
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float center = luminance(texture(u_input, v_texCoord).rgb);
  float right = luminance(texture(u_input, v_texCoord + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(u_input, v_texCoord - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(u_input, v_texCoord + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(u_input, v_texCoord - vec2(0.0, texelSize.y)).rgb);
  
  float edgeStrength = max(abs(right - left), abs(up - down));
  
  vec3 result = mix(posterized, inputColor, edgeStrength * (1.0 - fidelity) * 0.5);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const FILM_GRAIN_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_grain;
uniform float u_highlightArea;
uniform float u_intensity;
uniform float u_time;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float filmGrain(vec2 uv, float luminance) {
  vec2 grainUV = uv * (100.0 + luminance * 50.0);
  
  float grain = 0.0;
  grain += hash(grainUV) * 1.0;
  grain += hash(grainUV * 2.0) * 0.5;
  grain += hash(grainUV * 4.0) * 0.25;
  
  float highlightMask = smoothstep(0.7, 1.0, luminance);
  float shadowMask = smoothstep(0.0, 0.3, luminance);
  float midtoneMask = 1.0 - highlightMask - shadowMask;
  
  float highlightReduction = 1.0 - u_highlightArea / 20.0 * highlightMask;
  
  float grainMask = (shadowMask * 1.2 + midtoneMask * 1.0 + highlightMask * 0.3) * highlightReduction;
  
  return (grain - 0.5) * 2.0 * grainMask;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  float grain = filmGrain(v_texCoord + u_time * 0.01, lum);
  
  float grainAmount = u_grain / 20.0 * 0.1;
  float intensity = u_intensity / 10.0;
  
  vec3 grainColor = vec3(grain * grainAmount * intensity);
  
  vec3 result = inputColor + grainColor;
  
  float originalLum = lum;
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const DRY_BRUSH_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_brushDetail;
uniform int u_texture;

vec3 posterize(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

vec3 directionalBlur(sampler2D tex, vec2 uv, float size, float angle) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  vec3 result = texture(tex, uv).rgb;
  float weightSum = 1.0;
  
  vec2 dir = vec2(cos(angle), sin(angle));
  float maxSize = float(size) + 1.0;
  
  for (int i = 1; i <= 10; i++) {
    if (float(i) > maxSize) break;
    vec2 offset = dir * float(i) * texelSize * 2.0;
    vec3 sample = texture(tex, uv + offset).rgb;
    float w = exp(-float(i) * 0.3);
    result += sample * w;
    weightSum += w;
    sample = texture(tex, uv - offset).rgb;
    result += sample * w;
    weightSum += w;
  }
  
  return result / weightSum;
}

float textureOverlay(vec2 uv, int textureLevel) {
  float noise = fract(sin(dot(uv * float(textureLevel) * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  return noise;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  int levels = max(2, 10 - u_brushDetail);
  vec3 posterized = posterize(inputColor, levels);
  
  float brushAngle = 0.785398;
  float blurSize = float(u_brushSize) + 1.0;
  vec3 blurred = directionalBlur(u_input, v_texCoord, blurSize, brushAngle);
  
  vec3 result = mix(posterized, blurred, 0.5);
  
  float tex = textureOverlay(v_texCoord, u_texture);
  result = result + (tex - 0.5) * 0.1 * float(u_texture) / 3.0;
  
  result = (result - 0.5) * 1.2 + 0.5;
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const FRESCO_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_brushDetail;
uniform int u_texture;

float frescoDaub(vec2 uv, float size) {
  vec2 grid = fract(uv * size);
  float daub = length(grid - 0.5);
  return smoothstep(0.3, 0.5, daub);
}

vec3 applyContrast(vec3 color, float amount) {
  return (color - 0.5) * (1.0 + amount) + 0.5;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  vec3 contrasted = applyContrast(inputColor, 0.3);
  
  float daubSize = float(u_brushSize) + 1.0;
  float daubDetail = float(u_brushDetail) / 10.0;
  
  float daub = frescoDaub(v_texCoord, daubSize * 50.0);
  daub = mix(1.0, daub, daubDetail);
  
  float lum = luminance(inputColor);
  vec3 result = mix(inputColor, contrasted, daub * 0.5);
  
  float tex = fract(sin(dot(v_texCoord * float(u_texture) * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  result = result + (tex - 0.5) * 0.05 * float(u_texture) / 3.0;
  
  float sat = max(max(result.r, result.g), result.b) - min(min(result.r, result.g), result.b);
  vec3 gray = vec3(luminance(result));
  result = mix(gray, result, 1.0 + sat * 0.5);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const NEON_GLOW_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform float u_glowSize;
uniform float u_glowBrightness;
uniform vec3 u_glowColor;
uniform vec3 u_foregroundColor;
uniform vec3 u_backgroundColor;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float edgeStrength(vec2 uv, sampler2D tex) {
  vec2 texelSize = 1.0 / vec2(textureSize(tex, 0));
  float center = luminance(texture(tex, uv).rgb);
  float right = luminance(texture(tex, uv + vec2(texelSize.x, 0.0)).rgb);
  float left = luminance(texture(tex, uv - vec2(texelSize.x, 0.0)).rgb);
  float up = luminance(texture(tex, uv + vec2(0.0, texelSize.y)).rgb);
  float down = luminance(texture(tex, uv - vec2(0.0, texelSize.y)).rgb);
  
  float hEdge = abs(right - left);
  float vEdge = abs(up - down);
  return max(hEdge, vEdge);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  float edge = edgeStrength(v_texCoord, u_input);
  
  float glowSpread = abs(u_glowSize) / 24.0 * 0.1 + 0.01;
  
  float glowMask = 0.0;
  if (u_glowSize > 0.0) {
    glowMask = (1.0 - lum) * edge * glowSpread;
  } else {
    glowMask = lum * edge * glowSpread;
  }
  
  float brightness = u_glowBrightness / 50.0;
  
  vec3 fg = u_foregroundColor;
  vec3 bg = u_backgroundColor;
  vec3 glow = u_glowColor * brightness;
  
  vec3 baseColor = mix(bg, fg, smoothstep(0.3, 0.7, lum));
  
  vec3 result = mix(baseColor, glow, glowMask);
  
  float softGlow = smoothstep(0.0, 0.5, edge) * brightness * 0.5;
  result = mix(result, glow, softGlow);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const PAINT_DAUBS_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_brushSize;
uniform int u_sharpness;
uniform int u_brushType;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float noise(vec2 uv) {
  return fract(sin(dot(uv, vec2(127.1, 311.7))) * 43758.5453);
}

vec3 paintDaub(vec3 color, float size, float sharpness, int brushType, vec2 uv) {
  int levels = max(2, 10 - u_brushSize / 5);
  float l = float(levels);
  vec3 posterized = floor(color * l) / l;
  
  float roughness = 0.0;
  float width = float(u_brushSize) * 0.02;
  
  if (brushType == 0) {
    roughness = 0.1;
  } else if (brushType == 1) {
    roughness = 0.3;
  } else if (brushType == 2) {
    roughness = 0.5;
  } else if (brushType == 3) {
    roughness = 0.2;
  } else if (brushType == 4) {
    roughness = 0.1;
  } else if (brushType == 5) {
    roughness = 0.4;
  }
  
  float n = noise(uv * 50.0 + float(u_sharpness) * 10.0);
  vec3 result = posterized + vec3(roughness * (noise(uv * 50.0) - 0.5) * 0.1);
  
  float sharp = float(u_sharpness) / 40.0;
  result = (result - 0.5) * (1.0 + sharp * 2.0) + 0.5;
  
  return clamp(result, 0.0, 1.0);
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 result = paintDaub(color.rgb, float(u_brushSize), float(u_sharpness), 0, v_texCoord);
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const PALETTE_KNIFE_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_strokeSize;
uniform int u_strokeDetail;
uniform int u_softness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 quantizeColor(vec3 color, int levels) {
  float l = float(levels);
  return floor(color * l) / l;
}

vec3 smoothEdge(vec3 color, float softness) {
  return mix(color, vec3(luminance(color)), softness * 0.1);
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  
  int levels = max(2, 10 - u_strokeDetail * 3);
  vec3 quantized = quantizeColor(inputColor, levels);
  
  float strokeScale = float(u_strokeSize) / 50.0;
  float soft = float(u_softness) / 10.0;
  vec3 result = mix(quantized, inputColor, soft * 0.5);
  
  float noise = fract(sin(dot(v_texCoord * 100.0, vec2(127.1, 311.7))) * 43758.5453);
  result += (noise - 0.5) * 0.02 * strokeScale;
  
  float sat = max(max(result.r, result.g), result.b) - min(min(result.r, result.g), result.b);
  vec3 gray = vec3(luminance(result));
  result = mix(gray, result, 1.0 + sat * 0.3);
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

const PLASTIC_WRAP_FRAGMENT = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_input;
uniform int u_highlightStrength;
uniform int u_detail;
uniform int u_smoothness;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float heightMap(vec2 uv, int detail) {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float scale = float(u_detail) * 0.1 + 0.5;
  float h = luminance(texture(u_input, uv * scale).rgb);
  return h;
}

vec3 normalFromHeight(vec2 uv, int detail) {
  vec2 texelSize = 1.0 / vec2(textureSize(u_input, 0));
  float scale = float(u_detail) * 0.1 + 0.5;
  vec2 offset = texelSize * scale;
  
  float hL = luminance(texture(u_input, uv - vec2(offset.x, 0.0)).rgb);
  float hR = luminance(texture(u_input, uv + vec2(offset.x, 0.0)).rgb);
  float hU = luminance(texture(u_input, uv - vec2(0.0, offset.y)).rgb);
  float hD = luminance(texture(u_input, uv + vec2(0.0, offset.y)).rgb);
  
  vec3 normal = normalize(vec3(hL - hR, hU - hD, 1.0 / float(u_detail)));
  return normal;
}

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec3 inputColor = color.rgb;
  float lum = luminance(inputColor);
  
  vec3 normal = normalFromHeight(v_texCoord, u_detail);
  
  vec3 lightDir = normalize(vec3(-0.5, -0.5, 1.0));
  
  float NdotL = max(dot(normal, lightDir), 0.0);
  float specular = pow(NdotL, float(u_smoothness) * 2.0 + 10.0);
  
  float highlight = float(u_highlightStrength) / 20.0;
  
  vec3 highlightColor = vec3(1.0, 1.0, 1.0);
  vec3 shadowColor = vec3(0.0, 0.0, 0.0);
  
  vec3 result = inputColor;
  
  result += highlightColor * specular * highlight * 0.5;
  
  float valley = 1.0 - smoothstep(0.3, 0.7, luminance(texture(u_input, v_texCoord).rgb));
  result -= shadowColor * valley * (1.0 - specular) * highlight * 0.3;
  
  float smooth = float(u_smoothness) / 15.0;
  result = mix(inputColor, result, smooth * 0.8 + 0.2);
  
  float originalLum = luminance(inputColor);
  float newLum = luminance(result);
  if (newLum > 0.0) {
    result *= originalLum / newLum;
  }
  
  fragColor = vec4(clamp(result, 0.0, 1.0), color.a);
}
`;

// Worker message handler
const renderer = new FilterWorkerRenderer();

self.onmessage = async (event: MessageEvent) => {
  const message = event.data;

  try {
    switch (message.type) {
      case 'init': {
        const capabilities = await renderer.initialize(message.payload);
        self.postMessage({
          type: 'capabilities',
          sessionId: message.sessionId,
          requestId: message.requestId,
          generation: message.generation,
          payload: capabilities,
        });
        break;
      }
      case 'open-source': {
        await renderer.openSource(message.payload.sourceId, message.payload.imageBitmap);
        self.postMessage({
          type: 'result',
          sessionId: message.sessionId,
          requestId: message.requestId,
          generation: message.generation,
          payload: { success: true },
        });
        break;
      }
      case 'preview': {
        const result = await renderer.render(
          message.payload.graph,
          {
            quality: message.payload.quality,
            roi: message.payload.roi,
            previewExtent: message.payload.previewExtent,
            seed: message.payload.seed,
          },
          (stage, fraction) => {
            self.postMessage({
              type: 'progress',
              sessionId: message.sessionId,
              requestId: message.requestId,
              generation: message.generation,
              payload: { stage, fraction },
            });
          }
        );
        self.postMessage({
          type: 'result',
          sessionId: message.sessionId,
          requestId: message.requestId,
          generation: message.generation,
          payload: result,
        });
        break;
      }
      case 'final': {
        const result = await renderer.render(
          message.payload.graph,
          {
            quality: 'final',
            seed: message.payload.seed,
          },
          (stage, fraction) => {
            self.postMessage({
              type: 'progress',
              sessionId: message.sessionId,
              requestId: message.requestId,
              generation: message.generation,
              payload: { stage, fraction },
            });
          }
        );
        self.postMessage({
          type: 'result',
          sessionId: message.sessionId,
          requestId: message.requestId,
          generation: message.generation,
          payload: result,
        });
        break;
      }
      case 'cancel': {
        renderer.cancel();
        break;
      }
      case 'release-source': {
        renderer.releaseSource(message.payload.sourceId);
        break;
      }
      case 'shutdown': {
        renderer.shutdown();
        self.close();
        break;
      }
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      sessionId: message.sessionId,
      requestId: message.requestId,
      generation: message.generation,
      payload: {
        code: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
      },
    });
  }
};
