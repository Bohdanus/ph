// Goes in: src/tools/__tests__/quickSelection.mode-epoch-oracle.test.ts (new file under src/, no registration needed).
import { describe, expect, it } from 'vitest';
import {
  appendQuickSelectionStrokeSeeds,
  createQuickSelectionAccumulator,
  createQuickSelectionStrokeSeedSampler,
  growAlongStroke,
  type QuickSelectionToolArgs,
} from '../quickSelection.ts';
import { appendBrushDabCenters, createBrushDabCenterSampler } from '../../util/brush-engine.ts';
import type { Point } from '../../contexts/general-types.ts';

/**
 * The streamed seed sampler skips pixels it already emitted, but only inside one contiguous mode epoch. The oracles
 * below share no code with the sampler: one lists every seed of every dab in order with no cache, the other applies
 * the epoch rule to that list by hand. Mode flips fall on the first call, the last call, back to back and with no
 * motion between them; calls that repeat a mode (a hover modifier that changes nothing) must not start an epoch.
 */

type Mode = QuickSelectionToolArgs['mode'];
type Call = { point: Point; mode: Mode; last: boolean };

const WIDTH = 40;
const HEIGHT = 30;

let state = 1;
const seed = (value: number) => void (state = value);
const random = () => (state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff) / 0x7fffffff;
const below = (limit: number) => Math.floor(random() * limit);

/** Colours the region growth can tell apart: blocks, ragged noise, a gradient and a checkerboard of single pixels. */
function image(kind: number): ImageData {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const red =
        kind === 0
          ? (Math.floor(y / 6) * 8 + Math.floor(x / 6)) * 7
          : kind === 1
            ? below(4) * 60
            : kind === 2
              ? x * 6
              : (x + y) % 2
                ? 0
                : 200;
      data.set([red, kind === 2 ? y * 8 : 0, 0, 255], (y * WIDTH + x) * 4);
    }
  }
  return { data, width: WIDTH, height: HEIGHT, colorSpace: 'srgb' } as ImageData;
}

/** A path of pointer events: jumps (some off the image), small steps, repeats of a point, and mode flips. */
function randomCalls(count: number, flipChance: number): Call[] {
  const calls: Call[] = [];
  let mode: Mode = 'add';
  let point = { x: random() * WIDTH, y: random() * HEIGHT };
  for (let i = 0; i < count; i++) {
    if (random() < flipChance) mode = mode === 'add' ? 'subtract' : 'add';
    if (random() >= 0.1) {
      const style = below(4);
      point =
        style === 0
          ? { x: random() * WIDTH, y: random() * HEIGHT }
          : style === 1
            ? { x: point.x + (random() - 0.5) * 6, y: point.y + (random() - 0.5) * 6 }
            : style === 2
              ? { x: below(6) * 6 + 3, y: below(5) * 6 + 3 }
              : { x: point.x + (random() - 0.5) * 80, y: point.y + (random() - 0.5) * 60 };
    }
    calls.push({ point: { ...point }, mode, last: i === count - 1 });
  }
  return calls;
}

/** The nine stamp offsets the tool samples inside each dab, written out rather than read from the sampler. */
function offsetsOf(size: number): Point[] {
  if (!(size >= 2)) return [{ x: 0, y: 0 }];
  return [
    [0, 0],
    [0.4, 0],
    [-0.4, 0],
    [0, 0.4],
    [0, -0.4],
    [0.28, 0.28],
    [0.28, -0.28],
    [-0.28, 0.28],
    [-0.28, -0.28],
  ].map(([x, y]) => ({ x: size * x!, y: size * y! }));
}

/** Every seed of every dab, in order: no cache of any kind. */
function everySeed(calls: Call[], size: number, spacingPercent = 25): Point[][] {
  const centers = createBrushDabCenterSampler(size, spacingPercent);
  const offsets = offsetsOf(size);
  return calls.map((call) =>
    appendBrushDabCenters(centers, [call.point], call.last).flatMap((center) =>
      offsets.map((offset) => ({ x: center.x + offset.x, y: center.y + offset.y }))
    )
  );
}

/** The rule: a pixel is emitted once per contiguous mode epoch, and an epoch remembers at most 4096 pixels. */
function seedsByEpoch(calls: Call[], size: number, spacingPercent = 25): Point[][] {
  let epoch: Mode | undefined;
  let seen = new Set<string>();
  return everySeed(calls, size, spacingPercent).map((seeds, index) => {
    if (epoch !== calls[index]!.mode) {
      seen = new Set();
      epoch = calls[index]!.mode;
    }
    const emitted: Point[] = [];
    for (const point of seeds) {
      const key = `${Math.floor(point.x)},${Math.floor(point.y)}`;
      if (seen.has(key)) continue;
      if (seen.size < 4096) seen.add(key);
      emitted.push(point);
    }
    return emitted;
  });
}

/** What the sampler under test emits for the same calls. */
function streamed(calls: Call[], size: number): Point[][] {
  const sampler = createQuickSelectionStrokeSeedSampler(size);
  return calls.map((call) => [...appendQuickSelectionStrokeSeeds(sampler, call.point, call.last, call.mode)]);
}

function growInto(seedsPerCall: Point[][], calls: Call[], picture: ImageData, tolerance: number) {
  const accumulator = createQuickSelectionAccumulator({ width: WIDTH, height: HEIGHT }, null);
  seedsPerCall.forEach((seeds, index) =>
    growAlongStroke(accumulator, picture, seeds, { tolerance, mode: calls[index]!.mode })
  );
  return accumulator;
}

const hasFlip = (calls: Call[]) => calls.some((call, index) => index > 0 && call.mode !== calls[index - 1]!.mode);

describe('Quick Selection seed dedupe against ordered oracles', () => {
  it('emits, call by call, exactly the seeds not yet emitted in the same contiguous mode epoch', () => {
    seed(1306);
    let flipped = 0;
    let revisited = 0;
    for (let run = 0; run < 220; run++) {
      const size = [1, 1.5, 2, 3, 8, 13.7, 25][run % 7]!;
      const calls = randomCalls(3 + below(14), [0, 0, 0.15, 0.4, 0.8][run % 5]!);
      const expected = seedsByEpoch(calls, size);
      expect(
        streamed(calls, size),
        `run ${run} size ${size}: ${JSON.stringify(calls.map((c) => [c.point.x.toFixed(2), c.point.y.toFixed(2), c.mode]))}`
      ).toEqual(expected);
      if (hasFlip(calls)) flipped++;
      // The cache is doing work: strictly fewer seeds than the cache-free list on a path that revisits pixels.
      const all = everySeed(calls, size).flat().length;
      if (expected.flat().length < all) revisited++;
    }
    expect(flipped).toBeGreaterThan(80);
    expect(revisited).toBeGreaterThan(80);
  });

  it('selects exactly what a cache-free accumulator selects, over every mode reversal', () => {
    seed(1307);
    let flipped = 0;
    let differsFromGlobalDedupe = 0;
    for (let run = 0; run < 160; run++) {
      const size = [1, 2, 3, 8][run % 4]!;
      const calls = randomCalls(3 + below(12), [0.15, 0.4, 0.8][run % 3]!);
      const picture = image(run % 4);
      const tolerance = [0, 0, 25, 60][below(4)]!;
      const free = growInto(everySeed(calls, size), calls, picture, tolerance);
      const cached = growInto(streamed(calls, size), calls, picture, tolerance);
      expect(Buffer.compare(Buffer.from(cached.mask), Buffer.from(free.mask)), `run ${run}`).toBe(0);
      expect(cached.selectedPixelCount, `run ${run}`).toBe(free.selectedPixelCount);
      if (hasFlip(calls)) flipped++;
      // The defect this guards: a once-per-stroke cache (the previous behaviour) would select something else here.
      const stroke = new Set<string>();
      const onceOnly = everySeed(calls, size).map((seeds) =>
        seeds.filter((point) => {
          const key = `${Math.floor(point.x)},${Math.floor(point.y)}`;
          if (stroke.has(key)) return false;
          if (stroke.size < 4096) stroke.add(key);
          return true;
        })
      );
      const old = growInto(onceOnly, calls, picture, tolerance);
      if (Buffer.compare(Buffer.from(old.mask), Buffer.from(free.mask)) !== 0) differsFromGlobalDedupe++;
    }
    expect(flipped).toBeGreaterThan(100);
    expect(differsFromGlobalDedupe).toBeGreaterThan(20);
  });

  it('is exactly the once-per-stroke dedupe while the mode never changes, hover noise or not', () => {
    seed(1308);
    for (let run = 0; run < 60; run++) {
      const size = [1, 3, 9][run % 3]!;
      const mode: Mode = run % 2 ? 'add' : 'subtract';
      const calls = randomCalls(4 + below(10), 0).map((call) => ({ ...call, mode }));
      const stroke = new Set<string>();
      const onceOnly = everySeed(calls, size).map((seeds) =>
        seeds.filter((point) => {
          const key = `${Math.floor(point.x)},${Math.floor(point.y)}`;
          if (stroke.has(key)) return false;
          if (stroke.size < 4096) stroke.add(key);
          return true;
        })
      );
      expect(streamed(calls, size), `run ${run}`).toEqual(onceOnly);
    }
  });

  it('starts an epoch only when a consumed stream sees a different mode', () => {
    seed(1309);
    for (let run = 0; run < 60; run++) {
      const calls = randomCalls(10, [0, 0.3, 0.9][run % 3]!);
      const sampler = createQuickSelectionStrokeSeedSampler(3);
      let clears = 0;
      const emitted = sampler.emittedPixels;
      const clear = emitted.clear.bind(emitted);
      emitted.clear = () => {
        clears++;
        clear();
      };
      let expected = 0;
      let epoch: Mode | undefined;
      calls.forEach((call, index) => {
        if (index % 3 === 1) {
          // A stale event that is rejected before it is read: a stream is made, in the other mode, and dropped.
          appendQuickSelectionStrokeSeeds(sampler, call.point, false, call.mode === 'add' ? 'subtract' : 'add');
          return;
        }
        for (const point of appendQuickSelectionStrokeSeeds(sampler, call.point, call.last, call.mode)) void point;
        if (epoch !== call.mode) {
          expected++;
          epoch = call.mode;
        }
      });
      // One for the first epoch, one per reversal; none for a repeated mode or for a stream nobody read.
      expect(clears, `run ${run}`).toBe(expected);
    }
  });

  it('leaves the epoch untouched when the call is refused before it can read its seeds', () => {
    const sampler = createQuickSelectionStrokeSeedSampler(1, 100);
    // A consumer that stops reading after the first seed leaves the dab stream unfinished, so the next call fails closed.
    const abandoned = appendQuickSelectionStrokeSeeds(sampler, { x: 0, y: 0 }, false, 'add');
    expect(abandoned.next().done).toBe(false);
    expect([...sampler.emittedPixels]).toEqual(['0,0']);

    expect(() => [...appendQuickSelectionStrokeSeeds(sampler, { x: 5, y: 0 }, false, 'subtract')]).toThrow(RangeError);

    // The refused call must neither clear what the add epoch had seen nor record the subtract mode.
    expect(sampler.emittedMode).toBe('add');
    expect([...sampler.emittedPixels]).toEqual(['0,0']);
  });

  it('keeps each epoch to its own 4096-pixel cache, and re-emits past it, across a reversal', () => {
    // One-pixel dabs one pixel apart on a long line: 6000 distinct pixels in the first epoch, then a reversal back
    // over the same line, then another.
    const calls: Call[] = [
      { point: { x: 0, y: 0 }, mode: 'add', last: false },
      { point: { x: 6_000, y: 0 }, mode: 'add', last: false },
      { point: { x: 0, y: 0 }, mode: 'add', last: false },
      { point: { x: 4_500, y: 0 }, mode: 'subtract', last: false },
      { point: { x: 0, y: 0 }, mode: 'subtract', last: false },
      { point: { x: 100, y: 0 }, mode: 'add', last: true },
    ];
    const sampler = createQuickSelectionStrokeSeedSampler(1, 100);
    const counts = calls.map(
      (call) => [...appendQuickSelectionStrokeSeeds(sampler, call.point, call.last, call.mode)].length
    );
    // add: 1 + 6000 fresh; the way back revisits the 4096 cached pixels (skipped) and 1904 uncached ones (again).
    // subtract: a new cache, so everything on the way out is emitted once and the way back only what did not fit.
    expect(counts).toEqual([1, 6_000, 1_904, 4_500, 404, 100]);
    expect(sampler.emittedPixels.size).toBeLessThanOrEqual(4_096);

    const expected = seedsByEpoch(calls, 1, 100).map((seeds) => seeds.length);
    expect(counts).toEqual(expected);
  });
});
