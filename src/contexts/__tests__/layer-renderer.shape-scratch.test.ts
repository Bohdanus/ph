import { afterEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';

/**
 * A retained shape is drawn sharp through temporary surfaces: one to render into, and two more to check that a cached
 * bitmap holds the shape and nothing else. Each is the renderer's own and is given back, and giving one back never
 * decides the outcome: a surface that refuses a resize must not strand its other dimension or the other surface, nor
 * replace the picture or the fallback with its own error.
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Dimension = 'width' | 'height';
/** Which assignment a surface refuses: the given dimension, set to zero (a release) or to a size. */
type Refusal = { surface: number; dimension: Dimension; when: 'release' | 'size' };

function surface(index: number, size: [number, number], refusals: Refusal[], context: boolean) {
  const dimensions: Record<Dimension, number> = { width: size[0], height: size[1] };
  const ctx = makeMockCtx();
  Object.assign(ctx, {
    getImageData: (_x: number, _y: number, width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
    }),
  });
  const made = { ctx, getContext: () => (context ? ctx : null) } as unknown as HTMLCanvasElement & {
    ctx: typeof ctx;
  };
  for (const dimension of ['width', 'height'] as const) {
    Object.defineProperty(made, dimension, {
      get: () => dimensions[dimension],
      set: (value: number) => {
        const when = value === 0 ? 'release' : 'size';
        if (refusals.some((r) => r.surface === index && r.dimension === dimension && r.when === when)) {
          throw new Error(`surface ${index} refused ${dimension}`);
        }
        dimensions[dimension] = value;
      },
    });
  }
  return made;
}

/** Stubs both surface factories; `made` lists every surface in the order it was created. */
function installSurfaces(options: { refusals?: Refusal[]; offscreenWithoutContext?: boolean } = {}) {
  const made: ReturnType<typeof surface>[] = [];
  const refusals = options.refusals ?? [];
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(width: number, height: number) {
        const created = surface(made.length, [width, height], refusals, !options.offscreenWithoutContext);
        made.push(created);
        return created;
      }
    }
  );
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    if (tag !== 'canvas') return createElement(tag);
    const created = surface(made.length, [300, 150], refusals, true);
    made.push(created);
    return created;
  });
  return made;
}

const sizes = (made: { width: number; height: number }[]) => made.map((one) => [one.width, one.height]);

const position = { x: 4, y: 6, width: 100, height: 50 };

function shapeLayer(cache: Partial<Pick<Layer, 'bitmap' | 'tmpCanvas'>>): Layer {
  return {
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    operations: [],
    source: {
      kind: 'tool',
      pos: position,
      args: {
        toolName: 'shape',
        figure: 'rectangle',
        alpha: 1,
        color: '#000000',
        backgroundColor: null,
        lineWidth: 2,
        start: { x: 0, y: 0 },
        end: { x: 100, y: 50 },
      },
    },
    ...cache,
  } as Layer;
}

const tmpCanvas = () => ({ width: 100, height: 50 }) as OffscreenCanvas;
/** An `ImageBitmap` stand-in: frozen, so any write to the borrowed raster would throw. */
const cachedBitmap = () => Object.freeze({ width: 100, height: 50, close() {} }) as unknown as ImageBitmap;

describe('the sharp shape surface', () => {
  it('is given back after the shape is drawn', () => {
    const made = installSurfaces();
    const ctx = makeMockCtx();

    expect(drawLayerSource(ctx, shapeLayer({ tmpCanvas: tmpCanvas() }))).toBe(true);

    expect(ctx.drawImage).toHaveBeenCalledExactlyOnceWith(made[0], 4, 6, 100, 50);
    expect(sizes(made)).toEqual([[0, 0]]);
  });

  it.each(['width', 'height'] as const)('keeps the drawn shape when its %s cannot be released', (dimension) => {
    const made = installSurfaces({ refusals: [{ surface: 0, dimension, when: 'release' }] });
    const ctx = makeMockCtx();

    expect(drawLayerSource(ctx, shapeLayer({ tmpCanvas: tmpCanvas() }))).toBe(true);

    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(dimension === 'width' ? made[0]!.height : made[0]!.width).toBe(0);
  });

  it('keeps the cached fallback when the shape fails to draw and the surface cannot be released', () => {
    const made = installSurfaces({ refusals: [{ surface: 0, dimension: 'width', when: 'release' }] });
    const ctx = makeMockCtx();
    const cache = tmpCanvas();
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          const created = surface(
            made.length,
            [width, height],
            [{ surface: 0, dimension: 'width', when: 'release' }],
            true
          );
          vi.mocked(created.ctx.strokeRect).mockImplementation(() => {
            throw new Error('draw refused');
          });
          made.push(created);
          return created;
        }
      }
    );

    expect(drawLayerSource(ctx, shapeLayer({ tmpCanvas: cache }))).toBe(true);

    expect(ctx.drawImage).toHaveBeenCalledExactlyOnceWith(cache, 4, 6, 100, 50);
    expect(made[0]!.height).toBe(0);
  });

  it('gives back a fallback canvas that takes a width and then refuses its height', () => {
    // The first surface has no context, so a DOM canvas (the second) stands in for it.
    const made = installSurfaces({
      offscreenWithoutContext: true,
      refusals: [{ surface: 1, dimension: 'height', when: 'size' }],
    });
    const ctx = makeMockCtx();
    const cache = tmpCanvas();

    expect(drawLayerSource(ctx, shapeLayer({ tmpCanvas: cache }))).toBe(true);

    expect(ctx.drawImage).toHaveBeenCalledExactlyOnceWith(cache, 4, 6, 100, 50);
    expect(made).toHaveLength(2);
    expect([made[0]!.width, made[0]!.height, made[1]!.width]).toEqual([0, 0, 0]);
  });
});

describe('the two surfaces that check a cached shape bitmap', () => {
  it('are given back with the render surface, leaving the bitmap alone', () => {
    const made = installSurfaces();
    const ctx = makeMockCtx();

    expect(drawLayerSource(ctx, shapeLayer({ bitmap: cachedBitmap() }))).toBe(true);

    expect(sizes(made)).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  });

  it.each(['width', 'height'] as const)('are both given back when the first refuses its %s', (dimension) => {
    const made = installSurfaces({ refusals: [{ surface: 0, dimension, when: 'release' }] });
    const ctx = makeMockCtx();

    expect(drawLayerSource(ctx, shapeLayer({ bitmap: cachedBitmap() }))).toBe(true);

    expect(dimension === 'width' ? made[0]!.height : made[0]!.width).toBe(0);
    expect(sizes(made.slice(1))).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });
});
