import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { smudge, type SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_PICKUP_MAX_REGION_PIXELS } from '../smudgePickup.ts';
import { SMUDGE_ALGORITHM_PICKUP, planSmudgeV2, smudgeLegacyClipped, smudgeTool } from '../smudgeV2.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { Point, Size } from '../../contexts/general-types.ts';

/**
 * Pixel-capable `OffscreenCanvas` whose `getImageData` honours the requested rectangle, the way a
 * browser does.
 */
type MockCtx = CanvasRenderingContext2D;
type Raster = { width: number; height: number; pixels: Uint8ClampedArray };

class RegionCanvas {
  width: number;
  height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);

    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown, dx = 0, dy = 0) => {
      const drawn = source as Raster;
      for (let y = 0; y < drawn.height; y++) {
        for (let x = 0; x < drawn.width; x++) {
          const toX = x + dx;
          const toY = y + dy;
          if (toX < 0 || toY < 0 || toX >= this.width || toY >= this.height) continue;
          const from = (y * drawn.width + x) * 4;
          this.pixels.set(drawn.pixels.subarray(from, from + 4), (toY * this.width + toX) * 4);
        }
      }
    }) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.clearRect).mockImplementation((x: number, y: number, w: number, h: number) => {
      for (let row = y; row < y + h; row++) {
        this.pixels.fill(0, (row * this.width + x) * 4, (row * this.width + x + w) * 4);
      }
    });
    vi.mocked(ctx.getImageData).mockImplementation((x: number, y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const from = ((y + row) * this.width + x) * 4;
        data.set(this.pixels.subarray(from, from + w * 4), row * w * 4);
      }
      return { data, width: w, height: h, colorSpace: 'srgb' } as ImageData;
    });
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        this.pixels.set(image.data.subarray(from, from + image.width * 4), ((y + row) * this.width + x) * 4);
      }
    }) as unknown as MockCtx['putImageData']);

    this.ctx = ctx;
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

/** A deterministic, non-flat raster: gradients, a hash-noise term and varied alpha, so a misplaced read shows. */
const pattern = (size: Size): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const i = (y * size.width + x) * 4;
      const noise = Math.imul(x * 73856093 + y * 19349663, 0x9e3779b1) >>> 24;
      data[i] = (x * 7 + noise) & 255;
      data[i + 1] = (y * 11 + (noise >> 1)) & 255;
      data[i + 2] = ((x ^ y) * 5) & 255;
      data[i + 3] = 40 + ((x * 3 + y * 5 + noise) % 216);
    }
  }
  return data;
};

/** FNV-1a over the bytes: a compact fingerprint for the golden table below. */
const fingerprint = (data: Uint8ClampedArray): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i], 0x01000193);
  return `${data.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
};

const run = (size: Size, args: Partial<SmudgeToolArgs> & { points: Point[] }) => {
  const pixels = pattern(size);
  const bitmap = { width: size.width, height: size.height, pixels, close: vi.fn() } as unknown as ImageBitmap;
  const [canvas] = smudge({ size, bitmap })({ toolName: 'smudge', size: 20, hardness: 50, strength: 50, ...args });
  return canvas as unknown as RegionCanvas;
};

/** Mulberry32: a seeded generator, so the fuzz strokes are the same on every run. */
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Seeded strokes over random canvases, tips and paths that wander on and off the raster. */
const fuzzFingerprints = (): string[] => {
  const random = mulberry32(0x5eed2210);
  const out: string[] = [];
  for (let trial = 0; trial < 150; trial++) {
    const size = { width: 1 + Math.floor(random() * 90), height: 1 + Math.floor(random() * 90) };
    const points: Point[] = [];
    const count = 1 + Math.floor(random() * 5);
    for (let i = 0; i < count; i++) {
      points.push({
        x: random() * size.width * 1.6 - size.width * 0.3,
        y: random() * size.height * 1.6 - size.height * 0.3,
      });
    }
    const args = {
      size: 1 + random() * 60,
      hardness: random() * 100,
      strength: 1 + random() * 99,
      points,
    };
    out.push(fingerprint(run(size, args).pixels));
  }
  return out;
};

/**
 * Fingerprints of `smudge` output captured from the WHOLE-RASTER implementation, before the working
 * memory was bounded to the stroke region (PEWORK-221). The bounded pass must reproduce every byte.
 */
const GOLDEN: Record<string, string> = {
  'click at the centre': '16384:a06e617d',
  'hard full-strength horizontal drag': '16384:b8a298e1',
  'three-point polyline': '16384:7733737a',
  'stroke across the top-left edges': '16384:89377b28',
  'stroke entirely off the canvas': '16384:4d80ad50',
  'stroke off the bottom-right edges': '20564:579629c0',
  'fractional points with a soft tip': '20564:466162b8',
  'tip larger than the canvas': '16384:87057da5',
  'one-pixel tip': '20564:7fb31de2',
  'drag that starts off the left edge': '16384:bb8cf2bc',
  'long zigzag over the whole canvas': '20564:4ab001ed',
  'small stroke in a corner of a larger canvas': '20564:e1dfcdea',
  'non-finite points mixed into a drag': '20564:1de1dda1',
  'click on a one-pixel canvas': '4:2295b48a',
  'drag along a one-row canvas': '160:7bb5d0e7',
};

/** The same capture for the seeded fuzz strokes: a fingerprint of their 150 fingerprints joined by commas. */
const GOLDEN_FUZZ = '2118:e34b29f3';

const square: Size = { width: 64, height: 64 };
const oblong: Size = { width: 97, height: 53 };

const fixtures: [string, Size, Partial<SmudgeToolArgs> & { points: Point[] }][] = [
  ['click at the centre', square, { points: [{ x: 32, y: 32 }] }],
  [
    'hard full-strength horizontal drag',
    square,
    {
      size: 10,
      hardness: 100,
      strength: 100,
      points: [
        { x: 10, y: 32 },
        { x: 54, y: 32 },
      ],
    },
  ],
  [
    'three-point polyline',
    square,
    {
      size: 10,
      hardness: 100,
      strength: 100,
      points: [
        { x: 10, y: 32 },
        { x: 32, y: 32 },
        { x: 32, y: 54 },
      ],
    },
  ],
  [
    'stroke across the top-left edges',
    square,
    {
      size: 24,
      hardness: 30,
      strength: 80,
      points: [
        { x: -15, y: 5 },
        { x: 30, y: -8 },
        { x: 40, y: 40 },
      ],
    },
  ],
  [
    'stroke entirely off the canvas',
    square,
    {
      points: [
        { x: -50, y: -50 },
        { x: -30, y: -60 },
      ],
    },
  ],
  [
    'stroke off the bottom-right edges',
    oblong,
    {
      size: 30,
      hardness: 60,
      strength: 70,
      points: [
        { x: 70, y: 40 },
        { x: 110, y: 60 },
      ],
    },
  ],
  [
    'fractional points with a soft tip',
    oblong,
    {
      size: 17,
      hardness: 0,
      strength: 37,
      points: [
        { x: 20.3, y: 10.7 },
        { x: 44.9, y: 30.2 },
        { x: 60.5, y: 12.25 },
      ],
    },
  ],
  [
    'tip larger than the canvas',
    square,
    {
      size: 200,
      hardness: 80,
      strength: 60,
      points: [
        { x: 10, y: 10 },
        { x: 50, y: 50 },
      ],
    },
  ],
  [
    'one-pixel tip',
    oblong,
    {
      size: 1,
      hardness: 100,
      strength: 100,
      points: [
        { x: 3, y: 3 },
        { x: 90, y: 49 },
      ],
    },
  ],
  [
    'drag that starts off the left edge',
    square,
    {
      size: 16,
      hardness: 90,
      strength: 100,
      points: [
        { x: -9, y: 30 },
        { x: 6, y: 30 },
      ],
    },
  ],
  [
    'long zigzag over the whole canvas',
    oblong,
    {
      size: 12,
      hardness: 50,
      strength: 90,
      points: [
        { x: 2, y: 2 },
        { x: 95, y: 10 },
        { x: 5, y: 25 },
        { x: 94, y: 50 },
      ],
    },
  ],
  [
    'small stroke in a corner of a larger canvas',
    oblong,
    {
      size: 8,
      hardness: 70,
      strength: 100,
      points: [
        { x: 80, y: 40 },
        { x: 88, y: 44 },
      ],
    },
  ],
  [
    'non-finite points mixed into a drag',
    oblong,
    {
      size: 14,
      hardness: 75,
      strength: 85,
      points: [
        { x: Number.POSITIVE_INFINITY, y: 20 },
        { x: 30, y: 20 },
        { x: 50, y: 30 },
        { x: Number.NaN, y: 30 },
        { x: 60, y: 35 },
        { x: 70, y: Number.NEGATIVE_INFINITY },
      ],
    },
  ],
  ['click on a one-pixel canvas', { width: 1, height: 1 }, { size: 5, points: [{ x: 0, y: 0 }] }],
  [
    'drag along a one-row canvas',
    { width: 40, height: 1 },
    {
      size: 6,
      strength: 100,
      points: [
        { x: 2, y: 0 },
        { x: 30, y: 0 },
      ],
    },
  ],
];

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', RegionCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('smudge output is unchanged by the bounded working region', () => {
  it.each(fixtures)('%s', (name, size, args) => {
    expect(fingerprint(run(size, args).pixels)).toBe(GOLDEN[name]);
  });

  it('every fixture except the off-canvas stroke actually changes pixels', () => {
    const unchanged = fixtures.filter(
      ([, size, args]) => fingerprint(run(size, args).pixels) === fingerprint(pattern(size))
    );
    expect(unchanged.map(([name]) => name)).toEqual(['stroke entirely off the canvas']);
  });

  it('reproduces the seeded fuzz strokes byte for byte', () => {
    const joined = new TextEncoder().encode(fuzzFingerprints().join(','));
    expect(fingerprint(new Uint8ClampedArray(joined))).toBe(GOLDEN_FUZZ);
  });
});

/** A layer whose pixels are never allocated, for strokes on canvases far too big to build in a test. */
const hollowBitmap = {} as ImageBitmap;

describe('the clipped version-1 fallback', () => {
  it('equals the version-1 renderer run on a separate crop, byte for byte', () => {
    const random = mulberry32(0x00c11bb0);
    let changed = 0;
    for (let trial = 0; trial < 120; trial++) {
      const width = 8 + Math.floor(random() * 60);
      const height = 8 + Math.floor(random() * 60);
      const pixels = pattern({ width, height });
      const bitmap = { width, height, pixels } as unknown as ImageBitmap;
      // The window may overhang the layer on any side, as a canvas larger than the layer does.
      const window = {
        left: Math.floor(random() * width * 0.8) - 6,
        top: Math.floor(random() * height * 0.8) - 6,
        right: Math.floor(width * (0.8 + random() * 0.4)),
        bottom: Math.floor(height * (0.8 + random() * 0.4)),
      };
      const args: SmudgeToolArgs = {
        toolName: 'smudge',
        size: 1 + random() * 30,
        hardness: random() * 100,
        strength: 1 + random() * 99,
        points: Array.from({ length: 1 + Math.floor(random() * 4) }, () => ({
          x: random() * width * 1.6 - width * 0.3,
          y: random() * height * 1.6 - height * 0.3,
        })),
      };

      const left = Math.max(0, window.left);
      const top = Math.max(0, window.top);
      const crop = new RegionCanvas(
        Math.min(width - 1, window.right) - left + 1,
        Math.min(height - 1, window.bottom) - top + 1
      );
      crop.ctx.drawImage(bitmap, -left, -top);
      const [smudged] = smudge({ bitmap: crop as unknown as ImageBitmap, size: crop })({
        ...args,
        points: args.points.map((point) => ({ x: point.x - left, y: point.y - top })),
      });
      const expected = new RegionCanvas(width, height);
      expected.ctx.drawImage(bitmap, 0, 0);
      expected.ctx.drawImage(smudged as unknown as ImageBitmap, left, top);

      const [output] = smudgeLegacyClipped({ bitmap, size: { width, height } }, args, window);
      const actual = (output as unknown as RegionCanvas).pixels;
      expect(fingerprint(actual), `trial ${trial}`).toBe(fingerprint(expected.pixels));
      if (fingerprint(actual) !== fingerprint(pixels)) changed += 1;
    }
    expect(changed).toBeGreaterThan(60);
  });
});

describe('smudge read-backs and canvases follow the stroke, not the canvas', () => {
  type Rect = { x: number; y: number; width: number; height: number };
  let reads: Rect[] = [];
  let writes: Rect[] = [];
  let canvases: Size[] = [];
  /** Set to stop at the read-back, so an over-budget region is observed without being allocated. */
  let stopAtRead = false;
  let readSize: Size | null = null;

  class HollowCanvas {
    readonly width: number;
    readonly height: number;

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      canvases.push({ width, height });
    }

    getContext() {
      return {
        drawImage: () => {},
        clearRect: () => {},
        getImageData: (x: number, y: number, width: number, height: number) => {
          reads.push({ x, y, width, height });
          if (stopAtRead) throw new Error('stopped at the read-back');
          const size = readSize ?? { width, height };
          return { data: new Uint8ClampedArray(size.width * size.height * 4), ...size };
        },
        putImageData: (image: Size, x: number, y: number) => {
          writes.push({ x, y, width: image.width, height: image.height });
        },
      };
    }
  }

  beforeEach(() => {
    reads = [];
    writes = [];
    canvases = [];
    stopAtRead = false;
    readSize = null;
    vi.stubGlobal('OffscreenCanvas', HollowCanvas as unknown as typeof OffscreenCanvas);
  });

  const stroke = (points: Point[], extra: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => ({
    toolName: 'smudge',
    size: 64,
    hardness: 50,
    strength: 50,
    points,
    ...extra,
  });
  const short = stroke([
    { x: 1000, y: 1000 },
    { x: 1200, y: 1100 },
  ]);
  /** Bounding box of the dab centres of `short`, grown by the 32 px radius and one pixel of slack. */
  const shortRegion = { x: 967, y: 967, width: 267, height: 167 };

  it.each([
    { width: 1300, height: 1200 },
    { width: 30_000, height: 30_000 },
  ])('reads and writes only the stroke region on a $width x $height layer', (size) => {
    smudgeTool({ bitmap: hollowBitmap, size })(short);
    expect(reads).toEqual([shortRegion]);
    expect(writes).toEqual([shortRegion]);
    expect(canvases).toEqual([size]);
  });

  it('grows with the stroke and is clamped to the layer', () => {
    const size = { width: 4096, height: 4096 };
    smudge({ bitmap: hollowBitmap, size })(
      stroke([
        { x: 1000, y: 1000 },
        { x: 3000, y: 1100 },
      ])
    );
    smudge({ bitmap: hollowBitmap, size })(stroke([{ x: 4090, y: 5 }]));
    expect(reads).toEqual([
      { x: 967, y: 967, width: 2067, height: 167 },
      { x: 4057, y: 0, width: 39, height: 39 },
    ]);
  });

  it('reads nothing for an identity stroke', () => {
    const size = { width: 4096, height: 4096 };
    smudge({ bitmap: hollowBitmap, size })(stroke([]));
    smudge({ bitmap: hollowBitmap, size })({ ...short, strength: 0 });
    smudge({ bitmap: hollowBitmap, size })(stroke([{ x: Number.NaN, y: 3 }]));
    expect(reads).toEqual([]);
  });

  it('writes nothing when the read-back ignores the requested rectangle', () => {
    readSize = { width: 64, height: 64 };
    smudge({ bitmap: hollowBitmap, size: { width: 4096, height: 4096 } })(short);
    expect(reads).toEqual([shortRegion]);
    expect(writes).toEqual([]);
  });

  it('the clipped fallback builds one layer canvas and reads only the stroke region', () => {
    const size = { width: 30_000, height: 30_000 };
    smudgeLegacyClipped({ bitmap: hollowBitmap, size }, short, { left: 100, top: 980, right: 20_000, bottom: 20_000 });
    // The same region, cut at the window's top edge.
    const clipped = { x: 967, y: 980, width: 267, height: 154 };
    expect(reads).toEqual([clipped]);
    expect(writes).toEqual([clipped]);
    expect(canvases).toEqual([size]);
  });

  it.each([true, undefined])(
    'an over-budget version-2 stroke is bounded too (clipToDocument: %s)',
    (clipToDocument) => {
      const size = { width: 20_000, height: 20_000 };
      const bounds = { x: 0, y: 0, ...size };
      const args = stroke(
        [
          { x: 1000, y: 2000 },
          { x: 7000, y: 8000 },
        ],
        { algorithm: SMUDGE_ALGORITHM_PICKUP, layerBounds: bounds, documentBounds: bounds, clipToDocument }
      );
      const { region } = planSmudgeV2(args, size.width, size.height)!;
      expect(region.width * region.height).toBeGreaterThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);

      stopAtRead = true;
      expect(() => smudgeTool({ bitmap: hollowBitmap, size })(args)).toThrow('stopped at the read-back');
      expect(reads).toEqual([{ x: 967, y: 1967, width: 6067, height: 6067 }]);
      expect(canvases).toEqual([size]);
    }
  );
});
