// Goes next to layer-pixel-hit.test.ts (src/contexts/__tests__/). No registration needed: it lives under src/,
// not scripts/__tests__.
//
// An independent oracle for getLayerIdByPixel, run against it over seeded random layer stacks, plus the
// pinned cases the oracle sweep cannot name: the alpha threshold, the axes, the order tie, rotation,
// scale and flip, a point outside the document, and the pixel read being a single pixel.
//
// The oracle maps the point into the layer by undoing each enabled affine operation in turn (the
// production code inverts their product), and takes the raster pixel with an exact integer division
// (the production code divides in floating point). Layer geometry is kept on binary fractions, so the
// mapped point is exact. A point that lands exactly on a pixel boundary is the one place the
// floating-point division can round either way, and either neighbour is a fair answer there, so the
// oracle accepts both and the test counts how often that happened.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BitmapSource, Point, Pos } from '../general-types.ts';
import type { AffineLayerOperation, Layer, LayerOperation } from '../layer-types.ts';

let getLayerIdByPixel: typeof import('../layer-pixel-hit.ts').getLayerIdByPixel;

type Raster = { width: number; height: number; alpha: Uint8Array };
type Read = { sx: number; sy: number; sw: number; sh: number; dw: number; dh: number; imageW: number; imageH: number };
const reads: Read[] = [];
const counts = { constructed: 0, clearRect: 0, drawImage: 0, getImageData: 0 };

const contextOptions: unknown[] = [];
/** What goes wrong with the probe surface in a test: nothing, no 2D context, or a read that throws. */
let surfaceFailure: 'none' | 'no-context' | 'read-throws' = 'none';

/**
 * The 1x1 surface the production code reads with. It composites the way a browser does: the source
 * pixel goes over what is already there (source-over), a source rectangle outside the raster draws
 * nothing, and one that is not a number draws nothing.
 */
class ProbeSurface {
  width: number;
  height: number;
  private alpha = 0;
  constructor(width: number, height: number) {
    counts.constructed += 1;
    this.width = width;
    this.height = height;
  }
  getContext(_kind: string, options?: unknown) {
    contextOptions.push(options);
    if (surfaceFailure === 'no-context') return null;
    return {
      clearRect: () => {
        counts.clearRect += 1;
        this.alpha = 0;
      },
      drawImage: (
        source: Raster,
        sx: number,
        sy: number,
        sw: number,
        sh: number,
        _dx: number,
        _dy: number,
        dw: number,
        dh: number
      ) => {
        counts.drawImage += 1;
        reads.push({ sx, sy, sw, sh, dw, dh, imageW: source.width, imageH: source.height });
        if (![sx, sy, sw, sh].every(Number.isFinite)) return;
        if (sx < 0 || sy < 0 || sx + sw > source.width || sy + sh > source.height) return;
        const over = source.alpha[sy * source.width + sx] / 255;
        this.alpha = Math.round((over + (this.alpha / 255) * (1 - over)) * 255);
      },
      getImageData: () => {
        counts.getImageData += 1;
        if (surfaceFailure === 'read-throws') throw new Error('The canvas cannot be read');
        return { data: [0, 0, 0, this.alpha] };
      },
    };
  }
}

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function raster(width: number, height: number, alphaAt: (x: number, y: number) => number): BitmapSource {
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) alpha[y * width + x] = alphaAt(x, y);
  return { width, height, alpha } as unknown as BitmapSource;
}
const alphaOf = (source: unknown, x: number, y: number) => {
  const { width, alpha } = source as Raster;
  return alpha[y * width + x];
};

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
const affine = (a: number, b: number, c: number, d: number, e: number, f: number): AffineLayerOperation => ({
  id: `op-${a}-${b}-${c}-${d}-${e}-${f}`,
  kind: 'affine-transform',
  enabled: true,
  transform: { a, b, c, d, e, f },
});
const pick = (point: Point, ...layers: Layer[]) =>
  getLayerIdByPixel(Object.fromEntries(layers.map((item) => [item.id, item])), point);

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('OffscreenCanvas', ProbeSurface);
  ({ getLayerIdByPixel } = await import('../layer-pixel-hit.ts'));
  // Counted from here: loading the module may build surfaces of its own.
  reads.length = 0;
  contextOptions.length = 0;
  surfaceFailure = 'none';
  Object.assign(counts, { constructed: 0, clearRect: 0, drawImage: 0, getImageData: 0 });
});
afterEach(() => vi.unstubAllGlobals());

// ---- the oracle -------------------------------------------------------------------------------------------

const usable = (source: BitmapSource | null | undefined): source is BitmapSource =>
  !!source && Number.isFinite(source.width) && source.width > 0 && Number.isFinite(source.height) && source.height > 0;

function undoOperations(item: Layer, point: Point): Point | null {
  let { x, y } = { x: point.x - item.pos.x, y: point.y - item.pos.y };
  const enabled = item.operations.filter(
    (op): op is AffineLayerOperation => op.kind === 'affine-transform' && op.enabled
  );
  for (const { transform: t } of [...enabled].reverse()) {
    const determinant = t.a * t.d - t.b * t.c;
    if (!Number.isFinite(determinant) || Math.abs(determinant) <= 1e-8) return null;
    const px = x - t.e;
    const py = y - t.f;
    x = (t.d * px - t.c * py) / determinant;
    y = (-t.b * px + t.a * py) / determinant;
  }
  return { x, y };
}

let onPixelBoundary = false;
const boundaryShift = { x: 0, y: 0 };

/**
 * floor(value * count / extent) for binary fractions, with no rounding. On an exact pixel boundary
 * (not the box edge) both neighbours contain the point; `boundaryShift` picks the earlier one.
 */
function pixelIndex(value: number, count: number, extent: number, axis: 'x' | 'y'): number {
  const scale = 2 ** 40;
  const scaled = BigInt(value * scale) * BigInt(count);
  const divisor = BigInt(extent * scale);
  const onBoundary = scaled % divisor === 0n && value > 0 && value < extent;
  if (onBoundary) onPixelBoundary = true;
  return Number(scaled / divisor) - (onBoundary ? boundaryShift[axis] : 0);
}

const RETAINED_SOURCES = new Set(['text', 'shape', 'rectangle', 'ellipse', 'triangle', 'polygon', 'line']);

function showsPixel(item: Layer, point: Point): boolean {
  if (item.opacity === 0 || item.fillOpacity === 0) return false;
  const baked = item.presentationBounds && (usable(item.tmpCanvas) || (item.tmpCanvas === null && usable(item.bitmap)));
  const box = baked ? item.presentationBounds! : item.pos;
  const local = baked ? { x: point.x - box.x, y: point.y - box.y } : undoOperations(item, point);
  if (!local || !(local.x >= 0 && local.x <= box.width && local.y >= 0 && local.y <= box.height)) return false;
  const source = usable(item.tmpCanvas) ? item.tmpCanvas : item.bitmap;
  if (!usable(source)) {
    return item.source?.kind === 'tool' && RETAINED_SOURCES.has(item.source.args.toolName);
  }
  const x = Math.min(source.width - 1, pixelIndex(local.x, source.width, box.width, 'x'));
  const y = Math.min(source.height - 1, pixelIndex(local.y, source.height, box.height, 'y'));
  return alphaOf(source, x, y) > 0;
}

function topmostPixel(layers: Layer[], point: Point): string | null {
  // Highest order is on top. Layers of equal order: the one listed last is on top.
  const stacked = layers
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.order - b.item.order || a.index - b.index);
  for (const { item } of stacked.reverse()) {
    if (!item.visible || !showsPixel(item, point)) continue;
    return item.isBedrock ? null : item.id;
  }
  return null;
}

/** Every answer that is right for the point: one, or two to four when it sits exactly on a pixel boundary. */
function oracle(layers: Layer[], point: Point): { answers: Set<string | null>; onBoundary: boolean } {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return { answers: new Set([null]), onBoundary: false };
  onPixelBoundary = false;
  Object.assign(boundaryShift, { x: 0, y: 0 });
  const first = topmostPixel(layers, point);
  const answers = new Set([first]);
  const onBoundary = onPixelBoundary;
  if (onBoundary) {
    for (const [x, y] of [
      [1, 0],
      [0, 1],
      [1, 1],
    ]) {
      Object.assign(boundaryShift, { x, y });
      answers.add(topmostPixel(layers, point));
    }
    Object.assign(boundaryShift, { x: 0, y: 0 });
  }
  return { answers, onBoundary };
}

// ---- a seeded stack generator -----------------------------------------------------------------------------

const OPERATIONS: readonly [number, number, number, number][] = [
  [1, 0, 0, 1],
  [2, 0, 0, 2],
  [0.5, 0, 0, 0.5],
  [-1, 0, 0, 1], // flip across
  [1, 0, 0, -1], // flip down
  [0, 1, -1, 0], // quarter turn
  [-1, 0, 0, -1], // half turn
  [0, -1, 1, 0], // three quarters
  [2, 0, 0, 0.5],
  [1, 0, 0.5, 1], // shear
];

function stack(next: () => number): Layer[] {
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const choose = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)];
  const quarter = (value: number) => Math.round(value * 4) / 4;
  const layers: Layer[] = [];
  const count = int(1, 6);
  for (let index = 0; index < count; index += 1) {
    const pos = {
      x: quarter(int(-8, 8) / 2),
      y: quarter(int(-8, 8) / 2),
      width: int(1, 10) + (next() < 0.3 ? 0.5 : 0),
      height: int(1, 10) + (next() < 0.3 ? 0.25 : 0),
    };
    // Raster pixels per box unit: 1/2, 1, 2 or 4, whichever makes a whole number of pixels.
    const sized = (extent: number) => {
      const fits = [0.5, 1, 2, 4].filter((ratio) => Number.isInteger(extent * ratio));
      return extent * (fits.length ? choose(fits) : 4);
    };
    const width = sized(pos.width);
    const height = sized(pos.height);
    const fill = choose(['pixels', 'pixels', 'solid', 'empty', 'checker', 'faint']);
    const alphaAt = (x: number, y: number) => {
      if (fill === 'solid') return 255;
      if (fill === 'empty') return 0;
      if (fill === 'checker') return (x + y) % 2 ? 255 : 0;
      if (fill === 'faint') return next() < 0.4 ? 1 : 0;
      return next() < 0.5 ? choose([2, 128, 254, 255]) : 0;
    };
    const operations: LayerOperation[] = [];
    for (let n = choose([0, 0, 0, 1, 1, 2]); n > 0; n -= 1) {
      const [a, b, c, d] = choose(OPERATIONS);
      const op = affine(a, b, c, d, quarter(int(-12, 12) / 2), quarter(int(-12, 12) / 2));
      operations.push(next() < 0.9 ? op : { ...op, enabled: false });
    }
    if (next() < 0.15)
      operations.push({
        id: 'blur',
        kind: 'filter',
        enabled: true,
        args: { toolName: 'blur' },
      } as unknown as LayerOperation);
    const source =
      next() < 0.15
        ? ({
            kind: 'tool',
            args: { toolName: choose(['text', 'rectangle', 'ellipse', 'draw', 'brush']) },
          } as unknown as Layer['source'])
        : undefined;
    // A rendered cache, and a baked presentation at bounds of its own, each with its own raster size.
    const baked =
      next() < 0.2
        ? { x: quarter(int(-8, 8) / 2), y: quarter(int(-8, 8) / 2), width: int(1, 10), height: int(1, 10) }
        : null;
    const cacheBox = baked ?? pos;
    const cache =
      next() < 0.2
        ? raster(sized(cacheBox.width), sized(cacheBox.height), () => choose([0, 255]))
        : next() < 0.1
          ? ({ width: 0, height: 0, alpha: new Uint8Array(0) } as unknown as BitmapSource)
          : null;
    layers.push(
      layer(`L${index}`, int(0, count), pos, next() < 0.9 ? raster(width, height, alphaAt) : null, {
        isBedrock: next() < 0.08,
        visible: next() < 0.88,
        opacity: next() < 0.06 ? 0 : 1,
        fillOpacity: next() < 0.06 ? 0 : next() < 0.2 ? undefined : 1,
        locked: next() < 0.15,
        tmpCanvas: cache,
        presentationBounds: baked,
        operations,
        source,
      })
    );
  }
  return layers;
}

function points(layers: Layer[], next: () => number): Point[] {
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const result: Point[] = [];
  for (let n = 0; n < 40; n += 1) {
    const kind = next();
    if (kind < 0.4) result.push({ x: int(-64, 112) / 8, y: int(-64, 112) / 8 });
    else if (kind < 0.9) {
      // On or one step either side of an edge or a pixel boundary of some layer's box.
      const item = layers[int(0, layers.length - 1)];
      const box = item.presentationBounds && next() < 0.3 ? item.presentationBounds : item.pos;
      result.push({
        x: box.x + (box.width * int(0, 16)) / 16 + [0, 0, -1 / 8, 1 / 8][int(0, 3)],
        y: box.y + (box.height * int(0, 16)) / 16 + [0, 0, -1 / 8, 1 / 8][int(0, 3)],
      });
    } else
      result.push(
        [
          { x: Number.NaN, y: 1 },
          { x: 1, y: Number.NaN },
          { x: Infinity, y: 0 },
          { x: -Infinity, y: 2 },
          { x: -0, y: -0 },
        ][int(0, 4)]
      );
  }
  return result;
}

describe('getLayerIdByPixel against an independent oracle', () => {
  it.each([1, 2, 3, 4, 5, 6])('agrees on every point of 250 seeded stacks (seed %i)', (seed) => {
    const next = random(seed);
    let compared = 0;
    let picked = 0;
    let onBoundary = 0;
    for (let n = 0; n < 250; n += 1) {
      const layers = stack(next);
      const record = Object.fromEntries(layers.map((item) => [item.id, item]));
      for (const point of points(layers, next)) {
        const expected = oracle(layers, point);
        const got = getLayerIdByPixel(record, point);
        compared += 1;
        if (expected.onBoundary) onBoundary += 1;
        if (got !== null) picked += 1;
        expect([...expected.answers], JSON.stringify({ seed, n, point })).toContain(got);
      }
    }
    // The sweep must reach both answers, or an always-null answer would pass; and it must mostly be
    // exact, not the boundary tolerance.
    expect(compared).toBe(250 * 40);
    expect(onBoundary).toBeLessThan(compared / 5);
    expect(picked).toBeGreaterThan(300);
    expect(compared - picked).toBeGreaterThan(300);
  });
});

describe('getLayerIdByPixel pinned cases', () => {
  const BOX: Pos = { x: 10, y: 20, width: 10, height: 10 };

  it('counts alpha 1 of 255 as a pixel and alpha 0 as none', () => {
    for (const [alpha, hit] of [
      [0, false],
      [1, true],
      [2, true],
      [127, true],
      [128, true],
      [254, true],
      [255, true],
    ] as const)
      expect(
        pick(
          { x: 12, y: 25 },
          layer(
            'a',
            1,
            BOX,
            raster(10, 10, () => alpha)
          )
        ),
        `alpha ${alpha}`
      ).toBe(hit ? 'a' : null);
  });

  it('reads the row from the vertical position and the column from the horizontal one', () => {
    // Opaque only in the top-right 2x2 of a 4x2 raster on a 8x4 box: pixel (2..3, 0).
    const top = layer(
      't',
      1,
      { x: 0, y: 0, width: 8, height: 4 },
      raster(4, 2, (x, y) => (x >= 2 && y === 0 ? 255 : 0))
    );
    expect(pick({ x: 5, y: 1 }, top)).toBe('t');
    expect(pick({ x: 7.5, y: 1.5 }, top)).toBe('t');
    expect(pick({ x: 1, y: 1 }, top)).toBeNull();
    expect(pick({ x: 5, y: 3 }, top)).toBeNull();
    expect(pick({ x: 1, y: 3 }, top)).toBeNull();
    // Same raster, tall box: a swapped axis or a swapped extent lands elsewhere.
    const tall = layer(
      'u',
      1,
      { x: 0, y: 0, width: 4, height: 8 },
      raster(2, 4, (x, y) => (x === 1 && y === 3 ? 255 : 0))
    );
    expect(pick({ x: 3, y: 7 }, tall)).toBe('u');
    expect(pick({ x: 3, y: 1 }, tall)).toBeNull();
    expect(pick({ x: 1, y: 7 }, tall)).toBeNull();
    expect(pick({ x: 3, y: 3.9 }, tall)).toBeNull();
  });

  it('takes the pixel that contains the point: the half-pixel boundary goes to the next pixel', () => {
    // 4 pixels over 8 units: pixel k covers [2k, 2k + 2).
    const left = layer(
      'p',
      1,
      { x: 0, y: 0, width: 8, height: 1 },
      raster(4, 1, (x) => (x === 1 ? 255 : 0))
    );
    expect(pick({ x: 1.999, y: 0.5 }, left)).toBeNull();
    expect(pick({ x: 2, y: 0.5 }, left)).toBe('p');
    expect(pick({ x: 3.999, y: 0.5 }, left)).toBe('p');
    expect(pick({ x: 4, y: 0.5 }, left)).toBeNull();
    // Each pixel is 2 units wide and its middle is at 3: a rounded index would move to the next pixel at 3.
    expect(pick({ x: 2.9, y: 0.5 }, left)).toBe('p');
    expect(pick({ x: 3.1, y: 0.5 }, left)).toBe('p');
  });

  it('follows a 90 degree turn, a flip and a 2x or 0.5x scale', () => {
    // 4x2 box at the origin, pixel (0, 0) opaque: its top-left quarter.
    const source = raster(4, 2, (x, y) => (x === 0 && y === 0 ? 255 : 0));
    const box = { x: 0, y: 0, width: 4, height: 2 };
    const where = (operations: LayerOperation[], probes: Point[]) =>
      probes.map((point) => pick(point, layer('r', 1, box, source, { operations })) === 'r');
    // The turn maps local (x, y) to (-y + 2, x): the opaque corner goes to the top right of a 2x4 box.
    expect(
      where(
        [affine(0, 1, -1, 0, 2, 0)],
        [
          { x: 1.5, y: 0.5 },
          { x: 0.5, y: 0.5 },
          { x: 1.5, y: 3.5 },
        ]
      )
    ).toEqual([true, false, false]);
    expect(
      where(
        [affine(-1, 0, 0, 1, 4, 0)],
        [
          { x: 3.5, y: 0.5 },
          { x: 0.5, y: 0.5 },
        ]
      )
    ).toEqual([true, false]);
    expect(
      where(
        [affine(1, 0, 0, -1, 0, 2)],
        [
          { x: 0.5, y: 1.5 },
          { x: 0.5, y: 0.5 },
        ]
      )
    ).toEqual([true, false]);
    expect(
      where(
        [affine(2, 0, 0, 2, 0, 0)],
        [
          { x: 1.5, y: 1.5 },
          { x: 2.5, y: 1.5 },
          { x: 1.5, y: 2.5 },
        ]
      )
    ).toEqual([true, false, false]);
    expect(
      where(
        [affine(0.5, 0, 0, 0.5, 0, 0)],
        [
          { x: 0.25, y: 0.25 },
          { x: 0.75, y: 0.25 },
        ]
      )
    ).toEqual([true, false]);
    // A disabled operation changes nothing; two operations apply in order.
    expect(
      where(
        [{ ...affine(2, 0, 0, 2, 0, 0), enabled: false }],
        [
          { x: 1.5, y: 1.5 },
          { x: 0.5, y: 0.5 },
        ]
      )
    ).toEqual([false, true]);
    expect(
      where(
        [affine(2, 0, 0, 2, 0, 0), affine(1, 0, 0, 1, 3, 0)],
        [
          { x: 4.5, y: 1.5 },
          { x: 1.5, y: 1.5 },
        ]
      )
    ).toEqual([true, false]);
  });

  it('lets a layer through at any opacity above 0, and a transparent read does not leak into the next one', () => {
    const solid = raster(10, 10, () => 255);
    for (const patch of [{ opacity: 0.01 }, { fillOpacity: 0.01 }, { opacity: 1, fillOpacity: undefined }])
      expect(pick({ x: 12, y: 25 }, layer('a', 1, BOX, solid, patch)), JSON.stringify(patch)).toBe('a');
    // An opaque read first, then a transparent pixel: the surface must have been cleared in between.
    const half = layer(
      'h',
      1,
      BOX,
      raster(10, 10, (x) => (x < 5 ? 255 : 0))
    );
    expect(pick({ x: 12, y: 25 }, half)).toBe('h');
    expect(pick({ x: 17, y: 25 }, half)).toBeNull();
    expect(pick({ x: 12, y: 25 }, half)).toBe('h');
    expect(pick({ x: 19, y: 25 }, half)).toBeNull();
  });

  it('breaks a tie of equal order for the layer listed last, and never picks a hidden or Background layer first', () => {
    const solid = raster(10, 10, () => 255);
    expect(pick({ x: 12, y: 25 }, layer('first', 3, BOX, solid), layer('second', 3, BOX, solid))).toBe('second');
    expect(pick({ x: 12, y: 25 }, layer('second', 3, BOX, solid), layer('first', 3, BOX, solid))).toBe('first');
    expect(
      pick({ x: 12, y: 25 }, layer('low', 1, BOX, solid), layer('hidden', 3, BOX, solid, { visible: false }))
    ).toBe('low');
    // The Background answers null and stops the search: nothing under it is offered.
    expect(
      pick({ x: 12, y: 25 }, layer('under', 0, BOX, solid), layer('bg', 1, BOX, solid, { isBedrock: true }))
    ).toBeNull();
  });

  it('answers null for a point that is not a number or lies outside every box', () => {
    const solid = layer(
      'a',
      1,
      BOX,
      raster(10, 10, () => 255)
    );
    for (const point of [
      { x: Number.NaN, y: 25 },
      { x: 12, y: Number.NaN },
      { x: Infinity, y: 25 },
      { x: -Infinity, y: -Infinity },
      { x: 9.999, y: 25 },
      { x: 20.001, y: 25 },
      { x: 12, y: 19.999 },
      { x: 12, y: 30.001 },
      { x: -12, y: -25 },
    ])
      expect(pick(point, solid), JSON.stringify(point)).toBeNull();
    expect(pick({ x: 10, y: 20 }, solid)).toBe('a');
    expect(pick({ x: 20, y: 30 }, solid)).toBe('a');
  });

  it.each(['no-context', 'read-throws'] as const)(
    'a pixel that cannot be read (%s) counts as a hit on the layer rectangle, as every layer did before',
    (failure) => {
      surfaceFailure = failure;
      const sparse = layer(
        's',
        1,
        BOX,
        raster(10, 10, () => 0)
      );
      const below = layer(
        'b',
        0,
        BOX,
        raster(10, 10, () => 255)
      );
      expect(pick({ x: 12, y: 25 }, below, sparse)).toBe('s');
      // The rectangle is still the limit.
      expect(pick({ x: 9, y: 25 }, below, sparse)).toBeNull();
    }
  );

  it('does not read, and does not hit, a layer whose box has no area', () => {
    const flat = layer(
      'flat',
      1,
      { x: 10, y: 20, width: 0, height: 10 },
      raster(10, 10, () => 255)
    );
    const thin = layer(
      'thin',
      2,
      { x: 10, y: 20, width: 10, height: 0 },
      raster(10, 10, () => 255)
    );
    const text = layer('text', 3, { x: 10, y: 20, width: 0, height: 0 }, null, {
      source: { kind: 'tool', args: { toolName: 'text' } },
    } as unknown as Partial<Layer>);
    for (const point of [
      { x: 10, y: 20 },
      { x: 10, y: 25 },
      { x: 15, y: 20 },
    ])
      expect(pick(point, flat, thin, text), JSON.stringify(point)).toBeNull();
    expect(counts.drawImage).toBe(0);
  });

  it('reads a layer whose box is smaller than its raster at the box scale', () => {
    // 20x20 raster on a 5x5 box: pixel k covers a quarter unit.
    const dense = layer(
      'd',
      1,
      { x: 0, y: 0, width: 5, height: 5 },
      raster(20, 20, (x, y) => (x === 19 && y === 0 ? 255 : 0))
    );
    expect(pick({ x: 4.9, y: 0.1 }, dense)).toBe('d');
    expect(pick({ x: 4.7, y: 0.1 }, dense)).toBeNull();
    expect(pick({ x: 4.9, y: 0.3 }, dense)).toBeNull();
  });
});

describe('getLayerIdByPixel read cost', () => {
  /** A 12 megapixel raster that is one answer everywhere and allocates nothing. */
  const virtualRaster = (alpha: number): BitmapSource =>
    ({ width: 4000, height: 3000, alpha: new Proxy({}, { get: () => alpha }) }) as unknown as BitmapSource;
  const FULL: Pos = { x: 0, y: 0, width: 4000, height: 3000 };
  const stackOf = (count: number, opaqueIndex: number | null, at: Pos = FULL) =>
    Array.from({ length: count }, (_, index) =>
      layer(
        `L${index}`,
        index,
        { ...at, x: at.x + (at === FULL ? 0 : index) },
        virtualRaster(index === opaqueIndex ? 255 : 0)
      )
    );

  it.each([
    ['all 20 transparent', null, null, 20],
    ['the top one opaque', 19, 'L19', 1],
    ['the bottom one opaque', 0, 'L0', 20],
    ['the middle one opaque', 9, 'L9', 11],
  ] as const)('%s: one pixel read for each layer examined, and no more', (_name, opaqueIndex, expected, examined) => {
    expect(pick({ x: 1234.5, y: 987.25 }, ...stackOf(20, opaqueIndex))).toBe(expected);
    expect(counts).toEqual({ constructed: 1, clearRect: examined, drawImage: examined, getImageData: examined });
    // Every read is one pixel of the 12 megapixel raster, the one under the point.
    expect(reads).toHaveLength(examined);
    for (const read of reads)
      expect([read.sx, read.sy, read.sw, read.sh, read.dw, read.dh]).toEqual([1234, 987, 1, 1, 1, 1]);
  });

  it('reads from a surface that is not flagged as read-often, which would copy the whole GPU layer per read', () => {
    pick({ x: 1234.5, y: 987.25 }, ...stackOf(1, 0));
    expect(contextOptions).toEqual([{ willReadFrequently: false }]);
  });

  it('reads nothing for layers whose box misses the point, and reuses one surface for every call', () => {
    expect(pick({ x: 10, y: 10 }, ...stackOf(20, null, { ...FULL, x: 5000 }))).toBeNull();
    expect(counts).toEqual({ constructed: 0, clearRect: 0, drawImage: 0, getImageData: 0 });
    for (let call = 0; call < 5; call += 1) pick({ x: 1234.5, y: 987.25 }, ...stackOf(3, null));
    expect(counts.constructed).toBe(1);
    expect(counts.getImageData).toBe(15);
  });
});
