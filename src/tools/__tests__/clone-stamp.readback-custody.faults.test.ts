/**
 * Custody of the canvases a Clone Stamp stroke makes when it copies from the document composite, driven through the
 * registered processor over tracked canvases that forget their pixels when they are given back.
 *
 * The scratch canvas that reads the composite back is given back once per side after its last read, on success and on
 * every failure. The result canvas the stroke returns is never reset. The composite the caller lent (a canvas or a
 * bitmap) is never resized or drawn after a reset, and the readback the stroke caches keeps the composite as it was
 * read, for the next stroke of the same gesture. The error that escapes is the first one, even when every reset is
 * refused, and the pictures equal those of the same strokes with every retirement switched off.
 *
 * Set CLONE_CUSTODY_SEEDS for a long run and CLONE_CUSTODY_FIRST to move the window. Lives under src/, so no
 * meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { PixelOffscreenCanvas, bitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { brushDabCenters, clampBrushTipSettings } from '../../util/brush-engine.ts';
import { cloneStamp, CLONE_STAMP_SPACING_PERCENT, type CloneStampToolArgs } from '../cloneStamp.ts';
import type { DocumentSampleReadback } from '../documentSample.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

const gate = vi.hoisted(() => ({ retire: true }));

vi.mock('../../contexts/retire-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/retire-canvas.ts')>();
  return {
    ...actual,
    retireCanvas: (canvas: { width: number; height: number }) => gate.retire && actual.retireCanvas(canvas),
  };
});

const SEEDS = Number(process.env.CLONE_CUSTODY_SEEDS ?? '60');
const FIRST = Number(process.env.CLONE_CUSTODY_FIRST ?? '1');
const FAULT_SEEDS = Math.max(1, Math.floor(SEEDS / 3));

function seeded(seed: number) {
  let state = (seed * 2246822519 + 3) >>> 0 || 1;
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

const fnv = (data: ArrayLike<number>) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data[index]!, 0x01000193) >>> 0;
  return hash.toString(16);
};

type SampleKind = 'canvas' | 'bitmap' | 'owned-bitmap';
type Scene = {
  raster: { width: number; height: number };
  doc: { x: number; y: number; width: number; height: number };
  pixelSeed: number;
  samplePixelSeed: number;
  sampleKind: SampleKind;
  args: CloneStampToolArgs;
  second: { x: number; y: number }[];
};

function sceneFor(seed: number): Scene {
  const r = seeded(seed);
  const width = r.pick([1, 3, 8, 12, 16]);
  const height = r.pick([1, 4, 6, 12]);
  const doc = {
    x: r.pick([0, 0, -2, 3]),
    y: r.pick([0, 1]),
    width: r.pick([1, 4, 13, 20]),
    height: r.pick([1, 3, 12]),
  };
  const selection = r.chance(0.3)
    ? (() => {
        const left = r.int(width);
        const top = r.int(height);
        const w = 1 + r.int(width - left);
        const h = 1 + r.int(height - top);
        const binary = new Uint8Array(width * height);
        for (let y = top; y < top + h; y++) for (let x = left; x < left + w; x++) binary[y * width + x] = 1;
        const mask = encodeRasterSelectionMask(binary, width, height, { x: left, y: top, width: w, height: h })!;
        return {
          points: [],
          rasterMask: { ...mask, x: left, y: top },
          featherRadius: r.pick([0, 2]),
          antiAlias: r.chance(0.5),
        };
      })()
    : undefined;
  const args: CloneStampToolArgs = {
    size: r.pick([2, 4, 7, 12]),
    hardness: r.pick([0, 50, 100]),
    alpha: r.pick([1, 1, 0.5, 0.75]),
    source: { x: r.int(width + 8) - 4, y: r.int(height + 8) - 4 },
    aligned: r.chance(0.5),
    ...(r.chance(0.7) ? { flow: r.pick([100, 30, 60]) } : {}),
    ...(r.chance(0.85) ? { samplingOffset: { x: r.int(21) - 10, y: r.int(15) - 7 } } : {}),
    points: Array.from({ length: 1 + r.int(4) }, () => ({ x: r.int(width + 6) - 3, y: r.int(height + 6) - 3 })),
    toolName: 'clone-stamp',
    sample: r.pick(['current-and-below', 'all-layers', 'all-layers']),
    layerBounds: { x: doc.x + r.int(5) - 1, y: doc.y + r.int(3), width, height },
    ...(selection ? { selection } : {}),
  };
  return {
    raster: { width, height },
    doc,
    pixelSeed: r.int(1e6),
    samplePixelSeed: r.int(1e6),
    sampleKind: r.pick(['canvas', 'bitmap', 'owned-bitmap'] as const),
    args,
    second: Array.from({ length: 1 + r.int(3) }, () => ({ x: r.int(width + 4) - 2, y: r.int(height + 4) - 2 })),
  };
}

function paint(canvas: { ctx: { pixels: Uint8ClampedArray } }, pixelSeed: number) {
  const r = seeded(pixelSeed);
  const pixels = canvas.ctx.pixels;
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = r.int(256);
    pixels[index + 1] = r.int(256);
    pixels[index + 2] = r.int(256);
    pixels[index + 3] = r.chance(0.12) ? 0 : r.chance(0.6) ? 255 : 40 + r.int(200);
  }
  // At least one visible pixel, so a read-back of nothing cannot pass for a read-back of the picture.
  pixels[3] = 255;
}

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installFaultCanvas();
  gate.retire = true;
});
afterEach(() => {
  armCanvasFaults([]);
  gate.retire = true;
  vi.unstubAllGlobals();
});

type Lent = {
  layer: TrackedCanvas;
  composite: TrackedCanvas | PixelOffscreenCanvas | ImageBitmap;
  readback: DocumentSampleReadback;
};

function lend(scene: Scene): Lent {
  const layer = new TrackedCanvas(scene.raster.width, scene.raster.height);
  paint(layer, scene.pixelSeed);
  const source = new TrackedCanvas(scene.doc.width, scene.doc.height);
  paint(source, scene.samplePixelSeed);
  let composite: Lent['composite'] = source;
  if (scene.sampleKind === 'bitmap') {
    composite = bitmapFrom({
      data: new Uint8ClampedArray(source.ctx.pixels),
      width: source.width,
      height: source.height,
      colorSpace: 'srgb',
    } as ImageData) as ImageBitmap;
  } else if (scene.sampleKind === 'owned-bitmap') {
    const carrier = new PixelOffscreenCanvas(scene.doc.width, scene.doc.height);
    carrier.ctx.pixels.set(source.ctx.pixels);
    composite = carrier.transferToImageBitmap();
  }
  return { layer, composite, readback: {} };
}

type Outcome = {
  threw: boolean;
  error: unknown;
  result: unknown;
  scratch: TrackedCanvas[];
  lent: Lent;
  compositeEvents: number;
  compositeBefore: string;
  picture: string;
};

const pictureOf = (result: unknown) => {
  const read = Array.isArray(result) && result[0] ? readPixelSource(result[0]) : null;
  return read ? `${read.width}x${read.height}:${fnv(read.data)}` : 'none';
};

function stroke(
  scene: Scene,
  lent: Lent,
  options: { faults?: readonly CanvasFault[]; retire?: boolean; points?: CloneStampToolArgs['points'] } = {}
): Outcome {
  armCanvasFaults([]);
  gate.retire = options.retire ?? true;
  const before = made.length;
  const compositeEvents = lent.composite instanceof TrackedCanvas ? lent.composite.events.length : 0;
  const compositeBefore = fnv(readPixelSource(lent.composite)?.data ?? []);
  armCanvasFaults(options.faults ?? []);
  let result: unknown;
  let error: unknown;
  let threw = false;
  try {
    result = cloneStamp({
      bitmap: lent.layer as unknown as ImageBitmap,
      size: scene.raster,
      documentSample: { bitmap: lent.composite as never, x: scene.doc.x, y: scene.doc.y },
      documentReadback: lent.readback,
    } as ProcessorToolParams)(options.points ? { ...scene.args, points: options.points } : scene.args);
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
    lent,
    compositeEvents,
    compositeBefore,
    picture: threw ? 'threw' : pictureOf(result),
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sameAnswer = (a: Outcome, b: Outcome) =>
  a.threw === b.threw && (a.threw ? messageOf(a.error) === messageOf(b.error) : a.picture === b.picture);

/** Whether any dab of the first stroke has a pixel on the raster: only then is the composite read (PEWORK-2207). */
function reaches({ args, raster }: Scene): boolean {
  const { size } = clampBrushTipSettings({
    size: args.size,
    hardness: args.hardness,
    opacity: args.alpha,
    spacing: CLONE_STAMP_SPACING_PERCENT,
  });
  const covers = (at: number, extent: number) =>
    Math.max(0, Math.ceil(at - size / 2)) <= Math.min(extent - 1, Math.floor(at + size / 2));
  return brushDabCenters(args.points, size, CLONE_STAMP_SPACING_PERCENT).some(
    ({ x, y }) => covers(x, raster.width) && covers(y, raster.height)
  );
}

/** What the custody model says is wrong with one finished stroke; empty when it is right. */
function violations(outcome: Outcome): string[] {
  const found: string[] = [];
  const returned = reachableCanvases(outcome.result);
  for (const canvas of outcome.scratch) {
    const attempts = releaseAttempts(canvas);
    if (returned.has(canvas)) {
      if (attempts.width || attempts.height) found.push(`#${canvas.index} returned and then reset`);
    } else if (!releasedOncePerSide(canvas)) {
      found.push(
        `#${canvas.index} ${canvas.constructedAs.join('x')} neither returned nor given back once per side (${attempts.width}w/${attempts.height}h)`
      );
    }
  }
  found.push(...usesAfterRelease(outcome.scratch));
  const { composite } = outcome.lent;
  if (composite instanceof TrackedCanvas) {
    for (const { kind } of composite.events.slice(outcome.compositeEvents)) {
      if (/^set-(width|height)/.test(kind) || kind.startsWith('use-after-release'))
        found.push(`borrowed composite: ${kind}`);
    }
  }
  if (fnv(readPixelSource(composite)?.data ?? []) !== outcome.compositeBefore) found.push('borrowed composite changed');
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

describe('Clone Stamp composite readback canvas, swept', () => {
  it('gives the scratch canvas back once per side, keeps the result and the lent composite, and caches the composite as read', () => {
    let released = 0;
    let releasedWithout = 0;
    let reused = 0;
    let read = 0;
    let unread = 0;
    const reports: string[] = [];
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const scene = sceneFor(seed);
      const real = lend(scene);
      const control = lend(scene);
      const first = stroke(scene, real);
      const firstControl = stroke(scene, control, { retire: false });
      released += first.scratch.filter(releasedOncePerSide).length;
      releasedWithout += firstControl.scratch.filter(releasedOncePerSide).length;
      if (!sameAnswer(first, firstControl))
        reports.push(`seed ${seed}: ${first.picture} vs control ${firstControl.picture}`);
      for (const found of violations(first)) reports.push(`seed ${seed}: ${found}`);
      const cached = real.readback.pixels;
      const reference = control.readback.pixels;
      if (!reaches(scene)) {
        unread += 1;
        if (cached) reports.push(`seed ${seed}: a stroke off the raster read the composite`);
      } else if (!cached || !reference || fnv(cached.data) !== fnv(reference.data))
        reports.push(`seed ${seed}: the cached readback is not the composite as read`);
      else if (!cached.data.some((byte) => byte !== 0)) reports.push(`seed ${seed}: the cached readback is empty`);
      else read += 1;
      const second = stroke(scene, real, { points: scene.second });
      const secondControl = stroke(scene, control, { retire: false, points: scene.second });
      if (!sameAnswer(second, secondControl))
        reports.push(`seed ${seed}: second stroke ${second.picture} vs control ${secondControl.picture}`);
      for (const found of violations(second)) reports.push(`seed ${seed} second: ${found}`);
      if (second.scratch.length === 1) reused += 1;
    }
    expect(reports).toEqual([]);
    expect(released).toBeGreaterThan(SEEDS / 2);
    expect(releasedWithout).toBe(0);
    expect(read).toBeGreaterThan(SEEDS / 2);
    expect(unread).toBeGreaterThan(0);
    // The second stroke of a gesture makes only its result canvas: the readback is read once.
    expect(reused).toBeGreaterThan(SEEDS / 2);
  });

  it('keeps the same books and the first error at every canvas, step and refused reset, and lets the next stroke succeed', () => {
    const reports: string[] = [];
    let thrown = 0;
    for (let seed = FIRST; seed < FIRST + FAULT_SEEDS; seed++) {
      const scene = sceneFor(seed + 1000);
      const count = stroke(scene, lend(scene)).scratch.length;
      for (const kind of FAULT_KINDS) {
        for (let ordinal = 0; ordinal < count + (kind === 'construct' ? 1 : 0); ordinal++) {
          for (const refuseAll of [false, true]) {
            const faults: CanvasFault[] = [{ kind, ordinal }, ...(refuseAll ? [{ kind: 'badAll' } as const] : [])];
            const real = lend(scene);
            const control = lend(scene);
            const outcome = stroke(scene, real, { faults });
            const reference = stroke(scene, control, { faults, retire: false });
            const label = `seed ${seed} ${kind}#${ordinal}${refuseAll ? ' refused' : ''}`;
            if (!sameAnswer(outcome, reference))
              reports.push(
                `${label}: ${outcome.picture} ${messageOf(outcome.error)} vs control ${reference.picture} ${messageOf(reference.error)}`
              );
            if (outcome.threw) {
              thrown += 1;
              const expected = PRIMARY[kind];
              if (expected && messageOf(outcome.error) !== expected)
                reports.push(`${label}: escaped ${messageOf(outcome.error)}`);
              if (/cannot be resized/.test(messageOf(outcome.error)))
                reports.push(`${label}: a refused reset replaced the first error`);
              // A failed read must leave nothing half cached, and the next stroke must read the composite afresh.
              const retry = stroke(scene, real);
              const retryControl = stroke(scene, control, { retire: false });
              if (!sameAnswer(retry, retryControl) || retry.threw)
                reports.push(`${label}: the next stroke ${retry.picture} vs control ${retryControl.picture}`);
            }
            for (const found of violations(outcome)) reports.push(`${label}: ${found}`);
          }
        }
      }
    }
    expect(reports).toEqual([]);
    expect(thrown).toBeGreaterThan(FAULT_SEEDS);
  });
});

describe('Clone Stamp composite readback canvas, directed', () => {
  const tiny = (): Scene => ({
    raster: { width: 4, height: 3 },
    doc: { x: 0, y: 0, width: 1, height: 1 },
    pixelSeed: 5,
    samplePixelSeed: 6,
    sampleKind: 'canvas',
    second: [{ x: 1, y: 1 }],
    args: {
      size: 4,
      hardness: 100,
      alpha: 1,
      source: { x: 0, y: 0 },
      aligned: false,
      samplingOffset: { x: 0, y: 0 },
      points: [{ x: 1, y: 1 }],
      toolName: 'clone-stamp',
      sample: 'all-layers',
      layerBounds: { x: 0, y: 0, width: 4, height: 3 },
    },
  });

  it('gives back the scratch canvas of a one-pixel composite as it does any other', () => {
    const scene = tiny();
    const outcome = stroke(scene, lend(scene));
    expect(outcome.scratch).toHaveLength(2);
    expect(releasedOncePerSide(outcome.scratch[1]!)).toBe(true);
    expect(releaseAttempts(outcome.scratch[0]!)).toEqual({ width: 0, height: 0 });
    expect(violations(outcome)).toEqual([]);
  });

  it('keeps the canvas it returns, with every pixel of the stroke, after the readback scratch is given back', () => {
    const scene = tiny();
    const outcome = stroke(scene, lend(scene));
    const [result] = outcome.result as [TrackedCanvas];
    expect(outcome.scratch[0]).toBe(result);
    expect(result.width).toBe(4);
    expect(result.height).toBe(3);
    expect(releaseAttempts(result)).toEqual({ width: 0, height: 0 });
    expect(outcome.picture).not.toBe('none');
    expect(readPixelSource(result)?.data.some((byte) => byte !== 0)).toBe(true);
  });
});
