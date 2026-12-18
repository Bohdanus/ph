import { vi } from 'vitest';

/**
 * A fake WebGL2 context and `OffscreenCanvas` for the runner's lifecycle tests (PEWORK-1027): every
 * GL entry point the runner needs, with the failures a test can force (a lost context, error flags,
 * an incomplete framebuffer, a texture limit, a shader that does not compile, no vertex array), and
 * canvases whose `webglcontextlost` / `webglcontextrestored` listeners a test can fire. Every other
 * GL call is a no-op. `getExtension('WEBGL_lose_context').loseContext()` loses the context and is
 * counted, so a test can see a context given back.
 */

export const GL = {
  NO_ERROR: 0,
  INVALID_OPERATION: 0x0502,
  OUT_OF_MEMORY: 0x0505,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  MAX_TEXTURE_SIZE: 0x0d33,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
} as const;

export type FakeOptions = {
  lost: boolean;
  maxTextureSize: number;
  framebufferStatus: number;
  compiles: boolean;
  vertexArray: boolean;
  /** Error flags `getError` returns, oldest first; `NO_ERROR` once empty. */
  errors: number[];
  /** Runs at the first `drawArrays`, e.g. to lose the context or raise a flag mid-run. */
  onDraw: (() => void) | null;
  /** Raised as a flag when `readPixels` runs. */
  readPixelsError: number | null;
};

export function fakeGl(overrides: Partial<FakeOptions> = {}) {
  const options: FakeOptions = {
    lost: false,
    maxTextureSize: 8,
    framebufferStatus: GL.FRAMEBUFFER_COMPLETE,
    compiles: true,
    vertexArray: true,
    errors: [],
    onDraw: null,
    readPixelsError: null,
    ...overrides,
  };
  const calls = {
    createTexture: 0,
    deleteTexture: 0,
    createShader: 0,
    createVertexArray: 0,
    getError: 0,
    loseContext: 0,
  };
  const target = {
    ...GL,
    options,
    calls,
    isContextLost: () => options.lost,
    getParameter: (parameter: number) => (parameter === GL.MAX_TEXTURE_SIZE ? options.maxTextureSize : 0),
    getError: () => {
      calls.getError += 1;
      return options.errors.shift() ?? GL.NO_ERROR;
    },
    createVertexArray: () => {
      calls.createVertexArray += 1;
      return options.vertexArray ? { vao: calls.createVertexArray } : null;
    },
    createShader: () => {
      calls.createShader += 1;
      return { shader: calls.createShader };
    },
    getShaderParameter: () => options.compiles,
    getShaderInfoLog: () => 'forced compile failure',
    createProgram: () => ({}),
    getProgramParameter: () => true,
    createTexture: () => {
      calls.createTexture += 1;
      return { texture: calls.createTexture };
    },
    deleteTexture: () => {
      calls.deleteTexture += 1;
    },
    createFramebuffer: () => ({}),
    checkFramebufferStatus: () => options.framebufferStatus,
    getUniformLocation: () => ({}),
    drawArrays: () => {
      const once = options.onDraw;
      options.onDraw = null;
      once?.();
    },
    readPixels: () => {
      if (options.readPixelsError !== null) options.errors.push(options.readPixelsError);
    },
    /** A test replaces it to raise a flag at allocation time. */
    texImage2D: (): void => {},
    getExtension: (name: string) =>
      name === 'WEBGL_lose_context'
        ? {
            loseContext: () => {
              calls.loseContext += 1;
              options.lost = true;
            },
          }
        : null,
  };
  // Every other GL entry point is a no-op.
  return new Proxy(target, {
    get: (object, key) => (key in object ? object[key as keyof typeof object] : () => {}),
  }) as typeof target;
}

export type FakeGl = ReturnType<typeof fakeGl>;

/** An `OffscreenCanvas` whose contexts come from `next`, in order, and whose listeners can be fired. */
export function installCanvas(next: () => FakeGl | null | 'throw') {
  const canvases: FakeCanvas[] = [];
  class FakeCanvas {
    readonly listeners = new Map<string, Set<(event: Event) => void>>();
    getContextCalls = 0;
    constructor() {
      canvases.push(this);
    }
    getContext(kind: string) {
      this.getContextCalls += 1;
      if (kind !== 'webgl2') return null;
      const context = next();
      if (context === 'throw') throw new Error('WebGL is disabled');
      return context;
    }
    addEventListener(type: string, listener: (event: Event) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(listener);
    }
    removeEventListener(type: string, listener: (event: Event) => void) {
      this.listeners.get(type)?.delete(listener);
    }
    fire(type: 'webglcontextlost' | 'webglcontextrestored') {
      const event = { type, preventDefault: vi.fn() } as unknown as Event;
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
      return event;
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  return canvases;
}
