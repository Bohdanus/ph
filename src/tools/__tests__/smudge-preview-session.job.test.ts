// Goes to: src/tools/__tests__/smudge-preview-session.job.test.ts
// Registration: none (a src/ test; no REVIEWED / BUDGETED / Windows skip-map entry is needed).
// Runtime: about 2 s. No canvas is involved: jobs are built from typed arrays, as `smudgeV2` builds them.
// Kills: K05 K06 K08 K09 K14 K15 T01 T14 T15 M03 M05 M07. Equivalent and left alive: K01 K02 T08 T10 T17.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DocumentSample } from '../documentSample.ts';
import {
  createSmudgePreviewSession,
  type SmudgePreviewJob,
  type SmudgePreviewSession,
} from '../smudge-preview-session.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { applySmudgePickupToRegion, type PixelRect, type SmudgePickupPlan } from '../smudgePickup.ts';
import { planSmudgeV2, smudgeRetentionForStrength, smudgeWriteWindow } from '../smudgeV2.ts';

/**
 * PEWORK-1403, one level below `smudgeTool`: the session is handed the same job `smudgeV2` hands it and answers with
 * the region bytes and the rectangle it wrote. The full engine run over the same job is the oracle, so every case
 * states what the resumed state must notice, not how the session notices it.
 */
type Point = { x: number; y: number };
type Raster = { width: number; height: number; pixels: Uint8ClampedArray };
type Composite = { raster: Raster; x: number; y: number };
type Scene = { layer: Raster; composite?: Composite };

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Noise whose alpha is drawn from `[low, 255]`, with `holes` of the pixels fully transparent. */
const noise = (width: number, height: number, seed: number, low = 30, holes = 0.2): Raster => {
  const random = mulberry32(seed);
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    if (random() < holes) continue;
    for (let channel = 0; channel < 3; channel++) pixels[i + channel] = Math.floor(random() * 256);
    pixels[i + 3] = low + Math.floor(random() * (256 - low));
  }
  return { width, height, pixels };
};

/** The bytes of `region` (layer coordinates) from `source`, whose pixel (0, 0) sits at `origin`; transparent outside. */
const regionOf = (source: Raster, region: PixelRect, origin: Point = { x: 0, y: 0 }): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(region.width * region.height * 4);
  for (let row = 0; row < region.height; row++) {
    for (let col = 0; col < region.width; col++) {
      const x = region.x + col - origin.x;
      const y = region.y + row - origin.y;
      if (x < 0 || y < 0 || x >= source.width || y >= source.height) continue;
      const from = (y * source.width + x) * 4;
      out.set(source.pixels.subarray(from, from + 4), (row * region.width + col) * 4);
    }
  }
  return out;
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

/** A document far larger than the layer, so that a stroke may walk away from it on every side. */
const WIDE: Partial<SmudgeToolArgs> = {
  layerBounds: { x: 0, y: 0, width: 300, height: 200 },
  documentBounds: { x: -2000, y: -2000, width: 4300, height: 4200 },
  clipToDocument: false,
};

type Built = {
  job: SmudgePreviewJob;
  plan: SmudgePickupPlan;
  /** What a full render of this job leaves in `pixels`, and the rectangle it reports. */
  full: () => { pixels: Uint8ClampedArray; dirty: ReturnType<typeof applySmudgePickupToRegion> };
};

/** The job `smudgeV2` builds for `args` over `scene`; `edit` may change the plan before it is used. */
const build = (
  scene: Scene,
  args: SmudgeToolArgs,
  edit?: (plan: SmudgePickupPlan) => SmudgePickupPlan
): Built | null => {
  const { layer, composite } = scene;
  const base = planSmudgeV2(args, layer.width, layer.height);
  if (!base) return null;
  const plan = edit ? edit(base) : base;
  const engineArgs = {
    ...args,
    infiniteCarry: smudgeRetentionForStrength(args.strength).infinite,
    preserveTexture: false,
  };
  const bounds = args.layerBounds!;
  const offset = composite ? { x: composite.x - bounds.x, y: composite.y - bounds.y } : undefined;
  const source: DocumentSample | undefined = composite
    ? { bitmap: composite.raster as unknown as ImageBitmap, x: composite.x, y: composite.y }
    : undefined;
  const job: SmudgePreviewJob = {
    pixels: regionOf(layer, plan.region),
    plan,
    args: engineArgs,
    size: { width: layer.width, height: layer.height },
    window: smudgeWriteWindow(args, layer.width, layer.height),
    readLayer: (rect) => regionOf(layer, rect),
    ...(composite && source && offset
      ? { sample: { source, read: (rect: PixelRect) => regionOf(composite.raster, rect, offset) } }
      : {}),
  };
  return {
    job,
    plan,
    full: () => {
      const pixels = regionOf(layer, plan.region);
      const pickup = composite && offset ? regionOf(composite.raster, plan.region, offset) : undefined;
      return { pixels, dirty: applySmudgePickupToRegion(pixels, plan, engineArgs, pickup) };
    },
  };
};

/** Render `built` in `session` and demand the full render's bytes and the full render's written rectangle. */
const expectLikeFull = (session: SmudgePreviewSession, built: Built, label: string): void => {
  const answer = session.render(built.job);
  const full = built.full();
  expect(answer, label).not.toBe('unsupported');
  if (answer === 'unsupported') return;
  expect(Buffer.compare(Buffer.from(built.job.pixels.buffer), Buffer.from(full.pixels.buffer)), label).toBe(0);
  expect(answer.dirty, label).toEqual(full.dirty);
};

/** The byte length of every typed array `run` allocates by length, in order. */
const counting = (run: () => unknown): number[] => {
  const made: number[] = [];
  const watch = <T extends typeof Float32Array | typeof Uint8Array | typeof Uint8ClampedArray | typeof Uint32Array>(
    type: T
  ): T =>
    new Proxy(type, {
      construct(target, argv, newTarget) {
        const array = Reflect.construct(target, argv, newTarget) as { byteLength: number };
        if (typeof argv[0] === 'number') made.push(array.byteLength);
        return array;
      },
    });
  const real = { Float32Array, Uint8Array, Uint8ClampedArray, Uint32Array };
  for (const [name, type] of Object.entries(real)) vi.stubGlobal(name, watch(type));
  try {
    run();
  } finally {
    for (const [name, type] of Object.entries(real)) vi.stubGlobal(name, type);
  }
  return made;
};

const sessions: SmudgePreviewSession[] = [];
const fresh = (limit?: number) => {
  const session = createSmudgePreviewSession(limit);
  sessions.push(session);
  return session;
};
afterEach(() => {
  for (const session of sessions.splice(0)) session.release();
  vi.unstubAllGlobals();
});

describe('Smudge preview session jobs against the full engine', () => {
  it.each([
    ['right', { x: 40, y: 0 }],
    ['left', { x: -40, y: 0 }],
    ['down', { x: 0, y: 40 }],
    ['up', { x: 0, y: -40 }],
    ['down and left', { x: -30, y: 30 }],
  ])('walking %s outgrows its window and still resumes, with the rectangle a full render reports', (_name, step) => {
    const scene: Scene = { layer: noise(300, 200, 5) };
    const session = fresh();
    const points: Point[] = [{ x: 150, y: 100 }];
    const moves = 8;
    for (let move = 0; move < moves; move++) {
      const last = points[points.length - 1];
      points.push({ x: last.x + step.x, y: last.y + step.y });
      const built = build(scene, stroke([...points], WIDE));
      expectLikeFull(session, built!, `${_name} move ${move}`);
    }
    // One build, and every later move continued from it: growing the window is not a reason to start again.
    expect(session.stats()).toMatchObject({ rebuilt: 1, resumed: moves - 1 });
  });

  it.each([
    ['right', (r: PixelRect): Point => ({ x: r.x + r.width - 1, y: r.y + (r.height >> 1) }), { x: 3, y: 0 }],
    ['left', (r: PixelRect): Point => ({ x: r.x, y: r.y + (r.height >> 1) }), { x: -3, y: 0 }],
    ['bottom', (r: PixelRect): Point => ({ x: r.x + (r.width >> 1), y: r.y + r.height - 1 }), { x: 0, y: 3 }],
    ['top', (r: PixelRect): Point => ({ x: r.x + (r.width >> 1), y: r.y }), { x: 0, y: -3 }],
  ])('notices a byte edited in place on the %s edge of the pixels it holds', (_name, edge, reach) => {
    const scene: Scene = { layer: noise(300, 200, 6) };
    const session = fresh();
    const first = stroke(
      [
        { x: 150, y: 100 },
        { x: 160, y: 100 },
      ],
      WIDE
    );
    expectLikeFull(session, build(scene, first)!, 'first move');
    const region = planSmudgeV2(first, 300, 200)!.region;
    const at = edge(region);
    const pixel = (at.y * 300 + at.x) * 4;
    scene.layer.pixels.set([255 - scene.layer.pixels[pixel], 17, 240, 255], pixel);
    // The next point puts a dab where it reads the edited pixel, and the window then reaches past the old edge.
    const next = stroke(
      [
        { x: 150, y: 100 },
        { x: 160, y: 100 },
        { x: at.x + reach.x, y: at.y + reach.y },
      ],
      WIDE
    );
    expectLikeFull(session, build(scene, next)!, `edit on the ${_name} edge`);
  });

  it('starts again when an earlier dab differs by one number, whichever it is', () => {
    const scene: Scene = { layer: noise(300, 200, 7) };
    const points: Point[] = [
      { x: 60, y: 60 },
      { x: 120, y: 80 },
      { x: 180, y: 70 },
      { x: 200, y: 120 },
    ];
    const args = stroke(points, WIDE);
    const edits: [string, (plan: SmudgePickupPlan) => SmudgePickupPlan][] = [
      [
        'step',
        (plan) => ({ ...plan, dabs: plan.dabs.map((dab, i) => (i === 3 ? { ...dab, step: dab.step * 2 } : dab)) }),
      ],
      ['x', (plan) => ({ ...plan, dabs: plan.dabs.map((dab, i) => (i === 3 ? { ...dab, x: dab.x + 0.25 } : dab)) })],
      ['y', (plan) => ({ ...plan, dabs: plan.dabs.map((dab, i) => (i === 3 ? { ...dab, y: dab.y + 0.25 } : dab)) })],
    ];
    for (const [name, edit] of edits) {
      const session = fresh();
      expectLikeFull(session, build(scene, args)!, `${name}: first`);
      const changed = build(scene, args, edit)!;
      // The dab that changed is inside the part the first render kept.
      expect(changed.plan.stableDabCount!).toBeGreaterThan(3);
      expectLikeFull(session, changed, `${name}: second`);
      expect(session.stats().rebuilt, name).toBe(2);
    }
  });

  it('starts again when the composite moves under the same bitmap, and when it is a different one', () => {
    const composite = noise(300, 200, 8, 255, 0);
    const args = stroke(
      [
        { x: 100, y: 100 },
        { x: 130, y: 110 },
        { x: 160, y: 100 },
      ],
      { ...WIDE, sampleAllLayers: true }
    );
    const scene = (x: number, y: number, raster = composite): Scene => ({
      layer: noise(300, 200, 9),
      composite: { raster, x, y },
    });
    for (const [name, x, y] of [
      ['x', 1, 0],
      ['y', 0, 1],
    ] as const) {
      const session = fresh();
      expectLikeFull(session, build(scene(0, 0), args)!, `${name}: first`);
      expectLikeFull(session, build(scene(x, y), args)!, `${name}: moved`);
      expect(session.stats().rebuilt, name).toBe(2);
    }
    const session = fresh();
    expectLikeFull(session, build(scene(0, 0), args)!, 'same');
    expectLikeFull(session, build(scene(0, 0), args)!, 'again');
    expect(session.stats()).toMatchObject({ rebuilt: 1, resumed: 1 });
    expectLikeFull(session, build(scene(0, 0, noise(300, 200, 10, 255, 0)), args)!, 'another bitmap');
    expect(session.stats().rebuilt).toBe(2);
  });

  it('keeps the bytes of pixels the stroke never wrote, even when their colour does not survive a round trip', () => {
    // Alpha 1 to 8: premultiplying and encoding these again changes the byte, so a pixel the session wrongly
    // re-encodes shows. A pixel a discarded tail wrote must not stay marked as written.
    const scene: Scene = { layer: noise(120, 90, 11, 1, 0) };
    const session = fresh();
    const random = mulberry32(12);
    const points: Point[] = [{ x: 60, y: 45 }];
    for (let move = 0; move < 40; move++) {
      const last = points[points.length - 1];
      const turn = random() * Math.PI * 2;
      points.push({ x: last.x + Math.cos(turn) * 9, y: last.y + Math.sin(turn) * 9 });
      const built = build(
        scene,
        stroke([...points], {
          size: 14,
          hardness: 40,
          layerBounds: WIDE.layerBounds,
          documentBounds: { x: 0, y: 0, width: 120, height: 90 },
          clipToDocument: true,
        })
      );
      if (!built) continue;
      expectLikeFull(session, built, `move ${move}`);
    }
    expect(session.stats().resumed).toBeGreaterThan(10);
  });

  it('keeps what it must when the points shrink back onto the same straight line', () => {
    const scene: Scene = { layer: noise(300, 200, 13) };
    const line = (count: number): Point[] => Array.from({ length: count }, (_, i) => ({ x: 40 + i * 50, y: 100 }));
    const session = fresh();
    for (const count of [4, 3, 2, 5, 3]) {
      expectLikeFull(session, build(scene, stroke(line(count), WIDE))!, `${count} points on a line`);
    }
  });

  it('records at least the bytes it really allocates: a first render, and every move that grows its window', () => {
    // A big tip on few dabs: the copy of the stroke's end is then far larger than the dabs' own estimate.
    const scene: Scene = { layer: noise(300, 200, 14) };
    const session = fresh();
    const points: Point[] = [{ x: 60, y: 100 }];
    let growths = 0;
    for (let move = 0; move < 6; move++) {
      const last = points[points.length - 1];
      points.push({ x: last.x + (move === 0 ? 3 : 40), y: last.y });
      const built = build(scene, stroke([...points], { ...WIDE, size: 40 }))!;
      const made = counting(() => session.render(built.job));
      const after = session.stats();
      const allocated = made.reduce((sum, bytes) => sum + bytes, 0);
      expect(allocated, `move ${move}`).toBeGreaterThan(0);
      if (move === 0) {
        // Everything a first render allocates is alive at once, so the session's own peak may not be below the sum.
        expect(after.peakBytes).toBeGreaterThanOrEqual(allocated);
        continue;
      }
      // The copy of the stroke's end is three arrays made in a row, raster, bytes and mask, in that proportion; the
      // largest such run is it (the engine's own small buffers do not have this shape at this size).
      let copy = 0;
      for (let i = 0; i + 2 < made.length; i++) {
        if (made[i] === made[i + 2] * 16 && made[i + 1] === made[i + 2] * 4)
          copy = Math.max(copy, made[i] + made[i + 1] + made[i + 2]);
      }
      expect(copy, `move ${move}`).toBeGreaterThan(1000);
      // A move that grew the window made new planes, each of them far larger than anything else it made.
      if (made.some((bytes) => bytes >= 500_000)) growths += 1;
      // While that copy is alive the session holds what `residentBytes` counts, so its peak covers both.
      expect(after.peakBytes, `move ${move}`).toBeGreaterThanOrEqual(after.residentBytes + copy);
    }
    expect(growths).toBeGreaterThan(0);
  });

  it('does not resume when what the resume needs would pass its limit, although the pixels it holds already fit', () => {
    const scene: Scene = { layer: noise(300, 200, 15) };
    const first = stroke(
      [
        { x: 100, y: 100 },
        { x: 140, y: 100 },
      ],
      WIDE
    );
    const probe = fresh();
    expectLikeFull(probe, build(scene, first)!, 'unlimited');
    const limit = probe.stats().peakBytes;

    // The same window, many more dabs: the bookkeeping for them alone no longer fits.
    const zigzag: Point[] = [...first.points];
    for (let i = 0; i < 40; i++) zigzag.push({ x: 100 + ((i * 7) % 41), y: 100 });
    const second = stroke(zigzag, WIDE);
    expect(planSmudgeV2(second, 300, 200)!.region).toEqual(planSmudgeV2(first, 300, 200)!.region);
    const limited = fresh(limit);
    expectLikeFull(limited, build(scene, first)!, 'at the limit');
    expect(limited.stats()).toMatchObject({ rebuilt: 1, peakBytes: limit });
    // Too big to resume in the window it holds, so it starts again in a smaller one: same bytes, no resume.
    expectLikeFull(limited, build(scene, second)!, 'over the limit');
    expect(limited.stats()).toMatchObject({ resumed: 0, rebuilt: 2 });
    expect(limited.stats().residentBytes).toBeLessThanOrEqual(limit);
    expect(limited.stats().peakBytes).toBeLessThanOrEqual(limit);
  });

  it.each([0.8, 0.4])('never holds more than %s of its unlimited peak, whatever that does to the speed', (share) => {
    const scene: Scene = { layer: noise(500, 400, 16) };
    const points: Point[] = Array.from({ length: 12 }, (_, i) => ({
      x: 250 + Math.cos(i * 0.9) * i * 18,
      y: 200 + Math.sin(i * 0.9) * i * 15,
    }));
    const args = (count: number) =>
      stroke(points.slice(0, count), {
        size: 4,
        layerBounds: { x: 0, y: 0, width: 500, height: 400 },
        documentBounds: { x: -4000, y: -4000, width: 8500, height: 8400 },
        clipToDocument: false,
      });
    const probe = fresh();
    for (let count = 1; count <= points.length; count++)
      expectLikeFull(probe, build(scene, args(count))!, `unlimited ${count}`);
    const limit = Math.floor(probe.stats().peakBytes * share);
    const limited = fresh(limit);
    for (let count = 1; count <= points.length; count++) {
      const built = build(scene, args(count))!;
      const answer = limited.render(built.job);
      if (answer !== 'unsupported') {
        const full = built.full();
        expect(Buffer.compare(Buffer.from(built.job.pixels.buffer), Buffer.from(full.pixels.buffer)), `${count}`).toBe(
          0
        );
      }
      // `residentBytes` sums the byte lengths of the arrays actually held, not the session's own accounting.
      expect(limited.stats().residentBytes, `${share}: ${count} points`).toBeLessThanOrEqual(limit);
    }
  });
});
