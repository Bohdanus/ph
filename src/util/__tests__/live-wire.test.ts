import { describe, expect, it } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { findMagneticPath, type EdgeMap } from '../magneticLasso.ts';
import {
  BucketSolver,
  COST_MODEL,
  DEFAULT_MAX_AREA,
  DIAGONAL_STEP,
  LiveWireJob,
  MAX_NODE_COST,
  MAX_STEP_COST,
  NODE_SCALE,
  ORTHOGONAL_STEP,
  UNREACHED,
  appendSegment,
  bellmanFordDistances,
  bruteForceMinCost,
  bucketWorkspaceBytes,
  buildCostGrid,
  canonicalPath,
  chainLength,
  closeContour,
  contourAnchors,
  coolingIndex,
  dijkstraDistances,
  findLiveWirePath,
  isConnectedContour,
  isValidPath,
  lineBetween,
  liveWireKey,
  observe,
  pathCost,
  placeAnchor,
  planWindow,
  popSegment,
  solveShortestPath,
  stablePrefixLength,
  startContour,
  startSession,
  type CostGrid,
  type Session,
} from '../live-wire.ts';

const P = (x: number, y: number): Point => ({ x, y });

function grid(width: number, height: number, cost: (x: number, y: number) => number): CostGrid {
  const values = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) values[y * width + x] = cost(x, y);
  return { width, height, cost: values };
}

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function edgeMapOf(width: number, height: number, gradient: (x: number, y: number) => number): EdgeMap {
  const gradientMagnitude = new Float32Array(width * height);
  let maxGradient = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const g = gradient(x, y);
      gradientMagnitude[y * width + x] = g;
      maxGradient = Math.max(maxGradient, g);
    }
  }
  return { width, height, gradientMagnitude, maxGradient };
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>) => expect(Array.from(a)).toEqual(Array.from(b));

describe('the cost model', () => {
  it('has the frozen constants', () => {
    expect(COST_MODEL).toBe('live-wire-cost-v1');
    expect(ORTHOGONAL_STEP).toBe(5);
    expect(DIAGONAL_STEP).toBe(7);
    expect(NODE_SCALE).toBe(16);
    expect(MAX_NODE_COST).toBe(176);
    expect(MAX_STEP_COST).toBe(1232);
    expect(DEFAULT_MAX_AREA).toBe(32_000);
    expect(UNREACHED).toBe(-1);
    // The chamfer ratio is within 1.1 percent of the square root of two.
    expect(Math.abs(DIAGONAL_STEP / ORTHOGONAL_STEP - Math.SQRT2) / Math.SQRT2).toBeLessThan(0.011);
  });

  it('turns a gradient into an integer node cost, strongest edge cheapest', () => {
    const map = edgeMapOf(3, 1, (x) => [0, 5, 10][x]);
    // Contrast 30: edge weight 2 + 30 * 0.08 = 4.4, so 16 + round(70.4), 16 + round(35.2), 16.
    same(buildCostGrid(map, { x: 0, y: 0, width: 3, height: 1 }, 30).cost, [86, 51, 16]);
    // Contrast 0: weight 2; contrast 100 and beyond: weight 10; below 0 is 0.
    same(buildCostGrid(map, { x: 0, y: 0, width: 3, height: 1 }, 0).cost, [48, 32, 16]);
    same(buildCostGrid(map, { x: 0, y: 0, width: 3, height: 1 }, 100).cost, [176, 96, 16]);
    same(buildCostGrid(map, { x: 0, y: 0, width: 3, height: 1 }, 150).cost, [176, 96, 16]);
    same(buildCostGrid(map, { x: 0, y: 0, width: 3, height: 1 }, -5).cost, [48, 32, 16]);
  });

  it('treats a gradient above the maximum as the maximum and no maximum as no edge', () => {
    const over: EdgeMap = { width: 2, height: 1, gradientMagnitude: new Float32Array([20, 0]), maxGradient: 10 };
    same(buildCostGrid(over, { x: 0, y: 0, width: 2, height: 1 }, 30).cost, [16, 86]);
    const flat: EdgeMap = { width: 2, height: 1, gradientMagnitude: new Float32Array([3, 4]), maxGradient: 0 };
    same(buildCostGrid(flat, { x: 0, y: 0, width: 2, height: 1 }, 30).cost, [86, 86]);
  });

  it('reads the window and not the rest of the map', () => {
    const map = edgeMapOf(4, 3, (x, y) => y * 4 + x);
    const g = buildCostGrid(map, { x: 1, y: 1, width: 2, height: 2 }, 100);
    expect([g.width, g.height]).toEqual([2, 2]);
    // Gradients 5, 6, 9, 10 of a maximum 11.
    const expected = [5, 6, 9, 10].map((v) => 16 + Math.round(16 * 10 * (1 - v / 11)));
    same(g.cost, expected);
  });

  it('refuses a contrast that is not a number, a window outside the map and a map of the wrong length', () => {
    const map = edgeMapOf(3, 3, () => 1);
    const w = { x: 0, y: 0, width: 3, height: 3 };
    expect(() => buildCostGrid(map, w, Number.NaN)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, width: 4 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, height: 4 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, x: -1 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, y: -1 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, x: 1 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, width: 0 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, width: 1.5 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid({ ...map, gradientMagnitude: new Float32Array(8) }, w, 30)).toThrow(RangeError);
  });

  it('costs a path as step weight times the cost entered, and refuses anything that is not a walk', () => {
    const g = grid(3, 3, (x, y) => 16 + x + 10 * y);
    // (0,0) to (1,0) straight into cost 17, then (2,1) diagonal into cost 28.
    expect(pathCost(g, [P(0, 0), P(1, 0), P(2, 1)])).toBe(5 * 17 + 7 * 28);
    expect(pathCost(g, [P(0, 0)])).toBe(0);
    expect(() => pathCost(g, [P(0, 0), P(2, 0)])).toThrow(RangeError);
    expect(() => pathCost(g, [P(0, 0), P(0, 0)])).toThrow(RangeError);
    expect(() => pathCost(g, [P(0, 0), P(3, 0)])).toThrow(RangeError);
    expect(() => pathCost({ ...g, cost: new Uint8Array(8) }, [P(0, 0)])).toThrow(RangeError);
  });

  it('refuses a grid that is not whole, the wrong size or has a cost outside 1 to 176', () => {
    const ok = grid(2, 2, () => 16);
    expect(() => bellmanFordDistances({ ...ok, width: 0 }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ ...ok, height: 1.5 }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ ...ok, cost: new Uint8Array(3) }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ ...ok, cost: [16, 16, 16, 0] }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ ...ok, cost: [16, 16, 16, 177] }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ ...ok, cost: [16, 16, 16, 1.5] }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances(ok, P(2, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances(ok, P(0, 2))).toThrow(RangeError);
    expect(() => bellmanFordDistances(ok, P(-1, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances(ok, P(0, -1))).toThrow(RangeError);
    expect(() => bellmanFordDistances(ok, P(0.5, 0))).toThrow(RangeError);
    expect(() => dijkstraDistances(ok, P(0, 0), P(2, 2))).toThrow(RangeError);
    expect(() => new BucketSolver(ok, P(0, 0), P(0, 5))).toThrow(RangeError);
  });
});

describe('the solvers on hand-made grids', () => {
  it('computes the distance field of a flat 3 by 3', () => {
    const g = grid(3, 3, () => 16);
    // Straight 80, diagonal 112; (2, 1) and (1, 2) are 192 either way round.
    const expected = [0, 80, 160, 80, 112, 192, 160, 192, 224];
    same(bellmanFordDistances(g, P(0, 0)), expected);
    same(dijkstraDistances(g, P(0, 0)), expected);
    const bucket = new BucketSolver(g, P(0, 0));
    bucket.run();
    same(bucket.dist, expected);
    expect(bucket.settledCount).toBe(9);
    expect(bucket.done).toBe(true);
  });

  it('takes the lowest-index neighbour on a cheapest path, not the first found', () => {
    const g = grid(4, 3, () => 16);
    // Three cheapest routes cost 272; the one through (2, 0) has the lowest-index last step.
    for (const solver of ['heap', 'bucket'] as const) {
      const { path, cost } = solveShortestPath(g, P(0, 0), P(3, 1), solver);
      expect(cost).toBe(272);
      expect(path).toEqual([P(0, 0), P(1, 0), P(2, 0), P(3, 1)]);
    }
    expect(pathCost(g, [P(0, 0), P(1, 0), P(2, 1), P(3, 1)])).toBe(272);
    expect(pathCost(g, [P(0, 0), P(1, 1), P(2, 1), P(3, 1)])).toBe(272);
  });

  it('goes through the gap in a wall, and agrees with trying every path', () => {
    // 5 by 3: a wall of cost 176 in column 2 with a gap of cost 16 at the top.
    const g = grid(5, 3, (x, y) => (x === 2 && y > 0 ? 176 : 16));
    for (const solver of ['heap', 'bucket'] as const) {
      const { path, cost } = solveShortestPath(g, P(0, 2), P(4, 2), solver);
      expect(path).toEqual([P(0, 2), P(1, 1), P(2, 0), P(3, 1), P(4, 2)]);
      expect(cost).toBe(448);
      expect(bruteForceMinCost(g, P(0, 2), P(4, 2))).toBe(448);
    }
  });

  it('is the one pixel when the start is the end', () => {
    const g = grid(3, 3, () => 16);
    for (const solver of ['heap', 'bucket'] as const) {
      expect(solveShortestPath(g, P(1, 1), P(1, 1), solver)).toEqual({ path: [P(1, 1)], cost: 0 });
    }
  });

  it('works on one row and one column, and past the ring size', () => {
    const row = grid(40, 1, () => 176);
    const bucket = new BucketSolver(row, P(0, 0));
    bucket.run();
    expect(bucket.dist[39]).toBe(39 * 5 * 176);
    expect(bucket.dist[39]).toBeGreaterThan(MAX_STEP_COST + 1);
    same(bucket.dist, bellmanFordDistances(row, P(0, 0)));
    const column = grid(1, 7, (_x, y) => 1 + y * 20);
    same(dijkstraDistances(column, P(0, 6)), bellmanFordDistances(column, P(0, 6)));
  });

  it('refuses to brute-force more than 16 pixels', () => {
    expect(() =>
      bruteForceMinCost(
        grid(5, 4, () => 16),
        P(0, 0),
        P(4, 3)
      )
    ).toThrow(RangeError);
    expect(
      bruteForceMinCost(
        grid(4, 4, () => 16),
        P(0, 0),
        P(0, 0)
      )
    ).toBe(0);
  });

  it('reads no path off a field that does not reach the end or does not start at zero', () => {
    const g = grid(2, 2, () => 16);
    expect(canonicalPath(g, [0, UNREACHED, UNREACHED, UNREACHED], P(0, 0), P(1, 1))).toBeNull();
    expect(canonicalPath(g, [1, 80, 80, 112], P(0, 0), P(1, 1))).toBeNull();
    // A field no neighbour of the end is consistent with.
    expect(canonicalPath(g, [0, 80, 80, 999], P(0, 0), P(1, 1))).toBeNull();
    expect(canonicalPath(g, [0, 80, 80, 112], P(0, 0), P(1, 1))).toEqual([P(0, 0), P(1, 1)]);
  });

  it('validates paths', () => {
    const g = grid(3, 3, () => 16);
    expect(isValidPath(g, [P(0, 0), P(1, 1), P(2, 2)], P(0, 0), P(2, 2))).toBe(true);
    expect(isValidPath(g, [], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(1, 0), P(1, 1), P(2, 2)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(1, 1), P(2, 1)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(2, 2)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(1, 0), P(0, 0), P(1, 1), P(2, 2)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(1, 1), P(3, 3)], P(0, 0), P(3, 3))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(-1, 1)], P(0, 0), P(-1, 1))).toBe(false);
    expect(isValidPath(g, [P(0.5, 0), P(1, 1)], P(0.5, 0), P(1, 1))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(0, 1), P(1, 2), P(1, 3)], P(0, 0), P(1, 3))).toBe(false);
  });
});

function allGrids(width: number, height: number, values: readonly number[], visit: (g: CostGrid) => void): void {
  const n = width * height;
  const digits = new Array<number>(n).fill(0);
  for (;;) {
    visit({ width, height, cost: Uint8Array.from(digits.map((d) => values[d])) });
    let i = 0;
    while (i < n && digits[i] === values.length - 1) {
      digits[i] = 0;
      i += 1;
    }
    if (i === n) return;
    digits[i] += 1;
  }
}

describe('the solvers agree', () => {
  it('on every 3 by 3 grid of costs 1, 16 and 176: three solvers, and trying every path', () => {
    let grids = 0;
    allGrids(3, 3, [1, 16, 176], (g) => {
      grids += 1;
      const reference = bellmanFordDistances(g, P(0, 0));
      same(dijkstraDistances(g, P(0, 0)), reference);
      const bucket = new BucketSolver(g, P(0, 0));
      bucket.run();
      same(bucket.dist, reference);
      const heap = solveShortestPath(g, P(0, 0), P(2, 2), 'heap');
      const dial = solveShortestPath(g, P(0, 0), P(2, 2), 'bucket');
      expect(heap.cost).toBe(reference[8]);
      expect(dial).toEqual(heap);
      expect(bruteForceMinCost(g, P(0, 0), P(2, 2))).toBe(reference[8]);
      expect(isValidPath(g, heap.path, P(0, 0), P(2, 2))).toBe(true);
      expect(pathCost(g, heap.path)).toBe(heap.cost);
    });
    expect(grids).toBe(19_683);
  });

  it('on every 2 by 4 grid of costs 1, 16 and 176, from every pixel to every other', () => {
    allGrids(2, 4, [1, 16, 176], (g) => {
      for (let s = 0; s < 8; s += 1) {
        const start = P(s % 2, Math.floor(s / 2));
        const reference = bellmanFordDistances(g, start);
        same(dijkstraDistances(g, start), reference);
        const e = (s + 5) % 8;
        const end = P(e % 2, Math.floor(e / 2));
        const heap = solveShortestPath(g, start, end, 'heap');
        expect(solveShortestPath(g, start, end, 'bucket')).toEqual(heap);
        expect(heap.cost).toBe(reference[e]);
        expect(bruteForceMinCost(g, start, end)).toBe(reference[e]);
      }
    });
  });

  it('on random grids with corridors, over whole fields and over paths read after an early stop', () => {
    const rnd = random(2026);
    for (let trial = 0; trial < 14; trial += 1) {
      const w = 23 + (trial % 5);
      const h = 17 + (trial % 4);
      const corridor = Math.floor(rnd() * h);
      const g = grid(w, h, (x, y) => {
        const base = 16 + Math.floor(rnd() * 161);
        return y === corridor || x === (corridor * 3) % w ? Math.max(1, Math.floor(base / 8)) : base;
      });
      const start = P(Math.floor(rnd() * w), Math.floor(rnd() * h));
      const reference = bellmanFordDistances(g, start);
      same(dijkstraDistances(g, start), reference);
      const full = new BucketSolver(g, start);
      full.run();
      same(full.dist, reference);
      for (let k = 0; k < 6; k += 1) {
        const end = P(Math.floor(rnd() * w), Math.floor(rnd() * h));
        const wanted = canonicalPath(g, reference, start, end) as Point[];
        const heap = solveShortestPath(g, start, end, 'heap');
        const dial = solveShortestPath(g, start, end, 'bucket');
        expect(heap.path).toEqual(wanted);
        expect(dial.path).toEqual(wanted);
        expect(heap.cost).toBe(reference[end.y * w + end.x]);
        expect(isValidPath(g, wanted, start, end)).toBe(true);
        expect(pathCost(g, wanted)).toBe(reference[end.y * w + end.x]);
      }
    }
  });

  it('whatever chunk the search is run in', () => {
    const rnd = random(77);
    const g = grid(21, 15, () => 1 + Math.floor(rnd() * 176));
    const whole = new BucketSolver(g, P(2, 3), P(18, 11));
    whole.run();
    for (const chunk of [1, 2, 5, 17, 100]) {
      const job = new BucketSolver(g, P(2, 3), P(18, 11));
      let guard = 0;
      while (!job.done && guard < 10_000) {
        const before = job.settledCount;
        const after = job.step(chunk);
        expect(after - before).toBeLessThanOrEqual(chunk);
        guard += 1;
      }
      expect(job.done).toBe(true);
      expect(job.settledCount).toBe(whole.settledCount);
      same(job.dist, whole.dist);
    }
  });
});

describe('the bucket solver as a job', () => {
  const g = grid(9, 9, () => 16);

  it('settles in order of distance and stops when the end is settled', () => {
    const job = new BucketSolver(g, P(0, 0), P(4, 0));
    expect(job.done).toBe(false);
    expect(job.settledCount).toBe(0);
    expect(job.step(0)).toBe(0);
    expect(job.step(1)).toBe(1);
    expect(job.isSettled(0)).toBe(true);
    job.run();
    expect(job.isSettled(4)).toBe(true);
    expect(job.done).toBe(true);
    expect(job.cancelled).toBe(false);
    expect(job.settledCount).toBeLessThan(81);
    expect(job.dist[4]).toBe(320);
    // Nothing settled is farther than the end.
    for (let i = 0; i < 81; i += 1) if (job.isSettled(i)) expect(job.dist[i]).toBeLessThanOrEqual(320);
  });

  it('settles everything when it has no end', () => {
    const job = new BucketSolver(g, P(4, 4));
    job.run();
    expect(job.settledCount).toBe(81);
    expect(job.done).toBe(true);
  });

  it('does nothing after it is done or cancelled', () => {
    const job = new BucketSolver(g, P(0, 0));
    job.step(3);
    job.cancel();
    expect(job.cancelled).toBe(true);
    expect(job.done).toBe(true);
    expect(job.step(10)).toBe(3);
    const finished = new BucketSolver(g, P(0, 0));
    finished.run();
    expect(finished.step(10)).toBe(81);
  });

  it('refuses a budget that is not a non-negative whole number', () => {
    const job = new BucketSolver(g, P(0, 0));
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => job.step(bad)).toThrow(RangeError);
  });

  it('reports the memory it can hold', () => {
    expect(bucketWorkspaceBytes(32_000)).toBe(32_000 * 14 + 1233 * 4);
    expect(bucketWorkspaceBytes(0)).toBe(1233 * 4);
    expect(() => bucketWorkspaceBytes(-1)).toThrow(RangeError);
    expect(() => bucketWorkspaceBytes(1.5)).toThrow(RangeError);
  });
});

describe('the window', () => {
  const size = { width: 100, height: 80 };

  it('is the box of the anchor and the cursor padded by the radius', () => {
    const plan = planWindow(size, P(10, 10), P(30, 20), 5);
    expect(plan.window).toEqual({ x: 5, y: 5, width: 31, height: 21 });
    expect(plan.area).toBe(31 * 21);
    expect(plan.start).toEqual(P(10, 10));
    expect(plan.end).toEqual(P(30, 20));
    expect(plan.clamped).toBe(false);
  });

  it('is the same whichever end is the anchor', () => {
    expect(planWindow(size, P(30, 20), P(10, 10), 5).window).toEqual(planWindow(size, P(10, 10), P(30, 20), 5).window);
    expect(planWindow(size, P(10, 20), P(30, 10), 7).window).toEqual(planWindow(size, P(30, 10), P(10, 20), 7).window);
  });

  it('pads by at least 4 pixels and rounds the radius', () => {
    expect(planWindow(size, P(50, 40), P(50, 40), 1).window).toEqual({ x: 46, y: 36, width: 9, height: 9 });
    expect(planWindow(size, P(50, 40), P(50, 40), 0).window).toEqual({ x: 46, y: 36, width: 9, height: 9 });
    expect(planWindow(size, P(50, 40), P(50, 40), -3).window).toEqual({ x: 46, y: 36, width: 9, height: 9 });
    expect(planWindow(size, P(50, 40), P(50, 40), 5.4).window).toEqual({ x: 45, y: 35, width: 11, height: 11 });
    expect(planWindow(size, P(50, 40), P(50, 40), 5.5).window).toEqual({ x: 44, y: 34, width: 13, height: 13 });
  });

  it('is clipped to the image on all four sides', () => {
    expect(planWindow(size, P(1, 1), P(3, 2), 10).window).toEqual({ x: 0, y: 0, width: 14, height: 13 });
    expect(planWindow(size, P(98, 78), P(97, 77), 10).window).toEqual({ x: 87, y: 67, width: 13, height: 13 });
  });

  it('rounds the pixels and clamps a cursor outside the image', () => {
    const rounded = planWindow(size, P(10.4, 10.6), P(30.5, 20.49), 5);
    expect(rounded.start).toEqual(P(10, 11));
    expect(rounded.end).toEqual(P(31, 20));
    expect(rounded.clamped).toBe(false);
    const outside = planWindow(size, P(10, 10), P(150, -20), 5);
    expect(outside.end).toEqual(P(99, 0));
    expect(outside.clamped).toBe(true);
    expect(planWindow(size, P(-3, 10), P(30, 20), 5).clamped).toBe(true);
    expect(planWindow(size, P(10, 90), P(30, 20), 5).start).toEqual(P(10, 79));
    expect(planWindow(size, P(10, 90), P(30, 20), 5).clamped).toBe(true);
    expect(planWindow(size, P(10, 10), P(30, 95), 5).clamped).toBe(true);
    expect(planWindow(size, P(10, 10), P(120, 20), 5).clamped).toBe(true);
    expect(planWindow(size, P(10, 10), P(30, -1), 5).clamped).toBe(true);
    expect(planWindow(size, P(10, -1), P(30, 20), 5).clamped).toBe(true);
    expect(planWindow(size, P(10, 10), P(-1, 20), 5).clamped).toBe(true);
  });

  it('refuses what is not a size, a point, a radius or an area', () => {
    expect(() => planWindow({ width: 0, height: 5 }, P(0, 0), P(0, 0), 5)).toThrow(RangeError);
    expect(() => planWindow({ width: 5, height: 0 }, P(0, 0), P(0, 0), 5)).toThrow(RangeError);
    expect(() => planWindow({ width: 5.5, height: 5 }, P(0, 0), P(0, 0), 5)).toThrow(RangeError);
    expect(() => planWindow(size, P(Number.NaN, 0), P(0, 0), 5)).toThrow(RangeError);
    expect(() => planWindow(size, P(0, Number.POSITIVE_INFINITY), P(0, 0), 5)).toThrow(RangeError);
    expect(() => planWindow(size, P(0, 0), P(Number.NaN, 0), 5)).toThrow(RangeError);
    expect(() => planWindow(size, P(0, 0), P(0, Number.NaN), 5)).toThrow(RangeError);
    expect(() => planWindow(size, P(0, 0), P(0, 0), Number.NaN)).toThrow(RangeError);
  });

  it('matches the legacy window rule on random inputs', () => {
    const rnd = random(5);
    for (let i = 0; i < 200; i += 1) {
      const from = P(rnd() * 120 - 10, rnd() * 100 - 10);
      const to = P(rnd() * 120 - 10, rnd() * 100 - 10);
      const radius = rnd() * 30;
      const plan = planWindow(size, from, to, radius);
      // The legacy arithmetic, written out again.
      const clampX = (v: number) => Math.max(0, Math.min(size.width - 1, v));
      const clampY = (v: number) => Math.max(0, Math.min(size.height - 1, v));
      const sx = Math.round(clampX(from.x));
      const sy = Math.round(clampY(from.y));
      const ex = Math.round(clampX(to.x));
      const ey = Math.round(clampY(to.y));
      const r = Math.max(4, Math.round(radius));
      const minX = Math.max(0, Math.min(sx, ex) - r);
      const minY = Math.max(0, Math.min(sy, ey) - r);
      const maxX = Math.min(size.width - 1, Math.max(sx, ex) + r);
      const maxY = Math.min(size.height - 1, Math.max(sy, ey) + r);
      expect(plan.window).toEqual({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 });
      expect(plan.start).toEqual(P(sx, sy));
      expect(plan.end).toEqual(P(ex, ey));
    }
  });
});

describe('lineBetween', () => {
  it('draws the simple cases', () => {
    expect(lineBetween(P(0, 0), P(0, 0))).toEqual([P(0, 0)]);
    expect(lineBetween(P(0, 0), P(3, 0))).toEqual([P(0, 0), P(1, 0), P(2, 0), P(3, 0)]);
    expect(lineBetween(P(2, 2), P(2, 0))).toEqual([P(2, 2), P(2, 1), P(2, 0)]);
    expect(lineBetween(P(0, 0), P(2, 2))).toEqual([P(0, 0), P(1, 1), P(2, 2)]);
    expect(lineBetween(P(3, 3), P(1, 1))).toEqual([P(3, 3), P(2, 2), P(1, 1)]);
    // The exact line is at y = 0.5 when x = 2; a tie takes the later pixel row, always.
    expect(lineBetween(P(0, 0), P(4, 1))).toEqual([P(0, 0), P(1, 0), P(2, 1), P(3, 1), P(4, 1)]);
  });

  it('is 8-connected, runs end to end and has one pixel per step of the longer side', () => {
    const rnd = random(31);
    for (let i = 0; i < 300; i += 1) {
      const a = P(Math.floor(rnd() * 60), Math.floor(rnd() * 60));
      const b = P(Math.floor(rnd() * 60), Math.floor(rnd() * 60));
      const line = lineBetween(a, b);
      expect(line[0]).toEqual(a);
      expect(line[line.length - 1]).toEqual(b);
      expect(line.length).toBe(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) + 1);
      for (let k = 1; k < line.length; k += 1) {
        expect(Math.max(Math.abs(line[k].x - line[k - 1].x), Math.abs(line[k].y - line[k - 1].y))).toBe(1);
      }
    }
  });

  it('refuses ends that are not whole pixels', () => {
    expect(() => lineBetween(P(0.5, 0), P(3, 0))).toThrow(RangeError);
    expect(() => lineBetween(P(0, 0), P(3, 0.5))).toThrow(RangeError);
    expect(() => lineBetween(P(0, 0.5), P(3, 0))).toThrow(RangeError);
    expect(() => lineBetween(P(0, 0), P(Number.NaN, 0))).toThrow(RangeError);
  });
});

/** A bright polyline (gradient 1) on a flat dark map. */
function ridgeMap(width: number, height: number, ridge: ReadonlyArray<Point>, level = 1): EdgeMap {
  const on = new Set(ridge.map((p) => p.y * width + p.x));
  return edgeMapOf(width, height, (x, y) => (on.has(y * width + x) ? level : 0));
}

describe('findLiveWirePath', () => {
  const rowRidge = Array.from({ length: 36 }, (_, i) => P(2 + i, 10));

  it('follows a straight edge exactly, at the cost of the edge', () => {
    const map = ridgeMap(40, 20, rowRidge);
    const result = findLiveWirePath(map, {
      revision: 1,
      from: P(2, 10),
      to: P(37, 10),
      searchRadius: 6,
      edgeContrast: 100,
    });
    expect(result.kind).toBe('solved');
    expect(result.reason).toBeNull();
    expect(result.path).toEqual(rowRidge);
    expect(result.cost).toBe(35 * 5 * 16);
    expect(result.start).toEqual(P(2, 10));
    expect(result.end).toEqual(P(37, 10));
    expect(result.window).toEqual({ x: 0, y: 4, width: 40, height: 13 });
    expect(result.clamped).toBe(false);
  });

  it('stays on a curved edge', () => {
    const curve = Array.from({ length: 36 }, (_, i) => P(2 + i, 10 + Math.round(4 * Math.sin((2 + i) / 6))));
    const map = ridgeMap(40, 24, curve);
    const result = findLiveWirePath(map, {
      revision: 1,
      from: curve[0],
      to: curve[35],
      searchRadius: 8,
      edgeContrast: 100,
    });
    expect(result.kind).toBe('solved');
    for (const p of result.path) expect(map.gradientMagnitude[p.y * 40 + p.x]).toBe(1);
    for (let i = 1; i < result.path.length; i += 1) {
      expect(
        Math.max(Math.abs(result.path[i].x - result.path[i - 1].x), Math.abs(result.path[i].y - result.path[i - 1].y))
      ).toBe(1);
    }
  });

  // A C-shaped edge that bulges 15 pixels away from the straight line between the anchor and the cursor.
  const bulge = [
    ...Array.from({ length: 16 }, (_, i) => P(5 + i, 5)),
    ...Array.from({ length: 9 }, (_, i) => P(20, 6 + i)),
    ...Array.from({ length: 16 }, (_, i) => P(20 - i, 15)),
  ];

  it('leaves the straight line for a strong edge, and stays on it for a weak one', () => {
    const map = ridgeMap(30, 22, bulge);
    const base = { revision: 1, from: P(5, 5), to: P(5, 15), searchRadius: 16 };
    const strong = findLiveWirePath(map, { ...base, edgeContrast: 100 });
    expect(strong.kind).toBe('solved');
    for (const p of strong.path) expect(map.gradientMagnitude[p.y * 30 + p.x]).toBe(1);
    expect(strong.path.length).toBeGreaterThan(30);
    const weak = findLiveWirePath(map, { ...base, edgeContrast: 0 });
    expect(weak.path.length).toBeLessThanOrEqual(12);
    expect(weak.path.every((p) => p.x <= 6)).toBe(true);
  });

  it('cannot follow an edge that is outside its window: the window rule decides the path', () => {
    const map = ridgeMap(30, 22, bulge);
    const result = findLiveWirePath(map, {
      revision: 1,
      from: P(5, 5),
      to: P(5, 15),
      searchRadius: 4,
      edgeContrast: 100,
    });
    expect(result.window).toEqual({ x: 1, y: 1, width: 9, height: 19 });
    for (const p of result.path) {
      expect(p.x).toBeGreaterThanOrEqual(result.window.x);
      expect(p.x).toBeLessThan(result.window.x + result.window.width);
      expect(p.y).toBeGreaterThanOrEqual(result.window.y);
      expect(p.y).toBeLessThan(result.window.y + result.window.height);
    }
    expect(result.path.length).toBeLessThanOrEqual(12);
  });

  it('gives a straight 8-connected line, and says why, when the window is too large', () => {
    const map = ridgeMap(40, 20, rowRidge);
    const request = { revision: 1, from: P(2, 10), to: P(37, 3), searchRadius: 6, edgeContrast: 100, maxArea: 50 };
    const result = findLiveWirePath(map, request);
    expect(result.kind).toBe('line');
    expect(result.reason).toBe('window-too-large');
    expect(result.cost).toBeNull();
    expect(result.path).toEqual(lineBetween(P(2, 10), P(37, 3)));
    const exact = result.window.width * result.window.height;
    expect(findLiveWirePath(map, { ...request, maxArea: exact }).kind).toBe('solved');
    expect(findLiveWirePath(map, { ...request, maxArea: exact - 1 }).kind).toBe('line');
  });

  it('gives a line when the map has no gradient at all', () => {
    const flat: EdgeMap = { width: 20, height: 20, gradientMagnitude: new Float32Array(400), maxGradient: 0 };
    const result = findLiveWirePath(flat, {
      revision: 1,
      from: P(2, 3),
      to: P(15, 12),
      searchRadius: 6,
      edgeContrast: 50,
    });
    expect(result.kind).toBe('line');
    expect(result.reason).toBe('flat-field');
    expect(result.path).toEqual(lineBetween(P(2, 3), P(15, 12)));
  });

  it('clamps a cursor outside the image and says so', () => {
    const map = ridgeMap(40, 20, rowRidge);
    const result = findLiveWirePath(map, {
      revision: 1,
      from: P(2, 10),
      to: P(80, 10),
      searchRadius: 6,
      edgeContrast: 100,
    });
    expect(result.clamped).toBe(true);
    expect(result.end).toEqual(P(39, 10));
    expect(result.path[result.path.length - 1]).toEqual(P(39, 10));
  });

  it('is the same on every run and leaves the edge map alone', () => {
    const map = ridgeMap(40, 20, rowRidge);
    const copy = Float32Array.from(map.gradientMagnitude);
    const request = { revision: 3, from: P(2, 10), to: P(30, 12), searchRadius: 6, edgeContrast: 40 };
    const a = findLiveWirePath(map, request);
    const b = findLiveWirePath(map, request);
    expect(b).toEqual(a);
    same(map.gradientMagnitude, copy);
  });

  it('is never cheaper than the optimum and agrees with it, against the legacy solver on random maps', () => {
    const rnd = random(99);
    let compared = 0;
    for (let trial = 0; trial < 25; trial += 1) {
      const w = 48;
      const h = 36;
      const phase = rnd() * 6;
      const map = edgeMapOf(w, h, (x, y) => {
        const wave = Math.abs(Math.sin((x + y * 0.7) / 5 + phase));
        return (wave > 0.9 ? 1 : 0.1) * (0.5 + rnd());
      });
      const from = P(Math.floor(rnd() * w), Math.floor(rnd() * h));
      const to = P(Math.floor(rnd() * w), Math.floor(rnd() * h));
      const request = { revision: 1, from, to, searchRadius: 8, edgeContrast: 30 };
      const mine = findLiveWirePath(map, request);
      expect(mine.kind).toBe('solved');
      const legacy = findMagneticPath(map, from, to, { searchRadius: 8, edgeContrast: 30, snapStrength: 50 });
      const local = legacy.map((p) => ({ x: Math.round(p.x) - mine.window.x, y: Math.round(p.y) - mine.window.y }));
      const grid = buildCostGrid(map, mine.window, 30);
      const legacyIsAWalk = local.every(
        (p, i) => i === 0 || Math.max(Math.abs(p.x - local[i - 1].x), Math.abs(p.y - local[i - 1].y)) === 1
      );
      if (!legacyIsAWalk) continue;
      compared += 1;
      expect(pathCost(grid, local)).toBeGreaterThanOrEqual(mine.cost as number);
    }
    expect(compared).toBeGreaterThan(15);
  });
});

describe('the job and its key', () => {
  const map = ridgeMap(
    40,
    20,
    Array.from({ length: 36 }, (_, i) => P(2 + i, 10))
  );
  const request = { revision: 7, from: P(2, 10), to: P(37, 10), searchRadius: 6, edgeContrast: 100 };

  it('gives a result in bounded steps that equals the whole search', () => {
    const job = new LiveWireJob(map, request);
    expect(job.done).toBe(false);
    expect(job.finish(job.key)).toBeNull();
    let steps = 0;
    while (!job.done) {
      job.step(25);
      steps += 1;
      expect(steps).toBeLessThan(1000);
    }
    expect(steps).toBeGreaterThan(1);
    expect(job.finish(job.key)).toEqual(findLiveWirePath(map, request));
  });

  it('gives nothing for another request, a changed revision or a cancelled job', () => {
    const job = new LiveWireJob(map, request);
    job.step(1_000_000);
    expect(job.done).toBe(true);
    expect(job.finish(liveWireKey({ ...request, revision: 8 }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, to: P(37, 11) }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, from: P(3, 10) }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, from: P(2, 11) }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, to: P(38, 10) }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, searchRadius: 7 }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, edgeContrast: 99 }))).toBeNull();
    expect(job.finish(liveWireKey({ ...request, maxArea: 100 }))).toBeNull();
    expect(job.finish(liveWireKey(request))).not.toBeNull();
    const cancelled = new LiveWireJob(map, request);
    cancelled.step(10);
    cancelled.cancel();
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.done).toBe(true);
    cancelled.step(1_000_000);
    expect(cancelled.finish(cancelled.key)).toBeNull();
  });

  it('has a key for every part of the request', () => {
    const keys = new Set([
      liveWireKey(request),
      liveWireKey({ ...request, revision: 8 }),
      liveWireKey({ ...request, from: P(3, 10) }),
      liveWireKey({ ...request, from: P(2, 11) }),
      liveWireKey({ ...request, to: P(38, 10) }),
      liveWireKey({ ...request, to: P(37, 11) }),
      liveWireKey({ ...request, searchRadius: 7 }),
      liveWireKey({ ...request, edgeContrast: 50 }),
      liveWireKey({ ...request, maxArea: 1000 }),
    ]);
    expect(keys.size).toBe(9);
    expect(liveWireKey({ ...request })).toBe(liveWireKey(request));
  });

  it('is finished at once when the answer is a line', () => {
    const job = new LiveWireJob(map, { ...request, maxArea: 10 });
    expect(job.done).toBe(true);
    expect(job.finish(job.key)?.kind).toBe('line');
    job.step(5);
    expect(job.done).toBe(true);
    job.cancel();
    expect(job.finish(job.key)).toBeNull();
  });

  it('refuses a budget that is not a non-negative whole number', () => {
    const job = new LiveWireJob(map, request);
    for (const bad of [-1, 1.5, Number.NaN]) expect(() => job.step(bad)).toThrow(RangeError);
  });
});

describe('the contour', () => {
  const a = [P(0, 0), P(1, 0), P(2, 0)];
  const b = [P(2, 0), P(3, 1), P(3, 2)];
  const closing = [P(3, 2), P(2, 2), P(1, 1), P(0, 0)];

  it('collects segments from anchor to anchor and keeps the chain connected', () => {
    let c = startContour(P(0, 0));
    expect(contourAnchors(c)).toEqual([P(0, 0)]);
    c = appendSegment(c, a);
    c = appendSegment(c, b);
    expect(c.points).toEqual([P(0, 0), P(1, 0), P(2, 0), P(3, 1), P(3, 2)]);
    expect(c.anchorIndex).toEqual([0, 2, 4]);
    expect(contourAnchors(c)).toEqual([P(0, 0), P(2, 0), P(3, 2)]);
    expect(isConnectedContour(c)).toBe(true);
    expect(c.closed).toBe(false);
  });

  it('undoes one anchor and its segment at a time, down to nothing', () => {
    const c0 = startContour(P(0, 0));
    const c1 = appendSegment(c0, a);
    const c2 = appendSegment(c1, b);
    expect(popSegment(c2)).toEqual(c1);
    expect(popSegment(c1)).toEqual(c0);
    expect(popSegment(c0)).toBeNull();
  });

  it('closes with the path back to the first anchor and reopens on undo', () => {
    const c2 = appendSegment(appendSegment(startContour(P(0, 0)), a), b);
    const closed = closeContour(c2, closing);
    expect(closed.closed).toBe(true);
    expect(closed.points).toEqual([P(0, 0), P(1, 0), P(2, 0), P(3, 1), P(3, 2), P(2, 2), P(1, 1)]);
    expect(closed.anchorIndex).toEqual([0, 2, 4]);
    expect(isConnectedContour(closed)).toBe(true);
    expect(popSegment(closed)).toEqual(c2);
    expect(() => appendSegment(closed, [P(1, 1), P(1, 0)])).toThrow(RangeError);
    expect(() => closeContour(closed, closing)).toThrow(RangeError);
  });

  it('refuses a segment that does not start at the last anchor, is one pixel, or has a gap', () => {
    const c = appendSegment(startContour(P(0, 0)), a);
    expect(() => appendSegment(c, [P(1, 0), P(2, 0)])).toThrow(RangeError);
    expect(() => appendSegment(c, [P(2, 0)])).toThrow(RangeError);
    expect(() => appendSegment(c, [])).toThrow(RangeError);
    expect(() => appendSegment(c, [P(2, 0), P(4, 0)])).toThrow(RangeError);
    expect(() => appendSegment(c, [P(2, 0), P(2, 0)])).toThrow(RangeError);
    expect(() => closeContour(c, [P(2, 0), P(1, 1)])).toThrow(RangeError);
    expect(() => startContour(P(0.5, 0))).toThrow(RangeError);
    expect(() => startContour(P(0, 0.5))).toThrow(RangeError);
  });

  it('is not changed by what the caller does with the arrays afterwards', () => {
    const path = [P(0, 0), P(1, 0)];
    const start = startContour(P(0, 0));
    const c = appendSegment(start, path);
    path[1].x = 9;
    path.push(P(5, 5));
    expect(c.points).toEqual([P(0, 0), P(1, 0)]);
    expect(start.points).toEqual([P(0, 0)]);
    const closed = closeContour(appendSegment(c, [P(1, 0), P(1, 1)]), [P(1, 1), P(0, 0)]);
    const copy = JSON.parse(JSON.stringify(closed));
    expect(closed).toEqual(copy);
  });

  it('notices a broken chain, a misplaced anchor and a closure that does not meet', () => {
    const good = appendSegment(startContour(P(0, 0)), a);
    expect(isConnectedContour({ ...good, points: [P(0, 0), P(2, 0), P(2, 1)] })).toBe(false);
    expect(isConnectedContour({ ...good, points: [P(0, 0), P(0, 0), P(1, 0)] })).toBe(false);
    expect(isConnectedContour({ ...good, anchorIndex: [0, 5] })).toBe(false);
    expect(isConnectedContour({ ...good, anchorIndex: [0, 2, 2] })).toBe(false);
    expect(isConnectedContour({ ...good, anchorIndex: [1, 2] })).toBe(false);
    expect(isConnectedContour({ ...good, anchorIndex: [0, 1.5] })).toBe(false);
    expect(isConnectedContour({ ...good, anchorIndex: [0, 2, 1] })).toBe(false);
    expect(isConnectedContour({ ...good, closed: true })).toBe(false);
    expect(isConnectedContour({ ...good, closed: true, points: [P(0, 0), P(1, 0), P(1, 1)] })).toBe(true);
  });
});

describe('cooling', () => {
  const A = [P(0, 0), P(1, 0), P(2, 0), P(3, 0), P(4, 0)];
  const B = [P(0, 0), P(1, 0), P(2, 0), P(3, 1), P(4, 1)];
  const C = [P(0, 0), P(1, 0), P(2, 0), P(3, 0), P(4, 0), P(5, 0)];

  it('measures the prefix the paths share', () => {
    expect(stablePrefixLength([])).toBe(0);
    expect(stablePrefixLength([A])).toBe(5);
    expect(stablePrefixLength([A, B])).toBe(3);
    expect(stablePrefixLength([A, C])).toBe(5);
    expect(stablePrefixLength([A, C, B])).toBe(3);
    expect(stablePrefixLength([[P(1, 1)], [P(0, 0), P(1, 1)]])).toBe(0);
    expect(stablePrefixLength([A, A, A])).toBe(5);
    expect(
      stablePrefixLength([
        [P(0, 0), P(1, 0)],
        [P(0, 0), P(0, 1)],
      ])
    ).toBe(1);
  });

  it('measures a chain in Euclidean length', () => {
    expect(chainLength([])).toBe(0);
    expect(chainLength([P(0, 0)])).toBe(0);
    expect(chainLength([P(0, 0), P(1, 0), P(2, 1)])).toBeCloseTo(1 + Math.SQRT2, 12);
  });

  it('fastens at the last pixel of the agreed prefix once enough paths agree and it is long enough', () => {
    const options = { updates: 3, minLength: 2, tail: 0 };
    expect(coolingIndex([A, B, C], options)).toBe(2);
    expect(coolingIndex([A, B], options)).toBeNull();
    expect(coolingIndex([A, B, C], { ...options, minLength: 2.5 })).toBeNull();
    expect(coolingIndex([A, B, C], { ...options, minLength: 0 })).toBe(2);
    // Only the latest `updates` paths count.
    expect(coolingIndex([B, A, C, A], options)).toBe(4);
    expect(coolingIndex([B, A, C, B], options)).toBe(2);
    expect(coolingIndex([A, A, A], options)).toBe(4);
  });

  it('keeps the tail of the live path unfastened', () => {
    expect(coolingIndex([A, A, A], { updates: 3, minLength: 0, tail: 2 })).toBe(2);
    expect(coolingIndex([A, A, A], { updates: 3, minLength: 3, tail: 2 })).toBeNull();
    expect(coolingIndex([A, A, A], { updates: 3, minLength: 2, tail: 2 })).toBe(2);
    expect(coolingIndex([A, A, A], { updates: 3, minLength: 0, tail: 4 })).toBeNull();
    // The shortest path sets the limit: C is longer, A is the shortest.
    expect(coolingIndex([C, C, A], { updates: 3, minLength: 0, tail: 2 })).toBe(2);
    expect(coolingIndex([C, A, C], { updates: 3, minLength: 0, tail: 1 })).toBe(3);
  });

  it('never fastens at the anchor itself', () => {
    expect(coolingIndex([[P(0, 0)], [P(0, 0)]], { updates: 2, minLength: 0, tail: 0 })).toBeNull();
    expect(coolingIndex([A, [P(0, 0), P(1, 1)]], { updates: 2, minLength: 0, tail: 0 })).toBeNull();
  });

  it('refuses options that make no sense', () => {
    for (const options of [
      { updates: 1, minLength: 0, tail: 0 },
      { updates: 2.5, minLength: 0, tail: 0 },
      { updates: 2, minLength: -1, tail: 0 },
      { updates: 2, minLength: Number.NaN, tail: 0 },
      { updates: 2, minLength: 0, tail: -1 },
      { updates: 2, minLength: 0, tail: 0.5 },
    ]) {
      expect(() => coolingIndex([A, A], options)).toThrow(RangeError);
      expect(() => observe(startSession(P(0, 0)), A, options)).toThrow(RangeError);
    }
  });
});

describe('a session', () => {
  const options = { updates: 3, minLength: 5, tail: 2 };

  /** The cursor slides right along a straight edge; every live path is the straight line from the last anchor. */
  function slide(until: number): { session: Session; fastened: number[] } {
    let session = startSession(P(0, 0));
    const fastened: number[] = [];
    for (let k = 1; k <= until; k += 1) {
      const anchor = contourAnchors(session.contour).slice(-1)[0];
      if (k <= anchor.x) continue;
      const result = observe(session, lineBetween(anchor, P(k, 0)), options);
      session = result.session;
      if (result.fastenedAt !== null) fastened.push(k);
    }
    return { session, fastened };
  }

  it('places an anchor every few pixels behind a cursor that moves steadily along an edge', () => {
    const { session, fastened } = slide(40);
    expect(contourAnchors(session.contour).map((p) => p.x)).toEqual([0, 5, 10, 15, 20, 25, 30, 35]);
    expect(fastened).toEqual([9, 14, 19, 24, 29, 34, 39]);
    expect(isConnectedContour(session.contour)).toBe(true);
    expect(session.contour.points.length).toBe(36);
    for (const p of session.contour.points) expect(p.y).toBe(0);
  });

  it('places none while the path keeps changing', () => {
    let session = startSession(P(0, 0));
    for (let k = 0; k < 30; k += 1) {
      const end = k % 2 === 0 ? P(10, 0) : P(0, 10);
      const result = observe(session, lineBetween(P(0, 0), end), options);
      expect(result.fastenedAt).toBeNull();
      session = result.session;
    }
    expect(contourAnchors(session.contour)).toEqual([P(0, 0)]);
    expect(session.history.length).toBe(3);
  });

  it('forgets the history when it fastens, so the new anchor starts fresh', () => {
    const { session } = slide(9);
    expect(session.history).toEqual([]);
    expect(contourAnchors(session.contour).map((p) => p.x)).toEqual([0, 5]);
  });

  it('places a click exactly where the live path ends and clears the history', () => {
    let session = startSession(P(0, 0));
    session = observe(session, lineBetween(P(0, 0), P(6, 0)), options).session;
    expect(session.history.length).toBe(1);
    session = placeAnchor(session, lineBetween(P(0, 0), P(3, 4)));
    expect(contourAnchors(session.contour)).toEqual([P(0, 0), P(3, 4)]);
    expect(session.history).toEqual([]);
    expect(isConnectedContour(session.contour)).toBe(true);
    expect(() => placeAnchor(session, [P(0, 0), P(1, 1)])).toThrow(RangeError);
  });

  it('refuses a live path that does not start at the last anchor', () => {
    expect(() => observe(startSession(P(0, 0)), [P(1, 1), P(2, 2)], options)).toThrow(RangeError);
    expect(() => observe(startSession(P(0, 0)), [], options)).toThrow(RangeError);
  });

  it('does not change the session it was given', () => {
    const start = startSession(P(0, 0));
    const before = JSON.stringify(start);
    observe(start, lineBetween(P(0, 0), P(8, 0)), options);
    expect(JSON.stringify(start)).toBe(before);
  });
});

/** The tie policy written out again with plain index arithmetic, sharing nothing with the module's offset table. */
function referenceCanonical(g: CostGrid, dist: ArrayLike<number>, start: Point, end: Point): Point[] {
  const path = [end];
  let p = end.y * g.width + end.x;
  const s = start.y * g.width + start.x;
  while (p !== s) {
    const px = p % g.width;
    const py = Math.floor(p / g.width);
    const candidates: number[] = [];
    for (let q = 0; q < g.width * g.height; q += 1) {
      const qx = q % g.width;
      const qy = Math.floor(q / g.width);
      if (Math.max(Math.abs(qx - px), Math.abs(qy - py)) !== 1) continue;
      const weight = qx !== px && qy !== py ? 7 : 5;
      if (dist[q] + weight * g.cost[p] === dist[p]) candidates.push(q);
    }
    p = Math.min(...candidates);
    path.push({ x: p % g.width, y: Math.floor(p / g.width) });
  }
  return path.reverse();
}

describe('the tie policy', () => {
  it('is the lowest row-major index among the cheapest predecessors, on flat and nearly flat grids', () => {
    const rnd = random(8);
    const grids: CostGrid[] = [grid(6, 5, () => 16), grid(5, 7, () => 1), grid(7, 4, () => 176)];
    for (let i = 0; i < 12; i += 1) grids.push(grid(7, 6, () => (rnd() < 0.5 ? 16 : 32)));
    for (const g of grids) {
      for (let k = 0; k < 4; k += 1) {
        const start = P(Math.floor(rnd() * g.width), Math.floor(rnd() * g.height));
        const dist = bellmanFordDistances(g, start);
        for (let e = 0; e < g.width * g.height; e += 1) {
          const end = P(e % g.width, Math.floor(e / g.width));
          const wanted = referenceCanonical(g, dist, start, end);
          expect(canonicalPath(g, dist, start, end)).toEqual(wanted);
          expect(solveShortestPath(g, start, end, 'bucket').path).toEqual(wanted);
          expect(solveShortestPath(g, start, end, 'heap').path).toEqual(wanted);
        }
      }
    }
  });

  it('prefers the up-left of two equal ways in, for each pair of neighbours that can tie', () => {
    const g = grid(3, 3, () => 16);
    // From the centre every neighbour is one step away, so the way into a corner has no tie; from a corner the
    // opposite corner is reached by the diagonal only. Ties show up from (0, 0) into (2, 1): via (1, 0) or (1, 1).
    expect(solveShortestPath(g, P(0, 0), P(2, 1)).path).toEqual([P(0, 0), P(1, 0), P(2, 1)]);
    // Into (1, 2) from (0, 0): via (0, 1) or (1, 1); (0, 1) has the lower index.
    expect(solveShortestPath(g, P(0, 0), P(1, 2)).path).toEqual([P(0, 0), P(0, 1), P(1, 2)]);
    // Mirror image from the far corner: into (1, 0) from (2, 2): via (2, 1) or (1, 1); (1, 1) has the lower index.
    expect(solveShortestPath(g, P(2, 2), P(1, 0)).path).toEqual([P(2, 2), P(1, 1), P(1, 0)]);
    expect(solveShortestPath(g, P(2, 2), P(0, 1)).path).toEqual([P(2, 2), P(1, 1), P(0, 1)]);
  });
});

describe('the tie policy between the left and the right neighbour', () => {
  it('takes the left one when both the left and the right are cheapest ways in', () => {
    // Found by searching small grids: into (2, 3) from (3, 0), both (1, 3) and (3, 3) are on a cheapest path.
    const g = grid(4, 4, (x, y) => [16, 1, 1, 176, 176, 176, 1, 16, 1, 1, 16, 1, 16, 1, 176, 1][y * 4 + x]);
    const dist = bellmanFordDistances(g, P(3, 0));
    const into = (qx: number, qy: number) => dist[qy * 4 + qx] + 5 * g.cost[3 * 4 + 2];
    expect(into(1, 3)).toBe(dist[3 * 4 + 2]);
    expect(into(3, 3)).toBe(dist[3 * 4 + 2]);
    const path = solveShortestPath(g, P(3, 0), P(2, 3)).path;
    expect(path[path.length - 2]).toEqual(P(1, 3));
    expect(path).toEqual(referenceCanonical(g, dist, P(3, 0), P(2, 3)));
    expect(solveShortestPath(g, P(3, 0), P(2, 3), 'heap').path).toEqual(path);
  });
});

describe('the bucket queue under many equal distances and many shorter routes', () => {
  it('keeps its lists whole through repeated moves between buckets', () => {
    const rnd = random(1234);
    const values = [1, 2, 3, 5, 8, 13];
    for (let trial = 0; trial < 150; trial += 1) {
      const w = 6 + (trial % 7);
      const h = 5 + (trial % 5);
      const g = grid(w, h, () => values[Math.floor(rnd() * values.length)]);
      const start = P(Math.floor(rnd() * w), Math.floor(rnd() * h));
      const reference = bellmanFordDistances(g, start);
      const bucket = new BucketSolver(g, start);
      bucket.run();
      same(bucket.dist, reference);
      same(dijkstraDistances(g, start), reference);
    }
  });
});

describe('input checks the first mutation run found missing', () => {
  const ok = grid(2, 2, () => 16);

  it('refuses a grid whose side is not a positive whole number even when the cost count fits', () => {
    expect(() => bellmanFordDistances({ width: 2, height: 0, cost: [] }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ width: 0, height: 2, cost: [] }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances({ ...ok, cost: [16, 16, 16, 16, 16] }, P(0, 0))).toThrow(RangeError);
    expect(() => bellmanFordDistances(ok, P(0, 0.5))).toThrow(RangeError);
    expect(() => dijkstraDistances(ok, P(2, 0))).toThrow(RangeError);
    expect(() => dijkstraDistances(ok, P(0, -1))).toThrow(RangeError);
    expect(() => dijkstraDistances(ok, P(0, 0.5), P(1, 1))).toThrow(RangeError);
  });

  it('refuses a window that is not a whole box inside the map', () => {
    const map = edgeMapOf(4, 4, () => 1);
    const w = { x: 0, y: 0, width: 2, height: 2 };
    expect(() => buildCostGrid(map, { ...w, x: 0.5 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, y: 0.5 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, height: 0 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, height: 1.5 }, 30)).toThrow(RangeError);
    expect(() => buildCostGrid(map, { ...w, width: 1.5 }, 30)).toThrow(RangeError);
  });

  it('refuses a path with a jump of two rows, or a pixel outside the grid', () => {
    const g = grid(3, 3, () => 16);
    expect(() => pathCost(g, [P(0, 0), P(0, 2)])).toThrow(RangeError);
    expect(() => pathCost(g, [P(2, 2), P(3, 3)])).toThrow(RangeError);
    expect(() => pathCost(g, [P(2, 2), P(1, 3)])).toThrow(RangeError);
  });

  it('judges a path by both coordinates of both ends and by each step', () => {
    const g = grid(3, 3, () => 16);
    expect(isValidPath(g, [P(0, 1), P(1, 1), P(2, 2)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(1, 1), P(2, 1)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(2, 0), P(2, 1), P(2, 2)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(0, 2), P(1, 2), P(2, 2)], P(0, 0), P(2, 2))).toBe(false);
    expect(isValidPath(g, [P(-1, 0), P(0, 0)], P(-1, 0), P(0, 0))).toBe(false);
    expect(isValidPath(g, [P(0, -1), P(0, 0)], P(0, -1), P(0, 0))).toBe(false);
    expect(isValidPath(g, [P(3, 0), P(2, 0)], P(3, 0), P(2, 0))).toBe(false);
    expect(isValidPath(g, [P(0, 3), P(0, 2)], P(0, 3), P(0, 2))).toBe(false);
    expect(isValidPath(g, [P(0, 0.5), P(0, 1)], P(0, 0.5), P(0, 1))).toBe(false);
    expect(isValidPath(g, [P(0, 0), P(1, 1), P(2, 2)], P(0, 0), P(2, 2))).toBe(true);
  });

  it('brute-forces up to 16 pixels and not 17', () => {
    expect(
      bruteForceMinCost(
        grid(16, 1, () => 16),
        P(0, 0),
        P(15, 0)
      )
    ).toBe(15 * 80);
    expect(() =>
      bruteForceMinCost(
        grid(17, 1, () => 16),
        P(0, 0),
        P(16, 0)
      )
    ).toThrow(RangeError);
  });

  it('refuses a distance field that starts anywhere but zero, and does not hand back the caller end point', () => {
    const g = grid(2, 2, () => 16);
    expect(canonicalPath(g, [5, 85, 85, 117], P(0, 0), P(1, 1))).toBeNull();
    const end = P(1, 1);
    const path = canonicalPath(g, [0, 80, 80, 112], P(0, 0), end) as Point[];
    end.x = 7;
    expect(path[path.length - 1]).toEqual(P(1, 1));
  });

  it('rounds an exact half up on the steep side as on the shallow one', () => {
    expect(lineBetween(P(0, 0), P(1, 4))).toEqual([P(0, 0), P(0, 1), P(1, 2), P(1, 3), P(1, 4)]);
    expect(lineBetween(P(0, 0), P(1, 2))).toEqual([P(0, 0), P(1, 1), P(1, 2)]);
  });
});

describe('the job, more closely', () => {
  it('refuses a largest window area that is not a positive whole number', () => {
    const request = { revision: 1, from: P(20, 10), to: P(30, 10), searchRadius: 4, edgeContrast: 100 };
    for (const maxArea of [0, -5, 2.5, Number.NaN]) {
      expect(() => new LiveWireJob(map, { ...request, maxArea })).toThrow(RangeError);
    }
    expect(() => new LiveWireJob(map, { ...request, maxArea: 1 })).not.toThrow();
  });

  it('refuses an edge map whose largest gradient is not a finite number, and treats a negative one as flat', () => {
    const request = { revision: 1, from: P(20, 10), to: P(30, 10), searchRadius: 4, edgeContrast: 100 };
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new LiveWireJob({ ...map, maxGradient: bad }, request)).toThrow(RangeError);
      expect(() => buildCostGrid({ ...map, maxGradient: bad }, { x: 0, y: 0, width: 2, height: 2 }, 30)).toThrow(
        RangeError
      );
    }
    expect(findLiveWirePath({ ...map, maxGradient: -1 }, request).reason).toBe('flat-field');
  });

  const ridge = Array.from({ length: 31 }, (_, i) => P(10 + i, 10));
  const map = ridgeMap(60, 30, ridge);

  it('maps a window that does not start at the corner back to image pixels', () => {
    const result = findLiveWirePath(map, {
      revision: 1,
      from: P(20, 10),
      to: P(30, 10),
      searchRadius: 4,
      edgeContrast: 100,
    });
    expect(result.window).toEqual({ x: 16, y: 6, width: 19, height: 9 });
    expect(result.path).toEqual(Array.from({ length: 11 }, (_, i) => P(20 + i, 10)));
    expect(result.cost).toBe(10 * 5 * 16);
  });

  it('says a line was clamped when the cursor was outside', () => {
    const result = findLiveWirePath(map, {
      revision: 1,
      from: P(20, 10),
      to: P(90, 10),
      searchRadius: 4,
      edgeContrast: 100,
      maxArea: 10,
    });
    expect(result.kind).toBe('line');
    expect(result.clamped).toBe(true);
    expect(result.end).toEqual(P(59, 10));
    expect(result.path[result.path.length - 1]).toEqual(P(59, 10));
  });

  it('refuses a bad budget even when the answer is a line', () => {
    const line = new LiveWireJob(map, {
      revision: 1,
      from: P(20, 10),
      to: P(30, 10),
      searchRadius: 4,
      edgeContrast: 100,
      maxArea: 10,
    });
    expect(() => line.step(1.5)).toThrow(RangeError);
    expect(() => line.step(-1)).toThrow(RangeError);
    expect(() => line.step(Number.NaN)).toThrow(RangeError);
  });
});

describe('the contour and cooling, more closely', () => {
  it('copies the anchor it is given', () => {
    const anchor = P(1, 1);
    const c = startContour(anchor);
    anchor.x = 9;
    expect(c.points[0]).toEqual(P(1, 1));
  });

  it('calls a jump of two rows a break', () => {
    expect(isConnectedContour({ points: [P(0, 0), P(0, 2)], anchorIndex: [0, 1], closed: false })).toBe(false);
  });

  it('fastens after a prefix of two pixels', () => {
    const one = [P(0, 0), P(1, 0), P(2, 0)];
    const two = [P(0, 0), P(1, 0), P(2, 1)];
    expect(coolingIndex([one, two], { updates: 2, minLength: 0, tail: 0 })).toBe(1);
    expect(coolingIndex([one, two], { updates: 2, minLength: 1, tail: 0 })).toBe(1);
    expect(coolingIndex([one, two], { updates: 2, minLength: 1.5, tail: 0 })).toBeNull();
  });
});
