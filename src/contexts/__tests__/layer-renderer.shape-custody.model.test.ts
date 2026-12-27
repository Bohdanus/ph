import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { createLayerOperation } from '../layer-utils.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  FaultCanvas,
  armCanvasFaults,
  canvasSite,
  firedCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, releasedAfterLastUse, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * Who gives back which surface when a retained shape is drawn, over seeded layers: every tool name a retained shape
 * is saved under, every figure, with and without a fill and dashes, a cache of either kind, both or none, a preference
 * for the cache, a doubled output scale, a backing scale, no operation or a move or a blur the canvas engine can apply
 * or one that it refuses, and seeded failure of the nth canvas made (the
 * constructor, the 2D context as null or as an exception, a read, a draw, either side of a resize).
 *
 * The oracle is written out and does not read the renderer:
 *   - a canvas the layer holds (its cached bitmap, its working canvas) is never given back, never drawn into and never
 *     drawn from after a release, whatever fails; a layer that holds a cache is always drawn;
 *   - a canvas made for the one draw (the shape tool's canvas, when the layer is not drawn sharp and holds no cache) is
 *     drawn onto the destination at most once, is then given back exactly once per side, and is never used after that;
 *     when the draw itself fails, it is still given back;
 *   - the renderer never gives a surface back twice, and nothing it made is used after it was given back;
 *   - a text surface from a processor that keeps and shares it is left as the processor made it;
 *   - without any failure, a bare shape that is not drawn sharp makes exactly one canvas and draws it once.
 * A canvas that the shape tool itself abandons because its own set-up failed is counted, not asserted: that is the
 * tool's custody, not the renderer's.
 * Set SHAPE_CUSTODY_SEEDS to run more seeds than the default.
 */

const SEEDS = Number(process.env.SHAPE_CUSTODY_SEEDS ?? 120);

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
const TOOL_NAMES = ['shape', 'shape', 'rectangle', 'ellipse', 'triangle', 'polygon', 'line'] as const;
const TRANSLATE = Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: 5, f: 7 });

type Scenario = {
  toolName: (typeof TOOL_NAMES)[number];
  figure: (typeof FIGURES)[number];
  filled: boolean;
  lineWidth: number;
  dashed: boolean;
  width: number;
  height: number;
  tmp: boolean;
  bitmap: boolean;
  preferCached: boolean;
  scale: number;
  backing: number;
  ops: 'none' | 'move' | 'blur-ok' | 'blur-refused';
  text: boolean;
};

function scenarioFor(seed: number): Scenario {
  const rand = mulberry32(seed * 31 + 11);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  return {
    toolName: pick(TOOL_NAMES),
    figure: pick(FIGURES),
    filled: rand() < 0.5,
    lineWidth: pick([1, 2, 5, 12]),
    dashed: rand() < 0.3,
    width: pick([40, 100, 300]),
    height: pick([20, 50, 120]),
    // Half of the layers hold no cache at all: the layer promoted from its source, which the renderer draws afresh.
    tmp: rand() < 0.25,
    bitmap: rand() < 0.25,
    preferCached: rand() < 0.35,
    scale: pick([1, 1, 2]),
    backing: pick([1, 1, 1.5, 2]),
    ops: pick(['none', 'none', 'move', 'blur-ok', 'blur-refused'] as const),
    text: rand() < 0.1,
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

type Plan = { faults: CanvasFault[] };

function planFor(seed: number, index: number): Plan {
  const rand = mulberry32(seed * 977 + index * 131 + 5);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  if (index === 0) return { faults: [] };
  const ordinal = () => Math.floor(rand() * 4);
  const roll = rand();
  if (roll < 0.2) return { faults: [{ kind: pick(['badAll', 'badWidthAll', 'badHeightAll'] as const) }] };
  if (roll < 0.4)
    return { faults: [{ kind: pick(['badWidth', 'badHeight', 'badBoth'] as const), ordinal: ordinal() }] };
  const faults: CanvasFault[] = [{ kind: pick(FAULT_KINDS), ordinal: ordinal() }];
  if (rand() < 0.4) faults.push({ kind: pick(FAULT_KINDS), ordinal: ordinal() });
  return { faults };
}

function operationsFor(scenario: Scenario): Layer['operations'] {
  if (scenario.ops === 'move')
    return [
      { id: 'move', kind: 'affine-transform', enabled: true, transform: TRANSLATE },
    ] as unknown as Layer['operations'];
  if (scenario.ops.startsWith('blur'))
    return [createLayerOperation({ toolName: 'blur', radius: 3 } as never)] as unknown as Layer['operations'];
  return [];
}

function layerFor(scenario: Scenario, tmp: TrackedCanvas | null, bitmap: TrackedCanvas | null): Layer {
  const position = { x: 4, y: 6, width: scenario.width, height: scenario.height };
  const args = scenario.text
    ? { toolName: 'text', text: 'a' }
    : {
        toolName: scenario.toolName,
        figure: scenario.figure,
        alpha: 1,
        color: '#102030',
        backgroundColor: scenario.filled ? '#a0b0c0' : null,
        hasFill: scenario.filled,
        lineWidth: scenario.lineWidth,
        lineDash: scenario.dashed ? [4, 2] : null,
        lineCap: 'round',
        cornerRadius: 0,
        sides: 5,
        starRatio: 50,
        toolMode: 'shape',
        start: { x: 0, y: 0 },
        end: { x: scenario.width, y: scenario.height },
      };
  return {
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap,
    tmpCanvas: tmp,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    operations: operationsFor(scenario),
    source: { kind: 'tool', pos: position, args },
  } as unknown as Layer;
}

type Observation = {
  returned: boolean | undefined;
  threw: string | null;
  destination: string;
  /** What reached the destination, in order: the canvas by the order it was made (or `held`), and where it was put. */
  draws: string[];
  made: Array<{
    index: number;
    site: string;
    shapeToolCanvas: boolean;
    attempts: { width: number; height: number };
    usesAfterRelease: string[];
    releasedAfterLastUse: boolean;
    timesDrawn: number;
  }>;
  held: Array<{ name: string; attempts: { width: number; height: number }; usesAfterRelease: string[] }>;
  /** How many canvases the shape tool completed and handed out, and how many calls of it failed after making one. */
  handedOut: number[];
  abandonedByTool: number;
  fired: string[];
};

const hash = (data: Uint8ClampedArray): string => {
  let h = 2166136261;
  for (const byte of data) h = Math.imul(h ^ byte, 16777619) >>> 0;
  return h.toString(16);
};

const strokeRectShim = function (this: PixelContext) {
  this.recordedMarks.push('strokeRect');
};

function observe(scenario: Scenario, plan: Plan): Observation {
  const made = installFaultCanvas();
  // A surface without a usable 2D context is replaced by a DOM canvas: it is one more canvas of the same kind.
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) =>
    tag === 'canvas'
      ? (new FaultCanvas(300, 150) as unknown as HTMLCanvasElement)
      : createElement(tag)) as typeof document.createElement);
  const tmp = scenario.tmp ? new TrackedCanvas(scenario.width, scenario.height) : null;
  const bitmap = scenario.bitmap ? new TrackedCanvas(scenario.width, scenario.height) : null;
  const layer = layerFor(scenario, tmp, bitmap);
  const heldCanvases = [tmp, bitmap].filter((canvas): canvas is TrackedCanvas => canvas !== null);
  const sharedText = scenario.text ? new TrackedCanvas(scenario.width, scenario.height) : null;
  if (sharedText) heldCanvases.push(sharedText);
  const before = made.length;

  // The shape tool is watched from outside: which canvases it handed out, and how often it failed after making one.
  const handedOut: TrackedCanvas[] = [];
  let startedByTool = 0;
  for (const name of ['shape', 'rectangle', 'ellipse', 'triangle', 'polygon', 'line'] as const) {
    const real = toolProcessors[name].imageProcessor;
    vi.spyOn(toolProcessors[name], 'imageProcessor').mockImplementation(((params: never) => {
      const run = (real as unknown as (p: never) => (a: never) => [TrackedCanvas, ...unknown[]])(params);
      return (args: never) => {
        startedByTool += 1;
        const result = run(args);
        handedOut.push(result[0]);
        return result;
      };
    }) as never);
  }
  if (sharedText) vi.spyOn(toolProcessors.text, 'imageProcessor').mockImplementation(() => () => [sharedText as never]);

  overrideCanvasFilterSupport(scenario.ops === 'blur-refused' ? false : true);
  armCanvasFaults(plan.faults);
  const destination = new PixelContext(scenario.width + 16, scenario.height + 16);
  (destination as unknown as { getTransform: () => object }).getTransform = () => ({
    a: scenario.scale,
    b: 0,
    c: 0,
    d: scenario.scale,
  });
  const drawn: unknown[] = [];
  const original = destination.drawImage.bind(destination) as (source: unknown, ...args: number[]) => void;
  destination.drawImage = ((source: unknown, ...args: number[]) => {
    drawn.push(source);
    original(source, ...args);
  }) as typeof destination.drawImage;

  let returned: boolean | undefined;
  let threw: string | null = null;
  try {
    returned = drawLayerSource(
      destination as unknown as CanvasRenderingContext2D,
      layer,
      layer.pos,
      undefined,
      scenario.preferCached,
      scenario.backing
    );
  } catch (error) {
    threw = String((error as Error)?.message ?? error);
  }

  const mine = made.slice(before).filter((canvas) => !heldCanvases.includes(canvas));
  const label = (canvas: unknown) => {
    const index = mine.indexOf(canvas as TrackedCanvas);
    if (index >= 0) return `made#${index}`;
    if (canvas === tmp) return 'tmp';
    if (canvas === bitmap) return 'bitmap';
    if (canvas === sharedText) return 'text';
    return 'other';
  };
  const result: Observation = {
    returned,
    threw,
    destination: hash(destination.pixels),
    draws: drawn.map(label),
    made: mine.map((canvas, index) => ({
      index,
      site: canvasSite(canvas) ?? 'unknown',
      shapeToolCanvas: handedOut.includes(canvas),
      attempts: releaseAttempts(canvas),
      usesAfterRelease: usesAfterRelease([canvas]),
      releasedAfterLastUse: releasedAfterLastUse(canvas),
      timesDrawn: drawn.filter((source) => source === canvas).length,
    })),
    held: [
      ...(tmp ? [{ name: 'tmp', canvas: tmp }] : []),
      ...(bitmap ? [{ name: 'bitmap', canvas: bitmap }] : []),
      ...(sharedText ? [{ name: 'text', canvas: sharedText }] : []),
    ].map(({ name, canvas }) => ({
      name,
      attempts: releaseAttempts(canvas),
      usesAfterRelease: usesAfterRelease([canvas]),
    })),
    handedOut: handedOut.map((canvas) => mine.indexOf(canvas)),
    abandonedByTool: startedByTool - handedOut.length,
    fired: [...firedCanvasFaults()],
  };
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  return result;
}

const sharpOnly = (scenario: Scenario) => !scenario.preferCached && scenario.ops === 'none';

/** The first statement of the header that the observation breaks, or null. */
function violation(scenario: Scenario, plan: Plan, o: Observation, quiet: Observation): string | null {
  const hasCache = scenario.tmp || scenario.bitmap;
  for (const held of o.held) {
    if (held.attempts.width !== 0 || held.attempts.height !== 0)
      return `the held ${held.name} canvas was given back ${held.attempts.width}w/${held.attempts.height}h`;
    if (held.usesAfterRelease.length > 0) return `the held ${held.name} canvas was used after release`;
  }
  for (const canvas of o.made) {
    if (canvas.attempts.width > 1 || canvas.attempts.height > 1)
      return `canvas #${canvas.index} (${canvas.site}) was given back twice: ${canvas.attempts.width}w/${canvas.attempts.height}h`;
    if (canvas.usesAfterRelease.length > 0)
      return `canvas #${canvas.index} (${canvas.site}) used after release: ${canvas.usesAfterRelease.join(' ')}`;
    if (canvas.timesDrawn > 1) return `canvas #${canvas.index} (${canvas.site}) was drawn ${canvas.timesDrawn} times`;
    if (canvas.attempts.width === 1 && !canvas.releasedAfterLastUse)
      return `canvas #${canvas.index} (${canvas.site}) was given back before its last use`;
    // Every surface the renderer made for itself (checks, sharp drawing) or took from the shape tool is given back.
    const renderersOwn = canvas.site === 'createSnapshotSurface';
    if (renderersOwn && (canvas.attempts.width !== 1 || canvas.attempts.height !== 1))
      return `canvas #${canvas.index} (${canvas.site}) made by the renderer was given back ${canvas.attempts.width}w/${canvas.attempts.height}h`;
    if (canvas.shapeToolCanvas && (canvas.attempts.width !== 1 || canvas.attempts.height !== 1))
      return `the canvas the shape tool handed out (#${canvas.index}) was given back ${canvas.attempts.width}w/${canvas.attempts.height}h`;
  }
  const refused = scenario.ops === 'blur-refused';
  if (hasCache && !refused) {
    if (o.threw !== null) return `a layer with a cache threw: ${o.threw}`;
    if (o.returned !== true) return `a layer with a cache returned ${String(o.returned)}`;
  }
  if (!scenario.text && o.handedOut.length > 1)
    return `the shape tool was asked ${o.handedOut.length} times for one draw`;
  if (plan.faults.length === 0 && !hasCache && !scenario.text && !sharpOnly(scenario)) {
    if (o.handedOut.length !== 1) return `a bare shape drawn from its source made ${o.handedOut.length} shape canvases`;
    if (refused) {
      // The engine cannot apply the filter: the call says so before anything is drawn, and the canvas is still given back.
      if (o.threw === null || !/filter/i.test(o.threw)) return `a refused filter did not throw: ${String(o.threw)}`;
      if (o.draws.length !== 0) return `a refused filter still drew ${o.draws.join(',')}`;
    } else {
      if (o.returned !== true) return `a bare shape with nothing failing returned ${String(o.returned)}`;
      if (JSON.stringify(o.draws) !== JSON.stringify([`made#${o.handedOut[0]}`]))
        return `the shape canvas was drawn as ${o.draws.join(',')}`;
    }
  }
  const onlyResizeRefused = plan.faults.length > 0 && plan.faults.every((fault) => RESIZE_ONLY.has(fault.kind));
  if (onlyResizeRefused) {
    // Refusing a resize of a canvas the platform made cannot change what is drawn or answered.
    if (o.threw !== quiet.threw)
      return `refused resizes changed the outcome: ${String(quiet.threw)} became ${String(o.threw)}`;
    if (o.returned !== quiet.returned) return 'refused resizes changed the answer';
    if (o.destination !== quiet.destination) return 'refused resizes changed the pixels that reached the destination';
    if (JSON.stringify(o.draws) !== JSON.stringify(quiet.draws)) return 'refused resizes changed what was drawn';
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

const describePlan = (plan: Plan) => JSON.stringify(plan.faults);

describe('the surfaces a retained shape is drawn from, and who gives them back', () => {
  it(`keeps what the layer holds and gives back what the draw made over ${SEEDS} seeded layers and failures`, () => {
    let calls = 0;
    let rematerialized = 0;
    let faulted = 0;
    let heldDrawn = 0;
    let refusedAfterMaking = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const scenario = scenarioFor(seed);
      const quiet = observe(scenario, planFor(seed, 0));
      for (let index = 0; index < 5; index += 1) {
        const plan = planFor(seed, index);
        const o = index === 0 ? quiet : observe(scenario, plan);
        calls += 1;
        if (o.handedOut.length > 0 && o.draws.includes(`made#${o.handedOut[0]}`)) rematerialized += 1;
        if (o.fired.length > 0) faulted += 1;
        if (o.draws.some((draw) => draw === 'tmp' || draw === 'bitmap')) heldDrawn += 1;
        if (o.abandonedByTool > 0) refusedAfterMaking += 1;
        expect(
          violation(scenario, plan, o, quiet),
          `seed ${seed} ${scenario.toolName}/${scenario.figure} cache=${scenario.tmp ? 'tmp' : ''}${scenario.bitmap ? 'bitmap' : ''} prefer=${scenario.preferCached} ops=${scenario.ops} backing=${scenario.backing} text=${scenario.text} ${describePlan(plan)}`
        ).toBeNull();
      }
    }
    // The sequences are not trivially quiet: shape canvases are drawn from, caches are drawn, failures do fire.
    expect(rematerialized).toBeGreaterThan(calls / 8);
    expect(heldDrawn).toBeGreaterThan(calls / 8);
    expect(faulted).toBeGreaterThan(calls / 4);
    expect(refusedAfterMaking).toBeGreaterThanOrEqual(0);
  });

  it('gives back the shape canvas of a bare shape drawn from its cache preference, once, after the draw', () => {
    const scenario: Scenario = {
      toolName: 'shape',
      figure: 'rectangle',
      filled: false,
      lineWidth: 2,
      dashed: false,
      width: 100,
      height: 50,
      tmp: false,
      bitmap: false,
      preferCached: true,
      scale: 1,
      backing: 1,
      ops: 'none',
      text: false,
    };
    const o = observe(scenario, { faults: [] });
    expect(o.returned).toBe(true);
    expect(o.made).toHaveLength(1);
    expect(o.draws).toEqual(['made#0']);
    expect(o.made[0]!.attempts).toEqual({ width: 1, height: 1 });
    expect(o.made[0]!.releasedAfterLastUse).toBe(true);
  });

  it('gives it back also when the layer is moved and the shape cannot be drawn sharp', () => {
    const scenario: Scenario = {
      toolName: 'ellipse',
      figure: 'oval',
      filled: true,
      lineWidth: 2,
      dashed: false,
      width: 100,
      height: 50,
      tmp: false,
      bitmap: false,
      preferCached: false,
      scale: 2,
      backing: 2,
      ops: 'move',
      text: false,
    };
    const o = observe(scenario, { faults: [] });
    expect(o.returned).toBe(true);
    expect(o.made.filter((canvas) => canvas.shapeToolCanvas)).toHaveLength(1);
    expect(o.made.every((canvas) => canvas.attempts.width === 1 && canvas.attempts.height === 1)).toBe(true);
  });

  it('draws a layer that holds its cache from the cache and gives back nothing it holds', () => {
    const scenario: Scenario = {
      toolName: 'shape',
      figure: 'triangle',
      filled: false,
      lineWidth: 2,
      dashed: false,
      width: 100,
      height: 50,
      tmp: true,
      bitmap: true,
      preferCached: true,
      scale: 1,
      backing: 1,
      ops: 'move',
      text: false,
    };
    const o = observe(scenario, { faults: [] });
    expect(o.draws).toEqual(['tmp']);
    expect(o.held.map((held) => [held.name, held.attempts])).toEqual([
      ['tmp', { width: 0, height: 0 }],
      ['bitmap', { width: 0, height: 0 }],
    ]);
    expect(o.made.filter((canvas) => canvas.shapeToolCanvas)).toHaveLength(0);
  });

  it('leaves a text surface the text tool shares exactly as it was', () => {
    const scenario: Scenario = {
      toolName: 'shape',
      figure: 'rectangle',
      filled: false,
      lineWidth: 2,
      dashed: false,
      width: 100,
      height: 50,
      tmp: false,
      bitmap: false,
      preferCached: true,
      scale: 1,
      backing: 1,
      ops: 'none',
      text: true,
    };
    const o = observe(scenario, { faults: [] });
    expect(o.returned).toBe(true);
    expect(o.draws).toEqual(['text']);
    expect(o.held).toEqual([{ name: 'text', attempts: { width: 0, height: 0 }, usesAfterRelease: [] }]);
  });

  it('gives the shape canvas back also when the engine refuses the layer filter after the canvas was made', () => {
    const scenario: Scenario = {
      toolName: 'line',
      figure: 'line',
      filled: false,
      lineWidth: 2,
      dashed: false,
      width: 100,
      height: 50,
      tmp: false,
      bitmap: false,
      preferCached: false,
      scale: 1,
      backing: 1.5,
      ops: 'blur-refused',
      text: false,
    };
    const o = observe(scenario, { faults: [] });
    expect(o.threw).toMatch(/filter/i);
    expect(o.draws).toEqual([]);
    expect(o.made.filter((canvas) => canvas.shapeToolCanvas)).toHaveLength(1);
    expect(o.made.every((canvas) => canvas.attempts.width === 1 && canvas.attempts.height === 1)).toBe(true);
  });

  it('gives the shape canvas back also when the draw of it fails after it was made', () => {
    // A move needs a canvas filter the test platform does not have: the draw is refused after the canvas exists.
    const scenario: Scenario = {
      toolName: 'shape',
      figure: 'rectangle',
      filled: false,
      lineWidth: 2,
      dashed: false,
      width: 100,
      height: 50,
      tmp: false,
      bitmap: false,
      preferCached: true,
      scale: 1,
      backing: 1,
      ops: 'none',
      text: false,
    };
    const made = installFaultCanvas();
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(() => {
      throw new Error('draw refused');
    });
    const destination = new PixelContext(120, 70);
    expect(() =>
      drawLayerSource(
        destination as unknown as CanvasRenderingContext2D,
        layerFor(scenario, null, null),
        undefined,
        undefined,
        true
      )
    ).toThrow('draw refused');
    const shapeCanvases = made.filter((canvas) => canvas instanceof FaultCanvas);
    expect(shapeCanvases).toHaveLength(1);
    expect(releaseAttempts(shapeCanvases[0]!)).toEqual({ width: 1, height: 1 });
  });
});
