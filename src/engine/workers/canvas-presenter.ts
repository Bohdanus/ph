/**
 * The render worker's canvas (PEWORK-88 slice 7): an OffscreenCanvas the page transferred, and
 * how frames reach it. Pure mechanics; WHETHER a frame may be presented (cancel, revision order)
 * is decided by the worker core at the present point, before it calls in here.
 *
 *  - A canvas takes one context type for good, so the first present picks it: a GPU frame makes
 *    it a WebGPU canvas, a CPU frame a 2D canvas. A frame from the other path cannot be presented
 *    to it afterwards (the core refuses it `present-unavailable`).
 *  - WebGPU: the context is configured with the device that rendered the frame, in the
 *    preferred canvas format with `alphaMode: 'premultiplied'`. It is configured again whenever
 *    that device changes (a replacement after a loss, or a new session for a new grid) and
 *    whenever the canvas is resized.
 *  - 2D: the frame is encoded on the CPU with the same display policy (display-encode.ts) and
 *    put with `putImageData`.
 *  - The canvas is resized to the frame's grid before a present.
 */
import { encodeForDisplay } from '../backends/cpu/display-encode';

/** The part of `OffscreenCanvas` the presenter uses, so tests can supply a fake. */
export type PresentCanvas = {
  width: number;
  height: number;
  getContext(contextId: string): unknown;
};

type Context2D = {
  createImageData(width: number, height: number): { data: Uint8ClampedArray };
  putImageData(image: unknown, dx: number, dy: number): void;
};

export type PresenterStats = {
  context: 'webgpu' | '2d' | null;
  /** Frames handed to the canvas: WebGPU textures acquired plus 2D puts. */
  presents: number;
  /** WebGPU context configurations. */
  configurations: number;
};

export class CanvasPresenter {
  readonly format: GPUTextureFormat;
  private readonly canvas: PresentCanvas;
  private context: { kind: 'webgpu'; ctx: GPUCanvasContext } | { kind: '2d'; ctx: Context2D } | null = null;
  private configuredFor: GPUDevice | null = null;
  private presents = 0;
  private configurations = 0;

  constructor(canvas: PresentCanvas, format: GPUTextureFormat) {
    this.canvas = canvas;
    this.format = format;
  }

  get stats(): PresenterStats {
    return { context: this.context?.kind ?? null, presents: this.presents, configurations: this.configurations };
  }

  /**
   * The canvas texture for a GPU frame from `device`, configured for it at this size. Null if the
   * canvas is already a 2D canvas or offers no WebGPU context.
   */
  gpuTexture(device: GPUDevice, width: number, height: number): GPUTexture | null {
    if (!this.context) {
      const ctx = this.canvas.getContext('webgpu') as GPUCanvasContext | null;
      if (!ctx) return null;
      this.context = { kind: 'webgpu', ctx };
    }
    if (this.context.kind !== 'webgpu') return null;
    this.resize(width, height);
    if (this.configuredFor !== device) {
      this.context.ctx.configure({ device, format: this.format, alphaMode: 'premultiplied' });
      this.configuredFor = device;
      this.configurations++;
    }
    // Counted after the texture exists: an acquisition that throws handed nothing to the canvas.
    const texture = this.context.ctx.getCurrentTexture();
    this.presents++;
    return texture;
  }

  /** Puts a CPU frame on a 2D canvas with the display policy. False if the canvas is WebGPU. */
  present2d(pixels: Float32Array, width: number, height: number): boolean {
    if (!this.context) {
      const ctx = this.canvas.getContext('2d') as Context2D | null;
      if (!ctx) return false;
      this.context = { kind: '2d', ctx };
    }
    if (this.context.kind !== '2d') return false;
    this.resize(width, height);
    const image = this.context.ctx.createImageData(width, height);
    encodeForDisplay(pixels, image.data);
    this.context.ctx.putImageData(image, 0, 0);
    this.presents++;
    return true;
  }

  dispose(): void {
    if (this.context?.kind === 'webgpu') this.context.ctx.unconfigure();
    this.configuredFor = null;
  }

  private resize(width: number, height: number): void {
    if (this.canvas.width === width && this.canvas.height === height) return;
    this.canvas.width = width;
    this.canvas.height = height;
    this.configuredFor = null;
  }
}
