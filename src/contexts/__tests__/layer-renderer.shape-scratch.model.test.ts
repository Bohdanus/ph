import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  FaultCanvas,
  armCanvasFaults,
  firedCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { usesAfterRelease, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * The temporary surfaces a retained shape is drawn through, over seeded layers (every figure, with and without a
 * fill, dashes, corner radius, sides, star ratio, path mode, a cache of either kind or none, a preference for the
 * cache, a doubled output scale) and seeded failures of the nth canvas made (the constructor, the 2D context as null or
 * as an exception, a read, a draw, either side of a resize, every resize, the shape's own drawing).
 *
 * The oracle is written out and does not read the renderer:
 *   - every surface the shape paths make is given back once per side: width and height each set to 0 exactly once,
 *     whether or not the platform accepts it, and never used after it was given back;
 *   - a layer that has a cached raster is always drawn: nothing that goes wrong with a temporary surface, in making,
 *     drawing, reading or giving back, makes the call throw or return false, or changes what reaches the destination;
 *   - when only resizes are refused on surfaces the platform made itself, nothing observable differs from the same
 *     call with no failure at all (what reaches the destination, the answer, the surfaces made);
 *   - what the layer holds, a cached bitmap that is frozen and a cached canvas, is never written;
 *   - with nothing failing, a shape is drawn once, sharp, onto a surface that is then given back.
 * Set SHAPE_SCRATCH_SEEDS to run more seeds than the default.
 */

const SEEDS = Number(process.env.SHAPE_SCRATCH_SEEDS ?? 150);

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

const FIGURES = ['line', 'rectangle', 'oval', 'triangle', 'polygon', 'star'] as const;

type Scenario = {
  figure: (typeof FIGURES)[number];
  filled: boolean;
  lineWidth: number;
  dashed: boolean;
  cornerRadius: number;
  sides: number;
  starRatio: number;
  toolMode: 'shape' | 'path' | undefined;
  width: number;
  height: number;
  tmp: boolean;
  bitmap: boolean;
  preferCached: boolean;
  scale: number;
};

function scenarioFor(seed: number): Scenario {
  const rand = mulberry32(seed * 31 + 7);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  return {
    figure: pick(FIGURES),
    filled: rand() < 0.5,
    lineWidth: pick([1, 2, 5, 12]),
    dashed: rand() < 0.3,
    cornerRadius: pick([0, 0, 4, 20]),
    sides: pick([3, 5, 8]),
    starRatio: pick([20, 50, 80]),
    toolMode: pick(['shape', 'shape', 'shape', undefined, 'path'] as const),
    width: pick([40, 100, 300]),
    height: pick([20, 50, 120]),
    // Most layers hold one cache or both; some none, which is the promoted layer that is drawn from its source alone.
    tmp: rand() < 0.4,
    bitmap: rand() < 0.4,
    preferCached: rand() < 0.1,
    scale: pick([1, 1, 2]),
  };
}

const FAULT_KINDS = [
  'construct',
  'nullContext',
  'contextThrows',
  'read',
  'draw',
  'badWidth',
  'badHeight',
  'badBoth',
] as const;
const RESIZE_ONLY = new Set(['badWidth', 'badHeight', 'badBoth', 'badAll', 'badWidthAll', 'badHeightAll']);

type Plan = { faults: CanvasFault[]; shapeDrawAt: number[] };

function planFor(seed: number, index: number): Plan {
  const rand = mulberry32(seed * 977 + index * 131 + 3);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  if (index === 0) return { faults: [], shapeDrawAt: [] };
  const roll = rand();
  const ordinal = () => Math.floor(rand() * 4);
  if (roll < 0.15)
    return { faults: [{ kind: pick(['badAll', 'badWidthAll', 'badHeightAll'] as const) }], shapeDrawAt: [] };
  if (roll < 0.35)
    return {
      faults: [{ kind: pick(['badWidth', 'badHeight', 'badBoth'] as const), ordinal: ordinal() }],
      shapeDrawAt: [],
    };
  if (roll < 0.5) {
    // The shape's own drawing fails on one surface and that surface also refuses to be given back.
    const at = ordinal();
    return { faults: [{ kind: pick(['badWidth', 'badHeight', 'badBoth'] as const), ordinal: at }], shapeDrawAt: [at] };
  }
  if (roll < 0.65) {
    // A DOM canvas stands in for a surface without a usable context, and refuses a side of its own sizing or release.
    const at = ordinal();
    return {
      faults: [
        { kind: 'nullContext', ordinal: at },
        { kind: pick(['badWidth', 'badHeight', 'badBoth'] as const), ordinal: at + 1 },
      ],
      shapeDrawAt: [],
    };
  }
  if (roll < 0.75) {
    // The stand-in for a surface without a usable context cannot be made, or has no usable context either.
    const at = ordinal();
    return {
      faults: [
        { kind: 'nullContext', ordinal: at },
        { kind: pick(['construct', 'nullContext', 'contextThrows'] as const), ordinal: at + 1 },
      ],
      shapeDrawAt: [],
    };
  }
  const faults: CanvasFault[] = [{ kind: pick(FAULT_KINDS), ordinal: ordinal() }];
  if (rand() < 0.4) faults.push({ kind: pick(FAULT_KINDS), ordinal: ordinal() });
  return { faults, shapeDrawAt: rand() < 0.2 ? [ordinal()] : [] };
}

// ---- the platform doubles ----------------------------------------------------------------------

/** A canvas whose own 2D drawing (the last call of every figure) fails, for the ordinals listed. */
let shapeDrawAt = new Set<number>();
/** The function in the renderer or the tools that asked for the canvas: the first stack frame outside the doubles. */
const askedBy = (): string => {
  for (const frame of (new Error().stack ?? '').split('\n').slice(1)) {
    const name = /at (?:new )?([\w$]+)/.exec(frame)?.[1];
    if (!name || /^(askedBy|ShapeFaultCanvas|FaultCanvas|TrackedCanvas|PixelOffscreenCanvas)$/.test(name)) continue;
    return name;
  }
  return 'unknown';
};
const askedByOrdinal = new Map<number, string>();
class ShapeFaultCanvas extends FaultCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    askedByOrdinal.set(this.ordinal, askedBy());
    if (shapeDrawAt.has(this.ordinal)) {
      const ctx = this.ctx as unknown as Record<string, unknown>;
      for (const name of ['stroke', 'strokeRect']) {
        ctx[name] = () => {
          throw new Error('shape drawing refused');
        };
      }
    }
  }
}

const domMade = new Set<TrackedCanvas>();

function installPlatform(): readonly TrackedCanvas[] {
  const made = installFaultCanvas();
  vi.stubGlobal('OffscreenCanvas', ShapeFaultCanvas as unknown as typeof OffscreenCanvas);
  domMade.clear();
  askedByOrdinal.clear();
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag !== 'canvas') return createElement(tag);
    const canvas = new ShapeFaultCanvas(300, 150);
    domMade.add(canvas);
    return canvas as unknown as HTMLCanvasElement;
  }) as typeof document.createElement);
  return made;
}

const isScratch = (canvas: TrackedCanvas): boolean =>
  domMade.has(canvas) ||
  (canvas instanceof FaultCanvas && askedByOrdinal.get(canvas.ordinal) === 'createSnapshotSurface');

const strokeRectShim = function (this: PixelContext) {
  this.recordedMarks.push('strokeRect');
};

// ---- one call, observed -------------------------------------------------------------------------

type Observation = {
  returned: boolean | undefined;
  threw: string | null;
  destination: string;
  draws: Array<{ source: string; args: number[]; marks: string[]; pixels: string; size: [number, number] | null }>;
  canvases: Array<{
    ordinal: number;
    scratch: boolean;
    dom: boolean;
    attempts: { width: number; height: number };
    final: [number, number];
    sequence: string;
    usesAfterRelease: string[];
  }>;
  fired: string[];
  cacheDims: string;
};

const hash = (data: Uint8ClampedArray): string => {
  let h = 2166136261;
  for (const byte of data) h = Math.imul(h ^ byte, 16777619) >>> 0;
  return h.toString(16);
};

function layerFor(
  scenario: Scenario,
  cache: { tmp: { width: number; height: number } | null; bitmap: object | null }
): Layer {
  const position = { x: 4, y: 6, width: scenario.width, height: scenario.height };
  return {
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap: cache.bitmap,
    tmpCanvas: cache.tmp,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    operations: [],
    source: {
      kind: 'tool',
      pos: position,
      args: {
        toolName: 'shape',
        figure: scenario.figure,
        alpha: 1,
        color: '#102030',
        backgroundColor: scenario.filled ? '#a0b0c0' : null,
        hasFill: scenario.filled,
        lineWidth: scenario.lineWidth,
        lineDash: scenario.dashed ? [4, 2] : null,
        lineCap: 'round',
        cornerRadius: scenario.cornerRadius,
        sides: scenario.sides,
        starRatio: scenario.starRatio,
        toolMode: scenario.toolMode,
        start: { x: 0, y: 0 },
        end: { x: scenario.width, y: scenario.height },
      },
    },
  } as unknown as Layer;
}

/** The layer and its cache, kept across calls to look at what the renderer remembers between them. */
type Held = {
  layer: Layer;
  tmp: { width: number; height: number } | null;
  bitmap: { width: number; height: number; close(): void } | null;
};

const holdFor = (scenario: Scenario): Held => {
  const tmp = scenario.tmp ? { width: scenario.width, height: scenario.height } : null;
  // A bitmap that cannot be written: any write by the renderer to a borrowed cache would throw.
  const bitmap = scenario.bitmap ? Object.freeze({ width: scenario.width, height: scenario.height, close() {} }) : null;
  return { layer: layerFor(scenario, { tmp, bitmap }), tmp, bitmap };
};

function observe(
  draw: typeof drawLayerSource,
  scenario: Scenario,
  plan: Plan,
  held: Held = holdFor(scenario)
): Observation {
  const made = installPlatform();
  shapeDrawAt = new Set(plan.shapeDrawAt);
  armCanvasFaults(plan.faults);
  const { layer, tmp, bitmap } = held;
  const destination = new PixelContext(scenario.width + 16, scenario.height + 16);
  (destination as unknown as { getTransform: () => { a: number; b: number; c: number; d: number } }).getTransform =
    () => ({
      a: scenario.scale,
      b: 0,
      c: 0,
      d: scenario.scale,
    });
  const draws: Observation['draws'] = [];
  const original = destination.drawImage.bind(destination) as (source: unknown, ...args: number[]) => void;
  destination.drawImage = ((source: unknown, ...args: number[]) => {
    const canvas = source as Partial<TrackedCanvas> & { ctx?: PixelContext };
    const index = made.indexOf(source as TrackedCanvas);
    draws.push({
      source: index >= 0 ? `made#${index}` : source === tmp ? 'tmpCanvas' : source === bitmap ? 'bitmap' : 'other',
      args,
      marks: canvas.ctx ? [...canvas.ctx.recordedMarks] : [],
      pixels: canvas.ctx ? hash(canvas.ctx.pixels) : '',
      size: index >= 0 && isScratch(made[index]!) ? [canvas.width as number, canvas.height as number] : null,
    });
    original(source, ...args);
  }) as typeof destination.drawImage;

  let returned: boolean | undefined;
  let threw: string | null = null;
  try {
    returned = draw(
      destination as unknown as CanvasRenderingContext2D,
      layer,
      layer.pos,
      undefined,
      scenario.preferCached,
      1
    );
  } catch (error) {
    threw = String((error as Error)?.message ?? error);
  }
  const canvases = made.map((canvas) => ({
    ordinal: canvas instanceof FaultCanvas ? canvas.ordinal : -1,
    scratch: isScratch(canvas),
    dom: domMade.has(canvas),
    attempts: releaseAttempts(canvas),
    final: [canvas.width, canvas.height] as [number, number],
    sequence: canvas.events.map((event) => event.kind.replace(/use-after-release:.*/, 'USE-AFTER-RELEASE')).join(','),
    usesAfterRelease: usesAfterRelease([canvas]),
  }));
  const result: Observation = {
    returned,
    threw,
    destination: hash(destination.pixels),
    draws,
    canvases,
    fired: [...firedCanvasFaults()],
    cacheDims: `${tmp ? `${tmp.width}x${tmp.height}` : '-'}|${bitmap ? `${bitmap.width}x${bitmap.height}:${Object.isFrozen(bitmap)}` : '-'}`,
  };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  return result;
}

/** The oracle: every statement of the header, for one call. Returns the first violation. */
function violation(scenario: Scenario, plan: Plan, o: Observation, quiet: Observation): string | null {
  const hasCache = scenario.tmp || scenario.bitmap;
  for (const canvas of o.canvases) {
    if (!canvas.scratch) continue;
    if (canvas.attempts.width !== 1 || canvas.attempts.height !== 1) {
      return `surface #${canvas.ordinal}${canvas.dom ? ' (DOM)' : ''} was given back ${canvas.attempts.width}w/${canvas.attempts.height}h, expected 1w/1h [${canvas.sequence}]`;
    }
    if (canvas.usesAfterRelease.length > 0)
      return `surface #${canvas.ordinal} used after release: ${canvas.usesAfterRelease.join(' ')}`;
  }
  // Whatever surface the shape was drawn on, the platform's own or the stand-in, had the size the shape needs.
  const expectedSize = [
    Math.max(1, Math.ceil(scenario.width * scenario.scale)),
    Math.max(1, Math.ceil(scenario.height * scenario.scale)),
  ];
  for (const draw of o.draws) {
    if (draw.size && JSON.stringify(draw.size) !== JSON.stringify(expectedSize)) {
      return `the shape was drawn from a surface of ${draw.size.join('x')}, expected ${expectedSize.join('x')}`;
    }
  }
  if (hasCache) {
    if (o.threw !== null) return `a layer with a cache threw: ${o.threw}`;
    if (o.returned !== true) return `a layer with a cache returned ${String(o.returned)}`;
    if (!o.draws.some((draw) => draw.source !== 'other')) return 'a layer with a cache drew nothing';
  }
  if (o.cacheDims !== quiet.cacheDims) return `the cache was written: ${quiet.cacheDims} became ${o.cacheDims}`;
  const onlyResizeRefused =
    plan.faults.length > 0 &&
    plan.shapeDrawAt.length === 0 &&
    plan.faults.every((fault) => RESIZE_ONLY.has(fault.kind));
  if (onlyResizeRefused) {
    // Refusing a resize of a surface the platform made cannot change what is drawn, answered or made.
    if (o.threw !== quiet.threw)
      return `refused resizes changed the outcome: ${String(quiet.threw)} became ${String(o.threw)}`;
    if (o.returned !== quiet.returned)
      return `refused resizes changed the answer from ${String(quiet.returned)} to ${String(o.returned)}`;
    if (o.destination !== quiet.destination) return 'refused resizes changed the pixels that reached the destination';
    if (JSON.stringify(o.draws) !== JSON.stringify(quiet.draws))
      return 'refused resizes changed what was drawn onto the destination';
    if (o.canvases.length !== quiet.canvases.length)
      return `refused resizes changed how many surfaces were made, ${quiet.canvases.length} to ${o.canvases.length}`;
  }
  return null;
}

beforeEach(() => {
  (PixelContext.prototype as unknown as { strokeRect?: unknown }).strokeRect = strokeRectShim;
});
afterEach(() => {
  delete (PixelContext.prototype as unknown as { strokeRect?: unknown }).strokeRect;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const describePlan = (plan: Plan) =>
  `${JSON.stringify(plan.faults)}${plan.shapeDrawAt.length ? ` + shape drawing refused on ${plan.shapeDrawAt.join(',')}` : ''}`;

describe('the surfaces a retained shape is drawn through, against a written oracle', () => {
  it(`gives every surface back once per side over ${SEEDS} seeded layers and failures`, () => {
    let calls = 0;
    let withSurfaces = 0;
    let withDom = 0;
    let faulted = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const scenario = scenarioFor(seed);
      const quiet = observe(drawLayerSource, scenario, planFor(seed, 0));
      for (let index = 0; index < 5; index += 1) {
        const plan = planFor(seed, index);
        const o = index === 0 ? quiet : observe(drawLayerSource, scenario, plan);
        calls += 1;
        if (o.canvases.some((canvas) => canvas.scratch)) withSurfaces += 1;
        if (o.canvases.some((canvas) => canvas.dom)) withDom += 1;
        if (o.fired.length > 0) faulted += 1;
        const why = violation(scenario, plan, o, quiet);
        expect(
          why,
          `seed ${seed} ${scenario.figure} cache=${scenario.tmp ? 'tmp' : ''}${scenario.bitmap ? 'bitmap' : ''} ${describePlan(plan)}`
        ).toBeNull();
      }
    }
    // The sequences are not trivially quiet: surfaces are made, the DOM stand-in is used, and failures do fire.
    expect(withSurfaces).toBeGreaterThan(calls / 3);
    expect(withDom).toBeGreaterThan(SEEDS / 20);
    expect(faulted).toBeGreaterThan(calls / 4);
  });

  it.each([
    ['the source check surface cannot be read', [{ kind: 'read', ordinal: 0 }]],
    ['the compare check surface cannot be read', [{ kind: 'read', ordinal: 1 }]],
    ['the cached bitmap cannot be drawn onto the compare surface', [{ kind: 'draw', ordinal: 1 }]],
    ['the first check surface has no context at all', [{ kind: 'contextThrows', ordinal: 0 }]],
    ['the second check surface has no context at all', [{ kind: 'contextThrows', ordinal: 1 }]],
  ] as Array<[string, CanvasFault[]]>)('draws the cached bitmap, not the shape, when %s', (_name, faults) => {
    const scenario: Scenario = {
      figure: 'oval',
      filled: false,
      lineWidth: 2,
      dashed: false,
      cornerRadius: 0,
      sides: 5,
      starRatio: 50,
      toolMode: 'shape',
      width: 100,
      height: 50,
      tmp: false,
      bitmap: true,
      preferCached: false,
      scale: 1,
    };
    const plan: Plan = { faults, shapeDrawAt: [] };
    const quiet = observe(drawLayerSource, scenario, { faults: [], shapeDrawAt: [] });
    expect(quiet.draws.map((draw) => draw.source)).toEqual(['made#2']);
    const o = observe(drawLayerSource, scenario, plan);
    expect(violation(scenario, plan, o, quiet)).toBeNull();
    expect(o.draws.map((draw) => draw.source)).toEqual(['bitmap']);
    expect(o.returned).toBe(true);
  });

  it('does not remember a check that could not be made against the cached bitmap', () => {
    const scenario: Scenario = {
      figure: 'oval',
      filled: false,
      lineWidth: 2,
      dashed: false,
      cornerRadius: 0,
      sides: 5,
      starRatio: 50,
      toolMode: 'shape',
      width: 100,
      height: 50,
      tmp: false,
      bitmap: true,
      preferCached: false,
      scale: 1,
    };
    const held = holdFor(scenario);
    const failed = observe(
      drawLayerSource,
      scenario,
      { faults: [{ kind: 'construct', ordinal: 0 }], shapeDrawAt: [] },
      held
    );
    expect(failed.draws.map((draw) => draw.source)).toEqual(['bitmap']);
    // Nothing is failing now: the same bitmap of the same layer is checked again, and the shape is drawn sharp.
    const again = observe(drawLayerSource, scenario, { faults: [], shapeDrawAt: [] }, held);
    expect(again.draws.map((draw) => draw.source)).toEqual(['made#2']);
  });

  it('draws a plain shape once, sharp, and gives its surface back (nothing failing)', () => {
    const scenario: Scenario = {
      figure: 'rectangle',
      filled: false,
      lineWidth: 2,
      dashed: false,
      cornerRadius: 0,
      sides: 5,
      starRatio: 50,
      toolMode: 'shape',
      width: 100,
      height: 50,
      tmp: true,
      bitmap: false,
      preferCached: false,
      scale: 1,
    };
    const o = observe(drawLayerSource, scenario, { faults: [], shapeDrawAt: [] });
    expect(o.returned).toBe(true);
    expect(o.draws.map((draw) => draw.source)).toEqual(['made#0']);
    expect(o.draws[0]!.marks).toContain('strokeRect');
    expect(o.canvases).toHaveLength(1);
    expect(o.canvases[0]!.attempts).toEqual({ width: 1, height: 1 });
    expect(o.canvases[0]!.final).toEqual([0, 0]);
  });
});
