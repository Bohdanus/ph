import { FilterGraphImpl } from '../graph/FilterGraph';
import { filterTemplates } from '../graph/FilterTemplates';
import { WebGLFilterRenderer } from './FilterRenderer';
import type { RenderStats, FilterPipelineResult } from '../types';
import type { BitmapSource } from '../../contexts/layer-types';
import type { AIFilterResult } from '../ai/AIFilters';
import { performanceMonitor } from '../performance/PerformanceMonitor';

export interface FilterPipelineOptions {
  width: number;
  height: number;
  proxyLevel?: number;
  useFloatTextures?: boolean;
  onProgress?: (stage: string, progress: number) => void;
  enablePerformanceMonitoring?: boolean;
}

export class FilterPipeline {
  private renderer: WebGLFilterRenderer;
  private graph: FilterGraphImpl;
  private width: number;
  private height: number;
  private proxyLevel: number;
  private useFloatTextures: boolean;
  private onProgress?: (stage: string, progress: number) => void;
  private enablePerformanceMonitoring: boolean;
  private sourceBitmap: TexImageSource | null = null;
  private sourceTexture: WebGLTexture | null = null;
  private maskBitmap: BitmapSource | null = null;
  private maskTexture: WebGLTexture | null = null;
  private textureMap: Map<string, WebGLTexture> = new Map();
  private tempFramebuffers: WebGLFramebuffer[] = [];

  constructor(renderer: WebGLFilterRenderer, options: FilterPipelineOptions) {
    this.renderer = renderer;
    this.graph = new FilterGraphImpl(filterTemplates);
    this.width = options.width;
    this.height = options.height;
    this.proxyLevel = options.proxyLevel ?? 0;
    this.useFloatTextures = options.useFloatTextures ?? false;
    this.onProgress = options.onProgress;
    this.enablePerformanceMonitoring = options.enablePerformanceMonitoring ?? false;
    // Sync useFloatTextures to renderer
    (this.renderer as any).useFloatTextures = this.useFloatTextures;
  }

  setGraph(graph: FilterGraphImpl): void {
    this.graph = graph;
  }

  getGraph(): FilterGraphImpl {
    return this.graph;
  }

  setSource(source: TexImageSource): void {
    this.sourceBitmap = source;
    this.sourceTexture = null;
  }

  setMask(mask: BitmapSource | null): void {
    this.maskBitmap = mask;
    this.maskTexture = null;
  }

  async setSourceFromCanvas(canvas: HTMLCanvasElement): Promise<void> {
    const bitmap = await createImageBitmap(canvas);
    this.setSource(bitmap);
  }

  async setMaskFromCanvas(canvas: HTMLCanvasElement): Promise<void> {
    const bitmap = await createImageBitmap(canvas);
    this.setMask(bitmap);
  }

  private async ensureSourceTexture(): Promise<WebGLTexture | null> {
    if (this.sourceTexture) return this.sourceTexture;
    if (!this.sourceBitmap) return null;

    const gl = this.renderer['gl'] as WebGL2RenderingContext;
    const proxyWidth = this.width >> this.proxyLevel;
    const proxyHeight = this.height >> this.proxyLevel;

    let bitmap: ImageBitmap;
    if (this.proxyLevel > 0) {
      bitmap = await createImageBitmap(this.sourceBitmap, {
        resizeWidth: proxyWidth,
        resizeHeight: proxyHeight,
        resizeQuality: 'high',
      });
    } else {
      bitmap = await createImageBitmap(this.sourceBitmap);
    }

    this.sourceTexture = this.renderer.createTexture(
      bitmap.width,
      bitmap.height,
      this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
      this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE
    );

    gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
      gl.RGBA,
      this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
      bitmap
    );
    gl.bindTexture(gl.TEXTURE_2D, null);

    return this.sourceTexture;
  }

  private async ensureMaskTexture(): Promise<WebGLTexture | null> {
    if (this.maskTexture) return this.maskTexture;
    if (!this.maskBitmap) return null;

    const gl = this.renderer['gl'] as WebGL2RenderingContext;
    const proxyWidth = this.width >> this.proxyLevel;
    const proxyHeight = this.height >> this.proxyLevel;

    let bitmap: ImageBitmap;
    if (this.proxyLevel > 0) {
      bitmap = await createImageBitmap(this.maskBitmap, {
        resizeWidth: proxyWidth,
        resizeHeight: proxyHeight,
        resizeQuality: 'high',
      });
    } else {
      bitmap = await createImageBitmap(this.maskBitmap);
    }

    // Mask uses single channel (R) format
    this.maskTexture = this.renderer.createTexture(bitmap.width, bitmap.height, gl.R8, gl.UNSIGNED_BYTE);

    gl.bindTexture(gl.TEXTURE_2D, this.maskTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, bitmap);
    gl.bindTexture(gl.TEXTURE_2D, null);

    return this.maskTexture;
  }

  async render(proxyOnly = false): Promise<FilterPipelineResult> {
    const sourceTexture = await this.ensureSourceTexture();
    if (!sourceTexture) {
      throw new Error('No source texture available');
    }

    // Ensure mask texture if any node needs it
    const needsMask = this.graph
      .getNodes()
      .some((node) => node.inputs.some((input) => input.type === 'mask' && input.connectedNodeId));
    if (needsMask) {
      await this.ensureMaskTexture();
    }

    const executionOrder = this.graph.getExecutionOrder();
    const stats: RenderStats = {
      nodesProcessed: 0,
      gpuTimeMs: 0,
      memoryUsedMB: 0,
      proxyLevel: this.proxyLevel,
    };

    // Start performance monitoring
    const renderStartTime = performance.now();
    if (this.enablePerformanceMonitoring) {
      performanceMonitor.reset();
    }

    let currentTexture = sourceTexture;
    let currentBitmap: BitmapSource | null = null;
    const currentWidth = this.width >> this.proxyLevel;
    const currentHeight = this.height >> this.proxyLevel;

    // Store source texture in texture map for blend mode inputs
    this.textureMap.clear();
    const inputNodeId = this.graph.getGraph().inputNodeId;
    if (inputNodeId) {
      this.textureMap.set(`${inputNodeId}-out`, sourceTexture);
    }

    // Store mask texture if available
    if (this.maskTexture) {
      if (inputNodeId) {
        this.textureMap.set(`${inputNodeId}-mask`, this.maskTexture);
      }
    }

    // Check if any node is an AI filter
    const hasAIFilters = executionOrder.some((node) => this.renderer.isAIFilter(node.type));

    if (hasAIFilters) {
      // For AI filters, we need to work with bitmaps
      currentBitmap = await this.getSourceBitmap();
      if (!currentBitmap) {
        throw new Error('No source bitmap available for AI filters');
      }
    }

    for (let i = 0; i < executionOrder.length; i++) {
      const node = executionOrder[i];
      if (!node.enabled) continue;

      if (this.onProgress) {
        this.onProgress(`Rendering ${node.label}`, i / executionOrder.length);
      }

      const nodeStartTime = performance.now();

      if (this.renderer.isAIFilter(node.type)) {
        // AI filter path - works with bitmaps
        if (!currentBitmap) {
          currentBitmap = await this.getSourceBitmap();
          if (!currentBitmap) {
            throw new Error('No source bitmap available for AI filters');
          }
        }

        const aiResult: AIFilterResult = await this.renderer.renderFilterAsync(
          node,
          currentBitmap,
          currentWidth,
          currentHeight,
          this.onProgress
        );

        stats.gpuTimeMs += performance.now() - nodeStartTime;
        stats.nodesProcessed++;

        currentBitmap = aiResult.outputBitmap;

        // Create a texture from the AI result for downstream WebGL filters
        if (i < executionOrder.length - 1) {
          const gl = this.renderer['gl'] as WebGL2RenderingContext;
          currentTexture = this.renderer.createTexture(
            currentBitmap.width,
            currentBitmap.height,
            this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
            this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE
          );
          gl.bindTexture(gl.TEXTURE_2D, currentTexture);
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
            gl.RGBA,
            this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
            currentBitmap
          );
          gl.bindTexture(gl.TEXTURE_2D, null);
        }

        // Store output for downstream nodes
        for (const output of node.outputs) {
          if (currentTexture) {
            this.textureMap.set(`${node.id}->${output.id}`, currentTexture);
          }
        }
      } else {
        // Regular WebGL filter path
        const outputTexture = this.renderer.renderFilter(
          node,
          currentTexture,
          null,
          currentWidth,
          currentHeight,
          this.textureMap
        );
        stats.gpuTimeMs += performance.now() - nodeStartTime;
        stats.nodesProcessed++;

        // Store output texture for downstream nodes
        for (const output of node.outputs) {
          this.textureMap.set(`${node.id}->${output.id}`, outputTexture);
        }

        if (currentTexture !== sourceTexture) {
          this.renderer
            .getTexturePool()
            .release(currentTexture, currentWidth, currentHeight, this.useFloatTextures ? 0x881a : 0x1908);
        }

        currentTexture = outputTexture;
      }
    }

    // Release final texture if not the source texture
    if (currentTexture && currentTexture !== sourceTexture) {
      this.renderer
        .getTexturePool()
        .release(currentTexture, currentWidth, currentHeight, this.useFloatTextures ? 0x881a : 0x1908);
    }

    let output: WebGLTexture | ImageBitmap | OffscreenCanvas = currentTexture;
    if (currentBitmap && !proxyOnly) {
      this.onProgress?.('Reading back result', 1.0);
      output = currentBitmap;
    } else if (!proxyOnly) {
      this.onProgress?.('Reading back result', 1.0);
      output = this.readbackTextureSync(currentTexture, currentWidth, currentHeight);
    }

    // Record performance metrics
    const totalRenderTime = performance.now() - renderStartTime;
    if (this.enablePerformanceMonitoring) {
      const perfMetrics = performanceMonitor.getMetrics();
      stats.gpuTimeMs = perfMetrics.gpuTimeMs || totalRenderTime;
      stats.memoryUsedMB = perfMetrics.memoryUsedMB;
    } else {
      stats.gpuTimeMs = totalRenderTime;
    }

    return {
      outputTexture: output,
      stats,
    };
  }

  private async getSourceBitmap(): Promise<BitmapSource | null> {
    if (!this.sourceBitmap) return null;

    const proxyWidth = this.width >> this.proxyLevel;
    const proxyHeight = this.height >> this.proxyLevel;

    if (this.sourceBitmap instanceof ImageBitmap) {
      if (this.proxyLevel > 0) {
        return createImageBitmap(this.sourceBitmap, {
          resizeWidth: proxyWidth,
          resizeHeight: proxyHeight,
          resizeQuality: 'high',
        });
      }
      return this.sourceBitmap;
    }

    if (this.sourceBitmap instanceof HTMLCanvasElement) {
      if (this.proxyLevel > 0) {
        return createImageBitmap(this.sourceBitmap, {
          resizeWidth: proxyWidth,
          resizeHeight: proxyHeight,
          resizeQuality: 'high',
        });
      }
      return createImageBitmap(this.sourceBitmap);
    }

    if (this.sourceBitmap instanceof OffscreenCanvas) {
      if (this.proxyLevel > 0) {
        const canvas = new OffscreenCanvas(proxyWidth, proxyHeight);
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(this.sourceBitmap, 0, 0, proxyWidth, proxyHeight);
        return canvas.transferToImageBitmap();
      }
      return this.sourceBitmap.transferToImageBitmap();
    }

    return createImageBitmap(this.sourceBitmap as any);
  }

  async renderToCanvas(canvas: HTMLCanvasElement): Promise<FilterPipelineResult> {
    const result = await this.render(false);

    if (result.outputTexture instanceof ImageBitmap) {
      const ctx = canvas.getContext('2d')!;
      canvas.width = result.outputTexture.width;
      canvas.height = result.outputTexture.height;
      ctx.drawImage(result.outputTexture, 0, 0);
    } else if (result.outputTexture instanceof OffscreenCanvas) {
      const ctx = canvas.getContext('2d')!;
      canvas.width = result.outputTexture.width;
      canvas.height = result.outputTexture.height;
      ctx.drawImage(result.outputTexture, 0, 0);
    }

    return result;
  }

  private readbackTextureSync(texture: WebGLTexture, width: number, height: number): OffscreenCanvas {
    const gl = this.renderer['gl'] as WebGL2RenderingContext;
    const fb = gl.createFramebuffer()!;
    this.tempFramebuffers.push(fb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    const imageData = new ImageData(new Uint8ClampedArray(pixels), width, height);
    ctx.putImageData(imageData, 0, 0);

    return canvas;
  }

  renderSync(proxyOnly = false): FilterPipelineResult {
    const sourceTexture = this.ensureSourceTextureSync();
    if (!sourceTexture) {
      throw new Error('No source texture available');
    }

    const executionOrder = this.graph.getExecutionOrder();
    const stats: RenderStats = {
      nodesProcessed: 0,
      gpuTimeMs: 0,
      memoryUsedMB: 0,
      proxyLevel: this.proxyLevel,
    };

    let currentTexture = sourceTexture;
    const currentWidth = this.width >> this.proxyLevel;
    const currentHeight = this.height >> this.proxyLevel;

    // Store source texture in texture map for blend mode inputs
    this.textureMap.clear();
    const inputNodeId = this.graph.getGraph().inputNodeId;
    if (inputNodeId) {
      this.textureMap.set(`${inputNodeId}-out`, sourceTexture);
    }

    for (let i = 0; i < executionOrder.length; i++) {
      const node = executionOrder[i];
      if (!node.enabled) continue;

      if (this.onProgress) {
        this.onProgress(`Rendering ${node.label}`, i / executionOrder.length);
      }

      const nodeStartTime = performance.now();
      const outputTexture = this.renderer.renderFilter(
        node,
        currentTexture,
        null,
        currentWidth,
        currentHeight,
        this.textureMap
      );
      stats.gpuTimeMs += performance.now() - nodeStartTime;
      stats.nodesProcessed++;

      // Store output texture for downstream nodes
      for (const output of node.outputs) {
        this.textureMap.set(`${node.id}->${output.id}`, outputTexture);
      }

      if (currentTexture !== sourceTexture) {
        this.renderer
          .getTexturePool()
          .release(currentTexture, currentWidth, currentHeight, this.useFloatTextures ? 0x881a : 0x1908);
      }

      currentTexture = outputTexture;
    }

    // Release final texture if not the source texture
    if (currentTexture !== sourceTexture) {
      this.renderer
        .getTexturePool()
        .release(currentTexture, currentWidth, currentHeight, this.useFloatTextures ? 0x881a : 0x1908);
    }

    let output: WebGLTexture | ImageBitmap | OffscreenCanvas = currentTexture;
    if (!proxyOnly) {
      this.onProgress?.('Reading back result', 1.0);
      output = this.readbackTextureSync(currentTexture, currentWidth, currentHeight);
    }

    return {
      outputTexture: output,
      stats,
    };
  }

  private ensureSourceTextureSync(): WebGLTexture | null {
    if (this.sourceTexture) return this.sourceTexture;
    if (!this.sourceBitmap) return null;

    const gl = this.renderer['gl'] as WebGL2RenderingContext;
    const proxyWidth = this.width >> this.proxyLevel;
    const proxyHeight = this.height >> this.proxyLevel;

    let bitmap: TexImageSource;
    if (this.sourceBitmap instanceof HTMLCanvasElement) {
      bitmap = this.sourceBitmap;
    } else if (this.sourceBitmap instanceof ImageBitmap) {
      bitmap = this.sourceBitmap;
    } else if (this.sourceBitmap instanceof HTMLImageElement) {
      bitmap = this.sourceBitmap;
    } else if (this.sourceBitmap instanceof OffscreenCanvas) {
      bitmap = this.sourceBitmap;
    } else {
      bitmap = this.sourceBitmap as any;
    }

    // Create texture at proxy size if needed
    const texWidth = this.proxyLevel > 0 ? proxyWidth : (bitmap as any).width || this.width;
    const texHeight = this.proxyLevel > 0 ? proxyHeight : (bitmap as any).height || this.height;

    this.sourceTexture = this.renderer.createTexture(
      texWidth,
      texHeight,
      this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
      this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE
    );

    gl.bindTexture(gl.TEXTURE_2D, this.sourceTexture);
    if (this.proxyLevel === 0) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
        gl.RGBA,
        this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
        bitmap
      );
    } else {
      // Downscale for proxy level using OffscreenCanvas
      if (bitmap instanceof HTMLCanvasElement || bitmap instanceof OffscreenCanvas || bitmap instanceof ImageBitmap) {
        const offscreen = new OffscreenCanvas(proxyWidth, proxyHeight);
        const ctx = offscreen.getContext('2d')!;
        ctx.drawImage(bitmap as any, 0, 0, proxyWidth, proxyHeight);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
          gl.RGBA,
          this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
          offscreen
        );
      } else {
        // Fallback: use full texture
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          this.useFloatTextures ? gl.RGBA16F : gl.RGBA,
          gl.RGBA,
          this.useFloatTextures ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
          bitmap
        );
      }
    }

    // Generate mipmaps for proxy levels
    if (this.proxyLevel > 0) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    }

    gl.bindTexture(gl.TEXTURE_2D, null);

    return this.sourceTexture;
  }

  setProxyLevel(level: number): void {
    this.proxyLevel = Math.max(0, Math.min(3, level));
    this.sourceTexture = null;
  }

  /**
   * Calculate optimal proxy level based on zoom scale.
   * Level 0 = full resolution (1:1)
   * Level 1 = 1/2 resolution
   * Level 2 = 1/4 resolution
   * Level 3 = 1/8 resolution
   */
  calculateProxyLevelForZoom(zoomScale: number): number {
    // zoomScale: 1.0 = 100% zoom, 0.5 = 50% zoom, 2.0 = 200% zoom
    if (zoomScale >= 1.0) return 0;
    if (zoomScale >= 0.5) return 1;
    if (zoomScale >= 0.25) return 2;
    return 3;
  }

  setProxyLevelForZoom(zoomScale: number): void {
    const level = this.calculateProxyLevelForZoom(zoomScale);
    this.setProxyLevel(level);
  }

  getProxyLevel(): number {
    return this.proxyLevel;
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  destroy(): void {
    // Delete temp framebuffers
    const gl = this.renderer['gl'] as WebGL2RenderingContext;
    this.tempFramebuffers.forEach((fb) => gl.deleteFramebuffer(fb));
    this.tempFramebuffers = [];

    // Delete source texture if not in pool
    if (this.sourceTexture) {
      gl.deleteTexture(this.sourceTexture);
      this.sourceTexture = null;
    }

    this.textureMap.clear();
    this.renderer.destroy();
    this.sourceBitmap = null;
  }
}

export async function createFilterPipeline(
  _canvas: HTMLCanvasElement,
  options: FilterPipelineOptions
): Promise<FilterPipeline | null> {
  const rendererInstance = (window as any).__filterRenderer;
  if (!rendererInstance) {
    console.error('WebGLFilterRenderer not initialized');
    return null;
  }
  return new FilterPipeline(rendererInstance, options);
}

export function createPipelineForLayer(
  layer: { width: number; height: number; bitmap: TexImageSource },
  options: Partial<FilterPipelineOptions> = {}
): FilterPipeline | null {
  const renderer = (window as any).__filterRenderer;
  if (!renderer) return null;

  const pipeline = new FilterPipeline(renderer, {
    width: layer.width,
    height: layer.height,
    ...options,
  });

  pipeline.setSource(layer.bitmap);
  return pipeline;
}
