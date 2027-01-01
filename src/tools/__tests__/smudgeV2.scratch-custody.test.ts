/**
 * Custody of the private scratch canvases the version-2 Smudge processor makes, driven through the registered
 * processor over tracked canvases that forget their pixels when they are given back.
 *
 * Every canvas a stroke makes is either handed back to the caller or has width and height each set to 0 exactly once.
 * Nothing the caller lent (the layer raster, the document composite) is ever resized, drawn after a reset, or read
 * after a reset. A reset that is refused either leaves the answer as it was or refuses the stroke with
 * `SmudgeSurfaceError` (PEWORK-2188); a refused reset never replaces an earlier error. The pictures and the position
 * patch are byte for byte what the same strokes give with every retirement switched off.
 *
 * The sequence counts are small by default; set SMUDGE_CUSTODY_SEEDS for a long run and SMUDGE_CUSTODY_FIRST to move
 * the window. Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  FaultCanvas,
  installFaultCanvas,
  reachableCanvases,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { Point } from '../../contexts/general-types.ts';
import { resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { SmudgeMode, SmudgeToolArgs } from '../smudge.ts';
import { createSmudgePreviewSession, type SmudgePreviewSession } from '../smudge-preview-session.ts';
import { SmudgeSurfaceError, resetSmudgeSurfacesForTests, smudgeLegacyClipped, smudgeTool } from '../smudgeV2.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

const gate = vi.hoisted(() => ({ retire: true }));

vi.mock('../../contexts/retire-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/retire-canvas.ts')>();
  return {
    ...actual,
    retireCanvas: (canvas: { width: number; height: number }) => gate.retire && actual.retireCanvas(canvas),
  };
});

vi.mock('../../contexts/retire-scratch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/retire-scratch.ts')>();
  return {
    ...actual,
    retireScratch: (canvas: { width: number; height: number }) => (gate.retire ? actual.retireScratch(canvas) : true),
  };
});

const SEEDS = Number(process.env.SMUDGE_CUSTODY_SEEDS ?? '60');
const FIRST = Number(process.env.SMUDGE_CUSTODY_FIRST ?? '1');
const FAULT_SEEDS = Math.max(1, Math.floor(SEEDS / 10));

function seeded(seed: number) {
  let state = (seed * 2654435761 + 17) >>> 0 || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    chance: (p: number) => next() < p,
  };
}

const MODES: readonly SmudgeMode[] = ['normal', 'darken', 'lighten', 'hue', 'saturation', 'color', 'luminosity'];

type Scene = {
  raster: { width: number; height: number };
  pixelSeed: number;
  /** Every pixel opaque, so a copy can be compared byte for byte with its source. */
  opaque?: boolean;
  args: SmudgeToolArgs;
  sample?: { x: number; y: number; width: number; height: number; pixelSeed: number };
  layerOrigin?: Point;
};

function sceneFor(seed: number): Scene {
  const r = seeded(seed);
  const width = r.pick([1, 3, 8, 12, 24, 40]);
  const height = r.pick([1, 4, 10, 20, 30]);
  const doc = { x: r.pick([0, 0, -3]), y: r.pick([0, 2]), width: r.pick([20, 32, 48]), height: r.pick([16, 24, 40]) };
  const layerX = doc.x + r.int(doc.width + 12) - 8 + (r.chance(0.15) ? 0.5 : 0);
  const layerY = doc.y + r.int(doc.height + 12) - 8;
  const pointCount = r.chance(0.04) ? 0 : r.chance(0.08) ? 1 : 2 + r.int(4);
  const sampleAllLayers = r.chance(0.4);
  const args: SmudgeToolArgs = {
    toolName: 'smudge',
    algorithm: 2,
    size: r.pick([1, 3, 8, 12, 20, 40]),
    hardness: r.int(101),
    strength: r.pick([0, 1, 50, 99, 100, 100]),
    mode: r.pick(MODES),
    points: Array.from({ length: pointCount }, () => ({ x: r.int(width * 3) - width, y: r.int(height * 3) - height })),
    ...(r.chance(0.3) ? { fingerPainting: true, color: '#c83264' } : {}),
    ...(r.chance(0.9) ? { layerBounds: { x: layerX, y: layerY, width, height } } : {}),
    ...(r.chance(0.9) ? { documentBounds: { ...doc } } : {}),
    ...(r.chance(0.8) ? { clipToDocument: r.chance(0.8) } : {}),
    ...(sampleAllLayers ? { sampleAllLayers: true } : {}),
  };
  return {
    raster: { width, height },
    pixelSeed: r.int(1e6),
    args,
    ...(sampleAllLayers
      ? {
          sample: {
            x: doc.x + (r.chance(0.15) ? 0.5 : 0),
            y: doc.y,
            width: doc.width,
            height: doc.height,
            pixelSeed: r.int(1e6),
          },
        }
      : {}),
    ...(args.layerBounds && r.chance(0.3)
      ? { layerOrigin: { x: layerX + r.int(5) - 2, y: layerY + r.int(5) - 2 } }
      : {}),
  };
}

function paint(canvas: TrackedCanvas, pixelSeed: number, opaque = false) {
  const r = seeded(pixelSeed);
  const pixels = canvas.ctx.pixels;
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = r.int(256);
    pixels[index + 1] = r.int(256);
    pixels[index + 2] = r.int(256);
    const alpha = r.chance(0.12) ? 0 : r.chance(0.6) ? 255 : 40 + r.int(200);
    pixels[index + 3] = opaque ? 255 : alpha;
  }
}

const fnv = (data: ArrayLike<number>) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data[index]!, 0x01000193) >>> 0;
  return hash.toString(16);
};

let made: readonly TrackedCanvas[] = [];

const forgetHeldCanvases = () => {
  resetOpenPhysicalScopeForTests();
  resetSmudgeSurfacesForTests();
};

beforeEach(() => {
  made = installFaultCanvas();
  gate.retire = true;
  forgetHeldCanvases();
});
afterEach(() => {
  armCanvasFaults([]);
  gate.retire = true;
  vi.unstubAllGlobals();
});

type Outcome = {
  threw: boolean;
  error: unknown;
  result: unknown;
  scratch: TrackedCanvas[];
  layer: TrackedCanvas;
  composite?: TrackedCanvas;
  layerEvents: number;
  compositeEvents: number;
  picture: string;
};

const pictureOf = (result: unknown): string => {
  const [canvas, patch] = (Array.isArray(result) ? result : []) as [unknown, unknown];
  const read = canvas ? readPixelSource(canvas) : null;
  return `${read ? `${read.width}x${read.height}:${fnv(read.data)}` : 'none'}|${patch ? JSON.stringify(patch) : ''}`;
};

function run(
  scene: Scene,
  faults: readonly CanvasFault[] = [],
  options: { session?: SmudgePreviewSession; points?: number; retire?: boolean } = {}
): Outcome {
  armCanvasFaults([]);
  // Each run is judged on its own: a refused reset of an earlier one is not retried inside it.
  forgetHeldCanvases();
  gate.retire = options.retire ?? true;
  const layer = new TrackedCanvas(scene.raster.width, scene.raster.height);
  paint(layer, scene.pixelSeed, scene.opaque);
  let composite: TrackedCanvas | undefined;
  if (scene.sample) {
    composite = new TrackedCanvas(scene.sample.width, scene.sample.height);
    paint(composite, scene.sample.pixelSeed, scene.opaque);
  }
  const before = made.length;
  const layerEvents = layer.events.length;
  const compositeEvents = composite?.events.length ?? 0;
  const args =
    options.points === undefined ? scene.args : { ...scene.args, points: scene.args.points.slice(0, options.points) };
  armCanvasFaults(faults);
  let result: unknown;
  let error: unknown;
  let threw = false;
  try {
    result = smudgeTool({
      bitmap: layer as unknown as ImageBitmap,
      size: scene.raster,
      ...(composite && scene.sample
        ? { documentSample: { bitmap: composite as unknown as ImageBitmap, x: scene.sample.x, y: scene.sample.y } }
        : {}),
      ...(options.session ? { smudgePreview: options.session } : {}),
      ...(scene.layerOrigin ? { layerOrigin: scene.layerOrigin } : {}),
    } as ProcessorToolParams)(args);
  } catch (caught) {
    threw = true;
    error = caught;
  }
  armCanvasFaults([]);
  gate.retire = true;
  return {
    threw,
    error,
    result,
    scratch: made.slice(before),
    layer,
    composite,
    layerEvents,
    compositeEvents,
    picture: threw ? 'threw' : pictureOf(result),
  };
}

/** What the custody model says is wrong with one finished call; empty when it is right. */
function violations(outcome: Outcome, retried = false): string[] {
  const found: string[] = [];
  const returned = reachableCanvases(outcome.result);
  for (const canvas of outcome.scratch) {
    const attempts = releaseAttempts(canvas);
    if (returned.has(canvas)) {
      if (attempts.width || attempts.height) found.push(`#${canvas.index} returned and then reset`);
    } else if (retried ? !attempts.width || !attempts.height : !releasedOncePerSide(canvas)) {
      found.push(
        `#${canvas.index} neither returned nor given back once per side (${attempts.width}w/${attempts.height}h)`
      );
    }
  }
  found.push(...usesAfterRelease(outcome.scratch));
  for (const [name, canvas, from] of [
    ['layer', outcome.layer, outcome.layerEvents],
    ['composite', outcome.composite, outcome.compositeEvents],
  ] as const) {
    if (!canvas) continue;
    for (const { kind } of canvas.events.slice(from)) {
      if (/^set-(width|height)/.test(kind) || kind.startsWith('use-after-release'))
        found.push(`borrowed ${name}: ${kind}`);
    }
  }
  return found;
}

const FAULT_KINDS = [
  'construct',
  'nullContext',
  'contextThrows',
  'read',
  'write',
  'draw',
  'badWidth',
  'badHeight',
  'badBoth',
] as const;
const PRIMARY: Record<string, string> = {
  construct: 'The canvas is too large',
  contextThrows: 'context refused',
  read: 'read refused',
  write: 'write refused',
  draw: 'draw refused',
};
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sameAnswer = (a: Outcome, b: Outcome) =>
  a.threw === b.threw && (a.threw ? messageOf(a.error) === messageOf(b.error) : a.picture === b.picture);

describe('Smudge v2 scratch canvases', () => {
  it('gives back what it made and keeps what it returned or borrowed, with the same pictures as without any retirement', () => {
    let released = 0;
    let releasedWithout = 0;
    const reports: string[] = [];
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const scene = sceneFor(seed);
      const real = run(scene);
      const control = run(scene, [], { retire: false });
      released += real.scratch.filter(releasedOncePerSide).length;
      releasedWithout += control.scratch.filter(releasedOncePerSide).length;
      if (!sameAnswer(real, control)) reports.push(`seed ${seed}: ${real.picture} vs control ${control.picture}`);
      for (const found of violations(real)) reports.push(`seed ${seed}: ${found}`);
    }
    expect(reports).toEqual([]);
    // Not vacuous: strokes do give canvases back, and the control gives none.
    expect(released).toBeGreaterThan(SEEDS / 2);
    expect(releasedWithout).toBe(0);
  });

  it('keeps the same books and the first error at every canvas, step and refused reset', () => {
    const reports: string[] = [];
    let thrown = 0;
    let refusals = 0;
    for (let seed = FIRST; seed < FIRST + FAULT_SEEDS; seed++) {
      const scene = sceneFor(seed + 1000);
      const base = run(scene);
      // A scene that fails on its own (a sampling stroke replayed without a composite) has nothing to inject into.
      if (base.threw) continue;
      const count = base.scratch.length;
      for (const kind of FAULT_KINDS) {
        for (let ordinal = 0; ordinal < count + (kind === 'construct' ? 1 : 0); ordinal++) {
          for (const refuseAll of [false, true]) {
            const faults: CanvasFault[] = [{ kind, ordinal }, ...(refuseAll ? [{ kind: 'badAll' } as const] : [])];
            const real = run(scene, faults);
            const control = run(scene, faults, { retire: false });
            const label = `seed ${seed} ${kind}#${ordinal}${refuseAll ? ' refused' : ''}`;
            // A canvas that stays held refuses the stroke: nothing is returned, and it may have been retried.
            if ((refuseAll || kind.startsWith('bad')) && real.error instanceof SmudgeSurfaceError) {
              thrown += 1;
              refusals += 1;
              for (const found of violations(real, true)) reports.push(`${label}: ${found}`);
              continue;
            }
            if (!sameAnswer(real, control))
              reports.push(
                `${label}: ${real.picture} ${messageOf(real.error)} vs control ${control.picture} ${messageOf(control.error)}`
              );
            if (real.threw) {
              thrown += 1;
              const expected = PRIMARY[kind];
              if (expected && messageOf(real.error) !== expected)
                reports.push(`${label}: escaped ${messageOf(real.error)}`);
              if (/cannot be resized/.test(messageOf(real.error)))
                reports.push(`${label}: a refused reset replaced the first error`);
            }
            for (const found of violations(real)) reports.push(`${label}: ${found}`);
          }
        }
      }
    }
    expect(reports).toEqual([]);
    expect(thrown).toBeGreaterThan(FAULT_SEEDS);
    expect(refusals).toBeGreaterThan(0);
  });

  it('keeps the borrowed layer and composite whole while a live preview session reads them back', () => {
    const reports: string[] = [];
    let resumed = 0;
    for (let seed = FIRST; seed < FIRST + Math.max(8, FAULT_SEEDS); seed++) {
      const scene = sceneFor(seed + 2000);
      const withSession = createSmudgePreviewSession();
      const control = createSmudgePreviewSession();
      for (let points = 1; points <= Math.max(1, scene.args.points.length); points++) {
        const real = run(scene, [], { session: withSession, points });
        const without = run(scene, [], { session: control, points, retire: false });
        if (!sameAnswer(real, without))
          reports.push(`seed ${seed} points ${points}: ${real.picture} vs control ${without.picture}`);
        for (const found of violations(real)) reports.push(`seed ${seed} points ${points}: ${found}`);
      }
      resumed += withSession.stats().resumed;
      withSession.release();
      control.release();
    }
    expect(reports).toEqual([]);
    expect(resumed).toBeGreaterThan(0);
  });
});

describe('Smudge v2 scratch canvases, directed', () => {
  const layerScene = (args: Partial<SmudgeToolArgs> = {}, width = 16, height = 12): Scene => ({
    raster: { width, height },
    pixelSeed: 7,
    opaque: true,
    args: {
      toolName: 'smudge',
      algorithm: 2,
      size: 6,
      hardness: 50,
      strength: 100,
      mode: 'normal',
      points: [
        { x: 2, y: 2 },
        { x: 12, y: 8 },
      ],
      ...args,
    },
  });
  const unchanged = (scene: Scene) => run({ ...scene, args: { ...scene.args, strength: 0 } }).picture;
  const growing = (): Scene =>
    layerScene({
      size: 10,
      fingerPainting: true,
      color: '#c83264',
      clipToDocument: true,
      layerBounds: { x: 40, y: 40, width: 16, height: 12 },
      documentBounds: { x: 0, y: 0, width: 128, height: 128 },
      points: [
        { x: 4, y: 4 },
        { x: -12, y: -12 },
      ],
    });

  it('returns the layer unchanged and gives back the work canvas when the context has no read-back', () => {
    const scene = layerScene();
    class NoReadBack extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (this.ordinal === 0) (this.ctx as unknown as { getImageData?: unknown }).getImageData = undefined;
      }
    }
    vi.stubGlobal('OffscreenCanvas', NoReadBack as unknown as typeof OffscreenCanvas);
    const outcome = run(scene);
    expect(outcome.threw).toBe(false);
    expect(outcome.scratch).toHaveLength(2);
    expect(violations(outcome)).toEqual([]);
    expect(releasedOncePerSide(outcome.scratch[0]!)).toBe(true);
    expect(outcome.picture).toBe(unchanged(scene));
  });

  it('gives back the work canvas when its read-back has the wrong size, and answers with the layer', () => {
    const scene = layerScene();
    class WrongSize extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (this.ordinal === 0)
          this.ctx.getImageData = () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }) as ImageData;
      }
    }
    vi.stubGlobal('OffscreenCanvas', WrongSize as unknown as typeof OffscreenCanvas);
    const outcome = run(scene);
    expect(outcome.threw).toBe(false);
    expect(outcome.scratch).toHaveLength(2);
    expect(violations(outcome)).toEqual([]);
    expect(releasedOncePerSide(outcome.scratch[0]!)).toBe(true);
    expect(outcome.picture).toBe(unchanged(scene));
  });

  it('gives back the work canvas when the grown copy has no context, and answers with the layer', () => {
    const scene = growing();
    const reference = run(scene);
    expect(reference.scratch).toHaveLength(2);
    const outcome = run(scene, [{ kind: 'nullContext', ordinal: 1 }]);
    expect(outcome.threw).toBe(false);
    expect(outcome.scratch).toHaveLength(3);
    expect(violations(outcome)).toEqual([]);
    expect(releasedOncePerSide(outcome.scratch[0]!)).toBe(true);
    expect(releasedOncePerSide(outcome.scratch[1]!)).toBe(true);
    expect(outcome.picture).toBe(unchanged(scene));
  });

  it('gives back the grown copy and the work canvas when the copy cannot be drawn, with the first error', () => {
    const outcome = run(growing(), [{ kind: 'draw', ordinal: 1 }, { kind: 'badAll' }]);
    expect(outcome.threw).toBe(true);
    expect(messageOf(outcome.error)).toBe('draw refused');
    expect(outcome.scratch).toHaveLength(2);
    expect(outcome.scratch.every(releasedOncePerSide)).toBe(true);
    expect(violations(outcome)).toEqual([]);
  });

  it('gives back the copy it was making for an unchanged layer, and keeps the first error', () => {
    const scene = layerScene({ strength: 0 });
    const ok = run(scene);
    expect(ok.scratch).toHaveLength(1);
    expect(releaseAttempts(ok.scratch[0]!)).toEqual({ width: 0, height: 0 });
    const outcome = run(scene, [{ kind: 'draw', ordinal: 0 }, { kind: 'badAll' }]);
    expect(outcome.threw).toBe(true);
    expect(messageOf(outcome.error)).toBe('draw refused');
    expect(outcome.scratch).toHaveLength(1);
    expect(releasedOncePerSide(outcome.scratch[0]!)).toBe(true);
  });

  it('hands back a live canvas when the clipped fallback has nothing to smudge', () => {
    const scene = layerScene();
    const layer = new TrackedCanvas(scene.raster.width, scene.raster.height);
    paint(layer, scene.pixelSeed, true);
    const before = made.length;
    const [result] = smudgeLegacyClipped({ bitmap: layer as unknown as ImageBitmap, size: scene.raster }, scene.args, {
      left: 40,
      top: 40,
      right: 50,
      bottom: 50,
    });
    const scratch = made.slice(before);
    expect(scratch).toEqual([result]);
    expect(releaseAttempts(scratch[0]!)).toEqual({ width: 0, height: 0 });
    expect(readPixelSource(result)?.data).toEqual(readPixelSource(layer)?.data);
  });

  it('gives back the clipped fallback canvas when the fallback throws, with the first error, and keeps it when it answers', () => {
    const scene = layerScene();
    const window = { left: 0, top: 0, right: 15, bottom: 11 };
    const call = (faults: readonly CanvasFault[]) => {
      armCanvasFaults([]);
      const layer = new TrackedCanvas(scene.raster.width, scene.raster.height);
      paint(layer, scene.pixelSeed, true);
      const before = made.length;
      armCanvasFaults(faults);
      let thrown: unknown;
      let result: unknown;
      try {
        result = smudgeLegacyClipped(
          { bitmap: layer as unknown as ImageBitmap, size: scene.raster },
          scene.args,
          window
        );
      } catch (error) {
        thrown = error;
      }
      armCanvasFaults([]);
      return { thrown, result, scratch: made.slice(before) };
    };
    const answered = call([]);
    expect(answered.scratch).toHaveLength(1);
    expect(answered.result).toEqual([answered.scratch[0]]);
    expect(releaseAttempts(answered.scratch[0]!)).toEqual({ width: 0, height: 0 });
    const failed = call([{ kind: 'read', ordinal: 0 }, { kind: 'badAll' }]);
    expect(messageOf(failed.thrown)).toBe('read refused');
    expect(failed.scratch).toHaveLength(1);
    expect(releasedOncePerSide(failed.scratch[0]!)).toBe(true);
  });

  it('gives back the sampling canvas and the work canvas when the smoothing switch is refused, with that error', () => {
    const scene: Scene = {
      ...layerScene({ sampleAllLayers: true, layerBounds: { x: 0, y: 0, width: 16, height: 12 } }),
      sample: { x: 0, y: 0, width: 16, height: 12, pixelSeed: 3 },
    };
    const primary = new Error('smoothing refused');
    class NoSmoothing extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (this.ordinal === 1) {
          Object.defineProperty(this.ctx, 'imageSmoothingEnabled', {
            configurable: true,
            get: () => true,
            set: () => {
              throw primary;
            },
          });
        }
      }
    }
    vi.stubGlobal('OffscreenCanvas', NoSmoothing as unknown as typeof OffscreenCanvas);
    const outcome = run(scene, [{ kind: 'badAll' }]);
    expect(outcome.threw).toBe(true);
    expect(outcome.error).toBe(primary);
    expect(outcome.scratch).toHaveLength(2);
    expect(outcome.scratch.every(releasedOncePerSide)).toBe(true);
    expect(violations(outcome)).toEqual([]);
  });
});
