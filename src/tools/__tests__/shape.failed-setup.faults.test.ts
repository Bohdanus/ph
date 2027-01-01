import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  FaultCanvas,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { pixelCanvases } from '../../__tests__/fixtures/pixelCanvas.ts';
import { shape } from '../shape.ts';

/**
 * What the Shape tool gives back when its own set-up or its drawing fails, and what it hands out when it does not, over
 * every figure the tool draws (also the legacy names, an unknown one, and a call with no corners), at the backing scales
 * a document uses, with a failure at the canvas (the constructor, the 2D context absent or refused) and at every single
 * operation and every single assignment on the 2D context, and with the release of the surface refused on either side
 * or both.
 *
 * The oracle is written out and does not read the code under test:
 *   - a call that ends well hands out exactly the one surface it made, whole;
 *   - a call that fails hands out nothing and has given back the one surface it made, once per side, after its last
 *     use, and never used it afterwards; a constructor that is refused leaves nothing to give back;
 *   - the first error that leaves a failing call is the one the failing step raised, by identity, however many releases
 *     the platform refuses afterwards; where the failing step is the absence of a 2D context, the call raises a TypeError.
 * Set SHAPE_FAULT_SEEDS to repeat the sweep over more seeded figures than the default.
 */

const SEEDS = Number(process.env.SHAPE_FAULT_SEEDS ?? 30);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OPERATIONS = [
  'save',
  'restore',
  'translate',
  'scale',
  'rotate',
  'transform',
  'setTransform',
  'resetTransform',
  'clearRect',
  'fillRect',
  'strokeRect',
  'drawImage',
  'beginPath',
  'closePath',
  'moveTo',
  'lineTo',
  'bezierCurveTo',
  'quadraticCurveTo',
  'arc',
  'ellipse',
  'rect',
  'roundRect',
  'clip',
  'fill',
  'stroke',
  'setLineDash',
] as const;

const watch = {
  made: [] as Watched[],
  /** Errors the failing steps raised, in the order they were raised. */
  raised: [] as unknown[],
  trace: [] as string[],
  steps: 0,
  failAt: -1,
};

class Watched extends FaultCanvas {
  readonly lateUses: string[] = [];

  constructor(width: number, height: number) {
    super(width, height);
    watch.made.push(this);
    const context = this.ctx as unknown as Record<string, unknown>;
    // The test context records paths and rasterises none; it has no rectangle stroke, which the Rectangle figure calls.
    context.strokeRect ??= () => undefined;
    for (const name of OPERATIONS) {
      const operation = context[name];
      if (typeof operation !== 'function') continue;
      const operate = (operation as (...args: unknown[]) => unknown).bind(context);
      context[name] = (...args: unknown[]) => {
        if (this.released) this.lateUses.push(name);
        watch.trace.push(
          `${name}(${args.map((arg) => (typeof arg === 'number' ? String(arg) : typeof arg)).join(',')})`
        );
        return operate(...args);
      };
    }
  }

  override getContext() {
    let context: unknown;
    try {
      context = super.getContext();
    } catch (error) {
      watch.raised.push(error);
      throw error;
    }
    if (context === null) return null as never;
    const step = (what: string) => {
      const index = watch.steps;
      watch.steps += 1;
      if (index === watch.failAt) {
        const error = new Error(`step ${index} (${what}) refused`);
        watch.raised.push(error);
        throw error;
      }
    };
    return new Proxy(context as object, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (typeof property !== 'string' || !(OPERATIONS as readonly string[]).includes(property)) return bound;
        return (...args: unknown[]) => {
          step(property);
          return bound(...args);
        };
      },
      set: (target, property, value) => {
        step(`set ${String(property)}`);
        return Reflect.set(target, property, value, target);
      },
    }) as never;
  }
}

/** Makes a surface the way `new OffscreenCanvas` does, and writes down the error of a refused constructor. */
const makeSurface = function (width: number, height: number) {
  try {
    return new Watched(width, height);
  } catch (error) {
    watch.raised.push(error);
    throw error;
  }
} as unknown as typeof OffscreenCanvas;

afterEach(() => vi.unstubAllGlobals());

type Drawing = { name: string; scale: number | undefined; args: Record<string, unknown> };

const corners = { start: { x: 1, y: 1 }, end: { x: 7, y: 5 } };
const base = { toolName: 'shape', alpha: 0.5, color: '#102030', backgroundColor: '#ff0000', lineWidth: 2 };
const FIXED: Omit<Drawing, 'scale'>[] = [
  { name: 'line', args: { ...base, figure: 'line', lineCap: 'round', lineDash: [2, 3], ...corners } },
  { name: 'rectangle', args: { ...base, figure: 'rectangle', hasFill: true, ...corners } },
  { name: 'rounded rectangle', args: { ...base, figure: 'rectangle', cornerRadius: 3, hasFill: true, ...corners } },
  { name: 'oval', args: { ...base, figure: 'oval', hasFill: true, ...corners } },
  { name: 'triangle', args: { ...base, figure: 'triangle', hasFill: true, ...corners } },
  { name: 'polygon', args: { ...base, figure: 'polygon', sides: 7, hasFill: true, ...corners } },
  { name: 'star', args: { ...base, figure: 'star', starRatio: 30, ...corners } },
  { name: 'legacy circle', args: { ...base, figure: 'circle', ...corners } },
  { name: 'unknown figure', args: { ...base, figure: 'blob', ...corners } },
  { name: 'no corners', args: { ...base, figure: 'rectangle' } },
];
const SCALES = [undefined, 2, 1.5] as const;
const DRAWINGS: Drawing[] = FIXED.flatMap((drawing) => SCALES.map((scale) => ({ ...drawing, scale })));

type Run = {
  threw: unknown;
  raised: unknown;
  result: unknown[] | null;
  made: Watched[];
  steps: number;
  trace: string[];
};

function run(drawing: Drawing, plan: readonly CanvasFault[] = [], failAt = -1): Run {
  pixelCanvases.length = 0;
  watch.made = [];
  watch.raised = [];
  watch.trace = [];
  installFaultCanvas();
  vi.stubGlobal('OffscreenCanvas', makeSurface);
  armCanvasFaults(plan);
  watch.failAt = failAt;
  watch.steps = 0;
  let threw: unknown = null;
  let result: unknown[] | null = null;
  try {
    result = shape({ size: { width: 8, height: 6 }, backingScale: drawing.scale })(drawing.args as never);
  } catch (error) {
    threw = error;
  }
  return {
    threw,
    raised: watch.raised[0] ?? null,
    result,
    made: [...watch.made],
    steps: watch.steps,
    trace: [...watch.trace],
  };
}

/** What is wrong with a run, according to the oracle at the top of the file. Empty when nothing is. */
function wrongWith(outcome: Run, refuses = false): string[] {
  const wrong: string[] = [];
  if (outcome.threw === null) {
    if (outcome.made.length !== 1) wrong.push(`${outcome.made.length} surfaces were made for one call`);
    if (outcome.result === null || outcome.result.length !== 1 || outcome.result[0] !== outcome.made[0])
      wrong.push('the call did not hand out exactly the surface it made');
  } else if (outcome.result !== null) wrong.push('the call both answered and failed');
  for (const canvas of outcome.made) {
    const attempts = releaseAttempts(canvas);
    if (canvas.lateUses.length > 0)
      wrong.push(`the surface was used after it was given back: ${canvas.lateUses.join(',')}`);
    const handedOut = outcome.threw === null;
    // Where the platform accepts the release, the surface really has no size afterwards: the double records it.
    if (handedOut && (canvas.width === 0 || canvas.height === 0)) wrong.push('the surface handed out has no size');
    if (!handedOut && !refuses && (canvas.width !== 0 || canvas.height !== 0))
      wrong.push('the surface still has a size after it was given back');
    const expected = handedOut ? { width: 0, height: 0 } : { width: 1, height: 1 };
    if (attempts.width !== expected.width || attempts.height !== expected.height)
      wrong.push(
        `the surface was given back ${attempts.width} times on the width and ${attempts.height} on the height`
      );
    const releases = canvas.events.filter(({ kind }) => kind === 'set-width:0' || kind === 'set-height:0');
    const uses = canvas.events.filter(({ kind }) => !kind.startsWith('set-') && !kind.startsWith('use-after-release'));
    if (releases.some((release) => uses.some((use) => use.seq > release.seq)))
      wrong.push('the surface was given back before its last use');
  }
  if (outcome.threw !== null && outcome.raised !== null && outcome.threw !== outcome.raised)
    wrong.push(`the error that left is not the first one raised: ${String(outcome.threw)}`);
  return wrong;
}

const REFUSALS: (CanvasFault | null)[] = [
  null,
  null,
  { kind: 'badAll' },
  { kind: 'badWidthAll' },
  { kind: 'badHeightAll' },
];

describe('the Shape tool when its surface cannot be set up or drawn on', () => {
  it('hands out the one surface it made, whole, when nothing fails', () => {
    for (const drawing of DRAWINGS) {
      const outcome = run(drawing);
      expect(outcome.threw, drawing.name).toBeNull();
      expect(wrongWith(outcome), `${drawing.name} at ${String(drawing.scale)}`).toEqual([]);
    }
  });

  it('brackets what it draws: the scale first, one save, one restore as the last operation', () => {
    for (const drawing of DRAWINGS) {
      const scale = drawing.scale ?? 1;
      const { trace } = run(drawing);
      expect(trace[0], drawing.name).toBe(`setTransform(${scale},0,0,${scale},0,0)`);
      expect(
        trace.filter((entry) => entry.startsWith('save(')),
        drawing.name
      ).toHaveLength(1);
      expect(
        trace.filter((entry) => entry.startsWith('restore(')),
        drawing.name
      ).toHaveLength(1);
      expect(trace.at(-1), drawing.name).toBe('restore()');
    }
  });

  it('gives its surface back and keeps the first error, at the canvas and at every operation, with the release refused or not', () => {
    const stats = { runs: 0, steps: 0, refused: 0, noSurface: 0 };
    const problems: string[] = [];
    const record = (label: string, outcome: Run, refuses: boolean) => {
      stats.runs += 1;
      if (outcome.threw === null) problems.push(`${label}: the failure was not raised`);
      for (const wrong of wrongWith(outcome, refuses)) if (problems.length < 8) problems.push(`${label}: ${wrong}`);
    };
    for (const drawing of DRAWINGS) {
      for (const kind of ['construct', 'nullContext', 'contextThrows'] as const)
        for (const refusal of REFUSALS) {
          const outcome = run(drawing, [{ kind, ordinal: 0 }, ...(refusal ? [refusal] : [])]);
          record(`${drawing.name} ${kind} ${JSON.stringify(refusal)}`, outcome, refusal !== null);
          if (refusal) stats.refused += 1;
          if (kind === 'construct') {
            stats.noSurface += 1;
            expect(outcome.made).toHaveLength(0);
          }
          if (kind === 'nullContext') expect(outcome.threw).toBeInstanceOf(TypeError);
        }
      const steps = run(drawing).steps;
      const rand = mulberry32(steps * 31 + 7);
      for (let step = 0; step < steps; step += 1) {
        const refusal = REFUSALS[Math.floor(rand() * REFUSALS.length)] ?? null;
        record(
          `${drawing.name} step ${step} ${JSON.stringify(refusal)}`,
          run(drawing, refusal ? [refusal] : [], step),
          refusal !== null
        );
        stats.steps += 1;
        if (refusal) stats.refused += 1;
      }
    }
    expect(problems).toEqual([]);
    expect(stats.steps).toBeGreaterThan(DRAWINGS.length * 8);
    expect(stats.refused).toBeGreaterThan(stats.runs / 2);
    expect(stats.noSurface).toBe(DRAWINGS.length * REFUSALS.length);
  });

  it(`does the same for ${SEEDS} seeded figures with their own line widths, dashes, caps, sides and fills`, () => {
    const problems: string[] = [];
    let runs = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const rand = mulberry32(seed * 977 + 5);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
      const drawing: Drawing = {
        name: `seed ${seed}`,
        scale: pick([undefined, 1, 2, 1.5, 0.5]),
        args: {
          ...base,
          figure: pick(['line', 'rectangle', 'oval', 'triangle', 'polygon', 'star'] as const),
          alpha: pick([1, 0.5]),
          hasFill: rand() < 0.5,
          lineWidth: pick([1, 2, 5, 0.5]),
          lineDash: pick([null, [2, 3]]),
          lineCap: pick(['butt', 'round', 'square']),
          cornerRadius: pick([0, 3]),
          sides: pick([undefined, 3, 7, 200]),
          starRatio: pick([undefined, 30, 500]),
          toolMode: pick(['shape', 'path', 'pixels']),
          start: { x: 1, y: 1 },
          end: { x: 1 + Math.floor(rand() * 20), y: 1 + Math.floor(rand() * 15) },
        },
      };
      const steps = run(drawing).steps;
      for (let step = 0; step < steps; step += 1) {
        const refusal = REFUSALS[Math.floor(rand() * REFUSALS.length)] ?? null;
        runs += 1;
        for (const wrong of wrongWith(run(drawing, refusal ? [refusal] : [], step), refusal !== null))
          if (problems.length < 8) problems.push(`seed ${seed} step ${step}: ${wrong}`);
      }
    }
    expect(problems).toEqual([]);
    expect(runs).toBeGreaterThan(SEEDS * 10);
  });
});
