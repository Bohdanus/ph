import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathPixelCanvas, stubPathPixelCanvas } from '../../__tests__/fixtures/pathPixelCanvas.ts';
import type { BitmapSource, Pos } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';

const mapped = vi.hoisted(() => vi.fn());

vi.mock('../affine-transform.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../affine-transform.ts')>();
  return {
    ...actual,
    // Counts the mappings the hit test asks for. `isPointInLayer` makes one of its own inside the real module.
    isPointInLayer: (...args: Parameters<typeof actual.isPointInLayer>) => {
      mapped();
      return actual.isPointInLayer(...args);
    },
    worldPointToLayerLocal: (...args: Parameters<typeof actual.worldPointToLayerLocal>) => {
      mapped();
      return actual.worldPointToLayerLocal(...args);
    },
  };
});

let getLayerIdByPixel: typeof import('../layer-pixel-hit.ts').getLayerIdByPixel;

/** A raster that is opaque only where `opaque` says so, in raster pixels. */
function raster(width: number, height: number, opaque: (x: number, y: number) => boolean): BitmapSource {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) if (opaque(x, y)) pixels[(y * width + x) * 4 + 3] = 255;
  return { width, height, pixels } as unknown as BitmapSource;
}
const solid = (width: number, height: number) => raster(width, height, () => true);

function layer(id: string, order: number, pos: Pos, bitmap: BitmapSource | null, patch: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    ...patch,
  };
}
const pick = (x: number, y: number, ...layers: Layer[]) =>
  getLayerIdByPixel(Object.fromEntries(layers.map((item) => [item.id, item])), { x, y });

const BOX = { x: 10, y: 20, width: 10, height: 10 };
const leftHalf = (scale = 1) => raster(10 * scale, 10 * scale, (x) => x < 5 * scale);

beforeEach(async () => {
  // The probe surface is kept for the module's life, so each test starts with its own.
  vi.resetModules();
  stubPathPixelCanvas();
  ({ getLayerIdByPixel } = await import('../layer-pixel-hit.ts'));
});
afterEach(() => vi.unstubAllGlobals());

describe('getLayerIdByPixel', () => {
  it('picks the topmost layer with a pixel and clicks through transparent ones', () => {
    const low = layer('low', 1, BOX, solid(10, 10));
    const top = layer('top', 2, BOX, leftHalf());
    expect(pick(12, 25, low, top)).toBe('top');
    expect(pick(17, 25, low, top)).toBe('low');
    expect(pick(17, 25, top)).toBeNull();
    expect(pick(5, 25, low, top)).toBeNull();
  });

  it.each([0.5, 2, 3])('reads a raster backed at %sx at the same document points', (scale) => {
    const top = layer('top', 1, BOX, leftHalf(scale));
    expect(pick(14, 25, top)).toBe('top');
    expect(pick(16, 25, top)).toBeNull();
  });

  it('reads the last pixel on the far edge the rectangle test includes', () => {
    expect(pick(20, 30, layer('a', 1, BOX, solid(10, 10)))).toBe('a');
  });

  it('maps a point inside the layer once, not again to read its pixel', () => {
    mapped.mockClear();
    expect(pick(12, 25, layer('a', 1, BOX, solid(10, 10)))).toBe('a');
    expect(mapped).toHaveBeenCalledTimes(1);
  });

  it('control: maps a point outside the layer once', () => {
    mapped.mockClear();
    expect(pick(40, 25, layer('a', 1, BOX, solid(10, 10)))).toBeNull();
    expect(mapped).toHaveBeenCalledTimes(1);
  });

  it('follows a retained transform', () => {
    // Mirrored in its own box: the opaque half is now on the right.
    const operations = [
      {
        id: 'mirror',
        kind: 'affine-transform' as const,
        enabled: true,
        transform: { a: -1, b: 0, c: 0, d: 1, e: 10, f: 0 },
      },
    ];
    const mirrored = layer('m', 1, BOX, leftHalf(), { operations });
    expect(pick(12, 25, mirrored)).toBeNull();
    expect(pick(18, 25, mirrored)).toBe('m');
  });

  it('reads a baked presentation at its own bounds, without its operations again', () => {
    const baked = layer('b', 1, BOX, null, {
      tmpCanvas: raster(20, 10, (x) => x >= 10),
      presentationBounds: { x: 0, y: 0, width: 20, height: 10 },
      operations: [
        { id: 't', kind: 'affine-transform', enabled: true, transform: { a: 2, b: 0, c: 0, d: 1, e: -10, f: -20 } },
      ],
    });
    expect(pick(15, 5, baked)).toBe('b');
    expect(pick(5, 5, baked)).toBeNull();
  });

  it('prefers the rendered raster to the committed one', () => {
    expect(pick(17, 25, layer('a', 1, BOX, solid(10, 10), { tmpCanvas: leftHalf() }))).toBeNull();
  });

  it('ignores hidden and fully transparent layers and never answers with the Background', () => {
    const low = layer('low', 1, BOX, solid(10, 10));
    for (const patch of [{ visible: false }, { opacity: 0 }, { fillOpacity: 0 }])
      expect(pick(12, 25, low, layer('top', 2, BOX, solid(10, 10), patch))).toBe('low');
    expect(pick(12, 25, layer('bg', 0, BOX, solid(10, 10), { isBedrock: true }))).toBeNull();
    expect(pick(12, 25, layer('locked', 1, BOX, solid(10, 10), { locked: true }))).toBe('locked');
  });

  it('answers without a raster: nothing for a pixel layer, the box for text and shapes', () => {
    expect(pick(12, 25, layer('blank', 1, BOX, null))).toBeNull();
    const source = { kind: 'tool', args: { toolName: 'rectangle' } } as unknown as Layer['source'];
    expect(pick(12, 25, layer('shape', 1, BOX, null, { source }))).toBe('shape');
  });

  it('does not throw on unusable geometry and still reaches the layer below', () => {
    const low = layer('low', 1, BOX, solid(10, 10));
    const broken: Partial<Layer>[] = [
      { pos: { x: NaN, y: 0, width: 10, height: 10 } },
      { pos: { x: 10, y: 20, width: 0, height: 10 } },
      { pos: undefined as unknown as Pos },
      { operations: null as unknown as Layer['operations'], presentationBounds: { ...BOX, width: NaN } },
      {
        operations: [
          { id: 's', kind: 'affine-transform', enabled: true, transform: { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 } },
        ],
      },
    ];
    for (const patch of broken) expect(pick(12, 25, low, layer('top', 2, BOX, solid(10, 10), patch))).toBe('low');
  });

  it('falls back to the box when pixels cannot be read', () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    expect(pick(17, 25, layer('a', 1, BOX, leftHalf()))).toBe('a');
  });

  it('reuses one 1x1 surface', () => {
    PathPixelCanvas.constructed = [];
    for (let x = 10; x < 20; x += 1) pick(x, 25, layer('a', 1, BOX, leftHalf()));
    expect(PathPixelCanvas.constructed.map(({ width, height }) => [width, height])).toEqual([[1, 1]]);
  });
});
