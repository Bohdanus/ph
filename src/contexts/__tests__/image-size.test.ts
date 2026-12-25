import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { imageSizeBlocker, imageSizeRefusal, resizeLayers, scaleLayerPos } from '../image-size.ts';
import type { Layer, LayersRecord, LayerSource } from '../layer-types.ts';
import { bitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { MAX_PSD_PIXELS } from '../../util/raster-limits.ts';

const FRAME = { x: 0, y: 0, width: 7, height: 5 };

/** Every pixel is different, and alpha runs over its whole range, 0 included. */
function asymmetric(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([index + 1, 200 - index, (index * 7) % 256, (index * 36) % 256], index * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as unknown as ImageData;
}

function layerOf(id: string, pos: Layer['pos'], extra: Partial<Layer> = {}): Layer {
  return {
    id,
    name: `Layer ${id}`,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: bitmapFrom(asymmetric(pos.width, pos.height)),
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos,
    presentationBounds: null,
    operations: [],
    ...extra,
  };
}

const record = (...layers: Layer[]): LayersRecord => Object.fromEntries(layers.map((layer) => [layer.id, layer]));
const shapeSource = (toolName: 'shape' | 'text'): LayerSource => ({
  kind: 'tool',
  args: { ...defaultSettings[toolName], toolName } as never,
  pos: { ...FRAME },
});

beforeEach(() => stubPixelOffscreenCanvas());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('scaleLayerPos', () => {
  it.each([
    ['up', { width: 14, height: 10 }, { x: 4, y: 2, width: 6, height: 4 }, { x: -6, y: 6, width: 10, height: 8 }],
    ['down', { width: 3, height: 2 }, { x: 1, y: 0, width: 1, height: 1 }, { x: -1, y: 1, width: 2, height: 2 }],
  ])('scales an inner and an off-frame layer %s', (_label, size, inner, offFrame) => {
    const next = { ...FRAME, ...size };
    expect(scaleLayerPos({ x: 2, y: 1, width: 3, height: 2 }, FRAME, next)).toEqual(inner);
    expect(scaleLayerPos({ x: -3, y: 3, width: 5, height: 4 }, FRAME, next)).toEqual(offFrame);
  });

  it('scales about the frame origin, and maps a layer that fills the frame onto the new frame exactly', () => {
    const frame = { x: -5, y: 9, width: 7, height: 5 };
    const next = { ...frame, width: 3, height: 2 };
    expect(scaleLayerPos(frame, frame, next)).toEqual(next);
    expect(scaleLayerPos({ x: 2, y: 9, width: 7, height: 5 }, frame, next)).toEqual({
      x: -2,
      y: 9,
      width: 3,
      height: 2,
    });
  });

  it('keeps layers that touch touching, and never lets one vanish', () => {
    const next = { ...FRAME, width: 3 };
    const left = scaleLayerPos({ x: 0, y: 0, width: 4, height: 5 }, FRAME, next);
    const right = scaleLayerPos({ x: 4, y: 0, width: 3, height: 5 }, FRAME, next);
    expect(left.x + left.width).toBe(right.x);
    expect(scaleLayerPos({ x: 0, y: 0, width: 1, height: 5 }, FRAME, next).width).toBe(1);
  });
});

describe('resizeLayers', () => {
  it.each([
    [14, 10],
    [3, 2],
  ])('resamples every pixel of a 7x5 raster to %i x %i, alpha included', (width, height) => {
    const source = asymmetric(7, 5);
    const layer = layerOf('a', { ...FRAME }, { bitmap: bitmapFrom(source) });
    const resized = resizeLayers(record(layer), FRAME, { ...FRAME, width, height }, 'nearest').a!;
    const pixels = readPixelSource(resized.tmpCanvas)!;
    expect([pixels.width, pixels.height]).toEqual([width, height]);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const from = (Math.floor(((y + 0.5) * 5) / height) * 7 + Math.floor(((x + 0.5) * 7) / width)) * 4;
        const expected = source.data[from + 3] === 0 ? [0, 0, 0, 0] : [...source.data.slice(from, from + 4)];
        const at = (y * width + x) * 4;
        expect([...pixels.data.slice(at, at + 4)], `${x},${y}`).toEqual(expected);
      }
    }
  });

  it('keeps everything about a layer but its pixels and place, and leaves the input alone', () => {
    const kept = {
      name: 'Kept',
      visible: false,
      opacity: 0.4,
      fillOpacity: 0.3,
      locked: true,
      blendMode: 'multiply' as const,
      order: 7,
      isBedrock: true,
    };
    const layers = record(
      layerOf('b', { x: 2, y: 1, width: 3, height: 2 }, kept),
      layerOf('a', { x: -3, y: 3, width: 5, height: 4 })
    );
    const before = structuredClone(Object.values(layers).map(({ bitmap: _bitmap, ...rest }) => (void _bitmap, rest)));

    const resized = resizeLayers(layers, FRAME, { ...FRAME, width: 14, height: 10 }, 'smooth');

    expect(Object.keys(resized)).toEqual(['b', 'a']);
    expect(resized.b).toMatchObject({ id: 'b', ...kept, source: undefined, operations: [] });
    // Both raster fields: an edit that drops the preview raster falls back to `bitmap`.
    expect(resized.b!.bitmap).toBe(resized.b!.tmpCanvas);
    expect(resized.a!.tmpCanvas).toMatchObject({ width: 10, height: 8 });
    expect(Object.values(layers).map(({ bitmap: _bitmap, ...rest }) => (void _bitmap, rest))).toEqual(before);
  });

  it('uses the drawn raster before the older one, and gives the result one pixel per document pixel', () => {
    const drawn = new OffscreenCanvas(14, 10);
    drawn.getContext('2d')!.fillRect(0, 0, 14, 10);
    const layer = layerOf('a', { ...FRAME }, { tmpCanvas: drawn });
    const resized = resizeLayers(record(layer), FRAME, { ...FRAME, width: 21, height: 15 }, 'nearest').a!;
    const pixels = readPixelSource(resized.tmpCanvas)!;
    expect([pixels.width, pixels.height]).toEqual([21, 15]);
    expect([...pixels.data.slice(0, 4)]).toEqual([0, 0, 0, 255]);
  });

  it.each([
    ['nearest', false],
    ['smooth', true],
  ] as const)('asks the canvas for %s sampling on a CPU surface, so a replay matches', (method, smoothing) => {
    const getContext = vi.spyOn(OffscreenCanvas.prototype, 'getContext');
    resizeLayers(record(layerOf('a', { ...FRAME })), FRAME, { ...FRAME, width: 14, height: 10 }, method);
    expect(getContext).toHaveBeenCalledWith('2d', { willReadFrequently: true });
    expect(getContext.mock.results[0]!.value).toMatchObject({
      imageSmoothingEnabled: smoothing,
      imageSmoothingQuality: 'high',
    });
  });

  it('releases the surfaces it made when a later layer fails', () => {
    const made: OffscreenCanvas[] = [];
    const Base = OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Base {
        constructor(width: number, height: number) {
          super(width, height);
          if (made.length === 1) throw new Error('out of memory');
          made.push(this);
        }
      }
    );
    const layers = record(layerOf('a', { ...FRAME }), layerOf('b', { ...FRAME }));
    expect(() => resizeLayers(layers, FRAME, { ...FRAME, width: 14, height: 10 }, 'nearest')).toThrow('out of memory');
    expect(made[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('throws, naming the layer, rather than dropping what it cannot resize', () => {
    const layer = layerOf('a', { ...FRAME }, { source: shapeSource('text') });
    expect(() => resizeLayers(record(layer), FRAME, { ...FRAME, width: 14 }, 'nearest')).toThrow(/"Layer a".*text/);
  });
});

describe('imageSizeBlocker', () => {
  it('accepts image, blank, painted and source-less rasters', () => {
    const paint = { ...shapeSource('shape'), args: { ...defaultSettings.brush, toolName: 'brush' } } as LayerSource;
    const layers = record(
      layerOf('a', { ...FRAME }),
      layerOf('b', { ...FRAME }, { source: { kind: 'blank', color: '#fff', opacity: 1, pos: FRAME } }),
      layerOf('c', { ...FRAME }, { source: paint })
    );
    expect(imageSizeBlocker(layers)).toBeNull();
  });

  it.each([
    ['a text layer', { source: shapeSource('text') }, /text/],
    ['a shape layer', { source: shapeSource('shape') }, /shape/],
    [
      'a retained filter',
      { operations: [{ id: 'o', enabled: true, args: { ...defaultSettings.blur, toolName: 'blur' } }] },
      /blur/,
    ],
    [
      'a retained transform',
      {
        operations: [
          { id: 'o', enabled: true, kind: 'affine-transform', transform: { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 } },
        ],
      },
      /transform/,
    ],
    ['a layer without pixels', { bitmap: null }, /no pixels/],
  ])('refuses %s by name, hidden or not', (_label, extra, reason) => {
    const layers = record(
      layerOf('a', { ...FRAME }),
      layerOf('b', { ...FRAME }, { visible: false, ...(extra as Partial<Layer>) })
    );
    expect(imageSizeBlocker(layers)).toMatch(/"Layer b"/);
    expect(imageSizeBlocker(layers)).toMatch(reason);
  });
});

describe('imageSizeRefusal', () => {
  const sized = (id: string, width: number, height: number, raster = { width, height }) =>
    layerOf(id, { x: 0, y: 0, width: 1, height: 1 }, { pos: { x: 0, y: 0, width, height }, bitmap: raster as never });
  const refusal = (size: { width: number; height: number }, frame: typeof FRAME, ...layers: Layer[]) =>
    imageSizeRefusal(size, frame, record(...layers));

  it.each([
    [0, 10],
    [10.5, 10],
    [Number.NaN, 10],
    [10, Number.POSITIVE_INFINITY],
  ])('refuses %f x %f', (width, height) => {
    expect(refusal({ width, height }, FRAME, sized('a', 7, 5))).toMatch(/whole number/);
  });

  it('counts the document and every layer against what a PSD, the autosave format, can hold', () => {
    const frame = { x: 0, y: 0, width: 4096, height: 4096 };
    // 8192 x 4096 is a third of the budget... the document plus one layer fill it exactly.
    expect(refusal({ width: 8192, height: 4096 }, frame, sized('a', 4096, 4096))).toBeNull();
    expect(MAX_PSD_PIXELS).toBe(2 * 8192 * 4096);
    expect(refusal({ width: 8193, height: 4096 }, frame, sized('a', 4096, 4096))).toMatch(/67,108,864/);
    expect(refusal({ width: 8192, height: 4096 }, frame, sized('a', 4096, 4096), sized('b', 8, 8))).toMatch(
      /67,108,864/
    );
  });

  it('takes the 12 and 25 megapixel cases the ticket names', () => {
    const twelve = { x: 0, y: 0, width: 4000, height: 3000 };
    expect(refusal({ width: 5000, height: 3750 }, twelve, sized('a', 4000, 3000), sized('b', 4000, 3000))).toBeNull();
    const small = { x: 0, y: 0, width: 2500, height: 2500 };
    expect(refusal({ width: 5000, height: 5000 }, small, sized('a', 2500, 2500))).toBeNull();
  });

  it('refuses one layer that would be too long, by name, although the document fits', () => {
    const frame = { x: 0, y: 0, width: 100, height: 1 };
    expect(refusal({ width: 200, height: 1 }, frame, sized('a', 100, 1), sized('b', 15001, 1))).toMatch(
      /"Layer b".*30,000/
    );
  });

  it('counts old and new rasters together, at their real size', () => {
    const backing = { width: 10000, height: 13000 };
    expect(refusal({ width: 14, height: 10 }, FRAME, sized('a', 7, 5, backing))).toBeNull();
    expect(refusal({ width: 14, height: 10 }, FRAME, sized('a', 7, 5, { width: 13000, height: 13000 }))).toMatch(
      /134,217,728/
    );
  });

  it('lets a document above the PSD limit shrink', () => {
    const large = { x: 0, y: 0, width: 9000, height: 9000 };
    expect(refusal({ width: 4500, height: 4500 }, large, sized('a', 9000, 9000))).toBeNull();
    expect(refusal({ width: 9000, height: 9001 }, large, sized('a', 9000, 9000))).not.toBeNull();
  });

  it('allocates nothing to decide', () => {
    const create = vi.fn();
    vi.stubGlobal('OffscreenCanvas', create);
    refusal({ width: 14, height: 10 }, FRAME, sized('a', 7, 5));
    refusal({ width: 30000, height: 30000 }, FRAME, sized('a', 7, 5));
    expect(create).not.toHaveBeenCalled();
  });
});
