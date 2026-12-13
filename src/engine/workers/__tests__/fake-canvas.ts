/**
 * Test-only OffscreenCanvas stand-in: reports the OffscreenCanvas tag (so the protocol accepts
 * it), keeps one context type for good like a real canvas, and records what reaches it.
 */
export type FakeCanvasLog = {
  getContext: string[];
  configures: { device: GPUDevice; format: GPUTextureFormat; alphaMode?: GPUCanvasAlphaMode }[];
  unconfigures: number;
  /** Canvas textures handed out, with the device they were configured for and the canvas size. */
  textures: { device: GPUDevice; width: number; height: number }[];
  puts: { data: Uint8ClampedArray; width: number; height: number }[];
};

export type FakeCanvas = {
  width: number;
  height: number;
  getContext(contextId: string): unknown;
  readonly [Symbol.toStringTag]: string;
};

export function fakeCanvas(supports: { webgpu?: boolean; twoD?: boolean } = {}) {
  const log: FakeCanvasLog = { getContext: [], configures: [], unconfigures: 0, textures: [], puts: [] };
  let configured: GPUDevice | null = null;
  let kind: string | null = null;
  const gpuContext = {
    configure(c: { device: GPUDevice; format: GPUTextureFormat; alphaMode?: GPUCanvasAlphaMode }) {
      log.configures.push({ device: c.device, format: c.format, alphaMode: c.alphaMode });
      configured = c.device;
    },
    unconfigure() {
      log.unconfigures++;
      configured = null;
    },
    getCurrentTexture() {
      if (!configured) throw new Error('getCurrentTexture on an unconfigured context');
      const texture = { device: configured, width: canvas.width, height: canvas.height };
      log.textures.push(texture);
      return texture;
    },
  };
  const context2d = {
    createImageData(width: number, height: number) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData(image: { width: number; height: number; data: Uint8ClampedArray }) {
      log.puts.push({ data: new Uint8ClampedArray(image.data), width: image.width, height: image.height });
    },
  };
  const canvas: FakeCanvas = {
    width: 300,
    height: 150,
    get [Symbol.toStringTag]() {
      return 'OffscreenCanvas';
    },
    getContext(contextId: string) {
      log.getContext.push(contextId);
      if (kind !== null && kind !== contextId) return null;
      if (contextId === 'webgpu' && supports.webgpu !== false) {
        kind = contextId;
        return gpuContext;
      }
      if (contextId === '2d' && supports.twoD !== false) {
        kind = contextId;
        return context2d;
      }
      return null;
    },
  };
  return { canvas, log, asOffscreen: () => canvas as unknown as OffscreenCanvas };
}
