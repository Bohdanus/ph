import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { SMUDGE_MAX_DABS, emitResumableStrokeDabs, emitStrokeDabs } from '../../util/smudge-spline.ts';
import type { Point, Pos, Size } from '../../contexts/general-types.ts';
import type { DocumentSample } from '../documentSample.ts';
import {
  SMUDGE_PREVIEW_IDLE_MS,
  SMUDGE_PREVIEW_MAX_PIXELS,
  createSmudgePreviewSession,
  type SmudgePreviewSession,
} from '../smudge-preview-session.ts';
import type { SmudgeMode, SmudgeToolArgs } from '../smudge.ts';
import { smudgeTool } from '../smudgeV2.ts';

/**
 * PEWORK-1403: a live Smudge preview resumes from kept engine state. The one claim that matters is that
 * no preview differs from a full render of the same points, so every case here renders both and compares
 * bytes and position; `stats()` then proves that the resumed path is the one that ran.
 */
type MockCtx = CanvasRenderingContext2D;
type Raster = { width: number; height: number; pixels: Uint8ClampedArray };

/** An `OffscreenCanvas` with real integer-offset copies; reads outside it are transparent, as in a browser. */
class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    const ctx = createPixelCanvasContext(this);
    const copy = (from: Raster, to: Raster, dx: number, dy: number) => {
      const left = Math.max(0, dx);
      const right = Math.min(to.width, dx + from.width);
      if (right <= left) return;
      for (let y = Math.max(0, dy); y < Math.min(to.height, dy + from.height); y++) {
        const start = ((y - dy) * from.width + left - dx) * 4;
        to.pixels.set(from.pixels.subarray(start, start + (right - left) * 4), (y * to.width + left) * 4);
      }
    };
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown, dx = 0, dy = 0) =>
      copy(source as Raster, this, dx, dy)) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation((x: number, y: number, w: number, h: number) => {
      const out = { width: w, height: h, pixels: new Uint8ClampedArray(w * h * 4) };
      copy(this, out, -x, -y);
      return { data: out.pixels, width: w, height: h, colorSpace: 'srgb' } as ImageData;
    });
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) =>
      copy({ width: image.width, height: image.height, pixels: image.data }, this, x, y)) as MockCtx['putImageData']);
    this.ctx = ctx;
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const noise = (size: Size, seed: number): Raster => {
  const random = mulberry32(seed);
  const pixels = new Uint8ClampedArray(size.width * size.height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = random() < 0.2 ? 0 : 30 + Math.floor(random() * 226);
    if (alpha === 0) continue;
    for (let channel = 0; channel < 3; channel++) pixels[i + channel] = Math.floor(random() * 256);
    pixels[i + 3] = alpha;
  }
  return { ...size, pixels };
};

type Scene = { layer: Raster; sample?: DocumentSample };

const render = (scene: Scene, args: SmudgeToolArgs, smudgePreview?: SmudgePreviewSession) => {
  const [canvas, pos] = smudgeTool({
    bitmap: scene.layer as unknown as ImageBitmap,
    size: { width: scene.layer.width, height: scene.layer.height },
    ...(scene.sample ? { documentSample: scene.sample } : {}),
    ...(smudgePreview ? { smudgePreview } : {}),
  })(args);
  const { width, height, pixels } = canvas as unknown as PixelCanvas;
  return { width, height, pixels, pos };
};

/** Render with the session and in full; fail on the first differing byte (a whole-array matcher is far slower). */
const expectSame = (scene: Scene, args: SmudgeToolArgs, session: SmudgePreviewSession, label = ''): void => {
  const resumed = render(scene, args, session);
  const full = render(scene, args);
  expect([resumed.width, resumed.height, resumed.pos], label).toEqual([full.width, full.height, full.pos]);
  expect(Buffer.compare(Buffer.from(resumed.pixels.buffer), Buffer.from(full.pixels.buffer)), label).toBe(0);
};

const stroke = (points: Point[], extra: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => ({
  toolName: 'smudge',
  algorithm: 2,
  size: 12,
  hardness: 40,
  strength: 80,
  mode: 'normal',
  fingerPainting: false,
  color: '#3366cc',
  points,
  ...extra,
});

/** Feed `points` one at a time, as pointer moves do. */
const feed = (
  scene: Scene,
  points: Point[],
  extra: Partial<SmudgeToolArgs>,
  session: SmudgePreviewSession,
  label = ''
) => {
  for (let count = 1; count <= points.length; count++) {
    expectSame(scene, stroke(points.slice(0, count), extra), session, `${label} after ${count} points`);
  }
};

const zigzag = (count: number): Point[] =>
  Array.from({ length: count }, (_, i) => ({ x: 20 + (i % 2) * 50 + i * 0.3, y: 20 + ((i * 7) % 40) }));

const sized = { width: 100, height: 80 };
let session: SmudgePreviewSession;

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
  session = createSmudgePreviewSession();
});
afterEach(() => {
  session.release();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('emitResumableStrokeDabs', () => {
  it('emits the historical dabs, and its stable prefix survives any appended point', () => {
    const random = mulberry32(14031);
    for (let trial = 0; trial < 60; trial++) {
      const diameter = 1 + random() * 40;
      const points: Point[] = [];
      let kept: { x: number; y: number; step: number }[] = [];
      for (let i = 0; i < 12; i++) {
        const last = points[points.length - 1];
        points.push(last && random() < 0.2 ? { ...last } : { x: random() * 200, y: random() * 200 });
        const { dabs, stableCount } = emitResumableStrokeDabs(points, { diameter });
        expect(dabs).toEqual(emitStrokeDabs(points, { diameter }));
        expect(stableCount).toBeGreaterThanOrEqual(kept.length);
        expect(dabs.slice(0, kept.length)).toEqual(kept);
        kept = dabs.slice(0, stableCount);
      }
    }
  });

  it('claims nothing stable once maxDabs widens the step, where an append moves the early dabs', () => {
    const options = { diameter: 1, maxDabs: 50 };
    const points = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ];
    expect(emitResumableStrokeDabs(points, options).stableCount).toBeGreaterThan(1);
    const wide = [...points, { x: 40, y: 0 }];
    const wider = [...wide, { x: 60, y: 0 }];
    expect(emitResumableStrokeDabs(wide, options).stableCount).toBe(0);
    expect(emitStrokeDabs(wider, options)[1]).not.toEqual(emitStrokeDabs(wide, options)[1]);
  });
});

describe('Smudge preview session', () => {
  it('equals a full render after every point of random strokes, whatever the options and geometry', () => {
    const random = mulberry32(1403);
    const modes: SmudgeMode[] = ['normal', 'darken', 'lighten', 'hue', 'saturation', 'color', 'luminosity'];
    let resumed = 0;
    let sampled = 0;
    let grown = 0;
    for (let trial = 0; trial < 35; trial++) {
      const layer = noise({ width: 20 + Math.floor(random() * 60), height: 20 + Math.floor(random() * 60) }, trial + 1);
      const layerBounds: Pos = {
        x: Math.floor(random() * 60) + (trial % 5 === 0 ? 0.5 : 0),
        y: Math.floor(random() * 60) - 20,
        width: layer.width,
        height: layer.height,
      };
      const documentBounds: Pos = { x: 0, y: 0, width: 120, height: 100 };
      const sampleAllLayers = trial % 4 === 1;
      const scene: Scene = {
        layer,
        ...(sampleAllLayers
          ? {
              sample: { bitmap: noise({ width: 120, height: 100 }, 900 + trial) as unknown as ImageBitmap, x: 0, y: 0 },
            }
          : {}),
      };
      // Integer origins for sampled strokes: the mock canvas copies whole pixels only.
      if (sampleAllLayers) layerBounds.x = Math.floor(layerBounds.x);
      const extra: Partial<SmudgeToolArgs> = {
        size: 1 + Math.floor(random() * 24),
        hardness: Math.floor(random() * 101),
        strength: trial % 6 === 0 ? 100 : 1 + Math.floor(random() * 99),
        mode: modes[trial % modes.length],
        fingerPainting: trial % 3 === 0,
        sampleAllLayers,
        ...(trial % 7 === 2 ? {} : { layerBounds, documentBounds, clipToDocument: trial % 2 === 0 }),
      };
      if (sampleAllLayers) Object.assign(extra, { layerBounds, documentBounds });

      const points: Point[] = [{ x: random() * layer.width, y: random() * layer.height }];
      while (points.length < 10) {
        const last = points[points.length - 1];
        const kind = random();
        if (kind < 0.12) points.push({ ...last });
        else if (kind < 0.18) points.push({ x: Number.NaN, y: last.y });
        else if (kind < 0.3) points.push({ x: random() * 300 - 100, y: random() * 300 - 100 });
        else points.push({ x: last.x + random() * 30 - 15, y: last.y + random() * 30 - 15 });
        if (Number.isNaN(points[points.length - 1].x)) points.push({ x: last.x + 3, y: last.y - 2 });
      }
      const own = createSmudgePreviewSession();
      feed(scene, points, extra, own, `trial ${trial}`);
      resumed += own.stats().resumed;
      if (sampleAllLayers) sampled += own.stats().resumed;
      if (render(scene, stroke(points, extra)).pos) grown += 1;
      own.release();
    }
    // Not a vacuous pass: the resumed path, the composite path and layer growth all really ran.
    expect(resumed).toBeGreaterThan(200);
    expect(sampled).toBeGreaterThan(40);
    expect(grown).toBeGreaterThan(3);
  });

  it('runs only the unstable end of the stroke, so engine work per move does not grow', () => {
    const scene = { layer: noise(sized, 7) };
    const points = zigzag(120);
    const work: number[] = [];
    for (let count = 1; count <= points.length; count++) {
      const before = session.stats().dabsRun;
      render(scene, stroke(points.slice(0, count)), session);
      work.push(session.stats().dabsRun - before);
    }
    const total = emitStrokeDabs(points, { diameter: 12 }).length;
    expect(session.stats()).toMatchObject({ rebuilt: 1, resumed: 119 });
    expect(Math.max(...work.slice(60))).toBeLessThanOrEqual(Math.max(...work.slice(2, 60)) * 1.1);
    expect(Math.max(...work)).toBeLessThan(total / 20);
    expectSame(scene, stroke(points), session);
  });

  it('keeps matching as the stroke walks its window outward on every side', () => {
    const scene = { layer: noise({ width: 700, height: 600 }, 8) };
    const spiral = Array.from({ length: 26 }, (_, i) => ({
      x: 350 + Math.cos(i * 0.9) * i * 13,
      y: 300 + Math.sin(i * 0.9) * i * 11,
    }));
    feed(scene, spiral, { size: 9 }, session);
    expect(session.stats().rebuilt).toBe(1);
  });

  it('starts again past the dab cap, where appending a point moves the early dabs', () => {
    const scene = { layer: noise({ width: 60, height: 12 }, 9) };
    // 0.5 px steps: the step widens beyond 0.5 * (SMUDGE_MAX_DABS - 1) px of path.
    const lap = 1000;
    const laps = Math.ceil((0.5 * SMUDGE_MAX_DABS) / lap) + 2;
    const points = Array.from({ length: laps + 1 }, (_, i) => ({ x: i % 2 === 0 ? 5 : 5 + lap, y: 3 + (i % 5) }));
    const extra = { size: 2, layerBounds: undefined };
    for (const count of [laps - 4, laps - 3]) expectSame(scene, stroke(points.slice(0, count), extra), session);
    expect(session.stats()).toMatchObject({ resumed: 1, rebuilt: 1 });
    for (const count of [laps, laps + 1]) expectSame(scene, stroke(points.slice(0, count), extra), session);
    expect(session.stats()).toMatchObject({ resumed: 1, rebuilt: 1, residentBytes: 0 });
  });

  it('starts again when the consumed dabs differ, even with the same number of points', () => {
    const scene = { layer: noise(sized, 10) };
    const points = zigzag(10);
    expectSame(scene, stroke(points), session);
    expectSame(scene, stroke(points.map((p, i) => (i === 3 ? { x: p.x + 1e-9, y: p.y } : p))), session);
    expectSame(scene, stroke(points.slice(0, 4)), session);
    expect(session.stats()).toMatchObject({ resumed: 0, rebuilt: 3 });
  });

  it.each<[string, Partial<SmudgeToolArgs>]>([
    ['size', { size: 13 }],
    ['hardness', { hardness: 41 }],
    ['strength', { strength: 81 }],
    ['mode', { mode: 'darken' }],
    ['finger painting', { fingerPainting: true }],
    ['colour', { color: '#ff0000' }],
    ['document frame', { documentBounds: { x: 0, y: 0, width: 45, height: 70 } }],
    ['layer position', { layerBounds: { x: 1, y: 0, ...sized } }],
    ['clipping', { clipToDocument: false }],
  ])('starts again when the %s changes', (_name, change) => {
    const scene = { layer: noise(sized, 11) };
    const base = {
      layerBounds: { x: 0, y: 0, ...sized },
      documentBounds: { x: 0, y: 0, width: 50, height: 70 },
      clipToDocument: true,
    };
    const points = zigzag(8);
    expectSame(scene, stroke(points, base), session);
    expectSame(scene, stroke([...points, { x: 40, y: 40 }], { ...base, ...change }), session);
    expect(session.stats()).toMatchObject({ resumed: 0, rebuilt: 2 });
  });

  it('starts again for other layer pixels, for a raster edited in place, and for another composite', () => {
    const points = zigzag(8);
    const layer = noise(sized, 12);
    expectSame({ layer }, stroke(points), session);
    // Undo or a layer switch: another bitmap.
    expectSame({ layer: noise(sized, 13) }, stroke(points), session);
    expectSame({ layer }, stroke(points), session);
    // One byte, same object.
    layer.pixels[(30 * sized.width + 40) * 4 + 3] ^= 0x40;
    expectSame({ layer }, stroke(points), session);
    expect(session.stats()).toMatchObject({ resumed: 0, rebuilt: 4 });

    const extra = {
      sampleAllLayers: true,
      layerBounds: { x: 0, y: 0, ...sized },
      documentBounds: { x: 0, y: 0, ...sized },
    };
    const sample = (seed: number) => ({ bitmap: noise(sized, seed) as unknown as ImageBitmap, x: 0, y: 0 });
    const first = sample(1);
    expectSame({ layer, sample: first }, stroke(points, extra), session);
    expectSame({ layer, sample: first }, stroke(points, extra), session);
    expect(session.stats()).toMatchObject({ resumed: 1, rebuilt: 5 });
    expectSame({ layer, sample: sample(2) }, stroke(points, extra), session);
    expect(session.stats()).toMatchObject({ resumed: 1, rebuilt: 6 });
  });

  it('keeps nothing for a stroke over its pixel limit, which still previews in full', () => {
    const points = [
      { x: 5, y: 5 },
      { x: 9, y: 5 },
    ];
    const plan = {
      dabs: [],
      stableDabCount: 1,
      region: { x: 0, y: 0, width: SMUDGE_PREVIEW_MAX_PIXELS + 1, height: 1 },
      diameter: 1,
      hardness: 1,
      strength: 1,
      flow: 1,
      textureRadius: 0,
      textureAmount: 1,
    };
    expectSame({ layer: noise(sized, 14) }, stroke(points), session);
    expect(session.stats().residentBytes).toBeGreaterThan(0);
    const outcome = session.render({
      pixels: new Uint8ClampedArray(4),
      plan,
      args: stroke(points),
      size: sized,
      window: { left: 0, top: 0, right: 0, bottom: 0 },
      readLayer: () => null,
    });
    expect(outcome).toBe('unsupported');
    expect(session.stats().residentBytes).toBe(0);
  });

  it('falls back to a full render, with untouched input, when it cannot allocate', () => {
    const scene = { layer: noise(sized, 15) };
    const points = zigzag(6);
    expectSame(scene, stroke(points.slice(0, 5)), session);
    const RealFloat32Array = Float32Array;
    let failures = 1;
    vi.stubGlobal(
      'Float32Array',
      new Proxy(RealFloat32Array, {
        construct(target, argv, newTarget) {
          if (failures-- > 0) throw new RangeError('Array buffer allocation failed');
          return Reflect.construct(target, argv, newTarget) as object;
        },
      })
    );
    const resumed = render(scene, stroke(points), session);
    vi.stubGlobal('Float32Array', RealFloat32Array);
    expect(failures).toBeLessThan(1);
    expect(session.stats().residentBytes).toBe(0);
    expect(Buffer.from(resumed.pixels.buffer).equals(Buffer.from(render(scene, stroke(points)).pixels.buffer))).toBe(
      true
    );
  });

  it('gives its memory back on release and when left idle, and works again afterwards', () => {
    vi.useFakeTimers();
    const scene = { layer: noise(sized, 16) };
    const points = zigzag(6);
    expectSame(scene, stroke(points.slice(0, 4)), session);
    expect(session.stats().residentBytes).toBeGreaterThan(0);
    session.release();
    expect(session.stats().residentBytes).toBe(0);
    expectSame(scene, stroke(points.slice(0, 5)), session);
    vi.advanceTimersByTime(SMUDGE_PREVIEW_IDLE_MS - 1);
    expect(session.stats().residentBytes).toBeGreaterThan(0);
    vi.advanceTimersByTime(1);
    expect(session.stats().residentBytes).toBe(0);
    expectSame(scene, stroke(points), session);
  });
});
