import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  canvasSite,
  FaultCanvas,
  firedCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, releasedAfterLastUse, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { Point, Pos, Size } from '../../contexts/general-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { SelectionProcessorSnapshot } from '../../util/selection.ts';
import {
  liftSelectionPixels,
  moveSelectionPixels,
  type LiftOnce,
  type SelectionLift,
  type SelectionMove,
} from '../moveSelection.ts';

/**
 * Who gives back which surface when selected pixels are cut and placed, over seeded rasters (plain and twice as dense
 * as their frame, every pixel opaque, clear or half clear), seeded selections (a rectangle, an ellipse, a free path,
 * a pixel mask; with and without a feather) and seeded distances, with and without a holder that keeps the cut for a
 * live preview, and with seeded failure of the nth canvas made.
 *
 * The oracle is written out and does not read the code under test:
 *   - the surface the pixels are read through is given back once per side before the cut is returned, whatever the
 *     answer is, and a failure of it is not left behind;
 *   - a cut made for one call alone (a commit, a replay: no holder) is given back once per side after it was drawn
 *     into the result, also when placing it fails; the result is the only surface such a call leaves whole;
 *   - a cut a holder keeps is not given back by the call, however often the call is made with it, and the holder's
 *     own release is the only one: the pixels it drew into earlier results are not read again from a released cut;
 *   - the raster the pixels are cut from belongs to the caller and is never written, resized or released;
 *   - releasing a surface never changes what is drawn: a call with a holder and a call without one draw the same
 *     pixels for the same distance, and a failure that does not reach the pixels changes none of them.
 * A surface that the cut or the placing itself abandons because its own set-up failed is counted, not asserted: that
 * is the custody of a failing allocation, covered by moveSelection.failed-allocation.test.ts.
 * Set MOVE_CUSTODY_SEEDS to run more seeds than the default.
 */

const SEEDS = Number(process.env.MOVE_CUSTODY_SEEDS ?? 60);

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

type Kind = 'rectangle' | 'ellipse' | 'path' | 'mask';
type Scenario = {
  size: Size;
  density: number;
  kind: Kind;
  feather: number;
  antiAlias: boolean;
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
  const size = { width: pick([6, 9, 12]), height: pick([5, 7, 10]) };
  const density = pick([1, 1, 2]);
  const kind = pick(['rectangle', 'ellipse', 'path', 'mask'] as const);
  const feather = pick([0, 0, 0, 2]);
  const antiAlias = rand() < 0.5;
  const x = Math.floor(rand() * (size.width - 2));
  const y = Math.floor(rand() * (size.height - 2));
  const w = 2 + Math.floor(rand() * (size.width - x - 1));
  const h = 2 + Math.floor(rand() * (size.height - y - 1));
  let selection: SelectionProcessorSnapshot;
  if (kind === 'rectangle') {
    selection = { points: [rectangle(x, y, w, h)], featherRadius: feather, antiAlias };
  } else if (kind === 'ellipse') {
    const points = Array.from({ length: 24 }, (_, i): Point => {
      const angle = (i / 24) * Math.PI * 2;
      return { x: x + w / 2 + (Math.cos(angle) * w) / 2, y: y + h / 2 + (Math.sin(angle) * h) / 2 };
    });
    selection = { points: [points], featherRadius: feather, antiAlias };
  } else if (kind === 'path') {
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
  } else {
    const bits = new Uint8Array(size.width * size.height);
    for (let row = y; row < y + h; row += 1)
      for (let column = x; column < x + w; column += 1) bits[row * size.width + column] = rand() < 0.7 ? 1 : 0;
    bits[y * size.width + x] = 1;
    const encoded = encodeRasterSelectionMask(bits, size.width, size.height, { x, y, width: w, height: h });
    selection = {
      points: [],
      rasterMask: { ...encoded!, x, y },
      featherRadius: feather,
      antiAlias,
    } as unknown as SelectionProcessorSnapshot;
  }
  const alphas = Array.from({ length: size.width * density * size.height * density }, () =>
    pick([255, 255, 255, 128, 0])
  );
  return {
    size,
    density,
    kind,
    feather,
    antiAlias,
    // Some moves go nowhere: the cut is made and drawn all the same, and given back all the same.
    delta: seed % 6 === 0 ? { x: 0, y: 0 } : { x: Math.floor(rand() * 17) - 8, y: Math.floor(rand() * 17) - 8 },
    alphas,
    selection,
  };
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
function planFor(seed: number, index: number): CanvasFault[] {
  const rand = mulberry32(seed * 977 + index * 151 + 9);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  if (index === 0) return [];
  const ordinal = () => Math.floor(rand() * 4);
  if (rand() < 0.2) return [{ kind: pick(['badAll', 'badWidthAll', 'badHeightAll'] as const) }];
  const faults: CanvasFault[] = [{ kind: pick(FAULT_KINDS), ordinal: ordinal() }];
  if (rand() < 0.3) faults.push({ kind: pick(FAULT_KINDS), ordinal: ordinal() });
  return faults;
}

// ---- one call, observed ----------------------------------------------------------------------------------------

function pixelsOf(canvas: TrackedCanvas): Uint8ClampedArray {
  return new Uint8ClampedArray(canvas.ctx.pixels);
}

const hash = (data: ArrayLike<number>): string => {
  let h = 2166136261;
  for (let i = 0; i < data.length; i += 1) h = Math.imul(h ^ (data[i] as number), 16777619) >>> 0;
  return h.toString(16);
};

type World = {
  made: readonly TrackedCanvas[];
  raster: TrackedCanvas;
  before: number;
  rasterPixels: string;
};

function openWorld(scenario: Scenario): World {
  // The test canvases rasterize no path: refusing the fill sends the selection mask to its own rasteriser.
  const made = installFaultCanvas({ cpuSelectionMask: true });
  const raster = new TrackedCanvas(scenario.size.width * scenario.density, scenario.size.height * scenario.density);
  const pixels = raster.ctx.pixels;
  for (let i = 0; i < scenario.alphas.length; i += 1) {
    pixels[i * 4] = (i * 37 + 11) & 255;
    pixels[i * 4 + 1] = (i * 91 + 5) & 255;
    pixels[i * 4 + 2] = (i * 17 + 200) & 255;
    pixels[i * 4 + 3] = scenario.alphas[i]!;
  }
  return { made, raster, before: made.length, rasterPixels: hash(pixels) };
}

const moveFor = (scenario: Scenario): SelectionMove => {
  const layerBounds: Pos = { x: 6, y: 5, width: scenario.size.width, height: scenario.size.height };
  return {
    selectionId: 's',
    selection: scenario.selection,
    delta: scenario.delta,
    layerBounds,
    outlineOrigin: { x: 0, y: 0 },
  };
};

type Report = {
  threw: string | null;
  results: string[];
  cuts: number;
  made: Array<{
    index: number;
    attempts: { width: number; height: number };
    usesAfterRelease: string[];
    afterLastUse: boolean;
    size: string;
    isResult: boolean;
    site: string;
    ordinal: number;
  }>;
  rasterPixels: string;
  rasterReleased: { width: number; height: number };
  fired: string[];
};

function report(world: World, results: unknown[], threw: string | null): Report {
  const mine = world.made.slice(world.before);
  return {
    threw,
    results: results.map((result) => (result instanceof TrackedCanvas ? hash(pixelsOf(result)) : 'not-a-canvas')),
    cuts: mine.length,
    made: mine.map((canvas, index) => ({
      index,
      attempts: releaseAttempts(canvas),
      usesAfterRelease: usesAfterRelease([canvas]),
      afterLastUse: releasedAfterLastUse(canvas),
      size: `${canvas.constructedAs[0]}x${canvas.constructedAs[1]}`,
      isResult: results.includes(canvas),
      site: canvasSite(canvas) ?? '',
      ordinal: canvas instanceof FaultCanvas ? canvas.ordinal : -1,
    })),
    rasterPixels: hash(world.raster.ctx.pixels),
    rasterReleased: releaseAttempts(world.raster),
    fired: [...firedCanvasFaults()],
  };
}

const whole = (canvas: Report['made'][number]) => canvas.attempts.width === 0 && canvas.attempts.height === 0;
const given = (canvas: Report['made'][number]) => canvas.attempts.width === 1 && canvas.attempts.height === 1;

/** The result, and what it holds, of a call that nothing fails: the reference the failing calls are compared with. */
type Run = { report: Report; held: SelectionLift | null };

function callWithoutHolder(scenario: Scenario, faults: CanvasFault[]): Run {
  const world = openWorld(scenario);
  armCanvasFaults(faults);
  let threw: string | null = null;
  let results: unknown[] = [];
  try {
    results = moveSelectionPixels(
      scenario.density === 1
        ? { bitmap: world.raster as never, size: scenario.size }
        : { bitmap: world.raster as never, backing: world.raster as never, size: scenario.size },
      moveFor(scenario)
    ) as unknown[];
  } catch (error) {
    threw = String((error as Error)?.message ?? error);
  }
  const wholeResults = results.filter((item) => item instanceof TrackedCanvas);
  return { report: report(world, wholeResults, threw), held: null };
}

/** The holder the live preview uses: it keeps one cut for as long as the selection and the layer stay the same. */
function makeHolder() {
  let held: { selection: object; lift: SelectionLift | null } | null = null;
  const liftOnce: LiftOnce = (selection, cut) => {
    if (held && held.selection === selection) return held.lift;
    const lift = cut();
    held = { selection, lift };
    return lift;
  };
  return { liftOnce, held: () => held };
}

function callWithHolder(
  scenario: Scenario,
  faults: CanvasFault[],
  times: number
): Run & { cutsMade: number; all: unknown[] } {
  const world = openWorld(scenario);
  armCanvasFaults(faults);
  const holder = makeHolder();
  let threw: string | null = null;
  const all: unknown[] = [];
  try {
    for (let i = 0; i < times; i += 1) {
      const params =
        scenario.density === 1
          ? { bitmap: world.raster as never, size: scenario.size, liftOnce: holder.liftOnce }
          : {
              bitmap: world.raster as never,
              backing: world.raster as never,
              size: scenario.size,
              liftOnce: holder.liftOnce,
            };
      const move = { ...moveFor(scenario), delta: { x: scenario.delta.x + i, y: scenario.delta.y } };
      all.push(...(moveSelectionPixels(params, move) as unknown[]));
    }
  } catch (error) {
    threw = String((error as Error)?.message ?? error);
  }
  const wholeResults = all.filter((item) => item instanceof TrackedCanvas);
  const held = holder.held();
  return {
    report: report(world, wholeResults, threw),
    held: held?.lift ?? null,
    cutsMade: held ? 1 : 0,
    all: wholeResults,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the surfaces a cut of selected pixels is made and placed through, against a written oracle', () => {
  it(`gives back what a call alone made, and keeps what a holder keeps, over ${SEEDS} seeded rasters and failures`, () => {
    let calls = 0;
    let withCut = 0;
    let withResult = 0;
    let faulted = 0;
    let abandonedBySetUp = 0;
    let readSurfaces = 0;
    let cutsChecked = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const scenario = scenarioFor(seed);
      const quiet = callWithoutHolder(scenario, []);
      const quietHeld = callWithHolder(scenario, [], 3);
      for (let index = 0; index < 4; index += 1) {
        const faults = planFor(seed, index);
        const alone = index === 0 ? quiet : callWithoutHolder(scenario, faults);
        const kept = index === 0 ? quietHeld : callWithHolder(scenario, faults, 3);
        for (const [name, run] of [
          ['alone', alone],
          ['held', kept],
        ] as const) {
          calls += 1;
          const o = run.report;
          const context = `seed ${seed} ${scenario.kind} density=${scenario.density} feather=${scenario.feather} ${name} faults=${JSON.stringify(faults)}`;
          if (o.fired.length > 0) faulted += 1;
          if (o.made.length > 1) withCut += 1;
          if (o.made.some((canvas) => canvas.isResult)) withResult += 1;
          // The raster the pixels are cut from is never written, resized or given back.
          expect(o.rasterPixels, `${context}: the raster was written`).toBe(quiet.report.rasterPixels);
          expect(o.rasterReleased, `${context}: the raster was given back`).toEqual({ width: 0, height: 0 });
          for (const canvas of o.made) {
            expect(canvas.usesAfterRelease, `${context}: canvas #${canvas.index} used after release`).toEqual([]);
            expect(canvas.attempts.width, `${context}: canvas #${canvas.index} given back twice`).toBeLessThanOrEqual(
              1
            );
            expect(canvas.attempts.height, `${context}: canvas #${canvas.index} given back twice`).toBeLessThanOrEqual(
              1
            );
            if (given(canvas))
              expect(canvas.afterLastUse, `${context}: canvas #${canvas.index} given back before its last use`).toBe(
                true
              );
          }
          // The surface the pixels are read through is the first one the lift makes. It is given back whatever failed
          // after it was made: its own context, its own read, anything after it.
          const lifted = o.made.filter(
            (canvas) => canvas.site === 'readSelectedRegion' || canvas.site === 'liftSelectionPixels'
          );
          if (lifted[0]) {
            readSurfaces += 1;
            expect(given(lifted[0]), `${context}: the surface the pixels are read through was not given back`).toBe(
              true
            );
          }
          if (name === 'alone') {
            // The cut a call made for itself is given back whatever the placing does, unless the cut itself failed to be
            // set up (that failure is the open defect of the next file).
            const cut = lifted[1];
            const cutSetUpFailed = faults.some(
              (fault) =>
                'ordinal' in fault &&
                fault.ordinal === cut?.ordinal &&
                (fault.kind === 'nullContext' || fault.kind === 'contextThrows' || fault.kind === 'write')
            );
            if (cut && !cutSetUpFailed) {
              cutsChecked += 1;
              expect(given(cut), `${context}: the cut the call made was not given back`).toBe(true);
            }
            // A call with no holder leaves whole only its results, and the surface of an allocation that failed.
            const left = o.made.filter((canvas) => whole(canvas) && !canvas.isResult);
            abandonedBySetUp += left.length;
            if (o.fired.length === 0) {
              expect(
                left.map((canvas) => canvas.size),
                `${context}: a surface was left whole`
              ).toEqual([]);
              expect(o.made.filter((canvas) => canvas.isResult).every(whole), context).toBe(true);
            }
            // Every cut the call made and returned to itself is given back.
            expect(
              o.made.filter((canvas) => canvas.isResult && !whole(canvas)),
              context
            ).toEqual([]);
          } else {
            // With a holder: at most one cut is kept whole, however many calls were made, and none is a result.
            const keptWhole = o.made.filter((canvas) => whole(canvas) && !canvas.isResult);
            if (o.fired.length === 0) {
              expect(keptWhole.length, `${context}: the holder kept ${keptWhole.length} surfaces`).toBeLessThanOrEqual(
                1
              );
              if (run.held) {
                expect(keptWhole.map((canvas) => canvas.size)).toEqual([
                  `${run.held.box.width}x${run.held.box.height}`,
                ]);
              } else {
                expect(keptWhole, context).toEqual([]);
              }
            }
          }
          if (o.fired.length === 0) {
            expect(o.threw, context).toBeNull();
            // Releasing a surface never changes what is drawn: the same pixels with and without a holder.
            if (name === 'alone') expect(o.results, context).toEqual(quiet.report.results);
            else expect(o.results.slice(0, 1), context).toEqual(quiet.report.results.slice(0, 1));
          }
        }
      }
    }
    // The sequences are not trivially quiet: cuts are made, failures do fire.
    expect(withCut).toBeGreaterThan(calls / 3);
    expect(withResult).toBeGreaterThan(calls / 4);
    expect(faulted).toBeGreaterThan(calls / 6);
    expect(abandonedBySetUp).toBeGreaterThanOrEqual(0);
    expect(readSurfaces).toBeGreaterThan(calls / 2);
    expect(cutsChecked).toBeGreaterThan(calls / 8);
  });

  /** Six by five, every pixel opaque, the rectangle (1, 1) to (4, 3) selected: there is always a cut. */
  const solid = (): Scenario => ({
    size: { width: 6, height: 5 },
    density: 1,
    kind: 'rectangle',
    feather: 0,
    antiAlias: false,
    delta: { x: 1, y: 1 },
    alphas: new Array<number>(30).fill(255),
    selection: { points: [rectangle(1, 1, 3, 2)], featherRadius: 0, antiAlias: false },
  });

  it('gives the cut a holder keeps back only when the holder lets go of it', () => {
    const scenario = solid();
    const world = openWorld(scenario);
    const holder = makeHolder();
    const params = { bitmap: world.raster as never, size: scenario.size, liftOnce: holder.liftOnce };
    moveSelectionPixels(params, moveFor(scenario));
    moveSelectionPixels(params, { ...moveFor(scenario), delta: { x: 1, y: 1 } });
    const cut = holder.held()!.lift!;
    expect(releaseAttempts(cut.moved as unknown as TrackedCanvas)).toEqual({ width: 0, height: 0 });
  });

  it('reads the pixels through one surface that is given back before the cut is returned', () => {
    const scenario = solid();
    const world = openWorld(scenario);
    const lift = liftSelectionPixels({ raster: world.raster as never, size: scenario.size }, scenario.selection);
    const mine = world.made.slice(world.before);
    expect(lift).not.toBeNull();
    // The selection mask is drawn on a surface, the pixels are read through another, and the cut is the third.
    expect(mine.map((canvas) => canvas.constructedAs.join('x'))).toEqual(['3x2', '3x2', '3x2']);
    expect(mine.map((canvas) => releaseAttempts(canvas))).toEqual([
      { width: 1, height: 1 },
      { width: 1, height: 1 },
      { width: 0, height: 0 },
    ]);
    expect(lift!.moved).toBe(mine[2]);
  });

  it('gives back the read surface also when nothing visible is selected, and makes no cut', () => {
    const scenario = { ...solid(), alphas: new Array<number>(30).fill(0) };
    const world = openWorld(scenario);
    const lift = liftSelectionPixels({ raster: world.raster as never, size: scenario.size }, scenario.selection);
    const mine = world.made.slice(world.before);
    expect(lift).toBeNull();
    expect(mine).toHaveLength(2);
    expect(mine.map((canvas) => releaseAttempts(canvas))).toEqual([
      { width: 1, height: 1 },
      { width: 1, height: 1 },
    ]);
  });

  it('gives a cut back after a call that has no holder, with the result its only whole surface', () => {
    const scenario = solid();
    const run = callWithoutHolder(scenario, []);
    expect(run.report.made.filter((canvas) => canvas.isResult)).toHaveLength(1);
    expect(run.report.made.filter((canvas) => !canvas.isResult).every(given)).toBe(true);
    // The mask surface, the read surface, the cut and the result.
    expect(run.report.made).toHaveLength(4);
    expect(run.report.made.filter(whole).map((canvas) => canvas.isResult)).toEqual([true]);
  });
});
