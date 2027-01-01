import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  FaultCanvas,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { pixelCanvases } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';
import {
  liftSelectionPixels,
  moveSelectionPixels,
  placeSelectionLift,
  type LiftOnce,
  type SelectionLift,
  type SelectionMove,
} from '../moveSelection.ts';

/**
 * What a Move of selected pixels gives back when a step fails, and what it never touches, over seeded layers,
 * selections and distances (plain and twice as dense as their frame; some clear, some that grow the layer, some too
 * large to place), with a failure at every canvas made (the constructor, the 2D context absent or refused, a read, a
 * write, a draw) and at every single operation of the 2D contexts, and with the release of the surfaces refused on
 * either side or both. It drives the real cut and the real placing, in the three shapes callers use them: one call that
 * cuts and places (`alone`), the same with a holder that keeps the cut for a live preview (`held`), and the two pieces
 * called one after the other by a caller that owns the cut (`pieces`).
 *
 * The oracle is written out and does not read the code under test:
 *   - a surface the call made and handed out (a returned result, a cut a holder or the caller keeps) is never given back
 *     by the call; every other surface the call made is given back once per side, after its last use, whether the call
 *     ended well or not, and a surface is never used after it was given back;
 *   - the layer raster, the source bitmap and anything else the caller passed in is never given back, resized or written;
 *   - the first error that leaves a failing call is the one the failing step raised, by identity, however many releases
 *     the platform refuses afterwards; where the failing step is the absence of a 2D context, the call's own error stands;
 *   - a failure that the call absorbs (the selection mask falls back to its own rasteriser) changes no pixel and no
 *     bounds of what it returns.
 * Set MOVE_FAULT_SEEDS and MOVE_FAULT_STEP_SEEDS to run more seeds than the default.
 */

const SEEDS = Number(process.env.MOVE_FAULT_SEEDS ?? 40);
const STEP_SEEDS = Number(process.env.MOVE_FAULT_STEP_SEEDS ?? 8);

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

// ---- a canvas that writes down what is done to it and which error it raised ---------------------------------------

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
  'drawImage',
  'getImageData',
  'putImageData',
  'createImageData',
  'beginPath',
  'closePath',
  'moveTo',
  'lineTo',
  'bezierCurveTo',
  'quadraticCurveTo',
  'arc',
  'arcTo',
  'ellipse',
  'rect',
  'roundRect',
  'clip',
  'fill',
  'stroke',
] as const;

const watch = {
  made: [] as Watched[],
  /** Errors the failing steps raised, in the order they were raised. */
  raised: [] as unknown[],
  trace: [] as string[],
  steps: 0,
  failAt: -1,
};

const describeArguments = (args: unknown[]) =>
  args
    .map((arg) => {
      if (typeof arg === 'number') return String(arg);
      if (arg instanceof TrackedCanvas) return `${arg.width}x${arg.height}`;
      if (arg && typeof arg === 'object' && 'width' in arg && 'height' in arg) return `${arg.width}x${arg.height}`;
      return typeof arg;
    })
    .join(',');

class Watched extends FaultCanvas {
  readonly lateUses: string[] = [];

  constructor(width: number, height: number) {
    super(width, height);
    watch.made.push(this);
    const context = this.ctx as unknown as Record<string, unknown>;
    for (const name of OPERATIONS) {
      const operation = context[name];
      if (typeof operation !== 'function') continue;
      const operate = (operation as (...args: unknown[]) => unknown).bind(context);
      context[name] = (...args: unknown[]) => {
        if (this.released) this.lateUses.push(name);
        watch.trace.push(`${this.ordinal}:${name}(${describeArguments(args)})`);
        try {
          return operate(...args);
        } catch (error) {
          // The fixture's own stand-in for a path rasteriser is refused on purpose and is not a failure under test.
          if (!(error instanceof Error && error.message === 'no path rasteriser')) watch.raised.push(error);
          throw error;
        }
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
        const error = new Error(`operation ${index} (${what}) refused`);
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

// ---- layers, selections and distances -----------------------------------------------------------------------------

type Scenario = {
  size: Size;
  density: number;
  delta: Point;
  alphas: number[];
  selection: SelectionProcessorSnapshot;
};

const rectangle = (x: number, y: number, w: number, h: number): Point[] => [
  { x, y },
  { x: x + w, y },
  { x: x + w, y: y + h },
  { x, y: y + h },
];

function scenarioFor(seed: number): Scenario {
  const rand = mulberry32(seed * 131 + 17);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const size = { width: pick([1, 3, 6, 9, 12]), height: pick([1, 2, 5, 7, 10]) };
  const density = pick([1, 1, 2]);
  const feather = pick([0, 0, 0, 2]);
  const antiAlias = rand() < 0.5;
  const x = Math.floor(rand() * Math.max(1, size.width - 2));
  const y = Math.floor(rand() * Math.max(1, size.height - 2));
  const w = Math.max(1, 2 + Math.floor(rand() * (size.width - x - 1)));
  const h = Math.max(1, 2 + Math.floor(rand() * (size.height - y - 1)));
  let selection: SelectionProcessorSnapshot;
  switch (pick(['rectangle', 'ellipse', 'path', 'mask'] as const)) {
    case 'rectangle':
      selection = { points: [rectangle(x, y, w, h)], featherRadius: feather, antiAlias };
      break;
    case 'ellipse':
      selection = {
        points: [
          Array.from({ length: 24 }, (_, i): Point => {
            const angle = (i / 24) * Math.PI * 2;
            return { x: x + w / 2 + (Math.cos(angle) * w) / 2, y: y + h / 2 + (Math.sin(angle) * h) / 2 };
          }),
        ],
        featherRadius: feather,
        antiAlias,
      };
      break;
    case 'path':
      selection = {
        points: [
          [
            { x, y },
            { x: x + w, y: y + Math.floor(h / 3) },
            { x: x + Math.floor(w / 2), y: y + h },
          ],
        ],
        featherRadius: feather,
        antiAlias,
      };
      break;
    default: {
      const bits = new Uint8Array(size.width * size.height);
      for (let row = y; row < Math.min(size.height, y + h); row += 1)
        for (let column = x; column < Math.min(size.width, x + w); column += 1)
          bits[row * size.width + column] = rand() < 0.7 ? 1 : 0;
      bits[y * size.width + x] = 1;
      const encoded = encodeRasterSelectionMask(bits, size.width, size.height, {
        x,
        y,
        width: Math.min(w, size.width - x),
        height: Math.min(h, size.height - y),
      });
      selection = {
        points: [],
        rasterMask: { ...encoded!, x, y },
        featherRadius: feather,
        antiAlias,
      } as unknown as SelectionProcessorSnapshot;
    }
  }
  const clear = seed % 11 === 0;
  return {
    size,
    density,
    // A distance that stays, one that leaves the layer on a side, none at all, and one the layer cannot grow to.
    delta:
      seed % 17 === 0
        ? { x: 7000, y: 7000 }
        : seed % 6 === 0
          ? { x: 0, y: 0 }
          : { x: Math.floor(rand() * 41) - 20, y: Math.floor(rand() * 41) - 20 },
    alphas: Array.from({ length: size.width * density * size.height * density }, () =>
      clear ? 0 : pick([255, 255, 255, 128, 0])
    ),
    selection,
  };
}

/** Six by five, every pixel opaque, the rectangle (1, 1) to (4, 3) selected: there is always a cut. */
const solid = (): Scenario => ({
  size: { width: 6, height: 5 },
  density: 1,
  delta: { x: 1, y: 1 },
  alphas: new Array<number>(30).fill(255),
  selection: { points: [rectangle(1, 1, 3, 2)], featherRadius: 0, antiAlias: false },
});

const hashOf = (data: ArrayLike<number>): string => {
  let h = 2166136261;
  for (let i = 0; i < data.length; i += 1) h = Math.imul(h ^ (data[i] as number), 16777619) >>> 0;
  return h.toString(16);
};

const moveFor = (scenario: Scenario, delta: Point = scenario.delta): SelectionMove => ({
  selectionId: 's',
  selection: scenario.selection,
  delta,
  layerBounds: { x: 6, y: 5, ...scenario.size },
  outlineOrigin: { x: 0, y: 0 },
});

// ---- one run ------------------------------------------------------------------------------------------------------

type Variant = 'alone' | 'held' | 'pieces';
type Run = {
  threw: unknown;
  /** The first error a failing step raised, or `null` when none did. */
  raised: unknown;
  /** Surfaces the caller received or keeps. */
  handedOut: Set<unknown>;
  made: Watched[];
  borrowed: { name: string; canvas: TrackedCanvas; hash: string }[];
  results: string[];
  steps: number;
  trace: string[];
};

function run(scenario: Scenario, variant: Variant, plan: readonly CanvasFault[] = [], failAt = -1): Run {
  pixelCanvases.length = 0;
  watch.made = [];
  watch.raised = [];
  watch.trace = [];
  // The test canvases rasterize no path: refusing the fill sends the selection mask to its own rasteriser.
  installFaultCanvas({ cpuSelectionMask: true });
  vi.stubGlobal('OffscreenCanvas', makeSurface);
  const raster = new TrackedCanvas(scenario.size.width * scenario.density, scenario.size.height * scenario.density);
  scenario.alphas.forEach((alpha, i) => {
    raster.ctx.pixels.set([(i * 37 + 11) & 255, (i * 91 + 5) & 255, (i * 17 + 200) & 255, alpha], i * 4);
  });
  const bitmap = scenario.density === 1 ? raster : new TrackedCanvas(scenario.size.width, scenario.size.height);
  if (bitmap !== raster) bitmap.ctx.pixels.fill(77);
  const borrowed = [
    { name: 'raster', canvas: raster, hash: hashOf(raster.ctx.pixels) },
    ...(bitmap === raster ? [] : [{ name: 'bitmap', canvas: bitmap, hash: hashOf(bitmap.ctx.pixels) }]),
  ];
  armCanvasFaults(plan);
  watch.failAt = failAt;
  watch.steps = 0;
  const source =
    scenario.density === 1 ? { bitmap: bitmap as never } : { bitmap: bitmap as never, backing: raster as never };
  const handedOut = new Set<unknown>();
  const results: string[] = [];
  const take = (out: readonly unknown[]) => {
    for (const item of out) {
      if (item instanceof Watched) handedOut.add(item);
      results.push(item instanceof TrackedCanvas ? hashOf(item.ctx.pixels) : JSON.stringify(item));
    }
  };
  let threw: unknown = null;
  try {
    if (variant === 'alone') take(moveSelectionPixels({ ...source, size: scenario.size }, moveFor(scenario)));
    else if (variant === 'held') {
      let held: { selection: object; lift: SelectionLift | null } | null = null;
      const liftOnce: LiftOnce = (selection, cut) => {
        if (held && held.selection === selection) return held.lift;
        const lift = cut();
        held = { selection, lift };
        return lift;
      };
      try {
        for (let i = 0; i < 3; i += 1)
          take(
            moveSelectionPixels(
              { ...source, size: scenario.size, liftOnce },
              moveFor(scenario, { x: scenario.delta.x + i, y: scenario.delta.y })
            )
          );
      } finally {
        const keeps = held as { lift: SelectionLift | null } | null;
        if (keeps?.lift) handedOut.add(keeps.lift.moved);
      }
    } else {
      // The caller owns the cut and gives it back itself, so the pieces are called one after the other with it.
      const lift = liftSelectionPixels({ raster: raster as never, size: scenario.size }, scenario.selection);
      if (lift) {
        handedOut.add(lift.moved);
        take(
          placeSelectionLift({ raster: raster as never, size: scenario.size }, lift, {
            delta: scenario.delta,
            layerBounds: { x: 6, y: 5, ...scenario.size },
          })
        );
      }
    }
  } catch (error) {
    threw = error;
  }
  return {
    threw,
    raised: watch.raised[0] ?? null,
    handedOut,
    made: [...watch.made],
    borrowed,
    results,
    steps: watch.steps,
    trace: [...watch.trace],
  };
}

/** What is wrong with a run, according to the oracle at the top of the file. Empty when nothing is. */
function wrongWith(outcome: Run, quiet: Run, refuses = false): string[] {
  const wrong: string[] = [];
  for (const { name, canvas, hash } of outcome.borrowed) {
    const attempts = releaseAttempts(canvas);
    if (attempts.width !== 0 || attempts.height !== 0) wrong.push(`${name} was given back while the caller holds it`);
    if (hashOf(canvas.ctx.pixels) !== hash) wrong.push(`${name} was written`);
  }
  outcome.made.forEach((canvas, index) => {
    const attempts = releaseAttempts(canvas);
    const label = `surface #${index} (${canvas.constructedAs.join('x')})`;
    if (canvas.lateUses.length > 0)
      wrong.push(`${label} was used after it was given back: ${canvas.lateUses.join(',')}`);
    if (outcome.handedOut.has(canvas)) {
      if (attempts.width !== 0 || attempts.height !== 0) wrong.push(`${label} was handed out and given back`);
      if (canvas.width === 0 || canvas.height === 0) wrong.push(`${label} was handed out with no size`);
      return;
    }
    // Where the platform accepts the release, the surface really has no size afterwards: the double records it.
    if (!refuses && (canvas.width !== 0 || canvas.height !== 0))
      wrong.push(`${label} still has a size after it was given back`);
    if (attempts.width !== 1 || attempts.height !== 1)
      wrong.push(`${label} was given back ${attempts.width} times on the width and ${attempts.height} on the height`);
    const releases = canvas.events.filter(({ kind }) => kind === 'set-width:0' || kind === 'set-height:0');
    const uses = canvas.events.filter(({ kind }) => !kind.startsWith('set-') && !kind.startsWith('use-after-release'));
    if (releases.some((release) => uses.some((use) => use.seq > release.seq)))
      wrong.push(`${label} was given back before its last use`);
  });
  if (outcome.threw !== null && outcome.raised !== null && outcome.threw !== outcome.raised) {
    // A failure the mask absorbs lets the call run on to the error a quiet call raises as well (a layer too large).
    const quietMessage = quiet.threw instanceof Error ? quiet.threw.message : null;
    if (!(quietMessage !== null && outcome.threw instanceof Error && outcome.threw.message === quietMessage))
      wrong.push(`the error that left is not the first one raised: ${String(outcome.threw)}`);
  }
  if (
    outcome.threw === null &&
    quiet.threw === null &&
    JSON.stringify(outcome.results) !== JSON.stringify(quiet.results)
  )
    wrong.push('a call that went on after a failure answered otherwise than a quiet call');
  return wrong;
}

const FAULT_KINDS = ['construct', 'nullContext', 'contextThrows', 'read', 'write', 'draw'] as const;
const REFUSALS: (CanvasFault | null)[] = [
  null,
  null,
  { kind: 'badAll' },
  { kind: 'badWidthAll' },
  { kind: 'badHeightAll' },
];
const VARIANTS = ['alone', 'held', 'pieces'] as const;

describe('a Move of selected pixels that fails part way', () => {
  it('gives back exactly what it made for itself when nothing fails', () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const scenario = scenarioFor(seed);
      for (const variant of VARIANTS) {
        const quiet = run(scenario, variant);
        expect(wrongWith(quiet, quiet), `seed ${seed} ${variant}`).toEqual([]);
      }
    }
  });

  it(`gives back what it made at every canvas and every failure, with the release refused or not, over ${SEEDS} seeds`, () => {
    const stats = { runs: 0, threw: 0, absorbed: 0, refused: 0, identityChecked: 0, cutsAbandoned: 0 };
    const problems: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const scenario = scenarioFor(seed);
      const rand = mulberry32(seed * 7 + 3);
      for (const variant of VARIANTS) {
        const quiet = run(scenario, variant);
        for (let ordinal = 0; ordinal <= quiet.made.length; ordinal += 1) {
          for (const kind of FAULT_KINDS) {
            const refusal = REFUSALS[Math.floor(rand() * REFUSALS.length)] ?? null;
            const plan: CanvasFault[] = [{ kind, ordinal }, ...(refusal ? [refusal] : [])];
            const outcome = run(scenario, variant, plan);
            stats.runs += 1;
            if (refusal) stats.refused += 1;
            if (outcome.threw !== null) {
              stats.threw += 1;
              if (outcome.raised !== null) stats.identityChecked += 1;
            } else if (outcome.made.length > 0 && (kind !== 'construct' || ordinal < quiet.made.length))
              stats.absorbed += 1;
            if (outcome.threw !== null && kind === 'nullContext' && ordinal >= 2 && quiet.made.length > 2)
              stats.cutsAbandoned += 1;
            for (const wrong of wrongWith(outcome, quiet, refusal !== null))
              if (problems.length < 8) problems.push(`seed ${seed} ${variant} ${JSON.stringify(plan)}: ${wrong}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
    // The sweep is not quiet: failures are raised, some are absorbed, some releases are refused, cuts do fail to set up.
    expect(stats.threw).toBeGreaterThan(stats.runs / 4);
    expect(stats.absorbed).toBeGreaterThan(stats.runs / 20);
    expect(stats.refused).toBeGreaterThan(stats.runs / 2);
    expect(stats.identityChecked).toBeGreaterThan(stats.runs / 5);
    expect(stats.cutsAbandoned).toBeGreaterThan(0);
  });

  it(`gives back what it made when any single operation of any context fails, over ${STEP_SEEDS} seeds`, () => {
    const stats = { runs: 0, threw: 0 };
    const problems: string[] = [];
    for (let seed = 1; seed <= STEP_SEEDS; seed += 1) {
      const scenario = scenarioFor(seed * 3);
      for (const variant of VARIANTS) {
        const quiet = run(scenario, variant);
        for (let step = 0; step < quiet.steps; step += 1) {
          const outcome = run(scenario, variant, [], step);
          stats.runs += 1;
          if (outcome.threw !== null) stats.threw += 1;
          for (const wrong of wrongWith(outcome, quiet))
            if (problems.length < 8) problems.push(`seed ${seed * 3} ${variant} operation ${step}: ${wrong}`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(stats.runs).toBeGreaterThan(STEP_SEEDS * 30);
    expect(stats.threw).toBeGreaterThan(stats.runs / 5);
  });
});

describe('the cut and the result that cannot be set up, when the platform also refuses to give them back', () => {
  const refusals = [
    ['both sides', { kind: 'badAll' }],
    ['the width', { kind: 'badWidthAll' }],
    ['the height', { kind: 'badHeightAll' }],
  ] as const;

  /** Canvas 0 is the mask surface, 1 the surface the pixels are read through, 2 the cut, 3 the result. */
  const cutFaults = ['write', 'contextThrows', 'nullContext', 'construct'] as const;
  const resultFaults = ['draw', 'write', 'contextThrows', 'nullContext', 'construct'] as const;

  it.each(refusals.flatMap(([name, refusal]) => cutFaults.map((kind) => [name, refusal, kind] as const)))(
    'keeps the error of a cut that fails (release refused on %s: %s)',
    (_name, refusal, kind) => {
      const outcome = run(solid(), 'pieces', [{ kind, ordinal: 2 }, refusal]);
      const cutMade = kind !== 'construct';
      expect(outcome.made).toHaveLength(cutMade ? 3 : 2);
      if (kind === 'nullContext') {
        expect(outcome.threw).toBeInstanceOf(Error);
        expect((outcome.threw as Error).message).toBe('Moving selected pixels requires a 2D canvas context');
      } else {
        expect(outcome.raised).not.toBeNull();
        expect(outcome.threw).toBe(outcome.raised);
      }
      outcome.made.forEach((canvas) => expect(releaseAttempts(canvas)).toEqual({ width: 1, height: 1 }));
      expect(wrongWith(outcome, run(solid(), 'pieces'), true)).toEqual([]);
    }
  );

  it.each(refusals.flatMap(([name, refusal]) => resultFaults.map((kind) => [name, refusal, kind] as const)))(
    'keeps the error of a result that fails (release refused on %s: %s)',
    (_name, refusal, kind) => {
      const outcome = run(solid(), 'alone', [{ kind, ordinal: 3 }, refusal]);
      const resultMade = kind !== 'construct';
      expect(outcome.made).toHaveLength(resultMade ? 4 : 3);
      if (kind === 'nullContext') {
        expect(outcome.threw).toBeInstanceOf(Error);
        expect((outcome.threw as Error).message).toBe('Moving selected pixels requires a 2D canvas context');
      } else {
        expect(outcome.raised).not.toBeNull();
        expect(outcome.threw).toBe(outcome.raised);
      }
      // The mask, the read surface, the cut and the result: each side of each was tried once.
      outcome.made.forEach((canvas) => expect(releaseAttempts(canvas)).toEqual({ width: 1, height: 1 }));
      expect(wrongWith(outcome, run(solid(), 'alone'), true)).toEqual([]);
    }
  );

  it('leaves a cut a holder keeps whole when the result fails, and gives the result back', () => {
    const outcome = run(solid(), 'held', [{ kind: 'draw', ordinal: 3 }, { kind: 'badAll' }]);
    expect(outcome.threw).toBe(outcome.raised);
    const [, , cut, result] = outcome.made;
    expect(releaseAttempts(cut!)).toEqual({ width: 0, height: 0 });
    expect(releaseAttempts(result!)).toEqual({ width: 1, height: 1 });
  });
});

describe('a Move of selected pixels that does not fail', () => {
  it('draws the result in this order: the layer, what is left of it, then the cut', () => {
    const outcome = run(solid(), 'alone');
    expect(outcome.threw).toBeNull();
    const [, , , result] = outcome.made;
    const onResult = outcome.trace.filter((entry) => entry.startsWith(`${result!.ordinal}:`));
    expect(onResult).toEqual([
      `${result!.ordinal}:drawImage(6x5,0,0)`,
      `${result!.ordinal}:putImageData(3x2,1,1)`,
      `${result!.ordinal}:drawImage(3x2,2,2)`,
    ]);
    expect(outcome.handedOut.has(result)).toBe(true);
    expect(releaseAttempts(result!)).toEqual({ width: 0, height: 0 });
  });
});
