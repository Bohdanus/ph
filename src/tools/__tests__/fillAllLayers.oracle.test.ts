import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask, magicEraser, paintBucket, type FillToolArgs } from '../fill.ts';
import { createFloodFillMask } from '../../util/floodFill.ts';
import { blendPixel } from '../../util/pixels.ts';
import { createSelectionAlphaMask } from '../../util/selection.ts';
import { isRasterSelectionSizeWithinBudget } from '../../util/selection-mask.ts';
import type { DocumentSample } from '../documentSample.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import {
  bitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * The Paint Bucket's All Layers processor against a model written from the stated definitions, not from the code.
 *
 * The definitions: the region is found on the composite of the visible layers in document coordinates, with the same
 * kernel the fill always had (straight RGBA, squared distance within twice the tolerance, 4-connected unless Contiguous
 * is off); the paint lands on the layer's own raster, each raster pixel taking the verdict of the document pixel under
 * its centre; matched area outside the raster is dropped and the raster never grows; the colour, opacity and selection
 * coverage are the bucket's own. The seeds are deterministic. By default a few hundred run in well under a second; set
 * `AJ_FILL_SEEDS=20000` to sweep further.
 *
 * The click of an All Layers record is `pos` in document pixels from the raster's bounds origin, so bounds and click
 * are drawn on a quarter-pixel grid, where every sum is exact in binary and the model can use exact arithmetic.
 */

const SEEDS = Number(process.env.AJ_FILL_SEEDS ?? 300);

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Img = { w: number; h: number; d: Uint8ClampedArray };
const toBitmap = (img: Img) =>
  bitmapFrom({ data: img.d, width: img.w, height: img.h, colorSpace: 'srgb' } as unknown as ImageData);

/** Straight RGBA, squared Euclidean distance at most (2 * tolerance) squared. `null` when the seed is off the image. */
const matchModel = (comp: Img, seed: { x: number; y: number }, tolerance: number, contiguous: boolean) => {
  if (!(seed.x >= 0 && seed.y >= 0 && seed.x < comp.w && seed.y < comp.h)) return null;
  const limit = 4 * Math.max(0, Math.min(255, tolerance)) ** 2;
  const at = (x: number, y: number) => (y * comp.w + x) * 4;
  const from = at(seed.x, seed.y);
  const near = (x: number, y: number) => {
    let sum = 0;
    for (let c = 0; c < 4; c++) sum += (comp.d[at(x, y) + c] - comp.d[from + c]) ** 2;
    return sum <= limit;
  };
  const mask = new Uint8Array(comp.w * comp.h);
  if (!contiguous) {
    for (let y = 0; y < comp.h; y++) for (let x = 0; x < comp.w; x++) if (near(x, y)) mask[y * comp.w + x] = 1;
    return mask;
  }
  const seen = new Uint8Array(comp.w * comp.h);
  const stack: Array<[number, number]> = [[seed.x, seed.y]];
  seen[seed.y * comp.w + seed.x] = 1;
  while (stack.length) {
    const [x, y] = stack.pop()!;
    if (!near(x, y)) continue;
    mask[y * comp.w + x] = 1;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= comp.w || ny >= comp.h || seen[ny * comp.w + nx]) continue;
      seen[ny * comp.w + nx] = 1;
      stack.push([nx, ny]);
    }
  }
  return mask;
};

type Scenario = {
  comp: Img;
  origin: { x: number; y: number };
  raster: Img;
  /** The raster's document bounds in quarter pixels: x, y, width, height. */
  bounds4: { x: number; y: number; w: number; h: number };
  /** The click, in document pixels from the bounds origin, in quarter pixels. */
  pos4: { x: number; y: number };
  tolerance: number;
  contiguous: boolean;
  alpha: number;
  color: [number, number, number];
};

const fillModel = (s: Scenario, coverage: Uint8Array | null = null) => {
  const out = new Uint8ClampedArray(s.raster.d);
  const b = s.bounds4;
  const mask = matchModel(
    s.comp,
    { x: Math.floor((b.x + s.pos4.x) / 4) - s.origin.x, y: Math.floor((b.y + s.pos4.y) / 4) - s.origin.y },
    s.tolerance,
    s.contiguous
  );
  if (!mask) return out;
  for (let j = 0; j < s.raster.h; j++) {
    for (let i = 0; i < s.raster.w; i++) {
      // The document pixel under the centre of raster pixel (i, j), in exact rational arithmetic.
      const cx = Math.floor((2 * s.raster.w * (b.x - 4 * s.origin.x) + (2 * i + 1) * b.w) / (8 * s.raster.w));
      const cy = Math.floor((2 * s.raster.h * (b.y - 4 * s.origin.y) + (2 * j + 1) * b.h) / (8 * s.raster.h));
      if (cx < 0 || cy < 0 || cx >= s.comp.w || cy >= s.comp.h || !mask[cy * s.comp.w + cx]) continue;
      const covered = coverage ? coverage[j * s.raster.w + i] / 255 : 1;
      blendPixel(
        out,
        (j * s.raster.w + i) * 4,
        { r: s.color[0], g: s.color[1], b: s.color[2], a: 255 },
        s.alpha * covered
      );
    }
  }
  return out;
};

const PALETTE: number[][] = [
  [255, 255, 255, 255],
  [0, 0, 0, 255],
  [255, 0, 0, 255],
  [0, 255, 0, 255],
  [0, 0, 255, 255],
  [0, 0, 0, 0],
  [255, 0, 0, 128],
  [100, 100, 100, 255],
  [136, 100, 100, 255],
  [164, 100, 100, 255],
];

const randomImage = (rand: () => number, w: number, h: number, noisy: boolean): Img => {
  const cols = Math.ceil(w / 2);
  const rows = Math.ceil(h / 2);
  const cells = Array.from({ length: cols * rows }, () => PALETTE[Math.floor(rand() * PALETTE.length)]);
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const cell = cells[Math.floor(y / 2) * cols + Math.floor(x / 2)];
      for (let k = 0; k < 4; k++) {
        const jitter = noisy && rand() < 0.2 ? Math.floor(rand() * 7) - 3 : 0;
        d[(y * w + x) * 4 + k] = Math.max(0, Math.min(255, cell[k] + jitter));
      }
    }
  }
  // A canvas keeps no colour under zero alpha, so the generator offers none.
  for (let i = 0; i < w * h; i++) if (d[i * 4 + 3] === 0) d.fill(0, i * 4, i * 4 + 3);
  return { w, h, d };
};

const TOLERANCES = [0, 0, 1, 5, 32, 63, 64, 65, 128, 254, 255];

const scenarioFor = (seed: number): Scenario => {
  const rand = mulberry32(seed);
  const cw = 1 + Math.floor(rand() * 12);
  const ch = 1 + Math.floor(rand() * 10);
  const rw = 1 + Math.floor(rand() * 12);
  const rh = 1 + Math.floor(rand() * 10);
  const origin = { x: Math.floor(rand() * 9) - 3, y: Math.floor(rand() * 9) - 3 };
  const span = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const near = rand() < 0.9; // the raster overlaps the composite most of the time
  const bx4 = span(near ? 4 * (origin.x - rw + 1) : -16, near ? 4 * (origin.x + cw - 1) : 40);
  const by4 = span(near ? 4 * (origin.y - rh + 1) : -16, near ? 4 * (origin.y + ch - 1) : 40);
  // A raster staged from fractional bounds is the ceiling of them in pixels: bounds a little smaller than the raster.
  const shrink = () => (rand() < 0.5 ? 0 : 1 + Math.floor(rand() * 3));
  const bw4 = rw * 4 - shrink();
  const bh4 = rh * 4 - shrink();
  const inside = rand() < 0.85; // the click lands on the composite most of the time
  const clickX4 = inside
    ? span(4 * origin.x, 4 * (origin.x + cw) - 1)
    : span(4 * origin.x - 12, 4 * (origin.x + cw) + 12);
  const clickY4 = inside
    ? span(4 * origin.y, 4 * (origin.y + ch) - 1)
    : span(4 * origin.y - 12, 4 * (origin.y + ch) + 12);
  return {
    comp: randomImage(rand, cw, ch, rand() < 0.5),
    origin,
    raster: randomImage(rand, rw, rh, rand() < 0.5),
    bounds4: { x: bx4, y: by4, w: bw4, h: bh4 },
    pos4: { x: clickX4 - bx4, y: clickY4 - by4 },
    tolerance: TOLERANCES[Math.floor(rand() * TOLERANCES.length)],
    contiguous: rand() < 0.6,
    alpha: [1, 1, 0.5, 0.25, 0.8][Math.floor(rand() * 5)],
    color: [Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256)],
  };
};

const hex = (c: number[]) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

const allLayersArgs = (s: Scenario, extra: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance: s.tolerance,
  contiguous: s.contiguous,
  alpha: s.alpha,
  color: hex(s.color),
  pos: { x: s.pos4.x / 4, y: s.pos4.y / 4 },
  sampleAllLayers: true,
  layerBounds: { x: s.bounds4.x / 4, y: s.bounds4.y / 4, width: s.bounds4.w / 4, height: s.bounds4.h / 4 },
  ...extra,
});

const runBucket = (s: Scenario, args: FillToolArgs, sample = true) => {
  const documentSample: DocumentSample = { bitmap: toBitmap(s.comp), x: s.origin.x, y: s.origin.y };
  const [canvas] = paintBucket({
    bitmap: toBitmap(s.raster),
    size: { width: s.raster.w, height: s.raster.h },
    ...(sample ? { documentSample } : {}),
  })(args as unknown as ToolArgs);
  return readPixelSource(canvas)!.data;
};

const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  a.length === b.length && Array.from(a).every((v, i) => v === b[i]);

beforeEach(() => {
  stubPixelOffscreenCanvas();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('All Layers processor against an independent model', () => {
  it(`paints exactly the raster pixels whose centre is on a matched composite pixel (${SEEDS} seeds)`, () => {
    const disagreements: string[] = [];
    let painted = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const s = scenarioFor(seed);
      const model = fillModel(s);
      if (!same(model, s.raster.d)) painted++;
      if (!same(runBucket(s, allLayersArgs(s)), model)) disagreements.push(`seed ${seed}`);
    }
    expect(disagreements).toEqual([]);
    // A sweep that paints nothing proves nothing.
    expect(painted).toBeGreaterThan(SEEDS / 4);
  });

  it(`multiplies the selection coverage into the opacity and never into the match (${Math.ceil(SEEDS / 2)} seeds)`, () => {
    // The pixel canvas records a path without rasterising it; refusing the fill sends the selection to its CPU rasteriser.
    vi.spyOn(PixelContext.prototype, 'fill').mockImplementation(() => {
      throw new Error('no path rasteriser');
    });
    const disagreements: string[] = [];
    let covered = 0;
    for (let seed = 1; seed <= Math.ceil(SEEDS / 2); seed++) {
      const s = scenarioFor(seed + 100_000);
      const rand = mulberry32(seed + 7);
      const x0 = Math.floor(rand() * s.raster.w);
      const y0 = Math.floor(rand() * s.raster.h);
      const x1 = x0 + 1 + Math.floor(rand() * (s.raster.w - x0));
      const y1 = y0 + 1 + Math.floor(rand() * (s.raster.h - y0));
      const half = rand() < 0.5 ? 0.5 : 0;
      const selection = {
        points: [
          [
            { x: x0 + half, y: y0 },
            { x: x1, y: y0 + half },
            { x: x1, y: y1 },
            { x: x0, y: y1 },
          ],
        ],
        featherRadius: rand() < 0.7 ? 0 : Math.floor(rand() * 3),
        antiAlias: rand() < 0.5,
      };
      const coverage = createSelectionAlphaMask(selection, { width: s.raster.w, height: s.raster.h }, selection);
      const model = fillModel(s, coverage);
      if (!same(model, s.raster.d)) covered++;
      if (!same(runBucket(s, allLayersArgs(s, { selection })), model)) disagreements.push(`seed ${seed}`);
    }
    expect(disagreements).toEqual([]);
    expect(covered).toBeGreaterThan(SEEDS / 12);
  });
});

describe('All Layers off, or a record from before the option: the legacy fill, byte for byte', () => {
  /** The legacy bucket and eraser rebuilt from the kernel, the blend and the selection mask they always used. */
  const legacyModel = (
    s: Scenario,
    toolName: string,
    pos: { x: number; y: number },
    selection: FillToolArgs['selection']
  ) => {
    const out = new Uint8ClampedArray(s.raster.d);
    const hit = createFloodFillMask(
      {
        data: new Uint8ClampedArray(s.raster.d),
        width: s.raster.w,
        height: s.raster.h,
        colorSpace: 'srgb',
      } as ImageData,
      pos,
      { tolerance: s.tolerance, contiguous: s.contiguous }
    );
    if (!hit) return out;
    const coverage = selection
      ? createSelectionAlphaMask(selection, { width: s.raster.w, height: s.raster.h }, selection)
      : null;
    for (let i = 0; i < s.raster.w * s.raster.h; i++) {
      if (!hit.mask[i]) continue;
      const covered = coverage ? coverage[i] / 255 : 1;
      if (toolName === 'paint-bucket') {
        blendPixel(out, i * 4, { r: s.color[0], g: s.color[1], b: s.color[2], a: 255 }, s.alpha * covered);
      } else {
        if (!(covered > 0)) continue;
        out[i * 4 + 3] = Math.round(out[i * 4 + 3] * (1 - Math.min(1, s.alpha) * covered));
      }
    }
    return out;
  };

  it(`matches the layer's own pixels whatever else the record or the call carries (${SEEDS} seeds)`, () => {
    const disagreements: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const s = scenarioFor(seed + 200_000);
      const rand = mulberry32(seed + 11);
      const pos = {
        x: Math.floor(rand() * (s.raster.w + 2)) - 1 + (rand() < 0.5 ? 0.5 : 0),
        y: Math.floor(rand() * (s.raster.h + 2)) - 1,
      };
      const toolName = rand() < 0.5 ? 'paint-bucket' : 'magic-eraser';
      const tool = toolName === 'paint-bucket' ? paintBucket : magicEraser;
      const variant = Math.floor(rand() * 4);
      const extra: Partial<FillToolArgs> =
        variant === 0
          ? {}
          : variant === 1
            ? { sampleAllLayers: false }
            : variant === 2
              ? { sampleAllLayers: false, layerBounds: { x: 3, y: 4, width: 5, height: 6 } }
              : toolName === 'magic-eraser'
                ? { sampleAllLayers: true, layerBounds: { x: 3, y: 4, width: 5, height: 6 } }
                : {};
      const args = {
        toolName,
        tolerance: s.tolerance,
        contiguous: s.contiguous,
        alpha: s.alpha,
        color: hex(s.color),
        pos,
        ...extra,
      };
      // A composite handed to a call that did not ask for one is ignored.
      const stray = rand() < 0.5 ? { documentSample: { bitmap: toBitmap(s.comp), x: s.origin.x, y: s.origin.y } } : {};
      const [canvas] = tool({
        bitmap: toBitmap(s.raster),
        size: { width: s.raster.w, height: s.raster.h },
        ...stray,
      })(args as unknown as ToolArgs);
      if (!same(readPixelSource(canvas)!.data, legacyModel(s, toolName, pos, undefined)))
        disagreements.push(`seed ${seed} ${toolName} variant ${variant}`);
    }
    expect(disagreements).toEqual([]);
  });
});

describe('All Layers definitions pinned on small, readable composites', () => {
  const RED = [255, 0, 0, 255];
  const BLUE = [0, 0, 255, 255];
  const CLEAR = [0, 0, 0, 0];
  const image = (w: number, h: number, colour: (x: number, y: number) => number[]): Img => {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(colour(x, y), (y * w + x) * 4);
    return { w, h, d };
  };
  const scenario = (over: Partial<Scenario>): Scenario => ({
    comp: image(4, 1, () => CLEAR),
    origin: { x: 0, y: 0 },
    raster: image(4, 1, () => CLEAR),
    bounds4: { x: 0, y: 0, w: 16, h: 4 },
    pos4: { x: 0, y: 0 },
    tolerance: 0,
    contiguous: true,
    alpha: 1,
    color: [255, 0, 0],
    ...over,
  });
  const fills = (s: Scenario) => {
    const out = runBucket(s, allLayersArgs(s));
    return Array.from({ length: s.raster.w * s.raster.h }, (_, i) =>
      out[i * 4] === 255 && out[i * 4 + 3] === 255 ? 'R' : '.'
    ).join('');
  };

  it('joins two parts of the layer that only the area outside it connects', () => {
    // A U of clear pixels around a blue column; the raster is the top two rows, where the two arms of the U never meet.
    const U = image(3, 3, (x, y) => (x === 1 && y < 2 ? BLUE : CLEAR));
    const s = scenario({
      comp: U,
      raster: image(3, 2, () => CLEAR),
      bounds4: { x: 0, y: 0, w: 12, h: 8 },
      pos4: { x: 0, y: 0 },
    });
    expect(fills(s)).toBe('R.R' + 'R.R');
  });

  it('matches a fully transparent composite pixel as a region of its own colour', () => {
    const s = scenario({ comp: image(4, 1, (x) => (x < 2 ? CLEAR : RED)), raster: image(4, 1, () => BLUE) });
    expect(fills(s)).toBe('RR..');
  });

  it('drops matched area outside the raster and paints nothing for a raster outside the composite', () => {
    const outside = scenario({ raster: image(4, 1, () => CLEAR), bounds4: { x: 4 * 10, y: 0, w: 16, h: 4 } });
    expect(fills(outside)).toBe('....');
    const half = scenario({
      comp: image(6, 1, () => CLEAR),
      raster: image(4, 1, () => CLEAR),
      bounds4: { x: 4 * 4, y: 0, w: 16, h: 4 },
    });
    expect(fills(half)).toBe('RR..');
  });

  it('takes the composite origin into account: a frame that starts at a negative document x', () => {
    const s = scenario({
      comp: image(4, 1, (x) => (x === 0 ? RED : CLEAR)),
      origin: { x: -2, y: 0 },
      raster: image(4, 1, () => CLEAR),
      bounds4: { x: 4 * -2, y: 0, w: 16, h: 4 },
      pos4: { x: 4 * 2, y: 0 },
    });
    // The click is document x = 0, the second composite pixel from the left edge of the frame.
    expect(fills(s)).toBe('.RRR');
  });

  it('is a single pixel when the document is one pixel', () => {
    const s = scenario({
      comp: image(1, 1, () => BLUE),
      raster: image(1, 1, () => CLEAR),
      bounds4: { x: 0, y: 0, w: 4, h: 4 },
    });
    expect(fills(s)).toBe('R');
  });

  it('keeps the tolerance edge of the kernel: a step of 2 * tolerance is in, one more is out', () => {
    const step = (n: number) => image(2, 1, (x) => (x === 0 ? [100, 100, 100, 255] : [100 + n, 100, 100, 255]));
    const inside = scenario({
      comp: step(64),
      raster: image(2, 1, () => CLEAR),
      bounds4: { x: 0, y: 0, w: 8, h: 4 },
      tolerance: 32,
    });
    const outside = scenario({
      comp: step(65),
      raster: image(2, 1, () => CLEAR),
      bounds4: { x: 0, y: 0, w: 8, h: 4 },
      tolerance: 32,
    });
    expect(fills(inside)).toBe('RR');
    expect(fills(outside)).toBe('R.');
  });

  it('gives a raster pixel the verdict of the document pixel under its centre when the bounds are fractional', () => {
    // Raster pixels 0..2 span document x 1.25 .. 3.75 over 3 pixels: their centres are 1.67, 2.5 and 3.33.
    const s = scenario({
      comp: image(5, 1, (x) => (x === 2 ? BLUE : CLEAR)),
      raster: image(3, 1, () => CLEAR),
      bounds4: { x: 5, y: 0, w: 10, h: 4 },
      pos4: { x: 0, y: 0 },
      color: [255, 0, 0],
    });
    // Click at document 1.25: composite pixel 1, region 0..1 (the blue pixel at 2 bounds it). Pixel 0 centre is in 1.
    expect(fills(s)).toBe('R..');
  });
});

describe('createAllLayersFillMask, the one question the click and the processor share', () => {
  const sampleOf = (width: number, height: number, x = 0, y = 0) =>
    ({
      bitmap: toBitmap({ w: width, h: height, d: new Uint8ClampedArray(width * height * 4).fill(255) }),
      x,
      y,
    }) as unknown as DocumentSample;
  const ask = (sample: DocumentSample, pos: { x: number; y: number }, size = { width: 2, height: 2 }) =>
    createAllLayersFillMask(sample, { x: 0, y: 0, ...size }, size, { pos, tolerance: 0, contiguous: true });

  it('answers null, not an empty match, when the click is off the composite on any side', () => {
    const sample = sampleOf(4, 3);
    expect(ask(sample, { x: 1, y: 1 })).not.toBeNull();
    for (const pos of [
      { x: -0.5, y: 1 },
      { x: 1, y: -0.5 },
      { x: 4, y: 1 },
      { x: 1, y: 3 },
      { x: Number.NaN, y: 1 },
    ]) {
      expect(ask(sample, pos)).toBeNull();
    }
  });

  it('answers null when the region exists but no raster pixel is on it, and a match when one is', () => {
    const sample = sampleOf(8, 1);
    const size = { width: 2, height: 1 };
    const farAway = createAllLayersFillMask(sample, { x: 6, y: 0, ...size }, size, {
      pos: { x: -6, y: 0 },
      tolerance: 0,
      contiguous: true,
    });
    expect(farAway).not.toBeNull();
    const none = createAllLayersFillMask(sample, { x: 20, y: 0, ...size }, size, {
      pos: { x: -20, y: 0 },
      tolerance: 0,
      contiguous: true,
    });
    expect(none).toBeNull();
  });

  it('refuses a composite over the budget with a RangeError whichever side is long, before reading a pixel', () => {
    const limit = 16_777_216;
    expect(isRasterSelectionSizeWithinBudget(4096, 4096)).toBe(true);
    expect(isRasterSelectionSizeWithinBudget(limit, 1)).toBe(true);
    expect(isRasterSelectionSizeWithinBudget(1, limit)).toBe(true);
    expect(isRasterSelectionSizeWithinBudget(4097, 4096)).toBe(false);
    expect(isRasterSelectionSizeWithinBudget(limit + 1, 1)).toBe(false);
    expect(isRasterSelectionSizeWithinBudget(1, limit + 1)).toBe(false);
    // Surfaces that were never allocated: only their size is asked, and the refusal comes before any pixel is read.
    for (const [width, height] of [
      [1, limit + 1],
      [limit + 1, 1],
      [4097, 4096],
    ]) {
      const sample = { bitmap: { width, height }, x: 0, y: 0 } as unknown as DocumentSample;
      expect(() => ask(sample, { x: 0, y: 0 })).toThrow(RangeError);
      expect(() => ask(sample, { x: 0, y: 0 })).toThrow('The document is too large to sample all layers for a fill');
    }
  });

  it.runIf(process.env.AJ_FILL_HEAVY === '1')(
    'accepts a composite of exactly the budget, 4096 by 4096, and finds its region (set AJ_FILL_HEAVY=1)',
    () => {
      const width = 4096;
      const sample = {
        bitmap: bitmapFrom({
          data: new Uint8ClampedArray(width * width * 4).fill(255),
          width,
          height: width,
          colorSpace: 'srgb',
        } as unknown as ImageData),
        x: 0,
        y: 0,
      } as unknown as DocumentSample;
      const onRaster = createAllLayersFillMask(
        sample,
        { x: 4094, y: 4094, width: 2, height: 2 },
        { width: 2, height: 2 },
        { pos: { x: 1, y: 1 }, tolerance: 0, contiguous: true }
      );
      expect(Array.from(onRaster!.mask)).toEqual([1, 1, 1, 1]);
    }
  );
});
