/**
 * Custody of the document-size result canvas of a Clone Stamp stroke, swept through the registered processor over
 * tracked canvases that forget their pixels when they are given back.
 *
 * The result canvas is returned to the caller or given back (each side set to zero once, after its last use) when any
 * later step throws; a surface the stroke only borrows (the layer raster, the composite) is never given back, resized
 * or drawn after a reset; the first error escapes by identity even when every reset is refused; and the pictures,
 * returned objects and the order of every draw equal those of the same strokes with every retirement switched off.
 *
 * Set CLONE_RESULT_SEEDS for a long run and CLONE_RESULT_FIRST to move the window. Lives under src/, so no meta-test
 * registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  FaultCanvas,
  firedCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { releasedAfterLastUse, TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { cloneStamp, type CloneStampToolArgs } from '../cloneStamp.ts';
import { DocumentSampleMissingError, type DocumentSampleReadback } from '../documentSample.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

const gate = vi.hoisted(() => ({ retire: true }));

vi.mock('../../contexts/retire-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/retire-canvas.ts')>();
  return {
    ...actual,
    retireCanvas: (canvas: { width: number; height: number }) => gate.retire && actual.retireCanvas(canvas),
  };
});

const SEEDS = Number(process.env.CLONE_RESULT_SEEDS ?? '24');
const FIRST = Number(process.env.CLONE_RESULT_FIRST ?? '1');

function seeded(seed: number) {
  let state = (seed * 2654435761 + 11) >>> 0 || 1;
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

type Scene = {
  raster: { width: number; height: number };
  composite: boolean;
  pixelSeed: number;
  args: CloneStampToolArgs;
};

function sceneFor(seed: number): Scene {
  const r = seeded(seed);
  const width = r.pick([1, 3, 8, 12]);
  const height = r.pick([1, 4, 6, 12]);
  const selection = r.chance(0.25)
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
  const composite = r.chance(0.6);
  const args: CloneStampToolArgs = {
    size: r.pick([2, 4, 7, 12]),
    hardness: r.pick([0, 50, 100]),
    alpha: r.pick([1, 1, 0.5, 0.75]),
    source: r.chance(0.08) ? null : { x: r.int(width + 8) - 4, y: r.int(height + 8) - 4 },
    aligned: r.chance(0.5),
    ...(r.chance(0.7) ? { flow: r.pick([100, 30, 60]) } : {}),
    ...(r.chance(0.9) ? { samplingOffset: { x: r.int(21) - 10, y: r.int(15) - 7 } } : {}),
    points: r.chance(0.08)
      ? []
      : Array.from({ length: 1 + r.int(4) }, () => ({ x: r.int(width + 6) - 3, y: r.int(height + 6) - 3 })),
    toolName: 'clone-stamp',
    ...(composite
      ? {
          sample: r.pick(['current-and-below', 'all-layers'] as const),
          layerBounds: { x: r.int(3) - 1, y: r.int(2), width, height },
        }
      : {}),
    ...(selection ? { selection } : {}),
  };
  return { raster: { width, height }, composite, pixelSeed: r.int(1e6), args };
}

function paint(canvas: TrackedCanvas, pixelSeed: number) {
  const r = seeded(pixelSeed);
  const pixels = canvas.ctx.pixels;
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = r.int(256);
    pixels[index + 1] = r.int(256);
    pixels[index + 2] = r.int(256);
    pixels[index + 3] = r.chance(0.12) ? 0 : r.chance(0.6) ? 255 : 40 + r.int(200);
  }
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

type Lent = { layer: TrackedCanvas; composite: TrackedCanvas; readback: DocumentSampleReadback };

function lend(scene: Scene): Lent {
  const layer = new TrackedCanvas(scene.raster.width, scene.raster.height);
  paint(layer, scene.pixelSeed);
  const composite = new TrackedCanvas(scene.raster.width + 2, scene.raster.height + 1);
  paint(composite, scene.pixelSeed + 7);
  return { layer, composite, readback: {} };
}

type Outcome = {
  threw: boolean;
  error: unknown;
  returned: unknown;
  made: TrackedCanvas[];
  fired: readonly string[];
  picture: string;
  lent: Lent;
  lentEvents: number;
  lentPixels: string;
  cached: string;
};

const lentPixels = (lent: Lent) => fnv(lent.layer.ctx.pixels) + fnv(lent.composite.ctx.pixels);
const lentEvents = (lent: Lent) => lent.layer.events.length + lent.composite.events.length;

function stroke(
  scene: Scene,
  lent: Lent,
  options: { faults?: readonly CanvasFault[]; retire?: boolean; args?: Partial<CloneStampToolArgs> } = {}
): Outcome {
  armCanvasFaults([]);
  gate.retire = options.retire ?? true;
  const before = made.length;
  const eventsBefore = lentEvents(lent);
  const pixelsBefore = lentPixels(lent);
  armCanvasFaults(options.faults ?? []);
  let returned: unknown;
  let error: unknown;
  let threw = false;
  try {
    returned = cloneStamp({
      bitmap: lent.layer as unknown as ImageBitmap,
      size: scene.raster,
      ...(scene.composite ? { documentSample: { bitmap: lent.composite as never, x: 0, y: 0 } } : {}),
      documentReadback: lent.readback,
    } as ProcessorToolParams)({ ...scene.args, ...options.args });
  } catch (caught) {
    threw = true;
    error = caught;
  }
  const fired = firedCanvasFaults();
  armCanvasFaults([]);
  gate.retire = true;
  const result = Array.isArray(returned) ? readPixelSource(returned[0]) : null;
  return {
    threw,
    error,
    returned,
    made: made.slice(before),
    fired,
    picture: threw ? 'threw' : result ? `${result.width}x${result.height}:${fnv(result.data)}` : 'none',
    lent,
    lentEvents: eventsBefore,
    lentPixels: pixelsBefore,
    cached: lent.readback.pixels ? fnv(lent.readback.pixels.data) : 'none',
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isRelease = (kind: string) => /^set-(width|height):0$/.test(kind);
/** What was done to each canvas, in order, leaving out the resets that only the real run makes. */
const trail = (outcome: Outcome) =>
  outcome.made.map(
    (canvas) =>
      `${canvas.constructedAs.join('x')}:${canvas.events
        .map(({ kind }) => kind)
        .filter((kind) => !isRelease(kind))
        .join(',')}`
  );

/** What the custody model says is wrong with one finished stroke; empty when it is right. */
function violations(outcome: Outcome, control: Outcome): string[] {
  const found: string[] = [];
  if (outcome.threw !== control.threw) found.push(`threw ${outcome.threw}, control ${control.threw}`);
  else if (outcome.threw && messageOf(outcome.error) !== messageOf(control.error))
    found.push(`escaped ${messageOf(outcome.error)}, control ${messageOf(control.error)}`);
  else if (outcome.picture !== control.picture) found.push(`picture ${outcome.picture}, control ${control.picture}`);
  if (JSON.stringify(trail(outcome)) !== JSON.stringify(trail(control)))
    found.push('the draws and reads differ from the control');
  const [result, ...others] = outcome.made;
  if (result) {
    const attempts = releaseAttempts(result);
    if (outcome.threw) {
      if (attempts.width !== 1 || attempts.height !== 1)
        found.push(`result not given back once per side (${attempts.width}w/${attempts.height}h)`);
      else if (!releasedAfterLastUse(result)) found.push('result given back before its last use');
    } else {
      const returned = reachableCanvases(outcome.returned);
      if (
        !Array.isArray(outcome.returned) ||
        outcome.returned.length !== 1 ||
        outcome.returned[0] !== result ||
        returned.size !== 1
      )
        found.push('the result is not the one canvas returned');
      if (attempts.width || attempts.height) found.push('the returned result was reset');
    }
  }
  for (const canvas of others) {
    if (!releasedOncePerSide(canvas)) found.push(`#${canvas.index} (scratch) not given back once per side`);
    else if (!releasedAfterLastUse(canvas)) found.push(`#${canvas.index} (scratch) given back before its last use`);
  }
  found.push(...usesAfterRelease([...outcome.made, outcome.lent.layer, outcome.lent.composite]));
  for (const side of [outcome.lent.layer, outcome.lent.composite]) {
    if (side.events.some(({ kind }) => /^set-(width|height)/.test(kind))) found.push('a borrowed surface was resized');
  }
  if (lentPixels(outcome.lent) !== outcome.lentPixels) found.push('a borrowed surface changed');
  if (outcome.cached !== control.cached)
    found.push(`the cached composite read is ${outcome.cached}, control ${control.cached}`);
  return found;
}

const FAULT_KINDS = ['construct', 'nullContext', 'contextThrows', 'read', 'write', 'draw'] as const;

describe('Clone Stamp result canvas, swept', () => {
  it('returns it untouched on success, with the pictures and the draws of the same strokes without any retirement', () => {
    const reports: string[] = [];
    let returned = 0;
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const scene = sceneFor(seed);
      const outcome = stroke(scene, lend(scene));
      const control = stroke(scene, lend(scene), { retire: false });
      for (const found of violations(outcome, control)) reports.push(`seed ${seed}: ${found}`);
      if (!outcome.threw) returned += 1;
    }
    expect(reports).toEqual([]);
    expect(returned).toBeGreaterThan(SEEDS / 2);
  });

  it('gives it back once per side after its last use at every canvas, step and refused reset, and lets the next stroke work', () => {
    const reports: string[] = [];
    const firedKinds = new Set<string>();
    let thrown = 0;
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const scene = sceneFor(seed + 500);
      const clean = stroke(scene, lend(scene));
      const count = clean.made.length;
      for (const kind of FAULT_KINDS) {
        for (let ordinal = 0; ordinal < count + (kind === 'construct' ? 1 : 0); ordinal++) {
          for (const refuseAll of [false, true]) {
            const faults: CanvasFault[] = [{ kind, ordinal }, ...(refuseAll ? [{ kind: 'badAll' } as const] : [])];
            const real = lend(scene);
            const reference = lend(scene);
            const outcome = stroke(scene, real, { faults });
            const control = stroke(scene, reference, { faults, retire: false });
            const label = `seed ${seed} ${kind}#${ordinal}${refuseAll ? ' refused' : ''}`;
            for (const found of violations(outcome, control)) reports.push(`${label}: ${found}`);
            if (/cannot be resized/.test(messageOf(outcome.error)))
              reports.push(`${label}: a refused reset replaced the first error`);
            outcome.fired.forEach((fault) => firedKinds.add(fault.replace(/#\d+$/, '')));
            // A write-back that fails comes after the composite was read, and that read is kept for the next stroke.
            if (kind === 'write' && ordinal === 0 && outcome.threw && outcome.cached !== clean.cached)
              reports.push(
                `${label}: the cached composite read is ${outcome.cached}, a clean stroke leaves ${clean.cached}`
              );
            if (outcome.threw) {
              thrown += 1;
              const retry = stroke(scene, real);
              const retryControl = stroke(scene, reference, { retire: false });
              for (const found of violations(retry, retryControl)) reports.push(`${label}, the next stroke: ${found}`);
              if (retry.threw) reports.push(`${label}: the next stroke threw`);
            }
          }
        }
      }
    }
    expect(reports).toEqual([]);
    expect(thrown).toBeGreaterThan(SEEDS);
    // Every kind of step was made to fail somewhere in the sweep, so none of them passes for lack of being reached.
    expect(FAULT_KINDS.filter((kind) => !firedKinds.has(kind))).toEqual([]);
  });
});

describe('Clone Stamp result canvas, directed', () => {
  const scene = (extra: Partial<CloneStampToolArgs> = {}, composite = true): Scene => ({
    raster: { width: 8, height: 6 },
    composite,
    pixelSeed: 9,
    args: {
      size: 4,
      hardness: 100,
      alpha: 1,
      source: { x: 1, y: 1 },
      aligned: false,
      samplingOffset: { x: 1, y: 0 },
      points: [{ x: 3, y: 3 }],
      toolName: 'clone-stamp',
      ...(composite ? { sample: 'all-layers' as const, layerBounds: { x: 0, y: 0, width: 8, height: 6 } } : {}),
      ...extra,
    },
  });

  it('keeps whatever the stroke threw, by identity, with every reset refused, for any value thrown', () => {
    const values: unknown[] = [new Error('first'), Object.freeze(new TypeError('frozen')), 'text', 0, null, undefined];
    for (const value of values) {
      for (const where of ['getContext', 'drawImage', 'getImageData', 'putImageData'] as const) {
        class Refusing extends FaultCanvas {
          constructor(width: number, height: number) {
            super(width, height);
            if (this.ordinal !== 0) return;
            const target =
              where === 'getContext'
                ? (this as unknown as Record<string, unknown>)
                : (this.ctx as unknown as Record<string, unknown>);
            target[where] = () => {
              throw value;
            };
          }
        }
        installFaultCanvas();
        vi.stubGlobal('OffscreenCanvas', Refusing as unknown as typeof OffscreenCanvas);
        const outcome = stroke(scene({}, false), lend(scene({}, false)), { faults: [{ kind: 'badAll' }] });
        expect(outcome.threw, `${String(value)} at ${where}`).toBe(true);
        expect(outcome.error, `${String(value)} at ${where}`).toBe(value);
        expect(releaseAttempts(outcome.made[0]!), `${String(value)} at ${where}`).toEqual({ width: 1, height: 1 });
        vi.unstubAllGlobals();
      }
    }
  });

  it('gives it back when the selection or the points are what throw, and keeps that error', () => {
    const boom = new Error('selection boom');
    const selection = new Proxy(
      {},
      {
        get: () => {
          throw boom;
        },
      }
    ) as unknown as CloneStampToolArgs['selection'];
    const picked = stroke(scene({ selection }), lend(scene()), { faults: [{ kind: 'badAll' }] });
    expect(picked.error).toBe(boom);
    expect(releaseAttempts(picked.made[0]!)).toEqual({ width: 1, height: 1 });

    const bang = new Error('points boom');
    const points = new Proxy([], {
      get: () => {
        throw bang;
      },
    }) as unknown as CloneStampToolArgs['points'];
    const counted = stroke(scene({ points }), lend(scene()));
    expect(counted.error).toBe(bang);
    expect(releaseAttempts(counted.made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it('gives it back when the source draw or the context fails with nothing to copy', () => {
    for (const extra of [{ source: null }, { points: [] }] satisfies Partial<CloneStampToolArgs>[]) {
      for (const fault of [{ kind: 'draw' }, { kind: 'contextThrows' }] as const) {
        const outcome = stroke(scene(extra), lend(scene()), { faults: [{ ...fault, ordinal: 0 }] });
        expect(outcome.threw).toBe(true);
        expect(releaseAttempts(outcome.made[0]!)).toEqual({ width: 1, height: 1 });
      }
    }
  });

  it('answers with the source alone, unreleased, when there is nothing to copy or no way to read back', () => {
    for (const extra of [{ source: null }, { points: [] }] satisfies Partial<CloneStampToolArgs>[]) {
      const outcome = stroke(scene(extra), lend(scene()));
      expect(outcome.threw).toBe(false);
      expect(outcome.made).toHaveLength(1);
      expect(outcome.returned).toEqual([outcome.made[0]]);
      expect(releaseAttempts(outcome.made[0]!)).toEqual({ width: 0, height: 0 });
    }
  });

  it('answers with the source alone, unreleased, when the context cannot read back', () => {
    class Reduced extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        (this.ctx as unknown as { getImageData?: unknown }).getImageData = undefined;
      }
    }
    vi.stubGlobal('OffscreenCanvas', Reduced as unknown as typeof OffscreenCanvas);
    const outcome = stroke(scene({}, false), lend(scene({}, false)));
    expect(outcome.threw).toBe(false);
    expect(outcome.returned).toEqual([outcome.made[0]]);
    expect(releaseAttempts(outcome.made[0]!)).toEqual({ width: 0, height: 0 });
  });

  it('makes no canvas at all when the composite it needs was not lent', () => {
    armCanvasFaults([]);
    const before = made.length;
    const layer = new TrackedCanvas(8, 6);
    expect(() =>
      cloneStamp({ bitmap: layer as unknown as ImageBitmap, size: { width: 8, height: 6 } } as ProcessorToolParams)(
        scene().args
      )
    ).toThrow(DocumentSampleMissingError);
    expect(made.slice(before)).toEqual([layer]);
  });
});
