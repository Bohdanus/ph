import type { RenderStats } from '../types';

export interface PerformanceMetrics {
  gpuTimeMs: number;
  cpuTimeMs: number;
  memoryUsedMB: number;
  textureCount: number;
  framebufferCount: number;
  drawCalls: number;
  cacheHitRate: number;
}

export interface MemoryBudget {
  maxMemoryMB: number;
  currentMemoryMB: number;
  textureMemoryMB: number;
  framebufferMemoryMB: number;
  warningThreshold: number; // 0-1, e.g., 0.8 = 80%
  criticalThreshold: number; // 0-1, e.g., 0.95 = 95%
}

export interface TimingResult<T> {
  result: T;
  durationMs: number;
  timestamp: number;
}

/**
 * Performance monitor for filter rendering
 */
export class PerformanceMonitor {
  private metrics: PerformanceMetrics = {
    gpuTimeMs: 0,
    cpuTimeMs: 0,
    memoryUsedMB: 0,
    textureCount: 0,
    framebufferCount: 0,
    drawCalls: 0,
    cacheHitRate: 0,
  };

  private memoryBudget: MemoryBudget = {
    maxMemoryMB: 512, // 512MB default
    currentMemoryMB: 0,
    textureMemoryMB: 0,
    framebufferMemoryMB: 0,
    warningThreshold: 0.8,
    criticalThreshold: 0.95,
  };

  private frameTimes: number[] = [];
  private maxFrameSamples = 60;
  private warnings: string[] = [];

  // Timing utilities
  time<T>(fn: () => T): TimingResult<T> {
    const start = performance.now();
    const result = fn();
    const durationMs = performance.now() - start;

    this.frameTimes.push(durationMs);
    if (this.frameTimes.length > this.maxFrameSamples) {
      this.frameTimes.shift();
    }

    return { result, durationMs, timestamp: Date.now() };
  }

  async timeAsync<T>(fn: () => Promise<T>): Promise<TimingResult<T>> {
    const start = performance.now();
    const result = await fn();
    const durationMs = performance.now() - start;

    this.frameTimes.push(durationMs);
    if (this.frameTimes.length > this.maxFrameSamples) {
      this.frameTimes.shift();
    }

    return { result, durationMs, timestamp: Date.now() };
  }

  // Memory tracking
  trackTextureMemory(width: number, height: number, format: number, count: number = 1): number {
    let bytesPerPixel = 4;
    if (format === 0x881a)
      bytesPerPixel = 8; // RGBA16F
    else if (format === 0x881b) bytesPerPixel = 8; // RGB16F

    const textureMemory = width * height * bytesPerPixel * count;
    this.memoryBudget.textureMemoryMB += textureMemory / (1024 * 1024);
    this.updateTotalMemory();

    return textureMemory;
  }

  trackFramebufferMemory(width: number, height: number, format: number, count: number = 1): number {
    let bytesPerPixel = 4;
    if (format === 0x881a) bytesPerPixel = 8;

    const fbMemory = width * height * bytesPerPixel * count;
    this.memoryBudget.framebufferMemoryMB += fbMemory / (1024 * 1024);
    this.updateTotalMemory();

    return fbMemory;
  }

  releaseTextureMemory(width: number, height: number, format: number, count: number = 1): void {
    let bytesPerPixel = 4;
    if (format === 0x881a) bytesPerPixel = 8;

    const textureMemory = width * height * bytesPerPixel * count;
    this.memoryBudget.textureMemoryMB = Math.max(0, this.memoryBudget.textureMemoryMB - textureMemory / (1024 * 1024));
    this.updateTotalMemory();
  }

  releaseFramebufferMemory(width: number, height: number, format: number, count: number = 1): void {
    let bytesPerPixel = 4;
    if (format === 0x881a) bytesPerPixel = 8;

    const fbMemory = width * height * bytesPerPixel * count;
    this.memoryBudget.framebufferMemoryMB = Math.max(
      0,
      this.memoryBudget.framebufferMemoryMB - fbMemory / (1024 * 1024)
    );
    this.updateTotalMemory();
  }

  private updateTotalMemory(): void {
    this.memoryBudget.currentMemoryMB = this.memoryBudget.textureMemoryMB + this.memoryBudget.framebufferMemoryMB;

    this.metrics.memoryUsedMB = this.memoryBudget.currentMemoryMB;

    // Check thresholds
    const usageRatio = this.memoryBudget.currentMemoryMB / this.memoryBudget.maxMemoryMB;

    if (usageRatio >= this.memoryBudget.criticalThreshold) {
      this.warnings.push(
        `CRITICAL: Memory usage at ${(usageRatio * 100).toFixed(1)}% (${this.memoryBudget.currentMemoryMB.toFixed(1)}MB / ${this.memoryBudget.maxMemoryMB}MB)`
      );
    } else if (usageRatio >= this.memoryBudget.warningThreshold) {
      this.warnings.push(
        `WARNING: Memory usage at ${(usageRatio * 100).toFixed(1)}% (${this.memoryBudget.currentMemoryMB.toFixed(1)}MB / ${this.memoryBudget.maxMemoryMB}MB)`
      );
    }
  }

  // Metrics recording
  recordRenderStats(stats: RenderStats): void {
    this.metrics.gpuTimeMs = stats.gpuTimeMs;
    this.metrics.memoryUsedMB = stats.memoryUsedMB;
  }

  incrementDrawCalls(count: number = 1): void {
    this.metrics.drawCalls += count;
  }

  incrementTextureCount(count: number = 1): void {
    this.metrics.textureCount += count;
  }

  incrementFramebufferCount(count: number = 1): void {
    this.metrics.framebufferCount += count;
  }

  recordCacheHit(hit: boolean): void {
    // Simple moving average for cache hit rate
    const alpha = 0.1;
    this.metrics.cacheHitRate = this.metrics.cacheHitRate * (1 - alpha) + (hit ? 1 : 0) * alpha;
  }

  // Getters
  getMetrics(): Readonly<PerformanceMetrics> {
    return { ...this.metrics };
  }

  getMemoryBudget(): Readonly<MemoryBudget> {
    return { ...this.memoryBudget };
  }

  getAverageFrameTime(): number {
    if (this.frameTimes.length === 0) return 0;
    return this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
  }

  getFrameTimeHistory(): readonly number[] {
    return this.frameTimes;
  }

  getWarnings(): readonly string[] {
    return this.warnings;
  }

  clearWarnings(): void {
    this.warnings = [];
  }

  // Configuration
  setMaxMemoryMB(mb: number): void {
    this.memoryBudget.maxMemoryMB = mb;
    this.updateTotalMemory();
  }

  setWarningThreshold(threshold: number): void {
    this.memoryBudget.warningThreshold = Math.max(0, Math.min(1, threshold));
  }

  setCriticalThreshold(threshold: number): void {
    this.memoryBudget.criticalThreshold = Math.max(0, Math.min(1, threshold));
  }

  // Reset
  reset(): void {
    this.metrics = {
      gpuTimeMs: 0,
      cpuTimeMs: 0,
      memoryUsedMB: 0,
      textureCount: 0,
      framebufferCount: 0,
      drawCalls: 0,
      cacheHitRate: 0,
    };
    this.memoryBudget = {
      maxMemoryMB: this.memoryBudget.maxMemoryMB,
      currentMemoryMB: 0,
      textureMemoryMB: 0,
      framebufferMemoryMB: 0,
      warningThreshold: this.memoryBudget.warningThreshold,
      criticalThreshold: this.memoryBudget.criticalThreshold,
    };
    this.frameTimes = [];
    this.warnings = [];
  }
}

// Global performance monitor instance
export const performanceMonitor = new PerformanceMonitor();

/**
 * Decorator for automatic timing of methods
 */
export function timed<T extends (...args: any[]) => any>(
  _target: object,
  _propertyKey: string,
  descriptor: TypedPropertyDescriptor<T>
): TypedPropertyDescriptor<T> {
  const originalMethod = descriptor.value!;

  descriptor.value = function (this: unknown, ...args: any[]) {
    const start = performance.now();
    const result = originalMethod.apply(this, args);
    performance.now() - start; // duration tracked implicitly

    if (result instanceof Promise) {
      return result.then((r: any) => {
        performanceMonitor.incrementDrawCalls();
        return r;
      });
    }

    performanceMonitor.incrementDrawCalls();
    return result;
  } as T;

  return descriptor;
}

/**
 * Memory-efficient texture pool with budget awareness
 */
export class BudgetAwareTexturePool {
  private gl: WebGL2RenderingContext;
  private pools: Map<string, WebGLTexture[]> = new Map();
  private maxPoolSize: number = 8;
  private maxTotalMemoryMB: number = 256;
  private currentMemoryMB: number = 0;

  constructor(gl: WebGL2RenderingContext, maxTotalMemoryMB: number = 256) {
    this.gl = gl;
    this.maxTotalMemoryMB = maxTotalMemoryMB;
  }

  acquire(width: number, height: number, format: number = 0x1908): WebGLTexture {
    const key = `${width}x${height}x${format}`;
    const pool = this.pools.get(key) || [];

    if (pool.length > 0) {
      return pool.pop()!;
    }

    // Check memory budget before creating new texture
    const estimatedMemory = this.estimateTextureMemory(width, height, format);
    if (this.currentMemoryMB + estimatedMemory > this.maxTotalMemoryMB) {
      this.evictOldestTextures(estimatedMemory);
    }

    return this.createTexture(width, height, format);
  }

  release(texture: WebGLTexture, width: number, height: number, format: number = 0x1908): void {
    const key = `${width}x${height}x${format}`;
    const pool = this.pools.get(key) || [];

    if (pool.length < this.maxPoolSize) {
      pool.push(texture);
      this.pools.set(key, pool);
    } else {
      this.gl.deleteTexture(texture);
      this.currentMemoryMB -= this.estimateTextureMemory(width, height, format);
    }
  }

  private estimateTextureMemory(width: number, height: number, format: number): number {
    let bytesPerPixel = 4;
    if (format === 0x881a) bytesPerPixel = 8;
    else if (format === 0x881b) bytesPerPixel = 8;

    // Include mipmap chain (~33% overhead)
    return (width * height * bytesPerPixel * 1.33) / (1024 * 1024);
  }

  private evictOldestTextures(requiredMB: number): void {
    let freed = 0;

    for (const [key, pool] of this.pools.entries()) {
      while (pool.length > 0 && freed < requiredMB) {
        const texture = pool.shift()!;
        this.gl.deleteTexture(texture);

        const [width, height, format] = key.split('x').map(Number);
        freed += this.estimateTextureMemory(width, height, format);
      }

      if (freed >= requiredMB) break;
    }

    this.currentMemoryMB = Math.max(0, this.currentMemoryMB - freed);
  }

  private createTexture(width: number, height: number, format: number): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, gl.UNSIGNED_BYTE, null);

    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, null);

    const estimatedMemory = this.estimateTextureMemory(width, height, format);
    this.currentMemoryMB += estimatedMemory;

    return texture;
  }

  clear(): void {
    this.pools.forEach((textures) => {
      textures.forEach((t) => this.gl.deleteTexture(t));
    });
    this.pools.clear();
    this.currentMemoryMB = 0;
  }

  getCurrentMemoryMB(): number {
    return this.currentMemoryMB;
  }

  setMaxMemoryMB(mb: number): void {
    this.maxTotalMemoryMB = mb;
  }
}
