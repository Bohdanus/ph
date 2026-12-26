import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask } from '../fill.ts';
import type { DocumentSample } from '../documentSample.ts';
import { bitmapFrom, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * The pixel an All Layers record asks about is the one that was clicked, however the raster's origin and the document
 * frame fall, over seeded bounds with every bit of a double in them (a short generator draws values whose low bits are
 * zero, which makes every sum exact and hides the error).
 *
 * What FillToolArea records is the click, as a document point, minus the origin of the raster; the processor adds the
 * origin back and takes the frame off. Each pixel of the composite has a colour of its own, so a fill at tolerance 0 is the
 * pixel asked about, and the raster pixels that come back are the ones whose centre lies over it.
 * `FILL_SEED_SWEEP=200000` raises the number of seeds.
 */

const SEEDS = Number(process.env.FILL_SEED_SWEEP ?? 2000);
const W = 6;
const H = 5;

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/** A uniform double in [0, 1) with 53 random bits. */
const fullBits = (rand: () => number) => () =>
  (Math.floor(rand() * 2 ** 26) * 2 ** 27 + Math.floor(rand() * 2 ** 27)) / 2 ** 53;

const composite = (origin: { x: number; y: number }): DocumentSample => {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) data.set([20 + x * 30, 20 + y * 40, 90, 255], (y * W + x) * 4);
  return { bitmap: bitmapFrom({ data, width: W, height: H, colorSpace: 'srgb' } as unknown as ImageData), ...origin };
};

type Draw = {
  tag: string;
  frame: { x: number; y: number };
  bounds: { x: number; y: number };
  /** The click in the composite's own pixels, as the pointer reports it. */
  click: { x: number; y: number };
};

/** Whether a raster pixel centre could lie on the edge between two composite pixels, where the last bit decides. */
const nearEdge = (value: number) => {
  const fraction = value - Math.floor(value);
  return fraction < 1e-6 || fraction > 1 - 1e-6;
};

const drawFor = (seed: number): Draw | null => {
  const rand = fullBits(mulberry32(seed * 7919 + 13));
  const flat = mulberry32(seed * 104729 + 7);
  const span = (lo: number, hi: number) => lo + rand() * (hi - lo);
  const pick = (extent: number) => Math.floor(flat() * extent);
  // The frame's origin, whole or on a fraction: under a pixel from zero (where a sum with a click crosses into a larger
  // binade and rounds), a few pixels out, or a few hundred.
  const reach = [0.7, 4, 300][pick(3)];
  const wholeFrame = flat() < 0.5;
  const frame = wholeFrame
    ? { x: Math.floor(span(-reach, reach)), y: Math.floor(span(-reach, reach)) }
    : { x: span(-reach, reach), y: span(-reach, reach) };
  const mode = seed % 3;
  const click =
    mode === 0
      ? { x: pick(W), y: pick(H) }
      : mode === 1
        ? { x: pick(W) + [0.25, 0.5, 0.75][pick(3)], y: pick(H) + [0.25, 0.5, 0.75][pick(3)] }
        : { x: pick(W) + span(0.001, 0.999), y: pick(H) + span(0.001, 0.999) };
  // The raster starts a few pixels before the click, on a fraction of a pixel, so that some of it is over the click.
  const bounds = {
    x: frame.x + Math.floor(click.x) - pick(W) + rand(),
    y: frame.y + Math.floor(click.y) - pick(H) + rand(),
  };
  if (nearEdge(bounds.x - frame.x + 0.5) || nearEdge(bounds.y - frame.y + 0.5)) return null;
  return { tag: `seed ${seed} mode ${mode}`, frame, bounds, click };
};

const asked = (draw: Draw) => {
  // The writer: the click as a document point, then rebased on the raster's origin by plain subtraction.
  const documentPoint = { x: draw.click.x + draw.frame.x, y: draw.click.y + draw.frame.y };
  const pos = { x: documentPoint.x - draw.bounds.x, y: documentPoint.y - draw.bounds.y };
  return createAllLayersFillMask(
    composite(draw.frame),
    { ...draw.bounds, width: W, height: H },
    { width: W, height: H },
    { pos, tolerance: 0, contiguous: true }
  );
};

/** The raster pixels whose centre lies over the composite pixel that holds the click. */
const expected = (draw: Draw) => {
  const column = Math.floor(draw.click.x);
  const row = Math.floor(draw.click.y);
  const mask = new Uint8Array(W * H);
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++) {
      const over = {
        x: Math.floor(draw.bounds.x - draw.frame.x + i + 0.5),
        y: Math.floor(draw.bounds.y - draw.frame.y + j + 0.5),
      };
      if (over.x === column && over.y === row) mask[j * W + i] = 1;
    }
  return mask;
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the pixel an All Layers record asks about', () => {
  it(`is the one that was clicked, for whole, quarter and arbitrary clicks (${SEEDS} seeds)`, () => {
    const wrong: string[] = [];
    let reached = 0;
    let drawn = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const draw = drawFor(seed);
      if (!draw) continue;
      drawn++;
      const mask = expected(draw);
      const found = asked(draw);
      if (mask.some(Boolean)) reached++;
      const got = found ? Array.from(found.mask) : new Array(W * H).fill(0);
      if (got.join('') !== Array.from(mask).join('')) wrong.push(`${draw.tag}: ${JSON.stringify(draw)}`);
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(drawn).toBeGreaterThan(SEEDS * 0.9);
    // Enough of the clicks have a raster pixel over them for the comparison to be one.
    expect(reached).toBeGreaterThan(SEEDS / 4);
  });

  it('is the pixel below a click that is a hundredth short of the next one, not the next one', () => {
    const draw: Draw = {
      tag: 'short',
      frame: { x: 0, y: 0 },
      bounds: { x: -2.15685424949238, y: -1.1 },
      click: { x: 3.99, y: 2.99 },
    };

    expect(Array.from(asked(draw)!.mask)).toEqual(Array.from(expected(draw)));
    expect(expected(draw).some(Boolean)).toBe(true);
  });
});

/**
 * The same at a large coordinate, where the error of the sum is larger than at the small ones above: a document 4096
 * pixels wide, a click anywhere along it, a raster of a dozen pixels over the click.
 */
const WIDE = 4096;
const wideComposite = (origin: { x: number; y: number }): DocumentSample => {
  const data = new Uint8ClampedArray(WIDE * 4);
  for (let x = 0; x < WIDE; x++) data.set([x & 255, x >> 8, 7, 255], x * 4);
  return {
    bitmap: bitmapFrom({ data, width: WIDE, height: 1, colorSpace: 'srgb' } as unknown as ImageData),
    ...origin,
  };
};

describe('the pixel an All Layers record asks about, along a wide document', () => {
  it(`is the one that was clicked (${Math.ceil(SEEDS / 4)} seeds)`, () => {
    const wrong: string[] = [];
    let reached = 0;
    for (let seed = 1; seed <= Math.ceil(SEEDS / 4); seed++) {
      const rand = fullBits(mulberry32(seed * 6151 + 5));
      const flat = mulberry32(seed * 32749 + 3);
      const column = 8 + Math.floor(flat() * (WIDE - 16));
      const frame = { x: flat() < 0.5 ? 0 : (rand() - 0.5) * 100, y: 0 };
      // The raster is twelve pixels wide and starts a little before the click, on a fraction of a pixel.
      const bounds = { x: frame.x + column - 6 + rand(), y: 0 };
      const edge = bounds.x - frame.x + 0.5;
      if (edge - Math.floor(edge) < 1e-6 || edge - Math.floor(edge) > 1 - 1e-6) continue;
      const click = { x: column, y: 0 };
      // The writer: the click as a document point, rebased on the raster's origin by plain subtraction.
      const pos = { x: click.x + frame.x - bounds.x, y: 0.5 };
      const found = createAllLayersFillMask(
        wideComposite(frame),
        { ...bounds, width: 12, height: 1 },
        { width: 12, height: 1 },
        { pos, tolerance: 0, contiguous: true }
      );
      const model = Array.from({ length: 12 }, (_, i) => (Math.floor(bounds.x - frame.x + i + 0.5) === column ? 1 : 0));
      if (model.some(Boolean)) reached++;
      const got = found ? Array.from(found.mask) : new Array(12).fill(0);
      if (got.join('') !== model.join(''))
        wrong.push(`seed ${seed}: column ${column} frame ${frame.x} bounds ${bounds.x}`);
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(reached).toBeGreaterThan(SEEDS / 8);
  });
});
