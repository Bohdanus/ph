import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { burn, dodge, type DodgeBurnToolArgs } from '../dodgeBurn.ts';
import { SPONGE_FLOW_DEFAULT, sponge, type SpongeToolArgs } from '../sponge.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { BitmapSource, Size } from '../../contexts/general-types.ts';

/**
 * PEWORK-200 left the live preview of Dodge, Burn and Sponge as a whole-stroke render from the
 * committed raster. These tests pin what that must mean at the processor, where every preview and
 * the commit meet: the effect is applied ONCE however many overlapping dabs a stroke has, growing a
 * stroke by one point changes pixels near the new segment only, and a render is a pure function of
 * the committed raster and the args. They go through the real processors on a recording canvas.
 * That the hook calls the processor for a preview with the same raster and the whole point list as
 * for the commit (preview/commit parity at the hook) is NOT tested here: it is pinned in
 * `useLayer.lifecycle`.
 */

const document: Size = { width: 64, height: 48 };

type MockCtx = CanvasRenderingContext2D;

class RecordingOffscreenCanvas {
  readonly buffer: Uint8ClampedArray;
  readonly ctx: MockCtx;
  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = new Uint8ClampedArray(width * height * 4);
    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      this.buffer.set((source as { pixels: Uint8ClampedArray }).pixels.subarray(0, this.buffer.length));
    }) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation(
      () => ({ data: this.buffer.slice(), width, height, colorSpace: 'srgb' }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData) => {
      this.buffer.set(image.data.subarray(0, this.buffer.length));
    }) as unknown as MockCtx['putImageData']);
    this.ctx = ctx;
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Point = { x: number; y: number };

const uniform = (rgb: [number, number, number]): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([...rgb, 255], i);
  return data;
};

/** A deterministic textured image, so a processor that touched the wrong pixel shows up. */
const textured = (): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(document.width * document.height * 4);
  let seed = 11;
  for (let i = 0; i < data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    data[i] = 50 + ((seed >>> 8) % 150);
    data[i + 1] = 40 + ((seed >>> 12) % 150);
    data[i + 2] = 30 + ((seed >>> 16) % 150);
    data[i + 3] = 255;
  }
  return data;
};

const SIZE = 12;

/** A wiggly stroke that doubles back over itself, well inside the raster. */
const stroke: Point[] = [
  { x: 14, y: 20 },
  { x: 20, y: 22 },
  { x: 26, y: 20 },
  { x: 32, y: 24 },
  { x: 38, y: 22 },
  { x: 44, y: 26 },
  { x: 38, y: 28 },
  { x: 32, y: 26 },
  { x: 26, y: 28 },
  { x: 20, y: 26 },
  { x: 26, y: 24 },
  { x: 32, y: 22 },
  { x: 38, y: 24 },
];

type Case = {
  name: string;
  render: (data: Uint8ClampedArray, points: Point[], hardness?: number) => Uint8ClampedArray;
};

const run = (processor: (params: never) => (args: never) => unknown, data: Uint8ClampedArray, args: unknown) => {
  const bitmap = { width: document.width, height: document.height, pixels: data, close: vi.fn() };
  const [canvas] = (processor as (p: unknown) => (a: unknown) => unknown[])({
    size: document,
    bitmap: bitmap as unknown as BitmapSource,
  })(args) as unknown as RecordingOffscreenCanvas[];
  return canvas!.buffer;
};

const dodgeBurnArgs = (
  toolName: 'dodge' | 'burn',
  protectTones: boolean | undefined,
  points: Point[],
  hardness: number
) =>
  ({
    toolName,
    exposure: 60,
    range: 'midtones',
    size: SIZE,
    hardness,
    points,
    ...(protectTones === undefined ? {} : { protectTones }),
  }) satisfies DodgeBurnToolArgs;

const spongeArgs = (
  mode: 'saturate' | 'desaturate',
  sceneLinear: boolean | undefined,
  points: Point[],
  hardness: number
) =>
  ({
    toolName: 'sponge',
    mode,
    flow: SPONGE_FLOW_DEFAULT,
    vibrance: false,
    size: SIZE,
    hardness,
    points,
    ...(sceneLinear === undefined ? {} : { sceneLinear }),
  }) satisfies SpongeToolArgs;

const cases: Case[] = [
  ...(['dodge', 'burn'] as const).flatMap((tool) =>
    [undefined, true].map<Case>((protectTones) => ({
      name: `${tool}${protectTones ? ' with Protect Tones' : ' (legacy)'}`,
      render: (data, points, hardness = 100) =>
        run(tool === 'dodge' ? dodge : burn, data, dodgeBurnArgs(tool, protectTones, points, hardness)),
    }))
  ),
  ...(['saturate', 'desaturate'] as const).flatMap((mode) =>
    [undefined, true].map<Case>((sceneLinear) => ({
      name: `sponge ${mode}${sceneLinear ? ' scene-linear' : ' (legacy)'}`,
      render: (data, points, hardness = 100) => run(sponge, data, spongeArgs(mode, sceneLinear, points, hardness)),
    }))
  ),
];

const pixel = (data: Uint8ClampedArray, x: number, y: number): number[] => {
  const o = (y * document.width + x) * 4;
  return [data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!];
};

const distanceToSegment = (px: number, py: number, a: Point, b: Point): number => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lengthSquared));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
};

describe.each(cases)('whole-stroke render: $name', ({ render }) => {
  it('applies the effect once at a pixel many dabs overlap, as a single dab does', () => {
    const source = uniform([194, 150, 130]);
    const whole = render(source, stroke);
    // The stroke crosses itself near (32, 24) and (26, 24); one dab there is the reference.
    for (const centre of [
      { x: 32, y: 24 },
      { x: 26, y: 24 },
      { x: 38, y: 24 },
    ]) {
      const single = render(source, [centre]);
      expect(pixel(whole, centre.x, centre.y)).toEqual(pixel(single, centre.x, centre.y));
    }
  });

  it('applies the effect once on a soft edge too: a long straight stroke is no stronger there than one dab', () => {
    // A soft tip is where summing overlapping dabs instead of taking their union shows: a pixel
    // three px off the path is reached by a dozen dabs, each with a fraction of full weight.
    const source = uniform([194, 150, 130]);
    const line = Array.from({ length: 19 }, (_, i) => ({ x: 14 + 2 * i, y: 24 }));
    const whole = render(source, line, 0);
    const effect = (data: Uint8ClampedArray, x: number, y: number) =>
      pixel(data, x, y).reduce((sum, v, c) => sum + Math.abs(v - pixel(source, x, y)[c]!), 0);
    for (const x of [24, 30, 36, 40]) {
      const single = render(source, [{ x, y: 24 }], 0);
      for (const offset of [2, 3, 4]) {
        expect(effect(whole, x, 24 + offset), `x ${x} offset ${offset}`).toBeLessThanOrEqual(
          effect(single, x, 24 + offset) + 3
        );
      }
    }
    // Sanity: the stroke does reach those pixels, so the bound above is not vacuous.
    expect(effect(whole, 30, 27)).toBeGreaterThan(0);
  });

  it('negative control: running the whole stroke over its own result applies the effect again', () => {
    const source = uniform([194, 150, 130]);
    const once = render(source, stroke);
    const twice = render(once, stroke);
    expect(pixel(twice, 32, 24)).not.toEqual(pixel(once, 32, 24));
  });

  it('does not touch a pixel outside the tip, and never writes alpha', () => {
    const source = textured();
    const out = render(source, stroke);
    const radius = SIZE / 2;
    for (let y = 0; y < document.height; y++) {
      for (let x = 0; x < document.width; x++) {
        const near = stroke.some((p, i) => distanceToSegment(x, y, p, stroke[Math.max(0, i - 1)]!) <= radius + 1);
        const before = pixel(source, x, y);
        const after = pixel(out, x, y);
        expect(after[3]).toBe(before[3]);
        if (!near) expect(after).toEqual(before);
      }
    }
  });

  it('growing the stroke by one point changes only pixels near the new segment', () => {
    const source = textured();
    const radius = SIZE / 2;
    for (let k = 2; k < stroke.length; k++) {
      const shorter = render(source, stroke.slice(0, k));
      const longer = render(source, stroke.slice(0, k + 1));
      const from = stroke[k - 1]!;
      const to = stroke[k]!;
      for (let y = 0; y < document.height; y++) {
        for (let x = 0; x < document.width; x++) {
          const changed = pixel(shorter, x, y).some((v, c) => v !== pixel(longer, x, y)[c]);
          if (changed) {
            expect(distanceToSegment(x, y, from, to), `point ${k} pixel ${x},${y}`).toBeLessThanOrEqual(radius + 2);
          }
        }
      }
    }
  });

  it('a render is a pure function of the committed raster and the args: repeated, interleaved and fresh-raster renders agree', () => {
    // This is what makes "a preview extends the previous preview" impossible at the processor: the preview of the
    // finished stroke is byte-equal to a render from an untouched copy of the raster, whatever was rendered between.
    const source = textured();
    const first = render(source, stroke);
    const growing = [3, 6, 9].map((n) => render(source, stroke.slice(0, n))); // shorter previews in between
    const again = render(source, stroke);
    const fresh = render(textured(), stroke); // a different array object with the same bytes
    expect(Array.from(again)).toEqual(Array.from(first));
    expect(Array.from(fresh)).toEqual(Array.from(first));
    // Each shorter preview is likewise what a fresh raster gives, so none of them left anything behind.
    [3, 6, 9].forEach((n, i) => {
      expect(Array.from(growing[i]!), `${n} points`).toEqual(Array.from(render(textured(), stroke.slice(0, n))));
    });
    // And the committed raster itself was not written to.
    expect(Array.from(source)).toEqual(Array.from(textured()));
  });
});
