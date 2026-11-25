import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import '@testing-library/jest-dom';
import '@testing-library/jest-dom/vitest';

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  // vmThreads isolation: drain microtasks, clear timers, flush pending macrotasks
  // isolate: true resets per test file, not per test. Async operations (createImageBitmap,
  // timers, mocked rAF) leak across tests within the same VM thread.
  // Only run timer flush if fake timers were used.
  if (vi.isFakeTimers()) {
    await vi.runOnlyPendingTimersAsync();
    vi.clearAllTimers();
  }
  vi.clearAllMocks();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
});

if (!globalThis.requestAnimationFrame) {
  globalThis.requestAnimationFrame = (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 16) as unknown as number;
}

if (!globalThis.cancelAnimationFrame) {
  globalThis.cancelAnimationFrame = (id: number) => {
    clearTimeout(id);
  };
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom implements neither `window.matchMedia` nor media query evaluation.
//
// `useMediaQuery` treats an absent `matchMedia` as "no match", which is the desktop
// layout — the correct safe direction for a desktop-first app, since a missing primitive
// must never silently select the mobile shell. But it would also leave every responsive
// branch permanently unreachable from a test, and would hide a hook bug behind a stub
// that always answers false. Install an evaluator for the width forms this repo uses,
// driven by the live `window.innerWidth`.
const LENGTH_PATTERN = /^(-?[\d.]+)(px|rem|em)?$/;

function toPixels(value: string): number {
  const parsed = LENGTH_PATTERN.exec(value.trim());
  if (!parsed) return Number.NaN;
  const amount = Number(parsed[1]);
  if (!Number.isFinite(amount)) return Number.NaN;
  // jsdom has no user-configurable default font size, so a rem media feature is pinned to
  // the CSS initial value. Production pins these boundaries to px in `src/index.scss`
  // precisely so this approximation is never load-bearing.
  return parsed[2] === 'rem' || parsed[2] === 'em' ? amount * 16 : amount;
}

function termMatches(term: string, width: number): boolean {
  const range = /\(\s*(min-width|max-width|width|height)\s*(<=|>=|<|>|=)\s*([^)]+?)\s*\)/.exec(term);
  if (range) {
    const [, feature, operator, rawValue] = range;
    const target = toPixels(rawValue);
    if (!Number.isFinite(target)) return false;
    // jsdom's viewport is not resized by the suite, so a height feature always matches;
    // asserting on it would pin the stub rather than the code.
    if (feature === 'height') return true;
    switch (operator) {
      case '<':
        return width < target;
      case '<=':
        return width <= target;
      case '>':
        return width > target;
      case '>=':
        return width >= target;
      default:
        return width === target;
    }
  }

  const legacy = /\(\s*(min-width|max-width)\s*:\s*([^)]+?)\s*\)/.exec(term);
  if (legacy) {
    const [, kind, rawValue] = legacy;
    const target = toPixels(rawValue);
    if (!Number.isFinite(target)) return false;
    return kind === 'min-width' ? width >= target : width <= target;
  }

  return false;
}

function evaluateQuery(query: string, width: number): boolean {
  const trimmed = query.trim();
  if (/^not\s+/i.test(trimmed)) return !evaluateQuery(trimmed.replace(/^not\s+/i, ''), width);
  return trimmed
    .split(/\s+and\s+/i)
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => termMatches(part, width));
}

/**
 * A listener as the DOM types it (`EventListenerOrEventListenerObject`) and as this module
 * calls it (a function taking the event). `never` is the only parameter type both accept,
 * because `MediaQueryListEvent` is assignable to `Event` but not the reverse.
 */
type AnyListener = (event: never) => void;

interface TrackedQuery {
  media: string;
  listeners: Set<AnyListener>;
  last: boolean;
}

const trackedQueries: TrackedQuery[] = [];

if (!globalThis.matchMedia) {
  globalThis.matchMedia = (query: string): MediaQueryList => {
    // Seed `last` with the query's actual value. Starting it at `false` swallows the first
    // notification for any list created while the query already matches: a `useMediaQuery`
    // that mounted inside the tablet band would never be told it had left it.
    const entry: TrackedQuery = {
      media: query,
      listeners: new Set(),
      last: evaluateQuery(query, window.innerWidth),
    };
    trackedQueries.push(entry);

    const list = {
      get matches() {
        return evaluateQuery(query, window.innerWidth);
      },
      media: query,
      onchange: null,
      addEventListener: ((_type: string, listener: AnyListener) => {
        entry.listeners.add(listener);
      }) as MediaQueryList['addEventListener'],
      removeEventListener: ((_type: string, listener: AnyListener) => {
        entry.listeners.delete(listener);
      }) as MediaQueryList['removeEventListener'],
      addListener: ((listener: AnyListener) => {
        entry.listeners.add(listener);
      }) as MediaQueryList['addListener'],
      removeListener: ((listener: AnyListener) => {
        entry.listeners.delete(listener);
      }) as MediaQueryList['removeListener'],
      dispatchEvent: () => true,
    };

    return list as unknown as MediaQueryList;
  };
}

/**
 * Resize the simulated viewport and deliver the `change` event every live
 * `MediaQueryList` owes its listeners.
 *
 * A test that only assigns `window.innerWidth` leaves every already-subscribed
 * `useMediaQuery` holding its previous answer, so the hook never re-renders and the test
 * asserts nothing. This is the one place that resolves the whole "set the width, then
 * flush" sequence, so individual tests do not each reinvent it.
 */
export function setViewportWidth(width: number, height = window.innerHeight): void {
  window.innerWidth = width;
  window.innerHeight = height;

  for (const entry of trackedQueries) {
    const next = evaluateQuery(entry.media, window.innerWidth);
    if (next === entry.last) continue;
    entry.last = next;
    const event = { matches: next, media: entry.media } as MediaQueryListEvent;
    for (const listener of entry.listeners) {
      (listener as (value: MediaQueryListEvent) => void)(event);
    }
  }
}

if (!globalThis.Path2D) {
  globalThis.Path2D = vi.fn().mockImplementation(function MockPath2D() {
    return {
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      bezierCurveTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      arcTo: vi.fn(),
      ellipse: vi.fn(),
      rect: vi.fn(),
      roundRect: vi.fn(),
      addPath: vi.fn(),
    };
  }) as unknown as typeof Path2D;
}

if (!globalThis.OffscreenCanvas) {
  globalThis.OffscreenCanvas = class MockOffscreenCanvas {
    width = 0;
    height = 0;
    private context: OffscreenCanvasRenderingContext2D | null = null;
    constructor(width: number, height: number) {
      this.width = Math.max(1, Math.ceil(width));
      this.height = Math.max(1, Math.ceil(height));
    }
    getContext() {
      if (!this.context) {
        this.context = createMockCanvasContext(this) as unknown as OffscreenCanvasRenderingContext2D;
      }
      return this.context;
    }
    resize(width: number, height: number) {
      this.width = Math.max(1, Math.ceil(width));
      this.height = Math.max(1, Math.ceil(height));
    }
    convertToBlob() {
      return Promise.resolve(new Blob([]));
    }
    transferToImageBitmap() {
      return {
        width: this.width,
        height: this.height,
        close: vi.fn(),
      } as unknown as ImageBitmap;
    }
  } as unknown as typeof OffscreenCanvas;
}

if (!globalThis.createImageBitmap) {
  globalThis.createImageBitmap = vi.fn(async (source: CanvasImageSource) => {
    if (source instanceof OffscreenCanvas) {
      return {
        width: source.width,
        height: source.height,
        close: vi.fn(),
      } as unknown as ImageBitmap;
    }
    if (source instanceof HTMLCanvasElement) {
      return {
        width: source.width,
        height: source.height,
        close: vi.fn(),
      } as unknown as ImageBitmap;
    }
    return {
      width: 100,
      height: 100,
      close: vi.fn(),
    } as unknown as ImageBitmap;
  }) as typeof createImageBitmap;
}

if (!globalThis.URL.createObjectURL) {
  const originalURL = globalThis.URL;
  globalThis.URL = Object.assign(class extends originalURL {}, {
    createObjectURL: vi.fn(() => 'blob:mock-url'),
    revokeObjectURL: vi.fn(() => {}),
  }) as typeof URL;
}

if (!globalThis.ImageData) {
  globalThis.ImageData = class MockImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    colorSpace: 'srgb';
    constructor(data: Uint8ClampedArray, width: number, height?: number) {
      this.data = data;
      this.width = width;
      this.height = height ?? data.length / (width * 4);
      this.colorSpace = 'srgb';
    }
  } as unknown as typeof ImageData;
}

export function createMockCanvasContext(canvas?: { width: number; height: number }): CanvasRenderingContext2D {
  return {
    canvas: canvas ?? { width: 0, height: 0 },
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    rect: vi.fn(),
    roundRect: vi.fn(),
    arcTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    strokeText: vi.fn(),
    measureText: vi.fn(() => ({ width: 0 })),
    arc: vi.fn(),
    ellipse: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    reset: vi.fn(),
    setLineDash: vi.fn(),
    getLineDash: vi.fn(() => [] as number[]),
    drawImage: vi.fn(),
    putImageData: vi.fn(),
    clip: vi.fn(),
    isPointInPath: vi.fn(() => false),
    isPointInStroke: vi.fn(() => false),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    createConicGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    createPattern: vi.fn(() => null),
    createImageData: vi.fn((width: number, height: number) => ({
      data: new Uint8ClampedArray(Math.max(0, width) * Math.max(0, height) * 4),
      width,
      height,
      colorSpace: 'srgb',
    })),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    transform: vi.fn(),
    setTransform: vi.fn(),
    resetTransform: vi.fn(),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    direction: 'inherit',
    imageSmoothingEnabled: true,
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    // A real data property, not a getter that always returns ''. A getter makes
    // `ctx.filter = 'blur(4px)'` unobservable, so every assertion about filter
    // application through this mock was asserting nothing.
    filter: '',
  } as unknown as CanvasRenderingContext2D;
}

/**
 * Opt-in pixel-capable context.
 *
 * The globally installed context deliberately has NO `getImageData`/`putImageData`,
 * because production code guards on `typeof ctx.getImageData === 'function'` to detect
 * a reduced canvas environment. Adding read-back to the global mock would silently
 * flip every rasterization test onto the other branch. Tests that need real read-back
 * must opt in here (or use `makeMockCtx` from `@/__tests__/canvas-mock`).
 */
export function createPixelCanvasContext(canvas?: { width: number; height: number }): CanvasRenderingContext2D {
  const base = createMockCanvasContext(canvas) as unknown as Record<string, unknown>;
  return {
    ...base,
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
      data: new Uint8ClampedArray(Math.max(0, width) * Math.max(0, height) * 4),
      width,
      height,
      colorSpace: 'srgb',
    })),
    putImageData: vi.fn(),
    createImageData: vi.fn((width: number, height: number) => ({
      data: new Uint8ClampedArray(Math.max(0, width) * Math.max(0, height) * 4),
      width,
      height,
      colorSpace: 'srgb',
    })),
  } as unknown as CanvasRenderingContext2D;
}

const installCanvasContextStub = () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext(this: HTMLCanvasElement) {
    return createMockCanvasContext(this) as unknown as CanvasRenderingContext2D;
  });
};

installCanvasContextStub();

/**
 * Mock WebGL filter renderer for tests.
 * Provides a minimal implementation that satisfies the FilterPipeline interface
 * without requiring actual WebGL context.
 */
class MockWebGLFilterRenderer {
  useFloatTextures = false;
  private texturePool = new Map<string, { width: number; height: number; format: number }[]>();

  // WebGL context mock - deduplicated constants
  gl = {
    // Constants
    RGBA: 0x1908,
    RGBA16F: 0x881a,
    HALF_FLOAT: 0x140b,
    UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_3D: 0x806f,
    RGB: 0x1907,
    RGB16F: 0x881b,
    RED: 0x1903,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,
    UNSIGNED_SHORT: 0x1403,
    FLOAT: 0x1406,
    STATIC_DRAW: 0x88e4,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    VERTEX_ATTRIB_ARRAY_ENABLED: 0x8622,

    // Methods
    bindTexture: vi.fn(),
    texImage2D: vi.fn(),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    checkFramebufferStatus: vi.fn(() => 0x8cd5),
    viewport: vi.fn(),
    useProgram: vi.fn(),
    activeTexture: vi.fn(),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform1fv: vi.fn(),
    uniform2fv: vi.fn(),
    uniform3fv: vi.fn(),
    uniform4fv: vi.fn(),
    drawElements: vi.fn(),
    clear: vi.fn(),
    clearColor: vi.fn(),
    readPixels: vi.fn(),
    texParameteri: vi.fn(),
    texParameterf: vi.fn(),
    generateMipmap: vi.fn(),
    createTexture: vi.fn(() => ({ mock: true })),
    createFramebuffer: vi.fn(() => ({ mock: true })),
    createBuffer: vi.fn(() => ({ mock: true })),
    createVertexArray: vi.fn(() => ({ mock: true })),
    bindVertexArray: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    createShader: vi.fn(() => ({ mock: true })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ''),
    createProgram: vi.fn(() => ({ mock: true })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ''),
    getUniformLocation: vi.fn(() => ({ mock: true })),
    deleteProgram: vi.fn(),
    deleteShader: vi.fn(),
    deleteTexture: vi.fn(),
    deleteFramebuffer: vi.fn(),
    deleteBuffer: vi.fn(),
    deleteVertexArray: vi.fn(),
  };

  setUseFloatTextures(value: boolean): void {
    this.useFloatTextures = value;
  }

  getTexturePool() {
    return {
      acquire: (_width: number, _height: number, _format: number) => ({ mock: true }),
      release: (_texture: any, _width: number, _height: number, _format: number) => {},
      clear: () => {
        this.texturePool.clear();
      },
    };
  }

  getShaderProgram(_key: string): WebGLProgram | null {
    return null;
  }

  getUniformLocation(_program: WebGLProgram | null, _name: string): WebGLUniformLocation | null {
    return null;
  }

  drawFullScreenQuad(): void {}

  createTexture(width: number, height: number, format: number = 0x1908, type: number = 0x1401): any {
    return { width, height, format, type };
  }

  createFloatTexture(width: number, height: number, internalFormat: number = 0x881a): any {
    return { width, height, internalFormat };
  }

  createFramebuffer(texture: any): any {
    return { texture };
  }

  renderFilter(
    _node: any,
    _sourceTexture: any,
    _targetTexture: any | null,
    width: number,
    height: number,
    _textureMap?: Map<string, any>
  ): any {
    return { width, height, mock: true };
  }

  isAIFilter(_type: string): boolean {
    return false;
  }

  destroy(): void {}
}

// Install mock WebGL filter renderer globally for tests
if (typeof globalThis !== 'undefined') {
  (globalThis as any).__filterRenderer = new MockWebGLFilterRenderer();
}

// Also expose WebGL constants on globalThis for any code that expects them
if (typeof globalThis !== 'undefined') {
  const mockRenderer = (globalThis as any).__filterRenderer;
  Object.assign(globalThis, {
    WebGL2RenderingContext: {
      RGBA: mockRenderer.gl.RGBA,
      RGBA16F: mockRenderer.gl.RGBA16F,
      HALF_FLOAT: mockRenderer.gl.HALF_FLOAT,
      UNSIGNED_BYTE: mockRenderer.gl.UNSIGNED_BYTE,
      FRAMEBUFFER: mockRenderer.gl.FRAMEBUFFER,
      COLOR_ATTACHMENT0: mockRenderer.gl.COLOR_ATTACHMENT0,
      TEXTURE_2D: mockRenderer.gl.TEXTURE_2D,
      TEXTURE_3D: mockRenderer.gl.TEXTURE_3D,
      RGB: mockRenderer.gl.RGB,
      RGB16F: mockRenderer.gl.RGB16F,
      RED: mockRenderer.gl.RED,
      CLAMP_TO_EDGE: mockRenderer.gl.CLAMP_TO_EDGE,
      LINEAR: mockRenderer.gl.LINEAR,
      LINEAR_MIPMAP_LINEAR: mockRenderer.gl.LINEAR_MIPMAP_LINEAR,
      TEXTURE_MIN_FILTER: mockRenderer.gl.TEXTURE_MIN_FILTER,
      TEXTURE_MAG_FILTER: mockRenderer.gl.TEXTURE_MAG_FILTER,
      TEXTURE_WRAP_S: mockRenderer.gl.TEXTURE_WRAP_S,
      TEXTURE_WRAP_T: mockRenderer.gl.TEXTURE_WRAP_T,
      TEXTURE_WRAP_R: mockRenderer.gl.TEXTURE_WRAP_R,
      FRAMEBUFFER_COMPLETE: mockRenderer.gl.FRAMEBUFFER_COMPLETE,
      COLOR_BUFFER_BIT: mockRenderer.gl.COLOR_BUFFER_BIT,
      TRIANGLES: mockRenderer.gl.TRIANGLES,
      UNSIGNED_SHORT: mockRenderer.gl.UNSIGNED_SHORT,
      FLOAT: mockRenderer.gl.FLOAT,
      STATIC_DRAW: mockRenderer.gl.STATIC_DRAW,
      ARRAY_BUFFER: mockRenderer.gl.ARRAY_BUFFER,
      ELEMENT_ARRAY_BUFFER: mockRenderer.gl.ELEMENT_ARRAY_BUFFER,
      VERTEX_SHADER: mockRenderer.gl.VERTEX_SHADER,
      FRAGMENT_SHADER: mockRenderer.gl.FRAGMENT_SHADER,
      COMPILE_STATUS: mockRenderer.gl.COMPILE_STATUS,
      LINK_STATUS: mockRenderer.gl.LINK_STATUS,
      VERTEX_ATTRIB_ARRAY_ENABLED: mockRenderer.gl.VERTEX_ATTRIB_ARRAY_ENABLED,
    },
  });
}

beforeEach(() => {
  installCanvasContextStub();
});
