/**
 * PEWORK-2209: the All Layers projection visits only the raster pixels over the match's bounds, and builds its mask only
 * when it hits one. The answer must be what the projection over the whole raster gave; the oracle is that loop, written
 * out. The flood fill is replaced so that the match can take any shape.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask, paintBucket } from '../fill.ts';
import * as floodFill from '../../util/floodFill.ts';
import type { DocumentSample } from '../documentSample.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';
import type { Pos, Size } from '../../contexts/general-types.ts';
import { bitmapFrom, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

type Bounds = { left: number; top: number; right: number; bottom: number };
type Flood = { mask: Uint8Array; bounds: Bounds | null };
type Scene = { composite: Size; flood: Flood; origin: { x: number; y: number }; layer: Pos; size: Size };

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const seeded = (seed: number) => {
  let state = seed;
  const next = () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
  return {
    real: (low: number, high: number) => low + next() * (high - low),
    int: (low: number, high: number) => low + Math.floor(next() * (high - low)),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
  };
};
type Random = ReturnType<typeof seeded>;

/** A match made of exactly these composite pixels, with the tight bounds the flood fill reports. */
const floodOf = ({ width, height }: Size, pixels: [number, number][]): Flood => {
  const mask = new Uint8Array(width * height);
  for (const [x, y] of pixels) mask[y * width + x] = 1;
  const xs = pixels.map(([x]) => x);
  const ys = pixels.map(([, y]) => y);
  return {
    mask,
    bounds: { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) },
  };
};

const block = (left: number, top: number, right: number, bottom: number) => {
  const pixels: [number, number][] = [];
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) pixels.push([x, y]);
  return pixels;
};

/** Some pixels of a random rectangle: anything from one pixel to the whole of it, holes included. */
const randomFlood = (random: Random, composite: Size): Flood => {
  const left = random.int(0, composite.width);
  const top = random.int(0, composite.height);
  const all = block(left, top, random.int(left, composite.width), random.int(top, composite.height));
  const density = random.pick([0.05, 0.4, 1]);
  const kept = all.filter(() => random.real(0, 1) < density);
  return floodOf(composite, kept.length ? kept : [random.pick(all)]);
};

/** The projection as it was, over the whole raster. */
const projectWhole = ({ composite: { width, height }, flood, origin, layer, size }: Scene) => {
  const mask = new Uint8Array(size.width * size.height);
  const scaleX = layer.width / size.width;
  const scaleY = layer.height / size.height;
  const bounds = { left: size.width, top: size.height, right: -1, bottom: -1 };
  for (let y = 0; y < size.height; y++) {
    const row = Math.floor(layer.y - origin.y + (y + 0.5) * scaleY);
    if (row < 0 || row >= height) continue;
    for (let x = 0; x < size.width; x++) {
      const column = Math.floor(layer.x - origin.x + (x + 0.5) * scaleX);
      if (column < 0 || column >= width || !flood.mask[row * width + column]) continue;
      mask[y * size.width + x] = 1;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }
  return bounds.right < 0 ? null : { mask, bounds };
};

const ask = ({ composite, flood, origin, layer, size }: Scene) => {
  vi.spyOn(floodFill, 'createFloodFillMask').mockReturnValue(flood as floodFill.FloodFillResult);
  const bitmap = bitmapFrom({
    data: new Uint8ClampedArray(composite.width * composite.height * 4),
    ...composite,
    colorSpace: 'srgb',
  } as unknown as ImageData);
  const sample = { bitmap, ...origin } as DocumentSample;
  return createAllLayersFillMask(sample, layer, size, { pos: { x: 0, y: 0 }, tolerance: 0, contiguous: true });
};

const randomScene = (random: Random): Scene => {
  const composite = { width: random.int(1, 20), height: random.int(1, 20) };
  const size = { width: random.int(1, 24), height: random.int(1, 24) };
  const origin = { x: random.pick([0, -3, 2.5, -0.1, 1e6 + 0.3]), y: random.pick([0, 7, -2.75, 0.2, -1e6 - 0.7]) };
  const scale = () => random.pick([1, 0.5, 2, 1 / 3, 0.1, 0.7, 1.0000000000000002, random.real(0.05, 4)]);
  const extent = { width: size.width * scale(), height: size.height * scale() };
  // From wholly before the composite to wholly after it, so a raster can miss, overlap or lie inside.
  const place = (span: number, limit: number) => {
    const offset = random.real(-span - 2, limit + 2);
    return random.pick([offset, Math.round(offset)]);
  };
  const layer = {
    x: origin.x + place(extent.width, composite.width),
    y: origin.y + place(extent.height, composite.height),
    ...extent,
  };
  return { composite, flood: randomFlood(random, composite), origin, layer, size };
};

const nextAfter = (value: number, steps: number) => {
  const bits = new BigInt64Array(new Float64Array([value]).buffer);
  bits[0] = bits[0]! + BigInt(value < 0 ? -steps : steps);
  return new Float64Array(bits.buffer)[0]!;
};

/** One axis placed so that a pixel centre lands on a composite pixel edge, or an ulp to either side of it. */
const tiedAxis = (random: Random, composite: number, count: number) => {
  const extent = count * random.pick([1 / 3, 0.1, 0.7, 1 / 7, 1, 1.5, 3, random.real(0.05, 3)]);
  const edge = random.int(0, composite + 1);
  const index = random.int(0, count);
  const tie = edge - (index + 0.5) * (extent / count);
  const start = tie === 0 ? 0 : nextAfter(tie, random.pick([-1, 0, 1]));
  // The match begins or ends on the tied edge, so the edge decides which raster pixels are in.
  const beginsAtEdge = edge < composite && (edge === 0 || random.int(0, 2) === 0);
  const first = beginsAtEdge ? edge : random.int(0, edge);
  const last = beginsAtEdge ? random.int(edge, composite) : edge - 1;
  return { extent, start, first, last };
};

const tiedScene = (random: Random): Scene => {
  const composite = { width: random.int(1, 14), height: random.int(1, 14) };
  const size = { width: random.int(1, 30), height: random.int(1, 30) };
  const x = tiedAxis(random, composite.width, size.width);
  const y = tiedAxis(random, composite.height, size.height);
  // Away from zero the difference of the two places rounds, and the tie moves by a few ulps.
  const origin = { x: random.pick([0, 0, 2.5, -0.1, 1e6 + 0.3]), y: random.pick([0, 0, -3, 0.2]) };
  return {
    composite,
    flood: floodOf(composite, block(x.first, y.first, x.last, y.last)),
    origin,
    layer: { x: origin.x + x.start, y: origin.y + y.start, width: x.extent, height: y.extent },
    size,
  };
};

const SQUARE = { width: 9, height: 9 };
const placed = (flood: Flood, x: number, y: number, size: Size = SQUARE): Scene => ({
  composite: SQUARE,
  flood,
  origin: { x: 0, y: 0 },
  layer: { x, y, ...size },
  size,
});
const CENTRE = floodOf(SQUARE, block(3, 3, 5, 5));
const CORNERS = floodOf(SQUARE, [
  [0, 0],
  [8, 8],
]);
const RING = floodOf(
  SQUARE,
  block(1, 1, 7, 7).filter(([x, y]) => x === 1 || x === 7 || y === 1 || y === 7)
);

const HUGE = Number.MAX_SAFE_INTEGER - 64;
const large = (base: number, offset: number): Scene => ({
  composite: SQUARE,
  flood: CENTRE,
  origin: { x: base, y: -base },
  layer: { x: base + offset, y: -base + offset, width: 11, height: 7 },
  size: { width: 9, height: 9 },
});

const NAMED: [name: string, scene: Scene, hits: boolean][] = [
  ['a match inside the raster', placed(CENTRE, 0, 0, { width: 9, height: 8 }), true],
  ['a match left of the raster', placed(CENTRE, 6, 0), false],
  ['a match above the raster', placed(CENTRE, 0, 6), false],
  ['a match right of the raster', placed(CENTRE, -6, 0), false],
  ['a match below the raster', placed(CENTRE, 0, -6), false],
  ['a raster over one corner of the match', placed(CENTRE, 5, 5), true],
  ['a raster over the other corner of the match', placed(CENTRE, -5, -5), true],
  ['a raster between the two pixels of a match', placed(CORNERS, 2, 2, { width: 4, height: 4 }), false],
  ['a raster in the hole of a ring', placed(RING, 3, 3, { width: 3, height: 3 }), false],
  ['a raster across the hole of a ring', placed(RING, 0, 4, { width: 9, height: 1 }), true],
  ['a raster one pixel wide', placed(CENTRE, 4, 0, { width: 1, height: 9 }), true],
  ['a raster one pixel high', placed(CENTRE, 0, 4, { width: 9, height: 1 }), true],
  ['a raster of one pixel', placed(CENTRE, 5, 5, { width: 1, height: 1 }), true],
  [
    'a composite one pixel high',
    { ...placed(CENTRE, 0, -2), composite: { width: 9, height: 1 }, flood: floodOf({ width: 9, height: 1 }, [[4, 0]]) },
    true,
  ],
  ['both places far from zero', large(2 ** 40, 0.25), true],
  ['both places near the largest safe integer', large(HUGE, 2), true],
  ['a raster very far from the composite', { ...placed(CENTRE, HUGE, -HUGE) }, false],
  [
    'a raster stretched very far',
    {
      ...placed(CENTRE, -1e15, 4),
      layer: { x: -1e15, y: 4, width: 2e15 + 9, height: 1 },
      size: { width: 9, height: 1 },
    },
    true,
  ],
];

describe('PEWORK-2209 the All Layers projection restricted to the match', () => {
  it.each(NAMED)('answers as the whole projection did for %s', (_name, scene, hits) => {
    const expected = projectWhole(scene);
    expect(expected !== null).toBe(hits);
    expect(ask(scene)).toEqual(expected);
  });

  it.each([
    ['random places and scales', randomScene, 2209],
    ['pixel centres tied to composite edges', tiedScene, 9022],
  ] as const)('answers as the whole projection did for %s', (_name, scene, seed) => {
    const random = seeded(seed);
    let hits = 0;
    let misses = 0;
    for (let index = 0; index < 3000; index++) {
      const given = scene(random);
      const expected = projectWhole(given);
      expect(ask(given), `case ${index}`).toEqual(expected);
      if (expected) hits++;
      else misses++;
    }
    expect(hits).toBeGreaterThan(400);
    expect(misses).toBeGreaterThan(200);
  });

  // The bytes cannot show a span that is too wide, so the lookups into the flood mask are counted.
  it.each([
    ['random places and scales', randomScene, 31],
    ['pixel centres tied to composite edges', tiedScene, 32],
  ] as const)('looks up every raster pixel over the match and no other, for %s', (_name, scene, seed) => {
    const random = seeded(seed);
    for (let index = 0; index < 600; index++) {
      const given = scene(random);
      const { origin, layer, size, flood } = given;
      const { left, top, right, bottom } = flood.bounds!;
      let over = 0;
      for (let y = 0; y < size.height; y++) {
        const row = Math.floor(layer.y - origin.y + (y + 0.5) * (layer.height / size.height));
        if (row < top || row > bottom) continue;
        for (let x = 0; x < size.width; x++) {
          const column = Math.floor(layer.x - origin.x + (x + 0.5) * (layer.width / size.width));
          if (column >= left && column <= right) over++;
        }
      }
      let lookups = 0;
      const mask = new Proxy(flood.mask, {
        get: (target, key) => {
          lookups++;
          return target[Number(key)];
        },
      });
      ask({ ...given, flood: { ...flood, mask } });
      expect(lookups, `case ${index}`).toBe(over);
    }
  });
});

/** How many byte arrays of `length` the call builds. */
const masksBuilt = (length: number, scene: Scene) => {
  let built = 0;
  const Bytes = Uint8Array;
  vi.stubGlobal(
    'Uint8Array',
    new Proxy(Bytes, {
      construct: (target, args) => {
        if (args[0] === length) built++;
        return Reflect.construct(target, args) as object;
      },
    })
  );
  try {
    return { match: ask(scene), built };
  } finally {
    vi.stubGlobal('Uint8Array', Bytes);
  }
};

describe('PEWORK-2209 the projected mask', () => {
  // 13 x 11 is no other array's length here.
  const size = { width: 13, height: 11 };

  it.each([
    ['the match is beside the raster', placed(CENTRE, 40, 0, size)],
    ['the match is above the raster', placed(CENTRE, 0, 40, size)],
    [
      'the raster lies in the hole of the match',
      placed(
        floodOf(SQUARE, [
          [0, 0],
          [8, 8],
        ]),
        1,
        1,
        { width: 7, height: 1 }
      ),
    ],
  ])('is not built when %s', (_name, scene) => {
    const { match, built } = masksBuilt(scene.size.width * scene.size.height, scene);
    expect(match).toBeNull();
    expect(built).toBe(0);
  });

  it('is built once when raster pixels are hit, and is the one answered', () => {
    const { match, built } = masksBuilt(size.width * size.height, placed(CENTRE, 0, 0, size));
    expect(match!.mask.filter(Boolean)).toHaveLength(9);
    expect(match!.mask).toHaveLength(size.width * size.height);
    expect(built).toBe(1);
  });
});

/** Placements the spans are not trusted for. Each misses, and the whole projection builds its mask even so. */
const UNRESTRICTED: [name: string, scene: Scene][] = [
  ['a fractional raster width', placed(CENTRE, 40, 0, { width: 2.5, height: 3 })],
  ['a fractional raster height', placed(CENTRE, 40, 0, { width: 3, height: 2.5 })],
  ['a raster with no width', placed(CENTRE, 40, 0, { width: 0, height: 3 })],
  ['a raster with no height', placed(CENTRE, 40, 0, { width: 3, height: 0 })],
  ['a raster over the selection budget', placed(CENTRE, 0, 40_000, { width: 4097, height: 4096 })],
  ['a raster origin that is not a number', placed(CENTRE, Number.NaN, 0)],
  ['an infinite raster origin', placed(CENTRE, 0, Number.POSITIVE_INFINITY)],
  ['an infinite composite origin', { ...placed(CENTRE, 0, 0), origin: { x: Number.NEGATIVE_INFINITY, y: 0 } }],
  ['a composite origin that is not a number', { ...placed(CENTRE, 0, 0), origin: { x: 0, y: Number.NaN } }],
  ['a negative extent', { ...placed(CENTRE, 0, 0), layer: { x: 0, y: 0, width: -9, height: 9 } }],
  ['no extent', { ...placed(CENTRE, 0, 0), layer: { x: 0, y: 0, width: 9, height: 0 } }],
  [
    'an infinite extent',
    { ...placed(CENTRE, 0, 0), layer: { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 9 } },
  ],
];

const SPOILED_BOUNDS: [name: string, bounds: Bounds | null][] = [
  ['none', null],
  ['a fractional edge', { left: 3.5, top: 3, right: 5, bottom: 5 }],
  ['an edge that is not a number', { left: 3, top: Number.NaN, right: 5, bottom: 5 }],
  ['a left edge before the composite', { left: -1, top: 3, right: 5, bottom: 5 }],
  ['a top edge before the composite', { left: 3, top: -1, right: 5, bottom: 5 }],
  ['a right edge past the composite', { left: 3, top: 3, right: 9, bottom: 5 }],
  ['a bottom edge past the composite', { left: 3, top: 3, right: 5, bottom: 9 }],
  ['sides crossed', { left: 5, top: 3, right: 3, bottom: 5 }],
  ['top and bottom crossed', { left: 3, top: 5, right: 5, bottom: 3 }],
];

describe('PEWORK-2209 what is still projected whole', () => {
  it.each(UNRESTRICTED)('%s', (_name, scene) => {
    const expected = projectWhole(scene);
    const { match, built } = masksBuilt(scene.size.width * scene.size.height, scene);
    expect(match).toEqual(expected);
    expect(match).toBeNull();
    expect(built).toBeGreaterThan(0);
  });

  // A wider span can give the same bytes, so the lookups show that the whole raster was read.
  it.each(SPOILED_BOUNDS)('a match whose bounds are %s', (_name, bounds) => {
    let lookups = 0;
    const mask = new Proxy(CENTRE.mask, {
      get: (target, key) => {
        lookups++;
        return target[Number(key)];
      },
    });
    const scene = placed({ mask, bounds }, 1, 1, { width: 13, height: 11 });
    const expected = projectWhole(scene);
    const whole = lookups;
    lookups = 0;
    expect(expected).not.toBeNull();
    expect(ask(scene)).toEqual(expected);
    expect(lookups).toBe(whole);
  });

  it('a negative raster width, which is refused as before', () => {
    expect(() => ask(placed(CENTRE, 0, 0, { width: -3, height: 3 }))).toThrow(RangeError);
  });
});

/** The bucket with All Layers over a raster of distinct opaque pixels. The Magic Eraser has no All Layers. */
const bucket = ({ composite, flood, origin, layer, size }: Scene) => {
  vi.spyOn(floodFill, 'createFloodFillMask').mockReturnValue(flood as floodFill.FloodFillResult);
  const pixels = (extent: Size, data: Uint8ClampedArray) =>
    bitmapFrom({ data, ...extent, colorSpace: 'srgb' } as unknown as ImageData);
  const before = Uint8ClampedArray.from({ length: size.width * size.height * 4 }, (_, i) =>
    i % 4 === 3 ? 255 : (i * 7) % 200
  );
  const documentSample = {
    bitmap: pixels(composite, new Uint8ClampedArray(composite.width * composite.height * 4)),
    ...origin,
  } as DocumentSample;
  const params = { bitmap: pixels(size, before.slice()), size, documentSample } as unknown as ProcessorToolParams;
  const [canvas] = paintBucket(params)({
    toolName: 'paint-bucket',
    sampleAllLayers: true,
    layerBounds: layer,
    pos: { x: 0, y: 0 },
    tolerance: 0,
    contiguous: true,
    alpha: 1,
    color: '#fffefd',
  });
  const after = (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, size.width, size.height).data;
  return { before, after };
};

/** The first byte that differs from the fill of the mask projected over the whole raster, or -1. */
const firstWrongByte = (scene: Scene) => {
  const { before, after } = bucket(scene);
  const wanted = before.slice();
  projectWhole(scene)?.mask.forEach((hit, i) => {
    if (hit) wanted.set([255, 254, 253, 255], i * 4);
  });
  return after.findIndex((value, i) => value !== wanted[i]);
};

describe('PEWORK-2272 the processor keeps the projected mask to its window', () => {
  it.each([
    ['random places and scales', randomScene, 2272],
    ['pixel centres tied to composite edges', tiedScene, 7222],
    ['more random places and scales', randomScene, 2227],
    ['more tied pixel centres', tiedScene, 2722],
  ] as const)('the bucket changes exactly the pixels of the whole projection for %s', (_name, scene, seed) => {
    const random = seeded(seed);
    let hits = 0;
    for (let index = 0; index < 500; index++) {
      const given = scene(random);
      expect(firstWrongByte(given), `case ${index}`).toBe(-1);
      if (projectWhole(given)) hits++;
    }
    expect(hits).toBeGreaterThan(50);
  });

  it('builds a mask of the window and none of the raster', () => {
    // A 97 x 89 raster and a 3 x 3 match: no other byte array here has 8633 elements.
    const scene = placed(CENTRE, 0, 0, { width: 97, height: 89 });
    const Bytes = Uint8Array;
    const lengths: number[] = [];
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(Bytes, {
        construct: (target, args) => {
          if (typeof args[0] === 'number') lengths.push(args[0]);
          return Reflect.construct(target, args) as object;
        },
      })
    );
    bucket(scene);
    vi.stubGlobal('Uint8Array', Bytes);

    expect(lengths).toContain(9);
    expect(lengths).not.toContain(97 * 89);
    expect(firstWrongByte(scene)).toBe(-1);
  });
});
