import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { filter, getLastFilterBackend, type FilterToolArgs } from '../filter.ts';
import { resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';

/** Same read-back canvas as `curves.test.ts`; `webgl2` is refused, as on a device without it. */
class PixelOffscreenCanvas {
  static seed = new Uint8ClampedArray();
  static instances: PixelOffscreenCanvas[] = [];
  static webgl2: unknown = null;

  buffer: Uint8ClampedArray;
  readonly ctx = {
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: this.buffer.slice(), width: this.width, height: this.height })),
    putImageData: vi.fn((imageData: { data: Uint8ClampedArray }) => this.buffer.set(imageData.data)),
  };
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = PixelOffscreenCanvas.seed.slice();
    PixelOffscreenCanvas.instances.push(this);
  }

  getContext(kind: string) {
    if (kind === 'webgl2') return PixelOffscreenCanvas.webgl2;
    return PixelOffscreenCanvas.instances[0] === this ? this.ctx : null;
  }
}

const invertStack: FilterStack = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] };

describe('filter processor', () => {
  const size = { width: 2, height: 1 };
  const bitmap = createMockImageBitmap(size.width, size.height) as unknown as BitmapSource;
  const bufferOf = (result: unknown) => [...(result as PixelOffscreenCanvas).buffer];

  beforeEach(() => {
    PixelOffscreenCanvas.seed = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0]);
    PixelOffscreenCanvas.instances = [];
    PixelOffscreenCanvas.webgl2 = null;
    resetWebGL2FilterRunnerForTests();
    vi.stubGlobal('OffscreenCanvas', PixelOffscreenCanvas as unknown as typeof OffscreenCanvas);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetWebGL2FilterRunnerForTests();
  });

  it('is synchronous and returns a tuple, as every caller destructures (F01)', () => {
    const result = filter({ size, bitmap })({ toolName: 'filter', stack: invertStack } satisfies FilterToolArgs);
    expect(Array.isArray(result)).toBe(true);
    expect(result).not.toBeInstanceOf(Promise);
  });

  it('inverts colour and keeps alpha, including fully transparent pixels, on the CPU without WebGL2', () => {
    const [result] = filter({ size, bitmap })({ toolName: 'filter', stack: invertStack } satisfies FilterToolArgs);
    expect(bufferOf(result)).toEqual([245, 155, 55, 255, 255, 0, 127, 0]);
    expect(getLastFilterBackend()).toBe('cpu');
  });

  it('leaves pixels alone for an empty or fully hidden stack', () => {
    const [empty] = filter({ size, bitmap })({ toolName: 'filter', stack: { version: 1, filters: [] } });
    expect(bufferOf(empty)).toEqual([10, 100, 200, 255, 0, 255, 128, 0]);

    PixelOffscreenCanvas.instances = [];
    const [hidden] = filter({ size, bitmap })({
      toolName: 'filter',
      stack: { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: false }] },
    });
    expect(bufferOf(hidden)).toEqual([10, 100, 200, 255, 0, 255, 128, 0]);
  });

  it('ignores an unavailable filter smuggled into stored args', () => {
    const [result] = filter({ size, bitmap })({
      toolName: 'filter',
      stack: { version: 1, filters: [{ id: 'b', type: 'blur.gaussian', enabled: true }] },
    } as never);
    expect(bufferOf(result)).toEqual([10, 100, 200, 255, 0, 255, 128, 0]);
  });

  it('falls back to the CPU reference, not the unfiltered input, when the GPU program fails', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A context whose shaders never compile.
    PixelOffscreenCanvas.webgl2 = new Proxy(
      {
        isContextLost: () => false,
        createVertexArray: () => ({}),
        createShader: () => ({}),
        getShaderParameter: () => false,
        getShaderInfoLog: () => 'forced failure',
        getParameter: () => 16384,
      },
      {
        get: (target, key) =>
          key in target
            ? target[key as keyof typeof target]
            : typeof key === 'string' && /^[A-Z_0-9]+$/.test(key)
              ? 1
              : () => {},
      }
    );

    const [result] = filter({ size, bitmap })({ toolName: 'filter', stack: invertStack } satisfies FilterToolArgs);
    expect(bufferOf(result)).toEqual([245, 155, 55, 255, 255, 0, 127, 0]);
    expect(getLastFilterBackend()).toBe('cpu');
    expect(String(error.mock.calls[0]?.[1])).toContain('forced failure');
  });
});
